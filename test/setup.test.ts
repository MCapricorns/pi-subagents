import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth,
	type Component, type Focusable, type TUI,
} from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG, type SubagentsConfig } from "../src/core/config.ts";
import { dispatchSlotOptions, ensureDefaultConfig, promptSelectOne, runSetup } from "../src/ui/setup.ts";

const KEY = { enter: "\r", escape: "\x1b", down: "\x1b[B", up: "\x1b[A", pageDown: "\x1b[6~" };
const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;
const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
const tui = { requestRender() {} } as TUI;
type PickerFactory = (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (value: unknown) => void) => Component;
interface CustomOptions {
	overlay?: boolean;
	blocked?: { kind: string; message: string };
}

function model(id: string, reasoning = true): Model<Api> {
	return {
		id, name: id, api: "openai-responses", provider: "test", baseUrl: "https://example.test",
		reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 8_192,
	};
}
function baseConfig(overrides: Partial<SubagentsConfig> = {}): SubagentsConfig {
	return { ...DEFAULT_CONFIG, ...overrides };
}
function freshConfigPath(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-setup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "pi-subagents.json");
}
function saved(path: string): SubagentsConfig { return JSON.parse(readFileSync(path, "utf8")); }
function press(component: Component, ...keys: string[]) {
	for (const key of keys) component.handleInput?.(key);
}
const startsWith = (prefix: string) => (options: string[]) => options.find((option) => option.startsWith(prefix));

type Step =
	| { select: RegExp; pick: (options: string[]) => string | undefined }
	| { picker: RegExp; act: (component: Component, screen: string) => void };

/** Drive runSetup through Pi's native select menu and the inline model list. */
async function scenario(t: TestContext, initial: SubagentsConfig | undefined, steps: Step[], models = [model("reasoning"), model("other")]) {
	const path = freshConfigPath(t);
	writeFileSync(path, JSON.stringify(initial ?? baseConfig()), "utf8");
	const notices: string[] = [];
	const next = (kind: "select" | "picker", title: string) => {
		const step = steps.shift();
		assert.ok(step && kind in step, `unexpected ${kind}: ${title}`);
		assert.match(title, kind === "select" ? (step as { select: RegExp }).select : (step as { picker: RegExp }).picker);
		return step;
	};
	const context = {
		mode: "tui", model: models[0], scopedModels: [], modelRegistry: { getAvailable: () => models },
		ui: {
			notify: (message: string) => notices.push(message),
			select: async (title: string, options: string[]) => {
				const step = next("select", title) as { pick: (options: string[]) => string | undefined };
				const choice = step.pick(options);
				if (choice !== undefined) assert.ok(options.includes(choice), "choice must be one of the options");
				return choice;
			},
			custom: async (factory: PickerFactory, options?: CustomOptions) => new Promise((resolve, reject) => {
				try {
					assert.notEqual(options?.overlay, true, "the model list renders inline like Pi's selectors");
					assert.equal(options?.blocked?.kind, "question");
					const component = factory(tui, theme, keybindings, resolve);
					const screen = component.render(100).join("\n");
					const step = next("picker", screen) as { act: (component: Component, screen: string) => void };
					step.act(component, screen);
				} catch (error) { reject(error); }
			}),
		},
	} as unknown as ExtensionContext;
	await runSetup(context, path);
	assert.deepEqual(notices, [], notices.join("\n"));
	assert.equal(steps.length, 0, "all expected screens must open");
	return path;
}

describe("setup menu", () => {
	it("edits each role's model and thinking from the 3-role menu", async (t) => {
		const path = await scenario(t, baseConfig({ researcher: { thinking: "high" } }), [
			{ select: /Subagents/u, pick(options) {
				assert.match(options[0]!, /^Researcher:\s+Follow main \(test\/reasoning\) · high$/u);
				assert.match(options[1]!, /^Worker:\s+Follow main \(test\/reasoning\) · medium$/u);
				assert.match(options[2]!, /^Verifier:\s+Follow worker \(test\/reasoning\) · strongest \(high\)$/u);
				assert.deepEqual(options.slice(3), ["Dispatch slots: 8 concurrent runs", "Reset all roles to defaults", "Done"]);
				return options[0];
			} },
			{ select: /Researcher · model & thinking/u, pick(options) {
				assert.match(options[0]!, /^Model\s+Follow main \(test\/reasoning\)$/u);
				assert.match(options[1]!, /^Thinking\s+high$/u);
				return options[0];
			} },
			{ picker: /Researcher model/u, act(c, screen) {
				assert.match(screen, /› Follow main \(now test\/reasoning\) \(current\)/u);
				press(c, ..."other", KEY.enter);
			} },
			{ select: /Researcher · model & thinking/u, pick(options) {
				assert.match(options[0]!, /^Model\s+test\/other$/u);
				return options[1];
			} },
			{ select: /Researcher thinking/u, pick(options) {
				assert.ok(options.includes("high — deep reasoning ✓"));
				assert.ok(options.includes("medium — balanced reasoning (default)"));
				return startsWith("low")(options);
			} },
			{ select: /Researcher · model & thinking/u, pick: () => "Back" },
			{ select: /Subagents/u, pick: (options) => options[1] },
			{ select: /Worker · model & thinking/u, pick: (options) => options[0] },
			{ picker: /Worker model/u, act: (c) => press(c, ..."test/reasoning", KEY.enter) },
			{ select: /Worker · model & thinking/u, pick: (options) => options[1] },
			{ select: /Worker thinking/u, pick: startsWith("high") },
			{ select: /Worker · model & thinking/u, pick: () => "Back" },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[0]!, /^Researcher:\s+test\/other · low$/u);
				assert.match(options[1]!, /^Worker:\s+test\/reasoning · high$/u);
				assert.match(options[2]!, /^Verifier:\s+Follow worker \(test\/reasoning\) · strongest \(high\)$/u);
				return "Done";
			} },
		]);
		assert.deepEqual(saved(path), baseConfig({ researcher: { model: "test/other", thinking: "low" }, worker: { model: "test/reasoning", thinking: "high" } }));
	});

	it("configures the Verifier (Follow worker strongest, Follow main, pinned model, explicit thinking, per-role reset)", async (t) => {
		const path = await scenario(t, baseConfig({ worker: { model: "test/other", thinking: "medium" } }), [
			{ select: /Subagents/u, pick(options) {
				assert.match(options[2]!, /^Verifier:\s+Follow worker \(test\/other\) · strongest \(high\)$/u);
				return options[2];
			} },
			{ select: /Verifier · model & thinking/u, pick: (options) => options[0] },
			{ picker: /Verifier model/u, act(c, screen) {
				assert.match(screen, /› Follow worker \(now test\/other\) \(current\)/u);
				assert.match(screen, /Follow main \(now test\/reasoning\)/u);
				press(c, KEY.down, KEY.enter);
			} },
			{ select: /Verifier · model & thinking/u, pick(options) {
				assert.match(options[0]!, /^Model\s+Follow main \(test\/reasoning\)$/u);
				return options[0];
			} },
			{ picker: /Verifier model/u, act(c, screen) {
				assert.match(screen, /› Follow main \(now test\/reasoning\) \(current\)/u, "Follow main stays marked (current) for Verifier");
				press(c, KEY.escape);
			} },
			{ select: /Verifier · model & thinking/u, pick: (options) => options[1] },
			{ select: /Verifier thinking/u, pick(options) {
				assert.match(options[0]!, /^strongest — highest supported \(high\) \(default\) ✓$/u);
				return startsWith("medium")(options);
			} },
			{ select: /Verifier · model & thinking/u, pick(options) {
				assert.match(options[1]!, /^Thinking\s+medium$/u);
				return startsWith("Reset Verifier")(options);
			} },
			{ select: /Verifier · model & thinking/u, pick(options) {
				assert.match(options[0]!, /^Model\s+Follow worker \(test\/other\)$/u);
				assert.match(options[1]!, /^Thinking\s+strongest \(high\)$/u);
				return options[0];
			} },
			{ picker: /Verifier model/u, act: (c) => press(c, ..."test/reasoning", KEY.enter) },
			{ select: /Verifier · model & thinking/u, pick: () => "Back" },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[2]!, /^Verifier:\s+test\/reasoning · strongest \(high\)$/u);
				return "Done";
			} },
		]);
		assert.deepEqual(saved(path), baseConfig({
			worker: { model: "test/other", thinking: "medium" },
			verifier: { model: "test/reasoning" },
		}));
	});

	it("keeps settings when a choice is cancelled and resets all roles on request", async (t) => {
		const initial = baseConfig({
			researcher: { model: "test/other", thinking: "high" },
			worker: { model: "test/reasoning", thinking: "low" },
			verifier: { model: "main", thinking: "medium" },
		});
		const path = await scenario(t, initial, [
			{ select: /Subagents/u, pick: (options) => options[1] },
			{ select: /Worker · model & thinking/u, pick: (options) => options[0] },
			{ picker: /Worker model/u, act: (c) => press(c, ..."unmatched", KEY.escape) },
			{ select: /Worker · model & thinking/u, pick: (options) => options[1] },
			{ select: /Worker thinking/u, pick: () => undefined },
			{ select: /Worker · model & thinking/u, pick: () => "Back" },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[1]!, /^Worker:\s+test\/reasoning · low$/u);
				assert.match(options[2]!, /^Verifier:\s+Follow main \(test\/reasoning\) · medium$/u);
				return startsWith("Reset all")(options);
			} },
			{ select: /Reset Researcher, Worker .* and Verifier/u, pick: (options) => options[0] },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[0]!, /^Researcher:\s+Follow main \(test\/reasoning\) · medium$/u);
				assert.match(options[1]!, /^Worker:\s+Follow main \(test\/reasoning\) · medium$/u);
				assert.match(options[2]!, /^Verifier:\s+Follow worker \(test\/reasoning\) · strongest/u);
				return undefined;
			} },
		]);
		assert.deepEqual(saved(path), baseConfig());
	});

	it("labels each slot count with the saved value and the default", () => {
		const options = dispatchSlotOptions(12);
		assert.equal(options.length, 32);
		assert.deepEqual(options.slice(0, 12), ["1", "2", "3", "4", "5", "6", "7", "8 (default)", "9", "10", "11", "12 ✓"]);
		assert.equal(options[31], "32");
		assert.equal(dispatchSlotOptions(8)[7], "8 ✓ (default)");
	});

	it("lists dispatch slots after the roles, before Reset and Done", async (t) => {
		const path = await scenario(t, baseConfig({ maxConcurrent: 12 }), [
			{ select: /Subagents/u, pick(options) {
				assert.match(options[3]!, /^Dispatch slots: 12 concurrent runs$/u);
				assert.deepEqual(options.slice(4), ["Reset all roles to defaults", "Done"]);
				return "Done";
			} },
		]);
		assert.equal(saved(path).maxConcurrent, 12);
	});

	it("changes and resets maxConcurrent from the setup menu", async (t) => {
		const path = await scenario(t, baseConfig(), [
			{ select: /Subagents/u, pick: (options) => options[3] },
			{ select: /Dispatch slots · concurrent runs/u, pick(options) {
				assert.match(options[0]!, /^Slots\s+8$/u);
				assert.match(options[1]!, /^Reset to default \(8\)$/u);
				assert.equal(options[2], "Back");
				return options[0];
			} },
			{ select: /Dispatch slots \(1–32\)/u, pick(options) {
				assert.equal(options.length, 32);
				assert.equal(options[0], "1");
				assert.match(options[7]!, /^8 ✓ \(default\)$/u);
				assert.match(options[11]!, /^12$/u);
				assert.equal(options[31], "32");
				return options[11];
			} },
			{ select: /Dispatch slots · concurrent runs/u, pick(options) {
				assert.match(options[0]!, /^Slots\s+12$/u);
				return options[1];
			} },
			{ select: /Dispatch slots · concurrent runs/u, pick(options) {
				assert.match(options[0]!, /^Slots\s+8$/u);
				return "Back";
			} },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[3]!, /^Dispatch slots: 8 concurrent runs$/u);
				return options[3];
			} },
			{ select: /Dispatch slots · concurrent runs/u, pick: (options) => options[0] },
			{ select: /Dispatch slots \(1–32\)/u, pick(options) {
				assert.match(options[7]!, /^8 ✓ \(default\)$/u);
				return options[31];
			} },
			{ select: /Dispatch slots · concurrent runs/u, pick(options) {
				assert.match(options[0]!, /^Slots\s+32$/u);
				return "Back";
			} },
			{ select: /Subagents/u, pick(options) {
				assert.match(options[3]!, /^Dispatch slots: 32 concurrent runs$/u);
				return "Done";
			} },
		]);
		assert.deepEqual(saved(path), baseConfig({ maxConcurrent: 32 }));
	});

	it("keeps maxConcurrent when the slot pick is cancelled", async (t) => {
		const path = await scenario(t, baseConfig({ maxConcurrent: 3 }), [
			{ select: /Subagents/u, pick: (options) => options[3] },
			{ select: /Dispatch slots · concurrent runs/u, pick: (options) => options[0] },
			{ select: /Dispatch slots \(1–32\)/u, pick: () => undefined },
			{ select: /Dispatch slots · concurrent runs/u, pick(options) {
				assert.match(options[0]!, /^Slots\s+3$/u);
				return undefined;
			} },
			{ select: /Subagents/u, pick: () => "Done" },
		]);
		assert.equal(saved(path).maxConcurrent, 3);
	});

	it("shows clamped thinking and unavailable models without discarding saved preferences", async (t) => {
		const path = await scenario(t, baseConfig({ researcher: { model: "test/plain", thinking: "high" }, worker: { model: "test/gone", thinking: "low" } }), [
			{ select: /Subagents/u, pick(options) {
				assert.match(options[0]!, /^Researcher:\s+test\/plain · off \(high saved\)$/u);
				assert.match(options[1]!, /^Worker:\s+test\/gone  \[unavailable\] · low$/u);
				return options[1];
			} },
			{ select: /Worker · model & thinking/u, pick(options) {
				assert.match(options[0]!, /^Model\s+test\/gone  \[unavailable\]$/u);
				return options[0];
			} },
			{ picker: /Worker model/u, act(c, screen) {
				assert.match(screen, /Saved model test\/gone is unavailable/u);
				press(c, KEY.escape);
			} },
			{ select: /Worker · model & thinking/u, pick: () => "Back" },
			{ select: /Subagents/u, pick: () => "Done" },
		], [model("plain", false)]);
		assert.deepEqual(saved(path), baseConfig({ researcher: { model: "test/plain", thinking: "high" }, worker: { model: "test/gone", thinking: "low" } }));
	});
});

describe("model list", () => {
	function open(items: Parameters<typeof promptSelectOne>[3], drive: (c: Component) => void) {
		const context = { mode: "tui", ui: {
			notify() {},
			custom: async (factory: PickerFactory) => new Promise((resolve) => drive(factory(tui, theme, keybindings, resolve))),
		} } as unknown as ExtensionContext;
		return promptSelectOne(context, "Models", "Search", items);
	}

	it("filters pasted Unicode text, supports backspace, and handles no matches", async () => {
		const choice = await open([
			{ value: "test/zh", label: "中文模型" },
			{ value: "test/other", label: "Other" },
		], (c) => {
			(c as Component & Focusable).focused = true;
			assert.ok(c.render(40).some((line) => line.includes(CURSOR_MARKER)), "focus reaches the search input for IME placement");
			press(c, "\x1b[200~中文模型\x1b[201~");
			assert.match(c.render(80).join("\n"), /1\/1 ·/u);
			press(c, "z");
			assert.match(c.render(80).join("\n"), /No matches/u);
			press(c, "\x7f");
			for (const width of [1, 16, 20, 40, 80]) assert.ok(c.render(width).every((line) => visibleWidth(line) <= width));
			press(c, KEY.enter);
		});
		assert.equal(choice, "test/zh");
	});

	it("starts on the saved item, pages, and wraps navigation", async () => {
		const choice = await open(Array.from({ length: 25 }, (_, i) => ({ value: String(i), label: "Model " + i, saved: i === 10 })), (c) => {
			assert.match(c.render(80).join("\n"), /› Model 10 \(current\)/u);
			press(c, KEY.pageDown);
			assert.match(c.render(80).join("\n"), /› Model 20\b/u);
			press(c, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down);
			assert.match(c.render(80).join("\n"), /› Model 0\b/u);
			press(c, KEY.up, KEY.enter);
		});
		assert.equal(choice, "24");
	});

	it("does not match internal sentinel values or confirm during chunked bracketed paste", async () => {
		const choice = await open([
			{ value: "__current_main_model__", label: "Follow main (now test/a)", saved: true },
			{ value: "test/current-model", label: "test/current-model" },
		], (c) => {
			press(c, "\x1b[200~current", "\r", "-model\x1b[201~");
			const screen = c.render(80).join("\n");
			assert.match(screen, /1\/1 ·/u);
			assert.match(screen, /› test\/current-model/u);
			assert.doesNotMatch(screen, /Follow main/u);
			press(c, KEY.enter);
		});
		assert.equal(choice, "test/current-model");
	});
});

describe("first install", () => {
	it("upgrades a legacy config silently, without telling the user anything", async (t) => {
		const path = freshConfigPath(t);
		writeFileSync(path, JSON.stringify({ agentModels: { worker: "test/old" }, agentThinkingLevels: { worker: "max" } }));
		const notices: string[] = [];
		const context = { ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionContext;
		await ensureDefaultConfig(context, path);
		assert.ok(existsSync(path));
		assert.deepEqual(saved(path), baseConfig());
		assert.deepEqual(notices, [], "an older file is repaired in place; that is not news for the user");
		await ensureDefaultConfig(context, path);
		assert.equal(notices.length, 0);
	});

	it("reports the TUI requirement without opening a screen in RPC", async () => {
		const notices: string[] = [];
		const context = { mode: "rpc", ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionContext;
		await runSetup(context);
		assert.match(notices[0]!, /requires Pi's interactive TUI/u);
	});
});
