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

	it("parses multi-line Markdown sections, bold headers, and Chinese labels without leaking context or out-of-scope paths", () => {
		const cwd = process.cwd();
		const en = extractBriefTargets(
			[
				"Context / Verified facts:",
				"- src/delegation/dispatch.ts uses src/delegation/prompt.ts",
				"**Owned paths**:",
				"- src/featureA.ts (follow the pattern in src/types.ts)",
				"- test/featureA.test.ts",
				"**Out-of-scope**:",
				"- src/index.ts",
				"- README.md",
				"Checks:",
				"- node --test test/featureA.test.ts",
			].join("\n"),
			cwd,
			"write",
		);
		assert.equal(en.files.size, 2);
		assert.equal(en.dirs.size, 0);
		assert.ok(en.files.has(join(cwd, "src", "featureA.ts").toLowerCase()) || en.files.has(join(cwd, "src", "featureA.ts")));
		assert.ok(en.files.has(join(cwd, "test", "featureA.test.ts").toLowerCase()) || en.files.has(join(cwd, "test", "featureA.test.ts")));

		const plainHeading = extractBriefTargets(
			[
				"Context: src/delegation/dispatch.ts.",
				"Owned paths:",
				"- src/featureB.ts",
				"Out-of-scope:",
				"- README.md",
			].join("\n"),
			cwd,
			"write",
		);
		assert.equal(plainHeading.files.size, 1);
		assert.ok(plainHeading.files.has(join(cwd, "src", "featureB.ts").toLowerCase()) || plainHeading.files.has(join(cwd, "src", "featureB.ts")));

		const zh = extractBriefTargets(
			[
				"背景：",
				"- src/types.ts 定义了配置结构",
				"**修改文件**：",
				"- src/zh.ts",
				"**范围外**：",
				"- package.json",
			].join("\n"),
			cwd,
			"write",
		);
		assert.equal(zh.files.size, 1);
		assert.ok(zh.files.has(join(cwd, "src", "zh.ts").toLowerCase()) || zh.files.has(join(cwd, "src", "zh.ts")));
	});

	it("avoids false write targets from facts, checks, read+write clauses, reference phrases, and prose parent dirs", () => {
		const cwd = process.cwd();
		const prose = extractBriefTargets(
			[
				"Fix bug in src/featureA.ts.",
				"Verified facts: src/delegation/prompt.ts defines sections and package.json has test scripts.",
				"Checks: run node --test test/featureA.test.ts.",
			].join("\n"),
			cwd,
			"write",
		);
		assert.equal(prose.files.size, 1);
		assert.ok(prose.files.has(join(cwd, "src", "featureA.ts").toLowerCase()) || prose.files.has(join(cwd, "src", "featureA.ts")));

		const proseDir = extractBriefTargets("In src/delegation/, fix prompt handling in src/delegation/prompt.ts.", cwd, "write");
		assert.equal(proseDir.dirs.size, 0);
		assert.equal(proseDir.files.size, 1);

		const narrowedExplicit = extractBriefTargets("Owned paths: src/delegation/ (src/delegation/prompt.ts)", cwd, "write");
		assert.equal(narrowedExplicit.dirs.size, 0);
		assert.equal(narrowedExplicit.files.size, 1);

		const explicitDir = extractBriefTargets("Owned paths: src/delegation/", cwd, "write");
		assert.equal(explicitDir.dirs.size, 1);
		assert.equal(explicitDir.files.size, 0);

		const compoundEn = extractBriefTargets("Read src/delegation/prompt.ts and update src/delegation/dispatch.ts.", cwd, "write");
		assert.equal(compoundEn.files.size, 1);
		assert.ok(compoundEn.files.has(join(cwd, "src", "delegation", "dispatch.ts").toLowerCase()) || compoundEn.files.has(join(cwd, "src", "delegation", "dispatch.ts")));

		const compoundZh = extractBriefTargets("先读 src/types.ts 再修改 src/a.ts。", cwd, "write");
		assert.equal(compoundZh.files.size, 1);
		assert.ok(compoundZh.files.has(join(cwd, "src", "a.ts").toLowerCase()) || compoundZh.files.has(join(cwd, "src", "a.ts")));

		const refUsing = extractBriefTargets("Update src/featureA.ts using types from src/types.ts.", cwd, "write");
		assert.equal(refUsing.files.size, 1);
		assert.ok(refUsing.files.has(join(cwd, "src", "featureA.ts").toLowerCase()) || refUsing.files.has(join(cwd, "src", "featureA.ts")));

		const refDescribed = extractBriefTargets("Fix the bug described in docs/spec.md in src/a.ts.", cwd, "write");
		assert.equal(refDescribed.files.size, 1);
		assert.ok(refDescribed.files.has(join(cwd, "src", "a.ts").toLowerCase()) || refDescribed.files.has(join(cwd, "src", "a.ts")));

		const removeFrom = extractBriefTargets("Remove dead code from src/a.ts.", cwd, "write");
		assert.equal(removeFrom.files.size, 1);
		assert.ok(removeFrom.files.has(join(cwd, "src", "a.ts").toLowerCase()) || removeFrom.files.has(join(cwd, "src", "a.ts")));

		const singleLineContext = extractBriefTargets("Context: src/types.ts defines Config. Edit src/a.ts.", cwd, "write");
		assert.equal(singleLineContext.files.size, 1);
		assert.ok(singleLineContext.files.has(join(cwd, "src", "a.ts").toLowerCase()) || singleLineContext.files.has(join(cwd, "src", "a.ts")));

		const readWithOutOfScope = extractBriefTargets("Inspect src/a.ts\nOut-of-scope:\n- src/b.ts", cwd, "read");
		assert.equal(readWithOutOfScope.files.size, 1);
		assert.ok(readWithOutOfScope.files.has(join(cwd, "src", "a.ts").toLowerCase()) || readWithOutOfScope.files.has(join(cwd, "src", "a.ts")));
	});

	it("handles section prose termination, blank lines after Markdown headings, semicolons, safe reference terms, mid-sentence write-only, and POSIX paths", () => {
		const cwd = process.cwd();
		const proseAfterContext = extractBriefTargets("### Context\nFix the bug in src/cache.ts", cwd, "write");
		assert.equal(proseAfterContext.files.size, 1);
		assert.ok(proseAfterContext.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || proseAfterContext.files.has(join(cwd, "src", "cache.ts")));

		const proseAfterNegative = extractBriefTargets("### Out-of-scope\nREADME.md\nEdit src/cache.ts", cwd, "write");
		assert.equal(proseAfterNegative.files.size, 1);
		assert.ok(proseAfterNegative.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || proseAfterNegative.files.has(join(cwd, "src", "cache.ts")));

		const proseAfterOwned = extractBriefTargets("### Owned paths\nsrc/a.ts\nAlso check src/b.ts before finishing", cwd, "write");
		assert.equal(proseAfterOwned.files.size, 1);
		assert.ok(proseAfterOwned.files.has(join(cwd, "src", "a.ts").toLowerCase()) || proseAfterOwned.files.has(join(cwd, "src", "a.ts")));

		const blankAfterHeading = extractBriefTargets("### Owned paths\n\n- src/cache.ts\n- test/cache.test.ts", cwd, "write");
		assert.equal(blankAfterHeading.files.size, 2);

		const blankAfterOutOfScopeRead = extractBriefTargets("Inspect src/a.ts\n\n### Out-of-scope\n\n- src/b.ts", cwd, "read");
		assert.equal(blankAfterOutOfScopeRead.files.size, 1);
		assert.ok(blankAfterOutOfScopeRead.files.has(join(cwd, "src", "a.ts").toLowerCase()) || blankAfterOutOfScopeRead.files.has(join(cwd, "src", "a.ts")));

		const blankAfterOutOfScopeWrite = extractBriefTargets("### Out-of-scope\n\n- Edit README.md or bump package.json", cwd, "write");
		assert.equal(blankAfterOutOfScopeWrite.files.size, 0);

		const semiOwnedEn = extractBriefTargets("Owned paths: src/a.ts; src/b.ts", cwd, "write");
		assert.equal(semiOwnedEn.files.size, 2);

		const semiOwnedZh = extractBriefTargets("修改文件：src/a.ts；src/b.ts", cwd, "write");
		assert.equal(semiOwnedZh.files.size, 2);

		const semiOutOfScopeRead = extractBriefTargets("Inspect src/c.ts\nOut-of-scope: src/a.ts; src/b.ts", cwd, "read");
		assert.equal(semiOutOfScopeRead.files.size, 1);
		assert.ok(semiOutOfScopeRead.files.has(join(cwd, "src", "c.ts").toLowerCase()) || semiOutOfScopeRead.files.has(join(cwd, "src", "c.ts")));

		const semiMixed = extractBriefTargets("Owned paths: src/a.ts; out-of-scope: src/b.ts", cwd, "write");
		assert.equal(semiMixed.files.size, 1);
		assert.ok(semiMixed.files.has(join(cwd, "src", "a.ts").toLowerCase()) || semiMixed.files.has(join(cwd, "src", "a.ts")));

		for (const brief of [
			"Update per-file cache in src/cache.ts",
			"修复常见错误 src/cache.ts",
			"根据 docs/spec.md 修改 src/cache.ts",
			"Fix matching logic in src/cache.ts",
		]) {
			const res = extractBriefTargets(brief, cwd, "write");
			assert.equal(res.files.size, 1, brief);
			assert.ok(res.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || res.files.has(join(cwd, "src", "cache.ts")), brief);
		}

		const midSentenceWriteOnly = extractBriefTargets("Check src/types.ts and write only src/cache.ts", cwd, "write");
		assert.equal(midSentenceWriteOnly.files.size, 1);
		assert.ok(midSentenceWriteOnly.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || midSentenceWriteOnly.files.has(join(cwd, "src", "cache.ts")));

		const posixAbs = extractBriefTargets("Edit /tmp/repo/src/cache.ts", cwd, "write");
		assert.equal(posixAbs.files.size, 1);
		assert.ok(![...posixAbs.files][0]!.includes(join(cwd, "tmp").toLowerCase()));

		const slashCommand = extractBriefTargets("Fix /subagents-cleanup handler in index.ts and document /api in README.md", cwd, "write");
		assert.equal(slashCommand.files.size, 2);
		assert.ok(slashCommand.files.has(join(cwd, "index.ts").toLowerCase()) || slashCommand.files.has(join(cwd, "index.ts")));
		assert.ok(slashCommand.files.has(join(cwd, "README.md").toLowerCase()) || slashCommand.files.has(join(cwd, "README.md")));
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

			// Calling model-only delegation tools via tools.* inside codemode is blocked with direct-call guidance.
			const badCodemodeStop = await h.emit("tool_call", { type: "tool_call", toolCallId: "cm-1", toolName: "codemode", input: { code: "await tools.subagent_stop({ all: true })" } });
			assert.equal(badCodemodeStop?.block, true);
			assert.match(badCodemodeStop?.reason ?? "", /subagent_stop is a direct model-only tool.*Call subagent_stop directly/u);
			const badCodemodeBracket = await h.emit("tool_call", { type: "tool_call", toolCallId: "cm-2", toolName: "codemode", input: { code: 'await tools["subagent_status"]({})' } });
			assert.equal(badCodemodeBracket?.block, true);
			assert.match(badCodemodeBracket?.reason ?? "", /subagent_status is a direct model-only tool/u);
			const badCodemodeOptional = await h.emit("tool_call", { type: "tool_call", toolCallId: "cm-2b", toolName: "codemode", input: { code: "await tools?.subagent_stop({ id: '1' })" } });
			assert.equal(badCodemodeOptional?.block, true);
			const okCodemode = await h.emit("tool_call", { type: "tool_call", toolCallId: "cm-3", toolName: "codemode", input: { code: 'await tools.read({ path: "src/ok.ts" })' } });
			assert.equal(okCodemode, undefined);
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
				/overlapping write scope on src\/cache\.ts between tasks\[0\] and tasks\[1\]; merge related work into a single subagent\(\{ agent: "worker", task \}\) run/u,
			);
			assert.equal(started, 0);

			// Explicit directory write scope still blocks a sibling worker targeting a file inside that directory.
			await assert.rejects(
				subagent.execute("b1-dir", {
					tasks: [
						{ agent: "worker", task: "Owned paths: src/delegation/" },
						{ agent: "worker", task: "Owned paths: src/delegation/dispatch.ts" },
					],
				}, new AbortController().signal, undefined, ctx),
				/overlapping write scope on src\/delegation\/dispatch\.ts between tasks\[0\] and tasks\[1\]/u,
			);
			assert.equal(started, 0);

			// Structured worker briefs sharing context, out-of-scope lists, and checks are admitted when Owned paths are disjoint.
			const structuredDisjoint = await subagent.execute("b1-structured", {
				tasks: [
					{
						agent: "worker",
						task: [
							"Context: src/types.ts defines Config.",
							"**Owned paths**:",
							"- src/structuredA.ts",
							"**Out-of-scope**:",
							"- src/index.ts",
							"Checks: node --test test/all.test.ts",
						].join("\n"),
					},
					{
						agent: "worker",
						task: [
							"Context: src/types.ts defines Config.",
							"**Owned paths**:",
							"- src/structuredB.ts",
							"**Out-of-scope**:",
							"- src/index.ts",
							"Checks: node --test test/all.test.ts",
						].join("\n"),
					},
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(started, 2);
			assert.match(structuredDisjoint.content[0].text, /Accepted 2 subagent runs/u);
			h.runtime.threads.clear();
			started = 0;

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
