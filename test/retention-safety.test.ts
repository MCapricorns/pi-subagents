import assert from "node:assert/strict";
import { existsSync, utimesSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getProjectRoot, getSubagentsRoot } from "../src/storage/fs.ts";
import {
	getRecoveryManifestPath,
	persistRecoveryRecords,
	readRecoveryRecords,
	RECOVERY_RECORD_MAX_AGE_MS,
	runAutomaticCleanup,
	runStartupCleanup,
} from "../src/storage/cleanup.ts";

async function fixture(run: (configPath: string, cwd: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-retention-safety-"));
	const configPath = join(root, "agent", "config.json");
	const cwd = join(root, "project");
	await mkdir(cwd);
	try { await run(configPath, cwd); }
	finally {
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
}

async function session(configPath: string, cwd: string, pid: number): Promise<string> {
	const path = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-retained");
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "owner.json"), JSON.stringify({ pid, createdAt: 1 }));
	await writeFile(join(path, "2026_retained.jsonl"), "retained transcript\n");
	return path;
}

function age(paths: string[], milliseconds: number): void {
	const old = new Date(Date.now() - milliseconds);
	for (const path of paths) utimesSync(path, old, old);
}

describe("retention preserves uncertain recovery references", () => {
	it("keeps artifacts and the recovery manifest across read, parse, version, and identity failures", async (t) => {
		await fixture(async (configPath, cwd) => {
			const retained = await session(configPath, cwd, 2_147_483_647);
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-retained");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "owner.json"), JSON.stringify({ pid: 2_147_483_647, createdAt: 1 }));
			await writeFile(join(group, "changes.patch"), "retained edits\n");
			const path = getRecoveryManifestPath(configPath);
			const valid = JSON.stringify({
				version: 1,
				records: [{ durableId: "fixture-71", runId: 71, createdAt: Date.now(), integrated: false, worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch") }],
			});
			const originalRead = fsPromises.readFile;
			for (const failure of ["json", "version", "identity", "read"] as const) {
				const bytes = failure === "json" ? "{unfinished"
					: failure === "version" ? valid.replace('"version":1', '"version":0')
					: failure === "identity" ? valid.replace(/"durableId":"[^"]+",/u, "")
					: valid;
				await writeFile(path, bytes);
				if (failure === "read") {
					t.mock.method(fsPromises, "readFile", async (...args: any[]) => {
						if (String(args[0]) === path) throw Object.assign(new Error("Manifest is temporarily unreadable"), { code: "EACCES" });
						return (originalRead as any)(...args);
					});
					syncBuiltinESMExports();
				}
				try {
					assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true, budgetBytes: 0 })).skipped, true, failure);
					await runStartupCleanup({ configPath, threads: new Map() });
					assert.equal(await originalRead(path, "utf8"), bytes, "an unavailable manifest is never rewritten as empty");
					assert.equal(existsSync(join(retained, "2026_retained.jsonl")), true);
					assert.equal(await originalRead(join(group, "changes.patch"), "utf8"), "retained edits\n");
				} finally {
					t.mock.restoreAll();
					syncBuiltinESMExports();
				}
			}
		});
	});

	it("fails closed on a corrupt runId/createdAt record instead of dropping its protection", async () => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-retained");
			await mkdir(join(group, "worktree"), { recursive: true });
			// A dead owner makes the group reclaimable at once, so its survival below proves the record still protects it.
			await writeFile(join(group, "owner.json"), JSON.stringify({ pid: 2_147_483_647, createdAt: 1 }));
			await writeFile(join(group, "changes.patch"), "retained edits\n");
			const path = getRecoveryManifestPath(configPath);
			const records: unknown[] = [
				{ durableId: "fixture-71", runId: 0, createdAt: Date.now(), integrated: false, worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch") },
				{ durableId: "fixture-71", runId: "71", createdAt: Date.now(), integrated: false, worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch") },
				{ durableId: "fixture-71", runId: 71, createdAt: "yesterday", integrated: false, worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch") },
			];
			for (const record of records) {
				const bytes = JSON.stringify({ version: 1, records: [record] });
				await writeFile(path, bytes);
				assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true, budgetBytes: 0 })).skipped, true);
				// The automatic paths only skip; the message that names the manifest comes from the manifest read the startup announcement surfaces.
				await assert.rejects(readRecoveryRecords(configPath), (error: Error) => {
					assert.match(error.message, /runId and createdAt must be valid numbers/u);
					assert.ok(error.message.includes(path), "names the manifest the user must repair");
					return true;
				});
				await runStartupCleanup({ configPath, threads: new Map() });
				assert.equal(await readFile(path, "utf8"), bytes, "a corrupt record is never rewritten away");
				assert.equal(existsSync(join(group, "changes.patch")), true, "the record's artifacts stay protected");
			}
		});
	});

	it("keeps artifacts of a failed expired-group deletion protected within the same cleanup round", async (t) => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-expired");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "owner.json"), JSON.stringify({ pid: 2_147_483_647, createdAt: 1 }));
			await writeFile(join(group, "changes.patch"), "expired edits\n");
			await persistRecoveryRecords(configPath, [{
				durableId: "fixture-71", runId: 71, createdAt: Date.now() - RECOVERY_RECORD_MAX_AGE_MS - 60_000, integrated: false,
				worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch"),
			}]);
			const originalRm = fsPromises.rm;
			t.mock.method(fsPromises, "rm", async (...args: any[]) => {
				if (String(args[0]) === group) throw Object.assign(new Error("Directory is busy"), { code: "EBUSY" });
				return (originalRm as any)(...args);
			});
			syncBuiltinESMExports();
			try {
				assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true })).skipped, false);
				assert.equal(existsSync(join(group, "changes.patch")), true, "a failed deletion keeps its artifacts protected in the same round");
				assert.equal((await readRecoveryRecords(configPath)).length, 1, "the failed deletion stays in the manifest");
			} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		});
	});

	it("does not drop a valid reference when filesystem validation is temporarily denied", async (t) => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-retained");
			await mkdir(join(group, "worktree"), { recursive: true });
			const path = getRecoveryManifestPath(configPath);
			await persistRecoveryRecords(configPath, [{
				durableId: "fixture-71", runId: 71, createdAt: Date.now(), integrated: false, worktreePath: join(group, "worktree"),
			}]);
			const bytes = await readFile(path, "utf8");
			const originalStat = fsPromises.lstat;
			t.mock.method(fsPromises, "lstat", async (...args: any[]) => {
				if (String(args[0]) === group) throw Object.assign(new Error("Directory is temporarily unreadable"), { code: "EACCES" });
				return (originalStat as any)(...args);
			});
			syncBuiltinESMExports();
			try {
				await assert.rejects(readRecoveryRecords(configPath), /temporarily unreadable/u);
				assert.equal(await readFile(path, "utf8"), bytes);
				assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true })).skipped, true);
				assert.equal(existsSync(group), true);
			} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		});
	});
});

describe("retention and live ownership", () => {
	it("keeps another live process's session through age, budget and project cleanup", async () => {
		await fixture(async (configPath, cwd) => {
			const retained = await session(configPath, cwd, process.ppid);
			age([join(retained, "owner.json"), join(retained, "2026_retained.jsonl"), retained], 4 * 24 * 60 * 60_000);
			assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true, budgetBytes: 0 })).skipped, false);
			assert.equal(existsSync(retained), true);
		});
	});

	it("keeps a live owner's empty session while its first prompt is being prepared", async () => {
		await fixture(async (configPath, cwd) => {
			const retained = await session(configPath, cwd, process.pid);
			await rm(join(retained, "2026_retained.jsonl"));
			assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true })).skipped, false);
			assert.equal(existsSync(retained), true);
		});
	});

	it("prunes expired recovery records and their artifacts at startup", async () => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-expired");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "changes.patch"), "expired edits\n");
			await persistRecoveryRecords(configPath, [{
				durableId: "fixture-71", runId: 71, createdAt: Date.now() - RECOVERY_RECORD_MAX_AGE_MS - 60_000, integrated: false,
				worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch"),
			}]);
			await runStartupCleanup({ configPath, threads: new Map() });
			assert.deepEqual(await readRecoveryRecords(configPath), []);
			assert.equal(existsSync(group), false);
		});
	});

	it("fails closed on non-object recovery records and aborts startup cleanup without deleting anything", async () => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-protected");
			const staleTmp = join(getProjectRoot(configPath, cwd), "tmp", "prompt-999999-abc-worker.md");
			await mkdir(join(group, "worktree"), { recursive: true });
			await mkdir(join(getProjectRoot(configPath, cwd), "tmp"), { recursive: true });
			await writeFile(staleTmp, "stale");
			const path = getRecoveryManifestPath(configPath);
			await writeFile(path, JSON.stringify({ version: 1, records: [null] }), "utf8");
			await assert.rejects(readRecoveryRecords(configPath), /record must be an object/u);
			await runStartupCleanup({ configPath, threads: new Map() });
			assert.equal(existsSync(group), true, "protected worktree stays untouched");
			assert.equal(existsSync(staleTmp), true, "startup cleanup aborts before deleting temp files when manifest is unreadable");
		});
	});
});
