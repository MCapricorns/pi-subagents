/** Fail-closed storage retention for temp-backed subagent project roots. */

import { type Dirent, existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { opendir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { hasLiveManifestLock } from "../isolation/manifest-mutation.ts";
import { readRecoveryRecords, referencedRecoveryPaths, type RecoveryRecord } from "../isolation/recovery.ts";
import { hasLiveActiveLock, isTempOwnerAlive, listProjectDirs, probeTrustedStorageRoot, PROJECT_SUBDIR_SET, readTempOwnerMarker } from "../isolation/temp-hygiene.ts";
import { isPathInside } from "../isolation/worktree.ts";

const THREADS_MANIFEST_FILE_NAME = "pi-subagents-threads.json";
const STAT_CONCURRENCY = 16;
export const PROJECT_ROOT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/** Remove leftover run-recovery manifests from older versions unless locked or symlinked. */
export function removeLegacyThreadManifests(durableRoot: string): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		const manifest = join(projectDir, THREADS_MANIFEST_FILE_NAME);
		if (hasLiveManifestLock(manifest)) continue;
		for (const [path, isDir] of [[manifest, false], [`${manifest}.lock`, true]] as const) {
			try {
				const stats = lstatSync(path);
				if (!stats.isSymbolicLink() && stats.isDirectory() === isDir) rmSync(path, { recursive: true, force: true });
			} catch { /* already gone or locked; a later pass retries */ }
		}
	}
}

export async function readReferencedDurablePaths(configPath: string, recoveryRecords?: readonly RecoveryRecord[]): Promise<Set<string>> {
	return referencedRecoveryPaths(configPath, recoveryRecords ?? await readRecoveryRecords(configPath));
}

const hasLiveDirLock = (dir: string): boolean => { const o = readTempOwnerMarker(dir); return Boolean(o && isTempOwnerAlive(o)) || hasLiveActiveLock(dir); };
const isExpiredMtime = (mtime: number | undefined, cutoffMs: number, now: number): boolean => mtime !== undefined && mtime > 0 && mtime <= now && mtime < cutoffMs;
const safeMtimeSync = (path: string): number | undefined => { try { return statSync(path).mtimeMs; } catch { return undefined; } };

/** Classify a dirent for idle walks: `false` aborts fail-closed on a depth-0 symlink. */
function classifyEntry(dir: string, depth: number, entry: Dirent, stack: Array<{ dir: string; depth: number }>): string | false | undefined {
	if (entry.isSymbolicLink()) return depth === 0 ? false : undefined;
	const path = join(dir, entry.name), isDir = entry.isDirectory();
	if (isDir) stack.push({ dir: path, depth: depth + 1 });
	return depth === 0 && isDir && PROJECT_SUBDIR_SET.has(entry.name) ? undefined : path;
}

/** True when root has at least one non-container entry, no live locks, and every mtime < cutoffMs. */
export function isIdleSince(root: string, cutoffMs: number, now: number): boolean {
	let sawTimestamp = false;
	const stack = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		if (hasLiveDirLock(dir)) return false;
		let entries: Dirent[];
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
		for (const entry of entries) {
			const target = classifyEntry(dir, depth, entry, stack);
			if (target === false) return false;
			if (!target) continue;
			if (!isExpiredMtime(safeMtimeSync(target), cutoffMs, now)) return false;
			sawTimestamp = true;
		}
	}
	return sawTimestamp;
}

async function isIdleSinceAsync(root: string, cutoffMs: number, now: number): Promise<boolean> {
	let sawTimestamp = false;
	const stack = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		if (hasLiveDirLock(dir)) return false;
		const targets: string[] = [];
		try {
			for await (const entry of await opendir(dir)) {
				const target = classifyEntry(dir, depth, entry, stack);
				if (target === false) return false;
				if (target) targets.push(target);
			}
		} catch { return false; }
		for (let i = 0; i < targets.length; i += STAT_CONCURRENCY) {
			const mtimes = await Promise.all(targets.slice(i, i + STAT_CONCURRENCY).map((t) => stat(t).then((s) => s.mtimeMs, () => undefined)));
			for (const mtime of mtimes) { if (!isExpiredMtime(mtime, cutoffMs, now)) return false; sawTimestamp = true; }
		}
	}
	return sawTimestamp;
}

/** Delete idle project dirs past PROJECT_ROOT_MAX_AGE_MS, preserving empty or recovery-referenced dirs. */
export async function pruneStaleProjectRoots(configPath: string, options: { now?: number; referenced?: ReadonlySet<string> } = {}): Promise<string[]> {
	const now = options.now ?? Date.now(), root = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(root)) return [];
	const referenced = options.referenced ?? await readReferencedDurablePaths(configPath), cutoffMs = now - PROJECT_ROOT_MAX_AGE_MS;
	const removed = await Promise.all(listProjectDirs(root).map(async (projectDir) => {
		for (const ref of referenced) if (isPathInside(projectDir, ref)) return undefined;
		if (!await isIdleSinceAsync(projectDir, cutoffMs, now)) return undefined;
		await rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
		return existsSync(projectDir) ? undefined : basename(projectDir);
	}));
	return removed.filter((name): name is string => name !== undefined);
}
