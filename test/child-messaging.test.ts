import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import childMessagingExtension, { CHILD_BRIDGE_PREFIX, CHILD_MESSAGING_TOOL_NAME } from "../src/agents/child-messaging.ts";
import { createDispatchCore } from "../src/agents/dispatcher.ts";
import { sendSubagentMessage } from "../src/agents/tools.ts";
import { loadBuiltinAgents } from "../src/agents/roles.ts";
import { RunControl, runCliAgentAttempt, type AttemptControl, type ChildBridgeRequest, type DeliveryStatus, type SteeringReceipt } from "../src/agents/runner.ts";
import { createRuntime, steerThread, type SubagentThread } from "../src/agents/runtime.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { getResultOutput, monitor } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";

const ACK_QUEUED = 'send({ type: "response", id: command.id, command: "steer", success: true, data: { disposition: "queued" } });';
/** Emits one user message the way Pi's agent loop does: a message_start followed by the matching message_end. */
const USER_ECHO = (text: string) => `
	send({ type: "message_start", message: { role: "user", content: [{ type: "text", text: ${text} }], timestamp: Date.now() } });
	send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: ${text} }], timestamp: Date.now() } });`;
const SETTLE = `
	assistant("stop", "done");
	send({ type: "agent_settled", aborted: false });`;
/** Minimal Pi RPC child: runs onPrompt, answers steer commands with onSteer, and forwards extension_ui_response records to onUiResponse. */
const fakeBridgeChildScript = (onPrompt: string, onUiResponse: string, onSteer = ACK_QUEUED): string => `
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const assistant = (stopReason, text = "") => send({
	type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason }
});
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", chunk => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\\n")) >= 0) {
		const command = JSON.parse(buffer.slice(0, index));
		buffer = buffer.slice(index + 1);
		if (command.type === "extension_ui_response") { ${onUiResponse} continue; }
		if (command.type === "steer") { ${onSteer} continue; }
		if (command.type !== "prompt") continue;
		send({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
		send({ type: "agent_start" });
		${onPrompt}
	}
});
`;

describe("child-messaging extension", () => {
	it("registers model-only subagent_message only when PI_SUBAGENT_BRIDGE_TOKEN is set and validates bridge roundtrips", async () => {
		const prev = process.env.PI_SUBAGENT_BRIDGE_TOKEN;
		try {
			delete process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			const emptyTools = new Map<string, any>();
			childMessagingExtension({ registerTool: (t: any) => emptyTools.set(t.name, t) } as unknown as ExtensionAPI);
			assert.equal(emptyTools.size, 0, "no tool registered without bridge token");

			process.env.PI_SUBAGENT_BRIDGE_TOKEN = "tok-123";
			const registered = new Map<string, any>();
			childMessagingExtension({ registerTool: (t: any) => registered.set(t.name, t) } as unknown as ExtensionAPI);
			const tool = registered.get(CHILD_MESSAGING_TOOL_NAME);
			assert.ok(tool);
			assert.equal(tool.exposure, "model-only");
			assert.equal(tool.executionMode, "sequential");
			assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });

			const calls: Array<{ title: string; placeholder?: string }> = [];
			let nextInput: string | undefined = JSON.stringify({ ok: true, text: "Delivered to main.", details: { delivered: true } });
			const ctx = {
				ui: {
					input: async (title: string, placeholder?: string) => {
						calls.push({ title, placeholder });
						return nextInput;
					},
				},
			};

			// Missing message when to !== "peers"
			const missingMsg = await tool.execute("c1", { to: "main" }, undefined, undefined, ctx);
			assert.equal(missingMsg.isError, true);
			assert.equal(calls.length, 0);

			// Valid "main" request
			const okMain = await tool.execute("c2", { to: "main", message: "Need direction" }, undefined, undefined, ctx);
			assert.notEqual(okMain.isError, true);
			assert.equal(okMain.content[0].text, "Delivered to main.");
			assert.deepEqual(okMain.details, { delivered: true });
			assert.equal(calls[0]!.title, CHILD_BRIDGE_PREFIX + "tok-123");
			assert.deepEqual(JSON.parse(calls[0]!.placeholder!), { to: "main", message: "Need direction" });

			// Valid "peers" without message
			nextInput = JSON.stringify({ ok: true, text: "#2 worker (running, shared): Fix", details: { peers: [{ id: 2 }] } });
			const okPeers = await tool.execute("c3", { to: "peers" }, undefined, undefined, ctx);
			assert.notEqual(okPeers.isError, true);
			assert.deepEqual(JSON.parse(calls[1]!.placeholder!), { to: "peers" });

			// Empty/cancelled input response
			nextInput = undefined;
			const noResp = await tool.execute("c4", { to: "peers" }, undefined, undefined, ctx);
			assert.equal(noResp.isError, true);
			assert.match(noResp.content[0].text, /did not respond/u);

			// Invalid JSON response
			nextInput = "{bad-json";
			const badJson = await tool.execute("c5", { to: "peers" }, undefined, undefined, ctx);
			assert.equal(badJson.isError, true);
			assert.match(badJson.content[0].text, /invalid response/u);
		} finally {
			if (prev === undefined) delete process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			else process.env.PI_SUBAGENT_BRIDGE_TOKEN = prev;
		}
	});
});

describe("runCliAgentAttempt nonce-authenticated bridge", () => {
	it("routes matching bridgeTitle to onChildBridgeRequest without stderr and still cancels wrong/other dialogs", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-bridge-rpc-"));
		const child = join(root, "child.mjs");
		const prevScript = process.argv[1];
		t.after(async () => {
			process.argv[1] = prevScript;
			await rm(root, { recursive: true, force: true });
		});

		const onPrompt = `
			const token = process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			send({ type: "extension_ui_request", id: "req-ok", method: "input", title: ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + token, placeholder: JSON.stringify({ to: "main", message: "Hello parent" }) });
			send({ type: "extension_ui_request", id: "req-err", method: "input", title: ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + token, placeholder: JSON.stringify({ to: "boom", message: "Trigger error" }) });
			send({ type: "extension_ui_request", id: "req-wrong-nonce", method: "input", title: ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + "wrong-nonce", placeholder: JSON.stringify({ to: "main", message: "Spoof" }) });
			send({ type: "extension_ui_request", id: "req-confirm", method: "confirm", title: "Allow?" });
		`;
		const onUiResponse = `
			globalThis.__responses = globalThis.__responses || {};
			globalThis.__responses[command.id] = command;
			if (Object.keys(globalThis.__responses).length === 4) {
				assistant("stop", JSON.stringify(globalThis.__responses));
				send({ type: "agent_settled", aborted: false });
			}
		`;
		await writeFile(child, fakeBridgeChildScript(onPrompt, onUiResponse), "utf8");
		process.argv[1] = child;

		const seen: ChildBridgeRequest[] = [];
		// This suite may itself run inside a bridged child process, so the inherited token is the baseline rather than an empty environment.
		const inheritedToken = process.env.PI_SUBAGENT_BRIDGE_TOKEN, callerEnv: NodeJS.ProcessEnv = { ...process.env };
		delete callerEnv.PI_SUBAGENT_BRIDGE_TOKEN;
		const result = await runCliAgentAttempt({
			defaultCwd: root,
			agent: { name: "worker", description: "test", systemPrompt: "" },
			agentName: "worker",
			task: "Bridge test",
			thinkingLevel: "off",
			idleTimeoutMs: 0,
			scratchRoot: join(root, "tmp"),
			prompt: "Bridge test",
			env: callerEnv,
			signal: AbortSignal.timeout(10_000),
			startupTimeoutMs: 5_000,
			onChildBridgeRequest: async (req) => {
				seen.push(req);
				if (req.to === "boom") throw new Error("handler exploded");
				return { ok: true, text: `Ack: ${req.message}`, details: { echoed: true } };
			},
		});

		assert.equal(callerEnv.PI_SUBAGENT_BRIDGE_TOKEN, undefined, "caller env must not be mutated");
		assert.equal(process.env.PI_SUBAGENT_BRIDGE_TOKEN, inheritedToken, "process.env must not be mutated");
		assert.equal(result.exitCode, 0);
		assert.deepEqual(seen, [
			{ to: "main", message: "Hello parent" },
			{ to: "boom", message: "Trigger error" },
		]);

		const answerText = getResultOutput(result) || "{}";
		const responses = JSON.parse(answerText);

		assert.deepEqual(JSON.parse(responses["req-ok"].value), { ok: true, text: "Ack: Hello parent", details: { echoed: true } });
		assert.equal(responses["req-ok"].cancelled, undefined);

		assert.deepEqual(JSON.parse(responses["req-err"].value), { ok: false, text: "handler exploded" });

		assert.equal(responses["req-wrong-nonce"].cancelled, true, "wrong nonce must be cancelled");
		assert.equal(responses["req-confirm"].cancelled, true, "other interactive methods must be cancelled");

		const cancelledLines = result.stderr.trim().split("\n").filter(Boolean);
		assert.equal(cancelledLines.length, 2, "only the 2 non-bridge dialogs should log cancelled stderr");
		assert.match(result.stderr, /Cancelled child extension input dialog/u);
		assert.match(result.stderr, /Cancelled child extension confirm dialog/u);
	});
});

describe("end-to-end dispatcher child messaging bridge", () => {
	it("routes peers, main (with compaction hold/flush), and sibling steering with worktree notice and target guards", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-bridge-e2e-"));
		const configPath = join(root, "config.json");
		const childScript = join(root, "child.mjs");
		const prevScript = process.argv[1];
		const listeners = new Map<string, Array<(event?: any) => void>>();
		const sentMessages: Array<{ msg: any; opts: any }> = [];

		await writeFile(configPath, JSON.stringify({
			...DEFAULT_CONFIG,
			worker: { model: "fixture/main", thinking: "low" },
			researcher: { model: "fixture/main", thinking: "low" },
		}), "utf8");

		const pi = {
			getActiveTools: () => ["read", "edit"],
			getAllTools: () => [],
			on: (event: string, fn: (e?: any) => void) => {
				const list = listeners.get(event) ?? [];
				list.push(fn);
				listeners.set(event, list);
			},
			sendMessage: (msg: any, opts: any) => sentMessages.push({ msg, opts }),
		} as unknown as ExtensionAPI;

		const runtime = createRuntime(pi, configPath);
		const core = createDispatchCore(runtime);

		t.after(async () => {
			process.argv[1] = prevScript;
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});

		const ctx = {
			cwd: root,
			hasUI: true,
			ui: { notify: () => undefined },
			scopedModels: [],
			model: { provider: "fixture", id: "main", reasoning: true },
			modelRegistry: {
				getAll: () => [{ provider: "fixture", id: "main", reasoning: true }],
				getAvailable: () => [{ provider: "fixture", id: "main", reasoning: true }],
			},
		} as unknown as ExtensionContext;
		core.setEnvironment({ ctx, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });

		const steeredMessages: string[] = [], peerReports: Array<(status: DeliveryStatus) => void> = [];
		const peerControl = new RunControl("Sibling task");
		const peerAttemptToken = peerControl.beginAttempt();
		const peerAttempt: AttemptControl = {
			stop: async () => undefined,
			steer: async (message, onStatus) => {
				steeredMessages.push(message); if (onStatus) peerReports.push(onStatus);
				return { requestId: "steer-peer-1", disposition: "queued", acknowledgedAt: Date.now() };
			},
		};
		peerControl.attach(peerAttemptToken, peerAttempt);
		peerControl.updateAttemptPhase(peerAttemptToken, "running");

		const makeThread = (overrides: Partial<SubagentThread> & { id: number }): SubagentThread => ({
			durableId: `durable-${overrides.id}`,
			agentName: "researcher",
			task: `Task for #${overrides.id}`,
			cwd: root,
			executionCwd: root,
			isolation: "shared",
			state: "running",
			control: peerControl,
			generationCompletion: Promise.resolve(),
			lifecycleVersion: 0,
			elapsedMs: 0,
			finalizeIsolation: async () => undefined,
			...overrides,
		});

		runtime.threads.set(901, makeThread({ id: 901, messagingEnabled: true, state: "running", task: "Audit API callers" }));
		runtime.threads.set(902, makeThread({ id: 902, messagingEnabled: false, state: "running", task: "Swarm worker" }));
		runtime.threads.set(903, makeThread({ id: 903, messagingEnabled: true, state: "completed", task: "Already done" }));

		const onPrompt = `
			const token = process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			const title = ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + token;
			const reqs = [
				{ id: "r1", payload: { to: "peers" } },
				{ id: "r2", payload: { to: "main", message: "Found a schema mismatch; should I migrate?" } },
				{ id: "r3", payload: { to: "#901", message: "Check src/api.ts line 42" } },
				{ id: "r4", payload: { to: "#902", message: "Cannot reach swarm member" } },
				{ id: "r5", payload: { to: "#903", message: "Cannot reach completed run" } },
				{ id: "r6", payload: { to: "#999", message: "Missing peer" } },
				{ id: "r7", payload: { to: "bogus", message: "Invalid" } },
			];
			for (const r of reqs) {
				send({ type: "extension_ui_request", id: r.id, method: "input", title, placeholder: JSON.stringify(r.payload) });
			}
		`;
		const onUiResponse = `
			globalThis.__res = globalThis.__res || {};
			globalThis.__res[command.id] = JSON.parse(command.value);
			if (Object.keys(globalThis.__res).length === 7) {
				assistant("stop", JSON.stringify(globalThis.__res));
				send({ type: "agent_settled", aborted: false });
			}
		`;
		await writeFile(childScript, fakeBridgeChildScript(onPrompt, onUiResponse), "utf8");
		process.argv[1] = childScript;

		const started = await core.startBackground("worker", "Implement feature", root, "shared", { deliveryRoute: "await" });
		assert.ok(started.runId !== undefined);
		const thread = runtime.threads.get(started.runId)!;
		assert.equal(thread.messagingEnabled, true, "plain run enables child messaging");

		await thread.generationCompletion;
		const settled = runtime.settledRuns.get(started.runId)!;
		assert.equal(settled.exitCode, 0, settled.errorMessage ?? settled.stderr);
		const answerText = getResultOutput(settled) || "{}";
		const replies = JSON.parse(answerText);

		// 1. peers: only #901 is returned (excludes self, #902 swarm, #903 completed)
		assert.equal(replies.r1.ok, true);
		assert.deepEqual(replies.r1.details.peers.map((p: any) => p.id), [901]);
		assert.match(replies.r1.text, /#901 researcher \(running, shared\): Audit API callers/u);

		// 2. main: delivered via sendChildMessage with steer + triggerTurn: true
		assert.equal(replies.r2.ok, true);
		const mainMsg = sentMessages.find((m) => m.msg.customType === "subagent-message");
		assert.ok(mainMsg, "subagent-message sent to parent");
		assert.equal(mainMsg!.opts.deliverAs, "steer");
		assert.equal(mainMsg!.opts.triggerTurn, true);
		assert.deepEqual(mainMsg!.msg.details, { fromRunId: started.runId, fromAgent: "worker" });
		assert.match(mainMsg!.msg.content, /Found a schema mismatch/u);
		assert.match(mainMsg!.msg.content, new RegExp(`subagent_message\\(\\{ id: ${started.runId},`, "u"));

		// 3. #901: live sibling steered directly
		assert.equal(replies.r3.ok, true);
		assert.equal(replies.r3.details.targetId, 901);
		assert.equal(replies.r3.details.disposition, "queued");
		assert.equal(steeredMessages.length, 1);
		assert.match(steeredMessages[0]!, /Message from sibling subagent #\d+ \(worker\):/u);
		assert.match(steeredMessages[0]!, /Check src\/api\.ts line 42/u);
		assert.match(steeredMessages[0]!, new RegExp(`to: "#${started.runId}"`, "u"));
		assert.doesNotMatch(steeredMessages[0]!, /isolated Git worktree/u);
		assert.ok(runtime.threads.get(901)!.lastSteering, "lastSteering recorded on peer");
		const peerLog = runtime.threads.get(901)!.messages!;
		assert.deepEqual(peerLog.map((m) => [m.kind, m.source, m.runId, m.state]), [["steer", "sibling", started.runId, "queued"]], "a sibling forward is logged on the receiving run under the sender's id");
		peerReports[0]!({ state: "delivered" });
		assert.equal(peerLog[0]!.state, "delivered", "the receiving run follows the sender-side delivery report");

		// 4-7: rejections
		assert.equal(replies.r4.ok, false, "Swarm member rejected");
		assert.equal(replies.r5.ok, false, "completed sibling rejected");
		assert.equal(replies.r6.ok, false, "non-existent sibling rejected");
		assert.equal(replies.r7.ok, false, "invalid target rejected");

		// Worktree notice when sender thread has isolation: "worktree"
		const worktreePrompt = `
			const token = process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			const title = ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + token;
			send({ type: "extension_ui_request", id: "s1", method: "input", title, placeholder: JSON.stringify({ to: "#901", message: "Edits in my worktree" }) });
		`;
		const singleUi = `
			assistant("stop", command.value);
			send({ type: "agent_settled", aborted: false });
		`;
		await writeFile(childScript, fakeBridgeChildScript(worktreePrompt, singleUi), "utf8");

		const wtRun = await core.startBackground("worker", "Worktree notice check", root, "shared", { deliveryRoute: "await" });
		const wtThread = runtime.threads.get(wtRun.runId!)!;
		wtThread.isolation = "worktree";
		await wtThread.generationCompletion;
		assert.equal(steeredMessages.length, 2);
		assert.match(steeredMessages[1]!, /isolated Git worktree; its uncommitted edits are not in the shared checkout yet/u);

		// Self-send rejection
		const expectedSelfId = wtRun.runId! + 1;
		const selfPrompt = `
			const token = process.env.PI_SUBAGENT_BRIDGE_TOKEN;
			const title = ${JSON.stringify(CHILD_BRIDGE_PREFIX)} + token;
			send({ type: "extension_ui_request", id: "self", method: "input", title, placeholder: JSON.stringify({ to: "#${expectedSelfId}", message: "Talking to myself" }) });
		`;
		await writeFile(childScript, fakeBridgeChildScript(selfPrompt, singleUi), "utf8");
		const selfRun = await core.startBackground("worker", "Self send check", root, "shared", { deliveryRoute: "await" });
		assert.equal(selfRun.runId, expectedSelfId);
		await runtime.threads.get(selfRun.runId!)!.generationCompletion;
		const selfSettled = runtime.settledRuns.get(selfRun.runId!)!;
		const selfReply = JSON.parse(getResultOutput(selfSettled) || "{}");
		assert.equal(selfReply.ok, false);
		assert.match(selfReply.text, /Cannot send a message to yourself/u);

		// Compaction hold & flush for runtime.sendChildMessage
		const beforeCount = sentMessages.filter((m) => m.msg.customType === "subagent-message").length;
		for (const fn of listeners.get("session_before_compact") ?? []) fn();
		runtime.sendChildMessage("Held during compaction", { fromRunId: 50, fromAgent: "researcher" });
		assert.equal(sentMessages.filter((m) => m.msg.customType === "subagent-message").length, beforeCount, "held during compaction");

		for (const fn of listeners.get("session_compact") ?? []) fn();
		const afterCompact = sentMessages.filter((m) => m.msg.customType === "subagent-message");
		assert.equal(afterCompact.length, beforeCount + 1, "flushed on session_compact");
		assert.equal(afterCompact.at(-1)!.msg.content, "Held during compaction");
		assert.equal(afterCompact.at(-1)!.opts.deliverAs, "steer");
		assert.equal(afterCompact.at(-1)!.opts.triggerTurn, true);

		// Aborted session_compact_failed delivers held child message as nextTurn without triggerTurn
		for (const fn of listeners.get("session_before_compact") ?? []) fn();
		runtime.sendChildMessage("Held during aborted compaction", { fromRunId: 51, fromAgent: "worker" });
		assert.equal(sentMessages.filter((m) => m.msg.customType === "subagent-message").length, beforeCount + 1);
		for (const fn of listeners.get("session_compact_failed") ?? []) fn({ aborted: true });
		const afterAborted = sentMessages.filter((m) => m.msg.customType === "subagent-message");
		assert.equal(afterAborted.length, beforeCount + 2);
		assert.equal(afterAborted.at(-1)!.opts.deliverAs, "nextTurn");
		assert.equal(afterAborted.at(-1)!.opts.triggerTurn, false);

		// suppressCompletions blocks child messages during cancellation / branch switching
		runtime.suppressCompletions = true;
		runtime.sendChildMessage("Suppressed during cancel", { fromRunId: 52, fromAgent: "worker" });
		assert.equal(sentMessages.filter((m) => m.msg.customType === "subagent-message").length, beforeCount + 2);
		runtime.suppressCompletions = false;
	});
});

/** Polls until `check` holds: the parent only learns about a child through its records, so tests wait on thread state. */
async function until(check: () => boolean, label: string): Promise<void> {
	for (const end = Date.now() + 10_000; !check(); ) {
		if (Date.now() > end) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Runtime and dispatch core that launch the caller's fake child; teardown restores argv, clears the monitor, and removes every temp directory. */
async function steeringHarness(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-steer-log-")), configPath = join(root, "pi-subagents.json"), childScript = join(root, "child.mjs"), previousScript = process.argv[1];
	await writeFile(configPath, JSON.stringify({ ...DEFAULT_CONFIG, worker: { model: "fixture/main", thinking: "low" } }), "utf8");
	const model = { provider: "fixture", id: "main", reasoning: true };
	const ctx = { cwd: root, hasUI: true, ui: { notify: () => undefined }, scopedModels: [], model, modelRegistry: { getAll: () => [model], getAvailable: () => [model] } } as unknown as ExtensionContext;
	const pi = { getActiveTools: () => ["read"], getAllTools: () => [], on: () => undefined, sendMessage: () => undefined } as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, configPath), core = createDispatchCore(runtime);
	core.setEnvironment({ ctx, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });
	t.after(async () => { process.argv[1] = previousScript; await runtime.shutdown(); monitor.clear(); await rm(getSubagentsRoot(configPath), { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); });
	const send = (id: number, message: string, source: "main" | "user" | "sibling" | "panel") => sendSubagentMessage(runtime, core, ctx, { id, message }, { source });
	return { root, runtime, core, ctx, childScript, send };
}

describe("steering delivery log through a real child process", () => {
	const scenarios: Array<{ name: string; onSteer: string; state: "delivered" | "dropped" | "handled"; receipt: "queued" | "handled"; note?: RegExp }> = [
		{ name: "marks a steer delivered only after the child echoes it as a user message", onSteer: `
			${ACK_QUEUED}
			send({ type: "queue_update", steering: [command.message], followUp: [] });
			${USER_ECHO("command.message")}
			${SETTLE}`, state: "delivered", receipt: "queued" },
		{ name: "marks an acknowledged steer dropped with a reason when the child settles without injecting it", onSteer: `
			${ACK_QUEUED}
			${SETTLE}`, state: "dropped", receipt: "queued", note: /The subagent finished before injecting the message\./u },
		{ name: "records handled instead of delivered when an input hook consumed the steer", onSteer: `
			send({ type: "response", id: command.id, command: "steer", success: true, data: { disposition: "handled" } });
			${SETTLE}`, state: "handled", receipt: "handled" },
	];
	for (const scenario of scenarios) {
		it(scenario.name, async (t) => {
			const h = await steeringHarness(t);
			await writeFile(h.childScript, fakeBridgeChildScript("", "", scenario.onSteer), "utf8");
			process.argv[1] = h.childScript;
			const started = await h.core.startBackground("worker", "Implement feature", h.root, "shared", { deliveryRoute: "await" });
			const thread = h.runtime.threads.get(started.runId!)!;
			await until(() => thread.state === "running", "the child to start");
			const res = await h.send(thread.id, "Check src/api.ts line 42", "user");
			assert.equal(res.ok, true, res.text);
			assert.equal(thread.lastSteering?.disposition, scenario.receipt, "the receipt still reports only what the child acknowledged");
			assert.equal(thread.messages?.length, 1);
			await thread.generationCompletion;
			assert.equal(h.runtime.settledRuns.get(thread.id)!.exitCode, 0, h.runtime.settledRuns.get(thread.id)!.errorMessage ?? "");
			const [record] = thread.messages!;
			assert.deepEqual([record.kind, record.source, record.text, record.state], ["steer", "user", "Check src/api.ts line 42", scenario.state]);
			if (scenario.note) assert.match(record.note ?? "", scenario.note); else assert.equal(record.note, undefined);
		});
	}

	it("delivers a steer buffered before launch together with the first prompt that carries it", async (t) => {
		const h = await steeringHarness(t);
		await writeFile(h.childScript, fakeBridgeChildScript(SETTLE, ""), "utf8");
		process.argv[1] = h.childScript;
		const started = await h.core.startBackground("worker", "Implement feature", h.root, "shared", { deliveryRoute: "await" });
		const thread = h.runtime.threads.get(started.runId!)!;
		// Sent while the run is still queued, so the parent folds it into the first prompt instead of writing a steer command.
		assert.equal((await steerThread(thread, "Start with the failing test", "main")).disposition, "buffered");
		assert.deepEqual([thread.messages![0]!.state, thread.lastSteering?.disposition], ["buffered", "buffered"]);
		await thread.generationCompletion;
		assert.equal(h.runtime.settledRuns.get(thread.id)!.exitCode, 0, h.runtime.settledRuns.get(thread.id)!.errorMessage ?? "");
		assert.deepEqual(thread.messages!.map((m) => [m.text, m.state, m.note]), [["Start with the failing test", "delivered", undefined]], "the child accepting that prompt proves the folded steer reached the conversation");
	});

	it("reports a queued steer as unconfirmed, not dropped, when the run is stopped before its echo arrives", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-steer-stop-")), child = join(root, "child.mjs"), previousScript = process.argv[1];
		t.after(async () => { process.argv[1] = previousScript; await rm(root, { recursive: true, force: true }); });
		// The child acknowledges but never echoes: at a stop nobody can tell whether it had already injected the message.
		await writeFile(child, fakeBridgeChildScript("", "", ACK_QUEUED), "utf8");
		process.argv[1] = child;
		const control = new RunControl("Stopped steer"), reports: DeliveryStatus[] = [];
		let flow: Promise<void> | undefined, began!: () => void;
		const beganSteering = new Promise<void>((resolve) => { began = resolve; });
		const attempt = runCliAgentAttempt({
			defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "" }, agentName: "worker", task: "Stopped steer", thinkingLevel: "off", idleTimeoutMs: 0,
			scratchRoot: join(root, "tmp"), prompt: "Stopped steer", control, signal: AbortSignal.timeout(15_000), startupTimeoutMs: 5_000,
			onLive: (event) => {
				if (event.kind !== "status" || event.status !== "running" || flow) return;
				flow = control.steer("Queued then stopped", (status) => { reports.push(status); }).then(() => undefined, () => undefined);
				began();
			},
		});
		await beganSteering; await flow; await control.stop("Test finished");
		const result = await attempt;
		assert.deepEqual(reports.map((status) => status.state), ["queued", "unconfirmed"], "a stop cannot know whether the child had already injected the message");
		assert.match(reports.at(-1)!.note ?? "", /stopped before the child confirmed delivery/u);
		assert.equal(result.stopReason, "aborted");
	});
	it("leaves steers unconfirmed on an acknowledgement timeout or a rewritten echo, and still accepts a later exact echo", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-steer-unconfirmed-")), child = join(root, "child.mjs"), previousScript = process.argv[1];
		t.after(async () => { process.argv[1] = previousScript; await rm(root, { recursive: true, force: true }); });
		// "ignored" is never acknowledged, "rewritten" is echoed with other text, and "then exact" is rewritten first and echoed verbatim afterwards.
		await writeFile(child, fakeBridgeChildScript("", "", `
			if (command.message.includes("ignored")) continue;
			${ACK_QUEUED}
			${USER_ECHO('"Rewritten: " + command.message')}
			if (command.message.includes("then exact")) { ${USER_ECHO("command.message")} ${USER_ECHO('"ignored steer"')} }
		`), "utf8");
		process.argv[1] = child;
		const control = new RunControl("Unconfirmed steers"), reports: Array<[string, DeliveryStatus]> = [], outcomes: Array<[string, SteeringReceipt | Error]> = [];
		let flow: Promise<void> | undefined, began!: () => void;
		const beganSteering = new Promise<void>((resolve) => { began = resolve; });
		const attempt = runCliAgentAttempt({
			defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "" }, agentName: "worker", task: "Unconfirmed steers", thinkingLevel: "off", idleTimeoutMs: 0,
			scratchRoot: join(root, "tmp"), prompt: "Unconfirmed steers", control, steerAckTimeoutMs: 2_000, signal: AbortSignal.timeout(20_000), startupTimeoutMs: 5_000,
			onLive: (event) => {
				if (event.kind !== "status" || event.status !== "running" || flow) return;
				const track = (text: string) => control.steer(text, (status) => { reports.push([text, status]); }).then<void, void>((r) => { outcomes.push([text, r]); }, (e: Error) => { outcomes.push([text, e]); });
				flow = (async () => { await track("ignored steer"); await track("rewritten check"); await track("then exact"); })();
				began();
			},
		});
		// The attempt only returns once the child is gone, so the steers run first and the stop follows them.
		await beganSteering; await flow;
		// Let the child's echoes reach the parent before the stop: this test is about timeouts and rewrites, while the stop itself is covered above.
		for (const deadline = Date.now() + 5_000; !reports.some(([s, status]) => s === "ignored steer" && status.state === "delivered"); ) {
			if (Date.now() > deadline) throw new Error("The child's echoes never reached the parent: " + JSON.stringify(reports));
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await control.stop("Test finished");
		const result = await attempt;
		const last = (text: string) => reports.filter(([s]) => s === text).at(-1)![1];
		assert.match(String(outcomes.find(([s]) => s === "ignored steer")![1]), /No acknowledgement; message delivery is unconfirmed/u);
		assert.deepEqual(reports.find(([s]) => s === "ignored steer")![1], { state: "unconfirmed", note: "No acknowledgement within 2 s; delivery is unconfirmed." }, "a timed-out acknowledgement never reads as delivered by itself");
		assert.deepEqual(reports.filter(([s]) => s === "ignored steer").map(([, status]) => status.state), ["unconfirmed", "delivered"], "and a later echo of its exact text still proves injection");
		assert.equal(last("ignored steer").note, undefined);
		assert.equal((outcomes[1]![1] as SteeringReceipt).disposition, "queued");
		assert.deepEqual(last("rewritten check"), { state: "unconfirmed", note: "A user message with different text arrived instead; the child may have rewritten this message." });
		assert.deepEqual(reports.filter(([s]) => s === "then exact").map(([, status]) => status.state), ["queued", "unconfirmed", "delivered"], "a rewritten echo leaves the steer unconfirmed until its exact text turns up");
		assert.equal(last("then exact").note, undefined, "the explanation of the earlier state goes away once the text is confirmed");
		assert.equal(reports.some(([, status]) => status.state === "dropped"), false, "ending the run does not relabel unconfirmed steers as dropped");
		assert.equal(result.stopReason, "aborted");
	});

	it("rejects a logged follow-up with the failure reason when the new run's first prompt is refused", async (t) => {
		const h = await steeringHarness(t);
		await writeFile(h.childScript, `
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\\n")) >= 0) {
		const command = JSON.parse(buffer.slice(0, index));
		buffer = buffer.slice(index + 1);
		if (command.type !== "prompt") continue;
		send({ type: "response", id: command.id, command: "prompt", success: false, error: "Fixture model unavailable" });
	}
});
`, "utf8");
		process.argv[1] = h.childScript;
		const source: SubagentThread = {
			id: 910, durableId: "durable-910", agentName: "worker", task: "Audit API callers", cwd: h.root, executionCwd: h.root, isolation: "shared", state: "completed",
			control: new RunControl("Audit API callers"), generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0, finalizeIsolation: async () => undefined,
		};
		h.runtime.threads.set(910, source);
		const res = await sendSubagentMessage(h.runtime, h.core, h.ctx, { id: 910, message: "Continue the audit", context: "summary" }, { source: "panel" });
		assert.equal(res.ok, true, res.text);
		const followUp = h.runtime.threads.get(Number(res.details.id))!;
		await followUp.generationCompletion;
		const [record] = source.messages!;
		assert.deepEqual([record.kind, record.source, record.runId, record.state, record.note], ["follow-up", "panel", followUp.id, "rejected", "Run failed: Fixture model unavailable"], "a prompt the child refused never carried the message");
		assert.equal(h.runtime.settledRuns.get(followUp.id)!.dispatchFailed, true);
	});
});
