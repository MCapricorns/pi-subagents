import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, it, mock } from "node:test";
import { getProjectRoot, getSubagentsRoot } from "../src/execution/spawn.ts";
import { measureDurableUsage } from "../src/isolation/cleanup.ts";
import { withManifestMutation } from "../src/isolation/manifest-mutation.ts";
import {
	announceRecoveryRecords,
	getRecoveryManifestPath,
	persistRecoveryRecords,
	readRecoveryRecords,
	referencedRecoveryPaths,
	type RecoveryRecord,
} from "../src/isolation/recovery.ts";
import { runStartupCleanup } from "../src/isolation/startup.ts";
import { TEMP_OWNER_FILE_NAME } from "../src/isolation/temp-hygiene.ts";
import { PROJECT_ROOT_MAX_AGE_MS, pruneStaleProjectRoots } from "../src/lifecycle/durable.ts";

const execFileAsync = promisify(execFile);

async function createRepository(root: string): Promise<{ cwd: string; repository: string }> {
	const repository = join(root, "repository");
	const cwd = join(repository, "nested");
	await mkdir(cwd, { recursive: true });
	await writeFile(join(repository, "tracked.txt"), "tracked\n", "utf8");
	await execFileAsync("git", ["init"], { cwd: repository });
	await execFileAsync("git", ["config", "user.name", "Recovery Safety Test"], { cwd: repository });
	await execFileAsync("git", ["config", "user.email", "recovery-safety@example.invalid"], { cwd: repository });
	await execFileAsync("git", ["add", "."], { cwd: repository });
	await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repository });
	return { cwd, repository };
}

async function createManagedRecovery(
	configPath: string,
	cwd: string,
	runId = 81,
): Promise<{ group: string; record: RecoveryRecord }> {
	const group = join(getProjectRoot(configPath, cwd), "worktrees", `pi-subagent-worktree-${runId}`);
	const worktreePath = join(group, "worktree");
	const patchPath = join(group, "changes.patch");
	await mkdir(worktreePath, { recursive: true });
	await writeFile(patchPath, "retained patch\n", "utf8");
	return {
		group,
		record: {
			durableId: `fixture-${runId}`, runId,
			createdAt: Date.now(),
			integrated: false,
			worktreePath,
			patchPath,
			error: "retained for recovery",
		},
	};
}

async function withFixture(run: (root: string, configPath: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-recovery-safety-"));
	const configPath = join(root, "agent", "settings.json");
	try {
		await run(root, configPath);
	} finally {
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
}

describe("recovery manifest path validation and retention", () => {
	it("drops forged cleanup paths without deleting their external target", async () => {
		await withFixture(async (root, configPath) => {
			const externalGroup = join(root, "pi-subagent-worktree-forged");
			const externalWorktree = join(externalGroup, "worktree");
			const sentinel = join(externalWorktree, "sentinel.txt");
			await mkdir(externalWorktree, { recursive: true });
			await writeFile(sentinel, "keep\n", "utf8");
			const manifestPath = getRecoveryManifestPath(configPath);
			await mkdir(dirname(manifestPath), { recursive: true });
			await writeFile(manifestPath, `${JSON.stringify({
				version: 1,
				records: [{
					durableId: "fixture-91", runId: 91,
					createdAt: Date.now(),
					integrated: true,
					worktreePath: externalWorktree,
					patchPath: join(externalGroup, "changes.patch"),
				}],
			}, null, 2)}\n`, "utf8");

			await announceRecoveryRecords(configPath, { hasUI: true, cwd: process.cwd(), ui: { notify: () => undefined } });
			assert.equal(existsSync(sentinel), true);
			assert.deepEqual(await readRecoveryRecords(configPath), []);
		});
	});

	it("does not follow a recovery worktrees junction outside managed storage", async () => {
		await withFixture(async (root, configPath) => {
			const projectRoot = getProjectRoot(configPath, process.cwd());
			const externalWorktrees = join(root, "external-worktrees");
			const managedWorktrees = join(projectRoot, "worktrees");
			const externalGroup = join(externalWorktrees, "pi-subagent-worktree-junction");
			const group = join(managedWorktrees, "pi-subagent-worktree-junction");
			const worktreePath = join(group, "worktree");
			const sentinel = join(externalGroup, "worktree", "sentinel.txt");
			await mkdir(join(externalGroup, "worktree"), { recursive: true });
			await writeFile(sentinel, "keep\n", "utf8");
			await mkdir(projectRoot, { recursive: true });
			await symlink(externalWorktrees, managedWorktrees, process.platform === "win32" ? "junction" : "dir");
			const manifestPath = getRecoveryManifestPath(configPath);
			await writeFile(manifestPath, `${JSON.stringify({
				version: 1,
				records: [{
					durableId: "fixture-92", runId: 92,
					createdAt: Date.now(),
					integrated: true,
					worktreePath,
					patchPath: join(group, "changes.patch"),
				}],
			}, null, 2)}\n`, "utf8");

			await announceRecoveryRecords(configPath, { hasUI: true, cwd: process.cwd(), ui: { notify: () => undefined } });
			assert.equal(existsSync(sentinel), true);
			assert.equal(existsSync(join(projectRoot, "worktrees")), true);
			assert.deepEqual(await readRecoveryRecords(configPath), []);
		});
	});

	it("keeps recovery-owned worktree groups during the per-directory sweep", async () => {
		await withFixture(async (_root, configPath) => {
			const cwd = process.cwd();
			const { group, record } = await createManagedRecovery(configPath, cwd);
			await writeFile(join(group, TEMP_OWNER_FILE_NAME), `${JSON.stringify({ pid: 2147483647, createdAt: 1 })}\n`, "utf8");
			await persistRecoveryRecords(configPath, [record]);

			await runStartupCleanup({ configPath, threads: new Map(), swarmProjects: new Set() });
			assert.equal(existsSync(group), true);
			assert.equal(await readFile(join(group, "changes.patch"), "utf8"), "retained patch\n");
		});
	});

	it("keeps an otherwise stale project root while recovery still references it", async () => {
		await withFixture(async (_root, configPath) => {
			const cwd = process.cwd();
			const { group, record } = await createManagedRecovery(configPath, cwd);
			await persistRecoveryRecords(configPath, [record]);
			const future = Date.now() + PROJECT_ROOT_MAX_AGE_MS + 60_000;

			const removed = await pruneStaleProjectRoots(configPath, { now: future, referenced: await referencedRecoveryPaths(configPath, await readRecoveryRecords(configPath)) });
			assert.deepEqual(removed, []);
			assert.equal(existsSync(group), true);
		});
	});
});

describe("cross-project session isolation", () => {
	it("does not announce or clean another project's retained worktree", async () => {
		await withFixture(async (root, configPath) => {
			const projectA = await createRepository(join(root, "a"));
			const projectB = await createRepository(join(root, "b"));
			const { group, record } = await createManagedRecovery(configPath, projectA.cwd, 9);
			await persistRecoveryRecords(configPath, [record]);
			const notices: string[] = [];
			const notify = (message: string) => {
				notices.push(message);
			};

			await announceRecoveryRecords(configPath, { hasUI: true, cwd: projectB.cwd, ui: { notify } });
			assert.deepEqual(notices, []);
			assert.equal(existsSync(group), true);
			assert.equal(await readFile(join(group, "changes.patch"), "utf8"), "retained patch\n");
			assert.equal((await readRecoveryRecords(configPath)).length, 1);

			await announceRecoveryRecords(configPath, { hasUI: true, cwd: projectA.cwd, ui: { notify } });
			assert.equal(notices.length, 1);
			assert.match(notices[0]!, /recovery: previous worktree integration failed/);
			assert.match(notices[0]!, /git apply .*changes\.patch/);
			assert.doesNotMatch(notices[0]!, /for run #9/);
			assert.equal(existsSync(group), true);
		});
	});

	it("does not retry leftover cleanup for another project's integrated worktree", async () => {
		await withFixture(async (root, configPath) => {
			const projectA = await createRepository(join(root, "a"));
			const projectB = await createRepository(join(root, "b"));
			const { group, record } = await createManagedRecovery(configPath, projectA.cwd, 9);
			await persistRecoveryRecords(configPath, [{ ...record, integrated: true }]);

			await announceRecoveryRecords(configPath, {
				hasUI: true,
				cwd: projectB.cwd,
				ui: { notify: () => undefined },
			});
			assert.equal(existsSync(join(group, "worktree")), true);
			assert.equal((await readRecoveryRecords(configPath)).length, 1);
		});
	});
});

describe("recovery lock isolation", () => {
	it("never treats a held root manifest lock as a project during concurrent scans", async () => {
		await withFixture(async (_root, configPath) => {
			const path = getRecoveryManifestPath(configPath);
			const lockDir = `${path}.lock`;
			await withManifestMutation(path, async () => {
				assert.deepEqual(measureDurableUsage(getSubagentsRoot(configPath)).projects, []);
			});
			assert.equal(existsSync(lockDir), false, "successful mutation must release the root lock");
			await withManifestMutation(path, async () => undefined);
		});
	});
});

describe("recovery announcement mutation", () => {
	it("preserves a failure appended while announcement removes an older integrated artifact", async () => {
		await withFixture(async (_root, configPath) => {
			const cwd = process.cwd();
			const group = (id: number) => join(getProjectRoot(configPath, cwd), "worktrees", `pi-subagent-worktree-${id}`);
			const recovery = (id: number): RecoveryRecord => ({
				durableId: `fixture-${id}`, runId: id, createdAt: Date.now(), integrated: id === 1, worktreePath: join(group(id), "worktree"), error: `failure ${id}`,
			});
			await mkdir(recovery(1).worktreePath!, { recursive: true });
			await mkdir(recovery(2).worktreePath!, { recursive: true });
			await persistRecoveryRecords(configPath, [recovery(1)]);
			const originalRm = fsPromises.rm;
			let appended = false;
			const removal = mock.method(fsPromises, "rm", async (path: Parameters<typeof rm>[0], options: Parameters<typeof rm>[1]) => {
				if (path === group(1)) {
					await persistRecoveryRecords(configPath, [recovery(2)]);
					appended = true;
					assert.equal((await readRecoveryRecords(configPath)).length, 2);
				}
				return originalRm(path, options);
			});
			syncBuiltinESMExports();
			try {
				await announceRecoveryRecords(configPath, { cwd, hasUI: true, ui: { notify: () => undefined } });
				assert.equal(appended, true);
				assert.equal(existsSync(group(1)), false);
				assert.equal(existsSync(group(2)), true);
				assert.deepEqual((await readRecoveryRecords(configPath)).map((record) => record.runId), [2]);
			} finally {
				removal.mock.restore();
				syncBuiltinESMExports();
			}
		});
	});

	it("reads only the current recovery manifest path", async () => {
		await withFixture(async (root, configPath) => {
			const currentGroup = join(getProjectRoot(configPath, process.cwd()), "worktrees", "pi-subagent-worktree-2");
			const current: RecoveryRecord = {
				durableId: "fixture-2", runId: 2, createdAt: 2_000, integrated: false, worktreePath: join(currentGroup, "worktree"), error: "current",
			};
			await persistRecoveryRecords(configPath, [current]);
			const legacyPath = join(root, "agent", "pi-subagents-recovery.json");
			await mkdir(join(root, "agent"), { recursive: true });
			await writeFile(legacyPath, JSON.stringify({ version: 1, records: [{ ...current, runId: 1, error: "legacy" }] }), "utf8");
			assert.equal(existsSync(legacyPath), true);
			assert.deepEqual(await readRecoveryRecords(configPath), [current]);
		});
	});
});
