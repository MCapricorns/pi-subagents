/** Automatic and explicit storage cleanup for temp-backed and legacy subagent roots. */
import { lstatSync, rmSync, statSync } from "node:fs";
import { lstat, opendir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { getLegacySubagentsRoot, getProjectRoot, getSubagentsRoot, removeSessionArtifact, resolveSessionArtifactPath, sweepProjectResultArtifacts } from "../execution/spawn.ts";
import { isIdleSince, PROJECT_ROOT_MAX_AGE_MS, pruneStaleProjectRoots, removeLegacyThreadManifests } from "../lifecycle/durable.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { isActiveThread } from "../lifecycle/thread-shared.ts";
import { samePath } from "./managed-paths.ts";
import { pruneRecoveryRecords, readRecoveryRecords, RECOVERY_RECORD_MAX_AGE_MS, referencedRecoveryPaths } from "./recovery.ts";
import {
	hasForeignLiveActiveLock, isMissingPathError, isOwnedTempDirLive, isTempOwnerAlive, listProjectDirs,
	probeTrustedStorageRoot, pruneEmptyProjectDirs, readPlainDirEntries, readTempOwnerMarker,
	SESSION_DIR_PREFIX, SWARM_DIR_PREFIX, sweepProjectDurableDirs, sweepProjectTempDirs, WORKTREE_DIR_PREFIX,
} from "./temp-hygiene.ts";
import { overlapsAnyPath } from "./worktree.ts";

const SETTLED_SESSION_MAX_AGE_MS = 30 * 60 * 1_000, RECENT_SESSION_FLOOR_MS = 5 * 60 * 1_000, AUTO_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;
const PROJECT_BUDGET_BYTES = 256 * 1024 * 1024, TOTAL_STORAGE_BUDGET_BYTES = 512 * 1024 * 1024;
let lastAutomaticCleanupAt = 0;

interface ProjectUsage { path: string; bytes: number; sessions: number; worktrees: number; }
interface CleanupUsage { projects: ProjectUsage[]; totalBytes: number; }
interface CleanupResult { before: CleanupUsage; after: CleanupUsage; freedBytes: number; removedProjects: string[]; }
interface AutomaticCleanupOptions { now?: number; budgetBytes?: number; totalBudgetBytes?: number; force?: boolean; }
interface SettledSession { path: string; mtimeMs: number; isFile: boolean; }
type CleanupRuntime = Pick<SubagentRuntime, "threads"> & Partial<Pick<SubagentRuntime, "resultFiles" | "sessionDirs" | "swarmSessions" | "swarmProjects">>;

function directoryBytes(path: string): number {
	let total = 0;
	for (const stack = [path]; stack.length > 0; ) {
		const current = stack.pop()!;
		for (const entry of readPlainDirEntries(current) ?? []) {
			if (entry.isSymbolicLink()) continue;
			const child = join(current, entry.name);
			if (entry.isDirectory()) stack.push(child);
			else try { total += statSync(child).size; } catch { /* racing delete */ }
		}
	}
	return total;
}
/** Bounded-concurrency async tree byte counter so background sweeps never block the event loop. */
async function directoryBytesAsync(rootPath: string): Promise<number> {
	let total = 0;
	for (const stack = [rootPath]; stack.length > 0; ) {
		const current = stack.pop()!;
		let dir;
		try {
			const st = await lstat(current);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
			dir = await opendir(current);
		} catch { continue; }
		const files: string[] = [];
		try {
			for await (const entry of dir) {
				if (entry.isSymbolicLink()) continue;
				const child = join(current, entry.name);
				if (entry.isDirectory()) stack.push(child); else files.push(child);
			}
		} catch { /* ignore read errors */ }
		for (let i = 0; i < files.length; i += 16) {
			const sizes = await Promise.all(files.slice(i, i + 16).map(async (f) => {
				try { const st = await lstat(f); return st.isSymbolicLink() ? 0 : st.size; } catch { return 0; }
			}));
			for (const size of sizes) total += size;
		}
	}
	return total;
}
const summarizeUsage = (projects: ProjectUsage[]): CleanupUsage => {
	const sorted = [...projects].sort((a, b) => b.bytes - a.bytes);
	return { projects: sorted, totalBytes: sorted.reduce((sum, p) => sum + p.bytes, 0) };
};
export const measureDurableUsage = (root: string): CleanupUsage => summarizeUsage(listProjectDirs(root).map((path) => ({
	path, bytes: directoryBytes(path),
	sessions: (readPlainDirEntries(join(path, "sessions")) ?? []).filter((e) => !e.isSymbolicLink() && ((e.isDirectory() && e.name.startsWith(SESSION_DIR_PREFIX)) || (e.isFile() && e.name.endsWith(".jsonl")))).length,
	worktrees: (readPlainDirEntries(join(path, "worktrees")) ?? []).filter((e) => e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith(WORKTREE_DIR_PREFIX)).length,
})));
export function measureStorageUsage(configPath: string): CleanupUsage {
	const activeRoot = getSubagentsRoot(configPath), legacyRoot = getLegacySubagentsRoot(configPath);
	const roots = samePath(activeRoot, legacyRoot) ? [activeRoot] : [activeRoot, legacyRoot];
	return summarizeUsage(roots.flatMap((r) => measureDurableUsage(r).projects));
}
const pathExistsFailClosed = (path: string): boolean => { try { lstatSync(path); return true; } catch (error) { return !isMissingPathError(error); } };

/** Drain legacy `~/.pi/agent/ferris-pi-subagents` fail-closed on manifests, locks, symlinks, or foreign owners. */
export function cleanupLegacySubagentsRoot(configPath: string, now = Date.now()): number {
	const legacyRoot = getLegacySubagentsRoot(configPath);
	if (samePath(legacyRoot, getSubagentsRoot(configPath))) return 0;
	try { if (!probeTrustedStorageRoot(legacyRoot)) return 0; } catch { return 0; }
	if (pathExistsFailClosed(join(legacyRoot, "pi-subagents-recovery.json")) || pathExistsFailClosed(join(legacyRoot, "pi-subagents-recovery.json.lock"))) return 0;
	const beforeBytes = directoryBytes(legacyRoot);
	removeLegacyThreadManifests(legacyRoot);
	sweepProjectTempDirs(legacyRoot, { now });
	sweepProjectDurableDirs(legacyRoot, { now });
	sweepProjectResultArtifacts(legacyRoot, { now });
	const cutoffMs = now - PROJECT_ROOT_MAX_AGE_MS;
	for (const projectDir of listProjectDirs(legacyRoot)) {
		if (isIdleSince(projectDir, cutoffMs, now)) try { rmSync(projectDir, { recursive: true, force: true }); } catch { /* retry next pass */ }
	}
	pruneEmptyProjectDirs(legacyRoot);
	return Math.max(0, beforeBytes - directoryBytes(legacyRoot));
}
async function pruneAndCollectReferences(configPath: string, now: number): Promise<Set<string>> {
	const root = getSubagentsRoot(configPath);
	probeTrustedStorageRoot(root);
	removeLegacyThreadManifests(root);
	let recoveryRecords = await readRecoveryRecords(configPath);
	if (recoveryRecords.some((r) => now - r.createdAt > RECOVERY_RECORD_MAX_AGE_MS)) recoveryRecords = await pruneRecoveryRecords(configPath, now);
	return referencedRecoveryPaths(configPath, recoveryRecords);
}
function hasLiveSwarmDir(projectDir: string): boolean {
	const swarmRoot = join(projectDir, "swarm");
	for (const entry of readPlainDirEntries(swarmRoot) ?? []) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith(SWARM_DIR_PREFIX)) continue;
		if (isOwnedTempDirLive(join(swarmRoot, entry.name))) return true;
	}
	return false;
}
async function pruneInactiveProjects(configPath: string, root: string, claimed: ReadonlySet<string>, activeProjects: ReadonlySet<string> | undefined, now: number): Promise<string[]> {
	const protectedProjects = new Set<string>([...(activeProjects ?? []), ...listProjectDirs(root).filter(hasLiveSwarmDir)]);
	const staleReferenced = protectedProjects.size > 0 ? new Set([...claimed, ...protectedProjects]) : claimed;
	const staleRemoved = await pruneStaleProjectRoots(configPath, { referenced: staleReferenced, now }).catch(() => [] as string[]);
	const emptyRemoved = pruneEmptyProjectDirs(root, protectedProjects.size > 0 ? { keepProject: (dir) => protectedProjects.has(dir) } : undefined);
	return [...new Set([...staleRemoved, ...emptyRemoved])];
}
const isSettledThread = (thread: SubagentRuntime["threads"] extends Map<unknown, infer T> ? T : never): boolean =>
	(thread.state === "completed" || thread.state === "failed" || thread.state === "stopped") && thread.lifecycleOperation === undefined;

async function settledSessionsAsync(projectRoot: string): Promise<SettledSession[]> {
	const dir = join(projectRoot, "sessions"), entries = readPlainDirEntries(dir);
	if (!entries) return [];
	const foreignActive = hasForeignLiveActiveLock(dir);
	const settled = await Promise.all(entries.map(async (entry): Promise<SettledSession | undefined> => {
		if (entry.isSymbolicLink()) return undefined;
		const path = join(dir, entry.name);
		if (entry.isDirectory() && entry.name.startsWith(SESSION_DIR_PREFIX)) {
			// Unlike the shared live check, this-process sessions stay reclaimable (runtime `keep` protects active ones).
			const owner = readTempOwnerMarker(path);
			if (owner && owner.pid !== process.pid && isTempOwnerAlive(owner)) return undefined;
			try {
				const [dirStat, children] = await Promise.all([stat(path), readdir(path, { withFileTypes: true })]);
				const fileMtimes = await Promise.all(children.filter((f) => f.isFile()).map((f) => stat(join(path, f.name)).then((s) => s.mtimeMs)));
				return { path, mtimeMs: Math.max(dirStat.mtimeMs, ...fileMtimes), isFile: false };
			} catch { return undefined; }
		}
		if (entry.isFile() && entry.name.endsWith(".jsonl") && !foreignActive) {
			try { return { path, mtimeMs: (await stat(path)).mtimeMs, isFile: true }; } catch { return undefined; }
		}
		return undefined;
	}));
	return settled.filter((s): s is SettledSession => s !== undefined);
}
async function reclaimWithinBudgets(root: string, keep: (path: string) => boolean, now: number, projectBudgetBytes: number, totalBudgetBytes: number): Promise<number> {
	const projects = listProjectDirs(root);
	if (projects.length === 0) return 0;
	const projectBytesCache = new Map<string, number>();
	const getProjectBytes = async (p: string): Promise<number> => {
		let cached = projectBytesCache.get(p);
		if (cached === undefined) { cached = await directoryBytesAsync(p); projectBytesCache.set(p, cached); }
		return cached;
	};
	const tryRemoveSession = async (s: SettledSession): Promise<number | undefined> => {
		try {
			const bytes = s.isFile ? (await stat(s.path)).size : await directoryBytesAsync(s.path);
			await rm(s.path, s.isFile ? { force: true } : { recursive: true, force: true });
			return bytes;
		} catch { return undefined; }
	};
	const ageLimit = Math.max(SETTLED_SESSION_MAX_AGE_MS, RECENT_SESSION_FLOOR_MS);
	const sessionsPerProject = await Promise.all(projects.map(settledSessionsAsync));
	let freed = 0;
	const surviving: SettledSession[] = [];
	for (const [idx, projectPath] of projects.entries()) {
		const candidates = sessionsPerProject[idx]!.filter((s) => now - s.mtimeMs >= RECENT_SESSION_FLOOR_MS && !keep(s.path)).sort((a, b) => a.mtimeMs - b.mtimeMs);
		for (let i = 0; i < candidates.length; i++) {
			const session = candidates[i]!;
			if (now - session.mtimeMs < ageLimit && await getProjectBytes(projectPath) <= projectBudgetBytes) { surviving.push(...candidates.slice(i)); break; }
			const bytes = await tryRemoveSession(session);
			if (bytes === undefined) continue;
			freed += bytes;
			const cached = projectBytesCache.get(projectPath);
			if (cached !== undefined) projectBytesCache.set(projectPath, Math.max(0, cached - bytes));
		}
	}
	if (surviving.length === 0) return freed;
	surviving.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let totalBytes = (await Promise.all(projects.map(getProjectBytes))).reduce((s, b) => s + b, 0);
	for (const session of surviving) {
		if (totalBytes <= totalBudgetBytes) break;
		const bytes = await tryRemoveSession(session);
		if (bytes !== undefined) { freed += bytes; totalBytes = Math.max(0, totalBytes - bytes); }
	}
	return freed;
}
function protectedSessionPaths(runtime: CleanupRuntime, claimed: ReadonlySet<string>): string[] {
	const paths = [...claimed];
	for (const thread of runtime.threads.values()) {
		if (!isActiveThread(thread) || !thread.sessionDir) continue;
		const artifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
		if (artifact) paths.push(artifact);
	}
	// Protect idle swarm members' retained sessions (both flat .jsonl in swarmSessions and forked sessionDirs).
	for (const sessionDir of runtime.sessionDirs ?? []) paths.push(sessionDir);
	for (const sessionPath of runtime.swarmSessions ?? []) paths.push(sessionPath);
	return paths;
}
export function activeProjectDirs(configPath: string, runtime: Pick<SubagentRuntime, "threads"> & Partial<Pick<SubagentRuntime, "swarmProjects">>): Set<string> {
	const active = new Set<string>();
	for (const thread of runtime.threads.values()) if (isActiveThread(thread)) active.add(getProjectRoot(configPath, thread.cwd));
	for (const cwd of runtime.swarmProjects ?? []) active.add(getProjectRoot(configPath, cwd));
	return active;
}
function sweepManagedArtifacts(root: string, now: number, keep: (path: string) => boolean, keepResults: (path: string) => boolean): number {
	sweepProjectTempDirs(root, { now });
	sweepProjectDurableDirs(root, { keep, now });
	return sweepProjectResultArtifacts(root, { now, keep: keepResults });
}

/** Explicit cleanup: reclaim unclaimed artifacts plus settled sessions/results from `runtime`. */
export async function runStorageCleanup(configPath: string, options: { now?: number; runtime?: CleanupRuntime } = {}): Promise<CleanupResult> {
	const now = options.now ?? Date.now(), root = getSubagentsRoot(configPath), before = measureStorageUsage(configPath);
	const claimed = await pruneAndCollectReferences(configPath, now);
	const protectedPaths = options.runtime ? protectedSessionPaths(options.runtime, claimed) : [...claimed];
	const keep = (path: string) => overlapsAnyPath(path, protectedPaths);
	const protectedResults = new Set<string>(), settledThreads = [];
	for (const thread of options.runtime?.threads.values() ?? []) {
		if (isSettledThread(thread)) settledThreads.push(thread);
		else if (thread.lastResult?.resultFile) protectedResults.add(thread.lastResult.resultFile);
	}
	sweepManagedArtifacts(root, now, keep, (path) => keep(path) || protectedResults.has(path));
	if (options.runtime) {
		const deletions: Array<Promise<void>> = [], seen = new Set<string>();
		const queueDelete = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			deletions.push(rm(file, { force: true }).then(() => { options.runtime?.resultFiles?.delete(file); }).catch(() => undefined));
		};
		for (const thread of settledThreads) {
			const artifact = resolveSessionArtifactPath(thread.sessionDir, thread.sessionId);
			if (thread.sessionDir && (!artifact || !keep(artifact))) try { removeSessionArtifact(thread.sessionDir, thread.sessionId); } catch { /* retry later */ }
			if (thread.lastResult?.resultFile && !keep(thread.lastResult.resultFile)) queueDelete(thread.lastResult.resultFile);
		}
		for (const file of options.runtime.resultFiles ?? []) if (!protectedResults.has(file) && !keep(file)) queueDelete(file);
		if (deletions.length > 0) await Promise.all(deletions);
		await reclaimWithinBudgets(root, keep, now, PROJECT_BUDGET_BYTES, TOTAL_STORAGE_BUDGET_BYTES);
	}
	const activeProjects = options.runtime ? activeProjectDirs(configPath, options.runtime) : undefined;
	const removedProjects = await pruneInactiveProjects(configPath, root, protectedResults.size ? new Set([...claimed, ...protectedResults]) : claimed, activeProjects, now);
	cleanupLegacySubagentsRoot(configPath, now);
	const after = measureStorageUsage(configPath);
	return { before, after, freedBytes: Math.max(0, before.totalBytes - after.totalBytes), removedProjects };
}
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return bytes + " B";
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024, unit = 0;
	while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
	return value.toFixed(value >= 10 ? 0 : 1) + " " + units[unit];
}
/** Paced automatic cleanup: enforce age/byte budgets and prune stale/empty projects fail-closed. */
export async function runAutomaticCleanup(
	runtime: Pick<SubagentRuntime, "configPath"> & CleanupRuntime, options: AutomaticCleanupOptions = {},
): Promise<{ freedBytes: number; skipped: boolean }> {
	const now = options.now ?? Date.now();
	if (!options.force && now - lastAutomaticCleanupAt < AUTO_CLEANUP_INTERVAL_MS) return { freedBytes: 0, skipped: true };
	lastAutomaticCleanupAt = now;
	const root = getSubagentsRoot(runtime.configPath);
	let claimed: Set<string>;
	try { claimed = await pruneAndCollectReferences(runtime.configPath, now); }
	catch { return { freedBytes: 0, skipped: true }; }
	const protectedPaths = protectedSessionPaths(runtime, claimed);
	const keep = (path: string) => overlapsAnyPath(path, protectedPaths);
	let freedBytes = sweepManagedArtifacts(root, now, keep, (path) => keep(path) || runtime.resultFiles?.has(path) === true);
	freedBytes += await reclaimWithinBudgets(root, keep, now, options.budgetBytes ?? PROJECT_BUDGET_BYTES, options.totalBudgetBytes ?? TOTAL_STORAGE_BUDGET_BYTES);
	const referenced = runtime.resultFiles?.size ? new Set([...claimed, ...runtime.resultFiles]) : claimed;
	await pruneInactiveProjects(runtime.configPath, root, referenced, activeProjectDirs(runtime.configPath, runtime), now);
	freedBytes += cleanupLegacySubagentsRoot(runtime.configPath, now);
	return { freedBytes: Math.max(0, freedBytes), skipped: false };
}
export function noteAutomaticCleanupRun(now = Date.now()): void { lastAutomaticCleanupAt = now; }
