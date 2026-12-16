/** Parent subagent tools (`subagent`, `subagent_status`, `subagent_message`) and shared tool reply/render helpers. */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { comparablePath, errorMessage, findSessionFile, forkRetainedSession, isPathInside, sessionExists } from "../storage/fs.ts";
import { isWorktreeAvailable, type IsolationMode } from "../storage/git.ts";
import { BUILTIN_AGENT_NAMES, DEFAULT_MAX_CONCURRENT_SUBAGENTS, MAX_CONCURRENT_SUBAGENTS_LIMIT, THINKING_LEVELS, loadConfig, optBool, optEnum, optStr, reqStr, stringEnum, toolReply, type ThinkingLevel } from "../core/config.ts";
import { cleanDisplayText, emptyUsage, formatDuration, formatExpandedBrief, formatTaskSummary, formatUsage, formatWorktreeStatus, getResultError, getResultOutput, isFailedResult, monitor, resolveRunLabels, statusIcon, type SingleResult, type SubagentDetails } from "../core/monitor.ts";
import { BACKGROUND_RECEIPT_TAIL, dispatchCapacity, duplicateDispatchRemedy, duplicatePhaseConflict, findDuplicateDispatch, formatDispatchSlots, formatPhaseLeaseReceipt, isReadOnlyRole, isSteerableThread, loadBuiltinAgents, statusDisplayState } from "./roles.ts";
import { findBatchWriteOverlaps, formatMergedWorkerTask, releasePendingDispatch } from "./guard.ts";
import { appendRunMessage, awaitRunResultsAndFinalize, formatRuntimeCompletionBlock, setRunMessageState, steerThread, type RunMessageSource, type SubagentRuntime, type SubagentThread } from "./runtime.ts";
import { createDispatchCore, type DispatchCore } from "./dispatcher.ts";

const renderToolResult = (label: string) => (result: { content?: unknown }, options: { expanded?: boolean }, theme: Theme): Text => {
	const texts = ((result.content ?? []) as Array<{ type?: string; text?: string }>).flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : []));
	if (options.expanded) return new Text(cleanDisplayText(texts.join("\n")), 0, 0);
	const first = texts.join("\n").split("\n").find((l) => l.trim())?.trim() ?? "(no output)";
	return new Text(`${theme.fg("toolTitle", theme.bold(label))}${theme.fg("dim", formatTaskSummary(first, 60, false))}`, 0, 0);
};
const renderTitle = (theme: Theme, label: string, accent: string) => theme.fg("toolTitle", theme.bold(label)) + theme.fg("accent", accent);
export const defaultIsolationMode = (agentName: string, requested?: IsolationMode): IsolationMode => requested ?? (isReadOnlyRole(agentName) ? "shared" : "worktree");

const agentSchema = (description: string) => stringEnum(BUILTIN_AGENT_NAMES, { description });
const TaskItem = Type.Object({ agent: agentSchema("Role for this task."), task: reqStr("Self-contained brief; the child sees none of this conversation."), cwd: optStr("Working directory, relative to batch cwd."), isolation: optEnum(["shared", "worktree"] as const, "Overrides batch isolation for this task."), model: Type.Optional(reqStr("Pin this task's run to a specific provider/model-id instead of the role default.")), thinking: optEnum(THINKING_LEVELS, "Thinking level for this task's pinned model (ignored without model).") });
const SubagentParams = Type.Object({
	agent: Type.Optional(agentSchema("Role for a single run (default mode).")), task: Type.Optional(reqStr("Self-contained brief; the child sees none of this conversation.")),
	tasks: Type.Optional(Type.Array(TaskItem, { minItems: 1, maxItems: MAX_CONCURRENT_SUBAGENTS_LIMIT, description: `Independent runs (separate questions or disjoint files), up to maxConcurrent (default ${DEFAULT_MAX_CONCURRENT_SUBAGENTS}); omit top-level \`agent\` and \`task\`.` })),
	cwd: optStr("Working directory (or batch base directory), relative to session cwd."),
	isolation: optEnum(["shared", "worktree"] as const, "Usually omit. Workers default to a temporary Git worktree snapshotting your checkout (including uncommitted/untracked files) and applying back on finish; read-only roles read the checkout. worktree = require isolation (worker only); shared = edit checkout directly."),
	wait: optBool("Wait in-turn for completion (default: false interactive, true print/JSON). Omit for concurrent runs; in interactive mode, returns on the first finished run and leaves others in the background."),
	model: Type.Optional(reqStr("Pin a single run to a specific provider/model-id instead of the role default.")),
	thinking: optEnum(THINKING_LEVELS, "Thinking level for the pinned model (ignored without model)."),
});

interface PreparedDispatchTask { index: number; agent: string; task: string; cwd: string; isolation?: IsolationMode; model?: string; thinking?: ThinkingLevel }
function parallelAdmissionConflict(tasks: readonly PreparedDispatchTask[], runtime: SubagentRuntime, maxConcurrent: number): string | undefined {
	if (tasks.length > maxConcurrent) return `requested ${tasks.length} tasks, exceeding the per-call limit of ${maxConcurrent} (maxConcurrent in pi-subagents.json). Batch at most ${maxConcurrent} independent tasks per call.`;
	for (let i = 0; i < tasks.length; i++) for (let j = i + 1; j < tasks.length; j++) if (findDuplicateDispatch([{ id: tasks[i]!.index, agentName: tasks[i]!.agent, task: tasks[i]!.task, cwd: tasks[i]!.cwd, state: "queued" }], tasks[j]!.task, tasks[j]!.cwd)) return `deterministic duplicate between tasks[${tasks[i]!.index}] and tasks[${tasks[j]!.index}]; merge them into one brief or make them disjoint.`;
	const leases = [...runtime.threads.values()];
	for (const t of tasks) { const dup = findDuplicateDispatch(leases, t.task, t.cwd); if (dup) return `tasks[${t.index}] duplicates ${dup.kind} run #${dup.source.id} (${dup.source.agentName}). ${duplicateDispatchRemedy(dup.source)}`; }
	return undefined;
}
async function mergeOverlappingWorkers(tasks: PreparedDispatchTask[]): Promise<{ tasks: PreparedDispatchTask[]; notes: string[] }> {
	const overlaps = findBatchWriteOverlaps(tasks); if (!overlaps.length) return { tasks, notes: [] };
	const byIdx = new Map(tasks.map((i) => [i.index, i])), probes = new Map<string, Promise<boolean>>(), parent = new Map<number, number>();
	const wtOk = (cwd: string) => { const k = comparablePath(cwd); let p = probes.get(k); if (!p) probes.set(k, (p = isWorktreeAvailable(cwd))); return p; };
	const find = (i: number): number => { const n = parent.get(i); if (n === undefined || n === i) return i; const r = find(n); parent.set(i, r); return r; };
	const merged: Array<{ left: number; path: string }> = [];
	for (const { left, right, path } of overlaps) {
		const a = byIdx.get(left)!, b = byIdx.get(right)!;
		if (comparablePath(a.cwd) !== comparablePath(b.cwd) || a.isolation === "worktree" || b.isolation === "worktree") continue;
		if (a.isolation === undefined && b.isolation === undefined && await wtOk(a.cwd)) continue;
		const ra = find(left), rb = find(right); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
		merged.push({ left, path });
	}
	if (!merged.length) return { tasks, notes: [] };
	const groups = new Map<number, PreparedDispatchTask[]>(), pathsByRoot = new Map<number, Set<string>>();
	for (const item of tasks) { const r = find(item.index); groups.set(r, [...(groups.get(r) ?? []), item]); }
	for (const { left, path } of merged) { const r = find(left); pathsByRoot.set(r, (pathsByRoot.get(r) ?? new Set()).add(path)); }
	const result: PreparedDispatchTask[] = [], notes: string[] = [];
	for (const [root, members] of groups) {
		if (members.length === 1) { result.push(members[0]!); continue; }
		const paths = [...(pathsByRoot.get(root) ?? [])];
		const picked = members.find((m) => m.model !== undefined);
		result.push({ index: root, agent: "worker", cwd: members[0]!.cwd, isolation: members.some((m) => m.isolation === "shared") ? "shared" : undefined, ...(picked?.model ? { model: picked.model } : {}), ...(picked?.thinking ? { thinking: picked.thinking } : {}), task: formatMergedWorkerTask(members.map((m) => m.task), paths) });
		notes.push(`Merged ${members.slice(1).map((m) => `tasks[${m.index}]`).join(", ")} into tasks[${root}]: they write ${paths.join(", ")} outside separate worktrees, so one worker owns them.`);
	}
	return { tasks: result, notes };
}
function formatResultRow(r: SingleResult, theme: Theme, awaited = false, bgIds?: ReadonlySet<number>): string {
	const pending = r.exitCode === -1, handed = pending && r.runId !== undefined && bgIds?.has(r.runId) === true, failed = !pending && isFailedResult(r);
	const status = pending ? (handed ? "running in background" : awaited ? "incomplete" : "accepted") : failed ? (r.runId === undefined ? "not started" : "failed") : "done";
	const icon = statusIcon(pending ? (handed ? "running" : awaited ? "inactive" : "queued") : failed ? "failed" : "done", theme);
	const id = r.runId === undefined ? r.agent : `#${r.runId} ${r.agent}`, err = getResultError(r), iso = r.isolation === "worktree" ? formatWorktreeStatus(r.integrationStatus, r.integrationApplied) : undefined;
	const meta = [r.model, r.thinking && `thinking ${r.thinking}`, iso, formatUsage(r.usage)].filter(Boolean), sum = `${icon} ${theme.fg("accent", id)} · ${status}`;
	return err ? `${sum} · ${theme.fg("error", formatTaskSummary(err, 120, false))}` : meta.length ? `${sum}${theme.fg("dim", ` · ${meta.join(" · ")}`)}` : sum;
}
export function registerSubagentTool(pi: ExtensionAPI, runtime: SubagentRuntime, core: Pick<DispatchCore, "setEnvironment" | "startBackground" | "makeDetails"> = createDispatchCore(runtime)): void {
	const { startBackground, makeDetails } = core;
	pi.registerTool({
		name: "subagent", label: "Subagent", exposure: "model-only", executionMode: "parallel",
		description: `Start background \`researcher\`, \`worker\`, or \`verifier\` runs. Pass \`{ agent, task }\` for one run or \`{ tasks }\` for a batch of independent runs (up to \`maxConcurrent\`, default ${DEFAULT_MAX_CONCURRENT_SUBAGENTS}); \`model\`/\`thinking\` pin one run or one \`tasks\` item. Returns a receipt immediately; results arrive automatically.`,
		promptSnippet: "Delegate research, bounded edits/checks, or a read-only review to background subagents",
		promptGuidelines: ["Prefer `subagent` over main-agent tools for multi-file exploration, bounded implementation, tests/docs, check fixes, or reviewing finished edits; default to a single { agent, task } run."],
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		parameters: SubagentParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			try {
				if (params.model !== undefined && !params.model.trim()) throw new Error("model must contain at least one non-whitespace character. No runs were started.");
				const { agent, task, tasks } = params;
				if (tasks !== undefined && params.model !== undefined) throw new Error("model applies to a single run only; omit it for a batch and set it per task instead. No runs were started.");
				if (tasks !== undefined && (!tasks.length || agent !== undefined || task !== undefined)) throw new Error("Provide a non-empty tasks array for a batch and omit top-level agent and task. No runs were started.");
				if (tasks === undefined && (agent === undefined || task === undefined)) throw new Error("Provide { agent, task } for a single run or { tasks: [...] } for a batch. No runs were started.");
				const mode = tasks === undefined ? "single" : "parallel", baseCwd = resolve(ctx.cwd, params.cwd ?? ".");
				const items: Array<{ agent: string; task: string; cwd?: string; isolation?: IsolationMode; model?: string; thinking?: ThinkingLevel }> = tasks ?? [{ agent: agent!, task: task! }];
				const prepared: PreparedDispatchTask[] = items.map((i, idx) => ({ index: idx, agent: i.agent, task: i.task, cwd: resolve(baseCwd, i.cwd ?? "."), isolation: i.isolation ?? params.isolation, ...(i.model !== undefined ? { model: i.model.trim() } : {}), ...(i.thinking !== undefined ? { thinking: i.thinking } : {}) }));
				const blank = prepared.find((i) => !i.task.trim());
				if (blank) throw new Error(`${mode === "single" ? "task" : `tasks[${blank.index}].task`} must contain at least one non-whitespace character. No runs were started.`);
				const blankModel = prepared.find((i) => i.model !== undefined && !i.model.trim());
				if (blankModel) throw new Error(`${mode === "single" ? "model" : `tasks[${blankModel.index}].model`} must contain at least one non-whitespace character. No runs were started.`);
				const wait = params.wait ?? (ctx.hasUI === false), config = await loadConfig(runtime.configPath);
				if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				let launch: { tasks: PreparedDispatchTask[]; notes: string[] } = { tasks: prepared, notes: [] };
				if (mode === "parallel") {
					const conflict = parallelAdmissionConflict(prepared, runtime, config.maxConcurrent); if (conflict) throw new Error(`Parallel admission rejected: ${conflict} No background tasks were started.`);
					launch = await mergeOverlappingWorkers(prepared);
					if (signal?.aborted) throw new Error("Subagent dispatch cancelled before any run started.");
				}
				core.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
				const baselineCache = launch.tasks.length > 1 ? new Map<string, string>() : undefined, pinnedModel = params.model?.trim();
				const results = await Promise.all(launch.tasks.map((i) => {
					const modelOverride = i.model?.trim() || pinnedModel, thinkingOverride = i.thinking ?? (mode === "single" ? params.thinking : undefined);
					return startBackground(i.agent, i.task, i.cwd, defaultIsolationMode(i.agent, i.isolation), { deliveryRoute: wait ? "await" : "background", automaticIsolation: i.isolation === undefined, baselineCache, ...(modelOverride ? { modelOverride, thinkingOverride } : {}) });
				}));
				// Release this call's same-turn reservation before a wait-mode await; the finally covers the rest.
				if (wait) releasePendingDispatch(runtime, toolCallId);
				const ids = results.flatMap((r) => (r.exitCode === -1 && r.runId !== undefined ? [r.runId] : []));
				const failures = results.flatMap((r, i) => (r.exitCode === -1 ? [] : [`- tasks[${launch.tasks[i]!.index}] (${r.agent}) failed to start: ${(getResultOutput(r).trim() || "Unknown startup failure.").replace(/\n/g, "\n  ")}`]));
				if (!ids.length) throw new Error(mode === "single" ? getResultOutput(results[0]!) : `No subagents started.\n${failures.join("\n")}`);
				const failNotes = failures.length ? `\n\nLaunch failures (retry only these):\n${failures.join("\n")}` : "", mergeNotes = launch.notes.length ? `${wait ? "\n\n" : "\n"}${launch.notes.join("\n")}` : "", details = makeDetails(mode)(results);
				if (!wait) return toolReply(formatPhaseLeaseReceipt(ids, runtime.threads, config.maxConcurrent) + mergeNotes + failNotes, details);
				const awaited = await awaitRunResultsAndFinalize(runtime, ids, signal, ctx.cwd, ctx, { mode: ctx.hasUI === false ? "all" : "first", onProgress: onUpdate ? (text) => onUpdate({ content: [{ type: "text", text }], details }) : undefined });
				const bgSet = new Set(awaited.backgroundIds), settled = results.map((r) => (r.runId === undefined ? r : runtime.settledRuns.get(r.runId) ?? r));
				const hasFail = settled.some((r) => !(r.exitCode === -1 && r.runId !== undefined && bgSet.has(r.runId)) && isFailedResult(r));
				return toolReply(awaited.text + mergeNotes + failNotes, { ...makeDetails(mode)(settled), awaited: true, ...(awaited.backgroundIds.length ? { backgroundIds: awaited.backgroundIds } : {}) }, Boolean(signal?.aborted) || hasFail);
			} finally { releasePendingDispatch(runtime, toolCallId); }
		},
		renderCall(args, theme, { expanded, cwd }) {
			const title = theme.fg("toolTitle", theme.bold("subagent ")), batch = Array.isArray(args.tasks) ? args.tasks : undefined, lines = batch ? [title + theme.fg("accent", `parallel (${batch.length})`)] : [];
			const baseCwd = resolve(cwd, typeof args.cwd === "string" ? args.cwd : "."), items = (batch ?? [args]).slice(0, MAX_CONCURRENT_SUBAGENTS_LIMIT);
			const itemCwd = (i: { cwd?: unknown } | undefined) => (batch && typeof i?.cwd === "string" ? resolve(baseCwd, i.cwd) : baseCwd);
			const previews = resolveRunLabels(items.map((i) => ({ task: typeof i?.task === "string" ? i.task : "", cwd: itemCwd(i) })), { maxWidth: batch ? 48 : 60, preview: true });
			items.forEach((item, idx) => {
				const role = typeof item?.agent === "string" ? cleanDisplayText(item.agent) : "…", task = typeof item?.task === "string" ? item.task : "";
				const iso = item?.isolation ?? args.isolation, mode = defaultIsolationMode(role, iso);
				const badge = mode === "worktree" ? (iso ? "worktree" : "auto worktree") : iso === "shared" || (expanded && isReadOnlyRole(role)) ? "shared" : "";
				const head = (batch ? "  " : title) + theme.fg("accent", role) + (badge ? theme.fg("dim", ` [${badge}]`) : "");
				if (expanded) { lines.push(head + theme.fg("dim", ` · ${cleanDisplayText(itemCwd(item))}`)); if (task) lines.push(formatExpandedBrief(task)); }
				else lines.push(head + (previews[idx] ? " " + theme.fg("dim", previews[idx]!) : ""));
			});
			if (batch && batch.length > MAX_CONCURRENT_SUBAGENTS_LIMIT) lines.push(theme.fg("dim", `  … +${batch.length - MAX_CONCURRENT_SUBAGENTS_LIMIT} more`));
			if (expanded) return new Text(lines.join("\n"), 0, 0);
			const card = new Container(); lines.forEach((l) => card.addChild(new TruncatedText(l))); return card;
		},
		renderResult(result, opts, theme) {
			const d = result.details as SubagentDetails | undefined;
			if (opts.isPartial || opts.expanded || !d?.results?.length) { const text = cleanDisplayText(result.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n")); return new Text(opts.isPartial ? theme.fg("muted", text) : text, 0, 0); }
			const bg = d.backgroundIds?.length ? new Set(d.backgroundIds) : undefined;
			return new Text(d.results.map((run) => formatResultRow(run, theme, d.awaited, bg)).join("\n"), 0, 0);
		},
	});
}

function remapReferencedFile(raw: string, executionCwd: string, projectCwd: string): string {
	const s = raw.trim();
	if (!s || !isAbsolute(s) || comparablePath(executionCwd) === comparablePath(projectCwd)) return s;
	return isPathInside(comparablePath(executionCwd), comparablePath(s)) ? (relative(executionCwd, s) || ".") : s;
}
function buildSummaryFollowUp(t: SubagentThread, message: string): string {
	const prior = t.lastResult ? getResultOutput(t.lastResult) : "(no recorded result)", rf = t.lastResult?.resultFile;
	const truncatedPrior = prior.length > 4_000, bounded = truncatedPrior ? prior.slice(0, 4_000) + "\n…(truncated; read the files for detail)" : prior;
	const rawTask = cleanDisplayText(t.task).trim(), earlierTask = rawTask.length > 2_000 ? rawTask.slice(0, 2_000) + "\n…(truncated)" : rawTask;
	const files = [...new Set((t.lastResult?.referencedFiles ?? []).map((p) => remapReferencedFile(p, t.executionCwd, t.cwd)).filter(Boolean))];
	return [
		`Current objective for this follow-up to run #${t.id}:\n${message}`,
		"Use the earlier findings as evidence. Verify relevant files in the current workspace before editing. The current cwd is authoritative; do not reuse paths to an earlier temporary worktree.",
		`Earlier objective:\n${earlierTask}`,
		`Earlier result:\n${bounded}${truncatedPrior && rf && existsSync(rf) ? `\nFull result: ${rf}` : ""}`,
		...(files.length ? [`Files referenced in earlier tool calls:\n${files.map((p) => `- ${p}`).join("\n")}`] : []),
	].join("\n\n");
}
interface SubagentMessageResult {
	ok: boolean; text: string;
	details: Record<string, unknown>;
}
/** Shared steer/follow-up handler used by `subagent_message`, direct `@#id` mentions, and the Alt+S panel. */
export async function sendSubagentMessage(
	runtime: SubagentRuntime, dispatchCore: DispatchCore | undefined, ctx: ExtensionContext,
	params: { id: number; message: string; context?: "auto" | "session" | "summary"; wait?: boolean; model?: string; thinking?: ThinkingLevel },
	opts: { signal?: AbortSignal; onProgress?: (text: string) => void; source?: RunMessageSource; toolCallId?: string } = {},
): Promise<SubagentMessageResult> {
	const thread = runtime.threads.get(params.id), source = opts.source ?? "main", fail = (text: string): SubagentMessageResult => ({ ok: false, text, details: {} });
	if (opts.signal?.aborted) return fail("Subagent message cancelled before delivery.");
	if (params.model !== undefined && !params.model.trim()) return fail("model must contain at least one non-whitespace character.");
	if (!thread || thread.retired) return fail(`No available run matches #${params.id} in this session.`);
	if (isSteerableThread(thread)) {
		try {
			const receipt = await steerThread(thread, params.message, source), buffered = receipt.disposition === "buffered", queued = receipt.disposition === "queued";
			if (!buffered || !monitor.findRun(thread.id)?.activity?.startsWith("waiting for ")) {
				monitor.setActivity(thread.id, buffered ? "message buffered" : queued ? "message queued" : "message handled");
			}
			const status = buffered
				? "buffered while starting/queued; will be delivered automatically as soon as the child starts."
				: queued ? "queued for the next steering boundary. Model execution is not yet confirmed."
				: "handled by an input hook. Delivery to the model is not confirmed.";
			return {
				ok: true,
				text: `Received by #${thread.id} · ${status}\nLeave the run's owned work to the child; end your turn if no disjoint work remains.`,
				details: { id: thread.id, steering: thread.lastSteering },
			};
		} catch (error) { return fail(`Steering to #${thread.id} was not confirmed: ${errorMessage(error)}`); }
	}
	if (thread.state !== "completed" || thread.lifecycleOperation) {
		const terminal = !thread.lifecycleOperation && (thread.state === "failed" || thread.state === "stopped");
		return fail(`Run #${thread.id} is ${statusDisplayState(thread)}; ${terminal ? "this run cannot be continued with subagent_message. Inspect retained results with subagent_status, then dispatch a corrected brief with subagent or finish the unfinished work in main." : "messages require a running or successfully completed run. Results arrive automatically."}`);
	}
	if (!dispatchCore) return fail("Follow-up dispatch is unavailable in this process.");
	const record = appendRunMessage(thread, { kind: "follow-up", source, text: params.message, state: "buffered" }), reject = (text: string): SubagentMessageResult => { setRunMessageState(thread, record.id, "rejected", text); return fail(text); };
	const task = `Follow-up to run #${thread.id}:\n${params.message}`, dup = duplicatePhaseConflict(runtime.threads.values(), task, thread.cwd);
	if (dup) return reject(dup);
	const context = params.context ?? "auto", srcFile = context !== "summary" && thread.sessionDir && thread.sessionId ? findSessionFile(thread.sessionDir, thread.sessionId) : undefined;
	if (context === "session" && !srcFile) return reject(`Run #${thread.id} has no available session to continue; use context: "auto" or "summary" for a bounded summary without the earlier history.`);
	let fallbackReason = context === "auto" && !srcFile ? "Retained session is unavailable." : undefined, copyDir: string | undefined;
	try {
		const config = await loadConfig(runtime.configPath);
		if (srcFile) {
			const forked = await forkRetainedSession(runtime.configPath, thread.cwd, thread.sessionDir!, thread.sessionId!);
			if (forked) copyDir = forked.sessionDir;
			else if (context === "session") throw new Error("Retained session became unavailable before it could be copied.");
			else fallbackReason = "Retained session became unavailable before it could be copied.";
		}
		dispatchCore.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
		if (opts.signal?.aborted) throw new Error("Follow-up cancelled before dispatch.");
		if (runtime.threads.get(thread.id) !== thread || thread.retired || thread.lifecycleOperation || thread.state !== "completed") throw new Error("The source run changed while the follow-up was prepared.");
		const selectedContext = copyDir ? "session" : "summary", wait = params.wait ?? (ctx.hasUI === false), pinnedModel = params.model?.trim();
		const result = await dispatchCore.startBackground(thread.agentName, task, thread.cwd, thread.isolation, { deliveryRoute: wait ? "await" : "background", automaticIsolation: thread.automaticIsolation, scopeTask: thread.scopeTask ?? thread.task, ...(pinnedModel ? { modelOverride: pinnedModel, thinkingOverride: params.thinking } : {}), ...(copyDir ? { resumeSession: { sessionId: thread.sessionId!, sessionDir: copyDir } } : { stdinText: buildSummaryFollowUp(thread, params.message) }) });
		if (result.runId === undefined) throw new Error(result.errorMessage || "Follow-up dispatch failed.");
		copyDir = undefined; record.runId = result.runId;
		if (wait && opts.toolCallId) releasePendingDispatch(runtime, opts.toolCallId);
		// The new run's first prompt carries the message: accepted means delivered, anything that ends the run first means it never got there.
		const next = runtime.threads.get(result.runId);
		if (next) next.control.watchPrompt((outcome) => { setRunMessageState(thread, record.id, outcome.state, outcome.note); });
		else setRunMessageState(thread, record.id, "unconfirmed", "The follow-up run is not tracked in this session; delivery is unconfirmed.");
		const receipt = `Follow-up #${result.runId} from #${thread.id} with ${selectedContext === "session" ? "its retained session" : "a summary only"}${fallbackReason ? ` (${fallbackReason})` : ""}`;
		const details = { id: result.runId, sourceId: thread.id, context: selectedContext, ...(fallbackReason ? { fallbackReason } : {}) };
		if (!wait) return { ok: true, text: `${receipt} ${next?.waitingFor ? `queued after ${next.waitingFor}` : "started"}.\n${formatDispatchSlots(dispatchCapacity(runtime.threads.values(), config.maxConcurrent).available, config.maxConcurrent)} ${BACKGROUND_RECEIPT_TAIL}`, details };
		const awaited = await awaitRunResultsAndFinalize(runtime, [result.runId], opts.signal, thread.cwd, ctx, { mode: ctx.hasUI === false ? "all" : "first", onProgress: opts.onProgress });
		const settled = runtime.settledRuns.get(result.runId);
		const isError = Boolean(opts.signal?.aborted) || (!awaited.backgroundIds.includes(result.runId) && (!settled || isFailedResult(settled)));
		return { ok: !isError, text: `${receipt}\n\n${awaited.text}`, details };
	} catch (error) { if (copyDir) await rm(copyDir, { recursive: true, force: true }).catch(() => undefined); return reject(`Could not continue #${thread.id}: ${errorMessage(error)}`); }
}

export function registerLookupTools(pi: ExtensionAPI, runtime: SubagentRuntime, dispatchCore?: DispatchCore): void {
	// Direct tools so codemode scripts can call them; inactive until the first run starts (runtime.activateRunTools), keeping sessions that never delegate lean.
	const meta = { exposure: "direct" as const, executionMode: "parallel" as const, defaultActive: false };
	pi.registerTool({
		...meta, name: "subagent_status", label: "Subagent Status",
		description: "List runs, or pass an exact id to see one run's progress, failure, and retained result. Do not poll — results arrive automatically.",
		promptSnippet: "Inspect subagent run status, progress, and retained results",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: Type.Object({ id: Type.Optional(Type.Integer({ minimum: 1, description: "Exact run id; omit to list all runs in this session." })) }),
		async execute(_id, params) {
			const sel = params.id === undefined ? undefined : runtime.threads.get(params.id), ret = sel && (runtime.settledRuns.get(sel.id) ?? sel.lastResult);
			const evidence = sel && ret && ret.exitCode !== -1 ? (ret.resultFile && existsSync(ret.resultFile) ? `Read the retained result: ${ret.resultFile}` : formatRuntimeCompletionBlock(runtime, ret, sel.cwd)) : "";
			const threads = params.id === undefined ? [...runtime.threads.values()].sort((a, b) => a.id - b.id) : sel ? [sel] : [];
			const runs = threads.map((t) => {
				const live = monitor.findRun(t.id), r = runtime.settledRuns.get(t.id) ?? t.lastResult, state = statusDisplayState(t);
				const steerMsg = t.lastSteering && (t.lastSteering.messageId ? t.messages?.find((m) => m.id === t.lastSteering!.messageId) : t.messages?.findLast((m) => m.kind === "steer" && m.state !== "rejected"));
				const lastSteering = t.lastSteering && { ...t.lastSteering, ...(steerMsg ? { state: steerMsg.state, ...(steerMsg.note ? { note: steerMsg.note } : {}) } : {}) };
				return {
					id: t.id, agent: t.agentName, cwd: t.cwd, executionCwd: t.executionCwd, taskSummary: formatTaskSummary(t.task, 80, false), state, waitingFor: t.waitingFor,
					activity: live?.activity, recentActivity: live?.recentActivity ?? [], lastSteering, elapsedMs: monitor.getElapsedMs(t.id) ?? t.elapsedMs,
					model: live?.model ?? r?.model, thinking: live?.thinking ?? r?.thinking ?? t.thinkingLevel, usage: { ...(live?.usage ?? r?.usage ?? emptyUsage()) }, exitCode: r?.exitCode, stopReason: r?.stopReason,
					errorMessage: r ? getResultError(r) : state === "failed" ? "No failure reason was recorded." : undefined, resultFile: r?.resultFile && existsSync(r.resultFile) ? r.resultFile : undefined,
					sessionDir: t.retired ? undefined : t.sessionDir ?? r?.sessionDir, followUpContext: state === "completed" ? (t.sessionDir && t.sessionId && sessionExists(t.sessionDir, t.sessionId) ? "session" : "summary") : undefined,
					isolation: t.isolation, isolationNote: r?.isolationNote, integrationStatus: live?.integrationStatus ?? r?.integrationStatus ?? t.worktree?.state,
					integrationError: r?.integrationError, integrationWorktreePath: r?.integrationWorktreePath, integrationPatchPath: r?.integrationPatchPath,
				};
			});
			const text = !runs.length ? (params.id === undefined ? "No subagent runs in this parent session." : `No subagent run matches #${params.id}.`) : runs.map((run) => {
				const wait = run.state !== "queued" ? "" : run.waitingFor ? ` — waiting for ${run.waitingFor}` : run.activity?.startsWith("waiting for ") ? ` — ${run.activity}` : " — starting";
				const trail = [...run.recentActivity, ...(run.activity && run.recentActivity.at(-1) !== run.activity ? [run.activity] : [])];
				const paths = [run.resultFile && `full result: ${run.resultFile}`, run.integrationWorktreePath && `retained worktree: ${run.integrationWorktreePath}`, run.integrationPatchPath && `retained patch: ${run.integrationPatchPath}`].filter(Boolean);
				return [`#${run.id} ${run.agent} · ${run.state} · ${formatDuration(run.elapsedMs)}${wait}\n  task: ${run.taskSummary}`, run.isolationNote && `  isolation: ${run.isolationNote}`,
					run.lastSteering && `  last steering: ${run.lastSteering.state ?? run.lastSteering.disposition}${run.lastSteering.note ? ` (${run.lastSteering.note})` : ""} · acknowledged ${formatDuration(Math.max(0, Date.now() - run.lastSteering.acknowledgedAt))} ago${run.lastSteering.requestId ? ` · request ${run.lastSteering.requestId}` : ""} · ${run.lastSteering.message}`,
					run.followUpContext && `  follow-up: ${run.followUpContext}${run.followUpContext === "summary" ? " (retained session unavailable)" : " available"}`,
					trail.length > 0 && `  activity: ${trail.slice(-4).join(" · ")}`, run.errorMessage && `  error: ${formatTaskSummary(run.errorMessage, 300, false)}`, paths.length > 0 && `  ${paths.join("\n  ")}`].filter(Boolean).join("\n");
			}).join("\n");
			return toolReply([text, evidence].filter((s) => s.trim()).join("\n\n"), { runs }, params.id !== undefined && !runs.length);
		},
		renderCall: (args, theme) => new Text(renderTitle(theme, "subagent_status ", args.id === undefined ? "all" : `#${args.id}`), 0, 0),
		renderResult: renderToolResult("subagent_status "),
	});
	pi.registerTool({
		...meta, name: "subagent_message", label: "Subagent Message",
		description: "Steer a running or queued/starting child (starting messages buffer automatically), or continue a completed run in the same role and workspace (uses one dispatch slot and returns a new run id).",
		promptSnippet: "Steer a running subagent or continue a completed run",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		parameters: Type.Object({
			id: Type.Integer({ minimum: 1, description: "Exact run id in this session." }), message: reqStr("Steering instruction or follow-up step."),
			context: optEnum(["auto", "session", "summary"] as const, "Follow-up history: auto (default, reuse retained session or fall back to summary), session (require full history), or summary (fresh from prior summary)."),
			wait: optBool("Wait in-turn for a completed-run follow-up (default: false interactive, true print/JSON). Ignored when steering a running child."),
			model: Type.Optional(reqStr("Pin a follow-up run to a specific provider/model-id (ignored when steering a running child).")),
			thinking: optEnum(THINKING_LEVELS, "Thinking level for the pinned model (ignored without model)."),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			try {
				const res = await sendSubagentMessage(runtime, dispatchCore, ctx, params, {
					signal, toolCallId,
					onProgress: onUpdate ? (text) => onUpdate({ content: [{ type: "text", text }], details: {} }) : undefined,
				});
				return toolReply(res.text, res.details, !res.ok);
			} finally { releasePendingDispatch(runtime, toolCallId); }
		},
		renderCall: (args, theme, { expanded }) => { const h = renderTitle(theme, "subagent_message ", `#${args.id ?? "?"}`), m = typeof args.message === "string" ? args.message : ""; return expanded ? new Text(m ? h + "\n" + formatExpandedBrief(m) : h, 0, 0) : new TruncatedText(h + " " + theme.fg("dim", formatTaskSummary(m, 80, false))); },
		renderResult: renderToolResult("subagent_message "),
	});
}
