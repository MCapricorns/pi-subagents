import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { emptyUsage, monitor, type SingleResult } from "../src/core/monitor.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { evaluateMainToolCall } from "../src/agents/guard.ts";
import { createRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import type { StartBackgroundOptions } from "../src/agents/dispatcher.ts";
import {
	formatEscalationReceipt,
	registerSubagentTool,
	shouldEscalateToSwarm,
	SWARM_ESCALATION_MIN_LIVE_RUNS,
	type EscalationTask,
} from "../src/agents/tools.ts";
import { createSwarmController, type SwarmController } from "../src/swarm/controller.ts";
import { createSwarmEscalator } from "../src/swarm/tools.ts";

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
	agentName: string;
	task: string;
	cwd: string | undefined;
	isolation: string | undefined;
	options: StartBackgroundOptions;
}

async function createHarness(t: { after(fn: () => Promise<void> | void): void }) {
	const root = await mkdtemp(join(tmpdir(), "pi-swarm-escalate-test-"));
	const configPath = join(root, "pi-subagents.json");
	await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG), "utf8");

	const model = makeModel("fixture", "main");
	let activeTools = ["read", "write", "subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"];
	let setActiveToolsCalls = 0;
	const pi = {
		on() {},
		registerTool() {},
		registerCommand() {},
		registerMessageRenderer() {},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => { setActiveToolsCalls++; activeTools = [...next]; },
		getAllTools: () => [],
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: root,
		mode: "print",
		hasUI: false,
		model,
		scopedModels: [],
		modelRegistry: { getAvailable: () => [model] },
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
			const runId = nextRunId++;
			launched.push({ agentName, task, cwd, isolation, options });
			return {
				agent: agentName,
				task,
				exitCode: -1,
				messages: [],
				stderr: "",
				usage: emptyUsage(),
				model: "fixture/main",
				thinking: "medium",
				runId,
				projectCwd: cwd ?? root,
				isolation,
			};
		},
	};

	const controller = createSwarmController(pi, runtime, dispatchCore);
	t.after(async () => {
		await runtime.shutdown();
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	return { root, ctx, controller, launched, activeTools: () => activeTools, setActiveToolsCalls: () => setActiveToolsCalls };
}

describe("swarm escalation rule", () => {
	it("escalates an interactive fan-out at the threshold unless the caller opts out", () => {
		assert.equal(SWARM_ESCALATION_MIN_LIVE_RUNS, 3);
		assert.equal(shouldEscalateToSwarm({ liveAfter: 2, requested: undefined, interactive: true }), false);
		assert.equal(shouldEscalateToSwarm({ liveAfter: 3, requested: undefined, interactive: true }), true);
		assert.equal(shouldEscalateToSwarm({ liveAfter: 7, requested: undefined, interactive: true }), true);
		assert.equal(shouldEscalateToSwarm({ liveAfter: 3, requested: false, interactive: true }), false);
		assert.equal(shouldEscalateToSwarm({ liveAfter: 3, requested: true, interactive: false }), false);
	});
});

describe("swarm escalator", () => {
	it("starts Swarm and turns every task into a uniquely named member", async (t) => {
		const h = await createHarness(t);
		const escalator = createSwarmEscalator(h.controller);
		const tasks: EscalationTask[] = [
			{ agent: "researcher", task: "Audit the parser", cwd: h.root },
			{ agent: "researcher", task: "Audit the scheduler", cwd: h.root },
			{ agent: "worker", task: "Fix the cache race", cwd: h.root, isolation: "shared" },
		];
		const result = await escalator.escalate(h.ctx, tasks);

		assert.equal(result.started, true);
		assert.equal(result.startError, undefined);
		assert.deepEqual(result.failures, []);
		assert.deepEqual(result.members.map((member) => member.name), ["researcher-1", "researcher-2", "worker-1"]);
		assert.deepEqual(result.members.map((member) => member.role), ["researcher", "researcher", "worker"]);
		assert.equal(result.autoVerifier?.name, "verifier");
		assert.equal(h.controller.isActive(), true);
		assert.deepEqual(h.launched.map((run) => run.agentName), ["researcher", "researcher", "worker"]);
		assert.deepEqual(h.launched.map((run) => run.task), ["Audit the parser", "Audit the scheduler", "Fix the cache race"]);
		// Explicit worker isolation is preserved; read-only members and automatic
		// workers keep the controller's own defaults.
		assert.deepEqual(h.launched.map((run) => run.isolation), ["shared", "shared", "shared"]);
		assert.equal(h.launched[0]?.options.skipDuplicateCheck, true);
		assert.equal(h.setActiveToolsCalls(), 0, "Swarm escalation never mutates active tools via pi.setActiveTools");
		assert.ok(h.activeTools().includes("subagent"), "subagent stays active alongside Swarm tools");
		assert.ok(h.activeTools().includes("swarm_post"));

		const receipt = formatEscalationReceipt(result, ["Merged tasks[1] into tasks[0]."]);
		assert.match(receipt, /Escalated to Swarm: 3 subagent runs became swarm members/u);
		assert.match(receipt, /- @researcher-1 \[researcher\]/u);
		assert.match(receipt, /Standing verifier @verifier joined/u);
		assert.match(receipt, /alongside your normal tools/u);
		assert.doesNotMatch(receipt, /subagent tools are paused/u);
		assert.match(receipt, /Merged tasks\[1\] into tasks\[0\]\./u);
	});

	it("adds to an already active Swarm without reusing member names", async (t) => {
		const h = await createHarness(t);
		await h.controller.start(h.ctx, { title: "Existing", goal: "already running" });
		await h.controller.addMember({ name: "researcher-1", role: "researcher", brief: "First slice" }, h.ctx);
		const escalator = createSwarmEscalator(h.controller);

		const result = await escalator.escalate(h.ctx, [{ agent: "researcher", task: "Second slice", cwd: h.root }]);
		assert.equal(result.started, false);
		assert.deepEqual(result.members.map((member) => member.name), ["researcher-2"]);
		assert.equal(result.autoVerifier, undefined);
		assert.equal(h.controller.getSnapshot().title, "Existing");
	});

	it("reports a start failure instead of throwing so plain runs can continue", async () => {
		const failing = {
			isActive: () => false,
			start: async () => { throw new Error("temp root unavailable"); },
			getSnapshot: () => { throw new Error("must not be read before start"); },
			addMember: async () => { throw new Error("must not add members before start"); },
		} as unknown as SwarmController;
		const result = await createSwarmEscalator(failing).escalate({} as ExtensionContext, [
			{ agent: "researcher", task: "Audit", cwd: process.cwd() },
		]);
		assert.equal(result.started, false);
		assert.match(result.startError ?? "", /temp root unavailable/u);
		assert.deepEqual(result.members, []);
	});

	it("ends a Swarm it started when no member could be added", async () => {
		let ended: string | undefined;
		const failing = {
			isActive: () => false,
			start: async () => ({ active: true, members: [] }),
			getSnapshot: () => ({ members: [] }),
			addMember: async () => { throw new Error("model unavailable"); },
			end: async (reason?: string) => { ended = reason; },
		} as unknown as SwarmController;
		const result = await createSwarmEscalator(failing).escalate({} as ExtensionContext, [
			{ agent: "researcher", task: "Audit", cwd: process.cwd() },
		]);
		assert.equal(result.started, false);
		assert.match(result.startError ?? "", /no swarm member started \(@researcher-1: model unavailable\)/u);
		assert.deepEqual(result.members, []);
		assert.equal(ended, "Auto-escalation added no members.");
	});

	it("leaves an already active Swarm running when no member could be added", async () => {
		let ended = false;
		const failing = {
			isActive: () => true,
			getSnapshot: () => ({ members: [] }),
			addMember: async () => { throw new Error("model unavailable"); },
			end: async () => { ended = true; },
		} as unknown as SwarmController;
		const result = await createSwarmEscalator(failing).escalate({} as ExtensionContext, [
			{ agent: "researcher", task: "Audit", cwd: process.cwd() },
		]);
		assert.equal(ended, false);
		assert.equal(result.started, false);
		assert.equal(result.startError, undefined);
		assert.deepEqual(result.failures, ["@researcher-1: model unavailable"]);
	});

	it("serializes concurrent escalate() calls and uses the user's request as goal and title", async (t) => {
		const h = await createHarness(t);
		const escalator = createSwarmEscalator(h.controller, { userGoal: () => "  Harden the parser and cache layers  " });
		const [first, second] = await Promise.all([
			escalator.escalate(h.ctx, [
				{ agent: "researcher", task: "Audit parser edge cases", cwd: h.root },
				{ agent: "worker", task: "Fix cache race condition", cwd: h.root },
			]),
			escalator.escalate(h.ctx, [
				{ agent: "researcher", task: "Audit storage cleanup", cwd: h.root },
			]),
		]);
		assert.equal(first.started, true);
		assert.equal(second.started, false);
		const allNames = [...first.members, ...second.members].map((m) => m.name);
		assert.deepEqual(allNames, ["researcher-1", "worker-1", "researcher-2"]);
		const snap = h.controller.getSnapshot();
		assert.equal(snap.goal, "Harden the parser and cache layers");
		assert.equal(snap.title, "Harden the parser and cache layers");
		assert.equal(snap.threads.length, 2);
		assert.deepEqual(snap.threads[0]?.members, ["researcher-1"]);
		assert.equal(snap.threads[0]?.status, undefined, "no hard-coded thread status");
	});

	it("without a user request, leaves the goal empty and titles the swarm from its threads until renamed", async (t) => {
		const h = await createHarness(t);
		await createSwarmEscalator(h.controller).escalate(h.ctx, [
			{ agent: "researcher", task: "Audit parser edge cases", cwd: h.root },
			{ agent: "researcher", task: "Audit storage cleanup", cwd: h.root },
		]);
		let snap = h.controller.getSnapshot();
		assert.equal(snap.goal, undefined);
		assert.match(snap.title, /\+/u, "title joins the first two thread titles");
		snap = await h.controller.setTitleAndPlan({ goal: "Ship the parser audit" });
		assert.equal(snap.title, "Ship the parser audit", "auto title follows a newly set goal");
		snap = await h.controller.setTitleAndPlan({ title: "Parser audit" });
		snap = await h.controller.setTitleAndPlan({ goal: "Different goal" });
		assert.equal(snap.title, "Parser audit", "an explicit title sticks");
	});

	it("stops spawning remaining tasks and cleans up a newly-started Swarm on mid-escalation abort", async (t) => {
		const h = await createHarness(t);
		const ac = new AbortController();
		const origAdd = h.controller.addMember;
		let addCount = 0;
		const wrapped = {
			...h.controller,
			addMember: async (input: Parameters<SwarmController["addMember"]>[0], ctx: ExtensionContext, signal?: AbortSignal) => {
				addCount++;
				const res = await origAdd(input, ctx, signal);
				if (addCount === 1) ac.abort();
				return res;
			},
		} as unknown as SwarmController;

		const result = await createSwarmEscalator(wrapped).escalate(h.ctx, [
			{ agent: "researcher", task: "Slice 1", cwd: h.root },
			{ agent: "researcher", task: "Slice 2", cwd: h.root },
			{ agent: "researcher", task: "Slice 3", cwd: h.root },
		], ac.signal);

		assert.equal(addCount, 1, "remaining tasks are never spawned after signal aborts");
		assert.equal(result.started, false);
		assert.match(result.startError ?? "", /cancelled/u);
		assert.equal(h.controller.isActive(), false, "newly-started Swarm is cleaned up on abort");
	});
});

describe("subagent dispatch escalation", () => {
	// Unique config dir per harness call: getSubagentsRoot hashes dirname(configPath), and shared dirs make
	// concurrent test files' teardowns delete each other's storage.
	let harnessSeq = 0;
	function liveThread(id: number, task: string): SubagentThread {
		return { id, agentName: "researcher", task, cwd: process.cwd(), state: "running" } as unknown as SubagentThread;
	}

	function harness() {
		let tool: any;
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "write"],
			getAllTools: () => [],
			registerTool: (value: any) => { tool = value; },
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(tmpdir(), `pi-subagents-escalate-${process.pid}-${++harnessSeq}`, "config.json"));
		const started: string[] = [];
		const core = {
			setEnvironment() {},
			makeDetails: (mode: "single" | "parallel") => (results: SingleResult[]) => ({ mode, results }),
			async startBackground(agentName: string, task: string): Promise<SingleResult> {
				started.push(task);
				return {
					agent: agentName,
					task,
					runId: 100 + started.length,
					exitCode: -1,
					messages: [],
					stderr: "",
					usage: emptyUsage(),
				};
			},
		};
		const escalated: EscalationTask[][] = [];
		const escalate = {
			async escalate(_ctx: ExtensionContext, tasks: readonly EscalationTask[]) {
				escalated.push([...tasks]);
				return {
					started: true,
					members: tasks.map((task, index) => ({ name: `${task.agent}-${index + 1}`, role: task.agent, state: "working" })),
					failures: [],
					autoVerifier: { name: "verifier", role: "verifier", state: "waiting" },
				} as any;
			},
		};
		const ctx = (hasUI?: boolean) => ({
			cwd: process.cwd(),
			...(hasUI === undefined ? {} : { hasUI }),
			scopedModels: [],
			modelRegistry: { getAvailable: () => [] },
			ui: { notify: () => undefined },
		}) as unknown as ExtensionContext;
		const cleanup = async () => {
			runtime.threads.clear();
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		};
		return { pi, runtime, core, escalate, started, escalated, tool: () => tool, ctx, cleanup };
	}

	it("escalates a call that would leave three runs live and starts no plain run", async () => {
		const h = harness();
		h.runtime.threads.set(1, liveThread(1, "Live one"));
		h.runtime.threads.set(2, liveThread(2, "Live two"));
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: h.escalate });
		try {
			const result = await h.tool().execute("call-1", { agent: "researcher", task: "Third stream" },
				new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 0);
			assert.equal(h.escalated.length, 1);
			assert.deepEqual(h.escalated[0]?.map((task) => task.task), ["Third stream"]);
			assert.equal(h.escalated[0]?.[0]?.cwd, process.cwd());
			assert.match(result.content[0].text, /Escalated to Swarm: 1 subagent run became swarm member/u);
			assert.equal(result.details.results.length, 0);
			assert.ok(!result.isError);
		} finally {
			await h.cleanup();
		}
	});

	it("keeps plain runs below the threshold, on opt-out, and in headless sessions", async () => {
		const h = harness();
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: h.escalate });
		try {
			await h.tool().execute("call-below", {
				tasks: [
					{ agent: "researcher", task: "Disjoint A" },
					{ agent: "researcher", task: "Disjoint B" },
				],
			}, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 2);

			await h.tool().execute("call-optout", {
				tasks: [
					{ agent: "researcher", task: "Opt-out A" },
					{ agent: "researcher", task: "Opt-out B" },
					{ agent: "researcher", task: "Opt-out C" },
				],
				swarm: false,
			}, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 5);

			await h.tool().execute("call-headless", {
				tasks: [
					{ agent: "researcher", task: "Headless A" },
					{ agent: "researcher", task: "Headless B" },
					{ agent: "researcher", task: "Headless C" },
				],
			}, new AbortController().signal, () => undefined, h.ctx(false));
			assert.equal(h.started.length, 8);
			assert.equal(h.escalated.length, 0);
		} finally {
			await h.cleanup();
		}
	});

	it("falls back to plain runs and says so when Swarm cannot start", async () => {
		const h = harness();
		const failing = {
			async escalate() {
				return { started: false, startError: "temp root unavailable", members: [], failures: [] };
			},
		};
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: failing });
		try {
			const result = await h.tool().execute("call-fallback", {
				tasks: [
					{ agent: "researcher", task: "Fallback A" },
					{ agent: "researcher", task: "Fallback B" },
					{ agent: "researcher", task: "Fallback C" },
				],
			}, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 3);
			assert.match(result.content[0].text, /Swarm escalation failed \(temp root unavailable\); started plain subagent runs instead\./u);
		} finally {
			await h.cleanup();
		}
	});

	it("rejects an escalation that duplicates a live run before starting Swarm", async () => {
		const h = harness();
		h.runtime.threads.set(1, liveThread(1, "Live one"));
		h.runtime.threads.set(2, liveThread(2, "Live two"));
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: h.escalate });
		try {
			await assert.rejects(
				h.tool().execute("call-dup", { agent: "researcher", task: "Live one" },
					new AbortController().signal, () => undefined, h.ctx()),
				/Swarm escalation rejected: tasks\[0\] duplicates active run #1 \(researcher\)\..*No swarm members were started\./u,
			);
			assert.equal(h.escalated.length, 0);
			assert.equal(h.started.length, 0);
		} finally {
			await h.cleanup();
		}
	});

	it("counts tasks other in-flight calls reserved when deciding to escalate", async () => {
		const h = harness();
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: h.escalate });
		try {
			// Another call in this turn reserved two tasks but has not started them.
			assert.equal(evaluateMainToolCall(h.runtime, {
				type: "tool_call",
				toolCallId: "other-call",
				toolName: "subagent",
				input: { tasks: [{ agent: "researcher", task: "Other A" }, { agent: "researcher", task: "Other B" }] },
			}, process.cwd()), undefined);
			await h.tool().execute("call-pending", { agent: "researcher", task: "Third stream" },
				new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 0);
			assert.deepEqual(h.escalated[0]?.map((task) => task.task), ["Third stream"]);
		} finally {
			await h.cleanup();
		}
	});

	it("stops counting a wait-mode call's reservation once its runs are live, so a sibling call is not over-counted", async () => {
		const h = harness();
		// The real dispatcher registers every started run as a live thread and in the monitor; mirror that, otherwise the
		// in-turn wait treats an untracked run as already removed.
		const startBackground = h.core.startBackground;
		const runIds: number[] = [];
		const core = {
			...h.core,
			async startBackground(agentName: string, task: string) {
				const runId = monitor.addRun(agentName, task);
				runIds.push(runId);
				h.runtime.threads.set(runId, liveThread(runId, task));
				return { ...(await startBackground(agentName, task)), runId };
			},
		};
		registerSubagentTool(h.pi, h.runtime, core, { escalate: h.escalate });
		try {
			// Pi reserves a call's tasks on tool_call and releases them when the call ends.
			evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "call-wait", toolName: "subagent", input: { agent: "researcher", task: "Wait one" } }, process.cwd());
			let waiting!: () => void;
			const inWait = new Promise<void>((resolve) => { waiting = resolve; });
			const waited = h.tool().execute("call-wait", { agent: "researcher", task: "Wait one", wait: true }, new AbortController().signal, waiting, h.ctx());
			await inWait; // the run is live and the call is now blocked inside its wait

			evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "call-sibling", toolName: "subagent", input: { agent: "researcher", task: "Sibling" } }, process.cwd());
			await h.tool().execute("call-sibling", { agent: "researcher", task: "Sibling" }, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.escalated.length, 0, "one live run plus one new run stays below the Swarm threshold");
			assert.deepEqual(h.started, ["Wait one", "Sibling"]);

			h.runtime.registerRunResult(runIds[0]!, { agent: "researcher", task: "Wait one", exitCode: 0, messages: [], stderr: "", usage: emptyUsage() });
			assert.ok(!(await waited).isError);
		} finally {
			await h.cleanup();
		}
	});

	it("says so when an escalated call asked to wait", async () => {
		const h = harness();
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: h.escalate });
		try {
			const result = await h.tool().execute("call-wait", {
				tasks: [
					{ agent: "researcher", task: "Wait A" },
					{ agent: "researcher", task: "Wait B" },
					{ agent: "researcher", task: "Wait C" },
				],
				wait: true,
			}, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.escalated.length, 1);
			assert.match(result.content[0].text, /wait: true was ignored: Swarm members finish on the board/u);
		} finally {
			await h.cleanup();
		}
	});

	it("marks an escalation that started no member as an error", async () => {
		const h = harness();
		const failing = {
			async escalate() {
				return { started: true, members: [], failures: ["@researcher-1: model unavailable"] };
			},
		};
		registerSubagentTool(h.pi, h.runtime, h.core, { escalate: failing });
		try {
			const result = await h.tool().execute("call-empty", {
				tasks: [
					{ agent: "researcher", task: "Empty A" },
					{ agent: "researcher", task: "Empty B" },
					{ agent: "researcher", task: "Empty C" },
				],
			}, new AbortController().signal, () => undefined, h.ctx());
			assert.equal(h.started.length, 0);
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /Startup failures \(retry with swarm\(\{ action: "add", \.\.\. \}\)\):/u);
			assert.match(result.content[0].text, /- @researcher-1: model unavailable/u);
		} finally {
			await h.cleanup();
		}
	});
});
