/**
 * Storage retention for the temp-backed subagent roots: which project roots may
 * age out, which paths an integration-failure recovery manifest still claims,
 * and how a leftover run-recovery manifest from an older version is discarded.
 *
 * A subagent run never outlives its process, so nothing here keeps sessions or
 * worktrees for an interrupted run. The only work that survives a session is a
 * finished run whose worktree integration failed, and its recovery record wins
 * over every age rule below.
 */

import { type Dirent, existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { opendir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { hasLiveManifestLock } from "../isolation/manifest-mutation.ts";
import { readRecoveryRecords, referencedRecoveryPaths, type RecoveryRecord } from "../isolation/recovery.ts";
import {
	hasLiveActiveLock,
	isTempOwnerAlive,
	listProjectDirs,
	probeTrustedStorageRoot,
	PROJECT_SUBDIR_SET,
	readTempOwnerMarker,
} from "../isolation/temp-hygiene.ts";
import { isPathInside } from "../isolation/worktree.ts";

/** Per-project manifest older versions used to park interrupted runs. */
const THREADS_MANIFEST_FILE_NAME = "pi-subagents-threads.json";

/** Project directories whose newest artifact has not been touched for this long
 * are deleted wholesale, so per-project sessions/worktrees/results can never
 * accumulate forever. Valid recovery manifest references always win over the
 * age rule. */
export const PROJECT_ROOT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/** Delete leftover per-project run-recovery manifests (and their lock
 * directories) written by older versions. Nothing writes or reads them anymore,
 * so the sessions and worktrees they referenced become unreferenced and the
 * regular sweeps reclaim them. Only plain files and directories under a trusted
 * root are removed; symlinks, a manifest another live window still locks, and
 * anything a recovery record references are left untouched. */
export function removeLegacyThreadManifests(durableRoot: string): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		const manifest = join(projectDir, THREADS_MANIFEST_FILE_NAME);
		// An older-version window may still be checkpointing through this manifest.
		if (hasLiveManifestLock(manifest)) continue;
		for (const [path, isDirectory] of [[manifest, false], [`${manifest}.lock`, true]] as const) {
			try {
				const stats = lstatSync(path);
				if (stats.isSymbolicLink() || stats.isDirectory() !== isDirectory) continue;
				rmSync(path, { recursive: true, force: true });
			} catch {
				/* already gone or locked; a later pass retries */
			}
		}
	}
}

/** Every durable path a valid recovery manifest still claims. Validation
 * resolves repositories through Git, so callers that need the set for several
 * sweeps compute it once and pass it along. A read failure throws instead of
 * yielding an empty set: sweeps fail closed, never deleting claimed work
 * because its manifest was momentarily unreadable. */
export async function readReferencedDurablePaths(
	configPath: string,
	recoveryRecords?: readonly RecoveryRecord[],
): Promise<Set<string>> {
	const records = recoveryRecords ?? await readRecoveryRecords(configPath);
	return referencedRecoveryPaths(configPath, records);
}

/** Whether everything under root was last modified before `cutoffMs` — the only
 * question the age rule asks. Returns false the moment one fresh entry turns up,
 * so a project still in use costs a few stats instead of a full walk of its
 * retained sessions and worktree checkouts on every load.
 *
 * Empty or sweep-updated managed container directories (`tmp`, `sessions`,
 * `worktrees`, `results`, `swarm`) do not count as activity on their own, so
 * deleting an expired file inside them cannot reset the idle clock. Files
 * inside active swarm directories count as project activity. Any unreadable
 * directory fails closed (returns false) so permission errors never cause deletion. */
export function isIdleSince(root: string, cutoffMs: number, now: number): boolean {
	let sawTimestamp = false;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		const owner = readTempOwnerMarker(dir);
		if ((owner && isTempOwnerAlive(owner)) || hasLiveActiveLock(dir)) return false;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			// Never follow symlinks/junctions into external trees; a linked top-level
			// container inside a project root stays untouched.
			if (entry.isSymbolicLink()) {
				if (depth === 0) return false;
				continue;
			}
			const path = join(dir, entry.name);
			const isManagedContainer = depth === 0 && entry.isDirectory() && PROJECT_SUBDIR_SET.has(entry.name);
			if (!isManagedContainer) {
				let mtime: number;
				try {
					mtime = statSync(path).mtimeMs;
				} catch {
					return false;
				}
				// A fresh, zero, or future timestamp prevents aging the root out.
				if (mtime <= 0 || mtime > now || mtime >= cutoffMs) return false;
				sawTimestamp = true;
			}
			if (entry.isDirectory()) stack.push({ dir: path, depth: depth + 1 });
		}
	}
	return sawTimestamp;
}

async function isIdleSinceAsync(root: string, cutoffMs: number, now: number): Promise<boolean> {
	let sawTimestamp = false;
	const STAT_CONCURRENCY = 16;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		const owner = readTempOwnerMarker(dir);
		if ((owner && isTempOwnerAlive(owner)) || hasLiveActiveLock(dir)) return false;
		let handle: Awaited<ReturnType<typeof opendir>>;
		try {
			handle = await opendir(dir);
		} catch {
			return false;
		}
		const statTargets: string[] = [];
		try {
			for await (const entry of handle) {
				if (entry.isSymbolicLink()) {
					if (depth === 0) return false;
					continue;
				}
				const path = join(dir, entry.name);
				const isManagedContainer = depth === 0 && entry.isDirectory() && PROJECT_SUBDIR_SET.has(entry.name);
				if (!isManagedContainer) statTargets.push(path);
				if (entry.isDirectory()) stack.push({ dir: path, depth: depth + 1 });
			}
		} catch {
			return false;
		}
		for (let i = 0; i < statTargets.length; i += STAT_CONCURRENCY) {
			const mtimes = await Promise.all(
				statTargets.slice(i, i + STAT_CONCURRENCY).map(async (target) => {
					try {
						return (await stat(target)).mtimeMs;
					} catch {
						return undefined;
					}
				}),
			);
			for (const mtime of mtimes) {
				if (mtime === undefined || mtime <= 0 || mtime > now || mtime >= cutoffMs) return false;
				sawTimestamp = true;
			}
		}
	}
	return sawTimestamp;
}

/** Delete project directories under the temp subagents root that have been
 * idle past PROJECT_ROOT_MAX_AGE_MS. Empty project directories are left to
 * atomic `pruneEmptyProjectDirs` so `rm -rf` never races a newly created root.
 * A directory containing any path a valid recovery manifest still references is
 * never touched. Returns the removed directory names. */
export async function pruneStaleProjectRoots(
	configPath: string,
	options: { now?: number; referenced?: ReadonlySet<string> } = {},
): Promise<string[]> {
	const now = options.now ?? Date.now();
	const root = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(root)) return [];
	const referenced = options.referenced ?? await readReferencedDurablePaths(configPath);
	const cutoffMs = now - PROJECT_ROOT_MAX_AGE_MS;
	const removed = await Promise.all(
		listProjectDirs(root).map(async (projectDir) => {
			if (containsReferencedPath(projectDir, referenced)) return undefined;
			if (!await isIdleSinceAsync(projectDir, cutoffMs, now)) return undefined;
			await rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
			return existsSync(projectDir) ? undefined : basename(projectDir);
		}),
	);
	return removed.filter((name): name is string => name !== undefined);
}

function containsReferencedPath(projectDir: string, referenced: ReadonlySet<string>): boolean {
	for (const path of referenced) {
		if (isPathInside(projectDir, path)) return true;
	}
	return false;
}
