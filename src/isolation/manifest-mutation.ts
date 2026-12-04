/** Cross-process serialization and atomic file replacement for durable manifests. */

import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { currentBootId, isProcessAlive, isSameBoot } from "./temp-hygiene.ts";

const LOCK_TIMEOUT_MS = 15_000;
const EMPTY_LOCK_MAX_AGE_MS = 60_000;
const WIN_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Windows can briefly deny replacement while another process inspects the
 * checkpoint. Retry the same atomic rename under the caller's mutation lock;
 * never unlink the last valid manifest to make a replacement succeed. */
export async function replaceManifestFile(temporaryPath: string, path: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(temporaryPath, path);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (process.platform !== "win32" || !WIN_RETRYABLE_RENAME_CODES.has(code) || attempt === 5) throw error;
			await delay(25 * 2 ** attempt);
		}
	}
}

/** Atomically serialize JSON to disk via sibling temp file + replace. Callers own locking. */
export async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		await replaceManifestFile(temporaryPath, path);
	} finally {
		await rm(temporaryPath, { force: true }).catch(() => undefined);
	}
}

function isLiveOwnerName(owner: string): boolean {
	const match = /^(\d+)-(\d+)-[0-9a-f-]+$/.exec(owner);
	if (!match) return true;
	return isSameBoot(Number(match[2])) && isProcessAlive(Number(match[1]));
}

/** True while a live process may hold the manifest's cross-process lock, so a
 * caller never removes a lock another window still uses. A missing lock
 * directory means nobody holds it; unreadable or unrecognized markers count as live. */
export function hasLiveManifestLock(path: string): boolean {
	const lockDir = `${path}.lock`;
	let owners: string[];
	let mtimeMs: number;
	try {
		owners = readdirSync(lockDir);
		mtimeMs = statSync(lockDir).mtimeMs;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	if (owners.length === 0) return Date.now() - mtimeMs < EMPTY_LOCK_MAX_AGE_MS;
	return owners.some((owner) => isLiveOwnerName(owner));
}

async function releaseLock(lockDir: string, owner: string): Promise<void> {
	// Only the contender which removed this unique owner file may remove its
	// directory. A second stale-lock reaper cannot unlink a successor's lock.
	await unlink(join(lockDir, owner));
	await rmdir(lockDir).catch(() => undefined);
}

async function reapAbandonedLock(lockDir: string): Promise<void> {
	try {
		const owners = await readdir(lockDir);
		if (owners.length === 0) {
			// A process can die between mkdir and writing its owner marker. Fresh
			// empty locks belong to contenders still acquiring them.
			if (Date.now() - (await stat(lockDir)).mtimeMs >= EMPTY_LOCK_MAX_AGE_MS) await rmdir(lockDir);
			return;
		}
		if (owners.length === 1) {
			const owner = owners[0]!;
			if (isLiveOwnerName(owner)) return;
			await releaseLock(lockDir, owner);
			return;
		}
		// If a prior empty-lock reap race left dead markers behind, reap only dead
		// entries so the lock cannot stay wedged permanently.
		for (const owner of owners) {
			if (!isLiveOwnerName(owner)) await unlink(join(lockDir, owner)).catch(() => undefined);
		}
		if ((await readdir(lockDir)).length === 0) await rmdir(lockDir).catch(() => undefined);
	} catch {
		/* Another contender may already have released this abandoned lock. */
	}
}

async function runWithCrossProcessLock<T>(path: string, mutate: () => Promise<T>): Promise<T> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const lockDir = `${path}.lock`;
	const owner = `${process.pid}-${currentBootId()}-${randomUUID()}`;
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	while (true) {
		try {
			await mkdir(lockDir);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" && Date.now() < deadline) {
				await mkdir(dirname(path), { recursive: true, mode: 0o700 });
				continue;
			}
			if (code !== "EEXIST") throw error;
			await reapAbandonedLock(lockDir);
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for manifest lock: ${path}`);
			await delay(25);
			continue;
		}
		let ownerWritten = false;
		try {
			await writeFile(join(lockDir, owner), "", "utf8");
			ownerWritten = true;
			// Verify sole ownership in case a concurrent empty-lock reap replaced lockDir.
			const owners = await readdir(lockDir);
			if (owners.length !== 1 || owners[0] !== owner) {
				await unlink(join(lockDir, owner)).catch(() => undefined);
				ownerWritten = false;
				if (Date.now() >= deadline) throw new Error(`Timed out waiting for manifest lock: ${path}`);
				await delay(25);
				continue;
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (ownerWritten) await releaseLock(lockDir, owner).catch(() => undefined);
			else if (code !== "ENOENT") await rmdir(lockDir).catch(() => undefined);
			if (code === "ENOENT" && Date.now() < deadline) {
				await delay(25);
				continue;
			}
			throw error;
		}
		try {
			return await mutate();
		} finally {
			await releaseLock(lockDir, owner).catch(() => undefined);
		}
	}
}

/** Keep the host's in-process queue and lock the entire read/modify/write across
 * Pi windows too. Dead owners are reclaimable without a heartbeat or an age
 * cutoff that could steal a live writer's lock. */
export function withManifestMutation<T>(path: string, mutate: () => Promise<T>): Promise<T> {
	return withFileMutationQueue(path, () => runWithCrossProcessLock(path, mutate));
}

/** Like `withManifestMutation`, but skips acquiring the cross-process lock when
 * neither the manifest nor its lock exists after draining the in-process queue. */
export function withExistingManifestMutation<T>(
	path: string,
	whenMissing: T,
	mutate: () => Promise<T>,
): Promise<T> {
	return withFileMutationQueue(path, async () => {
		if (!existsSync(path) && !existsSync(`${path}.lock`)) return whenMissing;
		return runWithCrossProcessLock(path, mutate);
	});
}

/** Read and normalize a versioned manifest fail-closed: ENOENT returns empty,
 * while invalid JSON, wrong version, or normalize throws propagate to callers. */
export async function readVersionedManifest<T>(
	path: string,
	version: number,
	normalize: (value: unknown) => T | undefined,
	label: string,
): Promise<{ sourceCount: number; records: T[] }> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; records?: unknown } | null;
		if (parsed?.version !== version || !Array.isArray(parsed.records)) {
			throw new Error(`Invalid ${label} manifest: ${path}`);
		}
		return {
			sourceCount: parsed.records.length,
			records: parsed.records.flatMap((record) => {
				const normalized = normalize(record);
				return normalized ? [normalized] : [];
			}),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sourceCount: 0, records: [] };
		throw error;
	}
}

/** Atomically write a versioned manifest or remove it when empty. */
export async function writeVersionedManifest<T>(
	path: string,
	version: number,
	records: readonly T[],
): Promise<void> {
	if (records.length === 0) {
		await rm(path, { force: true });
		return;
	}
	await writeJsonAtomically(path, { version, records: [...records] });
}
