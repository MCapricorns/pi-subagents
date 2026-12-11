/** Recovery manifest, stale project retention, legacy drain, and unified fail-closed storage cleanup. */
import { type Dirent, existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	ensureSafeSubagentsRoot, dirMtimeWithFiles, errorMessage, getLegacySubagentsRoot, getProjectRoot, getSubagentsRoot, hasForeignLiveActiveLock,
	hasLiveActiveLock, hasLiveManifestLock, ignore, isCanonicalAbsolute, isMissingPathError, isOwnedTempDirLive, isPathInside,
	isTempOwnerAlive, listProjectDirs, managedRecoveryGroup, overlapsAnyPath, probeTrustedStorageRoot, PROJECT_SUBDIR_SET,
	pruneEmptyProjectDirs, readPlainDirEntries, readTempOwnerMarker, readVersionedManifest, removeSessionArtifact,
	resolveSessionArtifactPath, samePath, SESSION_DIR_PREFIX, SWARM_DIR_PREFIX, sweepProjectDurableDirs,
	sweepProjectResultArtifacts, sweepProjectTempDirs, withExistingManifestMutation, withManifestMutation,
	WORKTREE_DIR_PREFIX, writeVersionedManifest,
} from "./fs.ts";
import { removeWorktreeGroup, type WorktreeFinalization } from "./git.ts";

const RECOVERY_FILE = "pi-subagents-recovery.json", RECOVERY_VER = 1, LEGACY_THREADS = "pi-subagents-threads.json";
export const RECOVERY_RECORD_MAX_AGE_MS = 14 * 86_400_000, PROJECT_ROOT_MAX_AGE_MS = 86_400_000;
const SESSION_MAX_AGE_MS = 1_800_000, SESSION_FLOOR_MS = 300_000, AUTO_INTERVAL_MS = 300_000;
const PROJECT_BUDGET = 256 * 1024 * 1024, TOTAL_BUDGET = 512 * 1024 * 1024;
let lastAutomaticCleanupAt = 0;

export interface RecoveryRecord { durableId: string; runId: number; createdAt: number; integrated: boolean; originalRoot?: string; worktreePath?: string; patchPath?: string; error?: string }
interface ProjectUsage { path: string; bytes: number; sessions: number; worktrees: number }
export interface CleanupUsage { projects: ProjectUsage[]; totalBytes: number }
export interface CleanupResult { before: CleanupUsage; after: CleanupUsage; freedBytes: number; removedProjects: string[] }
interface CleanupThreadLike { cwd: string; state: string; lifecycleOperation?: string; sessionDir?: string; sessionId?: string; worktree?: { tempDir?: string }; lastResult?: { resultFile?: string } }
export interface CleanupRuntime { threads: ReadonlyMap<unknown, CleanupThreadLike>; resultFiles?: Set<string>; sessionDirs?: ReadonlySet<string>; swarmSessions?: ReadonlySet<string>; swarmProjects?: ReadonlySet<string> }

const bestEffort = (fn: () => void) => { try { fn(); } catch {} };
const isActive = (t: CleanupThreadLike) => t.lifecycleOperation !== undefined || t.state === "queued" || t.state === "running" || t.state === "interrupting";
const isSettled = (t: CleanupThreadLike) => (t.state === "completed" || t.state === "failed" || t.state === "stopped") && t.lifecycleOperation === undefined;
const pathExistsFailClosed = (p: string) => { try { lstatSync(p); return true; } catch (e) { return !isMissingPathError(e); } };

// --- Recovery manifest ---
export const getRecoveryManifestPath = (configPath: string): string => join(getSubagentsRoot(configPath), RECOVERY_FILE);
const recKey = (r: RecoveryRecord) => `${r.durableId}\0${r.worktreePath ?? ""}\0${r.patchPath ?? ""}\0${r.error ?? ""}`;
const hasArtifact = (r: RecoveryRecord, dir: string) => Boolean((r.worktreePath && existsSync(join(dir, "worktree"))) || (r.patchPath && existsSync(join(dir, "changes.patch"))));
const rmGroup = (r: RecoveryRecord, dir: string) => removeWorktreeGroup({ originalRoot: r.originalRoot, worktreePath: join(dir, "worktree"), tempDir: dir });
const resolveGroups = (cfg: string, recs: readonly RecoveryRecord[]) => Promise.all(recs.map((r) => managedRecoveryGroup(cfg, r)));
const validRecs = async (cfg: string, recs: readonly RecoveryRecord[]) => { const g = await resolveGroups(cfg, recs); return recs.filter((_r, i) => g[i] !== undefined); };

// Fail closed on records we do not understand: dropping one would silently remove the protection its artifacts live under.
// Every recovery read/write (and with it cleanup) then stays paused until the user repairs or removes the record, so name
// the manifest and say what unblocks it.
const unsupportedRecovery = (path: string, problem: string): Error =>
	new Error(`Unsupported recovery record in ${path}: ${problem}. Cleanup stays paused and recovery artifacts were left untouched until the record is repaired or removed.`);
function normalizeRecovery(v: unknown, path: string): RecoveryRecord {
	if (!v || typeof v !== "object" || Array.isArray(v)) throw unsupportedRecovery(path, "record must be an object");
	const r = v as Record<string, unknown>;
	if (typeof r.durableId !== "string" || !r.durableId) throw unsupportedRecovery(path, "durableId is required");
	if (typeof r.runId !== "number" || !Number.isInteger(r.runId) || r.runId < 1 || typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) throw unsupportedRecovery(path, "runId and createdAt must be valid numbers");
	return {
		durableId: r.durableId, runId: r.runId, createdAt: r.createdAt, integrated: r.integrated === true,
		...(typeof r.originalRoot === "string" && isCanonicalAbsolute(r.originalRoot) ? { originalRoot: r.originalRoot } : {}),
		...(typeof r.worktreePath === "string" && r.worktreePath ? { worktreePath: r.worktreePath } : {}),
		...(typeof r.patchPath === "string" && r.patchPath ? { patchPath: r.patchPath } : {}),
		...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
	};
}
function mutateRecovery<T>(cfg: string, existingOnly: boolean, fallback: T, fn: (m: { sourceCount: number; records: RecoveryRecord[] }) => Promise<{ next?: RecoveryRecord[]; out: T }>): Promise<T> {
	const path = getRecoveryManifestPath(cfg);
	const body = async () => { const m = await readVersionedManifest(path, RECOVERY_VER, (v) => normalizeRecovery(v, path), "recovery"), { next, out } = await fn(m); if (next) await writeVersionedManifest(path, RECOVERY_VER, next); return out; };
	return existingOnly ? withExistingManifestMutation(path, fallback, body) : withManifestMutation(path, body);
}

export const referencedRecoveryPaths = async (cfg: string, recs: readonly RecoveryRecord[]): Promise<Set<string>> => new Set((await resolveGroups(cfg, recs)).filter((g): g is string => g !== undefined));
export const readRecoveryRecords = async (cfg: string): Promise<RecoveryRecord[]> =>
	!probeTrustedStorageRoot(getSubagentsRoot(cfg)) ? [] : mutateRecovery(cfg, true, [], async (m) => { const v = await validRecs(cfg, m.records); return { next: v.length !== m.sourceCount ? v : undefined, out: v }; });
export async function persistRecoveryRecords(cfg: string, records: readonly RecoveryRecord[]): Promise<void> {
	if (!records.length) return;
	ensureSafeSubagentsRoot(cfg);
	await mutateRecovery(cfg, false, undefined, async (m) => {
		const [a, b] = await Promise.all([validRecs(cfg, m.records), validRecs(cfg, records)]), merged = new Map<string, RecoveryRecord>();
		for (const r of [...a, ...b]) merged.set(recKey(r), r);
		return { next: [...merged.values()], out: undefined };
	});
}
export async function pruneRecoveryRecords(cfg: string, now = Date.now()): Promise<RecoveryRecord[]> {
	if (!probeTrustedStorageRoot(getSubagentsRoot(cfg))) return [];
	const expiredByGroup = new Map<string, RecoveryRecord>(), keptGroups = new Set<string>();
	// Keep expired records in the manifest until their artifacts are actually deleted so a concurrent sweep or crash
	// never sees unprotected artifacts; deduplicate by group so each directory is removed once.
	const initial = await mutateRecovery(cfg, true, [] as RecoveryRecord[], async (m) => {
		if (!m.sourceCount) return { out: [] };
		const groups = await resolveGroups(cfg, m.records), valid: RecoveryRecord[] = [];
		for (const [i, r] of m.records.entries()) {
			const g = groups[i];
			if (!g) continue;
			valid.push(r);
			if (now - r.createdAt <= RECOVERY_RECORD_MAX_AGE_MS) keptGroups.add(g);
			else if (!expiredByGroup.has(g)) expiredByGroup.set(g, r);
		}
		return { next: valid.length !== m.sourceCount ? valid : undefined, out: valid };
	});
	const candidates = [...expiredByGroup.entries()].filter(([g]) => !keptGroups.has(g));
	if (!candidates.length) return initial;
	const removedGroups = new Set<string>();
	await Promise.all(candidates.map(async ([g, r]) => {
		const err = await rmGroup(r, g).catch((e) => errorMessage(e));
		if (!err) removedGroups.add(g);
	}));
	if (!removedGroups.size) return initial;
	return mutateRecovery(cfg, true, [] as RecoveryRecord[], async (m) => {
		const groups = await resolveGroups(cfg, m.records), surviving: RecoveryRecord[] = [];
		for (const [i, r] of m.records.entries()) {
			const g = groups[i];
			if (!g) continue;
			if (removedGroups.has(g) && now - r.createdAt > RECOVERY_RECORD_MAX_AGE_MS) continue;
			surviving.push(r);
		}
		return { next: surviving.length !== m.sourceCount ? surviving : undefined, out: surviving };
	});
}
export const removeRecoveryRecord = (cfg: string, durableId: string, matchingError?: string): Promise<void> =>
	mutateRecovery(cfg, true, undefined, async (m) => { const next = m.records.filter((r) => r.durableId !== durableId || (matchingError !== undefined && r.error !== matchingError)); return { next: next.length !== m.records.length ? next : undefined, out: undefined }; });
export const recoveryRecordFromFinalization = (runId: number, f: WorktreeFinalization, durableId: string, now = Date.now(), originalRoot?: string): RecoveryRecord => ({
	durableId, runId, createdAt: now, integrated: f.integrated,
	...(originalRoot ? { originalRoot } : {}), ...(f.worktreePath ? { worktreePath: f.worktreePath } : {}), ...(f.patchPath ? { patchPath: f.patchPath } : {}), ...(f.error ? { error: f.error } : {}),
});
export async function announceRecoveryRecords(cfg: string, ctx: { hasUI?: boolean; cwd: string; ui: { notify(m: string, k: "info" | "warning" | "error"): void } }): Promise<void> {
	if (ctx.hasUI === false) return;
	const recs = await readRecoveryRecords(cfg);
	if (!recs.length) return;
	const local = new Set<string>(), proj = getProjectRoot(cfg, ctx.cwd), groups = await resolveGroups(cfg, recs), jobs: Array<Promise<unknown>> = [];
	for (const [i, r] of recs.entries()) {
		const g = groups[i];
		if (!g || !samePath(dirname(dirname(g)), proj)) continue;
		local.add(recKey(r));
		if (r.integrated && hasArtifact(r, g)) jobs.push(rmGroup(r, g));
	}
	if (jobs.length) await Promise.all(jobs);
	const live = await mutateRecovery(cfg, true, [] as RecoveryRecord[], async (m) => { const gs = await resolveGroups(cfg, m.records), rem = m.records.filter((r, i) => gs[i] !== undefined && hasArtifact(r, gs[i]!)); return { next: rem.length !== m.sourceCount ? rem : undefined, out: rem }; });
	for (const r of live) {
		if (!local.has(recKey(r))) continue;
		const wt = r.worktreePath && stripVTControlCharacters(r.worktreePath), patch = r.patchPath && stripVTControlCharacters(r.patchPath);
		const paths = [wt && `worktree ${wt}`, patch && `patch ${patch}`].filter(Boolean).join(" · ");
		const nextStep = r.integrated ? "Delete those temporary files to clear this notice." : patch ? `Apply with \`git apply ${patch}\` (or copy edits from the worktree), then delete the retained files to clear this notice.` : "Copy any edits you want to keep from the worktree, then delete it to clear this notice.";
		ctx.ui.notify(`pi-subagents recovery: previous worktree ${r.integrated ? "changes were applied, but cleanup failed" : "integration failed"}${paths ? ` · ${paths}` : ""}${r.error ? ` · ${stripVTControlCharacters(r.error)}` : ""}. ${nextStep}`, "error");
	}
}

// --- Tree metrics, idle root pruning, and legacy drain ---
function removeLegacyThreadManifests(root: string): void {
	for (const proj of listProjectDirs(root)) {
		const m = join(proj, LEGACY_THREADS);
		if (hasLiveManifestLock(m)) continue;
		for (const [p, isDir] of [[m, false], [`${m}.lock`, true]] as const) try { const st = lstatSync(p); if (!st.isSymbolicLink() && st.isDirectory() === isDir) rmSync(p, { recursive: true, force: true }); } catch {}
	}
}
function isIdleSince(root: string, cutoffMs: number, now: number): boolean {
	let saw = false;
	for (const stack = [{ dir: root, depth: 0 }]; stack.length; ) {
		const { dir, depth } = stack.pop()!, o = readTempOwnerMarker(dir);
		if ((o && isTempOwnerAlive(o)) || hasLiveActiveLock(dir)) return false;
		let entries: Dirent[];
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
		for (const e of entries) {
			if (e.isSymbolicLink()) { if (depth === 0) return false; continue; }
			const p = join(dir, e.name), isDir = e.isDirectory();
			if (isDir) stack.push({ dir: p, depth: depth + 1 });
			if (depth === 0 && isDir && PROJECT_SUBDIR_SET.has(e.name)) continue;
			let mtime = 0; try { mtime = statSync(p).mtimeMs; } catch { return false; }
			if (!(mtime > 0 && mtime <= now && mtime < cutoffMs)) return false;
			saw = true;
		}
	}
	return saw;
}
export async function pruneStaleProjectRoots(cfg: string, { now = Date.now(), referenced }: { now?: number; referenced: ReadonlySet<string> }): Promise<string[]> {
	const root = getSubagentsRoot(cfg);
	if (!probeTrustedStorageRoot(root)) return [];
	const cutoff = now - PROJECT_ROOT_MAX_AGE_MS;
	const removed = await Promise.all(listProjectDirs(root).map(async (dir) => {
		for (const ref of referenced) if (isPathInside(dir, ref)) return undefined;
		if (!isIdleSince(dir, cutoff, now)) return undefined;
		await rm(dir, { recursive: true, force: true }).catch(ignore);
		return existsSync(dir) ? undefined : basename(dir);
	}));
	return removed.filter((n): n is string => n !== undefined);
}
function directoryBytes(path: string): number {
	let total = 0;
	for (const stack = [path]; stack.length; ) {
		const cur = stack.pop()!;
		for (const e of readPlainDirEntries(cur) ?? []) { if (e.isSymbolicLink()) continue; const c = join(cur, e.name); if (e.isDirectory()) stack.push(c); else try { total += statSync(c).size; } catch {} }
	}
	return total;
}
const summarizeUsage = (projects: ProjectUsage[]): CleanupUsage => { const sorted = [...projects].sort((a, b) => b.bytes - a.bytes); return { projects: sorted, totalBytes: sorted.reduce((s, p) => s + p.bytes, 0) }; };
export const measureDurableUsage = (root: string): CleanupUsage => summarizeUsage(listProjectDirs(root).map((path) => ({
	path, bytes: directoryBytes(path),
	sessions: (readPlainDirEntries(join(path, "sessions")) ?? []).filter((e) => !e.isSymbolicLink() && ((e.isDirectory() && e.name.startsWith(SESSION_DIR_PREFIX)) || (e.isFile() && e.name.endsWith(".jsonl")))).length,
	worktrees: (readPlainDirEntries(join(path, "worktrees")) ?? []).filter((e) => e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith(WORKTREE_DIR_PREFIX)).length,
})));
export function measureStorageUsage(cfg: string): CleanupUsage {
	const a = getSubagentsRoot(cfg), l = getLegacySubagentsRoot(cfg);
	return summarizeUsage((samePath(a, l) ? [a] : [a, l]).flatMap((r) => measureDurableUsage(r).projects));
}
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return bytes + " B";
	const units = ["KB", "MB", "GB", "TB"]; let v = bytes / 1024, u = 0;
	while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
	return v.toFixed(v >= 10 ? 0 : 1) + " " + units[u];
}

// --- Unified fail-closed cleanup sweeps ---
const sweepManagedRoot = (root: string, now: number, keep?: (p: string) => boolean, keepRes?: (p: string) => boolean, bestEffortOnly = false) => {
	if (bestEffortOnly) {
		bestEffort(() => sweepProjectTempDirs(root, { now }));
		bestEffort(() => sweepProjectDurableDirs(root, { keep, now }));
		let freed = 0; bestEffort(() => { freed = sweepProjectResultArtifacts(root, { now, keep: keepRes }); });
		return freed;
	}
	sweepProjectTempDirs(root, { now }); sweepProjectDurableDirs(root, { keep, now }); return sweepProjectResultArtifacts(root, { now, keep: keepRes });
};
export function cleanupLegacySubagentsRoot(cfg: string, now = Date.now()): number {
	const legacy = getLegacySubagentsRoot(cfg);
	if (samePath(legacy, getSubagentsRoot(cfg))) return 0;
	try { if (!probeTrustedStorageRoot(legacy)) return 0; } catch { return 0; }
	if (pathExistsFailClosed(join(legacy, RECOVERY_FILE)) || pathExistsFailClosed(join(legacy, `${RECOVERY_FILE}.lock`))) return 0;
	const before = directoryBytes(legacy);
	removeLegacyThreadManifests(legacy); sweepManagedRoot(legacy, now);
	for (const d of listProjectDirs(legacy)) if (isIdleSince(d, now - PROJECT_ROOT_MAX_AGE_MS, now)) try { rmSync(d, { recursive: true, force: true }); } catch {}
	pruneEmptyProjectDirs(legacy);
	return Math.max(0, before - directoryBytes(legacy));
}
const activeProjectDirs = (cfg: string, rt: Pick<CleanupRuntime, "threads" | "swarmProjects">) => new Set([
	...[...rt.threads.values()].filter(isActive).map((t) => getProjectRoot(cfg, t.cwd)),
	...[...(rt.swarmProjects ?? [])].map((cwd) => getProjectRoot(cfg, cwd)),
]);
const protectedPathsOf = (rt: CleanupRuntime, claimed: ReadonlySet<string>) => [
	...claimed, ...(rt.sessionDirs ?? []), ...(rt.swarmSessions ?? []),
	// Active runs keep their session artifact and whole worktree group (worktree + patch) even if a lock file is missing.
	...[...rt.threads.values()].flatMap((t) => { if (!isActive(t)) return []; const a = resolveSessionArtifactPath(t.sessionDir, t.sessionId), wt = t.worktree?.tempDir; return [...(a ? [a] : []), ...(wt ? [wt] : [])]; }),
];

async function reclaimWithinBudgets(root: string, keep: (p: string) => boolean, now: number, projBudget: number, totalBudget: number): Promise<number> {
	const projects = listProjectDirs(root);
	if (!projects.length) return 0;
	const bytesMap = new Map<string, number>(), getBytes = (p: string) => { let b = bytesMap.get(p); if (b === undefined) bytesMap.set(p, (b = directoryBytes(p))); return b; };
	const tryRm = async (s: { path: string; isFile: boolean }) => { try { const b = s.isFile ? statSync(s.path).size : directoryBytes(s.path); await rm(s.path, s.isFile ? { force: true } : { recursive: true, force: true }); return b; } catch { return undefined; } };
	let freed = 0;
	const surviving: Array<{ path: string; mtimeMs: number; isFile: boolean }> = [];
	for (const proj of projects) {
		const dir = join(proj, "sessions"), foreign = hasForeignLiveActiveLock(dir), cands: typeof surviving = [];
		for (const e of readPlainDirEntries(dir) ?? []) {
			if (e.isSymbolicLink()) continue;
			const p = join(dir, e.name);
			if (e.isDirectory() && e.name.startsWith(SESSION_DIR_PREFIX)) {
				const o = readTempOwnerMarker(p); if (o && o.pid !== process.pid && isTempOwnerAlive(o)) continue;
				const m = dirMtimeWithFiles(p); if (m !== undefined) cands.push({ path: p, mtimeMs: m, isFile: false });
			} else if (e.isFile() && e.name.endsWith(".jsonl") && !foreign) try { cands.push({ path: p, mtimeMs: statSync(p).mtimeMs, isFile: true }); } catch {}
		}
		const filtered = cands.filter((s) => now - s.mtimeMs >= SESSION_FLOOR_MS && !keep(s.path)).sort((a, b) => a.mtimeMs - b.mtimeMs);
		for (let i = 0; i < filtered.length; i++) {
			const s = filtered[i]!;
			if (now - s.mtimeMs < SESSION_MAX_AGE_MS && getBytes(proj) <= projBudget) { surviving.push(...filtered.slice(i)); break; }
			const b = await tryRm(s);
			if (b !== undefined) { freed += b; const c = bytesMap.get(proj); if (c !== undefined) bytesMap.set(proj, Math.max(0, c - b)); }
		}
	}
	let total = surviving.length ? projects.reduce((sum, p) => sum + getBytes(p), 0) : 0;
	for (const s of surviving.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (total <= totalBudget) break;
		const b = await tryRm(s); if (b !== undefined) { freed += b; total = Math.max(0, total - b); }
	}
	return freed;
}
async function pruneInactiveProjects(cfg: string, root: string, claimed: ReadonlySet<string>, activeProjects: ReadonlySet<string> | undefined, now: number): Promise<string[]> {
	const liveSwarms = listProjectDirs(root).filter((d) => (readPlainDirEntries(join(d, "swarm")) ?? []).some((e) => e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith(SWARM_DIR_PREFIX) && isOwnedTempDirLive(join(d, "swarm", e.name))));
	const prot = new Set<string>([...(activeProjects ?? []), ...liveSwarms]);
	const stale = await pruneStaleProjectRoots(cfg, { referenced: prot.size ? new Set([...claimed, ...prot]) : claimed, now }).catch(() => [] as string[]);
	const empty = pruneEmptyProjectDirs(root, prot.size ? { keepProject: (d) => prot.has(d) } : undefined);
	return [...new Set([...stale, ...empty])];
}
async function collectClaimed(cfg: string, now: number): Promise<Set<string>> {
	const root = getSubagentsRoot(cfg);
	// Read the manifest before touching anything: an unreadable record must abort the round without a single deletion.
	probeTrustedStorageRoot(root);
	let recs = await readRecoveryRecords(cfg);
	if (recs.some((r) => now - r.createdAt > RECOVERY_RECORD_MAX_AGE_MS)) recs = await pruneRecoveryRecords(cfg, now);
	removeLegacyThreadManifests(root);
	return referencedRecoveryPaths(cfg, recs);
}

export async function runStorageCleanup(cfg: string, opts: { now?: number; runtime?: CleanupRuntime } = {}): Promise<CleanupResult> {
	const now = opts.now ?? Date.now(), root = getSubagentsRoot(cfg), before = measureStorageUsage(cfg);
	const claimed = await collectClaimed(cfg, now), keep = (p: string) => overlapsAnyPath(p, opts.runtime ? protectedPathsOf(opts.runtime, claimed) : [...claimed]);
	const protRes = new Set<string>(), settled: CleanupThreadLike[] = [];
	for (const t of opts.runtime?.threads.values() ?? []) if (isSettled(t)) settled.push(t); else if (t.lastResult?.resultFile) protRes.add(t.lastResult.resultFile);
	sweepManagedRoot(root, now, keep, (p) => keep(p) || protRes.has(p));
	if (opts.runtime) {
		const dels: Array<Promise<void>> = [], seen = new Set<string>();
		const queueRm = (f: string) => { if (!seen.has(f)) { seen.add(f); dels.push(rm(f, { force: true }).then(() => { opts.runtime?.resultFiles?.delete(f); }).catch(ignore)); } };
		for (const t of settled) {
			const art = resolveSessionArtifactPath(t.sessionDir, t.sessionId);
			if (t.sessionDir && (!art || !keep(art))) try { removeSessionArtifact(t.sessionDir, t.sessionId); } catch {}
			if (t.lastResult?.resultFile && !keep(t.lastResult.resultFile)) queueRm(t.lastResult.resultFile);
		}
		for (const f of opts.runtime.resultFiles ?? []) if (!protRes.has(f) && !keep(f)) queueRm(f);
		if (dels.length) await Promise.all(dels);
		await reclaimWithinBudgets(root, keep, now, PROJECT_BUDGET, TOTAL_BUDGET);
	}
	const removedProjects = await pruneInactiveProjects(cfg, root, protRes.size ? new Set([...claimed, ...protRes]) : claimed, opts.runtime ? activeProjectDirs(cfg, opts.runtime) : undefined, now);
	cleanupLegacySubagentsRoot(cfg, now);
	const after = measureStorageUsage(cfg);
	return { before, after, freedBytes: Math.max(0, before.totalBytes - after.totalBytes), removedProjects };
}
export async function runAutomaticCleanup(rt: { configPath: string } & CleanupRuntime, opts: { now?: number; budgetBytes?: number; totalBudgetBytes?: number; force?: boolean } = {}): Promise<{ freedBytes: number; skipped: boolean }> {
	const now = opts.now ?? Date.now();
	if (!opts.force && now - lastAutomaticCleanupAt < AUTO_INTERVAL_MS) return { freedBytes: 0, skipped: true };
	lastAutomaticCleanupAt = now;
	const root = getSubagentsRoot(rt.configPath);
	let claimed: Set<string>;
	try { claimed = await collectClaimed(rt.configPath, now); } catch { return { freedBytes: 0, skipped: true }; }
	const keep = (p: string) => overlapsAnyPath(p, protectedPathsOf(rt, claimed));
	let freed = sweepManagedRoot(root, now, keep, (p) => keep(p) || rt.resultFiles?.has(p) === true);
	freed += await reclaimWithinBudgets(root, keep, now, opts.budgetBytes ?? PROJECT_BUDGET, opts.totalBudgetBytes ?? TOTAL_BUDGET);
	await pruneInactiveProjects(rt.configPath, root, rt.resultFiles?.size ? new Set([...claimed, ...rt.resultFiles]) : claimed, activeProjectDirs(rt.configPath, rt), now);
	return { freedBytes: Math.max(0, freed + cleanupLegacySubagentsRoot(rt.configPath, now)), skipped: false };
}
export async function runStartupCleanup(rt: { configPath: string } & Pick<CleanupRuntime, "threads" | "swarmProjects" | "resultFiles">): Promise<void> {
	const now = Date.now();
	noteAutomaticCleanupRun(now);
	const root = getSubagentsRoot(rt.configPath);
	try { if (!probeTrustedStorageRoot(root)) { bestEffort(() => cleanupLegacySubagentsRoot(rt.configPath, now)); return; } } catch { return; }
	// Fail closed: read/prune recovery records before touching anything so an unreadable manifest aborts all deletions.
	let claimed: Set<string>;
	try { claimed = await collectClaimed(rt.configPath, now); } catch { return; }
	const keep = (p: string) => overlapsAnyPath(p, protectedPathsOf(rt, claimed));
	sweepManagedRoot(root, now, keep, (p) => keep(p) || rt.resultFiles?.has(p) === true, true);
	await pruneInactiveProjects(rt.configPath, root, rt.resultFiles?.size ? new Set([...claimed, ...rt.resultFiles]) : claimed, activeProjectDirs(rt.configPath, rt), now);
	bestEffort(() => cleanupLegacySubagentsRoot(rt.configPath, now));
}
export function noteAutomaticCleanupRun(now = Date.now()): void { lastAutomaticCleanupAt = now; }
