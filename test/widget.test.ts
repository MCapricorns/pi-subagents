import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CustomEditor, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type Component, type EditorComponent, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { emptyUsage, MonitorStore, monitor, type RunView } from "../src/core/monitor.ts";
import {
	formatRightTelemetry, formatSubagentWidgetLines, formatSwarmWidgetSummary, installActiveRunsWidget,
	installIdleEscapeHook, MAX_VISIBLE_WIDGET_TASKS, setSwarmWidgetSource, type IdleEscapeContext, type SwarmWidgetSnapshot,
} from "../src/ui/widget.ts";

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

describe("widget run rows", () => {
	it("shows only model, thinking strength, state, and elapsed time on the right", () => {
		const now = 10_000;
		const run: RunView = {
			id: 7,
			agent: "worker",
			task: "Implement the config migration",
			model: "openai/gpt-5.4",
			thinking: "high",
			status: "running",
			usage: { input: 12_400, output: 1_200, cacheRead: 8_000, cacheWrite: 0, cost: 0.0421, contextTokens: 0, turns: 1 },
			startedAt: now - 1_000,
			activeSince: now - 1_000,
			elapsedMs: 0,
		};

		const noActivity = formatSubagentWidgetLines([run], plainTheme, 160, now);
		assert.equal(noActivity.length, 2, "no empty detail line when activity and worktree are absent");
		assert.match(noActivity[0]!, /Subagents.*1 running/u);
		assert.match(noActivity[1]!, /#7.*worker.*openai\/gpt-5\.4 · think:high · running · 1s$/u);
		assert.doesNotMatch(noActivity[1]!, /↑|↓|R8|\$/u, "token and cost telemetry stay out of the widget");

		const shortAct = formatSubagentWidgetLines([{ ...run, activity: "thinking" }], plainTheme, 160, now);
		const longAct = formatSubagentWidgetLines([{ ...run, activity: "read src/configuration/some/very/deep/nested/file.ts" }], plainTheme, 160, now);
		assert.equal(shortAct.length, 3);
		assert.equal(longAct.length, 3);
		assert.equal(shortAct[1], longAct[1], "dynamic activity updates must not shift model, thinking, or running");
		assert.match(shortAct[2]!, /↳ thinking$/u);
		assert.match(longAct[2]!, /↳ read src\/configuration\/some\/very\/deep\/nested\/file\.ts$/u);
	});
});

describe("widget layout priorities", () => {
	function run(id: number, status: RunView["status"] = "running"): RunView {
		return { id, agent: "worker", task: "Implement src/feature" + id + ".ts", status,
			model: "test/reasoning", thinking: "high", activity: "read src/feature.ts",
			usage: emptyUsage(), elapsedMs: 0, activeSince: 1_000, startedAt: 1_000 };
	}

	it("caps visible runs at 4 full rows and collapses 5+ runs into +X task(s)", () => {
		assert.equal(MAX_VISIBLE_WIDGET_TASKS, 4);
		const fourLines = formatSubagentWidgetLines(Array.from({ length: 4 }, (_, i) => run(i + 1)), plainTheme, 100, 10_000);
		assert.equal(fourLines.length, 9, "1 overview + 4 runs * 2 lines each");
		assert.match(fourLines[0]!, /Subagents.*4 running · Alt\+S$/u);
		assert.equal(fourLines.filter((line) => line.includes("↳ read src/feature.ts")).length, 4);
		assert.doesNotMatch(fourLines.at(-1)!, /\+\d+ task/u);

		const fiveLines = formatSubagentWidgetLines(Array.from({ length: 5 }, (_, i) => run(i + 1)), plainTheme, 100, 10_000);
		assert.equal(fiveLines.length, 10, "1 overview + 4 complete runs + overflow line");
		assert.match(fiveLines[0]!, /Subagents.*5 running/u);
		for (let id = 1; id <= 4; id++) assert.match(fiveLines.join("\n"), new RegExp("#" + id + " "));
		assert.doesNotMatch(fiveLines.join("\n"), /#5 /u);
		assert.equal(fiveLines.filter((line) => line.includes("↳ read src/feature.ts")).length, 4, "every shown run keeps its detail line");
		assert.match(fiveLines.at(-1)!, /… \+1 task$/u);

		const eightLines = formatSubagentWidgetLines(Array.from({ length: 8 }, (_, i) => run(i + 1)), plainTheme, 100, 10_000);
		assert.equal(eightLines.length, 10);
		assert.match(eightLines[0]!, /Subagents.*8 running/u);
		assert.equal(eightLines.filter((line) => line.includes("↳ read src/feature.ts")).length, 4);
		assert.match(eightLines.at(-1)!, /… \+4 tasks$/u);
	});

	it("shows a late failed task ahead of a full running batch", () => {
		const runs = [...Array.from({ length: 14 }, (_, i) => run(i + 1)), run(99, "failed")];
		const lines = formatSubagentWidgetLines(runs, plainTheme, 80, 10_000);
		assert.match(lines[1]!, /#99.*failed/u);
		assert.match(lines.at(-1)!, /… \+11 tasks$/u);
		assert.equal(lines.length, 10);
	});

	it("reserves elapsed time and truthful queue state in a narrow row", () => {
		const lines = formatSubagentWidgetLines([run(7, "queued")], plainTheme, 42, 10_000);
		assert.match(lines[0]!, /1 starting/u);
		assert.match(lines[1]!, /starting.*9s$/u);
		assert.ok(lines.every((line) => visibleWidth(line) <= 42));
		const busy = { ...run(8), activity: "read src/configuration/config.ts" };
		const narrow = formatSubagentWidgetLines([busy], plainTheme, 48, 10_000);
		assert.match(narrow[2]!, /read src\/configuration\/config.ts/u);
		assert.doesNotMatch(narrow[2]!, /test\//u, "omit metadata rather than showing half a model id");
	});

	it("counts worktree application separately from running and starting in both layouts", () => {
		const applying = { isolation: "worktree", integrationStatus: "finalizing" } as const;
		const runs = [run(1), { ...run(2), ...applying }, { ...run(3, "queued"), ...applying }];
		for (const width of [42, 100]) {
			const lines = formatSubagentWidgetLines(runs, plainTheme, width, 10_000);
			assert.match(lines[0]!, /1 running/u);
			assert.match(lines[0]!, /2 applying/u);
			assert.doesNotMatch(lines[0]!, /starting/u);
			for (const id of [2, 3]) assert.match(lines.join("\n"), new RegExp("#" + id + " worker.*applying", "u"));
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
		}
	});

	it("keeps failure and interruption visible while a worktree is being finalized", () => {
		const applying = { isolation: "worktree", integrationStatus: "finalizing" } as const;
		const runs = [{ ...run(1, "interrupting"), ...applying }, { ...run(2, "failed"), ...applying }];
		for (const width of [42, 100]) {
			const lines = formatSubagentWidgetLines(runs, plainTheme, width, 10_000);
			assert.match(lines[0]!, /1 failed.*1 stopping/u);
			assert.match(lines[1]!, /#2 worker.*failed/u);
			assert.match(lines.join("\n"), /#1 worker.*stopping/u);
		}
		const queuedRun = { ...run(4, "queued"), activity: "waiting for a free slot (5 running)" };
		const queuedLines = formatSubagentWidgetLines([queuedRun], plainTheme, 80, 10_000);
		assert.match(queuedLines[0]!, /1 queued/u);
		assert.match(queuedLines[1]!, /queued/u);
		const retainedRun = { ...run(5, "failed"), isolation: "worktree" as const, integrationStatus: "retained" as const };
		const retainedLines = formatSubagentWidgetLines([retainedRun], plainTheme, 100, 10_000);
		assert.match(retainedLines.join("\n"), /apply failed/u);
		const fiveFailed = Array.from({ length: 5 }, (_, i) => run(i + 1, "failed"));
		assert.match(formatSubagentWidgetLines(fiveFailed, plainTheme, 100, 10_000).at(-1)!, /\+1 task$/u);
	});

	it("fits ANSI-styled CJK identities and causes at every width without dropping the line bound", () => {
		const failedRun: RunView = {
			...run(15, "failed"),
			task: "\x1b[31m认证迁移 · auth-fix\x1b[0m",
			activity: "\x1b[31m类型检查失败：缺少必需的 export\x1b[0m",
		};
		const runs = [...Array.from({ length: 14 }, (_, i) => run(i + 1)), failedRun];
		const ansiTheme = { fg: (_color: string, value: string) => "\x1b[38;2;220;220;220m" + value + "\x1b[39m",
			bold: (value: string) => "\x1b[1m" + value + "\x1b[22m" } as unknown as Theme;
		for (const width of [0, 1, 2, 20, 40, 80, 120]) {
			const lines = formatSubagentWidgetLines(runs, ansiTheme, width);
			assert.ok(lines.length <= 10);
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
		}
	});
});

describe("widget clocks", () => {
	it("ticks only changing clocks and cleans up its timer and subscription", (t) => {
		monitor.clear();
		t.mock.timers.enable({ apis: ["setInterval"] });
		let renders = 0;
		let widget: Component & { dispose(): void };
		const context = { mode: "tui", ui: { setWidget(_id: string, factory: (tui: TUI, theme: Theme) => typeof widget) {
			widget = factory({ requestRender() { renders++; } } as TUI, plainTheme);
		} } } as unknown as ExtensionContext;
		installActiveRunsWidget(context);
		t.after(() => { widget.dispose(); monitor.clear(); });
		const id = monitor.addRun("worker", "Start worker");
		let before = renders;
		t.mock.timers.tick(2000);
		assert.equal(renders, before, "queued workers do not tick");
		monitor.setStatus(id, "running");
		before = renders;
		t.mock.timers.tick(1000);
		assert.equal(renders, before + 1);
		monitor.setStatus(id, "failed");
		before = renders;
		t.mock.timers.tick(2000);
		assert.equal(renders, before);
		monitor.setStatus(id, "running");
		widget!.dispose();
		before = renders;
		monitor.setActivity(id, "thinking");
		t.mock.timers.tick(2000);
		assert.equal(renders, before, "disposing removes both the clock and monitor subscription");
	});
});

describe("MonitorStore activity notifications", () => {
	it("notifies once for a run of identical streamed activity deltas", () => {
		const store = new MonitorStore();
		const id = store.addRun("researcher", "Map src/index.ts");
		let notifications = 0;
		store.subscribe(() => notifications++);
		for (let index = 0; index < 50; index++) store.setActivity(id, "thinking");
		assert.equal(notifications, 1);
		store.setActivity(id, "responding");
		store.setActivity(id, "thinking");
		assert.equal(notifications, 3);
		assert.deepEqual(store.findRun(id)?.recentActivity, ["thinking", "responding", "thinking"]);
	});
});
describe("widget titles for concurrent runs", () => {
	it("gives every concurrent run its own title", () => {
		const store = new MonitorStore();
		const tasks = [
			"检查 pi-subagents 里的面板渲染逻辑，定位标题重复问题",
			"检查 pi-subagents 里的任务调度逻辑，定位并发锁死问题",
			"Read-only audit of src/presentation/panel-ui.ts: check keyboard navigation.",
			"Read-only audit of src/presentation/panel-ui.ts: check ANSI width clipping.",
		];
		for (const task of tasks) {
			const id = store.addRun("worker", task);
			store.setStatus(id, "running");
		}
		const labels = store.getRuns().map((run) => run.label!);
		assert.equal(new Set(labels.map((label) => label.toLowerCase())).size, tasks.length, labels.join(" | "));
		const lines = formatSubagentWidgetLines(store.getRuns(), plainTheme, 120, 10_000).join("\n");
		for (const label of labels) assert.ok(lines.includes(label), label);
	});

	it("keeps a Swarm member label and marks the row as swarm", () => {
		const store = new MonitorStore();
		const id = store.addRun("worker", "Implement parser changes", undefined, undefined, "shared", { label: "@parser" });
		store.setStatus(id, "running");
		const row = formatSubagentWidgetLines(store.getRuns(), plainTheme, 120, 10_000)[1];
		assert.match(row!, /#1 swarm · @parser/u);
	});
});

describe("Swarm widget lifecycle and shared telemetry", () => {
	it("clears the widget to [] and stops the tick timer when Swarm ends and runs clear", (t) => {
		monitor.clear();
		t.mock.timers.enable({ apis: ["setInterval"] });
		let renders = 0;
		let snapshot: SwarmWidgetSnapshot = { active: true, title: "Auth refactor", head: 3, members: [{ state: "working" }, { state: "waiting" }] };
		const listeners = new Set<() => void>();
		setSwarmWidgetSource({
			getSnapshot: () => snapshot,
			subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
		});
		let widget!: Component & { dispose(): void };
		const context = { mode: "tui", ui: { setWidget(_id: string, factory: (tui: TUI, theme: Theme) => typeof widget) {
			widget = factory({ requestRender() { renders++; } } as TUI, plainTheme);
		} } } as unknown as ExtensionContext;
		installActiveRunsWidget(context);
		t.after(() => { widget.dispose(); setSwarmWidgetSource(undefined); monitor.clear(); });

		const id = monitor.addRun("worker", "Auth slice", undefined, undefined, "worktree", { label: "@auth" });
		monitor.setStatus(id, "running");
		const activeLines = widget.render(100);
		assert.match(activeLines[0]!, /^Swarm · Auth refactor · 1 working · 1 waiting · #3 posts · Alt\+S board$/u);
		assert.match(activeLines[1]!, new RegExp(`#${id} swarm · @auth`, "u"));

		// End Swarm + remove runs: widget must immediately render [] and stop ticking.
		monitor.removeRun(id);
		snapshot = { active: false, title: "", head: 0, members: [] };
		for (const cb of [...listeners]) cb();
		assert.deepEqual(widget.render(100), []);
		const before = renders;
		t.mock.timers.tick(3_000);
		assert.equal(renders, before, "1s tick timer stops immediately once widget is empty");
	});

	it("formats panel-style right telemetry and Swarm summary across narrow widths", () => {
		const coloredTheme = { fg: (c: string, s: string) => `<${c}:${s}>`, bold: (s: string) => `*${s}*` } as unknown as Theme;
		const wide = formatRightTelemetry({ model: "openai/gpt-5.4", thinking: "high", state: "running", elapsed: "4s" }, { width: 100, minWideWidth: 52, maxRight: 48, narrowFallback: "tail", theme: coloredTheme, stateColor: "accent" });
		assert.match(wide, /<dim:openai\/gpt-5\.4 · think:high><dim: · ><accent:running><dim: · ><dim:4s>/u);
		const narrow = formatRightTelemetry({ model: "openai/gpt-5.4", thinking: "high", state: "failed", elapsed: "4s" }, { width: 20, minWideWidth: 52, narrowFallback: "tail", theme: coloredTheme, stateColor: "error" });
		assert.equal(narrow, "<dim:4s>");
		assert.equal(formatSwarmWidgetSummary({ active: true, title: "Swarm", head: 1, members: [{ state: "failed" }] }, plainTheme, 0), "");
		const tight = formatSwarmWidgetSummary({ active: true, title: "Long feature", done: true, head: 1, members: [{ state: "failed" }] }, plainTheme, 32);
		assert.ok(visibleWidth(tight) <= 32);
	});
});

describe("installIdleEscapeHook", () => {
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: { selectedPrefix: (s: string) => s, selectedText: (s: string) => s, description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s },
	} as unknown as EditorTheme;
	const appKeys = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "escape", description: "Cancel" } }) as unknown as Parameters<EditorFactory>[2];
	const fakeTui = { requestRender() {} } as unknown as TUI;

	function setupHook(opts: { idle?: boolean; existingFactory?: EditorFactory; onIdleInterrupt: (ed: EditorComponent) => boolean }) {
		let factory: EditorFactory | undefined = opts.existingFactory;
		let idle = opts.idle ?? true;
		const ctx: IdleEscapeContext = {
			mode: "tui",
			isIdle: () => idle,
			ui: {
				getEditorComponent: () => factory,
				setEditorComponent: (next) => { factory = next; },
			},
		};
		installIdleEscapeHook(ctx, opts.onIdleInterrupt);
		assert.ok(factory, "installs an editor factory");
		const editor = factory(fakeTui, editorTheme, appKeys) as CustomEditor & { onEscape?: () => void };
		let origEscapeCalls = 0;
		// Mirror InteractiveMode.setEditorComponent wiring on CustomEditor-like editors.
		if ("actionHandlers" in editor && editor.actionHandlers instanceof Map && !editor.onEscape) {
			editor.onEscape = () => { origEscapeCalls++; };
		}
		return { ctx, editor, setIdle: (v: boolean) => { idle = v; }, get origEscapeCalls() { return origEscapeCalls; } };
	}

	it("1. idle + active Swarm consumes Esc without invoking origEscape (no /tree)", () => {
		let swarmActive = true, interrupted = 0;
		const h = setupHook({ onIdleInterrupt: () => { if (!swarmActive) return false; swarmActive = false; interrupted++; return true; } });
		h.editor.handleInput("\x1b");
		assert.equal(interrupted, 1);
		assert.equal(swarmActive, false);
		assert.equal(h.origEscapeCalls, 0, "Esc consumed; does not trigger double-Esc /tree");
	});

	it("2. idle + live plain subagent consumes Esc without invoking origEscape", () => {
		let plainLive = true, interrupted = 0;
		const h = setupHook({ onIdleInterrupt: () => { if (!plainLive) return false; plainLive = false; interrupted++; return true; } });
		h.editor.handleInput("\x1b");
		assert.equal(interrupted, 1);
		assert.equal(plainLive, false);
		assert.equal(h.origEscapeCalls, 0);
	});

	it("3. idle + isShowingAutocomplete() cancels autocomplete and leaves Swarm untouched", () => {
		let interrupted = 0, superInputs: string[] = [];
		class AutoEditor extends CustomEditor {
			override isShowingAutocomplete() { return true; }
		}
		const h = setupHook({
			existingFactory: (tui, theme, kb) => {
				const ed = new AutoEditor(tui, theme, kb);
				const base = ed.handleInput.bind(ed);
				ed.handleInput = (data: string) => { superInputs.push(data); base(data); };
				return ed;
			},
			onIdleInterrupt: () => { interrupted++; return true; },
		});
		h.editor.handleInput("\x1b");
		assert.equal(interrupted, 0, "autocomplete Esc must not interrupt Swarm");
		assert.equal(h.origEscapeCalls, 0);
		assert.deepEqual(superInputs, ["\x1b"]);
	});

	it("4. idle + !cmd bash mode text delegates to origEscape and leaves Swarm untouched", () => {
		let interrupted = 0;
		const h = setupHook({ onIdleInterrupt: () => { interrupted++; return true; } });
		h.editor.setText("  !git status");
		h.editor.handleInput("\x1b");
		assert.equal(interrupted, 0);
		assert.equal(h.origEscapeCalls, 1, "bash mode Esc delegates to origEscape");
	});

	it("5. streaming (!ctx.isIdle()) delegates to origEscape so Pi's abort runs", () => {
		let interrupted = 0;
		const h = setupHook({ idle: false, onIdleInterrupt: () => { interrupted++; return true; } });
		h.editor.handleInput("\x1b");
		assert.equal(interrupted, 0);
		assert.equal(h.origEscapeCalls, 1);
	});

	it("6. idle + nothing active delegates to origEscape (preserves double-Esc /tree)", () => {
		let checked = 0;
		const h = setupHook({ onIdleInterrupt: () => { checked++; return false; } });
		h.editor.handleInput("\x1b");
		assert.equal(checked, 1);
		assert.equal(h.origEscapeCalls, 1);
	});

	it("7. chains pre-existing custom editors (CustomEditor subclass and non-CustomEditor fallback) and is idempotent per ui", () => {
		// 7a: Pre-existing CustomEditor with its own onEscape
		let customEscapeCalls = 0, shouldInterrupt = true;
		const existingCustom: EditorFactory = (tui, theme, kb) => {
			const ed = new CustomEditor(tui, theme, kb);
			ed.onEscape = () => { customEscapeCalls++; };
			return ed;
		};
		const h1 = setupHook({ existingFactory: existingCustom, onIdleInterrupt: () => shouldInterrupt });
		// Re-installing on same ui must be a no-op (WeakSet guard).
		installIdleEscapeHook(h1.ctx, () => { throw new Error("must not install twice"); });
		h1.editor.handleInput("\x1b");
		assert.equal(customEscapeCalls, 0);
		shouldInterrupt = false;
		h1.editor.handleInput("\x1b");
		assert.equal(customEscapeCalls, 1, "chains pre-existing CustomEditor onEscape when idle interrupt returns false");

		// 7b: Pre-existing non-CustomEditor (no actionHandlers / no onEscape) uses handleInput fallback
		let fallbackForwarded = 0, nonCustomActive = true;
		const plainFactory: EditorFactory = () => ({
			getText: () => "", setText() {}, insertTextAtCursor() {}, render: () => [], invalidate() {},
			handleInput() { fallbackForwarded++; },
		});
		const h2 = setupHook({ existingFactory: plainFactory, onIdleInterrupt: () => nonCustomActive });
		h2.editor.handleInput("\x1b");
		assert.equal(fallbackForwarded, 0, "fallback intercepts Esc when active");
		nonCustomActive = false;
		h2.editor.handleInput("\x1b");
		assert.equal(fallbackForwarded, 1, "fallback forwards Esc when idle interrupt returns false");
	});
});
