/**
 * Automatic and explicit storage cleanup for the temp-backed subagent roots.
 *
 * Long workflows leave three kinds of bytes behind: retained child sessions,
 * detached worktrees, and Markdown result excerpts. This module reports disk
 * usage, enforces age and byte budgets per project and globally, removes empty
 * directories, and drains the legacy `~/.pi/agent/ferris-pi-subagents` folder
 * without touching live work or parked recovery records.
 */

import { lstatSync, rmSync, statSync } from "node:fs";
import { lstat, opendir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { getLegacySubagentsRoot, getProjectRoot, getSubagentsRoot, removeSessionArtifact, resolveSessionArtifactPath, sweepProjectResultArtifacts } from "../execution/spawn.ts";
import {
	isIdleSince,
	PROJECT_ROOT_MAX_AGE_MS,
	pruneStaleProjectRoots,
	pruneThreadRecords,
	readReferencedDurablePaths,
	type RepoRootCache,
	type ThreadRecord,
} from "../lifecycle/durable.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { isActiveOrParkedThread } from "../lifecycle/thread-shared.ts";
import { samePath } from "./managed-paths.ts";
import {
	pruneRecoveryRecords,
	readRecoveryRecords,
	RECOVERY_RECORD_MAX_AGE_MS,
	referencedRecoveryPaths,
} from "./recovery.ts";
import {
	hasForeignLiveActiveLock,
	hasLiveActiveLock,
	isMissingPathError,
	isTempOwnerAlive,
	listProjectDirs,
	probeTrustedStorageRoot,
	pruneEmptyProjectDirs,
	readPlainDirEntries,
	readTempOwnerMarker,
	SESSION_DIR_PREFIX,
	SWARM_DIR_PREFIX,
	sweepProjectDurableDirs,
	sweepProjectTempDirs,
	WORKTREE_DIR_PREFIX,
} from "./temp-hygiene.ts";
import { isPathInside, overlapsAnyPath } from "./worktree.ts";

/** Bytes a directory tree occupies synchronously (used by dry-run and explicit /subagents-cleanup). */
function directoryBytes(path: string): number {
	let total = 0;
	const stack = [path];
	while (stack.length > 0) {
		const current = stack.pop()!;
		const entries = readPlainDirEntries(current);
		if (!entries) continue;
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const child = join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(child);
				continue;
			}
			try {
				total += statSync(child).size;
			} catch {
				/* a racing delete simply costs nothing */
			}
		}
	}
	return total;
}

/** Async bounded directory byte counter for background sweeps so large worktrees never block the event loop. */
async function directoryBytesAsync(rootPath: string): Promise<number> {
	let total = 0;
	const stack = [rootPath];
	const STAT_CONCURRENCY = 16;
	while (stack.length > 0) {
		const current = stack.pop()!;
		let dir;
		try {
			const rootStats = await lstat(current);
			if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) continue;
			dir = await opendir(current);
		} catch {
			continue;
		}
		const files: string[] = [];
		try {
			for await (const entry of dir) {
				if (entry.isSymbolicLink()) continue;
				const child = join(current, entry.name);
				if (entry.isDirectory()) stack.push(child);
				else files.push(child);
			}
		} catch {
			/* ignore directory read errors */
		}
		for (let i = 0; i < files.length; i += STAT_CONCURRENCY) {
			const sizes = await Promise.all(
				files.slice(i, i + STAT_CONCURRENCY).map(async (file) => {
					try {
						const st = await lstat(file);
						return st.isSymbolicLink() ? 0 : st.size;
					} catch {
						return 0;
					}
				}),
			);
			for (const size of sizes) total += size;
		}
	}
	return total;
}

interface ProjectUsage {
	path: string;
	bytes: number;
	sessions: number;
	worktrees: number;
}

interface CleanupUsage {
	/** Per-project usage, largest first. */
	projects: ProjectUsage[];
	totalBytes: number;
}

function summarizeUsage(projects: ProjectUsage[]): CleanupUsage {
	const sorted = [...projects].sort((left, right) => right.bytes - left.bytes);
	return {
		projects: sorted,
		totalBytes: sorted.reduce((sum, project) => sum + project.bytes, 0),
	};
}

function countDirectories(path: string, prefixes: readonly string[]): number {
	const entries = readPlainDirEntries(path);
	if (!entries) return 0;
	return entries
		.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
		.filter((entry) => prefixes.some((prefix) => entry.name.startsWith(prefix))).length;
}

function countSessions(sessionsDir: string): number {
	const entries = readPlainDirEntries(sessionsDir);
	if (!entries) return 0;
	return entries
		.filter((entry) => !entry.isSymbolicLink() && (
			(entry.isDirectory() && entry.name.startsWith(SESSION_DIR_PREFIX)) ||
			(entry.isFile() && entry.name.endsWith(".jsonl"))
		)).length;
}

/** Report what the durable root currently holds, so cleanup decisions are
 * evidence-based instead of a guess about which run left what. */
export function measureDurableUsage(root: string): CleanupUsage {
	return summarizeUsage(
		listProjectDirs(root).map((path) => ({
			path,
			bytes: directoryBytes(path),
			sessions: countSessions(join(path, "sessions")),
			worktrees: countDirectories(join(path, "worktrees"), [WORKTREE_DIR_PREFIX]),
		})),
	);
}

interface CleanupResult {
	before: CleanupUsage;
	after: CleanupUsage;
	/** Bytes actually reclaimed, measured rather than estimated. */
	freedBytes: number;
	/** Project roots removed because nothing was using them. */
	removedProjects: string[];
	/** Count of parked recovery records that still claim kept artifacts. */
	parkedRecords: number;
}

/** Fail-closed existence check: returns false only on ENOENT/ENOTDIR so
 * temporary permission errors protect manifests instead of allowing deletion. */
function pathExistsFailClosed(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		return !isMissingPathError(error);
	}
}

/** Drain the legacy `~/.pi/agent/ferris-pi-subagents` directory after moving
 * runtime storage into the OS temp directory. Fails closed on any legacy
 * manifest, lock file, symlinked root, or foreign owner so unrecovered
 * pre-upgrade work is never deleted. */
export function cleanupLegacySubagentsRoot(configPath: string, now = Date.now()): number {
	const legacyRoot = getLegacySubagentsRoot(configPath);
	if (samePath(legacyRoot, getSubagentsRoot(configPath))) return 0;
	try {
		if (!probeTrustedStorageRoot(legacyRoot)) return 0;
	} catch {
		return 0;
	}
	if (
		pathExistsFailClosed(join(legacyRoot, "pi-subagents-recovery.json")) ||
		pathExistsFailClosed(join(legacyRoot, "pi-subagents-recovery.json.lock"))
	) {
		return 0;
	}
	const beforeBytes = directoryBytes(legacyRoot);
	const protectedProject = (projectDir: string): boolean =>
		pathExistsFailClosed(join(projectDir, "pi-subagents-threads.json")) ||
		pathExistsFailClosed(join(projectDir, "pi-subagents-threads.json.lock"));
	const claimedLegacyProjects = listProjectDirs(legacyRoot).filter(protectedProject);
	const keep = (path: string) => claimedLegacyProjects.some((dir) => isPathInside(dir, path));

	sweepProjectTempDirs(legacyRoot, { now, keep });
	sweepProjectDurableDirs(legacyRoot, { now, keep });
	sweepProjectResultArtifacts(legacyRoot, { now, keepProject: protectedProject });
	const cutoffMs = now - PROJECT_ROOT_MAX_AGE_MS;
	for (const projectDir of listProjectDirs(legacyRoot)) {
		if (protectedProject(projectDir)) continue;
		if (!isIdleSince(projectDir, cutoffMs, now)) continue;
		try {
			rmSync(projectDir, { recursive: true, force: true });
		} catch {
			/* best-effort; retry next pass */
		}
	}
	pruneEmptyProjectDirs(legacyRoot, { keepProject: protectedProject });
	return Math.max(0, beforeBytes - directoryBytes(legacyRoot));
}

/** Validate both recovery and thread manifests before deleting any expired
 * artifacts, keeping each thread manifest to a single read and preventing
 * cross-manifest deletion of shared worktrees. */
async function pruneAndCollectReferences(
	configPath: string,
	now: number,
): Promise<{ records: ThreadRecord[]; claimed: Set<string> }> {
	probeTrustedStorageRoot(getSubagentsRoot(configPath));
	const repoRootCache: RepoRootCache = new Map();
	let recoveryRecords = await readRecoveryRecords(configPath);
	const recoveryPaths = await referencedRecoveryPaths(configPath, recoveryRecords);
	const records = await pruneThreadRecords(configPath, now, { protectedPaths: recoveryPaths, repoRootCache });
	const hasExpiredRecovery = recoveryRecords.some((record) => now - record.createdAt > RECOVERY_RECORD_MAX_AGE_MS);
	if (hasExpiredRecovery) {
		const threadPaths = new Set<string>();
		for (const record of records) {
			if (record.sessionDir) threadPaths.add(record.sessionDir);
			if (record.worktree) threadPaths.add(record.worktree.tempDir);
		}
		recoveryRecords = await pruneRecoveryRecords(configPath, now, { protectedPaths: threadPaths });
	}
	const claimed = await readReferencedDurablePaths(configPath, records, recoveryRecords);
	return { records, claimed };
}

/** Measure both the active temp root and any remaining legacy agent-dir root
 * so dry-run reports match what `/subagents-cleanup` will reclaim. */
export function measureStorageUsage(configPath: string): CleanupUsage {
	const activeRoot = getSubagentsRoot(configPath);
	const legacyRoot = getLegacySubagentsRoot(configPath);
	const roots = samePath(activeRoot, legacyRoot) ? [activeRoot] : [activeRoot, legacyRoot];
	return summarizeUsage(roots.flatMap((root) => measureDurableUsage(root).projects));
}

function hasLiveSwarmDir(projectDir: string): boolean {
	const swarmRoot = join(projectDir, "swarm");
	const entries = readPlainDirEntries(swarmRoot);
	if (!entries) return false;
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith(SWARM_DIR_PREFIX)) continue;
		const path = join(swarmRoot, entry.name);
		if (hasLiveActiveLock(path)) return true;
		const owner = readTempOwnerMarker(path);
		if (owner && isTempOwnerAlive(owner)) return true;
	}
	return false;
}

async function pruneInactiveProjects(
	configPath: string,
	root: string,
	claimed: ReadonlySet<string>,
	activeProjects: ReadonlySet<string> | undefined,
	now: number,
): Promise<{ staleRemoved: string[]; emptyRemoved: string[] }> {
	const liveSwarmProjects = listProjectDirs(root).filter(hasLiveSwarmDir);
	const protectedProjects = new Set<string>([...(activeProjects ?? []), ...liveSwarmProjects]);
	const staleReferenced = protectedProjects.size > 0 ? new Set([...claimed, ...protectedProjects]) : claimed;
	const staleRemoved = await pruneStaleProjectRoots(configPath, { referenced: staleReferenced, now }).catch(() => [] as string[]);
	const emptyRemoved = pruneEmptyProjectDirs(
		root,
		protectedProjects.size > 0 ? { keepProject: (dir) => protectedProjects.has(dir) } : undefined,
	);
	return { staleRemoved, emptyRemoved };
}

/** Reclaim unclaimed artifacts. Parked recovery work, live owners' directories
 * and every path a manifest still references always survive. When `runtime` is
 * supplied, settled sessions and result files from the current process are
 * reclaimed immediately too. */
export async function runStorageCleanup(
	configPath: string,
	options: { now?: number; runtime?: Pick<SubagentRuntime, "threads"> & Partial<Pick<SubagentRuntime, "resultFiles">> } = {},
): Promise<CleanupResult> {
	const now = options.now ?? Date.now();
	const root = getSubagentsRoot(configPath);
	const before = measureStorageUsage(configPath);
	const { records, claimed } = await pruneAndCollectReferences(configPath, now);
	const protectedPaths = options.runtime ? protectedSessionPaths(options.runtime, claimed) : [...claimed];
	const keep = createPathProtector(protectedPaths);
	const protectedResults = new Set<string>();
	if (options.runtime) {
		for (const thread of options.runtime.threads.values()) {
			const settled = (thread.state === "completed" || thread.state === "failed" || thread.state === "stopped")
				&& thread.lifecycleOperation === undefined;
			const resultFile = thread.lastResult?.resultFile;
			if (!settled && resultFile) protectedResults.add(resultFile);
		}
	}
	const keepResults = (path: string) => keep(path) || protectedResults.has(path);

	sweepProjectTempDirs(root, { now });
	sweepProjectDurableDirs(root, { keep, now });
	sweepProjectResultArtifacts(root, { now, keep: keepResults });
	if (options.runtime) {
		// Explicit cleanup reclaims completed/failed/stopped threads' sessions and
		// result files immediately alongside expired/over-budget ones.
		const resultDeletions: Array<Promise<void>> = [];
		const seenResults = new Set<string>();
		const queueResultDelete = (resultFile: string) => {
			if (seenResults.has(resultFile)) return;
			seenResults.add(resultFile);
			resultDeletions.push(
				rm(resultFile, { force: true })
					.then(() => { options.runtime?.resultFiles?.delete(resultFile); })
					.catch(() => undefined),
			);
		};
		for (const thread of options.runtime.threads.values()) {
			const settled = (thread.state === "completed" || thread.state === "failed" || thread.state === "stopped")
				&& thread.lifecycleOperation === undefined;
			const resultFile = thread.lastResult?.resultFile;
			if (!settled) continue;
			const sessionArtifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
			if (thread.sessionDir && (!sessionArtifact || !keep(sessionArtifact))) {
				try { removeSessionArtifact(thread.sessionDir, thread.sessionId); } catch { /* wait for next pass */ }
			}
			if (resultFile && !keep(resultFile)) queueResultDelete(resultFile);
		}
		if (options.runtime.resultFiles) {
			for (const resultFile of options.runtime.resultFiles) {
				if (protectedResults.has(resultFile) || keep(resultFile)) continue;
				queueResultDelete(resultFile);
			}
		}
		if (resultDeletions.length > 0) await Promise.all(resultDeletions);
		await reclaimWithinBudgets(root, keep, now, PROJECT_BUDGET_BYTES, TOTAL_STORAGE_BUDGET_BYTES);
	}
	const activeProjects = options.runtime ? activeProjectDirs(configPath, options.runtime) : undefined;
	const cleanupReferenced = protectedResults.size ? new Set([...claimed, ...protectedResults]) : claimed;
	const { staleRemoved, emptyRemoved } = await pruneInactiveProjects(configPath, root, cleanupReferenced, activeProjects, now);
	cleanupLegacySubagentsRoot(configPath, now);
	const removedProjects = [...new Set([...staleRemoved, ...emptyRemoved])];

	const after = measureStorageUsage(configPath);
	return {
		before,
		after,
		freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
		removedProjects,
		parkedRecords: records.filter((record) => record.state === "parked").length,
	};
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return bytes + " B";
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return value.toFixed(value >= 10 ? 0 : 1) + " " + units[unit];
}

/** Sessions of settled runs are kept only so a follow-up can resume them. After
 * this window they are pure disk cost: `subagent_message` with
 * `context: "summary"` still works, and rework usually starts long before it. */
const SETTLED_SESSION_MAX_AGE_MS = 30 * 60 * 1_000;

/** Recent sessions are never reclaimed regardless of budget: a follow-up can
 * legitimately arrive seconds after settlement. */
const RECENT_SESSION_FLOOR_MS = 5 * 60 * 1_000;

/** Automatic passes are paced by settlement, so a burst of finished runs costs
 * one sweep instead of one per run. */
const AUTO_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;

/** Upper bound for one project's artifacts; the oldest settled sessions go
 * first until the project fits. */
const PROJECT_BUDGET_BYTES = 256 * 1024 * 1024;

/** Global upper bound across all projects under the subagents root. */
const TOTAL_STORAGE_BUDGET_BYTES = 512 * 1024 * 1024;

let lastAutomaticCleanupAt = 0;

interface AutomaticCleanupOptions {
	now?: number;
	/** Per-project artifact budget. */
	budgetBytes?: number;
	/** Global artifact budget across all projects. */
	totalBudgetBytes?: number;
	/** Ignore the pacing clock (tests, or an explicit pass). */
	force?: boolean;
}

/** Another Pi process may still be preparing its checkpoint. Its owner marker
 * protects the session even when this runtime has no thread or manifest for it. */
function hasForeignLiveOwner(path: string): boolean {
	const owner = readTempOwnerMarker(path);
	return owner !== undefined && owner.pid !== process.pid && isTempOwnerAlive(owner);
}

interface SettledSession {
	path: string;
	mtimeMs: number;
	isFile: boolean;
}

async function settledSessionsAsync(projectRoot: string): Promise<SettledSession[]> {
	const dir = join(projectRoot, "sessions");
	const entries = readPlainDirEntries(dir);
	if (!entries) return [];
	const foreignActive = hasForeignLiveActiveLock(dir);
	const settled = await Promise.all(entries.map(async (entry): Promise<SettledSession | undefined> => {
		if (entry.isSymbolicLink()) return undefined;
		const path = join(dir, entry.name);
		if (entry.isDirectory() && entry.name.startsWith(SESSION_DIR_PREFIX)) {
			if (hasForeignLiveOwner(path)) return undefined;
			try {
				// Pi appends the transcript in place, leaving the parent mtime
				// unchanged. Settlement also refreshes the directory timestamp.
				const [dirStat, children] = await Promise.all([
					stat(path),
					readdir(path, { withFileTypes: true }),
				]);
				const fileMtimes = await Promise.all(
					children
						.filter((file) => file.isFile())
						.map((file) => stat(join(path, file.name)).then((st) => st.mtimeMs)),
				);
				let mtimeMs = dirStat.mtimeMs;
				for (const mtime of fileMtimes) mtimeMs = Math.max(mtimeMs, mtime);
				return { path, mtimeMs, isFile: false };
			} catch {
				return undefined;
			}
		}
		if (entry.isFile() && entry.name.endsWith(".jsonl") && !foreignActive) {
			try {
				return { path, mtimeMs: (await stat(path)).mtimeMs, isFile: true };
			} catch {
				return undefined;
			}
		}
		return undefined;
	}));
	return settled.filter((session): session is SettledSession => session !== undefined);
}

async function removeSettledSessionAsync(session: SettledSession): Promise<number> {
	const bytes = session.isFile ? (await stat(session.path)).size : await directoryBytesAsync(session.path);
	await rm(session.path, session.isFile ? { force: true } : { recursive: true, force: true });
	return bytes;
}

/** Reclaim expired sessions, then oldest eligible sessions per project and across
 * all projects using a single per-pass project size cache. */
async function reclaimWithinBudgets(
	root: string,
	keep: (path: string) => boolean,
	now: number,
	projectBudgetBytes: number,
	totalBudgetBytes: number,
): Promise<number> {
	const projects = listProjectDirs(root);
	if (projects.length === 0) return 0;
	const projectBytesCache = new Map<string, number>();
	const getProjectBytes = async (projectPath: string): Promise<number> => {
		let cached = projectBytesCache.get(projectPath);
		if (cached === undefined) {
			cached = await directoryBytesAsync(projectPath);
			projectBytesCache.set(projectPath, cached);
		}
		return cached;
	};
	const ageLimit = Math.max(SETTLED_SESSION_MAX_AGE_MS, RECENT_SESSION_FLOOR_MS);
	const sessionsPerProject = await Promise.all(projects.map(settledSessionsAsync));
	let freed = 0;
	const survivingCandidates: SettledSession[] = [];

	for (const [projectIndex, projectPath] of projects.entries()) {
		const candidates = sessionsPerProject[projectIndex]!
			.filter((session) => now - session.mtimeMs >= RECENT_SESSION_FLOOR_MS && !keep(session.path))
			.sort((left, right) => left.mtimeMs - right.mtimeMs);
		for (let i = 0; i < candidates.length; i++) {
			const session = candidates[i]!;
			const age = now - session.mtimeMs;
			if (age < ageLimit && await getProjectBytes(projectPath) <= projectBudgetBytes) {
				survivingCandidates.push(...candidates.slice(i));
				break;
			}
			try {
				const bytes = await removeSettledSessionAsync(session);
				freed += bytes;
				const cached = projectBytesCache.get(projectPath);
				if (cached !== undefined) projectBytesCache.set(projectPath, Math.max(0, cached - bytes));
			} catch {
				/* a locked entry waits for the next pass */
			}
		}
	}

	if (survivingCandidates.length === 0) return freed;
	survivingCandidates.sort((left, right) => left.mtimeMs - right.mtimeMs);
	const projectSizes = await Promise.all(projects.map(getProjectBytes));
	let totalBytes = projectSizes.reduce((sum, size) => sum + size, 0);
	if (totalBytes <= totalBudgetBytes) return freed;
	for (const session of survivingCandidates) {
		if (totalBytes <= totalBudgetBytes) break;
		try {
			const bytes = await removeSettledSessionAsync(session);
			freed += bytes;
			totalBytes = Math.max(0, totalBytes - bytes);
		} catch {
			/* a locked entry waits for the next pass */
		}
	}
	return freed;
}

function protectedSessionPaths(
	runtime: Pick<SubagentRuntime, "threads"> & Partial<Pick<SubagentRuntime, "sessionDirs">>,
	claimed: ReadonlySet<string>,
): string[] {
	const protectedPaths = [...claimed];
	for (const thread of runtime.threads.values()) {
		if (!isActiveOrParkedThread(thread) || !thread.sessionDir) continue;
		const artifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
		if (artifact) protectedPaths.push(artifact);
	}
	// Swarm members idle between board wakeups keep their retained sessions in
	// `sessionDirs` (for warm forks and in-place model switches) while their
	// last run is already settled; protect those too.
	for (const sessionDir of runtime.sessionDirs ?? []) protectedPaths.push(sessionDir);
	return protectedPaths;
}

export function activeProjectDirs(
	configPath: string,
	runtime: Pick<SubagentRuntime, "threads"> & Partial<Pick<SubagentRuntime, "swarmProjects">>,
): Set<string> {
	const active = new Set<string>();
	for (const thread of runtime.threads.values()) {
		if (isActiveOrParkedThread(thread)) {
			active.add(getProjectRoot(configPath, thread.cwd));
		}
	}
	for (const cwd of runtime.swarmProjects ?? []) active.add(getProjectRoot(configPath, cwd));
	return active;
}

function createPathProtector(protectedPaths: readonly string[]): (path: string) => boolean {
	return (path: string) => overlapsAnyPath(path, protectedPaths);
}

/** Reclaim what nothing references, then keep each project and the total root
 * inside budget and remove stale/empty directories. Safe to call at any time:
 * live runs, parked recovery work and recently settled sessions are protected. */
export async function runAutomaticCleanup(
	runtime: Pick<SubagentRuntime, "configPath" | "threads"> & Partial<Pick<SubagentRuntime, "resultFiles">>,
	options: AutomaticCleanupOptions = {},
): Promise<{ freedBytes: number; skipped: boolean }> {
	const now = options.now ?? Date.now();
	if (!options.force && now - lastAutomaticCleanupAt < AUTO_CLEANUP_INTERVAL_MS) return { freedBytes: 0, skipped: true };
	lastAutomaticCleanupAt = now;
	const root = getSubagentsRoot(runtime.configPath);
	let claimed: Set<string>;
	try {
		({ claimed } = await pruneAndCollectReferences(runtime.configPath, now));
	} catch {
		// Unknown references or untrusted roots cannot authorize deleting any artifacts.
		return { freedBytes: 0, skipped: true };
	}
	const keep = createPathProtector(protectedSessionPaths(runtime, claimed));
	const keepResults = (path: string) => keep(path) || runtime.resultFiles?.has(path) === true;

	let freedBytes = 0;
	sweepProjectTempDirs(root, { now });
	sweepProjectDurableDirs(root, { keep, now });
	freedBytes += sweepProjectResultArtifacts(root, { now, keep: keepResults });
	freedBytes += await reclaimWithinBudgets(
		root,
		keep,
		now,
		options.budgetBytes ?? PROJECT_BUDGET_BYTES,
		options.totalBudgetBytes ?? TOTAL_STORAGE_BUDGET_BYTES,
	);
	const activeProjects = activeProjectDirs(runtime.configPath, runtime);
	const autoReferenced = runtime.resultFiles?.size ? new Set([...claimed, ...runtime.resultFiles]) : claimed;
	await pruneInactiveProjects(runtime.configPath, root, autoReferenced, activeProjects, now);
	freedBytes += cleanupLegacySubagentsRoot(runtime.configPath, now);
	return { freedBytes: Math.max(0, freedBytes), skipped: false };
}

/** Record that a full sweep just ran (e.g. startup bootstrap) so the pacing
 * window avoids repeating it immediately on the first user turn. */
export function noteAutomaticCleanupRun(now = Date.now()): void {
	lastAutomaticCleanupAt = now;
}
