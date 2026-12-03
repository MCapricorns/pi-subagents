/**
 * Durable thread state: one manifest per project, inside that project's
 * temp-backed root beside its sessions and worktrees, letting interrupted
 * (parked) sub-agent threads survive pi reloads and restarts.
 *
 * Only parked threads are ever recorded: a thread that settles normally drops
 * its record, so a manifest file exists exactly while unfinished work needs it
 * and disappears on its own. Records are small path/state snapshots, never
 * full transcripts; the retained Pi session files and worktrees they point at
 * remain the actual context. Writes are atomic (tmp+rename) and serialized
 * through the same cross-process manifest lock as recovery records.
 */

import { randomUUID } from "node:crypto";
import {
	readVersionedManifest,
	withExistingManifestMutation,
	withManifestMutation,
	writeVersionedManifest,
} from "../isolation/manifest-mutation.ts";
import { existsSync, type Dirent, readdirSync, statSync } from "node:fs";
import { opendir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { UsageStats } from "../execution/run-control.ts";
import type { SubagentThread } from "./runtime.ts";
import { ensureSafeSubagentsRoot, getResultOutput, getProjectRoot, getSubagentsRoot, removeSessionArtifact, resolveSessionArtifactPath, type SingleResult } from "../execution/spawn.ts";
import { comparablePath, isCanonicalAbsolute, isManagedSessionDir, isManagedWorktreeLayout, samePath } from "../isolation/managed-paths.ts";
import { readRecoveryRecords, referencedRecoveryPaths, type RecoveryRecord } from "../isolation/recovery.ts";
import {
	currentBootId,
	hasLiveActiveLock,
	isMissingPathError,
	isProcessAlive,
	isSameBoot,
	isTempOwnerAlive,
	listProjectDirs,
	probeTrustedStorageRoot,
	PROJECT_SUBDIR_SET,
	readTempOwnerMarker,
} from "../isolation/temp-hygiene.ts";
import {
	isPathInside,
	normalizeWorktreeSnapshot,
	overlapsAnyPath,
	resolveRepositoryRoot,
	restoreWorktreeIsolation,
	type IsolationMode,
	type WorktreeSnapshot,
	worktreeSnapshot,
} from "../isolation/worktree.ts";

const THREADS_MANIFEST_FILE_NAME = "pi-subagents-threads.json";
const THREADS_MANIFEST_VERSION = 1;

/** Project directories whose newest artifact has not been touched for this long
 * are deleted wholesale, so per-project sessions/worktrees/results can never
 * accumulate forever. Valid thread and recovery manifest references always win
 * over the age rule. */
export const PROJECT_ROOT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/** Interrupted work retains its recovery record for two weeks. Older manifests
 * may still carry settled records; restore discards those on sight. */
export const PARKED_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

/** Result excerpts are for status display after restore, not full transcripts. */
const RESULT_SUMMARY_MAX_CHARS = 4_000;

interface ThreadResultSummary {
	agent: string;
	task: string;
	exitCode: number;
	stopReason?: string;
	usage: UsageStats;
	model?: string;
	thinking?: string;
	output: string;
}

export interface ThreadRecord {
	/** Stable identity across windows and locally renumbered restores. */
	durableId: string;
	runId: number;
	createdAt: number;
	updatedAt: number;
	generation: number;
	agentName: string;
	task: string;
	cwd: string;
	parentCwd?: string;
	executionCwd: string;
	/** Resolved (clamped) level of the last generation. */
	thinkingLevel?: string;
	isolation: IsolationMode;
	state: "parked" | "completed" | "failed";
	elapsedMs: number;
	sessionId?: string;
	sessionDir?: string;
	worktree?: WorktreeSnapshot;
	childPids: number[];
	/** Parent Pi process which wrote this checkpoint, when known. */
	ownerPid?: number;
	/** Boot this record's `childPids` were observed in; see `isCurrentBoot`. */
	bootId?: number;
	resultSummary?: ThreadResultSummary;
}

/** Only verified process identities from this boot can authorize signaling. */
function isCurrentBoot(record: ThreadRecord): boolean {
	return isSameBoot(record.bootId);
}

/** True when a durable record still has a live owner or child process from this boot. */
export function hasLiveRecordProcess(
	record: ThreadRecord,
	options: { ignoreSelf?: boolean } = {},
): boolean {
	if (!isCurrentBoot(record)) return false;
	const ownerLive = record.ownerPid !== undefined
		&& (!options.ignoreSelf || record.ownerPid !== process.pid)
		&& isProcessAlive(record.ownerPid);
	return ownerLive || record.childPids.some(isProcessAlive);
}

export type RepoRootCache = Map<string, Promise<string>>;

function cachedRepositoryRoot(cwd: string, cache?: RepoRootCache): Promise<string> {
	if (!cache) return resolveRepositoryRoot(cwd);
	const key = comparablePath(cwd);
	let pending = cache.get(key);
	if (!pending) {
		pending = resolveRepositoryRoot(cwd);
		cache.set(key, pending);
		pending.catch(() => undefined);
	}
	return pending;
}

/** Each project's manifest lives inside its durable root, beside the sessions
 * and worktrees its records point at. */
export function getThreadsManifestPath(configPath: string, cwd: string): string {
	return join(getProjectRoot(configPath, cwd), THREADS_MANIFEST_FILE_NAME);
}

function normalizeUsage(value: unknown): UsageStats {
	const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
	const num = (key: string): number => (typeof raw[key] === "number" && Number.isFinite(raw[key]) ? raw[key] : 0);
	return {
		input: num("input"),
		output: num("output"),
		cacheRead: num("cacheRead"),
		cacheWrite: num("cacheWrite"),
		cost: num("cost"),
		contextTokens: num("contextTokens"),
		turns: num("turns"),
	};
}

function normalizeResultSummary(value: unknown): ThreadResultSummary | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.agent !== "string" || !raw.agent) return undefined;
	if (typeof raw.output !== "string") return undefined;
	return {
		agent: raw.agent,
		task: typeof raw.task === "string" ? raw.task : raw.agent,
		exitCode: typeof raw.exitCode === "number" ? raw.exitCode : 0,
		...(typeof raw.stopReason === "string" && raw.stopReason ? { stopReason: raw.stopReason } : {}),
		usage: normalizeUsage(raw.usage),
		...(typeof raw.model === "string" && raw.model ? { model: raw.model } : {}),
		...(typeof raw.thinking === "string" && raw.thinking ? { thinking: raw.thinking } : {}),
		output: raw.output,
	};
}

function normalizeRecord(value: unknown): ThreadRecord | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.durableId !== "string" || !raw.durableId) throw new Error("Unsupported thread record: durableId is required. Recovery artifacts were left untouched.");
	if (typeof raw.runId !== "number" || !Number.isInteger(raw.runId) || raw.runId < 1) return undefined;
	if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return undefined;
	if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) return undefined;
	if (typeof raw.agentName !== "string" || !raw.agentName) return undefined;
	if (typeof raw.task !== "string" || !raw.task) return undefined;
	if (typeof raw.cwd !== "string" || !raw.cwd) return undefined;
	if (typeof raw.executionCwd !== "string" || !raw.executionCwd) return undefined;
	if (raw.isolation !== "shared" && raw.isolation !== "worktree") return undefined;
	if (raw.state !== "parked" && raw.state !== "completed" && raw.state !== "failed") return undefined;
	const worktree = raw.worktree === undefined ? undefined : normalizeWorktreeSnapshot(raw.worktree);
	if (worktree === null) return undefined;
	return {
		durableId: raw.durableId,
		runId: raw.runId,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
		generation: typeof raw.generation === "number" && Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : 0,
		agentName: raw.agentName,
		task: raw.task,
		cwd: raw.cwd,
		...(typeof raw.parentCwd === "string" && isCanonicalAbsolute(raw.parentCwd)
			? { parentCwd: raw.parentCwd } : {}),
		executionCwd: raw.executionCwd,
		...(typeof raw.thinkingLevel === "string" && raw.thinkingLevel ? { thinkingLevel: raw.thinkingLevel } : {}),
		isolation: raw.isolation,
		state: raw.state,
		elapsedMs: typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs) ? Math.max(0, raw.elapsedMs) : 0,
		...(typeof raw.sessionId === "string" && raw.sessionId ? { sessionId: raw.sessionId } : {}),
		...(typeof raw.sessionDir === "string" && raw.sessionDir ? { sessionDir: raw.sessionDir } : {}),
		...(worktree ? { worktree } : {}),
		childPids: Array.isArray(raw.childPids)
			? raw.childPids.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0)
			: [],
		...(typeof raw.ownerPid === "number" && Number.isInteger(raw.ownerPid) && raw.ownerPid > 0 ? { ownerPid: raw.ownerPid } : {}),
		...(typeof raw.bootId === "number" && Number.isFinite(raw.bootId) ? { bootId: raw.bootId } : {}),
		...(raw.resultSummary === undefined ? {} : { resultSummary: normalizeResultSummary(raw.resultSummary) }),
	};
}

function readManifest(path: string) {
	return readVersionedManifest(path, THREADS_MANIFEST_VERSION, normalizeRecord, "thread");
}

async function readManifestRecords(path: string): Promise<ThreadRecord[]> {
	return (await readManifest(path)).records;
}

async function validateThreadRecord(
	configPath: string,
	manifestPath: string,
	record: ThreadRecord,
	repoRootCache?: RepoRootCache,
): Promise<boolean> {
	if (
		!isCanonicalAbsolute(record.cwd) ||
		!isCanonicalAbsolute(record.executionCwd) ||
		!samePath(dirname(manifestPath), getProjectRoot(configPath, record.cwd))
	) {
		return false;
	}
	if ((record.sessionId === undefined) !== (record.sessionDir === undefined)) return false;
	if (record.sessionDir && !await isManagedSessionDir(configPath, record.cwd, record.sessionDir)) return false;
	if (record.isolation === "shared") {
		return record.worktree === undefined && samePath(record.executionCwd, record.cwd);
	}
	const worktree = record.worktree;
	if (!worktree || !await isManagedWorktreeLayout(configPath, record.cwd, worktree)) return false;
	if (
		!isCanonicalAbsolute(worktree.originalCwd) ||
		!isCanonicalAbsolute(worktree.originalRoot) ||
		!isPathInside(worktree.originalRoot, worktree.originalCwd)
	) return false;
	const restoredCwd = join(worktree.worktreePath, relative(worktree.originalRoot, worktree.originalCwd));
	if (!samePath(worktree.cwd, restoredCwd) || !samePath(record.executionCwd, restoredCwd)) return false;
	if (existsSync(worktree.cwd)) {
		try {
			const [realWorktree, realCwd] = await Promise.all([realpath(worktree.worktreePath), realpath(worktree.cwd)]);
			if (!samePath(realCwd, join(realWorktree, relative(worktree.originalRoot, worktree.originalCwd)))) return false;
		} catch (error) {
			if (isMissingPathError(error)) return false;
			throw error;
		}
	}
	// Managed recovery references survive a missing checkout or failed Git
	// discovery. A successfully resolved source must still match the snapshot.
	try {
		const [realCwd, resolvedRoot] = await Promise.all([
			realpath(record.cwd),
			cachedRepositoryRoot(record.cwd, repoRootCache).catch(() => undefined),
		]);
		if (!samePath(worktree.originalCwd, realCwd)) return false;
		return resolvedRoot === undefined || samePath(worktree.originalRoot, resolvedRoot);
	} catch {
		return true;
	}
}

export async function isThreadSourceAvailable(record: ThreadRecord, repoRootCache?: RepoRootCache): Promise<boolean> {
	if (!record.worktree) return true;
	try {
		const [realCwd, repoRoot] = await Promise.all([
			realpath(record.cwd),
			cachedRepositoryRoot(record.cwd, repoRootCache),
		]);
		return samePath(realCwd, record.worktree.originalCwd) && samePath(repoRoot, record.worktree.originalRoot);
	} catch {
		return false;
	}
}

async function validatedManifestRecords(
	configPath: string,
	path: string,
	records: readonly ThreadRecord[],
	repoRootCache?: RepoRootCache,
): Promise<ThreadRecord[]> {
	const validity = await Promise.all(records.map((record) => validateThreadRecord(configPath, path, record, repoRootCache)));
	return records.filter((_record, index) => validity[index]);
}

/** Manifest paths of every project that has a durable root. */
function projectManifestPaths(durableRoot: string): string[] {
	return listProjectDirs(durableRoot, { throwOnError: true })
		.map((projectDir) => join(projectDir, THREADS_MANIFEST_FILE_NAME));
}

async function readValidatedManifest(
	configPath: string,
	path: string,
	repoRootCache?: RepoRootCache,
): Promise<ThreadRecord[]> {
	return withExistingManifestMutation(path, [], async () => {
		const manifest = await readManifest(path);
		const validated = await validatedManifestRecords(configPath, path, manifest.records, repoRootCache);
		if (validated.length !== manifest.sourceCount) await writeManifest(path, validated);
		return validated;
	});
}

/** Every parked record across all projects. Session restore filters to the
 * current checkout; state-root sweeps still need references from anywhere.
 * When `tolerateCorrupt` is true (used only for startup restoration, never for
 * deleting sweeps), a corrupt manifest in one project does not block restoring
 * healthy projects. */
export async function readThreadRecords(
	configPath: string,
	options: { tolerateCorrupt?: boolean; repoRootCache?: RepoRootCache } = {},
): Promise<ThreadRecord[]> {
	const paths = projectManifestPaths(getSubagentsRoot(configPath));
	const manifests = await Promise.all(
		paths.map((path) =>
			options.tolerateCorrupt
				? readValidatedManifest(configPath, path, options.repoRootCache).catch(() => [] as ThreadRecord[])
				: readValidatedManifest(configPath, path, options.repoRootCache),
		),
	);
	return manifests.flat();
}

function writeManifest(path: string, records: readonly ThreadRecord[]): Promise<void> {
	return writeVersionedManifest(path, THREADS_MANIFEST_VERSION, records);
}

export async function upsertThreadRecord(configPath: string, record: ThreadRecord): Promise<void> {
	ensureSafeSubagentsRoot(configPath);
	const path = getThreadsManifestPath(configPath, record.cwd);
	await withManifestMutation(path, async () => {
		const records = await readManifestRecords(path);
		const index = records.findIndex((candidate) => candidate.durableId === record.durableId);
		const merged: ThreadRecord = index === -1
			? record
			: { ...record, createdAt: records[index]!.createdAt };
		if (index === -1) records.push(merged);
		else records[index] = merged;
		await writeManifest(path, records);
	});
}

export async function removeThreadRecord(configPath: string, identity: string, cwd: string): Promise<void> {
	const path = getThreadsManifestPath(configPath, cwd);
	await withExistingManifestMutation(path, undefined, async () => {
		const records = await readManifestRecords(path);
		const next = records.filter((record) => record.durableId !== identity);
		if (next.length === records.length) return;
		await writeManifest(path, next);
	});
}

function truncateSummary(text: string): string {
	if (text.length <= RESULT_SUMMARY_MAX_CHARS) return text;
	return `${text.slice(0, RESULT_SUMMARY_MAX_CHARS - 1)}…`;
}

function summarizeResult(result: SingleResult): ThreadResultSummary {
	return {
		agent: result.agent,
		task: result.task,
		exitCode: result.exitCode,
		...(result.stopReason ? { stopReason: result.stopReason } : {}),
		usage: result.usage,
		...(result.model ? { model: result.model } : {}),
		...(result.thinking ? { thinking: result.thinking } : {}),
		output: truncateSummary(getResultOutput(result)),
	};
}

/** Project a live thread into its durable record. Only handles whose
 * filesystem or settled state is still meaningful are persisted. An upsert
 * keeps the stored record's creation time. */
export function threadRecordFromThread(
	thread: SubagentThread,
	state: "parked" | "completed" | "failed",
): ThreadRecord {
	const now = Date.now();
	const worktree = thread.worktree ? worktreeSnapshot(thread.worktree) : undefined;
	thread.durableId ??= randomUUID();
	return {
		durableId: thread.durableId,
		runId: thread.id,
		createdAt: now,
		updatedAt: thread.restoredUpdatedAt ?? now,
		generation: thread.generation,
		agentName: thread.agentName,
		task: thread.task,
		cwd: thread.cwd,
		...(thread.parentCwd ? { parentCwd: thread.parentCwd } : {}),
		executionCwd: thread.executionCwd,
		...(thread.thinkingLevel ? { thinkingLevel: thread.thinkingLevel } : {}),
		isolation: thread.isolation,
		state,
		elapsedMs: thread.elapsedMs,
		...(thread.sessionId && thread.sessionDir ? { sessionId: thread.sessionId, sessionDir: thread.sessionDir } : {}),
		...(worktree ? { worktree } : {}),
		childPids: thread.control.getChildPids(),
		ownerPid: process.pid,
		bootId: currentBootId(now),
		...(thread.lastResult ? { resultSummary: summarizeResult(thread.lastResult) } : {}),
	};
}

/** Rebuild a displayable in-turn result from a persisted summary. The retained
 * session holds the real context; this only lets a restored thread report
 * what the previous session's generation concluded. */
export function restoredResultFromSummary(record: ThreadRecord): SingleResult | undefined {
	const summary = record.resultSummary;
	if (!summary) return undefined;
	return {
		agent: summary.agent,
		task: summary.task,
		exitCode: summary.exitCode,
		messages: summary.output
			? [{
				role: "assistant",
				content: [{ type: "text", text: summary.output }],
				stopReason: "stop",
			} as SingleResult["messages"][number]]
			: [],
		stderr: "",
		usage: summary.usage,
		isolation: record.isolation,
		...(summary.model ? { model: summary.model } : {}),
		...(summary.thinking ? { thinking: summary.thinking } : {}),
		...(summary.stopReason ? { stopReason: summary.stopReason } : {}),
		...(record.sessionId && record.sessionDir ? { sessionId: record.sessionId, sessionDir: record.sessionDir } : {}),
	};
}

/** Remove a record's managed session and any worktree it still holds, skipping
 * any path still claimed by another surviving record or recovery manifest. */
export async function discardRecordArtifacts(
	record: ThreadRecord,
	protectedPaths?: ReadonlySet<string>,
): Promise<void> {
	const isProtected = (target: string): boolean => protectedPaths !== undefined && overlapsAnyPath(target, protectedPaths);
	const sessionArtifact = resolveSessionArtifactPath(record.sessionDir, record.sessionId);
	if (record.sessionDir && (!sessionArtifact || !isProtected(sessionArtifact))) {
		try { removeSessionArtifact(record.sessionDir, record.sessionId); } catch { /* best-effort */ }
	}
	if (
		record.worktree &&
		(record.worktree.state === "active" || record.worktree.state === "retained") &&
		!isProtected(record.worktree.tempDir) &&
		await isThreadSourceAvailable(record)
	) {
		const worktree = await restoreWorktreeIsolation(record.worktree).catch(() => undefined);
		await worktree?.discard().catch(() => undefined);
	}
}

/** Drop records past their retention age along with their artifacts, returning
 * the surviving validated records so cleanup passes avoid reading manifests
 * twice. Heavy Git and filesystem removals run after releasing the manifest lock. */
export async function pruneThreadRecords(
	configPath: string,
	now = Date.now(),
	options: { protectedPaths?: ReadonlySet<string>; repoRootCache?: RepoRootCache } = {},
): Promise<ThreadRecord[]> {
	const durableRoot = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(durableRoot)) return [];
	const perManifest = await Promise.all(
		projectManifestPaths(durableRoot).map(async (path) => {
			const expired: ThreadRecord[] = [];
			const kept = await withExistingManifestMutation(path, [] as ThreadRecord[], async () => {
				const manifest = await readManifest(path);
				if (manifest.sourceCount === 0) return [] as ThreadRecord[];
				const valid = await validatedManifestRecords(configPath, path, manifest.records, options.repoRootCache);
				let changed = valid.length !== manifest.sourceCount;
				const next: ThreadRecord[] = [];
				for (const record of valid) {
					if (hasLiveRecordProcess(record) || now - record.updatedAt <= PARKED_RECORD_MAX_AGE_MS) {
						next.push(record);
						continue;
					}
					changed = true;
					expired.push(record);
				}
				if (changed) await writeManifest(path, next);
				return next;
			});
			return { kept, expired };
		}),
	);
	const surviving = perManifest.flatMap((entry) => entry.kept);
	const expiredAll = perManifest.flatMap((entry) => entry.expired);
	const claimed = new Set<string>(options.protectedPaths);
	for (const path of referencedDurablePaths(configPath, surviving)) claimed.add(path);
	await Promise.all(expiredAll.map((record) => discardRecordArtifacts(record, claimed)));
	return surviving;
}

/** Paths a thread manifest still references; combined with recovery references by
 * startup retention before any durable directory is swept. */
function referencedDurablePaths(configPath: string, records: readonly ThreadRecord[]): Set<string> {
	const paths = new Set<string>();
	for (const record of records) {
		paths.add(getThreadsManifestPath(configPath, record.cwd));
		const sessionArtifact = resolveSessionArtifactPath(record.sessionDir, record.sessionId);
		if (sessionArtifact) paths.add(sessionArtifact);
		if (record.worktree) paths.add(record.worktree.tempDir);
	}
	return paths;
}

/** Every durable path a valid thread or recovery manifest still claims.
 * Validation resolves repositories through Git, so callers that need the set
 * for several sweeps compute it once and pass it along. A read failure throws
 * instead of yielding an empty set: sweeps fail closed, never deleting claimed
 * work because its manifest was momentarily unreadable. */
export async function readReferencedDurablePaths(
	configPath: string,
	records?: readonly ThreadRecord[],
	recoveryRecords?: readonly RecoveryRecord[],
): Promise<Set<string>> {
	const [resolvedRecords, resolvedRecovery] = await Promise.all([
		records ? Promise.resolve(records) : readThreadRecords(configPath),
		recoveryRecords ? Promise.resolve(recoveryRecords) : readRecoveryRecords(configPath),
	]);
	const referenced = referencedDurablePaths(configPath, resolvedRecords);
	for (const path of await referencedRecoveryPaths(configPath, resolvedRecovery)) referenced.add(path);
	return referenced;
}

/** Whether everything under root was last modified before `cutoffMs` — the only
 * question the age rule asks. Returns false the moment one fresh entry turns up,
 * so a project still in use costs a few stats instead of a full walk of its
 * retained sessions and worktree checkouts on every load.
 *
 * Empty or sweep-updated managed container directories (`tmp`, `sessions`,
 * `worktrees`, `results`, `swarm`) do not count as activity on their own, so
 * deleting an expired file inside them cannot reset the idle clock. Files
 * inside active swarm directories count as project activity. Any unreadable
 * directory fails closed (returns false) so permission errors never cause deletion. */
export function isIdleSince(root: string, cutoffMs: number, now: number): boolean {
	let sawTimestamp = false;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		const owner = readTempOwnerMarker(dir);
		if ((owner && isTempOwnerAlive(owner)) || hasLiveActiveLock(dir)) return false;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			// Never follow symlinks/junctions into external trees; a linked top-level
			// container inside a project root stays untouched.
			if (entry.isSymbolicLink()) {
				if (depth === 0) return false;
				continue;
			}
			const path = join(dir, entry.name);
			const isManagedContainer = depth === 0 && entry.isDirectory() && PROJECT_SUBDIR_SET.has(entry.name);
			if (!isManagedContainer) {
				let mtime: number;
				try {
					mtime = statSync(path).mtimeMs;
				} catch {
					return false;
				}
				// A fresh, zero, or future timestamp prevents aging the root out.
				if (mtime <= 0 || mtime > now || mtime >= cutoffMs) return false;
				sawTimestamp = true;
			}
			if (entry.isDirectory()) stack.push({ dir: path, depth: depth + 1 });
		}
	}
	return sawTimestamp;
}

async function isIdleSinceAsync(root: string, cutoffMs: number, now: number): Promise<boolean> {
	let sawTimestamp = false;
	const STAT_CONCURRENCY = 16;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		const owner = readTempOwnerMarker(dir);
		if ((owner && isTempOwnerAlive(owner)) || hasLiveActiveLock(dir)) return false;
		let handle: Awaited<ReturnType<typeof opendir>>;
		try {
			handle = await opendir(dir);
		} catch {
			return false;
		}
		const statTargets: string[] = [];
		try {
			for await (const entry of handle) {
				if (entry.isSymbolicLink()) {
					if (depth === 0) return false;
					continue;
				}
				const path = join(dir, entry.name);
				const isManagedContainer = depth === 0 && entry.isDirectory() && PROJECT_SUBDIR_SET.has(entry.name);
				if (!isManagedContainer) statTargets.push(path);
				if (entry.isDirectory()) stack.push({ dir: path, depth: depth + 1 });
			}
		} catch {
			return false;
		}
		for (let i = 0; i < statTargets.length; i += STAT_CONCURRENCY) {
			const mtimes = await Promise.all(
				statTargets.slice(i, i + STAT_CONCURRENCY).map(async (target) => {
					try {
						return (await stat(target)).mtimeMs;
					} catch {
						return undefined;
					}
				}),
			);
			for (const mtime of mtimes) {
				if (mtime === undefined || mtime <= 0 || mtime > now || mtime >= cutoffMs) return false;
				sawTimestamp = true;
			}
		}
	}
	return sawTimestamp;
}

/** Delete project directories under the temp subagents root that have been
 * idle past PROJECT_ROOT_MAX_AGE_MS. Empty project directories are left to
 * atomic `pruneEmptyProjectDirs` so `rm -rf` never races a newly created root.
 * A directory containing any path a valid thread or recovery manifest still
 * references is never touched. Returns the removed directory names. */
export async function pruneStaleProjectRoots(
	configPath: string,
	options: { now?: number; referenced?: ReadonlySet<string> } = {},
): Promise<string[]> {
	const now = options.now ?? Date.now();
	const root = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(root)) return [];
	const referenced = options.referenced ?? await readReferencedDurablePaths(configPath);
	const cutoffMs = now - PROJECT_ROOT_MAX_AGE_MS;
	const removed = await Promise.all(
		listProjectDirs(root).map(async (projectDir) => {
			if (containsReferencedPath(projectDir, referenced)) return undefined;
			if (!await isIdleSinceAsync(projectDir, cutoffMs, now)) return undefined;
			await rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
			return existsSync(projectDir) ? undefined : basename(projectDir);
		}),
	);
	return removed.filter((name): name is string => name !== undefined);
}

function containsReferencedPath(projectDir: string, referenced: ReadonlySet<string>): boolean {
	for (const path of referenced) {
		if (isPathInside(projectDir, path)) return true;
	}
	return false;
}
