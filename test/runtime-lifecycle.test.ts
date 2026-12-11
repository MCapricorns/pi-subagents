import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { emptyUsage, monitor } from "../src/core/monitor.ts";
import { dispatchCapacity, MAX_CONCURRENT_SUBAGENTS } from "../src/agents/roles.ts";
import { BackgroundTaskQueue } from "../src/agents/runner.ts";
import { createRuntime, type CompletionMessageItem } from "../src/agents/runtime.ts";

// Unique config dir per runtime: getSubagentsRoot hashes dirname(configPath), and shared dirs make concurrent
// test files' teardowns delete each other's storage.
let configSeq = 0;
const uniqueConfigPath = () => join(tmpdir(), `pi-subagents-runtime-lifecycle-${process.pid}-${++configSeq}`, "config.json");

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

	it("starts unslotted (Swarm member) tasks at once without holding or waiting for a slot", async () => {
		const queue = new BackgroundTaskQueue(2);
		const gate = deferred();
		const started: string[] = [];
		const body = (id: string) => async () => { started.push(id); await gate.promise; };
		queue.enqueue(body("plain-1")); queue.enqueue(body("plain-2")); queue.enqueue(body("plain-3"));
		const members = Array.from({ length: 7 }, (_, i) => queue.enqueue(body(`member-${i + 1}`), undefined, { unslotted: true }));
		try {
			assert.deepEqual(started, ["plain-1", "plain-2", ...members.map((_, i) => `member-${i + 1}`)], "every unslotted member starts while the third plain run still queues");
			assert.equal(queue.activeCount, 2, "unslotted members never occupy a plain slot");
			assert.equal(queue.pendingCount, 1);
			assert.deepEqual(dispatchCapacity([
				{ id: 1, state: "running" }, { id: 2, state: "running", unslotted: true }, { id: 3, state: "queued", unslotted: true },
			]), { activeIds: new Set([1, 2, 3]), available: MAX_CONCURRENT_SUBAGENTS - 1 }, "free slots ignore Swarm runs while escalation still sees every live run");
		} finally {
			gate.resolve();
			await queue.waitForIdle();
		}
		assert.deepEqual(started.at(-1), "plain-3");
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
		const configPath = uniqueConfigPath();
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
		const configPath = uniqueConfigPath();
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
		const configPath = uniqueConfigPath();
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

	it("defers held completions to nextTurn without triggerTurn on aborted session_compact_failed, while still flushing on non-aborted failure", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const handlers = new Map<string, (event?: any) => void>();
		const pi = {
			getActiveTools: () => [],
			getAllTools: () => [],
			on: (event: string, cb: (event?: any) => void) => handlers.set(event, cb),
			sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
		} as unknown as ExtensionAPI;
		const configPath = uniqueConfigPath();
		const runtime = createRuntime(pi, configPath);
		try {
			handlers.get("session_before_compact")?.();
			assert.equal(runtime.isCompacting, true);
			runtime.sendCompletionGroup([completion("held-on-abort")]);
			runtime.completionBatcher.push(completion("debounced-on-abort"));
			assert.equal(sent.length, 0);

			handlers.get("session_compact_failed")?.({ aborted: true, willRetry: false });
			assert.equal(runtime.isCompacting, false);
			assert.equal(sent.length, 1);
			assert.deepEqual(sent[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
			assert.match(sent[0]?.message.content, /held-on-abort completed/u);
			assert.match(sent[0]?.message.content, /debounced-on-abort completed/u);

			// Non-aborted compaction failure still flushes held completions with steer + triggerTurn: true.
			handlers.get("session_before_compact")?.();
			runtime.sendCompletionGroup([completion("held-on-error")]);
			handlers.get("session_compact_failed")?.({ aborted: false, willRetry: false });
			assert.equal(runtime.isCompacting, false);
			assert.equal(sent.length, 2);
			assert.deepEqual(sent[1]?.options, { deliverAs: "steer", triggerTurn: true });
			assert.match(sent[1]?.message.content, /held-on-error completed/u);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		}
	});
});
