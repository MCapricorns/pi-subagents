/** Role settings and dispatch slots (v3 config), silent upgrades of older files, model routing, capability-aware thinking, and shared TypeBox tool schemas. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, StringEnum, type Api, type Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errnoCode, withManifestMutation, writeJsonAtomically } from "../storage/fs.ts";

const CONFIG_VERSION = 3;
/** Leaf roles a `subagent` run can take. `verifier` is read-only like `researcher` and reviews finished work instead of answering a brief. */
export const BUILTIN_AGENT_NAMES = ["researcher", "worker", "verifier"] as const;
export type AgentName = (typeof BUILTIN_AGENT_NAMES)[number];
/** Roles that may never edit: their tools are filtered down to what the session marks read-only. */
export const READ_ONLY_AGENT_NAMES: readonly AgentName[] = ["researcher", "verifier"];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
export const DEFAULT_MAX_RESULT_LINES = 120, DEFAULT_IDLE_TIMEOUT_SEC = 1800;
/** Dispatch slots: how many subagent runs execute at once and the most tasks one `subagent({ tasks })` call accepts. */
export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 8, MAX_CONCURRENT_SUBAGENTS_LIMIT = 32;
export const CURRENT_MAIN_MODEL = "__current_main_model__", FOLLOW_WORKER_MODEL = "__follow_worker_model__";
/** Legacy spelling of "follow main" for the verifier section; kept so existing config files keep loading. */
export const LEGACY_VERIFIER_FOLLOW_MAIN = "main";

/** `thinking` omitted (verifier only) means "this model's strongest level", re-evaluated whenever the model changes. */
type RoleSettings = { model?: string; thinking?: ThinkingLevel };
/** `verifier.model` also accepts the picker alias `FOLLOW_WORKER_MODEL` (default: Worker's model at its strongest thinking). `maxConcurrent` is the dispatch slot limit in effect. */
export type SubagentsConfig = { version: typeof CONFIG_VERSION; maxConcurrent: number } & Record<AgentName, RoleSettings>;
/** How `initializeConfig` changed the file. An older release's file is `upgraded` in place, keeping every setting this release still reads, and that is never announced. */
export type ConfigInitialization = "created" | "upgraded" | "replaced-unreadable" | "repaired";
export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">;
export interface ModelPickerItem { value: string; label: string; saved?: boolean }
export interface AgentModelRouteInput { selectedRef?: string; mainRef?: string; availableRefs?: readonly string[] }
export interface ResolvedAgentModelRoute { primaryRef?: string; unavailableSelectedRef?: string }
interface ResolvedRoleModel { ref?: string; unavailableSelectedRef?: string; model?: Model<Api>; thinkingLevel: ThinkingLevel }

const DEFAULT_AGENT_SETTINGS: Readonly<RoleSettings> = Object.freeze({ thinking: DEFAULT_THINKING_LEVEL });
const DEFAULT_VERIFIER_SETTINGS: Readonly<RoleSettings> = Object.freeze({ model: FOLLOW_WORKER_MODEL });
const DEFAULT_ROLE_SETTINGS: Record<AgentName, Readonly<RoleSettings>> = { researcher: DEFAULT_AGENT_SETTINGS, worker: DEFAULT_AGENT_SETTINGS, verifier: DEFAULT_VERIFIER_SETTINGS };
export const defaultRoleSettings = (role: AgentName): RoleSettings => ({ ...DEFAULT_ROLE_SETTINGS[role] });
export const DEFAULT_CONFIG: Readonly<SubagentsConfig> = { version: CONFIG_VERSION, maxConcurrent: DEFAULT_MAX_CONCURRENT_SUBAGENTS, ...DEFAULT_ROLE_SETTINGS };
export const getConfigPath = (agentDir: string = getAgentDir()): string => join(agentDir, "pi-subagents.json");

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCurrent = (v: unknown): v is Record<string, unknown> => isObj(v) && v.version === CONFIG_VERSION;
/** Written by an older release: no version number, or one below the current schema. A non-object file, a malformed version, or a newer one is not older; it is reported and never rewritten. */
const isOlder = (v: unknown): v is Record<string, unknown> => isObj(v) && (v.version === undefined || (typeof v.version === "number" && v.version < CONFIG_VERSION));
export const isAgentName = (v: unknown): v is AgentName => typeof v === "string" && (BUILTIN_AGENT_NAMES as readonly string[]).includes(v);
export const isThinkingLevel = (v: unknown): v is ThinkingLevel => typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
/** A whole number of slots from 1 up to MAX_CONCURRENT_SUBAGENTS_LIMIT, which clamps larger values; anything else means the default. */
const parseMaxConcurrent = (v: unknown): number => typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_CONCURRENT_SUBAGENTS_LIMIT) : DEFAULT_MAX_CONCURRENT_SUBAGENTS;
const cleanRef = (r?: string) => r?.trim() || undefined;
const modelRef = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const parseModelRef = (v: unknown): string | undefined => { if (typeof v !== "string") return undefined; const m = v.trim(), i = m.indexOf("/"); return i > 0 && i < m.length - 1 && !/\s/u.test(m) ? m : undefined; };
/** Verifier-only model aliases; every other role follows main by omitting `model`. */
const parseVerifierModel = (v: unknown): string | undefined => v === FOLLOW_WORKER_MODEL || v === LEGACY_VERIFIER_FOLLOW_MAIN ? v as string : parseModelRef(v);

/** The current shape of a current or older object-shaped file: recognized settings carry over and everything else takes its default. Anything else, including a newer release's file, yields the defaults. */
export function normalizeConfig(raw: unknown): SubagentsConfig {
	const cfg: SubagentsConfig = { version: CONFIG_VERSION, maxConcurrent: DEFAULT_MAX_CONCURRENT_SUBAGENTS, ...Object.fromEntries(BUILTIN_AGENT_NAMES.map((r) => [r, defaultRoleSettings(r)])) as { [K in AgentName]: RoleSettings } };
	if (!isCurrent(raw) && !isOlder(raw)) return cfg;
	cfg.maxConcurrent = parseMaxConcurrent(raw.maxConcurrent);
	for (const role of BUILTIN_AGENT_NAMES) {
		const s = raw[role];
		if (!isObj(s)) continue;
		const m = role === "verifier" ? parseVerifierModel(s.model) : parseModelRef(s.model);
		if (m) cfg[role].model = m;
		if (isThinkingLevel(s.thinking)) cfg[role].thinking = s.thinking;
		else if (role !== "verifier") cfg[role].thinking = DEFAULT_THINKING_LEVEL;
		else delete cfg[role].thinking;
	}
	return cfg;
}
function findConfigError(raw: Record<string, unknown>, path: string): string | undefined {
	const hint = (role: AgentName) => role === "verifier" ? `must look like provider/model-id, "${FOLLOW_WORKER_MODEL}", or omit model to follow worker` : "must look like provider/model-id (or omit model to follow main)";
	// An absent role section takes that role's default at any version, so an older file without role sections upgrades cleanly; a section that is present must be well-formed.
	const check = (name: AgentName, parsed: string | undefined) => {
		const sec = raw[name];
		if (sec === undefined) return undefined;
		if (!isObj(sec)) return `Invalid "${name}" section in ${path}. Fix the file or run /subagents-setup to repair it.`;
		return sec.model !== undefined && !parsed ? `Invalid ${name}.model ${JSON.stringify(sec.model)} in ${path}: ${hint(name)}. Fix the file or run /subagents-setup.`
			: sec.thinking !== undefined && !isThinkingLevel(sec.thinking) ? `Invalid ${name}.thinking ${JSON.stringify(sec.thinking)} in ${path}: must be one of ${THINKING_LEVELS.join(", ")}. Fix the file or run /subagents-setup.`
			: undefined;
	};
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
type ConfigState = { kind: "missing" } | { kind: "broken"; error: string } | { kind: "ready"; cfg: SubagentsConfig; error?: string; stale: boolean };
/** Reads and validates the file without writing. `stale` marks an older release's file, or a current one that does not store the slot limit in effect; the next writer brings either up to date. */
async function inspectConfig(path: string): Promise<ConfigState> {
	const s = await readStoredConfig(path);
	if (!s.exists) return { kind: "missing" };
	if (s.parseError) return { kind: "broken", error: `Invalid JSON in ${path}. Fix the file or run /subagents-setup to reset it.` };
	if (!isCurrent(s.raw) && !isOlder(s.raw)) {
		const ver = isObj(s.raw) && s.raw.version !== undefined ? ` (version ${JSON.stringify(s.raw.version)})` : "";
		return { kind: "broken", error: `Unsupported or invalid settings in ${path}${ver}. Expected version ${CONFIG_VERSION}; fix the file or run /subagents-setup.` };
	}
	const cfg = normalizeConfig(s.raw), error = findConfigError(s.raw, path);
	return { kind: "ready", cfg, ...(error ? { error } : {}), stale: !isCurrent(s.raw) || s.raw.maxConcurrent !== cfg.maxConcurrent };
}
export function initializeConfig(path: string = getConfigPath(), opts: { repair?: boolean } = {}): Promise<ConfigInitialization | undefined> {
	return withManifestMutation(path, async () => {
		const save = async (cfg: SubagentsConfig, kind: ConfigInitialization) => { await writeJsonAtomically(path, cfg); return kind; };
		const s = await inspectConfig(path);
		if (s.kind === "missing") return save(normalizeConfig(undefined), "created");
		if (s.kind === "broken") return opts.repair ? save(normalizeConfig(undefined), "replaced-unreadable") : undefined;
		if (s.error) return opts.repair ? save(s.cfg, "repaired") : undefined;
		return s.stale ? save(s.cfg, "upgraded") : undefined;
	});
}
/**
 * Current settings for dispatch. An older release's file is upgraded in place without announcing it; invalid JSON, a newer version,
 * and malformed role values still fail closed. Nothing is created here: a missing file yields the defaults until setup or an edit stores them.
 */
export async function loadConfig(path: string = getConfigPath()): Promise<SubagentsConfig> {
	const s = await inspectConfig(path);
	if (s.kind === "missing") return normalizeConfig(undefined);
	if (s.kind === "broken" || s.error) throw new Error(s.error);
	if (!s.stale) return s.cfg;
	// Best-effort: the settings in memory are already current, so a file that cannot be rewritten now is upgraded by a later load instead of pausing dispatch.
	const settled = await withManifestMutation(path, async () => {
		// Re-read under the lock so a concurrent writer's newer content is never overwritten with what this reader saw first.
		const again = await inspectConfig(path);
		if (again.kind === "ready" && !again.error && again.stale) await writeJsonAtomically(path, again.cfg);
		return again;
	}).catch(() => undefined);
	return settled?.kind === "ready" && !settled.error ? settled.cfg : s.cfg;
}
export const updateConfig = (path: string, update: (config: SubagentsConfig) => void): Promise<void> =>
	withManifestMutation(path, async () => {
		const s = await inspectConfig(path), error = s.kind === "broken" ? s.error : s.kind === "ready" ? s.error : undefined;
		if (error) throw new Error(error);
		const cfg = s.kind === "ready" ? s.cfg : normalizeConfig(undefined);
		update(cfg); await writeJsonAtomically(path, normalizeConfig(cfg));
	});

// --- Model routing & capability-aware thinking ---
export const currentModelRef = (ctx: Pick<ModelContext, "model">): string | undefined => (ctx.model ? modelRef(ctx.model) : undefined);
export function availableModelsInScope(ctx: ModelContext): readonly Model<Api>[] {
	const models = ctx.modelRegistry.getAvailable();
	if (!ctx.scopedModels.length) return models;
	const scoped = new Set(ctx.scopedModels.map((e) => modelRef(e.model)));
	return models.filter((m) => scoped.has(modelRef(m)));
}
export const findModelByRef = (models: readonly Model<Api>[], ref?: string): Model<Api> | undefined => { const n = cleanRef(ref); return n ? models.find((m) => modelRef(m) === n) : undefined; };
const unavailableModelHint = (ref: string, ctx: ModelContext): string => {
	if (ctx.scopedModels.length > 0 && findModelByRef(ctx.modelRegistry.getAvailable(), ref)) return "it is excluded by /scoped-models. Update /scoped-models or run /subagents-setup to pick another model.";
	const slash = ref.indexOf("/"), id = slash > 0 ? ref.slice(slash + 1) : "";
	const alternatives = id ? [...new Set(availableModelsInScope(ctx).filter((m) => m.id === id && modelRef(m) !== ref).map(modelRef))].sort() : [];
	return alternatives.length
		? `a model with the same id is available as ${alternatives.slice(0, 2).map((alt) => `\`${alt}\``).join(" or ")}; pick it in /subagents-setup or pass that exact ref.`
		: "sign in with /login, check your API key or /scoped-models, or run /subagents-setup to pick another model.";
};
export function resolveAgentModelRoute(input: AgentModelRouteInput): ResolvedAgentModelRoute {
	const sel = cleanRef(input.selectedRef), avail = input.availableRefs ? new Set(input.availableRefs.map((r) => r.trim()).filter(Boolean)) : undefined;
	const ok = sel && (!avail || avail.has(sel)) ? sel : undefined;
	return { primaryRef: sel ? ok : cleanRef(input.mainRef), ...(sel && !ok ? { unavailableSelectedRef: sel } : {}) };
}
export const supportedThinkingLevels = (m?: Model<Api>): ThinkingLevel[] => (m ? (getSupportedThinkingLevels(m) as ThinkingLevel[]) : []);
export const strongestThinkingLevel = (m?: Model<Api>): ThinkingLevel => (m ? (clampThinkingLevel(m, "max") as ThinkingLevel) : "max");
const clampThinking = (m: Model<Api> | undefined, t: ThinkingLevel): ThinkingLevel => (m ? (clampThinkingLevel(m, t) as ThinkingLevel) : t);
/** Effective thinking level when `role` runs on `model`, applying an optional `override` and clamping to `model`'s capabilities. */
export const effectiveRoleThinking = (config: SubagentsConfig, role: AgentName, m?: Model<Api>, override?: ThinkingLevel): ThinkingLevel =>
	clampThinking(m, override ?? config[role].thinking ?? (role === "verifier" ? strongestThinkingLevel(m) : DEFAULT_THINKING_LEVEL));

/** Resolve one role's model. `verifier` follows Worker when its model is the picker alias; the others follow main when `model` is unset. */
export function resolveRoleModel(config: SubagentsConfig, role: AgentName, ctx: ModelContext, models = availableModelsInScope(ctx)): ResolvedRoleModel {
	const s = config[role];
	if (role === "verifier" && s.model === FOLLOW_WORKER_MODEL) {
		const w = resolveRoleModel(config, "worker", ctx, models);
		return { ...w, thinkingLevel: effectiveRoleThinking(config, "verifier", w.unavailableSelectedRef ? undefined : w.model) };
	}
	// `"main"` is the legacy spelling of follow-main kept for existing config files; it is not a provider/id reference.
	const selectedRef = role === "verifier" && s.model === LEGACY_VERIFIER_FOLLOW_MAIN ? undefined : s.model;
	const route = resolveAgentModelRoute({ selectedRef, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
	const model = route.unavailableSelectedRef ? undefined : selectedRef ? findModelByRef(models, route.primaryRef) : ctx.model;
	return { ref: route.primaryRef, ...(route.unavailableSelectedRef ? { unavailableSelectedRef: route.unavailableSelectedRef } : {}), model, thinkingLevel: effectiveRoleThinking(config, role, model) };
}
export function resolveDispatchModelRoute<T extends { name: string; model?: string }>(
	agent: T, config: SubagentsConfig, ctx: ModelContext, override?: { model?: string; thinking?: ThinkingLevel },
): { agent: T; error?: string; thinkingLevel: ThinkingLevel } {
	if (!isAgentName(agent.name)) throw new Error(`Unknown subagent role: ${agent.name}`);
	const unavailMsg = (ref: string) => `${agent.name} model ${ref} is unavailable in this session. Dispatch paused; ${unavailableModelHint(ref, ctx)} No main-model ${agent.name} was started.`;
	const ov = cleanRef(override?.model);
	if (ov) {
		// An explicit picker pick may use the main model even when /scoped-models hides it from the registry scope.
		const found = findModelByRef(availableModelsInScope(ctx), ov) ?? (ov === currentModelRef(ctx) ? ctx.model : undefined);
		const thinkingLevel = effectiveRoleThinking(config, agent.name, found, override?.thinking);
		return found ? { agent: { ...agent, model: modelRef(found) }, thinkingLevel } : { agent: { ...agent, model: ov }, thinkingLevel, error: unavailMsg(ov) };
	}
	const r = resolveRoleModel(config, agent.name, ctx);
	return { agent: { ...agent, model: r.ref }, thinkingLevel: r.thinkingLevel, ...(r.unavailableSelectedRef ? { error: unavailMsg(r.unavailableSelectedRef) } : {}) };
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
/** Picker items for one configured role (treating both `FOLLOW_WORKER_MODEL` and `LEGACY_VERIFIER_FOLLOW_MAIN` as follow aliases rather than pinned refs). */
export function buildRoleModelPickerItems(config: SubagentsConfig, role: AgentName, ctx: ModelContext, models = availableModelsInScope(ctx)): ModelPickerItem[] {
	const raw = config[role].model, isV = role === "verifier";
	const configuredRef = raw === FOLLOW_WORKER_MODEL || (isV && raw === LEGACY_VERIFIER_FOLLOW_MAIN) ? undefined : raw;
	return buildModelPickerItems({
		models, configuredRef, mainRef: currentModelRef(ctx),
		...(isV ? { followWorker: { workerRef: resolveRoleModel(config, "worker", ctx, models).ref, selected: raw === FOLLOW_WORKER_MODEL } } : {}),
	});
}
export function describeRoleModels(config: SubagentsConfig, ctx: ModelContext, models = availableModelsInScope(ctx)): Array<{ role: AgentName; text: string; unavailable: boolean; unavailableRef?: string; inherited?: boolean }> {
	return BUILTIN_AGENT_NAMES.map((role) => {
		const r = resolveRoleModel(config, role, ctx, models);
		// A verifier that merely follows worker inherits Worker's outage; report that once, on the worker row.
		if (r.unavailableSelectedRef) return role === "verifier" && config.verifier.model === FOLLOW_WORKER_MODEL ? { role, text: `${r.unavailableSelectedRef} [unavailable, follows worker]`, unavailable: true, unavailableRef: r.unavailableSelectedRef, inherited: true } : { role, text: `${r.unavailableSelectedRef} [unavailable] — ${unavailableModelHint(r.unavailableSelectedRef, ctx)}`, unavailable: true, unavailableRef: r.unavailableSelectedRef };
		const src = role === "verifier" && config.verifier.model === FOLLOW_WORKER_MODEL ? " (follows worker)" : config[role].model && !(role === "verifier" && config.verifier.model === LEGACY_VERIFIER_FOLLOW_MAIN) ? "" : " (follows main)";
		return { role, text: `${r.ref ?? "Pi default"}${src} · thinking ${r.thinkingLevel}${role === "verifier" && !config.verifier.thinking ? " (strongest)" : ""}`, unavailable: false };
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
