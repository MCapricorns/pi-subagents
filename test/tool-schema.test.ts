import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createDispatchCore } from "../src/agents/dispatcher.ts";
import { createRuntime } from "../src/agents/runtime.ts";
import { DEFAULT_MAX_CONCURRENT_SUBAGENTS, MAX_CONCURRENT_SUBAGENTS_LIMIT } from "../src/core/config.ts";
import { registerLookupTools, registerSubagentTool } from "../src/agents/tools.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";

it("validates schemas and metadata for all 3 registered tools through the Pi SDK", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-tool-schema-"));
	const tools = new Map<string, Tool & Partial<ToolDefinition>>();
	const pi = {
		on: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		registerTool: (tool: Tool & Partial<ToolDefinition>) => tools.set(tool.name, tool),
	} as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, join(root, "config.json"));
	t.after(async () => {
		await runtime.shutdown();
		await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	const core = createDispatchCore(runtime);
	registerSubagentTool(pi, runtime, core);
	registerLookupTools(pi, runtime, core);

	const expected = ["subagent", "subagent_message", "subagent_status"];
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
	for (const agent of ["researcher", "worker", "verifier"]) assert.deepEqual(validate("subagent", { ...task, agent }), { ...task, agent });
	assert.throws(() => validate("subagent", { ...task, agent: "sentinel" }), /agent:/u);
	assert.throws(() => validate("subagent", { tasks: [{ ...task, agent: "critic" }] }), /tasks\.0\.agent:/u);
	const fullBatch = Array.from({ length: DEFAULT_MAX_CONCURRENT_SUBAGENTS }, (_, index) => ({ agent: "worker", task: `Bounded task ${index}` }));
	assert.deepEqual(validate("subagent", { tasks: fullBatch }), { tasks: fullBatch });
	assert.throws(() => validate("subagent", { tasks: [] }), /tasks:/u);
	// The schema admits every batch a higher `maxConcurrent` could allow; the limit in effect is enforced when the call runs.
	const overCeiling = Array.from({ length: MAX_CONCURRENT_SUBAGENTS_LIMIT + 1 }, (_, i) => ({ agent: "worker", task: `T${i}` }));
	assert.throws(() => validate("subagent", { tasks: overCeiling }), /tasks:/u);
	assert.deepEqual(validate("subagent", { ...task, model: "fixture/strong", thinking: "high" }), { ...task, model: "fixture/strong", thinking: "high" });
	assert.deepEqual(validate("subagent", { tasks: [{ ...task, model: "fixture/strong", thinking: "high" }, { agent: "researcher", task: "Map it" }] }), { tasks: [{ ...task, model: "fixture/strong", thinking: "high" }, { agent: "researcher", task: "Map it" }] });
	assert.throws(() => validate("subagent", { tasks: [{ ...task, model: "   " }] }), /tasks\.0\.model:/u);
	assert.throws(() => validate("subagent", { tasks: [{ ...task, thinking: "sideways" }] }), /tasks\.0\.thinking:/u);
	assert.throws(() => validate("subagent", { ...task, model: "   " }), /model:/u);
	assert.throws(() => validate("subagent", { ...task, thinking: "sideways" }), /thinking:/u);

	// 2. subagent_status & 3. subagent_message
	assert.deepEqual(validate("subagent_status", {}), {});
	assert.deepEqual(validate("subagent_status", { id: 3 }), { id: 3 });
	assert.throws(() => validate("subagent_status", { id: 0 }), /id:/u);
	assert.deepEqual(validate("subagent_message", { id: 1, message: "Add a regression test." }), { id: 1, message: "Add a regression test." });
	assert.deepEqual(validate("subagent_message", { id: 1, message: "Re-check with a stronger model.", model: "fixture/strong", thinking: "high" }), { id: 1, message: "Re-check with a stronger model.", model: "fixture/strong", thinking: "high" });
	assert.throws(() => validate("subagent_message", { id: 1, message: "Re-check", model: "   " }), /model:/u);
	assert.throws(() => validate("subagent_message", { id: 1, message: "Re-check", thinking: "sideways" }), /thinking:/u);
	assert.throws(() => validate("subagent_message", { id: 1, message: "   " }), /message:/u);

});
