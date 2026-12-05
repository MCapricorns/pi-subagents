/** Shared per-session runtime state for pi-subagents. */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { rm } from "node:fs/promises";
import type { ThinkingLevel } from "../configuration/config.ts";
import { BackgroundTaskQueue } from "../execution/background.ts";
import type { RunControl, SteeringReceipt } from "../execution/run-control.ts";
import { getSubagentsRoot, removeSessionArtifact, type SingleResult } from "../execution/spawn.ts";
import { comparablePath, isFlatSessionsContainer } from "../isolation/managed-paths.ts";
import { pruneEmptyProjectDirs, type DirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { releaseWorktreeLock, type IsolationMode, type WorktreeFinalization, type WorktreeIsolation } from "../isolation/worktree.ts";
import { isRunActiveStatus, monitor, statusLabel } from "../presentation/monitor.ts";
import { createCompletionBatcher, formatActiveRunsFooter, formatCompletionMessage, perModelTotals, type CompletionBatcher, type CompletionMessageItem } from "./completion.ts";

export const CANCELLATION_STATS_ENTRY = "subagent-cancellation-stats";
export type ThreadState = "queued" | "running" | "interrupting" | "completed" | "failed" | "stopped";
export type ThreadLifecycleOperation = "stop" | "settle";

export interface SubagentThread {
	id: number; generation: number; durableId?: string;
	agentName: string; task: string;
	cwd: string; parentCwd?: string; executionCwd: string;
	thinkingLevel?: ThinkingLevel; isolation: IsolationMode; worktree?: WorktreeIsolation;
	state: ThreadState; control: RunControl;
	lastSteering?: SteeringReceipt & { message: string };
	queueController?: AbortController; generationCompletion: Promise<void>;
	lifecycleVersion: number; lifecycleOperation?: ThreadLifecycleOperation;
	sessionId?: string; sessionDir?: string;
	elapsedMs: number; lastResult?: SingleResult;
	retired?: boolean; waitingFor?: string;
	finalizeIsolation: (generation: number, result?: SingleResult) => Promise<WorktreeFinalization | undefined>;
}

export interface SubagentRuntime {
	configPath: string; backgroundQueue: BackgroundTaskQueue;
	getActiveTools: () => string[]; getToolInfos: () => ToolInfo[];
	sessionActive: boolean; suppressCompletions: boolean;
	discardCompletions: (preserveDeferred?: boolean) => void;
	deferPendingCompletions: () => number;
	deferRunDelivery: (runId: number) => boolean;
	releaseRunDelivery: (runId: number) => void;
	recordCancellation: (runIds: number[], stats?: string[]) => void;
	sendCompletionGroup: (items: CompletionMessageItem[]) => void;
	claimRunDelivery: (runId: number, route: "background" | "await") => void;
	publishRunCompletion: (runId: number, item: CompletionMessageItem | (() => CompletionMessageItem), immediate: boolean) => void;
	completeAwaitDelivery: (runIds: readonly number[]) => void;
	releaseAwaitToBackground: (runIds: readonly number[]) => void;
	completionBatcher: CompletionBatcher<CompletionMessageItem>;
	settledRuns: Map<number, SingleResult>;
	settledListeners: Map<number, Set<(result: SingleResult) => void>>;
	anySettledListeners: Set<(runId: number | undefined) => void>;
	registerRunResult: (runId: number, result: SingleResult) => void;
	threads: Map<number, SubagentThread>;
	shutdownHooks: Array<() => Promise<void> | void>;
	sessionDirs: Set<string>; swarmProjects: Set<string>; swarmSessions: Set<string>;
	retainSession: (result: Pick<SingleResult, "sessionDir" | "sessionId">) => void;
	registerRunLock: (runId: number, lock: DirectoryOccupancyLock) => void;
	releaseRunLock: (runId: number) => void;
	resultFiles: Set<string>; retainResultFile: (path: string) => void;
	notifiedSharedFallbackDirs: Set<string>;
	retireThreadSession: (thread: SubagentThread) => void;
	shutdown: () => Promise<void>;
}

export function formatLiveActiveRunsFooter(): string {
	return formatActiveRunsFooter(monitor.getRuns().filter((r) => isRunActiveStatus(r.status)).map((r) => {
		const l = statusLabel(r);
		return { id: r.id, agent: r.agent, label: r.label, ...(l === "queued" ? { queued: true } : l === "starting" ? { starting: true } : {}) };
	}));
}

function invokeListeners<T>(listeners: Iterable<(arg: T) => void>, arg: T): void {
	for (const fn of listeners) { try { fn(arg); } catch { /* listener errors must not disrupt delivery */ } }
}

export function createRuntime(pi: ExtensionAPI, configPath: string): SubagentRuntime {
	const backgroundQueue = new BackgroundTaskQueue();
	// Hold completion delivery across compaction so summaries never swallow finished results.
	let compactionInFlight = false;
	let heldCompletions: CompletionMessageItem[] = [];
	const runDeliveries = new Map<number, "background" | "await">();
	const deferredRuns = new Set<number>();
	const retainedFlatSessions = new Map<string, { sessionDir: string; sessionId: string }>();
	const activeRunLocks = new Map<number, DirectoryOccupancyLock>();
	const flatKey = (dir: string, id: string): string => `${comparablePath(dir)}|${id}`;

	const sendResultMessage = (items: CompletionMessageItem[], suffix: string, deliverAs: "nextTurn" | "steer", triggerTurn: boolean): void => {
		const totals = perModelTotals(items);
		const resultFiles = items.flatMap((i) => (i.resultFile ? [i.resultFile] : []));
		const details = totals || resultFiles.length > 0 ? { ...(totals ? { totals } : {}), ...(resultFiles.length > 0 ? { resultFiles } : {}) } : undefined;
		pi.sendMessage({ customType: "subagent-result", content: formatCompletionMessage(items) + suffix, display: true, ...(details ? { details } : {}) }, { deliverAs, triggerTurn });
	};
	const sendNextTurn = (items: CompletionMessageItem[]): void => { if (runtime.sessionActive && items.length > 0) sendResultMessage(items, "", "nextTurn", false); };
	const notifyAnySettled = (runId: number | undefined): void => { if (runtime.anySettledListeners.size > 0) invokeListeners([...runtime.anySettledListeners], runId); };

	const runtime: SubagentRuntime = {
		configPath, backgroundQueue,
		getActiveTools: () => pi.getActiveTools(),
		getToolInfos: () => pi.getAllTools(),
		sessionActive: true, suppressCompletions: false,
		recordCancellation: (runIds, stats) => {
			if (!runIds.length) return;
			let display = true;
			if (stats) { try { pi.appendEntry(CANCELLATION_STATS_ENTRY, stats); display = false; } catch { /* keep receipt visible */ } }
			pi.sendMessage({
				customType: "subagent-cancelled",
				content: `Parent cancellation stopped runs ${runIds.map((id) => `#${id}`).join(", ")}. Do not restart cancelled work unless the user requests it. Partial edits and retained integration artifacts may remain; inspect them only if continuing the task.`,
				display, details: { runIds },
			}, { deliverAs: "nextTurn", triggerTurn: false });
		},
		discardCompletions: (preserveDeferred = false) => {
			runtime.completionBatcher.dispose();
			heldCompletions = [];
			runDeliveries.clear();
			if (!preserveDeferred) deferredRuns.clear();
		},
		deferPendingCompletions: () => {
			const pending = [...heldCompletions, ...runtime.completionBatcher.dispose()];
			heldCompletions = [];
			sendNextTurn(pending);
			return pending.length;
		},
		deferRunDelivery: (runId) => (deferredRuns.has(runId) ? false : (deferredRuns.add(runId), true)),
		releaseRunDelivery: (runId) => { runDeliveries.delete(runId); deferredRuns.delete(runId); },
		sendCompletionGroup: (items) => {
			if (!runtime.sessionActive || runtime.suppressCompletions || items.length === 0) return;
			runtime.completionBatcher.flush();
			if (compactionInFlight) { heldCompletions.push(...items); return; }
			sendResultMessage(items, formatLiveActiveRunsFooter(), "steer", true);
			notifyAnySettled(items.find((e) => e.runId !== undefined)?.runId);
		},
		claimRunDelivery: (runId, route) => { runDeliveries.set(runId, route); },
		publishRunCompletion: (runId, item, immediate) => {
			const materialize = () => (typeof item === "function" ? item() : item);
			if (deferredRuns.delete(runId)) { runDeliveries.delete(runId); sendNextTurn([materialize()]); return; }
			if (runtime.suppressCompletions) { runDeliveries.delete(runId); return; }
			if (runDeliveries.get(runId) === "await") { notifyAnySettled(runId); return; }
			runDeliveries.delete(runId);
			const resolved = materialize();
			if (immediate) runtime.sendCompletionGroup([resolved]);
			else { runtime.completionBatcher.push(resolved); notifyAnySettled(runId); }
		},
		completeAwaitDelivery: (runIds) => { for (const id of runIds) if (runDeliveries.get(id) === "await") runDeliveries.delete(id); },
		releaseAwaitToBackground: (runIds) => { for (const id of runIds) if (runDeliveries.get(id) === "await" && !runtime.settledRuns.has(id)) runDeliveries.set(id, "background"); },
		completionBatcher: undefined as unknown as CompletionBatcher<CompletionMessageItem>,
		settledRuns: new Map(), settledListeners: new Map(), anySettledListeners: new Set(), threads: new Map(),
		shutdownHooks: [], sessionDirs: new Set(), swarmProjects: new Set(), swarmSessions: new Set(),
		retainSession: ({ sessionDir, sessionId }) => {
			if (!sessionDir) return;
			if (isFlatSessionsContainer(sessionDir)) { if (sessionId) retainedFlatSessions.set(flatKey(sessionDir, sessionId), { sessionDir, sessionId }); }
			else runtime.sessionDirs.add(sessionDir);
		},
		registerRunLock: (runId, lock) => { activeRunLocks.get(runId)?.release(); activeRunLocks.set(runId, lock); },
		releaseRunLock: (runId) => { const lock = activeRunLocks.get(runId); if (lock) { activeRunLocks.delete(runId); lock.release(); } },
		resultFiles: new Set(),
		retainResultFile: (path) => { if (path) runtime.resultFiles.add(path); },
		notifiedSharedFallbackDirs: new Set(),
		retireThreadSession: (thread) => {
			thread.retired = true;
			if (!thread.sessionDir) return;
			const { sessionDir, sessionId } = thread;
			try {
				removeSessionArtifact(sessionDir, sessionId);
				if (isFlatSessionsContainer(sessionDir)) { if (sessionId) retainedFlatSessions.delete(flatKey(sessionDir, sessionId)); }
				else runtime.sessionDirs.delete(sessionDir);
				thread.sessionDir = thread.sessionId = undefined;
			} catch { /* shutdown retries still-retained artifacts */ }
		},
		registerRunResult: (runId, result) => {
			runtime.settledRuns.set(runId, result);
			const listeners = runtime.settledListeners.get(runId);
			if (listeners) { runtime.settledListeners.delete(runId); invokeListeners(listeners, result); }
		},
		shutdown: async () => {
			if (!runtime.sessionActive) return;
			runtime.sessionActive = false;
			const shutdownThreads = [...runtime.threads.values()];
			const liveStates = new Set<ThreadState>(["queued", "running", "interrupting"]);
			// Claim stop synchronously before awaiting; settling threads keep ownership for recovery records.
			const interrupting = shutdownThreads.filter((t) => !t.retired && t.lifecycleOperation !== "settle" && liveStates.has(t.state));
			for (const t of shutdownThreads) {
				if (t.lifecycleOperation === "settle") continue;
				t.lifecycleVersion++;
				t.lifecycleOperation = "stop";
				if (!t.retired && liveStates.has(t.state)) t.state = "stopped";
			}
			runtime.completionBatcher.dispose();
			heldCompletions = [];
			compactionInFlight = false;
			runtime.backgroundQueue.cancelAll();
			await Promise.all([
				...interrupting.map((t) => t.control.stop("Parent session shut down").catch(() => undefined)),
				...shutdownThreads.map((t) => t.generationCompletion?.catch(() => undefined)),
				runtime.backgroundQueue.waitForIdle(),
			]);
			const deletions: Array<Promise<unknown>> = [
				...[...runtime.sessionDirs].filter((d) => !isFlatSessionsContainer(d)).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)),
				...[...runtime.resultFiles].map((f) => rm(f, { force: true }).catch(() => undefined)),
			];
			for (const e of retainedFlatSessions.values()) { try { removeSessionArtifact(e.sessionDir, e.sessionId); } catch { /* swept later */ } }
			await Promise.all([...deletions, Promise.allSettled(runtime.shutdownHooks.map((hook) => hook()))]);
			for (const lock of activeRunLocks.values()) lock.release();
			activeRunLocks.clear();
			for (const t of runtime.threads.values()) if (t.worktree) releaseWorktreeLock(t.worktree.tempDir);
			pruneEmptyProjectDirs(getSubagentsRoot(runtime.configPath));
			for (const c of [runtime.settledRuns, runtime.settledListeners, runtime.anySettledListeners, runDeliveries, deferredRuns, runtime.sessionDirs, runtime.swarmProjects, runtime.swarmSessions, retainedFlatSessions, runtime.resultFiles, runtime.notifiedSharedFallbackDirs, runtime.threads]) c.clear();
			runtime.shutdownHooks = [];
			monitor.clear();
		},
	};

	pi.on("session_before_compact", () => { compactionInFlight = true; });
	const releaseHeld = (): void => {
		runtime.completionBatcher.flush();
		compactionInFlight = false;
		if (!heldCompletions.length) return;
		const items = heldCompletions;
		heldCompletions = [];
		runtime.sendCompletionGroup(items);
	};
	pi.on("session_compact", releaseHeld);
	pi.on("session_compact_failed", releaseHeld);
	runtime.completionBatcher = createCompletionBatcher<CompletionMessageItem>({ emit: runtime.sendCompletionGroup });
	return runtime;
}
