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
import { SWARM_SECTION } from "../src/swarm/prompt.ts";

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
	const shortcuts: string[] = [];
	const commandHandlers = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const notices: string[] = [];
	const userMessages: string[] = [];
	const autocompleteFactories: Array<(current: any) => any> = [];
	const main = model("main");
	const worker = model("worker");
	const ctx = {
		cwd: root, mode: "print", hasUI: false, model: main, scopedModels: [],
		modelRegistry: { getAvailable: () => [main, worker] },
		ui: {
			notify: (message: string) => notices.push(message),
			addAutocompleteProvider: (factory: (current: any) => any) => autocompleteFactories.push(factory),
		},
	} as unknown as ExtensionContext;
	let activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"];
	let allTools: Array<{ name: string; reachesTools?: (input: unknown) => unknown }> = [];
	let codemodeSetting: string | undefined;
	let setActiveToolsCalls = 0;
	const pi = {
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => Promise<any>) => {
			handlers.set(name, [...handlers.get(name) ?? [], handler]);
		},
		registerCommand: (name: string, def: any) => {
			commands.push(name);
			commandHandlers.set(name, def.handler);
		},
		registerShortcut: (key: string) => shortcuts.push(key),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		getActiveTools: () => activeTools,
		setActiveTools: (next: string[]) => { setActiveToolsCalls++; activeTools = [...next]; },
		getAllTools: () => allTools,
		getSettings: () => (codemodeSetting ? { codemode: { mode: codemodeSetting } } : {}),
		sendMessage() {},
		sendUserMessage: (content: string) => userMessages.push(content),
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
	assert.deepEqual(commands, ["subagents-setup", "subagents-doctor", "subagents-cleanup", "subagents-stop", "swarm"]);
	assert.deepEqual(shortcuts, ["alt+s"]);

	// The swarm skill stays loadable, but Pi's generated `/skill:swarm` never competes
	// with our own `/swarm` in the slash-command menu.
	assert.equal(autocompleteFactories.length, 1, "installs one autocomplete filter per UI host");
	const filtered = autocompleteFactories[0]!({
		getSuggestions: async () => ({
			prefix: "swarm",
			items: [
				{ value: "swarm", label: "swarm" },
				{ value: "skill:swarm", label: "skill:swarm" },
				{ value: "subagents-setup", label: "subagents-setup" },
			],
		}),
		applyCompletion: () => ({ lines: [""], cursorLine: 0, cursorCol: 0 }),
	});
	const suggestions = await filtered.getSuggestions([""], 0, 0, { signal: new AbortController().signal });
	assert.deepEqual(
		suggestions!.items.map((item: { value: string }) => item.value),
		["swarm", "subagents-setup"],
		"skill:swarm is dropped from the / menu while /swarm and other commands stay",
	);

	const before = handlers.get("before_agent_start")![0]!;
	const sections: Record<string, string> = { custom: "Preserve another extension" };
	const event = { systemPrompt: "base prompt", systemPromptOptions: { sections } };
	assert.equal(await before(event, ctx), undefined, "section updates must not replace Pi's cached prompt");
	assert.deepEqual([...tools.keys()].sort(), ["subagent", "subagent_message", "subagent_status", "swarm", "swarm_board", "swarm_post"]);
	assert.equal(tools.get("swarm").defaultActive, true);
	assert.equal(tools.get("swarm").exposure, "model-only");
	assert.equal(tools.get("swarm").promptGuidelines, undefined);
	assert.equal(tools.get("swarm_post").defaultActive, true);
	assert.equal(tools.get("swarm_post").exposure, "model-only");
	assert.equal(tools.get("swarm_board").defaultActive, true);
	assert.equal(tools.get("swarm_board").exposure, "model-only");
	assert.equal(sections[SWARM_SECTION], undefined, "swarm section stays absent in normal mode");
	const stable = sections[DELEGATION_SECTION];
	assert.match(stable!, /Stay on planning, judgment, and review in main/u);
	assert.match(stable!, /Main owns the plan, review, final checks, and the answer/u);
	assert.match(stable!, /escalates to Swarm automatically/u, "swarm escalation line is included while swarm tool is active");
	assert.doesNotMatch(stable!, /codemode/iu, "codemode guidance is omitted when codemode is inactive");
	const subagentTool = tools.get("subagent");
	assert.match(subagentTool.promptSnippet, /researcher.*worker, auto worktree/u, "the tool is listed in Pi's tools section with worktree info");
	assert.match(subagentTool.description, /background `researcher` or `worker`.*default.*returns a receipt immediately/u, "tool description covers API mechanics");
	assert.match(subagentTool.parameters.properties.isolation.description, /temporary Git worktree/u, "isolation parameter documents worktrees");
	assert.match(subagentTool.parameters.properties.wait.description, /Omit for concurrent runs/u, "subagent wait schema documents concurrent batch semantics");
	assert.match(subagentTool.promptGuidelines.join("\n"), /Prefer subagent over main-agent tools for multi-file exploration.*default to a single \{ agent, task \} run/u);
	assert.match(subagentTool.promptGuidelines.join("\n"), /Do not overuse subagent:.*tightly coupled changes in main/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /researcher: fixture\/main \(follows main\)/u);
	await updateConfig(configPath, (config) => { config.worker = { model: "fixture/worker", thinking: "low" }; });
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], stable);
	assert.match(sections[ORCHESTRATION_SECTION]!, /Main model: fixture\/main/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /worker: fixture\/worker · thinking low/u);
	assert.match(sections[ORCHESTRATION_SECTION]!, /verifier: fixture\/worker \(follows worker\) · thinking \w+ \(strongest\)/u);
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

	// tool_search alone (reachesTools without codemode) must stay in Normal mode ("off").
	activeTools = ["read", "write", "subagent", "tool_search"];
	allTools = [{ name: "tool_search", reachesTools: () => "all" }];
	await before(event, ctx);
	assert.doesNotMatch(sections[DELEGATION_SECTION]!, /tool_search|codemode/iu);

	// codemode: "on" (hybrid) vs codemode: "only" (via settings or hiddenTools).
	activeTools = ["read", "write", "subagent", "codemode"];
	allTools = [{ name: "codemode", reachesTools: () => "all" }];
	codemodeSetting = "on";
	await before(event, ctx);
	assert.match(sections[DELEGATION_SECTION]!, /Use `codemode` only for small main-side lookups or batches; call `subagent\*` tools directly, never inside `codemode`\./u);
	assert.ok(sections[DELEGATION_SECTION]!.length < 2900);

	codemodeSetting = "only";
	await before({ systemPrompt: "base prompt", systemPromptOptions: { sections, hiddenTools: ["read", "write"] } }, ctx);
	assert.match(sections[DELEGATION_SECTION]!, /Workspace tools run inside `codemode`; call `subagent\*` tools directly at top level, never inside `codemode`\./u);
	assert.ok(sections[DELEGATION_SECTION]!.length < 2900);
	codemodeSetting = undefined;
	allTools = [];

	activeTools = ["read", "write"];
	await before(event, ctx);
	assert.equal(sections[DELEGATION_SECTION], undefined, "delegation prompt is omitted when subagent tool is disabled");
	assert.equal(sections[ORCHESTRATION_SECTION], undefined, "orchestration section is omitted when subagent tool is disabled");
	assert.equal(sections.custom, "Preserve another extension");

	// /swarm <goal> installs <swarm> section without mutating active tools; adapts to codemode: "only" too; /swarm end restores normal prompt.
	await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG));
	activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board", "codemode"];
	allTools = [{ name: "codemode", reachesTools: () => "all" }];
	codemodeSetting = "only";
	const swarmCommand = commandHandlers.get("swarm")!;
	await swarmCommand("Build parser and verifier", ctx);
	assert.equal(userMessages.length, 1);
	assert.equal(setActiveToolsCalls, 0, "Swarm mode never mutates pi.setActiveTools");
	assert.ok(activeTools.includes("subagent"), "subagent tools stay active during Swarm mode");
	await before({ systemPrompt: "base prompt", systemPromptOptions: { sections, hiddenTools: ["read", "write"] } }, ctx);
	assert.ok(sections[SWARM_SECTION], "swarm section installed when Swarm mode is active");
	assert.match(sections[SWARM_SECTION]!, /Workspace tools run inside `codemode`/u);
	assert.equal(sections[DELEGATION_SECTION], undefined, "normal delegation section removed while Swarm mode is active");
	assert.match(sections[ORCHESTRATION_SECTION] ?? "", /Main model: fixture\/main/u);

	await swarmCommand("end", ctx);
	assert.equal(setActiveToolsCalls, 0);
	codemodeSetting = undefined;
	allTools = [];
	await before(event, ctx);
	assert.equal(sections[SWARM_SECTION], undefined, "swarm section removed after /swarm end");
	assert.ok(sections[DELEGATION_SECTION], "normal delegation section restored after /swarm end");

	// When coordinator posts [done] and ends its turn with no live members, agent_settled auto-ends Swarm so panel/widget never lingers.
	await swarmCommand("Auto-end test", ctx);
	await tools.get("swarm_post").execute("done-post", { text: "[done] Everything verified." }, undefined, undefined, ctx);
	for (const handler of handlers.get("agent_settled") ?? []) await handler({}, ctx);
	await before(event, ctx);
	assert.equal(sections[SWARM_SECTION], undefined, "agent_settled auto-ended the [done] swarm");
	assert.ok(sections[DELEGATION_SECTION]);
	assert.equal(setActiveToolsCalls, 0);
});
