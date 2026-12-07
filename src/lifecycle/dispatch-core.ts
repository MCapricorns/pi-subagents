/** Shared background-dispatch machinery for fresh runs and completed-run follow-ups. */

import { getResultError, type SingleResult, type SubagentDetails, type SubagentLiveEvent } from "../execution/spawn.ts";
import { runAutomaticCleanup } from "../isolation/cleanup.ts";
import { formatTaskSummary, formatToolActivity, monitor } from "../presentation/monitor.ts";
import { recordChildToolStart } from "./lease-guard.ts";
import type { SubagentRuntime } from "./runtime.ts";
import { createBackgroundDispatcher } from "./thread-lifecycle.ts";
import { safeNotify, type DispatchEnvironment, type StartBackgroundInternal } from "./thread-shared.ts";

export interface DispatchCore {
	setEnvironment(environment: DispatchEnvironment): void;
	startBackground: StartBackgroundInternal;
	finishRun: (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => void;
	scheduleCleanup: () => void;
	trackCleanup: (task: Promise<void>) => void;
	makeDetails: (mode: "single" | "parallel") => (results: SingleResult[]) => SubagentDetails;
}

export function createDispatchCore(runtime: SubagentRuntime): DispatchCore {
	let environment: DispatchEnvironment | undefined;
	let cleanupPending: Promise<void> = Promise.resolve();
	runtime.shutdownHooks.push(() => cleanupPending);

	const trackCleanup = (task: Promise<void>): void => { cleanupPending = Promise.allSettled([cleanupPending, task]).then(() => undefined); };
	// Coalesce bursts of settlements: at most one queued pass waits behind the running one.
	let cleanupQueued = false;
	const scheduleCleanup = (): void => {
		if (!runtime.sessionActive || cleanupQueued) return;
		cleanupQueued = true;
		cleanupPending = cleanupPending.then(() => { cleanupQueued = false; return runAutomaticCleanup(runtime).then(() => undefined, () => undefined); });
	};

	// The settling caller already set the monitor status and owns lease release; publish each run once.
	const finishedRuns = new Set<number>();
	const finishRun = (runId: number, status: "done" | "failed", opts?: { silent?: boolean }): void => {
		const run = monitor.findRun(runId);
		if (!run || finishedRuns.has(runId)) return;
		finishedRuns.add(runId);
		scheduleCleanup();
		if (opts?.silent || !runtime.sessionActive) return;
		const result = runtime.threads.get(runId)?.lastResult;
		const error = status === "failed" ? (result ? getResultError(result) : "No failure reason was recorded.") : undefined;
		safeNotify(environment?.ctx.ui, `${status === "done" ? "✓" : "✗"} #${run.id} ${monitor.summarize(run)}${error ? ` · ${formatTaskSummary(error, 300, false)}` : ""}`, status === "done" ? "info" : "error");
	};

	const makeLiveHandler = (runId: number) => (e: SubagentLiveEvent): void => {
		const thread = runtime.threads.get(runId);
		if (!thread) return;
		switch (e.kind) {
			case "status": monitor.setStatus(runId, e.status); break;
			case "model": monitor.setModel(runId, e.model); monitor.setThinking(runId, e.thinking); break;
			case "usage": monitor.setUsage(runId, e.usage, e.model); break;
			case "session":
				runtime.retainSession({ sessionDir: e.sessionDir, sessionId: e.sessionId });
				thread.sessionId = e.sessionId;
				thread.sessionDir = e.sessionDir;
				break;
			case "tool_start":
				recordChildToolStart(runtime, runId, e.toolName, e.args);
				monitor.recordToolStart(runId, e.toolName, formatToolActivity(e.toolName, e.args));
				break;
			case "tool_end": monitor.recordToolEnd(runId, e.toolName, e.isError); break;
			case "thinking": monitor.setActivity(runId, "thinking"); break;
			case "text": monitor.setActivity(runId, "responding"); break;
		}
	};

	const startBackground = createBackgroundDispatcher({
		runtime, finishRun, makeLiveHandler,
		getEnvironment: () => { if (!environment) throw new Error("pi-subagents dispatch environment is not ready yet."); return environment; },
	});
	return { setEnvironment: (next) => { environment = next; }, startBackground, finishRun, scheduleCleanup, trackCleanup, makeDetails: (mode) => (results) => ({ mode, results }) };
}
