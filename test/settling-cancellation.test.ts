import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { monitor } from "../src/core/monitor.ts";
import { isActiveThread, loadBuiltinAgents } from "../src/agents/roles.ts";
import { cancelActiveWork, createRuntime, isSettlingThread, stopThreads, type SubagentThread } from "../src/agents/runtime.ts";
import { createDispatchCore } from "../src/agents/dispatcher.ts";

const CHILD = `
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (command.type !== "prompt") continue;
    send({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "finished work" }], stopReason: "stop",
      provider: "fixture", model: "bench", usage: { input: 33, output: 7, cost: { total: 0.0003 } } } });
    send({ type: "agent_settled" });
  }
});`;

/** Start a real child that finishes at once, then hold the run in its
 * settlement phase (child done, integration pending) until released. The teardown is registered with `t` as soon as
 * this setup has a global side effect, so a failing setup step cannot leak the child, the storage root, or argv. */
async function settlingRun(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-settling-"));
	const previousScript = process.argv[1];
	const sent: Array<{ message: any; options: any }> = [];
	const notices: string[] = [];
	const pi = {
		on: () => undefined, getActiveTools: () => ["read", "write"], getAllTools: () => [],
		sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
	} as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
	const child = join(root, "child.mjs");
	await writeFile(child, CHILD, "utf8");
	let release: () => void = () => undefined;
	const released = new Promise<void>((resolve) => { release = resolve; });
	let entered!: () => void;
	const settling = new Promise<void>((resolve) => { entered = resolve; });
	const cleanup = async () => {
		release();
		process.argv[1] = previousScript;
		await runtime.shutdown();
		monitor.clear();
		await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	};
	process.argv[1] = child;
	t.after(cleanup);
	const core = createDispatchCore(runtime);
	const context = { cwd: root, mode: "tui", scopedModels: [], modelRegistry: { getAvailable: () => [] },
		ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionContext;
	core.setEnvironment({
		ctx: context,
		config: DEFAULT_CONFIG,
		agents: loadBuiltinAgents(),
	});
	const started = await core.startBackground("worker", "Finish then integrate", root, "shared");
	assert.ok(started.runId);
	const thread = runtime.threads.get(started.runId) as SubagentThread;
	// Stand in for a worktree integration waiting in the repository lane.
	thread.finalizeIsolation = async (result) => {
		entered();
		await released;
		if (result) result.integrationStatus = "integrated";
		return { status: "integrated", integrated: true, hadChanges: true };
	};
	return { root, pi, runtime, thread, sent, notices, context, settling, release };
}

describe("cancellation during settlement", () => {
	it("Escape keeps a finished run's real result and delivers it next turn without waking main", { timeout: 15_000 }, async (t) => {
		const h = await settlingRun(t);
		await h.settling;
		assert.equal(h.thread.lifecycleOperation, "settle");
		h.thread.isolation = "worktree";
		await cancelActiveWork(h.runtime, "Parent run was cancelled.", { context: h.context });
		assert.equal(h.thread.retired, undefined, "a finished run is not cancelled");
		assert.equal(h.sent.some(({ message }) => message.customType === "subagent-cancelled"), false);
		assert.deepEqual(h.notices, [`#${h.thread.id} worker finished and is applying worktree changes.`]);
		// A follow-up agent_settled cancellation while the sibling is still settling must not duplicate the notice.
		await cancelActiveWork(h.runtime, "Parent run was cancelled.", { context: h.context });
		assert.deepEqual(h.notices, [`#${h.thread.id} worker finished and is applying worktree changes.`]);
		h.release();
		await h.thread.generationCompletion;
		h.runtime.completionBatcher.flush();
		assert.equal(h.thread.state, "completed");
		assert.equal(h.runtime.settledRuns.get(h.thread.id)?.exitCode, 0);
		const results = h.sent.filter(({ message }) => message.customType === "subagent-result");
		assert.equal(results.length, 1);
		assert.match(results[0]!.message.content, /^✓ #1 worker · Finish then integrate · result: /u);
		assert.match(await readFile(results[0]!.message.details.resultFiles[0], "utf8"), /finished work/u);
		assert.doesNotMatch(results[0]!.message.content, /aborted|cancelled/iu);
		assert.deepEqual(results[0]!.options, { deliverAs: "nextTurn", triggerTurn: false });
		assert.equal(h.notices.length, 2);
		assert.match(h.notices[1]!, /^✓ #\d+ worker · Finish then integrate · fixture\/bench.*↑33 ↓7 \$0\.0003/u);
	});

	it("Escape hands successes already held for delivery to the next turn instead of discarding them", async () => {
		const sent: Array<{ message: any; options: any }> = [];
		const pi = { on: () => undefined, getActiveTools: () => [], getAllTools: () => [], sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }) } as unknown as ExtensionAPI;
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-held-"));
		const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
		const notices: string[] = [];
		const context = { mode: "tui", ui: { notify: (text: string) => notices.push(text) } } as unknown as ExtensionContext;
		try {
			runtime.completionBatcher.push({ agent: "worker", block: "### [worker] completed\n\nheld success" });
			await cancelActiveWork(runtime, "Parent run was cancelled.", { context });
			assert.deepEqual(notices, ["1 completed subagent result ready for your next message."]);
			runtime.completionBatcher.flush();
			assert.equal(sent.length, 1);
			assert.match(sent[0]!.message.content, /held success/u);
			assert.deepEqual(sent[0]!.options, { deliverAs: "nextTurn", triggerTurn: false });
		} finally {
			await runtime.shutdown();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("stop-all selection leaves a settling run alone", { timeout: 15_000 }, async (t) => {
		const h = await settlingRun(t);
		await h.settling;
		const targets = [...h.runtime.threads.values()]
			.filter((thread) => isActiveThread(thread) && !thread.retired && !isSettlingThread(thread))
			.map((thread) => thread.id);
		assert.deepEqual(targets, []);
		const outcome = await stopThreads(h.runtime, targets, "Stopped by /subagents-stop.");
		assert.deepEqual(outcome.stopped, []);
		h.release();
		await h.thread.generationCompletion;
		assert.equal(h.thread.state, "completed");
	});

	it("an explicit stop during settlement retires the run but keeps its real result", { timeout: 15_000 }, async (t) => {
		const h = await settlingRun(t);
		await h.settling;
		const stopping = stopThreads(h.runtime, [h.thread.id], "Stopped by /subagents-stop.");
		h.release();
		const outcome = await stopping;
		assert.match(outcome.stopped.join(", "), /already finished; result kept/u);
		const result = h.runtime.settledRuns.get(h.thread.id);
		assert.equal(result?.exitCode, 0);
		assert.notEqual(result?.stopReason, "aborted");
		assert.equal(result?.integrationStatus, "integrated");
		assert.equal(h.thread.retired, true);
	});
});
