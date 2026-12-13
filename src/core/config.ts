/** Role settings (v2 config), model routing, capability-aware thinking, and shared TypeBox tool schemas. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, StringEnum, type Api, type Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errnoCode, withManifestMutation, writeJsonAtomically } from "../storage/fs.ts";

const CONFIG_VERSION = 2;
/** Leaf roles a `subagent` run can take. `verifier` is read-only like `researcher` and reviews finished work instead of answering a brief. */
export const BUILTIN_AGENT_NAMES = ["researcher", "worker", "verifier"] as const;
export type AgentName = (typeof BUILTIN_AGENT_NAMES)[number];
/** Roles that may never edit: their tools are filtered down to what the session marks read-only. */
export const READ_ONLY_AGENT_NAMES: readonly AgentName[] = ["researcher", "verifier"];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
export const DEFAULT_MAX_RESULT_LINES = 120, DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const CURRENT_MAIN_MODEL = "__current_main_model__", FOLLOW_WORKER_MODEL = "__follow_worker_model__";
/** Legacy spelling of "follow main" for the verifier section; kept so existing config files keep loading. */
export const LEGACY_VERIFIER_FOLLOW_MAIN = "main";

/** `thinking` omitted (verifier only) means "this model's strongest level", re-evaluated whenever the model changes. */
export type RoleSettings = { model?: string; thinking?: ThinkingLevel };
/** `verifier.model` also accepts the picker alias `FOLLOW_WORKER_MODEL` (default: Worker's model at its strongest thinking). */
export type SubagentsConfig = { version: typeof CONFIG_VERSION } & Record<AgentName, RoleSettings>;
export type ConfigInitialization = "created" | "reset" | "replaced-unreadable" | "repaired";
export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">;
export interface ModelPickerItem { value: string; label: string; saved?: boolean }
export interface AgentModelRouteInput { selectedRef?: string; mainRef?: string; availableRefs?: readonly string[] }
export interface ResolvedAgentModelRoute { primaryRef?: string; unavailableSelectedRef?: string }
export interface ResolvedRoleModel { ref?: string; unavailableSelectedRef?: string; model?: Model<Api>; thinkingLevel: ThinkingLevel }

export const DEFAULT_AGENT_SETTINGS: Readonly<RoleSettings> = Object.freeze({ thinking: DEFAULT_THINKING_LEVEL });
const DEFAULT_VERIFIER_SETTINGS: Readonly<RoleSettings> = Object.freeze({ model: FOLLOW_WORKER_MODEL });
const DEFAULT_ROLE_SETTINGS: Record<AgentName, Readonly<RoleSettings>> = { researcher: DEFAULT_AGENT_SETTINGS, worker: DEFAULT_AGENT_SETTINGS, verifier: DEFAULT_VERIFIER_SETTINGS };
export const DEFAULT_CONFIG: Readonly<SubagentsConfig> = { version: CONFIG_VERSION, ...DEFAULT_ROLE_SETTINGS };
export const getConfigPath = (agentDir: string = getAgentDir()): string => join(agentDir, "pi-subagents.json");

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isV2 = (v: unknown): v is Record<string, unknown> => isObj(v) && v.version === CONFIG_VERSION;
const isThinking = (v: unknown): v is ThinkingLevel => typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
const isLegacy = (v: unknown): boolean => isObj(v) && (v.version === 0 || v.version === 1 || (v.version === undefined && ("agentModels" in v || "agentThinkingLevels" in v || "models" in v)));
const cleanRef = (r?: string) => r?.trim() || undefined;
const modelRef = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const parseModelRef = (v: unknown): string | undefined => { if (typeof v !== "string") return undefined; const m = v.trim(), i = m.indexOf("/"); return i > 0 && i < m.length - 1 && !/\s/u.test(m) ? m : undefined; };
/** Verifier-only model aliases; every other role follows main by omitting `model`. */
const parseVerifierModel = (v: unknown): string | undefined => v === FOLLOW_WORKER_MODEL || v === LEGACY_VERIFIER_FOLLOW_MAIN ? v as string : parseModelRef(v);

export function normalizeConfig(raw: unknown): SubagentsConfig {
	const cfg: SubagentsConfig = { version: CONFIG_VERSION, ...Object.fromEntries(BUILTIN_AGENT_NAMES.map((r) => [r, { ...DEFAULT_ROLE_SETTINGS[r] }])) as { [K in AgentName]: RoleSettings } };
	if (!isV2(raw)) return cfg;
	for (const role of BUILTIN_AGENT_NAMES) {
		const s = raw[role];
		if (!isObj(s)) continue;
		const m = role === "verifier" ? parseVerifierModel(s.model) : parseModelRef(s.model);
		if (m) cfg[role].model = m;
		if (isThinking(s.thinking)) cfg[role].thinking = s.thinking;
		else if (role !== "verifier") cfg[role].thinking = DEFAULT_THINKING_LEVEL;
		else delete cfg[role].thinking;
	}
	return cfg;
}
function findV2Error(raw: Record<string, unknown>, path: string): string | undefined {
	const hint = (role: AgentName) => role === "verifier" ? `must look like provider/model-id, "${FOLLOW_WORKER_MODEL}", or omit model to follow worker` : "must look like provider/model-id (or omit model to follow main)";
	const check = (name: AgentName, parsed: string | undefined) => !isObj(raw[name])
		? `Invalid "${name}" section in ${path}. Fix the file or run /subagents-setup to repair it.`
		: raw[name].model !== undefined && !parsed ? `Invalid ${name}.model ${JSON.stringify(raw[name].model)} in ${path}: ${hint(name)}. Fix the file or run /subagents-setup.`
		: raw[name].thinking !== undefined && !isThinking(raw[name].thinking) ? `Invalid ${name}.thinking ${JSON.stringify(raw[name].thinking)} in ${path}: must be one of ${THINKING_LEVELS.join(", ")}. Fix the file or run /subagents-setup.`
		: undefined;
	for (const role of BUILTIN_AGENT_NAMES) {
		// Validate against what the user wrote, not the normalized defaults: an unset model is valid, a malformed one is not.
		const sec = raw[role], parsed = isObj(sec) ? (role === "verifier" ? parseVerifierModel(sec.model) : parseModelRef(sec.model)) : undefined;
		const err = check(role, parsed); if (err) return err;
	}
	return undefined;
}
async function readStoredConfig(path: string): Promise<{ exists: boolean; raw?: unknown; parseError?: boolean }> {
	let text: string;
	try { text = await readFile(path, "utf8"); } catch (e) { if (errnoCode(e) === "ENOENT") return { exists: false }; throw e; }
	try { return { exists: true, raw: JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text) }; } catch { return { exists: true, parseError: true }; }
}
export function initializeConfig(path: string = getConfigPath(), opts: { repair?: boolean } = {}): Promise<ConfigInitialization | undefined> {
	return withManifestMutation(path, async () => {
		const s = await readStoredConfig(path);
		const save = async (cfg: SubagentsConfig, kind: ConfigInitialization) => { await writeJsonAtomically(path, cfg); return kind; };
		if (!s.exists) return save(normalizeConfig(undefined), "created");
		if (s.parseError) return opts.repair ? save(normalizeConfig(undefined), "replaced-unreadable") : undefined;
		if (isV2(s.raw)) { const norm = normalizeConfig(s.raw); return opts.repair && findV2Error(s.raw, path) ? save(norm, "repaired") : undefined; }
		if (isLegacy(s.raw)) return save(normalizeConfig(undefined), "reset");
		return opts.repair ? save(normalizeConfig(undefined), "replaced-unreadable") : undefined;
	});
}
export async function loadConfig(path: string = getConfigPath()): Promise<SubagentsConfig> {
	const s = await readStoredConfig(path);
	if (!s.exists) return normalizeConfig(undefined);
	if (s.parseError) throw new Error(`Invalid JSON in ${path}. Fix the file or run /subagents-setup to reset it.`);
	if (!isV2(s.raw)) {
		const ver = isObj(s.raw) && s.raw.version !== undefined ? ` (version ${JSON.stringify(s.raw.version)})` : "";
		throw new Error(`Unsupported or invalid settings in ${path}${ver}. Expected version ${CONFIG_VERSION}; fix the file or run /subagents-setup.`);
	}
	const cfg = normalizeConfig(s.raw), err = findV2Error(s.raw, path);
	if (err) throw new Error(err);
	return cfg;
}
export const updateConfig = (path: string, update: (config: SubagentsConfig) => void): Promise<void> =>
	withManifestMutation(path, async () => { const cfg = await loadConfig(path); update(cfg); await writeJsonAtomically(path, normalizeConfig(cfg)); });

// --- Model routing & capability-aware thinking ---
export const currentModelRef = (ctx: Pick<ModelContext, "model">): string | undefined => (ctx.model ? modelRef(ctx.model) : undefined);
export function availableModelsInScope(ctx: ModelContext): readonly Model<Api>[] {
	const models = ctx.modelRegistry.getAvailable();
	if (!ctx.scopedModels.length) return models;
	const scoped = new Set(ctx.scopedModels.map((e) => modelRef(e.model)));
	return models.filter((m) => scoped.has(modelRef(m)));
}
export const findModelByRef = (models: readonly Model<Api>[], ref?: string): Model<Api> | undefined => { const n = cleanRef(ref); return n ? models.find((m) => modelRef(m) === n) : undefined; };
const unavailableModelHint = (ref: string, ctx: ModelContext): string =>
	ctx.scopedModels.length > 0 && findModelByRef(ctx.modelRegistry.getAvailable(), ref)
		? "it is excluded by /scoped-models. Update /scoped-models or run /subagents-setup to pick another model."
		: "sign in with /login, check your API key or /scoped-models, or run /subagents-setup to pick another model.";
export function resolveAgentModelRoute(input: AgentModelRouteInput): ResolvedAgentModelRoute {
	const sel = cleanRef(input.selectedRef), avail = input.availableRefs ? new Set(input.availableRefs.map((r) => r.trim()).filter(Boolean)) : undefined;
	const ok = sel && (!avail || avail.has(sel)) ? sel : undefined;
	return { primaryRef: sel ? ok : cleanRef(input.mainRef), ...(sel && !ok ? { unavailableSelectedRef: sel } : {}) };
}
export const supportedThinkingLevels = (m?: Model<Api>): ThinkingLevel[] => (m ? (getSupportedThinkingLevels(m) as ThinkingLevel[]) : []);
export const strongestThinkingLevel = (m?: Model<Api>): ThinkingLevel => (m ? (clampThinkingLevel(m, "max") as ThinkingLevel) : "max");
const clampThinking = (m: Model<Api> | undefined, t: ThinkingLevel): ThinkingLevel => (m ? (clampThinkingLevel(m, t) as ThinkingLevel) : t);

/** Resolve one role's model. `verifier` follows Worker when its model is the picker alias; the others follow main when `model` is unset. */
export function resolveRoleModel(config: SubagentsConfig, role: AgentName, ctx: ModelContext, models = availableModelsInScope(ctx)): ResolvedRoleModel {
	const s = config[role];
	if (role === "verifier" && s.model === FOLLOW_WORKER_MODEL) {
		const w = resolveRoleModel(config, "worker", ctx, models);
		return { ...w, thinkingLevel: w.unavailableSelectedRef ? (s.thinking ?? "max") : s.thinking ? clampThinking(w.model, s.thinking) : strongestThinkingLevel(w.model) };
	}
	// `"main"` is the legacy spelling of follow-main kept for existing config files; it is not a provider/id reference.
	const selectedRef = role === "verifier" && s.model === LEGACY_VERIFIER_FOLLOW_MAIN ? undefined : s.model;
	const route = resolveAgentModelRoute({ selectedRef, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
	const model = route.unavailableSelectedRef ? undefined : selectedRef ? findModelByRef(models, route.primaryRef) : ctx.model;
	const thinkingLevel = s.thinking ?? (role === "verifier" ? strongestThinkingLevel(model) : DEFAULT_THINKING_LEVEL);
	return { ref: route.primaryRef, ...(route.unavailableSelectedRef ? { unavailableSelectedRef: route.unavailableSelectedRef } : {}), model, thinkingLevel: route.unavailableSelectedRef ? thinkingLevel : clampThinking(model, thinkingLevel) };
}
export function resolveDispatchModelRoute<T extends { name: string; model?: string }>(
	agent: T, config: SubagentsConfig, ctx: ModelContext, override?: { model?: string; thinking?: ThinkingLevel },
): { agent: T; error?: string; thinkingLevel: ThinkingLevel } {
	if (!(BUILTIN_AGENT_NAMES as readonly string[]).includes(agent.name)) throw new Error(`Unknown subagent role: ${agent.name}`);
	const unavailMsg = (ref: string) => `${agent.name} model ${ref} is unavailable in this session. Dispatch paused; ${unavailableModelHint(ref, ctx)} No main-model ${agent.name} was started.`;
	const ov = cleanRef(override?.model);
	if (ov) {
			// An explicit picker pick may use the main model even when /scoped-models hides it from the registry scope.
		const found = findModelByRef(availableModelsInScope(ctx), ov) ?? (ov === currentModelRef(ctx) ? ctx.model : undefined);
		// With no saved or picked level, a pinned model runs at its strongest thinking for the verifier and the default level otherwise.
		const pref = override?.thinking ?? config[agent.name as AgentName].thinking ?? (agent.name === "verifier" ? strongestThinkingLevel(found) : DEFAULT_THINKING_LEVEL);
		return found ? { agent: { ...agent, model: modelRef(found) }, thinkingLevel: clampThinking(found, pref) } : { agent: { ...agent, model: ov }, thinkingLevel: pref, error: unavailMsg(ov) };
	}
	const r = resolveRoleModel(config, agent.name as AgentName, ctx);
	return { agent: { ...agent, model: r.ref }, thinkingLevel: !r.unavailableSelectedRef && override?.thinking ? clampThinking(r.model, override.thinking) : r.thinkingLevel, ...(r.unavailableSelectedRef ? { error: unavailMsg(r.unavailableSelectedRef) } : {}) };
}
/** Picker entries for one role: Follow main (every role), Follow worker (verifier only), then every in-scope model with the saved one ranked first. */
export function buildModelPickerItems(o: { models: readonly Pick<Model<Api>, "provider" | "id" | "name">[]; configuredRef?: string; mainRef?: string; followWorker?: { workerRef?: string; selected: boolean } }): ModelPickerItem[] {
	const mainRef = cleanRef(o.mainRef), cfgRef = cleanRef(o.configuredRef), workerRef = cleanRef(o.followWorker?.workerRef);
	const byRef = new Map<string, Pick<Model<Api>, "provider" | "id" | "name">>();
	for (const m of o.models) { const ref = modelRef(m); if (!byRef.has(ref)) byRef.set(ref, m); }
	const rank = (ref: string) => (ref === cfgRef ? 0 : o.followWorker && ref === workerRef ? 1 : ref === mainRef ? 2 : 3);
	const items: ModelPickerItem[] = [
		...(o.followWorker ? [{ value: FOLLOW_WORKER_MODEL, label: "Follow worker" + (workerRef ? ` (now ${workerRef})` : ""), saved: o.followWorker.selected }] : []),
		{ value: CURRENT_MAIN_MODEL, label: "Follow main" + (mainRef ? ` (now ${mainRef})` : ""), saved: !cfgRef && !o.followWorker?.selected },
	];
	for (const ref of [...byRef.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
		const m = byRef.get(ref)!, name = m.name.trim();
		const tags = [name && name !== m.id ? name : "", o.followWorker && ref === workerRef ? "worker" : "", ref === mainRef ? "main" : ""].filter(Boolean);
		items.push({ value: ref, label: ref + (tags.length ? " · " + tags.join(" · ") : ""), saved: ref === cfgRef });
	}
	return items;
}
export function describeRoleModels(config: SubagentsConfig, ctx: ModelContext, models = availableModelsInScope(ctx)): Array<{ role: AgentName; label: string; text: string; unavailable: boolean; unavailableRef?: string; inherited?: boolean }> {
	return BUILTIN_AGENT_NAMES.map((role) => {
		const r = resolveRoleModel(config, role, ctx, models);
		// A verifier that merely follows worker inherits Worker's outage; report that once, on the worker row.
		if (r.unavailableSelectedRef) return role === "verifier" && config.verifier.model === FOLLOW_WORKER_MODEL ? { role, label: role, text: `${r.unavailableSelectedRef} [unavailable, follows worker]`, unavailable: true, unavailableRef: r.unavailableSelectedRef, inherited: true } : { role, label: role, text: `${r.unavailableSelectedRef} [unavailable] — ${unavailableModelHint(r.unavailableSelectedRef, ctx)}`, unavailable: true, unavailableRef: r.unavailableSelectedRef };
		const src = role === "verifier" && config.verifier.model === FOLLOW_WORKER_MODEL ? " (follows worker)" : config[role].model && !(role === "verifier" && config.verifier.model === LEGACY_VERIFIER_FOLLOW_MAIN) ? "" : " (follows main)";
		return { role, label: role, text: `${r.ref ?? "Pi default"}${src} · thinking ${r.thinkingLevel}${role === "verifier" && !config.verifier.thinking ? " (strongest)" : ""}`, unavailable: false };
	});
}

export const toolReply = <T>(text: string, details: T, isError = false) => ({
	content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true as const } : {}),
});

// --- Shared TypeBox parameter shorthands ---
export const stringEnum = <const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) => Type.Unsafe<T[number]>(StringEnum(values, options));
export const optEnum = <const T extends readonly string[]>(values: T, description: string) => Type.Optional(stringEnum(values, { description }));
export const reqStr = (description: string) => Type.String({ minLength: 1, pattern: "\\S", description });
export const optStr = (description: string) => Type.Optional(Type.String({ description }));
export const optBool = (description: string) => Type.Optional(Type.Boolean({ description }));
