/**
 * Temp hygiene: ownership markers and startup sweeps for the directories this
 * extension creates under a project's durable root.
 *
 * Two classes live there and both are swept the same way. Transient per-run
 * files (child prompt copies) sit in `tmp/`;
 * retained child sessions and isolated worktrees sit in `sessions/` and
 * `worktrees/`, where they must outlive the process that made them for manual
 * recovery after reload. Every mkdtemp directory gets an owner marker with the
 * creating pid. At extension load, directories whose owner is dead are removed;
 * unmarked leftovers fall back to an age cap.
 *
 * Ownership keeps a live parent's retained sessions and worktrees intact even
 * when no manifest record claims them. Callers sweeping durable roots additionally
 * pass the paths their thread and recovery manifests still reference, so interrupted
 * and retained work survives even when its owner is gone.
 *
 * A live sibling pi instance never loses its directories: `kill(pid, 0)` only
 * reports "no such process" when the pid genuinely does not exist, so a live
 * owner always survives the sweep. Pid reuse merely delays cleanup until the
 * reusing process exits or the age cap catches the directory.
 */

import { type Dirent, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const TEMP_OWNER_FILE_NAME = "owner.json";

/** Managed container subdirectories inside each per-project durable root. */
export const PROJECT_SUBDIRS = ["tmp", "sessions", "worktrees", "results"] as const;
const PROJECT_SUBDIR_SET: ReadonlySet<string> = new Set(PROJECT_SUBDIRS);
const WIN_RETRYABLE_MKDTEMP_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Verify an existing storage root is a plain directory (not a symlink) owned
 * by the current user on POSIX. Missing roots (`ENOENT`/`ENOTDIR`) are valid
 * and return false; untrusted or unreadable existing roots throw fail-closed. */
export function probeTrustedStorageRoot(rootDir: string): boolean {
	try {
		const stats = lstatSync(rootDir);
		if (stats.isSymbolicLink() || !stats.isDirectory()) {
			throw new Error(`Refusing to use untrusted subagents storage root: ${rootDir}`);
		}
		if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
			throw new Error(`Refusing to use subagents storage root owned by another user: ${rootDir}`);
		}
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw error;
	}
}

/** List direct non-symlink, non-lock project directories under a trusted root. */
export function listProjectDirs(durableRoot: string, options: { throwOnError?: boolean } = {}): string[] {
	try {
		if (!probeTrustedStorageRoot(durableRoot)) return [];
	} catch (error) {
		if (options.throwOnError) throw error;
		return [];
	}
	let entries: Dirent[];
	try {
		entries = readdirSync(durableRoot, { withFileTypes: true });
	} catch (error) {
		if (!options.throwOnError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return entries
		.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.endsWith(".lock"))
		.map((entry) => join(durableRoot, entry.name));
}

/** Boot-id comparisons allow this much slack. Uptime is reported at
 * second granularity and wall-clock adjustments (NTP steps, suspend accounting
 * that differs per platform) move the derived timestamp a little between
 * processes. A reboot moves it by the whole previous uptime. */
const BOOT_ID_TOLERANCE_MS = 60_000;

/** Approximate timestamp of the machine's current boot. */
export function currentBootId(now = Date.now()): number {
	return Math.round(now - uptime() * 1_000);
}

/** True when a recorded boot timestamp matches the current OS boot. */
export function isSameBoot(recordedBootId: number | undefined, now = Date.now()): boolean {
	return recordedBootId !== undefined && Math.abs(recordedBootId - currentBootId(now)) <= BOOT_ID_TOLERANCE_MS;
}

/** Transient directories created under `<project>/tmp`: the child prompt
 * copies (`pi-subagents-*`). The singular `pi-subagent-` prefixes below belong
 * to the durable roots and are swept separately, under a reference guard. */
const TEMP_DIR_PREFIXES = ["pi-subagents-"] as const;

/** Durable directories created under `<project>/sessions` and
 * `<project>/worktrees`: retained child sessions and
 * isolated worktree groups. */
const DURABLE_DIR_PREFIXES = ["pi-subagent-session-", "pi-subagent-worktree-"] as const;

/** Durable subdirectories of a project root that hold owner-marked state. */
const DURABLE_SUBDIRS = ["sessions", "worktrees"] as const;

/** Unmarked directories (crash before the marker write) must outlive this age
 * before removal. One hour covers any transient disk stall while preventing
 * crash leftovers from lingering for days. */
const UNMARKED_TEMP_MAX_AGE_MS = 60 * 60 * 1_000;

/** Create an owner-marked temporary directory beneath `parentDir`, retrying
 * briefly if a concurrent empty-directory prune removed `parentDir` between
 * `mkdir` and `mkdtemp` (including Windows DELETE_PENDING races). Uses private
 * permissions (`0o700`) on POSIX. */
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

/** True only when `projectDir` contains nothing except empty plain managed
 * container subdirectories (`tmp`, `sessions`, `worktrees`, `results`). Leaving
 * empty containers intact while a sibling container is still in use avoids
 * racing concurrent launches in active projects. */
function isProjectDirEmpty(projectDir: string): boolean {
	let entries: Dirent[];
	try {
		if (!lstatSync(projectDir).isDirectory()) return false;
		entries = readdirSync(projectDir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !entry.isDirectory() || !PROJECT_SUBDIR_SET.has(entry.name)) return false;
		try {
			if (readdirSync(join(projectDir, entry.name)).length > 0) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/** Remove completely empty project roots (along with their empty container
 * subdirectories) and an empty durable root itself. Fails closed on symlinked
 * or foreign-owned roots and uses atomic `rmdirSync` so non-empty directories
 * are never removed. Returns removed project names. */
export function pruneEmptyProjectDirs(
	durableRoot: string,
	options: { keepProject?: (projectDir: string) => boolean } = {},
): string[] {
	try {
		if (!probeTrustedStorageRoot(durableRoot)) return [];
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const projectDir of listProjectDirs(durableRoot)) {
		if (options.keepProject?.(projectDir) || !isProjectDirEmpty(projectDir)) continue;
		for (const subdir of PROJECT_SUBDIRS) {
			try {
				const dir = join(projectDir, subdir);
				if (lstatSync(dir).isDirectory()) rmdirSync(dir);
			} catch {
				/* non-empty, symlink, or missing */
			}
		}
		try {
			if (lstatSync(projectDir).isDirectory()) {
				rmdirSync(projectDir);
				removed.push(basename(projectDir));
			}
		} catch {
			/* non-empty or busy */
		}
	}
	try {
		if (lstatSync(durableRoot).isDirectory()) rmdirSync(durableRoot);
	} catch {
		/* non-empty, symlink, or missing */
	}
	return removed;
}

interface TempOwner {
	pid: number;
	createdAt: number;
	bootId?: number;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True when the owner marker still refers to a live process from the same boot.
 * Legacy markers without a bootId fall back to PID liveness. */
export function isTempOwnerAlive(owner: TempOwner): boolean {
	if (owner.bootId !== undefined && !isSameBoot(owner.bootId)) return false;
	return isProcessAlive(owner.pid);
}

/** Best-effort marker write; a missing marker only delays cleanup. */
function writeTempOwnerMarker(dir: string): void {
	try {
		const now = Date.now();
		writeFileSync(
			join(dir, TEMP_OWNER_FILE_NAME),
			`${JSON.stringify({ pid: process.pid, createdAt: now, bootId: currentBootId(now) } satisfies TempOwner)}\n`,
			"utf8",
		);
	} catch {
		/* marker failures must never break the creating operation */
	}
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
	} catch {
		return undefined;
	}
}

interface SweepOptions {
	now?: number;
	/** Directories a durable record still claims. Kept whatever their owner. */
	keep?: (path: string) => boolean;
	/** Optional callback invoked right before a directory is removed, returning a metric passed to onRemoved on success. */
	measureBeforeRemove?: (path: string) => number;
	/** Invoked with the pre-removal metric when a directory is actually removed. */
	onRemoved?: (measured: number) => void;
}

function removeDir(path: string): boolean {
	try {
		rmSync(path, { recursive: true, force: true });
		return true;
	} catch {
		// Windows locks (antivirus, indexer) leave the directory for a later sweep.
		return false;
	}
}

function directoryAgeMs(entry: Dirent, dir: string, now: number): number | undefined {
	try {
		return now - statSync(join(dir, entry.name)).mtimeMs;
	} catch {
		return undefined;
	}
}

/** Remove dead-owner and old-unmarked directories under `rootDir`. */
function sweepOrphanTempDirs(
	rootDir: string,
	prefixes: readonly string[],
	options: SweepOptions = {},
): void {
	const now = options.now ?? Date.now();
	let entries: Dirent[];
	try {
		if (!lstatSync(rootDir).isDirectory()) return;
		entries = readdirSync(rootDir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
		const path = join(rootDir, entry.name);
		if (options.keep?.(path)) continue;
		const owner = readTempOwnerMarker(path);
		if (owner) {
			// An unmarked fresh sibling race is impossible here: the marker is
			// written immediately after mkdtemp. A marked dir dies with its owning
			// process (or across a reboot once bootId changes).
			if (isTempOwnerAlive(owner)) continue;
			const measured = options.measureBeforeRemove?.(path) ?? 0;
			if (removeDir(path)) options.onRemoved?.(measured);
			continue;
		}
		const ageMs = directoryAgeMs(entry, rootDir, now);
		if (ageMs !== undefined && ageMs > UNMARKED_TEMP_MAX_AGE_MS) {
			const measured = options.measureBeforeRemove?.(path) ?? 0;
			if (removeDir(path)) options.onRemoved?.(measured);
		}
	}
}

/** Sweep every project's transient tmp directory under the durable extension
 * root, so crash leftovers from any checkout die on the next load. */
export function sweepProjectTempDirs(
	durableRoot: string,
	options: SweepOptions = {},
): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		sweepOrphanTempDirs(join(projectDir, "tmp"), TEMP_DIR_PREFIXES, options);
	}
}

/** Sweep every project's retained sessions and isolated worktrees whose owning
 * process is gone and which no durable record claims. Without this, a crash
 * leaves a full worktree checkout and its session behind until the whole project
 * goes idle for days — which never happens in a checkout still being worked in.
 *
 * `keep` must report every path the thread and recovery manifests still reference;
 * parked and retained recovery work outlives its owner by design. Removal is a
 * plain recursive delete, as in idle-project cleanup. An abandoned worktree may
 * leave a prunable registration in its origin repository, which
 * `git worktree prune` and routine gc clear on their own. */
export function sweepProjectDurableDirs(
	durableRoot: string,
	options: SweepOptions = {},
): void {
	for (const projectDir of listProjectDirs(durableRoot)) {
		for (const subdir of DURABLE_SUBDIRS) {
			sweepOrphanTempDirs(join(projectDir, subdir), DURABLE_DIR_PREFIXES, options);
		}
	}
}

