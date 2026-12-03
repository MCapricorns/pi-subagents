/** Shared in-turn completion delivery for dispatches and completed-run follow-ups. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isFailedResult, type SingleResult } from "../execution/spawn.ts";
import { monitor, statusLabel } from "../presentation/monitor.ts";
import { cancelActiveWork } from "./cancellation.ts";
import { formatLiveActiveRunsFooter, type SubagentRuntime } from "./runtime.ts";
import { formatRuntimeCompletionBlock } from "./thread-shared.ts";

function createWaitSchema(description: string) {
	return Type.Optional(Type.Boolean({ description }));
}

export const SubagentWaitSchema = createWaitSchema(
	"Wait in-turn for a result (default: false in interactive sessions, true in print/JSON). Omit for concurrent runs; use true only for one blocking run when no other work remains. In interactive mode, wait: true returns on the first finished run and leaves remaining runs in the background; cancelling the parent stops unfinished runs.",
);

export const FollowUpWaitSchema = createWaitSchema(
	"Wait in-turn for a completed-run follow-up (default: false in interactive sessions, true in print/JSON). Ignored when steering a running child; cancelling the parent stops an unfinished follow-up.",
);

interface AwaitRunsOptions {
	/** "all" waits for every run in runIds (required for one-shot print/JSON).
	 * "first" returns as soon as any run settles and hands remaining runs off to
	 * background delivery so interactive main can read each result as it arrives. */
	mode?: "all" | "first";
	onProgress?: (text: string) => void;
}

interface AwaitRunsOutcome {
	text: string;
	/** Run ids from this call handed off to background delivery. */
	backgroundIds: number[];
}

interface RunOutcome {
	runId: number;
	result?: SingleResult;
	note?: string;
}

type FirstWake =
	| { kind: "abort" }
	| { kind: "own" }
	| { kind: "external"; runId: number | undefined };

function parkedNote(runId: number): string {
	return `run #${runId} was interrupted; inspect retained work with subagent_status and finish it in main`;
}

function missingNote(runId: number): string {
	return `run #${runId} was removed before its result was recorded (cancelled or session ended)`;
}

function abortNote(runId: number): string {
	return `Parent wait cancelled for run #${runId}; unfinished child work is stopped automatically.`;
}

function formatOutcome(runtime: SubagentRuntime, outcome: RunOutcome, fallbackCwd: string): string {
	return outcome.result
		? formatRuntimeCompletionBlock(runtime, outcome.result, fallbackCwd)
		: (outcome.note ?? "(no outcome)");
}

function subscribeProgress(
	runtime: SubagentRuntime,
	runIds: readonly number[],
	mode: "all" | "first",
	onProgress?: (text: string) => void,
): (() => void) | undefined {
	if (!onProgress) return undefined;
	// One shared subscription drives the progress line: the tool card wants a
	// single rolled-up line rather than one per run.
	let lastProgress: string | undefined;
	const prefix = mode === "first" && runIds.length > 1
		? `Waiting for first of ${runIds.length} runs`
		: `Waiting in-turn on ${runIds.length} run${runIds.length === 1 ? "" : "s"}`;
	const emitProgress = (): void => {
		const parts = runIds.map((id) => {
			const settled = runtime.settledRuns.get(id);
			if (settled) return `#${id} ${isFailedResult(settled) ? "failed" : "done"}`;
			const live = monitor.findRun(id);
			if (!live) return `#${id} …`;
			return `#${id} ${statusLabel(live)}`;
		});
		const text = `${prefix} · ${parts.join(", ")}`;
		// The monitor notifies on every usage and activity change; this line
		// names only statuses, so most notifications leave it identical.
		if (text === lastProgress) return;
		lastProgress = text;
		onProgress(text);
	};
	const unsub = monitor.subscribe(emitProgress);
	emitProgress();
	return unsub;
}

/** In-turn wait for every run in runIds (one-shot print/JSON). */
async function awaitAllRunResults(
	runtime: SubagentRuntime,
	runIds: number[],
	signal: AbortSignal | undefined,
	fallbackCwd: string,
): Promise<string> {
	const waitForRun = (runId: number): Promise<RunOutcome> => {
		const already = runtime.settledRuns.get(runId);
		if (already) return Promise.resolve({ runId, result: already });
		if (monitor.findRun(runId)?.status === "parked") {
			return Promise.resolve({ runId, note: parkedNote(runId) });
		}
		return new Promise((resolve) => {
			let done = false;
			let unsub: (() => void) | undefined;
			let missingTimer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = (): void => {
				if (unsub) unsub();
				clearTimeout(missingTimer);
				signal?.removeEventListener("abort", onAbort);
				const listeners = runtime.settledListeners.get(runId);
				if (listeners) {
					listeners.delete(onSettled);
					if (listeners.size === 0) runtime.settledListeners.delete(runId);
				}
			};
			const finish = (outcome: RunOutcome): void => {
				if (done) return;
				done = true;
				cleanup();
				resolve(outcome);
			};
			const onSettled = (result: SingleResult): void => finish({ runId, result });
			const onMonitor = (): void => {
				const current = runtime.settledRuns.get(runId);
				if (current) {
					finish({ runId, result: current });
					return;
				}
				const live = monitor.findRun(runId);
				if (live?.status === "parked") {
					finish({ runId, note: parkedNote(runId) });
					return;
				}
				if (!live && missingTimer === undefined) {
					// Removal is followed synchronously by registerRunResult in the
					// finishing task; re-check on the next tick so the result wins.
					missingTimer = setTimeout(() => {
						const late = runtime.settledRuns.get(runId);
						if (late) finish({ runId, result: late });
						else finish({ runId, note: missingNote(runId) });
					}, 0);
				}
			};
			const onAbort = (): void => finish({ runId, note: abortNote(runId) });
			let listeners = runtime.settledListeners.get(runId);
			if (!listeners) {
				listeners = new Set();
				runtime.settledListeners.set(runId, listeners);
			}
			listeners.add(onSettled);
			unsub = monitor.subscribe(onMonitor);
			if (signal?.aborted) onAbort();
			else {
				signal?.addEventListener("abort", onAbort, { once: true });
				onMonitor();
			}
		});
	};
	const outcomes = await Promise.all(runIds.map(waitForRun));
	return outcomes.map((outcome) => formatOutcome(runtime, outcome, fallbackCwd)).join("\n\n");
}

/** Interactive in-turn wait: resolve as soon as the first run settles (from this
 * call or a concurrent sibling) and hand any unfinished runs to background delivery. */
async function awaitFirstRunResult(
	runtime: SubagentRuntime,
	runIds: number[],
	signal: AbortSignal | undefined,
	fallbackCwd: string,
): Promise<AwaitRunsOutcome> {
	const ownIds = new Set(runIds);
	const removedIds = new Set<number>();
	const wake = await new Promise<FirstWake>((resolve) => {
		let done = false;
		let monitorUnsub: (() => void) | undefined;
		const missingTimers = new Map<number, ReturnType<typeof setTimeout>>();
		const ownListeners = new Map<number, (result: SingleResult) => void>();

		const cleanup = (): void => {
			monitorUnsub?.();
			for (const timer of missingTimers.values()) clearTimeout(timer);
			missingTimers.clear();
			signal?.removeEventListener("abort", onAbort);
			runtime.anySettledListeners.delete(onAnySettled);
			for (const [runId, listener] of ownListeners) {
				const listeners = runtime.settledListeners.get(runId);
				if (listeners) {
					listeners.delete(listener);
					if (listeners.size === 0) runtime.settledListeners.delete(runId);
				}
			}
			ownListeners.clear();
		};
		const finish = (reason: FirstWake): void => {
			if (done) return;
			done = true;
			cleanup();
			resolve(reason);
		};
		const onOwnSettled = (): void => finish({ kind: "own" });
		const onAnySettled = (settledId: number | undefined): void => {
			if (runtime.suppressCompletions) return;
			if (settledId !== undefined && ownIds.has(settledId)) {
				finish({ kind: "own" });
				return;
			}
			finish({ kind: "external", runId: settledId });
		};
		const onMonitor = (): void => {
			for (const runId of runIds) {
				if (runtime.settledRuns.has(runId)) {
					finish({ kind: "own" });
					return;
				}
				const live = monitor.findRun(runId);
				if (live?.status === "parked") {
					finish({ kind: "own" });
					return;
				}
				if (!live && !missingTimers.has(runId)) {
					missingTimers.set(runId, setTimeout(() => {
						missingTimers.delete(runId);
						if (!runtime.settledRuns.has(runId)) removedIds.add(runId);
						finish({ kind: "own" });
					}, 0));
				}
			}
		};
		const onAbort = (): void => finish({ kind: "abort" });

		for (const runId of runIds) {
			let listeners = runtime.settledListeners.get(runId);
			if (!listeners) {
				listeners = new Set();
				runtime.settledListeners.set(runId, listeners);
			}
			listeners.add(onOwnSettled);
			ownListeners.set(runId, onOwnSettled);
		}
		runtime.anySettledListeners.add(onAnySettled);
		monitorUnsub = monitor.subscribe(onMonitor);
		if (signal?.aborted) onAbort();
		else {
			signal?.addEventListener("abort", onAbort, { once: true });
			onMonitor();
		}
	});

	if (signal?.aborted || wake.kind === "abort") {
		return { text: runIds.map(abortNote).join("\n\n"), backgroundIds: [] };
	}

	const completed: RunOutcome[] = [];
	const backgroundIds: number[] = [];
	for (const runId of runIds) {
		const settled = runtime.settledRuns.get(runId);
		if (settled) {
			completed.push({ runId, result: settled });
			continue;
		}
		if (monitor.findRun(runId)?.status === "parked") {
			completed.push({ runId, note: parkedNote(runId) });
			continue;
		}
		if (removedIds.has(runId)) {
			completed.push({ runId, note: missingNote(runId) });
			continue;
		}
		backgroundIds.push(runId);
	}

	if (completed.length > 0) {
		runtime.completeAwaitDelivery(completed.map((entry) => entry.runId));
		if (backgroundIds.length > 0) runtime.releaseAwaitToBackground(backgroundIds);
		runtime.completionBatcher.flush();
		const blocks = completed.map((entry) => formatOutcome(runtime, entry, fallbackCwd)).join("\n\n");
		return { text: blocks + formatLiveActiveRunsFooter(), backgroundIds };
	}

	runtime.releaseAwaitToBackground(backgroundIds);
	// Flush any background completion held in the short debounce window so Pi
	// steers it right into the next model call as soon as this tool returns.
	runtime.completionBatcher.flush();
	const handedOff = backgroundIds.map((id) => {
		const thread = runtime.threads.get(id);
		return thread ? `#${id} ${thread.agentName}` : `#${id}`;
	}).join(", ");
	const finishedLabel = wake.kind === "external" && wake.runId !== undefined ? `Run #${wake.runId}` : "Another subagent run";
	const readTarget = wake.kind === "external" && wake.runId !== undefined ? `#${wake.runId}` : "it";
	return {
		text: `${finishedLabel} finished; continuing ${handedOff} in the background so you can read ${readTarget} now. Remaining runs arrive on their own.`,
		backgroundIds,
	};
}

/** Await in-turn results and finalize either parent cancellation or single-delivery accounting. */
export async function awaitRunResultsAndFinalize(
	runtime: SubagentRuntime,
	runIds: number[],
	signal: AbortSignal | undefined,
	fallbackCwd: string,
	ctx: Pick<ExtensionContext, "mode" | "ui">,
	options: AwaitRunsOptions = {},
): Promise<AwaitRunsOutcome> {
	if (runIds.length === 0) return { text: "", backgroundIds: [] };
	const mode = options.mode ?? "all";
	const progressUnsub = subscribeProgress(runtime, runIds, mode, options.onProgress);
	try {
		if (mode === "first") {
			const outcome = await awaitFirstRunResult(runtime, runIds, signal, fallbackCwd);
			if (signal?.aborted) await cancelActiveWork(runtime, "Parent run was cancelled.", { context: ctx });
			return outcome;
		}
		const text = await awaitAllRunResults(runtime, runIds, signal, fallbackCwd);
		if (signal?.aborted) await cancelActiveWork(runtime, "Parent run was cancelled.", { context: ctx });
		else runtime.completeAwaitDelivery(runIds);
		return { text, backgroundIds: [] };
	} finally {
		progressUnsub?.();
	}
}
