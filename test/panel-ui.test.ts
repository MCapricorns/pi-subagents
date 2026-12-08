import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, visibleWidth, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { RunControl } from "../src/agents/runner.ts";
import type { SubagentThread } from "../src/agents/runtime.ts";
import { emptyUsage, MonitorStore } from "../src/core/monitor.ts";
import { openSubagentsPanel, openSwarmBoardOverlay, SubagentsPanelComponent, type SubagentsPanelRuntime } from "../src/ui/panel.ts";
import { appendBoardPost } from "../src/swarm/board.ts";
import type { SwarmController, SwarmSnapshot } from "../src/swarm/controller.ts";

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	bg: (_color: string, text: string) => text,
} as unknown as Theme;

const ansiTheme = {
	fg: (_color: string, text: string) => "\x1b[36m" + text + "\x1b[39m",
	bold: (text: string) => "\x1b[1m" + text + "\x1b[22m",
	bg: (_color: string, text: string) => "\x1b[48;5;236m" + text + "\x1b[49m",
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

function makeThread(partial: Partial<SubagentThread> & Pick<SubagentThread, "id" | "agentName" | "task" | "state">): SubagentThread {
	return {
		durableId: "fixture",
		cwd: process.cwd(),
		executionCwd: process.cwd(),
		isolation: "shared",
		control: new RunControl(partial.task),
		generationCompletion: Promise.resolve(),
		lifecycleVersion: 0,
		elapsedMs: 2_500,
		finalizeIsolation: async () => undefined,
		...partial,
	};
}

describe("SubagentsPanelComponent — normal mode", () => {
	it("navigates runs with arrows, enters detail view with result file, scrolls, and exits cleanly with Esc", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-panel-ui-normal-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const resultFile = join(dir, "run-2-result.md");
		const longResult = Array.from({ length: 24 }, (_, i) => `Result line ${i + 1}: verified parser edge case`).join("\n");
		await writeFile(resultFile, longResult, "utf8");

		const store = new MonitorStore();
		const id1 = store.addRun("researcher", "Map auth routing in src/auth.ts", "openai/gpt-mini", "medium", "shared");
		store.setStatus(id1, "running");
		store.recordToolStart(id1, "grep", "grep auth src/");
		store.setActivity(id1, "read src/auth.ts");

		const id2 = store.addRun("worker", "Fix 认证令牌缓存 — token cache invalidation", "anthropic/claude-sonnet", "high", "worktree");
		store.setStatus(id2, "done");
		store.setActivity(id2, "npm test");

		const threads = new Map<number, SubagentThread>([
			[id1, makeThread({ id: id1, agentName: "researcher", task: "Map auth routing in src/auth.ts", state: "running" })],
			[id2, makeThread({
				id: id2,
				agentName: "worker",
				task: "Fix 认证令牌缓存 — token cache invalidation",
				state: "completed",
				isolation: "worktree",
				lastResult: {
					agent: "worker",
					task: "Fix 认证令牌缓存 — token cache invalidation",
					exitCode: 0,
					messages: [],
					stderr: "",
					usage: emptyUsage(),
					model: "anthropic/claude-sonnet",
					thinking: "high",
					resultFile,
				},
			})],
		]);
		const runtime: SubagentsPanelRuntime = { threads };

		let closed = false;
		let renders = 0;
		const tui = { requestRender: () => { renders++; } } as unknown as TUI;
		const panel = new SubagentsPanelComponent(runtime, undefined, tui, plainTheme, mockKeys, () => { closed = true; }, store);
		t.after(() => panel.dispose());

		// List view: active run (#1) appears first and is selected.
		const initial = panel.render(80);
		assert.match(initial.join("\n"), /▸ .*#1 researcher/u);
		assert.match(initial.join("\n"), /#2 worker/u);
		for (const width of [40, 80, 120]) {
			const styled = new SubagentsPanelComponent(runtime, undefined, tui, ansiTheme, mockKeys, () => undefined, store);
			const lines = styled.render(width);
			assert.ok(lines.every((line) => visibleWidth(line) <= width), `line overflow at width ${width}`);
			styled.dispose();
		}

		// Move down to #2 and press Enter to open Detail view.
		panel.handleInput("\x1b[B");
		const afterDown = panel.render(80);
		assert.match(afterDown.join("\n"), /▸ .*#2 worker/u);

		panel.handleInput("\r");
		const detail = panel.render(80).join("\n");
		assert.match(detail, /#2 worker/u);
		assert.match(detail, /completed/u);
		assert.match(detail, /Fix 认证令牌缓存/u);
		assert.match(detail, /Result line 1: verified parser edge case/u);
		assert.match(detail, /Esc back/u);
		assert.equal(closed, false);

		// Scroll down in detail view.
		panel.handleInput("G");
		const scrolled = panel.render(80).join("\n");
		assert.match(scrolled, /Result line 24: verified parser edge case/u);

		// Esc returns to list view preserving selection on #2.
		panel.handleInput("\x1b");
		assert.equal(closed, false);
		const backToList = panel.render(80).join("\n");
		assert.match(backToList, /▸ .*#2 worker/u);

		// Second Esc closes the panel.
		panel.handleInput("\x1b");
		assert.equal(closed, true);
		assert.ok(renders > 0);
	});

	it("notifies compact summary in non-TUI mode", async () => {
		const notes: string[] = [];
		const ctx = {
			mode: "print",
			ui: { notify: (msg: string) => notes.push(msg), custom: async () => undefined },
		} as unknown as ExtensionContext;
		await openSubagentsPanel(ctx, { threads: new Map() });
		assert.equal(notes.length, 1);
		assert.match(notes[0]!, /No subagent runs/u);
	});
});

describe("SubagentsPanelComponent — Swarm mode", () => {
	it("switches Overview/Board/Members tabs, opens post and member details, and closes on Esc", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-panel-ui-swarm-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		await appendBoardPost(dir, { from: "coordinator", text: "@parser You own src/parser.ts.", channel: "main" });
		await appendBoardPost(dir, { from: "parser", text: "@verifier [done] Parser updated; please verify #1.", channel: "main" });

		const store = new MonitorStore();
		const runId = store.addRun("worker", "@parser", "openai/gpt-5", "high", "worktree");
		store.setStatus(runId, "running");
		store.setActivity(runId, "edit src/parser.ts");

		const threads = new Map<number, SubagentThread>([
			[runId, makeThread({ id: runId, agentName: "worker", task: "Implement parser changes", state: "running" })],
		]);
		const snapshot: SwarmSnapshot = {
			active: true,
			title: "Parser rewrite",
			goal: "Rewrite lexer & parser with independent verification",
			done: false,
			head: 2,
			coordinatorLastReadSeq: 2,
			unreadByCoordinator: 0,
			channels: { main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" } },
			threads: [{ id: "t-parser", title: "Core parser", goal: "Fix grammar rules", members: ["parser", "verifier"] }],
			members: [
				{
					name: "parser",
					role: "worker",
					state: "working",
					brief: "You own src/parser.ts.",
					cwd: process.cwd(),
					isolation: "worktree",
					channels: ["main"],
					model: "openai/gpt-5",
					thinking: "high",
					lastReadSeq: 1,
					lastPostSeq: 2,
					unread: 0,
					runId,
					activity: "edit src/parser.ts",
				},
				{
					name: "verifier",
					role: "researcher",
					state: "waiting",
					brief: "Verify parser changes.",
					cwd: process.cwd(),
					isolation: "shared",
					channels: ["main"],
					lastReadSeq: 2,
					lastPostSeq: 0,
					unread: 0,
				},
			],
		};

		const listeners = new Set<() => void>();
		const mockSwarm = {
			isActive: () => true,
			getSwarmDir: () => dir,
			getSnapshot: () => snapshot,
			subscribe: (cb: () => void) => {
				listeners.add(cb);
				return () => { listeners.delete(cb); };
			},
			formatCompactStatus: () => "Swarm Parser rewrite",
		};

		let closed = false;
		const tui = { requestRender: () => undefined } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, mockSwarm, tui, plainTheme, mockKeys, () => { closed = true; }, store);
		t.after(() => panel.dispose());
		await panel.refreshPosts();

		// Tab 0: Overview shows goal, thread, and roster.
		const overview = panel.render(100);
		assert.ok(overview.every((line) => visibleWidth(line) <= 100));
		assert.match(overview.join("\n"), /Swarm · Parser rewrite/u);
		assert.match(overview.join("\n"), /Core parser/u);

		// Switch to Tab 1 (Board) with "2", select post #2, Enter -> Post Detail.
		panel.handleInput("2");
		panel.handleInput("j");
		panel.handleInput("\r");
		const postDetail = panel.render(100).join("\n");
		assert.match(postDetail, /Post #2 · #main · @parser/u);
		assert.match(postDetail, /Mentions:.*@verifier/u);
		assert.match(postDetail, /Parser updated; please verify #1/u);

		// Esc back to Board, switch to Tab 2 (Members) with "3", Enter on @parser -> Member Detail.
		panel.handleInput("\x1b");
		panel.handleInput("3");
		const membersList = panel.render(100).join("\n");
		assert.doesNotMatch(membersList, /✉/u, "caught-up members show isolation instead of a warning envelope");
		snapshot.members[0]!.unread = 2;
		snapshot.members[0]!.deferredPosts = 1;
		const membersWithInbox = panel.render(100).join("\n");
		assert.match(membersWithInbox, /✉ 2/u, "member with real queued inbox messages displays envelope badge");
		panel.handleInput("\r");
		const memberDetail = panel.render(100).join("\n");
		assert.match(memberDetail, /Member @parser/u);
		assert.match(memberDetail, /held:1/u);
		snapshot.members[0]!.unread = 0;
		delete snapshot.members[0]!.deferredPosts;
		assert.match(memberDetail, /You own src\/parser\.ts/u);
		assert.match(memberDetail, /edit src\/parser\.ts/u);
		assert.match(memberDetail, /Recent Board Posts/u);
		assert.match(memberDetail, /Parser updated; please verify #1/u);

		// Esc back to Members list, then Esc closes overlay.
		panel.handleInput("\x1b");
		assert.equal(closed, false);
		panel.handleInput("\x1b");
		assert.equal(closed, true);

		// Auto-close overlay when Swarm ends cleanly while panel is open, and avoid "Swarm · Swarm" duplication.
		let autoClosed = false;
		let active = true;
		let swarmListener: (() => void) | undefined;
		const liveSwarm = {
			isActive: () => active,
			getSwarmDir: () => dir,
			getSnapshot: () => ({
				...snapshot,
				active,
				title: "Swarm",
				channels: {
					main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" },
					api: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" },
				},
			}),
			subscribe: (fn: () => void) => {
				swarmListener = fn;
				return () => { swarmListener = undefined; };
			},
			retireMember: async () => undefined,
			end: async () => undefined,
		} as unknown as SwarmController;
		const panel2 = new SubagentsPanelComponent({ threads }, liveSwarm, tui, plainTheme, mockKeys, () => { autoClosed = true; }, store);
		t.after(() => panel2.dispose());
		await panel2.refreshPosts();
		const header2 = panel2.render(100).join("\n");
		assert.doesNotMatch(header2, /Swarm · Swarm/u, "never duplicates Swarm · Swarm in header");
		panel2.handleInput("2");
		panel2.handleInput("c");
		assert.match(panel2.render(100).join("\n"), /#main/u);
		active = false;
		swarmListener?.();
		assert.equal(autoClosed, true, "overlay closes automatically when Swarm ends");

		// openSwarmBoardOverlay notifies when Swarm is inactive.
		const notes: string[] = [];
		const inactiveCtx = { mode: "print", ui: { notify: (msg: string) => notes.push(msg), custom: async () => undefined } } as unknown as ExtensionContext;
		await openSwarmBoardOverlay(inactiveCtx, { threads }, liveSwarm);
		assert.match(notes[0]!, /Swarm mode is not active/u);
	});
});
describe("SubagentsPanelComponent — run titles", () => {
	it("lists colliding runs with distinct titles and shows the title in the detail header", () => {
		const store = new MonitorStore();
		const first = store.addRun("researcher", "Read-only audit of src/presentation/panel-ui.ts: check keyboard navigation.");
		const second = store.addRun("researcher", "Read-only audit of src/presentation/panel-ui.ts: check ANSI width clipping.");
		const threads = new Map<number, SubagentThread>([
			[first, makeThread({ id: first, agentName: "researcher", task: store.findRun(first)!.task, state: "running" })],
			[second, makeThread({ id: second, agentName: "researcher", task: store.findRun(second)!.task, state: "running" })],
		]);
		const tui = { requestRender: () => undefined } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, undefined, tui, plainTheme, mockKeys, () => undefined, store);
		try {
			const list = panel.render(100).join("\n");
			assert.match(list, /keyboard navigation/u);
			assert.match(list, /ANSI width clipping/u);
			panel.handleInput("\r");
			assert.match(panel.render(100).join("\n"), /#1 researcher · /u);
		} finally {
			panel.dispose();
		}
	});
});
describe("SubagentsPanelComponent — Swarm overview layout", () => {
	it("wraps long thread rows, strips invisible characters, and fits short terminals", () => {
		// Variation selectors and tag characters measure 0 columns but render as boxes in many terminals.
		const hidden = "\u{E0134}\u{E0161}\uFE09\uFE0E\u{E0041}\u200B\u202E";
		const longTitle = "只读审计 lenovohwkit Git submodule、根目录构建脚本与驱动安装流程，并给出重写可行性方案" + hidden;
		const snapshot: SwarmSnapshot = {
			active: true, title: "Audit", done: false, head: 0, coordinatorLastReadSeq: 0, unreadByCoordinator: 0,
			channels: { main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" } },
			threads: [{ id: "T4", title: longTitle, goal: `审计细节${hidden}严禁修改`, members: ["researcher-4"] }],
			members: [{ name: "researcher-4", role: "researcher", state: "working", cwd: process.cwd(), isolation: "shared", channels: ["main"], brief: "b", lastReadSeq: 0, lastPostSeq: 0, unread: 0 }],
		};
		const controller = {
			isActive: () => true, getSwarmDir: () => undefined, getSnapshot: () => snapshot,
			subscribe: () => () => undefined, formatCompactStatus: () => "",
		} as unknown as SwarmController;
		const tui = { requestRender: () => undefined, terminal: { rows: 14 } } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads: new Map() }, controller, tui, plainTheme, mockKeys, () => undefined, new MonitorStore());
		try {
			const lines = panel.render(60);
			assert.ok(lines.every((l) => visibleWidth(l) === 60), "every row is exactly the card width");
			assert.ok(lines.every((l) => !/[\u{E0000}-\u{E01EF}\uFE00-\uFE0E\u200B\u202E]/u.test(l)), "invisible characters are stripped");
			assert.ok(lines.length <= Math.floor(14 * 0.85), "card fits the overlay's 85% max height");
			assert.match(lines.join("\n"), /@researcher-4/u, "the owner stays visible after the long title wraps");
		} finally {
			panel.dispose();
		}
	});
});
