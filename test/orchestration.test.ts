import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerExtension from "../index.ts";
import { DEFAULT_CONFIG, loadConfig, updateConfig } from "../src/configuration/config.ts";
import { ORCHESTRATION_SECTION } from "../src/delegation/orchestration.ts";
import { DELEGATION_SECTION } from "../src/delegation/prompt.ts";
import { getSubagentsRoot } from "../src/execution/spawn.ts";
import { monitor } from "../src/presentation/monitor.ts";

function model(id: string): Model<Api> {
	return {
		id, name: id, provider: "fixture", api: "openai-responses", baseUrl: "https://example.test",
		reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 8_192,
	};
}

it("resets old settings and installs live orchestration without changing the stable prompt", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-orchestration-"));
	const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH };
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_SUBAGENT_DEPTH;
	const configPath = join(root, "pi-subagents.json");
	await writeFile(configPath, JSON.stringify({ models: { worker: "old/worker", sentinel: "old/review" } }));
	const evidence = join(root, "existing-result.txt");
	await writeFile(evidence, "preserved evidence");
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => Promise<any>>>();
	const tools = new Map<string, any>();
	const commands: string[] = [];
	const notices: string[] = [];
	const main = model("main");
	const worker = model("worker");
	const ctx = {
		cwd: root, mode: "print", hasUI: false, model: main, scopedModels: [],
		modelRegistry: { getAvailable: () => [main, worker] },
		ui: { notify: (message: string) => notices.push(message) },
	} as unknown as ExtensionContext;
	let activeTools = ["read", "write", "subagent"];
	const pi = {
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => Promise<any>) => {
			handlers.set(name, [...handlers.get(name) ?? [], handler]);
		},
		registerCommand: (name: string) => commands.push(name),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerMessageRenderer() {}, registerEntryRenderer() {}, getActiveTools: () => activeTools, getAllTools: () => [], sendMessage() {},
	} as unknown as ExtensionAPI;
	t.after(async () => {
		for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	registerExtension(pi);
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.deepEqual(await loadConfig(configPath), DEFAULT_CONFIG);
	assert.ok(notices.some((message) => /replaced your older-format settings with defaults.*subagents-setup/u.test(message)));
	assert.equal(await readFile(evidence, "utf8"), "preserved evidence");
	assert.deepEqual(commands, ["subagents-setup", "subagents-cleanup", "subagents-stop"]);

	const before = handlers.get("before_agent_start")![0]!;
	const sections: Record<string, string> = { custom: "Preserve another extension" };
	const event = { systemPrompt: "base prompt", systemPromptOptions: { sections } };
	assert.equal(await before(event, ctx), undefined, "section updates must not replace Pi's cached prompt");
	const stable = sections[DELEGATION_SECTION];
	assert.match(stable!, /Dispatch by default/u);
	assert.match(stable!, /Main owns the plan, review, final checks, and the answer/u);
	const subagentTool = tools.get("subagent");
	assert.match(subagentTool.promptSnippet, /researcher.*worker.*Git worktree/u, "the tool is listed in Pi's tools section with worktree info");
	assert.match(subagentTool.description, /default.*Git worktree/u, "tool description defaults to single run and documents worktrees");
	assert.match(subagentTool.promptGuidelines.join("\n"), /Prefer subagent over doing multi-file exploration.*default to a single subagent/u);
	assert.match(subagentTool.promptGuidelines.join("\n"), /Do not overuse subagent/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /researcher: fixture\/main \(follows main\)/u);
	await updateConfig(configPath, (config) => { config.worker = { model: "fixture/worker", thinking: "low" }; });
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], stable);
	assert.match(sections[ORCHESTRATION_SECTION]!, /Main model: fixture\/main/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /worker: fixture\/worker · thinking low/u);
	assert.equal(sections.custom, "Preserve another extension");

	const scoped = { ...ctx, scopedModels: [{ model: main, thinkingLevel: "high" }] } as ExtensionContext;
	await before(event, scoped);
	assert.match(sections[ORCHESTRATION_SECTION]!, /worker: dispatch blocked while fixture\/worker is unavailable/u);
	assert.equal(sections[DELEGATION_SECTION], stable);
	await assert.rejects(
		tools.get("subagent").execute("blocked-worker", { agent: "worker", task: "Write a file", wait: true }, new AbortController().signal, undefined, scoped),
		/Dispatch paused.*No main-model worker was started/u,
	);
	assert.equal(monitor.getRuns().length, 0, "unavailable workers fail before allocating a run");
	assert.equal((await loadConfig(configPath)).worker.model, "fixture/worker");

	await writeFile(configPath, "{unfinished edit");
	assert.equal(await before(event, ctx), undefined, "a broken worker config must not prevent main from responding");
	assert.match(sections[ORCHESTRATION_SECTION]!, /Subagent dispatch is paused.*Only the user can/u);
	await assert.rejects(tools.get("subagent").execute("broken-config", { agent: "worker", task: "Write a file", wait: true }, new AbortController().signal, undefined, ctx), /Invalid JSON in /u);
	assert.equal(monitor.getRuns().length, 0);

	activeTools = ["read", "write"];
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], undefined, "delegation prompt is omitted when subagent tool is disabled");
	assert.equal(sections[ORCHESTRATION_SECTION], undefined, "orchestration section is omitted when subagent tool is disabled");
	assert.equal(sections.custom, "Preserve another extension");
});
