/** Temp hygiene: ownership markers, occupancy locks, trusted-root probes, and dead-owner sweeps. */
import { closeSync, type Dirent, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const TEMP_OWNER_FILE_NAME = "owner.json";
export const SESSION_DIR_PREFIX = "pi-subagent-session-", WORKTREE_DIR_PREFIX = "pi-subagent-worktree-", SWARM_DIR_PREFIX = "pi-subagent-swarm-";
const FLAT_TMP_FILE_RE = /^(?:prompt|activate)-(\d+)-[a-z0-9]+.*\.(?:md|mjs)$/iu, ACTIVE_LOCK_FILE_RE = /^\.active-(\d+)-.+\.lock$/iu;
const PROJECT_SUBDIRS = ["tmp", "sessions", "worktrees", "results", "swarm"] as const;
export const PROJECT_SUBDIR_SET: ReadonlySet<string> = new Set(PROJECT_SUBDIRS);
const WIN_RETRYABLE_MKDTEMP_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const TEMP_DIR_PREFIXES = ["pi-subagents-"] as const, DURABLE_SUBDIRS = ["sessions", "worktrees", "swarm"] as const;
const DURABLE_DIR_PREFIXES = [SESSION_DIR_PREFIX, WORKTREE_DIR_PREFIX, SWARM_DIR_PREFIX] as const;
const BOOT_ID_TOLERANCE_MS = 60_000, UNMARKED_TEMP_MAX_AGE_MS = 60 * 60 * 1_000;

type DatabaseSyncCtor = new (location: string) => { close(): void };
let cachedSqliteCtor: DatabaseSyncCtor | null | undefined;
function loadSqliteDatabaseSync(): DatabaseSyncCtor | null {
	if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
	try {
		const mod = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor };
		cachedSqliteCtor = typeof mod.DatabaseSync === "function" ? mod.DatabaseSync : null;
	} catch { cachedSqliteCtor = null; }
	return cachedSqliteCtor;
}

export interface DirectoryOccupancyLock { readonly lockPath: string; release(): void; }

/** Hold an OS handle inside `dir` while active (SQLite omits FILE_SHARE_DELETE on Windows). */
export function acquireDirectoryOccupancyLock(dir: string, fileName: string): DirectoryOccupancyLock {
	const lockPath = join(dir, fileName);
	let released = false, db: { close(): void } | undefined, fd: number | undefined;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (process.platform === "win32") {
			const Sqlite = loadSqliteDatabaseSync();
			if (Sqlite) try { db = new Sqlite(lockPath); } catch { db = undefined; }
		}
		if (!db) fd = openSync(lockPath, "a");
	} catch { /* best-effort; lock failure must never abort a run */ }
	return {
		lockPath,
		release(): void {
			if (released) return;
			released = true;
			if (db) { try { db.close(); } catch { /* ignore */ } db = undefined; }
			if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } fd = undefined; }
			try { rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
		},
	};
}

export function isMissingPathError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** Fail-closed direct entries of a non-symlink directory. */
export function readPlainDirEntries(dir: string): Dirent[] | undefined {
	try {
		const stats = lstatSync(dir);
		return stats.isSymbolicLink() || !stats.isDirectory() ? undefined : readdirSync(dir, { withFileTypes: true });
	} catch { return undefined; }
}

function hasActiveLock(dir: string, foreignOnly: boolean): boolean {
	for (const entry of readPlainDirEntries(dir) ?? []) {
		if (!entry.isFile() || entry.isSymbolicLink()) continue;
		const match = ACTIVE_LOCK_FILE_RE.exec(entry.name);
		if (!match) continue;
		const pid = Number(match[1]);
		if ((!foreignOnly || pid !== process.pid) && isProcessAlive(pid)) return true;
	}
	return false;
}
export const hasLiveActiveLock = (dir: string): boolean => hasActiveLock(dir, false);
export const hasForeignLiveActiveLock = (dir: string): boolean => hasActiveLock(dir, true);

/** Fail-closed root check: plain directory owned by current UID on POSIX; missing returns false; untrusted throws. */
export function probeTrustedStorageRoot(rootDir: string): boolean {
	try {
		const stats = lstatSync(rootDir);
		if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`Refusing to use untrusted subagents storage root: ${rootDir}`);
		if (typeof process.getuid === "function" && stats.uid !== process.getuid()) throw new Error(`Refusing to use subagents storage root owned by another user: ${rootDir}`);
		return true;
	} catch (error) {
		if (isMissingPathError(error)) return false;
		throw error;
	}
}

export function listProjectDirs(durableRoot: string, options: { throwOnError?: boolean } = {}): string[] {
	try { if (!probeTrustedStorageRoot(durableRoot)) return []; }
	catch (error) { if (options.throwOnError) throw error; return []; }
	try {
		return readdirSync(durableRoot, { withFileTypes: true })
			.filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.endsWith(".lock"))
			.map((e) => join(durableRoot, e.name));
	} catch (error) {
		if (!options.throwOnError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export const currentBootId = (now = Date.now()): number => Math.round(now - uptime() * 1_000);
export const isSameBoot = (recordedBootId: number | undefined, now = Date.now()): boolean =>
	recordedBootId !== undefined && Math.abs(recordedBootId - currentBootId(now)) <= BOOT_ID_TOLERANCE_MS;

/** Create an owner-marked temp dir under `parentDir`, retrying transient empty-dir prune / Windows DELETE_PENDING races. */
export async function createOwnedTempDir(parentDir: string, prefix: string): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		try {
			await mkdir(parentDir, { recursive: true, mode: 0o700 });
			const dir = await mkdtemp(join(parentDir, prefix));
			writeTempOwnerMarker(dir);
			return dir;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			const retryable = code === "ENOENT" || (process.platform === "win32" && WIN_RETRYABLE_MKDTEMP_CODES.has(code));
			if (!retryable || attempt >= 3) throw error;
			await delay(15 * (attempt + 1));
		}
	}
}

function isProjectDirEmpty(projectDir: string): boolean {
	const entries = readPlainDirEntries(projectDir);
	if (!entries) return false;
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !entry.isDirectory() || !PROJECT_SUBDIR_SET.has(entry.name)) return false;
		try { if (readdirSync(join(projectDir, entry.name)).length > 0) return false; } catch { return false; }
	}
	return true;
}

function tryRmdirPlain(dir: string): boolean {
	try { if (!lstatSync(dir).isDirectory()) return false; rmdirSync(dir); return true; }
	catch { return false; }
}

/** Remove completely empty inactive project roots via atomic `rmdirSync`; fail-closed on untrusted roots. */
export function pruneEmptyProjectDirs(durableRoot: string, options: { keepProject?: (projectDir: string) => boolean } = {}): string[] {
	try { if (!probeTrustedStorageRoot(durableRoot)) return []; } catch { return []; }
	const removed: string[] = [];
	for (const projectDir of listProjectDirs(durableRoot)) {
		// Never rmdir managed subdirs while the project is active or non-empty (Windows race invariant).
		if (options.keepProject?.(projectDir) || !isProjectDirEmpty(projectDir)) continue;
		for (const subdir of PROJECT_SUBDIRS) tryRmdirPlain(join(projectDir, subdir));
		if (tryRmdirPlain(projectDir)) removed.push(basename(projectDir));
	}
	tryRmdirPlain(durableRoot);
	return removed;
}

interface TempOwner { pid: number; createdAt: number; bootId?: number; }

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export const isTempOwnerAlive = (owner: TempOwner): boolean =>
	(owner.bootId === undefined || isSameBoot(owner.bootId)) && isProcessAlive(owner.pid);
/** An owned temp dir is live while a live process holds its occupancy lock or its owner marker names a live process. */
export const isOwnedTempDirLive = (dir: string, owner = readTempOwnerMarker(dir)): boolean =>
	hasLiveActiveLock(dir) || (owner !== undefined && isTempOwnerAlive(owner));

function writeTempOwnerMarker(dir: string): void {
	try {
		const now = Date.now();
		writeFileSync(join(dir, TEMP_OWNER_FILE_NAME), `${JSON.stringify({ pid: process.pid, createdAt: now, bootId: currentBootId(now) } satisfies TempOwner)}\n`, "utf8");
	} catch { /* marker failure must never break creation */ }
}

export function readTempOwnerMarker(dir: string): TempOwner | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(dir, TEMP_OWNER_FILE_NAME), "utf8")) as Partial<TempOwner>;
		if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
		return {
			pid: parsed.pid,
			createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
			...(typeof parsed.bootId === "number" && Number.isFinite(parsed.bootId) ? { bootId: parsed.bootId } : {}),
		};
	} catch { return undefined; }
}

interface SweepOptions { now?: number; keep?: (path: string) => boolean; }

function sweepOrphanTempDirs(rootDir: string, prefixes: readonly string[], options: SweepOptions = {}): void {
	const now = options.now ?? Date.now();
	for (const entry of readPlainDirEntries(rootDir) ?? []) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || !prefixes.some((p) => entry.name.startsWith(p))) continue;
		const path = join(rootDir, entry.name);
		if (options.keep?.(path)) continue;
		const owner = readTempOwnerMarker(path);
		if (isOwnedTempDirLive(path, owner)) continue;
		if (owner) {
			try { rmSync(path, { recursive: true, force: true }); } catch { /* retry next sweep */ }
			continue;
		}
		try { if (now - statSync(path).mtimeMs > UNMARKED_TEMP_MAX_AGE_MS) rmSync(path, { recursive: true, force: true }); } catch { /* ignore */ }
	}
}

function sweepDeadPidFiles(dir: string, pattern: RegExp, options: SweepOptions = {}): void {
	for (const entry of readPlainDirEntries(dir) ?? []) {
		if (!entry.isFile() || entry.isSymbolicLink()) continue;
		const match = pattern.exec(entry.name);
		if (!match || isProcessAlive(Number(match[1]))) continue;
		const path = join(dir, entry.name);
		if (!options.keep?.(path)) try { rmSync(path, { force: true }); } catch { /* locked; retry later */ }
	}
}

export function sweepProjectTempDirs(durableRoot: string, options: SweepOptions = {}): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		const tmpDir = join(projectDir, "tmp");
		sweepOrphanTempDirs(tmpDir, TEMP_DIR_PREFIXES, options);
		sweepDeadPidFiles(tmpDir, FLAT_TMP_FILE_RE, options);
		sweepDeadPidFiles(tmpDir, ACTIVE_LOCK_FILE_RE, options);
		sweepDeadPidFiles(join(projectDir, "sessions"), ACTIVE_LOCK_FILE_RE, options);
	}
}

export function sweepProjectDurableDirs(durableRoot: string, options: SweepOptions = {}): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		for (const subdir of DURABLE_SUBDIRS) sweepOrphanTempDirs(join(projectDir, subdir), DURABLE_DIR_PREFIXES, options);
	}
}
