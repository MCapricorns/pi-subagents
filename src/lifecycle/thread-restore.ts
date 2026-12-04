/** Durable restoration and startup hygiene for logical sub-agent threads. */

import { type ThinkingLevel } from "../configuration/config.ts";
import {
	discardRecordArtifacts,
	hasLiveRecordProcess,
	isThreadSourceAvailable,
	pruneStaleProjectRoots,
	pruneThreadRecords,
	readReferencedDurablePaths,
	readThreadRecords,
	removeThreadRecord,
	restoredResultFromSummary,
	type RepoRootCache,
	type ThreadRecord,
} from "./durable.ts";
import { monitor } from "../presentation/monitor.ts";
import { emptyUsage } from "../execution/run-control.ts";
import type { SubagentRuntime, SubagentThread, ThreadState } from "./runtime.ts";
import {
	getProjectRoot,
	getSubagentsRoot,
	RunControl,
	sweepProjectResultArtifacts,
	type SingleResult,
} from "../execution/spawn.ts";
import { samePath } from "../isolation/managed-paths.ts";
import { activeProjectDirs, cleanupLegacySubagentsRoot, noteAutomaticCleanupRun } from "../isolation/cleanup.ts";
import { pruneRecoveryRecords, type RecoveryRecord } from "../isolation/recovery.ts";
import { probeTrustedStorageRoot, pruneEmptyProjectDirs, sweepProjectDurableDirs, sweepProjectTempDirs } from "../isolation/temp-hygiene.ts";
import {
	isPathInside,
	restoreWorktreeIsolation,
	worktreeGroupId,
	type WorktreeIsolation,
} from "../isolation/worktree.ts";
import { installThreadLifecycle } from "./thread-lifecycle.ts";

/** Release managed artifacts belonging to a discarded, already-settled record. */
async function discardRestoredRecord(runtime: SubagentRuntime, record: ThreadRecord): Promise<void> {
	await discardRecordArtifacts(record);
	if (record.sessionDir) runtime.sessionDirs.delete(record.sessionDir);
	await removeThreadRecord(runtime.configPath, record.durableId, record.cwd).catch(() => undefined);
}

function createRestoredThread(
	runtime: SubagentRuntime,
	record: ThreadRecord,
	worktree: WorktreeIsolation | undefined,
	state: ThreadState,
): SubagentThread {
	const thread: SubagentThread = {
		durableId: record.durableId,
		id: record.runId,
		generation: record.generation,
		agentName: record.agentName,
		task: record.task,
		cwd: record.cwd,
		parentCwd: record.parentCwd,
		executionCwd: record.executionCwd,
		...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel as ThinkingLevel } : {}),
		isolation: record.isolation,
		worktree,
		state,
		control: new RunControl(record.task),
		generationCompletion: Promise.resolve(),
		lifecycleVersion: 0,
		elapsedMs: record.elapsedMs,
		sessionId: record.sessionId,
		sessionDir: record.sessionDir,
		lastResult: restoredResultFromSummary(record),
		restoredUpdatedAt: record.updatedAt,
		finalizeIsolation: async () => undefined,
	};
	installThreadLifecycle(thread, { runtime });
	return thread;
}

/** Rebuild interrupted records for this session's checkout after reload.
 * Other projects' parked threads stay on disk for their own window; this process
 * must not restore them or kill their children. Records with a live owner or
 * child are left alone; missing session files do not discard isolated
 * edits. Settled records are removed with their managed artifacts. */
export async function restoreDurableThreads(
	runtime: SubagentRuntime,
	cwd: string,
	options: { records?: readonly ThreadRecord[]; repoRootCache?: RepoRootCache } = {},
): Promise<number[]> {
	const repoRootCache = options.repoRootCache ?? new Map();
	const records = options.records ?? await readThreadRecords(runtime.configPath, { tolerateCorrupt: true, repoRootCache });
	const restoredIds: number[] = [];
	const projectRoot = getProjectRoot(runtime.configPath, cwd);
	const localRecords = records.filter((record) =>
		samePath(projectRoot, getProjectRoot(runtime.configPath, record.parentCwd ?? record.cwd)),
	);
	const restoredIdentities = new Set([...runtime.threads.values()].map((thread) => thread.durableId));
	for (const record of localRecords) monitor.ensureNextIdAbove(record.runId);
	const reservedRunIds = new Set<number>();
	const toRestore: ThreadRecord[] = [];
	const toDiscard: ThreadRecord[] = [];
	for (let record of localRecords) {
		const identity = record.durableId;
		if (restoredIdentities.has(identity)) continue;
		restoredIdentities.add(identity);
		// Another Pi window may own this checkpoint, and PID reuse means a live
		// recorded child is not proof of ownership. Never kill either on restore.
		if (hasLiveRecordProcess(record, { ignoreSelf: true })) continue;
		if (record.state !== "parked") {
			toDiscard.push(record);
			continue;
		}
		if (runtime.threads.has(record.runId) || monitor.findRun(record.runId) || reservedRunIds.has(record.runId)) {
			record = { ...record, runId: monitor.reserveRunId() };
		}
		reservedRunIds.add(record.runId);
		toRestore.push(record);
	}
	const [, restoredWorktrees] = await Promise.all([
		Promise.all(toDiscard.map((record) => discardRestoredRecord(runtime, record))),
		Promise.all(toRestore.map(async (record) =>
			// Keep validated recovery paths even when their files are temporarily
			// missing or unreadable. Availability is checked when a session is used.
			record.worktree && await isThreadSourceAvailable(record, repoRootCache)
				? await restoreWorktreeIsolation(record.worktree).catch(() => undefined)
				: undefined,
		)),
	]);
	for (const [index, record] of toRestore.entries()) {
		const worktree = restoredWorktrees[index];
		const restorationFailed = record.isolation === "worktree" && record.worktree !== undefined && !worktree;
		const thread = createRestoredThread(runtime, record, worktree, restorationFailed ? "failed" : "parked");
		runtime.threads.set(record.runId, thread);
		if (thread.sessionDir) runtime.retainSession({ sessionDir: thread.sessionDir, sessionId: thread.sessionId });
		if (restorationFailed) {
			const reason = `Run #${record.runId}'s recorded worktree could not be restored; isolated edits may be unavailable. The durable record and any remaining artifacts were kept for manual recovery by main.`;
			thread.restorationRecord = record;
			const previous = thread.lastResult;
			const failed: SingleResult = {
				agent: record.agentName,
				task: record.task,
				exitCode: 1,
				messages: previous?.messages ?? [],
				stderr: reason,
				usage: previous?.usage ?? emptyUsage(),
				model: previous?.model,
				thinking: previous?.thinking,
				stopReason: "error",
				errorMessage: reason,
				dispatchFailed: true,
				sessionId: thread.sessionId,
				sessionDir: thread.sessionDir,
				projectCwd: record.cwd,
				runId: record.runId,
				isolation: "worktree",
				integrationStatus: "retained",
			};
			thread.lastResult = failed;
			runtime.registerRunResult(record.runId, failed);
			monitor.restoreRun({
				id: record.runId,
				agent: record.agentName,
				task: record.task,
				status: "failed",
				activity: reason,
				elapsedMs: record.elapsedMs,
				cwd: record.cwd,
				isolation: "worktree",
				integrationStatus: "retained",
			});
			// Deliver on the user's next turn without firing an unsolicited LLM call during session_start.
			runtime.claimRunDelivery(record.runId, "background");
			runtime.deferRunDelivery(record.runId);
			runtime.publishRunCompletion(record.runId, {
				agent: record.agentName,
				block: `### Subagent restoration failed: #${record.runId} ${record.agentName}\n\n${reason}`,
				usage: failed.usage,
				model: failed.model,
			}, true);
			continue;
		}
		monitor.restoreRun({
			id: record.runId,
			agent: record.agentName,
			task: record.task,
			status: "parked",
			elapsedMs: record.elapsedMs,
			cwd: record.cwd,
			isolation: record.isolation,
			...(record.worktree
				? {
					integrationStatus: record.worktree.state === "active"
						? ("pending" as const)
						: record.worktree.state,
					...(worktree ? { worktreeId: worktreeGroupId(worktree) } : {}),
				}
				: {}),
		});
		restoredIds.push(record.runId);
	}
	return restoredIds;
}

/** Age out expired records before restoring threads, then sweep leaked state.
 * Each stage is best-effort so a broken manifest never blocks the session.
 * `durableRestore` includes pruning: callers cannot see a restored owner whose
 * checkpoint the same startup is about to delete. Later sweeps run separately. */
export function bootstrapDurableState(runtime: SubagentRuntime, cwd: string): Promise<void> {
	const repoRootCache: RepoRootCache = new Map();
	let prunedThreads: ThreadRecord[] | undefined;
	let prunedRecovery: RecoveryRecord[] | undefined;
	const restore = (async () => {
		try {
			prunedThreads = await pruneThreadRecords(runtime.configPath, undefined, { repoRootCache });
		} catch {
			/* unreadable recovery references remain protected */
		}
		try {
			prunedRecovery = await pruneRecoveryRecords(runtime.configPath);
		} catch {
			/* unreadable recovery references remain protected */
		}
		try {
			runtime.restoredRunIds = await restoreDurableThreads(runtime, cwd, {
				records: prunedThreads,
				repoRootCache,
			});
		} catch {
			/* restore is best-effort */
		}
	})();
	runtime.durableRestore = restore;
	return (async () => {
		await restore;
		noteAutomaticCleanupRun();
		const projectRoots = getSubagentsRoot(runtime.configPath);
		try {
			if (!probeTrustedStorageRoot(projectRoots)) {
				cleanupLegacySubagentsRoot(runtime.configPath);
				return;
			}
		} catch {
			/* untrusted temp root fails closed without deleting anything */
			return;
		}
		try {
			sweepProjectTempDirs(projectRoots);
		} catch {
			/* temp hygiene is best-effort */
		}
		// Both deleting sweeps below honor the same manifest claims. Reuse the
		// already-validated thread and recovery records from restore; if either
		// prune failed (corrupt/unreadable manifest), skip both sweeps fail-closed.
		let referenced: Set<string> | undefined;
		if (prunedThreads !== undefined && prunedRecovery !== undefined) {
			try {
				referenced = await readReferencedDurablePaths(runtime.configPath, prunedThreads, prunedRecovery);
			} catch {
				/* durable-state hygiene is best-effort */
			}
		}
		if (referenced) {
			const claimed = [...referenced];
			try {
				// Sessions and worktrees outlive their process on purpose, so only
				// ownership separates a live Pi's state from artifacts a crash
				// abandoned. Valid thread and recovery records always keep their paths.
				sweepProjectDurableDirs(projectRoots, {
					keep: (path) => claimed.some((claim) => isPathInside(path, claim)),
				});
			} catch {
				/* durable-state hygiene is best-effort */
			}
		}
		try {
			// Result excerpts are bounded on write, which never reaches a project
			// that has stopped producing them.
			sweepProjectResultArtifacts(projectRoots);
		} catch {
			/* result retention is best-effort */
		}
		const activeProjects = activeProjectDirs(runtime.configPath, runtime);
		if (referenced) {
			const protectedRoots = new Set([...referenced, ...activeProjects]);
			try {
				await pruneStaleProjectRoots(runtime.configPath, { referenced: protectedRoots });
			} catch {
				/* project-root hygiene is best-effort */
			}
		}
		try {
			pruneEmptyProjectDirs(projectRoots, { keepProject: (dir) => activeProjects.has(dir) });
		} catch {
			/* empty-dir hygiene is best-effort */
		}
		try {
			cleanupLegacySubagentsRoot(runtime.configPath);
		} catch {
			/* legacy cleanup is best-effort */
		}
	})();
}
