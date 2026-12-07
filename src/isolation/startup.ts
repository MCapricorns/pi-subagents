/** Startup storage hygiene for the temp-backed subagent roots. */

import { getSubagentsRoot, sweepProjectResultArtifacts } from "../execution/spawn.ts";
import { pruneStaleProjectRoots, removeLegacyThreadManifests } from "../lifecycle/durable.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { activeProjectDirs, cleanupLegacySubagentsRoot, noteAutomaticCleanupRun } from "./cleanup.ts";
import { pruneRecoveryRecords, referencedRecoveryPaths, type RecoveryRecord } from "./recovery.ts";
import { probeTrustedStorageRoot, pruneEmptyProjectDirs, sweepProjectDurableDirs, sweepProjectTempDirs } from "./temp-hygiene.ts";
import { isPathInside } from "./worktree.ts";

const bestEffort = (fn: () => void): void => { try { fn(); } catch { /* best-effort */ } };

/** Startup sweep across every project root: fail-closed on untrusted roots or
 * unreadable recovery manifests so protected artifacts are never deleted. */
export async function runStartupCleanup(
	runtime: Pick<SubagentRuntime, "configPath" | "threads" | "swarmProjects"> & Partial<Pick<SubagentRuntime, "resultFiles">>,
): Promise<void> {
	noteAutomaticCleanupRun();
	const projectRoots = getSubagentsRoot(runtime.configPath);
	try {
		if (!probeTrustedStorageRoot(projectRoots)) {
			cleanupLegacySubagentsRoot(runtime.configPath);
			return;
		}
	} catch { return; }
	removeLegacyThreadManifests(projectRoots);
	let recoveryRecords: RecoveryRecord[] | undefined;
	try { recoveryRecords = await pruneRecoveryRecords(runtime.configPath); } catch { /* fail-closed */ }
	bestEffort(() => sweepProjectTempDirs(projectRoots));
	// Reuse validated recovery records; if pruning failed, skip deleting sweeps fail-closed.
	let referenced: Set<string> | undefined;
	if (recoveryRecords !== undefined) {
		try { referenced = await referencedRecoveryPaths(runtime.configPath, recoveryRecords); } catch { /* fail-closed */ }
	}
	if (referenced) {
		const claimed = [...referenced];
		bestEffort(() => sweepProjectDurableDirs(projectRoots, { keep: (path) => claimed.some((claim) => isPathInside(path, claim)) }));
	}
	bestEffort(() => sweepProjectResultArtifacts(projectRoots, { keep: (path) => runtime.resultFiles?.has(path) === true }));
	const activeProjects = activeProjectDirs(runtime.configPath, runtime);
	if (referenced) {
		try { await pruneStaleProjectRoots(runtime.configPath, { referenced: new Set([...referenced, ...activeProjects]) }); } catch { /* best-effort */ }
	}
	bestEffort(() => pruneEmptyProjectDirs(projectRoots, { keepProject: (dir) => activeProjects.has(dir) }));
	bestEffort(() => cleanupLegacySubagentsRoot(runtime.configPath));
}
