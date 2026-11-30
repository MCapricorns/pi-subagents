/**
 * Automatic and explicit storage cleanup for the temp-backed subagent roots.
 *
 * Long workflows leave three kinds of bytes behind: retained child sessions,
 * detached worktrees, and Markdown result excerpts. This module reports disk
 * usage, enforces age and byte budgets per project and globally, removes empty
 * directories, and drains the legacy `~/.pi/agent/ferris-pi-subagents` folder
 * without touching live work or parked recovery records.
 */

import { type Dirent, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLegacySubagentsRoot, getProjectRoot, getSubagentsRoot, removeSessionArtifact, resolveSessionArtifactPath, sweepProjectResultArtifacts } from "../execution/spawn.ts";
import {
	isIdleSince,
	PROJECT_ROOT_MAX_AGE_MS,
	pruneStaleProjectRoots,
	pruneThreadRecords,
	readReferencedDurablePaths,
	type ThreadRecord,
} from "../lifecycle/durable.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { isFlatSessionsContainer, samePath } from "./managed-paths.ts";
import {
	pruneRecoveryRecords,
	readRecoveryRecords,
	RECOVERY_RECORD_MAX_AGE_MS,
	referencedRecoveryPaths,
} from "./recovery.ts";
import {
	hasForeignLiveActiveLock,
	isTempOwnerAlive,
	listProjectDirs,
	probeTrustedStorageRoot,
	pruneEmptyProjectDirs,
	readTempOwnerMarker,
	sweepProjectDurableDirs,
	sweepProjectTempDirs,
} from "./temp-hygiene.ts";
import { isPathInside } from "./worktree.ts";

/** Bytes a directory tree occupies, without following symlinks. */
function directoryBytes(path: string): number {
	let total = 0;
	const stack = [path];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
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

interface CleanupUsage {
	/** Per-project usage, largest first. */
	projects: Array<{ path: string; bytes: number; sessions: number; worktrees: number }>;
	totalBytes: number;
}

function countDirectories(path: string, prefixes: readonly string[]): number {
	try {
		if (!lstatSync(path).isDirectory()) return 0;
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
			.filter((entry) => prefixes.some((prefix) => entry.name.startsWith(prefix))).length;
	} catch {
		return 0;
	}
}

function countSessions(sessionsDir: string): number {
	try {
		if (!lstatSync(sessionsDir).isDirectory()) return 0;
		return readdirSync(sessionsDir, { withFileTypes: true })
			.filter((entry) => !entry.isSymbolicLink() && (
				(entry.isDirectory() && entry.name.startsWith("pi-subagent-session-")) ||
				(entry.isFile() && entry.name.endsWith(".jsonl"))
			)).length;
	} catch {
		return 0;
	}
}

/** Report what the durable root currently holds, so cleanup decisions are
 * evidence-based instead of a guess about which run left what. */
export function measureDurableUsage(root: string): CleanupUsage {
	const measured = listProjectDirs(root)
		.map((path) => ({
			path,
			bytes: directoryBytes(path),
			sessions: countSessions(join(path, "sessions")),
			worktrees: countDirectories(join(path, "worktrees"), ["pi-subagent-worktree-"]),
		}))
		.sort((left, right) => right.bytes - left.bytes);
	return {
		projects: measured,
		totalBytes: measured.reduce((sum, project) => sum + project.bytes, 0),
	};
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
		const code = (error as NodeJS.ErrnoException).code;
		return code !== "ENOENT" && code !== "ENOTDIR";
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
	let recoveryRecords = await readRecoveryRecords(configPath);
	const recoveryPaths = await referencedRecoveryPaths(configPath, recoveryRecords);
	const records = await pruneThreadRecords(configPath, now, { protectedPaths: recoveryPaths });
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
	const measured = roots
		.flatMap((root) => measureDurableUsage(root).projects)
		.sort((left, right) => right.bytes - left.bytes);
	return {
		projects: measured,
		totalBytes: measured.reduce((sum, project) => sum + project.bytes, 0),
	};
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

	sweepProjectTempDirs(root, { now });
	sweepProjectDurableDirs(root, { keep, now });
	sweepProjectResultArtifacts(root, { now });
	if (options.runtime) {
		// Explicit cleanup reclaims completed/failed/stopped threads' sessions and
		// result files immediately alongside expired/over-budget ones.
		const protectedResults = new Set<string>();
		for (const thread of options.runtime.threads.values()) {
			const settled = (thread.state === "completed" || thread.state === "failed" || thread.state === "stopped")
				&& thread.lifecycleOperation === undefined;
			const resultFile = thread.lastResult?.resultFile;
			if (!settled) {
				if (resultFile) protectedResults.add(resultFile);
				continue;
			}
			const sessionArtifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
			if (thread.sessionDir && (!sessionArtifact || !keep(sessionArtifact))) {
				try { removeSessionArtifact(thread.sessionDir, thread.sessionId); } catch { /* wait for next pass */ }
			}
			if (resultFile && !keep(resultFile)) {
				try { rmSync(resultFile, { force: true }); } catch { /* best-effort */ }
			}
		}
		if (options.runtime.resultFiles) {
			for (const resultFile of options.runtime.resultFiles) {
				if (protectedResults.has(resultFile) || keep(resultFile)) continue;
				try {
					rmSync(resultFile, { force: true });
					options.runtime.resultFiles.delete(resultFile);
				} catch { /* best-effort */ }
			}
		}
		for (const project of listProjectDirs(root)) {
			reclaimSettledSessions(project, keep, now, SETTLED_SESSION_MAX_AGE_MS, PROJECT_BUDGET_BYTES);
		}
		reclaimAcrossProjects(root, keep, now, TOTAL_STORAGE_BUDGET_BYTES);
	}
	const activeProjects = options.runtime ? activeProjectDirs(configPath, options.runtime) : undefined;
	const staleReferenced = activeProjects ? new Set([...claimed, ...activeProjects]) : claimed;
	const staleRemoved = await pruneStaleProjectRoots(configPath, { referenced: staleReferenced, now }).catch(() => [] as string[]);
	const emptyRemoved = pruneEmptyProjectDirs(root, activeProjects ? { keepProject: (dir) => activeProjects.has(dir) } : undefined);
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

function settledSessions(projectRoot: string): SettledSession[] {
	const dir = join(projectRoot, "sessions");
	let entries: Dirent[];
	try {
		if (!lstatSync(dir).isDirectory()) return [];
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const foreignActive = hasForeignLiveActiveLock(dir);
	const results: SettledSession[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory() && entry.name.startsWith("pi-subagent-session-")) {
			if (hasForeignLiveOwner(path)) continue;
			try {
				// Pi appends the transcript in place, leaving the parent mtime
				// unchanged. Settlement also refreshes the directory timestamp.
				let mtimeMs = statSync(path).mtimeMs;
				for (const file of readdirSync(path, { withFileTypes: true })) {
					if (file.isFile()) mtimeMs = Math.max(mtimeMs, statSync(join(path, file.name)).mtimeMs);
				}
				results.push({ path, mtimeMs, isFile: false });
			} catch {
				/* ignore racing delete */
			}
			continue;
		}
		if (entry.isFile() && entry.name.endsWith(".jsonl") && !foreignActive) {
			try {
				results.push({ path, mtimeMs: statSync(path).mtimeMs, isFile: true });
			} catch {
				/* ignore racing delete */
			}
		}
	}
	return results;
}

function removeSettledSession(session: SettledSession): number {
	const bytes = session.isFile ? statSync(session.path).size : directoryBytes(session.path);
	rmSync(session.path, session.isFile ? { force: true } : { recursive: true, force: true });
	return bytes;
}

/** Reclaim expired sessions, then the oldest eligible sessions under budget
 * pressure. Avoids measuring full project bytes (including worktrees) unless
 * non-expired sessions remain eligible for budget eviction. */
function reclaimSettledSessions(
	projectPath: string,
	keep: (path: string) => boolean,
	now: number,
	maxAgeMs: number,
	budgetBytes: number,
): number {
	const ageLimit = Math.max(maxAgeMs, RECENT_SESSION_FLOOR_MS);
	const candidates = settledSessions(projectPath)
		.filter((session) => now - session.mtimeMs >= RECENT_SESSION_FLOOR_MS && !keep(session.path))
		.sort((left, right) => left.mtimeMs - right.mtimeMs);
	if (candidates.length === 0) return 0;
	let freed = 0;
	let projectBytes: number | undefined;
	for (const session of candidates) {
		const age = now - session.mtimeMs;
		if (age < ageLimit) {
			projectBytes ??= directoryBytes(projectPath);
			if (projectBytes <= budgetBytes) break;
		}
		try {
			const bytes = removeSettledSession(session);
			freed += bytes;
			if (projectBytes !== undefined) projectBytes = Math.max(0, projectBytes - bytes);
		} catch {
			/* a locked entry waits for the next pass */
		}
	}
	return freed;
}

/** Enforce a global byte budget across all projects, evicting the oldest
 * unprotected settled sessions (past the recent floor) first. */
function reclaimAcrossProjects(
	root: string,
	keep: (path: string) => boolean,
	now: number,
	totalBudgetBytes: number,
): number {
	const projects = listProjectDirs(root);
	if (projects.length === 0) return 0;
	const candidates = projects
		.flatMap((projectPath) => settledSessions(projectPath))
		.filter((session) => now - session.mtimeMs >= RECENT_SESSION_FLOOR_MS && !keep(session.path))
		.sort((left, right) => left.mtimeMs - right.mtimeMs);
	if (candidates.length === 0) return 0;
	let totalBytes = projects.reduce((sum, projectPath) => sum + directoryBytes(projectPath), 0);
	if (totalBytes <= totalBudgetBytes) return 0;
	let freed = 0;
	for (const session of candidates) {
		if (totalBytes <= totalBudgetBytes) break;
		try {
			const bytes = removeSettledSession(session);
			freed += bytes;
			totalBytes = Math.max(0, totalBytes - bytes);
		} catch {
			/* a locked entry waits for the next pass */
		}
	}
	return freed;
}

function protectedSessionPaths(runtime: Pick<SubagentRuntime, "threads">, claimed: ReadonlySet<string>): string[] {
	const protectedPaths = [...claimed];
	for (const thread of runtime.threads.values()) {
		const activeOrParked = thread.lifecycleOperation !== undefined
			|| thread.state === "queued"
			|| thread.state === "running"
			|| thread.state === "interrupting"
			|| thread.state === "parked";
		if (!activeOrParked || !thread.sessionDir) continue;
		if (isFlatSessionsContainer(thread.sessionDir)) {
			const artifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
			if (artifact) protectedPaths.push(artifact);
		} else {
			protectedPaths.push(thread.sessionDir);
		}
	}
	return protectedPaths;
}

export function activeProjectDirs(configPath: string, runtime: Pick<SubagentRuntime, "threads">): Set<string> {
	const active = new Set<string>();
	for (const thread of runtime.threads.values()) {
		if (
			thread.lifecycleOperation !== undefined ||
			thread.state === "queued" ||
			thread.state === "running" ||
			thread.state === "interrupting" ||
			thread.state === "parked"
		) {
			active.add(getProjectRoot(configPath, thread.cwd));
		}
	}
	return active;
}

function createPathProtector(protectedPaths: readonly string[]): (path: string) => boolean {
	return (path: string) => protectedPaths.some((kept) => isPathInside(path, kept) || isPathInside(kept, path));
}

/** Reclaim what nothing references, then keep each project and the total root
 * inside budget and remove stale/empty directories. Safe to call at any time:
 * live runs, parked recovery work and recently settled sessions are protected. */
export async function runAutomaticCleanup(
	runtime: Pick<SubagentRuntime, "configPath" | "threads">,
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

	let freedBytes = 0;
	const trackRemoval = {
		measureBeforeRemove: directoryBytes,
		onRemoved: (bytes: number) => { freedBytes += bytes; },
	};
	sweepProjectTempDirs(root, { now, ...trackRemoval });
	sweepProjectDurableDirs(root, { keep, now, ...trackRemoval });
	freedBytes += sweepProjectResultArtifacts(root, { now });
	for (const projectPath of listProjectDirs(root)) {
		freedBytes += reclaimSettledSessions(
			projectPath,
			keep,
			now,
			SETTLED_SESSION_MAX_AGE_MS,
			options.budgetBytes ?? PROJECT_BUDGET_BYTES,
		);
	}
	freedBytes += reclaimAcrossProjects(root, keep, now, options.totalBudgetBytes ?? TOTAL_STORAGE_BUDGET_BYTES);
	const activeProjects = activeProjectDirs(runtime.configPath, runtime);
	const staleReferenced = new Set([...claimed, ...activeProjects]);
	const beforeStale = directoryBytes(root);
	await pruneStaleProjectRoots(runtime.configPath, { now, referenced: staleReferenced }).catch(() => undefined);
	freedBytes += Math.max(0, beforeStale - directoryBytes(root));
	pruneEmptyProjectDirs(root, { keepProject: (dir) => activeProjects.has(dir) });
	freedBytes += cleanupLegacySubagentsRoot(runtime.configPath, now);
	return { freedBytes: Math.max(0, freedBytes), skipped: false };
}

/** Record that a full sweep just ran (e.g. startup bootstrap) so the pacing
 * window avoids repeating it immediately on the first user turn. */
export function noteAutomaticCleanupRun(now = Date.now()): void {
	lastAutomaticCleanupAt = now;
}

/** Reset the pacing clock so the next settlement performs a real pass. */
export function resetAutomaticCleanupClock(): void {
	lastAutomaticCleanupAt = 0;
}
