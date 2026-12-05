/** Independent role settings. Legacy shapes reset to defaults; invalid current files stay untouched until setup repairs them. */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { withManifestMutation, writeJsonAtomically } from "../isolation/manifest-mutation.ts";

const CONFIG_VERSION = 2;
export const BUILTIN_AGENT_NAMES = ["researcher", "worker"] as const;
export type AgentName = (typeof BUILTIN_AGENT_NAMES)[number];
const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVEL_VALUES)[number];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
export const VERIFIER_FOLLOW_MAIN = "main";
export const DEFAULT_MAX_RESULT_LINES = 120;
export const DEFAULT_IDLE_TIMEOUT_SEC = 1800;

interface AgentSettings { model?: string; thinking: ThinkingLevel }
interface VerifierSettings { model?: string; thinking?: ThinkingLevel }
export type SubagentsConfig = { version: typeof CONFIG_VERSION } & Record<AgentName, AgentSettings> & { verifier?: VerifierSettings };
export type ConfigInitialization = "created" | "reset" | "replaced-unreadable" | "repaired";

export const DEFAULT_AGENT_SETTINGS: Readonly<AgentSettings> = Object.freeze({ thinking: DEFAULT_THINKING_LEVEL });
export const DEFAULT_CONFIG: Readonly<SubagentsConfig> = { version: CONFIG_VERSION, researcher: DEFAULT_AGENT_SETTINGS, worker: DEFAULT_AGENT_SETTINGS };

export const getConfigPath = (agentDir: string = getAgentDir()): string => join(agentDir, "pi-subagents.json");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isV2 = (v: unknown): v is Record<string, unknown> => isObj(v) && v.version === CONFIG_VERSION;
const isThinking = (v: unknown): v is ThinkingLevel => typeof v === "string" && (THINKING_LEVEL_VALUES as readonly string[]).includes(v);
const isLegacy = (v: unknown): boolean => isObj(v) && (v.version === 0 || v.version === 1 || (v.version === undefined && ("agentModels" in v || "agentThinkingLevels" in v || "models" in v)));

function parseModelRef(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const m = value.trim(), i = m.indexOf("/");
	return i > 0 && i < m.length - 1 && !/\s/u.test(m) ? m : undefined;
}
const parseVerifierModel = (v: unknown): string | undefined => typeof v !== "string" ? undefined : v.trim() === VERIFIER_FOLLOW_MAIN ? VERIFIER_FOLLOW_MAIN : parseModelRef(v);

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
		const v: VerifierSettings = {};
		const m = parseVerifierModel(raw.verifier.model);
		if (m) v.model = m;
		if (isThinking(raw.verifier.thinking)) v.thinking = raw.verifier.thinking;
		if (v.model || v.thinking) cfg.verifier = v;
	}
	return cfg;
}

function findV2Error(raw: Record<string, unknown>, cfg: SubagentsConfig, path: string): string | undefined {
	const checkSection = (name: string, sec: unknown, parsedModel: string | undefined, modelHint: string): string | undefined => {
		if (!isObj(sec)) return `Invalid "${name}" section in ${path}. Fix the file or run /subagents-setup to repair it.`;
		if (sec.model !== undefined && !parsedModel) return `Invalid ${name}.model ${JSON.stringify(sec.model)} in ${path}: ${modelHint}. Fix the file or run /subagents-setup.`;
		if (sec.thinking !== undefined && !isThinking(sec.thinking)) return `Invalid ${name}.thinking ${JSON.stringify(sec.thinking)} in ${path}: must be one of ${THINKING_LEVEL_VALUES.join(", ")}. Fix the file or run /subagents-setup.`;
		return undefined;
	};
	for (const role of BUILTIN_AGENT_NAMES) if (!isObj(raw[role])) return `Invalid "${role}" section in ${path}. Fix the file or run /subagents-setup to repair it.`;
	for (const role of BUILTIN_AGENT_NAMES) {
		const err = checkSection(role, raw[role], cfg[role].model, "must look like provider/model-id (or omit model to follow main)");
		if (err) return err;
	}
	return raw.verifier === undefined ? undefined
		: checkSection("verifier", raw.verifier, cfg.verifier?.model, `must look like provider/model-id, "${VERIFIER_FOLLOW_MAIN}", or omit model to follow worker`);
}

async function readStoredConfig(path: string): Promise<{ exists: boolean; raw?: unknown; parseError?: boolean }> {
	let text: string;
	try { text = await readFile(path, "utf8"); }
	catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { exists: false }; throw e; }
	try { return { exists: true, raw: JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text) }; }
	catch { return { exists: true, parseError: true }; }
}

export async function initializeConfig(path: string = getConfigPath(), opts: { repair?: boolean } = {}): Promise<ConfigInitialization | undefined> {
	return withManifestMutation(path, async () => {
		const stored = await readStoredConfig(path);
		const resetTo = async (cfg: SubagentsConfig, kind: ConfigInitialization) => { await writeJsonAtomically(path, cfg); return kind; };
		if (!stored.exists) return resetTo(normalizeConfig(undefined), "created");
		if (stored.parseError) return opts.repair ? resetTo(normalizeConfig(undefined), "replaced-unreadable") : undefined;
		if (isV2(stored.raw)) {
			const norm = normalizeConfig(stored.raw);
			return opts.repair && findV2Error(stored.raw, norm, path) ? resetTo(norm, "repaired") : undefined;
		}
		if (isLegacy(stored.raw)) return resetTo(normalizeConfig(undefined), "reset");
		return opts.repair ? resetTo(normalizeConfig(undefined), "replaced-unreadable") : undefined;
	});
}

export async function loadConfig(path: string = getConfigPath()): Promise<SubagentsConfig> {
	const stored = await readStoredConfig(path);
	if (!stored.exists) return normalizeConfig(undefined);
	if (stored.parseError) throw new Error(`Invalid JSON in ${path}. Fix the file or run /subagents-setup to reset it.`);
	const raw = stored.raw;
	if (!isV2(raw)) {
		const ver = isObj(raw) && raw.version !== undefined ? ` (version ${JSON.stringify(raw.version)})` : "";
		throw new Error(`Unsupported or invalid settings in ${path}${ver}. Expected version ${CONFIG_VERSION}; fix the file or run /subagents-setup.`);
	}
	const cfg = normalizeConfig(raw);
	const err = findV2Error(raw, cfg, path);
	if (err) throw new Error(err);
	return cfg;
}

export async function updateConfig(path: string, update: (config: SubagentsConfig) => void): Promise<void> {
	await withManifestMutation(path, async () => {
		const cfg = await loadConfig(path);
		update(cfg);
		await writeJsonAtomically(path, normalizeConfig(cfg));
	});
}

export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
