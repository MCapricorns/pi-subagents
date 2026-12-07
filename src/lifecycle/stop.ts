/** Shared destructive stop: claim every lifecycle before awaiting child or Git cleanup. */

import { existsSync } from "node:fs";
import { emptyUsage } from "../execution/run-control.ts";
import type { SingleResult } from "../execution/spawn.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization, removeRecoveryRecord } from "../isolation/recovery.ts";
import type { WorktreeFinalization } from "../isolation/worktree.ts";
import { monitor } from "../presentation/monitor.ts";
import { clearThreadLease } from "./lease-guard.ts";
import type { SubagentRuntime } from "./runtime.ts";
import { isActiveThread, quiesced } from "./thread-shared.ts";

const PENDING_STOP_RECOVERY_ERROR = "integration had not finished when the run was stopped";

export function parseExactRunId(raw: string | undefined): number | undefined {
	const cleaned = raw?.trim().replace(/^#/u, "").trim() ?? "";
	const parsed = /^[1-9]\d*$/u.test(cleaned) ? Number(cleaned) : Number.NaN;
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function stopThreads(runtime: SubagentRuntime, targets: readonly number[], reason: string) {
	const claimed = targets.flatMap((runId) => {
		const thread = runtime.threads.get(runId);
		if (!thread || thread.retired) return [];
		const previousState = thread.state, wasQueued = previousState === "queued", wasActive = isActiveThread(thread);
		const wasSettling = thread.lifecycleOperation === "settle", stopVersion = ++thread.lifecycleVersion;
		Object.assign(thread, { lifecycleOperation: "stop" as const, retired: true, state: "stopped" as const, waitingFor: undefined });
		runtime.releaseRunDelivery(runId);
		const completion = thread.generationCompletion;
		let releaseQuiescence!: () => void;
		const stopCompletion = new Promise<void>((resolve) => { releaseQuiescence = resolve; });
		thread.generationCompletion = Promise.allSettled([completion, stopCompletion]).then(() => undefined);
		return [{ runId, thread, run: monitor.findRun(runId), previousState, wasQueued, wasActive, wasSettling, controller: thread.queueController, completion, releaseQuiescence, stopVersion }];
	});

	// Interrupt every claimed run before awaiting any, avoiding worktree-lock deadlocks across siblings.
	const interruptions = claimed.map(({ runId, thread, controller, completion, wasSettling }) => {
		const stopping = thread.control.stop(reason).catch(() => undefined);
		runtime.backgroundQueue.cancel(controller);
		const childFinished = Promise.allSettled([stopping, completion]);
		return {
			stopping, childFinished, ready: wasSettling ? Promise.resolve(true) : quiesced(childFinished),
			captureElapsed: quiesced(stopping).then(() => { thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs; }),
		};
	});

	const outcomes = await Promise.all(claimed.map(async (c, i) => {
		const { runId, thread, run, previousState, wasQueued, wasActive, wasSettling, controller, completion, releaseQuiescence, stopVersion } = c;
		const intr = interruptions[i]!;
		await intr.captureElapsed;
		const ready = await intr.ready;
		if (thread.queueController === controller) thread.queueController = undefined;

		let stoppedResult: SingleResult | undefined, retainedId: string | undefined, pendingId: string | undefined, wrotePendingRecovery = false;
		let finalizationCompletion: Promise<WorktreeFinalization | undefined> = Promise.resolve(undefined);
		if (wasQueued || !runtime.settledRuns.has(runId)) {
			const prior = thread.lastResult, aborted = { exitCode: 1, stopReason: "aborted" as const, errorMessage: reason, runId };
			stoppedResult = wasSettling && prior ? { ...prior, runId } : prior ? { ...prior, ...aborted } : {
				agent: thread.agentName, task: thread.task, messages: [], stderr: reason, usage: run?.usage ?? emptyUsage(),
				model: run?.model, thinking: run?.thinking, projectCwd: thread.cwd, isolation: thread.isolation, ...aborted,
			};
			const worktree = thread.worktree;
			let finalization: WorktreeFinalization | undefined;
			try {
				const finalize = () => thread.finalizeIsolation(stoppedResult);
				finalizationCompletion = ready ? finalize() : intr.childFinished.then(finalize);
				if (ready && await quiesced(finalizationCompletion)) finalization = await finalizationCompletion;
			} catch { /* unexpected finalize rejection must not block stop */ }
			if (finalization === undefined && thread.isolation === "worktree" && worktree) {
				stoppedResult.integrationStatus = "pending";
				stoppedResult.integrationWorktreePath = worktree.worktreePath;
				await persistRecoveryRecords(runtime.configPath, [recoveryRecordFromFinalization(runId, {
					status: "retained", integrated: false, hadChanges: false, error: PENDING_STOP_RECOVERY_ERROR,
					...(existsSync(worktree.worktreePath) ? { worktreePath: worktree.worktreePath } : {}),
					...(existsSync(worktree.patchPath) ? { patchPath: worktree.patchPath } : {}),
				}, thread.durableId, Date.now(), worktree.originalRoot)]).catch(() => undefined);
				wrotePendingRecovery = true;
				pendingId = `#${runId}`;
			// Only runs whose changes did not land count as failed integrations; cleanup-only leftovers stay in completionResults.
			} else if (finalization?.status === "retained" && !finalization.integrated) retainedId = `#${runId}`;
			runtime.registerRunResult(runId, stoppedResult);
			thread.lastResult = stoppedResult;
		}
		clearThreadLease(runtime, runId);
		monitor.removeRun(runId);
		if (ready) runtime.retireThreadSession(thread);
		// Keep locks and lifecycleOperation owned until the child and Git tail actually quiesce.
		void Promise.allSettled([intr.stopping, completion, finalizationCompletion]).then(async ([, , fin]) => {
			if (wrotePendingRecovery && fin.status === "fulfilled" && fin.value !== undefined) {
				await removeRecoveryRecord(runtime.configPath, thread.durableId, PENDING_STOP_RECOVERY_ERROR).catch(() => undefined);
			}
			if (!ready) runtime.retireThreadSession(thread);
			runtime.releaseRunLock(runId);
			if (thread.lifecycleVersion === stopVersion && thread.lifecycleOperation === "stop") thread.lifecycleOperation = undefined;
			releaseQuiescence();
		});
		const suffix = wasQueued ? " (queued)" : wasSettling ? " (already finished; result kept)" : wasActive ? "" : ` (${previousState})`;
		return { runId, stoppedLabel: `#${runId} ${thread.agentName}${suffix}`, retainedId, pendingId, stoppedResult };
	}));
	return {
		stopped: outcomes.map((o) => o.stoppedLabel), stoppedIds: outcomes.map((o) => o.runId),
		retainedIntegration: outcomes.flatMap((o) => (o.retainedId ? [o.retainedId] : [])),
		pendingIntegration: outcomes.flatMap((o) => (o.pendingId ? [o.pendingId] : [])),
		completionResults: outcomes.flatMap((o) => (o.stoppedResult ? [o.stoppedResult] : [])),
	};
}
