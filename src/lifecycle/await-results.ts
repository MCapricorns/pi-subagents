/** Shared in-turn completion delivery for dispatches and completed-run follow-ups. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isFailedResult, type SingleResult } from "../execution/spawn.ts";
import { monitor, statusLabel } from "../presentation/monitor.ts";
import { cancelActiveWork } from "./cancellation.ts";
import { formatLiveActiveRunsFooter, type SubagentRuntime } from "./runtime.ts";
import { formatRuntimeCompletionBlock } from "./thread-shared.ts";

export const SubagentWaitSchema = Type.Optional(Type.Boolean({ description: "Wait in-turn for a result (default: false in interactive sessions, true in print/JSON). Omit for concurrent runs; use true only for one blocking run when no other work remains. In interactive mode, wait: true returns on the first finished run and leaves remaining runs in the background; cancelling the parent stops unfinished runs." }));
export const FollowUpWaitSchema = Type.Optional(Type.Boolean({ description: "Wait in-turn for a completed-run follow-up (default: false in interactive sessions, true in print/JSON). Ignored when steering a running child; cancelling the parent stops an unfinished follow-up." }));

interface AwaitRunsOptions { mode?: "all" | "first"; onProgress?: (text: string) => void; }
interface AwaitRunsOutcome { text: string; backgroundIds: number[]; }
interface RunOutcome { runId: number; result?: SingleResult; note?: string; }
type FirstWake = { kind: "abort" } | { kind: "own" } | { kind: "external"; runId: number | undefined };
type WatchHandlers = { onSettled: (id: number, r: SingleResult) => void; onMissing: (id: number) => void; onAbort: () => void; onExternal?: (id: number | undefined) => void };

const missingNote = (id: number) => `run #${id} was removed before its result was recorded (cancelled or session ended)`;
const abortNote = (id: number) => `Parent wait cancelled for run #${id}; unfinished child work is stopped automatically.`;
const formatOutcome = (runtime: SubagentRuntime, outcome: RunOutcome, cwd: string) =>
	outcome.result ? formatRuntimeCompletionBlock(runtime, outcome.result, cwd) : (outcome.note ?? "(no outcome)");

function subscribeProgress(runtime: SubagentRuntime, runIds: readonly number[], mode: "all" | "first", onProgress?: (text: string) => void): (() => void) | undefined {
	if (!onProgress) return undefined;
	let lastProgress: string | undefined;
	const prefix = mode === "first" && runIds.length > 1 ? `Waiting for first of ${runIds.length} runs` : `Waiting in-turn on ${runIds.length} run${runIds.length === 1 ? "" : "s"}`;
	const emit = (): void => {
		const parts = runIds.map((id) => {
			const settled = runtime.settledRuns.get(id), live = settled ? undefined : monitor.findRun(id);
			return `#${id} ${settled ? (isFailedResult(settled) ? "failed" : "done") : live ? statusLabel(live) : "…"}`;
		});
		const text = `${prefix} · ${parts.join(", ")}`;
		if (text !== lastProgress) { lastProgress = text; onProgress(text); }
	};
	const unsub = monitor.subscribe(emit);
	emit();
	return unsub;
}

/** Shared subscription loop for settled results, monitor removals (next-tick grace), external wakes, and aborts. */
function runWatch<T>(runtime: SubagentRuntime, runIds: readonly number[], signal: AbortSignal | undefined, setup: (finish: (value: T) => void) => WatchHandlers): Promise<T> {
	return new Promise<T>((resolve) => {
		let done = false;
		const unsubs: Array<() => void> = [];
		const missingTimers = new Map<number, ReturnType<typeof setTimeout>>();
		const missingHandled = new Set<number>();
		const finish = (value: T): void => {
			if (done) return;
			done = true;
			for (const unsub of unsubs) unsub();
			for (const timer of missingTimers.values()) clearTimeout(timer);
			missingTimers.clear();
			signal?.removeEventListener("abort", onAbort);
			resolve(value);
		};
		const { onSettled, onMissing, onAbort, onExternal } = setup(finish);
		for (const runId of runIds) {
			const listener = (result: SingleResult): void => onSettled(runId, result);
			let listeners = runtime.settledListeners.get(runId);
			if (!listeners) runtime.settledListeners.set(runId, (listeners = new Set()));
			listeners.add(listener);
			unsubs.push(() => {
				const current = runtime.settledListeners.get(runId);
				if (!current) return;
				current.delete(listener);
				if (current.size === 0) runtime.settledListeners.delete(runId);
			});
		}
		if (onExternal) {
			const onAny = (id: number | undefined): void => { if (!runtime.suppressCompletions) onExternal(id); };
			runtime.anySettledListeners.add(onAny);
			unsubs.push(() => runtime.anySettledListeners.delete(onAny));
		}
		const onMonitor = (): void => {
			for (const runId of runIds) {
				if (done) return;
				const settled = runtime.settledRuns.get(runId);
				if (settled) { onSettled(runId, settled); continue; }
				if (!monitor.findRun(runId) && !missingTimers.has(runId) && !missingHandled.has(runId)) {
					missingTimers.set(runId, setTimeout(() => {
						missingTimers.delete(runId);
						if (done) return;
						const late = runtime.settledRuns.get(runId);
						if (late) onSettled(runId, late);
						else { missingHandled.add(runId); onMissing(runId); }
					}, 0));
				}
			}
		};
		unsubs.push(monitor.subscribe(onMonitor));
		if (signal?.aborted) onAbort();
		else { signal?.addEventListener("abort", onAbort, { once: true }); onMonitor(); }
	});
}

async function awaitAllRunResults(runtime: SubagentRuntime, runIds: number[], signal: AbortSignal | undefined, fallbackCwd: string): Promise<string> {
	const outcomes = new Map<number, RunOutcome>(), pending: number[] = [];
	for (const id of runIds) { const r = runtime.settledRuns.get(id); if (r) outcomes.set(id, { runId: id, result: r }); else pending.push(id); }
	if (pending.length > 0) {
		await runWatch<void>(runtime, pending, signal, (finish) => {
			const record = (runId: number, outcome: RunOutcome) => { if (!outcomes.has(runId)) outcomes.set(runId, outcome); if (pending.every((id) => outcomes.has(id))) finish(); };
			return {
				onSettled: (id, result) => record(id, { runId: id, result }),
				onMissing: (id) => record(id, { runId: id, note: missingNote(id) }),
				onAbort: () => { for (const id of pending) record(id, { runId: id, note: abortNote(id) }); },
			};
		});
	}
	return runIds.map((id) => formatOutcome(runtime, outcomes.get(id)!, fallbackCwd)).join("\n\n");
}

async function awaitFirstRunResult(runtime: SubagentRuntime, runIds: number[], signal: AbortSignal | undefined, fallbackCwd: string): Promise<AwaitRunsOutcome> {
	const ownIds = new Set(runIds), removedIds = new Set<number>();
	const wake = await runWatch<FirstWake>(runtime, runIds, signal, (finish) => ({
		onSettled: () => finish({ kind: "own" }),
		onMissing: (id) => { removedIds.add(id); finish({ kind: "own" }); },
		onAbort: () => finish({ kind: "abort" }),
		onExternal: (runId) => finish(runId !== undefined && ownIds.has(runId) ? { kind: "own" } : { kind: "external", runId }),
	}));
	if (signal?.aborted || wake.kind === "abort") return { text: runIds.map(abortNote).join("\n\n"), backgroundIds: [] };
	const completed: RunOutcome[] = [], backgroundIds: number[] = [];
	for (const runId of runIds) {
		const settled = runtime.settledRuns.get(runId);
		if (settled) completed.push({ runId, result: settled });
		else if (removedIds.has(runId)) completed.push({ runId, note: missingNote(runId) });
		else backgroundIds.push(runId);
	}
	if (completed.length > 0) runtime.completeAwaitDelivery(completed.map((e) => e.runId));
	if (backgroundIds.length > 0) runtime.releaseAwaitToBackground(backgroundIds);
	runtime.completionBatcher.flush();
	if (completed.length > 0) return { text: completed.map((e) => formatOutcome(runtime, e, fallbackCwd)).join("\n\n") + formatLiveActiveRunsFooter(), backgroundIds };
	const handedOff = backgroundIds.map((id) => { const t = runtime.threads.get(id); return t ? `#${id} ${t.agentName}` : `#${id}`; }).join(", ");
	const ext = wake.kind === "external" && wake.runId !== undefined;
	return { text: `${ext ? `Run #${wake.runId}` : "Another subagent run"} finished; continuing ${handedOff} in the background so you can read ${ext ? `#${wake.runId}` : "it"} now. Remaining runs arrive on their own.`, backgroundIds };
}

export async function awaitRunResultsAndFinalize(
	runtime: SubagentRuntime, runIds: number[], signal: AbortSignal | undefined, fallbackCwd: string,
	ctx: Pick<ExtensionContext, "mode" | "ui">, options: AwaitRunsOptions = {},
): Promise<AwaitRunsOutcome> {
	if (runIds.length === 0) return { text: "", backgroundIds: [] };
	const mode = options.mode ?? "all", progressUnsub = subscribeProgress(runtime, runIds, mode, options.onProgress);
	try {
		const outcome = mode === "first"
			? await awaitFirstRunResult(runtime, runIds, signal, fallbackCwd)
			: { text: await awaitAllRunResults(runtime, runIds, signal, fallbackCwd), backgroundIds: [] };
		if (signal?.aborted) await cancelActiveWork(runtime, "Parent run was cancelled.", { context: ctx });
		else if (mode === "all") runtime.completeAwaitDelivery(runIds);
		return outcome;
	} finally { progressUnsub?.(); }
}
