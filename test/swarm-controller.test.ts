import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { emptyUsage, monitor, type SingleResult } from "../src/core/monitor.ts";
import {
	createOwnedTempDir,
	getProjectRoot,
	getSubagentsRoot,
	SWARM_DIR_PREFIX,
	sweepProjectDurableDirs,
	TEMP_OWNER_FILE_NAME,
} from "../src/storage/fs.ts";
import { PROJECT_ROOT_MAX_AGE_MS, pruneStaleProjectRoots, runStorageCleanup } from "../src/storage/cleanup.ts";
import { DELEGATION_LEASE_SECTION, DELEGATION_SECTION, ORCHESTRATION_SECTION } from "../src/agents/roles.ts";
import { RunControl } from "../src/agents/runner.ts";
import { createRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import type { StartBackgroundOptions } from "../src/agents/dispatcher.ts";
import { formatSubagentWidgetLines } from "../src/ui/widget.ts";
import { appendBoardPost, readBoard, recordMemberBoardRead, writeSpawnRequest } from "../src/swarm/board.ts";
import { createSwarmController } from "../src/swarm/controller.ts";
import { buildSwarmCoordinatorSection, buildSwarmWorkerPrompt, installSwarmSections, SWARM_SECTION } from "../src/swarm/prompt.ts";
import { formatRouteNotes, registerSwarmTools } from "../src/swarm/tools.ts";
import { isAddressableRun } from "../src/ui/mentions.ts";

// Generous fixed pause before asserting on wake/reconcile effects: those chains do real file I/O, which can
// exceed the old 20–35ms waits on slow or AV-scanned temp directories and made these tests flaky.
const settle = () => new Promise((r) => setTimeout(r, 400));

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

async function createHarness(
	t: { after(fn: () => Promise<void> | void): void },
	opts?: {
		useMonitor?: boolean;
		pollIntervalMs?: number;
		watchFn?: any;
		readMaxBytes?: number;
		onStartBackground?: (run: LaunchedRun) => Promise<void> | void;
		failNextStart?: () => string | undefined;
	},
) {
	const root = await mkdtemp(join(tmpdir(), "pi-swarm-ctrl-test-"));
	const configPath = join(root, "pi-subagents.json");
	await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG), "utf8");

	const mainModel = makeModel("fixture", "main");
	const altModel = makeModel("fixture", "fast");
	let activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"];
	let setActiveToolsCalls = 0;
	const sentMessages: Array<{ customType: string; content: string; details?: any; options?: any }> = [];
	const registeredTools = new Map<string, any>();
	const eventHandlers = new Map<string, Array<(event: any, ctx?: any) => any>>();

	const pi = {
		on(name: string, fn: (event: any, ctx?: any) => any) {
			const list = eventHandlers.get(name) ?? [];
			list.push(fn);
			eventHandlers.set(name, list);
		},
		registerTool: (tool: any) => registeredTools.set(tool.name, tool),
		registerCommand() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => { setActiveToolsCalls++; activeTools = [...next]; },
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
			const startErr = opts?.failNextStart?.();
			if (startErr) {
				return {
					agent: agentName,
					task,
					exitCode: 1,
					stopReason: "error",
					errorMessage: startErr,
					messages: [],
					stderr: startErr,
					usage: emptyUsage(),
					model: options.modelOverride ?? "fixture/main",
					thinking: options.thinkingOverride ?? "medium",
					projectCwd: cwd ?? root,
					isolation,
				};
			}
			const runId = opts?.useMonitor
				? monitor.addRun(agentName, task, options.modelOverride ?? "fixture/main", options.thinkingOverride ?? "medium", isolation, { label: options.label, cwd })
				: nextRunId++;
			const run: LaunchedRun = { runId, agentName, task, cwd, isolation, options };
			launched.push(run);
			await opts?.onStartBackground?.(run);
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

	const controller = createSwarmController(
		pi,
		runtime,
		dispatchCore,
		opts?.pollIntervalMs || opts?.watchFn || opts?.readMaxBytes
			? { pollIntervalMs: opts.pollIntervalMs, watchFn: opts.watchFn, readMaxBytes: opts.readMaxBytes }
			: undefined,
	);
	registerSwarmTools(pi, controller);

	const emit = async (name: string, event: any = {}, eventCtx: any = ctx) => {
		for (const fn of eventHandlers.get(name) ?? []) await fn(event, eventCtx);
	};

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
		emit,
		getActiveTools: () => [...activeTools],
		setActiveToolsCalls: () => setActiveToolsCalls,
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

describe("swarm controller lifecycle and all-tools workflow", () => {
	it("supports model-driven swarm start -> end without mutating active tools and adapts <swarm> across codemode modes", async (t) => {
		const h = await createHarness(t);
		const swarmTool = h.registeredTools.get("swarm");
		const postTool = h.registeredTools.get("swarm_post");
		const boardTool = h.registeredTools.get("swarm_board");

		assert.equal(swarmTool.defaultActive, true);
		assert.equal(swarmTool.exposure, "model-only");
		assert.equal(swarmTool.promptGuidelines, undefined);
		assert.equal(postTool.defaultActive, true);
		assert.equal(postTool.exposure, "model-only");
		assert.equal(boardTool.defaultActive, true);
		assert.equal(boardTool.exposure, "model-only");

		const inactiveStatus = await swarmTool.execute("c0", { action: "status" }, undefined, undefined, h.ctx);
		assert.equal(inactiveStatus.isError, true);
		assert.match(inactiveStatus.content[0].text, /action: "start"/u);

		const initialTools = h.getActiveTools();
		const started = await swarmTool.execute("c1", {
			action: "start",
			title: "Auth migration",
			goal: "Migrate auth across 3 modules with verifier",
			threads: [{ id: "T1", title: "Core", goal: "Refactor token store", members: ["auth"] }],
		}, undefined, undefined, h.ctx);
		assert.notEqual(started.isError, true);
		assert.match(started.content[0].text, /alongside your normal tools/u);
		assert.doesNotMatch(started.content[0].text, /paused/u);
		assert.equal(h.controller.isActive(), true);
		const swarmDir = h.controller.getSwarmDir()!;
		assert.ok(existsSync(swarmDir));

		assert.equal(h.setActiveToolsCalls(), 0, "Swarm never calls pi.setActiveTools");
		assert.deepEqual(h.getActiveTools(), initialTools);

		const already = await swarmTool.execute("c1b", { action: "start" }, undefined, undefined, h.ctx);
		assert.notEqual(already.isError, true);
		assert.match(already.content[0].text, /already active/u);

		const snap = h.controller.getSnapshot();
		const bodyOff = buildSwarmCoordinatorSection(snap, { codemodeMode: "off" });
		const bodyOn = buildSwarmCoordinatorSection(snap, { codemodeMode: "on", scriptToolName: "codemode" });
		const bodyOnly = buildSwarmCoordinatorSection(snap, { codemodeMode: "only", scriptToolName: "codemode" });
		for (const body of [bodyOff, bodyOn, bodyOnly]) {
			assert.ok(body.length < 2_200, "swarm prompt section was " + body.length + " chars");
			assert.doesNotMatch(body, /Non-Swarm tools .* are blocked/u);
			assert.match(body, /All main tools stay usable/u);
			assert.match(body, /Members cannot see your text replies.*changes, feedback, or course corrections.*swarm_post.*steered live/u);
		}
		assert.ok(Array.isArray(postTool.promptGuidelines) && postTool.promptGuidelines.some((g: string) => /cannot see your text replies.*you or the user.*swarm_post/u.test(g)));
		assert.doesNotMatch(bodyOff, /never inside/u);
		assert.match(bodyOn, /never inside `codemode`/u);
		assert.match(bodyOnly, /Workspace tools run inside `codemode`.*never inside `codemode`/u);

		const verifierPrompt = buildSwarmWorkerPrompt({ memberName: "verifier", role: "verifier", channels: ["main"], primaryChannel: "main", title: "Auth" });
		assert.match(verifierPrompt, /Board tools: call `swarm_post` and `swarm_board` directly \(never inside a script tool\)\./u);
		assert.match(verifierPrompt, /strictly read-only \(`read`\/`grep`\/`find`\/`ls`\/`git_read`/u);

		const sections: Record<string, string> = {
			[DELEGATION_SECTION]: "normal delegation",
			[DELEGATION_LEASE_SECTION]: "normal leases",
		};
		installSwarmSections(sections, snap, "Main model: fixture/main", { codemodeMode: "off" });
		assert.ok(sections[SWARM_SECTION]);
		assert.equal(sections[DELEGATION_SECTION], undefined);
		assert.equal(sections[DELEGATION_LEASE_SECTION], undefined);
		assert.equal(sections[ORCHESTRATION_SECTION], "Main model: fixture/main");

		// Preserves DELEGATION_LEASE_SECTION when non-Swarm plain runs remain active.
		installSwarmSections(sections, snap, "Main model: fixture/main", {
			codemodeMode: "only",
			plainLeaseSources: [{ id: 9, agentName: "researcher", task: "Check billing API", cwd: h.root, state: "running" }],
		});
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /#9 researcher/u);

		const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
		const widgetLines = formatSubagentWidgetLines([], plainTheme, 90, Date.now(), snap);
		assert.equal(widgetLines.length, 1);
		assert.match(widgetLines[0]!, /Swarm.*Auth migration.*Alt\+S board/u);
		assert.ok(visibleWidth(widgetLines[0]!) <= 90);

		const ended = await swarmTool.execute("c2", { action: "end" }, undefined, undefined, h.ctx);
		assert.notEqual(ended.isError, true);
		assert.doesNotMatch(ended.content[0].text, /restored/u);
		assert.equal(h.controller.isActive(), false);
		assert.equal(existsSync(swarmDir), false, "swarmDir is removed on end()");
		assert.equal(h.setActiveToolsCalls(), 0);
		assert.deepEqual(h.getActiveTools(), initialTools);
	});

	it("reconciles member posts before advancing the coordinator cursor so no @mention is skipped", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Cursor safety" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);
		await h.controller.addMember({ name: "verifier", role: "researcher", brief: "Verify" }, h.ctx);
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await settle();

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
		assert.equal(h.setActiveToolsCalls(), 0);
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
		assert.ok(h.launched.every((l) => l.options.unslotted === true), "every Swarm member launches outside the plain dispatch slots");

		// Shards are uncapped: more slices than plain dispatch slots all become members and launch at once.
		const wide = await h.controller.addMember({ name: "wide", role: "researcher", brief: "Scan packages", tasks: Array.from({ length: 8 }, (_, i) => `Scan pkg-${i + 1}`) }, h.ctx);
		assert.deepEqual(wide.members.map((m) => m.name), Array.from({ length: 8 }, (_, i) => `wide-${i + 1}`));
		assert.deepEqual(wide.failures, []);
		assert.equal(h.launched.length, 11);
		for (const l of h.launched.slice(3)) l.options.onSettled?.(settledOk(l));
		await settle();
		h.launched.splice(3);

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
		await settle();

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
		await settle();

		const postRes = await h.controller.postAsCoordinator("@builder @verifier check #1", "main", h.ctx);
		assert.deepEqual(postRes.wokeMembers, ["verifier"]);
		assert.deepEqual(postRes.queuedMembers, ["builder"]);
		await settle();
		assert.equal(h.launched.length, 5);
		assert.equal(h.launched[4]!.options.label, "@verifier");

		const swarmDir = h.controller.getSwarmDir()!;
		await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator [done] initial build ready" });
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();

		assert.ok(h.launched.some((l, idx) => idx >= 5 && l.options.label === "@builder"));
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-wake" && /initial build ready/u.test(m.content)));

		const beforeShardWake = h.launched.length;
		const groupRes = await h.controller.postAsCoordinator("@shard sync now", "main", h.ctx);
		assert.deepEqual(groupRes.wokeMembers.sort(), ["shard-1", "shard-2"]);
		await settle();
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
		await settle();

		await assert.rejects(
			h.controller.switchMemberModel({ name: "builder", model: "fixture/missing" }, h.ctx),
			/unavailable/u,
		);

		const switched = await h.controller.switchMemberModel({ name: "builder", model: "fixture/fast", thinking: "low" }, h.ctx);
		assert.equal(switched.model, "fixture/fast");
		assert.equal(switched.thinking, "low");

		await h.controller.postAsCoordinator("@builder retry on fast model", "main", h.ctx);
		await settle();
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
		await settle();
		const silentAlerts = h.sentMessages.filter((m) => m.customType === "swarm-stall" && /finished without posting/u.test(m.content));
		assert.equal(silentAlerts.length, 1);

		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-stall" && /finished without posting/u.test(m.content)).length, 1);

		await h.controller.postAsCoordinator("@builder try again", "main", h.ctx);
		await settle();
		const swarmDir = h.controller.getSwarmDir()!;
		await appendBoardPost(swarmDir, { from: "builder", text: "Finished edits without tagging anyone." });
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await settle();
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /unread board posts/u.test(m.content)));

		await h.controller.readAsCoordinator();
		await h.controller.postAsCoordinator("@builder run checks", "main", h.ctx);
		await settle();
		h.launched[2]!.options.onSettled?.(settledFail(h.launched[2]!, "rate limit 429"));
		await settle();
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /@builder failed: rate limit 429.*action: "model"/u.test(m.content)));

		const doneRes = await h.controller.postAsCoordinator("[done] All verified and ready.", "main", h.ctx);
		assert.equal(doneRes.markedDone, true);
		assert.equal(h.controller.getSnapshot().done, true);
		const alertsBefore = h.sentMessages.length;
		h.launched[2]!.options.onSettled?.(settledFail(h.launched[2]!, "late failure"));
		await settle();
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
		assert.deepEqual(
			await pruneStaleProjectRoots(h.configPath, { now: now + PROJECT_ROOT_MAX_AGE_MS + 10_000, referenced: new Set() }),
			[],
			"active swarm dir prevents stale project pruning",
		);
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
		await settle();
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
		await settle();
		assert.equal(h.launched.length, launchesBefore, "verifier must not wake before worktree settlement");

		// If worktree integration fails (retained), deferred wake is dropped and coordinator is alerted.
		h.launched[0]!.options.onSettled?.({
			...settledFail(h.launched[0]!, "conflict"),
			integrationStatus: "retained",
			integrationWorktreePath: "/tmp/wt",
			integrationPatchPath: "/tmp/wt.patch",
		});
		await settle();
		assert.equal(h.launched.length, launchesBefore, "failed worktree integration drops deferred verifier wake");
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-stall" && /Worktree integration failed/u.test(m.content)));

		// Retry succeeds cleanly -> deferred wake fires on clean settlement.
		await h.controller.postAsCoordinator("@builder retry clean", "main", h.ctx);
		await settle();
		const retryLaunch = h.launched.at(-1)!;
		const beforeSecondSettle = h.launched.length;
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier clean patch ready" });
		await h.controller.readAsCoordinator();
		assert.equal(h.launched.length, beforeSecondSettle, "still deferred while running");
		retryLaunch.options.onSettled?.({ ...settledOk(retryLaunch), integrationStatus: "integrated", integrationApplied: true });
		await settle();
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
		await settle();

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
		await settle();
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
		await settle();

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
		await settle();
		const resumedLaunch = h.launched.at(-1)!;
		assert.equal(resumedLaunch.options.label, "@builder");
		assert.equal(resumedLaunch.options.modelOverride, "fixture/fast");
		assert.equal(resumedLaunch.options.resumeSession?.sessionId, sid);

		// Builder completes cleanly (with a post), so worker output exists without verifier review yet.
		await appendBoardPost(h.controller.getSwarmDir()!, { from: "builder", text: "Done coding" });
		resumedLaunch.options.onSettled?.(settledOk(resumedLaunch, { sessionId: sid, sessionDir: sessionsRoot }));
		await settle();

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

describe("swarm Esc clean abort regressions", () => {
	it("prevents a settling worker with deferred @verifier + swarm_spawn from resurrecting Swarm after end() and allows clean restart", async (t) => {
		const h = await createHarness(t, { useMonitor: true });
		t.after(() => monitor.clear());
		await h.controller.start(h.ctx, { title: "Esc settling" });
		await h.controller.addMember({ name: "builder", brief: "Edit module", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const builderLaunch = h.launched[0]!;

		// Worker posts @verifier and queues a helper request while still running in worktree.
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier [done] patch ready" });
		await writeSpawnRequest(swarmDir, { from: "builder", name: "helper-a", role: "researcher", brief: "Audit" });
		await h.controller.reconcileBoard();
		assert.equal(h.launched.length, 1);

		// Esc ends Swarm immediately (synchronously clears active state & monitor rows).
		const endPromise = h.controller.end("Cancelled by user (Escape).");
		assert.equal(h.controller.isActive(), false, "end() clears active synchronously before awaits");
		assert.equal(monitor.getRuns().length, 0, "monitor rows cleared synchronously on end()");
		await endPromise;
		assert.equal(existsSync(swarmDir), false);

		// Settling worker finishes late -> must NOT launch @verifier, helper, or send any wake/stall.
		const sentBefore = h.sentMessages.length;
		builderLaunch.options.onSettled?.({ ...settledOk(builderLaunch), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.launched.length, 1, "settling worker cannot launch @verifier or helper after end()");
		assert.equal(h.sentMessages.length, sentBefore, "zero wake/stall messages after Esc end()");

		// Safe restart after Esc gets a fresh swarmDir and ignores any late callback from generation 1.
		const restarted = await h.controller.start(h.ctx, { title: "Fresh after Esc" });
		assert.equal(restarted.active, true);
		assert.notEqual(h.controller.getSwarmDir(), swarmDir);
		builderLaunch.options.onSettled?.({ ...settledOk(builderLaunch), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.launched.length, 1, "stale generation-1 settlement cannot touch restarted Swarm");
		await h.controller.end();
	});

	it("stops spawning remaining shards when signal aborts during addMember", async (t) => {
		const ac = new AbortController();
		const h = await createHarness(t, {
			onStartBackground: () => { ac.abort(); },
		});
		await h.controller.start(h.ctx, { title: "Shard abort" });
		const added = await h.controller.addMember(
			{ name: "slice", brief: "Work slices", tasks: ["Slice A", "Slice B", "Slice C"] },
			h.ctx,
			ac.signal,
		);
		assert.equal(h.launched.length, 1, "only shard-1 started before signal aborted");
		assert.ok(added.failures.some((f) => /@slice-2.*Cancelled/u.test(f)));
		assert.ok(added.failures.some((f) => /@slice-3.*Cancelled/u.test(f)));

		// Pre-aborted start / add / post reject without mutating state.
		await assert.rejects(h.controller.addMember({ name: "extra", brief: "Nope" }, h.ctx, ac.signal), /cancelled/iu);
		await assert.rejects(h.controller.postAsCoordinator("hello", "main", h.ctx, { signal: ac.signal }), /cancelled/iu);
	});

	it("cleans up retired-thread member sessionDir during end()", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Retired session cleanup" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);

		const sessionsRoot = join(getProjectRoot(h.configPath, h.root), "sessions");
		const privateDir = await createOwnedTempDir(sessionsRoot, "pi-subagent-session-");
		const sid = "sess-retired-cleanup";
		await writeFile(join(privateDir, `2026-01-01T00-00-00Z_${sid}.jsonl`), JSON.stringify({ type: "session", id: sid, cwd: h.root }) + "\n", "utf8");

		// Settle turn 1 so member retains privateDir, then re-wake turn 2 and mark the underlying thread retired.
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!, { sessionId: sid, sessionDir: privateDir }));
		await settle();
		await h.controller.postAsCoordinator("@builder second turn", "main", h.ctx);
		await settle();
		const turn2RunId = h.launched[1]!.runId;
		h.runtime.threads.set(turn2RunId, { id: turn2RunId, retired: true } as unknown as SubagentThread);

		assert.equal(existsSync(privateDir), true);
		await h.controller.end("Esc abort");
		assert.equal(existsSync(privateDir), false, "member.sessionDir is removed even when its active thread was already retired");
	});
});

describe("swarm-wake reliability regressions", () => {
	it("SW-1: never drops an out-of-order deferred worktree post (#3) after a newer shared post (#4) woke coordinator", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Out-of-order wake" });
		await h.controller.addMember({ name: "worker-1", brief: "Edit code", isolation: "worktree" }, h.ctx);
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Audit docs" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const workerLaunch = h.launched[0]!;

		// #3 posted by active worktree worker (deferred until settlement).
		const p3 = await appendBoardPost(swarmDir, { from: "worker-1", text: "@coordinator [done] worktree edits done" });
		// #4 posted by shared researcher (wakes coordinator immediately).
		const p4 = await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] audit complete" });
		await h.controller.reconcileBoard();

		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(p4.seq)));
		assert.equal(h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(p3.seq)), false);

		// Now worker-1 settles cleanly -> #3 MUST still wake coordinator even though #4 > #3 already woke it!
		workerLaunch.options.onSettled?.({ ...settledOk(workerLaunch), integrationStatus: "integrated", integrationApplied: true });
		await settle();

		assert.ok(
			h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(p3.seq) && /worktree edits done/u.test(m.content)),
			"deferred post #3 still fires swarm-wake after #4 already woke coordinator",
		);
	});

	it("SW-2 & SW-6: holds swarm-wake across compaction, flushes on session_compact, discards on end(), and respects suppressCompletions", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Compaction safety" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Audit" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Hold during compaction -> flush on session_compact.
		await h.emit("session_before_compact");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] finding 1" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 0, "wake held while compacting");

		await h.emit("session_compact");
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1, "held wake flushed after session_compact");

		// Respect runtime.suppressCompletions (Esc in-flight).
		h.runtime.suppressCompletions = true;
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] suppressed finding" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1, "suppressed while suppressCompletions=true");
		h.runtime.suppressCompletions = false;

		// Hold during compaction -> aborted session_compact_failed discards held notices (no triggerTurn: true),
		// while non-aborted session_compact_failed still flushes held notices.
		await h.emit("session_before_compact");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] finding aborted compact" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1);
		await h.emit("session_compact_failed", { aborted: true });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1, "aborted compaction discards held notices");

		await h.emit("session_before_compact");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] finding retryable compact error" });
		await h.controller.reconcileBoard();
		await h.emit("session_compact_failed", { aborted: false });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 2, "non-aborted compaction failure still flushes held notices");

		// Hold during compaction then end() before session_compact -> nothing flushes.
		await h.emit("session_before_compact");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] finding 2" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 2);
		await h.controller.end("Ended mid-compaction");
		await h.emit("session_compact");
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 2, "end() discards held compaction notices");
	});

	it("SW-6: a wake discarded by an aborted /compact stays reportable, so stall detection is not blind to that post", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Aborted compaction" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Audit" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// The member's result lands while a compaction is running, and the user aborts that compaction.
		await h.emit("session_before_compact");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] finding lost with the abort" });
		await h.controller.reconcileBoard();
		await h.emit("session_compact_failed", { aborted: true });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 0, "the held wake is discarded, not delivered");

		// Once every member is idle, stall detection must still see the post the discarded wake was for.
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();
		assert.ok(
			h.sentMessages.some((m) => m.customType === "swarm-stall" && /unread board posts/u.test(m.content)),
			"the post is reported as unread instead of counting as already woken",
		);
	});

	it("SW-6: a member failure whose alert was discarded by an aborted /compact is reported again by the next stall check", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Aborted compaction" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Audit one" }, h.ctx);
		await h.controller.addMember({ name: "researcher-2", role: "researcher", brief: "Audit two" }, h.ctx);
		const stalls = () => h.sentMessages.filter((m) => m.customType === "swarm-stall");

		await h.emit("session_before_compact");
		h.launched[0]!.options.onSettled?.(settledFail(h.launched[0]!, "rate limit 429"));
		await settle();
		assert.equal(stalls().length, 0, "the failure alert is held while compacting");
		await h.emit("session_compact_failed", { aborted: true });
		assert.equal(stalls().length, 0, "the held alert is discarded with the aborted compaction");

		// Any later stall check must report the failure instead of skipping it as already announced.
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await settle();
		assert.ok(stalls().some((m) => /@researcher-1 failed: rate limit 429/u.test(m.content)), "the next stall check reports the failure again");
	});

	it("SW-4: retries unconfirmed streaming wake once on agent_settled(aborted:false), never loops, never retries on aborted:true/message_end or during agent_settled", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Delivery confirmation" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Audit" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Streaming turn starts -> wake arrives while streaming, then clearQueue wipes it before agent_end.
		await h.emit("agent_start");
		const p = await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] wiped by Alt+Up" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1);
		await h.emit("agent_end");

		// aborted: true must NEVER retry.
		await h.emit("agent_settled", { aborted: true });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 1);

		// aborted: false without message_end retries ONCE with retry: true.
		await h.emit("agent_settled", { aborted: false });
		const wakes = h.sentMessages.filter((m) => m.customType === "swarm-wake");
		assert.equal(wakes.length, 2);
		assert.equal(wakes[1]?.details?.retry, true);
		assert.deepEqual(wakes[1]?.details?.seqs, [p.seq]);

		// A second agent_settled without message_end must NOT loop.
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 2);

		// Wake dispatched after agent_end (e.g., while an earlier async agent_settled handler yielded) must NOT trigger a duplicate retry.
		await h.emit("agent_start");
		await h.emit("agent_end");
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] arrived during agent_settled" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 3);
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 3, "post-agent_end wake is not retried as duplicate");

		// A fresh streaming wake confirmed via message_end emits ZERO retries.
		await h.emit("agent_start");
		const p2 = await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] delivered ok" });
		await h.controller.reconcileBoard();
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 4);
		await h.emit("message_end", { message: { role: "custom", customType: "swarm-wake", details: { seqs: [p2.seq] } } });
		await h.emit("agent_end");
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-wake").length, 4, "confirmed wake never retries");
	});

	it("rejects postAsCoordinator cleanly when swarm.end() lands while queued on board sync", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Queued post abort" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();

		// Queue post #1 (holds withBoardSync while posting/waking) and post #2 behind it, then end() immediately.
		const post1 = h.controller.postAsCoordinator("@builder step 1", "main", h.ctx);
		const post2Check = assert.rejects(
			h.controller.postAsCoordinator("step 2 after end", "main", h.ctx),
			/Swarm ended before post could be written/u,
		);
		const endPromise = h.controller.end("Esc while post queued");
		await Promise.allSettled([post1, endPromise]);
		await post2Check;
		assert.equal(h.controller.isActive(), false);
		assert.equal(existsSync(swarmDir), false);
	});

	it("SW-5: wakes @coordinator immediately on active worktree [blocked] while keeping @verifier deferred until settlement", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Blocked urgent wake" });
		await h.controller.addMember({ name: "builder", brief: "Implement", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const launchesBefore = h.launched.length;

		const blocked = await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator @verifier [blocked] missing API credential" });
		await h.controller.reconcileBoard();

		const coordWakes = h.sentMessages.filter((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(blocked.seq));
		assert.equal(coordWakes.length, 1, "@coordinator wakes immediately on [blocked]");
		assert.equal(h.launched.length, launchesBefore, "@verifier stays deferred until worktree settlement");

		// Clean settlement flushes @verifier without re-waking @coordinator.
		h.launched[0]!.options.onSettled?.({ ...settledOk(h.launched[0]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.launched.at(-1)?.options.label, "@verifier", "@verifier wakes once worktree settles cleanly");
		assert.equal(
			h.sentMessages.filter((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(blocked.seq)).length,
			1,
			"@coordinator is not woken a second time on settlement",
		);
	});

	it("SW-3: safety-net fallback poll catches board appends when fs.watch errors and stops cleanly on end()", async (t) => {
		let errorHandler: (() => void) | undefined;
		let closed = 0;
		const fakeWatch = () => ({
			on(ev: string, fn: () => void) { if (ev === "error") errorHandler = fn; return this; },
			unref() { return this; },
			close() { closed++; },
		});
		const h = await createHarness(t, { pollIntervalMs: 25, watchFn: fakeWatch });
		await h.controller.start(h.ctx, { title: "Poll fallback" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "Watch board" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Simulate fs.watch erroring (never fires change events) -> safety-net poll catches the append!
		errorHandler?.();
		await appendBoardPost(swarmDir, { from: "researcher-1", text: "@coordinator [done] caught by poll" });
		for (let i = 0; i < 40 && !h.sentMessages.some((m) => m.customType === "swarm-wake" && /caught by poll/u.test(m.content)); i++) {
			await settle();
		}
		assert.ok(h.sentMessages.some((m) => m.customType === "swarm-wake" && /caught by poll/u.test(m.content)));

		await h.controller.end("Done");
		assert.ok(closed >= 2, "watchers closed on end()");
		const afterEnd = h.sentMessages.length;
		await settle();
		assert.equal(h.sentMessages.length, afterEnd, "poll timer stops cleanly on end()");
	});
});

describe("swarm member inbox, unread badge accuracy, and wakeup reliability regressions", () => {
	it("counts only real undelivered inbox messages (zero false envelopes on waiting members) and avoids spurious stall alerts", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Accurate unread" });
		await h.controller.addMember({ name: "worker-1", brief: "Implement A" }, h.ctx);
		await h.controller.addMember({ name: "worker-2", brief: "Implement B" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Sibling briefs must NOT create fake unread envelopes on worker-1 or the idle standing verifier.
		const afterAdd = h.controller.getSnapshot();
		assert.equal(afterAdd.members.find((m) => m.name === "worker-1")?.unread, 0);
		assert.equal(afterAdd.members.find((m) => m.name === "worker-2")?.unread, 0);
		assert.equal(afterAdd.members.find((m) => m.name === "verifier")?.unread, 0);

		// worker-1 finishes and hands off to @verifier -> worker-1's own post never makes worker-1 unread.
		await appendBoardPost(swarmDir, { from: "worker-1", text: "@verifier [done] A ready" });
		h.launched[0]!.options.onSettled?.({ ...settledOk(h.launched[0]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.launched.at(-1)?.options.label, "@verifier");
		let snap = h.controller.getSnapshot();
		assert.equal(snap.members.find((m) => m.name === "worker-1")?.state, "waiting");
		assert.equal(snap.members.find((m) => m.name === "worker-1")?.unread, 0);
		assert.equal(snap.members.find((m) => m.name === "verifier")?.state, "working");
		assert.equal(snap.members.find((m) => m.name === "verifier")?.unread, 0);

		// While verifier is working on A, worker-2 finishes and tags @verifier -> verifier shows unread: 1 while working.
		await appendBoardPost(swarmDir, { from: "worker-2", text: "@verifier [done] B ready" });
		h.launched[1]!.options.onSettled?.({ ...settledOk(h.launched[1]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		snap = h.controller.getSnapshot();
		assert.equal(snap.members.find((m) => m.name === "worker-2")?.state, "waiting");
		assert.equal(snap.members.find((m) => m.name === "worker-2")?.unread, 0);
		assert.equal(snap.members.find((m) => m.name === "verifier")?.state, "working");
		assert.equal(snap.members.find((m) => m.name === "verifier")?.unread, 1, "queued inbox message shows unread: 1 while working");

		// Verifier finishes reviewing A -> immediately wakes for B and clears its unread count.
		const verifierTurn1 = h.launched[2]!;
		await appendBoardPost(swarmDir, { from: "verifier", text: "@coordinator [done] A verified" });
		verifierTurn1.options.onSettled?.(settledOk(verifierTurn1));
		await settle();
		assert.equal(h.launched.length, 4);
		assert.equal(h.launched[3]!.options.label, "@verifier");
		assert.match(h.launched[3]!.options.stdinText ?? "", /B ready/u);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.unread, 0);

		// Verifier finishes reviewing B and signs off to coordinator -> all members waiting with unread: 0 and zero false stall alerts.
		const finalPost = await appendBoardPost(swarmDir, { from: "verifier", text: "@coordinator [done] B verified" });
		h.launched[3]!.options.onSettled?.(settledOk(h.launched[3]!));
		await settle();
		snap = h.controller.getSnapshot();
		for (const m of snap.members) {
			assert.equal(m.state, "waiting");
			assert.equal(m.unread, 0, `@${m.name} must have 0 unread when caught up and waiting`);
		}
		assert.equal(h.sentMessages.filter((m) => m.customType === "swarm-stall").length, 0, "clean worker -> verifier -> coordinator flow fires no spurious stall alert");

		// Confirming the coordinator swarm-wake advances coordinatorLastReadSeq cleanly.
		await h.emit("message_end", { message: { role: "custom", customType: "swarm-wake", details: { seqs: [finalPost.seq - 1, finalPost.seq] } } });
		assert.equal(h.controller.getSnapshot().unreadByCoordinator, 0);
	});

	it("delivers out-of-order deferred worktree posts to target members without leaking unapplied edits early", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Out-of-order member wake" });
		await h.controller.addMember({ name: "worker-1", brief: "Edit A", isolation: "worktree" }, h.ctx);
		await h.controller.addMember({ name: "worker-2", brief: "Edit B", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// worker-1 posts #3 first (held until its worktree settles); worker-2 posts #4 and settles first.
		await appendBoardPost(swarmDir, { from: "worker-1", text: "@verifier [done] worker-1 unapplied patch" });
		await h.controller.reconcileBoard();
		await appendBoardPost(swarmDir, { from: "worker-2", text: "@verifier [done] worker-2 applied patch" });
		h.launched[1]!.options.onSettled?.({ ...settledOk(h.launched[1]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();

		const verifierTurn1 = h.launched[2]!;
		assert.equal(verifierTurn1.options.label, "@verifier");
		assert.match(verifierTurn1.options.stdinText ?? "", /worker-2 applied patch/u);
		assert.doesNotMatch(verifierTurn1.options.stdinText ?? "", /worker-1 unapplied patch/u, "verifier must not read unapplied worktree post #3 early");

		// Now worker-1 settles cleanly -> #3 queues in verifier's inbox even though verifier.lastReadSeq is already 4.
		h.launched[0]!.options.onSettled?.({ ...settledOk(h.launched[0]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.unread, 1);

		// Verifier finishes turn 1 (posting #5 > #3) -> MUST wake for #3 and receive #3 verbatim!
		await appendBoardPost(swarmDir, { from: "verifier", text: "@coordinator [done] worker-2 ok" });
		verifierTurn1.options.onSettled?.(settledOk(verifierTurn1));
		await settle();

		const verifierTurn2 = h.launched[3]!;
		assert.equal(verifierTurn2.options.label, "@verifier");
		assert.match(verifierTurn2.options.stdinText ?? "", /worker-1 unapplied patch/u, "out-of-order deferred post #3 is delivered verbatim on turn 2");
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.unread, 0);
	});

	it("re-wakes for truncated inbox posts if unread, and suppresses duplicate wakes when child swarm_board read them", async (t) => {
		const h = await createHarness(t, { readMaxBytes: 260 });
		await h.controller.start(h.ctx, { title: "Truncated wakeup pagination" });
		await h.controller.addMember({ name: "builder", brief: "Initial work" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// Finish initial turn so builder is waiting.
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();

		// Append two large messages addressing @builder so only the first fits within readMaxBytes=260.
		await appendBoardPost(swarmDir, { from: "coordinator", text: `@builder first-big-task ${"a".repeat(180)}` });
		const second = await appendBoardPost(swarmDir, { from: "coordinator", text: `@builder second-big-task ${"b".repeat(180)}` });
		await h.controller.reconcileBoard();
		assert.equal(h.launched.length, 2);
		assert.match(h.launched[1]!.options.stdinText ?? "", /first-big-task/u);
		assert.doesNotMatch(h.launched[1]!.options.stdinText ?? "", /second-big-task/u);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "builder")?.unread, 1, "truncated second post stays unread in inbox");

		// Case A: builder posts a reply (seq > second.seq) WITHOUT reading second-big-task -> must wake automatically for second-big-task!
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier [done] handled first task" });
		h.launched[1]!.options.onSettled?.(settledOk(h.launched[1]!));
		await settle();
		const builderTurn3 = h.launched.find((l, i) => i >= 2 && l.options.label === "@builder");
		assert.ok(builderTurn3, "builder must wake again for truncated unread inbox post even after posting a newer seq");
		assert.match(builderTurn3!.options.stdinText ?? "", /second-big-task/u);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "builder")?.unread, 0);

		// Finish builderTurn3 and verifier (if woken) so builder is waiting again.
		for (const run of h.launched.slice(2)) run.options.onSettled?.(settledOk(run));
		await settle();

		// Case B: two large posts arrive, first fits, second overflows -> child reads second via swarm_board receipt -> NO duplicate wake!
		const pA = await appendBoardPost(swarmDir, { from: "coordinator", text: `@builder batch-A ${"c".repeat(180)}` });
		const pB = await appendBoardPost(swarmDir, { from: "coordinator", text: `@builder batch-B ${"d".repeat(180)}` });
		await h.controller.reconcileBoard();
		const turnBeforeReceipt = h.launched.at(-1)!;
		assert.equal(turnBeforeReceipt.options.label, "@builder");
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "builder")?.unread, 1);

		await recordMemberBoardRead(swarmDir, "builder", { seqs: [pB.seq], range: [pA.seq, pB.seq] });
		await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator [done] handled both A and B" });
		const launchesBeforeSettle = h.launched.length;
		turnBeforeReceipt.options.onSettled?.(settledOk(turnBeforeReceipt));
		await settle();
		assert.equal(h.launched.length, launchesBeforeSettle, "child swarm_board read receipt suppresses redundant re-wake");
		const finalBuilder = h.controller.getSnapshot().members.find((m) => m.name === "builder")!;
		assert.equal(finalBuilder.unread, 0);
		assert.ok(finalBuilder.lastReadSeq >= second.seq);
	});

	it("preserves messages sent to a queued member before initial launch and preserves inbox on launch failure", async (t) => {
		let injected = false;
		let failMessage: string | undefined;
		const h = await createHarness(t, {
			failNextStart: () => {
				const msg = failMessage;
				failMessage = undefined;
				return msg;
			},
			onStartBackground: async (run) => {
				if (!injected && run.options.label === "@slice-1") {
					injected = true;
					await appendBoardPost(h.controller.getSwarmDir()!, { from: "coordinator", text: "@slice-2 urgent pre-launch addendum" });
					await h.controller.reconcileBoard();
				}
			},
		});
		await h.controller.start(h.ctx, { title: "Queued inbox + launch failure" });
		await h.controller.addMember({ name: "slice", brief: "Work", tasks: ["Part 1", "Part 2"] }, h.ctx);

		const slice2Launch = h.launched.find((l) => l.options.label === "@slice-2");
		assert.ok(slice2Launch, "slice-2 launched");
		assert.match(slice2Launch!.options.stdinText ?? "", /Part 2/u);
		assert.match(slice2Launch!.options.stdinText ?? "", /urgent pre-launch addendum/u, "message queued before initial launch is delivered instead of wiped");
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "slice-2")?.unread, 0);

		// Settle slice-1 so it is waiting, then fail its next wake launch -> inbox message must survive for retry.
		h.launched[0]!.options.onSettled?.(settledOk(h.launched[0]!));
		await settle();
		const prevReadSeq = h.controller.getSnapshot().members.find((m) => m.name === "slice-1")!.lastReadSeq;

		failMessage = "temporary provider outage";
		await h.controller.postAsCoordinator("@slice-1 critical follow-up", "main", h.ctx);
		await settle();
		const failedView = h.controller.getSnapshot().members.find((m) => m.name === "slice-1")!;
		assert.equal(failedView.state, "failed");
		assert.equal(failedView.unread, 1, "failed launch keeps undelivered message in pending inbox");
		assert.equal(failedView.lastReadSeq, prevReadSeq, "failed launch does not advance lastReadSeq");

		// Retrying delivers the preserved message and clears unread.
		await h.controller.postAsCoordinator("@slice-1 retry now", "main", h.ctx);
		await settle();
		const retriedLaunch = h.launched.at(-1)!;
		assert.equal(retriedLaunch.options.label, "@slice-1");
		assert.match(retriedLaunch.options.stdinText ?? "", /critical follow-up/u);
		assert.match(retriedLaunch.options.stdinText ?? "", /retry now/u);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "slice-1")?.unread, 0);
	});

	it("prevents a racing reconcile during failed worktree settlement from leaking unapplied posts to verifier", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Failed worktree race" });
		await h.controller.addMember({ name: "builder", brief: "Edit code", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const launchesBefore = h.launched.length;

		// Builder appends @verifier right before failing worktree integration; reconcile races with onSettled!
		await appendBoardPost(swarmDir, { from: "builder", text: "@verifier [done] broken worktree patch" });
		h.launched[0]!.options.onSettled?.({
			...settledFail(h.launched[0]!, "merge conflict"),
			integrationStatus: "retained",
			integrationPatchPath: "/tmp/conflict.patch",
		});
		await h.controller.reconcileBoard();
		await settle();

		assert.equal(h.launched.length, launchesBefore, "racing reconcile must never wake @verifier on failed worktree post");
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.unread, 0);

		// Even when verifier is later woken for another message, the suppressed failed worktree post is excluded.
		await h.controller.postAsCoordinator("@verifier check main branch", "main", h.ctx);
		await settle();
		const vLaunch = h.launched.at(-1)!;
		assert.equal(vLaunch.options.label, "@verifier");
		assert.doesNotMatch(vLaunch.options.stdinText ?? "", /broken worktree patch/u, "suppressed failed worktree post stays hidden from verifier");
	});

	it("prevents stale pre-flush receipts from dropping deferred worktree handoffs, suppresses redundant wakes for child-read unreconciled posts, and runs auto-post + spawnRequests before Turn 2", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Audit edge cases" });
		await h.controller.addMember({ name: "worker-1", brief: "Work 1", isolation: "worktree" }, h.ctx);
		await h.controller.addMember({ name: "worker-2", brief: "Work 2", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;

		// 1. Stale pre-flush receipt on verifier must NOT drop worker-1's deferred post #3 after worker-1 settles.
		await appendBoardPost(swarmDir, { from: "worker-1", text: "@verifier [done] worker-1 deferred" });
		await h.controller.reconcileBoard();
		await appendBoardPost(swarmDir, { from: "worker-2", text: "@verifier [done] worker-2 applied" });
		h.launched[1]!.options.onSettled?.({ ...settledOk(h.launched[1]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		const verifierTurn1 = h.launched[2]!;
		assert.equal(verifierTurn1.options.label, "@verifier");
		// Simulate a stale child receipt that saw #3 before worker-1 settled.
		await recordMemberBoardRead(swarmDir, "verifier", { seqs: [3], range: [0, 4] });
		h.launched[0]!.options.onSettled?.({ ...settledOk(h.launched[0]!), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "verifier")?.unread, 1);

		await appendBoardPost(swarmDir, { from: "verifier", text: "@coordinator [done] worker-2 ok" });
		verifierTurn1.options.onSettled?.(settledOk(verifierTurn1));
		await settle();
		const verifierTurn2 = h.launched[3]!;
		assert.equal(verifierTurn2.options.label, "@verifier");
		assert.match(verifierTurn2.options.stdinText ?? "", /worker-1 deferred/u, "stale pre-flush receipt cannot drop deferred worktree post");

		// 2. Unreconciled post read via child swarm_board before settlement must NOT trigger a redundant re-wake.
		const lateNote = await appendBoardPost(swarmDir, { from: "coordinator", text: "@verifier check note" });
		await recordMemberBoardRead(swarmDir, "verifier", { seqs: [lateNote.seq] });
		await appendBoardPost(swarmDir, { from: "verifier", text: "@coordinator [done] checked worker-1 and note" });
		const launchesBeforeVerifier2Settle = h.launched.length;
		verifierTurn2.options.onSettled?.(settledOk(verifierTurn2));
		await settle();
		assert.equal(h.launched.length, launchesBeforeVerifier2Settle, "child-read unreconciled post triggers zero redundant wakes");

		// 3. Turn 1 auto-post + worktree helper spawnRequest must complete BEFORE Turn 2 wakes on a queued inbox message.
		await h.controller.postAsCoordinator("@worker-1 start phase 2", "main", h.ctx);
		await settle();
		const w1Turn2 = h.launched.at(-1)!;
		assert.equal(w1Turn2.options.label, "@worker-1");
		await h.controller.postAsCoordinator("@worker-1 queued follow-up for turn 3", "main", h.ctx);
		await writeSpawnRequest(swarmDir, { from: "worker-1", name: "helper-after-t2", role: "researcher", brief: "Audit helper" });
		w1Turn2.options.onSettled?.({
			...settledOk(w1Turn2),
			integrationStatus: "integrated",
			integrationApplied: true,
			messages: [{ role: "assistant", content: [{ type: "text", text: "Completed phase 2 edits cleanly." }] } as any],
		});
		for (let i = 0; i < 60 && !h.launched.some((l) => l.options.label === "@helper-after-t2"); i++) await new Promise((r) => setTimeout(r, 15));
		assert.ok(h.launched.some((l) => l.options.label === "@helper-after-t2"), "worktree helper spawned before worker-1 re-entered working state");
		const board = await readBoard(swarmDir, { since: 0 });
		assert.ok(board.posts.some((p) => p.from === "worker-1" && /Completed phase 2 edits cleanly/u.test(p.text)), "Turn 1 auto-post landed before Turn 2");
		const w1Turn3 = h.launched.filter((l) => l.options.label === "@worker-1").at(-1)!;
		assert.match(w1Turn3.options.stdinText ?? "", /queued follow-up for turn 3/u);

		// 4. Retiring an active worktree worker suppresses its unreconciled posts so @verifier never wakes on unapplied edits.
		const launchesBeforeRetire = h.launched.length;
		await appendBoardPost(swarmDir, { from: "worker-1", text: "@verifier [done] retired unapplied edits" });
		await h.controller.retireMember("worker-1");
		await h.controller.reconcileBoard();
		await settle();
		assert.equal(h.launched.length, launchesBeforeRetire, "retiring active worktree worker suppresses unreconciled outbound posts");
	});

	it("steers a working Swarm member live via its RunControl, suppresses redundant re-wake, and falls back to queued on steer failure", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Live steering" });
		await h.controller.addMember({ name: "worker-1", brief: "Implement feature", isolation: "shared" }, h.ctx);
		const w1Run = h.launched[0]!;
		const steeredPayloads: string[] = [];
		let shouldFailSteer = false;
		const control = new RunControl("Implement feature");
		const token = control.beginAttempt();
		control.attach(token, {
			stop: async () => {},
			steer: async (msg) => {
				if (shouldFailSteer) throw new Error("RPC channel closed");
				steeredPayloads.push(msg);
				return { disposition: "queued", acknowledgedAt: Date.now() };
			},
		});
		control.updateAttemptPhase(token, "running");
		h.runtime.threads.set(w1Run.runId, {
			id: w1Run.runId, durableId: "w1", agentName: "worker", task: "Implement feature",
			cwd: h.ctx.cwd, executionCwd: h.ctx.cwd, isolation: "shared", state: "running",
			control, generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			finalizeIsolation: async () => undefined,
		} as SubagentThread);

		// 1. Live steer succeeds -> steeredMembers contains worker-1, queuedMembers is empty, and swarm_post surfaces it.
		const postTool = h.registeredTools.get("swarm_post")!;
		const toolRes = await postTool.execute("sp-1", { text: "@worker-1 also handle empty arrays" }, undefined, undefined, h.ctx);
		assert.notEqual(toolRes.isError, true);
		assert.match(toolRes.content[0].text, /steered @worker-1/u);
		assert.deepEqual(toolRes.details.steeredMembers, ["worker-1"]);
		assert.deepEqual(toolRes.details.queuedMembers, []);
		assert.equal(steeredPayloads.length, 1);
		assert.match(steeredPayloads[0]!, /also handle empty arrays/u);

		// Settling after live steer must NOT trigger a redundant re-wake because the post was marked delivered.
		const launchesBeforeSettle = h.launched.length;
		await appendBoardPost(h.controller.getSwarmDir()!, { from: "worker-1", text: "@verifier [done] handled empty arrays" });
		w1Run.options.onSettled?.(settledOk(w1Run));
		await settle();
		assert.equal(h.launched.filter((l) => l.options.label === "@worker-1").length, 1, "no redundant re-wake for already-steered post");

		// 2. When steer fails, controller falls back to queuedMembers and wakes on next settlement.
		await h.controller.postAsCoordinator("@worker-1 start phase 2", "main", h.ctx);
		const w1Turn2 = h.launched.filter((l) => l.options.label === "@worker-1").at(-1)!;
		shouldFailSteer = true;
		h.runtime.threads.set(w1Turn2.runId, {
			id: w1Turn2.runId, durableId: "w1-2", agentName: "worker", task: "Phase 2",
			cwd: h.ctx.cwd, executionCwd: h.ctx.cwd, isolation: "shared", state: "running",
			control, generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			finalizeIsolation: async () => undefined,
		} as SubagentThread);
		const fallbackRes = await h.controller.postAsCoordinator("@worker-1 fallback instruction", "main", h.ctx);
		assert.deepEqual(fallbackRes.steeredMembers, []);
		assert.deepEqual(fallbackRes.queuedMembers, ["worker-1"]);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "worker-1")?.unread, 1);

		// Settling phase 2 wakes phase 3 with the queued fallback instruction.
		assert.ok(launchesBeforeSettle >= 1);
		w1Turn2.options.onSettled?.(settledOk(w1Turn2));
		await settle();
		const w1Turn3 = h.launched.filter((l) => l.options.label === "@worker-1").at(-1)!;
		assert.notEqual(w1Turn3.runId, w1Turn2.runId);
		assert.match(w1Turn3.options.stdinText ?? "", /fallback instruction/u);

		// 3. If a steered turn fails before completing, steered seqs are restored to pendingInbox so they are never lost.
		shouldFailSteer = false;
		h.runtime.threads.set(w1Turn3.runId, {
			id: w1Turn3.runId, durableId: "w1-3", agentName: "worker", task: "Phase 3",
			cwd: h.ctx.cwd, executionCwd: h.ctx.cwd, isolation: "shared", state: "running",
			control, generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			finalizeIsolation: async () => undefined,
		} as SubagentThread);
		const failTurnSteer = await h.controller.postAsCoordinator("@worker-1 preserve on crash", "main", h.ctx);
		assert.deepEqual(failTurnSteer.steeredMembers, ["worker-1"]);
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "worker-1")?.unread, 0);
		w1Turn3.options.onSettled?.(settledFail(w1Turn3, "process crashed"));
		await settle();
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "worker-1")?.unread, 1, "failed steered turn restores steered post to pendingInbox");
	});

	it("wakes @coordinator immediately on mid-run non-[done] questions from active worktree workers while keeping @verifier and [done] deferred", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Mid-run coordinator question" });
		await h.controller.addMember({ name: "builder", brief: "Edit files", isolation: "worktree" }, h.ctx);
		const swarmDir = h.controller.getSwarmDir()!;
		const builderLaunch = h.launched[0]!;
		const launchesBefore = h.launched.length;

		// 1. Mid-run question tagging @coordinator and @verifier: wakes @coordinator immediately, keeps @verifier deferred.
		const qPost = await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator @verifier Should we keep legacy fallback?" });
		await h.controller.reconcileBoard();
		assert.ok(
			h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(qPost.seq)),
			"mid-run @coordinator question from worktree worker wakes coordinator immediately",
		);
		assert.equal(h.launched.length, launchesBefore, "@verifier stays deferred until worktree settles");

		// 2. [done] deliverable tagging @coordinator from active worktree worker stays deferred until settlement.
		const donePost = await appendBoardPost(swarmDir, { from: "builder", text: "@coordinator [done] finished edits" });
		await h.controller.reconcileBoard();
		assert.equal(
			h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(donePost.seq)),
			false,
			"[done] post from active worktree worker stays deferred until settlement",
		);

		// 3. Clean settlement flushes deferred [done] wake to @coordinator and deferred @verifier wake.
		builderLaunch.options.onSettled?.({ ...settledOk(builderLaunch), integrationStatus: "integrated", integrationApplied: true });
		await settle();
		assert.ok(
			h.sentMessages.some((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(donePost.seq)),
			"deferred [done] post wakes coordinator on clean worktree settlement",
		);
		assert.equal(h.launched.at(-1)?.options.label, "@verifier", "deferred @verifier wakes on clean worktree settlement");

		// 4. Shared worker mid-run question to @coordinator does NOT emit a false verifier warning.
		await h.controller.addMember({ name: "shared-w", brief: "Shared edits", isolation: "shared" }, h.ctx);
		const sharedQ = await appendBoardPost(swarmDir, { from: "shared-w", text: "@coordinator Quick question on naming?" });
		await h.controller.reconcileBoard();
		const sharedWake = h.sentMessages.find((m) => m.customType === "swarm-wake" && m.details?.seqs?.includes(sharedQ.seq));
		assert.ok(sharedWake, "shared worker question wakes coordinator");
		assert.doesNotMatch(sharedWake!.content, /without tagging @verifier/u, "mid-run question must not trigger verifier warning");
	});
});

describe("swarm audit regressions: verifier verdicts, failed shared posts, verifier replacement, and end retirement", () => {
	it("formats coordinator route notes for steered, woken, and queued members", () => {
		assert.deepEqual(formatRouteNotes({ steeredMembers: ["a"], wokeMembers: [], queuedMembers: ["b", "c"] }), ["steered @a", "queued @b, @c"]);
		assert.deepEqual(formatRouteNotes({ steeredMembers: [], wokeMembers: [], queuedMembers: [] }), []);
	});

	it("treats negated change requests and approvals that tag a worker as sign-off", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Verdicts" });
		await h.controller.addMember({ name: "builder", brief: "Build", isolation: "shared" }, h.ctx);
		const dir = h.controller.getSwarmDir()!;
		const finishTurn = async (from: string, text: string | undefined) => {
			const launch = h.launched.at(-1)!;
			if (text) await appendBoardPost(dir, { from, text });
			launch.options.onSettled?.(settledOk(launch));
			await settle();
		};
		await finishTurn("builder", "@verifier [done] ready for review");
		assert.equal(h.launched.at(-1)?.options.label, "@verifier");
		await finishTurn("verifier", "[done] LGTM, no changes requested.");
		assert.equal(h.controller.getSnapshot().verificationState, "verified", "\"no changes requested\" is an approval");

		await h.controller.postAsCoordinator("@builder tweak the README", "main", h.ctx);
		await settle();
		await finishTurn("builder", "@verifier [done] README tweaked");
		assert.equal(h.launched.at(-1)?.options.label, "@verifier");
		const launchesBeforeApproval = h.launched.length;
		await finishTurn("verifier", "@coordinator [done] Verified @builder's fix.");
		assert.equal(h.launched.length, launchesBeforeApproval, "a verifier approval that mentions a worker does not wastefully wake that worker");
		assert.equal(h.controller.getSnapshot().verificationState, "verified", "an explicit approval mentioning a worker stays verified");
		assert.equal(h.controller.getUnverifiedWorkerReason(), undefined);
	});

	it("still routes a failed shared member's unreconciled post to the member it tags", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Failed shared post" });
		await h.controller.addMember({ name: "builder", brief: "Build", isolation: "shared" }, h.ctx);
		const launch = h.launched[0]!;
		await appendBoardPost(h.controller.getSwarmDir()!, { from: "builder", text: "@verifier [blocked] tests fail; please look at src/a.ts" });
		launch.options.onSettled?.(settledFail(launch, "model error"));
		await settle();
		assert.equal(h.controller.getSnapshot().members.find((m) => m.name === "builder")?.state, "failed");
		assert.equal(h.launched.at(-1)?.options.label, "@verifier", "shared edits already landed, so the failed member's post still wakes its target");
	});

	it("lets a custom-named verifier replace the idle standing verifier", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Custom verifier" });
		await h.controller.addMember({ name: "builder", brief: "Build" }, h.ctx);
		assert.ok(h.controller.getSnapshot().members.some((m) => m.name === "verifier"), "a standing verifier is auto-added");
		await h.controller.addMember({ name: "auditor", role: "verifier", brief: "Review every diff" }, h.ctx);
		const names = h.controller.getSnapshot().members.map((m) => m.name).sort();
		assert.deepEqual(names, ["auditor", "builder"], "the idle standing verifier is replaced, not kept alongside");
	});

	it("reports a launched member as queued while its run is starting or waiting on a write owner", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Queued view" });
		await h.controller.addMember({ name: "builder", brief: "Build", isolation: "shared" }, h.ctx);
		const stateOf = () => h.controller.getSnapshot().members.find((m) => m.name === "builder")?.state;
		assert.equal(stateOf(), "working", "without a runtime thread the member keeps its own state");
		const thread = { id: h.launched[0]!.runId, state: "queued" } as unknown as SubagentThread;
		h.runtime.threads.set(thread.id, thread);
		try {
			assert.equal(stateOf(), "queued");
			thread.state = "running";
			assert.equal(stateOf(), "working");
			thread.waitingFor = "#20";
			assert.equal(stateOf(), "queued", "a run waiting for a write owner is not working yet");
		} finally { h.runtime.threads.delete(thread.id); }
	});

	it("retires settled member threads on end() so they never resurface as addressable plain runs", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "End retirement" });
		await h.controller.addMember({ name: "builder", brief: "Build", isolation: "shared" }, h.ctx);
		const launch = h.launched[0]!;
		const thread = { id: launch.runId, agentName: "worker", task: launch.task, cwd: h.root, state: "completed", lifecycleVersion: 0, elapsedMs: 0 } as unknown as SubagentThread;
		h.runtime.threads.set(launch.runId, thread);
		launch.options.onSettled?.(settledOk(launch));
		await settle();
		assert.equal(isAddressableRun(thread), true, "a settled member run looks addressable while only its Swarm guards it");
		await h.controller.end("Done");
		assert.equal(thread.retired, true);
		assert.equal(isAddressableRun(thread), false, "ended Swarm runs cannot be messaged as plain runs");
	});
});
