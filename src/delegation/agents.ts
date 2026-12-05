/** Built-in agent catalog and live-tool resolution against the parent's tool surface. */

import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { BUILTIN_AGENTS } from "./builtin-agents.ts";

export interface AgentConfig { name: string; description: string; tools?: string[]; model?: string; systemPrompt: string }

export const BUILTIN_READ_ONLY_TOOL_NAMES = ["read", "grep", "find", "ls"] as const;
const BUILTIN_RO_SET: ReadonlySet<string> = new Set(BUILTIN_READ_ONLY_TOOL_NAMES);
export const SUBAGENT_TOOL_NAMES = ["subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"] as const;
const SUBAGENT_TOOL_SET = new Set<string>(SUBAGENT_TOOL_NAMES);
const INDIRECT_EXPOSURES: ReadonlySet<string> = new Set(["codemode", "deferred"]);

export type ToolMetadata = Pick<ToolInfo, "name" | "annotations" | "reachesTools"> & {
	exposure?: ToolInfo["exposure"];
	sourceInfo?: Pick<ToolInfo["sourceInfo"], "source">;
};

function isReadOnlyTool(tool: ToolMetadata): boolean {
	if (SUBAGENT_TOOL_SET.has(tool.name) || tool.reachesTools || tool.annotations?.destructiveHint) return false;
	return tool.annotations?.readOnlyHint ?? (BUILTIN_RO_SET.has(tool.name) && (tool.sourceInfo?.source ?? "builtin") === "builtin");
}

/** Resolve a child's tools from the parent's active and callable indirect tools; children stay leaves. */
export function resolveAgentTools(agent: AgentConfig, activeToolNames: readonly string[], toolInfos?: readonly ToolMetadata[]): AgentConfig {
	const active = new Set(activeToolNames.filter((t) => !SUBAGENT_TOOL_SET.has(t)));
	const index = new Map((toolInfos ?? []).map((info) => [info.name, info]));
	const isRO = (name: string) => { const info = index.get(name); return info ? isReadOnlyTool(info) : BUILTIN_RO_SET.has(name); };
	const indirect = [...index.values()]
		.filter((t) => t.exposure && INDIRECT_EXPOSURES.has(t.exposure) && !SUBAGENT_TOOL_SET.has(t.name) && !active.has(t.name))
		.map((t) => t.name)
		.sort();
	const withBuiltins = (names: string[]): string[] => [
		...names,
		...BUILTIN_READ_ONLY_TOOL_NAMES.filter((n) => !names.includes(n) && isRO(n)),
	];
	if (agent.name !== "researcher") return { ...agent, tools: withBuiltins([...active, ...indirect]) };
	const activeNames = [...active];
	const tools = activeNames.filter(isRO);
	if (activeNames.some((t) => index.get(t)?.reachesTools)) tools.push(...indirect.filter(isRO));
	return { ...agent, tools: withBuiltins(tools) };
}

export const loadBuiltinAgents = (): AgentConfig[] => BUILTIN_AGENTS.map((agent) => ({ ...agent }));
export const formatCatalogEntry = (agent: AgentConfig): string => `- ${agent.name}: ${agent.description}`;
