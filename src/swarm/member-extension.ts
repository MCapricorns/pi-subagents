/** Child-only Swarm extension exposing model-only `swarm_post`, `swarm_board`, and depth-1 `swarm_spawn`. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errorMessage } from "../storage/fs.ts";
import { boardReadParams, optEnum, optStr, reqStr } from "../core/config.ts";
import {
	appendBoardPost, assertChannelWritable, DEFAULT_CHANNEL, findInvalidMentionWarnings, formatBoardPage,
	normalizeChannelName, normalizeMemberName, primaryChannelFor, readBoard, readMembersState,
	SWARM_HELPER_TOOL_NAME, validateMemberName, writeSpawnRequest, type BoardPost, type SwarmMembersState, type SwarmSpawnRequest,
} from "./board.ts";

type ToolResult<D> = { content: Array<{ type: "text"; text: string }>; details: D; isError?: boolean };
const normalizeChannels = (raw: readonly string[]): string[] => { const l = raw.map(normalizeChannelName).filter(Boolean); return [...new Set(l.includes(DEFAULT_CHANNEL) ? l : [DEFAULT_CHANNEL, ...l])]; };
const channelsFromState = (s: SwarmMembersState | undefined, m: string, fb: readonly string[]): string[] =>
	Array.isArray(s?.members?.[m]?.channels) && s!.members[m]!.channels.length > 0 ? normalizeChannels(s!.members[m]!.channels) : [...fb];
const ann = (readOnlyHint: boolean, openWorldHint = false) => ({ readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint, openWorldHint });
const toolOk = <D>(text: string, details: D): ToolResult<D> => ({ content: [{ type: "text", text }], details });
const toolErr = (text: string): ToolResult<Record<string, never>> => ({ content: [{ type: "text", text }], details: {}, isError: true });
const safeExec = <P, D>(fn: (params: P) => Promise<ToolResult<D>>) => async (_id: string, params: P): Promise<ToolResult<D | Record<string, never>>> => { try { return await fn(params); } catch (err) { return toolErr(errorMessage(err)); } };

export default function (pi: ExtensionAPI): void {
	const swarmDir = process.env.PI_SWARM_DIR?.trim(), memberName = process.env.PI_SWARM_MEMBER?.trim().toLowerCase();
	if (!swarmDir || !memberName) return;
	const fallback = normalizeChannels((process.env.PI_SWARM_CHANNELS ?? "").split(","));

	pi.registerTool({
		name: "swarm_post", label: "Swarm Post", exposure: "model-only", executionMode: "sequential", annotations: ann(false),
		description: "Post a concise status update, handoff, or question to the shared Swarm message board. Use @name, @#channel, or @all only to wake the next actor(s). Prefix final results with [done] and blockers with [blocked].",
		promptSnippet: "Post an update or handoff to the shared Swarm message board",
		parameters: Type.Object({ text: reqStr("Message text to post to the board."), channel: optStr("Target channel name (default: your primary channel or main).") }),
		execute: safeExec(async (params): Promise<ToolResult<{ post?: BoardPost; warnings?: string[] }>> => {
			const state = await readMembersState(swarmDir);
			const channel = assertChannelWritable(params.channel?.trim() ? params.channel : primaryChannelFor(channelsFromState(state, memberName, fallback), state?.channels), state?.channels);
			const post = await appendBoardPost(swarmDir, { from: memberName, text: params.text, channel });
			const targets = [...(post.all ? ["@all"] : []), ...post.channelMentions.map((c) => `@#${c}`), ...post.mentions.map((m) => `@${m}`)];
			const warnings = state ? findInvalidMentionWarnings(post, { members: Object.values(state.members ?? {}), channels: state.channels ?? {} }) : [];
			return toolOk(`Posted #${post.seq} in #${post.channel}${targets.length ? ` (mentions: ${targets.join(", ")})` : ""}${warnings.length ? `\nWarning: ${warnings.join("; ")}.` : ""}`, { post, ...(warnings.length ? { warnings } : {}) });
		}),
	});

	pi.registerTool({
		name: "swarm_board", label: "Swarm Board", exposure: "model-only", executionMode: "parallel", annotations: ann(true),
		description: "Read paginated posts from the shared Swarm message board. Defaults to #main, your subscribed channels, and any cross-channel @mentions targeting you.",
		promptSnippet: "Read paginated posts from the shared Swarm message board",
		parameters: boardReadParams({ channel: 'Filter to one channel, or "*" for all channels.', from: "Filter to posts authored by one member or coordinator." }),
		execute: safeExec(async (params) => {
			const memberChannels = channelsFromState(await readMembersState(swarmDir), memberName, fallback);
			const channel = params.channel ? normalizeChannelName(params.channel) : undefined, from = params.from ? normalizeMemberName(params.from) : undefined;
			const result = await readBoard(swarmDir, { ...params, channel, from, memberName, memberChannels });
			return toolOk(formatBoardPage(result, { channel, from }), result);
		}),
	});

	if (process.env.PI_SWARM_ALLOW_HELPERS !== "1") return;
	pi.registerTool({
		name: SWARM_HELPER_TOOL_NAME, label: "Swarm Spawn Helper", exposure: "model-only", executionMode: "sequential", annotations: ann(false, true),
		description: "Request a bounded helper (researcher or disjoint worker) in this Swarm. Helpers cannot spawn further helpers and report back to you on the board.",
		promptSnippet: "Spawn a bounded helper (researcher or disjoint worker) inside this Swarm",
		parameters: Type.Object({ name: reqStr("Helper member name (lowercase letters, digits, hyphens)."), role: optEnum(["researcher", "worker"] as const, 'Helper role (default: "researcher").'), brief: reqStr("Self-contained brief including Owned paths (for worker), acceptance criteria, and reporting back to you."), isolation: optEnum(["shared", "worktree"] as const, "Optional isolation for worker helpers (default: auto worktree).") }),
		execute: safeExec(async (params): Promise<ToolResult<{ request?: SwarmSpawnRequest }>> => {
			const helperName = normalizeMemberName(params.name), nameErr = validateMemberName(helperName), role = params.role ?? "researcher";
			if (nameErr) return toolErr(nameErr);
			if (role !== "worker" && params.isolation === "worktree") return toolErr("worktree isolation is only available for worker helpers.");
			const request = await writeSpawnRequest(swarmDir, { from: memberName, name: helperName, role, brief: params.brief.trim(), ...(role === "worker" && params.isolation ? { isolation: params.isolation } : {}) });
			return toolOk(`Requested helper @${request.name} [${request.role}] (id ${request.id}). Continue disjoint work or finish your turn; parent Swarm launches it and wakes @${memberName} when @${request.name} posts back.`, { request });
		}),
	});
}
