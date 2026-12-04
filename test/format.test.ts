import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { formatCompletionBlock, RESULT_LINE_CHARS } from "../src/presentation/format.ts";
import { emptyUsage } from "../src/execution/run-control.ts";
import type { SingleResult } from "../src/execution/spawn.ts";
import { formatTaskSummary, resolveRunLabels, runLabel } from "../src/presentation/monitor.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

function answer(text: string): SingleResult {
	return {
		agent: "researcher",
		task: "survey modules",
		exitCode: 0,
		messages: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never],
		stderr: "",
		usage: emptyUsage(),
	};
}

describe("terminal task identities", () => {
	it("honors zero budgets and grapheme widths for ANSI and CJK summaries", () => {
		const task = "\x1b[31m修复 src/认证配置.ts 与 👩‍💻 e\u0301 宽度\x1b[0m";
		assert.equal(formatTaskSummary(task, 0), "");
		assert.equal(formatTaskSummary(task, -1), "");
		for (const width of [1, 2, 3, 8, 20, 40]) {
			for (const keysOnly of [true, false]) {
				const summary = formatTaskSummary(task, width, keysOnly);
				assert.ok(visibleWidth(summary) <= width, `${width}: ${summary}`);
				assert.doesNotMatch(summary, /\x1b/u);
				if (summary.includes("👩") || summary.includes("💻")) assert.ok(summary.includes("👩‍💻"));
			}
		}
	});

	it("extracts a path from styled tasks without incorporating the ANSI color code", () => {
		assert.equal(runLabel("\x1b[31msrc/feature.ts\x1b[0m"), "src/feature.ts");
		assert.equal(runLabel("\x1b[32mImplement `resolveModel`\x1b[0m"), "resolveModel");
	});
});

describe("formatCompletionBlock", () => {
	it("writes worker and researcher outputs to result files and emits a concise summary without inline handoff prose", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagents-format-summary-"));
		try {
			const result: SingleResult = {
				...answer("Changed src/cache.ts; cache tests passed."),
				agent: "worker",
				runId: 3,
				isolation: "worktree",
				integrationStatus: "integrated",
			};
			const block = formatCompletionBlock(result, { resultRoot: root });
			assert.match(block, /^✓ #3 worker · .* · changes applied · result: /u);
			assert.doesNotMatch(block, /Review handoff|Evidence handoff|Changed src\/cache\.ts/u);
			assert.ok(result.resultFile && existsSync(result.resultFile));
			assert.equal(readFileSync(result.resultFile, "utf8"), "Changed src/cache.ts; cache tests passed.");

			const researchResult: SingleResult = { ...answer("Research evidence"), runId: 4 };
			const researchBlock = formatCompletionBlock(researchResult, { resultRoot: root });
			assert.match(researchBlock, /^✓ #4 researcher · .* · result: /u);
			assert.doesNotMatch(researchBlock, /Review handoff|Evidence handoff|Research evidence/u);
			assert.ok(researchResult.resultFile && existsSync(researchResult.resultFile));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("records missing failure reasons in the summary while keeping partial output and failed tool calls in the result file", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagents-format-partial-"));
		try {
			const partialResult: SingleResult = {
				agent: "worker",
				task: "Finish the change",
				runId: 7,
				exitCode: 1,
				stderr: "",
				usage: emptyUsage(),
				messages: [{ role: "assistant", content: [{ type: "text", text: "Partial work" }], stopReason: "toolUse" } as never],
				failedTools: [{ toolName: "bash", error: "tests failed" }],
			};
			const block = formatCompletionBlock(partialResult, { resultRoot: root });
			assert.match(block, /^✗ #7 worker · Finish the change · failed: .*no failure reason was recorded.* · result: /iu);
			assert.doesNotMatch(block, /model failure|Partial work/u);
			assert.ok(partialResult.resultFile);
			const saved = readFileSync(partialResult.resultFile, "utf8");
			assert.match(saved, /Partial work/);
			assert.match(saved, /⚠ 1 failed tool call:\n- bash: tests failed/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks model-level failures in the compact summary line", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagents-format-model-fail-"));
		try {
			const block = formatCompletionBlock({
				agent: "worker", task: "Finish the change", runId: 8, exitCode: 1, stderr: "", usage: emptyUsage(),
				messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Provider unavailable" } as never],
			}, { resultRoot: root });
			assert.match(block, /✗ #8 worker · Finish the change · failed: Provider unavailable \(model failure — check partial work in main; do not re-run the same brief\)/u);
			assert.doesNotMatch(block, /No automatic model upgrade was attempted/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("writes every completion to one reusable file-backed artifact and creates a new file if text changes", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagents-format-"));
		try {
			const long = "x".repeat(40 * RESULT_LINE_CHARS + 1);
			const result = answer(long);
			const first = formatCompletionBlock(result, { resultRoot: root });
			assert.ok(!first.includes(long), "result text must not appear inline when file saving succeeds");
			assert.ok(result.resultFile && existsSync(result.resultFile));
			assert.ok(first.includes(`result: ${result.resultFile}`));
			assert.equal(readFileSync(result.resultFile, "utf8"), long);
			const second = formatCompletionBlock(result, { resultRoot: root });
			assert.ok(second.includes(result.resultFile), "every delivery names the same artifact");
			assert.equal(readdirSync(root).length, 1);
			const stopped: SingleResult = { ...result, exitCode: 1, stopReason: "aborted", errorMessage: "Stopped by /subagents-stop." };
			const third = formatCompletionBlock(stopped, { resultRoot: root });
			assert.notEqual(stopped.resultFile, result.resultFile, "a derived result with different text gets its own artifact");
			assert.ok(third.includes(stopped.resultFile!));
			assert.equal(readdirSync(root).length, 2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("inlines a bounded head without faking a file path when resultRoot is unavailable", () => {
		const output = ["one", "two", "three", "four", "five"].join("\n");
		const result = answer(output);
		const block = formatCompletionBlock(result, { fallbackMaxLines: 2 });
		assert.equal(result.resultFile, undefined);
		assert.ok(block.includes("one\ntwo"));
		assert.ok(!block.includes("three"));
		assert.match(block, /Result could not be saved \(result root unavailable\); truncated above/i);
	});

	it("falls back to a bounded head when writing the result artifact fails", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagents-format-fail-"));
		const blockingFile = join(root, "not-a-dir");
		writeFileSync(blockingFile, "occupied", "utf8");
		try {
			const lineOutput = ["alpha", "beta", "gamma", "delta"].join("\n");
			const lineResult = answer(lineOutput);
			const lineBlock = formatCompletionBlock(lineResult, { resultRoot: blockingFile, fallbackMaxLines: 2 });
			assert.equal(lineResult.resultFile, undefined);
			assert.ok(lineBlock.includes("alpha\nbeta"));
			assert.ok(!lineBlock.includes("gamma"));
			assert.match(lineBlock, /Result could not be saved/i);

			const charOutput = "a".repeat(2 * RESULT_LINE_CHARS + 50);
			const charResult = answer(charOutput);
			const charBlock = formatCompletionBlock(charResult, { resultRoot: blockingFile, fallbackMaxLines: 2 });
			assert.equal(charResult.resultFile, undefined);
			assert.ok(charBlock.includes("a".repeat(2 * RESULT_LINE_CHARS)));
			assert.ok(!charBlock.includes(charOutput));
			assert.match(charBlock, /Result could not be saved/i);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
describe("concurrent run labels", () => {
	it("ignores workspace roots, prose pairs, property accesses, and URLs", () => {
		assert.equal(runLabel("Audit D:\\repo\\app. Inspect src/auth/login.ts"), "src/auth/login.ts");
		assert.equal(runLabel("In repo /Users/dev/my-project, trace src/billing.ts"), "src/billing.ts");
		assert.equal(runLabel("Audit read/write behavior in src/store.ts"), "src/store.ts");
		assert.equal(runLabel("Fix run.label handling"), "Fix run.label handling");
		assert.equal(runLabel("See https://a.b/c now"), "See https://a.b/c now");
		assert.equal(runLabel("D:\\repo\\src\\a.ts and D:\\repo\\src\\b.ts", { cwd: "D:\\repo" }), "src\\a.ts");
	});

	it("gives every sibling shown together a distinct title inside the budget", () => {
		for (const group of [
			["检查 pi-subagents 里的面板渲染逻辑，定位标题重复问题", "检查 pi-subagents 里的任务调度逻辑，定位并发锁死问题", "检查 pi-subagents 里的临时目录清理逻辑，定位泄漏问题"],
			["Read-only audit of src/presentation/panel-ui.ts: check keyboard navigation.", "Read-only audit of src/presentation/panel-ui.ts: check ANSI width clipping.", "Read-only audit of src/presentation/panel-ui.ts: check Swarm tab refresh."],
			["Research best practices for TypeScript strict mode in mono-repo setups.", "Research best practices for Node test runner in mono-repo setups.", "Research best practices for ESLint flat config in mono-repo setups."],
			["检查当前项目中关于用户认证登录流程的边界条件与错误处理逻辑", "检查当前项目中关于用户认证登录流程的边界条件与错误处理机制"],
		]) {
			const labels = resolveRunLabels(group.map((task) => ({ task })));
			assert.equal(new Set(labels.map((label) => label.toLowerCase())).size, group.length, labels.join(" | "));
			for (const label of labels) {
				assert.ok(visibleWidth(label) <= 32, label);
				assert.doesNotMatch(label, /\x1b/u);
			}
		}
	});

	it("keeps explicit labels, tells identical briefs apart by folder, and stays inside any width", () => {
		assert.deepEqual(resolveRunLabels([{ task: "anything", explicitLabel: "@parser" }, { task: "anything" }]), ["@parser", "anything"]);
		assert.deepEqual(resolveRunLabels([{ task: "Inspect package", cwd: "/repo/api" }, { task: "Inspect package", cwd: "/repo/web" }]), ["Inspect package (api)", "Inspect package (web)"]);

		const previews = resolveRunLabels([
			{ task: "Fix the cache in src/cache.ts.\nKeep unrelated keys.\nRun the regression suite." },
			{ task: "检查哪些入口会读取派遣结果，并列出每个入口所在的文件和调用位置。" },
		], { maxWidth: 48, preview: true });
		assert.equal(previews[0], "Fix the cache in src/cache.ts.");
		assert.doesNotMatch(previews.join("\n"), /Run the regression suite/u);
		assert.match(previews[1]!, /^检查哪些入口/u);
		assert.ok(visibleWidth(previews[1]!) <= 48);

		for (const width of [1, 4, 12, 32, 60]) {
			for (const label of resolveRunLabels([
				{ task: "修复 src/认证配置.ts 与 👩‍💻 宽度" },
				{ task: "修复 src/认证配置.ts 与 👩‍💻 高度" },
			], { maxWidth: width })) {
				assert.ok(visibleWidth(label) <= width, `${width}: ${label}`);
			}
		}
	});
});
