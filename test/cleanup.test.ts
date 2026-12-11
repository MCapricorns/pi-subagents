import assert from "node:assert/strict";
import fs, { existsSync, rmSync, utimesSync } from "node:fs";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { acquireDirectoryOccupancyLock, createOwnedTempDir, currentBootId, getLegacySubagentsRoot, getProjectRoot, getSubagentsRoot, isPathInside, managedRecoveryGroup, sweepProjectDurableDirs, sweepProjectTempDirs, withFileLock, writeResultArtifact } from "../src/storage/fs.ts";
import { announceRecoveryRecords, cleanupLegacySubagentsRoot, formatBytes, getRecoveryManifestPath, measureDurableUsage, measureStorageUsage, noteAutomaticCleanupRun, persistRecoveryRecords, PROJECT_ROOT_MAX_AGE_MS, pruneRecoveryRecords, readRecoveryRecords, RECOVERY_RECORD_MAX_AGE_MS, runAutomaticCleanup, runStartupCleanup, runStorageCleanup } from "../src/storage/cleanup.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { emptyUsage, type SingleResult } from "../src/core/monitor.ts";
import { RunControl } from "../src/agents/runner.ts";
import { createRuntime, formatRuntimeCompletionBlock, type SubagentThread } from "../src/agents/runtime.ts";
import { markSessionSettled } from "../src/agents/dispatcher.ts";
import { dirname } from "node:path";

async function fixture(run: (configPath: string, cwd: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-cleanup-"));
	const configPath = join(root, "agent", "pi-subagents.json");
	try {
		const cwd = join(root, "project");
		await mkdir(cwd, { recursive: true });
		await run(configPath, cwd);
	} finally {
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
}

describe("storage cleanup", () => {
	it("reports per-project usage and reclaims dead, unclaimed artifacts", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			const session = join(projectRoot, "sessions", "pi-subagent-session-dead");
			const worktree = join(projectRoot, "worktrees", "pi-subagent-worktree-dead");
			await mkdir(session, { recursive: true });
			await mkdir(worktree, { recursive: true });
			// A dead owner: nothing this process can be running.
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await writeFile(join(worktree, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await writeFile(join(session, "transcript.jsonl"), "x".repeat(4_096));
			await writeFile(join(worktree, "changes.patch"), "y".repeat(2_048));
			await mkdir(join(projectRoot, "results"), { recursive: true });
			await writeFile(join(projectRoot, "results", "2100000000000-abcdef-old.md"), "z".repeat(1_024));

			const usage = measureDurableUsage(getSubagentsRoot(configPath));
			assert.equal(usage.projects.length, 1);
			assert.ok(usage.projects[0]!.bytes >= 6_000);
			assert.equal(usage.projects[0]!.sessions, 1);
			assert.equal(usage.projects[0]!.worktrees, 1);

			const result = await runStorageCleanup(configPath, { now: Date.now() + 30 * 24 * 60 * 60 * 1_000 });
			assert.equal(existsSync(session), false);
			assert.equal(existsSync(worktree), false);
			assert.ok(result.freedBytes > 0);
			assert.ok(formatBytes(result.freedBytes).length > 0);
		});
	});

	it("deletes a leftover run-recovery manifest and reclaims what it referenced", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			const session = join(projectRoot, "sessions", "pi-subagent-session-legacy");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			const sessionId = "legacy-session";
			const transcript = join(session, `2026-01-01T00-00-00.000Z_${sessionId}.jsonl`);
			await writeFile(transcript, "{}\n");
			const manifest = join(projectRoot, "pi-subagents-threads.json");
			await writeFile(manifest, JSON.stringify({
				version: 1,
				records: [{ durableId: "fixture-11", runId: 11, sessionId, sessionDir: session }],
			}));
			const lock = `${manifest}.lock`;
			await mkdir(lock, { recursive: true });
			// A lock left behind by a window that is gone is stale; it protects nothing.
			const stale = new Date(Date.now() - 5 * 60 * 1_000);
			utimesSync(lock, stale, stale);

			const result = await runStorageCleanup(configPath);
			assert.equal(existsSync(manifest), false);
			assert.equal(existsSync(lock), false);
			assert.equal(existsSync(transcript), false);
			assert.ok(result.freedBytes > 0);
		});
	});

	it("keeps a leftover run-recovery manifest while another window holds its lock", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			await mkdir(projectRoot, { recursive: true });
			const manifest = join(projectRoot, "pi-subagents-threads.json");
			await writeFile(manifest, JSON.stringify({ version: 1, records: [] }));
			const lock = `${manifest}.lock`;
			await mkdir(lock, { recursive: true });
			await writeFile(join(lock, `${process.pid}-${currentBootId()}-11111111-1111-1111-1111-111111111111`), "");

			await runStorageCleanup(configPath);
			assert.equal(existsSync(manifest), true, "a live lock owner may still be checkpointing");
			assert.equal(existsSync(lock), true);

			// A dead owner cannot write anything, so the next pass removes both.
			await rm(lock, { recursive: true, force: true });
			await mkdir(lock, { recursive: true });
			await writeFile(join(lock, `999999-${currentBootId()}-22222222-2222-2222-2222-222222222222`), "");
			await runStorageCleanup(configPath);
			assert.equal(existsSync(manifest), false);
			assert.equal(existsSync(lock), false);
		});
	});

	it("keeps a new empty session while its owner marker is being written", async () => {
		await fixture(async (configPath, cwd) => {
			const sessionsRoot = join(getProjectRoot(configPath, cwd), "sessions");
			await mkdir(sessionsRoot, { recursive: true });
			const fresh = await mkdtemp(join(sessionsRoot, "pi-subagent-session-"));
			const stale = await mkdtemp(join(sessionsRoot, "pi-subagent-session-"));
			const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000);
			utimesSync(stale, old, old);

			await runStorageCleanup(configPath);

			assert.equal(existsSync(fresh), true);
			assert.equal(existsSync(stale), false);
		});
	});

	it("keeps artifacts outside the managed tree when a storage directory is linked", async () => {
		await fixture(async (configPath, cwd) => {
			const root = getProjectRoot(configPath, cwd);
			const sessions = join(cwd, "sessions");
			const session = join(sessions, "pi-subagent-session-external");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: 2_147_483_647, createdAt: 0 }));
			const transcript = join(session, "transcript.jsonl");
			await writeFile(transcript, "external transcript");
			await mkdir(root, { recursive: true });
			await symlink(sessions, join(root, "sessions"), "junction");
			const now = Date.now() + 3_600_000;
			await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true, now, budgetBytes: 0 });
			await runStorageCleanup(configPath, { now });
			assert.equal(existsSync(transcript), true);
		});
	});

	it("reclaims expired settled sessions of the current process when given runtime", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			const session = join(projectRoot, "sessions", "pi-subagent-session-current-expired");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: 1 }));
			await writeFile(join(session, "transcript.jsonl"), "x".repeat(2_048));
			const old = new Date(Date.now() - 45 * 60_000);
			for (const path of [join(session, "owner.json"), join(session, "transcript.jsonl"), session]) utimesSync(path, old, old);

			const result = await runStorageCleanup(configPath, { runtime: { threads: new Map() } });
			assert.equal(existsSync(session), false);
			assert.equal(existsSync(projectRoot), false, "empty project root is removed after its last container empties");
			assert.ok(result.freedBytes >= 2_048);
		});
	});
});
describe("automatic cleanup", () => {
	function thread(id: number, state: SubagentThread["state"], sessionDir: string): SubagentThread {
		return {
			id, durableId: `fixture-${id}`, agentName: "researcher", task: "research",
			cwd: process.cwd(), executionCwd: process.cwd(), isolation: "shared",
			state, control: new RunControl("research"),
			generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			sessionDir, sessionId: "session-" + id,
			finalizeIsolation: async () => undefined,
		};
	}

	it("reclaims old settled sessions but keeps live work", async () => {
		await fixture(async (configPath, cwd) => {
			const root = join(getProjectRoot(configPath, cwd), "sessions");
			const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
			const settled = join(root, "pi-subagent-session-settled");
			const queued = join(root, "pi-subagent-session-queued");
			const live = join(root, "pi-subagent-session-live");
			for (const dir of [settled, queued, live]) {
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: 1 }));
				await writeFile(join(dir, "transcript.jsonl"), "x".repeat(2_048));
				utimesSync(join(dir, "owner.json"), old, old);
				utimesSync(join(dir, "transcript.jsonl"), old, old);
				utimesSync(dir, old, old);
			}
			const runtime = {
				configPath,
				threads: new Map<number, SubagentThread>([
					[1, thread(1, "queued", queued)],
					[2, thread(2, "running", live)],
				]),
			};
			noteAutomaticCleanupRun(0);
			const result = await runAutomaticCleanup(runtime, { force: true });
			assert.equal(result.skipped, false);
			assert.ok(result.freedBytes > 0, "the settled session is reclaimed");
			assert.equal(existsSync(settled), false);
			assert.equal(existsSync(queued), true);
			assert.equal(existsSync(live), true);
		});
	});

	it("keeps a long run's freshly appended transcript for the full follow-up window", async () => {
		await fixture(async (configPath, cwd) => {
			const session = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-long-run");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: 1 }));
			const transcript = join(session, "transcript.jsonl");
			await writeFile(transcript, "initial\n");
			const old = new Date(Date.now() - 40 * 60_000);
			for (const path of [join(session, "owner.json"), transcript, session]) utimesSync(path, old, old);
			await appendFile(transcript, "finished\n");
			const now = Date.now();
			const runtime = { configPath, threads: new Map<number, SubagentThread>() };
			await runAutomaticCleanup(runtime, { force: true, now });
			assert.equal(existsSync(transcript), true);
			await runAutomaticCleanup(runtime, { force: true, now: now + 31 * 60_000 });
			assert.equal(existsSync(session), false);
		});
	});

	it("starts session retention at settlement even when the transcript is old", async () => {
		await fixture(async (configPath, cwd) => {
			const session = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-slow-finalization");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: 1 }));
			await writeFile(join(session, "transcript.jsonl"), "finished before slow Git integration\n");
			const old = new Date(Date.now() - 40 * 60_000);
			for (const path of [join(session, "owner.json"), join(session, "transcript.jsonl"), session]) utimesSync(path, old, old);
			const runtime = createRuntime({ getActiveTools: () => [], getAllTools: () => [], on: () => undefined } as unknown as ExtensionAPI, configPath);
			const settled = thread(1, "completed", session);
			settled.cwd = settled.executionCwd = cwd;
			runtime.threads.set(1, settled);
			markSessionSettled(settled);
			const now = Date.now();
			await runAutomaticCleanup(runtime, { force: true, now: now + 60_000 });
			assert.equal(existsSync(session), true);
			await runAutomaticCleanup(runtime, { force: true, now: now + 31 * 60_000 });
			assert.equal(existsSync(session), false);
			await runtime.shutdown();
		});
	});

	it("uses recent transcript activity for the budget's minimum retention floor", async () => {
		await fixture(async (configPath, cwd) => {
			const session = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-budget");
			await mkdir(session, { recursive: true });
			await writeFile(join(session, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: 1 }));
			await writeFile(join(session, "transcript.jsonl"), "recent transcript\n");
			const old = new Date(Date.now() - 40 * 60_000);
			utimesSync(session, old, old);
			const runtime = { configPath, threads: new Map<number, SubagentThread>() };
			const now = Date.now();
			await runAutomaticCleanup(runtime, { force: true, budgetBytes: 0, now: now + 4 * 60_000 });
			assert.equal(existsSync(session), true);
			await runAutomaticCleanup(runtime, { force: true, budgetBytes: 0, now: now + 6 * 60_000 });
			assert.equal(existsSync(session), false);
		});
	});

	it("paces settlement-triggered passes instead of sweeping on every run", async () => {
		await fixture(async (configPath) => {
			const runtime = { configPath, threads: new Map<number, SubagentThread>() };
			noteAutomaticCleanupRun(0);
			assert.equal((await runAutomaticCleanup(runtime)).skipped, false);
			assert.equal((await runAutomaticCleanup(runtime)).skipped, true);
		});
	});

	it("stores runtime state under the system temp directory and drains legacy agent-dir leftovers safely", async () => {
		await fixture(async (configPath) => {
			const activeRoot = getSubagentsRoot(configPath);
			const legacyRoot = getLegacySubagentsRoot(configPath);
			assert.equal(isPathInside(tmpdir(), activeRoot), true, "active storage root lives inside os.tmpdir()");
			assert.equal(dirname(activeRoot), resolve(tmpdir()), "active storage root is a direct child of os.tmpdir()");
			assert.equal(isPathInside(dirname(configPath), activeRoot), false, "active storage root stays outside ~/.pi/agent");

			const staleLegacyProject = join(legacyRoot, "oldproj-0123456789ab");
			await mkdir(join(staleLegacyProject, "results"), { recursive: true });
			await mkdir(join(staleLegacyProject, "sessions"), { recursive: true });
			await mkdir(join(staleLegacyProject, "tmp"), { recursive: true });
			const oldFile = join(staleLegacyProject, "results", "pi-subagent-1700000000000-abcdef012345-worker.md");
			await writeFile(oldFile, "stale result\n".repeat(100));
			const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1_000);
			utimesSync(oldFile, oldDate, oldDate);

			assert.ok(measureStorageUsage(configPath).totalBytes > 0);
			const freed = cleanupLegacySubagentsRoot(configPath);
			assert.ok(freed > 0);
			assert.equal(existsSync(legacyRoot), false, "drained legacy root is removed completely");

			// A leftover run-recovery manifest protects nothing now: it is deleted and
			// the project's expired results are reclaimed.
			const legacyProject = join(legacyRoot, "legacy-0123456789ab");
			await mkdir(join(legacyProject, "sessions", "pi-subagent-session-legacy"), { recursive: true });
			await mkdir(join(legacyProject, "results"), { recursive: true });
			const legacyResult = join(legacyProject, "results", "pi-subagent-1700000000000-abcdef012345-worker.md");
			await writeFile(legacyResult, "legacy result\n");
			utimesSync(legacyResult, oldDate, oldDate);
			const legacyManifest = join(legacyProject, "pi-subagents-threads.json");
			await writeFile(legacyManifest, JSON.stringify({ version: 1, records: [] }));
			const legacyLock = `${legacyManifest}.lock`;
			await mkdir(legacyLock, { recursive: true });
			const staleLock = new Date(Date.now() - 5 * 60 * 1_000);
			utimesSync(legacyLock, staleLock, staleLock);
			assert.ok(cleanupLegacySubagentsRoot(configPath) > 0);
			assert.equal(existsSync(legacyManifest), false);
			assert.equal(existsSync(`${legacyManifest}.lock`), false);
			assert.equal(existsSync(legacyResult), false);
		});
	});

	it("cleans settled result files and empty directories on session shutdown", async () => {
		await fixture(async (configPath, cwd) => {
			const runtime = createRuntime({ getActiveTools: () => [], getAllTools: () => [], on: () => undefined } as unknown as ExtensionAPI, configPath);
			const result: SingleResult = {
				agent: "researcher",
				task: "long answer",
				exitCode: 0,
				messages: [{ role: "assistant", content: [{ type: "text", text: "line\n".repeat(60) }], stopReason: "stop" } as never],
				stderr: "",
				usage: emptyUsage(),
				projectCwd: cwd,
			};
			formatRuntimeCompletionBlock(runtime, result, cwd);
			assert.ok(result.resultFile && existsSync(result.resultFile));
			assert.equal(runtime.resultFiles.size, 1);

			await runtime.shutdown();
			assert.equal(existsSync(result.resultFile), false, "settled result artifact is deleted on shutdown");
			assert.equal(existsSync(getProjectRoot(configPath, cwd)), false, "empty project root is pruned on shutdown");
			assert.equal(existsSync(getSubagentsRoot(configPath)), false, "empty temp root is pruned on shutdown");
		});
	});

	it("prunes stale project roots even after sweeping expired files refreshes container mtime, and enforces total budget", async () => {
		await fixture(async (configPath, cwd) => {
			const projectA = join(dirname(cwd), "project-a");
			const projectB = join(dirname(cwd), "project-b");
			await mkdir(projectA, { recursive: true });
			await mkdir(projectB, { recursive: true });
			const rootA = getProjectRoot(configPath, projectA);
			const rootB = getProjectRoot(configPath, projectB);

			// Project A has one expired result artifact; sweeping it updates results/ mtime to now.
			const oldArtifact = writeResultArtifact("expired\n", "worker", join(rootA, "results"));
			const oldDate = new Date(Date.now() - PROJECT_ROOT_MAX_AGE_MS - 60_000);
			utimesSync(oldArtifact, oldDate, oldDate);

			// Project B has two settled sessions past the 5-minute floor.
			const olderSession = join(rootB, "sessions", "pi-subagent-session-older");
			const newerSession = join(rootB, "sessions", "pi-subagent-session-newer");
			await mkdir(olderSession, { recursive: true });
			await mkdir(newerSession, { recursive: true });
			await writeFile(join(olderSession, "transcript.jsonl"), "a".repeat(4_096));
			await writeFile(join(newerSession, "transcript.jsonl"), "b".repeat(4_096));
			const tenMinAgo = new Date(Date.now() - 10 * 60_000);
			const eightMinAgo = new Date(Date.now() - 8 * 60_000);
			for (const p of [join(olderSession, "transcript.jsonl"), olderSession]) utimesSync(p, tenMinAgo, tenMinAgo);
			for (const p of [join(newerSession, "transcript.jsonl"), newerSession]) utimesSync(p, eightMinAgo, eightMinAgo);

			const runtime = { configPath, threads: new Map<number, SubagentThread>() };
			const result = await runAutomaticCleanup(runtime, { force: true, totalBudgetBytes: 5_000 });
			assert.equal(result.skipped, false);
			assert.equal(existsSync(rootA), false, "swept stale project root is removed immediately despite refreshed container mtime");
			assert.equal(existsSync(olderSession), false, "oldest settled session is evicted to satisfy total budget");
			assert.equal(existsSync(newerSession), true, "newer session within total budget survives");
		});
	});

	it("expires abandoned recovery records after RECOVERY_RECORD_MAX_AGE_MS and immediately reclaims settled sessions on manual cleanup", async () => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-expired");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "changes.patch"), "diff\n");
			const createdAt = Date.now() - RECOVERY_RECORD_MAX_AGE_MS - 60_000;
			await persistRecoveryRecords(configPath, [{
				durableId: "expired-recovery-1",
				runId: 1,
				createdAt,
				integrated: false,
				worktreePath: join(group, "worktree"),
				patchPath: join(group, "changes.patch"),
				error: "conflict",
			}]);
			await pruneRecoveryRecords(configPath);
			assert.deepEqual(await readRecoveryRecords(configPath), []);
			assert.equal(existsSync(group), false, "expired recovery worktree group is removed");

			// Explicit /subagents-cleanup reclaims a freshly settled thread's session immediately,
			// while keeping a running thread's session intact.
			const settledSession = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-just-settled");
			const runningSession = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-running");
			await mkdir(settledSession, { recursive: true });
			await mkdir(runningSession, { recursive: true });
			await writeFile(join(settledSession, "transcript.jsonl"), "s".repeat(1_024));
			await writeFile(join(runningSession, "transcript.jsonl"), "r".repeat(1_024));
			const result = await runStorageCleanup(configPath, {
				runtime: {
					threads: new Map<number, SubagentThread>([
						[1, thread(1, "completed", settledSession)],
						[2, thread(2, "running", runningSession)],
					]),
				},
			});
			assert.equal(existsSync(settledSession), false, "explicit cleanup reclaims freshly settled session");
			assert.equal(existsSync(runningSession), true, "running session stays protected");
			assert.ok(result.freedBytes >= 1_024);
		});
	});

	it("protects an active run's worktree group even when its lock is gone", async () => {
		await fixture(async (configPath, cwd) => {
			const group = join(getProjectRoot(configPath, cwd), "worktrees", "pi-subagent-worktree-active");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			const active = { ...thread(1, "running", join(cwd, "no-session")), worktree: { tempDir: group } } as unknown as SubagentThread;
			await runStorageCleanup(configPath, { runtime: { threads: new Map([[1, active]]) } });
			assert.equal(existsSync(group), true, "an active thread's worktree temp dir is protected");
			await runStorageCleanup(configPath, { runtime: { threads: new Map() } });
			assert.equal(existsSync(group), false, "once no run claims it, the dead-owner group is reclaimed");
		});
	});

	it("keeps, protects, and announces recovery records across alternate spellings of the temp root while rejecting symlinked record roots", async () => {
		const base = await mkdtemp(join(tmpdir(), "pi-subagents-alias-")), real = join(base, "real"), alias = join(base, "alias"), evilLink = join(base, "evil-root");
		const configPath = join(base, "agent", "pi-subagents.json"), cwd = join(base, "project");
		const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
		const useTmp = (dir: string) => { process.env.TEMP = process.env.TMP = process.env.TMPDIR = dir; };
		try {
			await mkdir(real, { recursive: true }); await mkdir(cwd, { recursive: true });
			await symlink(real, alias, "junction");
			useTmp(real);
			const realRoot = getSubagentsRoot(configPath), projDir = getProjectRoot(configPath, cwd), group = join(projDir, "worktrees", "pi-subagent-worktree-alias");
			await mkdir(join(group, "worktree"), { recursive: true });
			await writeFile(join(group, "changes.patch"), "diff\n");
			// Mark dead owner so only the recovery manifest can protect the group during cleanup.
			await writeFile(join(group, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await persistRecoveryRecords(configPath, [{ durableId: "alias-1", runId: 1, createdAt: Date.now(), integrated: false, worktreePath: join(group, "worktree"), patchPath: join(group, "changes.patch") }]);
			// Same directory, different spelling (like a Windows 8.3 short name vs its long name).
			useTmp(alias);
			assert.notEqual(getSubagentsRoot(configPath), realRoot);
			assert.equal((await readRecoveryRecords(configPath)).length, 1, "the record survives a read through the alternate spelling");
			await runStorageCleanup(configPath);
			assert.equal(existsSync(join(group, "changes.patch")), true, "cleanup preserves the dead-owner retained worktree under the alternate root spelling");
			const notices: string[] = [];
			await announceRecoveryRecords(configPath, { cwd, ui: { notify: (m) => { notices.push(m); } } });
			assert.equal(notices.length, 1, "startup recovery announcement still matches the project under the alternate spelling");
			// A symlinked record root pointing directly at the trusted storage root must be rejected.
			await symlink(realRoot, evilLink, "junction");
			const forgedProj = join(evilLink, projDir.split(/[\\/]/u).at(-1)!);
			const forged = await managedRecoveryGroup(configPath, { worktreePath: join(forgedProj, "worktrees", "pi-subagent-worktree-alias", "worktree") });
			assert.equal(forged, undefined, "a symlinked dirname(proj) pointing at root is rejected");
			useTmp(real);
			assert.equal((await readRecoveryRecords(configPath)).length, 1, "and the legitimate record was not dropped from the manifest");
		} finally {
			for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
			await rm(base, { recursive: true, force: true });
		}
	});

	it("fails closed on symlinked storage roots and unreadable recovery manifests without deleting artifacts", async () => {
		await fixture(async (configPath, cwd) => {
			// 1. Symlinked storage root must never be traversed or deleted.
			const externalTarget = join(dirname(cwd), "external-target");
			const externalProject = join(externalTarget, "victim-0123456789ab");
			await mkdir(join(externalProject, "sessions", "pi-subagent-session-victim"), { recursive: true });
			const victimFile = join(externalProject, "sessions", "pi-subagent-session-victim", "transcript.jsonl");
			await writeFile(victimFile, "do not touch\n");
			const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1_000);
			utimesSync(victimFile, oldDate, oldDate);
			await symlink(externalTarget, getSubagentsRoot(configPath), "junction");

			await assert.rejects(runStorageCleanup(configPath), /untrusted subagents storage root/iu);
			assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true })).skipped, true);
			assert.equal(existsSync(victimFile), true, "symlink target contents must remain untouched");
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });

			// 2. Corrupt recovery manifest must abort before deleting expired artifacts.
			const expiredSession = join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-expired");
			await mkdir(expiredSession, { recursive: true });
			await writeFile(join(expiredSession, "2026_expired.jsonl"), "expired transcript\n");
			await writeFile(getRecoveryManifestPath(configPath), "{corrupt");

			await assert.rejects(runStorageCleanup(configPath));
			assert.equal((await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true })).skipped, true);
			assert.equal(existsSync(expiredSession), true, "expired session stays untouched when recovery manifest is corrupt");
		});
	});

	it("removes only the flat per-project sessions this runtime retained on shutdown", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			const sessionsDir = join(projectRoot, "sessions");
			await mkdir(sessionsDir, { recursive: true });
			const runningFile = join(sessionsDir, "2026-01-01T00-00-00.000Z_flat-running.jsonl");
			const settledFile = join(sessionsDir, "2026-01-01T00-00-00.000Z_flat-settled.jsonl");
			const siblingFile = join(sessionsDir, "2026-01-01T00-00-00.000Z_flat-sibling.jsonl");
			await writeFile(runningFile, "running\n".repeat(100));
			await writeFile(settledFile, "settled\n".repeat(100));
			await writeFile(siblingFile, "sibling\n".repeat(100));
			const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1_000);
			utimesSync(runningFile, oldDate, oldDate);
			utimesSync(settledFile, oldDate, oldDate);

			const usage = measureDurableUsage(getSubagentsRoot(configPath));
			assert.equal(usage.projects.length, 1);
			assert.equal(usage.projects[0]!.sessions, 3);

			const pi = {
				on: () => undefined,
				getActiveTools: () => [],
				getAllTools: () => [],
				sendMessage: () => undefined,
			} as unknown as ExtensionAPI;
			const runtime = createRuntime(pi, configPath);
			runtime.threads.set(1, {
				id: 1, durableId: "flat-running-1", agentName: "researcher", task: "running flat",
				cwd, executionCwd: cwd, isolation: "shared", state: "running",
				control: new RunControl("running flat"), generationCompletion: Promise.resolve(),
				lifecycleVersion: 0, elapsedMs: 1, sessionDir: sessionsDir, sessionId: "flat-running",
				finalizeIsolation: async () => undefined,
			});
			runtime.threads.set(2, {
				id: 2, durableId: "flat-done-2", agentName: "researcher", task: "done flat",
				cwd, executionCwd: cwd, isolation: "shared", state: "completed",
				control: new RunControl("done flat"), generationCompletion: Promise.resolve(),
				lifecycleVersion: 0, elapsedMs: 1, sessionDir: sessionsDir, sessionId: "flat-settled",
				finalizeIsolation: async () => undefined,
			});
			runtime.retainSession({ sessionDir: sessionsDir, sessionId: "flat-running" });
			runtime.retainSession({ sessionDir: sessionsDir, sessionId: "flat-settled" });

			await runtime.shutdown();
			assert.equal(existsSync(runningFile), false, "an interrupted flat session is removed on shutdown");
			assert.equal(existsSync(settledFile), false, "a completed flat session is removed on shutdown");
			assert.equal(existsSync(siblingFile), true, "a session this runtime never retained survives");
			assert.equal(existsSync(sessionsDir), true);

			// Re-create the settled flat session and confirm automatic cleanup reclaims it once expired.
			await writeFile(settledFile, "settled\n".repeat(100));
			utimesSync(settledFile, oldDate, oldDate);
			noteAutomaticCleanupRun(0);
			const auto = await runAutomaticCleanup({ configPath, threads: new Map() }, { force: true });
			assert.equal(auto.skipped, false);
			assert.equal(existsSync(siblingFile), true, "a recent flat session stays protected");
			assert.equal(existsSync(settledFile), false, "unclaimed expired flat session is reclaimed");
		});
	});

	it("holds an occupancy lock on active temp folders and sweeps dead-PID flat tmp/lock files", async () => {
		await fixture(async (configPath, cwd) => {
			const projectRoot = getProjectRoot(configPath, cwd);
			const sessionsDir = join(projectRoot, "sessions");
			const tmpDir = join(projectRoot, "tmp");
			const lock = acquireDirectoryOccupancyLock(sessionsDir, `.active-${process.pid}-run-1.lock`);
			try {
				assert.equal(existsSync(lock.lockPath), true);
				if (process.platform === "win32") {
					assert.throws(() => rmSync(getSubagentsRoot(configPath), { recursive: true, force: true }));
					assert.equal(existsSync(sessionsDir), true, "locked active directory cannot be deleted on Windows");
				}
			} finally {
				lock.release();
			}
			assert.equal(existsSync(lock.lockPath), false, "release removes its active lock file");

			await mkdir(tmpDir, { recursive: true });
			const deadPrompt = join(tmpDir, "prompt-999999-abc123-worker.md");
			const deadLock = join(sessionsDir, ".active-999999-run-9.lock");
			const livePrompt = join(tmpDir, `prompt-${process.pid}-abc123-worker.md`);
			await writeFile(deadPrompt, "stale prompt");
			await writeFile(deadLock, "");
			await writeFile(livePrompt, "live prompt");

			sweepProjectTempDirs(getSubagentsRoot(configPath));
			assert.equal(existsSync(deadPrompt), false);
			assert.equal(existsSync(deadLock), false);
			assert.equal(existsSync(livePrompt), true);
		});
	});

	it("reclaims an unmarked orphan directory only once the directory and its files all look idle", async () => {
		await fixture(async (configPath, cwd) => {
			const sessionsDir = join(getProjectRoot(configPath, cwd), "sessions");
			const idle = join(sessionsDir, "pi-subagent-session-idle"), appended = join(sessionsDir, "pi-subagent-session-appended");
			await mkdir(idle, { recursive: true }); await mkdir(appended, { recursive: true });
			await writeFile(join(idle, "transcript.jsonl"), "old");
			await writeFile(join(appended, "transcript.jsonl"), "appended a moment ago");
			const now = Date.now(), stale = new Date(now - 2 * 60 * 60 * 1_000);
			// Both directories look two hours old; only `appended`'s transcript was written just now.
			utimesSync(idle, stale, stale); utimesSync(join(idle, "transcript.jsonl"), stale, stale); utimesSync(appended, stale, stale);

			sweepProjectDurableDirs(getSubagentsRoot(configPath), { now });
			assert.equal(existsSync(idle), false, "an unmarked directory with nothing recent inside is reclaimed");
			assert.equal(existsSync(join(appended, "transcript.jsonl")), true, "an unmarked directory whose file was just appended stays");

			utimesSync(join(appended, "transcript.jsonl"), stale, stale);
			sweepProjectDurableDirs(getSubagentsRoot(configPath), { now });
			assert.equal(existsSync(appended), false, "once its transcript is old too, the directory goes");
		});
	});

	it("never reclaims an unmarked orphan directory whose mtimes cannot be read", async (t) => {
		await fixture(async (configPath, cwd) => {
			const sessionsDir = join(getProjectRoot(configPath, cwd), "sessions");
			const unreadable = join(sessionsDir, "pi-subagent-session-unreadable");
			await mkdir(unreadable, { recursive: true });
			await writeFile(join(unreadable, "transcript.jsonl"), "old");
			const now = Date.now(), stale = new Date(now - 2 * 60 * 60 * 1_000);
			utimesSync(unreadable, stale, stale); utimesSync(join(unreadable, "transcript.jsonl"), stale, stale);
			const originalStatSync = fs.statSync;
			t.mock.method(fs, "statSync", (...args: any[]) => {
				if (String(args[0]) === unreadable) throw Object.assign(new Error("denied"), { code: "EACCES" });
				return (originalStatSync as any)(...args);
			});
			syncBuiltinESMExports();
			try {
				sweepProjectDurableDirs(getSubagentsRoot(configPath), { now });
				assert.equal(existsSync(join(unreadable, "transcript.jsonl")), true, "a stat failure never counts as idle");
			} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		});
	});

	it("never hands out an owned temp dir whose owner marker could not be written", async (t) => {
		await fixture(async (configPath, cwd) => {
			const parent = join(getProjectRoot(configPath, cwd), "sessions"), originalWrite = fs.writeFileSync;
			t.mock.method(fs, "writeFileSync", (...args: any[]) => {
				if (String(args[0]).endsWith("owner.json")) throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
				return (originalWrite as any)(...args);
			});
			syncBuiltinESMExports();
			try { await assert.rejects(createOwnedTempDir(parent, "pi-subagent-session-"), /No space left on device/u); }
			finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
			assert.deepEqual(fs.readdirSync(parent), [], "the unmarked directory is removed again");
		});
	});

	it("removes its lock file when the first write into it fails, so later acquirers do not wait out the stale timeout", async (t) => {
		await fixture(async (configPath, cwd) => {
			const lockPath = join(getProjectRoot(configPath, cwd), "board.lock");
			await mkdir(getProjectRoot(configPath, cwd), { recursive: true });
			const originalOpen = fsPromises.open;
			t.mock.method(fsPromises, "open", async (...args: any[]) => {
				const handle = await (originalOpen as any)(...args);
				// The file is created for real; only writing the owner line fails, as it would on a full disk.
				if (String(args[0]) !== lockPath) return handle;
				return { writeFile: async () => { throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" }); }, close: () => handle.close() };
			});
			syncBuiltinESMExports();
			let guarded = false;
			try {
				await assert.rejects(withFileLock(lockPath, async () => { guarded = true; }), /No space left on device/u);
				assert.equal(guarded, false, "the guarded section never runs");
				assert.equal(existsSync(lockPath), false, "the half-written lock file is removed again");
			} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
			assert.equal(await withFileLock(lockPath, async () => "ran"), "ran", "the next acquirer takes the lock without waiting for a stale timeout");
		});
	});

	it("protects current-session resultFiles across automatic sweeps, 100-file pruning, and manual cleanup of active runs", async () => {
		await fixture(async (configPath, cwd) => {
			const runtime = createRuntime({ getActiveTools: () => [], getAllTools: () => [], on: () => undefined } as unknown as ExtensionAPI, configPath);
			const resultsRoot = join(getProjectRoot(configPath, cwd), "results");
			const protectedResult = writeResultArtifact("protected session output\n", "worker", resultsRoot);
			runtime.retainResultFile(protectedResult);
			const staleUnreferenced = writeResultArtifact("old unreferenced output\n", "researcher", resultsRoot);

			const future = Date.now() + PROJECT_ROOT_MAX_AGE_MS + 60_000;
			noteAutomaticCleanupRun(0);
			await runAutomaticCleanup(runtime, { force: true, now: future });
			assert.equal(existsSync(protectedResult), true, "automatic cleanup preserves current-session resultFiles");
			assert.equal(existsSync(staleUnreferenced), false, "automatic cleanup reclaims aged unreferenced results");

			const overflowVictim = writeResultArtifact("overflow victim\n", "worker", resultsRoot);
			for (let i = 0; i < 105; i++) {
				writeResultArtifact(`burst-${i}\n`, "worker", resultsRoot, { keep: (path) => runtime.resultFiles.has(path) });
			}
			assert.equal(existsSync(protectedResult), true, "100-file cap must not evict current-session resultFiles");
			assert.equal(existsSync(overflowVictim), false, "100-file cap still evicts older unprotected files");

			const activeResult = writeResultArtifact("active thread result\n", "worker", resultsRoot);
			const activeThread = thread(1, "running", join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-active"));
			activeThread.cwd = cwd;
			activeThread.lastResult = { agent: "worker", task: "active", exitCode: -1, messages: [], stderr: "", usage: emptyUsage(), resultFile: activeResult };
			runtime.threads.set(1, activeThread);
			const settledThread = thread(2, "completed", join(getProjectRoot(configPath, cwd), "sessions", "pi-subagent-session-done"));
			settledThread.cwd = cwd;
			settledThread.lastResult = { agent: "worker", task: "done", exitCode: 0, messages: [], stderr: "", usage: emptyUsage(), resultFile: protectedResult };
			runtime.threads.set(2, settledThread);

			await runStorageCleanup(configPath, { now: future, runtime });
			assert.equal(existsSync(activeResult), true, "/subagents-cleanup keeps non-settled thread result files");
			assert.equal(existsSync(protectedResult), false, "/subagents-cleanup reclaims settled thread result files");
			await runtime.shutdown();
		});
	});

	it("runStartupCleanup fails closed on corrupt manifests and protects overlapping recovery/active paths", async () => {
		await fixture(async (configPath, cwd) => {
			// Missing storage root exits cleanly without throwing.
			await runStartupCleanup({ configPath, threads: new Map(), swarmProjects: new Set() });

			const projectRoot = getProjectRoot(configPath, cwd);
			const deadSession = join(projectRoot, "sessions", "pi-subagent-session-dead-startup");
			const activeSession = join(projectRoot, "sessions", "pi-subagent-session-active-startup");
			const recoveryGroup = join(projectRoot, "worktrees", "pi-subagent-worktree-startup-rec");
			await mkdir(deadSession, { recursive: true });
			await mkdir(activeSession, { recursive: true });
			await mkdir(join(recoveryGroup, "worktree"), { recursive: true });
			await writeFile(join(deadSession, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await writeFile(join(activeSession, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await writeFile(join(recoveryGroup, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
			await writeFile(join(recoveryGroup, "changes.patch"), "diff\n");

			// Corrupt recovery manifest must abort all deletions.
			await writeFile(getRecoveryManifestPath(configPath), "{corrupt");
			await runStartupCleanup({ configPath, threads: new Map(), swarmProjects: new Set() });
			assert.equal(existsSync(deadSession), true, "dead session untouched when recovery manifest is corrupt");

			// Valid recovery record + active thread protect overlapping paths while reclaiming unclaimed dead dirs.
			await rm(getRecoveryManifestPath(configPath), { force: true });
			await persistRecoveryRecords(configPath, [{
				durableId: "startup-rec-1",
				runId: 1,
				createdAt: Date.now(),
				integrated: false,
				worktreePath: join(recoveryGroup, "worktree"),
				patchPath: join(recoveryGroup, "changes.patch"),
				error: "conflict",
			}]);
			const active = thread(1, "running", activeSession);
			active.cwd = cwd;
			await runStartupCleanup({
				configPath,
				threads: new Map([[1, active]]),
				swarmProjects: new Set(),
			});
			assert.equal(existsSync(deadSession), false, "unclaimed dead session is swept on startup");
			assert.equal(existsSync(activeSession), true, "active thread session is protected via overlapsAnyPath");
			assert.equal(existsSync(recoveryGroup), true, "claimed recovery worktree group is protected");
		});
	});
});
