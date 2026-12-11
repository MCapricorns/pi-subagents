/** Managed storage roots, path guards, cross-process locks, temp hygiene, and session/result artifact helpers. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, type Dirent, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir, uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const TEMP_OWNER_FILE_NAME = "owner.json";
export const SESSION_DIR_PREFIX = "pi-subagent-session-", WORKTREE_DIR_PREFIX = "pi-subagent-worktree-", SWARM_DIR_PREFIX = "pi-subagent-swarm-";
const PROJECT_ROOTS_DIR = "ferris-pi-subagents", PROJECT_SUBDIRS = ["tmp", "sessions", "worktrees", "results", "swarm"] as const;
export const PROJECT_SUBDIR_SET: ReadonlySet<string> = new Set(PROJECT_SUBDIRS);
const DURABLE_SUBDIRS = ["sessions", "worktrees", "swarm"] as const, DURABLE_PREFIXES = [SESSION_DIR_PREFIX, WORKTREE_DIR_PREFIX, SWARM_DIR_PREFIX] as const;
const FLAT_TMP_RE = /^(?:prompt|activate)-(\d+)-[a-z0-9]+.*\.(?:md|mjs)$/iu, ACTIVE_LOCK_RE = /^\.active-(\d+)-.+\.lock$/iu;
const WT_DIR_RE = /^pi-subagent-worktree-.+$/i, PROJ_DIR_RE = /^.+-[0-9a-f]{12}$/i;
const RESULT_NAME_RE = /^(?:pi-subagent-\d{13,}-[0-9a-f]{12}|\d{13,}-[a-z0-9]{6})-[\w.-]+\.md$/;
const WIN_RETRY = new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCK_TIMEOUT_MS = 15_000, EMPTY_LOCK_MAX_AGE_MS = 60_000, BOOT_TOLERANCE_MS = 60_000, UNMARKED_MAX_AGE_MS = 3_600_000;
const RESULT_MAX_AGE_MS = 86_400_000, RESULT_MAX_FILES = 100, RESULT_MAX_BYTES = 32 * 1024 * 1024;

export interface DirectoryOccupancyLock { readonly lockPath: string; release(): void }
export interface TempOwner { pid: number; createdAt: number; bootId?: number }
export interface SweepOptions { now?: number; keep?: (path: string) => boolean }

export const ignore = () => undefined;
const ensureParent = (p: string) => mkdir(dirname(p), { recursive: true, mode: 0o700 });
const keyedQueues = new Map<string, Promise<void>>();

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const errnoCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "";
export const isMissingPathError = (e: unknown): boolean => { const c = errnoCode(e); return c === "ENOENT" || c === "ENOTDIR"; };
export const comparablePath = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
export const isCanonicalAbsolute = (p: string): boolean => isAbsolute(p) && p === resolve(p);
export const samePath = (a: string, b: string): boolean => comparablePath(a) === comparablePath(b);
export const isFlatSessionsContainer = (d: string): boolean => basename(resolve(d)).toLowerCase() === "sessions";
export const isPathInside = (root: string, candidate: string): boolean => { const r = relative(root, candidate); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
export const overlapsAnyPath = (target: string, paths: Iterable<string>): boolean => { for (const c of paths) if (isPathInside(target, c) || isPathInside(c, target)) return true; return false; };

export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return (fn) => { const next = tail.then(fn); tail = next.then(ignore, ignore); return next; };
}
export function withKeyedQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const next = (keyedQueues.get(key) ?? Promise.resolve()).then(fn);
	const settled = next.then(ignore, ignore).then(() => { if (keyedQueues.get(key) === settled) keyedQueues.delete(key); });
	keyedQueues.set(key, settled);
	return next;
}
async function retryWinFs<T>(fn: () => Promise<T>, opts: { maxRetries?: number; retryEnoent?: boolean; delayMs?: (i: number) => number } = {}): Promise<T> {
	for (let i = 0; ; i++) {
		try { return await fn(); }
		catch (e) {
			const c = errnoCode(e);
			if (!((opts.retryEnoent && c === "ENOENT") || (process.platform === "win32" && WIN_RETRY.has(c))) || i >= (opts.maxRetries ?? 5)) throw e;
			await delay(opts.delayMs ? opts.delayMs(i) : 25 * 2 ** i);
		}
	}
}
export const replaceManifestFile = (tmp: string, dest: string): Promise<void> => retryWinFs(() => rename(tmp, dest), { maxRetries: 5 });
// Locks are released with retries: on Windows a just-written file can still be held briefly by antivirus or an indexer.
const releaseFileLock = (lockPath: string): Promise<void> => retryWinFs(() => unlink(lockPath), { maxRetries: 3, delayMs: (i) => 10 * (i + 1) }).catch(ignore);
export async function writeFileAtomically(destPath: string, data: string | Uint8Array): Promise<void> {
	await ensureParent(destPath);
	const tmp = `${destPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		if (typeof data === "string") await writeFile(tmp, data, "utf8");
		else await writeFile(tmp, data);
		await replaceManifestFile(tmp, destPath);
	} finally { await rm(tmp, { force: true }).catch(ignore); }
}
export const writeJsonAtomically = (path: string, value: unknown): Promise<void> =>
	writeFileAtomically(path, `${JSON.stringify(value, null, 2)}\n`);
export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
	const buf = Buffer.from(text, "utf8"), limit = Math.max(0, Math.floor(maxBytes));
	if (buf.length <= limit) return { text, truncated: false, bytes: buf.length };
	let end = limit;
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true, bytes: end };
}

export const currentBootId = (now = Date.now()): number => Math.round(now - uptime() * 1_000);
const isSameBoot = (id: number | undefined, now = Date.now()): boolean => id !== undefined && Math.abs(id - currentBootId(now)) <= BOOT_TOLERANCE_MS;
const isProcessAlive = (pid: number): boolean => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return errnoCode(e) === "EPERM"; } };
export const isTempOwnerAlive = (o: TempOwner): boolean => (o.bootId === undefined || isSameBoot(o.bootId)) && isProcessAlive(o.pid);

const isLiveOwner = (name: string): boolean => { const m = /^(\d+)-(\d+)-[0-9a-f-]+$/.exec(name); return !m || (isSameBoot(Number(m[2])) && isProcessAlive(Number(m[1]))); };
export function hasLiveManifestLock(path: string): boolean {
	const lockDir = `${path}.lock`;
	try { const o = readdirSync(lockDir); return o.length === 0 ? Date.now() - statSync(lockDir).mtimeMs < EMPTY_LOCK_MAX_AGE_MS : o.some(isLiveOwner); }
	catch (e) { return errnoCode(e) !== "ENOENT"; }
}
const releaseDirLock = async (dir: string, owner: string) => {
	await releaseFileLock(join(dir, owner));
	await retryWinFs(() => rmdir(dir), { maxRetries: 3, delayMs: (i) => 10 * (i + 1) }).catch(ignore);
};
async function runWithDirLock<T>(path: string, mutate: () => Promise<T>): Promise<T> {
	await ensureParent(path);
	const lockDir = `${path}.lock`, owner = `${process.pid}-${currentBootId()}-${randomUUID()}`, ownerPath = join(lockDir, owner), deadline = Date.now() + LOCK_TIMEOUT_MS;
	const wait = async () => { if (Date.now() >= deadline) throw new Error(`Timed out waiting for manifest lock: ${path}`); await delay(25); };
	for (;;) {
		try { await mkdir(lockDir); } catch (e) {
			const c = errnoCode(e);
			if (c === "ENOENT" && Date.now() < deadline) { await ensureParent(path); continue; }
			if (c !== "EEXIST") throw e;
			try {
				const owners = await readdir(lockDir);
				if (!owners.length) { if (Date.now() - (await stat(lockDir)).mtimeMs >= EMPTY_LOCK_MAX_AGE_MS) await rmdir(lockDir); }
				else { for (const o of owners) if (!isLiveOwner(o)) await unlink(join(lockDir, o)).catch(ignore); if ((await readdir(lockDir)).length === 0) await rmdir(lockDir).catch(ignore); }
			} catch {}
			await wait(); continue;
		}
		let written = false;
		try {
			await writeFile(ownerPath, "", "utf8"); written = true;
			const owners = await readdir(lockDir);
			if (owners.length !== 1 || owners[0] !== owner) { await unlink(ownerPath).catch(ignore); written = false; await wait(); continue; }
		} catch (e) {
			const c = errnoCode(e);
			if (written) await releaseDirLock(lockDir, owner).catch(ignore); else if (c !== "ENOENT") await rmdir(lockDir).catch(ignore);
			if (c === "ENOENT" && Date.now() < deadline) { await delay(25); continue; }
			throw e;
		}
		try { return await mutate(); } finally { await releaseDirLock(lockDir, owner).catch(ignore); }
	}
}
export const withManifestMutation = <T>(path: string, mutate: () => Promise<T>): Promise<T> =>
	withKeyedQueue(`manifest:${comparablePath(path)}`, () => runWithDirLock(path, mutate));
export const withExistingManifestMutation = <T>(path: string, whenMissing: T, mutate: () => Promise<T>): Promise<T> =>
	withKeyedQueue(`manifest:${comparablePath(path)}`, async () => (!existsSync(path) && !existsSync(`${path}.lock`) ? whenMissing : runWithDirLock(path, mutate)));

/** Exclusive file lock with dead-PID + stale-age reaping (shared by Swarm board appends). */
export function withFileLock<T>(lockPath: string, fn: () => Promise<T>, opts: { timeoutMs?: number; staleMs?: number; pidGraceMs?: number } = {}): Promise<T> {
	const [timeoutMs, staleMs, pidGraceMs] = [opts.timeoutMs ?? 4_000, opts.staleMs ?? 15_000, opts.pidGraceMs ?? 250];
	return withKeyedQueue(`filelock:${comparablePath(lockPath)}`, async () => {
		const deadline = Date.now() + timeoutMs;
		for (let i = 0; ; i++) {
			try {
				const h = await open(lockPath, "wx", 0o600);
				let closed = false;
				try { await h.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8"); await h.close(); closed = true; }
				// A content-less or unclosed lock file must not outlive a failed init, or later acquirers wait out the stale timeout.
				catch (e) { if (!closed) await h.close().catch(ignore); await releaseFileLock(lockPath); throw e; }
				break;
			} catch (e) {
				const c = errnoCode(e);
				if (c !== "EEXIST" && !(process.platform === "win32" && WIN_RETRY.has(c))) throw e;
				if (c === "EEXIST") try {
					const st = await stat(lockPath), age = Date.now() - st.mtimeMs;
					const pid = age >= pidGraceMs ? Number.parseInt((await readFile(lockPath, "utf8").catch(() => "")).split(/\s+/u)[0] ?? "", 10) : 0;
					if (age >= pidGraceMs && (age > staleMs || (Number.isInteger(pid) && pid > 0 && (pid === process.pid || !isProcessAlive(pid))))) {
						const cur = await stat(lockPath).catch(ignore);
						if (cur && cur.ino === st.ino && cur.size === st.size && cur.mtimeMs === st.mtimeMs) await unlink(lockPath).catch(ignore);
					}
				} catch {}
				if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock: ${lockPath}`);
				await delay(Math.min(40, 8 + i * 2) + Math.floor(Math.random() * 18));
			}
		}
		try { return await fn(); } finally { await releaseFileLock(lockPath); }
	});
}

export async function readVersionedManifest<T>(path: string, version: number, normalize: (v: unknown) => T | undefined, label: string): Promise<{ sourceCount: number; records: T[] }> {
	try {
		const p = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; records?: unknown } | null;
		if (p?.version !== version || !Array.isArray(p.records)) throw new Error(`Invalid ${label} manifest: ${path}`);
		return { sourceCount: p.records.length, records: p.records.flatMap((r) => { const n = normalize(r); return n ? [n] : []; }) };
	} catch (e) { if (errnoCode(e) === "ENOENT") return { sourceCount: 0, records: [] }; throw e; }
}
export const writeVersionedManifest = <T>(path: string, version: number, records: readonly T[]): Promise<void> =>
	records.length ? writeJsonAtomically(path, { version, records: [...records] }) : rm(path, { force: true });

function canonicalizePath(path: string): string {
	for (let anc = resolve(path), miss: string[] = []; ; ) {
		try { return join(realpathSync.native(anc), ...miss); }
		catch { const p = dirname(anc); if (p === anc) return resolve(path); miss.unshift(basename(anc)); anc = p; }
	}
}
const shortDigest = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

export function getSubagentsRoot(configPath: string): string {
	const dir = canonicalizePath(dirname(configPath)), norm = process.platform === "win32" ? dir.toLowerCase() : dir;
	return join(resolve(tmpdir()), `${PROJECT_ROOTS_DIR}-${typeof process.getuid === "function" ? `${process.getuid()}-` : ""}${shortDigest(norm)}`);
}
export const getLegacySubagentsRoot = (configPath: string): string => join(dirname(configPath), PROJECT_ROOTS_DIR);
export function probeTrustedStorageRoot(rootDir: string): boolean {
	try {
		const st = lstatSync(rootDir);
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing to use untrusted subagents storage root: ${rootDir}`);
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`Refusing to use subagents storage root owned by another user: ${rootDir}`);
		return true;
	} catch (e) { if (isMissingPathError(e)) return false; throw e; }
}
export function ensureSafeSubagentsRoot(configPath: string): string {
	const root = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(root)) { mkdirSync(root, { recursive: true, mode: 0o700 }); probeTrustedStorageRoot(root); }
	return root;
}
export function getProjectRoot(configPath: string, cwd: string): string {
	let c = canonicalizePath(cwd); if (process.platform === "win32") c = c.toLowerCase();
	return join(getSubagentsRoot(configPath), `${basename(c).replace(/[^\w.-]+/g, "_") || "project"}-${shortDigest(c)}`);
}

const realpathsMatch = async (a: string, b: string): Promise<boolean> => { try { const [ra, rb] = await Promise.all([realpath(a), realpath(b)]); return samePath(ra, rb); } catch { return false; } };
export async function managedRecoveryGroup(configPath: string, { worktreePath, patchPath }: { worktreePath?: string; patchPath?: string }): Promise<string | undefined> {
	if ((worktreePath && !isCanonicalAbsolute(worktreePath)) || (patchPath && !isCanonicalAbsolute(patchPath))) return undefined;
	const fw = worktreePath ? dirname(worktreePath) : undefined, fp = patchPath ? dirname(patchPath) : undefined, group = fw ?? fp;
	if (!group || (fw && fp && !samePath(fw, fp)) || (worktreePath && !samePath(worktreePath, join(group, "worktree"))) || (patchPath && !samePath(patchPath, join(group, "changes.patch")))) return undefined;
	const wtRoot = dirname(group), proj = dirname(wtRoot), recRoot = dirname(proj), root = getSubagentsRoot(configPath);
	// An untrusted root throws (aborting the manifest mutation) instead of silently dropping valid records.
	probeTrustedStorageRoot(root);
	// os.tmpdir() may spell the root differently (Windows 8.3 short vs long names) from the recorded paths; accept either spelling of the same real directory while rejecting a symlinked recRoot itself.
	let underRoot = samePath(recRoot, root);
	if (!underRoot) {
		try {
			const st = await lstat(recRoot);
			underRoot = !st.isSymbolicLink() && st.isDirectory() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && await realpathsMatch(recRoot, root);
		} catch { underRoot = false; }
	}
	if (!samePath(wtRoot, join(proj, "worktrees")) || !underRoot || !isCanonicalAbsolute(proj) || !PROJ_DIR_RE.test(basename(proj)) || !isCanonicalAbsolute(group) || !WT_DIR_RE.test(basename(group))) return undefined;
	const chain: Array<[string, string, boolean]> = [[root, proj, true], [proj, wtRoot, true], [wtRoot, group, true], ...(worktreePath ? [[group, worktreePath, true] as [string, string, boolean]] : []), ...(patchPath ? [[group, patchPath, false] as [string, string, boolean]] : [])];
	for (const [parent, child, isDir] of chain) {
		try { const e = await lstat(child); if (e.isSymbolicLink() || (isDir ? !e.isDirectory() : !e.isFile())) return undefined; } catch (e) { if (isMissingPathError(e)) continue; throw e; }
		try { const [rp, rc] = await Promise.all([realpath(parent), realpath(child)]); if (!samePath(dirname(rc), rp)) return undefined; } catch (e) { if (isMissingPathError(e)) return undefined; throw e; }
	}
	return join(root, basename(proj), "worktrees", basename(group));
}

type SqliteCtor = new (location: string) => { close(): void };
let cachedSqlite: SqliteCtor | null | undefined;
export function acquireDirectoryOccupancyLock(dir: string, fileName: string): DirectoryOccupancyLock {
	const lockPath = join(dir, fileName);
	let released = false, db: { close(): void } | undefined, fd: number | undefined;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (process.platform === "win32") {
			if (cachedSqlite === undefined) try { const m = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync?: SqliteCtor }; cachedSqlite = typeof m.DatabaseSync === "function" ? m.DatabaseSync : null; } catch { cachedSqlite = null; }
			if (cachedSqlite) try { db = new cachedSqlite(lockPath); } catch { db = undefined; }
		}
		if (!db) fd = openSync(lockPath, "a");
	} catch {}
	return {
		lockPath,
		release() {
			if (released) return; released = true;
			if (db) { try { db.close(); } catch {} db = undefined; }
			if (fd !== undefined) { try { closeSync(fd); } catch {} fd = undefined; }
			try { rmSync(lockPath, { force: true }); } catch {}
		},
	};
}

export const readPlainDirEntries = (dir: string): Dirent[] | undefined => { try { const st = lstatSync(dir); return st.isSymbolicLink() || !st.isDirectory() ? undefined : readdirSync(dir, { withFileTypes: true }); } catch { return undefined; } };
const hasLock = (dir: string, foreignOnly: boolean) => (readPlainDirEntries(dir) ?? []).some((e) => { const m = e.isFile() && !e.isSymbolicLink() ? ACTIVE_LOCK_RE.exec(e.name) : null; return Boolean(m && (!foreignOnly || Number(m[1]) !== process.pid) && isProcessAlive(Number(m[1]))); });
export const hasLiveActiveLock = (dir: string): boolean => hasLock(dir, false);
export const hasForeignLiveActiveLock = (dir: string): boolean => hasLock(dir, true);
export function listProjectDirs(root: string): string[] {
	try { if (!probeTrustedStorageRoot(root)) return []; } catch { return []; }
	try { return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.endsWith(".lock")).map((e) => join(root, e.name)); }
	catch { return []; }
}
export function readTempOwnerMarker(dir: string): TempOwner | undefined {
	try {
		const p = JSON.parse(readFileSync(join(dir, TEMP_OWNER_FILE_NAME), "utf8")) as Partial<TempOwner>;
		return typeof p.pid === "number" && Number.isInteger(p.pid) && p.pid > 0 ? { pid: p.pid, createdAt: typeof p.createdAt === "number" ? p.createdAt : 0, ...(typeof p.bootId === "number" && Number.isFinite(p.bootId) ? { bootId: p.bootId } : {}) } : undefined;
	} catch { return undefined; }
}
export const isOwnedTempDirLive = (dir: string, owner = readTempOwnerMarker(dir)): boolean => hasLiveActiveLock(dir) || (owner !== undefined && isTempOwnerAlive(owner));
export const createOwnedTempDir = (parentDir: string, prefix: string): Promise<string> => retryWinFs(async () => {
	await mkdir(parentDir, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(parentDir, prefix));
	// Fail closed: an unmarked directory could be swept as an orphan while still in use, so never hand one out.
	try { const now = Date.now(); writeFileSync(join(dir, TEMP_OWNER_FILE_NAME), `${JSON.stringify({ pid: process.pid, createdAt: now, bootId: currentBootId(now) })}\n`, "utf8"); }
	catch (e) { try { rmSync(dir, { recursive: true, force: true }); } catch {} throw e; }
	return dir;
}, { maxRetries: 3, retryEnoent: true, delayMs: (i) => 15 * (i + 1) });

const tryRmdir = (dir: string) => { try { if (!lstatSync(dir).isDirectory()) return false; rmdirSync(dir); return true; } catch { return false; } };
export function pruneEmptyProjectDirs(root: string, opts: { keepProject?: (projectDir: string) => boolean } = {}): string[] {
	try { if (!probeTrustedStorageRoot(root)) return []; } catch { return []; }
	const removed: string[] = [];
	for (const proj of listProjectDirs(root)) {
		const entries = opts.keepProject?.(proj) ? undefined : readPlainDirEntries(proj);
		if (!entries || !entries.every((e) => !e.isSymbolicLink() && e.isDirectory() && PROJECT_SUBDIR_SET.has(e.name) && (() => { try { return readdirSync(join(proj, e.name)).length === 0; } catch { return false; } })())) continue;
		for (const sub of PROJECT_SUBDIRS) tryRmdir(join(proj, sub));
		if (tryRmdir(proj)) removed.push(basename(proj));
	}
	tryRmdir(root);
	return removed;
}
/** Newest mtime of a directory tree (ignoring symlinks); undefined when any entry cannot be read/stat'ed (never treat that as idle). */
export const dirMtimeWithFiles = (dir: string): number | undefined => {
	let m: number;
	try { m = statSync(dir).mtimeMs; } catch { return undefined; }
	for (const stack = [dir]; stack.length; ) {
		const cur = stack.pop()!, entries = readPlainDirEntries(cur);
		if (!entries) return undefined;
		for (const e of entries) {
			if (e.isSymbolicLink()) continue;
			const p = join(cur, e.name);
			try { m = Math.max(m, statSync(p).mtimeMs); } catch { return undefined; }
			if (e.isDirectory()) stack.push(p);
		}
	}
	return m;
};
function sweepOrphanDirs(dir: string, prefixes: readonly string[], opts: SweepOptions = {}): void {
	const now = opts.now ?? Date.now();
	for (const e of readPlainDirEntries(dir) ?? []) {
		if (!e.isDirectory() || e.isSymbolicLink() || !prefixes.some((p) => e.name.startsWith(p))) continue;
		const p = join(dir, e.name);
		if (opts.keep?.(p)) continue;
		const o = readTempOwnerMarker(p);
		if (isOwnedTempDirLive(p, o)) continue;
		try {
			// A dead owner's marker is enough to reclaim; only unmarked directories additionally have to look idle.
			if (o) rmSync(p, { recursive: true, force: true });
			else { const m = dirMtimeWithFiles(p); if (m !== undefined && now - m > UNMARKED_MAX_AGE_MS) rmSync(p, { recursive: true, force: true }); }
		} catch {}
	}
}
function sweepDeadPidFiles(dir: string, re: RegExp, opts: SweepOptions = {}): void {
	for (const e of readPlainDirEntries(dir) ?? []) {
		const m = e.isFile() && !e.isSymbolicLink() ? re.exec(e.name) : null, p = m ? join(dir, e.name) : undefined;
		if (p && !isProcessAlive(Number(m![1])) && !opts.keep?.(p)) try { rmSync(p, { force: true }); } catch {}
	}
}
export function sweepProjectTempDirs(root: string, opts: SweepOptions = {}): void {
	for (const proj of listProjectDirs(root)) {
		const tmp = join(proj, "tmp");
		sweepDeadPidFiles(tmp, FLAT_TMP_RE, opts); sweepDeadPidFiles(tmp, ACTIVE_LOCK_RE, opts);
		sweepDeadPidFiles(join(proj, "sessions"), ACTIVE_LOCK_RE, opts);
	}
}
export function sweepProjectDurableDirs(root: string, opts: SweepOptions = {}): void {
	for (const proj of listProjectDirs(root)) for (const sub of DURABLE_SUBDIRS) sweepOrphanDirs(join(proj, sub), DURABLE_PREFIXES, opts);
}

export const findSessionFile = (dir: string, id: string): string | undefined => { try { const f = readdirSync(dir, { withFileTypes: true }).find((e) => e.isFile() && e.name.endsWith(`_${id}.jsonl`)); return f ? join(dir, f.name) : undefined; } catch { return undefined; } };
export const sessionExists = (dir: string, id: string): boolean => findSessionFile(dir, id) !== undefined;
export const resolveSessionArtifactPath = (dir: string | undefined, id?: string): string | undefined => !dir ? undefined : isFlatSessionsContainer(dir) ? (id ? findSessionFile(dir, id) : undefined) : dir;
export const removeSessionArtifact = (dir: string | undefined, id?: string): void => { const t = resolveSessionArtifactPath(dir, id); if (t) rmSync(t, isFlatSessionsContainer(dir!) ? { force: true } : { recursive: true, force: true }); };
export async function forkRetainedSession(configPath: string, cwd: string, sessionDir: string, sessionId: string): Promise<{ sessionDir: string; sessionId: string } | undefined> {
	const src = findSessionFile(sessionDir, sessionId);
	if (!src) return undefined;
	ensureSafeSubagentsRoot(configPath);
	const copyDir = await createOwnedTempDir(join(getProjectRoot(configPath, cwd), "sessions"), SESSION_DIR_PREFIX);
	try { await copyFile(src, join(copyDir, basename(src))); return { sessionDir: copyDir, sessionId }; }
	catch (e) { await rm(copyDir, { recursive: true, force: true }).catch(ignore); if (isMissingPathError(e)) return undefined; throw e; }
}
function pruneResultArtifacts(dir: string, opts: SweepOptions = {}): number {
	const now = opts.now ?? Date.now(), entries = readPlainDirEntries(dir);
	if (!entries) return 0;
	const list = entries.filter((e) => e.isFile() && !e.isSymbolicLink() && RESULT_NAME_RE.test(e.name))
		.flatMap((e) => { const p = join(dir, e.name); try { const st = statSync(p); return [{ path: p, mtimeMs: st.mtimeMs, size: st.size }]; } catch { return []; } })
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let count = 0, bytes = 0, freed = 0;
	for (const a of list) {
		if (opts.keep?.(a.path) || (now - a.mtimeMs <= RESULT_MAX_AGE_MS && count < RESULT_MAX_FILES && (count === 0 || bytes + a.size <= RESULT_MAX_BYTES))) { count++; bytes += a.size; continue; }
		try { rmSync(a.path, { force: true }); freed += a.size; } catch {}
	}
	return freed;
}
export const sweepProjectResultArtifacts = (root: string, opts: SweepOptions = {}): number =>
	listProjectDirs(root).reduce((s, d) => s + pruneResultArtifacts(join(d, "results"), opts), 0);
export function writeResultArtifact(output: string, agentName: string, resultsRoot: string, opts?: { keep?: (path: string) => boolean }): string {
	const p = join(resultsRoot, `pi-subagent-${Date.now()}-${randomUUID().replaceAll("-", "").slice(0, 12)}-${agentName.replace(/[^\w.-]+/g, "_") || "agent"}.md`);
	for (let i = 0; ; i++) { mkdirSync(resultsRoot, { recursive: true, mode: 0o700 }); try { writeFileSync(p, output, "utf8"); break; } catch (e) { if (errnoCode(e) === "ENOENT" && i === 0) continue; throw e; } }
	pruneResultArtifacts(resultsRoot, { keep: (candidate) => samePath(candidate, p) || opts?.keep?.(candidate) === true });
	return p;
}
