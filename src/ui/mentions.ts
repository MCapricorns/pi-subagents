/** Direct `@#id` prompt routing and leading-`@` autocomplete suggestions for live and completed runs. */
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isLiveThread, statusDisplayState } from "../agents/roles.ts";
import { parseExactRunId, type SubagentThread } from "../agents/runtime.ts";
import { formatTaskSummary, monitor } from "../core/monitor.ts";

type DirectMentionTarget = { kind: "main"; text: string } | { kind: "run"; runId: number; message: string };

const LEADING_MENTION_RE = /^@(#?[a-zA-Z0-9][a-zA-Z0-9-]{0,31})\s+([\s\S]+)$/u;
export const LEADING_TOKEN_RE = /^@(#?[a-zA-Z0-9-]{0,32})$/u;
/** Plain runs that accept a message: steer queued/running runs, or continue a completed one. */
export const isAddressableRun = (t: SubagentThread): boolean =>
	!t.retired && !t.lifecycleOperation && (t.state === "queued" || t.state === "running" || t.state === "completed");

/** Parse a leading `@#<id> <message>` (or `@main <message>`) input for zero-turn routing; returns undefined for normal chat. */
export function parseDirectMention(rawText: string, threads: ReadonlyMap<number, SubagentThread>): DirectMentionTarget | undefined {
	const match = LEADING_MENTION_RE.exec(rawText.trim());
	if (!match) return undefined;
	const token = match[1]!, body = match[2]!.trim();
	if (!body) return undefined;
	if (token.toLowerCase() === "main") return { kind: "main", text: body };
	if (!token.startsWith("#")) return undefined;
	const runId = parseExactRunId(token);
	if (runId === undefined) return undefined;
	const thread = threads.get(runId);
	return thread && isAddressableRun(thread) ? { kind: "run", runId, message: body } : undefined;
}

/** Build `@` autocomplete entries for addressable runs at line start. */
export function buildMentionSuggestions(prefix: string, threads: ReadonlyMap<number, SubagentThread>): AutocompleteItem[] {
	if (!LEADING_TOKEN_RE.test(prefix)) return [];
	const query = prefix.slice(1).toLowerCase(), items: AutocompleteItem[] = [];
	const push = (value: string, description: string) => {
		const key = value.slice(1).toLowerCase();
		if (!query || key.startsWith(query) || (key.startsWith("#") && key.slice(1).startsWith(query))) items.push({ value, label: value, description });
	};
	const runs = [...threads.values()].filter(isAddressableRun)
		.sort((a, b) => (isLiveThread(a) === isLiveThread(b) ? b.id - a.id : isLiveThread(a) ? -1 : 1));
	for (const t of runs.slice(0, 8)) {
		const label = monitor.findRun(t.id)?.label ?? formatTaskSummary(t.task, 36, false);
		push(`@#${t.id}`, `${t.state === "completed" ? "follow-up" : "steer"} · ${t.agentName} · ${statusDisplayState(t)}${label ? ` · ${label}` : ""}`);
	}
	if (runs.length) push("@main", "send directly to main model (bypass mention routing)");
	return items;
}
