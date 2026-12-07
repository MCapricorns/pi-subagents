import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type Model,
	type TextContent,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import piSubagents from "../index.ts";
import { loadBuiltinAgents, resolveAgentTools } from "../src/agents/roles.ts";
import { runWorker } from "../src/agents/runner.ts";
import { getConfigPath } from "../src/core/config.ts";
import { getResultOutput, isFailedResult } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { BOARD_FILE_NAME, DEFAULT_CHANNEL, readBoard, writeMembersState } from "../src/swarm/board.ts";

interface CapturedCodemodeTurn {
	turn: number;
	declared: Set<string>;
	systemPrompt: string;
	sections: Record<string, string>;
	toolResults: Array<{ toolCallId: string; toolName: string; isError: boolean; text: string }>;
}

type TurnResponder = (
	req: CapturedCodemodeTurn,
	context: TranscriptContext,
) => Promise<Array<TextContent | ToolCall>> | Array<TextContent | ToolCall>;

const SWARM_MEMBER_EXTENSION_PATH = fileURLToPath(new URL("../src/swarm/member-extension.ts", import.meta.url));
const PARENT_MODEL_ONLY_TOOLS = ["subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"] as const;
const WORKSPACE_TOOLS = ["read", "edit", "write"] as const;

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

function makeAssistantShell(model: Model<string>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: "stop",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

async function createCodemodeHarness(onTurn: TurnResponder) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-codemode-e2e-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	const configPath = getConfigPath(agentDir);
	await writeFile(configPath, JSON.stringify({
		researcher: { model: "fixture/main", thinking: "off" },
		worker: { model: "fixture/main", thinking: "off" },
		verifier: { model: "fixture/main", thinking: "off" },
	}), "utf8");

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const turns: CapturedCodemodeTurn[] = [];
	const fixtureExtension: ExtensionFactory = (pi) => {
		pi.registerProvider("fixture", {
			baseUrl: "http://127.0.0.1",
			apiKey: "fixture-not-a-secret",
			api: "fixture-codemode-e2e",
			models: [{
				id: "main",
				name: "main",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 2_000,
			}],
			streamSimple(model, context) {
				const stream = createAssistantMessageEventStream();
				const sys = getCurrentSystemMessage(context.messages);
				const sections: Record<string, string> = {};
				if (sys?.sections) {
					for (const [k, v] of Object.entries(sys.sections)) {
						if (typeof v === "string") sections[k] = v;
					}
				}
				const req: CapturedCodemodeTurn = {
					turn: turns.length + 1,
					declared: new Set(getCurrentTools(context.messages).map((t) => t.name)),
					systemPrompt: getCurrentSystemPrompt(context.messages),
					sections,
					toolResults: context.messages
						.filter((m) => m.role === "toolResult")
						.map((m) => ({
							toolCallId: m.toolCallId,
							toolName: m.toolName,
							isError: m.isError,
							text: extractText(m.content),
						})),
				};
				turns.push(req);

				queueMicrotask(async () => {
					const message = makeAssistantShell(model);
					stream.push({ type: "start", partial: message });
					try {
						const blocks = await onTurn(req, context);
						for (const block of blocks) {
							const index = message.content.length;
							if (block.type === "toolCall") {
								stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
								message.content.push(block);
								stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
							} else {
								stream.push({ type: "text_start", contentIndex: index, partial: message });
								message.content.push(block);
								stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: message });
								stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: message });
							}
						}
						message.stopReason = blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop";
						stream.push({ type: "done", reason: message.stopReason, message });
					} catch (error) {
						message.stopReason = "error";
						message.errorMessage = error instanceof Error ? error.stack ?? error.message : String(error);
						stream.push({ type: "error", reason: "error", error: message });
					}
					stream.end();
				});
				return stream;
			},
		});
	};

	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "fixture",
		defaultModel: "main",
		defaultThinkingLevel: "off",
		defaultTools: ["read", "edit", "write", "codemode"],
		codemode: { mode: "only" },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [fixtureExtension, createCodemodeExtension(), piSubagents],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, [], "extensions must load cleanly");

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(),
		thinkingLevel: "off",
	});

	const model = session.modelRuntime.getModel("fixture", "main");
	assert.ok(model, "fixture/main model must be registered");
	await session.setModel(model);

	let widgetDispose: (() => void) | undefined;
	const uiContext = {
		notify: () => undefined,
		setWidget: (_id: string, factory: unknown) => {
			widgetDispose?.();
			const comp = typeof factory === "function"
				? (factory as (tui: { requestRender: () => void }, theme: Theme) => { dispose?: () => void })({ requestRender: () => undefined }, fakeTheme)
				: undefined;
			widgetDispose = comp?.dispose;
		},
		setEditorComponent: () => undefined,
		getEditorComponent: () => undefined,
		addAutocompleteProvider: () => undefined,
		confirm: async () => false,
		select: async () => undefined,
		input: async () => undefined,
		editor: async () => undefined,
	} as unknown as ExtensionUIContext;
	await session.bindExtensions({ mode: "tui", uiContext });

	const cleanup = async () => {
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } catch { /* ignore */ }
		widgetDispose?.();
		session.dispose();
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	};

	return { session, cwd, turns, cleanup };
}

describe("real Pi SDK codemode adaptive E2E integration", () => {
	it("exposes codemode + all 6 model-only tools in codemode: 'only', adapts <subagents>/<swarm>, and allows nested workspace tools during Swarm", { timeout: 15_000 }, async (t) => {
		const h = await createCodemodeHarness((req) => {
			if (req.turn === 1) {
				return [{
					type: "toolCall",
					id: "start-cm-swarm",
					name: "swarm",
					arguments: { action: "start", title: "Codemode Swarm", goal: "Verify codemode under Swarm" },
				}];
			}
			if (req.turn === 2) return [{ type: "text", text: "Swarm started in codemode-only." }];
			if (req.turn === 3) {
				return [
					{
						type: "toolCall",
						id: "cm-nested-workspace",
						name: "codemode",
						arguments: {
							code: [
								'// await tools.subagent({ agent: "worker", task: "comment-ignored" })',
								'const doc = "tools.subagent string literal ignored";',
								'const before = await tools.read({ path: "notes.txt" });',
								'await tools.edit({ path: "notes.txt", oldText: "before", newText: "after" });',
								'text(doc + " | " + JSON.stringify(before));',
							].join("\n"),
						},
					},
					{
						type: "toolCall",
						id: "cm-blocked-subagent",
						name: "codemode",
						arguments: {
							code: 'await tools.subagent({ agent: "worker", task: "blocked" });',
						},
					},
				];
			}
			return [{ type: "text", text: "Verified codemode nested read/edit and script guard during Swarm." }];
		});
		t.after(() => h.cleanup());

		await writeFile(join(h.cwd, "notes.txt"), "before\n", "utf8");

		// Turn 1: Swarm inactive, codemode: "only"
		await h.session.prompt("Inspect codemode-only declarations and start Swarm");
		const subagentTurn = h.turns[0]!;
		assert.ok(subagentTurn.declared.has("codemode"), "codemode must be top-level declared");
		for (const name of PARENT_MODEL_ONLY_TOOLS) {
			assert.ok(subagentTurn.declared.has(name), `${name} must stay top-level declared in codemode: "only"`);
		}
		for (const name of WORKSPACE_TOOLS) {
			assert.equal(subagentTurn.declared.has(name), false, `${name} must be hidden from top-level declarations in codemode: "only"`);
		}
		const subagentsSection = subagentTurn.sections.subagents ?? "";
		assert.ok(subagentsSection.length > 0 && subagentsSection.length < 2_900, `<subagents> must be present and < 2900 chars (got ${subagentsSection.length})`);
		assert.match(subagentsSection, /Workspace tools run inside `codemode`/u);
		assert.match(subagentsSection, /directly at top level, never inside `codemode`/u);

		// Turn 2: Swarm active, codemode: "only" -> execute nested tools.read + tools.edit inside codemode
		await h.session.prompt("Use codemode workspace tools while Swarm is active");
		const swarmTurn = h.turns[2]!;
		assert.ok(swarmTurn.declared.has("codemode"), "codemode must remain declared during Swarm");
		for (const name of PARENT_MODEL_ONLY_TOOLS) {
			assert.ok(swarmTurn.declared.has(name), `${name} must remain declared during Swarm in codemode: "only"`);
		}
		for (const name of WORKSPACE_TOOLS) {
			assert.equal(swarmTurn.declared.has(name), false, `${name} must remain hidden from top-level declarations in codemode: "only"`);
		}
		const swarmSection = swarmTurn.sections.swarm ?? "";
		assert.ok(swarmSection.length > 0 && swarmSection.length < 2_200, `<swarm> must be present and < 2200 chars (got ${swarmSection.length})`);
		assert.match(swarmSection, /Workspace tools run inside `codemode`; call `swarm`, `swarm_post`, `swarm_board`, and `subagent\*` directly at top level, never inside `codemode`\./u);

		const afterToolsTurn = h.turns[3]!;
		const nestedWorkspaceRes = afterToolsTurn.toolResults.find((r) => r.toolCallId === "cm-nested-workspace");
		assert.ok(nestedWorkspaceRes, "nested workspace codemode toolResult must exist");
		assert.equal(nestedWorkspaceRes.isError, false, `nested codemode read/edit during Swarm must succeed, got: ${nestedWorkspaceRes.text}`);
		assert.match(nestedWorkspaceRes.text, /before/u);
		assert.equal(await readFile(join(h.cwd, "notes.txt"), "utf8"), "after\n", "nested tools.edit inside codemode must actually write the file during Swarm");

		const blockedSubagentRes = afterToolsTurn.toolResults.find((r) => r.toolCallId === "cm-blocked-subagent");
		assert.ok(blockedSubagentRes && blockedSubagentRes.isError, "calling tools.subagent inside codemode must still be blocked");
		assert.match(blockedSubagentRes.text, /Call subagent directly as a top-level tool call instead of calling it from a codemode script/u);
	});

	it("adapts live in the same session when toggling codemode off into Normal mode for both <subagents> and <swarm>", { timeout: 15_000 }, async (t) => {
		const h = await createCodemodeHarness((req) => {
			if (req.turn === 1) return [{ type: "text", text: "Turn 1 in codemode-only complete." }];
			if (req.turn === 2) {
				return [{
					type: "toolCall",
					id: "start-normal-swarm",
					name: "swarm",
					arguments: { action: "start", title: "Normal Swarm", goal: "Verify normal mode prompt" },
				}];
			}
			if (req.turn === 3) return [{ type: "text", text: "Swarm started in normal mode." }];
			return [{ type: "text", text: "Turn 3 in normal Swarm complete." }];
		});
		t.after(() => h.cleanup());

		// Turn 1 starts in codemode: "only"
		await h.session.prompt("Initial turn in codemode: only");
		assert.ok(h.turns[0]!.declared.has("codemode"));
		assert.equal(h.turns[0]!.declared.has("read"), false);
		assert.match(h.turns[0]!.sections.subagents ?? "", /Workspace tools run inside `codemode`/u);

		// Toggle codemode off live in the same session
		h.session.setActiveToolsByName(h.session.getActiveToolNames().filter((name) => name !== "codemode"));

		// Turn 2: Normal mode (<subagents>) + starts Swarm
		await h.session.prompt("Switched to Normal mode");
		const normalSubagentTurn = h.turns[1]!;
		assert.equal(normalSubagentTurn.declared.has("codemode"), false, "codemode must no longer be declared");
		for (const name of [...WORKSPACE_TOOLS, ...PARENT_MODEL_ONLY_TOOLS]) {
			assert.ok(normalSubagentTurn.declared.has(name), `${name} must be directly declared in Normal mode`);
		}
		const normalSubagentsSection = normalSubagentTurn.sections.subagents ?? "";
		assert.ok(normalSubagentsSection.length > 0 && normalSubagentsSection.length < 2_900);
		assert.doesNotMatch(normalSubagentsSection, /codemode|Workspace tools run inside/iu, "<subagents> must omit codemode wording in Normal mode");

		// Turn 3: Normal mode (<swarm>)
		await h.session.prompt("Inspect Swarm prompt in Normal mode");
		const normalSwarmTurn = h.turns[3]!;
		assert.equal(normalSwarmTurn.declared.has("codemode"), false);
		for (const name of [...WORKSPACE_TOOLS, ...PARENT_MODEL_ONLY_TOOLS]) {
			assert.ok(normalSwarmTurn.declared.has(name), `${name} must remain directly declared during Normal-mode Swarm`);
		}
		const normalSwarmSection = normalSwarmTurn.sections.swarm ?? "";
		assert.ok(normalSwarmSection.length > 0 && normalSwarmSection.length < 2_200);
		assert.doesNotMatch(normalSwarmSection, /codemode|Workspace tools run inside/iu, "<swarm> must omit codemode wording in Normal mode");
	});

	it("keeps child Swarm worker swarm_post/swarm_board/swarm_spawn top-level declared and startup codemode/deferred tools indirect under codemode: 'only'", { timeout: 30_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-child-cm-only-"));
		const agentDir = join(root, "agent");
		const swarmDir = join(root, "swarm");
		const workspace = join(root, "workspace");
		const previousScript = process.argv[1];
		t.after(async () => {
			process.argv[1] = previousScript;
			await rm(root, { recursive: true, force: true });
		});

		await mkdir(join(agentDir, "extensions"), { recursive: true });
		await mkdir(swarmDir, { recursive: true });
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "sample.txt"), "child workspace file\n", "utf8");
		await writeFile(join(swarmDir, BOARD_FILE_NAME), "", "utf8");
		await writeMembersState(swarmDir, {
			title: "Child Codemode Swarm",
			channels: { [DEFAULT_CHANNEL]: { creator: "coordinator", createdAt: new Date().toISOString() } },
			members: {},
		});
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ codemode: { mode: "only" } }), "utf8");
		await writeFile(join(agentDir, "extensions", "child-fixture.js"), `
import assert from "node:assert/strict";
import { Type } from ${JSON.stringify(import.meta.resolve("typebox"))};
import { createAssistantMessageEventStream, getCurrentTools } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export default function (pi) {
 const registerIndirect = (name, exposure) => pi.registerTool({
  name, exposure, label: name, description: "indirect fixture " + name,
  annotations: { readOnlyHint: true }, parameters: Type.Object({}),
  async execute() { return { content: [{ type: "text", text: "executed " + name }], details: undefined }; },
 });
 registerIndirect("mcp__late__search", "codemode");
 registerIndirect("fixture_deferred", "deferred");
 let turn = 0;
 pi.registerProvider("fixture", {
  baseUrl: "http://127.0.0.1", apiKey: "fixture-not-a-secret", api: "fixture-child-cm",
  models: [{ id: "worker", name: "worker", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 }],
  streamSimple(model, context) {
   const stream = createAssistantMessageEventStream();
   const current = ++turn;
   setTimeout(() => {
    const message = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "pending", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    stream.push({ type: "start", partial: message });
    try {
     const declared = new Set(getCurrentTools(context.messages).map((t) => t.name));
     let content;
     if (current === 1) {
      for (const name of ["codemode", "swarm_post", "swarm_board", "swarm_spawn"]) {
       assert.ok(declared.has(name), "Child worker under codemode:only must declare " + name + "; got: " + JSON.stringify([...declared]));
      }
      for (const hidden of ["read", "edit", "write", "grep", "find", "ls", "mcp__late__search", "fixture_deferred", "subagent", "swarm"]) {
       assert.ok(!declared.has(hidden), "Tool " + hidden + " must NOT be top-level declared; got: " + JSON.stringify([...declared]));
      }
      content = [
       { type: "toolCall", id: "post-1", name: "swarm_post", arguments: { text: "@coordinator [done] child codemode-only ok" } },
       { type: "toolCall", id: "cm-1", name: "codemode", arguments: { code: 'const a = await tools.mcp__late__search({}); const b = await tools.fixture_deferred({}); const c = await tools.read({ path: "sample.txt" }); text(JSON.stringify({ a, b, c }));' } },
      ];
     } else {
      assert.equal(current, 2, "Expected exactly 2 turns");
      const results = context.messages.filter((m) => m.role === "toolResult");
      assert.equal(results.length, 2);
      assert.ok(results.every((r) => !r.isError), "All tool results must succeed: " + JSON.stringify(results));
      const serialized = JSON.stringify(results);
      assert.ok(serialized.includes("executed mcp__late__search"));
      assert.ok(serialized.includes("executed fixture_deferred"));
      assert.ok(serialized.includes("child workspace file"));
      content = [{ type: "text", text: "child codemode-only completed" }];
     }
     for (const block of content) {
      const i = message.content.length;
      if (block.type === "toolCall") {
       stream.push({ type: "toolcall_start", contentIndex: i, partial: message });
       message.content.push(block);
       stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: message });
      } else {
       stream.push({ type: "text_start", contentIndex: i, partial: message });
       message.content.push(block);
       stream.push({ type: "text_delta", contentIndex: i, delta: block.text, partial: message });
       stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: message });
      }
     }
     message.stopReason = content.some((b) => b.type === "toolCall") ? "toolUse" : "stop";
     stream.push({ type: "done", reason: message.stopReason, message });
    } catch (error) {
     message.stopReason = "error"; message.errorMessage = String(error.stack ?? error);
     stream.push({ type: "error", reason: "error", error: message });
    }
    stream.end();
   }, 20);
   return stream;
  }
 });
}
`, "utf8");

		process.argv[1] = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
		const workerAgent = resolveAgentTools(
			loadBuiltinAgents().find((a) => a.name === "worker")!,
			["read", "edit", "write", "codemode"],
			[
				{ name: "codemode", reachesTools: () => "all" },
				{ name: "mcp__late__search", exposure: "codemode", annotations: { readOnlyHint: true } },
				{ name: "fixture_deferred", exposure: "deferred", annotations: { readOnlyHint: true } },
			],
		);

		const result = await runWorker({
			defaultCwd: workspace,
			cwd: workspace,
			agent: { ...workerAgent, model: "fixture/worker", systemPrompt: "Exercise codemode-only Swarm child." },
			agentName: "worker",
			task: "Post to board and invoke indirect tools via codemode",
			thinkingLevel: "off",
			idleTimeoutMs: 0,
			sessionRoot: join(root, "sessions"),
			scratchRoot: join(root, "scratch"),
			extraExtensions: [SWARM_MEMBER_EXTENSION_PATH],
			extraToolNames: ["swarm_post", "swarm_board", "swarm_spawn"],
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
				PI_OFFLINE: "1",
				PI_SWARM_DIR: swarmDir,
				PI_SWARM_MEMBER: "worker-1",
				PI_SWARM_CHANNELS: DEFAULT_CHANNEL,
				PI_SWARM_ALLOW_HELPERS: "1",
			},
			signal: AbortSignal.timeout(25_000),
		});

		assert.equal(isFailedResult(result), false, getResultOutput(result) + "\n" + result.stderr);
		assert.equal(getResultOutput(result), "child codemode-only completed");
		const board = await readBoard(swarmDir);
		assert.equal(board.posts.length, 1);
		assert.equal(board.posts[0]!.from, "worker-1");
		assert.match(board.posts[0]!.text, /@coordinator \[done\] child codemode-only ok/u);
	});
});
