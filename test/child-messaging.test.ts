import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import childMessagingExtension, { CHILD_BRIDGE_PREFIX, CHILD_MESSAGING_TOOL_NAME } from "../src/agents/child-messaging.ts";
import { createDispatchCore } from "../src/agents/dispatcher.ts";
import { loadBuiltinAgents } from "../src/agents/roles.ts";
import { RunControl, runCliAgentAttempt, type AttemptControl, type ChildBridgeRequest } from "../src/agents/runner.ts";
import { createRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { getResultOutput, monitor } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";

/** Minimal Pi RPC child: runs onPrompt and forwards extension_ui_response records to onUiResponse. */
const fakeBridgeChildScript = (onPrompt: string, onUiResponse: string): string => `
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
		const callerEnv: NodeJS.ProcessEnv = { ...process.env };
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
		assert.equal(process.env.PI_SUBAGENT_BRIDGE_TOKEN, undefined, "process.env must not be mutated");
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

		const steeredMessages: string[] = [];
		const peerControl = new RunControl("Sibling task");
		const peerAttemptToken = peerControl.beginAttempt();
		const peerAttempt: AttemptControl = {
			stop: async () => undefined,
			steer: async (message) => {
				steeredMessages.push(message);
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
