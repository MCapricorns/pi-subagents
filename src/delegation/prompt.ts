/**
 * Builds the delegation directive installed into the parent prompt.
 *
 * The stable contract and the live leases are separate system-prompt
 * sections. Pi appends a section delta only when that text changes, so an idle
 * turn keeps the cached prefix.
 * Detailed role guidance remains in each child's own prompt.
 */

/** Stable routing contract. Pi wraps this in `<subagents>`. */
export const DELEGATION_SECTION = "subagents";
/** Bounded live and recent phase ownership, omitted when no owner remains. */
export const DELEGATION_LEASE_SECTION = "subagent_leases";

import type { AgentConfig } from "./agents.ts";
import { formatCatalogEntry } from "./agents.ts";
import { ORCHESTRATION_SECTION } from "./orchestration.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { dispatchCapacity } from "../lifecycle/thread-shared.ts";

export interface PhaseLeaseSource {
	id: number;
	agentName: string;
	task: string;
	cwd: string;
	state: "queued" | "running" | "interrupting" | "parked" | "completed" | "failed" | "stopped";
	lifecycleOperation?: "stop" | "settle";
	retired?: boolean;
}

interface DuplicateDispatch {
	source: PhaseLeaseSource;
	/** Active leases take priority; settled phases still reject duplicate work. */
	kind: "active" | "settled";
}

const ACTIVE_LEASE_STATES = new Set<PhaseLeaseSource["state"]>([
	"queued",
	"running",
	"interrupting",
	"parked",
]);
const MAX_ACTIVE_LEASES = MAX_CONCURRENT_SUBAGENTS;
const MAX_RECENT_SETTLED_LEASES = MAX_CONCURRENT_SUBAGENTS;
const MAX_LEASE_TASK_LENGTH = 56;

function bullets(lines: readonly string[]): string {
	return lines.map((line) => `- ${line}`).join("\n");
}

function isActivePhaseLease(source: PhaseLeaseSource): boolean {
	return source.lifecycleOperation !== undefined || ACTIVE_LEASE_STATES.has(source.state);
}

function normalizedTask(task: string): string {
	return task.replace(/\s+/gu, " ").trim();
}

function isSettledLease(source: PhaseLeaseSource): boolean {
	return (source.state === "completed" || source.state === "failed") && !source.retired && source.lifecycleOperation === undefined;
}

/** An equal normalized task in the same cwd identifies a duplicate, regardless
 * of role. Active leases win over settled. */
export function findDuplicateDispatch(
	sources: Iterable<PhaseLeaseSource>,
	task: string,
	cwd: string,
): DuplicateDispatch | undefined {
	const taskKey = normalizedTask(task);
	const cwdKey = comparablePath(cwd);
	let settled: PhaseLeaseSource | undefined;
	for (const source of sources) {
		if (comparablePath(source.cwd) !== cwdKey || normalizedTask(source.task) !== taskKey) continue;
		if (isActivePhaseLease(source)) return { source, kind: "active" };
		if (!settled && isSettledLease(source)) settled = source;
	}
	return settled ? { source: settled, kind: "settled" } : undefined;
}

/** Next step for a rejected duplicate, shared by single and parallel admission
 * so both keep follow-up work with the owning run instead of moving it to main. */
export function duplicateDispatchRemedy(owner: PhaseLeaseSource): string {
	if (owner.retired || owner.lifecycleOperation === "stop") return "It is still stopping; dispatch the phase again after the stop finishes.";
	if (owner.lifecycleOperation === "settle") return "Its result arrives automatically after integration. Continue disjoint work or pause until then.";
	switch (owner.state) {
		case "queued":
			return "It is still starting. Continue disjoint work or pause for its result.";
		case "interrupting":
			return "It is being interrupted. Inspect the retained result with subagent_status once the interruption finishes.";
		case "parked":
			return `That interrupted run keeps the phase claimed. Inspect its retained result with subagent_status and finish from that evidence. Retire it with subagent_stop({ id: "${owner.id}" }) only if discarding its retained session is intended; then the phase can be reused.`;
		case "completed":
			return `Reuse its result via subagent_status({ id: ${owner.id} }); use subagent_message({ id: ${owner.id}, message: "<bounded next step>" }) for additional work. A new deliverable needs its own brief.`;
		case "failed":
			return "Inspect the failure with subagent_status, then dispatch a corrected brief that names the failure evidence and remaining work, or finish in main. Do not repeat the same brief.";
		default:
			return "Do not redispatch it; let it finish or steer it with subagent_message. Its result returns automatically; then continue the task.";
	}
}

function displayLeaseState(source: Pick<PhaseLeaseSource, "state" | "lifecycleOperation">): string {
	return source.lifecycleOperation === "settle" ? "settling"
		: source.lifecycleOperation === "stop" ? "stopping"
			: source.state === "parked" ? "interrupted" : source.state;
}

/** A follow-up can check ownership before copying history. Fresh admission
 * checks it again when synchronously reserving the new run. */
export function duplicatePhaseConflict(sources: Iterable<PhaseLeaseSource>, task: string, cwd: string): string | undefined {
	const duplicate = findDuplicateDispatch(sources, task, cwd);
	if (!duplicate) return undefined;
	const owner = duplicate.source;
	return `Run #${owner.id} (${owner.agentName}) already owns this logical phase (${displayLeaseState(owner)}). ${duplicateDispatchRemedy(owner)}`;
}

function summarizeLeaseTask(task: string): string {
	const oneLine = normalizedTask(task);
	const characters = [...oneLine];
	return characters.length <= MAX_LEASE_TASK_LENGTH
		? oneLine
		: `${characters.slice(0, MAX_LEASE_TASK_LENGTH - 1).join("")}…`;
}

function leaseLine(source: PhaseLeaseSource): string {
	return `- #${source.id} ${source.agentName} (${displayLeaseState(source)}): ${summarizeLeaseTask(source.task)}`;
}

/** Prompt-section view of active leases, bounded so a wide batch cannot grow
 * every later prompt. */
function formatActivePhaseLeases(sources: Iterable<PhaseLeaseSource>, slotOwners: ReadonlySet<number>): string {
	const priority = (source: PhaseLeaseSource) => slotOwners.has(source.id) ? 0 : source.state === "parked" ? 2 : 1;
	const active = [...sources].filter(isActivePhaseLease)
		.sort((left, right) => priority(left) - priority(right));
	if (active.length === 0) return "";
	const lines = active.slice(0, MAX_ACTIVE_LEASES).map(leaseLine);
	if (active.length > MAX_ACTIVE_LEASES) {
		lines.push(`- … ${active.length - MAX_ACTIVE_LEASES} more active lease${active.length - MAX_ACTIVE_LEASES === 1 ? "" : "s"} omitted; inspect subagent_status before choosing disjoint work`);
	}
	return lines.join("\n");
}

/** Launch receipt listing every run the call started, so each id stays
 * addressable for steering, status, and stop. */
export function formatPhaseLeaseReceipt(runIds: readonly number[], threads: ReadonlyMap<number, PhaseLeaseSource>): string {
	const accepted = runIds.map((id) => threads.get(id)).filter((source) => source !== undefined);
	if (accepted.length === 0) return "";
	const count = accepted.length;
	const { available } = dispatchCapacity(threads.values());
	return [
		`Accepted ${count} subagent ${count === 1 ? "run" : "runs"}`, ...accepted.map(leaseLine),
		formatDispatchSlots(available), "Continue only disjoint work. Results return automatically after settlement.",
	].join("\n");
}

export function formatDispatchSlots(available: number): string {
	return `Dispatch slots: ${available}/${MAX_CONCURRENT_SUBAGENTS} free.`;
}

/** Concrete dispatch triggers per role, listed only for enabled roles. */
const TYPICAL_WORK: Readonly<Record<string, string>> = {
	researcher: "mapping unfamiliar code, finding callers or usages, reading several files, documentation or web lookups.",
	worker: "a fix with a known location, a feature slice with acceptance criteria, tests, docs, mechanical refactors, running and fixing checks.",
};

function delegationBody(agents: AgentConfig[]): string {
	const catalog = agents.length > 0 ? agents.map(formatCatalogEntry).join("\n") : "- (none enabled)";
	const when = [
		"Dispatch by default: any step you can describe as an outcome with clear evidence or acceptance criteria goes to a subagent. Doing it yourself spends the main model's budget.",
		...agents.flatMap((agent) => TYPICAL_WORK[agent.name] ? [`Typical ${agent.name} work: ${TYPICAL_WORK[agent.name]}`] : []),
		"Stay in main only for a direct answer, a change of one or two tool calls, a design decision the user must weigh in on, or when the user asks you to work in main. Questions and review-only requests authorize research, not edits.",
	];
	const dispatch = [
		`Use \`subagent({ agent, task })\` for one phase. Batch independent phases in one \`subagent({ tasks })\` call within free slots (${MAX_CONCURRENT_SUBAGENTS} maximum). Sequence dependencies. Give each writer disjoint files and keep a change with its tests. Leave leased work to its owner.`,
		"Children see none of this conversation. Start each brief with the outcome and established facts. For research, give the question, sources, and evidence needed. For implementation, give owned paths, acceptance criteria, exact checks, and when to return for replanning.",
		"Omit `wait` in TUI/RPC and continue disjoint work or end the turn. Results wake main after integration. Use `wait: true` when the result is needed and no disjoint work remains. Avoid polling. Call delegation tools directly, outside `codemode`.",
	];
	const review = [
		"Main owns the plan, review, final checks, and the answer. Review the integrated diff, callers, acceptance criteria, and check evidence. Reuse checks that cover the current code.",
		"Use `subagent_message` to steer a running child or give a completed run a focused correction. Inspect failures and interruptions with `subagent_status` before re-briefing or taking over. Address only failed launches in a partial batch.",
		"For an authorized push, delegate a read-only audit of the diff for unused code, files, exports, and dependencies; audit in main if delegation is unavailable. Remove confirmed dead code and run project checks before committing and pushing.",
	];

	return `## Subagent orchestration

### Roles
${catalog}

### When to dispatch
${bullets(when)}

### Dispatch
${bullets(dispatch)}

### Review and finish
${bullets(review)}`;
}

/** Routing contract without live leases. Empty when no role is enabled and no lease forces the catalog. */
function buildStableDelegationSection(agents: AgentConfig[], includeEmptyCatalog = false): string {
	if (agents.length === 0 && !includeEmptyCatalog) return "";
	return delegationBody(agents);
}

/** Bounded ownership reminder; settled results remain reusable after compaction. */
function buildActiveLeaseSection(sources: Iterable<PhaseLeaseSource>): string {
	const all = [...sources];
	const { activeIds, available } = dispatchCapacity(all);
	const activeLeases = formatActivePhaseLeases(all, activeIds);
	const recent = all.filter(isSettledLease).slice(-MAX_RECENT_SETTLED_LEASES).map(leaseLine).join("\n");
	if (!activeLeases && !recent) return "";
	return [
		formatDispatchSlots(available),
		...(activeLeases ? [`Active phase leases:\n${activeLeases}`] : []),
		...(recent ? [`Recent settled phases — reuse results via subagent_status; continue only unfinished work:\n${recent}`] : []),
	].join("\n");
}

/**
 * Install the directive as replaceable prompt sections. Mutating the section
 * map lets Pi diff it; returning a full `systemPrompt` would force the whole
 * prompt and drop the cached prefix.
 */
export function installDelegationSections(
	sections: Record<string, string>,
	agents: AgentConfig[],
	activeLeaseSources: Iterable<PhaseLeaseSource>,
	orchestration = "",
): void {
	const leases = buildActiveLeaseSection(activeLeaseSources);
	const stable = buildStableDelegationSection(agents, leases.length > 0);
	if (stable) sections[DELEGATION_SECTION] = stable;
	else delete sections[DELEGATION_SECTION];
	if (leases) sections[DELEGATION_LEASE_SECTION] = leases;
	else delete sections[DELEGATION_LEASE_SECTION];
	if (stable && orchestration) sections[ORCHESTRATION_SECTION] = orchestration;
	else delete sections[ORCHESTRATION_SECTION];
}
