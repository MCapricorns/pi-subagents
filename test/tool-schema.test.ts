import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createDispatchCore } from "../src/agents/dispatcher.ts";
import { createRuntime } from "../src/agents/runtime.ts";
import { registerLookupTools, registerSubagentTool } from "../src/agents/tools.ts";
import registerGitRead from "../src/core/git-read.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { createSwarmController } from "../src/swarm/controller.ts";
import registerSwarmMember from "../src/swarm/member-extension.ts";
import { registerSwarmTools } from "../src/swarm/tools.ts";

it("validates schemas and metadata for all 8 registered tools through the Pi SDK", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-tool-schema-"));
	const tools = new Map<string, Tool & Partial<ToolDefinition>>();
	const pi = {
		on: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		registerTool: (tool: Tool & Partial<ToolDefinition>) => tools.set(tool.name, tool),
	} as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, join(root, "config.json"));
	const prevEnv = { dir: process.env.PI_SWARM_DIR, member: process.env.PI_SWARM_MEMBER, helpers: process.env.PI_SWARM_ALLOW_HELPERS };
	t.after(async () => {
		await runtime.shutdown();
		for (const [k, v] of [["PI_SWARM_DIR", prevEnv.dir], ["PI_SWARM_MEMBER", prevEnv.member], ["PI_SWARM_ALLOW_HELPERS", prevEnv.helpers]] as const) {
			if (v === undefined) delete process.env[k]; else process.env[k] = v;
		}
		await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	const core = createDispatchCore(runtime);
	const swarm = createSwarmController(pi, runtime, core);
	registerSubagentTool(pi, runtime, core);
	registerLookupTools(pi, runtime, core);
	registerSwarmTools(pi, swarm);
	registerGitRead(pi);
	// Register child-only swarm_spawn alongside parent tools using a separate collector.
	const childTools = new Map<string, Tool & Partial<ToolDefinition>>();
	process.env.PI_SWARM_DIR = root;
	process.env.PI_SWARM_MEMBER = "worker-1";
	process.env.PI_SWARM_ALLOW_HELPERS = "1";
	registerSwarmMember({ registerTool: (tool: Tool & Partial<ToolDefinition>) => childTools.set(tool.name, tool) } as unknown as ExtensionAPI);
	tools.set("swarm_spawn", childTools.get("swarm_spawn")!);

	const expected = ["git_read", "subagent", "subagent_message", "subagent_status", "swarm", "swarm_board", "swarm_post", "swarm_spawn"];
	assert.deepEqual([...tools.keys()].sort(), expected);
	for (const name of expected) assert.ok(tools.get(name)?.annotations, `${name} must declare tool annotations`);

	const validate = (name: string, args: ToolCall["arguments"]) => validateToolArguments(
		tools.get(name)!, { type: "toolCall", id: "schema-test", name, arguments: args },
	);

	// 1. subagent
	const task = { agent: "worker", task: "Implement the bounded change" };
	for (const isolation of [undefined, "shared", "worktree"]) {
		const args = { ...task, ...(isolation ? { isolation } : {}) };
		assert.deepEqual(validate("subagent", args), args);
		assert.deepEqual(validate("subagent", { tasks: [args] }), { tasks: [args] });
	}
	assert.throws(() => validate("subagent", { ...task, isolation: "invalid" }), /isolation:/u);
	assert.throws(() => validate("subagent", { tasks: [{ ...task, isolation: "invalid" }] }), /tasks\.0\.isolation:/u);
	for (const agent of ["researcher", "worker"]) assert.deepEqual(validate("subagent", { ...task, agent }), { ...task, agent });
	assert.throws(() => validate("subagent", { ...task, agent: "sentinel" }), /agent:/u);
	assert.throws(() => validate("subagent", { tasks: [{ ...task, agent: "critic" }] }), /tasks\.0\.agent:/u);
	const fiveTasks = Array.from({ length: 5 }, (_, index) => ({ agent: "worker", task: `Bounded task ${index}` }));
	assert.deepEqual(validate("subagent", { tasks: fiveTasks }), { tasks: fiveTasks });
	assert.throws(() => validate("subagent", { tasks: [] }), /tasks:/u);
	assert.throws(() => validate("subagent", { tasks: Array.from({ length: 6 }, (_, i) => ({ agent: "worker", task: `T${i}` })) }), /tasks:/u);

	// 2. subagent_status & 3. subagent_message
	assert.deepEqual(validate("subagent_status", {}), {});
	assert.deepEqual(validate("subagent_status", { id: 3 }), { id: 3 });
	assert.throws(() => validate("subagent_status", { id: 0 }), /id:/u);
	assert.deepEqual(validate("subagent_message", { id: 1, message: "Add a regression test." }), { id: 1, message: "Add a regression test." });
	assert.throws(() => validate("subagent_message", { id: 1, message: "   " }), /message:/u);

	// 4. swarm
	for (const action of ["start", "title", "add", "models", "model", "retire", "channel", "status", "end"] as const) {
		assert.deepEqual(validate("swarm", { action }), { action });
	}
	assert.deepEqual(validate("swarm", { action: "add", name: "parser", role: "verifier", isolation: "shared", brief: "Audit parser" }), { action: "add", name: "parser", role: "verifier", isolation: "shared", brief: "Audit parser" });
	assert.throws(() => validate("swarm", { action: "bogus" }), /action:/u);

	// 5. swarm_post & 6. swarm_board
	assert.deepEqual(validate("swarm_post", { text: "@verifier [done] Ready.", channel: "main" }), { text: "@verifier [done] Ready.", channel: "main" });
	assert.throws(() => validate("swarm_post", { text: "  " }), /text:/u);
	assert.deepEqual(validate("swarm_board", { since: 0, limit: 20, tail: 5, channel: "main", from: "verifier" }), { since: 0, limit: 20, tail: 5, channel: "main", from: "verifier" });
	assert.throws(() => validate("swarm_board", { limit: 101 }), /limit:/u);

	// 7. swarm_spawn
	assert.deepEqual(validate("swarm_spawn", { name: "audit-1", role: "researcher", brief: "Check imports." }), { name: "audit-1", role: "researcher", brief: "Check imports." });
	assert.throws(() => validate("swarm_spawn", { name: "audit-1", role: "verifier", brief: "Check" }), /role:/u);

	// 8. git_read
	assert.deepEqual(validate("git_read", { args: ["status", "--short"] }), { args: ["status", "--short"] });
	assert.deepEqual(validate("git_read", { args: ["diff", "--stat"], cwd: "." }), { args: ["diff", "--stat"], cwd: "." });
	assert.throws(() => validate("git_read", { args: [] }), /args:/u);
});
