/** Model routing, capability-aware thinking, and setup-picker helpers. Configured roles fail closed on unavailability. */

import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VERIFIER_FOLLOW_MAIN, type AgentName, type SubagentsConfig, type ThinkingLevel } from "./config.ts";

export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">;
export const CURRENT_MAIN_MODEL = "__current_main_model__";
export const FOLLOW_WORKER_MODEL = "__follow_worker_model__";

export interface ModelPickerItem { value: string; label: string; saved?: boolean }
type ModelListEntry = Pick<Model<Api>, "provider" | "id" | "name">;
export interface ResolvedAgentModelRoute { primaryRef?: string; unavailableSelectedRef?: string }
export interface AgentModelRouteInput { selectedRef?: string; mainRef?: string; availableRefs?: readonly string[] }
interface ResolvedRoleModel { ref?: string; unavailableSelectedRef?: string; model?: Model<Api>; thinkingLevel: ThinkingLevel }
export interface ResolvedVerifierModel extends ResolvedRoleModel {
	modelSource: "worker" | "main" | "pinned";
	thinkingSource: "strongest" | "configured";
	unavailableReason?: "verifier" | "worker";
}

const cleanRef = (ref: string | undefined): string | undefined => ref?.trim() || undefined;
const modelRef = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

export const currentModelRef = (ctx: Pick<ModelContext, "model">): string | undefined => ctx.model ? modelRef(ctx.model) : undefined;

export function availableModelsInScope(ctx: ModelContext): readonly Model<Api>[] {
	const models = ctx.modelRegistry.getAvailable();
	if (!ctx.scopedModels.length) return models;
	const scopedRefs = new Set(ctx.scopedModels.map((entry) => modelRef(entry.model)));
	return models.filter((model) => scopedRefs.has(modelRef(model)));
}

export function findModelByRef(models: readonly Model<Api>[], ref: string | undefined): Model<Api> | undefined {
	const normalized = cleanRef(ref);
	return normalized ? models.find((model) => modelRef(model) === normalized) : undefined;
}

export function unavailableModelHint(ref: string, ctx: ModelContext): string {
	return ctx.scopedModels.length > 0 && findModelByRef(ctx.modelRegistry.getAvailable(), ref)
		? "it is excluded by /scoped-models. Update /scoped-models or run /subagents-setup to pick another model."
		: "sign in with /login, check your API key or /scoped-models, or run /subagents-setup to pick another model.";
}

export function resolveAgentModelRoute(input: AgentModelRouteInput): ResolvedAgentModelRoute {
	const selectedRef = cleanRef(input.selectedRef);
	const available = input.availableRefs ? new Set(input.availableRefs.map((r) => r.trim()).filter(Boolean)) : undefined;
	const ok = selectedRef && (!available || available.has(selectedRef)) ? selectedRef : undefined;
	return { primaryRef: selectedRef ? ok : cleanRef(input.mainRef), ...(selectedRef && !ok ? { unavailableSelectedRef: selectedRef } : {}) };
}

export const supportedThinkingLevels = (model: Model<Api> | undefined): ThinkingLevel[] =>
	model ? (getSupportedThinkingLevels(model) as ThinkingLevel[]) : [];

export const strongestThinkingLevel = (model: Model<Api> | undefined): ThinkingLevel =>
	model ? (clampThinkingLevel(model, "max") as ThinkingLevel) : "max";

const clampThinking = (model: Model<Api> | undefined, preferred: ThinkingLevel): ThinkingLevel =>
	model ? (clampThinkingLevel(model, preferred) as ThinkingLevel) : preferred;

export function resolveRoleModel(
	config: SubagentsConfig,
	role: AgentName,
	ctx: ModelContext,
	models: readonly Model<Api>[] = availableModelsInScope(ctx),
): ResolvedRoleModel {
	const settings = config[role];
	const route = resolveAgentModelRoute({ selectedRef: settings.model, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
	const model = route.unavailableSelectedRef ? undefined : settings.model ? findModelByRef(models, route.primaryRef) : ctx.model;
	return {
		ref: route.primaryRef,
		...(route.unavailableSelectedRef ? { unavailableSelectedRef: route.unavailableSelectedRef } : {}),
		model,
		thinkingLevel: route.unavailableSelectedRef ? settings.thinking : clampThinking(model, settings.thinking),
	};
}

export function resolveVerifierModel(
	config: SubagentsConfig,
	ctx: ModelContext,
	models: readonly Model<Api>[] = availableModelsInScope(ctx),
): ResolvedVerifierModel {
	const configuredModel = cleanRef(config.verifier?.model);
	let ref: string | undefined, model: Model<Api> | undefined, unavailableSelectedRef: string | undefined;
	let unavailableReason: "verifier" | "worker" | undefined;
	let modelSource: "worker" | "main" | "pinned";

	if (configuredModel === VERIFIER_FOLLOW_MAIN) {
		modelSource = "main"; ref = currentModelRef(ctx); model = ctx.model;
	} else if (configuredModel) {
		modelSource = "pinned";
		const route = resolveAgentModelRoute({ selectedRef: configuredModel, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
		ref = route.primaryRef;
		unavailableSelectedRef = route.unavailableSelectedRef;
		if (unavailableSelectedRef) unavailableReason = "verifier"; else model = findModelByRef(models, ref);
	} else {
		modelSource = "worker";
		const worker = resolveRoleModel(config, "worker", ctx, models);
		ref = worker.ref; model = worker.model; unavailableSelectedRef = worker.unavailableSelectedRef;
		if (unavailableSelectedRef) unavailableReason = "worker";
	}

	const configuredThinking = config.verifier?.thinking;
	const thinkingLevel = unavailableSelectedRef ? (configuredThinking ?? "max")
		: configuredThinking ? clampThinking(model, configuredThinking) : strongestThinkingLevel(model);
	return {
		ref, ...(unavailableSelectedRef ? { unavailableSelectedRef, unavailableReason } : {}), model,
		thinkingLevel, modelSource, thinkingSource: configuredThinking ? "configured" : "strongest",
	};
}

export function buildModelPickerItems(options: {
	models: readonly ModelListEntry[]; configuredRef?: string; mainRef?: string;
	includeFollowWorker?: boolean; workerRef?: string; followWorkerSelected?: boolean; followMainSelected?: boolean;
}): ModelPickerItem[] {
	const mainRef = cleanRef(options.mainRef), workerRef = cleanRef(options.workerRef), configuredRef = cleanRef(options.configuredRef);
	const byRef = new Map<string, ModelListEntry>();
	for (const model of options.models) { const ref = modelRef(model); if (!byRef.has(ref)) byRef.set(ref, model); }
	const rank = (ref: string) => ref === configuredRef ? 0 : options.includeFollowWorker && ref === workerRef ? 1 : ref === mainRef ? 2 : 3;
	const items: ModelPickerItem[] = [
		...(options.includeFollowWorker ? [{
			value: FOLLOW_WORKER_MODEL,
			label: "Follow worker" + (workerRef ? " (now " + workerRef + ")" : ""),
			saved: options.followWorkerSelected ?? (!configuredRef && !options.followMainSelected),
		}] : []),
		{
			value: CURRENT_MAIN_MODEL,
			label: "Follow main" + (mainRef ? " (now " + mainRef + ")" : ""),
			saved: options.includeFollowWorker ? Boolean(options.followMainSelected) : !configuredRef,
		},
	];
	for (const ref of [...byRef.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
		const model = byRef.get(ref)!, name = model.name.trim();
		const tags = [name && name !== model.id ? name : "", options.includeFollowWorker && ref === workerRef ? "worker" : "", ref === mainRef ? "main" : ""].filter(Boolean);
		items.push({ value: ref, label: ref + (tags.length ? " · " + tags.join(" · ") : ""), saved: ref === configuredRef });
	}
	return items;
}
