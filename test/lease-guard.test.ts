import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSubagentTool } from "../src/delegation/dispatch.ts";
import { emptyUsage, RunControl } from "../src/execution/run-control.ts";
import { getProjectRoot, getSubagentsRoot } from "../src/execution/spawn.ts";
import { type DispatchCore } from "../src/lifecycle/dispatch-core.ts";
import {
	clearThreadLease,
	evaluateMainToolCall,
	extractBriefTargets,
	findWriteScopeConflict,
	recordChildToolStart,
	registerLeaseGuardHooks,
} from "../src/lifecycle/lease-guard.ts";
import { createRuntime, type SubagentThread, type ThreadState } from "../src/lifecycle/runtime.ts";
import { registerLookupTools } from "../src/lifecycle/tools.ts";
import { monitor } from "../src/presentation/monitor.ts";

function makeThread(id: number, agentName: "researcher" | "worker", task: string, cwd: string, state: ThreadState = "running"): SubagentThread {
	return {
		id,
		generation: 1,
		agentName,
		task,
		cwd,
		executionCwd: cwd,
		isolation: agentName === "worker" ? "worktree" : "shared",
		state,
		control: new RunControl(task),
		generationCompletion: Promise.resolve(),
		lifecycleVersion: 0,
		elapsedMs: 0,
		finalizeIsolation: async () => undefined,
	};
}

function makeHarness(root: string) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const tools = new Map<string, any>();
	const pi = {
		on: (event: string, cb: (event: any, ctx: any) => any) => {
			handlers.set(event, [...(handlers.get(event) ?? []), cb]);
		},
		registerTool: (tool: any) => tools.set(tool.name, tool),
		getActiveTools: () => ["read", "edit", "write", "grep", "find", "ls"],
		getAllTools: () => [],
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;
	const configPath = join(root, "pi-subagents.json");
	const runtime = createRuntime(pi, configPath);
	registerLeaseGuardHooks(pi, runtime);
	const emit = async (eventName: string, event: any) => {
		let result: any;
		for (const cb of handlers.get(eventName) ?? []) {
			const out = await cb(event, { cwd: root });
			if (out !== undefined) result = out;
		}
		return result;
	};
	return {
		pi,
		runtime,
		configPath,
		tools,
		emit,
		async cleanup() {
			runtime.threads.clear();
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		},
	};
}

describe("extractBriefTargets", () => {
	it("extracts positive write targets while ignoring negative and reference clauses", () => {
		const cwd = process.cwd();
		const targets = extractBriefTargets(
			[
				"Fix cache invalidation in src/cache.ts matching the pattern in src/types.ts.",
				"Write only src/cache.ts and test/cache.test.ts.",
				"Out-of-scope: src/index.ts. Do not touch README.md. 不要修改 package.json。",
				"Keep TUI/RPC handling clean across 3/5 cases (see https://example.com/docs/a.ts and runtime.threads 7.0.14).",
			].join("\n"),
			cwd,
			"write",
		);
		assert.equal(targets.files.size, 2);
		assert.ok(targets.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || targets.files.has(join(cwd, "src", "cache.ts")));
		assert.ok(targets.files.has(join(cwd, "test", "cache.test.ts").toLowerCase()) || targets.files.has(join(cwd, "test", "cache.test.ts")));
	});

	it("prefers explicit owned-path declarations over context paths in other lines", () => {
		const cwd = process.cwd();
		const targets = extractBriefTargets(
			"Fix the bug described in docs/spec.md.\nOwned paths: src/cache.ts.",
			cwd,
			"write",
		);
		assert.equal(targets.files.size, 1);
		assert.ok(targets.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || targets.files.has(join(cwd, "src", "cache.ts")));
	});

	it("ignores broad top-level folders in read mode while keeping nested subdirectories", () => {
		const cwd = process.cwd();
		const targets = extractBriefTargets("Search src/ and inspect src/delegation/ plus src/delegation/prompt.ts", cwd, "read");
		assert.equal(targets.dirs.size, 1);
		assert.ok([...targets.dirs][0]!.endsWith(join("src", "delegation").toLowerCase()) || [...targets.dirs][0]!.endsWith(join("src", "delegation")));
		assert.equal(targets.files.size, 1);
	});
});

describe("runtime lease guard", () => {
	it("blocks main edits and reads on active or settling worker write targets, including worktree-remapped live writes", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-worker-"));
		const h = makeHarness(root);
		try {
			const worker = makeThread(1, "worker", "Fix src/cache.ts", root, "running");
			const worktreePath = join(getProjectRoot(h.configPath, root), "worktrees", "pi-subagent-worktree-1", "worktree");
			worker.executionCwd = worktreePath;
			h.runtime.threads.set(1, worker);

			// Worker actually edits an additional file in its worktree.
			recordChildToolStart(h.runtime, 1, "edit", { path: join(worktreePath, "src", "helper.ts") });
			// Worker merely reads a shared config file — must NOT block main from reading that shared file.
			recordChildToolStart(h.runtime, 1, "read", { path: join(worktreePath, "src", "config.ts") });

			const editClaimed = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t1", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editClaimed?.block, true);
			assert.match(editClaimed?.reason ?? "", /Run #1 \(worker, running\) already owns edits/u);

			const writeObserved = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t2", toolName: "write", input: { path: "src/helper.ts", content: "x" } }, root);
			assert.equal(writeObserved?.block, true);

			const readOwned = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t3", toolName: "read", input: { path: "src/helper.ts" } }, root);
			assert.equal(readOwned?.block, true);

			const readSharedConfig = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t4", toolName: "read", input: { path: "src/config.ts" } }, root);
			assert.equal(readSharedConfig, undefined);

			const editDisjoint = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t5", toolName: "edit", input: { path: "src/unrelated.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editDisjoint, undefined);

			// Settling still blocks concurrent writes until integration finishes.
			worker.state = "completed";
			worker.lifecycleOperation = "settle";
			const editSettling = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t6", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editSettling?.block, true);
			assert.match(editSettling?.reason ?? "", /settling/u);

			// Once settled and cleared, main can review and edit normally.
			worker.lifecycleOperation = undefined;
			clearThreadLease(h.runtime, 1);
			const editAfter = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t7", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editAfter, undefined);
		} finally { await h.cleanup(); }
	});

	it("blocks main from duplicating active researcher reads and searches while still allowing result files", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-researcher-"));
		const h = makeHarness(root);
		try {
			const researcher = makeThread(2, "researcher", "Inspect src/delegation/prompt.ts and trace findDuplicateDispatch", root, "running");
			h.runtime.threads.set(2, researcher);
			recordChildToolStart(h.runtime, 2, "read", { path: "src/delegation/dispatch.ts" });
			recordChildToolStart(h.runtime, 2, "grep", { path: "src", pattern: "dispatchCapacity" });

			const dupRead = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r1", parentToolCallId: "codemode-1", toolName: "read", input: { path: "src/delegation/dispatch.ts" } }, root);
			assert.equal(dupRead?.block, true);
			assert.match(dupRead?.reason ?? "", /Run #2 \(researcher, running\) already owns/u);

			const dupGrepObserved = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r2", toolName: "grep", input: { path: "src", pattern: "dispatchCapacity" } }, root);
			assert.equal(dupGrepObserved?.block, true);

			const dupGrepTask = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r3", toolName: "grep", input: { path: "src", pattern: "findDuplicateDispatch" } }, root);
			assert.equal(dupGrepTask?.block, true);

			const differentGrep = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r4", toolName: "grep", input: { path: "src", pattern: "otherSymbol" } }, root);
			assert.equal(differentGrep, undefined);

			// Reading retained result artifacts in os.tmpdir() is always allowed.
			const resultDir = join(getProjectRoot(h.configPath, root), "results");
			await mkdir(resultDir, { recursive: true });
			const resultFile = join(resultDir, "full.md");
			await writeFile(resultFile, "full output");
			const readArtifact = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r5", toolName: "read", input: { path: resultFile } }, root);
			assert.equal(readArtifact, undefined);

			researcher.state = "completed";
			clearThreadLease(h.runtime, 2);
			const readSettled = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r6", toolName: "read", input: { path: "src/delegation/dispatch.ts" } }, root);
			assert.equal(readSettled, undefined);
		} finally { await h.cleanup(); }
	});

	it("prevents same-turn overlap across main tools and subagent/subagent_message calls", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-turn-"));
		const h = makeHarness(root);
		try {
			// Dispatch first, then read same file in the same tool batch.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-1", toolName: "subagent", input: { agent: "researcher", task: "Inspect src/a.ts" } }), undefined);
			const blockedRead = await h.emit("tool_call", { type: "tool_call", toolCallId: "read-1", toolName: "read", input: { path: "src/a.ts" } });
			assert.equal(blockedRead?.block, true);
			const blockedDupSub = await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-2", toolName: "subagent", input: { agent: "worker", task: "Inspect src/a.ts" } });
			assert.equal(blockedDupSub?.block, true);

			await h.emit("turn_end", {});

			// Main reads full file first; dispatching researcher for only that file in the same turn is blocked.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "read-2", toolName: "read", input: { path: "src/b.ts" } }), undefined);
			const blockedRedundantResearch = await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-3", toolName: "subagent", input: { agent: "researcher", task: "Read src/b.ts" } });
			assert.equal(blockedRedundantResearch?.block, true);
			// If read-2 failed, the same-turn read marker is cleared.
			await h.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "read-2", toolName: "read", isError: true });
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-4", toolName: "subagent", input: { agent: "researcher", task: "Read src/b.ts" } }), undefined);

			await h.emit("turn_end", {});

			// Main edits file first; dispatching worker on that same file in the same turn is blocked.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "edit-1", toolName: "edit", input: { path: "src/c.ts", oldText: "a", newText: "b" } }), undefined);
			const blockedRedundantWorker = await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-5", toolName: "subagent", input: { agent: "worker", task: "Fix src/c.ts" } });
			assert.equal(blockedRedundantWorker?.block, true);

			// Duplicate steering in the same turn is blocked.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "msg-1", toolName: "subagent_message", input: { id: 9, message: "Focus on tests" } }), undefined);
			const dupSteer = await h.emit("tool_call", { type: "tool_call", toolCallId: "msg-2", toolName: "subagent_message", input: { id: 9, message: "  Focus   on tests " } });
			assert.equal(dupSteer?.block, true);
		} finally { await h.cleanup(); }
	});

	it("rejects overlapping worker write scopes across batch, single dispatch, and follow-up while allowing shared references", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-writers-"));
		const h = makeHarness(root);
		let started = 0;
		const core = {
			setEnvironment() {},
			makeDetails: (mode: "single" | "parallel") => (results: any[]) => ({ mode, results }),
			async startBackground(agentName: string, task: string, cwd: string) {
				const conflict = findWriteScopeConflict(h.runtime, agentName, task, cwd);
				if (conflict) return { agent: agentName, task, exitCode: 1, messages: [], stderr: conflict, errorMessage: conflict, usage: emptyUsage(), dispatchFailed: true };
				started++;
				const id = 50 + started;
				h.runtime.threads.set(id, makeThread(id, agentName as "worker", task, cwd, "running"));
				return { agent: agentName, task, runId: id, exitCode: -1, messages: [], stderr: "", usage: emptyUsage() };
			},
		} as unknown as DispatchCore;
		registerSubagentTool(h.pi, h.runtime, core);
		registerLookupTools(h.pi, h.runtime, core);
		const ctx = { cwd: root, hasUI: true, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext;
		try {
			const subagent = h.tools.get("subagent");
			await assert.rejects(
				subagent.execute("b1", {
					tasks: [
						{ agent: "worker", task: "Fix cache logic in src/cache.ts" },
						{ agent: "worker", task: "Add docstrings to src/cache.ts" },
					],
				}, new AbortController().signal, undefined, ctx),
				/overlapping write scope on src\/cache\.ts between tasks\[0\] and tasks\[1\]/u,
			);
			assert.equal(started, 0);

			// Disjoint writers referencing the same read-only header are admitted.
			const disjoint = await subagent.execute("b2", {
				tasks: [
					{ agent: "worker", task: "Edit src/a.ts following the pattern in src/types.ts" },
					{ agent: "worker", task: "Edit src/b.ts following the pattern in src/types.ts" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(started, 2);
			assert.match(disjoint.content[0].text, /Accepted 2 subagent runs/u);

			// A new worker targeting src/a.ts while #51 is active is rejected.
			await assert.rejects(
				subagent.execute("s1", { agent: "worker", task: "Refactor src/a.ts" }, new AbortController().signal, undefined, ctx),
				/Run #51 \(worker\) already owns writes to src\/a\.ts/u,
			);

			// A completed worker follow-up targeting a file owned by another active worker (#52) is rejected.
			const completed = makeThread(10, "worker", "Earlier work on src/other.ts", root, "completed");
			h.runtime.threads.set(10, completed);
			const msgResp = await h.tools.get("subagent_message").execute("m1", { id: 10, message: "Also edit src/b.ts" }, new AbortController().signal, undefined, ctx);
			assert.equal(msgResp.isError, true);
			assert.match(msgResp.content[0].text, /Run #52 \(worker\) already owns writes to src\/b\.ts/u);
		} finally { await h.cleanup(); }
	});
});
