/** /subagents-setup: a plain menu for each role's model and thinking level. */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	BUILTIN_AGENT_NAMES, DEFAULT_AGENT_SETTINGS, DEFAULT_THINKING_LEVEL, errorMessage, getConfigPath,
	initializeConfig, loadConfig, updateConfig, type AgentName, type SubagentsConfig, type ThinkingLevel,
} from "./config.ts";
import {
	CURRENT_MAIN_MODEL, availableModelsInScope, buildModelPickerItems, currentModelRef,
	findModelByRef, resolveThinkingLevel, supportedThinkingLevels,
} from "./models.ts";
import { promptSelectOne } from "./ui.ts";

const THINKING_HINTS: Record<ThinkingLevel, string> = {
	off: "no reasoning tokens", minimal: "minimal reasoning", low: "light reasoning",
	medium: "balanced reasoning", high: "deep reasoning", xhigh: "extra-deep reasoning", max: "strongest reasoning",
};
const ROLE_TITLES: Record<AgentName, string> = { researcher: "Researcher", worker: "Worker" };
const RESET_LABEL = "Reset both roles to Follow main · medium";
const DONE_LABEL = "Done";

type MenuAction = { kind: "model" | "thinking"; role: AgentName } | { kind: "reset" } | { kind: "done" };

/** Each role's effective model: its pinned model, or main when it follows main. */
function roleModel(ctx: ExtensionContext, models: readonly Model<Api>[], config: SubagentsConfig, role: AgentName) {
	const ref = config[role].model;
	return ref ? findModelByRef(models, ref) : ctx.model;
}

function menuEntries(ctx: ExtensionContext, models: readonly Model<Api>[], config: SubagentsConfig): Array<{ label: string; action: MenuAction }> {
	const mainRef = currentModelRef(ctx);
	const entries: Array<{ label: string; action: MenuAction }> = [];
	for (const role of BUILTIN_AGENT_NAMES) {
		const { model: ref, thinking } = config[role];
		const model = roleModel(ctx, models, config, role);
		const unavailable = !!ref && !model;
		const effective = unavailable ? thinking : resolveThinkingLevel(model, thinking);
		const title = ROLE_TITLES[role];
		entries.push(
			{
				label: (title + " model").padEnd(20) + (ref ?? "Follow main" + (mainRef ? " (" + mainRef + ")" : ""))
					+ (unavailable ? "  [unavailable]" : ""),
				action: { kind: "model", role },
			},
			{
				label: (title + " thinking").padEnd(20) + effective + (effective !== thinking ? " (" + thinking + " saved)" : ""),
				action: { kind: "thinking", role },
			},
		);
	}
	entries.push({ label: RESET_LABEL, action: { kind: "reset" } }, { label: DONE_LABEL, action: { kind: "done" } });
	return entries;
}

export async function runSetup(ctx: ExtensionContext, configPath: string = getConfigPath()): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("/subagents-setup requires Pi's interactive TUI.", "error");
		return;
	}
	try {
		// Setup is the explicit recovery path for a file startup kept untouched.
		await ensureDefaultConfig(ctx, configPath, { repair: true });
		while (true) {
			const config = await loadConfig(configPath);
			const models = availableModelsInScope(ctx);
			const entries = menuEntries(ctx, models, config);
			const choice = await ctx.ui.select("Subagents · models & thinking", entries.map((entry) => entry.label));
			const action = entries.find((entry) => entry.label === choice)?.action;
			if (!action || action.kind === "done") return;
			if (action.kind === "reset") {
				await updateConfig(configPath, (next) => {
					for (const role of BUILTIN_AGENT_NAMES) next[role] = { ...DEFAULT_AGENT_SETTINGS };
				});
				continue;
			}
			const { role } = action;
			const title = ROLE_TITLES[role];
			const settings = config[role];
			if (action.kind === "model") {
				const unavailable = !!settings.model && !findModelByRef(models, settings.model);
				const hint = unavailable ? `Saved model ${settings.model} is unavailable; choose another to resume ${title}.`
					: "Follow main uses whatever model the main window runs.";
				const picked = await promptSelectOne(ctx, title + " model", hint,
					buildModelPickerItems({ models, configuredRef: settings.model, mainRef: currentModelRef(ctx) }));
				if (picked === undefined) continue;
				await updateConfig(configPath, (next) => {
					if (picked === CURRENT_MAIN_MODEL) delete next[role].model;
					else next[role].model = picked;
				});
				continue;
			}
			const levels = supportedThinkingLevels(roleModel(ctx, models, config, role));
			if (!levels.length) {
				ctx.ui.notify(`Choose an available ${title} model first; its thinking levels are not known yet.`, "info");
				continue;
			}
			const options = levels.map((level) => level + " — " + THINKING_HINTS[level]
				+ (level === DEFAULT_THINKING_LEVEL ? " (default)" : "") + (level === settings.thinking ? " ✓" : ""));
			const picked = await ctx.ui.select(title + " thinking", options);
			const level = picked === undefined ? undefined : levels[options.indexOf(picked)];
			if (level) await updateConfig(configPath, (next) => { next[role].thinking = level; });
		}
	} catch (error) {
		ctx.ui.notify("pi-subagents setup failed: " + errorMessage(error), "error");
	}
}

export async function ensureDefaultConfig(
	ctx: ExtensionContext,
	configPath: string = getConfigPath(),
	options: { repair?: boolean } = {},
): Promise<void> {
	try {
		const result = await initializeConfig(configPath, options);
		if (!result) return;
		const action = result === "reset" ? "overwrote the old config with independent role settings at "
			: result === "replaced-unreadable" ? "replaced the unreadable config with default role settings at "
			: result === "repaired" ? "repaired invalid role settings at "
					: "initialized role settings at ";
		ctx.ui.notify(
			"pi-subagents: " + action + configPath
			+ ". Run /subagents-setup to choose a model and thinking level for Researcher and Worker."
			+ (result === "repaired" ? "" : " Both default to Follow main with medium thinking."),
			"info",
		);
	} catch (error) {
		ctx.ui.notify("pi-subagents could not initialize settings: " + errorMessage(error) + ". Fix the config path and run /subagents-setup.", "warning");
	}
}
