/** Direct `@mention` prompt routing and leading-`@` autocomplete suggestions for Swarm members and live runs. */
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isLiveThread, statusDisplayState } from "../agents/roles.ts";
import type { SubagentThread } from "../agents/runtime.ts";
import { formatTaskSummary, monitor } from "../core/monitor.ts";
import { DEFAULT_CHANNEL, matchesMemberTarget, normalizeChannelName, normalizeMemberName } from "../swarm/board.ts";
import type { SwarmSnapshot } from "../swarm/controller.ts";

type DirectMentionTarget =
	| { kind: "main"; text: string }
	| { kind: "swarm"; text: string; channel?: string; targetLabel: string }
	| { kind: "run"; runId: number; message: string };

interface MentionRoutingState {
	swarm?: SwarmSnapshot;
	isSwarmRun?: (runId: number) => boolean;
	threads: ReadonlyMap<number, SubagentThread>;
}

const LEADING_MENTION_RE = /^@(#?[a-zA-Z0-9][a-zA-Z0-9-]{0,31})\s+([\s\S]+)$/u;
export const LEADING_TOKEN_RE = /^@(#?[a-zA-Z0-9-]{0,32})$/u;
/** Plain runs that accept a message: steer queued/running runs, or continue a completed one. */
export const isAddressableRun = (t: SubagentThread): boolean =>
	!t.retired && !t.lifecycleOperation && (t.state === "queued" || t.state === "running" || t.state === "completed");

/** Parse a leading `@target <message>` input for zero-turn routing; returns undefined for normal chat or `@file` paths. */
export function parseDirectMention(rawText: string, state: MentionRoutingState): DirectMentionTarget | undefined {
	const trimmed = rawText.trim();
	const match = LEADING_MENTION_RE.exec(trimmed);
	if (!match) return undefined;
	const token = match[1]!, body = match[2]!.trim();
	if (!body) return undefined;
	const lower = token.toLowerCase();
	if (lower === "main") return { kind: "main", text: body };

	if (token.startsWith("#")) {
		const rest = token.slice(1);
		if (/^[1-9]\d*$/u.test(rest)) {
			const runId = Number(rest), thread = Number.isSafeInteger(runId) ? state.threads.get(runId) : undefined;
			if (thread && isAddressableRun(thread) && !state.isSwarmRun?.(runId)) return { kind: "run", runId, message: body };
			return undefined;
		}
		if (state.swarm?.active) {
			const ch = normalizeChannelName(rest), meta = state.swarm.channels[ch];
			if (meta && !meta.archived) return { kind: "swarm", channel: ch, text: ch === DEFAULT_CHANNEL ? `@all ${body}` : `@#${ch} ${body}`, targetLabel: `#${ch}` };
		}
		return undefined;
	}

	if (!state.swarm?.active) return undefined;
	if (lower === "all") return { kind: "swarm", text: `@all ${body}`, targetLabel: "@all" };
	const activeMembers = state.swarm.members.filter((m) => m.state !== "retired");
	const name = normalizeMemberName(token);
	if (activeMembers.some((m) => matchesMemberTarget(name, m.name))) return { kind: "swarm", text: `@${name} ${body}`, targetLabel: `@${name}` };
	return undefined;
}

/** Build `@` autocomplete entries for active Swarm members/channels and live/completed plain runs at line start. */
export function buildMentionSuggestions(prefix: string, state: MentionRoutingState): AutocompleteItem[] {
	if (!LEADING_TOKEN_RE.test(prefix)) return [];
	const query = prefix.slice(1).toLowerCase(), items: AutocompleteItem[] = [];
	const push = (value: string, description: string) => {
		if (!query || value.slice(1).toLowerCase().startsWith(query)) items.push({ value, label: value, description });
	};
	if (state.swarm?.active) {
		for (const m of state.swarm.members) if (m.state !== "retired") push(`@${m.name}`, `swarm ${m.role} · ${m.state}`);
		push("@all", "swarm broadcast to all active members");
		for (const [ch, meta] of Object.entries(state.swarm.channels)) if (ch !== DEFAULT_CHANNEL && !meta.archived) push(`@#${ch}`, `swarm channel${meta.topic ? ` · ${formatTaskSummary(meta.topic, 40, false)}` : ""}`);
	}
	const plainRuns = [...state.threads.values()]
		.filter((t) => isAddressableRun(t) && !state.isSwarmRun?.(t.id))
		.sort((a, b) => (isLiveThread(a) === isLiveThread(b) ? b.id - a.id : isLiveThread(a) ? -1 : 1));
	for (const t of plainRuns.slice(0, 8)) {
		const label = monitor.findRun(t.id)?.label ?? formatTaskSummary(t.task, 36, false);
		push(`@#${t.id}`, `${t.state === "completed" ? "follow-up" : "steer"} · ${t.agentName} · ${statusDisplayState(t)}${label ? ` · ${label}` : ""}`);
	}
	if (items.length > 0) push("@main", "send directly to main model (bypass mention routing)");
	return items;
}
