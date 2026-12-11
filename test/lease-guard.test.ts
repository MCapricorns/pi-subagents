import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { comparablePath, getProjectRoot, getSubagentsRoot } from "../src/storage/fs.ts";
import { emptyUsage, monitor } from "../src/core/monitor.ts";
import type { ThreadState } from "../src/agents/roles.ts";
import { RunControl } from "../src/agents/runner.ts";
import {
	clearThreadLease,
	detectCodemodeState,
	evaluateMainToolCall,
	extractBriefTargets,
	findBatchWriteOverlaps,
	findUnresolvedWriteOwner,
	findWriteScopeOwners,
	formatMergedWorkerTask,
	recordChildToolStart,
	registerLeaseGuardHooks,
	splitMergedWorkerParts,
	waitForWriteOwners,
	writeOwnersToWait,
} from "../src/agents/guard.ts";
import { createRuntime, type SubagentThread } from "../src/agents/runtime.ts";
import { type DispatchCore } from "../src/agents/dispatcher.ts";
import { registerLookupTools, registerSubagentTool } from "../src/agents/tools.ts";

function makeThread(id: number, agentName: "researcher" | "worker", task: string, cwd: string, state: ThreadState = "running"): SubagentThread {
	return {
		id,
		durableId: `fixture-${id}`,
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
	it("keeps disjoint Owned-paths workers disjoint despite full-width qualifiers, dir globs, and ~/ context paths", () => {
		const cwd = process.cwd(), p = (...s: string[]) => comparablePath(join(cwd, ...s));
		const ui = [
			"Own the desktop session UI.",
			"",
			"**Owned paths（严格限定，禁止触碰 `tray*` 与 `crates/zenpie-desktop/src/tray/**`：只改下列）：**",
			"- crates/zenpie-desktop/src/session/**",
			"- crates/zenpie-desktop/src/ui/mod.rs",
			"",
			"现状：配置读取自 ~/.pi/agent/models.json，修改后需要重启。",
			"Checks: cargo test -p zenpie-desktop",
		].join("\n");
		const tray = [
			"**Owned paths（严格限定，禁止触碰 `crates/zenpie-desktop/src/session/**`）：**",
			"- crates/zenpie-desktop/src/tray/**",
			"- crates/zenpie-desktop/src/quit.rs",
			"",
			"现状：退出逻辑会写 ~/.pi/agent/models.json。",
		].join("\n");
		const a = extractBriefTargets(ui, cwd), b = extractBriefTargets(tray, cwd);
		assert.deepEqual([...a.dirs], [p("crates", "zenpie-desktop", "src", "session")]);
		assert.deepEqual([...a.files], [p("crates", "zenpie-desktop", "src", "ui", "mod.rs")]);
		assert.deepEqual([...b.dirs], [p("crates", "zenpie-desktop", "src", "tray")]);
		assert.deepEqual([...b.files], [p("crates", "zenpie-desktop", "src", "quit.rs")]);
		assert.deepEqual(findBatchWriteOverlaps([{ index: 0, agent: "worker", task: ui, cwd }, { index: 1, agent: "worker", task: tray, cwd }]), []);
		// Ambiguous globs and negative clauses never become write targets.
		const amb = extractBriefTargets("Owned paths: src/*.ts, tray*, **\n不要触碰 src/b.ts；严禁修改 src/c.ts；勿碰 src/d.ts", cwd);
		assert.equal(amb.files.size + amb.dirs.size, 0);
	});

	it("never slices ~/ home paths into cwd-relative or drive-root targets", () => {
		const cwd = process.cwd();
		const t = extractBriefTargets("Fix the loader so it reads ~/.pi/agent/models.json correctly.", cwd);
		assert.deepEqual([...t.files, ...t.dirs], []);
	});

	it("round-trips merged worker briefs through their parser", () => {
		const parts = ["Edit src/a.ts (see notes).\n\nKeep tests green.", "Update src/b.ts.", "Document src/a.ts."];
		const merged = formatMergedWorkerTask(parts, ["src/a.ts", "src/b.ts"]);
		assert.deepEqual(splitMergedWorkerParts(merged), parts);
		assert.deepEqual(splitMergedWorkerParts(merged.replaceAll("\n", "\r\n")), parts.map((p) => p.replaceAll("\n", "\r\n")));
		assert.equal(splitMergedWorkerParts(parts.join("\n\n")), undefined);
	});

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
		);
		assert.equal(targets.files.size, 1);
		assert.ok(targets.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || targets.files.has(join(cwd, "src", "cache.ts")));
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
		);
		assert.equal(prose.files.size, 1);
		assert.ok(prose.files.has(join(cwd, "src", "featureA.ts").toLowerCase()) || prose.files.has(join(cwd, "src", "featureA.ts")));

		const proseDir = extractBriefTargets("In src/delegation/, fix prompt handling in src/delegation/prompt.ts.", cwd);
		assert.equal(proseDir.dirs.size, 0);
		assert.equal(proseDir.files.size, 1);

		const narrowedExplicit = extractBriefTargets("Owned paths: src/delegation/ (src/delegation/prompt.ts)", cwd);
		assert.equal(narrowedExplicit.dirs.size, 0);
		assert.equal(narrowedExplicit.files.size, 1);

		const explicitDir = extractBriefTargets("Owned paths: src/delegation/", cwd);
		assert.equal(explicitDir.dirs.size, 1);
		assert.equal(explicitDir.files.size, 0);

		const compoundEn = extractBriefTargets("Read src/delegation/prompt.ts and update src/delegation/dispatch.ts.", cwd);
		assert.equal(compoundEn.files.size, 1);
		assert.ok(compoundEn.files.has(join(cwd, "src", "delegation", "dispatch.ts").toLowerCase()) || compoundEn.files.has(join(cwd, "src", "delegation", "dispatch.ts")));

		const compoundZh = extractBriefTargets("先读 src/types.ts 再修改 src/a.ts。", cwd);
		assert.equal(compoundZh.files.size, 1);
		assert.ok(compoundZh.files.has(join(cwd, "src", "a.ts").toLowerCase()) || compoundZh.files.has(join(cwd, "src", "a.ts")));

		const refUsing = extractBriefTargets("Update src/featureA.ts using types from src/types.ts.", cwd);
		assert.equal(refUsing.files.size, 1);
		assert.ok(refUsing.files.has(join(cwd, "src", "featureA.ts").toLowerCase()) || refUsing.files.has(join(cwd, "src", "featureA.ts")));

		const refDescribed = extractBriefTargets("Fix the bug described in docs/spec.md in src/a.ts.", cwd);
		assert.equal(refDescribed.files.size, 1);
		assert.ok(refDescribed.files.has(join(cwd, "src", "a.ts").toLowerCase()) || refDescribed.files.has(join(cwd, "src", "a.ts")));

		const removeFrom = extractBriefTargets("Remove dead code from src/a.ts.", cwd);
		assert.equal(removeFrom.files.size, 1);
		assert.ok(removeFrom.files.has(join(cwd, "src", "a.ts").toLowerCase()) || removeFrom.files.has(join(cwd, "src", "a.ts")));

		const singleLineContext = extractBriefTargets("Context: src/types.ts defines Config. Edit src/a.ts.", cwd);
		assert.equal(singleLineContext.files.size, 1);
		assert.ok(singleLineContext.files.has(join(cwd, "src", "a.ts").toLowerCase()) || singleLineContext.files.has(join(cwd, "src", "a.ts")));

		// File names that contain a verb and descriptive passives are context, not write intent.
		const descriptive = extractBriefTargets(
			"Work happens in the harness, where index.html is split into section files: head.html, 01_world.js.\nNever run split.mjs or tools/split.mjs (it would wipe src/).\nThe checkout src/a.ts is clean.",
			cwd,
		);
		assert.equal(descriptive.files.size, 0);
		const modalPassive = extractBriefTargets("src/big.ts must be split into smaller modules.", cwd);
		assert.equal(modalPassive.files.size, 1);

		// Prose verb slash pairs and indicative base-form goals still register write intent.
		for (const [brief, expected] of [
			["Edit/update src/a.ts", join(cwd, "src", "a.ts")],
			["Add/remove flags in src/config.ts", join(cwd, "src", "config.ts")],
			["The goal is update src/a.ts", join(cwd, "src", "a.ts")],
		] as const) {
			const res = extractBriefTargets(brief, cwd);
			assert.equal(res.files.size, 1, brief);
			assert.ok(res.files.has(expected.toLowerCase()) || res.files.has(expected), brief);
		}
	});

	it("handles section prose termination, blank lines after Markdown headings, semicolons, safe reference terms, mid-sentence write-only, and POSIX paths", () => {
		const cwd = process.cwd();
		const proseAfterContext = extractBriefTargets("### Context\nFix the bug in src/cache.ts", cwd);
		assert.equal(proseAfterContext.files.size, 1);
		assert.ok(proseAfterContext.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || proseAfterContext.files.has(join(cwd, "src", "cache.ts")));

		const proseAfterNegative = extractBriefTargets("### Out-of-scope\nREADME.md\nEdit src/cache.ts", cwd);
		assert.equal(proseAfterNegative.files.size, 1);
		assert.ok(proseAfterNegative.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || proseAfterNegative.files.has(join(cwd, "src", "cache.ts")));

		const proseAfterOwned = extractBriefTargets("### Owned paths\nsrc/a.ts\nAlso check src/b.ts before finishing", cwd);
		assert.equal(proseAfterOwned.files.size, 1);
		assert.ok(proseAfterOwned.files.has(join(cwd, "src", "a.ts").toLowerCase()) || proseAfterOwned.files.has(join(cwd, "src", "a.ts")));

		const blankAfterHeading = extractBriefTargets("### Owned paths\n\n- src/cache.ts\n- test/cache.test.ts", cwd);
		assert.equal(blankAfterHeading.files.size, 2);

		const blankAfterOutOfScopeWrite = extractBriefTargets("### Out-of-scope\n\n- Edit README.md or bump package.json", cwd);
		assert.equal(blankAfterOutOfScopeWrite.files.size, 0);

		const semiOwnedEn = extractBriefTargets("Owned paths: src/a.ts; src/b.ts", cwd);
		assert.equal(semiOwnedEn.files.size, 2);

		const semiOwnedZh = extractBriefTargets("修改文件：src/a.ts；src/b.ts", cwd);
		assert.equal(semiOwnedZh.files.size, 2);

		const semiMixed = extractBriefTargets("Owned paths: src/a.ts; out-of-scope: src/b.ts", cwd);
		assert.equal(semiMixed.files.size, 1);
		assert.ok(semiMixed.files.has(join(cwd, "src", "a.ts").toLowerCase()) || semiMixed.files.has(join(cwd, "src", "a.ts")));

		for (const brief of [
			"Update per-file cache in src/cache.ts",
			"修复常见错误 src/cache.ts",
			"根据 docs/spec.md 修改 src/cache.ts",
			"Fix matching logic in src/cache.ts",
		]) {
			const res = extractBriefTargets(brief, cwd);
			assert.equal(res.files.size, 1, brief);
			assert.ok(res.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || res.files.has(join(cwd, "src", "cache.ts")), brief);
		}

		const midSentenceWriteOnly = extractBriefTargets("Check src/types.ts and write only src/cache.ts", cwd);
		assert.equal(midSentenceWriteOnly.files.size, 1);
		assert.ok(midSentenceWriteOnly.files.has(join(cwd, "src", "cache.ts").toLowerCase()) || midSentenceWriteOnly.files.has(join(cwd, "src", "cache.ts")));

		const posixAbs = extractBriefTargets("Edit /tmp/repo/src/cache.ts", cwd);
		assert.equal(posixAbs.files.size, 1);
		assert.ok(![...posixAbs.files][0]!.includes(join(cwd, "tmp").toLowerCase()));

		const slashCommand = extractBriefTargets("Fix /subagents-cleanup handler in index.ts and document /api in README.md", cwd);
		assert.equal(slashCommand.files.size, 2);
		assert.ok(slashCommand.files.has(join(cwd, "index.ts").toLowerCase()) || slashCommand.files.has(join(cwd, "index.ts")));
		assert.ok(slashCommand.files.has(join(cwd, "README.md").toLowerCase()) || slashCommand.files.has(join(cwd, "README.md")));
	});
});

describe("runtime lease guard", () => {
	it("blocks main edits and writes on active or settling worker write targets while allowing reads and disjoint edits", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-worker-"));
		const h = makeHarness(root);
		try {
			const worker = makeThread(1, "worker", "Fix src/cache.ts", root, "running");
			const worktreePath = join(getProjectRoot(h.configPath, root), "worktrees", "pi-subagent-worktree-1", "worktree");
			worker.executionCwd = worktreePath;
			h.runtime.threads.set(1, worker);

			// Worker actually edits an additional file in its worktree.
			recordChildToolStart(h.runtime, 1, "edit", { path: join(worktreePath, "src", "helper.ts") });
			// Worker merely reads a shared config file — must NOT block main edits or reads.
			recordChildToolStart(h.runtime, 1, "read", { path: join(worktreePath, "src", "config.ts") });

			const editClaimed = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t1", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editClaimed?.block, true);
			assert.match(editClaimed?.reason ?? "", /Run #1 \(worker, running\) already owns edits to src\/cache\.ts\. Leave leased work to its owner; wait for its automatic result or steer it with subagent_message\./u);

			// Nested edit/write arriving from codemode (parentToolCallId set) is blocked identically.
			const nestedWrite = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t2", parentToolCallId: "codemode-1", toolName: "write", input: { path: "src/helper.ts", content: "x" } }, root);
			assert.equal(nestedWrite?.block, true);

			// Side-effect-free reads are always allowed, even on a worker's leased file.
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t3", toolName: "read", input: { path: "src/helper.ts" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t4", toolName: "read", input: { path: "src/config.ts" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t5", toolName: "edit", input: { path: "src/unrelated.ts", oldText: "a", newText: "b" } }, root), undefined);

			// Settling still blocks concurrent writes until integration finishes.
			worker.state = "completed";
			worker.lifecycleOperation = "settle";
			const editSettling = evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t6", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root);
			assert.equal(editSettling?.block, true);
			assert.match(editSettling?.reason ?? "", /settling/u);

			// A retired worker whose stop (and worktree finalization) is still running keeps its lease for main edits and new dispatches.
			worker.lifecycleOperation = "stop"; worker.retired = true;
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t6b", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root)?.block, true);
			assert.deepEqual(findWriteScopeOwners(h.runtime, "worker", "Refactor src/cache.ts", root), [{ id: 1, path: "src/cache.ts" }]);
			worker.retired = false;

			// Once settled and cleared, main can review and edit normally.
			worker.lifecycleOperation = undefined;
			clearThreadLease(h.runtime, 1);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "t7", toolName: "edit", input: { path: "src/cache.ts", oldText: "a", newText: "b" } }, root), undefined);
		} finally { await h.cleanup(); }
	});

	it("never locks out read-only tools, searches, shells, or MCP tools during active subagents", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-researcher-"));
		const h = makeHarness(root);
		try {
			const researcher = makeThread(2, "researcher", "Inspect src/agents/roles.ts and trace findDuplicateDispatch", root, "running");
			h.runtime.threads.set(2, researcher);
			recordChildToolStart(h.runtime, 2, "read", { path: "src/agents/tools.ts" });
			recordChildToolStart(h.runtime, 2, "grep", { path: "src", pattern: "dispatchCapacity" });

			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r1", parentToolCallId: "codemode-1", toolName: "read", input: { path: "src/agents/tools.ts" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r2", toolName: "grep", input: { path: "src", pattern: "dispatchCapacity" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r3", toolName: "grep", input: { path: "src", pattern: "findDuplicateDispatch" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r4", toolName: "find", input: { path: "src", pattern: "*.ts" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r5", toolName: "ls", input: { path: "src" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r6", toolName: "bash", input: { command: "git status" } }, root), undefined);
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r7", toolName: "mcp__docs__search", input: { query: "test" } }, root), undefined);

			const resultDir = join(getProjectRoot(h.configPath, root), "results");
			await mkdir(resultDir, { recursive: true });
			const resultFile = join(resultDir, "full.md");
			await writeFile(resultFile, "full output");
			assert.equal(evaluateMainToolCall(h.runtime, { type: "tool_call", toolCallId: "r8", toolName: "read", input: { path: resultFile } }, root), undefined);
		} finally { await h.cleanup(); }
	});

	it("prevents same-turn duplicates, concurrent pending worker edits, and real script calls to model-only tools without false positives", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-turn-"));
		const h = makeHarness(root);
		try {
			// Dispatch first, then read same file in the same turn (allowed) vs exact duplicate subagent (blocked).
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-1", toolName: "subagent", input: { agent: "researcher", task: "Inspect src/a.ts" } }), undefined);
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "read-1", toolName: "read", input: { path: "src/a.ts" } }), undefined);
			const blockedDupSub = await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-2", toolName: "subagent", input: { agent: "worker", task: "Inspect src/a.ts" } });
			assert.equal(blockedDupSub?.block, true);
			// Overlapping worker calls in one turn are admitted; concurrent main edit on a pending worker target is blocked.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-2a", toolName: "subagent", input: { agent: "worker", task: "Fix src/q.ts" } }), undefined);
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-2b", toolName: "subagent", input: { agent: "worker", task: "Document src/q.ts" } }), undefined);
			const blockedPendingEdit = await h.emit("tool_call", { type: "tool_call", toolCallId: "edit-q", toolName: "edit", input: { path: "src/q.ts", oldText: "a", newText: "b" } });
			assert.equal(blockedPendingEdit?.block, true);

			await h.emit("turn_end", {});

			// Main read/edit followed by subagent in the same turn is allowed (Claude-Code workflow).
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "read-2", toolName: "read", input: { path: "src/b.ts" } }), undefined);
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-3", toolName: "subagent", input: { agent: "researcher", task: "Read src/b.ts" } }), undefined);
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "edit-1", toolName: "edit", input: { path: "src/c.ts", oldText: "a", newText: "b" } }), undefined);
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "sub-5", toolName: "subagent", input: { agent: "worker", task: "Fix src/c.ts" } }), undefined);

			// Duplicate steering in the same turn is blocked; failed steer clears its dedup marker.
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "msg-1", toolName: "subagent_message", input: { id: 9, message: "Focus on tests" } }), undefined);
			assert.equal((await h.emit("tool_call", { type: "tool_call", toolCallId: "msg-2", toolName: "subagent_message", input: { id: 9, message: "  Focus   on tests " } }))?.block, true);
			await h.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "msg-1", toolName: "subagent_message", isError: true });
			assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: "msg-3", toolName: "subagent_message", input: { id: 9, message: "Focus on tests" } }), undefined);

			// Real calls to model-only tools via tools.* inside codemode are blocked with direct-call guidance.
			for (const [id, code, expected] of [
				["cm-1", 'await tools.subagent({ agent: "researcher", task: "Inspect" })', /subagent is a direct model-only tool.*Call subagent directly/u],
				["cm-2", 'await tools["subagent_status"]({})', /subagent_status is a direct model-only tool/u],
				["cm-2b", "await tools?.subagent_message({ id: 1, message: 'Continue' })", /subagent_message is a direct model-only tool/u],
				["cm-2c", "await tools?.['subagent']({ agent: 'worker', task: 'x' })", /subagent is a direct model-only tool/u],
				["cm-sw1", 'await tools.swarm({ action: "status" })', /swarm is a direct model-only tool.*Call swarm directly/u],
				["cm-sw2", 'await tools["swarm_post"]({ text: "hi" })', /swarm_post is a direct model-only tool/u],
				["cm-sw3", "await tools?.swarm_board({})", /swarm_board is a direct model-only tool/u],
				["cm-sw4", "await tools[`swarm_spawn`]({})", /swarm_spawn is a direct model-only tool/u],
				["cm-tpl", "await tools.read({ path: `${await tools.subagent({})}` })", /subagent is a direct model-only tool/u],
				["cm-re-quote", 'const re = /"foo/; await tools.subagent({ agent: "worker", task: "x" })', /subagent is a direct model-only tool/u],
				["cm-re-slash", 'const re = /https?:\\/\\//; await tools.subagent({ agent: "worker", task: "x" })', /subagent is a direct model-only tool/u],
				["cm-re-class", 'const re = /[/"\']/g; await tools.swarm({ action: "status" })', /swarm is a direct model-only tool/u],
				["cm-div-then-call", 'const ratio = a / b; await tools.subagent({ agent: "worker", task: "x" })', /subagent is a direct model-only tool/u],
			] as const) {
				const res = await h.emit("tool_call", { type: "tool_call", toolCallId: id, toolName: "codemode", input: { code } });
				assert.equal(res?.block, true, `expected ${id} to block`);
				assert.match(res?.reason ?? "", expected);
			}

			// CM-4: Comments, string literals, template text, and array literals mentioning tools.subagent* are NEVER blocked.
			for (const [id, code] of [
				["cm-ok-1", 'await tools.read({ path: "src/ok.ts" })'],
				["cm-ok-2", 'await tools.edit({ path: "test/lease-guard.test.ts", oldText: "a", newText: \'await tools.subagent({ agent: "worker" })\' })'],
				["cm-ok-3", 'await tools.write({ path: "a.ts", content: "await tools[\\"swarm_post\\"]({})" })'],
				["cm-ok-4", "await tools.grep({ pattern: `tools.subagent_status` })"],
				["cm-ok-5", '// await tools.subagent({})\n/* tools.swarm({ action: "end" }) */\nawait tools.read({ path: "a.ts" })'],
				["cm-ok-6", 'const samples = ["tools.subagent", "tools.swarm_post"]; await tools.read({ path: "a.ts" })'],
				["cm-ok-7", "const s = `prefix ${(() => ({ ok: 1 }))()} tools.subagent({})`; await tools.read({ path: 'a.ts' })"],
				["cm-ok-8", 'const re = /tools\\.subagent\\(/iu; await tools.read({ path: "a.ts" })'],
			] as const) {
				assert.equal(await h.emit("tool_call", { type: "tool_call", toolCallId: id, toolName: "codemode", input: { code } }), undefined, `${id} must not false-positive`);
			}
		} finally { await h.cleanup(); }
	});

	it("merges same-turn overlapping workers, keeps worktree pairs parallel, and queues behind live owners", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-writers-"));
		const h = makeHarness(root);
		const launched: Array<{ task: string; isolation: string }> = [];
		const core = {
			setEnvironment() {},
			makeDetails: (mode: "single" | "parallel") => (results: any[]) => ({ mode, results }),
			async startBackground(agentName: string, task: string, cwd: string, isolation: string) {
				launched.push({ task, isolation });
				const id = 50 + launched.length;
				h.runtime.threads.set(id, makeThread(id, agentName as "worker", task, cwd, "running"));
				return { agent: agentName, task, runId: id, exitCode: -1, messages: [], stderr: "", usage: emptyUsage() };
			},
		} as unknown as DispatchCore;
		registerSubagentTool(h.pi, h.runtime, core);
		registerLookupTools(h.pi, h.runtime, core);
		const ctx = { cwd: root, hasUI: true, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext;
		const reset = () => { h.runtime.threads.clear(); launched.length = 0; };
		try {
			const subagent = h.tools.get("subagent");
			// root is not a Git repository, so automatic isolation runs in the shared checkout: one worker owns both parts.
			const merged = await subagent.execute("b1", {
				tasks: [
					{ agent: "worker", task: "Fix cache logic in src/cache.ts" },
					{ agent: "researcher", task: "Map callers of the cache" },
					{ agent: "worker", task: "Add docstrings to src/cache.ts" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 2, "one merged worker plus the researcher");
			assert.match(launched[0]!.task, /^One worker owns these 2 related parts because they write the same files \(src\/cache\.ts\)/u);
			assert.match(launched[0]!.task, /## Part 1\nFix cache logic in src\/cache\.ts\n\n## Part 2\nAdd docstrings to src\/cache\.ts$/u);
			assert.equal(launched[1]!.task, "Map callers of the cache");
			assert.match(merged.content[0].text, /Accepted 2 subagent runs/u);
			assert.match(merged.content[0].text, /Merged tasks\[2\] into tasks\[0\]: they write src\/cache\.ts outside separate worktrees/u);
			reset();

			// A directory scope merges with a file inside it; an explicit shared member keeps the merged run shared,
			// and extractBriefTargets on the merged task preserves the full directory lease.
			await subagent.execute("b1-dir", {
				tasks: [
					{ agent: "worker", task: "Owned paths: src/delegation/", isolation: "shared" },
					{ agent: "worker", task: "Owned paths: src/delegation/dispatch.ts" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 1);
			assert.equal(launched[0]!.isolation, "shared");
			const mergedDirTargets = extractBriefTargets(launched[0]!.task, root);
			assert.equal(mergedDirTargets.dirs.size, 1, "merging a directory scope with a child file must preserve the directory lease");
			reset();

			// Merging an explicit Owned paths brief with a prose write brief preserves all targets from both parts.
			await subagent.execute("b1-mixed-briefs", {
				tasks: [
					{ agent: "worker", task: "Owned paths: src/a.ts, src/b.ts\nFix foo" },
					{ agent: "worker", task: "Update src/a.ts and src/c.ts to add logging" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 1);
			const mixedTargets = extractBriefTargets(launched[0]!.task, root);
			assert.equal(mixedTargets.files.size, 3, "prose write targets in Part 2 must not be dropped when Part 1 has Owned paths");
			reset();

			// Explicit isolation: "worktree" never merges with auto or shared runs (preserving its exact isolation contract).
			await subagent.execute("b1-mixed-iso-auto", {
				tasks: [
					{ agent: "worker", task: "Fix cache logic in src/cache.ts" },
					{ agent: "worker", task: "Add docstrings to src/cache.ts", isolation: "worktree" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 2, "explicit worktree run must not absorb an automatic run in a non-Git dir");
			assert.deepEqual(launched.map((item) => item.isolation), ["worktree", "worktree"]);
			reset();

			await subagent.execute("b1-mixed-iso-shared", {
				tasks: [
					{ agent: "worker", task: "Fix cache logic in src/cache.ts", isolation: "shared" },
					{ agent: "worker", task: "Add docstrings to src/cache.ts", isolation: "worktree" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 2, "explicit worktree run must not be silently downgraded to shared");
			assert.deepEqual(launched.map((item) => item.isolation), ["shared", "worktree"]);
			reset();

			// Two explicit worktree runs edit separate checkouts, so they stay parallel.
			await subagent.execute("b1-worktree", {
				tasks: [
					{ agent: "worker", task: "Fix cache logic in src/cache.ts", isolation: "worktree" },
					{ agent: "worker", task: "Add docstrings to src/cache.ts", isolation: "worktree" },
				],
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 2);
			reset();

			// Two automatic workers in a committed Git repo stay parallel via isWorktreeAvailable.
			const gitRepo = join(root, "git-repo");
			await mkdir(gitRepo, { recursive: true });
			execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: gitRepo, stdio: "ignore" });
			await writeFile(join(gitRepo, "base.txt"), "ok");
			execFileSync("git", ["add", "base.txt"], { cwd: gitRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });
			const gitCtx = { ...ctx, cwd: gitRepo } as unknown as ExtensionContext;
			await subagent.execute("b1-auto-git", {
				tasks: [
					{ agent: "worker", task: "Fix cache logic in src/cache.ts" },
					{ agent: "worker", task: "Add docstrings to src/cache.ts" },
				],
			}, new AbortController().signal, undefined, gitCtx);
			assert.equal(launched.length, 2, "automatic workers in a committed Git repo stay parallel");
			reset();

			// Structured worker briefs sharing context, out-of-scope lists, and checks stay separate when Owned paths are disjoint.
			const structuredDisjoint = await subagent.execute("b1-structured", {
				tasks: ["A", "B"].map((name) => ({
					agent: "worker",
					task: [
						"Context: src/types.ts defines Config.",
						"**Owned paths**:",
						`- src/structured${name}.ts`,
						"**Out-of-scope**:",
						"- src/index.ts",
						"Checks: node --test test/all.test.ts",
					].join("\n"),
				})),
			}, new AbortController().signal, undefined, ctx);
			assert.equal(launched.length, 2);
			assert.match(structuredDisjoint.content[0].text, /Accepted 2 subagent runs/u);
			reset();

			// Live overlapping owners are returned for waiting instead of rejection.
			h.runtime.threads.set(51, makeThread(51, "worker", "Edit src/a.ts", root, "running"));
			const owners = findWriteScopeOwners(h.runtime, "worker", "Refactor src/a.ts", root);
			assert.deepEqual(owners, [{ id: 51, path: "src/a.ts" }]);
			assert.deepEqual(findWriteScopeOwners(h.runtime, "worker", "Refactor src/z.ts", root), []);
		} finally { await h.cleanup(); }
	});

	it("filters settled/worktree owners, waits for active owners, stops on abort, and flags unresolved outcomes", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-wait-"));
		const h = makeHarness(root);
		try {
			const owner = makeThread(61, "worker", "Edit src/a.ts", root, "running");
			owner.isolation = "shared";
			let settle!: () => void;
			owner.generationCompletion = new Promise<void>((resolve) => { settle = resolve; });
			h.runtime.threads.set(61, owner);
			const wtOwner = makeThread(63, "worker", "Edit src/a.ts", root, "running");
			wtOwner.isolation = "worktree";
			h.runtime.threads.set(63, wtOwner);
			const doneOwner = makeThread(64, "worker", "Edit src/a.ts", root, "completed");
			doneOwner.isolation = "shared";
			h.runtime.threads.set(64, doneOwner);

			const candidates = [
				{ id: 61, path: "src/a.ts" },
				{ id: 63, path: "src/a.ts" },
				{ id: 64, path: "src/a.ts" },
			];
			assert.deepEqual(writeOwnersToWait(h.runtime, candidates, true), [{ id: 61, path: "src/a.ts" }], "worktree waiter skips worktree and settled owners");
			assert.deepEqual(writeOwnersToWait(h.runtime, candidates, false), [{ id: 61, path: "src/a.ts" }, { id: 63, path: "src/a.ts" }], "shared waiter skips only settled owners");

			let waited = false;
			const waiting = waitForWriteOwners(h.runtime, [61], new AbortController().signal).then(() => { waited = true; });
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(waited, false);
			owner.state = "completed";
			settle();
			await waiting;
			assert.equal(waited, true);
			assert.equal(findUnresolvedWriteOwner(h.runtime, [{ id: 61, path: "src/a.ts" }]), undefined);

			owner.state = "failed";
			owner.lastResult = {
				agent: "worker", task: owner.task, exitCode: 1, messages: [], stderr: "", usage: emptyUsage(),
				integrationStatus: "retained",
			};
			assert.match(findUnresolvedWriteOwner(h.runtime, [{ id: 61, path: "src/a.ts" }]) ?? "", /failed to integrate its worktree changes for src\/a\.ts/u);

			const stuck = makeThread(62, "worker", "Edit src/b.ts", root, "running");
			stuck.generationCompletion = new Promise<void>(() => undefined);
			h.runtime.threads.set(62, stuck);
			const controller = new AbortController();
			const aborted = waitForWriteOwners(h.runtime, [62], controller.signal);
			controller.abort();
			await aborted;
		} finally { await h.cleanup(); }
	});

	it("keeps all tools usable in Swarm and Normal modes, guarding only worker write leases and real script tools", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-lease-swarm-guard-"));
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const pi = {
			on: (event: string, cb: (event: any, ctx: any) => any) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
			getActiveTools: () => ["read", "edit", "write", "bash", "powershell", "my_custom_shell", "codemode", "custom_script", "tool_search", "swarm", "swarm_post", "swarm_board"],
			getAllTools: () => [
				{ name: "tool_search", reachesTools: () => "all" },
				{ name: "custom_script", reachesTools: true },
				{ name: "codemode", reachesTools: true },
			],
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		const configPath = join(root, "pi-subagents.json");
		const runtime = createRuntime(pi, configPath);
		registerLeaseGuardHooks(pi, runtime);
		const emitTool = async (toolName: string, input: Record<string, unknown> = {}, parentToolCallId?: string) => {
			for (const cb of handlers.get("tool_call") ?? []) {
				const out = await cb({ type: "tool_call", toolCallId: "tc-" + toolName, ...(parentToolCallId ? { parentToolCallId } : {}), toolName, input }, { cwd: root });
				if (out !== undefined) return out;
			}
			return undefined;
		};
		try {
			// Active Swarm with a live worker owning src/owned.ts.
			runtime.swarmProjects.add(root);
			runtime.threads.set(1, makeThread(1, "worker", "Owned paths: src/owned.ts", root, "running"));

			// Every non-colliding tool stays 100% usable during active Swarm.
			for (const [toolName, input] of [
				["swarm", { action: "status" }],
				["swarm_post", { text: "@verifier check" }],
				["swarm_board", {}],
				["read", { path: "src/owned.ts" }],
				["grep", { path: "src", pattern: "owned" }],
				["find", { path: "src", pattern: "*.ts" }],
				["ls", { path: "src" }],
				["bash", { command: "git status" }],
				["powershell", { command: "git status" }],
				["my_custom_shell", { command: "echo hi" }],
				["mcp__db__query", { sql: "select 1" }],
				["edit", { path: "src/unowned.ts", oldText: "a", newText: "b" }],
				["write", { path: "src/unowned2.ts", content: "ok" }],
				["codemode", { code: 'await tools.read({ path: "src/owned.ts" })' }],
				["codemode", { code: 'await tools.edit({ path: "src/unowned.ts", newText: "ok" })' }],
				// tool_search must NEVER be treated as a script tool even if query mentions tools.subagent.
				["tool_search", { query: "tools.subagent" }],
			] as const) {
				assert.equal(await emitTool(toolName, input), undefined, `${toolName} must stay usable during Swarm`);
			}

			// Concurrent edit/write on the active Swarm worker's leased file IS blocked (both direct and nested via codemode) with swarm_post guidance.
			for (const parentId of [undefined, "codemode-call-1"]) {
				const blocked = await emitTool("edit", { path: "src/owned.ts", oldText: "a", newText: "b" }, parentId);
				assert.equal(blocked?.block, true);
				assert.match(blocked?.reason ?? "", /already owns edits to src\/owned\.ts.*steer it with swarm_post/u);
			}

			// Custom script tools with reachesTools still block direct model-only tool calls.
			const badCustomScript = await emitTool("custom_script", { code: 'await tools.subagent({ agent: "worker", task: "x" })' });
			assert.equal(badCustomScript?.block, true);
			assert.match(badCustomScript?.reason ?? "", /direct model-only tool/u);
		} finally {
			runtime.threads.clear();
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("detects codemode off, on, only, and live toggles without misclassifying tool_search", () => {
		let active = ["read", "edit", "tool_search"];
		let codemodeSetting: string | undefined;
		const allTools = [
			{ name: "tool_search", reachesTools: () => "all" },
			{ name: "codemode", reachesTools: () => "all" },
			{ name: "custom_script", reachesTools: true },
		];
		const pi = {
			getActiveTools: () => active,
			getAllTools: () => allTools,
			getSettings: () => (codemodeSetting ? { codemode: { mode: codemodeSetting } } : {}),
		};

		// tool_search active without codemode -> off (CM-1).
		assert.deepEqual(detectCodemodeState(pi), { mode: "off" });

		// codemode active without only setting or hiddenTools -> on.
		active = ["read", "codemode", "tool_search"];
		assert.deepEqual(detectCodemodeState(pi), { mode: "on", scriptToolName: "codemode" });

		// codemode.mode === "only" -> only.
		codemodeSetting = "only";
		assert.deepEqual(detectCodemodeState(pi), { mode: "only", scriptToolName: "codemode" });

		// hiddenTools fallback also detects only even if getSettings is absent/default.
		codemodeSetting = "on";
		assert.deepEqual(detectCodemodeState(pi, ["read", "edit", "write"]), { mode: "only", scriptToolName: "codemode" });
		assert.deepEqual(detectCodemodeState(pi, []), { mode: "on", scriptToolName: "codemode" });

		// Custom script tool detected when codemode is inactive; codemode wins when both are active.
		active = ["read", "custom_script", "tool_search"];
		assert.deepEqual(detectCodemodeState(pi), { mode: "on", scriptToolName: "custom_script" });
		active = ["read", "custom_script", "codemode"];
		assert.deepEqual(detectCodemodeState(pi), { mode: "on", scriptToolName: "codemode" });

		// Live toggle back to off adapts immediately.
		active = ["read", "edit", "write"];
		assert.deepEqual(detectCodemodeState(pi), { mode: "off" });
	});
});
