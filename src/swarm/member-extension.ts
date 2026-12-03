/**
 * Child-only Swarm extension loaded inside Swarm worker and researcher
 * subprocesses via `--extension`.
 *
 * Exposes direct `swarm_post` and `swarm_board` tools backed by the active
 * Swarm's ephemeral temp directory (`PI_SWARM_DIR`) and member identity
 * (`PI_SWARM_MEMBER`). No-ops when those environment variables are absent.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	appendBoardPost,
	DEFAULT_CHANNEL,
	formatBoardPage,
	readBoard,
	readMembersState,
	validateChannelName,
	type BoardPost,
} from "./board.ts";

function parseEnvChannels(raw: string | undefined): string[] {
	const channels = (raw ?? "")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	if (!channels.includes(DEFAULT_CHANNEL)) channels.unshift(DEFAULT_CHANNEL);
	return [...new Set(channels)];
}

function primaryChannelFor(channels: readonly string[]): string {
	return channels.find((channel) => channel !== DEFAULT_CHANNEL) ?? DEFAULT_CHANNEL;
}

export default function (pi: ExtensionAPI): void {
	const swarmDir = process.env.PI_SWARM_DIR?.trim();
	const memberName = process.env.PI_SWARM_MEMBER?.trim().toLowerCase();
	if (!swarmDir || !memberName) return;

	const fallbackChannels = parseEnvChannels(process.env.PI_SWARM_CHANNELS);

	const resolveMemberChannels = async (): Promise<string[]> => {
		const state = await readMembersState(swarmDir);
		const record = state?.members?.[memberName];
		if (record && Array.isArray(record.channels) && record.channels.length > 0) {
			const list = record.channels.map((c) => c.toLowerCase());
			if (!list.includes(DEFAULT_CHANNEL)) list.unshift(DEFAULT_CHANNEL);
			return [...new Set(list)];
		}
		return fallbackChannels;
	};

	pi.registerTool({
		name: "swarm_post",
		label: "Swarm Post",
		description: "Post a concise status update, handoff, or question to the shared Swarm message board. Use @name, @#channel, or @all only to wake the next actor(s). Prefix final results with [done] and blockers with [blocked].",
		promptSnippet: "Post an update or handoff to the shared Swarm message board",
		exposure: "direct",
		executionMode: "sequential",
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		parameters: Type.Object({
			text: Type.String({ minLength: 1, pattern: "\\S", description: "Message text to post to the board." }),
			channel: Type.Optional(Type.String({ description: "Target channel name (default: your primary channel or main)." })),
		}),
		async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: { post?: BoardPost }; isError?: boolean }> {
			const state = await readMembersState(swarmDir);
			const memberChannels = await resolveMemberChannels();
			const channel = params.channel?.trim().toLowerCase() || primaryChannelFor(memberChannels);
			const channelError = validateChannelName(channel);
			if (channelError) {
				return { content: [{ type: "text", text: channelError }], details: {}, isError: true };
			}
			if (state?.channels) {
				const record = state.channels[channel];
				if (!record) {
					const available = Object.entries(state.channels)
						.filter(([, meta]) => !meta.archived)
						.map(([name]) => `#${name}`)
						.join(", ");
					return {
						content: [{ type: "text", text: `Unknown channel "#${channel}". Available channels: ${available || "#main"}.` }],
						details: {},
						isError: true,
					};
				}
				if (record.archived) {
					return {
						content: [{ type: "text", text: `Channel "#${channel}" is archived and read-only.` }],
						details: {},
						isError: true,
					};
				}
			}
			const post = await appendBoardPost(swarmDir, {
				from: memberName,
				text: params.text,
				channel,
			});
			const targets = [
				...(post.all ? ["@all"] : []),
				...post.channelMentions.map((c) => `@#${c}`),
				...post.mentions.map((m) => `@${m}`),
			];
			const receipt = `Posted #${post.seq} in #${post.channel}${targets.length ? ` (mentions: ${targets.join(", ")})` : ""}`;
			return {
				content: [{ type: "text", text: receipt }],
				details: { post },
			};
		},
	});

	pi.registerTool({
		name: "swarm_board",
		label: "Swarm Board",
		description: "Read paginated posts from the shared Swarm message board. Defaults to #main, your subscribed channels, and any cross-channel @mentions targeting you.",
		promptSnippet: "Read paginated posts from the shared Swarm message board",
		exposure: "direct",
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			since: Type.Optional(Type.Integer({ minimum: 0, description: "Read posts strictly after this sequence number." })),
			seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
			channel: Type.Optional(Type.String({ description: 'Filter to one channel, or "*" for all channels.' })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum number of posts to return." })),
		}),
		async execute(_toolCallId, params) {
			const memberChannels = await resolveMemberChannels();
			const result = await readBoard(swarmDir, {
				since: params.since,
				seqs: params.seqs,
				channel: params.channel,
				memberName,
				memberChannels,
				limit: params.limit,
			});
			return {
				content: [{ type: "text", text: formatBoardPage(result) }],
				details: result,
			};
		},
	});
}
