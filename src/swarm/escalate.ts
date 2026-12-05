/** Automatic escalation from a plain `subagent` fan-out (3+ live runs) to Swarm mode. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../configuration/config.ts";
import type { IsolationMode } from "../isolation/worktree.ts";
import { formatTaskSummary, resolveRunLabels } from "../presentation/monitor.ts";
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

export function createSwarmEscalator(controller: SwarmController): SwarmEscalation {
	let queue: Promise<unknown> = Promise.resolve();
	const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = queue.then(fn, fn);
		queue = next.then(() => undefined, () => undefined);
		return next;
	};
	return {
		escalate: (ctx, tasks) => serialize(async () => {
			const started = !controller.isActive();
			const labels = resolveRunLabels(tasks.map(({ task, cwd }) => ({ task, cwd })), { maxWidth: 40 });
			if (started) {
				const preview = new Set<string>(), planned = tasks.map((t) => nextMemberName(preview, roleFor(t.agent)));
				try {
					await controller.start(ctx, {
						title: formatTaskSummary(labels.filter(Boolean).slice(0, 2).join(" + ") || "Multi-stream work", 48, false),
						goal: `Auto-escalated from a subagent fan-out of ${tasks.length} parallel run${tasks.length === 1 ? "" : "s"}.`,
						threads: tasks.map((t, i) => ({ id: `T${i + 1}`, title: labels[i] || `Task ${i + 1}`, goal: formatTaskSummary(t.task, 96, false), members: [planned[i]!], status: "in_progress" })),
					});
				} catch (error) { return { started: false, startError: errorMessage(error), members: [], failures: [] }; }
			}
			const taken = new Set(controller.getSnapshot().members.map((m) => m.name));
			const members: EscalatedMember[] = [], failures: string[] = [];
			let autoVerifier: EscalatedMember | undefined;
			for (const task of tasks) {
				const role = roleFor(task.agent), name = nextMemberName(taken, role);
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
		'Pi wakes you on @coordinator, @all, @#channel, or [stall] posts — never poll the board. Name the work with swarm({ action: "title", ... }); when the verifier approved it, post [done] <summary> and end the swarm.',
		...notes,
		...(result.failures.length ? ['Startup failures (retry with swarm({ action: "add", ... })):', ...result.failures.map((f) => `- ${f}`)] : []),
	].join("\n");
}
