import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { emptyUsage, monitor } from "../src/core/monitor.ts";
import { DEFAULT_MAX_CONCURRENT_SUBAGENTS } from "../src/core/config.ts";
import { BackgroundTaskQueue } from "../src/agents/runner.ts";
import { appendRunMessage, createRuntime, setRunMessageState, type CompletionMessageItem, type SubagentThread } from "../src/agents/runtime.ts";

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
	it("runs up to eight tasks concurrently, queues overflow FIFO, and frees slots on releaseSlot or cancel", async () => {
		const queue = new BackgroundTaskQueue();
		assert.equal(DEFAULT_MAX_CONCURRENT_SUBAGENTS, 8);
		assert.equal(queue.capacity, 8);
		const gate = deferred();
		const settlementGate = deferred();
		const started: number[] = [];
		const releaseSlots: Array<() => void> = [];
		const controllers = Array.from({ length: 11 }, (_, id) => queue.enqueue(async (_signal, releaseSlot) => {
			started.push(id);
			releaseSlots[id] = releaseSlot;
			await gate.promise;
			if (id === 0) await settlementGate.promise;
		}));
		try {
			assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
			assert.equal(queue.activeCount, 8);
			assert.equal(queue.pendingCount, 3);

			// Releasing a slot during settlement starts the next queued child while keeping ownership.
			releaseSlots[0]!();
			assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
			assert.equal(queue.activeCount, 8);
			assert.equal(queue.pendingCount, 2);

			// Cancelling a queued task removes it immediately without running its body.
			queue.cancel(controllers[9]);
			assert.equal(controllers[9]!.signal.aborted, true);
			await queue.waitForTask(controllers[9]);
			assert.equal(queue.pendingCount, 1);

			gate.resolve();
			await queue.waitForTask(controllers[1]);
			assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 10]);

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

	it("applies a new slot limit: raising it starts queued tasks and lowering it holds the next one until a slot frees", async () => {
		const queue = new BackgroundTaskQueue(1);
		const gates = Array.from({ length: 4 }, () => deferred());
		const started: number[] = [];
		const controllers = Array.from({ length: 4 }, (_, id) => queue.enqueue(async () => { started.push(id); await gates[id]!.promise; }));
		assert.deepEqual(started, [0]);
		queue.setConcurrency(3);
		assert.deepEqual(started, [0, 1, 2]);
		assert.equal(queue.capacity, 3);
		queue.setConcurrency(2);
		assert.equal(queue.activeCount, 3, "running tasks keep their slots");
		assert.equal(queue.pendingCount, 1);
		gates[0]!.resolve();
		await queue.waitForTask(controllers[0]);
		assert.deepEqual(started, [0, 1, 2], "a freed slot stays free while more than the limit are still running");
		gates[1]!.resolve();
		await queue.waitForTask(controllers[1]);
		assert.deepEqual(started, [0, 1, 2, 3], "the next queued task starts once the running count drops below the limit");
		gates[2]!.resolve();
		gates[3]!.resolve();
		await queue.waitForIdle();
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

describe("per-run message log", () => {
	it("caps a run at 50 messages and 4 KiB per message, dropping the oldest first", () => {
		const thread = { id: 1 } as unknown as SubagentThread;
		const logged = Array.from({ length: 52 }, (_, i) => appendRunMessage(thread, { kind: "steer", source: "main", text: `note ${i}`, state: "buffered" }));
		assert.deepEqual([thread.messages!.length, thread.messages![0]!.text, thread.messages!.at(-1)!.text], [50, "note 2", "note 51"], "the oldest two make room");
		assert.equal(new Set(thread.messages!.map((m) => m.id)).size, 50, "ids stay unique within a run");
		assert.deepEqual([logged[0]!.kind, logged[0]!.source, logged[0]!.state, typeof logged[0]!.sentAt], ["steer", "main", "buffered", "number"]);

		// "é" takes two bytes in UTF-8, so the cap has to land on a character boundary.
		const long = appendRunMessage(thread, { kind: "follow-up", source: "panel", text: "é".repeat(3_000), state: "buffered", runId: 9 });
		assert.match(long.text, /\n…\(truncated at 4 KiB\)$/u);
		assert.ok(Buffer.byteLength(long.text, "utf8") <= 4 * 1024 + 32, `capped text is ${Buffer.byteLength(long.text, "utf8")} bytes`);
		assert.equal(thread.messages![0]!.text, "note 3", "one more oldest entry is evicted for the new message");
		assert.deepEqual([long.kind, long.source, long.runId], ["follow-up", "panel", 9]);
	});

	it("moves a message only along the delivery rules and wakes monitor subscribers on every change", () => {
		const thread = { id: 7 } as unknown as SubagentThread;
		let notified = 0;
		const unsubscribe = monitor.subscribe(() => { notified++; });
		try {
			const acked = appendRunMessage(thread, { kind: "steer", source: "sibling", text: "Check", state: "buffered", runId: 3 });
			assert.equal(notified, 1, "logging a message is a change");
			assert.equal(setRunMessageState(thread, acked.id, "queued"), true);
			assert.equal(setRunMessageState(thread, acked.id, "handled"), false, "a queued acknowledgement cannot turn into handled");
			assert.equal(setRunMessageState(thread, acked.id, "delivered"), true);
			assert.equal(setRunMessageState(thread, acked.id, "dropped"), false, "delivered is final");
			assert.equal(setRunMessageState(thread, acked.id, "delivered"), false, "repeating a state is not a change");
			assert.equal(acked.note, undefined);
			assert.deepEqual([acked.state, acked.runId, acked.source], ["delivered", 3, "sibling"]);

			const late = appendRunMessage(thread, { kind: "steer", source: "main", text: "Late", state: "buffered" });
			assert.equal(setRunMessageState(thread, late.id, "unconfirmed", "No acknowledgement within 10 s; delivery is unconfirmed."), true);
			assert.equal(setRunMessageState(thread, late.id, "dropped", "The run ended"), false, "ending the run cannot relabel an unconfirmed message");
			assert.equal(setRunMessageState(thread, late.id, "delivered"), true, "a later exact-text echo still confirms it");
			assert.equal(late.note, undefined, "the explanation of the earlier state leaves with it");
			assert.equal(setRunMessageState(thread, "missing", "delivered"), false);
			assert.equal(notified, 6);

			monitor.touch(99);
			assert.equal(notified, 7, "touch wakes subscribers even for a run the store no longer lists");
		} finally { unsubscribe(); }
	});
});
