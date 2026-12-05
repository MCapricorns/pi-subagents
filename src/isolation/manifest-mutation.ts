/** Cross-process serialization and atomic file replacement for durable manifests. */
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { currentBootId, isProcessAlive, isSameBoot } from "./temp-hygiene.ts";

const LOCK_TIMEOUT_MS = 15_000, EMPTY_LOCK_MAX_AGE_MS = 60_000;
const WIN_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const ensureParent = (path: string) => mkdir(dirname(path), { recursive: true, mode: 0o700 });
const errnoCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";
const ignore = () => undefined;

/** Retry atomic rename on transient Windows sharing violations; never unlink the target manifest. */
export async function replaceManifestFile(temporaryPath: string, path: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try { await rename(temporaryPath, path); return; }
		catch (error) {
			if (process.platform !== "win32" || !WIN_RETRYABLE_RENAME_CODES.has(errnoCode(error)) || attempt === 5) throw error;
			await delay(25 * 2 ** attempt);
		}
	}
}
export async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
	await ensureParent(path);
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
	try { await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8"); await replaceManifestFile(tmp, path); }
	finally { await rm(tmp, { force: true }).catch(ignore); }
}
const isLiveOwnerName = (owner: string): boolean => {
	const m = /^(\d+)-(\d+)-[0-9a-f-]+$/.exec(owner);
	return !m || (isSameBoot(Number(m[2])) && isProcessAlive(Number(m[1])));
};
/** Fail-closed manifest lock probe: missing returns false; unreadable/unrecognized counts as live. */
export function hasLiveManifestLock(path: string): boolean {
	const lockDir = `${path}.lock`;
	try {
		const owners = readdirSync(lockDir);
		return owners.length === 0 ? Date.now() - statSync(lockDir).mtimeMs < EMPTY_LOCK_MAX_AGE_MS : owners.some(isLiveOwnerName);
	} catch (error) { return errnoCode(error) !== "ENOENT"; }
}
/** Only the contender whose unlink succeeded may remove lockDir (prevents reaping a successor's lock). */
const releaseLock = async (lockDir: string, owner: string): Promise<void> => { await unlink(join(lockDir, owner)); await rmdir(lockDir).catch(ignore); };

async function reapAbandonedLock(lockDir: string): Promise<void> {
	try {
		const owners = await readdir(lockDir);
		if (owners.length === 0) { if (Date.now() - (await stat(lockDir)).mtimeMs >= EMPTY_LOCK_MAX_AGE_MS) await rmdir(lockDir); }
		else if (owners.length === 1) { if (!isLiveOwnerName(owners[0]!)) await releaseLock(lockDir, owners[0]!); }
		else {
			for (const owner of owners) if (!isLiveOwnerName(owner)) await unlink(join(lockDir, owner)).catch(ignore);
			if ((await readdir(lockDir)).length === 0) await rmdir(lockDir).catch(ignore);
		}
	} catch { /* another contender already released it */ }
}
async function runWithCrossProcessLock<T>(path: string, mutate: () => Promise<T>): Promise<T> {
	await ensureParent(path);
	const lockDir = `${path}.lock`, owner = `${process.pid}-${currentBootId()}-${randomUUID()}`, ownerPath = join(lockDir, owner), deadline = Date.now() + LOCK_TIMEOUT_MS;
	const waitOrTimeout = async (): Promise<void> => { if (Date.now() >= deadline) throw new Error(`Timed out waiting for manifest lock: ${path}`); await delay(25); };
	for (;;) {
		try { await mkdir(lockDir); }
		catch (error) {
			const code = errnoCode(error);
			if (code === "ENOENT" && Date.now() < deadline) { await ensureParent(path); continue; }
			if (code !== "EEXIST") throw error;
			await reapAbandonedLock(lockDir); await waitOrTimeout(); continue;
		}
		let ownerWritten = false;
		try {
			await writeFile(ownerPath, "", "utf8"); ownerWritten = true;
			const owners = await readdir(lockDir);
			if (owners.length !== 1 || owners[0] !== owner) {
				await unlink(ownerPath).catch(ignore); ownerWritten = false;
				await waitOrTimeout(); continue;
			}
		} catch (error) {
			const code = errnoCode(error);
			if (ownerWritten) await releaseLock(lockDir, owner).catch(ignore);
			else if (code !== "ENOENT") await rmdir(lockDir).catch(ignore);
			if (code === "ENOENT" && Date.now() < deadline) { await delay(25); continue; }
			throw error;
		}
		try { return await mutate(); } finally { await releaseLock(lockDir, owner).catch(ignore); }
	}
}
export const withManifestMutation = <T>(path: string, mutate: () => Promise<T>): Promise<T> => withFileMutationQueue(path, () => runWithCrossProcessLock(path, mutate));
export const withExistingManifestMutation = <T>(path: string, whenMissing: T, mutate: () => Promise<T>): Promise<T> =>
	withFileMutationQueue(path, async () => (!existsSync(path) && !existsSync(`${path}.lock`) ? whenMissing : runWithCrossProcessLock(path, mutate)));
export async function readVersionedManifest<T>(path: string, version: number, normalize: (v: unknown) => T | undefined, label: string): Promise<{ sourceCount: number; records: T[] }> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; records?: unknown } | null;
		if (parsed?.version !== version || !Array.isArray(parsed.records)) throw new Error(`Invalid ${label} manifest: ${path}`);
		return { sourceCount: parsed.records.length, records: parsed.records.flatMap((r) => { const n = normalize(r); return n ? [n] : []; }) };
	} catch (error) { if (errnoCode(error) === "ENOENT") return { sourceCount: 0, records: [] }; throw error; }
}
export const writeVersionedManifest = <T>(path: string, version: number, records: readonly T[]): Promise<void> =>
	records.length === 0 ? rm(path, { force: true }) : writeJsonAtomically(path, { version, records: [...records] });
