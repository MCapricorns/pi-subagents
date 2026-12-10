/** Role settings (v2 config), model routing, capability-aware thinking, and shared TypeBox tool schemas. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, StringEnum, type Api, type Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errnoCode, withManifestMutation, writeJsonAtomically } from "../storage/fs.ts";

const CONFIG_VERSION = 2;
export const BUILTIN_AGENT_NAMES = ["researcher", "worker"] as const;
export type AgentName = (typeof BUILTIN_AGENT_NAMES)[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium", VERIFIER_FOLLOW_MAIN = "main";
export const DEFAULT_MAX_RESULT_LINES = 120, DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const CURRENT_MAIN_MODEL = "__current_main_model__", FOLLOW_WORKER_MODEL = "__follow_worker_model__";

export type SubagentsConfig = { version: typeof CONFIG_VERSION } & Record<AgentName, { model?: string; thinking: ThinkingLevel }> & { verifier?: { model?: string; thinking?: ThinkingLevel } };
export type ConfigInitialization = "created" | "reset" | "replaced-unreadable" | "repaired";
export type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "scopedModels">;
export interface ModelPickerItem { value: string; label: string; saved?: boolean }
export interface AgentModelRouteInput { selectedRef?: string; mainRef?: string; availableRefs?: readonly string[] }
export interface ResolvedAgentModelRoute { primaryRef?: string; unavailableSelectedRef?: string }
export interface ResolvedRoleModel { ref?: string; unavailableSelectedRef?: string; model?: Model<Api>; thinkingLevel: ThinkingLevel }
export interface ResolvedVerifierModel extends ResolvedRoleModel { modelSource: "worker" | "main" | "pinned"; thinkingSource: "strongest" | "configured"; unavailableReason?: "verifier" | "worker" }

export const DEFAULT_AGENT_SETTINGS = Object.freeze({ thinking: DEFAULT_THINKING_LEVEL } as { model?: string; thinking: ThinkingLevel });
export const DEFAULT_CONFIG: Readonly<SubagentsConfig> = { version: CONFIG_VERSION, researcher: DEFAULT_AGENT_SETTINGS, worker: DEFAULT_AGENT_SETTINGS };
export const getConfigPath = (agentDir: string = getAgentDir()): string => join(agentDir, "pi-subagents.json");

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isV2 = (v: unknown): v is Record<string, unknown> => isObj(v) && v.version === CONFIG_VERSION;
const isThinking = (v: unknown): v is ThinkingLevel => typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
const isLegacy = (v: unknown): boolean => isObj(v) && (v.version === 0 || v.version === 1 || (v.version === undefined && ("agentModels" in v || "agentThinkingLevels" in v || "models" in v)));
const cleanRef = (r?: string) => r?.trim() || undefined;
const modelRef = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const parseModelRef = (v: unknown): string | undefined => { if (typeof v !== "string") return undefined; const m = v.trim(), i = m.indexOf("/"); return i > 0 && i < m.length - 1 && !/\s/u.test(m) ? m : undefined; };

export function normalizeConfig(raw: unknown): SubagentsConfig {
	const cfg: SubagentsConfig = { version: CONFIG_VERSION, researcher: { ...DEFAULT_AGENT_SETTINGS }, worker: { ...DEFAULT_AGENT_SETTINGS } };
	if (!isV2(raw)) return cfg;
	for (const role of BUILTIN_AGENT_NAMES) {
		const s = raw[role];
		if (!isObj(s)) continue;
		const m = parseModelRef(s.model);
		if (m) cfg[role].model = m;
		if (isThinking(s.thinking)) cfg[role].thinking = s.thinking;
	}
	if (isObj(raw.verifier)) {
		const m = typeof raw.verifier.model === "string" && raw.verifier.model.trim() === VERIFIER_FOLLOW_MAIN ? VERIFIER_FOLLOW_MAIN : parseModelRef(raw.verifier.model);
		const t = isThinking(raw.verifier.thinking) ? raw.verifier.thinking : undefined;
		if (m || t) cfg.verifier = { ...(m ? { model: m } : {}), ...(t ? { thinking: t } : {}) };
	}
	return cfg;
}
function findV2Error(raw: Record<string, unknown>, cfg: SubagentsConfig, path: string): string | undefined {
	const check = (name: string, sec: unknown, parsed: string | undefined, hint: string) =>
		!isObj(sec) ? `Invalid "${name}" section in ${path}. Fix the file or run /subagents-setup to repair it.`
			: sec.model !== undefined && !parsed ? `Invalid ${name}.model ${JSON.stringify(sec.model)} in ${path}: ${hint}. Fix the file or run /subagents-setup.`
			: sec.thinking !== undefined && !isThinking(sec.thinking) ? `Invalid ${name}.thinking ${JSON.stringify(sec.thinking)} in ${path}: must be one of ${THINKING_LEVELS.join(", ")}. Fix the file or run /subagents-setup.`
			: undefined;
	for (const role of BUILTIN_AGENT_NAMES) { const err = check(role, raw[role], cfg[role].model, "must look like provider/model-id (or omit model to follow main)"); if (err) return err; }
	return raw.verifier === undefined ? undefined : check("verifier", raw.verifier, cfg.verifier?.model, `must look like provider/model-id, "${VERIFIER_FOLLOW_MAIN}", or omit model to follow worker`);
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
		if (isV2(s.raw)) { const norm = normalizeConfig(s.raw); return opts.repair && findV2Error(s.raw, norm, path) ? save(norm, "repaired") : undefined; }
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
	const cfg = normalizeConfig(s.raw), err = findV2Error(s.raw, cfg, path);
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
export const unavailableModelHint = (ref: string, ctx: ModelContext): string =>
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

export function resolveRoleModel(config: SubagentsConfig, role: AgentName, ctx: ModelContext, models = availableModelsInScope(ctx)): ResolvedRoleModel {
	const s = config[role], route = resolveAgentModelRoute({ selectedRef: s.model, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
	const model = route.unavailableSelectedRef ? undefined : s.model ? findModelByRef(models, route.primaryRef) : ctx.model;
	return { ref: route.primaryRef, ...(route.unavailableSelectedRef ? { unavailableSelectedRef: route.unavailableSelectedRef } : {}), model, thinkingLevel: route.unavailableSelectedRef ? s.thinking : clampThinking(model, s.thinking) };
}
export function resolveVerifierModel(config: SubagentsConfig, ctx: ModelContext, models = availableModelsInScope(ctx)): ResolvedVerifierModel {
	const cfgModel = cleanRef(config.verifier?.model), savedThinking = config.verifier?.thinking;
	let ref: string | undefined, model: Model<Api> | undefined, unavail: string | undefined, reason: "verifier" | "worker" | undefined;
	let modelSource: "worker" | "main" | "pinned";
	if (cfgModel === VERIFIER_FOLLOW_MAIN) { modelSource = "main"; ref = currentModelRef(ctx); model = ctx.model; }
	else if (cfgModel) {
		modelSource = "pinned";
		const r = resolveAgentModelRoute({ selectedRef: cfgModel, mainRef: currentModelRef(ctx), availableRefs: models.map(modelRef) });
		ref = r.primaryRef; unavail = r.unavailableSelectedRef;
		if (unavail) reason = "verifier"; else model = findModelByRef(models, ref);
	} else {
		modelSource = "worker";
		const w = resolveRoleModel(config, "worker", ctx, models);
		ref = w.ref; model = w.model; unavail = w.unavailableSelectedRef;
		if (unavail) reason = "worker";
	}
	const thinkingLevel = unavail ? (savedThinking ?? "max") : savedThinking ? clampThinking(model, savedThinking) : strongestThinkingLevel(model);
	return { ref, ...(unavail ? { unavailableSelectedRef: unavail, unavailableReason: reason } : {}), model, thinkingLevel, modelSource, thinkingSource: savedThinking ? "configured" : "strongest" };
}
export function resolveDispatchModelRoute<T extends { name: string; model?: string }>(
	agent: T, config: SubagentsConfig, ctx: ModelContext, override?: { model?: string; thinking?: ThinkingLevel; allowMainModel?: boolean },
): { agent: T; error?: string; thinkingLevel: ThinkingLevel } {
	if (!(BUILTIN_AGENT_NAMES as readonly string[]).includes(agent.name)) throw new Error(`Unknown subagent role: ${agent.name}`);
	const role = agent.name as AgentName, unavailMsg = (ref: string) => `${agent.name} model ${ref} is unavailable in this session. Dispatch paused; ${unavailableModelHint(ref, ctx)} No main-model ${agent.name} was started.`;
	const ov = cleanRef(override?.model);
	if (ov) {
		const found = findModelByRef(availableModelsInScope(ctx), ov) ?? (override?.allowMainModel && ov === currentModelRef(ctx) ? ctx.model : undefined);
		const pref = override?.thinking ?? config[role].thinking;
		return found ? { agent: { ...agent, model: modelRef(found) }, thinkingLevel: clampThinking(found, pref) } : { agent: { ...agent, model: ov }, thinkingLevel: pref, error: unavailMsg(ov) };
	}
	const r = resolveRoleModel(config, role, ctx);
	return { agent: { ...agent, model: r.ref }, thinkingLevel: !r.unavailableSelectedRef && override?.thinking ? clampThinking(r.model, override.thinking) : r.thinkingLevel, ...(r.unavailableSelectedRef ? { error: unavailMsg(r.unavailableSelectedRef) } : {}) };
}
export function buildModelPickerItems(o: { models: readonly Pick<Model<Api>, "provider" | "id" | "name">[]; configuredRef?: string; mainRef?: string; includeFollowWorker?: boolean; workerRef?: string; followWorkerSelected?: boolean; followMainSelected?: boolean }): ModelPickerItem[] {
	const mainRef = cleanRef(o.mainRef), workerRef = cleanRef(o.workerRef), cfgRef = cleanRef(o.configuredRef);
	const byRef = new Map<string, Pick<Model<Api>, "provider" | "id" | "name">>();
	for (const m of o.models) { const ref = modelRef(m); if (!byRef.has(ref)) byRef.set(ref, m); }
	const rank = (ref: string) => (ref === cfgRef ? 0 : o.includeFollowWorker && ref === workerRef ? 1 : ref === mainRef ? 2 : 3);
	const items: ModelPickerItem[] = [
		...(o.includeFollowWorker ? [{ value: FOLLOW_WORKER_MODEL, label: "Follow worker" + (workerRef ? ` (now ${workerRef})` : ""), saved: o.followWorkerSelected ?? (!cfgRef && !o.followMainSelected) }] : []),
		{ value: CURRENT_MAIN_MODEL, label: "Follow main" + (mainRef ? ` (now ${mainRef})` : ""), saved: o.includeFollowWorker ? Boolean(o.followMainSelected) : !cfgRef },
	];
	for (const ref of [...byRef.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
		const m = byRef.get(ref)!, name = m.name.trim();
		const tags = [name && name !== m.id ? name : "", o.includeFollowWorker && ref === workerRef ? "worker" : "", ref === mainRef ? "main" : ""].filter(Boolean);
		items.push({ value: ref, label: ref + (tags.length ? " · " + tags.join(" · ") : ""), saved: ref === cfgRef });
	}
	return items;
}

export function describeRoleModels(config: SubagentsConfig, ctx: ModelContext, models = availableModelsInScope(ctx)): Array<{ role: AgentName | "verifier"; label: string; text: string; unavailable: boolean; unavailableRef?: string; unavailableReason?: "verifier" | "worker" }> {
	const entries: Array<{ role: AgentName | "verifier"; label: string; text: string; unavailable: boolean; unavailableRef?: string; unavailableReason?: "verifier" | "worker" }> = [];
	for (const role of BUILTIN_AGENT_NAMES) {
		const r = resolveRoleModel(config, role, ctx, models);
		if (r.unavailableSelectedRef) entries.push({ role, label: role, text: `${r.unavailableSelectedRef} [unavailable] — ${unavailableModelHint(r.unavailableSelectedRef, ctx)}`, unavailable: true, unavailableRef: r.unavailableSelectedRef });
		else entries.push({ role, label: role, text: `${r.ref ?? "Pi default"}${config[role].model ? "" : " (follows main)"} · thinking ${r.thinkingLevel}`, unavailable: false });
	}
	const v = resolveVerifierModel(config, ctx, models);
	if (v.unavailableSelectedRef) entries.push({ role: "verifier", label: "verifier (Swarm)", text: `${v.unavailableSelectedRef} [unavailable${v.unavailableReason === "worker" ? ", follows worker" : ""}] — ${unavailableModelHint(v.unavailableSelectedRef, ctx)}`, unavailable: true, unavailableRef: v.unavailableSelectedRef, unavailableReason: v.unavailableReason });
	else {
		const src = v.modelSource === "worker" ? " (follows worker)" : v.modelSource === "main" ? " (follows main)" : "";
		entries.push({ role: "verifier", label: "verifier (Swarm)", text: `${v.ref ?? "Pi default"}${src} · thinking ${v.thinkingLevel}${v.thinkingSource === "strongest" ? " (strongest)" : ""}`, unavailable: false });
	}
	return entries;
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
const optInt = (minimum: number, description: string, maximum?: number) => Type.Optional(Type.Integer({ minimum, ...(maximum ? { maximum } : {}), description }));
export const boardReadParams = (d: { channel: string; from: string }) => Type.Object({
	since: optInt(0, "Read posts strictly after this sequence number."),
	seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
	channel: optStr(d.channel), from: optStr(d.from),
	limit: optInt(1, "Maximum number of posts to return.", 100), tail: optInt(1, "Return only the newest N matching posts.", 100),
});
