import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { getProjectRoot, getSubagentsRoot } from "../src/storage/fs.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { emptyUsage, formatCompletionBlock, monitor, type RunView } from "../src/core/monitor.ts";
import type { ThreadState } from "../src/agents/roles.ts";
import { RunControl, type AttemptControl, type DeliveryStatus } from "../src/agents/runner.ts";
import { createRuntime, formatRuntimeCompletionBlock, parseExactRunId, stopThreads, type SubagentRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import { createDispatchCore, type DispatchCore } from "../src/agents/dispatcher.ts";
import { registerLookupTools, sendSubagentMessage } from "../src/agents/tools.ts";

type RegisteredTool = {
	exposure?: string;
	executionMode?: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
	defaultActive?: boolean;
	execute: (toolCallId: string, params: any, signal: AbortSignal, onUpdate: (update: unknown) => void, ctx: any) => Promise<any>;
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

// Unique config dir per harness call: getSubagentsRoot hashes dirname(configPath), and a shared dir would let
// concurrent test files' teardowns delete each other's storage.
let harnessSeq = 0;
function harness(configPath = join(tmpdir(), `pi-subagents-control-${process.pid}-${++harnessSeq}`, "config.json"), dispatchCore?: DispatchCore) {
	const tools = new Map<string, RegisteredTool>();
	const sent: unknown[] = [];
	const pi = {
		getActiveTools: () => [],
		getAllTools: () => [],
		on: () => undefined,
		registerTool: (tool: RegisteredTool & { name: string }) => tools.set(tool.name, tool),
		sendMessage: (message: unknown) => sent.push(message),
	} as unknown as ExtensionAPI;
	const runtime = createRuntime(pi, configPath);
	registerLookupTools(pi, runtime, dispatchCore ?? createDispatchCore(runtime));
	return { runtime, tools, sent };
}

function resultText(result: any): string {
	return result.content.map((part: { text?: string }) => part.text ?? "").join("\n");
}

/** Seed a monitor row with an exact id, as a run started in this session would have. */
function seedRun(view: { id: number; agent: string; task: string; status: RunView["status"]; elapsedMs?: number }): void {
	monitor.getRuns().push({ usage: emptyUsage(), elapsedMs: 0, ...view });
}

function makeThread(id: number, state: ThreadState = "running"): SubagentThread {
	return {
		id,
		durableId: `fixture-${id}`,
		agentName: "worker",
		task: "Implement the original objective",
		cwd: process.cwd(),
		executionCwd: process.cwd(),
		isolation: "shared",
		state,
		control: new RunControl("Implement the original objective"),
		generationCompletion: Promise.resolve(),
		lifecycleVersion: 0,
		elapsedMs: 0,
		finalizeIsolation: async () => undefined,
	};
}

async function execute(tool: RegisteredTool, params: Record<string, unknown> = {}, signal = new AbortController().signal): Promise<any> {
	return tool.execute("call-1", params, signal, () => undefined, {
		cwd: process.cwd(), scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined },
	});
}

/** ``sendSubagentMessage`` with an explicit message source, as the `@#id` mention and the Alt+S panel call it. */
async function send(runtime: SubagentRuntime, core: DispatchCore | undefined, params: { id: number; message: string; context?: "summary" }, source: "main" | "user" | "sibling" | "panel") {
	return sendSubagentMessage(runtime, core, { cwd: process.cwd(), hasUI: true, ui: { notify: () => undefined } } as unknown as ExtensionContext, params, { source });
}
async function shutdown(runtime: SubagentRuntime): Promise<void> {
	runtime.threads.clear();
	await runtime.shutdown();
	await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
}

function attachRunning(control: RunControl, attempt: AttemptControl): void {
	const token = control.beginAttempt();
	control.attach(token, attempt);
	control.updateAttemptPhase(token, "running");
}

describe("on-demand lookup tools", () => {
	it("loads status and message when the first run starts and never re-sets active tools", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-activate-"));
		let active = ["read", "subagent"];
		const calls: string[][] = [];
		const pi = {
			getActiveTools: () => [...active],
			getAllTools: () => [{ name: "subagent" }, { name: "subagent_status" }, { name: "subagent_message" }],
			setActiveTools: (names: string[]) => { active = [...names]; calls.push(active); },
			on: () => undefined,
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "config.json"));
		try {
			runtime.activateRunTools();
			assert.deepEqual(active, ["read", "subagent", "subagent_status", "subagent_message"]);
			assert.equal(calls.length, 1);
			runtime.activateRunTools();
			assert.equal(calls.length, 1, "active tools are left untouched once loaded");
		} finally {
			await runtime.shutdown();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("subagent_status", () => {
	it("registers status and message controls with accurate single-run wait semantics", async () => {
		const { runtime, tools } = harness();
		try {
			assert.deepEqual([...tools.keys()].sort(), ["subagent_message", "subagent_status"]);
			const status = tools.get("subagent_status")!;
			assert.equal(status.exposure, "direct");
			assert.equal(status.defaultActive, false);
			assert.equal(status.executionMode, "parallel");
			assert.equal(status.annotations?.readOnlyHint, true);
			assert.equal(status.annotations?.destructiveHint, false);
			assert.doesNotMatch((status as any).promptSnippet ?? "", /outside codemode/u);
			assert.doesNotMatch((status as any).description ?? "", /codemode/u);
			const message = tools.get("subagent_message")!;
			assert.equal(message.exposure, "direct");
			assert.equal(message.defaultActive, false);
			assert.equal(message.executionMode, "parallel");
			assert.doesNotMatch((message as any).promptSnippet ?? "", /outside codemode/u);
			assert.doesNotMatch((message as any).description ?? "", /codemode/u);
			// The "children cannot see your text replies" rule lives once, in the <subagents> system prompt section; the tool carries no duplicate guideline.
			assert.equal((message as { promptGuidelines?: string[] }).promptGuidelines, undefined, "subagent_message does not repeat the system-prompt rule");
			assert.match((message as any).description ?? "", /running or queued\/starting child/u);
			const waitDescription = (message as any).parameters?.properties?.wait?.description ?? "";
			assert.match(waitDescription, /completed-run follow-up.*Ignored when steering a running child/u);
			assert.doesNotMatch(waitDescription, /concurrent runs|remaining runs/u);
		} finally { await shutdown(runtime); }
	});

	it("returns an empty list and an explicit unknown-id error", async () => {
		const { runtime, tools } = harness();
		try {
			assert.ok(tools.has("subagent_status"), "the status interface must be registered");
			const status = tools.get("subagent_status")!;
			const empty = await execute(status);
			assert.deepEqual(empty.details, { runs: [] });
			assert.match(resultText(empty), /no subagent runs/i);
			const missing = await execute(status, { id: 999 });
			assert.equal(missing.isError, true);
			assert.deepEqual(missing.details, { runs: [] });
			assert.match(resultText(missing), /#999/);
		} finally { await shutdown(runtime); }
	});

	it("returns the existing full-result artifact without rewriting it or redelivering completion", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-status-result-"));
		const { runtime, tools, sent } = harness(join(root, "config.json"));
		const thread = makeThread(8, "completed");
		const output = Array.from({ length: 140 }, (_, index) => `Result line ${index}`).join("\n");
		thread.lastResult = {
			agent: "worker", task: thread.task, exitCode: 0, stderr: "", usage: emptyUsage(),
			messages: [{ role: "assistant", content: [{ type: "text", text: output }], stopReason: "stop" } as never],
		};
		runtime.threads.set(8, thread);
		runtime.registerRunResult(8, thread.lastResult);
		const resultRoot = join(root, "results");
		formatCompletionBlock(thread.lastResult, { resultRoot });
		try {
			for (let index = 0; index < 2; index++) {
				const response = await execute(tools.get("subagent_status")!, { id: 8 });
				const [run] = response.details.runs;
				assert.equal(typeof run.resultFile, "string", "status must expose the full result's recorded path");
				assert.equal(await readFile(run.resultFile, "utf8"), output);
				assert.equal(run.cwd, process.cwd());
			}
			assert.equal((await readdir(resultRoot)).length, 1);
			const expired = thread.lastResult.resultFile!;
			await rm(expired);
			const refreshed = await execute(tools.get("subagent_status")!, { id: 8 });
			const [run] = refreshed.details.runs;
			assert.notEqual(run.resultFile, expired);
			assert.equal(await readFile(run.resultFile, "utf8"), output);
			assert.equal(sent.length, 0);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("returns settled evidence on exact lookup without repeating it in the run list", async () => {
		const { runtime, tools, sent } = harness();
		const thread = makeThread(9, "completed");
		thread.lastResult = {
			agent: "worker", task: thread.task, exitCode: 0, stderr: "", usage: emptyUsage(),
			messages: [{ role: "assistant", content: [{ type: "text", text: "Fixed parser. node --test test/parser.test.ts → 4 passed." }], stopReason: "stop" } as never],
		};
		runtime.threads.set(thread.id, thread);
		try {
			const status = tools.get("subagent_status")!;
			assert.doesNotMatch(resultText(await execute(status)), /4 passed/);
			const detailResponse = await execute(status, { id: 9 });
			const selected = resultText(detailResponse);
			assert.match(selected, /result: /u);
			assert.match(await readFile(detailResponse.details.runs[0].resultFile, "utf8"), /4 passed/);
			assert.equal(sent.length, 0);
		} finally { await shutdown(runtime); }
	});

	it("reads live progress without waiting for settlement, mutating the run, or delivering results", async () => {
		const { runtime, tools, sent } = harness();
		const thread = makeThread(7);
		const pending = deferred();
		thread.generationCompletion = pending.promise;
		let stops = 0;
		attachRunning(thread.control, { stop: async () => { stops++; } });
		runtime.threads.set(thread.id, thread);
		seedRun({ id: 7, agent: "worker", task: thread.task, status: "running", elapsedMs: 1200 });
		monitor.recordToolStart(7, "read", "read src/index.ts");
		try {
			assert.ok(tools.has("subagent_status"), "the status interface must be registered");
			const response = await execute(tools.get("subagent_status")!, { id: 7 });
			const [run] = response.details.runs;
			assert.equal(run.id, 7);
			assert.equal(run.state, "running");
			assert.match(run.activity, /read src\/index.ts/);
			assert.ok(run.elapsedMs >= 1200);
			assert.equal(thread.state, "running");
			assert.equal(thread.lifecycleVersion, 0);
			assert.equal(thread.control.getPhase(), "running");
			assert.equal(thread.task, "Implement the original objective");
			assert.equal(stops, 0);
			assert.equal(sent.length, 0);
			assert.equal(runtime.settledRuns.size, 0);
		} finally { pending.resolve(); await shutdown(runtime); }
	});

	it("keeps terminal failures queryable after monitor rows are swept and uses exact ids", async () => {
		const { runtime, tools } = harness();
		const thread = makeThread(1, "failed");
		thread.elapsedMs = 440_000;
		thread.lastResult = {
			agent: "worker", task: thread.task, runId: 1, exitCode: 17, stopReason: "error",
			errorMessage: "Subagent RPC process exited before settling (code=17).",
			messages: [], stderr: "", usage: emptyUsage(), sessionDir: "/retained/session-1",
		};
		runtime.threads.set(1, thread);
		runtime.threads.set(10, makeThread(10, "queued"));
		runtime.registerRunResult(1, thread.lastResult);
		seedRun({ id: 1, agent: "worker", task: thread.task, status: "failed" });
		monitor.beginTurn();
		try {
			assert.ok(tools.has("subagent_status"), "the status interface must be registered");
			const response = await execute(tools.get("subagent_status")!, { id: 1 });
			assert.equal(response.details.runs.length, 1);
			const [run] = response.details.runs;
			assert.equal(run.state, "failed");
			assert.equal(run.elapsedMs, 440_000);
			assert.equal(run.exitCode, 17);
			assert.match(run.errorMessage, /code=17/);
			assert.equal(run.sessionDir, "/retained/session-1");
			assert.match(resultText(response), /code=17/);
			const all = await execute(tools.get("subagent_status")!);
			assert.deepEqual(all.details.runs.map((item: any) => item.id), [1, 10]);
		} finally { await shutdown(runtime); }
	});

	it("distinguishes queue waits, Git settlement, and stopping work", async () => {
		const { runtime, tools } = harness();
		const queued = makeThread(21, "queued");
		const settling = makeThread(22);
		settling.lifecycleOperation = "settle";
		settling.isolation = "worktree";
		runtime.threads.set(21, queued);
		runtime.threads.set(22, settling);
		const stopping = makeThread(24, "stopped");
		stopping.retired = true;
		stopping.lifecycleOperation = "stop";
		runtime.threads.set(24, stopping);
		seedRun({ id: 21, agent: "worker", task: queued.task, status: "queued" });
		try {
			assert.ok(tools.has("subagent_status"), "the status interface must be registered");
			const response = await execute(tools.get("subagent_status")!);
			assert.deepEqual(response.details.runs.map((run: any) => run.state), ["queued", "settling", "stopping"]);
			assert.match(resultText(response), /^#21 worker · queued · \S+ — starting$/mu);
		} finally { await shutdown(runtime); }
	});
});

describe("subagent_message", () => {
	it("routes steering to the selected active run and reports acknowledgement", async () => {
		const { runtime, tools } = harness();
		const thread = makeThread(61);
		let received = "";
		attachRunning(thread.control, { stop: async () => {}, steer: async (message) => { received = message; return { disposition: "queued", acknowledgedAt: Date.now(), requestId: "steer-61" }; } });
		runtime.threads.set(61, thread);
		try {
			const response = await execute(tools.get("subagent_message")!, { id: 61, message: "Check the caller too" });
			assert.equal(received, "Check the caller too");
			assert.match(resultText(response), /Received by #61.*queued.*Model execution is not yet confirmed/u);
			assert.match(resultText(response), /Leave the run's owned work to the child/u);
			assert.equal(response.details.steering.requestId, "steer-61");
			const status = await execute(tools.get("subagent_status")!, { id: 61 });
			assert.match(resultText(status), /last steering: queued.*request steer-61.*Check the caller too/u);
			const tool = tools.get("subagent_message")! as any;
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
			assert.match(tool.renderResult(response, { expanded: false }, theme).render(120).join("\n"), /Received by #61.*queued/u);
			const unknown = await execute(tools.get("subagent_message")!, { id: 62, message: "Check" });
			assert.equal(unknown.isError, true);
		} finally { await shutdown(runtime); }
	});

	it("does not report receipt before the child acknowledges or call a handled input queued", async () => {
		const { runtime, tools } = harness();
		const received = deferred();
		const acknowledge = deferred();
		const thread = makeThread(62);
		attachRunning(thread.control, { stop: async () => {}, steer: async () => {
			received.resolve();
			await acknowledge.promise;
			return { disposition: "handled", acknowledgedAt: Date.now(), requestId: "steer-62" };
		} });
		runtime.threads.set(62, thread);
		let returned = false;
		try {
			const pending = execute(tools.get("subagent_message")!, { id: 62, message: "Handle this input" }).then((result) => { returned = true; return result; });
			await received.promise;
			assert.equal(returned, false);
			assert.equal(thread.lastSteering, undefined);
			acknowledge.resolve();
			const result = await pending;
			assert.match(resultText(result), /Received by #62.*handled by an input hook/u);
			assert.doesNotMatch(resultText(result), /queued/u);
			assert.equal(runtime.threads.get(62)?.lastSteering?.disposition, "handled");
		} finally { acknowledge.resolve(); await shutdown(runtime); }
	});

	it("buffers steering for a queued run, records lastSteering, and preserves waiting-for activity", async () => {
		const { runtime, tools } = harness();
		const queued = makeThread(610, "queued");
		runtime.threads.set(610, queued);
		seedRun({ id: 610, agent: "worker", task: queued.task, status: "queued" });
		monitor.setActivity(610, "waiting for #1 (src/a.ts)");
		try {
			const response = await execute(tools.get("subagent_message")!, { id: 610, message: "Include edge cases" });
			assert.equal(response.isError, undefined);
			assert.match(resultText(response), /Received by #610 · buffered while starting\/queued; will be delivered automatically as soon as the child starts\./u);
			assert.match(resultText(response), /Leave the run's owned work to the child/u);
			assert.equal(response.details.steering.disposition, "buffered");
			assert.equal(queued.lastSteering?.disposition, "buffered");
			assert.equal(queued.lastSteering?.message, "Include edge cases");
			assert.equal(monitor.findRun(610)?.activity, "waiting for #1 (src/a.ts)");
			assert.deepEqual(queued.messages?.map((m) => ({ kind: m.kind, source: m.source, state: m.state, text: m.text })), [{ kind: "steer", source: "main", state: "buffered", text: "Include edge cases" }], "a buffered steer is logged as still unknown to the child");
			assert.deepEqual(queued.control.drainBufferedSteers().map((s) => s.text), ["Include edge cases"]);
		} finally { await shutdown(runtime); }
	});

	it("preserves the last acknowledged message when later steering is rejected", async () => {
		const { runtime, tools } = harness();
		const thread = makeThread(62);
		attachRunning(thread.control, { stop: async () => {}, steer: async () => ({ disposition: "queued", acknowledgedAt: Date.now() }) });
		runtime.threads.set(62, thread);
		try {
			const result = await execute(tools.get("subagent_message")!, { id: 62, message: "Check" });
			assert.match(resultText(result), /queued for the next steering boundary/u);
			attachRunning(thread.control, { stop: async () => {}, steer: async () => { throw new Error("child rejected message"); } });
			const rejected = await execute(tools.get("subagent_message")!, { id: 62, message: "Another check" });
			assert.equal(rejected.isError, true);
			assert.match(resultText(rejected), /child rejected message/u);
			assert.equal(thread.lastSteering?.message, "Check");
			assert.deepEqual(thread.messages?.map((m) => [m.text, m.state, m.note]), [["Check", "queued", undefined], ["Another check", "rejected", "child rejected message"]], "a refused steer is kept and explains why");
		} finally { await shutdown(runtime); }
	});

	it("logs every steer with its source and follows child-side delivery reports; handled never becomes delivered", async () => {
		const { runtime, tools, sent } = harness();
		const thread = makeThread(60);
		const reports: Array<(status: DeliveryStatus) => void> = [], acks: Array<"queued" | "handled"> = ["queued", "queued", "handled"];
		attachRunning(thread.control, { stop: async () => {}, steer: async (_message, onStatus) => { if (onStatus) reports.push(onStatus); return { disposition: acks[reports.length - 1] ?? "queued", acknowledgedAt: Date.now(), requestId: `steer-${reports.length}` }; } });
		runtime.threads.set(60, thread);
		seedRun({ id: 60, agent: "worker", task: thread.task, status: "running" });
		try {
			const fromMain = await execute(tools.get("subagent_message")!, { id: 60, message: "Check the caller" });
			assert.equal(fromMain.isError, undefined);
			assert.equal((await send(runtime, undefined, { id: 60, message: "Include edge cases" }, "panel")).ok, true);
			assert.equal((await send(runtime, undefined, { id: 60, message: "Pause after the next test run" }, "user")).ok, true);
			const log = thread.messages!;
			assert.deepEqual(log.map((m) => [m.kind, m.source, m.text, m.state, m.note]), [
				["steer", "main", "Check the caller", "queued", undefined], ["steer", "panel", "Include edge cases", "queued", undefined], ["steer", "user", "Pause after the next test run", "handled", undefined],
			], "each message is logged separately with the state its acknowledgement proves");
			assert.equal(new Set(log.map((m) => m.id)).size, 3); assert.ok(log.every((m) => m.sentAt <= Date.now()));
			assert.equal(thread.lastSteering?.message, "Pause after the next test run", "lastSteering still mirrors the newest acknowledgement");

			// Later child-side reports refine the log without touching the receipt-based lastSteering.
			reports[0]!({ state: "delivered" }); reports[1]!({ state: "dropped", note: "The subagent finished before injecting the message." }); reports[2]!({ state: "delivered" });
			assert.deepEqual(log.map((m) => [m.text, m.state, m.note]), [
				["Check the caller", "delivered", undefined], ["Include edge cases", "dropped", "The subagent finished before injecting the message."], ["Pause after the next test run", "handled", undefined],
			], "an input hook consumed the handled message, so no later report may call it delivered");
			const status = resultText(await execute(tools.get("subagent_status")!, { id: 60 }));
			assert.match(status, /last steering: handled/u);

			// When the newest steer transitions from queued to dropped, subagent_status surfaces the observed dropped state and note.
			assert.equal((await send(runtime, undefined, { id: 60, message: "Final steer before exit" }, "main")).ok, true);
			reports[3]!({ state: "dropped", note: "The subagent finished before injecting the message." });
			const droppedStatus = await execute(tools.get("subagent_status")!, { id: 60 });
			assert.equal(droppedStatus.details.runs[0].lastSteering.state, "dropped");
			assert.match(resultText(droppedStatus), /last steering: dropped \(The subagent finished before injecting the message\.\)/u);
			// An in-flight buffered steer appended before acknowledgement must not overwrite the acknowledged steer's state.
			thread.messages!.push({ id: "m-inflight", kind: "steer", source: "main", sentAt: Date.now(), text: "Pending acknowledgement", state: "buffered" });
			const duringInflight = await execute(tools.get("subagent_status")!, { id: 60 });
			assert.equal(duringInflight.details.runs[0].lastSteering.state, "dropped");
			assert.equal(duringInflight.details.runs[0].lastSteering.message, "Final steer before exit");
			assert.equal(sent.length, 0);
		} finally { await shutdown(runtime); }
	});

	it("records a follow-up on the source run: delivered once the new run accepts its prompt, rejected with the reason otherwise", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-followup-log-"));
		let launches = 0;
		const core = { setEnvironment() {}, async startBackground() {
			launches++;
			if (launches > 2) return { agent: "worker", task: "", exitCode: 1, messages: [], stderr: "no free slot", usage: emptyUsage(), errorMessage: "no free slot", dispatchFailed: true };
			const next = makeThread(60 + launches, "queued"); runtime.threads.set(next.id, next); return { runId: next.id };
		} } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		const source = makeThread(72, "completed");
		runtime.threads.set(72, source);
		try {
			const tool = tools.get("subagent_message")!;
			const accepted = await send(runtime, core, { id: 72, message: "Verify the callers", context: "summary" }, "panel");
			assert.equal(accepted.ok, true, accepted.text);
			assert.deepEqual({ kind: source.messages![0]!.kind, source: source.messages![0]!.source, text: source.messages![0]!.text, runId: source.messages![0]!.runId, state: source.messages![0]!.state },
				{ kind: "follow-up", source: "panel", text: "Verify the callers", runId: 61, state: "buffered" }, "a queued follow-up counts as unknown to its child until the prompt is accepted");
			runtime.threads.get(61)!.control.acceptPrompt();
			assert.equal(source.messages![0]!.state, "delivered");

			const failed = await execute(tool, { id: 72, message: "Add the regression test", context: "summary" });
			assert.equal(failed.isError, undefined, resultText(failed));
			assert.equal(source.messages![1]!.state, "buffered");
			runtime.threads.get(62)!.control.markSettled("Run failed: Fixture selected model unavailable");
			assert.deepEqual([source.messages![1]!.state, source.messages![1]!.note], ["rejected", "Run failed: Fixture selected model unavailable"], "a run that ends before accepting the prompt rejects the follow-up");

			const notStarted = await execute(tool, { id: 72, message: "Run the checks", context: "summary" });
			assert.equal(notStarted.isError, true);
			assert.deepEqual([source.messages![2]!.state, source.messages![2]!.note, source.messages![2]!.runId], ["rejected", "Could not continue #72: no free slot", undefined], "a follow-up that never starts is rejected with the dispatch error");
			assert.equal(launches, 3);
			assert.equal(source.lastSteering, undefined, "follow-ups never masquerade as steering receipts");
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("copies the completed session and preserves role and workspace for the new run", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-followup-"));
		let captured: any;
		const core = { setEnvironment() {}, async startBackground(...args: any[]) { captured = args; return { runId: 77 }; } } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		const source = makeThread(63, "completed");
		source.agentName = "researcher";
		source.automaticIsolation = true;
		source.sessionId = "test-session";
		source.sessionDir = join(root, "source");
		await mkdir(source.sessionDir);
		await writeFile(join(source.sessionDir, "2026_test-session.jsonl"), "original context");
		runtime.threads.set(63, source);
		try {
			const response = await execute(tools.get("subagent_message")!, { id: 63, message: "Find the missing evidence" });
			assert.equal(response.isError, undefined);
			assert.equal(response.details.id, 77);
			assert.equal(captured[0], "researcher");
			assert.equal(captured[1], "Follow-up to run #63:\nFind the missing evidence", "a deterministic objective keeps duplicate admission");
			assert.equal(captured[2], source.cwd);
			assert.equal(captured[3], source.isolation, "the follow-up keeps the source run's isolation mode");
			assert.equal(captured[4].automaticIsolation, true, "a follow-up keeps the source run's automatic-isolation fallback");
			assert.notEqual(captured[4].resumeSession.sessionDir, source.sessionDir);
			assert.equal(await readFile(join(captured[4].resumeSession.sessionDir, "2026_test-session.jsonl"), "utf8"), "original context");
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	for (const context of [undefined, "auto", "session"] as const) {
		it(`defaults to summary when history is unavailable; context=${context ?? "omitted"}`, async () => {
			const root = await mkdtemp(join(tmpdir(), "pi-subagents-missing-session-"));
			let captured: any;
			const core = { setEnvironment() {}, async startBackground(...args: any[]) { captured = args; return { runId: 80 }; } } as unknown as DispatchCore;
			const { runtime, tools } = harness(join(root, "config.json"), core);
			const source = makeThread(65, "completed");
			source.sessionId = "expired-session";
			source.sessionDir = join(root, "expired");
			source.lastResult = {
				agent: source.agentName, task: source.task, exitCode: 0, stderr: "", usage: emptyUsage(),
				messages: [{ role: "assistant", content: [{ type: "text", text: "Implemented the cache fix; next verify callers." }], stopReason: "stop" } as never],
			};
			runtime.threads.set(source.id, source);
			try {
				const status = await execute(tools.get("subagent_status")!, { id: source.id });
				assert.equal(status.details.runs[0].followUpContext, "summary");
				assert.match(resultText(status), /follow-up: summary/u);
				const response = await execute(tools.get("subagent_message")!, { id: source.id, message: "Verify the callers", context });
				if (context === "session") {
					assert.equal(response.isError, true);
					assert.equal(captured, undefined, "strict session continuation must never silently discard history");
					assert.match(resultText(response), /context: "auto"|context: "summary"/u);
				} else {
					assert.equal(response.isError, undefined);
					assert.equal(response.details.context, "summary");
					assert.match(response.details.fallbackReason, /session.*unavailable/iu);
					assert.match(resultText(response), /summary.*session.*unavailable/iu);
					assert.equal(captured[4].resumeSession, undefined);
					assert.equal(captured[1], "Follow-up to run #65:\nVerify the callers");
					assert.match(captured[4].stdinText, /Verify the callers[\s\S]*Implemented the cache fix/u);
				}
				assert.equal(existsSync(join(getProjectRoot(join(root, "config.json"), source.cwd), "sessions")), false);
			} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
		});
	}

	it("falls back once when the retained file disappears during copying", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-copy-race-"));
		let starts = 0;
		const core = { setEnvironment() {}, async startBackground(...args: any[]) {
			starts++;
			assert.equal(args[4].resumeSession, undefined);
			return { runId: 81 };
		} } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		const source = makeThread(66, "completed");
		source.sessionDir = join(root, "source");
		source.sessionId = "copy-race";
		await mkdir(source.sessionDir);
		const sessionFile = join(source.sessionDir, "2026_copy-race.jsonl");
		await writeFile(sessionFile, "retained history");
		runtime.threads.set(source.id, source);
		const originalCopy = fsPromises.copyFile;
		t.mock.method(fsPromises, "copyFile", async (...args: Parameters<typeof fsPromises.copyFile>) => {
			await rm(sessionFile);
			return originalCopy(...args);
		});
		syncBuiltinESMExports();
		try {
			const response = await execute(tools.get("subagent_message")!, { id: source.id, message: "Continue" });
			assert.equal(response.isError, undefined);
			assert.equal(response.details.context, "summary");
			assert.equal(starts, 1);
			assert.deepEqual(await readdir(join(getProjectRoot(join(root, "config.json"), source.cwd), "sessions")), []);
		} finally {
			t.mock.restoreAll(); syncBuiltinESMExports();
			await shutdown(runtime); await rm(root, { recursive: true, force: true });
		}
	});

	it("does not dispatch a summary if the source is retired while preparing the follow-up", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-retired-followup-"));
		const source = makeThread(67, "completed");
		let starts = 0;
		const core = { setEnvironment() { source.retired = true; }, async startBackground() { starts++; return { runId: 82 }; } } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		runtime.threads.set(source.id, source);
		try {
			const response = await execute(tools.get("subagent_message")!, { id: source.id, message: "Continue", context: "summary" });
			assert.equal(response.isError, true);
			assert.equal(starts, 0);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("does not start a follow-up after the parent call is cancelled", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cancelled-followup-"));
		const abort = new AbortController();
		let starts = 0;
		const core = { setEnvironment() { abort.abort(); }, async startBackground() { starts++; return { runId: 83 }; } } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		runtime.threads.set(68, makeThread(68, "completed"));
		try {
			const response = await execute(tools.get("subagent_message")!, { id: 68, message: "Continue" }, abort.signal);
			assert.equal(response.isError, true);
			assert.match(resultText(response), /cancelled/iu);
			assert.equal(starts, 0);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("gives recovery guidance for stopped and failed runs without waiting or restarting", async () => {
		const { runtime, tools } = harness();
		try {
			for (const state of ["stopped", "failed"] as const) {
				runtime.threads.set(69, makeThread(69, state));
				const response = await execute(tools.get("subagent_message")!, { id: 69, message: "Continue" });
				assert.equal(response.isError, true);
				assert.match(resultText(response), /subagent_status.*unfinished work in main/u);
				assert.doesNotMatch(resultText(response), /wait/u);
			}
			const settling = makeThread(70, "running");
			settling.lifecycleOperation = "settle";
			runtime.threads.set(70, settling);
			const settlingResponse = await execute(tools.get("subagent_message")!, { id: 70, message: "Continue" });
			assert.equal(settlingResponse.isError, true);
			assert.match(resultText(settlingResponse), /Run #70 is settling;/u);
		} finally { await shutdown(runtime); }
	});

	it("sends evidence to a summary child and rejects a second launch of the objective with session history", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-summary-"));
		const { runtime, tools } = harness(join(root, "config.json"));
		const source = makeThread(64, "completed");
		source.cwd = root;
		source.executionCwd = join(root, "deleted-worktree");
		source.task = "Fix cache race\nOwned paths:\n- src/cache.ts";
		source.sessionId = "summary-source";
		source.sessionDir = join(root, "source");
		await mkdir(source.sessionDir);
		await writeFile(join(source.sessionDir, "2026_summary-source.jsonl"), "context");
		source.lastResult = {
			agent: "worker", task: source.task, exitCode: 0, stderr: "", usage: emptyUsage(),
			referencedFiles: [join(source.executionCwd, "src", "cache.ts")],
			messages: [
				{ role: "assistant", content: [{ type: "text", text: "Found a race in src/cache.ts" }], stopReason: "stop" } as never,
			],
		};
		runtime.threads.set(64, source);
		const previousScript = process.argv[1];
		try {
			const child = join(root, "echo-brief.mjs");
			await writeFile(child, `
import { createInterface } from "node:readline";
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.type !== "prompt") return;
  send({ type: "agent_start" });
  send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: request.message }], stopReason: "stop" } });
  send({ type: "agent_settled" });
});`);
			process.argv[1] = child;
			const tool = tools.get("subagent_message")!;
			const request = { id: 64, message: "Now add the regression test", wait: true };
			const response = await execute(tool, { ...request, context: "summary" });
			assert.equal(response.isError, undefined, resultText(response));
			const followUp = runtime.threads.get(response.details.id)!;
			assert.equal(followUp.task, "Follow-up to run #64:\nNow add the regression test");
			assert.equal(followUp.lastResult?.task, followUp.task);
			assert.match(resultText(response), /result: /u);
			const saved = await readFile(followUp.lastResult!.resultFile!, "utf8");
			assert.match(saved, /Now add the regression test[\s\S]*Found a race in src\/cache\.ts/u);
			assert.match(saved, /Owned paths:\n- src\/cache\.ts/u, "earlier multi-line brief structure is preserved");
			assert.match(saved, /Files referenced in earlier tool calls:\n- src[\\/]cache\.ts/u, "stale temporary worktree paths are remapped relative to the project");
			assert.doesNotMatch(saved, /deleted-worktree/u);
			const sessions = join(getProjectRoot(runtime.configPath, root), "sessions");
			const beforeRetry = await readdir(sessions);
			const retry = await execute(tool, { ...request, context: "session" });
			assert.equal(retry.isError, true);
			assert.ok(resultText(retry).includes(`Run #${followUp.id} (worker) already owns this logical phase`));
			assert.equal(runtime.threads.size, 2);
			assert.deepEqual(await readdir(sessions), beforeRetry, "the rejected session copy must be reclaimed");
		} finally {
			process.argv[1] = previousScript;
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("allows steering an active run at full capacity and queues a sixth follow-up continuation", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-followup-cap-"));
		let starts = 0;
		const core = { setEnvironment() {}, async startBackground() { starts++; return { runId: 90 }; } } as unknown as DispatchCore;
		const { runtime, tools } = harness(join(root, "config.json"), core);
		// Five slots come from the settings, so the receipts below must report the configured limit rather than the default.
		await writeFile(join(root, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, maxConcurrent: 5 }));
		for (const id of [1, 2, 3, 4, 5]) {
			const active = makeThread(id, "running");
			attachRunning(active.control, { stop: async () => {}, steer: async () => ({ disposition: "queued", acknowledgedAt: Date.now(), requestId: `steer-${id}` }) });
			runtime.threads.set(id, active);
		}
		const completed = makeThread(6, "completed");
		completed.sessionId = "retained";
		completed.sessionDir = join(root, "source");
		await mkdir(completed.sessionDir);
		await writeFile(join(completed.sessionDir, "2026_retained.jsonl"), "history");
		runtime.threads.set(6, completed);
		try {
			const steered = await execute(tools.get("subagent_message")!, { id: 3, message: "Refine boundary" });
			assert.equal(steered.isError, undefined);
			assert.match(resultText(steered), /Received by #3/u);

			const queued = await execute(tools.get("subagent_message")!, { id: 6, message: "Spawn sixth run" });
			assert.equal(queued.isError, undefined);
			assert.match(resultText(queued), /Follow-up #90 from #6 with its retained session started\.\nDispatch slots: 0\/5 free; new runs queue until a slot frees\./u);
			assert.equal(starts, 1);

			// When the queued follow-up is waiting on an overlapping writer, both follow-up receipt and status show waitingFor.
			const queuedThread = makeThread(90, "queued");
			queuedThread.waitingFor = "#1 (src/a.ts)";
			runtime.threads.set(90, queuedThread);
			const status = await execute(tools.get("subagent_status")!, { id: 90 });
			assert.match(resultText(status), /#90 worker · queued · \S+ — waiting for #1 \(src\/a\.ts\)/u);
			const waitedFollowUp = await execute(tools.get("subagent_message")!, { id: 6, message: "Spawn seventh run" });
			assert.equal(waitedFollowUp.isError, undefined);
			assert.match(resultText(waitedFollowUp), /Follow-up #90 from #6 with its retained session queued after #1 \(src\/a\.ts\)\./u);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});
});

describe("stopThreads and parseExactRunId", () => {
	it("stops an active attempt and produces its partial result once without inventing shared-checkout integration work", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-stop-"));
		const { runtime } = harness(join(root, "config.json"));
		const thread = makeThread(31);
		thread.lastResult = {
			agent: "worker", task: thread.task, exitCode: 1,
			messages: [{ role: "assistant", content: [{ type: "text", text: "Partial edits are in src/index.ts" }], stopReason: "toolUse" } as never],
			stderr: "", usage: emptyUsage(),
		};
		let stops = 0;
		attachRunning(thread.control, { stop: async () => { stops++; } });
		runtime.threads.set(31, thread);
		seedRun({ id: 31, agent: "worker", task: thread.task, status: "running" });
		try {
			const outcome = await stopThreads(runtime, [31], "Stopped by /subagents-stop.");
			assert.equal(thread.state, "stopped");
			assert.equal(thread.retired, true);
			assert.equal(monitor.findRun(31), undefined);
			assert.equal(stops, 1);
			assert.equal(runtime.settledRuns.get(31)?.stopReason, "aborted");
			assert.deepEqual(outcome.stopped, ["#31 worker"]);
			assert.deepEqual(outcome.pendingIntegration, []);
			assert.equal(outcome.completionResults.length, 1);
			const block = formatRuntimeCompletionBlock(runtime, outcome.completionResults[0]!, process.cwd());
			assert.match(block, /✗ #31 worker.*failed: Stopped by \/subagents-stop\..*result: /u);
			assert.match(await readFile(outcome.completionResults[0]!.resultFile!, "utf8"), /Partial edits are in src\/index\.ts/);
			const repeated = await stopThreads(runtime, [31], "Stopped by /subagents-stop.");
			assert.deepEqual(repeated.stopped, []);
			assert.deepEqual(repeated.completionResults, []);
			assert.equal(stops, 1, "retiring the same run twice must not stop or report it again");
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("keeps per-model usage totals when stopped runs are delivered together", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-stop-models-"));
		const { runtime, sent } = harness(join(root, "config.json"));
		for (const [id, model] of [[51, "test/alpha"], [52, "test/beta"]] as const) {
			const thread = makeThread(id);
			thread.lastResult = {
				agent: "worker", task: thread.task, exitCode: 1, messages: [], stderr: "", model,
				usage: { ...emptyUsage(), input: 1_000, cost: 0.01 },
			};
			attachRunning(thread.control, { stop: async () => {} });
			runtime.threads.set(id, thread);
		}
		try {
			const { completionResults } = await stopThreads(runtime, [51, 52], "Stopped by /subagents-stop.");
			runtime.sendCompletionGroup(completionResults.map((result) => ({
				runId: result.runId,
				agent: result.agent,
				block: formatRuntimeCompletionBlock(runtime, result, process.cwd()),
				resultFile: result.resultFile,
				usage: result.usage,
				model: result.model,
			})));
			assert.equal(sent.length, 1);
			const message = sent[0] as { content: string; details?: { totals?: string } };
			assert.doesNotMatch(message.content, /Totals:/u);
			assert.match(message.details?.totals ?? "", /test\/alpha: .* · test\/beta: /u);
			assert.doesNotMatch(message.details?.totals ?? "", /unknown model/u);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("claims and interrupts all active runs before waiting for any one to quiesce", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-stop-all-"));
		const { runtime } = harness(join(root, "config.json"));
		const release = deferred();
		const started = deferred();
		const order: number[] = [];
		const first = makeThread(41);
		const second = makeThread(42);
		attachRunning(first.control, { stop: async () => { order.push(41); await release.promise; } });
		attachRunning(second.control, { stop: async () => { order.push(42); started.resolve(); } });
		runtime.threads.set(41, first);
		runtime.threads.set(42, second);
		try {
			const stopping = stopThreads(runtime, [41, 42], "Stopped by /subagents-stop.");
			await started.promise;
			assert.deepEqual(order, [41, 42]);
			assert.equal(first.retired, true);
			assert.equal(second.retired, true);
			release.resolve();
			await stopping;
			assert.equal(runtime.settledRuns.size, 2);
		} finally { release.resolve(); await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});

	it("keeps the isolated checkout until a timed-out child finishes stopping", async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-slow-stop-"));
		const { runtime } = harness(join(root, "config.json"));
		const release = deferred();
		const thread = makeThread(43);
		thread.isolation = "worktree";
		thread.generationCompletion = release.promise;
		let finalized = false;
		thread.finalizeIsolation = async () => { finalized = true; return undefined; };
		attachRunning(thread.control, { stop: () => release.promise });
		runtime.threads.set(thread.id, thread);
		const schedule = globalThis.setTimeout;
		t.mock.method(globalThis, "setTimeout", (callback: () => void, delay?: number) => schedule(callback, delay === 20_000 ? 10 : delay));
		const keepAlive = schedule(() => undefined, 2_000);
		try {
			await stopThreads(runtime, [43], "Stopped by /subagents-stop.");
			assert.equal(finalized, false, "the child can still write after the stop deadline");
			release.resolve();
			await thread.generationCompletion;
			assert.equal(finalized, true);
		} finally {
			clearTimeout(keepAlive);
			release.resolve();
			await shutdown(runtime);
			await rm(root, { recursive: true, force: true });
		}
	});

	it("parses exact numeric ids and does not prefix-match other runs", async () => {
		assert.equal(parseExactRunId("12"), 12);
		assert.equal(parseExactRunId(" #12 "), 12);
		assert.equal(parseExactRunId(""), undefined);
		assert.equal(parseExactRunId(undefined), undefined);
		assert.equal(parseExactRunId("0"), undefined);
		assert.equal(parseExactRunId("-1"), undefined);
		assert.equal(parseExactRunId("12a"), undefined);

		const root = await mkdtemp(join(tmpdir(), "pi-subagents-stop-exact-"));
		const { runtime } = harness(join(root, "config.json"));
		const thread12 = makeThread(12);
		let stops12 = 0;
		attachRunning(thread12.control, { stop: async () => { stops12++; } });
		runtime.threads.set(12, thread12);
		try {
			const miss = await stopThreads(runtime, [parseExactRunId("1")!], "Stopped by /subagents-stop.");
			assert.deepEqual(miss.stopped, []);
			assert.equal(thread12.state, "running");
			assert.equal(thread12.retired, undefined);
			assert.equal(stops12, 0);

			const hit = await stopThreads(runtime, [parseExactRunId(" #12 ")!], "Stopped by /subagents-stop.");
			assert.deepEqual(hit.stopped, ["#12 worker"]);
			assert.deepEqual(hit.pendingIntegration, []);
			assert.equal(thread12.state, "stopped");
			assert.equal(thread12.retired, true);
			assert.equal(stops12, 1);
		} finally { await shutdown(runtime); await rm(root, { recursive: true, force: true }); }
	});
});
