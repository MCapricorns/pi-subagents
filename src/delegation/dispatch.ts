/**
 * The `subagent` tool: dispatches the built-in roles as isolated pi child
 * processes, single or parallel.
 * Owns the public dispatch contract and
 * per-run status tracking. Stable thread generations, final integration, and
 * completion ownership live in thread-lifecycle.ts.
 */

import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadBuiltinAgents } from "./agents.ts";
import { BUILTIN_AGENT_NAMES, DEFAULT_MAX_RESULT_LINES, loadConfig } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { formatExpandedBrief, formatUsage } from "../presentation/format.ts";
import {
	formatTaskSummary,
	statusIcon,
} from "../presentation/monitor.ts";
import { duplicateDispatchRemedy, findDuplicateDispatch, formatPhaseLeaseReceipt } from "./prompt.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { awaitRunResultsAndFinalize, WaitSchema } from "../lifecycle/await-results.ts";
import { createDispatchCore, type DispatchCore } from "../lifecycle/dispatch-core.ts";
import { findBatchWriteOverlaps, findWriteScopeOwners, formatMergedWorkerTask, releasePendingDispatch } from "../lifecycle/lease-guard.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import {
	getResultError,
	getResultOutput,
	isFailedResult,
	type SingleResult,
	type SubagentDetails,
} from "../execution/spawn.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { isWorktreeAvailable, type IsolationMode } from "../isolation/worktree.ts";

const NON_BLANK_TASK_OPTIONS = { minLength: 1, pattern: "\\S" } as const;

const ISOLATION_DESCRIPTION =
	"Usually omit: worker uses an automatic Git worktree when a committed HEAD is available; researcher is read-only and always uses the current directory. Override worktree to require isolation (worker only), or shared to write directly in the caller's checkout. Not a sandbox.";

const IsolationSchema = Type.Optional(
	stringEnum(["shared", "worktree"] as const, { description: ISOLATION_DESCRIPTION }),
);

const TASK_BRIEF_DESCRIPTION =
	"Self-contained, concise brief: lead with the outcome and verified facts (exact paths, symbols, constraints); cite files instead of pasting code. For research: question, sources, and evidence needed. For implementation: owned paths, out-of-scope boundaries, acceptance criteria, and exact checks.";

const agentSchema = (description: string) => stringEnum(BUILTIN_AGENT_NAMES, { description });

const TaskItem = Type.Object({
	agent: agentSchema("Role that runs this task"),
	task: Type.String({
		...NON_BLANK_TASK_OPTIONS,
		description: TASK_BRIEF_DESCRIPTION,
	}),
	cwd: Type.Optional(Type.String({ description: "Working directory for this task. Relative paths resolve from the batch cwd." })),
	isolation: IsolationSchema,
});

const SubagentParams = Type.Object({
	agent: Type.Optional(agentSchema("Role that runs the task (default single-run mode)")),
	task: Type.Optional(
		Type.String({ ...NON_BLANK_TASK_OPTIONS, description: `${TASK_BRIEF_DESCRIPTION} (default single-run mode)` }),
	),
	tasks: Type.Optional(Type.Array(TaskItem, {
		minItems: 1,
		maxItems: MAX_CONCURRENT_SUBAGENTS,
		description: `Only for genuinely independent phases (up to ${MAX_CONCURRENT_SUBAGENTS} active runs total), such as separate read-only research or workers with strictly disjoint owned files. For a single change or related edits, use top-level { agent, task } instead. Omit top-level agent and task when using tasks.`,
	})),
	cwd: Type.Optional(Type.String({ description: "Working directory for a single run or base directory for a batch. Relative to the parent session cwd." })),
	isolation: Type.Optional(stringEnum(["shared", "worktree"] as const, {
		description: `${ISOLATION_DESCRIPTION} In parallel mode this is the default for tasks that omit their own isolation.`,
	})),
	wait: WaitSchema,
});

/** Explicit overrides win. Implementation uses a worktree even for a single
 * task; research and review stay in the current directory. */
export function defaultIsolationMode(agentName: string, requested?: IsolationMode): IsolationMode {
	return requested ?? (agentName === "worker" ? "worktree" : "shared");
}

interface PreparedDispatchTask {
	index: number;
	agent: string;
	task: string;
	cwd: string;
	isolation?: IsolationMode;
}

function prepareDispatchTasks(
	tasks: ReadonlyArray<{ agent: string; task: string; cwd?: string; isolation?: IsolationMode }>,
	callerCwd: string,
	defaultIsolation: IsolationMode | undefined,
): PreparedDispatchTask[] {
	return tasks.map((item, index) => ({
		index,
		agent: item.agent,
		task: item.task,
		cwd: resolve(callerCwd, item.cwd ?? "."),
		isolation: item.isolation ?? defaultIsolation,
	}));
}

function parallelAdmissionConflict(
	tasks: readonly PreparedDispatchTask[],
	runtime: SubagentRuntime,
): string | undefined {
	if (tasks.length > MAX_CONCURRENT_SUBAGENTS) {
		return `requested ${tasks.length} tasks, exceeding the per-call limit of ${MAX_CONCURRENT_SUBAGENTS}. Batch at most ${MAX_CONCURRENT_SUBAGENTS} independent tasks per call.`;
	}
	for (let leftIndex = 0; leftIndex < tasks.length; leftIndex++) {
		for (let rightIndex = leftIndex + 1; rightIndex < tasks.length; rightIndex++) {
			const left = tasks[leftIndex]!;
			const right = tasks[rightIndex]!;
			const duplicate = findDuplicateDispatch([{
				id: left.index,
				agentName: left.agent,
				task: left.task,
				cwd: left.cwd,
				state: "queued",
			}], right.task, right.cwd);
			if (duplicate) {
				return `deterministic duplicate between tasks[${left.index}] and tasks[${right.index}]; merge them into one brief or make them disjoint.`;
			}
		}
	}
	const leases = [...runtime.threads.values()];
	for (const task of tasks) {
		const duplicate = findDuplicateDispatch(leases, task.task, task.cwd);
		if (duplicate) {
			const owner = duplicate.source;
			return `tasks[${task.index}] duplicates ${duplicate.kind} run #${owner.id} (${owner.agentName}). ${duplicateDispatchRemedy(owner)}`;
		}
		const { blocked } = findWriteScopeOwners(runtime, task.agent, task.task, task.cwd);
		if (blocked) return `tasks[${task.index}]: ${blocked}`;
	}
	return undefined;
}

interface MergedDispatch {
	tasks: PreparedDispatchTask[];
	notes: string[];
}

/** Same-turn workers that would write the same files outside separate Git
 * worktrees become one worker, so every launched worker stays independent.
 * Two worktree runs stay parallel (each edits its own checkout), and any run
 * that explicitly requested worktree isolation stays unmerged so its isolation
 * requirement is neither downgraded to shared nor forced onto another run. */
async function mergeOverlappingWorkers(tasks: PreparedDispatchTask[]): Promise<MergedDispatch> {
	const overlaps = findBatchWriteOverlaps(tasks);
	if (overlaps.length === 0) return { tasks, notes: [] };
	const byIndex = new Map(tasks.map((item) => [item.index, item]));
	const probes = new Map<string, Promise<boolean>>();
	const runsInWorktree = (item: PreparedDispatchTask): Promise<boolean> => {
		if (defaultIsolationMode(item.agent, item.isolation) !== "worktree") return Promise.resolve(false);
		if (item.isolation === "worktree") return Promise.resolve(true);
		const key = comparablePath(item.cwd);
		let probe = probes.get(key);
		if (!probe) {
			probe = isWorktreeAvailable(item.cwd);
			probes.set(key, probe);
		}
		return probe;
	};
	const parent = new Map<number, number>();
	const find = (index: number): number => {
		const next = parent.get(index);
		if (next === undefined || next === index) return index;
		const root = find(next);
		parent.set(index, root);
		return root;
	};
	const merged: Array<{ left: number; path: string }> = [];
	for (const { left, right, path } of overlaps) {
		const a = byIndex.get(left)!;
		const b = byIndex.get(right)!;
		// Different cwds can read the same brief paths differently; the later run queues instead.
		if (comparablePath(a.cwd) !== comparablePath(b.cwd)) continue;
		// Explicit worktree requests never merge with shared or auto runs: keep their exact semantics.
		if (a.isolation === "worktree" || b.isolation === "worktree") continue;
		if (await runsInWorktree(a) && await runsInWorktree(b)) continue;
		const rootA = find(left);
		const rootB = find(right);
		if (rootA !== rootB) parent.set(Math.max(rootA, rootB), Math.min(rootA, rootB));
		merged.push({ left, path });
	}
	if (merged.length === 0) return { tasks, notes: [] };
	const groups = new Map<number, PreparedDispatchTask[]>();
	for (const item of tasks) {
		const root = find(item.index);
		groups.set(root, [...(groups.get(root) ?? []), item]);
	}
	const pathsByRoot = new Map<number, Set<string>>();
	for (const { left, path } of merged) {
		const root = find(left);
		pathsByRoot.set(root, (pathsByRoot.get(root) ?? new Set<string>()).add(path));
	}
	const result: PreparedDispatchTask[] = [];
	const notes: string[] = [];
	for (const [root, members] of groups) {
		if (members.length === 1) {
			result.push(members[0]!);
			continue;
		}
		const overlapPaths = [...(pathsByRoot.get(root) ?? [])];
		const paths = overlapPaths.join(", ");
		result.push({
			index: root,
			agent: "worker",
			cwd: members[0]!.cwd,
			isolation: members.some((item) => item.isolation === "shared") ? "shared" : undefined,
			task: formatMergedWorkerTask(members.map((item) => item.task), overlapPaths),
		});
		notes.push(`Merged ${members.slice(1).map((item) => `tasks[${item.index}]`).join(", ")} into tasks[${root}]: they write ${paths} outside separate worktrees, so one worker owns them.`);
	}
	return { tasks: result, notes };
}

function formatResultRow(result: SingleResult, theme: Theme, awaited = false): string {
	const pending = result.exitCode === -1;
	const failed = !pending && isFailedResult(result);
	const status = pending ? (awaited ? "incomplete" : "accepted")
		: failed ? (result.runId === undefined ? "not started" : "failed") : "done";
	const icon = statusIcon(pending ? (awaited ? "parked" : "queued") : failed ? "failed" : "done", theme);
	const identity = result.runId === undefined ? result.agent : `#${result.runId} ${result.agent}`;
	const error = getResultError(result);
	const isolation = result.isolation === "worktree" ? `worktree ${result.integrationStatus ?? "pending"}` : undefined;
	const meta = [result.model, result.thinking && `thinking ${result.thinking}`, isolation, formatUsage(result.usage)].filter(Boolean);
	const summary = `${icon} ${theme.fg("accent", identity)} · ${status}`;
	return error ? `${summary} · ${theme.fg("error", formatTaskSummary(error, 120, false))}`
		: meta.length ? `${summary}${theme.fg("dim", ` · ${meta.join(" · ")}`)}` : summary;
}

/** Awaited children report their usage per run and per model in the result
 * blocks below; nothing is attached to the tool result itself, because pi
 * folds tool-result usage into one session total — that merged every
 * model's spend into the main window's consumption line. */

export function registerSubagentTool(
	pi: ExtensionAPI,
	runtime: SubagentRuntime,
	core: Pick<DispatchCore, "setEnvironment" | "startBackground" | "makeDetails"> = createDispatchCore(runtime),
): void {
	const { startBackground, makeDetails } = core;

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: `Dispatch one bounded phase with { agent, task } by default; use { tasks } (up to ${MAX_CONCURRENT_SUBAGENTS} active slots total) only for genuinely independent phases with disjoint write scopes. Researcher retrieves evidence (read-only); worker implements and verifies in an automatic isolated Git worktree (integrated serially on completion; override with isolation: "shared" or "worktree"). Keep related edits in one worker brief, never duplicate leased work in main or re-delegate finished work, and reuse results from owned phases. Background runs deliver automatically after integration; end your turn if no disjoint work remains. Main reviews the evidence and owns acceptance.`,
		promptSnippet: "Delegate multi-step research (researcher) and bounded implementation/tests (worker, auto Git worktree) to background subagents on their own models",
		promptGuidelines: [
			`Prefer subagent over doing multi-file exploration, bounded implementation, test/doc writing, or check-fixing in main; default to a single subagent({ agent, task }) run, and use subagent({ tasks }) (up to ${MAX_CONCURRENT_SUBAGENTS}) only for genuinely independent phases with non-overlapping write scopes.`,
			"Do not overuse subagent: handle direct answers, reading 1–2 known files, or a trivial 1–2 edit tweak in main, and keep related edits/tests in one cohesive worker brief instead of splitting them across parallel workers.",
			"Workers run automatically in isolated Git worktrees (when HEAD exists) and integrate their diffs serially on completion; pass isolation: \"shared\" to edit the checkout directly or \"worktree\" to require isolation.",
			"Never duplicate work across main and subagents: once a phase is dispatched, leave its files, reads, edits, and checks to the owner (end your turn without tool calls if no disjoint work remains); do not re-delegate work main already completed, and reuse child evidence and passing checks.",
			"Call subagent, subagent_status, subagent_message, and subagent_stop directly as top-level tools — they are model-only and do not exist on tools.* inside codemode.",
		],
		// Admission and lease reservation finish synchronously before child startup.
		// Awaited runs must not block unrelated dispatch calls.
		exposure: "model-only",
		executionMode: "parallel",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: true,
		},
		parameters: SubagentParams,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			try {
				const { agent, task, tasks } = params;
				if (tasks !== undefined && (tasks.length === 0 || agent !== undefined || task !== undefined)) {
					throw new Error("Provide a non-empty tasks array for a batch and omit top-level agent and task. No runs were started.");
				}
				if (tasks === undefined && (agent === undefined || task === undefined)) {
					throw new Error("Provide { agent, task } for a single run or { tasks: [...] } for a batch. No runs were started.");
				}
				const mode = tasks === undefined ? "single" : "parallel";
				const baseCwd = resolve(ctx.cwd, params.cwd ?? ".");
				const prepared = prepareDispatchTasks(tasks ?? [{ agent: agent!, task: task! }], baseCwd, params.isolation);
				const blank = prepared.find((item) => item.task.trim().length === 0);
				if (blank) {
					const field = mode === "single" ? "task" : `tasks[${blank.index}].task`;
					throw new Error(`${field} must contain at least one non-whitespace character. No runs were started.`);
				}
				const wait = params.wait ?? (ctx.hasUI === false);
				// Run ids are allocated below; restore raises the allocator above every
				// id a durable record still owns, so a dispatch racing it could hand a
				// fresh run the id of a parked thread and overwrite its record.
				await runtime.durableRestore;
				const config = await loadConfig(runtime.configPath);
				if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				let launch: MergedDispatch = { tasks: prepared, notes: [] };
				if (mode === "parallel") {
					const conflict = parallelAdmissionConflict(prepared, runtime);
					if (conflict) {
						throw new Error(`Parallel admission rejected: ${conflict} No background tasks were started.`);
					}
					launch = await mergeOverlappingWorkers(prepared);
					if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				}

				core.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
				const baselineCache = launch.tasks.length > 1 ? new Map<string, string>() : undefined;
				// Reserve the whole batch in this turn before any other tool admission runs.
				const results = await Promise.all(launch.tasks.map((item) => startBackground(
					item.agent, item.task, item.cwd,
					defaultIsolationMode(item.agent, item.isolation),
					{
						deliveryRoute: wait ? "await" : "background",
						automaticIsolation: item.isolation === undefined,
						baselineCache,
					},
				)));
				releasePendingDispatch(runtime, toolCallId);
				const ids = results.flatMap((result) => result.exitCode === -1 && result.runId !== undefined ? [result.runId] : []);
				const failures = results.flatMap((result, position) => {
					if (result.exitCode === -1) return [];
					const reason = getResultOutput(result).trim() || "Unknown startup failure.";
					return [`- tasks[${launch.tasks[position]!.index}] (${result.agent}) failed to start: ${reason.replace(/\n/g, "\n  ")}`];
				});
				if (ids.length === 0) {
					throw new Error(mode === "single" ? getResultOutput(results[0]!) : `No subagents started.\n${failures.join("\n")}`);
				}
				const failureNotes = failures.length ? `\n\nLaunch failures:\n${failures.join("\n")}` : "";
				const mergeNotes = launch.notes.length ? `${wait ? "\n\n" : "\n"}${launch.notes.join("\n")}` : "";
				const details = makeDetails(mode)(results);
				if (!wait) return { content: [{ type: "text", text: formatPhaseLeaseReceipt(ids, runtime.threads) + mergeNotes + failureNotes }], details };

				const blocks = await awaitRunResultsAndFinalize(runtime, ids, signal, DEFAULT_MAX_RESULT_LINES, ctx.cwd, ctx, onUpdate
					? (text) => onUpdate({ content: [{ type: "text", text }], details }) : undefined);
				const settled = results.map((result) => result.runId === undefined ? result : runtime.settledRuns.get(result.runId) ?? result);
				return {
					content: [{ type: "text", text: blocks + mergeNotes + failureNotes }],
					details: { ...makeDetails(mode)(settled), awaited: true },
					...(signal?.aborted || settled.some(isFailedResult) ? { isError: true } : {}),
				};
			} finally {
				releasePendingDispatch(runtime, toolCallId);
			}
		},

		renderCall(args, theme, { expanded, cwd }) {
			const title = theme.fg("toolTitle", theme.bold("subagent "));
			const batch = Array.isArray(args.tasks) ? args.tasks : undefined;
			const lines = batch ? [title + theme.fg("accent", `parallel (${batch.length})`)] : [];
			const baseCwd = expanded ? resolve(cwd, typeof args.cwd === "string" ? args.cwd : ".") : "";
			// Pi renders streamed arguments before schema validation, including incomplete batch entries.
			for (const item of (batch ?? [args]).slice(0, MAX_CONCURRENT_SUBAGENTS)) {
				const role = typeof item?.agent === "string" ? stripVTControlCharacters(item.agent) : "…";
				const task = typeof item?.task === "string" ? item.task : "";
				const isolation = item?.isolation ?? args.isolation;
				const mode = defaultIsolationMode(role, isolation);
				const badge = mode === "worktree" ? (isolation ? "worktree" : "auto worktree")
					: (isolation === "shared" || (expanded && role === "researcher")) ? "shared" : "";
				const heading = (batch ? "  " : title) + theme.fg("accent", role) + (badge ? theme.fg("dim", ` [${badge}]`) : "");
				if (expanded) {
					const directory = batch && typeof item?.cwd === "string" ? resolve(baseCwd, item.cwd) : baseCwd;
					lines.push(heading + theme.fg("dim", ` · ${stripVTControlCharacters(directory)}`));
					if (task) lines.push(formatExpandedBrief(task));
				} else {
					const preview = formatTaskSummary(task, batch ? 48 : 60);
					lines.push(heading + (preview ? " " + theme.fg("dim", preview) : ""));
				}
			}
			if (batch && batch.length > MAX_CONCURRENT_SUBAGENTS) lines.push(theme.fg("dim", `  … +${batch.length - MAX_CONCURRENT_SUBAGENTS} more`));
			if (expanded) return new Text(lines.join("\n"), 0, 0);
			const card = new Container();
			for (const line of lines) card.addChild(new TruncatedText(line));
			return card;
		},

		renderResult(result, options, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (options.isPartial || options.expanded || !details?.results?.length) {
				const text = stripVTControlCharacters(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"));
				return new Text(options.isPartial ? theme.fg("muted", text) : text, 0, 0);
			}
			return new Text(details.results.map((run) => formatResultRow(run, theme, details.awaited)).join("\n"), 0, 0);
		},
	});
}
