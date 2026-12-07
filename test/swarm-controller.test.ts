import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../src/configuration/config.ts";
import { emptyUsage } from "../src/execution/run-control.ts";
import { getProjectRoot, getSubagentsRoot, type SingleResult } from "../src/execution/spawn.ts";
import { runStorageCleanup } from "../src/isolation/cleanup.ts";
import {
	createOwnedTempDir,
	SWARM_DIR_PREFIX,
	sweepProjectDurableDirs,
	TEMP_OWNER_FILE_NAME,
} from "../src/isolation/temp-hygiene.ts";
import { isIdleSince } from "../src/lifecycle/durable.ts";
import { createRuntime } from "../src/lifecycle/runtime.ts";
import type { StartBackgroundOptions } from "../src/lifecycle/thread-shared.ts";
import { monitor } from "../src/presentation/monitor.ts";
import { formatSubagentWidgetLines } from "../src/presentation/widget.ts";
import { appendBoardPost, readBoard, writeSpawnRequest } from "../src/swarm/board.ts";
import { createSwarmController } from "../src/swarm/controller.ts";
import { buildSwarmCoordinatorSection, installSwarmSections, SWARM_SECTION } from "../src/swarm/prompt.ts";
import { registerSwarmTools } from "../src/swarm/tools.ts";
import { DELEGATION_LEASE_SECTION, DELEGATION_SECTION } from "../src/delegation/prompt.ts";
import { ORCHESTRATION_SECTION } from "../src/delegation/orchestration.ts";

function makeModel(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		provider,
		api: "openai-responses",
		baseUrl: "https://example.test",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
}

interface LaunchedRun {
	runId: number;
	agentName: string;
	task: string;
	cwd: string | undefined;
	isolation: string | undefined;
	options: StartBackgroundOptions;
}

async function createHarness(t: { after(fn: () => Promise<void> | void): void }, opts?: { useMonitor?: boolean }) {
	const root = await mkdtemp(join(tmpdir(), "pi-swarm-ctrl-test-"));
	const configPath = join(root, "pi-subagents.json");
	await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG), "utf8");

	const mainModel = makeModel("fixture", "main");
	const altModel = makeModel("fixture", "fast");
	let activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm"];
	const sentMessages: Array<{ customType: string; content: string; details?: any; options?: any }> = [];
	const registeredTools = new Map<string, any>();

	const pi = {
		on() {},
		registerTool: (tool: any) => registeredTools.set(tool.name, tool),
		registerCommand() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => { activeTools = [...next]; },
		getAllTools: () => [],
		sendMessage: (msg: any, options?: any) => { sentMessages.push({ ...msg, options }); },
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: root,
		mode: "print",
		hasUI: false,
		model: mainModel,
		scopedModels: [],
		modelRegistry: { getAvailable: () => [mainModel, altModel] },
		ui: { notify() {} },
	} as unknown as ExtensionContext;

	const runtime = createRuntime(pi, configPath);
	let nextRunId = 1;
	const launched: LaunchedRun[] = [];
	const dispatchCore = {
		setEnvironment() {},
		startBackground: async (
			agentName: string,
			task: string,
			cwd: string | undefined,
			isolation?: "shared" | "worktree",
			options: StartBackgroundOptions = {},
		): Promise<SingleResult> => {
			const runId = opts?.useMonitor
				? monitor.addRun(agentName, task, options.modelOverride ?? "fixture/main", options.thinkingOverride ?? "medium", isolation, { label: options.label, cwd })
				: nextRunId++;
			launched.push({ runId, agentName, task, cwd, isolation, options });
			return {
				agent: agentName,
				task,
				exitCode: -1,
				messages: [],
				stderr: "",
				usage: emptyUsage(),
				model: options.modelOverride ?? "fixture/main",
				thinking: options.thinkingOverride ?? "medium",
				runId,
				projectCwd: cwd ?? root,
				isolation,
			};
		},
	};

	const controller = createSwarmController(pi, runtime, dispatchCore);
	registerSwarmTools(pi, controller);

	t.after(async () => {
		await runtime.shutdown();
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});

	return {
		root,
		configPath,
		ctx,
		runtime,
		controller,
		registeredTools,
		launched,
		sentMessages,
		getActiveTools: () => [...activeTools],
	};
}

function settledOk(launch: LaunchedRun, session?: { sessionId: string; sessionDir: string }): SingleResult {
	return {
		agent: launch.agentName,
		task: launch.task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: launch.options.modelOverride ?? "fixture/main",
		runId: launch.runId,
		isolation: launch.isolation as "shared" | "worktree" | undefined,
		...(session ?? {}),
	};
}

function settledFail(launch: LaunchedRun, errorMessage: string): SingleResult {
	return {
		agent: launch.agentName,
		task: launch.task,
		exitCode: 1,
		stopReason: "error",
		errorMessage,
		messages: [],
		stderr: errorMessage,
		usage: emptyUsage(),
		model: launch.options.modelOverride ?? "fixture/main",
		runId: launch.runId,
		isolation: launch.isolation as "shared" | "worktree" | undefined,
	};
}

describe("swarm controller lifecycle and tool swapping", () => {
	it("supports model-driven swarm start -> tool swap -> end -> exact tool restoration", async (t) => {
		const h = await createHarness(t);
		const swarmTool = h.registeredTools.get("swarm");
		const postTool = h.registeredTools.get("swarm_post");
		const boardTool = h.registeredTools.get("swarm_board");

		assert.equal(swarmTool.defaultActive, true);
		assert.equal(swarmTool.exposure, "model-only");
		assert.equal(swarmTool.promptGuidelines, undefined);
		assert.equal(postTool.defaultActive, false);
		assert.equal(boardTool.defaultActive, false);

		const inactiveStatus = await swarmTool.execute("c0", { action: "status" }, undefined, undefined, h.ctx);
		assert.equal(inactiveStatus.isError, true);
		assert.match(inactiveStatus.content[0].text, /action: "start"/u);

		const started = await swarmTool.execute("c1", {
			action: "start",
			title: "Auth migration",
			goal: "Migrate auth across 3 modules with verifier",
			threads: [{ id: "T1", title: "Core", goal: "Refactor token store", members: ["auth"] }],
		}, undefined, undefined, h.ctx);
		assert.notEqual(started.isError, true);
		assert.equal(h.controller.isActive(), true);
		const swarmDir = h.controller.getSwarmDir()!;
		assert.ok(existsSync(swarmDir));

		assert.deepEqual(h.getActiveTools(), ["read", "write", "swarm", "swarm_post", "swarm_board"]);

		const already = await swarmTool.execute("c1b", { action: "start" }, undefined, undefined, h.ctx);
		assert.notEqual(already.isError, true);
		assert.match(already.content[0].text, /already active/u);

		const sections: Record<string, string> = {
			[DELEGATION_SECTION]: "normal delegation",
			[DELEGATION_LEASE_SECTION]: "normal leases",
		};
		const snap = h.controller.getSnapshot();
		const body = buildSwarmCoordinatorSection(snap, { codemodeActive: true });
		assert.ok(body.length < 2_200, "swarm prompt section was " + body.length + " chars");
		assert.match(body, /never inside .codemode./u);
		installSwarmSections(sections, snap, "Main model: fixture/main", { codemodeActive: false });
		assert.ok(sections[SWARM_SECTION]);
		assert.equal(sections[DELEGATION_SECTION], undefined);
		assert.equal(sections[DELEGATION_LEASE_SECTION], undefined);
		assert.equal(sections[ORCHESTRATION_SECTION], "Main model: fixture/main");

		const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
		const widgetLines = formatSubagentWidgetLines([], plainTheme, 90, Date.now(), snap);
		assert.equal(widgetLines.length, 1);
		assert.match(widgetLines[0]!, /Swarm.*Auth migration.*Alt\+S board/u);
		assert.ok(visibleWidth(widgetLines[0]!) <= 90);

		const ended = await swarmTool.execute("c2", { action: "end" }, undefined, undefined, h.ctx);
		assert.notEqual(ended.isError, true);
		assert.equal(h.controller.isActive(), false);
		assert.equal(existsSync(swarmDir), false, "swarmDir is removed on end()");
		assert.deepEqual(h.getActiveTools(), ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm"]);
	});

	it("reconciles member posts before advancing the coordinator cursor so no @mention is skipped", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Cursor safety" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);
		await h.controller.addMember({ name: "verifier", role: "researcher", brief: "Verify" }, h.ctx);
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await new Promise((r) => setTimeout(r, 25));

		// A member writes to the board directly (no fs.watch in tests), then the
		// coordinator posts right away. Both must be routed exactly once.
		await appendBoardPost(h.controller.getSwarmDir()!, { from: "builder", text: "@verifier ready for review" });
		const res = await h.controller.postAsCoordinator("@builder keep going", "main", h.ctx);
		// The member's post (@verifier) was routed during the pre-append reconcile,
		// so the receipt only describes the coordinator's own post (@builder).
		assert.deepEqual(res.wokeMembers, ["builder"]);
		assert.deepEqual(res.queuedMembers, []);
		assert.equal(h.launched.length, 4, "each @mention woke its member exactly once");
		assert.deepEqual(h.launched.slice(2).map((l) => l.options.label), ["@verifier", "@builder"]);
		const snap = h.controller.getSnapshot();
		assert.equal(snap.head, 4);
		assert.equal(snap.unreadByCoordinator, 0, "coordinator has seen every post through its own");
		const verifier = snap.members.find((m) => m.name === "verifier")!;
		assert.equal(verifier.state, "working");
		assert.equal(verifier.lastReadSeq, 3, "the woken member consumed the post that addressed it");
	});

	it("serializes concurrent start() and end() calls without leaking locks, watchers, or tools", async (t) => {
		const h = await createHarness(t);
		const [a, b] = await Promise.all([h.controller.start(h.ctx, { title: "A" }), h.controller.start(h.ctx, { title: "B" })]);
		assert.equal(a.active && b.active, true);
		assert.equal(h.controller.getSnapshot().title, "A", "the second concurrent start joins the first instead of creating another swarm");
		const dir = h.controller.getSwarmDir()!;
		await Promise.all([h.controller.end("first"), h.controller.end("second")]);
		assert.equal(h.controller.isActive(), false);
		assert.equal(existsSync(dir), false, "the swarm directory is removed exactly once");
		assert.deepEqual(h.getActiveTools(), ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm"]);
		// A new generation can start again cleanly afterwards.
		const again = await h.controller.start(h.ctx, { title: "C" });
		assert.equal(again.active, true);
		assert.notEqual(h.controller.getSwarmDir(), dir);
		await h.controller.end();
	});

	it("handles add (single, sharded tasks, warm fork), validation, channels, and retire", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Multi-stream" });

		await assert.rejects(
			h.controller.addMember({ name: "coordinator", brief: "bad" }, h.ctx),
			/reserved/u,
		);
		await assert.rejects(
			h.controller.addMember({ name: "all", brief: "bad" }, h.ctx),
			/reserved/u,
		);
		await assert.rejects(
			h.controller.addMember({ name: "verifier", role: "researcher", isolation: "worktree", brief: "verify" }, h.ctx),
			/read-only/u,
		);

		await h.controller.channelOp({ op: "create", channel: "backend", topic: "API work" });
		assert.match(await h.controller.channelOp({ op: "list" }), /#backend.*API work/u);
		await assert.rejects(h.controller.channelOp({ op: "archive", channel: "main" }), /Cannot archive #main/u);

		const added = await h.controller.addMember({
			name: "parser",
			brief: "Build src/parser.ts",
			channels: ["backend"],
		}, h.ctx);
		assert.equal(added.members.length, 1);
		assert.equal(h.launched.length, 1);
		assert.equal(h.launched[0]!.options.label, "@parser");
		assert.deepEqual(h.launched[0]!.options.extraToolNames, ["swarm_post", "swarm_board", "swarm_spawn"]);
		assert.equal(h.launched[0]!.options.env?.PI_SWARM_MEMBER, "parser");
		assert.equal(h.launched[0]!.options.env?.PI_SWARM_ALLOW_HELPERS, "1");
		assert.match(h.launched[0]!.options.systemPromptSuffix ?? "", /<swarm_worker>/u);

		const sharded = await h.controller.addMember({
			name: "audit",
			role: "researcher",
			brief: "Inspect modules",
			tasks: ["Inspect src/a.ts", "Inspect src/b.ts"],
		}, h.ctx);
		assert.deepEqual(sharded.members.map((m) => m.name), ["audit-1", "audit-2"]);
		assert.equal(h.launched.length, 3);
		assert.deepEqual(h.launched[1]!.options.extraToolNames, ["swarm_post", "swarm_board"]);
		assert.equal(h.launched[1]!.options.env?.PI_SWARM_ALLOW_HELPERS, undefined);

		await assert.rejects(
			h.controller.addMember({ name: "parser", brief: "duplicate" }, h.ctx),
			/already exists/u,
		);

		const sessionsRoot = join(getProjectRoot(h.configPath, h.root), "sessions");
		await mkdir(sessionsRoot, { recursive: true });
		const sessionId = "sess-parser-1";
		const sessionFile = join(sessionsRoot, "2026-01-01T00-00-00Z_" + sessionId + ".jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: sessionId, cwd: h.root }) + "\n", "utf8");
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!, { sessionId, sessionDir: sessionsRoot }));
		await new Promise((r) => setTimeout(r, 20));

		const forked = await h.controller.addMember({
			name: "parser-v2",
			fork: "parser",
			brief: "Continue from parser session",
		}, h.ctx);
		assert.equal(forked.members[0]!.name, "parser-v2");
		const forkLaunch = h.launched[3]!;
		assert.equal(forkLaunch.options.resumeSession?.sessionId, sessionId);
		assert.notEqual(forkLaunch.options.resumeSession?.sessionDir, sessionsRoot, "fork copies session to a private temp dir");
		assert.ok(existsSync(join(forkLaunch.options.resumeSession!.sessionDir, "2026-01-01T00-00-00Z_" + sessionId + ".jsonl")));

		await h.controller.retireMember("parser-v2");
		await assert.rejects(
			h.controller.addMember({ name: "parser-v2", brief: "reuse" }, h.ctx),
			/retired names cannot be reused/u,
		);
	});

	it("routes @mention, numbered group @prefix, @#channel, @all, pendingWake, and coordinator wakes", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Routing" });
		await h.controller.channelOp({ op: "create", channel: "api" });

		await h.controller.addMember({ name: "builder", brief: "Build feature", channels: ["api"] }, h.ctx);
		await h.controller.addMember({ name: "verifier", role: "researcher", brief: "Verify feature" }, h.ctx);
		await h.controller.addMember({ name: "shard", brief: "Work", tasks: ["slice 1", "slice 2"] }, h.ctx);
		assert.equal(h.launched.length, 4);

		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		h.launched[2]!.options.onSettled?.(settledOk(h.launched[2]!));
		h.launched[3]!.options.onSettled?.(settledOk(h.launched[3]!));
		await new Promise((r) => setTimeout(r, 25));

		const postRes = await h.controller.postAsCoordinator("@builder @verifier check #1", "main", h.ctx);
		assert.deepEqual(postRes.wokeMembers, ["verifier"]);
		assert.deepEqual(postRes.queuedMembers, ["builder"]);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(h.launched.length, 5);
		assert.equal(h.launched[4]!.options.label, "@verifier");

		const swarmDir = h.controller.getSwarmDir()!;
		await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator [done] initial build ready" });
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await new Promise((r) => setTimeout(r, 30));

		assert.ok(h.launched.some((l, idx) => idx >= 5 && l.options.label === "@builder"));
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-wake" && /initial build ready/u.test(m.content)));

		const beforeShardWake = h.launched.length;
		const groupRes = await h.controller.postAsCoordinator("@shard sync now", "main", h.ctx);
		assert.deepEqual(groupRes.wokeMembers.sort(), ["shard-1", "shard-2"]);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(h.launched.length, beforeShardWake + 2);
	});

	it("switches member model only when waiting or failed and preserves retained session", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Model switch" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);

		await assert.rejects(
			h.controller.switchMemberModel({ name: "builder", model: "fixture/fast" }, h.ctx),
			/while it is working/u,
		);

		const sessionsRoot = join(getProjectRoot(h.configPath, h.root), "sessions");
		await mkdir(sessionsRoot, { recursive: true });
		const sid = "sess-builder-fail";
		await writeFile(join(sessionsRoot, "2026-01-01T00-00-00Z_" + sid + ".jsonl"), JSON.stringify({ type: "session", id: sid, cwd: h.root }) + "\n", "utf8");
		h.launched[0]!.options.onSettled?.({ ...settledFail(h.launched[0]!, "429 quota exceeded"), sessionId: sid, sessionDir: sessionsRoot });
		await new Promise((r) => setTimeout(r, 25));

		await assert.rejects(
			h.controller.switchMemberModel({ name: "builder", model: "fixture/missing" }, h.ctx),
			/unavailable/u,
		);

		const switched = await h.controller.switchMemberModel({ name: "builder", model: "fixture/fast", thinking: "low" }, h.ctx);
		assert.equal(switched.model, "fixture/fast");
		assert.equal(switched.thinking, "low");

		await h.controller.postAsCoordinator("@builder retry on fast model", "main", h.ctx);
		await new Promise((r) => setTimeout(r, 25));
		const retryLaunch = h.launched[1]!;
		assert.equal(retryLaunch.options.modelOverride, "fixture/fast");
		assert.equal(retryLaunch.options.thinkingOverride, "low");
		assert.equal(retryLaunch.options.resumeSession?.sessionId, sid, "retained session preserved across model switch");

		await h.controller.retireMember("builder");
		await assert.rejects(
			h.controller.switchMemberModel({ name: "builder", model: "fixture/main" }, h.ctx),
			/while it is retired/u,
		);
	});

	it("fires deterministic stall alerts on failure, unread idle posts, and silent exit; deduplicates and stops after [done]", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Stall checks" });
		await h.controller.addMember({ name: "builder", brief: "Implement feature" }, h.ctx);

		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await new Promise((r) => setTimeout(r, 25));
		const silentAlerts = h.sentMessages.filter((m) => m.customType === "swarm-stall" && /finished without posting/u.test(m.content));
		assert.equal(silentAlerts.length, 1);

		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-stall" && /finished without posting/u.test(m.content)).length, 1);

		await h.controller.postAsCoordinator("@builder try again", "main", h.ctx);
		await new Promise((r) => setTimeout(r, 20));
		const swarmDir = h.controller.getSwarmDir()!;
		await appendBoardPost(swarmDir, { from: "builder", text: "Finished edits without tagging anyone." });
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await new Promise((r) => setTimeout(r, 25));
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /unread board posts/u.test(m.content)));

		await h.controller.readAsCoordinator();
		await h.controller.postAsCoordinator("@builder run checks", "main", h.ctx);
		await new Promise((r) => setTimeout(r, 20));
		h.launched[2]!.options.onSettled?.(settledFail(h.launched[2]!, "rate limit 429"));
		await new Promise((r) => setTimeout(r, 25));
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /@builder failed: rate limit 429.*action: "model"/u.test(m.content)));

		const doneRes = await h.controller.postAsCoordinator("[done] All verified and ready.", "main", h.ctx);
		assert.equal(doneRes.markedDone, true);
		assert.equal(h.controller.getSnapshot().done, true);
		const alertsBefore = h.sentMessages.length;
		h.launched[2]!.options.onSettled?.(settledFail(h.launched[2]!, "late failure"));
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(h.sentMessages.length, alertsBefore, "no stall alerts fire after coordinator posts [done]");
	});

	it("protects active swarm dirs during cleanup, sweeps dead swarm dirs, and prunes cleanly on shutdown", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Cleanup hygiene" });
		const activeSwarmDir = h.controller.getSwarmDir()!;
		const projectDir = getProjectRoot(h.configPath, h.root);
		const swarmParent = join(projectDir, "swarm");

		const deadSwarmDir = await createOwnedTempDir(swarmParent, SWARM_DIR_PREFIX);
		await writeFile(
			join(deadSwarmDir, TEMP_OWNER_FILE_NAME),
			JSON.stringify({ pid: 999_999_999, createdAt: 1, bootId: 1 }) + "\n",
			"utf8",
		);

		const now = Date.now();
		assert.equal(isIdleSince(projectDir, now + 10_000, now), false);
		sweepProjectDurableDirs(getSubagentsRoot(h.configPath), { now });
		assert.equal(existsSync(activeSwarmDir), true, "active swarm dir survives sweep");
		assert.equal(existsSync(deadSwarmDir), false, "dead-owner swarm dir is swept cleanly");

		await runStorageCleanup(h.configPath, { runtime: h.runtime });
		assert.equal(existsSync(activeSwarmDir), true, "active swarm dir survives explicit cleanup");

		await h.runtime.shutdown();
		assert.equal(existsSync(activeSwarmDir), false);
		assert.equal(existsSync(getSubagentsRoot(h.configPath)), false, "empty subagents temp root prunes cleanly on shutdown");
	});

	it("keeps a mandatory verifier: auto-adds a standing one, lets an explicit verifier replace it, and protects the last one", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Verifier rules" });
		const added = await h.controller.addMember({ name: "builder", brief: "Build feature" }, h.ctx);
		assert.equal(added.autoVerifier?.name, "verifier");
		assert.equal(added.autoVerifier?.role, "verifier");
		assert.equal(added.autoVerifier?.state, "waiting");
		assert.equal(h.launched.length, 1, "the standing verifier starts no run until it is mentioned");

		const explicit = await h.controller.addMember({ name: "verifier", role: "verifier", brief: "Review every diff" }, h.ctx);
		assert.equal(explicit.autoVerifier, undefined);
		assert.equal(explicit.members.length, 1);
		assert.equal(h.launched.length, 2);
		assert.equal(h.launched[1]!.agentName, "researcher", "a verifier runs read-only");
		assert.match(h.launched[1]!.options.systemPromptSuffix ?? "", /You are the swarm's verifier/u);
		assert.equal(h.controller.getSnapshot().members.filter((m) => m.name === "verifier").length, 1, "the explicit verifier replaced the standing one");

		await assert.rejects(h.controller.retireMember("verifier"), /must keep a verifier/u);
		const second = await h.controller.addMember({ name: "reviewer", role: "verifier", brief: "Second pair of eyes" }, h.ctx);
		assert.equal(second.autoVerifier, undefined, "a swarm that already has a verifier gets no extra one");
		await h.controller.retireMember("verifier");
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.state, "retired");
	});

	it("defaults verifier to Worker's model at strongest thinking and fails closed when unavailable", async (t) => {
		const h = await createHarness(t);
		await writeFile(h.configPath, JSON.stringify({
			...DEFAULT_CONFIG,
			researcher: { model: "fixture/fast", thinking: "low" },
			worker: { model: "fixture/main", thinking: "low" },
		}), "utf8");
		await h.controller.start(h.ctx, { title: "Verifier strength" });
		await h.controller.addMember({ name: "builder", brief: "Implement change" }, h.ctx);
		const standing = h.controller.getSnapshot().members.find((m) => m.name === "verifier")!;
		assert.equal(standing.model, "fixture/main", "verifier follows worker model, not researcher model");
		assert.equal(standing.thinking, "high", "verifier defaults to model's strongest thinking level");

		// Wake standing verifier and check actual launch overrides.
		await h.controller.postAsCoordinator("@verifier audit the implementation", "main", h.ctx);
		await new Promise((r) => setTimeout(r, 25));
		const vLaunch = h.launched.find((l) => l.options.label === "@verifier")!;
		assert.equal(vLaunch.agentName, "researcher");
		assert.equal(vLaunch.options.modelOverride, "fixture/main");
		assert.equal(vLaunch.options.thinkingOverride, "high");

		// Fail-closed if worker model becomes unavailable.
		await writeFile(h.configPath, JSON.stringify({
			...DEFAULT_CONFIG,
			worker: { model: "fixture/missing", thinking: "medium" },
		}), "utf8");
		await assert.rejects(
			h.controller.addMember({ name: "auditor", role: "verifier", brief: "Verify" }, h.ctx),
			/unavailable/u,
		);
	});

	it("clears all swarm runs (including failed runs) from monitor on end() so widget disappears", async (t) => {
		monitor.clear();
		const h = await createHarness(t, { useMonitor: true });
		t.after(() => monitor.clear());
		await h.controller.start(h.ctx, { title: "Widget cleanup" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);
		const runId = h.launched[0]!.runId;
		monitor.setStatus(runId, "failed");
		assert.equal(monitor.getRuns().length, 1);

		const summary = await h.controller.end("All done");
		assert.deepEqual(summary.retainedIntegration, []);
		assert.equal(h.controller.isActive(), false);
		assert.equal(monitor.getRuns().length, 0, "failed swarm runs are removed from monitor so widget disappears");
	});

	it("defers worktree outbound wakeups until settlement and drops them on integration failure", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Worktree deferral" });
		await h.controller.addMember({ name: "builder", brief: "Edit files", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const launchesBefore = h.launched.length;

		// Builder posts @verifier while still working in its worktree -> must NOT wake verifier yet.
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier please check my patch" });
		await h.controller.readAsCoordinator();
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(h.launched.length, launchesBefore, "verifier must not wake before worktree settlement");

		// If worktree integration fails (retained), deferred wake is dropped and coordinator is alerted.
		h.launched[0]!.options.onSettled?.({
			...settledFail(h.launched[0]!, "conflict"),
			integrationStatus: "retained",
			integrationWorktreePath: "/tmp/wt",
			integrationPatchPath: "/tmp/wt.patch",
		});
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(h.launched.length, launchesBefore, "failed worktree integration drops deferred verifier wake");
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /Worktree integration failed/u.test(m.content)));

		// Retry succeeds cleanly -> deferred wake fires on clean settlement.
		await h.controller.postAsCoordinator("@builder retry clean", "main", h.ctx);
		await new Promise((r) => setTimeout(r, 20));
		const retryLaunch = h.launched.at(-1)!;
		const beforeSecondSettle = h.launched.length;
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier clean patch ready" });
		await h.controller.readAsCoordinator();
		assert.equal(h.launched.length, beforeSecondSettle, "still deferred while running");
		retryLaunch.options.onSettled?.({ ...settledOk(retryLaunch), integrationStatus: "integrated", integrationApplied: true });
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(h.launched.at(-1)?.options.label, "@verifier", "verifier wakes once worktree applies cleanly");
	});

	it("auto-publishes completed member assistant output to the shared board and wakes reviewer/coordinator", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Auto-publish board" });
		await h.controller.addMember({ name: "builder", brief: "Build parser" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Builder finishes cleanly with real assistant text without calling swarm_post.
		const launch = h.launched[0]!;
		launch.options.onSettled?.({
			...settledOk(launch),
			messages: [{
				role: "assistant",
				content: [{ type: "text", text: "Updated src/parser.ts and fixed edge case in tokenize()." }],
			} as any],
		});
		await new Promise((r) => setTimeout(r, 35));

		const board = await readBoard(swarmDir, { since: 0 });
		const autoPost = board.posts.find((p) => p.from === "builder");
		assert.ok(autoPost, "member result must land on the shared board even if member forgot swarm_post");
		assert.match(autoPost!.text, /Updated src\/parser\.ts/u);
		assert.ok(autoPost!.mentions.includes("verifier"), "worker auto-post tags @verifier for review");
		assert.ok(h.launched.some((l) => l.options.label === "@verifier"), "auto-post wakes @verifier automatically");
		assert.equal(h.sentMessages.some((m) => m.customType === "swarm-stall" && /finished without posting/u.test(m.content)), false);
	});

	it("processes depth-1 worker swarm_spawn requests as depth-capped helpers without recursive spawning", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Helper orchestration" });
		await h.controller.addMember({ name: "builder", brief: "Implement feature" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		await writeSpawnRequest(swarmDir, {
			from: "builder",
			name: "edge-audit",
			role: "researcher",
			brief: "Check null handling in src/parser.ts",
		});
		// Deferred while worktree requester is still working so helper never inspects unintegrated edits.
		await h.controller.readAsCoordinator();
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(h.launched.find((l) => l.options.label === "@edge-audit"), undefined, "deferred until worktree worker settles");

		// Once builder settles cleanly, controller spawns the depth-capped helper.
		await appendBoardPost(swarmDir, { from: "builder", text: "Edits ready, waiting on @edge-audit" });
		h.launched[0]!.options.onSettled?.({ ...settledOk(h.launched[0]!), integrationStatus: "integrated", integrationApplied: true });
		// Settle -> board sync -> reconcile -> helper launch is async; poll instead of a fixed sleep so parallel test load cannot flake it.
		for (let i = 0; i < 100 && !h.launched.some((l) => l.options.label === "@edge-audit"); i++) await new Promise((r) => setTimeout(r, 20));

		const helperLaunch = h.launched.find((l) => l.options.label === "@edge-audit");
		assert.ok(helperLaunch, "controller spawned the requested helper");
		assert.equal(helperLaunch!.agentName, "researcher");
		assert.equal(helperLaunch!.options.env?.PI_SWARM_ALLOW_HELPERS, undefined, "helpers cannot spawn further helpers");
		assert.deepEqual(helperLaunch!.options.extraToolNames, ["swarm_post", "swarm_board"]);

		const snap = h.controller.getSnapshot();
		const helperView = snap.members.find((m) => m.name === "edge-audit");
		assert.equal(helperView?.isHelper, true);
		assert.equal(helperView?.requestedBy, "builder");
	});

	it("supports models, status(name), model(resume), verifier end-guard with force override, and swarmSessions cleanup protection", async (t) => {
		const h = await createHarness(t);
		const swarmTool = h.registeredTools.get("swarm");

		// models action works even before Swarm starts.
		const modelsRes = await swarmTool.execute("m0", { action: "models" }, undefined, undefined, h.ctx);
		assert.notEqual(modelsRes.isError, true);
		assert.match(modelsRes.content[0].text, /fixture\/main/u);
		assert.match(modelsRes.content[0].text, /fixture\/fast/u);

		await h.controller.start(h.ctx, { title: "Guard & resume" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);

		// Register a retained flat session file and ensure runStorageCleanup protects it while Swarm is active.
		const sessionsRoot = join(getProjectRoot(h.configPath, h.root), "sessions");
		await mkdir(sessionsRoot, { recursive: true });
		const sid = "sess-swarm-protected";
		const sessionFile = join(sessionsRoot, "2026-01-01T00-00-00Z_" + sid + ".jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: sid, cwd: h.root }) + "\n", "utf8");
		h.launched[0]!.options.onSettled?.({ ...settledFail(h.launched[0]!, "temporary error"), sessionId: sid, sessionDir: sessionsRoot });
		await new Promise((r) => setTimeout(r, 25));

		await runStorageCleanup(h.configPath, { runtime: h.runtime });
		assert.equal(existsSync(sessionFile), true, "active swarm member session survives cleanup");

		// Detailed per-member status inspection.
		const detailRes = await swarmTool.execute("s1", { action: "status", name: "builder" }, undefined, undefined, h.ctx);
		assert.notEqual(detailRes.isError, true);
		assert.match(detailRes.content[0].text, /@builder \[worker\] · failed/u);
		assert.match(detailRes.content[0].text, /temporary error/u);

		// Switch model with resume: true immediately re-launches the failed member keeping its session.
		const resumeRes = await swarmTool.execute("m1", { action: "model", name: "builder", model: "fixture/fast", resume: true }, undefined, undefined, h.ctx);
		assert.notEqual(resumeRes.isError, true);
		assert.match(resumeRes.content[0].text, /woke @builder to resume/u);
		await new Promise((r) => setTimeout(r, 25));
		const resumedLaunch = h.launched.at(-1)!;
		assert.equal(resumedLaunch.options.label, "@builder");
		assert.equal(resumedLaunch.options.modelOverride, "fixture/fast");
		assert.equal(resumedLaunch.options.resumeSession?.sessionId, sid);

		// Builder completes cleanly (with a post), so worker output exists without verifier review yet.
		await appendBoardPost(h.controller.getSwarmDir()!, { from: "builder", text: "Done coding" });
		resumedLaunch.options.onSettled?.(settledOk(resumedLaunch, { sessionId: sid, sessionDir: sessionsRoot }));
		await new Promise((r) => setTimeout(r, 25));

		// End-guard blocks unverified worker work unless force: true or verifier signs off.
		const blockedEnd = await swarmTool.execute("e1", { action: "end", summary: "Ship it" }, undefined, undefined, h.ctx);
		assert.equal(blockedEnd.isError, true);
		assert.match(blockedEnd.content[0].text, /have not been reviewed by @verifier/u);

		// force: true overrides end-guard and ends cleanly with summary.
		const forcedEnd = await swarmTool.execute("e2", { action: "end", summary: "Emergency stop", force: true }, undefined, undefined, h.ctx);
		assert.notEqual(forcedEnd.isError, true);
		assert.equal(h.controller.isActive(), false);
		assert.match(forcedEnd.content[0].text, /Emergency stop/u);
	});
});
