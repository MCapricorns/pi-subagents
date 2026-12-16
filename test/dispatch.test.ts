import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import type { SubagentsConfig } from "../src/core/config.ts";
import { monitor } from "../src/core/monitor.ts";
import { findDuplicateDispatch, loadBuiltinAgents, type AgentConfig, type PhaseLeaseSource } from "../src/agents/roles.ts";
import { buildResumePrompt } from "../src/agents/runner.ts";
import { createRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import { createBackgroundDispatcher } from "../src/agents/dispatcher.ts";
import { registerSubagentTool } from "../src/agents/tools.ts";

// Unique config dir per runtime: getSubagentsRoot hashes dirname(configPath), and shared dirs make concurrent
// test files' teardowns delete each other's storage.
let configSeq = 0;
const uniqueConfigPath = () => join(tmpdir(), `pi-subagents-dispatch-${process.pid}-${++configSeq}`, "config.json");

function source(partial: Partial<PhaseLeaseSource> = {}): PhaseLeaseSource {
	return {
		id: 41,
		agentName: "researcher",
		task: "Trace dispatch ownership",
		cwd: process.cwd(),
		state: "running",
		...partial,
	};
}

function settledSource(partial: Partial<PhaseLeaseSource> = {}): PhaseLeaseSource {
	return source({ state: "completed", ...partial });
}

function dispatcher(t: TestContext, threads: PhaseLeaseSource[]) {
	const pi = {
		on: () => undefined,
		getActiveTools: () => ["read", "write"],
		getAllTools: () => [],
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, uniqueConfigPath());
	t.after(async () => {
		runtime.threads.clear();
		await runtime.shutdown();
		monitor.clear();
		await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
	});
	for (const thread of threads) runtime.threads.set(thread.id, thread as unknown as SubagentThread);
	const worker: AgentConfig = {
		name: "worker",
		description: "implementation",
		systemPrompt: "body",
	};
	const start = createBackgroundDispatcher({
		runtime,
		getEnvironment: () => ({
			ctx: { cwd: process.cwd() } as ExtensionContext,
			config: {} as SubagentsConfig,
			agents: [worker],
		}),
		finishRun: () => undefined,
		makeLiveHandler: () => () => undefined,
	});
	return { runtime, start };
}

describe("fresh write capability", () => {
	it("rejects explicit researcher worktree isolation before allocation", async () => {
		const researcher = loadBuiltinAgents().find((agent) => agent.name === "researcher");
		assert.ok(researcher);
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "grep", "bash"],
			getAllTools: () => [],
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		const start = createBackgroundDispatcher({
			runtime,
			getEnvironment: () => ({
				ctx: { cwd: process.cwd() } as ExtensionContext,
				config: {} as SubagentsConfig,
				agents: [researcher],
			}),
			finishRun: () => undefined,
			makeLiveHandler: () => () => undefined,
		});
		try {
			const result = await start("researcher", "Map the dispatch path", process.cwd(), "worktree");
			assert.equal(result.exitCode, 1);
			assert.match(result.errorMessage ?? result.stderr, /worktree isolation/i);
			assert.equal(runtime.threads.size, 0);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});
});

describe("duplicate dispatch", () => {
	it("matches normalized task and resolved cwd across agents without fuzzy matching", () => {
		const active = [source()];
		assert.equal(
			findDuplicateDispatch(active, "  Trace   dispatch\nownership  ", `${process.cwd()}/child/..`)?.source.id,
			41,
		);
		assert.equal(findDuplicateDispatch(active, "Trace dispatch phase ownership", process.cwd()), undefined);
	});

	it("treats every live and settling state as an active lease", () => {
		for (const state of ["queued", "running", "interrupting"] as const) {
			const duplicate = findDuplicateDispatch([source({ state })], "Trace dispatch ownership", process.cwd());
			assert.equal(duplicate?.kind, "active", state);
			assert.equal(duplicate?.source.id, 41, state);
		}
		assert.equal(
			findDuplicateDispatch(
				[source({ state: "completed", lifecycleOperation: "settle" })],
				"Trace dispatch ownership",
				process.cwd(),
			)?.kind,
			"active",
		);
	});

	it("keeps a finished phase owned without relying on a retained session", () => {
		for (const state of ["completed", "failed"] as const) {
			const duplicate = findDuplicateDispatch([settledSource({ state })], "Trace dispatch ownership", process.cwd());
			assert.equal(duplicate?.kind, "settled", state);
		}
		assert.equal(
			findDuplicateDispatch([settledSource({ retired: true })], "Trace dispatch ownership", process.cwd()),
			undefined,
		);
		assert.equal(
			findDuplicateDispatch([source({ state: "completed" })], "Trace dispatch ownership", process.cwd())?.kind,
			"settled",
			"a completed one-shot phase stays owned even without a retained session",
		);
		assert.equal(
			findDuplicateDispatch([settledSource({ state: "stopped" })], "Trace dispatch ownership", process.cwd()),
			undefined,
		);
	});

	it("prefers the active lease when both an active and a settled match exist", () => {
		const duplicate = findDuplicateDispatch(
			[settledSource({ id: 40 }), source({ id: 42 })],
			"Trace dispatch ownership",
			process.cwd(),
		);
		assert.equal(duplicate?.kind, "active");
		assert.equal(duplicate?.source.id, 42);
	});

	it("rejects the fresh duplicate of an active run before allocating another", async (t) => {
		const { runtime, start } = dispatcher(t, [source()]);
		const result = await start("worker", " Trace   dispatch ownership ", `${process.cwd()}/child/..`);
		assert.equal(result.exitCode, 1);
		assert.match(result.errorMessage ?? "", /Run #41 \(researcher\).*phase \(running\)/u);
		assert.equal(runtime.threads.size, 1);
		assert.equal(runtime.backgroundQueue.activeCount, 0);
	});

	it("rejects re-running a finished brief and points at the retained thread", async (t) => {
		const { runtime, start } = dispatcher(t, [settledSource()]);
		const result = await start("worker", "Trace dispatch ownership", process.cwd());
		assert.equal(result.exitCode, 1);
		assert.match(result.errorMessage ?? "", /Run #41 \(researcher\).*phase \(completed\)/u);
		assert.match(result.errorMessage ?? "", /subagent_status.*subagent_message/u);
		assert.doesNotMatch(result.errorMessage ?? "", /resume|steer|park/iu);
		assert.equal(runtime.threads.size, 1);
		assert.equal(runtime.backgroundQueue.activeCount, 0);
	});

	it("tells callers to wait for a stopping owner instead of stopping it again", async (t) => {
		const { start } = dispatcher(t, [source({ state: "stopped", retired: true, lifecycleOperation: "stop" })]);
		const result = await start("worker", "Trace dispatch ownership", process.cwd(), "shared");
		assert.equal(result.exitCode, 1);
		assert.match(result.errorMessage ?? "", /still stopping; dispatch the phase again after the stop finishes/u);
		assert.doesNotMatch(result.errorMessage ?? "", /\/subagents-stop/u);
	});

	it("rejects duplicate tasks inside a parallel batch before allocating any run", async () => {
		let tool: any;
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "write"],
			getAllTools: () => [],
			registerTool: (value: any) => { tool = value; },
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		registerSubagentTool(pi, runtime);
		try {
			await assert.rejects(
				tool.execute("call-1", {
					tasks: [
						{ agent: "researcher", task: "Exact duplicate" },
						{ agent: "worker", task: "  Exact   duplicate  " },
					],
				}, new AbortController().signal, () => undefined, {
					cwd: process.cwd(),
					scopedModels: [], modelRegistry: { getAvailable: () => [] },
					ui: { notify: () => undefined },
				}),
				/parallel admission.*duplicate.*tasks\[0\].*tasks\[1\]/i,
			);
			assert.equal(runtime.threads.size, 0);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});

	it("gives a parallel duplicate of a settled run the same follow-up remedy as single dispatch", async () => {
		let tool: any;
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "write"],
			getAllTools: () => [],
			registerTool: (value: any) => { tool = value; },
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		runtime.threads.set(41, settledSource() as unknown as SubagentThread);
		registerSubagentTool(pi, runtime);
		try {
			await assert.rejects(
				tool.execute("call-2", {
					tasks: [
						{ agent: "worker", task: "Trace dispatch ownership" },
						{ agent: "worker", task: "Something else" },
					],
				}, new AbortController().signal, () => undefined, {
					cwd: process.cwd(),
					scopedModels: [], modelRegistry: { getAvailable: () => [] },
					ui: { notify: () => undefined },
				}),
				(error: Error) => {
					assert.match(error.message, /tasks\[0\] duplicates settled run #41 \(researcher\)\. Reuse its result/u);
					assert.match(error.message, /subagent_message\(\{ id: 41/u);
					assert.doesNotMatch(error.message, /handle follow-up work in main/u);
					return true;
				},
			);
			assert.equal(runtime.threads.size, 1);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});

	it("applies top-level isolation as the default for parallel tasks", async () => {
		let tool: any;
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "write"],
			getAllTools: () => [],
			registerTool: (value: any) => { tool = value; },
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		registerSubagentTool(pi, runtime);
		try {
			// A read-only role cannot take worktree isolation, so the rejection
			// proves the batch-level value reached each task.
			await assert.rejects(
				tool.execute("call-3", {
					tasks: [{ agent: "researcher", task: "Map the dispatch path" }],
					isolation: "worktree",
				}, new AbortController().signal, () => undefined, {
					cwd: process.cwd(),
					scopedModels: [], modelRegistry: { getAvailable: () => [] },
					ui: { notify: () => undefined },
				}),
				/tasks\[0\] \(researcher\) failed to start: .*worktree isolation/u,
			);
			assert.equal(runtime.threads.size, 0);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});

	it("caps one batch at the slot limit and queues runs beyond free slots instead of rejecting them", async () => {
		let tool: any;
		const pi = {
			on: () => undefined,
			getActiveTools: () => ["read", "write"],
			getAllTools: () => [],
			registerTool: (value: any) => { tool = value; },
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		// 3 live runs + non-active settling/completed/stopped threads => 5 of the default 8 slots free.
		runtime.threads.set(1, source({ id: 1, task: "Active 1", state: "running" }) as unknown as SubagentThread);
		runtime.threads.set(2, source({ id: 2, task: "Active 2", state: "queued" }) as unknown as SubagentThread);
		runtime.threads.set(3, source({ id: 3, task: "Active 3", state: "interrupting" }) as unknown as SubagentThread);
		runtime.threads.set(4, source({ id: 4, task: "Settling 4", state: "running", lifecycleOperation: "settle" }) as unknown as SubagentThread);
		runtime.threads.set(6, settledSource({ id: 6, task: "Completed 6" }) as unknown as SubagentThread);
		runtime.threads.set(7, source({ id: 7, task: "Stopped 7", state: "stopped", retired: true, lifecycleOperation: "stop" }) as unknown as SubagentThread);
		let startedCount = 0;
		registerSubagentTool(pi, runtime, {
			setEnvironment() {},
			makeDetails: (mode) => (results) => ({ mode, results }),
			async startBackground(agentName, task) {
				startedCount++;
				return {
					agent: agentName,
					task,
					runId: 100 + startedCount,
					exitCode: -1,
					messages: [],
					stderr: "",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
				};
			},
		});
		const ctx = {
			cwd: process.cwd(),
			scopedModels: [], modelRegistry: { getAvailable: () => [] },
			ui: { notify: () => undefined },
		};
		try {
			await assert.rejects(
				tool.execute("call-over-batch", {
					tasks: Array.from({ length: 9 }, (_, index) => ({ agent: "researcher", task: `Batch task ${index}` })),
				}, new AbortController().signal, () => undefined, ctx),
				/requested 9 tasks, exceeding the per-call limit of 8/u,
			);
			assert.equal(startedCount, 0);

			// Three active runs leave five free slots and a full batch of eight is accepted; the mock starts all eight, so queueing itself is covered by dispatcher-lifecycle.
			const queued = await tool.execute("call-over-active", {
				tasks: Array.from({ length: 8 }, (_, index) => ({ agent: "researcher", task: `Disjoint ${index}` })),
			}, new AbortController().signal, () => undefined, ctx);
			assert.equal(startedCount, 8);
			assert.equal(queued.details.results.length, 8);
		} finally {
			runtime.threads.clear();
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});
});

describe("parallel task model overrides", () => {
	it("passes per-task model and thinking overrides and keeps top-level model single-run only", async () => {
		const calls: any[] = [];
		let tool: any;
		const pi = {
			on: () => undefined, getActiveTools: () => ["subagent"], getAllTools: () => [],
			registerTool: (value: any) => { tool = value; }, sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, uniqueConfigPath());
		registerSubagentTool(pi, runtime, {
			setEnvironment() {},
			async startBackground(...args: any[]) { const runId = calls.length + 1; calls.push(args); return { runId, exitCode: -1, agent: args[0], task: args[1] }; },
			makeDetails: (mode: "single" | "parallel") => (results: any[]) => ({ mode, results }),
		} as any);
		const ctx = { cwd: process.cwd(), scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } };
		try {
			const res = await tool.execute("call-models", { tasks: [
				{ agent: "researcher", task: "Map the dispatch path", model: "fixture/fast", thinking: "low" },
				{ agent: "worker", task: "Implement the change", model: "fixture/strong" },
				{ agent: "verifier", task: "Review the change" },
			] }, new AbortController().signal, () => undefined, ctx);
			assert.equal(res.details.results.length, 3);
			assert.deepEqual(calls.map((c) => [c[0], c[4]?.modelOverride, c[4]?.thinkingOverride]), [
				["researcher", "fixture/fast", "low"],
				["worker", "fixture/strong", undefined],
				["verifier", undefined, undefined],
			]);
			calls.length = 0;
			await tool.execute("call-models-thinking", { tasks: [{ agent: "worker", task: "Batch task", model: "fixture/batch" }], thinking: "high" }, new AbortController().signal, () => undefined, ctx);
			assert.deepEqual(calls.map((c) => [c[0], c[4]?.modelOverride, c[4]?.thinkingOverride]), [["worker", "fixture/batch", undefined]], "a batch-level thinking value never leaks into a per-task model pin");
			await assert.rejects(tool.execute("call-models-2", { tasks: [{ agent: "researcher", task: "Other" }], model: "fixture/fast" }, new AbortController().signal, () => undefined, ctx), /model applies to a single run only; omit it for a batch and set it per task instead/u);
			await assert.rejects(tool.execute("call-models-3", { tasks: [{ agent: "researcher", task: "Other", model: "   " }] }, new AbortController().signal, () => undefined, ctx), /tasks\[0\]\.model must contain at least one non-whitespace character/u);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
		}
	});
});

describe("internal model handoff prompts", () => {
	it("keeps retained work while guarding against a changed workspace", () => {
		const prompt = buildResumePrompt("Fix the cache race", "the selected model failed");
		assert.match(prompt, /resuming an earlier sub-agent session after the selected model failed/u);
		assert.match(prompt, /Reuse relevant completed work and checks/u);
		assert.match(prompt, /current objective below takes precedence over earlier task requests/u);
		assert.match(prompt, /preserve earlier constraints unless it changes them/u);
		assert.match(prompt, /workspace may have changed.*re-read it unless you read it during this continuation/u);
		assert.match(prompt, /\n\nCurrent objective:\nFix the cache race\n\nComplete the remaining work for this objective/u);
		assert.match(prompt, /result-only handoff/u);
	});

	it("keeps a multi-line objective intact without doubling its final period", () => {
		const prompt = buildResumePrompt("Fix the cache race.\n- keep the API stable.\n", "a handoff");
		assert.match(prompt, /Current objective:\nFix the cache race\.\n- keep the API stable\.\n\nComplete the remaining work/u);
		assert.doesNotMatch(prompt, /\.\./u);
	});
});
