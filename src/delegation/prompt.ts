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
import { dispatchCapacity, isActiveOrParkedThread } from "../lifecycle/thread-shared.ts";
import type { ThreadLifecycleOperation, ThreadState } from "../lifecycle/runtime.ts";

export interface PhaseLeaseSource {
	id: number;
	agentName: string;
	task: string;
	cwd: string;
	state: ThreadState;
	lifecycleOperation?: ThreadLifecycleOperation;
	retired?: boolean;
	waitingFor?: string;
}

interface DuplicateDispatch {
	source: PhaseLeaseSource;
	/** Active leases take priority; settled phases still reject duplicate work. */
	kind: "active" | "settled";
}

const MAX_ACTIVE_LEASES = MAX_CONCURRENT_SUBAGENTS;
const MAX_RECENT_SETTLED_LEASES = MAX_CONCURRENT_SUBAGENTS;
const MAX_LEASE_TASK_LENGTH = 56;

function bullets(lines: readonly string[]): string {
	return lines.map((line) => `- ${line}`).join("\n");
}

export function normalizeTaskText(task: string): string {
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
	const taskKey = normalizeTaskText(task);
	const cwdKey = comparablePath(cwd);
	let settled: PhaseLeaseSource | undefined;
	for (const source of sources) {
		if (comparablePath(source.cwd) !== cwdKey || normalizeTaskText(source.task) !== taskKey) continue;
		if (isActiveOrParkedThread(source)) return { source, kind: "active" };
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
			return `That interrupted run keeps the phase claimed. Inspect its retained result with subagent_status and finish from that evidence, or ask the user to retire it with /subagents-stop ${owner.id} if discarding its retained session is intended.`;
		case "completed":
			return `Reuse its result via subagent_status({ id: ${owner.id} }); use subagent_message({ id: ${owner.id}, message: "<bounded next step>" }) for additional work. A new deliverable needs its own brief.`;
		case "failed":
			return "Inspect the failure with subagent_status, then dispatch a corrected brief that names the failure evidence and remaining work, or finish in main. Do not repeat the same brief.";
		default:
			return "Do not redispatch it; let it finish or steer it with subagent_message. Its result returns automatically; then continue the task.";
	}
}

function displayLeaseState(source: Pick<PhaseLeaseSource, "state" | "lifecycleOperation" | "waitingFor">): string {
	return source.lifecycleOperation === "settle" ? "settling"
		: source.lifecycleOperation === "stop" ? "stopping"
			: source.state === "parked" ? "interrupted"
				: source.state === "queued" && source.waitingFor ? `queued after ${source.waitingFor}` : source.state;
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
	const oneLine = normalizeTaskText(task);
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
	const active = [...sources].filter(isActiveOrParkedThread)
		.sort((left, right) => priority(left) - priority(right));
	if (active.length === 0) return "";
	const lines = active.slice(0, MAX_ACTIVE_LEASES).map(leaseLine);
	if (active.length > MAX_ACTIVE_LEASES) {
		lines.push(`- … ${active.length - MAX_ACTIVE_LEASES} more active lease${active.length - MAX_ACTIVE_LEASES === 1 ? "" : "s"} omitted; inspect subagent_status before choosing disjoint work`);
	}
	return lines.join("\n");
}


/** One-line nudge for a fan-out that has outgrown one-off subagents. */
export function formatSwarmEscalationHint(runCount: number): string {
	return runCount >= 3
		? "\nIf these streams must coordinate or review each other's work, use Swarm instead: `swarm({ action: \"start\" })` — every Swarm keeps a nitpicking verifier."
		: "";
}

export const BACKGROUND_RECEIPT_TAIL =

	"Do only work that touches none of these runs' files, or end your turn now with no tool calls and no polling. Each result arrives as soon as its run finishes; read it right away.";

/** Launch receipt listing every run the call started, so each id stays
 * addressable for steering and status. */
export function formatPhaseLeaseReceipt(runIds: readonly number[], threads: ReadonlyMap<number, PhaseLeaseSource>): string {
	const accepted = runIds.map((id) => threads.get(id)).filter((source) => source !== undefined);
	if (accepted.length === 0) return "";
	const count = accepted.length;
	const { available } = dispatchCapacity(threads.values());
	return [
		`Accepted ${count} subagent ${count === 1 ? "run" : "runs"}`, ...accepted.map(leaseLine),
		formatDispatchSlots(available),
		BACKGROUND_RECEIPT_TAIL,
	].join("\n");
}

export function formatDispatchSlots(available: number): string {
	return available > 0
		? `Dispatch slots: ${available}/${MAX_CONCURRENT_SUBAGENTS} free.`
		: `Dispatch slots: 0/${MAX_CONCURRENT_SUBAGENTS} free; new runs queue until a slot frees.`;
}

/** Concrete dispatch triggers per role, listed only for enabled roles. */
const TYPICAL_WORK: Readonly<Record<string, string>> = {
	researcher: "mapping code, auditing diffs, tracing callers, reading multiple files, docs/web lookups.",
	worker: "bounded fixes, feature slices, tests, docs, refactors, running/fixing checks.",
};

interface DelegationPromptOptions {
	codemodeActive?: boolean;
	swarmAvailable?: boolean;
}

function delegationBody(agents: AgentConfig[], options: DelegationPromptOptions = {}): string {
	const catalog = agents.map(formatCatalogEntry).join("\n");
	const hasResearcher = agents.some((agent) => agent.name === "researcher");
	const hasWorker = agents.some((agent) => agent.name === "worker");
	const when = [
		hasResearcher && hasWorker
			? "Stay on planning, judgment, and review in main; dispatch `researcher` before planning on unfamiliar code, and `worker` once paths and acceptance criteria are clear."
			: "Stay on planning, judgment, and review in main; delegate substantive legwork.",
		...agents.flatMap((agent) => TYPICAL_WORK[agent.name] ? [`Typical ${agent.name} work: ${TYPICAL_WORK[agent.name]}`] : []),
		`Also stay in main for user-facing design choices, explicit "do it yourself" requests, or steps cheaper to do than brief. ${hasWorker ? "Keep related edits with their tests in one worker; questions" : "Questions"} and review-only requests authorize research, not edits.`,
		...(options.swarmAvailable
			? ['Escalate to Swarm (`swarm({ action: "start" })`) only for heavy multi-stream work (3+ independent streams that must coordinate, or an author + independent verifier loop); every Swarm keeps a nitpicking verifier. Keep routine work in `subagent`.']
			: []),
		...(options.codemodeActive
			? [options.swarmAvailable
				? "Use `codemode` only for small main-side lookups or batches; call `subagent*` and `swarm*` tools directly, never inside `codemode`."
				: "Use `codemode` only for small main-side lookups or batches; call `subagent*` tools directly, never inside `codemode`."]
			: []),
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

	return `## Subagent orchestration

### Roles
${catalog}

### When to dispatch
${bullets(when)}

### Briefs and execution
${bullets(execution)}

### Review and finish
${bullets(review)}`;
}

/** Routing contract without live leases. Empty when no role is enabled. */
function buildStableDelegationSection(agents: AgentConfig[], options: DelegationPromptOptions = {}): string {
	if (agents.length === 0) return "";
	return delegationBody(agents, options);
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
		...(activeLeases ? [`Running subagents (leave their files alone):\n${activeLeases}`] : []),
		...(recent ? [`Finished recently (reuse via subagent_status; don't redo):\n${recent}`] : []),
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
	options: DelegationPromptOptions = {},
): void {
	const leases = buildActiveLeaseSection(activeLeaseSources);
	const stable = buildStableDelegationSection(agents, options);
	if (stable) sections[DELEGATION_SECTION] = stable;
	else delete sections[DELEGATION_SECTION];
	if (leases) sections[DELEGATION_LEASE_SECTION] = leases;
	else delete sections[DELEGATION_LEASE_SECTION];
	if (stable && orchestration) sections[ORCHESTRATION_SECTION] = orchestration;
	else delete sections[ORCHESTRATION_SECTION];
}
