/** Durable handoff for worktree integration/cleanup failures across sessions. */

import {
	readVersionedManifest,
	withExistingManifestMutation,
	withManifestMutation,
	writeVersionedManifest,
} from "./manifest-mutation.ts";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { ensureSafeSubagentsRoot, getProjectRoot, getSubagentsRoot } from "../execution/spawn.ts";
import { isCanonicalAbsolute, managedRecoveryGroup, samePath } from "./managed-paths.ts";
import { probeTrustedStorageRoot } from "./temp-hygiene.ts";
import { overlapsAnyPath, removeWorktreeGroup, type WorktreeFinalization } from "./worktree.ts";

const RECOVERY_MANIFEST_FILE_NAME = "pi-subagents-recovery.json";
const RECOVERY_MANIFEST_VERSION = 1;

/** Retained integration/cleanup failure artifacts expire after two weeks so
 * unresolved conflicts never pin full repository checkouts on disk forever. */
export const RECOVERY_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

export interface RecoveryRecord {
	durableId: string;
	runId: number;
	createdAt: number;
	integrated: boolean;
	/** Source repository root for proper Git worktree remove/prune on retry. */
	originalRoot?: string;
	worktreePath?: string;
	patchPath?: string;
	error?: string;
}

export function getRecoveryManifestPath(configPath: string): string {
	return join(getSubagentsRoot(configPath), RECOVERY_MANIFEST_FILE_NAME);
}

function normalizeRecord(value: unknown): RecoveryRecord | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.durableId !== "string" || !raw.durableId) throw new Error("Unsupported recovery record: durableId is required. Recovery artifacts were left untouched.");
	if (typeof raw.runId !== "number" || !Number.isInteger(raw.runId) || raw.runId < 1) return undefined;
	if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return undefined;
	return {
		durableId: raw.durableId,
		runId: raw.runId,
		createdAt: raw.createdAt,
		integrated: raw.integrated === true,
		...(typeof raw.originalRoot === "string" && isCanonicalAbsolute(raw.originalRoot) ? { originalRoot: raw.originalRoot } : {}),
		...(typeof raw.worktreePath === "string" && raw.worktreePath ? { worktreePath: raw.worktreePath } : {}),
		...(typeof raw.patchPath === "string" && raw.patchPath ? { patchPath: raw.patchPath } : {}),
		...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
	};
}

function readManifest(path: string) {
	return readVersionedManifest(path, RECOVERY_MANIFEST_VERSION, normalizeRecord, "recovery");
}

function writeManifest(path: string, records: readonly RecoveryRecord[]): Promise<void> {
	return writeVersionedManifest(path, RECOVERY_MANIFEST_VERSION, records);
}

function hasRetainedArtifact(record: RecoveryRecord): boolean {
	return (record.worktreePath ? existsSync(record.worktreePath) : false)
		|| (record.patchPath ? existsSync(record.patchPath) : false);
}

function removeRecoveryGroup(record: RecoveryRecord, groupDir: string): Promise<string | undefined> {
	return removeWorktreeGroup({
		originalRoot: record.originalRoot,
		worktreePath: record.worktreePath ?? join(groupDir, "worktree"),
		tempDir: groupDir,
	});
}

async function validatedRecords(configPath: string, records: readonly RecoveryRecord[]): Promise<RecoveryRecord[]> {
	const groups = await Promise.all(records.map((record) => managedRecoveryGroup(configPath, record)));
	return records.filter((_record, index) => groups[index] !== undefined);
}

export async function referencedRecoveryPaths(
	configPath: string,
	records: readonly RecoveryRecord[],
): Promise<Set<string>> {
	const groups = await Promise.all(records.map((record) => managedRecoveryGroup(configPath, record)));
	return new Set(groups.filter((group): group is string => group !== undefined));
}

export async function readRecoveryRecords(configPath: string): Promise<RecoveryRecord[]> {
	if (!probeTrustedStorageRoot(getSubagentsRoot(configPath))) return [];
	const path = getRecoveryManifestPath(configPath);
	return withExistingManifestMutation(path, [], async () => {
		const manifest = await readManifest(path);
		const records = await validatedRecords(configPath, manifest.records);
		if (records.length !== manifest.sourceCount) await writeManifest(path, records);
		return records;
	});
}

function recoveryKey(record: RecoveryRecord): string {
	return `${record.durableId}\0${record.worktreePath ?? ""}\0${record.patchPath ?? ""}\0${record.error ?? ""}`;
}

/** Merge retained artifacts into the durable manifest. */
export async function persistRecoveryRecords(
	configPath: string,
	records: readonly RecoveryRecord[],
): Promise<void> {
	if (records.length === 0) return;
	ensureSafeSubagentsRoot(configPath);
	const path = getRecoveryManifestPath(configPath);
	await withManifestMutation(path, async () => {
		const merged = new Map<string, RecoveryRecord>();
		const existing = await readManifest(path);
		const [validatedExisting, validatedIncoming] = await Promise.all([
			validatedRecords(configPath, existing.records),
			validatedRecords(configPath, records),
		]);
		for (const record of validatedExisting) merged.set(recoveryKey(record), record);
		for (const record of validatedIncoming) merged.set(recoveryKey(record), record);
		await writeManifest(path, [...merged.values()]);
	});
}

/** Drop recovery records past RECOVERY_RECORD_MAX_AGE_MS and remove their
 * managed worktree groups outside the manifest lock, skipping any group still
 * claimed by a surviving recovery record or caller-supplied protected path.
 * Returns the kept valid records so callers avoid a second manifest read.
 * Fails closed on an untrusted root or unreadable/corrupt manifest. */
export async function pruneRecoveryRecords(
	configPath: string,
	now = Date.now(),
	options: { protectedPaths?: ReadonlySet<string> } = {},
): Promise<RecoveryRecord[]> {
	if (!probeTrustedStorageRoot(getSubagentsRoot(configPath))) return [];
	const path = getRecoveryManifestPath(configPath);
	const expired: Array<{ record: RecoveryRecord; groupDir: string }> = [];
	const survivingGroups = new Set<string>();
	const kept = await withExistingManifestMutation(path, [] as RecoveryRecord[], async () => {
		const manifest = await readManifest(path);
		if (manifest.sourceCount === 0) return [] as RecoveryRecord[];
		const groups = await Promise.all(manifest.records.map((record) => managedRecoveryGroup(configPath, record)));
		const surviving: RecoveryRecord[] = [];
		let changed = manifest.sourceCount !== manifest.records.length;
		for (const [index, record] of manifest.records.entries()) {
			const groupDir = groups[index];
			if (!groupDir) {
				changed = true;
				continue;
			}
			if (now - record.createdAt <= RECOVERY_RECORD_MAX_AGE_MS) {
				surviving.push(record);
				survivingGroups.add(groupDir);
				continue;
			}
			changed = true;
			expired.push({ record, groupDir });
		}
		if (changed) await writeManifest(path, surviving);
		return surviving;
	});
	const isProtected = (groupDir: string): boolean =>
		survivingGroups.has(groupDir) || (options.protectedPaths !== undefined && overlapsAnyPath(groupDir, options.protectedPaths));
	await Promise.all(
		expired
			.filter(({ groupDir }) => !isProtected(groupDir))
			.map(({ record, groupDir }) => removeRecoveryGroup(record, groupDir).catch(() => undefined)),
	);
	return kept;
}

/** Drop matching recovery records for a durable run once its background finalization resolves. */
export async function removeRecoveryRecord(
	configPath: string,
	durableId: string,
	matchingError?: string,
): Promise<void> {
	const path = getRecoveryManifestPath(configPath);
	await withExistingManifestMutation(path, undefined, async () => {
		const existing = await readManifest(path);
		const next = existing.records.filter((record) =>
			record.durableId !== durableId ||
			(matchingError !== undefined && record.error !== matchingError),
		);
		if (next.length === existing.records.length) return;
		await writeManifest(path, next);
	});
}

export function recoveryRecordFromFinalization(
	runId: number,
	finalization: WorktreeFinalization,
	durableId: string,
	now = Date.now(),
	originalRoot?: string,
): RecoveryRecord {
	return {
		durableId,
		runId,
		createdAt: now,
		integrated: finalization.integrated,
		...(originalRoot ? { originalRoot } : {}),
		...(finalization.worktreePath ? { worktreePath: finalization.worktreePath } : {}),
		...(finalization.patchPath ? { patchPath: finalization.patchPath } : {}),
		...(finalization.error ? { error: finalization.error } : {}),
	};
}

function recoveryBelongsToSession(
	configPath: string,
	cwd: string,
	groupDir: string,
): boolean {
	return samePath(dirname(dirname(groupDir)), getProjectRoot(configPath, cwd));
}

/** Show retained recovery paths on later session starts in the same project
 * until the user removes the artifacts. A sibling pi window in another checkout
 * must not retry cleanup or surface another project's worktree. Records whose
 * changes already landed only need the worktree group deleted — the step whose
 * failure retained them — so that project's next session retries that removal
 * first and forgets records it completes. Stale records are pruned automatically. */
export async function announceRecoveryRecords(
	configPath: string,
	ctx: {
		hasUI?: boolean;
		cwd: string;
		ui: { notify(message: string, kind: "info" | "warning" | "error"): void };
	},
): Promise<void> {
	if (ctx.hasUI === false) return;
	const records = await readRecoveryRecords(configPath);
	if (records.length === 0) return;
	const local = new Set<string>();
	const groupDirs = await Promise.all(records.map((record) => managedRecoveryGroup(configPath, record)));
	const cleanups: Array<Promise<unknown>> = [];
	for (const [index, record] of records.entries()) {
		const groupDir = groupDirs[index];
		if (!groupDir || !recoveryBelongsToSession(configPath, ctx.cwd, groupDir)) continue;
		local.add(recoveryKey(record));
		if (!record.integrated || !hasRetainedArtifact(record)) continue;
		cleanups.push(removeRecoveryGroup(record, groupDir));
	}
	if (cleanups.length > 0) await Promise.all(cleanups);
	const path = getRecoveryManifestPath(configPath);
	const live = await withManifestMutation(path, async () => {
		// Cleanup awaits Git/filesystem work outside the queue. Re-read here so
		// failures persisted during those awaits survive this pruning pass.
		const current = await readManifest(path);
		const remaining = (await validatedRecords(configPath, current.records)).filter(hasRetainedArtifact);
		if (remaining.length !== current.sourceCount) await writeManifest(path, remaining);
		return remaining;
	});
	for (const record of live) {
		if (!local.has(recoveryKey(record))) continue;
		const worktreePath = record.worktreePath ? stripVTControlCharacters(record.worktreePath) : undefined;
		const patchPath = record.patchPath ? stripVTControlCharacters(record.patchPath) : undefined;
		const paths = [
			worktreePath ? `worktree ${worktreePath}` : undefined,
			patchPath ? `patch ${patchPath}` : undefined,
		].filter(Boolean).join(" · ");
		const reason = record.error ? ` · ${stripVTControlCharacters(record.error)}` : "";
		const nextStep = record.integrated
			? "Delete those temporary files to clear this notice."
			: patchPath
				? `Apply with \`git apply ${patchPath}\` (or copy edits from the worktree), then delete the retained files to clear this notice.`
				: "Copy any edits you want to keep from the worktree, then delete it to clear this notice.";
		ctx.ui.notify(
			`pi-subagents recovery: previous worktree ${record.integrated ? "changes were applied, but cleanup failed" : "integration failed"}${paths ? ` · ${paths}` : ""}${reason}. ${nextStep}`,
			"error",
		);
	}
}
