/** Automatic escalation from a plain `subagent` fan-out (3+ live runs) to Swarm mode. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../configuration/config.ts";
import type { IsolationMode } from "../isolation/worktree.ts";
import { formatTaskSummary, resolveRunLabels } from "../presentation/monitor.ts";
import { createSerialQueue } from "./board.ts";
import type { SwarmController } from "./controller.ts";

export const SWARM_ESCALATION_MIN_LIVE_RUNS = 3;
type EscalatedMember = Awaited<ReturnType<SwarmController["addMember"]>>["members"][number];

export interface EscalationTask { agent: string; task: string; cwd: string; isolation?: IsolationMode }
export interface SwarmEscalationResult { started: boolean; startError?: string; members: EscalatedMember[]; failures: string[]; autoVerifier?: EscalatedMember }
export interface SwarmEscalation { escalate(ctx: ExtensionContext, tasks: readonly EscalationTask[]): Promise<SwarmEscalationResult> }

/** Interactive calls escalate at the live-run threshold unless `swarm: false`; headless stays plain. */
export const shouldEscalateToSwarm = (o: { liveAfter: number; requested: boolean | undefined; interactive: boolean }): boolean =>
	o.interactive && o.requested !== false && o.liveAfter >= SWARM_ESCALATION_MIN_LIVE_RUNS;

const roleFor = (agent: string): "worker" | "researcher" => (agent === "worker" ? "worker" : "researcher");
const nextMemberName = (taken: Set<string>, role: string): string => {
	let i = 1;
	while (taken.has(`${role}-${i}`)) i++;
	const name = `${role}-${i}`;
	taken.add(name);
	return name;
};

export function createSwarmEscalator(controller: SwarmController, options: { userGoal?: () => string | undefined } = {}): SwarmEscalation {
	const serialize = createSerialQueue();
	return {
		escalate: (ctx, tasks) => serialize(async () => {
			const started = !controller.isActive();
			const labels = resolveRunLabels(tasks.map(({ task, cwd }) => ({ task, cwd })), { maxWidth: 40 });
			// Name every member once so the plan threads and the added members always agree (a new swarm has no members yet).
			const taken = new Set(started ? [] : controller.getSnapshot().members.map((m) => m.name));
			const names = tasks.map((t) => nextMemberName(taken, roleFor(t.agent)));
			if (started) {
				// The goal is the user's latest request (the real intent behind the fan-out), not a
				// description of the escalation; without one, the title falls back to thread titles.
				// No thread status: live member dots in the Overview show progress.
				const goal = options.userGoal?.()?.trim();
				try {
					await controller.start(ctx, {
						...(goal ? { goal: formatTaskSummary(goal, 240, false) } : {}),
						threads: tasks.map((t, i) => ({ id: `T${i + 1}`, title: labels[i] || `Task ${i + 1}`, goal: formatTaskSummary(t.task, 96, false), members: [names[i]!] })),
					});
				} catch (error) { return { started: false, startError: errorMessage(error), members: [], failures: [] }; }
			}
			const members: EscalatedMember[] = [], failures: string[] = [];
			let autoVerifier: EscalatedMember | undefined;
			for (const [i, task] of tasks.entries()) {
				const role = roleFor(task.agent), name = names[i]!;
				try {
					const added = await controller.addMember({ name, role, brief: task.task, cwd: task.cwd, ...(role === "worker" && task.isolation ? { isolation: task.isolation } : {}) }, ctx);
					members.push(...added.members);
					failures.push(...added.failures);
					autoVerifier ??= added.autoVerifier;
				} catch (error) { failures.push(`@${name}: ${errorMessage(error)}`); }
			}
			if (started && members.length === 0) {
				await controller.end("Auto-escalation added no members.").catch(() => undefined);
				return { started: false, startError: `no swarm member started (${failures.join("; ") || "no reason reported"})`, members: [], failures };
			}
			return { started, members, failures, ...(autoVerifier ? { autoVerifier } : {}) };
		}),
	};
}

export function formatEscalationReceipt(result: SwarmEscalationResult, notes: readonly string[]): string {
	const s = result.members.length === 1 ? "" : "s";
	return [
		`Escalated to Swarm: ${result.members.length} subagent run${s} became swarm member${s} (auto-escalation at ${SWARM_ESCALATION_MIN_LIVE_RUNS}+ live runs; pass \`swarm: false\` to keep plain runs).`,
		...result.members.map((m) => `- @${m.name} [${m.role}] · ${m.state}`),
		...(result.autoVerifier ? [`Standing verifier @${result.autoVerifier.name} joined (read-only; idle until an author or you tag it).`] : []),
		'Swarm tools swarm_post and swarm_board are active; subagent tools are paused until swarm({ action: "end" }).',
		'Pi wakes you on @coordinator, @all, @#channel, or [stall] posts — never poll the board. Set the real title and goal with swarm({ action: "title", title, goal }); when the verifier approved the work, post [done] <summary> and end the swarm.',
		...notes,
		...(result.failures.length ? ['Startup failures (retry with swarm({ action: "add", ... })):', ...result.failures.map((f) => `- ${f}`)] : []),
	].join("\n");
}
