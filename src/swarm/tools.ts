/** Parent-side Swarm coordinator tools (`swarm`, `swarm_post`, `swarm_board`) and automatic fan-out escalation. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createSerialQueue, errorMessage } from "../storage/fs.ts";
import { boardReadParams, optBool, optEnum, optStr, reqStr, stringEnum, THINKING_LEVELS, toolReply } from "../core/config.ts";
import { formatRetainedWorktreeNote, formatTaskSummary, oneLine, resolveRunLabels } from "../core/monitor.ts";
import { renderToolResult, type EscalationTask, type SwarmEscalation, type SwarmEscalationResult } from "../agents/tools.ts";
import { formatBoardPage, normalizeChannelName, normalizeMemberName } from "./board.ts";
import { SWARM_INACTIVE_HINT, type SwarmController } from "./controller.ts";

const PlanThreadSchema = Type.Object({ id: reqStr("Short thread identifier (e.g. T1)."), title: reqStr("Thread title."), goal: reqStr("Thread goal or deliverable."), members: Type.Array(Type.String({ minLength: 1 }), { description: "Assigned member names." }), status: optEnum(["pending", "in_progress", "verifying", "done", "blocked"] as const, "Optional progress status for this thread.") });
const SwarmParams = Type.Object({
	action: stringEnum(["start", "end", "title", "add", "model", "models", "retire", "channel", "status"] as const, { description: "Swarm control action: start (activate Swarm mode; in interactive sessions a subagent fan-out of 3+ runs does this automatically), title (set title/goal/plan), add (spawn member or sharded group), model (switch waiting/failed member model, optionally resume: true), models (list selectable models), retire (stop and remove member), channel (create/subscribe/unsubscribe/list/archive), status (overview, or pass name for one member), or end (optionally post summary [done] and close Swarm)." }),
	title: optStr('Swarm title (action: "start" or "title").'), goal: optStr('High-level swarm goal (action: "start" or "title").'),
	threads: Type.Optional(Type.Array(PlanThreadSchema, { description: 'Structured plan threads shown in /swarm board (action: "start" or "title").' })),
	name: optStr('Member name (lowercase ^[a-z][a-z0-9-]{0,31}$; not "coordinator" or "all"). Also filters action: "status".'),
	role: optEnum(["worker", "researcher", "verifier"] as const, 'Member role (action: "add"; default: "worker"). "verifier" is the mandatory read-only nitpicker (defaults to worker\'s strongest mode); "researcher" is read-only research.'),
	brief: optStr('Public, self-contained assignment brief posted to the board (action: "add").'),
	tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, pattern: "\\S" }), { minItems: 1, description: 'Optional sharded slices for action: "add" (no cap); spawns <name>-1..<name>-N addressed together as @<name>.' })),
	cwd: optStr('Member working directory relative to session cwd (action: "add").'),
	isolation: optEnum(["shared", "worktree"] as const, 'Isolation mode for worker members (action: "add"; default: auto worktree, which snapshots the current checkout including uncommitted edits and untracked files, so shared is rarely needed).'),
	channels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'Existing channels to subscribe the new member to (action: "add").' })),
	fork: optStr('Copy a waiting/failed member\'s retained session into the new member (action: "add").'),
	model: optStr('Model ref provider/model-id (action: "add" or "model"; pass "" in "model" to clear override).'),
	thinking: optEnum(THINKING_LEVELS, 'Thinking level override (action: "add" or "model").'),
	resume: optBool('For action: "model": immediately post a wake message on the board to resume the member on the new model.'),
	all: optBool('For action: "models": include registry models outside /scoped-models.'),
	summary: optStr('For action: "end": post a final [done] summary before ending Swarm.'),
	force: optBool('For action: "end": end even if worker deliverables have not yet been reviewed by the verifier.'),
	op: optEnum(["create", "subscribe", "unsubscribe", "list", "archive"] as const, 'Channel operation (action: "channel").'),
	channel: optStr('Channel name (action: "channel").'), topic: optStr('Channel topic (action: "channel", op: "create").'),
});
const fail = (text: string) => toolReply(text, {}, true);
const roleFor = (agent: string): "worker" | "researcher" => (agent === "worker" ? "worker" : "researcher");
const nextMemberName = (taken: Set<string>, role: string): string => { let i = 1; while (taken.has(`${role}-${i}`)) i++; const n = `${role}-${i}`; taken.add(n); return n; };
/** "steered @a; woke @b; queued @c" notes for a coordinator post, shared by `swarm_post` and direct `@mention` routing. */
export const formatRouteNotes = (res: { steeredMembers: readonly string[]; wokeMembers: readonly string[]; queuedMembers: readonly string[] }): string[] =>
	([["steered", res.steeredMembers], ["woke", res.wokeMembers], ["queued", res.queuedMembers]] as const).flatMap(([verb, names]) => (names.length ? [`${verb} ${names.map((m) => `@${m}`).join(", ")}`] : []));

export function createSwarmEscalator(controller: SwarmController, options: { userGoal?: () => string | undefined } = {}): SwarmEscalation {
	const serialize = createSerialQueue();
	type EscalatedMember = Awaited<ReturnType<SwarmController["addMember"]>>["members"][number];
	return {
		escalate: (ctx: ExtensionContext, tasks: readonly EscalationTask[], signal?: AbortSignal): Promise<SwarmEscalationResult> => serialize(async () => {
			if (signal?.aborted) return { started: false, startError: "escalation cancelled", members: [], failures: [] };
			const started = !controller.isActive(), labels = resolveRunLabels(tasks.map(({ task, cwd }) => ({ task, cwd })), { maxWidth: 40 });
			const taken = new Set(started ? [] : controller.getSnapshot().members.map((m) => m.name)), names = tasks.map((t) => nextMemberName(taken, roleFor(t.agent)));
			if (started) {
				const goal = options.userGoal?.()?.trim();
				try { await controller.start(ctx, { ...(goal ? { goal: formatTaskSummary(goal, 240, false) } : {}), threads: tasks.map((t, i) => ({ id: `T${i + 1}`, title: labels[i] || `Task ${i + 1}`, goal: formatTaskSummary(t.task, 96, false), members: [names[i]!] })) }, signal); }
				catch (error) { return { started: false, startError: errorMessage(error), members: [], failures: [] }; }
			}
			const members: EscalatedMember[] = [], failures: string[] = []; let autoVerifier: EscalatedMember | undefined;
			for (const [i, task] of tasks.entries()) {
				if (signal?.aborted) break;
				const role = roleFor(task.agent), name = names[i]!;
				try { const added = await controller.addMember({ name, role, brief: task.task, cwd: task.cwd, ...(role === "worker" && task.isolation ? { isolation: task.isolation } : {}) }, ctx, signal); members.push(...added.members); failures.push(...added.failures); autoVerifier ??= added.autoVerifier; }
				catch (error) { failures.push(`@${name}: ${errorMessage(error)}`); }
			}
			if (started && (signal?.aborted || members.length === 0)) {
				await controller.end(signal?.aborted ? "Auto-escalation cancelled." : "Auto-escalation added no members.").catch(() => undefined);
				return { started: false, startError: signal?.aborted ? "escalation cancelled" : `no swarm member started (${failures.join("; ") || "no reason reported"})`, members: [], failures };
			}
			return { started, members, failures, ...(autoVerifier ? { autoVerifier } : {}) };
		}),
	};
}

export function registerSwarmTools(pi: ExtensionAPI, controller: SwarmController): void {
	pi.registerTool({
		name: "swarm", label: "Swarm", defaultActive: true, exposure: "model-only", executionMode: "sequential",
		description: 'Start or manage a multi-agent Swarm over a shared board. `subagent` escalates to Swarm automatically in interactive sessions once a call would leave 3+ runs live; call action: "start" by hand only to set up the board (title, goal, threads) before any member exists. Every Swarm keeps a nitpicking verifier (auto-added with the first member). Other actions (title, add, model, retire, channel, status, end) require an active Swarm.',
		promptSnippet: "Start or manage a multi-agent Swarm (shared board, named workers, verifiers) for heavy multi-stream tasks",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, parameters: SwarmParams,
		async execute(_id, params, signal, _upd, ctx) {
			controller.setContext(ctx);
			try {
				if (params.action === "models") return toolReply(controller.listModels(ctx, { all: params.all }), { all: Boolean(params.all) });
				if (params.action === "start") {
					const alreadyActive = controller.isActive(), planUpdate = alreadyActive && Boolean(params.title?.trim() || params.goal !== undefined || params.threads !== undefined);
					const snap = await controller.start(ctx, { title: params.title, goal: params.goal, threads: params.threads }, signal);
					return toolReply(planUpdate ? `Swarm mode is already active; updated its plan: ${snap.title}${snap.goal ? ` — ${snap.goal}` : ""}.` : alreadyActive ? `Swarm mode is already active.\n${controller.formatCompactStatus()}` : `Swarm mode started: ${snap.title}${snap.goal ? ` — ${snap.goal}` : ""}. Use swarm_post and swarm_board alongside your normal tools; add members with swarm({ action: "add", ... }).`, { snapshot: snap, alreadyActive });
				}
				if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
				switch (params.action) {
					case "end": {
						const unverified = !params.force ? controller.getUnverifiedWorkerReason() : undefined; if (unverified) return fail(unverified);
						const rawSummary = params.summary?.trim();
						if (rawSummary) await controller.postAsCoordinator(/\[done\]/iu.test(rawSummary) ? rawSummary : `[done] ${rawSummary}`, undefined, ctx, { noWake: true });
						const snap = controller.getSnapshot(), memberCount = snap.members.length, summary = await controller.end("Ended by swarm tool.");
						const retainedNote = formatRetainedWorktreeNote(summary.retainedIntegration, summary.recoveryPaths);
						const notes = [rawSummary && `Summary: ${rawSummary}`, summary.spendSummary && `Spend: ${summary.spendSummary}`, summary.stoppedMembers.length && `Stopped active members: ${summary.stoppedMembers.join(", ")}.`, retainedNote, summary.pendingIntegration.length && `Worktree integration still finalizing for ${summary.pendingIntegration.join(", ")}.`].filter((v): v is string => Boolean(v));
						return toolReply([`Swarm mode ended (${snap.title}, #${snap.head} post${snap.head === 1 ? "" : "s"}, ${memberCount} member${memberCount === 1 ? "" : "s"}).`, ...notes].join("\n"), { endedTitle: snap.title, head: snap.head, memberCount, ...summary });
					}
					case "title": { const snap = await controller.setTitleAndPlan({ title: params.title, goal: params.goal, threads: params.threads }), n = snap.threads.length; return toolReply(`Updated swarm plan: ${snap.title}${snap.goal ? ` — ${snap.goal}` : ""}${n ? ` (${n} thread${n === 1 ? "" : "s"})` : ""}`, { snapshot: snap }); }
					case "add": {
						if (!params.name?.trim()) return fail('action: "add" requires name.');
						if (!params.brief?.trim()) return fail('action: "add" requires a non-empty brief.');
						const { name, role, brief, tasks, cwd, isolation, channels, fork, model, thinking } = params;
						const added = await controller.addMember({ name, role, brief, tasks, cwd, isolation, channels, fork, model, thinking }, ctx, signal);
						const text = `Added ${added.members.map((m) => `@${m.name} [${m.role}]`).join(", ")} (brief posted at ${added.posts.map((p) => `#${p.seq}`).join(", ")}).`
							+ (added.failures.length ? `\nStartup failures:\n- ${added.failures.join("\n- ")}` : "")
							+ (added.autoVerifier ? `\nStanding verifier @${added.autoVerifier.name} joined (read-only, role verifier, idle until you or an author tag it): every swarm keeps a nitpicking reviewer.` : "");
						return toolReply(text, added, added.failures.length === added.members.length);
					}
					case "model": {
						if (!params.name?.trim()) return fail('action: "model" requires name.');
						const m = await controller.switchMemberModel({ name: params.name, model: params.model, thinking: params.thinking, resume: params.resume }, ctx, signal);
						return toolReply(`Updated @${m.name} model to ${m.model ?? "role default"}${m.thinking ? ` (thinking: ${m.thinking})` : ""}${params.resume ? ` and woke @${m.name} to resume.` : `. Post @${m.name} on the board to wake it on the new model.`}`, { member: m, resumed: Boolean(params.resume) });
					}
					case "retire": { if (!params.name?.trim()) return fail('action: "retire" requires name.'); const member = await controller.retireMember(params.name); return toolReply(`Retired @${member.name} (name cannot be reused).`, { member }); }
					case "channel":
						if (!params.op) return fail('action: "channel" requires op (create|subscribe|unsubscribe|list|archive).');
						return toolReply(await controller.channelOp({ op: params.op, channel: params.channel, topic: params.topic, name: params.name }), { op: params.op, channel: params.channel });
					case "status": { const res = await controller.status(params.name); return toolReply(res.text, { snapshot: res.snapshot }); }
				}
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new TruncatedText(theme.fg("toolTitle", theme.bold("swarm ")) + theme.fg("accent", [args.action, typeof args.name === "string" && oneLine(args.name) ? `@${oneLine(args.name)}` : undefined, args.op, typeof args.channel === "string" && oneLine(args.channel) ? `#${oneLine(args.channel)}` : undefined].filter(Boolean).join(" ") || "…")),
		renderResult: renderToolResult("swarm ", 72),
	});

	pi.registerTool({
		name: "swarm_post", label: "Swarm Post", defaultActive: true, exposure: "model-only", executionMode: "sequential",
		description: "Post a message to the Swarm board as coordinator. Mention @name, @#channel, or @all to wake target members. Post [done] <summary> without @ mentions to mark the swarm complete and silence stall alerts.",
		promptSnippet: "Post a message to the Swarm board as coordinator",
		promptGuidelines: ["Swarm members cannot see your text replies: whenever you or the user send mid-run changes, feedback, or course corrections during an active Swarm, call swarm_post tagging @name in that turn instead of only replying in text."],
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		parameters: Type.Object({ text: reqStr("Message to post on the board."), channel: optStr('Target channel name (default: "main").') }),
		async execute(_id, params, signal, _upd, ctx) {
			if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
			try {
				const res = await controller.postAsCoordinator(params.text, params.channel, ctx, { signal });
				const notes = [...formatRouteNotes(res), ...(res.markedDone ? ['swarm marked [done] — call swarm({ action: "end" }) to close the board'] : [])];
				return toolReply(`Posted #${res.post.seq} in #${res.post.channel}${notes.length ? ` (${notes.join("; ")})` : ""}${res.warnings.length ? `\nWarning: ${res.warnings.join("; ")}` : ""}`, res);
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new TruncatedText(theme.fg("toolTitle", theme.bold("swarm_post ")) + theme.fg("accent", typeof args.channel === "string" && oneLine(args.channel) ? `#${oneLine(args.channel)} ` : "") + theme.fg("dim", typeof args.text === "string" ? formatTaskSummary(args.text, 72, false) : "")),
		renderResult: renderToolResult("swarm_post ", 72),
	});

	pi.registerTool({
		name: "swarm_board", label: "Swarm Board", defaultActive: true, exposure: "model-only", executionMode: "parallel",
		description: "Read paginated posts from the Swarm board. Do not poll — Pi wakes you automatically on @coordinator, @all, @#channel, or [stall].",
		promptSnippet: "Read paginated Swarm board posts",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: boardReadParams({ channel: 'Filter by channel name, or "*" for all channels.', from: "Filter by author (member name or coordinator)." }),
		async execute(_id, params, _sig, _upd, ctx) {
			if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
			controller.setContext(ctx);
			try {
				const channel = params.channel ? normalizeChannelName(params.channel) : undefined, from = params.from ? normalizeMemberName(params.from) : undefined;
				const res = await controller.readAsCoordinator({ ...params, channel, from });
				return toolReply(formatBoardPage(res, { channel, from }), res);
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new Text(theme.fg("toolTitle", theme.bold("swarm_board ")) + theme.fg("accent", args.seqs?.length ? `seqs ${args.seqs.map((s) => `#${s}`).join(",")}` : args.since !== undefined ? `since #${args.since}` : typeof args.channel === "string" && oneLine(args.channel) ? `#${oneLine(args.channel)}` : "all"), 0, 0),
		renderResult: renderToolResult("swarm_board ", 72),
	});
}
