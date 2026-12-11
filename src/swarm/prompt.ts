/** Swarm coordinator and member system-prompt builders. */
import { formatTaskSummary } from "../core/monitor.ts";
import { DELEGATION_LEASE_SECTION, DELEGATION_SECTION, installDelegationSections, ORCHESTRATION_SECTION, type PhaseLeaseSource } from "../agents/roles.ts";
import type { CodemodeMode } from "../agents/guard.ts";
import { countSwarmMemberStates } from "./board.ts";

export const SWARM_SECTION = "swarm";
export interface SwarmPromptSnapshot {
	title: string; goal?: string; done: boolean; head: number; unreadByCoordinator: number;
	members: readonly { name: string; role: "worker" | "researcher" | "verifier"; state: string; channels: readonly string[] }[];
}
interface SwarmPromptOptions {
	codemodeMode?: CodemodeMode; scriptToolName?: string;
	plainLeaseSources?: Iterable<PhaseLeaseSource>;
}
export interface SwarmWorkerPromptInput {
	memberName: string; role: "worker" | "researcher" | "verifier"; channels: readonly string[];
	primaryChannel: string; title: string; verifierName?: string; allowHelpers?: boolean; requestedBy?: string;
}

/** Who a member's `[done]` handoff goes to: its requesting member, else (workers) the verifier, else the coordinator. */
export const handoffTarget = (m: { role: string; requestedBy?: string }, verifierName?: string): string =>
	m.requestedBy ? `@${m.requestedBy}` : m.role === "worker" && verifierName ? `@${verifierName}` : "@coordinator";

/** Stable coordinator contract (< 2,200 chars; prefix-cache friendly) plus live status header. */
export function buildSwarmCoordinatorSection(snapshot: SwarmPromptSnapshot, options: Pick<SwarmPromptOptions, "codemodeMode" | "scriptToolName"> = {}): string {
	const scriptTool = options.scriptToolName ?? "codemode", mode: CodemodeMode = options.codemodeMode ?? (options.scriptToolName ? "on" : "off");
	const cmRule = mode === "only"
		? `Workspace tools run inside \`${scriptTool}\`; call \`swarm\`, \`swarm_post\`, \`swarm_board\`, and \`subagent*\` directly at top level, never inside \`${scriptTool}\`.`
		: mode === "on" ? `Call \`swarm\`, \`swarm_post\`, \`swarm_board\`, and \`subagent*\` directly, never inside \`${scriptTool}\`.` : undefined;
	const rules = [
		"You are the coordinator. All main tools stay usable (reads, searches, shell, unowned edits, script/MCP tools, `subagent*`, `swarm*`); delegate parallel/heavy work to named swarm members while leaving active workers' leased files alone.",
		'Set `title`, `goal`, and `threads` early via `swarm({ action: "title", ... })`.',
		'Add lean disjoint workers (`role: "worker"`, auto Git worktree). Every swarm keeps a nitpicking verifier (`role: "verifier"`, read-only, defaults to worker\'s strongest mode) — "verifier critiques, author fixes". One is auto-added with the first member when you skip it.',
		"Write public, self-contained briefs with `Owned paths:`, acceptance criteria, checks, and who to `@mention` next (`@verifier` for workers, `@coordinator [done]` for verified sign-off).",
		"Every member result lands on the shared board for all peers and `@verifier` to read and critique. Cite prior posts by `#seq`; treat `@name` as a wake doorbell, `@#channel` for subscribers, `@all` for everyone.",
		"Members cannot see your text replies to the user: send mid-run changes, feedback, or course corrections via `swarm_post` tagging `@name` (working members are steered live), never only in text.",
		'Never poll `swarm_board` — Pi wakes you on `@coordinator`, `@all`, `@#channel`, or `[stall]`. Inspect one member with `swarm({ action: "status", name })` or selectable models with `swarm({ action: "models" })`.',
		'Switch failed or quota-exhausted members in place with `swarm({ action: "model", name, model, resume: true })` (keeps retained session); retire finished members with `action: "retire"`.',
		'Once `@verifier` approves all worker deliverables (or you verify directly with `force: true`), finish with `swarm({ action: "end", summary: "<summary>" })`, then answer the user.',
		...(cmRule ? [cmRule] : []),
	];
	const active = snapshot.members.filter((m) => m.state !== "retired"), { working, waiting, failed } = countSwarmMemberStates(active);
	const roster = active.length ? active.slice(0, 12).map((m) => `@${m.name}(${m.role},${m.state})`).join(", ") + (active.length > 12 ? `, +${active.length - 12} more` : "") : "(none yet)";
	return [
		"## Swarm coordination", ...rules.map((line) => `- ${line}`), "", "### Live swarm state",
		`Title: ${formatTaskSummary(snapshot.title || "Swarm", 80, false)}${snapshot.done ? " [done]" : ""} | Board: #${snapshot.head} (${snapshot.unreadByCoordinator} unread) | Working: ${working} · Waiting: ${waiting} · Failed: ${failed}`,
		...(snapshot.goal ? [`Goal: ${formatTaskSummary(snapshot.goal, 140, false)}`] : []), `Members: ${roster}`,
	].join("\n");
}

/** Replace `<subagents>` with `<swarm>`, preserving `<subagent_leases>` when non-Swarm plain runs remain active. */
export function installSwarmSections(sections: Record<string, string>, snapshot: SwarmPromptSnapshot, orchestration = "", options: SwarmPromptOptions = {}): void {
	if (options.plainLeaseSources) installDelegationSections(sections, [], options.plainLeaseSources, "");
	else { delete sections[DELEGATION_SECTION]; delete sections[DELEGATION_LEASE_SECTION]; }
	sections[SWARM_SECTION] = buildSwarmCoordinatorSection(snapshot, options);
	if (orchestration) sections[ORCHESTRATION_SECTION] = orchestration; else delete sections[ORCHESTRATION_SECTION];
}

/** `<swarm_worker>` contract appended to every Swarm member child. */
export function buildSwarmWorkerPrompt(input: SwarmWorkerPromptInput): string {
	const parentTarget = input.requestedBy ? `@${input.requestedBy}` : "@coordinator", workerTarget = handoffTarget({ role: "worker", requestedBy: input.requestedBy }, input.verifierName);
	const roleNote = input.role === "verifier"
		? "You are the swarm's verifier: strictly read-only (`read`/`grep`/`find`/`ls`/`git_read`; no edits or shell execution). Read sibling posts on the board and inspect real files/diffs; actively hunt for defects, unverified claims, missing checks, and edge cases. Critique with concrete evidence (paths, `#seq`, diff/check proof) and tag `@<author>` with exact fixes required; tag `@coordinator [done]` only when every claim holds."
		: input.role === "researcher"
			? `You are read-only on repository files and commands; read relevant board posts, challenge weak assumptions with primary-source evidence, and report verified findings to \`${parentTarget} [done]\`.`
			: `Use whichever workspace, shell, or script tools your tool list provides to deliver verified edits and checks in your owned paths. Read sibling and verifier board posts before acting, address critiques with evidence, and hand off to ${workerTarget} (\`${workerTarget} [done] ...\`) — do not skip verification unless \`[blocked]\`.`;
	return [
		"<swarm_worker>",
		`Identity: @${input.memberName} (${input.role}) in swarm "${formatTaskSummary(input.title || "Swarm", 80, false)}".`,
		`Channels: ${input.channels.map((ch) => `#${ch}`).join(", ")} (default post channel: #${input.primaryChannel}).`,
		...(input.role === "worker" && !input.requestedBy && input.verifierName ? [`Verifier: @${input.verifierName} (tag this verifier when your edits and checks are ready).`] : []),
		...(input.requestedBy ? [`Parent member: @${input.requestedBy} (helper — report results back to @${input.requestedBy}).`] : []),
		"Board tools: call `swarm_post` and `swarm_board` directly (never inside a script tool).",
		...(input.allowHelpers ? ["Helper delegation: if a subtask genuinely benefits from a parallel researcher or disjoint worker, call `swarm_spawn` (helpers cannot spawn further helpers and post back to you on the board; from a Git worktree they start after your turn ends)."] : []),
		roleNote, "", "Protocol:",
		"- Always post your completion, critique, handoff, or blocker via `swarm_post` before ending your turn so every peer and coordinator can read it on the board.",
		`- Prefix final deliverables with \`[done]\` (e.g. \`${input.role === "worker" ? workerTarget : parentTarget} [done] ...\`) and blockers with \`[blocked]\`.`,
		"- Treat `@name` as a wakeup doorbell — tag only the next actor(s), never CC bystanders.",
		"- Cite prior posts by `#seq` instead of repeating them; read sibling posts with `swarm_board`.",
		"- Leaf boundary: never commit, push, publish, tag, or release.", "</swarm_worker>",
	].join("\n");
}
