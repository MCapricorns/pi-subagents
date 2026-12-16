import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerExtension from "../index.ts";
import { DELEGATION_SECTION, ORCHESTRATION_SECTION } from "../src/agents/roles.ts";
import { DEFAULT_CONFIG, loadConfig, updateConfig } from "../src/core/config.ts";
import { monitor } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";

function model(id: string): Model<Api> {
	return {
		id, name: id, provider: "fixture", api: "openai-responses", baseUrl: "https://example.test",
		reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 8_192,
	};
}

it("upgrades old settings silently and installs live orchestration without changing the stable prompt", async (t) => {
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
	const shortcuts: string[] = [];
	const notices: string[] = [];
	const main = model("main");
	const worker = model("worker");
	const ctx = {
		cwd: root, mode: "print", hasUI: false, model: main, scopedModels: [],
		modelRegistry: { getAvailable: () => [main, worker] },
		ui: { notify: (message: string) => notices.push(message) },
	} as unknown as ExtensionContext;
	let activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message"];
	const pi = {
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => Promise<any>) => {
			handlers.set(name, [...handlers.get(name) ?? [], handler]);
		},
		registerCommand: (name: string) => commands.push(name),
		registerShortcut: (key: string) => shortcuts.push(key),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		getActiveTools: () => activeTools,
		getAllTools: () => [],
		sendMessage() {},
		sendUserMessage() {},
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
	assert.ok(notices.every((message) => !/subagents-setup|pi-subagents\.json/u.test(message)), "an older release's settings file is upgraded in place without announcing it");
	assert.equal(await readFile(evidence, "utf8"), "preserved evidence");
	assert.deepEqual(commands, ["subagents-setup"]);
	assert.deepEqual(shortcuts, ["alt+s"]);

	const before = handlers.get("before_agent_start")![0]!;
	const sections: Record<string, string> = { custom: "Preserve another extension" };
	const event = { systemPrompt: "base prompt", systemPromptOptions: { sections } };
	assert.equal(await before(event, ctx), undefined, "section updates must not replace Pi's cached prompt");
	assert.deepEqual([...tools.keys()].sort(), ["subagent", "subagent_message", "subagent_status"]);
	const stable = sections[DELEGATION_SECTION];
	assert.match(stable!, /Decide whether to delegate before reading code: dispatch `researcher` on unfamiliar scope/u);
	assert.match(stable!, /- verifier: Read-only review of finished work/u, "the verifier role is listed in the catalog");
	assert.match(stable!, /Pick the cheapest next step: continue a completed run with `subagent_message` when it already holds the context/u, "run guidance prefers continuing over restarting");
	assert.doesNotMatch(stable!, /swarm/iu, "swarm guidance is gone");
	assert.match(stable!, /Call `subagent` directly at top level, never inside `codemode`; `subagent_status` and `subagent_message` also work from scripts/u, "subagent stays direct while lookup tools also work in scripts");
	const subagentTool = tools.get("subagent");
	assert.match(subagentTool.promptSnippet, /research, bounded edits\/checks, or a read-only review/u);
	assert.match(subagentTool.description, /background `researcher`, `worker`, or `verifier` runs.*returns a receipt immediately/iu);
	assert.match(subagentTool.parameters.properties.isolation.description, /temporary Git worktree/u);
	assert.match(subagentTool.parameters.properties.wait.description, /Omit for concurrent runs/u);
	assert.equal(subagentTool.promptGuidelines?.length, 1, "the delegation preference is the only subagent guideline");
	assert.match(subagentTool.promptGuidelines?.[0] ?? "", /Prefer `subagent` over main-agent tools for multi-file exploration/u, "the delegation preference lives in top-of-prompt tool guidelines");
	assert.doesNotMatch(subagentTool.promptGuidelines?.[0] ?? "", /overuse/iu, "the overuse rule stays in <subagents>");
	assert.match(sections[ORCHESTRATION_SECTION]!, /researcher: fixture\/main \(follows main\)/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /verifier: fixture\/main \(follows worker\)/u);
	await updateConfig(configPath, (config) => { config.worker = { model: "fixture/worker", thinking: "low" }; });
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], stable);
	assert.match(sections[ORCHESTRATION_SECTION]!, /Main model: fixture\/main/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /worker: fixture\/worker · thinking low/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /verifier: fixture\/worker \(follows worker\) · thinking \w+/u);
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
	assert.equal(await before(event, ctx), undefined, "a broken config must not prevent main from responding");
	assert.match(sections[ORCHESTRATION_SECTION]!, /Subagent dispatch is paused.*Only the user can/u);
	await assert.rejects(tools.get("subagent").execute("broken-config", { agent: "worker", task: "Write a file", wait: true }, new AbortController().signal, undefined, ctx), /Invalid JSON in /u);
	assert.equal(monitor.getRuns().length, 0);

	activeTools = ["read", "write"];
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], undefined, "delegation prompt is omitted when subagent tool is disabled");
	assert.equal(sections[ORCHESTRATION_SECTION], undefined, "orchestration section is omitted when subagent tool is disabled");
	assert.equal(sections.custom, "Preserve another extension");
});
