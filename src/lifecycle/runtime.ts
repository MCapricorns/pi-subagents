/**
 * Shared per-session runtime state for pi-subagents.
 *
 * The extension registers dispatch, read-only status, and messaging controls
 * that share the background queue, completion batcher, active logical threads,
 * and settled-results store.
 * `createRuntime` builds those once per extension load and hands the same object
 * to every registration site, so state stays in one place without globals.
 */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { rm } from "node:fs/promises";
import { BackgroundTaskQueue } from "../execution/background.ts";
import {
	createCompletionBatcher,
	formatActiveRunsFooter,
	formatCompletionMessage,
	perModelTotals,
	type CompletionBatcher,
	type CompletionMessageItem,
} from "./completion.ts";
import { type ThinkingLevel } from "../configuration/config.ts";
import { removeThreadRecord, threadRecordFromThread, upsertThreadRecord, type ThreadRecord } from "./durable.ts";
import { isRunActiveStatus, monitor, statusLabel } from "../presentation/monitor.ts";
import type { RunControl, SteeringReceipt } from "../execution/run-control.ts";
import { getSubagentsRoot, isFailedResult, removeSessionArtifact, resolveSessionArtifactPath, type SingleResult } from "../execution/spawn.ts";
import { comparablePath, isFlatSessionsContainer } from "../isolation/managed-paths.ts";
import { pruneEmptyProjectDirs, type DirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { releaseWorktreeLock, worktreeSnapshot, type IsolationMode, type WorktreeFinalization, type WorktreeIsolation } from "../isolation/worktree.ts";

export const CANCELLATION_STATS_ENTRY = "subagent-cancellation-stats";

export type ThreadState = "queued" | "running" | "interrupting" | "parked" | "completed" | "failed" | "stopped";

export type ThreadLifecycleOperation = "stop" | "settle";

export interface SubagentThread {
	/** Stable manifest identity; display ids are local to a Pi window. */
	durableId?: string;
	id: number;
	generation: number;
	agentName: string;
	task: string;
	/** Caller-facing cwd in the original worktree. */
	cwd: string;
	/** Directory of the Pi session that dispatched this run. */
	parentCwd?: string;
	/** Actual child cwd (the equivalent path inside an isolated worktree). */
	executionCwd: string;
	thinkingLevel?: ThinkingLevel;
	isolation: IsolationMode;
	worktree?: WorktreeIsolation;
	/** Original durable evidence retained when its worktree handle is unavailable. */
	restorationRecord?: ThreadRecord;
	/** Last-activity time of the restored checkpoint. A restored thread never
	 * runs again, so rewriting its record keeps this time and the record still
	 * reaches its retention age. */
	restoredUpdatedAt?: number;
	state: ThreadState;
	control: RunControl;
	/** Last child acknowledgement; queued delivery does not prove model execution. */
	lastSteering?: SteeringReceipt & { message: string };
	queueController?: AbortController;
	/** Resolves after the child, isolation finalization, and queue work fully quiesce. */
	generationCompletion: Promise<void>;
	/** Arbitration between asynchronous settlement and destructive stop. */
	lifecycleVersion: number;
	lifecycleOperation?: ThreadLifecycleOperation;
	sessionId?: string;
	sessionDir?: string;
	elapsedMs: number;
	/** Terminal or interrupted partial result; independent of the transient monitor row. */
	lastResult?: SingleResult;
	/** Retired by a destructive stop: its session is deleted and it cannot be continued. */
	retired?: boolean;
	/** Overlapping writers this queued run waits for, e.g. `#5 (src/a.ts)`. */
	waitingFor?: string;
	/** All owners finalize under the same per-repository worktree lock. */
	finalizeIsolation: (generation: number, result?: SingleResult) => Promise<WorktreeFinalization | undefined>;
}

export interface SubagentRuntime {
	configPath: string;
	backgroundQueue: BackgroundTaskQueue;
	/** Live parent tool names from ExtensionAPI, read again for each child launch. */
	getActiveTools: () => string[];
	/** Live metadata used to filter the tools reachable by each child. */
	getToolInfos: () => ToolInfo[];
	/** False after session_shutdown; guards delivery and queue work. */
	sessionActive: boolean;
	/** Cancelling a parent must not wake it again with old child results. */
	suppressCompletions: boolean;
	discardCompletions: (preserveDeferred?: boolean) => void;
	/** Hand held completions to the next user turn and return the number queued. */
	deferPendingCompletions: () => number;
	/** Route a run that already finished its child to the next user turn, even
	 * while completions are suppressed: its result is real and must not be lost.
	 * Returns true when newly deferred, false if already deferred. */
	deferRunDelivery: (runId: number) => boolean;
	/** Release delivery bookkeeping for a run retired before normal publication. */
	releaseRunDelivery: (runId: number) => void;
	/** Show optional terminal stats and queue the cancellation receipt for the next user turn. */
	recordCancellation: (runIds: number[], stats?: string[]) => void;
	/** Resolves when the load-time durable restore pass has finished. Everything
	 * that answers "which threads exist" awaits it — the lookup tools, a fresh
	 * dispatch before it allocates a run id, and the restored-thread notice — so
	 * a reload can never report parked work as missing, or hand a new run an id a
	 * record still owns, while the manifest is being read. Resolved by default;
	 * `bootstrapDurableState` publishes the real pass. */
	durableRestore: Promise<void>;
	/** Run ids restored from the durable manifest at load; consumed by the
	 * one-time session-start notice. */
	restoredRunIds: number[];
	restoredNotified: boolean;
	/** Deliver a batch at the next safe parent turn boundary and wake an idle parent. */
	sendCompletionGroup: (items: CompletionMessageItem[]) => void;
	/** Claim the sole delivery route before a generation can settle. */
	claimRunDelivery: (runId: number, route: "background" | "await") => void;
	/** Publish a terminal completion through its claimed route. Immediate failures
	 * flush older successful batches first. Accepts a lazy builder so suppressed
	 * or awaited runs skip formatting and result artifact writes. */
	publishRunCompletion: (
		runId: number,
		item: CompletionMessageItem | (() => CompletionMessageItem),
		immediate: boolean,
	) => void;
	/** Mark awaited results as returned in the tool response. */
	completeAwaitDelivery: (runIds: readonly number[]) => void;
	/** Hand still-running awaited runs back to background delivery after an earlier run finishes. */
	releaseAwaitToBackground: (runIds: readonly number[]) => void;
	completionBatcher: CompletionBatcher<CompletionMessageItem>;
	/** Final results keyed by run id, so a dispatch with wait: true can hand the
	 * model the actual result in-turn instead of it sleeping/polling for a
	 * wake-up message. */
	settledRuns: Map<number, SingleResult>;
	settledListeners: Map<number, Set<(result: SingleResult) => void>>;
	/** Notified whenever any non-suppressed, non-deferred run publishes a completion,
	 * so concurrent interactive waiters unblock as soon as the first run finishes. */
	anySettledListeners: Set<(runId: number | undefined) => void>;
	registerRunResult: (runId: number, result: SingleResult) => void;
	/** Logical threads outlive process attempts and completed generations. */
	threads: Map<number, SubagentThread>;
	/** Session-teardown tasks that must run before runtime state is released. */
	shutdownHooks: Array<() => Promise<void> | void>;
	/** Every dedicated per-run session directory retained for this parent session. */
	sessionDirs: Set<string>;
	/** Working directories of the active Swarm mode, whose idle members hold no live thread. */
	swarmProjects: Set<string>;
	retainSession: (result: Pick<SingleResult, "sessionDir" | "sessionId">) => void;
	/** Track active per-run occupancy locks so shutdown releases every handle cleanly. */
	registerRunLock: (runId: number, lock: DirectoryOccupancyLock) => void;
	releaseRunLock: (runId: number) => void;
	/** Every result artifact written during this parent session. */
	resultFiles: Set<string>;
	retainResultFile: (path: string) => void;
	/** Directories already notified about automatic shared fallback in this session. */
	notifiedSharedFallbackDirs: Set<string>;
	retireThreadSession: (thread: SubagentThread) => void;
	/** Flip sessionActive off and release all session-scoped resources. */
	shutdown: () => Promise<void>;
}

/** Build the active-runs footer from current monitor state at delivery time. */
export function formatLiveActiveRunsFooter(): string {
	const active = monitor
		.getRuns()
		.filter((run) => isRunActiveStatus(run.status))
		.map((run) => {
			const label = statusLabel(run);
			return {
				id: run.id,
				agent: run.agent,
				label: run.label,
				...(label === "queued" ? { queued: true } : label === "starting" ? { starting: true } : {}),
			};
		});
	return formatActiveRunsFooter(active);
}

export function createRuntime(pi: ExtensionAPI, configPath: string): SubagentRuntime {
	const backgroundQueue = new BackgroundTaskQueue();
	// Compaction reads the whole history, summarizes it, and replaces it. A
	// completion injected into that window can be swallowed by the summary,
	// silently losing a result a child spent minutes producing — so delivery is
	// held until compaction settles (either outcome) instead.
	let compactionInFlight = false;
	let heldCompletions: CompletionMessageItem[] = [];

	const runDeliveries = new Map<number, "background" | "await">();
	const deferredRuns = new Set<number>();
	const retainedFlatSessions = new Map<string, { sessionDir: string; sessionId: string }>();
	const activeRunLocks = new Map<number, DirectoryOccupancyLock>();
	const flatSessionKey = (sessionDir: string, sessionId: string): string => `${comparablePath(sessionDir)}|${sessionId}`;
	const resultDetails = (items: readonly CompletionMessageItem[]) => {
		const totals = perModelTotals(items);
		const resultFiles = items.flatMap((item) => item.resultFile ? [item.resultFile] : []);
		return totals || resultFiles.length > 0
			? { ...(totals ? { totals } : {}), ...(resultFiles.length > 0 ? { resultFiles } : {}) }
			: undefined;
	};
	const notifyAnySettled = (runId: number | undefined): void => {
		if (runtime.anySettledListeners.size === 0) return;
		for (const listener of [...runtime.anySettledListeners]) {
			try { listener(runId); } catch { /* listener errors must never break delivery */ }
		}
	};
	const sendNextTurn = (items: CompletionMessageItem[]): void => {
		if (!runtime.sessionActive || items.length === 0) return;
		const details = resultDetails(items);
		pi.sendMessage({
			customType: "subagent-result",
			content: formatCompletionMessage(items),
			display: true,
			...(details ? { details } : {}),
		}, { deliverAs: "nextTurn", triggerTurn: false });
	};
	const runtime: SubagentRuntime = {
		configPath,
		backgroundQueue,
		getActiveTools: () => pi.getActiveTools(),
		getToolInfos: () => pi.getAllTools(),
		sessionActive: true,
		suppressCompletions: false,
		recordCancellation: (runIds, stats) => {
			if (!runIds.length) return;
			let display = true;
			if (stats) {
				try {
					// Custom entries render immediately and stay out of model context.
					pi.appendEntry(CANCELLATION_STATS_ENTRY, stats);
					display = false;
				} catch {
					/* Keep the next-turn receipt visible if the entry could not be saved. */
				}
			}
			const targets = "runs " + runIds.map((id) => `#${id}`).join(", ");
			pi.sendMessage({
				customType: "subagent-cancelled",
				content: `Parent cancellation stopped ${targets}. Do not restart cancelled work unless the user requests it. Partial edits and retained integration artifacts may remain; inspect them only if continuing the task.`,
				display,
				details: { runIds },
			}, { deliverAs: "nextTurn", triggerTurn: false });
		},
		discardCompletions: (preserveDeferred = false) => {
			runtime.completionBatcher.dispose();
			heldCompletions = [];
			runDeliveries.clear();
			if (!preserveDeferred) deferredRuns.clear();
		},
		deferPendingCompletions: () => {
			// heldCompletions arrived earlier (held across compaction); batcher items are newer.
			const pending = [...heldCompletions, ...runtime.completionBatcher.dispose()];
			heldCompletions = [];
			sendNextTurn(pending);
			return pending.length;
		},
		deferRunDelivery: (runId) => {
			if (deferredRuns.has(runId)) return false;
			deferredRuns.add(runId);
			return true;
		},
		releaseRunDelivery: (runId) => {
			runDeliveries.delete(runId);
			deferredRuns.delete(runId);
		},
		durableRestore: Promise.resolve(),
		restoredRunIds: [],
		restoredNotified: false,
		sendCompletionGroup: (items) => {
			if (!runtime.sessionActive || runtime.suppressCompletions || items.length === 0) return;
			// Direct (immediate-failure/stop) delivery must follow successes already
			// held by the debounce batcher. A batcher's own emit sees an empty batch.
			runtime.completionBatcher.flush();
			if (compactionInFlight) {
				heldCompletions.push(...items);
				return;
			}
			// A result arriving for one run does not mean sibling runs are done.
			// Computing this at delivery (emit) time — not when the item was
			// pushed — reflects the current monitor state, since finishing runs
			// are stamped terminal before their completion is pushed.
			const details = resultDetails(items);
			const message = {
				customType: "subagent-result",
				content: formatCompletionMessage(items) + formatLiveActiveRunsFooter(),
				display: true,
				...(details ? { details } : {}),
			};
			// Steer delivers after the current assistant turn's tool calls and before
			// the next model call. A follow-up would wait for the whole parent run to
			// settle, allowing completions and stop results to arrive after its final reply.
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
			// Wake any interactive waiter that started after an earlier completion
			// entered the debounce batcher so the steered result reaches main now.
			notifyAnySettled(items.find((entry) => entry.runId !== undefined)?.runId);
		},
		claimRunDelivery: (runId, route) => {
			runDeliveries.set(runId, route);
		},
		publishRunCompletion: (runId, item, immediate) => {
			const materialize = (): CompletionMessageItem => (typeof item === "function" ? item() : item);
			if (deferredRuns.delete(runId)) {
				runDeliveries.delete(runId);
				sendNextTurn([materialize()]);
				return;
			}
			if (runtime.suppressCompletions) { runDeliveries.delete(runId); return; }
			if (runDeliveries.get(runId) === "await") {
				notifyAnySettled(runId);
				return;
			}
			runDeliveries.delete(runId);
			const resolved = materialize();
			if (immediate) {
				runtime.sendCompletionGroup([resolved]);
			} else {
				runtime.completionBatcher.push(resolved);
				notifyAnySettled(runId);
			}
		},
		completeAwaitDelivery: (runIds) => {
			for (const runId of runIds) {
				if (runDeliveries.get(runId) === "await") runDeliveries.delete(runId);
			}
		},
		releaseAwaitToBackground: (runIds) => {
			for (const runId of runIds) {
				if (runDeliveries.get(runId) === "await" && !runtime.settledRuns.has(runId)) {
					runDeliveries.set(runId, "background");
				}
			}
		},

		completionBatcher: undefined as unknown as CompletionBatcher<CompletionMessageItem>,
		settledRuns: new Map<number, SingleResult>(),
		settledListeners: new Map<number, Set<(result: SingleResult) => void>>(),
		anySettledListeners: new Set<(runId: number | undefined) => void>(),
		threads: new Map<number, SubagentThread>(),
		shutdownHooks: [],
		sessionDirs: new Set<string>(),
		swarmProjects: new Set<string>(),
		retainSession: (result) => {
			if (!result.sessionDir) return;
			if (isFlatSessionsContainer(result.sessionDir)) {
				if (result.sessionId) {
					retainedFlatSessions.set(flatSessionKey(result.sessionDir, result.sessionId), {
						sessionDir: result.sessionDir,
						sessionId: result.sessionId,
					});
				}
				return;
			}
			runtime.sessionDirs.add(result.sessionDir);
		},
		registerRunLock: (runId, lock) => {
			activeRunLocks.get(runId)?.release();
			activeRunLocks.set(runId, lock);
		},
		releaseRunLock: (runId) => {
			const lock = activeRunLocks.get(runId);
			if (!lock) return;
			activeRunLocks.delete(runId);
			lock.release();
		},
		resultFiles: new Set<string>(),
		retainResultFile: (path) => {
			if (path) runtime.resultFiles.add(path);
		},
		notifiedSharedFallbackDirs: new Set<string>(),
		retireThreadSession: (thread) => {
			thread.retired = true;
			if (!thread.sessionDir) return;
			const sessionDir = thread.sessionDir;
			const sessionId = thread.sessionId;
			try {
				removeSessionArtifact(sessionDir, sessionId);
				if (isFlatSessionsContainer(sessionDir)) {
					if (sessionId) retainedFlatSessions.delete(flatSessionKey(sessionDir, sessionId));
				} else {
					runtime.sessionDirs.delete(sessionDir);
				}
				thread.sessionDir = undefined;
				thread.sessionId = undefined;
			} catch {
				/* best-effort; shutdown retries the still-retained artifact */
			}
		},
		registerRunResult: (runId, result) => {
			runtime.settledRuns.set(runId, result);
			const listeners = runtime.settledListeners.get(runId);
			if (listeners) {
				runtime.settledListeners.delete(runId);
				for (const listener of listeners) {
					try {
						listener(result);
					} catch {
						/* listener errors must never break settling */
					}
				}
			}
		},
		shutdown: async () => {
			if (!runtime.sessionActive) return;
			runtime.sessionActive = false;
			const shutdownThreads = [...runtime.threads.values()];
			const stateAtShutdown = new Map<SubagentThread, ThreadState>(
				shutdownThreads.map((thread) => [thread, thread.state]),
			);
			const liveStates = new Set<ThreadState>(["queued", "running", "interrupting"]);
			// Invalidate pending lifecycle claims synchronously before the first await.
			// A generation already inside its settlement keeps its own claim: it
			// finalizes its worktree and persists its terminal record itself.
			const interrupting = shutdownThreads.filter((thread) =>
				!thread.retired &&
				thread.lifecycleOperation !== "settle" &&
				liveStates.has(thread.state),
			);
			for (const thread of shutdownThreads) {
				if (thread.lifecycleOperation === "settle") continue;
				thread.lifecycleVersion++;
				// Unlike /subagents-stop, shutdown interrupts to the last checkpoint and
				// preserves session/worktree artifacts for manual recovery.
				thread.lifecycleOperation = "stop";
				if (!thread.retired && liveStates.has(thread.state)) thread.state = "stopped";
			}
			runtime.completionBatcher.dispose();
			// The parent session is gone; no window remains for buffered delivery.
			heldCompletions = [];
			compactionInFlight = false;
			runtime.backgroundQueue.cancelAll();
			// Quiesce child processes, in-flight stop/settlement finalizations, and
			// owned queue work before persisting records or releasing state.
			await Promise.all([
				...interrupting.map((thread) => thread.control.stop("Parent session shut down").catch(() => undefined)),
				...shutdownThreads.map((thread) => thread.generationCompletion?.catch(() => undefined)),
				runtime.backgroundQueue.waitForIdle(),
			]);
			// Only interrupted work keeps recovery artifacts across reloads:
			// each keeps its durable record and retained artifacts. Settled
			// threads drop their record — the manifest exists only while
			// unfinished work needs it — and their sessions are deleted now. A
			// thread whose settlement finished during the wait above already
			// wrote (or removed) its own record; the lastResult-derived state
			// below matches it.
			const settled: Array<{ identity: string; cwd: string }> = [];
			const records: ThreadRecord[] = [];
			for (const thread of runtime.threads.values()) {
				if (thread.retired) continue;
				thread.elapsedMs = monitor.getElapsedMs(thread.id) ?? thread.elapsedMs;
				if (thread.restorationRecord) {
					// Keep recovery evidence until an explicit destructive stop retires
					// it; its stored updatedAt keeps the retention clock running.
					records.push({
						...thread.restorationRecord,
						elapsedMs: thread.elapsedMs,
					});
					continue;
				}
				let state: "parked" | "completed" | "failed";
				if (thread.state === "completed" || thread.state === "failed") {
					state = thread.state;
				} else if (thread.lifecycleOperation === "settle" && thread.lastResult) {
					state = isFailedResult(thread.lastResult) ? "failed" : "completed";
				} else {
					state = "parked";
				}
				if (state === "parked") {
					const neverStarted = stateAtShutdown.get(thread) === "queued"
						&& !thread.sessionDir && !thread.worktree && !thread.lastResult;
					const missingWorktree = thread.isolation === "worktree"
						&& (!thread.worktree || !worktreeSnapshot(thread.worktree));
					if (neverStarted || missingWorktree) {
						if (thread.durableId) settled.push({ identity: thread.durableId, cwd: thread.cwd });
						continue;
					}
					records.push(threadRecordFromThread(thread, state));
				} else if (thread.durableId) {
					settled.push({ identity: thread.durableId, cwd: thread.cwd });
				}
			}
			await Promise.all([
				...records.map((record) => upsertThreadRecord(runtime.configPath, record).catch(() => undefined)),
				...settled.map(({ identity, cwd }) => removeThreadRecord(runtime.configPath, identity, cwd).catch(() => undefined)),
			]);
			// Retained-failure recovery records are persisted by the finalization
			// itself; shutdown drops sessions and result excerpts no parked record
			// needs anymore.
			const referenced = new Set<string>();
			const referencedFlatKeys = new Set<string>();
			for (const record of records) {
				if (record.worktree?.tempDir) referenced.add(record.worktree.tempDir);
				const artifact = resolveSessionArtifactPath(record.sessionDir, record.sessionId);
				if (artifact) referenced.add(artifact);
				if (record.sessionDir && record.sessionId && isFlatSessionsContainer(record.sessionDir)) {
					referencedFlatKeys.add(flatSessionKey(record.sessionDir, record.sessionId));
				}
			}
			const parkedResultFiles = new Set<string>();
			for (const thread of runtime.threads.values()) {
				if (thread.durableId && records.some((record) => record.durableId === thread.durableId)) {
					if (thread.lastResult?.resultFile) parkedResultFiles.add(thread.lastResult.resultFile);
				}
			}
			const deletions: Array<Promise<unknown>> = [];
			for (const sessionDir of runtime.sessionDirs) {
				if (referenced.has(sessionDir) || isFlatSessionsContainer(sessionDir)) continue;
				deletions.push(rm(sessionDir, { recursive: true, force: true }).catch(() => undefined));
			}
			for (const [key, entry] of retainedFlatSessions.entries()) {
				if (referencedFlatKeys.has(key)) continue;
				try {
					removeSessionArtifact(entry.sessionDir, entry.sessionId);
				} catch {
					/* best-effort; the state-root sweep catches leftovers later */
				}
			}
			for (const resultFile of runtime.resultFiles) {
				if (parkedResultFiles.has(resultFile)) continue;
				deletions.push(rm(resultFile, { force: true }).catch(() => undefined));
			}
			await Promise.all([
				...deletions,
				Promise.allSettled(runtime.shutdownHooks.map((hook) => hook())),
			]);
			for (const lock of activeRunLocks.values()) lock.release();
			activeRunLocks.clear();
			for (const thread of runtime.threads.values()) {
				if (thread.worktree) releaseWorktreeLock(thread.worktree.tempDir);
			}
			pruneEmptyProjectDirs(getSubagentsRoot(runtime.configPath));
			runtime.settledRuns.clear();
			runtime.settledListeners.clear();
			runtime.anySettledListeners.clear();
			runDeliveries.clear();
			deferredRuns.clear();
			// sessionDirs entries still referenced by records stay owned by the
			// manifest; the next process re-registers them at restore.
			runtime.sessionDirs.clear();
			retainedFlatSessions.clear();
			runtime.resultFiles.clear();
			runtime.notifiedSharedFallbackDirs.clear();
			runtime.threads.clear();
			runtime.shutdownHooks = [];
			monitor.clear();
		},
	};

	// Hold delivery across compaction. `session_before_compact` opens the
	// window; BOTH terminal events close it, because a failed or aborted
	// compaction that never released would strand every held result forever.
	pi.on("session_before_compact", () => {
		compactionInFlight = true;
	});
	const releaseHeldCompletions = (): void => {
		// Drain the debounce while the compaction gate is still closed so newer
		// pending successes append after completions already held by that gate.
		runtime.completionBatcher.flush();
		compactionInFlight = false;
		if (heldCompletions.length === 0) return;
		const items = heldCompletions;
		heldCompletions = [];
		// Re-enter the normal path now that the gate is open so the active-runs
		// footer reflects delivery time, not the moment the items were held.
		runtime.sendCompletionGroup(items);
	};
	pi.on("session_compact", releaseHeldCompletions);
	pi.on("session_compact_failed", releaseHeldCompletions);

	runtime.completionBatcher = createCompletionBatcher<CompletionMessageItem>({
		emit: runtime.sendCompletionGroup,
	});
	return runtime;
}
