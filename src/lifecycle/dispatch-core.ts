/**
 * Shared background-dispatch machinery for fresh runs and completed-run
 * follow-ups.
 *
 * `subagent` and `subagent_message` start children through the same
 * dispatcher, live-activity projection, terminal-notification path, and
 * tool-card details builder, so every run shares lifecycle ownership,
 * isolation, admission, durable checkpointing, and completion accounting.
 */

import { createBackgroundDispatcher } from "./thread-lifecycle.ts";
import { getResultError, type SingleResult, type SubagentDetails, type SubagentLiveEvent } from "../execution/spawn.ts";
import { formatTaskSummary, formatToolActivity, monitor } from "../presentation/monitor.ts";
import { clearThreadLease, recordChildToolStart } from "./lease-guard.ts";
import type { StartBackgroundInternal, DispatchEnvironment } from "./thread-shared.ts";
import { persistThreadCheckpoint, safeNotify } from "./thread-shared.ts";
import type { SubagentRuntime } from "./runtime.ts";
import { runAutomaticCleanup } from "../isolation/cleanup.ts";

export interface DispatchCore {
	/** Publish the context/config/catalog a dispatch needs; every fresh call refreshes it. */
	setEnvironment(environment: DispatchEnvironment): void;
	startBackground: StartBackgroundInternal;
	/** Stamp a terminal monitor state and toast the result once. */
	finishRun: (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => void;
	/** Trigger a paced automatic cleanup pass on the shared serialized chain. */
	scheduleCleanup: () => void;
	/** Serialize an external sweep (such as startup bootstrap) onto the cleanup chain. */
	trackCleanup: (task: Promise<void>) => void;
	makeDetails: (mode: "single" | "parallel") => (results: SingleResult[]) => SubagentDetails;
}

export function createDispatchCore(runtime: SubagentRuntime): DispatchCore {
	const environmentRef: { current: DispatchEnvironment | undefined } = { current: undefined };
	// Sweeps outlive the queue task which starts them. Drain every started pass
	// before shutdown releases this runtime and its filesystem ownership.
	let cleanupPending: Promise<void> = Promise.resolve();
	runtime.shutdownHooks.push(() => cleanupPending);

	const trackCleanup = (task: Promise<void>): void => {
		cleanupPending = Promise.allSettled([cleanupPending, task]).then(() => undefined);
	};

	const scheduleCleanup = (): void => {
		if (!runtime.sessionActive) return;
		cleanupPending = cleanupPending.then(() => runAutomaticCleanup(runtime).then(() => undefined, () => undefined));
	};

	// Terminal rows stay in the monitor until the next beginTurn so the footer
	// can count them beside siblings that are still live. The widget ignores
	// them. Repeated publication of the same settlement is a no-op.
	const publishedEndedAt = new WeakMap<object, number>();
	const finishRun = (
		runId: number,
		status: "done" | "failed",
		opts?: { silent?: boolean },
	): void => {
		const run = monitor.findRun(runId);
		if (!run) return;
		monitor.setStatus(runId, status); // stamps endedAt for the elapsed time
		clearThreadLease(runtime, runId);
		if (publishedEndedAt.get(run) === run.endedAt) return;
		if (run.endedAt !== undefined) publishedEndedAt.set(run, run.endedAt);
		// Settlement is the natural moment to reclaim disk: a burst of runs costs
		// one paced sweep, and every live or parked thread stays protected.
		scheduleCleanup();
		if (opts?.silent || !runtime.sessionActive) return;
		const icon = status === "done" ? "✓" : "✗";
		const result = runtime.threads.get(runId)?.lastResult;
		const error = status === "failed" ? result ? getResultError(result) : "No failure reason was recorded." : undefined;
		safeNotify(
			environmentRef.current?.ctx.ui,
			`${icon} #${run.id} ${monitor.summarize(run)}${error ? ` · ${formatTaskSummary(error, 300, false)}` : ""}`,
			status === "done" ? "info" : "error",
		);
	};

	// Live sub-agent activity → concise one-line status ("thinking",
	// "read src/index.ts", ...), never a raw args blob. The live handler
	// only updates monitor state; the queue task owns terminal removal,
	// notification, and lifecycle decisions.
	const makeLiveHandler = (runId: number, generation?: number) => {
		return (e: SubagentLiveEvent): void => {
			if (generation !== undefined && runtime.threads.get(runId)?.generation !== generation) return;
			switch (e.kind) {
				case "status":
					monitor.setStatus(runId, e.status);
					break;
				case "model":
					monitor.setModel(runId, e.model);
					monitor.setThinking(runId, e.thinking);
					break;
				case "usage":
					monitor.setUsage(runId, e.usage, e.model);
					break;
				case "session": {
					runtime.retainSession({ sessionDir: e.sessionDir, sessionId: e.sessionId });
					const thread = runtime.threads.get(runId);
					if (thread) {
						thread.sessionId = e.sessionId;
						thread.sessionDir = e.sessionDir;
						if (!thread.retired && runtime.sessionActive) persistThreadCheckpoint(runtime, thread, "parked");
					}
					break;
				}
				case "tool_start":
					recordChildToolStart(runtime, runId, e.toolName, e.args);
					monitor.recordToolStart(runId, e.toolName, formatToolActivity(e.toolName, e.args));
					break;
				case "tool_end":
					monitor.recordToolEnd(runId, e.toolName, e.isError);
					break;
				case "thinking":
					monitor.setActivity(runId, "thinking");
					break;
				case "text":
					// A text delta is model output, not a filesystem write.
					monitor.setActivity(runId, "responding");
					break;
			}
		};
	};

	const makeDetails =
		(mode: "single" | "parallel") =>
		(results: SingleResult[]): SubagentDetails => ({ mode, results });

	const startBackground = createBackgroundDispatcher({
		runtime,
		getEnvironment: () => {
			if (!environmentRef.current) {
				throw new Error("pi-subagents dispatch environment is not ready yet.");
			}
			return environmentRef.current;
		},
		finishRun,
		makeLiveHandler,
	});

	return {
		setEnvironment: (environment) => {
			environmentRef.current = environment;
		},
		startBackground,
		finishRun,
		scheduleCleanup,
		trackCleanup,
		makeDetails,
	};
}
