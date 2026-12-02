import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BackgroundTaskQueue, MAX_CONCURRENT_SUBAGENTS } from "../src/execution/background.ts";
import { getProjectRoot, getSubagentsRoot } from "../src/execution/spawn.ts";
import type { CompletionMessageItem } from "../src/lifecycle/completion.ts";
import { readThreadRecords, upsertThreadRecord, type ThreadRecord } from "../src/lifecycle/durable.ts";
import { monitor } from "../src/presentation/monitor.ts";
import { createRuntime } from "../src/lifecycle/runtime.ts";
import { emptyUsage } from "../src/execution/run-control.ts";
import { restoreDurableThreads } from "../src/lifecycle/thread-restore.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function fakePi(sent: Array<{ message: unknown; options: unknown }>): ExtensionAPI {
	return {
		getActiveTools: () => [],
		getAllTools: () => [],
		on: () => undefined,
		sendMessage: (message: unknown, options: unknown) => {
			sent.push({ message, options });
		},
	} as unknown as ExtensionAPI;
}

function completion(agent: string): CompletionMessageItem {
	return { agent, block: `${agent} completed`, usage: emptyUsage() };
}

describe("bounded background execution", () => {
	it("runs up to five tasks concurrently, queues overflow FIFO, and frees slots on releaseSlot or cancel", async () => {
		const queue = new BackgroundTaskQueue();
		assert.equal(MAX_CONCURRENT_SUBAGENTS, 5);
		assert.equal(queue.capacity, 5);
		const gate = deferred();
		const settlementGate = deferred();
		const started: number[] = [];
		const releaseSlots: Array<() => void> = [];
		const controllers = Array.from({ length: 8 }, (_, id) => queue.enqueue(async (_signal, releaseSlot) => {
			started.push(id);
			releaseSlots[id] = releaseSlot;
			await gate.promise;
			if (id === 0) await settlementGate.promise;
		}));
		try {
			assert.deepEqual(started, [0, 1, 2, 3, 4]);
			assert.equal(queue.activeCount, 5);
			assert.equal(queue.pendingCount, 3);

			// Releasing a slot during settlement starts the next queued child while keeping ownership.
			releaseSlots[0]!();
			assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
			assert.equal(queue.activeCount, 5);
			assert.equal(queue.pendingCount, 2);

			// Cancelling a queued task removes it immediately without running its body.
			queue.cancel(controllers[6]);
			assert.equal(controllers[6]!.signal.aborted, true);
			await queue.waitForTask(controllers[6]);
			assert.equal(queue.pendingCount, 1);

			gate.resolve();
			await queue.waitForTask(controllers[1]);
			assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 7]);

			let idle = false;
			void queue.waitForIdle().then(() => { idle = true; });
			await Promise.resolve();
			assert.equal(idle, false, "slot-released task still owns settlement until its body finishes");

			settlementGate.resolve();
			await queue.waitForIdle();
			assert.equal(idle, true);
			assert.equal(queue.activeCount, 0);
			assert.equal(queue.pendingCount, 0);
		} finally {
			gate.resolve();
			settlementGate.resolve();
			await queue.waitForIdle();
		}
	});

	it("reports a synchronous task exception and still releases ownership", async () => {
		const queue = new BackgroundTaskQueue();
		const errors: unknown[] = [];
		const failure = new Error("synchronous failure");
		const controller = queue.enqueue(() => { throw failure; }, (error) => { errors.push(error); });
		await queue.waitForTask(controller);
		assert.deepEqual(errors, [failure]);
		assert.equal(queue.activeCount, 0);
	});

	it("waits in waitBeforeSlot without holding a concurrency slot and handles cancel and gate errors", async () => {
		const queue = new BackgroundTaskQueue(2);
		const gate = deferred();
		const started: string[] = [];
		const errors: unknown[] = [];
		const waiting = queue.enqueue(async () => { started.push("gated"); }, undefined, {
			waitBeforeSlot: async (signal) => {
				if (signal.aborted) return;
				await Promise.race([
					gate.promise,
					new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
				]);
			},
		});
		const cancelled = queue.enqueue(async () => { started.push("cancelled"); }, undefined, {
			waitBeforeSlot: async (signal) => new Promise<void>((resolve) => {
				if (signal.aborted) { resolve(); return; }
				signal.addEventListener("abort", () => resolve(), { once: true });
			}),
		});
		const failedGate = new Error("owner unresolved");
		const errored = queue.enqueue(async () => { started.push("errored"); }, (err) => { errors.push(err); }, {
			waitBeforeSlot: async () => { throw failedGate; },
		});
		const free1 = deferred();
		const free2 = deferred();
		queue.enqueue(async () => { started.push("free-1"); await free1.promise; });
		queue.enqueue(async () => { started.push("free-2"); await free2.promise; });
		try {
			assert.deepEqual(started, ["free-1", "free-2"], "waiting tasks must not consume execution slots");
			assert.equal(queue.activeCount, 2);
			queue.cancel(cancelled);
			await queue.waitForTask(cancelled);
			await queue.waitForTask(errored);
			assert.deepEqual(errors, [failedGate]);
			gate.resolve();
			free1.resolve();
			free2.resolve();
			await queue.waitForTask(waiting);
			await queue.waitForIdle();
			assert.deepEqual(started, ["free-1", "free-2", "gated"]);
			assert.equal(queue.activeCount, 0);
			assert.equal(queue.pendingCount, 0);
		} finally {
			gate.resolve();
			free1.resolve();
			free2.resolve();
			queue.cancelAll();
			await queue.waitForIdle();
		}
	});
});

describe("background task ownership", () => {
	it("waits for aborted work and its cleanup before becoming idle", async () => {
		const queue = new BackgroundTaskQueue();
		const release = deferred();
		const controller = queue.enqueue(async () => release.promise);
		queue.cancelAll();
		assert.equal(controller.signal.aborted, true);
		let idle = false;
		void queue.waitForIdle().then(() => { idle = true; });
		await Promise.resolve();
		assert.equal(idle, false);
		release.resolve();
		await queue.waitForTask(controller);
		await queue.waitForIdle();
		assert.equal(queue.activeCount, 0);
	});

	it("rejects new work after shutdown", async () => {
		const queue = new BackgroundTaskQueue();
		queue.cancelAll();
		let ran = false;
		const controller = queue.enqueue(async () => { ran = true; });
		assert.equal(controller.signal.aborted, true);
		assert.equal(ran, false);
		await queue.waitForTask(controller);
		await queue.waitForIdle();
	});
});

describe("completion delivery ownership", () => {
	it("steers completions before the next parent model call and delivers an awaited result once", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const configPath = join(tmpdir(), "pi-subagents-test-config.json");
		const runtime = createRuntime(fakePi(sent), configPath);
		try {
			runtime.claimRunDelivery(1, "await");
			runtime.publishRunCompletion(1, completion("researcher"), false);
			assert.equal(sent.length, 0);
			runtime.completeAwaitDelivery([1]);
			assert.equal(sent.length, 0);

			runtime.claimRunDelivery(2, "background");
			runtime.publishRunCompletion(2, completion("worker"), false);
			runtime.completionBatcher.flush();
			assert.equal(sent.length, 1);
			assert.deepEqual(sent[0]?.options, { deliverAs: "steer", triggerTurn: true });

			// Releasing an unsettled awaited run to background delivers it when it later finishes.
			runtime.claimRunDelivery(3, "await");
			runtime.releaseAwaitToBackground([3]);
			runtime.publishRunCompletion(3, completion("researcher"), false);
			runtime.completionBatcher.flush();
			assert.equal(sent.length, 2);
			assert.match(sent[1]?.message.content, /researcher completed/);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		}
	});

	it("flushes held successes before an immediate failure", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const configPath = join(tmpdir(), "pi-subagents-test-config.json");
		const runtime = createRuntime(fakePi(sent), configPath);
		try {
			runtime.claimRunDelivery(1, "background");
			runtime.publishRunCompletion(1, completion("researcher"), false);
			runtime.claimRunDelivery(2, "background");
			runtime.publishRunCompletion(2, completion("worker"), true);

			assert.equal(sent.length, 2);
			assert.match(sent[0]?.message.content, /researcher completed/);
			assert.match(sent[1]?.message.content, /worker completed/);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		}
	});

	it("preserves chronological order when deferring compaction-held and debounced completions", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const handlers = new Map<string, () => void>();
		const pi = {
			getActiveTools: () => [],
			getAllTools: () => [],
			on: (event: string, cb: () => void) => handlers.set(event, cb),
			sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
		} as unknown as ExtensionAPI;
		const configPath = join(tmpdir(), "pi-subagents-order-config.json");
		const runtime = createRuntime(pi, configPath);
		try {
			handlers.get("session_before_compact")?.();
			runtime.sendCompletionGroup([completion("earlier")]);
			runtime.completionBatcher.push(completion("later"));
			assert.equal(runtime.deferPendingCompletions(), 2);
			assert.equal(sent.length, 1);
			assert.deepEqual(sent[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
			const content = sent[0]!.message.content as string;
			assert.ok(content.indexOf("earlier completed") < content.indexOf("later completed"));
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		}
	});
});

describe("durable worktree restoration", () => {
	it("keeps a missing recorded worktree failure inspectable for recovery", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-restore-"));
		const configPath = join(root, "settings.json");
		const cwd = await realpath(process.cwd());
		const projectRoot = getProjectRoot(configPath, cwd);
		const sessionDir = join(projectRoot, "sessions", "pi-subagent-session-retained");
		const sessionId = "retained-session";
		await mkdir(sessionDir, { recursive: true });
		await writeFile(join(sessionDir, `2026-01-01T00-00-00.000Z_${sessionId}.jsonl`), "{}\n", "utf8");
		const worktreeGroup = join(projectRoot, "worktrees", "pi-subagent-worktree-missing");
		const missingWorktree = join(worktreeGroup, "worktree");
		const lastActivity = Date.now() - 10 * 24 * 60 * 60 * 1_000;
		const record: ThreadRecord = {
			durableId: "fixture-41", runId: 41,
			createdAt: lastActivity,
			updatedAt: lastActivity,
			generation: 1,
			agentName: "worker",
			task: "retained edits",
			cwd,
			executionCwd: missingWorktree,
			isolation: "worktree",
			state: "parked",
			elapsedMs: 10,
			sessionId,
			sessionDir,
			childPids: [],
			worktree: {
				originalCwd: cwd,
				originalRoot: cwd,
				cwd: missingWorktree,
				worktreePath: missingWorktree,
				tempDir: worktreeGroup,
				patchPath: join(worktreeGroup, "changes.patch"),
				head: "abc",
				integrationBaseHead: "abc",
				state: "active",
			},
		};

		try {
			await upsertThreadRecord(configPath, record);
			const sent: Array<{ message: any; options: any }> = [];
			const runtime = createRuntime(fakePi(sent), configPath);
			const restored = await restoreDurableThreads(runtime, cwd);
			assert.deepEqual(restored, []);
			const thread = runtime.threads.get(41);
			assert.ok(thread);
			assert.equal(thread.state, "failed");
			assert.equal(monitor.findRun(41)?.status, "failed");
			assert.match(monitor.findRun(41)?.activity ?? "", /worktree.*could not be restored/i);
			assert.equal(sent.length, 1);
			assert.deepEqual(sent[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
			assert.match(thread.lastResult?.errorMessage ?? "", /worktree.*could not be restored/i);
			assert.equal(runtime.settledRuns.get(41), thread.lastResult);
			await runtime.shutdown();
			const retained = (await readThreadRecords(configPath)).find((candidate) => candidate.runId === 41);
			assert.equal(retained?.state, "parked");
			assert.equal(retained?.worktree?.worktreePath, missingWorktree);
			assert.equal(retained?.updatedAt, lastActivity, "a reload must not restart the retention clock");
		} finally {
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});
});
