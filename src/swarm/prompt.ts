/**
 * Swarm coordinator and member system-prompt builders.
 *
 * While Swarm mode is active, `<swarm>` replaces `<subagents>` and
 * `<subagent_leases>` in `before_agent_start` so the two orchestration
 * contracts never compete. `<subagent_orchestration>` remains installed so the
 * coordinator can see configured role models.
 */

import { ORCHESTRATION_SECTION } from "../delegation/orchestration.ts";
import { DELEGATION_LEASE_SECTION, DELEGATION_SECTION } from "../delegation/prompt.ts";

export const SWARM_SECTION = "swarm";

interface SwarmPromptMemberSummary {
	name: string;
	role: "worker" | "researcher" | "verifier";
	state: string;
	channels: readonly string[];
}

export interface SwarmPromptSnapshot {
	title: string;
	goal?: string;
	done: boolean;
	head: number;
	unreadByCoordinator: number;
	members: readonly SwarmPromptMemberSummary[];
}

function clipText(value: string, maxChars: number): string {
	const oneLine = value.replace(/\s+/gu, " ").trim();
	const chars = [...oneLine];
	return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Concise, cache-friendly coordinator contract (< 2,200 chars) followed by a
 * compact live status header. Stable contract comes first to preserve prefix caching. */
export function buildSwarmCoordinatorSection(
	snapshot: SwarmPromptSnapshot,
	options: { codemodeActive?: boolean } = {},
): string {
	const rules = [
		"You are the coordinator. Do not do technical work (code, research, builds, tests, reviews); delegate to named swarm members and keep your turns short.",
		'Set `title`, `goal`, and `threads` early via `swarm({ action: "title", ... })`.',

		'Add lean disjoint workers (`role: "worker"`, auto Git worktree). Every swarm keeps a nitpicking verifier (`role: "verifier"`, read-only; one per 2–4 workers) — "verifier reports, author fixes". One is auto-added with the first member when you do not add it yourself.',

		"Write public, self-contained briefs with `Owned paths:`, acceptance criteria, checks, and who to `@mention` next (`@verifier` or `@coordinator [done]`).",
		"Cite prior board posts by `#seq` instead of copy-pasting. Treat `@name` as a wake doorbell, never a CC; `@#channel` wakes subscribers, `@all` wakes everyone.",
		"Never poll `swarm_board` — Pi wakes you automatically on `@coordinator`, `@all`, `@#channel`, or `[stall]`.",
		'Switch failed or quota-exhausted members in place with `swarm({ action: "model", ... })` (keeps their retained session); retire finished members with `action: "retire"`.',
		'When the verifier approved all work, post `[done] <summary>` (no `@` mentions) via `swarm_post`, call `swarm({ action: "end" })`, then present the final answer.',
		...(options.codemodeActive
			? ["Call `swarm`, `swarm_post`, and `swarm_board` directly, never inside `codemode`."]
			: []),
	];

	const activeMembers = snapshot.members.filter((m) => m.state !== "retired");
	const working = activeMembers.filter((m) => m.state === "working" || m.state === "queued").length;
	const waiting = activeMembers.filter((m) => m.state === "waiting").length;
	const failed = activeMembers.filter((m) => m.state === "failed").length;
	const roster = activeMembers.length > 0
		? activeMembers.slice(0, 12).map((m) => `@${m.name}(${m.role},${m.state})`).join(", ")
			+ (activeMembers.length > 12 ? `, +${activeMembers.length - 12} more` : "")
		: "(none yet)";

	const stateLines = [
		`Title: ${clipText(snapshot.title || "Swarm", 80)}${snapshot.done ? " [done]" : ""} | Board: #${snapshot.head} (${snapshot.unreadByCoordinator} unread) | Working: ${working} · Waiting: ${waiting} · Failed: ${failed}`,
		...(snapshot.goal ? [`Goal: ${clipText(snapshot.goal, 140)}`] : []),
		`Members: ${roster}`,
	];

	return [
		"## Swarm coordination",
		...rules.map((line) => `- ${line}`),
		"",
		"### Live swarm state",
		...stateLines,
	].join("\n");
}

/** Install `<swarm>` and remove normal `<subagents>` / `<subagent_leases>`
 * while keeping `<subagent_orchestration>` so configured models stay visible. */
export function installSwarmSections(
	sections: Record<string, string>,
	snapshot: SwarmPromptSnapshot,
	orchestration = "",
	options: { codemodeActive?: boolean } = {},
): void {
	delete sections[DELEGATION_SECTION];
	delete sections[DELEGATION_LEASE_SECTION];
	sections[SWARM_SECTION] = buildSwarmCoordinatorSection(snapshot, options);
	if (orchestration) sections[ORCHESTRATION_SECTION] = orchestration;
	else delete sections[ORCHESTRATION_SECTION];
}

export interface SwarmWorkerPromptInput {
	memberName: string;
	role: "worker" | "researcher" | "verifier";
	channels: readonly string[];
	primaryChannel: string;
	title: string;
}

/** Crisp `<swarm_worker>` contract appended to every Swarm member child. */
export function buildSwarmWorkerPrompt(input: SwarmWorkerPromptInput): string {
	const channelList = input.channels.map((ch) => `#${ch}`).join(", ");
	const roleNote = input.role === "verifier"
		? "You are the swarm's verifier: read-only on files and commands. Hunt for defects, unverified claims, missing checks, and edge cases in each author's delivered work; cite evidence (paths, #seq posts, command output) and tag the author with the exact fix required. Never edit files, and never approve on trust."
		: input.role === "researcher"
			? "You are read-only on repository files and commands; report verified findings and defects clearly so the author can fix them."
			: "Make bounded, verified edits in your owned paths and run the requested checks before reporting done.";
	return [
		"<swarm_worker>",
		`Identity: @${input.memberName} (${input.role}) in swarm "${clipText(input.title || "Swarm", 80)}".`,
		`Channels: ${channelList} (default post channel: #${input.primaryChannel}).`,
		"Board tools: use `swarm_post` to post updates/handoffs and `swarm_board` to read unread or cited `#seq` posts.",
		roleNote,
		"",
		"Protocol:",
		"- Always post your completion, handoff, or blocker to the board via `swarm_post` before ending your turn.",
		"- Prefix final deliverables with `[done]` (e.g. `@verifier [done] ...` or `@coordinator [done] ...`) and blockers with `[blocked]`.",
		"- Treat `@name` as a wakeup doorbell — tag only the next actor(s), never CC bystanders.",
		"- Cite prior posts by `#seq` instead of repeating them; read unread/truncated posts with `swarm_board`.",
		"- Leaf boundary: never commit, push, publish, tag, or release.",
		"</swarm_worker>",
	].join("\n");
}
