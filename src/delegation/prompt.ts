/** Builds the parent delegation directive and bounded live phase-lease prompt sections. */

import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import type { ThreadLifecycleOperation, ThreadState } from "../lifecycle/runtime.ts";
import { dispatchCapacity, isActiveThread } from "../lifecycle/thread-shared.ts";
import { formatCatalogEntry, type AgentConfig } from "./agents.ts";
import { ORCHESTRATION_SECTION } from "./orchestration.ts";

export const DELEGATION_SECTION = "subagents";
export const DELEGATION_LEASE_SECTION = "subagent_leases";
export const BACKGROUND_RECEIPT_TAIL = "Do only work that touches none of these runs' files, or end your turn now with no tool calls and no polling. Each result arrives as soon as its run finishes; read it right away.";

export interface PhaseLeaseSource {
	id: number; agentName: string; task: string; cwd: string; state: ThreadState;
	lifecycleOperation?: ThreadLifecycleOperation; retired?: boolean; waitingFor?: string;
}

const MAX_LEASE_TASK_LENGTH = 56;
const TYPICAL_WORK: Readonly<Record<string, string>> = {
	researcher: "mapping code, auditing diffs, tracing callers, reading multiple files, docs/web lookups.",
	worker: "bounded fixes, feature slices, tests, docs, refactors, running/fixing checks.",
};
const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");
export const normalizeTaskText = (task: string): string => task.replace(/\s+/gu, " ").trim();
const isSettledLease = (s: PhaseLeaseSource): boolean => (s.state === "completed" || s.state === "failed") && !s.retired && s.lifecycleOperation === undefined;
const displayLeaseState = (s: Pick<PhaseLeaseSource, "state" | "lifecycleOperation" | "waitingFor">): string =>
	s.lifecycleOperation === "settle" ? "settling" : s.lifecycleOperation === "stop" ? "stopping"
		: s.state === "queued" && s.waitingFor ? `queued after ${s.waitingFor}` : s.state;

function leaseLine(source: PhaseLeaseSource): string {
	const oneLine = normalizeTaskText(source.task);
	const chars = [...oneLine];
	const summary = chars.length <= MAX_LEASE_TASK_LENGTH ? oneLine : `${chars.slice(0, MAX_LEASE_TASK_LENGTH - 1).join("")}…`;
	return `- #${source.id} ${source.agentName} (${displayLeaseState(source)}): ${summary}`;
}

export function findDuplicateDispatch(sources: Iterable<PhaseLeaseSource>, task: string, cwd: string): { source: PhaseLeaseSource; kind: "active" | "settled" } | undefined {
	const taskKey = normalizeTaskText(task), cwdKey = comparablePath(cwd);
	let settled: PhaseLeaseSource | undefined;
	for (const source of sources) {
		if (comparablePath(source.cwd) !== cwdKey || normalizeTaskText(source.task) !== taskKey) continue;
		if (isActiveThread(source)) return { source, kind: "active" };
		if (!settled && isSettledLease(source)) settled = source;
	}
	return settled ? { source: settled, kind: "settled" } : undefined;
}

export function duplicateDispatchRemedy(owner: PhaseLeaseSource): string {
	if (owner.retired || owner.lifecycleOperation === "stop") return "It is still stopping; dispatch the phase again after the stop finishes.";
	if (owner.lifecycleOperation === "settle") return "Its result arrives automatically after integration. Continue disjoint work or pause until then.";
	switch (owner.state) {
		case "queued": return "It is still starting. Continue disjoint work or pause for its result.";
		case "interrupting": return "It is being interrupted. Inspect the retained result with subagent_status once the interruption finishes.";
		case "completed": return `Reuse its result via subagent_status({ id: ${owner.id} }); use subagent_message({ id: ${owner.id}, message: "<bounded next step>" }) for additional work. A new deliverable needs its own brief.`;
		case "failed": return "Inspect the failure with subagent_status, then dispatch a corrected brief that names the failure evidence and remaining work, or finish in main. Do not repeat the same brief.";
		default: return "Do not redispatch it; let it finish or steer it with subagent_message. Its result returns automatically; then continue the task.";
	}
}

export function duplicatePhaseConflict(sources: Iterable<PhaseLeaseSource>, task: string, cwd: string): string | undefined {
	const dup = findDuplicateDispatch(sources, task, cwd);
	return dup ? `Run #${dup.source.id} (${dup.source.agentName}) already owns this logical phase (${displayLeaseState(dup.source)}). ${duplicateDispatchRemedy(dup.source)}` : undefined;
}

export const formatDispatchSlots = (available: number): string => available > 0
	? `Dispatch slots: ${available}/${MAX_CONCURRENT_SUBAGENTS} free.`
	: `Dispatch slots: 0/${MAX_CONCURRENT_SUBAGENTS} free; new runs queue until a slot frees.`;

export function formatPhaseLeaseReceipt(runIds: readonly number[], threads: ReadonlyMap<number, PhaseLeaseSource>): string {
	const accepted = runIds.map((id) => threads.get(id)).filter((s): s is PhaseLeaseSource => s !== undefined);
	if (!accepted.length) return "";
	const { available } = dispatchCapacity(threads.values());
	return [`Accepted ${accepted.length} subagent ${accepted.length === 1 ? "run" : "runs"}`, ...accepted.map(leaseLine), formatDispatchSlots(available), BACKGROUND_RECEIPT_TAIL].join("\n");
}

function delegationBody(agents: AgentConfig[], options: { codemodeActive?: boolean; scriptToolName?: string; swarmAvailable?: boolean } = {}): string {
	const hasResearcher = agents.some((a) => a.name === "researcher");
	const hasWorker = agents.some((a) => a.name === "worker");
	const scriptTool = options.scriptToolName ?? "codemode";
	const when = [
		hasResearcher && hasWorker
			? "Stay on planning, judgment, and review in main; dispatch `researcher` before planning on unfamiliar code, and `worker` once paths and acceptance criteria are clear."
			: "Stay on planning, judgment, and review in main; delegate substantive legwork.",
		...agents.flatMap((a) => TYPICAL_WORK[a.name] ? [`Typical ${a.name} work: ${TYPICAL_WORK[a.name]}`] : []),
		`Also stay in main for user-facing design choices, explicit "do it yourself" requests, or steps cheaper to do than brief. ${hasWorker ? "Keep related edits with their tests in one worker; questions" : "Questions"} and review-only requests authorize research, not edits.`,
		...(options.swarmAvailable ? ['A `subagent` call that would leave 3+ runs live escalates to Swarm automatically: the tasks become named members and a verifier joins. Pass `swarm: false` only when plain runs are clearly better, or call `swarm({ action: "start" })` to set up the board first.'] : []),
		...(options.codemodeActive ? [`Use \`${scriptTool}\` only for small main-side lookups or batches; call ${options.swarmAvailable ? "`subagent*` and `swarm*`" : "`subagent*`"} tools directly, never inside \`${scriptTool}\`.`] : []),
	];
	const execution = [
		"Batch with `{ tasks }` only for genuinely independent phases (separate questions or disjoint files); sequence dependent steps.",
		"Children may run on smaller models and already load project instructions — don't repeat them. Lead with the outcome and verified facts (paths, symbols, constraints); cite files instead of pasting code."
			+ (hasResearcher ? " Research: question, sources, evidence, what it decides." : "")
			+ (hasWorker ? " Worker: `Owned paths:` (guards overlapping edits), out-of-scope limits, acceptance criteria, checks." : ""),
		"After dispatching, only touch untouched files or end your turn with no tool calls; results arrive as each run finishes.",
	];
	const review = [
		"Main owns the plan, review, final checks, and the answer. Read each result file as soon as it arrives (don't wait for siblings)"
			+ (hasWorker ? "; treat worker \"done\" as a handoff, not approval — verify the diff, callers, acceptance criteria, and check evidence." : ".")
			+ " Reuse child findings and passing checks while code is unchanged; never redo or re-delegate finished work.",
		"Prefer `subagent_message` to steer a running child or send fixes to a completed run (reuses its session) instead of restarting. Check failures with `subagent_status` before re-briefing or taking over.",
	];
	return `## Subagent orchestration\n\n### Roles\n${agents.map(formatCatalogEntry).join("\n")}\n\n### When to dispatch\n${bullets(when)}\n\n### Briefs and execution\n${bullets(execution)}\n\n### Review and finish\n${bullets(review)}`;
}

function buildActiveLeaseSection(sources: Iterable<PhaseLeaseSource>): string {
	const all = [...sources];
	const { activeIds, available } = dispatchCapacity(all);
	const active = all.filter(isActiveThread).sort((a, b) => (activeIds.has(a.id) ? 0 : 1) - (activeIds.has(b.id) ? 0 : 1));
	const activeLines = active.slice(0, MAX_CONCURRENT_SUBAGENTS).map(leaseLine);
	if (active.length > MAX_CONCURRENT_SUBAGENTS) {
		const extra = active.length - MAX_CONCURRENT_SUBAGENTS;
		activeLines.push(`- … ${extra} more active lease${extra === 1 ? "" : "s"} omitted; inspect subagent_status before choosing disjoint work`);
	}
	const activeLeases = activeLines.join("\n");
	const recent = all.filter(isSettledLease).slice(-MAX_CONCURRENT_SUBAGENTS).map(leaseLine).join("\n");
	if (!activeLeases && !recent) return "";
	return [
		formatDispatchSlots(available),
		...(activeLeases ? [`Running subagents (leave their files alone):\n${activeLeases}`] : []),
		...(recent ? [`Finished recently (reuse via subagent_status; don't redo):\n${recent}`] : []),
	].join("\n");
}

export function installDelegationSections(
	sections: Record<string, string>,
	agents: AgentConfig[],
	activeLeaseSources: Iterable<PhaseLeaseSource>,
	orchestration = "",
	options: { codemodeActive?: boolean; scriptToolName?: string; swarmAvailable?: boolean } = {},
): void {
	const leases = buildActiveLeaseSection(activeLeaseSources);
	const stable = agents.length ? delegationBody(agents, options) : "";
	if (stable) sections[DELEGATION_SECTION] = stable; else delete sections[DELEGATION_SECTION];
	if (leases) sections[DELEGATION_LEASE_SECTION] = leases; else delete sections[DELEGATION_LEASE_SECTION];
	if (stable && orchestration) sections[ORCHESTRATION_SECTION] = orchestration; else delete sections[ORCHESTRATION_SECTION];
}
