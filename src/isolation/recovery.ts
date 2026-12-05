/** Durable handoff for worktree integration/cleanup failures across sessions. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { ensureSafeSubagentsRoot, getProjectRoot, getSubagentsRoot } from "../execution/spawn.ts";
import { isCanonicalAbsolute, managedRecoveryGroup, samePath } from "./managed-paths.ts";
import { readVersionedManifest, withExistingManifestMutation, withManifestMutation, writeVersionedManifest } from "./manifest-mutation.ts";
import { probeTrustedStorageRoot } from "./temp-hygiene.ts";
import { overlapsAnyPath, removeWorktreeGroup, type WorktreeFinalization } from "./worktree.ts";

const RECOVERY_MANIFEST_FILE_NAME = "pi-subagents-recovery.json", RECOVERY_MANIFEST_VERSION = 1;
export const RECOVERY_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

export interface RecoveryRecord {
	durableId: string; runId: number; createdAt: number; integrated: boolean;
	originalRoot?: string; worktreePath?: string; patchPath?: string; error?: string;
}

export const getRecoveryManifestPath = (configPath: string): string => join(getSubagentsRoot(configPath), RECOVERY_MANIFEST_FILE_NAME);
const readManifest = (path: string) => readVersionedManifest(path, RECOVERY_MANIFEST_VERSION, normalizeRecord, "recovery");
const writeManifest = (path: string, records: readonly RecoveryRecord[]) => writeVersionedManifest(path, RECOVERY_MANIFEST_VERSION, records);
const hasRetainedArtifact = (r: RecoveryRecord): boolean => Boolean((r.worktreePath && existsSync(r.worktreePath)) || (r.patchPath && existsSync(r.patchPath)));
const removeRecoveryGroup = (r: RecoveryRecord, groupDir: string) => removeWorktreeGroup({ originalRoot: r.originalRoot, worktreePath: r.worktreePath ?? join(groupDir, "worktree"), tempDir: groupDir });
const recoveryKey = (r: RecoveryRecord): string => `${r.durableId}\0${r.worktreePath ?? ""}\0${r.patchPath ?? ""}\0${r.error ?? ""}`;
const resolveGroups = (configPath: string, records: readonly RecoveryRecord[]) => Promise.all(records.map((r) => managedRecoveryGroup(configPath, r)));
const validatedRecords = async (configPath: string, records: readonly RecoveryRecord[]): Promise<RecoveryRecord[]> => {
	const groups = await resolveGroups(configPath, records);
	return records.filter((_r, i) => groups[i] !== undefined);
};

function normalizeRecord(value: unknown): RecoveryRecord | undefined {
	if (!value || typeof value !== "object") return undefined;
	const r = value as Record<string, unknown>;
	if (typeof r.durableId !== "string" || !r.durableId) throw new Error("Unsupported recovery record: durableId is required. Recovery artifacts were left untouched.");
	if (typeof r.runId !== "number" || !Number.isInteger(r.runId) || r.runId < 1 || typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return undefined;
	return {
		durableId: r.durableId, runId: r.runId, createdAt: r.createdAt, integrated: r.integrated === true,
		...(typeof r.originalRoot === "string" && isCanonicalAbsolute(r.originalRoot) ? { originalRoot: r.originalRoot } : {}),
		...(typeof r.worktreePath === "string" && r.worktreePath ? { worktreePath: r.worktreePath } : {}),
		...(typeof r.patchPath === "string" && r.patchPath ? { patchPath: r.patchPath } : {}),
		...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
	};
}
export const referencedRecoveryPaths = async (configPath: string, records: readonly RecoveryRecord[]): Promise<Set<string>> =>
	new Set((await resolveGroups(configPath, records)).filter((g): g is string => g !== undefined));
export async function readRecoveryRecords(configPath: string): Promise<RecoveryRecord[]> {
	if (!probeTrustedStorageRoot(getSubagentsRoot(configPath))) return [];
	const path = getRecoveryManifestPath(configPath);
	return withExistingManifestMutation(path, [], async () => {
		const manifest = await readManifest(path), records = await validatedRecords(configPath, manifest.records);
		if (records.length !== manifest.sourceCount) await writeManifest(path, records);
		return records;
	});
}
export async function persistRecoveryRecords(configPath: string, records: readonly RecoveryRecord[]): Promise<void> {
	if (records.length === 0) return;
	ensureSafeSubagentsRoot(configPath);
	const path = getRecoveryManifestPath(configPath);
	await withManifestMutation(path, async () => {
		const existing = await readManifest(path);
		const [validExisting, validIncoming] = await Promise.all([validatedRecords(configPath, existing.records), validatedRecords(configPath, records)]);
		const merged = new Map<string, RecoveryRecord>();
		for (const r of [...validExisting, ...validIncoming]) merged.set(recoveryKey(r), r);
		await writeManifest(path, [...merged.values()]);
	});
}
/** Expire records past RECOVERY_RECORD_MAX_AGE_MS and delete their worktree groups outside the lock. Fail-closed. */
export async function pruneRecoveryRecords(configPath: string, now = Date.now(), options: { protectedPaths?: ReadonlySet<string> } = {}): Promise<RecoveryRecord[]> {
	if (!probeTrustedStorageRoot(getSubagentsRoot(configPath))) return [];
	const path = getRecoveryManifestPath(configPath);
	const expired: Array<{ record: RecoveryRecord; groupDir: string }> = [], survivingGroups = new Set<string>();
	const kept = await withExistingManifestMutation(path, [] as RecoveryRecord[], async () => {
		const manifest = await readManifest(path);
		if (manifest.sourceCount === 0) return [] as RecoveryRecord[];
		const groups = await resolveGroups(configPath, manifest.records), surviving: RecoveryRecord[] = [];
		let changed = manifest.sourceCount !== manifest.records.length;
		for (const [i, record] of manifest.records.entries()) {
			const groupDir = groups[i];
			if (!groupDir) { changed = true; continue; }
			if (now - record.createdAt <= RECOVERY_RECORD_MAX_AGE_MS) { surviving.push(record); survivingGroups.add(groupDir); }
			else { changed = true; expired.push({ record, groupDir }); }
		}
		if (changed) await writeManifest(path, surviving);
		return surviving;
	});
	const isProtected = (dir: string) => survivingGroups.has(dir) || (options.protectedPaths !== undefined && overlapsAnyPath(dir, options.protectedPaths));
	await Promise.all(expired.filter(({ groupDir }) => !isProtected(groupDir)).map(({ record, groupDir }) => removeRecoveryGroup(record, groupDir).catch(() => undefined)));
	return kept;
}
export async function removeRecoveryRecord(configPath: string, durableId: string, matchingError?: string): Promise<void> {
	const path = getRecoveryManifestPath(configPath);
	await withExistingManifestMutation(path, undefined, async () => {
		const existing = await readManifest(path);
		const next = existing.records.filter((r) => r.durableId !== durableId || (matchingError !== undefined && r.error !== matchingError));
		if (next.length !== existing.records.length) await writeManifest(path, next);
	});
}
export const recoveryRecordFromFinalization = (runId: number, f: WorktreeFinalization, durableId: string, now = Date.now(), originalRoot?: string): RecoveryRecord => ({
	durableId, runId, createdAt: now, integrated: f.integrated,
	...(originalRoot ? { originalRoot } : {}), ...(f.worktreePath ? { worktreePath: f.worktreePath } : {}),
	...(f.patchPath ? { patchPath: f.patchPath } : {}), ...(f.error ? { error: f.error } : {}),
});
/** Retry cleanup for this project's integrated records and notify on remaining retained artifacts. */
export async function announceRecoveryRecords(
	configPath: string, ctx: { hasUI?: boolean; cwd: string; ui: { notify(message: string, kind: "info" | "warning" | "error"): void } },
): Promise<void> {
	if (ctx.hasUI === false) return;
	const records = await readRecoveryRecords(configPath);
	if (records.length === 0) return;
	const local = new Set<string>(), projectRoot = getProjectRoot(configPath, ctx.cwd), groupDirs = await resolveGroups(configPath, records), cleanups: Array<Promise<unknown>> = [];
	for (const [i, record] of records.entries()) {
		const groupDir = groupDirs[i];
		if (!groupDir || !samePath(dirname(dirname(groupDir)), projectRoot)) continue;
		local.add(recoveryKey(record));
		if (record.integrated && hasRetainedArtifact(record)) cleanups.push(removeRecoveryGroup(record, groupDir));
	}
	if (cleanups.length > 0) await Promise.all(cleanups);
	const path = getRecoveryManifestPath(configPath);
	const live = await withManifestMutation(path, async () => {
		const current = await readManifest(path), remaining = (await validatedRecords(configPath, current.records)).filter(hasRetainedArtifact);
		if (remaining.length !== current.sourceCount) await writeManifest(path, remaining);
		return remaining;
	});
	const clean = (s?: string) => (s ? stripVTControlCharacters(s) : undefined);
	for (const record of live) {
		if (!local.has(recoveryKey(record))) continue;
		const worktreePath = clean(record.worktreePath), patchPath = clean(record.patchPath);
		const paths = [worktreePath && `worktree ${worktreePath}`, patchPath && `patch ${patchPath}`].filter(Boolean).join(" · ");
		const reason = record.error ? ` · ${stripVTControlCharacters(record.error)}` : "";
		const nextStep = record.integrated ? "Delete those temporary files to clear this notice."
			: patchPath ? `Apply with \`git apply ${patchPath}\` (or copy edits from the worktree), then delete the retained files to clear this notice.`
			: "Copy any edits you want to keep from the worktree, then delete it to clear this notice.";
		ctx.ui.notify(`pi-subagents recovery: previous worktree ${record.integrated ? "changes were applied, but cleanup failed" : "integration failed"}${paths ? ` · ${paths}` : ""}${reason}. ${nextStep}`, "error");
	}
}
