/**
 * Automatic escalation from a plain `subagent` fan-out to Swarm mode.
 *
 * Once a `subagent` call would leave SWARM_ESCALATION_MIN_LIVE_RUNS or more
 * runs live, the tasks become named swarm members instead of one-shot runs:
 * Swarm mode starts on demand, the standing verifier joins with the first
 * member, and the coordinator keeps the board tools. Plain runs stay the
 * default below that threshold, and `swarm: false` opts out of escalation.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../configuration/config.ts";
import type { IsolationMode } from "../isolation/worktree.ts";
import type { SwarmController } from "./controller.ts";

/** Live runs (running, queued, or interrupting) at which a fan-out becomes a Swarm. */
export const SWARM_ESCALATION_MIN_LIVE_RUNS = 3;

type AddMemberOutcome = Awaited<ReturnType<SwarmController["addMember"]>>;
type EscalatedMember = AddMemberOutcome["members"][number];

export interface EscalationTask {
	agent: string;
	task: string;
	cwd: string;
	isolation?: IsolationMode;
}

export interface SwarmEscalationResult {
	/** True when this call started Swarm mode; false when one was already active. */
	started: boolean;
	/** Set when Swarm mode could not start; the caller falls back to plain runs. */
	startError?: string;
	/** Members that started, in brief order. */
	members: EscalatedMember[];
	/** Per-member startup failures; retry with `swarm({ action: "add", ... })`. */
	failures: string[];
	/** Standing verifier that joined with the first member, when this call added it. */
	autoVerifier?: EscalatedMember;
}

export interface SwarmEscalation {
	escalate(ctx: ExtensionContext, tasks: readonly EscalationTask[]): Promise<SwarmEscalationResult>;
}

/**
 * Pure admission rule: an interactive call escalates unless the caller opted
 * out. Headless (print/JSON) sessions keep plain runs because Swarm members
 * finish on the board, not in the awaited tool result.
 */
export function shouldEscalateToSwarm(options: {
	liveAfter: number;
	requested: boolean | undefined;
	interactive: boolean;
}): boolean {
	return options.interactive
		&& options.requested !== false
		&& options.liveAfter >= SWARM_ESCALATION_MIN_LIVE_RUNS;
}

/** Unique `<role>-<n>` member name; retired names stay reserved. */
function nextMemberName(taken: Set<string>, role: string): string {
	for (let index = 1; ; index++) {
		const name = `${role}-${index}`;
		if (!taken.has(name)) {
			taken.add(name);
			return name;
		}
	}
}

export function createSwarmEscalator(controller: SwarmController): SwarmEscalation {
	return {
		async escalate(ctx, tasks) {
			const started = !controller.isActive();
			if (started) {
				try {
					await controller.start(ctx, {
						title: "Swarm",
						goal: `Auto-escalated from a subagent fan-out of ${tasks.length} parallel run${tasks.length === 1 ? "" : "s"}.`,
					});
				} catch (error) {
					return { started: false, startError: errorMessage(error), members: [], failures: [] };
				}
			}
			const taken = new Set(controller.getSnapshot().members.map((member) => member.name));
			const members: EscalatedMember[] = [];
			const failures: string[] = [];
			let autoVerifier: EscalatedMember | undefined;
			for (const task of tasks) {
				const role = task.agent === "worker" ? "worker" : "researcher";
				const name = nextMemberName(taken, role);
				try {
					const added = await controller.addMember({
						name,
						role,
						brief: task.task,
						cwd: task.cwd,
						...(role === "worker" && task.isolation ? { isolation: task.isolation } : {}),
					}, ctx);
					members.push(...added.members);
					failures.push(...added.failures);
					autoVerifier ??= added.autoVerifier;
				} catch (error) {
					failures.push(`@${name}: ${errorMessage(error)}`);
				}
			}
			if (started && members.length === 0) {
				// Leave no half-built swarm behind: the caller falls back to plain runs.
				await controller.end("Auto-escalation added no members.").catch(() => undefined);
				return {
					started: false,
					startError: `no swarm member started (${failures.join("; ") || "no reason reported"})`,
					members: [],
					failures,
				};
			}
			return {
				started,
				members,
				failures,
				...(autoVerifier ? { autoVerifier } : {}),
			};
		},
	};
}

/** Tool receipt for an escalated fan-out: what became a member, what failed,
 * and how the coordinator drives the swarm from here. */
export function formatEscalationReceipt(result: SwarmEscalationResult, notes: readonly string[]): string {
	const lines = [
		`Escalated to Swarm: ${result.members.length} subagent run${result.members.length === 1 ? "" : "s"} became swarm member${result.members.length === 1 ? "" : "s"}`
			+ ` (auto-escalation at ${SWARM_ESCALATION_MIN_LIVE_RUNS}+ live runs; pass \`swarm: false\` to keep plain runs).`,
		...result.members.map((member) => `- @${member.name} [${member.role}] · ${member.state}`),
		...(result.autoVerifier
			? [`Standing verifier @${result.autoVerifier.name} joined (read-only; idle until an author or you tag it).`]
			: []),
		'Swarm tools swarm_post and swarm_board are active; subagent tools are paused until swarm({ action: "end" }).',
		'Pi wakes you on @coordinator, @all, @#channel, or [stall] posts — never poll the board. Name the work with swarm({ action: "title", ... }); when the verifier approved it, post [done] <summary> and end the swarm.',
		...notes,
		...(result.failures.length
			? ['Startup failures (retry with swarm({ action: "add", ... })):', ...result.failures.map((failure) => `- ${failure}`)]
			: []),
	];
	return lines.join("\n");
}
