/** Per-session runtime state, completion batching, destructive stop, unified cancellation hooks, and in-turn await. */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { comparablePath, ensureSafeSubagentsRoot, errorMessage, getProjectRoot, getSubagentsRoot, isFlatSessionsContainer, pruneEmptyProjectDirs, removeSessionArtifact, truncateUtf8Bytes, type DirectoryOccupancyLock } from "../storage/fs.ts";
import { releaseWorktreeLock, type IsolationMode, type WorktreeFinalization, type WorktreeIsolation } from "../storage/git.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization, removeRecoveryRecord } from "../storage/cleanup.ts";
import type { ThinkingLevel } from "../core/config.ts";
import { emptyUsage, formatCompletionBlock, formatDuration, formatTaskSummary, formatUsage, formatUsageTokens, formatWorktreeStatus, isFailedResult, isRunActiveStatus, monitor, plural, runLabel, statusLabel, sumUsage, type SingleResult, type UsageStats } from "../core/monitor.ts";
import { isActiveThread, isLiveState, isLiveThread, type ThreadLifecycleOperation, type ThreadState } from "./roles.ts";
import { BackgroundTaskQueue, canChangeRunMessageState, type RunControl, type RunMessageState, type SteeringReceipt } from "./runner.ts";
import { clearThreadLease } from "./guard.ts";

export const CANCELLATION_STATS_ENTRY = "subagent-cancellation-stats";
const COMPLETION_DEBOUNCE_MS = 150, COMPLETION_MAX_WAIT_MS = 1_000, CONTROL_QUIESCE_TIMEOUT_MS = 20_000, RUN_TOOL_NAMES = ["subagent_status", "subagent_message"] as const;
const PENDING_STOP_RECOVERY_ERROR = "integration had not finished when the run was stopped";

interface CompletionBatcher<T> { push(item: T): void; flush(): void; dispose(): T[] }
export interface CompletionMessageItem { runId?: number; agent: string; block: string; resultFile?: string; usage?: UsageStats; model?: string }
export interface SubagentThread {
	id: number; durableId: string; agentName: string; task: string; scopeTask?: string; cwd: string; executionCwd: string;
	thinkingLevel?: ThinkingLevel; isolation: IsolationMode; automaticIsolation?: boolean; worktree?: WorktreeIsolation; state: ThreadState;
	control: RunControl; lastSteering?: SteeringReceipt & { message: string; messageId?: string }; messages?: RunMessage[]; queueController?: AbortController;
	generationCompletion: Promise<void>; lifecycleVersion: number; lifecycleOperation?: ThreadLifecycleOperation;
	sessionId?: string; sessionDir?: string; elapsedMs: number; lastResult?: SingleResult; retired?: boolean; waitingFor?: string;
	finalizeIsolation: (result?: SingleResult) => Promise<WorktreeFinalization | undefined>;
}
type RunMessageKind = "steer" | "follow-up";
export type RunMessageSource = "main" | "user" | "sibling" | "panel";
/**
 * One message sent to a run. `state` reports only what was observed, so it never says `delivered` without a child-side signal;
 * `note` explains the states that need it, and `runId` names the follow-up run or the sending sibling.
 */
export interface RunMessage { id: string; kind: RunMessageKind; source: RunMessageSource; sentAt: number; text: string; state: RunMessageState; note?: string; runId?: number }
export interface SubagentRuntime {
	configPath: string; backgroundQueue: BackgroundTaskQueue; getActiveTools: () => string[]; getToolInfos: () => ToolInfo[]; activateRunTools: () => void;
	sessionActive: boolean; suppressCompletions: boolean; readonly isCompacting: boolean;
	discardCompletions: (preserveDeferred?: boolean) => void; deferPendingCompletions: () => number;
	deferRunDelivery: (runId: number) => boolean; releaseRunDelivery: (runId: number) => void;
	recordCancellation: (runIds: number[], stats?: string[]) => void; sendCompletionGroup: (items: CompletionMessageItem[]) => void;
	sendChildMessage: (content: string, details: { fromRunId: number; fromAgent: string }) => void;
	claimRunDelivery: (runId: number, route: "background" | "await") => void;
	publishRunCompletion: (runId: number, item: CompletionMessageItem | (() => CompletionMessageItem), immediate: boolean) => void;
	completeAwaitDelivery: (runIds: readonly number[]) => void; releaseAwaitToBackground: (runIds: readonly number[]) => void;
	completionBatcher: CompletionBatcher<CompletionMessageItem>; settledRuns: Map<number, SingleResult>;
	settledListeners: Map<number, Set<(result: SingleResult) => void>>; anySettledListeners: Set<(runId: number | undefined) => void>;
	registerRunResult: (runId: number, result: SingleResult) => void; threads: Map<number, SubagentThread>;
	shutdownHooks: Array<() => Promise<void> | void>;
	retainSession: (result: Pick<SingleResult, "sessionDir" | "sessionId">) => void; registerRunLock: (runId: number, lock: DirectoryOccupancyLock) => void;
	releaseRunLock: (runId: number) => void; resultFiles: Set<string>; retainResultFile: (path: string) => void;
	notifiedSharedFallbackDirs: Set<string>; retireThreadSession: (thread: SubagentThread) => void;
	emitEvent: (channel: string, data: unknown) => void; shutdown: () => Promise<void>;
}

export function safeNotify(ui: { notify(message: string, kind: "info" | "warning" | "error"): void } | undefined, message: string, kind: "info" | "warning" | "error"): void { try { ui?.notify(message, kind); } catch {} }
function quiesced(promise: Promise<unknown>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([promise.then(() => true, () => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), CONTROL_QUIESCE_TIMEOUT_MS); timer.unref(); })]).finally(() => clearTimeout(timer));
}
export function formatRuntimeCompletionBlock(runtime: Pick<SubagentRuntime, "configPath" | "retainResultFile" | "resultFiles">, result: SingleResult, fallbackCwd: string): string {
	const cwd = result.projectCwd ?? fallbackCwd;
	let resultRoot: string | undefined;
	try { ensureSafeSubagentsRoot(runtime.configPath); resultRoot = join(getProjectRoot(runtime.configPath, cwd), "results"); } catch {}
	return formatCompletionBlock(result, { resultRoot, onArtifact: runtime.retainResultFile, keepResultFile: (p) => runtime.resultFiles.has(p), label: result.runId !== undefined ? monitor.findRun(result.runId)?.label : undefined, cwd });
}

// --- Completion batching & formatting ---
function createCompletionBatcher<T>(options: { emit: (items: T[]) => void }): CompletionBatcher<T> {
	let pending: T[] = [], debounce: ReturnType<typeof setTimeout> | null = null, maxWait: ReturnType<typeof setTimeout> | null = null;
	const take = (): T[] => { if (debounce) clearTimeout(debounce); if (maxWait) clearTimeout(maxWait); debounce = maxWait = null; const out = pending; pending = []; return out; };
	const flush = () => { const items = take(); if (items.length) options.emit(items); };
	const arm = (ms: number) => { const t = setTimeout(flush, ms); t.unref(); return t; };
	return { push(item) { pending.push(item); if (debounce) clearTimeout(debounce); debounce = arm(COMPLETION_DEBOUNCE_MS); if (!maxWait) maxWait = arm(COMPLETION_MAX_WAIT_MS); }, flush, dispose: take };
}
export const formatCompletionMessage = (items: readonly CompletionMessageItem[]): string =>
	!items.length ? "" : items.length === 1 ? items[0]!.block : items.map((i) => i.block).join(items.some((i) => i.block.includes("\n")) ? "\n\n" : "\n");
export function perModelTotals(items: readonly CompletionMessageItem[]): string {
	const byModel = new Map<string, UsageStats[]>();
	for (const i of items) { if (!i.usage) continue; const k = i.model?.trim() || "unknown model"; byModel.set(k, [...(byModel.get(k) ?? []), i.usage]); }
	return [...byModel.entries()].map(([m, parts]) => { const t = sumUsage(parts), tok = formatUsageTokens(t); return `${m}: ${tok ? `${tok} ` : ""}$${t.cost.toFixed(4)}`; }).join(" · ");
}
export function formatActiveRunsFooter(runs: readonly { id: number; agent: string; label?: string; queued?: boolean; starting?: boolean }[]): string {
	if (!runs.length) return "";
	const listed = runs.slice(0, 4).map((r) => `#${r.id} ${r.agent}${r.label ? `·${r.label}` : ""}${r.queued ? " (queued)" : r.starting ? " (starting)" : ""}`).join(", ");
	return `\nStill running: ${listed}${runs.length > 4 ? `, +${runs.length - 4} more` : ""}. Read finished result files now; remaining runs arrive on their own.`;
}
const formatLiveActiveRunsFooter = () => formatActiveRunsFooter(monitor.getRuns().filter((r) => isRunActiveStatus(r.status)).map((r) => { const l = statusLabel(r); return { id: r.id, agent: r.agent, label: r.label, ...(l === "queued" ? { queued: true } : l === "starting" ? { starting: true } : {}) }; }));
const invokeListeners = <T>(ls: Iterable<(a: T) => void>, a: T) => { for (const fn of ls) try { fn(a); } catch {} };

// --- Runtime factory ---
export function createRuntime(pi: ExtensionAPI, configPath: string): SubagentRuntime {
	const backgroundQueue = new BackgroundTaskQueue();
	let compactionInFlight = false, heldCompletions: CompletionMessageItem[] = [], heldChildMessages: Array<{ content: string; details: { fromRunId: number; fromAgent: string } }> = [];
	const runDeliveries = new Map<number, "background" | "await">(), deferredRuns = new Set<number>(), retainedSessionDirs = new Set<string>();
	const retainedFlatSessions = new Map<string, { sessionDir: string; sessionId: string }>(), activeRunLocks = new Map<number, DirectoryOccupancyLock>();
	const flatKey = (dir: string, id: string) => `${comparablePath(dir)}|${id}`;
	const sendResultMessage = (items: CompletionMessageItem[], suffix: string, deliverAs: "nextTurn" | "steer", triggerTurn: boolean) => {
		const totals = perModelTotals(items), resultFiles = items.flatMap((i) => (i.resultFile ? [i.resultFile] : []));
		const details = totals || resultFiles.length ? { ...(totals ? { totals } : {}), ...(resultFiles.length ? { resultFiles } : {}) } : undefined;
		pi.sendMessage({ customType: "subagent-result", content: formatCompletionMessage(items) + suffix, display: true, ...(details ? { details } : {}) }, { deliverAs, triggerTurn });
	};
	const sendNextTurn = (items: CompletionMessageItem[]) => { if (runtime.sessionActive && items.length) sendResultMessage(items, "", "nextTurn", false); };
	const notifyAny = (runId: number | undefined) => { if (runtime.anySettledListeners.size) invokeListeners([...runtime.anySettledListeners], runId); };

	const runtime: SubagentRuntime = {
		configPath, backgroundQueue, getActiveTools: () => pi.getActiveTools(), getToolInfos: () => pi.getAllTools(),
		activateRunTools: () => {
			try {
				if (typeof pi.setActiveTools !== "function") return;
				const active = pi.getActiveTools?.();
				if (!Array.isArray(active)) return;
				const registered = new Set((pi.getAllTools?.() ?? []).map((tool) => tool.name));
				const missing = RUN_TOOL_NAMES.filter((name) => registered.has(name) && !active.includes(name));
				if (missing.length) pi.setActiveTools([...active, ...missing]);
			} catch {}
		},
		sessionActive: true, suppressCompletions: false, get isCompacting() { return compactionInFlight; },
		recordCancellation: (runIds, stats) => {
			if (!runIds.length) return;
			let display = true; if (stats) try { pi.appendEntry(CANCELLATION_STATS_ENTRY, stats); display = false; } catch {}
			pi.sendMessage({ customType: "subagent-cancelled", content: `Parent cancellation stopped runs ${runIds.map((id) => `#${id}`).join(", ")}. Do not restart cancelled work unless the user requests it. Partial edits and retained integration artifacts may remain; inspect them only if continuing the task.`, display, details: { runIds } }, { deliverAs: "nextTurn", triggerTurn: false });
		},
		discardCompletions: (preserveDeferred = false) => { runtime.completionBatcher.dispose(); heldCompletions = []; heldChildMessages = []; runDeliveries.clear(); if (!preserveDeferred) deferredRuns.clear(); },
		deferPendingCompletions: () => { const p = [...heldCompletions, ...runtime.completionBatcher.dispose()]; heldCompletions = []; sendNextTurn(p); return p.length; },
		deferRunDelivery: (id) => (deferredRuns.has(id) ? false : (deferredRuns.add(id), true)),
		releaseRunDelivery: (id) => { runDeliveries.delete(id); deferredRuns.delete(id); },
		sendCompletionGroup: (items) => {
			if (!runtime.sessionActive || runtime.suppressCompletions || !items.length) return;
			runtime.completionBatcher.flush();
			if (compactionInFlight) { heldCompletions.push(...items); return; }
			sendResultMessage(items, formatLiveActiveRunsFooter(), "steer", true);
			notifyAny(items.find((e) => e.runId !== undefined)?.runId);
		},
		sendChildMessage: (content, details) => {
			if (!runtime.sessionActive || runtime.suppressCompletions) return;
			if (compactionInFlight) { heldChildMessages.push({ content, details }); return; }
			pi.sendMessage({ customType: "subagent-message", content, display: true, details }, { deliverAs: "steer", triggerTurn: true });
		},
		claimRunDelivery: (id, route) => { runDeliveries.set(id, route); },
		publishRunCompletion: (id, item, immediate) => {
			const mat = () => (typeof item === "function" ? item() : item);
			if (deferredRuns.delete(id)) { runDeliveries.delete(id); sendNextTurn([mat()]); return; }
			if (runtime.suppressCompletions) { runDeliveries.delete(id); return; }
			if (runDeliveries.get(id) === "await") { notifyAny(id); return; }
			runDeliveries.delete(id); const resolved = mat();
			if (immediate) runtime.sendCompletionGroup([resolved]); else { runtime.completionBatcher.push(resolved); notifyAny(id); }
		},
		completeAwaitDelivery: (ids) => { for (const id of ids) if (runDeliveries.get(id) === "await") runDeliveries.delete(id); },
		releaseAwaitToBackground: (ids) => { for (const id of ids) if (runDeliveries.get(id) === "await" && !runtime.settledRuns.has(id)) runDeliveries.set(id, "background"); },
		completionBatcher: undefined as unknown as CompletionBatcher<CompletionMessageItem>,
		settledRuns: new Map(), settledListeners: new Map(), anySettledListeners: new Set(), threads: new Map(),
		shutdownHooks: [],
		retainSession: ({ sessionDir, sessionId }) => {
			if (!sessionDir) return;
			if (isFlatSessionsContainer(sessionDir)) { if (sessionId) retainedFlatSessions.set(flatKey(sessionDir, sessionId), { sessionDir, sessionId }); } else retainedSessionDirs.add(sessionDir);
		},
		registerRunLock: (id, lock) => { activeRunLocks.get(id)?.release(); activeRunLocks.set(id, lock); },
		releaseRunLock: (id) => { const l = activeRunLocks.get(id); if (l) { activeRunLocks.delete(id); l.release(); } },
		resultFiles: new Set(), retainResultFile: (p) => { if (p) runtime.resultFiles.add(p); }, notifiedSharedFallbackDirs: new Set(),
		retireThreadSession: (t) => {
			t.retired = true; if (!t.sessionDir) return;
			const { sessionDir, sessionId } = t;
			try { removeSessionArtifact(sessionDir, sessionId); if (isFlatSessionsContainer(sessionDir)) { if (sessionId) retainedFlatSessions.delete(flatKey(sessionDir, sessionId)); } else retainedSessionDirs.delete(sessionDir); t.sessionDir = t.sessionId = undefined; } catch {}
		},
		emitEvent: (channel, data) => { try { pi.events?.emit(channel, data); } catch {} },
		registerRunResult: (id, result) => { runtime.settledRuns.set(id, result); const ls = runtime.settledListeners.get(id); if (ls) { runtime.settledListeners.delete(id); invokeListeners(ls, result); } },
		shutdown: async () => {
			if (!runtime.sessionActive) return;
			runtime.sessionActive = false;
			const all = [...runtime.threads.values()], interrupting: SubagentThread[] = [];
			for (const t of all) { if (t.lifecycleOperation === "settle") continue; t.lifecycleVersion++; t.lifecycleOperation = "stop"; if (!t.retired && isLiveState(t.state)) { interrupting.push(t); t.state = "stopped"; } }
			runtime.completionBatcher.dispose(); heldCompletions = []; heldChildMessages = []; compactionInFlight = false; runtime.backgroundQueue.cancelAll();
			await Promise.all([...interrupting.map((t) => t.control.stop("Parent session shut down").catch(() => undefined)), ...all.map((t) => t.generationCompletion?.catch(() => undefined)), runtime.backgroundQueue.waitForIdle()]);
			await Promise.all(all.filter((t) => t.worktree && t.worktree.state === "active").map((t) => t.worktree!.discard().catch(() => undefined)));
			const dels: Array<Promise<unknown>> = [
				...[...retainedSessionDirs].filter((d) => !isFlatSessionsContainer(d)).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)),
				...[...runtime.resultFiles].map((f) => rm(f, { force: true }).catch(() => undefined)),
			];
			for (const e of retainedFlatSessions.values()) try { removeSessionArtifact(e.sessionDir, e.sessionId); } catch {}
			await Promise.all([...dels, Promise.allSettled(runtime.shutdownHooks.map((h) => h()))]);
			for (const l of activeRunLocks.values()) l.release(); activeRunLocks.clear();
			for (const t of runtime.threads.values()) if (t.worktree) releaseWorktreeLock(t.worktree.tempDir);
			pruneEmptyProjectDirs(getSubagentsRoot(runtime.configPath));
			for (const c of [runtime.settledRuns, runtime.settledListeners, runtime.anySettledListeners, runDeliveries, deferredRuns, retainedSessionDirs, retainedFlatSessions, runtime.resultFiles, runtime.notifiedSharedFallbackDirs, runtime.threads]) c.clear();
			runtime.shutdownHooks = []; monitor.clear();
		},
	};
	pi.on("session_before_compact", () => { compactionInFlight = true; });
	const releaseHeld = () => {
		runtime.completionBatcher.flush(); compactionInFlight = false;
		if (heldCompletions.length) { const items = heldCompletions; heldCompletions = []; runtime.sendCompletionGroup(items); }
		if (heldChildMessages.length) { const msgs = heldChildMessages; heldChildMessages = []; for (const m of msgs) runtime.sendChildMessage(m.content, m.details); }
	};
	pi.on("session_compact", releaseHeld);
	pi.on("session_compact_failed", (event) => {
		if (event?.aborted) {
			compactionInFlight = false; runtime.deferPendingCompletions();
			if (heldChildMessages.length) { const msgs = heldChildMessages; heldChildMessages = []; if (runtime.sessionActive && !runtime.suppressCompletions) for (const m of msgs) pi.sendMessage({ customType: "subagent-message", content: m.content, display: true, details: m.details }, { deliverAs: "nextTurn", triggerTurn: false }); }
			return;
		}
		releaseHeld();
	});
	runtime.completionBatcher = createCompletionBatcher<CompletionMessageItem>({ emit: runtime.sendCompletionGroup });
	return runtime;
}

// --- Per-run message log ---
const RUN_MESSAGE_TEXT_MAX_BYTES = 4 * 1024, RUN_MESSAGES_MAX = 50;
let runMessageSeq = 0;
/** Logs one outgoing message on its run: the text is capped at 4 KiB and the oldest entries are dropped beyond 50. */
export function appendRunMessage(thread: SubagentThread, message: Omit<RunMessage, "id" | "sentAt">): RunMessage {
	const clipped = truncateUtf8Bytes(message.text, RUN_MESSAGE_TEXT_MAX_BYTES);
	const record: RunMessage = { ...message, id: `m${++runMessageSeq}`, sentAt: Date.now(), text: clipped.truncated ? `${clipped.text}\n…(truncated at 4 KiB)` : clipped.text };
	(thread.messages ??= []).push(record);
	if (thread.messages.length > RUN_MESSAGES_MAX) thread.messages.splice(0, thread.messages.length - RUN_MESSAGES_MAX);
	monitor.touch(); return record;
}
/** Moves a logged message to `state` when the delivery rules allow it; a message that reached a final state never changes. */
export function setRunMessageState(thread: SubagentThread, id: string, state: RunMessageState, note?: string): boolean {
	const record = thread.messages?.find((m) => m.id === id);
	if (!record || !canChangeRunMessageState(record.state, state)) return false;
	record.state = state; record.note = note; monitor.touch(); return true;
}
/** Steers a live run and logs the message on its thread; a refusal is recorded as rejected before the error is rethrown. */
export async function steerThread(thread: SubagentThread, text: string, source: RunMessageSource, runId?: number): Promise<SteeringReceipt> {
	const record = appendRunMessage(thread, { kind: "steer", source, text, state: "buffered", ...(runId !== undefined ? { runId } : {}) });
	try {
		const receipt = await thread.control.steer(text, (status) => { setRunMessageState(thread, record.id, status.state, status.note); });
		thread.lastSteering = { ...receipt, message: formatTaskSummary(text, 160, false), messageId: record.id };
		if (receipt.disposition !== "buffered") setRunMessageState(thread, record.id, receipt.disposition);
		return receipt;
	} catch (error) { setRunMessageState(thread, record.id, "rejected", errorMessage(error)); throw error; }
}

// --- Destructive stop ---
export function parseExactRunId(raw: string | undefined): number | undefined { const s = raw?.trim().replace(/^#/u, "").trim() ?? "", n = /^[1-9]\d*$/u.test(s) ? Number(s) : Number.NaN; return Number.isSafeInteger(n) ? n : undefined; }
export async function stopThreads(runtime: SubagentRuntime, targets: readonly number[], reason: string) {
	const claimed = targets.flatMap((runId) => {
		const thread = runtime.threads.get(runId); if (!thread || thread.retired) return [];
		const prev = thread.state, wasQ = prev === "queued", wasAct = isActiveThread(thread), wasSettle = thread.lifecycleOperation === "settle", ver = ++thread.lifecycleVersion;
		Object.assign(thread, { lifecycleOperation: "stop" as const, retired: true, state: "stopped" as const, waitingFor: undefined });
		runtime.releaseRunDelivery(runId);
		const completion = thread.generationCompletion; let releaseQ!: () => void;
		thread.generationCompletion = Promise.allSettled([completion, new Promise<void>((r) => { releaseQ = r; })]).then(() => undefined);
		return [{ runId, thread, run: monitor.findRun(runId), prev, wasQ, wasAct, wasSettle, controller: thread.queueController, completion, releaseQ, ver }];
	});
	const intrs = claimed.map(({ runId, thread, controller, completion, wasSettle }) => {
		const stopping = thread.control.stop(reason).catch(() => undefined);
		runtime.backgroundQueue.cancel(controller);
		const childFinished = Promise.allSettled([stopping, completion]);
		return { stopping, childFinished, ready: wasSettle ? Promise.resolve(true) : quiesced(childFinished), captureElapsed: quiesced(stopping).then(() => { thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs; }) };
	});
	const outcomes = await Promise.all(claimed.map(async (c, i) => {
		const { runId, thread, run, prev, wasQ, wasAct, wasSettle, controller, completion, releaseQ, ver } = c, intr = intrs[i]!;
		await intr.captureElapsed; const ready = await intr.ready;
		if (thread.queueController === controller) thread.queueController = undefined;
		let stoppedResult: SingleResult | undefined, retainedId: string | undefined, pendingId: string | undefined, wrotePending = false;
		let finDone: Promise<WorktreeFinalization | undefined> = Promise.resolve(undefined), leaseSettled = ready;
		if (!runtime.settledRuns.has(runId)) {
			const prior = thread.lastResult, aborted = { exitCode: 1, stopReason: "aborted" as const, errorMessage: reason, runId };
			stoppedResult = wasSettle && prior ? { ...prior, runId } : prior ? { ...prior, ...aborted }
				: { agent: thread.agentName, task: thread.task, messages: [], stderr: reason, usage: run?.usage ?? emptyUsage(), model: run?.model, thinking: run?.thinking, projectCwd: thread.cwd, isolation: thread.isolation, ...aborted };
			const wt = thread.worktree; let fin: WorktreeFinalization | undefined;
			try { const runFin = () => thread.finalizeIsolation(stoppedResult); finDone = ready ? runFin() : intr.childFinished.then(runFin); if (ready && await quiesced(finDone)) fin = await finDone; } catch {}
			if (fin === undefined && thread.isolation === "worktree" && wt) {
				leaseSettled = false;
				stoppedResult.integrationStatus = "pending"; stoppedResult.integrationWorktreePath = wt.worktreePath;
				await persistRecoveryRecords(runtime.configPath, [recoveryRecordFromFinalization(runId, { status: "retained", integrated: false, hadChanges: false, error: PENDING_STOP_RECOVERY_ERROR, ...(existsSync(wt.worktreePath) ? { worktreePath: wt.worktreePath } : {}), ...(existsSync(wt.patchPath) ? { patchPath: wt.patchPath } : {}) }, thread.durableId, Date.now(), wt.originalRoot)]).catch(() => undefined);
				wrotePending = true; pendingId = `#${runId}`;
			} else if (fin?.status === "retained" && !fin.integrated) retainedId = `#${runId}`;
			runtime.registerRunResult(runId, stoppedResult); thread.lastResult = stoppedResult;
			runtime.emitEvent("pi-subagents:run_settled", { runId, agent: stoppedResult.agent, status: wasSettle && !isFailedResult(stoppedResult) ? "completed" : "cancelled", model: stoppedResult.model, thinking: stoppedResult.thinking, isolation: stoppedResult.isolation, integrationStatus: stoppedResult.integrationStatus, elapsedMs: thread.elapsedMs, usage: { ...stoppedResult.usage } });
		}
		if (leaseSettled) clearThreadLease(runtime, runId);
		monitor.removeRun(runId); if (ready) runtime.retireThreadSession(thread);
		void Promise.allSettled([intr.stopping, completion, finDone]).then(async ([, , fin]) => {
			if (wrotePending && fin.status === "fulfilled" && fin.value !== undefined) await removeRecoveryRecord(runtime.configPath, thread.durableId, PENDING_STOP_RECOVERY_ERROR).catch(() => undefined);
			if (!ready) runtime.retireThreadSession(thread);
			clearThreadLease(runtime, runId);
			runtime.releaseRunLock(runId);
			if (thread.lifecycleVersion === ver && thread.lifecycleOperation === "stop") thread.lifecycleOperation = undefined;
			releaseQ();
		});
		return { runId, stoppedLabel: `#${runId} ${thread.agentName}${wasQ ? " (queued)" : wasSettle ? " (already finished; result kept)" : wasAct ? "" : ` (${prev})`}`, retainedId, pendingId, stoppedResult };
	}));
	const completionResults = outcomes.flatMap((o) => (o.stoppedResult ? [o.stoppedResult] : []));
	const recoveryPaths = completionResults.filter((r) => r.integrationStatus === "retained").flatMap((r) => [r.integrationPatchPath, r.integrationWorktreePath].filter((v): v is string => Boolean(v)));
	return {
		stopped: outcomes.map((o) => o.stoppedLabel), stoppedIds: outcomes.map((o) => o.runId),
		retainedIntegration: outcomes.flatMap((o) => (o.retainedId ? [o.retainedId] : [])),
		pendingIntegration: outcomes.flatMap((o) => (o.pendingId ? [o.pendingId] : [])),
		completionResults,
		recoveryPaths,
	};
}

// --- Unified cancellation hooks ---
const cancellations = new WeakMap<SubagentRuntime, { done: Promise<void>; notifyParent: boolean }>();
export const isSettlingThread = (t: SubagentThread): boolean => !t.retired && t.lifecycleOperation === "settle";
const formatStoppedRun = (rt: SubagentRuntime, t: SubagentThread, label?: string) => {
	const r = rt.settledRuns.get(t.id);
	return [`#${t.id} ${t.agentName}`, label ?? monitor.findRun(t.id)?.label ?? runLabel(t.task, { cwd: t.cwd }), formatDuration(t.elapsedMs), r?.model && formatTaskSummary(r.model, 60, false), r && formatUsage(r.usage), r?.integrationStatus !== undefined && formatWorktreeStatus(r.integrationStatus, r.integrationApplied)].filter(Boolean).join(" · ");
};
export function cancelActiveWork(runtime: SubagentRuntime, reason: string, { context, notifyParent = true }: { context?: Pick<ExtensionContext, "mode" | "ui">; notifyParent?: boolean } = {}): Promise<void> {
	const existing = cancellations.get(runtime);
	if (existing && (notifyParent || !existing.notifyParent)) return existing.done;
	runtime.suppressCompletions = true;
	const deferredCount = notifyParent ? runtime.deferPendingCompletions() : 0;
	runtime.discardCompletions(notifyParent);
	const threads = [...runtime.threads.values()], newlyDeferred = notifyParent ? threads.filter(isSettlingThread).filter((t) => runtime.deferRunDelivery(t.id)) : [];
	const active = threads.filter((t) => isLiveThread(t) && !(notifyParent && isSettlingThread(t))), ids = active.map((t) => t.id);
	const labels = new Map(active.map((t) => [t.id, monitor.findRun(t.id)?.label]));
	// A user-initiated cancel also sweeps finished rows so Esc always clears the widget, even with nothing left to stop.
	const runCount = plural(ids.length, "subagent run"), idList = ids.map((id) => `#${id}`).join(", "), shouldPrune = ids.length > 0 || notifyParent;
	if (shouldPrune) monitor.beginTurn();
	const entry = existing ?? { done: Promise.resolve(), notifyParent }; entry.notifyParent = notifyParent;
	const stopping = stopThreads(runtime, ids, reason).then(() => {
		if (shouldPrune) monitor.beginTurn();
		if (entry.notifyParent && runtime.sessionActive && ids.length) runtime.recordCancellation(ids, context?.mode === "tui" ? [`Stopped ${runCount}`, ...active.map((t) => formatStoppedRun(runtime, t, labels.get(t.id)))] : undefined);
	});
	const done: Promise<void> = (existing ? Promise.all([existing.done.catch(() => undefined), stopping]) : stopping).then(() => undefined).finally(() => { if (entry.done === done) { runtime.discardCompletions(entry.notifyParent); runtime.suppressCompletions = false; cancellations.delete(runtime); } });
	entry.done = done; cancellations.set(runtime, entry);
	if (runtime.sessionActive && context?.mode === "tui") {
		const notice = notifyParent
			? [ids.length && `Stopping ${runCount} · ${idList}`, ...newlyDeferred.map((t) => `#${t.id} ${t.agentName} finished and is ${t.isolation === "worktree" ? "applying worktree changes" : "finalizing its result"}.`), deferredCount && `${plural(deferredCount, "completed subagent result")} ready for your next message.`].filter(Boolean).join("\n")
			: ids.length ? `Switching branches stopped ${runCount} (${idList}); ${ids.length === 1 ? "its result was" : "their results were"} discarded.` : "";
		if (notice) safeNotify(context.ui, notice, "info");
	}
	return done;
}
export function registerCancellationHooks(pi: ExtensionAPI, runtime: SubagentRuntime): (reason: string, opts?: { context?: ExtensionContext; notifyParent?: boolean }) => Promise<void> {
	pi.registerEntryRenderer<string[]>(CANCELLATION_STATS_ENTRY, (e, _o, theme) => (Array.isArray(e.data) && e.data.length ? new Text([theme.bold(e.data[0]!), ...e.data.slice(1)].join("\n"), 0, 0) : undefined));
	const cancel = (reason: string, opts: { context?: ExtensionContext; notifyParent?: boolean } = {}) => cancelActiveWork(runtime, reason, opts);
	pi.on("agent_settled", (e, ctx) => (e.aborted ? cancel("Parent run was cancelled.", { context: ctx }) : undefined));
	pi.on("session_before_tree", (_e, ctx) => cancel("Parent navigated to another conversation branch.", { context: ctx, notifyParent: false }));
	return cancel;
}

// --- In-turn await delivery ---
const missingNote = (id: number) => `run #${id} was removed before its result was recorded (cancelled or session ended)`;
const abortNote = (id: number) => `Parent wait cancelled for run #${id}; unfinished child work is stopped automatically.`;
export async function awaitRunResultsAndFinalize(
	runtime: SubagentRuntime, runIds: number[], signal: AbortSignal | undefined, fallbackCwd: string,
	ctx: Pick<ExtensionContext, "mode" | "ui">, options: { mode?: "all" | "first"; onProgress?: (text: string) => void } = {},
): Promise<{ text: string; backgroundIds: number[] }> {
	if (!runIds.length) return { text: "", backgroundIds: [] };
	const mode = options.mode ?? "all", fmt = (o: { result?: SingleResult; note?: string }) => (o.result ? formatRuntimeCompletionBlock(runtime, o.result, fallbackCwd) : (o.note ?? "(no outcome)"));
	let progressUnsub: (() => void) | undefined;
	if (options.onProgress) {
		let last: string | undefined;
		const prefix = mode === "first" && runIds.length > 1 ? `Waiting for first of ${runIds.length} runs` : `Waiting in-turn on ${runIds.length} run${runIds.length === 1 ? "" : "s"}`;
		const emit = () => { const text = `${prefix} · ${runIds.map((id) => { const s = runtime.settledRuns.get(id), l = s ? undefined : monitor.findRun(id); return `#${id} ${s ? (isFailedResult(s) ? "failed" : "done") : l ? statusLabel(l) : "…"}`; }).join(", ")}`; if (text !== last) { last = text; options.onProgress!(text); } };
		progressUnsub = monitor.subscribe(emit); emit();
	}
	const watch = <T>(ids: readonly number[], setup: (finish: (v: T) => void) => { onSettled: (id: number, r: SingleResult) => void; onMissing: (id: number) => void; onAbort: () => void; onExternal?: (id: number | undefined) => void }) =>
		new Promise<T>((resolve) => {
			let done = false;
			const unsubs: Array<() => void> = [], missingTimers = new Map<number, ReturnType<typeof setTimeout>>(), missingHandled = new Set<number>();
			const finish = (v: T) => { if (done) return; done = true; unsubs.forEach((u) => u()); missingTimers.forEach((t) => clearTimeout(t)); missingTimers.clear(); signal?.removeEventListener("abort", h.onAbort); resolve(v); };
			const h = setup(finish);
			for (const id of ids) {
				const l = (r: SingleResult) => h.onSettled(id, r);
				let set = runtime.settledListeners.get(id); if (!set) runtime.settledListeners.set(id, (set = new Set())); set.add(l);
				unsubs.push(() => { const cur = runtime.settledListeners.get(id); if (cur) { cur.delete(l); if (!cur.size) runtime.settledListeners.delete(id); } });
			}
			if (h.onExternal) { const onAny = (id: number | undefined) => { if (!runtime.suppressCompletions) h.onExternal!(id); }; runtime.anySettledListeners.add(onAny); unsubs.push(() => runtime.anySettledListeners.delete(onAny)); }
			const onMonitor = () => {
				for (const id of ids) {
					if (done) return;
					const s = runtime.settledRuns.get(id); if (s) { h.onSettled(id, s); continue; }
					if (!monitor.findRun(id) && !missingTimers.has(id) && !missingHandled.has(id)) missingTimers.set(id, setTimeout(() => { missingTimers.delete(id); if (done) return; const late = runtime.settledRuns.get(id); if (late) h.onSettled(id, late); else { missingHandled.add(id); h.onMissing(id); } }, 0));
				}
			};
			unsubs.push(monitor.subscribe(onMonitor));
			if (signal?.aborted) h.onAbort(); else { signal?.addEventListener("abort", h.onAbort, { once: true }); onMonitor(); }
		});
	try {
		let outcome: { text: string; backgroundIds: number[] };
		if (mode === "all") {
			const map = new Map<number, { result?: SingleResult; note?: string }>(), pending: number[] = [];
			for (const id of runIds) { const r = runtime.settledRuns.get(id); if (r) map.set(id, { result: r }); else pending.push(id); }
			if (pending.length) await watch<void>(pending, (finish) => {
				const rec = (id: number, o: { result?: SingleResult; note?: string }) => { if (!map.has(id)) map.set(id, o); if (pending.every((p) => map.has(p))) finish(); };
				return { onSettled: (id, result) => rec(id, { result }), onMissing: (id) => rec(id, { note: missingNote(id) }), onAbort: () => { for (const id of pending) rec(id, { note: abortNote(id) }); } };
			});
			outcome = { text: runIds.map((id) => fmt(map.get(id)!)).join("\n\n"), backgroundIds: [] };
		} else {
			const ownIds = new Set(runIds), removed = new Set<number>();
			const wake = await watch<{ kind: "abort" | "own" } | { kind: "external"; runId: number | undefined }>(runIds, (finish) => ({ onSettled: () => finish({ kind: "own" }), onMissing: (id) => { removed.add(id); finish({ kind: "own" }); }, onAbort: () => finish({ kind: "abort" }), onExternal: (id) => finish(id !== undefined && ownIds.has(id) ? { kind: "own" } : { kind: "external", runId: id }) }));
			if (signal?.aborted || wake.kind === "abort") outcome = { text: runIds.map(abortNote).join("\n\n"), backgroundIds: [] };
			else {
				const done: Array<{ runId: number; result?: SingleResult; note?: string }> = [], backgroundIds: number[] = [];
				for (const id of runIds) { const s = runtime.settledRuns.get(id); if (s) done.push({ runId: id, result: s }); else if (removed.has(id)) done.push({ runId: id, note: missingNote(id) }); else backgroundIds.push(id); }
				if (done.length) runtime.completeAwaitDelivery(done.map((e) => e.runId));
				if (backgroundIds.length) runtime.releaseAwaitToBackground(backgroundIds);
				runtime.completionBatcher.flush();
				if (done.length) outcome = { text: done.map(fmt).join("\n\n") + formatLiveActiveRunsFooter(), backgroundIds };
				else {
					const handed = backgroundIds.map((id) => { const t = runtime.threads.get(id); return t ? `#${id} ${t.agentName}` : `#${id}`; }).join(", "), ext = wake.kind === "external" && wake.runId !== undefined;
					outcome = { text: `${ext ? `Run #${wake.runId}` : "Another subagent run"} finished; continuing ${handed} in the background so you can read ${ext ? `#${wake.runId}` : "it"} now. Remaining runs arrive on their own.`, backgroundIds };
				}
			}
		}
		if (signal?.aborted) await cancelActiveWork(runtime, "Parent run was cancelled.", { context: ctx });
		else if (mode === "all") runtime.completeAwaitDelivery(runIds);
		return outcome;
	} finally { progressUnsub?.(); }
}
