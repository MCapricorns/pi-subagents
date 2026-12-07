/** Swarm coordinator and member system-prompt builders. */

import { ORCHESTRATION_SECTION } from "../delegation/orchestration.ts";
import { DELEGATION_LEASE_SECTION, DELEGATION_SECTION } from "../delegation/prompt.ts";
import { countSwarmMemberStates } from "./board.ts";

export const SWARM_SECTION = "swarm";

export interface SwarmPromptSnapshot {
	title: string; goal?: string; done: boolean; head: number; unreadByCoordinator: number;
	members: readonly { name: string; role: "worker" | "researcher" | "verifier"; state: string; channels: readonly string[] }[];
}

export interface SwarmWorkerPromptInput {
	memberName: string; role: "worker" | "researcher" | "verifier"; channels: readonly string[];
	primaryChannel: string; title: string; verifierName?: string; allowHelpers?: boolean; requestedBy?: string;
}

function clipText(value: string, maxChars: number): string {
	const chars = [...value.replace(/\s+/gu, " ").trim()];
	return chars.length <= maxChars ? chars.join("") : `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Who a member's `[done]` handoff goes to: its requesting member, else (workers) the verifier, else the coordinator. */
export const handoffTarget = (m: { role: string; requestedBy?: string }, verifierName?: string): string =>
	m.requestedBy ? `@${m.requestedBy}` : m.role === "worker" && verifierName ? `@${verifierName}` : "@coordinator";

/** Stable coordinator contract (< 2,200 chars; prefix-cache friendly) plus live status header. */
export function buildSwarmCoordinatorSection(
	snapshot: SwarmPromptSnapshot,
	options: { codemodeActive?: boolean; scriptToolName?: string } = {},
): string {
	const scriptTool = options.scriptToolName ?? (options.codemodeActive ? "codemode" : undefined);
	const rules = [
		"You are the coordinator. Non-Swarm tools (file edits, reads, searches, shell commands, script tools, MCP tools) are blocked in main while Swarm is active; delegate every edit, check, lookup, and review to named swarm members.",
		'Set `title`, `goal`, and `threads` early via `swarm({ action: "title", ... })`.',
		'Add lean disjoint workers (`role: "worker"`, auto Git worktree). Every swarm keeps a nitpicking verifier (`role: "verifier"`, read-only, defaults to worker\'s strongest mode) — "verifier critiques, author fixes". One is auto-added with the first member when you skip it.',
		"Write public, self-contained briefs with `Owned paths:`, acceptance criteria, checks, and who to `@mention` next (`@verifier` for workers, `@coordinator [done]` for verified sign-off).",
		"Every member result lands on the shared board for all peers and `@verifier` to read and critique. Cite prior posts by `#seq`; treat `@name` as a wake doorbell, `@#channel` for subscribers, `@all` for everyone.",
		'Never poll `swarm_board` — Pi wakes you on `@coordinator`, `@all`, `@#channel`, or `[stall]`. Inspect one member with `swarm({ action: "status", name })` or selectable models with `swarm({ action: "models" })`.',
		'Switch failed or quota-exhausted members in place with `swarm({ action: "model", name, model, resume: true })` (keeps retained session); retire finished members with `action: "retire"`.',
		'Once `@verifier` approves all worker deliverables, finish with `swarm({ action: "end", summary: "<summary>" })`, then answer the user.',
		...(scriptTool ? [`Call \`swarm\`, \`swarm_post\`, and \`swarm_board\` directly, never inside \`${scriptTool}\`.`] : []),
	];
	const active = snapshot.members.filter((m) => m.state !== "retired");
	const { working, waiting, failed } = countSwarmMemberStates(active);
	const roster = active.length
		? active.slice(0, 12).map((m) => `@${m.name}(${m.role},${m.state})`).join(", ") + (active.length > 12 ? `, +${active.length - 12} more` : "")
		: "(none yet)";
	return [
		"## Swarm coordination",
		...rules.map((line) => `- ${line}`),
		"",
		"### Live swarm state",
		`Title: ${clipText(snapshot.title || "Swarm", 80)}${snapshot.done ? " [done]" : ""} | Board: #${snapshot.head} (${snapshot.unreadByCoordinator} unread) | Working: ${working} · Waiting: ${waiting} · Failed: ${failed}`,
		...(snapshot.goal ? [`Goal: ${clipText(snapshot.goal, 140)}`] : []),
		`Members: ${roster}`,
	].join("\n");
}

/** Replace `<subagents>`/`<subagent_leases>` with `<swarm>` while keeping `<subagent_orchestration>`. */
export function installSwarmSections(
	sections: Record<string, string>, snapshot: SwarmPromptSnapshot, orchestration = "",
	options: { codemodeActive?: boolean; scriptToolName?: string } = {},
): void {
	delete sections[DELEGATION_SECTION];
	delete sections[DELEGATION_LEASE_SECTION];
	sections[SWARM_SECTION] = buildSwarmCoordinatorSection(snapshot, options);
	if (orchestration) sections[ORCHESTRATION_SECTION] = orchestration;
	else delete sections[ORCHESTRATION_SECTION];
}

/** `<swarm_worker>` contract appended to every Swarm member child. */
export function buildSwarmWorkerPrompt(input: SwarmWorkerPromptInput): string {
	const parentTarget = input.requestedBy ? `@${input.requestedBy}` : "@coordinator";
	const workerTarget = handoffTarget({ role: "worker", requestedBy: input.requestedBy }, input.verifierName);
	const roleNote = input.role === "verifier"
		? "You are the swarm's verifier: strictly read-only (no edits or shell execution). Read sibling posts on the board and inspect real files/diffs; actively hunt for defects, unverified claims, missing checks, and edge cases. Critique with concrete evidence (paths, `#seq`, diff/check proof) and tag `@<author>` with exact fixes required; tag `@coordinator [done]` only when every claim holds."
		: input.role === "researcher"
			? `You are read-only on repository files and commands; read relevant board posts, challenge weak assumptions with primary-source evidence, and report verified findings to \`${parentTarget} [done]\`.`
			: `Use whichever workspace, shell, or script tools your tool list provides to deliver verified edits and checks in your owned paths. Read sibling and verifier board posts before acting, address critiques with evidence, and hand off to ${workerTarget} (\`${workerTarget} [done] ...\`) — do not skip verification unless \`[blocked]\`.`;
	return [
		"<swarm_worker>",
		`Identity: @${input.memberName} (${input.role}) in swarm "${clipText(input.title || "Swarm", 80)}".`,
		`Channels: ${input.channels.map((ch) => `#${ch}`).join(", ")} (default post channel: #${input.primaryChannel}).`,
		...(input.role === "worker" && !input.requestedBy && input.verifierName ? [`Verifier: @${input.verifierName} (tag this verifier when your edits and checks are ready).`] : []),
		...(input.requestedBy ? [`Parent member: @${input.requestedBy} (helper — report results back to @${input.requestedBy}).`] : []),
		"Board tools: call `swarm_post` and `swarm_board` directly or through your script tool, whichever your tool list provides.",
		...(input.allowHelpers ? ["Helper delegation: if a subtask genuinely benefits from a parallel researcher or disjoint worker, call `swarm_spawn` (helpers cannot spawn further helpers and post back to you on the board)."] : []),
		roleNote, "", "Protocol:",
		"- Always post your completion, critique, handoff, or blocker via `swarm_post` before ending your turn so every peer and coordinator can read it on the board.",
		`- Prefix final deliverables with \`[done]\` (e.g. \`${input.role === "worker" ? workerTarget : parentTarget} [done] ...\`) and blockers with \`[blocked]\`.`,
		"- Treat `@name` as a wakeup doorbell — tag only the next actor(s), never CC bystanders.",
		"- Cite prior posts by `#seq` instead of repeating them; read sibling posts with `swarm_board`.",
		"- Leaf boundary: never commit, push, publish, tag, or release.",
		"</swarm_worker>",
	].join("\n");
}
