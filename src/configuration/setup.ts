/** /subagents-setup: role-centric menu for Researcher, Worker, and Swarm Verifier. */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	BUILTIN_AGENT_NAMES, DEFAULT_AGENT_SETTINGS, DEFAULT_THINKING_LEVEL, VERIFIER_FOLLOW_MAIN,
	errorMessage, getConfigPath, initializeConfig, loadConfig, updateConfig,
	type AgentName, type ConfigInitialization, type SubagentsConfig, type ThinkingLevel,
} from "./config.ts";
import {
	CURRENT_MAIN_MODEL, FOLLOW_WORKER_MODEL, availableModelsInScope, buildModelPickerItems,
	currentModelRef, resolveRoleModel, resolveVerifierModel, strongestThinkingLevel, supportedThinkingLevels,
} from "./models.ts";
import { promptSelectOne } from "./ui.ts";

const THINKING_HINTS: Record<ThinkingLevel, string> = {
	off: "no reasoning tokens", minimal: "minimal reasoning", low: "light reasoning",
	medium: "balanced reasoning", high: "deep reasoning", xhigh: "extra-deep reasoning", max: "strongest reasoning",
};
type SetupRole = AgentName | "verifier";
const ROLE_TITLES: Record<SetupRole, string> = { researcher: "Researcher", worker: "Worker", verifier: "Verifier" };
const INIT_ACTIONS: Record<ConfigInitialization, string> = {
	reset: "replaced your older-format settings with defaults at ",
	"replaced-unreadable": "replaced the unreadable or unsupported config with default settings at ",
	repaired: "repaired invalid role settings at ",
	created: "initialized role settings at ",
};

function describeRole(role: SetupRole, ctx: ExtensionContext, models: readonly Model<Api>[], config: SubagentsConfig) {
	const mainRef = currentModelRef(ctx);
	if (role === "verifier") {
		const r = resolveVerifierModel(config, ctx, models), saved = config.verifier?.thinking;
		const base = r.modelSource === "worker" ? "Follow worker" + (r.ref ? ` (${r.ref})` : "")
			: r.modelSource === "main" ? "Follow main" + (mainRef ? ` (${mainRef})` : "") : r.unavailableSelectedRef ?? r.ref ?? "Follow worker";
		const thinkingLabel = r.thinkingSource === "strongest" ? "strongest" + (r.model ? ` (${r.thinkingLevel})` : "")
			: r.thinkingLevel + (saved && r.thinkingLevel !== saved ? ` (${saved} saved)` : "");
		return { modelLabel: base + (r.unavailableSelectedRef ? "  [unavailable]" : ""), thinkingLabel, unavailable: r.unavailableSelectedRef, model: r.model };
	}
	const { model: ref, thinking } = config[role], r = resolveRoleModel(config, role, ctx, models);
	return {
		modelLabel: (ref ?? ("Follow main" + (mainRef ? ` (${mainRef})` : ""))) + (r.unavailableSelectedRef ? "  [unavailable]" : ""),
		thinkingLabel: r.thinkingLevel + (r.thinkingLevel !== thinking ? ` (${thinking} saved)` : ""),
		unavailable: r.unavailableSelectedRef, model: r.model,
	};
}

async function editRole(role: SetupRole, ctx: ExtensionContext, configPath: string): Promise<void> {
	const title = ROLE_TITLES[role], isVerifier = role === "verifier";
	while (true) {
		const config = await loadConfig(configPath), models = availableModelsInScope(ctx);
		const info = describeRole(role, ctx, models, config);
		const entries = [
			{ label: "Model".padEnd(14) + info.modelLabel, action: "model" },
			{ label: "Thinking".padEnd(14) + info.thinkingLabel, action: "thinking" },
			{ label: `Reset ${title} to default (${isVerifier ? "Follow worker · strongest" : "Follow main · medium"})`, action: "reset" },
			{ label: "Back", action: "back" },
		] as const;
		const choice = await ctx.ui.select(`${title}${isVerifier ? " (Swarm)" : ""} · model & thinking`, entries.map((e) => e.label));
		const action = entries.find((e) => e.label === choice)?.action;
		if (!action || action === "back") return;
		if (action === "reset") {
			await updateConfig(configPath, (next) => { if (isVerifier) delete next.verifier; else next[role] = { ...DEFAULT_AGENT_SETTINGS }; });
			continue;
		}
		if (action === "model") {
			const mainRef = currentModelRef(ctx), workerRef = isVerifier ? resolveRoleModel(config, "worker", ctx, models).ref : undefined;
			const configuredRef = isVerifier ? (config.verifier?.model && config.verifier.model !== VERIFIER_FOLLOW_MAIN ? config.verifier.model : undefined) : config[role].model;
			const hint = !models.length
				? `${info.unavailable ? `Saved model ${info.unavailable} is unavailable. ` : ""}No models are available in this session. Sign in with /login (or add an API key), or choose ${isVerifier ? "Follow worker" : "Follow main"}.`
				: info.unavailable ? `Saved model ${info.unavailable} is unavailable; choose another to resume ${title}.`
					: isVerifier ? "Follow worker uses Worker's model at its strongest thinking level (default)." : "Follow main uses whatever model the main window runs.";
			const picked = await promptSelectOne(ctx, `${title} model`, hint, buildModelPickerItems({
				models, configuredRef, mainRef,
				...(isVerifier ? { includeFollowWorker: true, workerRef, followWorkerSelected: !config.verifier?.model, followMainSelected: config.verifier?.model === VERIFIER_FOLLOW_MAIN } : {}),
			}));
			if (picked !== undefined) {
				await updateConfig(configPath, (next) => {
					if (isVerifier) {
						if (picked === FOLLOW_WORKER_MODEL) { if (next.verifier) delete next.verifier.model; }
						else (next.verifier ??= {}).model = picked === CURRENT_MAIN_MODEL ? VERIFIER_FOLLOW_MAIN : picked;
					} else if (picked === CURRENT_MAIN_MODEL) delete next[role].model;
					else next[role].model = picked;
				});
			}
			continue;
		}
		const levels = supportedThinkingLevels(info.model);
		if (!levels.length) {
			ctx.ui.notify(info.unavailable
				? `Saved ${title} model ${info.unavailable} is unavailable, so its thinking levels cannot be read. Pick an available model first.`
				: `No active model is selected for ${title} yet, so its thinking levels are unknown. Pick a model first (or select a main model).`, "info");
			continue;
		}
		if (isVerifier) {
			const saved = config.verifier?.thinking;
			const strongest = `strongest — highest supported (${strongestThinkingLevel(info.model)}) (default)${!saved ? " ✓" : ""}`;
			const levelOpts = levels.map((l) => `${l} — ${THINKING_HINTS[l]}${l === saved ? " ✓" : ""}`);
			const picked = await ctx.ui.select(`${title} thinking`, [strongest, ...levelOpts]);
			if (picked === strongest) await updateConfig(configPath, (next) => { if (next.verifier) delete next.verifier.thinking; });
			else if (picked !== undefined) { const l = levels[levelOpts.indexOf(picked)]; if (l) await updateConfig(configPath, (next) => { (next.verifier ??= {}).thinking = l; }); }
			continue;
		}
		const saved = config[role].thinking;
		const options = levels.map((l) => `${l} — ${THINKING_HINTS[l]}${l === DEFAULT_THINKING_LEVEL ? " (default)" : ""}${l === saved ? " ✓" : ""}`);
		const picked = await ctx.ui.select(`${title} thinking`, options);
		const level = picked === undefined ? undefined : levels[options.indexOf(picked)];
		if (level) await updateConfig(configPath, (next) => { next[role].thinking = level; });
	}
}

export async function runSetup(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	if (ctx.mode !== "tui") { ctx.ui.notify("/subagents-setup requires Pi's interactive TUI.", "error"); return; }
	try {
		const init = await initializeConfig(configPath, { repair: true });
		if (init) ctx.ui.notify("pi-subagents: " + INIT_ACTIONS[init] + configPath + ".", "info");
		while (true) {
			const config = await loadConfig(configPath), models = availableModelsInScope(ctx);
			const entries: Array<{ label: string; role?: SetupRole; reset?: true; done?: true }> = [
				...(["researcher", "worker", "verifier"] as const).map((role) => {
					const info = describeRole(role, ctx, models, config);
					return { label: (ROLE_TITLES[role] + (role === "verifier" ? " (Swarm)" : "")).padEnd(20) + info.modelLabel + " · " + info.thinkingLabel, role };
				}),
				{ label: "Reset all roles to defaults", reset: true }, { label: "Done", done: true },
			];
			const choice = await ctx.ui.select("Subagents · roles, models & thinking", entries.map((e) => e.label));
			const picked = entries.find((e) => e.label === choice);
			if (!picked || picked.done) return;
			if (picked.reset) {
				if (await ctx.ui.select("Reset Researcher, Worker (Follow main · medium), and Verifier (Follow worker · strongest) to defaults?", ["Reset all roles", "Cancel"]) === "Reset all roles") {
					await updateConfig(configPath, (next) => { for (const r of BUILTIN_AGENT_NAMES) next[r] = { ...DEFAULT_AGENT_SETTINGS }; delete next.verifier; });
				}
			} else if (picked.role) await editRole(picked.role, ctx, configPath);
		}
	} catch (error) { ctx.ui.notify("pi-subagents setup failed: " + errorMessage(error), "error"); }
}

export async function ensureDefaultConfig(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	try {
		const result = await initializeConfig(configPath);
		if (!result) return;
		ctx.ui.notify(
			`pi-subagents: ${INIT_ACTIONS[result]}${configPath}. Run /subagents-setup to configure Researcher, Worker, and Swarm Verifier. Researcher/Worker default to Follow main · medium; Verifier defaults to Follow worker · strongest.`,
			"info",
		);
	} catch (error) {
		ctx.ui.notify(`pi-subagents could not initialize settings: ${errorMessage(error)}. Fix the config path and run /subagents-setup.`, "warning");
	}
}
