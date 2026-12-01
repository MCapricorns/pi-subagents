/*
 * Model routing, capability-aware thinking, and setup-picker helpers.
 *
 * A configured worker never escalates to the main model automatically.
 * Setup lists only currently available models and derives thinking choices
 * from Pi's model metadata.
 */

import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Api,
	type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, SubagentsConfig, ThinkingLevel } from "./config.ts";

export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">;

export const CURRENT_MAIN_MODEL = "__current_main_model__";

export interface ModelPickerItem {
	value: string;
	label: string;
	/** The currently saved choice, marked independently of the cursor. */
	saved?: boolean;
}

type ModelListEntry = Pick<Model<Api>, "provider" | "id" | "name">;

export interface ResolvedAgentModelRoute {
	/** Effective model ref when dispatch is allowed. Undefined when following
	 * Pi's default without a main model, or when `unavailableSelectedRef` blocks dispatch. */
	primaryRef?: string;
	/** Configured ref that blocks dispatch until it is available or changed. */
	unavailableSelectedRef?: string;
}

export interface AgentModelRouteInput {
	selectedRef?: string;
	mainRef?: string;
	/** When supplied, a configured selection outside this live set blocks dispatch. */
	availableRefs?: readonly string[];
}

function cleanModelRef(ref: string | undefined): string | undefined {
	const trimmed = ref?.trim();
	return trimmed || undefined;
}

function modelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function currentModelRef(ctx: Pick<ModelContext, "model">): string | undefined {
	return ctx.model ? modelRef(ctx.model) : undefined;
}

/**
 * Current authenticated registry models narrowed by the session scope. Scope
 * entries are a session snapshot, so they act only as a whitelist; the live
 * registry remains the source of truth for availability and model metadata.
 */
export function availableModelsInScope(ctx: ModelContext): readonly Model<Api>[] {
	const models = ctx.modelRegistry.getAvailable();
	const scopedModels = ctx.scopedModels;
	if (scopedModels.length === 0) return models;
	const scopedRefs = new Set(scopedModels.map((entry) => modelRef(entry.model)));
	return models.filter((model) => scopedRefs.has(modelRef(model)));
}

export function findModelByRef(
	models: readonly Model<Api>[],
	ref: string | undefined,
): Model<Api> | undefined {
	const normalized = cleanModelRef(ref);
	if (!normalized) return undefined;
	return models.find((model) => modelRef(model) === normalized);
}

/** Explain why a configured model ref is unavailable and how to fix it. */
export function unavailableModelHint(ref: string, ctx: ModelContext): string {
	if (ctx.scopedModels.length > 0 && findModelByRef(ctx.modelRegistry.getAvailable(), ref)) {
		return "it is excluded by /scoped-models. Update /scoped-models or run /subagents-setup to pick another model.";
	}
	return "sign in with /login, check your API key or /scoped-models, or run /subagents-setup to pick another model.";
}

/**
 * Resolve one agent's runtime route:
 *
 * Without an override the current main model is primary. An unavailable
 * configured selection blocks dispatch instead of spending main-model quota.
 */
export function resolveAgentModelRoute(input: AgentModelRouteInput): ResolvedAgentModelRoute {
	const selectedRef = cleanModelRef(input.selectedRef);
	const mainRef = cleanModelRef(input.mainRef);
	const available = input.availableRefs
		? new Set(input.availableRefs.map((ref) => ref.trim()).filter(Boolean))
		: undefined;
	const resolvedSelectedRef = selectedRef && (!available || available.has(selectedRef)) ? selectedRef : undefined;
	return {
		primaryRef: selectedRef ? resolvedSelectedRef : mainRef,
		...(selectedRef && !resolvedSelectedRef ? { unavailableSelectedRef: selectedRef } : {}),
	};
}

/** The exact levels Pi exposes for this model, including `off` when supported. */
export function supportedThinkingLevels(model: Model<Api> | undefined): ThinkingLevel[] {
	return model ? (getSupportedThinkingLevels(model) as ThinkingLevel[]) : [];
}

/** Clamp an agent preference to the effective model's actual capability map. */
function resolveThinkingLevel(
	model: Model<Api> | undefined,
	preferred: ThinkingLevel,
): ThinkingLevel {
	return model ? (clampThinkingLevel(model, preferred) as ThinkingLevel) : preferred;
}

interface ResolvedRoleModel {
	ref?: string;
	unavailableSelectedRef?: string;
	model?: Model<Api>;
	thinkingLevel: ThinkingLevel;
}

/** Resolve one role's effective model, availability, and capability-clamped
 * thinking level using live registry metadata when available. */
export function resolveRoleModel(
	config: SubagentsConfig,
	role: AgentName,
	ctx: ModelContext,
	models: readonly Model<Api>[] = availableModelsInScope(ctx),
): ResolvedRoleModel {
	const settings = config[role];
	const mainRef = currentModelRef(ctx);
	const route = resolveAgentModelRoute({
		selectedRef: settings.model,
		mainRef,
		availableRefs: models.map(modelRef),
	});
	const model = route.unavailableSelectedRef
		? undefined
		: settings.model
			? findModelByRef(models, route.primaryRef)
			: ctx.model;
	const thinkingLevel = route.unavailableSelectedRef
		? settings.thinking
		: resolveThinkingLevel(model, settings.thinking);
	return {
		ref: route.primaryRef,
		...(route.unavailableSelectedRef ? { unavailableSelectedRef: route.unavailableSelectedRef } : {}),
		model,
		thinkingLevel,
	};
}

/** Build the model list for setup: Follow main first, then the saved model,
 * the current main model, and the remaining available models by reference. */
export function buildModelPickerItems(options: {
	models: readonly ModelListEntry[];
	configuredRef?: string;
	mainRef?: string;
}): ModelPickerItem[] {
	const mainRef = cleanModelRef(options.mainRef);
	const configuredRef = cleanModelRef(options.configuredRef);
	const byRef = new Map<string, ModelListEntry>();
	for (const model of options.models) {
		const ref = modelRef(model);
		if (!byRef.has(ref)) byRef.set(ref, model);
	}
	const rank = (ref: string) => ref === configuredRef ? 0 : ref === mainRef ? 1 : 2;
	const refs = [...byRef.keys()].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));

	const items: ModelPickerItem[] = [{
		value: CURRENT_MAIN_MODEL,
		label: "Follow main" + (mainRef ? " (now " + mainRef + ")" : ""),
		saved: !configuredRef,
	}];
	for (const ref of refs) {
		const model = byRef.get(ref)!;
		const name = model.name.trim();
		const tags = [name && name !== model.id ? name : "", ref === mainRef ? "main" : ""].filter(Boolean);
		items.push({ value: ref, label: ref + (tags.length ? " · " + tags.join(" · ") : ""), saved: ref === configuredRef });
	}
	return items;
}
