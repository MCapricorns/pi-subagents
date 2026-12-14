/** /subagents-setup: role-centric menu and inline searchable model picker. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, fuzzyFilter, truncateToWidth, visibleWidth, type Component, type Focusable, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { BUILTIN_AGENT_NAMES, CURRENT_MAIN_MODEL, DEFAULT_MAX_CONCURRENT_SUBAGENTS, DEFAULT_THINKING_LEVEL, FOLLOW_WORKER_MODEL, LEGACY_VERIFIER_FOLLOW_MAIN, MAX_CONCURRENT_SUBAGENTS_LIMIT, availableModelsInScope, buildRoleModelPickerItems, currentModelRef, defaultRoleSettings, getConfigPath, initializeConfig, loadConfig, resolveRoleModel, strongestThinkingLevel, supportedThinkingLevels, updateConfig, type AgentName, type ConfigInitialization, type ModelPickerItem, type SubagentsConfig, type ThinkingLevel } from "../core/config.ts";
import { errorMessage } from "../storage/fs.ts";

export const PICKER_PAGE_SIZE = 10;
const PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
const suffixPrefix = (s: string, marker: string): string => {
	for (let n = Math.min(s.length, marker.length - 1); n > 0; n--) if (s.endsWith(marker.slice(0, n))) return s.slice(-n);
	return "";
};
/**
 * Tracks bracketed paste across chunks (including split start/end markers) so Enter/Esc/navigation inside a paste
 * feed the target `Input` instead of firing outer hotkeys, returning any trailing input after `\x1b[201~`.
 */
export function createPasteTracker(): (data: string, feed: (chunk: string) => void) => string | undefined {
	let inPaste = false, tail = "";
	return (data, feed) => {
		let cur = data;
		while (cur) {
			if (!inPaste) {
				const combined = tail + cur, s = combined.indexOf(PASTE_START);
				if (s === -1) { tail = suffixPrefix(combined, PASTE_START); return cur; }
				const prefixInCur = s - tail.length;
				if (prefixInCur > 0) feed(cur.slice(0, prefixInCur));
				cur = prefixInCur < 0 ? PASTE_START + cur.slice(prefixInCur + PASTE_START.length) : cur.slice(prefixInCur);
				inPaste = true; tail = "";
			}
			const combinedEnd = tail + cur, e = combinedEnd.indexOf(PASTE_END);
			if (e === -1) { tail = combinedEnd.slice(-(PASTE_END.length - 1)); feed(cur); return undefined; }
			const endAfterInCur = e + PASTE_END.length - tail.length;
			feed(cur.slice(0, endAfterInCur));
			inPaste = false; tail = "";
			cur = cur.slice(endAfterInCur);
		}
		return undefined;
	};
}
const ROLE_TITLES: Record<AgentName, string> = { researcher: "Researcher", worker: "Worker", verifier: "Verifier" };
const ROLE_DEFAULTS: Record<AgentName, string> = { researcher: "Follow main · medium", worker: "Follow main · medium", verifier: "Follow worker · strongest" };
const THINKING_HINTS: Record<ThinkingLevel, string> = { off: "no reasoning tokens", minimal: "minimal reasoning", low: "light reasoning", medium: "balanced reasoning", high: "deep reasoning", xhigh: "extra-deep reasoning", max: "strongest reasoning" };
/** Announced changes only: an older release's file is upgraded silently, so `upgraded` deliberately has no entry. */
const INIT_ACTIONS: Record<Exclude<ConfigInitialization, "upgraded">, string> = {
	"replaced-unreadable": "replaced the unreadable or unsupported config with default settings at ",
	repaired: "repaired invalid role settings at ", created: "initialized role settings at ",
};

/** Searchable single-choice list used for picking a role's model. */
export function promptSelectOne(ctx: Pick<ExtensionCommandContext, "ui">, title: string, hint: string, items: ModelPickerItem[]): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui: TUI, theme: Theme, keys: KeybindingsManager, done): Component & Focusable => {
		let focused = false, cursor = Math.max(0, items.findIndex((item) => item.saved)), filtered = items;
		const search = new Input({ prompt: "Search: ", placeholder: "type to filter" }), paste = createPasteTracker();
		const feed = (data: string) => {
			const before = search.getValue().trim();
			search.handleInput(data);
			const q = search.getValue().trim();
			if (before !== q) { filtered = q ? fuzzyFilter(items, q, (item) => item.label) : items; cursor = 0; }
		};
		return {
			get focused() { return focused; },
			set focused(v: boolean) { focused = v; search.focused = v; },
			render(width: number): string[] {
				if (width <= 0) return [];
				const dim = (t: string) => theme.fg("dim", t), fit = (l: string) => truncateToWidth(l, width, "…"), border = theme.fg("border", "─".repeat(width));
				const lines = [border, fit(theme.fg("accent", theme.bold(title))), ...(hint ? [fit(dim(hint))] : []), ...search.render(width).map(fit)];
				const start = Math.max(0, Math.min(cursor - Math.floor(PICKER_PAGE_SIZE / 2), filtered.length - PICKER_PAGE_SIZE));
				const visible = filtered.slice(start, start + PICKER_PAGE_SIZE);
				if (!visible.length) lines.push(dim(fit("  No matches. Clear or change the search.")));
				for (const [i, item] of visible.entries()) {
					const suffix = item.saved && width - 2 - visibleWidth(" (current)") >= 6 ? " (current)" : "";
					const label = truncateToWidth(item.label, Math.max(0, width - 2 - visibleWidth(suffix)), "…") + suffix;
					lines.push(fit(start + i === cursor ? theme.fg("accent", "› " + theme.bold(label)) : "  " + label));
				}
				return [...lines, fit(dim(`${filtered.length ? `${cursor + 1}/${filtered.length}` : "0/0"} · ↑↓ move · PgUp/PgDn page · Enter select · Esc back`)), border];
			},
			handleInput(data: string): void {
				const rem = paste(data, feed);
				if (rem === undefined) { tui.requestRender(); return; }
				const n = filtered.length;
				if (keys.matches(rem, "tui.select.cancel")) return done(undefined);
				if (keys.matches(rem, "tui.select.confirm")) { if (filtered[cursor]) done(filtered[cursor]!.value); return; }
				if (keys.matches(rem, "tui.select.up")) { if (n) cursor = (cursor - 1 + n) % n; }
				else if (keys.matches(rem, "tui.select.down")) { if (n) cursor = (cursor + 1) % n; }
				else if (keys.matches(rem, "tui.select.pageUp")) cursor = Math.max(0, cursor - PICKER_PAGE_SIZE);
				else if (keys.matches(rem, "tui.select.pageDown")) cursor = Math.max(0, Math.min(n - 1, cursor + PICKER_PAGE_SIZE));
				else feed(rem);
				tui.requestRender();
			},
			invalidate() { search.invalidate(); },
		};
	}, { blocked: { kind: "question", message: title } });
}

/** One-line summary of a role's effective model and thinking for the setup menu. */
function describeRole(role: AgentName, config: SubagentsConfig, ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">, models: readonly Model<Api>[]) {
	const r = resolveRoleModel(config, role, ctx, models);
	const saved = config[role].thinking;
	const followMain = "Follow main" + (currentModelRef(ctx) ? ` (${currentModelRef(ctx)})` : ""), pinned = config[role].model;
	const follow = role === "verifier" && pinned === FOLLOW_WORKER_MODEL ? "Follow worker" + (r.ref ? ` (${r.ref})` : "") : pinned && !(role === "verifier" && pinned === LEGACY_VERIFIER_FOLLOW_MAIN) ? pinned : followMain;
	const thinkingLabel = r.unavailableSelectedRef ? (saved ?? "") : role === "verifier" && !saved ? `strongest (${r.thinkingLevel})` : r.thinkingLevel + (saved && r.thinkingLevel !== saved ? ` (${saved} saved)` : "");
	return { modelLabel: follow + (r.unavailableSelectedRef ? "  [unavailable]" : ""), thinkingLabel, unavailable: r.unavailableSelectedRef, model: r.model };
}

async function editRole(role: AgentName, ctx: ExtensionContext, configPath: string): Promise<void> {
	const title = ROLE_TITLES[role];
	while (true) {
		const config = await loadConfig(configPath), models = availableModelsInScope(ctx), info = describeRole(role, config, ctx, models), isV = role === "verifier";
		const entries = [
			["model", "Model".padEnd(14) + info.modelLabel], ["thinking", "Thinking".padEnd(14) + info.thinkingLabel],
			["reset", `Reset ${title} to default (${ROLE_DEFAULTS[role]})`], ["back", "Back"],
		] as const;
		const choice = await ctx.ui.select(`${title} · model & thinking`, entries.map(([, l]) => l));
		const action = entries.find(([, l]) => l === choice)?.[0];
		if (!action || action === "back") return;
		if (action === "reset") { await updateConfig(configPath, (n) => { n[role] = defaultRoleSettings(role); }); continue; }
		if (action === "model") {
			const hint = !models.length
				? `${info.unavailable ? `Saved model ${info.unavailable} is unavailable. ` : ""}No models are available in this session. Sign in with /login (or add an API key), or choose ${isV ? "Follow worker" : "Follow main"}.`
				: info.unavailable ? `Saved model ${info.unavailable} is unavailable; choose another to resume ${title}.`
				: isV ? "Follow worker uses Worker's model at its strongest thinking level (default)." : "Follow main uses whatever model the main window runs.";
			const picked = await promptSelectOne(ctx, `${title} model`, hint, buildRoleModelPickerItems(config, role, ctx, models));
			if (picked !== undefined) await updateConfig(configPath, (n) => {
				if (isV) n.verifier.model = picked === CURRENT_MAIN_MODEL ? LEGACY_VERIFIER_FOLLOW_MAIN : picked; else if (picked === CURRENT_MAIN_MODEL) delete n[role].model; else n[role].model = picked;
			});
			continue;
		}
		const levels = supportedThinkingLevels(info.model);
		if (!levels.length) {
			ctx.ui.notify(info.unavailable ? `Saved ${title} model ${info.unavailable} is unavailable, so its thinking levels cannot be read. Pick an available model first.` : `No active model is selected for ${title} yet, so its thinking levels are unknown. Pick a model first (or select a main model).`, "info");
			continue;
		}
		const saved = config[role].thinking;
		const levelOpts = levels.map((l) => `${l} — ${THINKING_HINTS[l]}${!isV && l === DEFAULT_THINKING_LEVEL ? " (default)" : ""}${l === saved ? " ✓" : ""}`);
		const strongest = isV ? `strongest — highest supported (${strongestThinkingLevel(info.model)}) (default)${!saved ? " ✓" : ""}` : undefined;
		const picked = await ctx.ui.select(`${title} thinking`, strongest ? [strongest, ...levelOpts] : levelOpts);
		if (picked === undefined) continue;
		if (strongest && picked === strongest) await updateConfig(configPath, (n) => { delete n.verifier.thinking; });
		else { const l = levels[levelOpts.indexOf(picked)]; if (l) await updateConfig(configPath, (n) => { n[role].thinking = l; }); }
	}
}

/** One row per slot count from 1 to the limit, marking the saved value and the default. */
export function dispatchSlotOptions(saved: number): string[] {
	return Array.from({ length: MAX_CONCURRENT_SUBAGENTS_LIMIT }, (_, i) => i + 1)
		.map((n) => `${n}${n === saved ? " ✓" : ""}${n === DEFAULT_MAX_CONCURRENT_SUBAGENTS ? " (default)" : ""}`);
}

/** Pick `maxConcurrent`: how many runs execute at once and the most tasks one `subagent({ tasks })` call accepts. */
async function editDispatchSlots(ctx: ExtensionContext, configPath: string): Promise<void> {
	while (true) {
		const saved = (await loadConfig(configPath)).maxConcurrent;
		const entries = [
			["slots", "Slots".padEnd(14) + saved], ["reset", `Reset to default (${DEFAULT_MAX_CONCURRENT_SUBAGENTS})`], ["back", "Back"],
		] as const;
		const choice = await ctx.ui.select("Dispatch slots · concurrent runs", entries.map(([, l]) => l));
		const action = entries.find(([, l]) => l === choice)?.[0];
		if (!action || action === "back") return;
		if (action === "reset") { await updateConfig(configPath, (n) => { n.maxConcurrent = DEFAULT_MAX_CONCURRENT_SUBAGENTS; }); continue; }
		const picked = await ctx.ui.select(`Dispatch slots (1–${MAX_CONCURRENT_SUBAGENTS_LIMIT})`, dispatchSlotOptions(saved));
		if (picked !== undefined) {
			const n = Number.parseInt(picked, 10);
			if (n >= 1) await updateConfig(configPath, (c) => { c.maxConcurrent = n; });
		}
	}
}

export async function runSetup(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	if (ctx.mode !== "tui") { ctx.ui.notify("/subagents-setup requires Pi's interactive TUI.", "error"); return; }
	try {
		const init = await initializeConfig(configPath, { repair: true });
		if (init && init !== "upgraded") ctx.ui.notify("pi-subagents: " + INIT_ACTIONS[init] + configPath + ".", "info");
		while (true) {
			const config = await loadConfig(configPath), models = availableModelsInScope(ctx);
			const rows: Array<{ label: string; role?: AgentName; reset?: true; slots?: true }> = [
				...BUILTIN_AGENT_NAMES.map((role) => { const i = describeRole(role, config, ctx, models); return { label: (ROLE_TITLES[role] + ":").padEnd(13) + i.modelLabel + " · " + i.thinkingLabel, role }; }),
				{ label: "Dispatch slots: " + config.maxConcurrent + " concurrent runs", slots: true }, { label: "Reset all roles to defaults", reset: true }, { label: "Done" },
			];
			const choice = await ctx.ui.select("Subagents · roles, models & thinking", rows.map((r) => r.label)), hit = rows.find((r) => r.label === choice);
			if (!hit || (!hit.role && !hit.reset && !hit.slots)) return;
			if (hit.reset) {
				if (await ctx.ui.select("Reset Researcher, Worker (Follow main · medium), and Verifier (Follow worker · strongest) to defaults?", ["Reset all roles", "Cancel"]) === "Reset all roles")
					await updateConfig(configPath, (n) => { for (const r of BUILTIN_AGENT_NAMES) n[r] = defaultRoleSettings(r); });
			} else if (hit.slots) await editDispatchSlots(ctx, configPath);
			else await editRole(hit.role!, ctx, configPath);
		}
	} catch (error) { ctx.ui.notify("pi-subagents setup failed: " + errorMessage(error), "error"); }
}

export async function ensureDefaultConfig(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	try {
		const result = await initializeConfig(configPath);
		if (result && result !== "upgraded") ctx.ui.notify(`pi-subagents: ${INIT_ACTIONS[result]}${configPath}. Run /subagents-setup to configure Researcher, Worker, and Verifier. Researcher/Worker default to Follow main · medium; Verifier defaults to Follow worker · strongest.`, "info");
	} catch (error) { ctx.ui.notify(`pi-subagents could not initialize settings: ${errorMessage(error)}. Fix the config path and run /subagents-setup.`, "warning"); }
}
