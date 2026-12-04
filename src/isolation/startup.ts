/** Startup storage hygiene for the temp-backed subagent roots. */

import { getSubagentsRoot, sweepProjectResultArtifacts } from "../execution/spawn.ts";
import { pruneStaleProjectRoots, readReferencedDurablePaths, removeLegacyThreadManifests } from "../lifecycle/durable.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { activeProjectDirs, cleanupLegacySubagentsRoot, noteAutomaticCleanupRun } from "./cleanup.ts";
import { pruneRecoveryRecords, type RecoveryRecord } from "./recovery.ts";
import { probeTrustedStorageRoot, pruneEmptyProjectDirs, sweepProjectDurableDirs, sweepProjectTempDirs } from "./temp-hygiene.ts";
import { isPathInside } from "./worktree.ts";

/** One pass over every project's durable root after a session starts: discard
 * leftover run-recovery manifests, age out expired integration-failure records,
 * then sweep what no live owner or recovery record claims. Each stage is
 * best-effort for the session, and fail-closed for deletion: an unreadable
 * recovery manifest or untrusted root skips the deleting sweeps instead of
 * authorizing them. */
export async function runStartupCleanup(
	runtime: Pick<SubagentRuntime, "configPath" | "threads" | "swarmProjects">,
): Promise<void> {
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
	removeLegacyThreadManifests(projectRoots);
	let recoveryRecords: RecoveryRecord[] | undefined;
	try {
		recoveryRecords = await pruneRecoveryRecords(runtime.configPath);
	} catch {
		/* unreadable recovery references remain protected */
	}
	try {
		sweepProjectTempDirs(projectRoots);
	} catch {
		/* temp hygiene is best-effort */
	}
	// Both deleting sweeps below honor the same manifest claims. Reuse the
	// already-validated recovery records from the prune; if it failed
	// (corrupt/unreadable manifest), skip both sweeps fail-closed.
	let referenced: Set<string> | undefined;
	if (recoveryRecords !== undefined) {
		try {
			referenced = await readReferencedDurablePaths(runtime.configPath, recoveryRecords);
		} catch {
			/* durable-state hygiene is best-effort */
		}
	}
	if (referenced) {
		const claimed = [...referenced];
		try {
			// Only ownership separates a live Pi's state from artifacts a crash
			// abandoned, so sessions and worktrees of a dead owner are swept.
			// Valid recovery records always keep their paths.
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
}
