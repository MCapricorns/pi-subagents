import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import registerExtension from "../index.ts";
import { RunControl } from "../src/agents/runner.ts";
import { createRuntime, stopThreads, type SubagentThread } from "../src/agents/runtime.ts";
import { DEFAULT_CONFIG, resolveDispatchModelRoute } from "../src/core/config.ts";
import { MonitorStore, monitor, summarizeRoleSpend } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { buildMentionSuggestions, parseDirectMention } from "../src/ui/mentions.ts";
import { SubagentsPanelComponent, type SubagentsPanelActions } from "../src/ui/panel.ts";

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	bg: (_color: string, text: string) => text,
} as unknown as Theme;

const mockKeys = {
	matches(data: string, action: string): boolean {
		if (action === "tui.select.up") return data === "\x1b[A" || matchesKey(data, Key.up);
		if (action === "tui.select.down") return data === "\x1b[B" || matchesKey(data, Key.down);
		if (action === "tui.select.confirm") return data === "\r" || data === "\n" || matchesKey(data, Key.enter);
		if (action === "tui.select.cancel") return data === "\x1b" || matchesKey(data, Key.escape);
		if (action === "tui.select.pageUp") return matchesKey(data, Key.pageUp);
		if (action === "tui.select.pageDown") return matchesKey(data, Key.pageDown);
		return false;
	},
} as unknown as KeybindingsManager;

function makeModel(provider: string, id: string, reasoning = true): Model<Api> {
	return {
		id, name: id, api: "openai-responses", provider, baseUrl: "https://example.test",
		reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 8_192,
	};
}

function makeThread(partial: Partial<SubagentThread> & Pick<SubagentThread, "id" | "agentName" | "task" | "state">): SubagentThread {
	return {
		durableId: `feat-${partial.id}`,
		cwd: process.cwd(),
		executionCwd: process.cwd(),
		isolation: "shared",
		control: new RunControl(partial.task),
		generationCompletion: Promise.resolve(),
		lifecycleVersion: 0,
		elapsedMs: 1_500,
		finalizeIsolation: async () => undefined,
		...partial,
	};
}

async function createTempDir(t: TestContext, prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 });

describe("direct @mention routing and autocomplete", () => {
	it("routes @#runId to addressable runs and @main through, ignoring files, unknown ids, and terminal runs", () => {
		const threads = new Map<number, SubagentThread>([
			[5, makeThread({ id: 5, agentName: "worker", task: "Edit a.ts", state: "running" })],
			[6, makeThread({ id: 6, agentName: "researcher", task: "Look up b.ts", state: "completed" })],
			[7, makeThread({ id: 7, agentName: "worker", task: "Broken", state: "failed" })],
		]);
		assert.deepEqual(parseDirectMention("@#5 pause and check tests", threads), { kind: "run", runId: 5, message: "pause and check tests" });
		assert.deepEqual(parseDirectMention("@#6 now check c.ts", threads), { kind: "run", runId: 6, message: "now check c.ts" });
		assert.deepEqual(parseDirectMention("@main explain this", threads), { kind: "main", text: "explain this" });
		assert.equal(parseDirectMention("@#7 retry", threads), undefined, "terminal runs are not addressable");
		assert.equal(parseDirectMention("@#99 hello", threads), undefined, "unknown ids fall through to main");
		assert.equal(parseDirectMention("@all stop", threads), undefined, "member-style mentions no longer route");
		assert.equal(parseDirectMention("@src/a.ts looks odd", threads), undefined);
		assert.equal(parseDirectMention("plain text with @#5 inside", threads), undefined, "only a leading mention routes");

		const suggestions = buildMentionSuggestions("@", threads);
		assert.deepEqual(suggestions.map((s) => s.value), ["@#5", "@#6", "@main"]);
		assert.deepEqual(buildMentionSuggestions("@#6", threads).map((s) => s.value), ["@#6"]);
		assert.deepEqual(buildMentionSuggestions("@6", threads).map((s) => s.value), ["@#6"]);
		assert.deepEqual(buildMentionSuggestions("@m", threads).map((s) => s.value), ["@main"]);
		assert.deepEqual(parseDirectMention(`${suggestions[0]!.value} pause and check tests`, threads), { kind: "run", runId: 5, message: "pause and check tests" }, "every suggested mention routes through parseDirectMention");
		assert.match(suggestions[1]!.description ?? "", /follow-up · researcher · completed/u);
		assert.deepEqual(buildMentionSuggestions("@z", threads), []);
	});
});

describe("Alt+S panel", () => {
	const recorder = () => {
		const calls: Array<Record<string, unknown>> = [];
		const actions: SubagentsPanelActions = {
			listModels: () => [{ value: "default", label: "Follow main", thinking: ["medium"] }],
			dispatch: async (input) => { calls.push({ ...input }); return "ok"; },
			stopRun: async (runId) => { calls.push({ stop: runId }); return `Stopped #${runId}.`; },
		};
		return { calls, actions };
	};

	it("counts hidden Recovery Patch lines against the whole patch, not the 64 KiB preview", async (t) => {
		const dir = await createTempDir(t, "pi-panel-big-patch-");
		const patchPath = join(dir, "changes.patch"), total = 2_000;
		await writeFile(patchPath, Array.from({ length: total }, (_, i) => `+const value${i} = "${"x".repeat(60)}";`).join("\n") + "\n", "utf8");
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix src/a.ts", "openai/gpt-mini", "low", "worktree");
		store.setStatus(id, "failed");
		const threads = new Map<number, SubagentThread>([[id, makeThread({
			id, agentName: "worker", task: "Fix src/a.ts", state: "failed", isolation: "worktree",
			lastResult: { agent: "worker", task: "Fix src/a.ts", exitCode: 1, messages: [], stderr: "", usage: emptyUsage(), isolation: "worktree", integrationStatus: "retained", integrationApplied: false, integrationPatchPath: patchPath },
		})]]);
		const tui = { requestRender: () => undefined, terminal: { rows: 30 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, tui, plainTheme, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());
		panel.handleInput("\r");
		panel.handleInput("G");
		const out = panel.render(120).join("\n");
		assert.match(out, new RegExp(`${total - 120} more patch lines`, "u"));
		assert.doesNotMatch(out, /truncated at 64 KiB/u, "the preview truncation note must not render as a diff line");
	});

	it("renders a colorized Recovery Patch preview and the spend ledger", async (t) => {
		const dir = await createTempDir(t, "pi-panel-patch-");
		const patchPath = join(dir, "changes.patch");
		await writeFile(patchPath, "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n--- a/x\n+++ b/x\n", "utf8");
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix src/a.ts", "openai/gpt-mini", "low", "worktree");
		store.setStatus(id, "failed");
		store.setUsage(id, { ...emptyUsage(), input: 1_000, output: 200, cost: 0.01 });
		const threads = new Map<number, SubagentThread>([[id, makeThread({
			id, agentName: "worker", task: "Fix src/a.ts", state: "failed", isolation: "worktree",
			lastResult: { agent: "worker", task: "Fix src/a.ts", exitCode: 1, messages: [], stderr: "", usage: { ...emptyUsage(), input: 1_000, output: 200, cost: 0.01 }, model: "openai/gpt-mini", isolation: "worktree", integrationStatus: "retained", integrationApplied: false, integrationPatchPath: patchPath },
		})]]);
		const ansi = { fg: (c: string, s: string) => `<${c}:${s}>`, bold: (s: string) => `*${s}*`, bg: (_c: string, s: string) => s } as unknown as Theme;
		const tui = { requestRender: () => undefined, terminal: { rows: 60, cols: 120 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, tui, ansi, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());
		assert.match(panel.render(100).join("\n"), /Spend: worker \(openai\/gpt-mini\): 1 run, ↑1\.0k ↓200 \$0\.0100/u);
		panel.handleInput("\r"); panel.handleInput("\r"); panel.render(120); panel.handleInput("G");
		const detail = panel.render(120).join("\n");
		assert.match(detail, /<success:  \+const a = 2;>/u);
		assert.match(detail, /<error:  -const a = 1;>/u);
		assert.match(detail, /<accent:  @@ -1 \+1 @@>/u);
		assert.match(detail, /<accent:  Recovery Patch \*>|<accent:\*Recovery Patch \*>/u);
	});

	it("steers a queued run through the model picker and rejects retired runs", async (t) => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix parser", "openai/gpt-5", "high", "shared");
		store.setStatus(id, "queued");
		const thread = makeThread({ id, agentName: "worker", task: "Fix parser", state: "queued" });
		const threads = new Map<number, SubagentThread>([[id, thread]]);
		const { calls, actions } = recorder();
		const tui = { requestRender: () => undefined, terminal: { rows: 16 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, tui, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => panel.dispose());
		panel.handleInput("m");
		assert.match(panel.render(100).join("\n"), /steer #1/u);
		panel.handleInput("\r");
		assert.match(panel.render(100).join("\n"), /steer #1:/u);
		for (const ch of "start with tests") panel.handleInput(ch);
		panel.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(calls, [{ runId: id, agent: "worker", task: "start with tests" }]);
		thread.retired = true;
		panel.handleInput("m");
		assert.match(panel.render(100).join("\n"), /new worker run/u, "a retired run is not addressable, so the picker offers a new run instead");
	});
});

describe("role spend ledger", () => {
	it("groups runs by role and model with tokens and cost", () => {
		const spend = summarizeRoleSpend([
			{ role: "worker", model: "test/cheap", usage: { ...emptyUsage(), input: 2_000, output: 500, cost: 0.002 } },
			{ role: "worker", model: "test/cheap", usage: { ...emptyUsage(), input: 1_000, output: 100, cost: 0.001 } },
			{ role: "verifier", model: "test/strong", usage: { ...emptyUsage(), input: 3_000, output: 300, cost: 0.01 } },
		]);
		assert.match(spend, /worker \(test\/cheap\): 2 runs, ↑3\.0k ↓600 \$0\.0030/u);
		assert.match(spend, /verifier \(test\/strong\): 1 run, ↑3\.0k ↓300 \$0\.0100/u);
		assert.match(spend, /\| total ↑6\.0k ↓900 \$0\.0130$/u);
		assert.equal(summarizeRoleSpend([]), "", "empty input yields no ledger row");
	});
});

describe("audit regressions and pi.events lifecycle bus", () => {
	it("lets an explicit picker pin use the main model even when /scoped-models excludes ctx.model", () => {
		const main = makeModel("providerA", "main-model");
		const scoped = makeModel("providerB", "other-model");
		const ctx = { model: main, scopedModels: [{ model: scoped, thinkingLevel: "medium" as const }], modelRegistry: { getAvailable: () => [main, scoped] } } as unknown as ExtensionContext;
		const agent: { name: string; model?: string } = { name: "researcher" };
		const blocked = resolveDispatchModelRoute(agent, DEFAULT_CONFIG, ctx, { model: "providerA/other-model", thinking: "high" });
		assert.ok(blocked.error, "explicit pin outside /scoped-models stays blocked");
		const allowed = resolveDispatchModelRoute(agent, DEFAULT_CONFIG, ctx, { model: "providerA/main-model", thinking: "high" });
		assert.equal(allowed.error, undefined, "the main model is always a valid explicit pick");
		assert.equal(allowed.agent.model, "providerA/main-model");
		assert.equal(allowed.thinkingLevel, "high");
	});

	it("emits run_settled(cancelled) on stop and discards active worktrees on shutdown", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-audit-reg-"));
		const configPath = join(root, "pi-subagents.json");
		const subagentsRoot = getSubagentsRoot(configPath);
		const emitted: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			on: () => undefined,
			getActiveTools: () => [],
			getAllTools: () => [],
			sendMessage: () => undefined,
			events: { emit: (channel: string, data: unknown) => emitted.push({ channel, data }), on: () => () => undefined },
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, configPath);
		t.after(async () => {
			await runtime.shutdown();
			monitor.clear();
			await rm(subagentsRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});

		runtime.threads.set(98, makeThread({ id: 98, agentName: "researcher", task: "Cancelled run", state: "running" }));
		await stopThreads(runtime, [98], "User stopped");
		assert.ok(emitted.some((e) => e.channel === "pi-subagents:run_settled" && (e.data as { runId?: number; status?: string }).runId === 98 && (e.data as { status?: string }).status === "cancelled"));

		let discarded = 0;
		const wtDir = join(root, "wt-temp");
		await mkdir(wtDir, { recursive: true });
		runtime.threads.set(99, makeThread({
			id: 99, agentName: "worker", task: "In-flight", state: "running", isolation: "worktree",
			worktree: {
				originalCwd: root, originalRoot: root, cwd: wtDir, worktreePath: wtDir, tempDir: wtDir, patchPath: join(wtDir, "changes.patch"), head: "abc",
				state: "active",
				discard: async () => { discarded++; await rm(wtDir, { recursive: true, force: true }); },
				finalize: async () => { throw new Error("shutdown must not finalize unfinished worktrees"); },
			},
		}));
		await runtime.shutdown();
		assert.equal(discarded, 1, "active plain worktree is discarded on runtime.shutdown");
		assert.equal(existsSync(wtDir), false);
	});

	it("registers commands and routes @main through the extension entry point", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-ext-feat-"));
		const subagentsRoot = getSubagentsRoot(join(root, "pi-subagents.json"));
		const prev = { agentDir: process.env.PI_CODING_AGENT_DIR, depth: process.env.PI_SUBAGENT_DEPTH };
		process.env.PI_CODING_AGENT_DIR = root;
		delete process.env.PI_SUBAGENT_DEPTH;
		const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
		const inputHandlers: Array<(event: any, ctx: any) => Promise<any>> = [];
		const shutdownHandlers: Array<(event: any, ctx: any) => Promise<any>> = [];
		const pi = {
			on: (ev: string, fn: any) => {
				if (ev === "input") inputHandlers.push(fn);
				if (ev === "session_shutdown") shutdownHandlers.push(fn);
			},
			registerCommand: (name: string, cmd: { handler: any }) => commands.set(name, cmd.handler),
			registerMessageRenderer: () => undefined,
			registerEntryRenderer: () => undefined,
			registerTool: () => undefined,
			getActiveTools: () => ["read"],
			getAllTools: () => [],
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		t.after(async () => {
			for (const h of shutdownHandlers) await h({}, { mode: "print", ui: {} });
			monitor.clear();
			if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
			if (prev.depth === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = prev.depth;
			await rm(subagentsRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});
		registerExtension(pi);

		assert.deepEqual([...commands.keys()], ["subagents-setup"]);
		const ctx = { cwd: root, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } };
		const res = await inputHandlers[0]!({ text: "@main explain this", source: "interactive" }, ctx);
		assert.deepEqual(res, { action: "transform", text: "explain this" });
	});

	it("routes Alt+S model options accurately across Follow main/worker and falls back to shared outside Git", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-ext-panel-actions-"));
		const configPath = join(root, "pi-subagents.json");
		const subagentsRoot = getSubagentsRoot(configPath);
		const prev = { agentDir: process.env.PI_CODING_AGENT_DIR, depth: process.env.PI_SUBAGENT_DEPTH, script: process.argv[1] };
		process.env.PI_CODING_AGENT_DIR = root;
		delete process.env.PI_SUBAGENT_DEPTH;
		const mainModel = makeModel("provider", "main");
		const workerModel = makeModel("provider", "worker");
		await writeFile(configPath, JSON.stringify({
			...DEFAULT_CONFIG,
			worker: { model: "provider/worker", thinking: "low" },
			verifier: { model: "main" },
		}), "utf8");
		const child = join(root, "child.mjs");
		await writeFile(child, `
const send = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
	buf += c;
	for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
		const cmd = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
		if (cmd.type !== "prompt") continue;
		send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
		send({ type: "agent_start" });
		send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
		send({ type: "agent_settled", aborted: false });
	}
});`, "utf8");
		process.argv[1] = child;
		let shortcutHandler: ((ctx: ExtensionContext) => Promise<void>) | undefined;
		const shutdownHandlers: Array<(event: any, ctx: any) => Promise<any>> = [];
		let capturedActions: SubagentsPanelActions | undefined;
		const pi = {
			on: (ev: string, fn: any) => { if (ev === "session_shutdown") shutdownHandlers.push(fn); },
			registerCommand: () => undefined,
			registerShortcut: (key: string, s: { handler: (ctx: ExtensionContext) => Promise<void> }) => { if (key === "alt+s") shortcutHandler = s.handler; },
			registerMessageRenderer: () => undefined,
			registerEntryRenderer: () => undefined,
			registerTool: () => undefined,
			getActiveTools: () => ["read"],
			getAllTools: () => [],
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		t.after(async () => {
			process.argv[1] = prev.script;
			for (const h of shutdownHandlers) await h({}, { mode: "print", ui: {} });
			monitor.clear();
			if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
			if (prev.depth === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = prev.depth;
			await rm(subagentsRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});
		registerExtension(pi);
		assert.ok(shortcutHandler);
		const nonGitCwd = join(root, "non-git-workspace");
		await mkdir(nonGitCwd, { recursive: true });
		const ctx = {
			cwd: nonGitCwd, mode: "tui", hasUI: true, model: mainModel, scopedModels: [],
			modelRegistry: { getAvailable: () => [mainModel, workerModel] },
			ui: {
				notify: () => undefined,
				custom: async (factory: any) => {
					const comp = factory({ requestRender() {} }, plainTheme, mockKeys, () => undefined);
					capturedActions = (comp as any).actions;
					comp.dispose();
				},
			},
		} as unknown as ExtensionContext;
		await shortcutHandler(ctx);
		assert.ok(capturedActions);

		// Worker is pinned to provider/worker at low thinking: Follow main resolves to provider/main, while the saved worker row is "default" at low thinking.
		const workerOptions = await capturedActions.listModels("worker");
		assert.equal(workerOptions[0]?.value, "provider/main", "non-saved Follow main pins to main instead of collapsing to default");
		assert.equal(workerOptions[1]?.value, "default", "the saved pinned model is the default row");
		assert.match(workerOptions[1]?.label ?? "", /\(current\)$/u);
		assert.deepEqual(workerOptions[1]?.thinking, ["low"], "the saved row displays its configured thinking level");

		// Verifier is set to "main": Follow worker resolves to provider/worker, while Follow main is "default" (current).
		const verifierOptions = await capturedActions.listModels("verifier");
		assert.equal(verifierOptions[0]?.value, "provider/worker", "non-saved Follow worker pins to worker's model");
		assert.equal(verifierOptions[1]?.value, "default", "Verifier Follow main ('main') is recognized as the saved default");
		assert.match(verifierOptions[1]?.label ?? "", /Follow main.*\(current\)$/u);

		// Dispatching a new worker from Alt+S in a non-Git folder falls back automatically to shared instead of failing worktree creation.
		const startedMsg = await capturedActions.dispatch({ agent: "worker", task: "Touch note.txt" });
		assert.match(String(startedMsg), /^Started #\d+ worker\.$/u);
	});
});
