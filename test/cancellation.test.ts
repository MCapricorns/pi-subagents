import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { emptyUsage, monitor } from "../src/core/monitor.ts";
import { RunControl } from "../src/agents/runner.ts";
import {
	cancelActiveWork,
	CANCELLATION_STATS_ENTRY,
	cancelUserWork,
	createRuntime,
	registerCancellationHooks,
	stopThreads,
	type BeforeCancelHook,
	type SubagentThread,
} from "../src/agents/runtime.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function harness(beforeCancel?: BeforeCancelHook) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-cancel-"));
	const events = new Map<string, (event: any, context?: ExtensionContext) => Promise<void> | void>();
	const sent: Array<{ message: any; options: any }> = [];
	const notices: string[] = [];
	const entries: Array<{ type: string; stats: string[] }> = [];
	const tui = { mode: "tui", ui: { notify: (text: string) => notices.push(text) } } as unknown as ExtensionContext;
	const pi = {
		on: (event: string, handler: (event: any, context?: ExtensionContext) => Promise<void> | void) => events.set(event, handler),
		getActiveTools: () => [], getAllTools: () => [], sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
		registerEntryRenderer() {},
		appendEntry: (type: string, stats: string[]) => entries.push({ type, stats }),
	} as unknown as ExtensionAPI;
	const configPath = join(root, "config.json");
	const runtime = createRuntime(pi, configPath);
	const cancel = registerCancellationHooks(pi, runtime, beforeCancel ? { beforeCancel } : undefined);
	const cleanupEntered = deferred();
	const cleanupRelease = deferred();
	let finalized = false;
	const id = monitor.addRun("worker", "Apply change");
	const thread: SubagentThread = {
		id, durableId: `fixture-${id}`, agentName: "worker", task: "Apply change", cwd: root, executionCwd: root, isolation: "shared", state: "running",
		control: new RunControl("Apply change"), lifecycleVersion: 0, elapsedMs: 0, generationCompletion: Promise.resolve(),
		finalizeIsolation: async (result) => {
			cleanupEntered.resolve();
			await cleanupRelease.promise;
			finalized = true;
			if (result) result.integrationStatus = "integrated";
			return { status: "integrated", integrated: true, hadChanges: true };
		},
	};
	runtime.threads.set(id, thread);
	const cleanup = async () => {
		cleanupRelease.resolve();
		await runtime.shutdown();
		await rm(root, { recursive: true, force: true });
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
	};
	return { root, pi, runtime, thread, events, sent, notices, entries, tui, cancel, cleanupEntered, cleanupRelease, finalized: () => finalized, cleanup };
}

describe("parent cancellation", () => {
	for (const event of ["agent_settled", "session_before_tree"]) {
		it("stops abandoned work without waking the parent on " + event, async () => {
			const h = await harness();
			try {
				if (event === "agent_settled") {
					await h.events.get(event)!({ aborted: false });
					assert.equal(h.thread.state, "running", "normal parent settlement leaves background work alive");
				}
				const stopping = h.events.get(event)!({ aborted: true }, event === "session_before_tree" ? h.tui : undefined);
				await h.cleanupEntered.promise;
				h.cleanupRelease.resolve();
				await stopping;
				h.runtime.completionBatcher.flush();
				assert.equal(h.thread.state, "stopped");
				assert.equal(h.finalized(), true);
				assert.equal(h.sent.length, event === "agent_settled" ? 1 : 0);
				if (event === "session_before_tree") {
					assert.deepEqual(h.notices, [`Switching branches stopped 1 subagent run (#${h.thread.id}); its result was discarded.`]);
				} else {
					assert.deepEqual(h.notices, []);
				}
				assert.deepEqual(h.entries, []);
				if (event === "agent_settled") {
					assert.equal(h.sent[0]!.message.customType, "subagent-cancelled");
					assert.equal(h.sent[0]!.message.display, true, "the non-TUI receipt stays visible");
					assert.match(h.sent[0]!.message.content, /Parent cancellation stopped runs #\d+\. Do not restart cancelled work unless the user requests it\./u);
					assert.deepEqual(h.sent[0]!.message.details.runIds, [h.thread.id]);
					assert.deepEqual(h.sent[0]!.options, { deliverAs: "nextTurn", triggerTurn: false });
					await h.events.get(event)!({ aborted: true });
					assert.equal(h.sent.length, 1, "repeated Escape must not duplicate the receipt");
				}
				assert.equal(h.runtime.suppressCompletions, false);
			} finally { await h.cleanup(); }
		});
	}

	it("shows terminal cancellation progress and final stats without waiting for another prompt", async (t) => {
		const h = await harness();
		try {
			let now = Date.now();
			t.mock.method(Date, "now", () => now);
			monitor.setStatus(h.thread.id, "running");
			const usage = { ...emptyUsage(), turns: 1, input: 120, output: 25, cost: 0.004 };
			monitor.setUsage(h.thread.id, usage, "test/worker");
			const otherId = monitor.addRun("researcher", "Check current behavior");
			monitor.setStatus(otherId, "running");
			const other: SubagentThread = {
				...h.thread, id: otherId, agentName: "researcher", task: "Check current behavior",
				control: new RunControl("Check current behavior"), finalizeIsolation: async () => undefined,
			};
			h.runtime.threads.set(otherId, other);
			now += 4_000;
			const stopping = h.events.get("agent_settled")!({ aborted: true }, h.tui);
			await h.cleanupEntered.promise;
			assert.deepEqual(h.notices, [`Stopping 2 subagent runs · #${h.thread.id}, #${otherId}`]);
			assert.equal(h.entries.length, 0);
			assert.equal(h.sent.length, 0);
			now += 15_000;
			h.cleanupRelease.resolve();
			await stopping;
			assert.equal(h.entries[0]?.type, CANCELLATION_STATS_ENTRY);
			const summary = h.entries[0]!.stats.join("\n");
			assert.match(summary, /^Stopped 2 subagent runs\n#\d+ worker · Apply change · 4s · test\/worker · 1 turn ↑120 ↓25 \$0\.0040/u);
			assert.match(summary, /#\d+ researcher · Check current behavior · 4s$/u);
			assert.equal(h.thread.elapsedMs, 4_000);
			assert.equal(other.elapsedMs, 4_000, "a sibling's integration time is excluded from child elapsed time");
			assert.deepEqual(h.runtime.settledRuns.get(h.thread.id)?.usage, usage);
			assert.equal(h.sent.length, 1);
			assert.equal(h.sent[0]!.message.display, false, "the visible receipt was already rendered");
			assert.deepEqual(h.sent[0]!.options, { deliverAs: "nextTurn", triggerTurn: false });
			await h.events.get("agent_settled")!({ aborted: true }, h.tui);
			assert.equal(h.entries.length, 1, "repeated Escape must not duplicate terminal stats");
			assert.equal(h.sent.length, 1);
		} finally { await h.cleanup(); }
	});

	it("records cancellation performed by an awaited tool before the settled hook", async () => {
		const h = await harness();
		try {
			h.cleanupRelease.resolve();
			await cancelActiveWork(h.runtime, "Parent run was cancelled.", { context: h.tui });
			assert.equal(h.sent.length, 1);
			assert.match(h.sent[0]!.message.content, /Parent cancellation stopped runs #\d+\. Do not restart cancelled work unless the user requests it\./u);
			assert.equal(h.entries[0]?.stats[0], "Stopped 1 subagent run");
			await h.events.get("agent_settled")!({ aborted: true }, h.tui);
			assert.equal(h.sent.length, 1, "the settled hook must not lose or duplicate the receipt");
			assert.equal(h.entries.length, 1);
		} finally { await h.cleanup(); }
	});

	it("branch navigation during an in-flight parent cancel also stops settling work and drops its receipt", async () => {
		const h = await harness();
		try {
			const settlingId = monitor.addRun("worker", "Finished work");
			const settling: SubagentThread = {
				...h.thread, id: settlingId, durableId: `fixture-${settlingId}`, task: "Finished work", lifecycleOperation: "settle",
				control: new RunControl("Finished work"), finalizeIsolation: async () => undefined,
			};
			h.runtime.threads.set(settlingId, settling);
			const parentCancel = h.events.get("agent_settled")!({ aborted: true }, h.tui);
			await h.cleanupEntered.promise;
			assert.equal(settling.retired, undefined, "parent cancellation keeps settling work");
			const branchCancel = h.events.get("session_before_tree")!({}, h.tui);
			assert.equal(settling.retired, true, "branch navigation must not be swallowed by the in-flight parent cancel");
			h.cleanupRelease.resolve();
			await Promise.all([parentCancel, branchCancel]);
			assert.equal(h.thread.state, "stopped");
			assert.equal(h.sent.some(({ message }) => message.customType === "subagent-cancelled"), false, "abandoned branch gets no cancellation receipt");
			assert.equal(h.notices.at(-1), `Switching branches stopped 1 subagent run (#${settlingId}); its result was discarded.`);
			assert.equal(h.runtime.suppressCompletions, false);
		} finally { await h.cleanup(); }
	});

	it("stop-all interrupts active writers and finalizes isolation", { timeout: 5_000 }, async () => {
		const h = await harness();
		try {
			let stoppedWriter = false;
			const id = monitor.addRun("worker", "Unrelated shared writer");
			const control = new RunControl("Unrelated shared writer");
			const token = control.beginAttempt();
			control.attach(token, { stop: async () => { stoppedWriter = true; h.cleanupRelease.resolve(); } });
			h.runtime.threads.set(id, { id, durableId: `fixture-${id}`, agentName: "worker", task: "Unrelated shared writer", cwd: h.root, executionCwd: h.root, isolation: "shared", state: "running", control, lifecycleVersion: 0, elapsedMs: 0, generationCompletion: Promise.resolve(), finalizeIsolation: async () => undefined });
			await stopThreads(h.runtime, [...h.runtime.threads.keys()], "Stopped by /subagents-stop.");
			assert.equal(stoppedWriter, true);
			assert.equal(h.finalized(), true);
		} finally { await h.cleanup(); }
	});

	it("ends old-session work without delivery on new-session shutdown", async () => {
		const h = await harness();
		try {
			h.cleanupRelease.resolve();
			await h.runtime.shutdown();
			assert.equal(h.sent.length, 0);
			assert.equal(h.runtime.threads.size, 0);
		} finally { await h.cleanup(); }
	});

	it("runs beforeCancel strictly before cancelActiveWork on agent_settled, session_before_tree, and unified cancelUserWork", async () => {
		const log: string[] = [];
		let gate = deferred();
		let expectedLiveId = 0;
		const h = await harness(async (reason, opts) => {
			log.push(`before:${opts.notifyParent}:${reason}`);
			if (expectedLiveId) assert.equal(h.runtime.threads.get(expectedLiveId)?.state, "running", "live thread must still be running when beforeCancel starts");
			await gate.promise;
			log.push("before:done");
			return true;
		});
		const addLive = (task: string): number => {
			const id = monitor.addRun("worker", task);
			h.runtime.threads.set(id, { ...h.thread, id, durableId: `fixture-${id}`, task, state: "running", retired: undefined, lifecycleOperation: undefined, control: new RunControl(task), finalizeIsolation: async () => undefined });
			return id;
		};
		try {
			h.cleanupRelease.resolve();
			expectedLiveId = h.thread.id;
			const running = h.events.get("agent_settled")!({ aborted: true }, h.tui);
			await new Promise<void>((r) => setImmediate(r));
			assert.equal(h.thread.state, "running", "cancelActiveWork must wait for async beforeCancel");
			assert.equal(h.finalized(), false);
			gate.resolve();
			await running;
			assert.deepEqual(log, ["before:true:Parent run was cancelled.", "before:done"]);
			assert.equal(h.thread.state, "stopped");
			assert.equal(h.finalized(), true);

			log.length = 0;
			gate = deferred();
			expectedLiveId = addLive("Branch work");
			const branch = h.events.get("session_before_tree")!({}, h.tui);
			await new Promise<void>((r) => setImmediate(r));
			assert.equal(h.runtime.threads.get(expectedLiveId)?.state, "running");
			gate.resolve();
			await branch;
			assert.deepEqual(log, ["before:false:Parent navigated to another conversation branch.", "before:done"]);
			assert.equal(h.runtime.threads.get(expectedLiveId)?.state, "stopped");

			log.length = 0;
			gate = deferred();
			expectedLiveId = addLive("Idle Esc work");
			const idleCancel = cancelUserWork(h.runtime, "Cancelled by user (Escape).", { context: h.tui });
			await new Promise<void>((r) => setImmediate(r));
			assert.equal(h.runtime.threads.get(expectedLiveId)?.state, "running");
			gate.resolve();
			await idleCancel;
			assert.deepEqual(log, ["before:true:Cancelled by user (Escape).", "before:done"]);
			assert.equal(h.runtime.threads.get(expectedLiveId)?.state, "stopped");

			log.length = 0;
			expectedLiveId = 0;
			await h.cancel("Cancelled by user (Escape).", { context: h.tui });
			assert.deepEqual(log, ["before:true:Cancelled by user (Escape).", "before:done"]);
		} finally { gate.resolve(); await h.cleanup(); }
	});

	it("prunes stale failed and done monitor rows when active work is cancelled or beforeCancel handles cancellation", async () => {
		const h = await harness();
		try {
			const failedId = monitor.addRun("researcher", "Previous failed lookup");
			monitor.setStatus(failedId, "failed");
			const doneId = monitor.addRun("researcher", "Previous completed lookup");
			monitor.setStatus(doneId, "done");
			assert.equal(monitor.getRuns().length, 3);
			h.cleanupRelease.resolve();
			await h.cancel("Cancelled by user (Escape).", { context: h.tui });
			assert.deepEqual(monitor.getRuns(), [], "cancelling active work prunes stale failed/done rows so widget disappears");
		} finally { await h.cleanup(); }

		// Also verify pruning when no plain threads are active, only beforeCancel returns true (e.g. active Swarm with failed member).
		const h2 = await harness(async () => true);
		try {
			h2.runtime.threads.clear();
			monitor.clear();
			const staleFail = monitor.addRun("worker", "Failed swarm worker");
			monitor.setStatus(staleFail, "failed");
			assert.equal(monitor.getRuns().length, 1);
			await cancelUserWork(h2.runtime, "Cancelled by user (Escape).", { context: h2.tui });
			assert.deepEqual(monitor.getRuns(), [], "beforeCancel returning true prunes stale failed rows even with 0 plain runs");
		} finally { await h2.cleanup(); }
	});

	it("still cancels active plain work if beforeCancel throws", async () => {
		const h = await harness(async () => { throw new Error("hook boom"); });
		try {
			h.cleanupRelease.resolve();
			await cancelUserWork(h.runtime, "Cancelled by user (Escape).", { context: h.tui });
			assert.equal(h.thread.state, "stopped");
			assert.deepEqual(monitor.getRuns(), []);
		} finally { await h.cleanup(); }
	});
});

describe("run control stop", () => {
	it("stays stopped when the child spawns after a stop found no attempt", async () => {
		const phases: string[] = [];
		const control = new RunControl("Late spawn", (phase) => phases.push(phase));
		await control.stop("Stopped by /subagents-stop.");
		// The cli-run sequence for a child spawned during its pre-spawn awaits.
		const token = control.beginAttempt();
		const attempt = { stop: async () => { control.updateAttemptPhase(token, "interrupting"); } };
		control.attach(token, attempt);
		control.markStarting();
		assert.equal(control.isStopRequested(), true);
		await attempt.stop();
		control.detach(token);
		control.markSettled();
		assert.equal(control.getPhase(), "stopped");
		assert.deepEqual(phases, ["stopped"]);
	});
});
