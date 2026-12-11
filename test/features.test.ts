import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Key, matchesKey, visibleWidth, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import registerExtension from "../index.ts";
import { createDispatchCore } from "../src/agents/dispatcher.ts";
import { RunControl } from "../src/agents/runner.ts";
import { createRuntime, stopThreads, type SubagentThread } from "../src/agents/runtime.ts";
import { DEFAULT_CONFIG, resolveDispatchModelRoute } from "../src/core/config.ts";
import { MonitorStore, monitor, summarizeRoleSpend } from "../src/core/monitor.ts";
import { getRecoveryManifestPath } from "../src/storage/cleanup.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { appendBoardPost } from "../src/swarm/board.ts";
import { createSwarmController, type SwarmSnapshot } from "../src/swarm/controller.ts";
import { runDoctor } from "../src/ui/doctor.ts";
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

describe("direct @mention routing and autocomplete", () => {
	const activeSwarm: SwarmSnapshot = {
		active: true,
		title: "Parser rewrite",
		done: false,
		head: 2,
		coordinatorLastReadSeq: 2,
		unreadByCoordinator: 0,
		channels: {
			main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" },
			api: { creator: "coordinator", topic: "HTTP endpoints", createdAt: "2026-01-01T00:00:00.000Z" },
			old: { creator: "coordinator", archived: true, createdAt: "2026-01-01T00:00:00.000Z" },
		},
		threads: [],
		members: [
			{ name: "parser", role: "worker", state: "working", cwd: process.cwd(), isolation: "worktree", channels: ["main"], brief: "b", lastReadSeq: 1, lastPostSeq: 0, unread: 0 },
			{ name: "audit-1", role: "researcher", state: "waiting", cwd: process.cwd(), isolation: "shared", channels: ["main"], brief: "b", lastReadSeq: 1, lastPostSeq: 0, unread: 0 },
			{ name: "retired-one", role: "worker", state: "retired", cwd: process.cwd(), isolation: "shared", channels: ["main"], brief: "b", lastReadSeq: 1, lastPostSeq: 0, unread: 0 },
		],
	};

	it("routes active Swarm members, shard prefixes, @all, @#channel, plain @#runId, and @main while ignoring files and unknown handles", () => {
		const threads = new Map<number, SubagentThread>([
			[3, makeThread({ id: 3, agentName: "worker", task: "Fix cache", state: "running" })],
			[4, makeThread({ id: 4, agentName: "researcher", task: "Map auth", state: "completed" })],
			[5, makeThread({ id: 5, agentName: "worker", task: "Swarm run", state: "running" })],
			[6, makeThread({ id: 6, agentName: "worker", task: "Queued run", state: "queued" })],
			[7, makeThread({ id: 7, agentName: "worker", task: "Failed run", state: "failed" })],
			[8, makeThread({ id: 8, agentName: "worker", task: "Stopped run", state: "stopped" })],
		]);
		const state = { swarm: activeSwarm, isSwarmRun: (id: number) => id === 5, threads };

		assert.deepEqual(parseDirectMention("@main keep this in main", state), { kind: "main", text: "keep this in main" });
		assert.deepEqual(parseDirectMention("@parser handle empty input", state), { kind: "swarm", text: "@parser handle empty input", targetLabel: "@parser" });
		assert.deepEqual(parseDirectMention("@audit check auth", state), { kind: "swarm", text: "@audit check auth", targetLabel: "@audit" });
		assert.deepEqual(parseDirectMention("@all wrap up", state), { kind: "swarm", text: "@all wrap up", targetLabel: "@all" });
		assert.deepEqual(parseDirectMention("@#api check timeout", state), { kind: "swarm", channel: "api", text: "@#api check timeout", targetLabel: "#api" });
		assert.deepEqual(parseDirectMention("@#3 focus on git.ts", state), { kind: "run", runId: 3, message: "focus on git.ts" });
		assert.deepEqual(parseDirectMention("@#4 check callers too", state), { kind: "run", runId: 4, message: "check callers too" });
		assert.deepEqual(parseDirectMention("@#6 steer before start", state), { kind: "run", runId: 6, message: "steer before start" });

		// Must NOT intercept files, bare mentions, retired members, archived channels, Swarm-owned run IDs, failed/stopped runs, or mid-sentence mentions.
		for (const passthrough of [
			"@src/index.ts explain this",
			"@parser",
			"@retired-one hello",
			"@#old hello",
			"@#5 hello",
			"@#7 retry failed",
			"@#8 retry stopped",
			"@unknown hello",
			"hey @parser check this",
		]) {
			assert.equal(parseDirectMention(passthrough, state), undefined, passthrough);
		}
	});

	it("builds filtered @mention autocomplete suggestions for Swarm targets and live/completed plain runs", () => {
		const threads = new Map<number, SubagentThread>([
			[2, makeThread({ id: 2, agentName: "worker", task: "Fix src/cache.ts", state: "running" })],
		]);
		const state = { swarm: activeSwarm, isSwarmRun: () => false, threads };
		const all = buildMentionSuggestions("@", state);
		const parserItem = all.find((i) => i.label === "@parser");
		assert.ok(parserItem && parserItem.value === "@parser", "emits value without trailing space so Pi autocomplete does not insert double spaces");
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const applied = provider.applyCompletion(["@par"], 0, 4, parserItem!, "@par");
		assert.equal(applied.lines[0], "@parser ");
		assert.ok(all.some((i) => i.label === "@all"));
		assert.ok(all.some((i) => i.label === "@#api"));
		assert.ok(all.some((i) => i.label === "@#2"));
		assert.ok(all.some((i) => i.label === "@main"));
		assert.ok(!all.some((i) => i.label === "@retired-one"));
		assert.ok(!all.some((i) => i.label === "@#old"));

		const filtered = buildMentionSuggestions("@par", state);
		assert.deepEqual(filtered.map((i) => i.label), ["@parser"]);
	});
});

describe("/subagents-doctor diagnostics", () => {
	it("reports healthy config, model routing, Git worktree readiness, storage, and flags corrupt config/recovery", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-doctor-"));
		const configPath = join(root, "pi-subagents.json");
		const subagentsRoot = getSubagentsRoot(configPath);
		t.after(async () => {
			await rm(subagentsRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});
		await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG), "utf8");

		const main = makeModel("anthropic", "claude-sonnet");
		const pi = { getActiveTools: () => ["read", "edit", "codemode"], getAllTools: () => [{ name: "codemode", reachesTools: true }], getSettings: () => ({ codemode: { mode: "on" } }) };
		const ctx = { cwd: process.cwd(), model: main, scopedModels: [], modelRegistry: { getAvailable: () => [main] } } as unknown as ExtensionContext;

		const healthy = await runDoctor(pi, ctx, { configPath, threads: new Map() });
		assert.equal(healthy.level, "info", healthy.text);
		assert.match(healthy.text, /✓ Config:/u);
		assert.match(healthy.text, /✓ researcher: anthropic\/claude-sonnet/u);
		assert.match(healthy.text, /✓ verifier \(Swarm\): anthropic\/claude-sonnet/u);
		assert.match(healthy.text, /✓ Git worktree: ready/u);
		assert.match(healthy.text, /✓ Recovery: clean/u);
		assert.match(healthy.text, /codemode=on/u);

		// Non-Git cwd triggers warning about auto shared fallback.
		const nonGit = await runDoctor(pi, { ...ctx, cwd: root }, { configPath, threads: new Map() });
		assert.equal(nonGit.level, "warning");
		assert.match(nonGit.text, /⚠ Git worktree: unavailable/u);

		// Corrupt recovery manifest surfaces error level without deleting anything.
		const recPath = getRecoveryManifestPath(configPath);
		await mkdir(getSubagentsRoot(configPath), { recursive: true });
		await writeFile(recPath, JSON.stringify({ version: 1, records: [null] }), "utf8");
		const corruptRec = await runDoctor(pi, ctx, { configPath, threads: new Map() });
		assert.equal(corruptRec.level, "error");
		assert.match(corruptRec.text, /✗ Recovery:/u);
		await rm(recPath, { force: true });

		// Corrupt config surfaces error level.
		await writeFile(configPath, "{broken", "utf8");
		const badCfg = await runDoctor(pi, ctx, { configPath, threads: new Map() });
		assert.equal(badCfg.level, "error");
		assert.match(badCfg.text, /✗ Config:/u);
	});
});

describe("Alt+S panel interactive actions and telemetry", () => {
	it("shows usage telemetry in run/member detail, supports m inline composer, and double-x stop/retire confirmation", async (t) => {
		const dir = await createTempDir(t, "pi-panel-act-");
		await appendBoardPost(dir, { from: "coordinator", text: "@parser Own src/parser.ts", channel: "main" });

		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix parser", "openai/gpt-5", "high", "worktree");
		store.setStatus(id, "running");
		store.setUsage(id, { input: 4_000, output: 1_200, cacheRead: 2_000, cacheWrite: 0, cost: 0.0123, contextTokens: 0, turns: 3 });
		const threads = new Map<number, SubagentThread>([[id, makeThread({ id, agentName: "worker", task: "Fix parser", state: "running" })]]);

		const events: string[] = [];
		const actions: SubagentsPanelActions = {
			stopRun: async (runId) => { events.push(`stop:${runId}`); return `Stopped #${runId}.`; },
			steerRun: async (runId, msg) => { events.push(`steer:${runId}:${msg}`); return `Steered #${runId}.`; },
			retireMember: async (name) => { events.push(`retire:${name}`); return `Retired @${name}.`; },
			postToBoard: async (text, ch) => { events.push(`post:${ch ?? "main"}:${text}`); return "Posted #2."; },
		};
		const tui = { requestRender: () => undefined, terminal: { rows: 16 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, undefined, tui, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => panel.dispose());

		// Open run detail -> verify Usage row appears.
		panel.handleInput("\r");
		const detail = panel.render(100).join("\n");
		assert.match(detail, /Usage:\s+3 turns/u);
		assert.match(detail, /\$0\.0123/u);

		// Press m -> type message -> Enter submits via steerRun.
		panel.handleInput("m");
		for (const ch of "check edge case") panel.handleInput(ch);
		panel.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(events, ["steer:1:check edge case"]);

		// Press x once -> shows confirm banner; Esc cancels; press x twice -> invokes stopRun.
		panel.handleInput("x");
		const confirmLines = panel.render(80);
		assert.ok(confirmLines.every((l) => visibleWidth(l) <= 80));
		assert.match(confirmLines.join("\n"), /Press x again to stop #1/u);
		panel.handleInput("\x1b");
		assert.equal(events.length, 1, "Esc cancels confirmStop without stopping");
		panel.handleInput("x");
		panel.handleInput("x");
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(events, ["steer:1:check edge case", "stop:1"]);

		// Swarm mode: member detail telemetry, m post prefilled with @member, double-x retire.
		const snap: SwarmSnapshot = {
			active: true, title: "Demo", done: false, head: 1, coordinatorLastReadSeq: 1, unreadByCoordinator: 0,
			channels: { main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" } },
			threads: [],
			members: [{ name: "parser", role: "worker", state: "working", cwd: process.cwd(), isolation: "worktree", channels: ["main"], brief: "b", lastReadSeq: 1, lastPostSeq: 0, unread: 0, runId: id }],
		};
		const mockSwarm = { isActive: () => true, getSwarmDir: () => dir, getSnapshot: () => snap, subscribe: () => () => undefined, formatCompactStatus: () => "" };
		const swarmPanel = new SubagentsPanelComponent({ threads }, mockSwarm, tui, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => swarmPanel.dispose());
		swarmPanel.handleInput("3");
		swarmPanel.handleInput("\r");
		assert.match(swarmPanel.render(100).join("\n"), /x retire/u, "member detail shows retire hint");
		swarmPanel.handleInput("\x1b");
		swarmPanel.handleInput("m");
		for (const ch of "ping") swarmPanel.handleInput(ch);
		swarmPanel.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.equal(events.at(-1), "post:main:@parser ping");

		swarmPanel.handleInput("x");
		swarmPanel.handleInput("x");
		await new Promise((r) => setImmediate(r));
		assert.equal(events.at(-1), "retire:parser");
	});

	it("opens a Steer composer for a queued run on m and rejects retired runs", async (t) => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix parser", "openai/gpt-5", "high", "shared");
		store.setStatus(id, "queued");
		const thread = makeThread({ id, agentName: "worker", task: "Fix parser", state: "queued" });
		const threads = new Map<number, SubagentThread>([[id, thread]]);
		const events: string[] = [];
		const actions: SubagentsPanelActions = { steerRun: async (runId, msg) => { events.push(`steer:${runId}:${msg}`); return `Steered #${runId}.`; } };
		const tui = { requestRender: () => undefined, terminal: { rows: 16 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, undefined, tui, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => panel.dispose());
		panel.handleInput("m");
		assert.match(panel.render(100).join("\n"), /Steer #1:/u);
		for (const ch of "start with tests") panel.handleInput(ch);
		panel.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(events, ["steer:1:start with tests"]);
		thread.retired = true;
		panel.handleInput("m");
		assert.match(panel.render(100).join("\n"), /cannot accept a message right now/u);
	});

	it("counts hidden Recovery Patch lines against the whole patch, not the 64 KiB preview", async (t) => {
		const dir = await createTempDir(t, "pi-panel-big-patch-");
		const patchPath = join(dir, "changes.patch"), total = 2_000;
		await writeFile(patchPath, Array.from({ length: total }, (_, i) => `+const value${i} = "${"x".repeat(60)}";`).join("\n") + "\n", "utf8");
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix src/a.ts", "openai/gpt-mini", "low", "worktree");
		store.setStatus(id, "failed");
		const threads = new Map<number, SubagentThread>([[id, makeThread({
			id, agentName: "worker", task: "Fix src/a.ts", state: "failed", isolation: "worktree",
			lastResult: { agent: "worker", task: "Fix src/a.ts", exitCode: 1, messages: [], stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 }, isolation: "worktree", integrationStatus: "retained", integrationApplied: false, integrationPatchPath: patchPath },
		})]]);
		const tui = { requestRender: () => undefined, terminal: { rows: 30 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, undefined, tui, plainTheme, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());
		panel.handleInput("\r");
		panel.handleInput("G");
		const out = panel.render(120).join("\n");
		assert.match(out, new RegExp(`${total - 120} more patch lines`, "u"));
		assert.doesNotMatch(out, /truncated at 64 KiB/u, "the preview truncation note must not render as a diff line");
	});

	it("renders colorized Recovery Patch preview, Spend Ledger, and Verification badges in Alt+S panel", async (t) => {
		const dir = await createTempDir(t, "pi-panel-patch-");
		const patchPath = join(dir, "changes.patch");
		await writeFile(patchPath, "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n", "utf8");

		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix src/a.ts", "openai/gpt-mini", "low", "worktree");
		store.setStatus(id, "failed");
		store.setUsage(id, { input: 3_000, output: 800, cacheRead: 0, cacheWrite: 0, cost: 0.0045, contextTokens: 0, turns: 2 });
		const threads = new Map<number, SubagentThread>([[id, makeThread({
			id, agentName: "worker", task: "Fix src/a.ts", state: "failed", isolation: "worktree",
			lastResult: {
				agent: "worker", task: "Fix src/a.ts", exitCode: 1, messages: [], stderr: "conflict",
				usage: { input: 3_000, output: 800, cacheRead: 0, cacheWrite: 0, cost: 0.0045, contextTokens: 0, turns: 2 },
				model: "openai/gpt-mini", isolation: "worktree", integrationStatus: "retained", integrationApplied: false,
				integrationPatchPath: patchPath, integrationError: "3-way merge conflict",
			},
		})]]);
		const tui = { requestRender: () => undefined, terminal: { rows: 30 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, undefined, tui, plainTheme, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());

		// Normal list shows compact Spend line when runs have usage.
		const listOut = panel.render(100).join("\n");
		assert.match(listOut, /Spend:\s+worker \(openai\/gpt-mini\): 1 run, 2 turns/u);

		// Run detail renders Recovery Patch section with diff hunks inline.
		panel.handleInput("\r");
		panel.handleInput("G");
		const detailOut = panel.render(100).join("\n");
		assert.match(detailOut, /Recovery Patch/u);
		assert.match(detailOut, /\+const newVal = 2;/u);
		assert.match(detailOut, /-const oldVal = 1;/u);

		// Swarm overview renders verification badge and Spend breakdown.
		const spend = summarizeRoleSpend([
			{ role: "worker", model: "openai/gpt-mini", usage: { input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: 0.005, contextTokens: 0, turns: 4 } },
			{ role: "verifier", model: "anthropic/claude-opus", usage: { input: 5_000, output: 1_000, cacheRead: 0, cacheWrite: 0, cost: 0.025, contextTokens: 0, turns: 1 } },
		]);
		const snap: SwarmSnapshot = {
			active: true, title: "Auth audit", done: false, head: 3, coordinatorLastReadSeq: 3, unreadByCoordinator: 0,
			channels: { main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" } },
			threads: [], members: [], verificationState: "changes_requested", spend,
		};
		const mockSwarm = { isActive: () => true, getSwarmDir: () => dir, getSnapshot: () => snap, subscribe: () => () => undefined, formatCompactStatus: () => "" };
		const swPanel = new SubagentsPanelComponent({ threads }, mockSwarm, tui, plainTheme, mockKeys, () => undefined, store);
		t.after(() => swPanel.dispose());
		const ovChanges = swPanel.render(100).join("\n");
		assert.match(ovChanges, /⚠ changes requested/u);
		assert.match(ovChanges, /Spend/u);
		assert.match(ovChanges, /verifier \(anthropic\/claude-opus\)/u);
		snap.verificationState = "verified";
		assert.match(swPanel.render(100).join("\n"), /✓ verified/u);
	});
});

describe("true verifier sign-off gate and role spend ledger", () => {
	it("distinguishes verifier critique/rejection from explicit sign-off and computes Swarm spendSummary on end", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-verify-gate-"));
		const configPath = join(root, "pi-subagents.json");
		const subagentsRoot = getSubagentsRoot(configPath);
		const pi = {
			on: () => undefined, getActiveTools: () => [], getAllTools: () => [], sendMessage: () => undefined,
			events: { emit: () => undefined, on: () => () => undefined },
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, configPath);
		t.after(async () => {
			await runtime.shutdown();
			monitor.clear();
			await rm(subagentsRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		});

		let nextRun = 100;
		const launched: Array<{ runId: number; agent: string; onSettled?: (r: any) => void }> = [];
		const fakeDispatch = {
			setEnvironment: () => undefined,
			startBackground: async (agent: string, task: string, _cwd: string | undefined, _iso: any, opts: any) => {
				const runId = ++nextRun;
				launched.push({ runId, agent, onSettled: opts?.onSettled });
				const usage = { input: 2_000, output: 500, cacheRead: 0, cacheWrite: 0, cost: agent === "worker" ? 0.002 : 0.01, contextTokens: 0, turns: 1 };
				const res = { agent, task, exitCode: 0, messages: [], stderr: "", usage, model: agent === "worker" ? "test/cheap" : "test/strong", runId };
				runtime.threads.set(runId, makeThread({ id: runId, agentName: agent, task, state: "running", lastResult: res }));
				return { ...res, exitCode: -1 };
			},
		};
		const swarm = createSwarmController(pi, runtime, fakeDispatch);
		const ctx = { cwd: root, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext;
		await swarm.start(ctx, { title: "Verify Gate" });
		await swarm.addMember({ name: "builder", role: "worker", brief: "Implement feature", isolation: "shared" }, ctx);
		const dir = swarm.getSwarmDir()!;

		// Worker posts deliverable and settles.
		await appendBoardPost(dir, { from: "builder", text: "@verifier [done] Implemented feature." });
		const builderLaunch = launched[0]!;
		const builderRes = { ...runtime.threads.get(builderLaunch.runId)!.lastResult!, exitCode: 0 };
		runtime.registerRunResult(builderLaunch.runId, builderRes);
		builderLaunch.onSettled?.(builderRes);
		await new Promise((r) => setTimeout(r, 80));

		// Neutral status post from verifier does NOT count as sign-off.
		const verifierLaunch = launched.find((l) => l.agent === "researcher")!;
		assert.ok(verifierLaunch, "standing verifier launched");
		await appendBoardPost(dir, { from: "verifier", text: "@coordinator starting review of builder diff." });
		const vResNeutral = { ...runtime.threads.get(verifierLaunch.runId)!.lastResult!, exitCode: 0 };
		runtime.registerRunResult(verifierLaunch.runId, vResNeutral);
		verifierLaunch.onSettled?.(vResNeutral);
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(swarm.getSnapshot().verificationState, "unverified", "neutral verifier post must not approve");

		// Negated approval / worker-tagged post quoting [done] records changes_requested, never verified.
		await appendBoardPost(dir, { from: "verifier", text: "@builder your [done] claim is not approved — fix missing null check on line 42." });
		await swarm.reconcileBoard();
		await new Promise((r) => setTimeout(r, 80));

		assert.equal(swarm.getSnapshot().verificationState, "changes_requested");
		assert.match(swarm.getUnverifiedWorkerReason() ?? "", /requested changes/u);

		// Builder fixes and re-posts; verifier explicitly signs off with [done].
		const builderLaunch2 = launched.at(-1)!;
		await appendBoardPost(dir, { from: "builder", text: "@verifier [done] Added null check and tests." });
		const bRes2 = { ...runtime.threads.get(builderLaunch2.runId)!.lastResult!, exitCode: 0 };
		runtime.registerRunResult(builderLaunch2.runId, bRes2);
		builderLaunch2.onSettled?.(bRes2);
		await new Promise((r) => setTimeout(r, 80));

		const verifierLaunch2 = launched.at(-1)!;
		await appendBoardPost(dir, { from: "verifier", text: "@coordinator [done] Verified fix; all checks pass." });
		const vRes2 = { ...runtime.threads.get(verifierLaunch2.runId)!.lastResult!, exitCode: 0 };
		runtime.registerRunResult(verifierLaunch2.runId, vRes2);
		verifierLaunch2.onSettled?.(vRes2);
		await new Promise((r) => setTimeout(r, 80));

		assert.equal(swarm.getSnapshot().verificationState, "verified");
		assert.equal(swarm.getUnverifiedWorkerReason(), undefined);

		// Re-waking a worker after sign-off invalidates the prior approval immediately.
		await swarm.postAsCoordinator("@builder also tweak README", "main", ctx);
		assert.equal(swarm.getSnapshot().verificationState, "unverified", "new worker run invalidates prior approval");

		const ended = await swarm.end("Verified");
		assert.match(ended.spendSummary ?? "", /worker \(test\/cheap\)/u);
		assert.match(ended.spendSummary ?? "", /verifier \(test\/strong\)/u);
	});
});

describe("audit regressions and pi.events lifecycle bus", () => {
	it("H2: allows default Swarm verifier following main even when /scoped-models excludes ctx.model", () => {
		const main = makeModel("providerA", "main-model");
		const scoped = makeModel("providerB", "other-model");
		const ctx = { model: main, scopedModels: [{ model: scoped, thinkingLevel: "medium" as const }], modelRegistry: { getAvailable: () => [main, scoped] } } as unknown as ExtensionContext;
		const agent: { name: string; model?: string } = { name: "researcher" };
		const blocked = resolveDispatchModelRoute(agent, DEFAULT_CONFIG, ctx, { model: "providerA/main-model", thinking: "high" });
		assert.ok(blocked.error, "explicit pin outside /scoped-models stays blocked");
		const allowed = resolveDispatchModelRoute(agent, DEFAULT_CONFIG, ctx, { model: "providerA/main-model", thinking: "high", allowMainModel: true });
		assert.equal(allowed.error, undefined, "allowMainModel permits main-following verifier");
		assert.equal(allowed.agent.model, "providerA/main-model");
	});

	it("H3 & H5 & pi.events: emits swarm_started/swarm_ended/run_settled(cancelled), discards active worktrees on shutdown, and rejects addMember if Swarm ended mid-load", async (t) => {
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

		// Stopping a plain run via stopThreads emits pi-subagents:run_settled with status "cancelled".
		runtime.threads.set(98, makeThread({ id: 98, agentName: "researcher", task: "Cancelled run", state: "running" }));
		await stopThreads(runtime, [98], "User stopped");
		assert.ok(emitted.some((e) => e.channel === "pi-subagents:run_settled" && (e.data as { runId?: number; status?: string }).runId === 98 && (e.data as { status?: string }).status === "cancelled"));

		// H5: runtime.shutdown discards active worktrees instead of leaking them.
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

		const core = createDispatchCore(runtime);
		const swarm = createSwarmController(pi, runtime, core);
		const ctx = { cwd: root, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext;
		await swarm.start(ctx, { title: "Event Test" });
		assert.ok(emitted.some((e) => e.channel === "pi-subagents:swarm_started"));

		// H5: end({ discardActive: true }) + runtime.shutdown() discards active worktrees without finalizing.
		await swarm.end("Shutting down", { discardActive: true });
		assert.ok(emitted.some((e) => e.channel === "pi-subagents:swarm_ended"));
		// H3: addMember racing swarm.end() during async loadConfig/setup fails cleanly instead of corrupting an ended Swarm.
		await swarm.start(ctx, { title: "Race Test" });
		const pendingAddCheck = assert.rejects(
			swarm.addMember({ name: "worker-1", role: "worker", brief: "Edit src/a.ts" }, ctx),
			/Swarm ended|not active/u,
		);
		await swarm.end("Cancelled mid-add", { discardActive: true });
		await pendingAddCheck;
		assert.equal(swarm.getSnapshot().members.length, 0, "ended swarm has zero leaked members");
		assert.equal(runtime.swarmProjects.size, 0, "ended swarm leaves zero leaked swarmProjects");

		await runtime.shutdown();
		assert.equal(discarded, 1, "active plain worktree is discarded on runtime.shutdown");
		assert.equal(existsSync(wtDir), false);
	});

	it("M2 & direct @main / /subagents-doctor integration through registerExtension", async (t) => {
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

		assert.ok(commands.has("subagents-doctor"), "registers /subagents-doctor");
		const notices: Array<{ msg: string; level: string }> = [];
		const ctx = { cwd: root, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: (msg: string, level: string) => notices.push({ msg, level }) } };
		await commands.get("subagents-doctor")!("", ctx);
		assert.match(notices.at(-1)!.msg, /pi-subagents doctor/u);

		// @main transforms prompt for main model without intercepting as handled.
		const res = await inputHandlers[0]!({ text: "@main explain this", source: "interactive" }, ctx);
		assert.deepEqual(res, { action: "transform", text: "explain this" });
	});
});
