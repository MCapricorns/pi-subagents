/** Child-only Swarm extension exposing `swarm_post`, `swarm_board`, and depth-1 `swarm_spawn`. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { stringEnum } from "../configuration/schema.ts";
import {
	appendBoardPost, DEFAULT_CHANNEL, findInvalidMentionWarnings, formatBoardPage, normalizeChannelName,
	normalizeMemberName, primaryChannelFor, readBoard, readMembersState, SWARM_HELPER_TOOL_NAME,
	validateChannelName, validateMemberName, writeSpawnRequest, type BoardPost, type SwarmMembersState, type SwarmSpawnRequest,
} from "./board.ts";

type ToolResult<D> = { content: Array<{ type: "text"; text: string }>; details: D; isError?: boolean };
const normalizeChannels = (raw: readonly string[]): string[] => {
	const list = raw.map(normalizeChannelName).filter(Boolean);
	return [...new Set(list.includes(DEFAULT_CHANNEL) ? list : [DEFAULT_CHANNEL, ...list])];
};
const channelsFromState = (state: SwarmMembersState | undefined, member: string, fallback: readonly string[]): string[] => {
	const ch = state?.members?.[member]?.channels;
	return Array.isArray(ch) && ch.length > 0 ? normalizeChannels(ch) : [...fallback];
};
const ann = (readOnlyHint: boolean, openWorldHint = false) => ({ readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint, openWorldHint });
const toolOk = <D>(text: string, details: D): ToolResult<D> => ({ content: [{ type: "text", text }], details });
const toolErr = (text: string): ToolResult<Record<string, never>> => ({ content: [{ type: "text", text }], details: {}, isError: true });
const reqStr = (description: string) => Type.String({ minLength: 1, pattern: "\\S", description });
const optStr = (description: string) => Type.Optional(Type.String({ description }));
const optInt = (minimum: number, description: string, maximum?: number) => Type.Optional(Type.Integer({ minimum, ...(maximum ? { maximum } : {}), description }));

export default function (pi: ExtensionAPI): void {
	const swarmDir = process.env.PI_SWARM_DIR?.trim();
	const memberName = process.env.PI_SWARM_MEMBER?.trim().toLowerCase();
	if (!swarmDir || !memberName) return;
	const fallback = normalizeChannels((process.env.PI_SWARM_CHANNELS ?? "").split(","));

	pi.registerTool({
		name: "swarm_post", label: "Swarm Post", exposure: "direct", executionMode: "sequential", annotations: ann(false),
		description: "Post a concise status update, handoff, or question to the shared Swarm message board. Use @name, @#channel, or @all only to wake the next actor(s). Prefix final results with [done] and blockers with [blocked].",
		promptSnippet: "Post an update or handoff to the shared Swarm message board",
		parameters: Type.Object({ text: reqStr("Message text to post to the board."), channel: optStr("Target channel name (default: your primary channel or main).") }),
		async execute(_id, params): Promise<ToolResult<{ post?: BoardPost; warnings?: string[] }>> {
			const state = await readMembersState(swarmDir);
			const channel = params.channel?.trim() ? normalizeChannelName(params.channel) : primaryChannelFor(channelsFromState(state, memberName, fallback), state?.channels);
			const channelErr = validateChannelName(channel);
			if (channelErr) return toolErr(channelErr);
			if (state?.channels) {
				const rec = state.channels[channel];
				if (!rec) return toolErr(`Unknown channel "#${channel}". Available channels: ${Object.entries(state.channels).filter(([, m]) => !m.archived).map(([n]) => `#${n}`).join(", ") || "#main"}.`);
				if (rec.archived) return toolErr(`Channel "#${channel}" is archived and read-only.`);
			}
			const post = await appendBoardPost(swarmDir, { from: memberName, text: params.text, channel });
			const targets = [...(post.all ? ["@all"] : []), ...post.channelMentions.map((c) => `@#${c}`), ...post.mentions.map((m) => `@${m}`)];
			const warnings = state ? findInvalidMentionWarnings(post, { members: Object.values(state.members ?? {}), channels: state.channels ?? {} }) : [];
			return toolOk(`Posted #${post.seq} in #${post.channel}${targets.length ? ` (mentions: ${targets.join(", ")})` : ""}${warnings.length ? `\nWarning: ${warnings.join("; ")}.` : ""}`, { post, ...(warnings.length ? { warnings } : {}) });
		},
	});

	pi.registerTool({
		name: "swarm_board", label: "Swarm Board", exposure: "direct", executionMode: "parallel", annotations: ann(true),
		description: "Read paginated posts from the shared Swarm message board. Defaults to #main, your subscribed channels, and any cross-channel @mentions targeting you.",
		promptSnippet: "Read paginated posts from the shared Swarm message board",
		parameters: Type.Object({
			since: optInt(0, "Read posts strictly after this sequence number."),
			seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
			channel: optStr('Filter to one channel, or "*" for all channels.'),
			from: optStr("Filter to posts authored by one member or coordinator."),
			limit: optInt(1, "Maximum number of posts to return.", 100),
			tail: optInt(1, "Return only the newest N matching posts.", 100),
		}),
		async execute(_id, params) {
			const memberChannels = channelsFromState(await readMembersState(swarmDir), memberName, fallback);
			const channel = params.channel ? normalizeChannelName(params.channel) : undefined;
			const from = params.from ? normalizeMemberName(params.from) : undefined;
			const result = await readBoard(swarmDir, { ...params, channel, from, memberName, memberChannels });
			return toolOk(formatBoardPage(result, { channel, from }), result);
		},
	});

	if (process.env.PI_SWARM_ALLOW_HELPERS !== "1") return;
	pi.registerTool({
		name: SWARM_HELPER_TOOL_NAME, label: "Swarm Spawn Helper", exposure: "direct", executionMode: "sequential", annotations: ann(false, true),
		description: "Request a bounded helper (researcher or disjoint worker) in this Swarm. Helpers cannot spawn further helpers and report back to you on the board.",
		promptSnippet: "Spawn a bounded helper (researcher or disjoint worker) inside this Swarm",
		parameters: Type.Object({
			name: reqStr("Helper member name (lowercase letters, digits, hyphens)."),
			role: Type.Optional(stringEnum(["researcher", "worker"] as const, { description: 'Helper role (default: "researcher").' })),
			brief: reqStr("Self-contained brief including Owned paths (for worker), acceptance criteria, and reporting back to you."),
			isolation: Type.Optional(stringEnum(["shared", "worktree"] as const, { description: "Optional isolation for worker helpers (default: auto worktree)." })),
		}),
		async execute(_id, params): Promise<ToolResult<{ request?: SwarmSpawnRequest }>> {
			const helperName = normalizeMemberName(params.name);
			const nameErr = validateMemberName(helperName);
			if (nameErr) return toolErr(nameErr);
			const role = params.role ?? "researcher";
			if (role !== "worker" && params.isolation === "worktree") return toolErr("worktree isolation is only available for worker helpers.");
			const request = await writeSpawnRequest(swarmDir, {
				from: memberName, name: helperName, role, brief: params.brief.trim(),
				...(role === "worker" && params.isolation ? { isolation: params.isolation } : {}),
			});
			return toolOk(`Requested helper @${request.name} [${request.role}] (id ${request.id}). Continue disjoint work or finish your turn; parent Swarm launches it and wakes @${memberName} when @${request.name} posts back.`, { request });
		},
	});
}
