/** /subagents-setup: role-centric menu and inline searchable model picker. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, fuzzyFilter, truncateToWidth, visibleWidth, type Component, type Focusable, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { BUILTIN_AGENT_NAMES, CURRENT_MAIN_MODEL, DEFAULT_AGENT_SETTINGS, DEFAULT_THINKING_LEVEL, FOLLOW_WORKER_MODEL, VERIFIER_FOLLOW_MAIN, availableModelsInScope, buildModelPickerItems, currentModelRef, getConfigPath, initializeConfig, loadConfig, resolveRoleModel, resolveVerifierModel, strongestThinkingLevel, supportedThinkingLevels, updateConfig, type AgentName, type ConfigInitialization, type ModelPickerItem, type SubagentsConfig, type ThinkingLevel } from "../core/config.ts";
import { errorMessage } from "../storage/fs.ts";

type SetupRole = AgentName | "verifier";
const PAGE_SIZE = 10, PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
const ROLE_TITLES: Record<SetupRole, string> = { researcher: "Researcher", worker: "Worker", verifier: "Verifier" };
const THINKING_HINTS: Record<ThinkingLevel, string> = { off: "no reasoning tokens", minimal: "minimal reasoning", low: "light reasoning", medium: "balanced reasoning", high: "deep reasoning", xhigh: "extra-deep reasoning", max: "strongest reasoning" };
const INIT_ACTIONS: Record<ConfigInitialization, string> = {
	reset: "replaced your older-format settings with defaults at ",
	"replaced-unreadable": "replaced the unreadable or unsupported config with default settings at ",
	repaired: "repaired invalid role settings at ", created: "initialized role settings at ",
};

export function promptSelectOne(ctx: Pick<ExtensionCommandContext, "ui">, title: string, hint: string, items: ModelPickerItem[]): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui: TUI, theme: Theme, keys: KeybindingsManager, done): Component & Focusable => {
		let focused = false, cursor = Math.max(0, items.findIndex((item) => item.saved)), inPaste = false, filtered = items;
		const search = new Input({ prompt: "Search: ", placeholder: "type to filter" });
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
				const start = Math.max(0, Math.min(cursor - Math.floor(PAGE_SIZE / 2), filtered.length - PAGE_SIZE));
				const visible = filtered.slice(start, start + PAGE_SIZE);
				if (!visible.length) lines.push(dim(fit("  No matches. Clear or change the search.")));
				for (const [i, item] of visible.entries()) {
					const suffix = item.saved && width - 2 - visibleWidth(" (current)") >= 6 ? " (current)" : "";
					const label = truncateToWidth(item.label, Math.max(0, width - 2 - visibleWidth(suffix)), "…") + suffix;
					lines.push(fit(start + i === cursor ? theme.fg("accent", "› " + theme.bold(label)) : "  " + label));
				}
				return [...lines, fit(dim(`${filtered.length ? `${cursor + 1}/${filtered.length}` : "0/0"} · ↑↓ move · PgUp/PgDn page · Enter select · Esc back`)), border];
			},
			handleInput(data: string): void {
				const s = data.lastIndexOf(PASTE_START), e = data.lastIndexOf(PASTE_END);
				if (inPaste || s !== -1) { if (s > e) inPaste = true; else if (e !== -1) inPaste = false; feed(data); tui.requestRender(); return; }
				const n = filtered.length;
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) { if (filtered[cursor]) done(filtered[cursor]!.value); return; }
				if (keys.matches(data, "tui.select.up")) { if (n) cursor = (cursor - 1 + n) % n; }
				else if (keys.matches(data, "tui.select.down")) { if (n) cursor = (cursor + 1) % n; }
				else if (keys.matches(data, "tui.select.pageUp")) cursor = Math.max(0, cursor - PAGE_SIZE);
				else if (keys.matches(data, "tui.select.pageDown")) cursor = Math.max(0, Math.min(n - 1, cursor + PAGE_SIZE));
				else feed(data);
				tui.requestRender();
			},
			invalidate() { search.invalidate(); },
		};
	}, { blocked: { kind: "question", message: title } });
}

function describeRole(role: SetupRole, ctx: ExtensionContext, models: readonly Model<Api>[], config: SubagentsConfig) {
	const mainRef = currentModelRef(ctx), followMain = "Follow main" + (mainRef ? ` (${mainRef})` : "");
	const v = role === "verifier" ? resolveVerifierModel(config, ctx, models) : undefined, r = v ?? resolveRoleModel(config, role as AgentName, ctx, models);
	const saved = v ? config.verifier?.thinking : config[role as AgentName].thinking;
	const base = v ? (v.modelSource === "worker" ? "Follow worker" + (v.ref ? ` (${v.ref})` : "") : v.modelSource === "main" ? followMain : v.unavailableSelectedRef ?? v.ref ?? "Follow worker")
		: config[role as AgentName].model ?? followMain;
	const thinkingLabel = v?.thinkingSource === "strongest" ? "strongest" + (r.model ? ` (${r.thinkingLevel})` : "")
		: r.thinkingLevel + (saved && r.thinkingLevel !== saved ? ` (${saved} saved)` : "");
	return { modelLabel: base + (r.unavailableSelectedRef ? "  [unavailable]" : ""), thinkingLabel, unavailable: r.unavailableSelectedRef, model: r.model };
}

async function editRole(role: SetupRole, ctx: ExtensionContext, configPath: string): Promise<void> {
	const title = ROLE_TITLES[role], isV = role === "verifier";
	while (true) {
		const config = await loadConfig(configPath), models = availableModelsInScope(ctx), info = describeRole(role, ctx, models, config);
		const entries = [
			["model", "Model".padEnd(14) + info.modelLabel], ["thinking", "Thinking".padEnd(14) + info.thinkingLabel],
			["reset", `Reset ${title} to default (${isV ? "Follow worker · strongest" : "Follow main · medium"})`], ["back", "Back"],
		] as const;
		const choice = await ctx.ui.select(`${title}${isV ? " (Swarm)" : ""} · model & thinking`, entries.map(([, l]) => l));
		const action = entries.find(([, l]) => l === choice)?.[0];
		if (!action || action === "back") return;
		if (action === "reset") { await updateConfig(configPath, (n) => { if (isV) delete n.verifier; else n[role] = { ...DEFAULT_AGENT_SETTINGS }; }); continue; }
		if (action === "model") {
			const mainRef = currentModelRef(ctx), workerRef = isV ? resolveRoleModel(config, "worker", ctx, models).ref : undefined;
			const configuredRef = isV ? (config.verifier?.model && config.verifier.model !== VERIFIER_FOLLOW_MAIN ? config.verifier.model : undefined) : config[role].model;
			const hint = !models.length
				? `${info.unavailable ? `Saved model ${info.unavailable} is unavailable. ` : ""}No models are available in this session. Sign in with /login (or add an API key), or choose ${isV ? "Follow worker" : "Follow main"}.`
				: info.unavailable ? `Saved model ${info.unavailable} is unavailable; choose another to resume ${title}.`
					: isV ? "Follow worker uses Worker's model at its strongest thinking level (default)." : "Follow main uses whatever model the main window runs.";
			const picked = await promptSelectOne(ctx, `${title} model`, hint, buildModelPickerItems({
				models, configuredRef, mainRef, ...(isV ? { includeFollowWorker: true, workerRef, followWorkerSelected: !config.verifier?.model, followMainSelected: config.verifier?.model === VERIFIER_FOLLOW_MAIN } : {}),
			}));
			if (picked !== undefined) await updateConfig(configPath, (n) => {
				if (isV) { if (picked === FOLLOW_WORKER_MODEL) { if (n.verifier) delete n.verifier.model; } else (n.verifier ??= {}).model = picked === CURRENT_MAIN_MODEL ? VERIFIER_FOLLOW_MAIN : picked; }
				else if (picked === CURRENT_MAIN_MODEL) delete n[role].model; else n[role].model = picked;
			});
			continue;
		}
		const levels = supportedThinkingLevels(info.model);
		if (!levels.length) {
			ctx.ui.notify(info.unavailable ? `Saved ${title} model ${info.unavailable} is unavailable, so its thinking levels cannot be read. Pick an available model first.` : `No active model is selected for ${title} yet, so its thinking levels are unknown. Pick a model first (or select a main model).`, "info");
			continue;
		}
		const saved = isV ? config.verifier?.thinking : config[role].thinking;
		const strongest = isV ? `strongest — highest supported (${strongestThinkingLevel(info.model)}) (default)${!saved ? " ✓" : ""}` : undefined;
		const levelOpts = levels.map((l) => `${l} — ${THINKING_HINTS[l]}${!isV && l === DEFAULT_THINKING_LEVEL ? " (default)" : ""}${l === saved ? " ✓" : ""}`);
		const picked = await ctx.ui.select(`${title} thinking`, strongest ? [strongest, ...levelOpts] : levelOpts);
		if (picked === undefined) continue;
		if (strongest && picked === strongest) await updateConfig(configPath, (n) => { if (n.verifier) delete n.verifier.thinking; });
		else { const l = levels[levelOpts.indexOf(picked)]; if (l) await updateConfig(configPath, (n) => { if (isV) (n.verifier ??= {}).thinking = l; else n[role].thinking = l; }); }
	}
}

export async function runSetup(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	if (ctx.mode !== "tui") { ctx.ui.notify("/subagents-setup requires Pi's interactive TUI.", "error"); return; }
	try {
		const init = await initializeConfig(configPath, { repair: true });
		if (init) ctx.ui.notify("pi-subagents: " + INIT_ACTIONS[init] + configPath + ".", "info");
		while (true) {
			const config = await loadConfig(configPath), models = availableModelsInScope(ctx);
			const rows: Array<{ label: string; role?: SetupRole; reset?: true }> = [
				...(["researcher", "worker", "verifier"] as const).map((role) => { const i = describeRole(role, ctx, models, config); return { label: (ROLE_TITLES[role] + (role === "verifier" ? " (Swarm)" : "")).padEnd(20) + i.modelLabel + " · " + i.thinkingLabel, role }; }),
				{ label: "Reset all roles to defaults", reset: true }, { label: "Done" },
			];
			const choice = await ctx.ui.select("Subagents · roles, models & thinking", rows.map((r) => r.label)), hit = rows.find((r) => r.label === choice);
			if (!hit || (!hit.role && !hit.reset)) return;
			if (hit.reset) {
				if (await ctx.ui.select("Reset Researcher, Worker (Follow main · medium), and Verifier (Follow worker · strongest) to defaults?", ["Reset all roles", "Cancel"]) === "Reset all roles")
					await updateConfig(configPath, (n) => { for (const r of BUILTIN_AGENT_NAMES) n[r] = { ...DEFAULT_AGENT_SETTINGS }; delete n.verifier; });
			} else await editRole(hit.role!, ctx, configPath);
		}
	} catch (error) { ctx.ui.notify("pi-subagents setup failed: " + errorMessage(error), "error"); }
}

export async function ensureDefaultConfig(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	try {
		const result = await initializeConfig(configPath);
		if (result) ctx.ui.notify(`pi-subagents: ${INIT_ACTIONS[result]}${configPath}. Run /subagents-setup to configure Researcher, Worker, and Swarm Verifier. Researcher/Worker default to Follow main · medium; Verifier defaults to Follow worker · strongest.`, "info");
	} catch (error) { ctx.ui.notify(`pi-subagents could not initialize settings: ${errorMessage(error)}. Fix the config path and run /subagents-setup.`, "warning"); }
}
