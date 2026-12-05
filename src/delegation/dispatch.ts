/** The `subagent` tool: dispatches built-in roles as isolated pi child processes, single or parallel. */

import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { BUILTIN_AGENT_NAMES, loadConfig } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { getResultError, getResultOutput, isFailedResult, type SingleResult, type SubagentDetails } from "../execution/spawn.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { isWorktreeAvailable, type IsolationMode } from "../isolation/worktree.ts";
import { awaitRunResultsAndFinalize, SubagentWaitSchema } from "../lifecycle/await-results.ts";
import { createDispatchCore, type DispatchCore } from "../lifecycle/dispatch-core.ts";
import { findBatchWriteOverlaps, formatMergedWorkerTask, pendingDispatchTaskCount, releasePendingDispatch } from "../lifecycle/lease-guard.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { dispatchCapacity } from "../lifecycle/thread-shared.ts";
import { formatExpandedBrief, formatUsage } from "../presentation/format.ts";
import { formatTaskSummary, formatWorktreeStatus, resolveRunLabels, statusIcon } from "../presentation/monitor.ts";
import { formatEscalationReceipt, shouldEscalateToSwarm, type SwarmEscalation } from "../swarm/escalate.ts";
import { loadBuiltinAgents } from "./agents.ts";
import { duplicateDispatchRemedy, findDuplicateDispatch, formatPhaseLeaseReceipt } from "./prompt.ts";

const NON_BLANK = { minLength: 1, pattern: "\\S" } as const;
const agentSchema = (description: string) => stringEnum(BUILTIN_AGENT_NAMES, { description });

const TaskItem = Type.Object({
	agent: agentSchema("Role for this task."),
	task: Type.String({ ...NON_BLANK, description: "Self-contained brief for this task; the child sees none of this conversation." }),
	cwd: Type.Optional(Type.String({ description: "Working directory for this task, relative to batch cwd." })),
	isolation: Type.Optional(stringEnum(["shared", "worktree"] as const, { description: "Overrides batch isolation for this task." })),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(agentSchema("Role for a single run (default mode).")),
	task: Type.Optional(Type.String({ ...NON_BLANK, description: "Self-contained brief for a single run; the child sees none of this conversation." })),
	tasks: Type.Optional(Type.Array(TaskItem, {
		minItems: 1, maxItems: MAX_CONCURRENT_SUBAGENTS,
		description: `Up to ${MAX_CONCURRENT_SUBAGENTS} independent runs (separate research questions or disjoint files); omit top-level \`agent\` and \`task\`.`,
	})),
	cwd: Type.Optional(Type.String({ description: "Working directory (or batch base directory), relative to session cwd." })),
	isolation: Type.Optional(stringEnum(["shared", "worktree"] as const, {
		description: "Usually omit. Workers default to a temporary Git worktree (applied back to your checkout on finish; falls back to checkout if no commit yet); researchers always read the checkout. worktree = require isolation (worker only); shared = edit checkout directly. Not a sandbox. Default for tasks in a batch.",
	})),
	wait: SubagentWaitSchema,
	swarm: Type.Optional(Type.Boolean({
		description: "false keeps plain subagent runs even when the call would leave 3+ runs live; the default (and true) escalates such a fan-out to Swarm automatically.",
	})),
});

export function defaultIsolationMode(agentName: string, requested?: IsolationMode): IsolationMode {
	return requested ?? (agentName === "worker" ? "worktree" : "shared");
}

interface PreparedDispatchTask { index: number; agent: string; task: string; cwd: string; isolation?: IsolationMode }

function parallelAdmissionConflict(tasks: readonly PreparedDispatchTask[], runtime: SubagentRuntime): string | undefined {
	if (tasks.length > MAX_CONCURRENT_SUBAGENTS) {
		return `requested ${tasks.length} tasks, exceeding the per-call limit of ${MAX_CONCURRENT_SUBAGENTS}. Batch at most ${MAX_CONCURRENT_SUBAGENTS} independent tasks per call.`;
	}
	for (let i = 0; i < tasks.length; i++) {
		for (let j = i + 1; j < tasks.length; j++) {
			const left = tasks[i]!, right = tasks[j]!;
			if (findDuplicateDispatch([{ id: left.index, agentName: left.agent, task: left.task, cwd: left.cwd, state: "queued" }], right.task, right.cwd)) {
				return `deterministic duplicate between tasks[${left.index}] and tasks[${right.index}]; merge them into one brief or make them disjoint.`;
			}
		}
	}
	const leases = [...runtime.threads.values()];
	for (const task of tasks) {
		const dup = findDuplicateDispatch(leases, task.task, task.cwd);
		if (dup) return `tasks[${task.index}] duplicates ${dup.kind} run #${dup.source.id} (${dup.source.agentName}). ${duplicateDispatchRemedy(dup.source)}`;
	}
	return undefined;
}

/** Merge same-turn workers that would edit the same files outside separate Git worktrees. */
async function mergeOverlappingWorkers(tasks: PreparedDispatchTask[]): Promise<{ tasks: PreparedDispatchTask[]; notes: string[] }> {
	const overlaps = findBatchWriteOverlaps(tasks);
	if (!overlaps.length) return { tasks, notes: [] };
	const byIndex = new Map(tasks.map((item) => [item.index, item]));
	const probes = new Map<string, Promise<boolean>>();
	const runsInWorktree = (item: PreparedDispatchTask): Promise<boolean> => {
		if (defaultIsolationMode(item.agent, item.isolation) !== "worktree") return Promise.resolve(false);
		if (item.isolation === "worktree") return Promise.resolve(true);
		const key = comparablePath(item.cwd);
		let probe = probes.get(key);
		if (!probe) probes.set(key, probe = isWorktreeAvailable(item.cwd));
		return probe;
	};
	const parent = new Map<number, number>();
	const find = (i: number): number => {
		const next = parent.get(i);
		if (next === undefined || next === i) return i;
		const root = find(next);
		parent.set(i, root);
		return root;
	};
	const merged: Array<{ left: number; path: string }> = [];
	for (const { left, right, path } of overlaps) {
		const a = byIndex.get(left)!, b = byIndex.get(right)!;
		if (comparablePath(a.cwd) !== comparablePath(b.cwd) || a.isolation === "worktree" || b.isolation === "worktree") continue;
		if ((await Promise.all([runsInWorktree(a), runsInWorktree(b)])).every(Boolean)) continue;
		const rootA = find(left), rootB = find(right);
		if (rootA !== rootB) parent.set(Math.max(rootA, rootB), Math.min(rootA, rootB));
		merged.push({ left, path });
	}
	if (!merged.length) return { tasks, notes: [] };
	const groups = new Map<number, PreparedDispatchTask[]>();
	for (const item of tasks) { const r = find(item.index); groups.set(r, [...(groups.get(r) ?? []), item]); }
	const pathsByRoot = new Map<number, Set<string>>();
	for (const { left, path } of merged) { const r = find(left); pathsByRoot.set(r, (pathsByRoot.get(r) ?? new Set()).add(path)); }
	const result: PreparedDispatchTask[] = [];
	const notes: string[] = [];
	for (const [root, members] of groups) {
		if (members.length === 1) { result.push(members[0]!); continue; }
		const overlapPaths = [...(pathsByRoot.get(root) ?? [])];
		result.push({
			index: root, agent: "worker", cwd: members[0]!.cwd,
			isolation: members.some((m) => m.isolation === "shared") ? "shared" : undefined,
			task: formatMergedWorkerTask(members.map((m) => m.task), overlapPaths),
		});
		notes.push(`Merged ${members.slice(1).map((m) => `tasks[${m.index}]`).join(", ")} into tasks[${root}]: they write ${overlapPaths.join(", ")} outside separate worktrees, so one worker owns them.`);
	}
	return { tasks: result, notes };
}

function formatResultRow(result: SingleResult, theme: Theme, awaited = false, backgroundIds?: ReadonlySet<number>): string {
	const pending = result.exitCode === -1;
	const handedOff = pending && result.runId !== undefined && backgroundIds?.has(result.runId) === true;
	const failed = !pending && isFailedResult(result);
	const status = pending ? (handedOff ? "running in background" : awaited ? "incomplete" : "accepted")
		: failed ? (result.runId === undefined ? "not started" : "failed") : "done";
	const icon = statusIcon(pending ? (handedOff ? "running" : awaited ? "inactive" : "queued") : failed ? "failed" : "done", theme);
	const identity = result.runId === undefined ? result.agent : `#${result.runId} ${result.agent}`;
	const error = getResultError(result);
	const isolation = result.isolation === "worktree" ? formatWorktreeStatus(result.integrationStatus, result.integrationApplied) : undefined;
	const meta = [result.model, result.thinking && `thinking ${result.thinking}`, isolation, formatUsage(result.usage)].filter(Boolean);
	const summary = `${icon} ${theme.fg("accent", identity)} · ${status}`;
	return error ? `${summary} · ${theme.fg("error", formatTaskSummary(error, 120, false))}`
		: meta.length ? `${summary}${theme.fg("dim", ` · ${meta.join(" · ")}`)}` : summary;
}

export function registerSubagentTool(
	pi: ExtensionAPI,
	runtime: SubagentRuntime,
	core: Pick<DispatchCore, "setEnvironment" | "startBackground" | "makeDetails"> = createDispatchCore(runtime),
	options: { escalate?: SwarmEscalation } = {},
): void {
	const { startBackground, makeDetails } = core;
	const escalation = options.escalate;

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: `Start background \`researcher\` or \`worker\` runs on their own models. Pass \`{ agent, task }\` for one run (default) or \`{ tasks }\` for up to ${MAX_CONCURRENT_SUBAGENTS} independent runs. In interactive sessions this returns a receipt immediately and delivers each result as it finishes. A call that would leave 3+ runs live escalates to Swarm automatically; pass \`swarm: false\` to keep plain runs.`,
		promptSnippet: "Delegate research (researcher) or bounded edits/checks (worker, auto worktree) to background subagents",
		promptGuidelines: [
			"Prefer subagent over main-agent tools for multi-file exploration, bounded implementation, tests/docs, or check fixes; default to a single { agent, task } run.",
			"Do not overuse subagent: handle direct answers, reading 1–2 known files, quick 1–2 edit tweaks, and tightly coupled changes in main.",
		],
		exposure: "model-only",
		executionMode: "parallel",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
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
				const prepared: PreparedDispatchTask[] = (tasks ?? [{ agent: agent!, task: task! }]).map((item, index) => ({
					index, agent: item.agent, task: item.task, cwd: resolve(baseCwd, item.cwd ?? "."), isolation: item.isolation ?? params.isolation,
				}));
				const blank = prepared.find((item) => !item.task.trim());
				if (blank) throw new Error(`${mode === "single" ? "task" : `tasks[${blank.index}].task`} must contain at least one non-whitespace character. No runs were started.`);
				const wait = params.wait ?? (ctx.hasUI === false);
				const config = await loadConfig(runtime.configPath);
				if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				let launch: { tasks: PreparedDispatchTask[]; notes: string[] } = { tasks: prepared, notes: [] };
				if (mode === "parallel") {
					const conflict = parallelAdmissionConflict(prepared, runtime);
					if (conflict) throw new Error(`Parallel admission rejected: ${conflict} No background tasks were started.`);
					launch = await mergeOverlappingWorkers(prepared);
					if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				}

				core.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
				if (escalation && shouldEscalateToSwarm({
					liveAfter: dispatchCapacity(runtime.threads.values()).activeIds.size + pendingDispatchTaskCount(runtime, toolCallId) + launch.tasks.length,
					requested: params.swarm,
					interactive: ctx.hasUI !== false,
				})) {
					const conflict = parallelAdmissionConflict(launch.tasks, runtime);
					if (conflict) throw new Error(`Swarm escalation rejected: ${conflict} No swarm members were started.`);
					if (params.wait === true) launch.notes.push("wait: true was ignored: Swarm members finish on the board, not in this tool result.");
					const escalated = await escalation.escalate(ctx, launch.tasks);
					if (!escalated.startError) {
						return {
							content: [{ type: "text", text: formatEscalationReceipt(escalated, launch.notes) }],
							details: makeDetails(mode)([]),
							...(escalated.members.length === 0 ? { isError: true } : {}),
						};
					}
					launch.notes.push(`Swarm escalation failed (${escalated.startError}); started plain subagent runs instead.`);
				}
				const baselineCache = launch.tasks.length > 1 ? new Map<string, string>() : undefined;
				const results = await Promise.all(launch.tasks.map((item) => startBackground(
					item.agent, item.task, item.cwd, defaultIsolationMode(item.agent, item.isolation),
					{ deliveryRoute: wait ? "await" : "background", automaticIsolation: item.isolation === undefined, baselineCache },
				)));
				releasePendingDispatch(runtime, toolCallId);
				const ids = results.flatMap((r) => r.exitCode === -1 && r.runId !== undefined ? [r.runId] : []);
				const failures = results.flatMap((r, i) => r.exitCode === -1 ? [] : [
					`- tasks[${launch.tasks[i]!.index}] (${r.agent}) failed to start: ${(getResultOutput(r).trim() || "Unknown startup failure.").replace(/\n/g, "\n  ")}`,
				]);
				if (!ids.length) throw new Error(mode === "single" ? getResultOutput(results[0]!) : `No subagents started.\n${failures.join("\n")}`);
				const failureNotes = failures.length ? `\n\nLaunch failures (retry only these):\n${failures.join("\n")}` : "";
				const mergeNotes = launch.notes.length ? `${wait ? "\n\n" : "\n"}${launch.notes.join("\n")}` : "";
				const details = makeDetails(mode)(results);

				if (!wait) return { content: [{ type: "text", text: formatPhaseLeaseReceipt(ids, runtime.threads) + mergeNotes + failureNotes }], details };

				const awaited = await awaitRunResultsAndFinalize(runtime, ids, signal, ctx.cwd, ctx, {
					mode: ctx.hasUI === false ? "all" : "first",
					onProgress: onUpdate ? (text) => onUpdate({ content: [{ type: "text", text }], details }) : undefined,
				});
				const backgroundSet = new Set(awaited.backgroundIds);
				const settled = results.map((r) => r.runId === undefined ? r : runtime.settledRuns.get(r.runId) ?? r);
				const hasFailure = settled.some((r) => !(r.exitCode === -1 && r.runId !== undefined && backgroundSet.has(r.runId)) && isFailedResult(r));
				return {
					content: [{ type: "text", text: awaited.text + mergeNotes + failureNotes }],
					details: { ...makeDetails(mode)(settled), awaited: true, ...(awaited.backgroundIds.length ? { backgroundIds: awaited.backgroundIds } : {}) },
					...(signal?.aborted || hasFailure ? { isError: true } : {}),
				};
			} finally {
				releasePendingDispatch(runtime, toolCallId);
			}
		},

		renderCall(args, theme, { expanded, cwd }) {
			const title = theme.fg("toolTitle", theme.bold("subagent "));
			const batch = Array.isArray(args.tasks) ? args.tasks : undefined;
			const lines = batch ? [title + theme.fg("accent", `parallel (${batch.length})`)] : [];
			const baseCwd = resolve(cwd, typeof args.cwd === "string" ? args.cwd : ".");
			const items = (batch ?? [args]).slice(0, MAX_CONCURRENT_SUBAGENTS);
			const itemCwd = (item: { cwd?: unknown } | undefined) => batch && typeof item?.cwd === "string" ? resolve(baseCwd, item.cwd) : baseCwd;
			const previews = resolveRunLabels(items.map((item) => ({
				task: typeof item?.task === "string" ? item.task : "",
				cwd: itemCwd(item),
			})), { maxWidth: batch ? 48 : 60, preview: true });
			items.forEach((item, index) => {
				const role = typeof item?.agent === "string" ? stripVTControlCharacters(item.agent) : "…";
				const task = typeof item?.task === "string" ? item.task : "";
				const isolation = item?.isolation ?? args.isolation;
				const mode = defaultIsolationMode(role, isolation);
				const badge = mode === "worktree" ? (isolation ? "worktree" : "auto worktree")
					: (isolation === "shared" || (expanded && role === "researcher")) ? "shared" : "";
				const heading = (batch ? "  " : title) + theme.fg("accent", role) + (badge ? theme.fg("dim", ` [${badge}]`) : "");
				if (expanded) {
					lines.push(heading + theme.fg("dim", ` · ${stripVTControlCharacters(itemCwd(item))}`));
					if (task) lines.push(formatExpandedBrief(task));
				} else {
					lines.push(heading + (previews[index] ? " " + theme.fg("dim", previews[index]!) : ""));
				}
			});
			if (batch && batch.length > MAX_CONCURRENT_SUBAGENTS) lines.push(theme.fg("dim", `  … +${batch.length - MAX_CONCURRENT_SUBAGENTS} more`));
			if (expanded) return new Text(lines.join("\n"), 0, 0);
			const card = new Container();
			for (const line of lines) card.addChild(new TruncatedText(line));
			return card;
		},

		renderResult(result, options, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (options.isPartial || options.expanded || !details?.results?.length) {
				const text = stripVTControlCharacters(result.content.flatMap((p) => p.type === "text" ? [p.text] : []).join("\n"));
				return new Text(options.isPartial ? theme.fg("muted", text) : text, 0, 0);
			}
			const backgroundIds = details.backgroundIds?.length ? new Set(details.backgroundIds) : undefined;
			return new Text(details.results.map((run) => formatResultRow(run, theme, details.awaited, backgroundIds)).join("\n"), 0, 0);
		},
	});
}
