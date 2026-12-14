import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, visibleWidth, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { RunControl } from "../src/agents/runner.ts";
import type { RunMessage, SubagentThread } from "../src/agents/runtime.ts";
import { emptyUsage, MonitorStore } from "../src/core/monitor.ts";
import { openSubagentsPanel, SubagentsPanelComponent, type SubagentsPanelActions, type SubagentsPanelRuntime } from "../src/ui/panel.ts";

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

/** Actions stub recording what the picker flow asks for. */
function recorder() {
	const calls: Array<Record<string, unknown>> = [];
	const actions: SubagentsPanelActions = {
		listModels: () => [
			{ value: "default", label: "Follow main (now fixture/main)", thinking: ["medium", "high"] },
			{ value: "fixture/strong", label: "fixture/strong", thinking: ["high", "max"] },
		],
		dispatch: async (input) => { calls.push({ ...input }); return `Sent ${input.task}`; },
		stopRun: async (runId) => { calls.push({ stop: runId }); return `Stopped #${runId}.`; },
	};
	return { calls, actions };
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
		const panel = new SubagentsPanelComponent(runtime, tui, plainTheme, mockKeys, () => { closed = true; }, store);
		t.after(() => panel.dispose());

		// List view: active run (#1) appears first and is selected.
		const initial = panel.render(80);
		assert.match(initial.join("\n"), /▸ .*#1 researcher/u);
		assert.match(initial.join("\n"), /#2 worker/u);
		for (const width of [40, 80, 120]) {
			const styled = new SubagentsPanelComponent(runtime, tui, ansiTheme, mockKeys, () => undefined, store);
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

	it("stays silent and opens nothing in non-TUI mode", async () => {
		const notes: string[] = [];
		const ctx = {
			mode: "print",
			ui: { notify: (msg: string) => notes.push(msg), custom: async () => undefined },
		} as unknown as ExtensionContext;
		await openSubagentsPanel(ctx, { threads: new Map() });
		assert.equal(notes.length, 0, "non-TUI mode opens nothing and stays silent");
	});
});

describe("SubagentsPanelComponent — model picker", () => {
	it("Enter opens the model list; picking one continues a completed run, steers a live one, or starts a new one", (t) => {
		const store = new MonitorStore();
		const live = store.addRun("researcher", "Map auth routing", "fixture/main", "medium", "shared");
		store.setStatus(live, "running");
		const done = store.addRun("worker", "Fix token cache", "fixture/main", "medium", "shared");
		store.setStatus(done, "done");
		const threads = new Map<number, SubagentThread>([
			[live, makeThread({ id: live, agentName: "researcher", task: "Map auth routing", state: "running" })],
			[done, makeThread({ id: done, agentName: "worker", task: "Fix token cache", state: "completed" })],
		]);
		const runtime: SubagentsPanelRuntime = { threads };
		const tui = { requestRender: () => undefined } as unknown as TUI;
		const { calls, actions } = recorder();
		const panel = new SubagentsPanelComponent(runtime, tui, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => panel.dispose());

		// The live run is selected first. m opens the picker titled for steering it.
		assert.match(panel.render(80).join("\n"), new RegExp(`▸ .*#${live} researcher`, "u"));
		panel.handleInput("m");
		const picker = panel.render(80).join("\n");
		assert.match(picker, new RegExp(`steer #${live}`, "u"));
		assert.match(picker, /Follow main \(now fixture\/main\)/u);
		assert.match(picker, /fixture\/strong/u);
		// Typing filters, Esc backs out without dispatching.
		panel.handleInput("s"); panel.handleInput("t"); panel.handleInput("r");
		assert.doesNotMatch(panel.render(80).join("\n"), /Follow main/u);
		panel.handleInput("\x1b");
		assert.equal(calls.length, 0);
		assert.match(panel.render(80).join("\n"), new RegExp(`▸ .*#${live} researcher`, "u"));

		// m → default model → type a message → Enter steers the live run with its role default.
		panel.handleInput("m"); panel.handleInput("\r");
		assert.match(panel.render(80).join("\n"), new RegExp(`steer #${live}`, "u"));
		panel.handleInput("p"); panel.handleInput("a"); panel.handleInput("u"); panel.handleInput("s"); panel.handleInput("e");
		panel.handleInput("\r");
		assert.deepEqual(calls, [{ runId: live, agent: "researcher", task: "pause" }]);

		// Down to the completed run: Enter opens its details, Enter again → pick the strong model → follow-up continues it.
		panel.handleInput("\x1b[B");
		panel.handleInput("\r");
		assert.match(panel.render(80).join("\n"), /completed/u);
		panel.handleInput("\r"); panel.handleInput("\x1b[B"); panel.handleInput("\r");
		assert.match(panel.render(80).join("\n"), new RegExp(`follow-up #${done}`, "u"));
		panel.handleInput("r"); panel.handleInput("e"); panel.handleInput("c"); panel.handleInput("h"); panel.handleInput("e"); panel.handleInput("c"); panel.handleInput("k");
		panel.handleInput("\r");
		assert.deepEqual(calls[1], { runId: done, agent: "worker", task: "recheck", model: "fixture/strong", thinking: "max" });

		// Esc back to the list; a completed run cannot be stopped, the live one can (x twice).
		panel.handleInput("\x1b");
		panel.handleInput("x");
		assert.match(panel.render(80).join("\n"), /cannot be stopped right now/u);
		panel.handleInput("\x1b[A");
		panel.handleInput("x");
		assert.match(panel.render(80).join("\n"), new RegExp(`Press x again to stop #${live}`, "u"));
		panel.handleInput("x");
		assert.deepEqual(calls[2], { stop: live });
	});

	it("starts a new worker run when no run exists", (t) => {
		const { calls, actions } = recorder();
		const panel = new SubagentsPanelComponent({ threads: new Map() }, { requestRender: () => undefined } as unknown as TUI, plainTheme, mockKeys, () => undefined, new MonitorStore(), actions);
		t.after(() => panel.dispose());
		assert.match(panel.render(80).join("\n"), /No subagent runs/u);
		panel.handleInput("\r");
		assert.match(panel.render(80).join("\n"), /new worker run/u);
		panel.handleInput("\r");
		panel.handleInput("g"); panel.handleInput("o");
		panel.handleInput("\r");
		assert.deepEqual(calls, [{ agent: "worker", task: "go" }]);
	});

	it("types j and k into model search, handles multi-chunk paste in composer, and drops stale runId if a run fails mid-picker", async (t) => {
		const calls: Array<Record<string, unknown>> = [];
		const actions: SubagentsPanelActions = {
			listModels: () => [
				{ value: "default", label: "Follow main (now fixture/main)", thinking: ["medium"] },
				{ value: "moonshot/kimi-k2", label: "moonshot/kimi-k2", thinking: ["high"] },
				{ value: "x/proj-j1", label: "x/proj-j1", thinking: ["medium"] },
			],
			dispatch: async (input) => { calls.push({ ...input }); return "ok"; },
			stopRun: async () => "stopped",
		};
		const store = new MonitorStore();
		const id = store.addRun("researcher", "Audit auth", "fixture/main", "medium", "shared");
		store.setStatus(id, "running");
		const thread = makeThread({ id, agentName: "researcher", task: "Audit auth", state: "running" });
		const panel = new SubagentsPanelComponent({ threads: new Map([[id, thread]]) }, { requestRender: () => undefined } as unknown as TUI, plainTheme, mockKeys, () => undefined, store, actions);
		t.after(() => panel.dispose());

		// 1. Typing "k" and "j" filters models instead of triggering vim up/down navigation.
		panel.handleInput("m");
		for (const ch of "kimi") panel.handleInput(ch);
		assert.match(panel.render(80).join("\n"), /moonshot\/kimi-k2.*1\/1/su);
		for (let i = 0; i < 4; i++) panel.handleInput("\x7f");
		for (const ch of "proj-j1") panel.handleInput(ch);
		assert.match(panel.render(80).join("\n"), /x\/proj-j1.*1\/1/su);

		// 2. If the focused run fails while the picker is open, confirming starts a new researcher run (without the failed runId).
		thread.state = "failed";
		store.setStatus(id, "failed");
		assert.match(panel.render(80).join("\n"), /new researcher run/u);
		panel.handleInput("\r");

		// 3. Multi-chunk bracketed paste (with embedded \r and split \x1b[201~) in the composer does not submit prematurely.
		panel.handleInput("\x1b[200~first");
		panel.handleInput("\r");
		panel.handleInput("second\x1b[20");
		panel.handleInput("1~");
		assert.equal(calls.length, 0, "embedded newline inside bracketed paste must not submit the composer");
		panel.handleInput("\r");
		await new Promise((r) => setImmediate(r));
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.runId, undefined, "a failed run must not carry its stale runId into a new-run dispatch");
		assert.equal(calls[0]!.agent, "researcher", "starting from a failed researcher keeps the researcher role");
		assert.equal(calls[0]!.model, "x/proj-j1");
		assert.match(String(calls[0]!.task), /first.*second/su);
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
		const panel = new SubagentsPanelComponent({ threads }, tui, plainTheme, mockKeys, () => undefined, store);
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

	it("names a run's model without its provider prefix, so a long reference survives the running row", () => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Rewrite the docs in plain language", "magpie/zenmux-builder/meta/muse-ember-1.1", "high", "worktree");
		store.setStatus(id, "running");
		const threads = new Map<number, SubagentThread>([[id, makeThread({ id, agentName: "worker", task: "Rewrite the docs in plain language", state: "running" })]]);
		const tui = { requestRender: () => undefined } as unknown as TUI;
		const panel = new SubagentsPanelComponent({ threads }, tui, plainTheme, mockKeys, () => undefined, store);
		try {
			const row = panel.render(116).join("\n").split("\n").find((line) => line.includes("#1 worker"))!;
			assert.match(row, /muse-ember-1\.1 · /u);
			assert.doesNotMatch(row, /magpie\//u, "the provider prefix is left out of run rows");
		} finally {
			panel.dispose();
		}
	});
});

describe("SubagentsPanelComponent — message log", () => {
	/** Reads the whole detail card: it shows 16 body rows at a time, so scroll with `j` and keep the newest row of every step. */
	function detailText(panel: SubagentsPanelComponent, width: number): string {
		const body = (lines: string[]) => lines.slice(1, -1).map((line) => line.replace(/│/gu, "").slice(1).trimEnd());
		let lines = panel.render(width); const out = body(lines);
		for (let step = 0; step < 200; step++) {
			panel.handleInput("j");
			const next = panel.render(width);
			if (next.join("\n") === lines.join("\n")) break;
			lines = next; out.push(body(next).at(-1)!);
		}
		return out.join("\n");
	}
	const at = (minute: number) => new Date(2026, 0, 2, 3, 4, minute).getTime(), stamp = (minute: number) => new Date(at(minute)).toTimeString().slice(0, 8);

	it("shows each message under the task with time, state, and source, spells handled out, and counts messages on the run row", (t) => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix token cache", "fixture/main", "medium", "shared");
		store.setStatus(id, "running"); store.recordToolStart(id, "read", "read src/cache.ts");
		const plain = store.addRun("researcher", "Map auth routing", "fixture/main", "medium", "shared");
		store.setStatus(plain, "done");
		const messages: RunMessage[] = [
			{ id: "m1", kind: "steer", source: "main", sentAt: at(1), text: "Check the caller too", state: "delivered" },
			{ id: "m2", kind: "steer", source: "user", sentAt: at(2), text: "Include edge cases", state: "dropped", note: "The subagent finished before injecting the message." },
			{ id: "m3", kind: "steer", source: "panel", sentAt: at(3), text: "Pause after the next test run", state: "handled" },
			{ id: "m4", kind: "follow-up", source: "panel", sentAt: at(4), text: "Recheck the callers", state: "buffered", runId: 42 },
		];
		const threads = new Map<number, SubagentThread>([
			[id, makeThread({ id, agentName: "worker", task: "Fix token cache", state: "running", messages })],
			[plain, makeThread({ id: plain, agentName: "researcher", task: "Map auth routing", state: "completed" })],
		]);
		const panel = new SubagentsPanelComponent({ threads }, { requestRender: () => undefined } as unknown as TUI, plainTheme, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());

		// Run row: the count follows the activity and says how many messages never reached the model.
		const list = panel.render(110).join("\n").split("\n");
		assert.match(list[list.findIndex((line) => line.includes(`#${id} worker`)) + 1]!, /↳ read src\/cache\.ts · ✉4 · 3 not delivered/u);
		assert.doesNotMatch(list[list.findIndex((line) => line.includes(`#${plain} researcher`)) + 1] ?? "", /✉/u, "a run without messages shows no count");

		panel.handleInput("\r");
		const detail = detailText(panel, 110);
		const task = detail.indexOf("Task ─"), section = detail.indexOf("Messages ─"), activity = detail.indexOf("Activity ─");
		assert.ok(task < section && section < activity, "Messages sits between Task and Activity");
		assert.ok(detail.includes(`  ${stamp(1)} · delivered · main\n    Check the caller too`), detail);
		assert.ok(detail.includes(`  ${stamp(2)} · dropped · user\n    ↳ The subagent finished before injecting the message.\n    Include edge cases`), detail);
		assert.ok(detail.includes(`  ${stamp(3)} · handled · panel\n    ↳ Handled by an input hook in the child; it never reached the model.\n    Pause after the next test run`), "handled must say that it never reached the model");
		assert.ok(detail.includes(`  ${stamp(4)} · buffered · panel · → #42\n    Recheck the callers`), detail);

		// A run without messages has no Messages section at all.
		panel.handleInput("\x1b"); panel.handleInput("\x1b[B"); panel.handleInput("\r");
		assert.doesNotMatch(detailText(panel, 110), /Messages/u);
	});

	it("colours delivered as success, queued and buffered as warning, handled and unconfirmed as dim, rejected and dropped as error", (t) => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Fix token cache", "fixture/main", "medium", "shared");
		store.setStatus(id, "running");
		const states: Array<RunMessage["state"]> = ["delivered", "queued", "buffered", "handled", "unconfirmed", "rejected", "dropped"];
		const threads = new Map<number, SubagentThread>([[id, makeThread({ id, agentName: "worker", task: "Fix token cache", state: "running", messages: states.map((state, i) => ({ id: `m${i}`, kind: "steer" as const, source: "main" as const, sentAt: at(i), text: state, state })) })]]);
		const tagged = { fg: (color: string, text: string) => `<${color}>${text}</>`, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		const panel = new SubagentsPanelComponent({ threads }, { requestRender: () => undefined } as unknown as TUI, tagged, mockKeys, () => undefined, store);
		t.after(() => panel.dispose());
		panel.handleInput("\r");
		const detail = detailText(panel, 100);
		for (const [state, color] of [["delivered", "success"], ["queued", "warning"], ["buffered", "warning"], ["handled", "dim"], ["unconfirmed", "dim"], ["rejected", "error"], ["dropped", "error"]] as const) {
			assert.match(detail, new RegExp(`<${color}>\\s*\\d\\d:\\d\\d:\\d\\d · ${state} · `, "u"), `${state} is ${color}`);
		}
	});

	it("redraws when a run's message log changes after the run left the store", () => {
		const store = new MonitorStore(); let renders = 0;
		const panel = new SubagentsPanelComponent({ threads: new Map() }, { requestRender: () => { renders++; } } as unknown as TUI, plainTheme, mockKeys, () => undefined, store);
		try {
			const before = renders;
			store.touch();
			assert.ok(renders > before, "touch notifies panel subscribers even for a run the store no longer lists");
		} finally { panel.dispose(); }
	});
});
