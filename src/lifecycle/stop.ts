/** Shared destructive stop: claim every lifecycle before awaiting child or Git cleanup. */

import { existsSync } from "node:fs";
import { emptyUsage } from "../execution/run-control.ts";
import type { SingleResult } from "../execution/spawn.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization, removeRecoveryRecord } from "../isolation/recovery.ts";
import type { WorktreeFinalization } from "../isolation/worktree.ts";
import { monitor } from "../presentation/monitor.ts";
import { removeThreadRecord } from "./durable.ts";
import { clearThreadLease } from "./lease-guard.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";
import { isActiveThread, quiesced } from "./thread-shared.ts";

const PENDING_STOP_RECOVERY_ERROR = "integration had not finished when the run was stopped";

export function parseExactRunId(raw: string | undefined): number | undefined {
	const cleaned = raw?.trim().replace(/^#/u, "").trim() ?? "";
	if (!/^[1-9]\d*$/u.test(cleaned)) return undefined;
	const parsed = Number(cleaned);
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function stopThreads(runtime: SubagentRuntime, targets: readonly number[], reason?: string) {
	const claimed: Array<{
		runId: number;
		thread: SubagentThread;
		run: ReturnType<typeof monitor.findRun>;
		previousState: SubagentThread["state"];
		wasQueued: boolean;
		wasActive: boolean;
		wasSettling: boolean;
		generation: number;
		controller: AbortController | undefined;
		completion: Promise<void>;
		releaseQuiescence: () => void;
		stopVersion: number;
		stopMessage: string;
	}> = [];
	for (const runId of targets) {
		const thread = runtime.threads.get(runId);
		if (!thread || thread.retired) continue;
		const previousState = thread.state;
		const wasQueued = previousState === "queued";
		const wasActive = isActiveThread(thread);
		// The child already settled; only integration and delivery remained.
		const wasSettling = thread.lifecycleOperation === "settle";
		const stopVersion = ++thread.lifecycleVersion;
		thread.lifecycleOperation = "stop";
		thread.retired = true;
		thread.state = "stopped";
		thread.waitingFor = undefined;
		runtime.releaseRunDelivery(runId);
		const completion = thread.generationCompletion;
		let releaseQuiescence!: () => void;
		const stopCompletion = new Promise<void>((resolve) => { releaseQuiescence = resolve; });
		// Ownership lasts through finalization even if the bounded control call
		// has already returned a partial result.
		thread.generationCompletion = Promise.allSettled([completion, stopCompletion]).then(() => undefined);
		const stopMessage = reason ?? (wasQueued
			? "Stopped by subagent_stop before the run started."
			: wasActive ? "Stopped by subagent_stop."
				: previousState === "parked" ? "Stopped by subagent_stop from an interrupted checkpoint."
					: "Retired by subagent_stop.");
		claimed.push({
			runId, thread, run: monitor.findRun(runId), previousState, wasQueued, wasActive, wasSettling,
			generation: thread.generation,
			controller: thread.queueController,
			completion, releaseQuiescence,
			stopVersion, stopMessage,
		});
	}

	// Interrupt every claimed generation before awaiting any one of them.
	// An isolated stop may need the repository worktree lock for final integration;
	// cancelling all holders first prevents stop-all from waiting behind a
	// later run that this same operation has not interrupted yet.
	const interruptions = claimed.map(({ runId, thread, stopMessage, controller, completion, wasSettling }) => {
		const stopping = thread.control.stop(stopMessage).catch(() => undefined);
		runtime.backgroundQueue.cancel(controller);
		const childFinished = Promise.allSettled([stopping, completion]);
		const ready = wasSettling ? Promise.resolve(true) : quiesced(childFinished);
		// Capture each duration as its child stops. A sibling may spend much
		// longer integrating its worktree before we can remove this monitor row.
		const captureElapsed = quiesced(stopping).then(() => {
			thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs;
		});
		return { stopping, childFinished, ready, captureElapsed };
	});

	const outcomes = await Promise.all(claimed.map(async (claim, claimIndex) => {
		const {
			runId,
			thread,
			run,
			previousState,
			wasQueued,
			wasActive,
			wasSettling,
			generation,
			controller,
			completion,
			releaseQuiescence,
			stopVersion,
			stopMessage,
		} = claim;
		// Every wait here is bounded: the queue task can sit for minutes in
		// worktree finalization or behind the repository worktree lock, and an
		// unkillable child can stall even process termination. Stop owns the
		// lifecycle synchronously, so a stuck tail settles silently after we
		// proceed; none of its late paths can publish a second result.
		const interruption = interruptions[claimIndex]!;
		await interruption.captureElapsed;
		const ready = await interruption.ready;
		if (thread.queueController === controller) thread.queueController = undefined;

		// Dispatch yields publication ownership as soon as stop claims the
		// lifecycle. Synthesize and publish the one aborted result here only when
		// this stop actually interrupted unfinished work.
		let stoppedResult: SingleResult | undefined;
		let finalizationCompletion: Promise<WorktreeFinalization | undefined> = Promise.resolve(undefined);
		let wrotePendingRecovery = false;
		let retainedId: string | undefined;
		let pendingId: string | undefined;
		if (
			wasQueued ||
			previousState === "parked" ||
			!runtime.settledRuns.has(runId)
		) {
			const prior = thread.lastResult;
			// A settled child already produced its real result; stopping during
			// integration retires the run but must not relabel finished work.
			stoppedResult = wasSettling && prior
				? { ...prior, runId }
				: prior
				? {
					...prior,
					exitCode: 1,
					stopReason: "aborted",
					errorMessage: stopMessage,
					runId,
				}
				: {
					agent: thread.agentName,
					task: thread.task,
					exitCode: 1,
					messages: [],
					stderr: stopMessage,
					usage: run?.usage ?? emptyUsage(),
					model: run?.model,
					thinking: run?.thinking,
					projectCwd: thread.cwd,
					stopReason: "aborted",
					errorMessage: stopMessage,
					runId,
					isolation: thread.isolation,
				};
			const worktree = thread.worktree;
			let finalization: WorktreeFinalization | undefined;
			try {
				const finalize = () => thread.finalizeIsolation(generation, stoppedResult);
				// A slow child can still write. Keep its checkout intact until it
				// exits, then integrate the final contents from the background tail.
				finalizationCompletion = ready ? finalize() : interruption.childFinished.then(finalize);
				if (ready && await quiesced(finalizationCompletion)) finalization = await finalizationCompletion;
			} catch {
				/* an unexpected finalize rejection must not block the stop */
			}
			if (finalization === undefined) {
				// Integration is still settling in the background. Point a
				// durable recovery record at the artifacts so the isolated work
				// stays findable even if the background tail later fails; a
				// successful tail removes them and deletes this placeholder record.
				if (thread.isolation === "worktree" && worktree) {
					stoppedResult.integrationStatus = "pending";
					stoppedResult.integrationWorktreePath = worktree.worktreePath;
					await persistRecoveryRecords(runtime.configPath, [
						recoveryRecordFromFinalization(runId, {
							status: "retained",
							integrated: false,
							hadChanges: false,
							...(existsSync(worktree.worktreePath) ? { worktreePath: worktree.worktreePath } : {}),
							...(existsSync(worktree.patchPath) ? { patchPath: worktree.patchPath } : {}),
							error: PENDING_STOP_RECOVERY_ERROR,
						}, thread.durableId!, Date.now(), worktree.originalRoot),
					]).catch(() => undefined);
					wrotePendingRecovery = true;
					pendingId = `#${runId}`;
				}
			} else if (finalization.status === "retained") {
				retainedId = `#${runId}`;
			}
			runtime.registerRunResult(runId, stoppedResult);
			thread.lastResult = stoppedResult;
		}
		// A stopped run is not a failure. Its result remains available in runtime
		// status and completion, but it must no longer occupy the active widget.
		clearThreadLease(runtime, runId);
		monitor.removeRun(runId);
		if (ready) runtime.retireThreadSession(thread);
		// The destructive retire removes the durable record with the session;
		// an id never resurrects after subagent_stop.
		if (thread.durableId) await removeThreadRecord(runtime.configPath, thread.durableId, thread.cwd).catch(() => undefined);
		// Returning from a bounded stop retires context, but cannot release a
		// writer or phase lease while a child or Git tail can still change files.
		void Promise.allSettled([interruption.stopping, completion, finalizationCompletion]).then(async ([, , finalizationOutcome]) => {
			if (
				wrotePendingRecovery &&
				thread.durableId &&
				finalizationOutcome.status === "fulfilled" &&
				finalizationOutcome.value !== undefined
			) {
				// Remove only our timeout placeholder; if finalization actually retained
				// artifacts, thread-lifecycle already wrote the real recovery record.
				await removeRecoveryRecord(runtime.configPath, thread.durableId, PENDING_STOP_RECOVERY_ERROR).catch(() => undefined);
			}
			if (!ready) runtime.retireThreadSession(thread);
			runtime.releaseRunLock(runId);
			if (thread.lifecycleVersion === stopVersion && thread.lifecycleOperation === "stop") {
				thread.lifecycleOperation = undefined;
			}
			releaseQuiescence();
		});
		const stoppedLabel = `#${runId} ${thread.agentName}${wasQueued ? " (queued)" : wasSettling ? " (already finished; result kept)" : wasActive ? "" : ` (${previousState})`}`;
		return { runId, stoppedLabel, retainedId, pendingId, stoppedResult };
	}));
	const stopped: string[] = [];
	const stoppedIds: number[] = [];
	const retainedIntegration: string[] = [];
	const pendingIntegration: string[] = [];
	const completionResults: SingleResult[] = [];
	for (const outcome of outcomes) {
		stopped.push(outcome.stoppedLabel);
		stoppedIds.push(outcome.runId);
		if (outcome.retainedId) retainedIntegration.push(outcome.retainedId);
		if (outcome.pendingId) pendingIntegration.push(outcome.pendingId);
		if (outcome.stoppedResult) completionResults.push(outcome.stoppedResult);
	}
	return { stopped, stoppedIds, retainedIntegration, pendingIntegration, completionResults };
}
