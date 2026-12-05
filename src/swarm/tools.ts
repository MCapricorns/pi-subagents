/** Parent-side Swarm coordinator tools (`swarm`, `swarm_post`, `swarm_board`). */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { errorMessage } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { formatTaskSummary } from "../presentation/monitor.ts";
import { formatBoardPage, normalizeChannelName, normalizeMemberName } from "./board.ts";
import { SWARM_INACTIVE_HINT, type SwarmController } from "./controller.ts";

const reqStr = (description: string) => Type.String({ minLength: 1, pattern: "\\S", description });
const optStr = (description: string) => Type.Optional(Type.String({ description }));
const optBool = (description: string) => Type.Optional(Type.Boolean({ description }));
const optInt = (minimum: number, description: string, maximum?: number) => Type.Optional(Type.Integer({ minimum, ...(maximum ? { maximum } : {}), description }));
const optEnum = <T extends readonly string[]>(values: T, description: string) => Type.Optional(stringEnum(values, { description }));

const PlanThreadSchema = Type.Object({
	id: reqStr("Short thread identifier (e.g. T1)."), title: reqStr("Thread title."), goal: reqStr("Thread goal or deliverable."),
	members: Type.Array(Type.String({ minLength: 1 }), { description: "Assigned member names." }),
	status: optEnum(["pending", "in_progress", "verifying", "done", "blocked"] as const, "Optional progress status for this thread."),
});

const SwarmParams = Type.Object({
	action: stringEnum(["start", "end", "title", "add", "model", "models", "retire", "channel", "status"] as const, {
		description: "Swarm control action: start (activate Swarm mode; a subagent fan-out of 3+ runs does this automatically), title (set title/goal/plan), add (spawn member or sharded group), model (switch waiting/failed member model, optionally resume: true), models (list selectable models), retire (stop and remove member), channel (create/subscribe/unsubscribe/list/archive), status (overview, or pass name for one member), or end (optionally post summary [done], stop Swarm, and restore normal subagent tools).",
	}),
	title: optStr('Swarm title (action: "start" or "title").'),
	goal: optStr('High-level swarm goal (action: "start" or "title").'),
	threads: Type.Optional(Type.Array(PlanThreadSchema, { description: 'Structured plan threads shown in /swarm board (action: "start" or "title").' })),
	name: optStr('Member name (lowercase ^[a-z][a-z0-9-]{0,31}$; not "coordinator" or "all"). Also filters action: "status".'),
	role: optEnum(["worker", "researcher", "verifier"] as const, 'Member role (action: "add"; default: "worker"). "verifier" is the mandatory read-only nitpicker (defaults to worker\'s strongest mode); "researcher" is read-only research.'),
	brief: optStr('Public, self-contained assignment brief posted to the board (action: "add").'),
	tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, pattern: "\\S" }), { minItems: 1, maxItems: MAX_CONCURRENT_SUBAGENTS, description: 'Optional 1–5 sharded slices for action: "add"; spawns <name>-1..<name>-N addressed together as @<name>.' })),
	cwd: optStr('Member working directory relative to session cwd (action: "add").'),
	isolation: optEnum(["shared", "worktree"] as const, 'Isolation mode for worker members (action: "add"; default: auto worktree).'),
	channels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'Existing channels to subscribe the new member to (action: "add").' })),
	fork: optStr('Copy a waiting/failed member\'s retained session into the new member (action: "add").'),
	model: optStr('Model ref provider/model-id (action: "add" or "model"; pass "" in "model" to clear override).'),
	thinking: optEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, 'Thinking level override (action: "add" or "model").'),
	resume: optBool('For action: "model": immediately post a wake message on the board to resume the member on the new model.'),
	all: optBool('For action: "models": include registry models outside /scoped-models.'),
	summary: optStr('For action: "end": post a final [done] summary before ending Swarm.'),
	force: optBool('For action: "end": end even if worker deliverables have not yet been reviewed by the verifier.'),
	op: optEnum(["create", "subscribe", "unsubscribe", "list", "archive"] as const, 'Channel operation (action: "channel").'),
	channel: optStr('Channel name (action: "channel").'),
	topic: optStr('Channel topic (action: "channel", op: "create").'),
});

const extractText = (result: { content?: unknown }, expanded: boolean): string =>
	((result.content ?? []) as Array<{ type: string; text?: string }>)
		.map((p) => ((!expanded || p.type === "text") && typeof p.text === "string" ? p.text : ""))
		.join(expanded ? "\n" : " ");

const renderResultFor = (label: string) => (result: { content?: unknown }, options: { expanded?: boolean }, theme: Theme): Text =>
	options.expanded
		? new Text(stripVTControlCharacters(extractText(result, true)), 0, 0)
		: new Text(theme.fg("toolTitle", theme.bold(label)) + theme.fg("dim", formatTaskSummary(extractText(result, false).trim().split("\n").find((l) => l.trim()) ?? "(no output)", 72, false)), 0, 0);

const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true as const });
const ok = <D>(text: string, details: D, isError = false) => ({ content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true as const } : {}) });

export function registerSwarmTools(pi: ExtensionAPI, controller: SwarmController): void {
	pi.registerTool({
		name: "swarm", label: "Swarm", defaultActive: true, exposure: "model-only", executionMode: "sequential",
		description: 'Start or manage a multi-agent Swarm over a shared board. `subagent` escalates to Swarm automatically once a call would leave 3+ runs live; call action: "start" by hand only to set up the board (title, goal, threads) before any member exists. Every Swarm keeps a nitpicking verifier (auto-added with the first member). Other actions (title, add, model, retire, channel, status, end) require an active Swarm.',
		promptSnippet: "Start or manage a multi-agent Swarm (shared board, named workers, verifiers) for heavy multi-stream tasks",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		parameters: SwarmParams,
		async execute(_id, params, _sig, _upd, ctx) {
			controller.setContext(ctx);
			try {
				if (params.action === "models") return ok(controller.listModels(ctx, { all: params.all }), { all: Boolean(params.all) });
				if (params.action === "start") {
					const alreadyActive = controller.isActive();
					const snap = await controller.start(ctx, { title: params.title, goal: params.goal, threads: params.threads });
					return ok(alreadyActive ? `Swarm mode is already active.\n${controller.formatCompactStatus()}` : `Swarm mode started: ${snap.title}${snap.goal ? ` — ${snap.goal}` : ""}. Tools swarm_post and swarm_board are now active; normal subagent tools are paused until swarm({ action: "end" }) or /swarm end. Add members with swarm({ action: "add", ... }).`, { snapshot: snap, alreadyActive });
				}
				if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
				switch (params.action) {
					case "end": {
						const unverified = !params.force ? controller.getUnverifiedWorkerReason() : undefined;
						if (unverified) return fail(unverified);
						const rawSummary = params.summary?.trim();
						if (rawSummary) await controller.postAsCoordinator(/\[done\]/iu.test(rawSummary) ? rawSummary : `[done] ${rawSummary}`, undefined, ctx, { noWake: true });
						const snap = controller.getSnapshot(), memberCount = snap.members.length, summary = await controller.end("Ended by swarm tool.");
						const notes = [
							...(rawSummary ? [`Summary: ${rawSummary}`] : []),
							...(summary.stoppedMembers.length ? [`Stopped active members: ${summary.stoppedMembers.join(", ")}.`] : []),
							...(summary.retainedIntegration.length ? [`Worktree integration failed for ${summary.retainedIntegration.join(", ")}; recovery artifacts kept${summary.recoveryPaths.length ? ` (${summary.recoveryPaths.join(", ")})` : ""}.`] : []),
							...(summary.pendingIntegration.length ? [`Worktree integration still finalizing for ${summary.pendingIntegration.join(", ")}.`] : []),
						];
						return ok([`Swarm mode ended (${snap.title}, #${snap.head} post${snap.head === 1 ? "" : "s"}, ${memberCount} member${memberCount === 1 ? "" : "s"}); normal subagent tools restored.`, ...notes].join("\n"), { endedTitle: snap.title, head: snap.head, memberCount, ...summary });
					}
					case "title": {
						const snap = await controller.setTitleAndPlan({ title: params.title, goal: params.goal, threads: params.threads }), n = snap.plan?.threads.length ?? 0;
						return ok(`Updated swarm plan: ${snap.title}${snap.goal ? ` — ${snap.goal}` : ""}${n ? ` (${n} thread${n === 1 ? "" : "s"})` : ""}`, { snapshot: snap });
					}
					case "add": {
						if (!params.name?.trim()) return fail('action: "add" requires name.');
						if (!params.brief?.trim()) return fail('action: "add" requires a non-empty brief.');
						const { name, role, brief, tasks, cwd, isolation, channels, fork, model, thinking } = params;
						const added = await controller.addMember({ name, role, brief, tasks, cwd, isolation, channels, fork, model, thinking }, ctx);
						const text = `Added ${added.members.map((m) => `@${m.name} [${m.role}]`).join(", ")} (brief posted at ${added.posts.map((p) => `#${p.seq}`).join(", ")}).`
							+ (added.failures.length ? `\nStartup failures:\n- ${added.failures.join("\n- ")}` : "")
							+ (added.autoVerifier ? `\nStanding verifier @${added.autoVerifier.name} joined (read-only, role verifier, idle until you or an author tag it): every swarm keeps a nitpicking reviewer.` : "");
						return ok(text, added, added.failures.length === added.members.length);
					}
					case "model": {
						if (!params.name?.trim()) return fail('action: "model" requires name.');
						const member = await controller.switchMemberModel({ name: params.name, model: params.model, thinking: params.thinking, resume: params.resume }, ctx);
						return ok(`Updated @${member.name} model to ${member.model ?? "role default"}${member.thinking ? ` (thinking: ${member.thinking})` : ""}${params.resume ? ` and woke @${member.name} to resume.` : `. Post @${member.name} on the board to wake it on the new model.`}`, { member, resumed: Boolean(params.resume) });
					}
					case "retire": {
						if (!params.name?.trim()) return fail('action: "retire" requires name.');
						const member = await controller.retireMember(params.name);
						return ok(`Retired @${member.name} (name cannot be reused).`, { member });
					}
					case "channel":
						if (!params.op) return fail('action: "channel" requires op (create|subscribe|unsubscribe|list|archive).');
						return ok(await controller.channelOp({ op: params.op, channel: params.channel, topic: params.topic, name: params.name }), { op: params.op, channel: params.channel });
					case "status": {
						const res = await controller.status(params.name);
						return ok(res.text, { snapshot: res.snapshot });
					}
				}
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new TruncatedText(theme.fg("toolTitle", theme.bold("swarm ")) + theme.fg("accent", [args.action, args.name ? `@${args.name}` : undefined, args.op, args.channel ? `#${args.channel}` : undefined].filter(Boolean).join(" ") || "…")),
		renderResult: renderResultFor("swarm "),
	});

	pi.registerTool({
		name: "swarm_post", label: "Swarm Post", defaultActive: false, exposure: "model-only", executionMode: "sequential",
		description: "Post a message to the Swarm board as coordinator. Mention @name, @#channel, or @all to wake target members. Post [done] <summary> without @ mentions to mark the swarm complete and silence stall alerts.",
		promptSnippet: "Post a message to the Swarm board as coordinator",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		parameters: Type.Object({ text: reqStr("Message to post on the board."), channel: optStr('Target channel name (default: "main").') }),
		async execute(_id, params, _sig, _upd, ctx) {
			if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
			try {
				const res = await controller.postAsCoordinator(params.text, params.channel, ctx);
				const notes = [
					...(res.wokeMembers.length ? [`woke ${res.wokeMembers.map((m) => `@${m}`).join(", ")}`] : []),
					...(res.queuedMembers.length ? [`queued ${res.queuedMembers.map((m) => `@${m}`).join(", ")}`] : []),
					...(res.markedDone ? ['swarm marked [done] — call swarm({ action: "end" }) to close the board'] : []),
				];
				return ok(`Posted #${res.post.seq} in #${res.post.channel}${notes.length ? ` (${notes.join("; ")})` : ""}${res.warnings.length ? `\nWarning: ${res.warnings.join("; ")}` : ""}`, res);
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new TruncatedText(theme.fg("toolTitle", theme.bold("swarm_post ")) + theme.fg("accent", typeof args.channel === "string" && args.channel.trim() ? `#${args.channel.trim()} ` : "") + theme.fg("dim", typeof args.text === "string" ? formatTaskSummary(args.text, 72, false) : "")),
		renderResult: renderResultFor("swarm_post "),
	});

	pi.registerTool({
		name: "swarm_board", label: "Swarm Board", defaultActive: false, exposure: "model-only", executionMode: "parallel",
		description: "Read paginated posts from the Swarm board. Do not poll — Pi wakes you automatically on @coordinator, @all, @#channel, or [stall].",
		promptSnippet: "Read paginated Swarm board posts",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: Type.Object({
			since: optInt(0, "Read posts strictly after this sequence number."),
			seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
			channel: optStr('Filter by channel name, or "*" for all channels.'),
			from: optStr("Filter by author (member name or coordinator)."),
			limit: optInt(1, "Maximum number of posts to return.", 100),
			tail: optInt(1, "Return only the newest N matching posts.", 100),
		}),
		async execute(_id, params, _sig, _upd, ctx) {
			if (!controller.isActive()) return fail(SWARM_INACTIVE_HINT);
			controller.setContext(ctx);
			try {
				const channel = params.channel ? normalizeChannelName(params.channel) : undefined, from = params.from ? normalizeMemberName(params.from) : undefined;
				const res = await controller.readAsCoordinator({ ...params, channel, from });
				return ok(formatBoardPage(res, { channel, from }), res);
			} catch (error) { return fail(errorMessage(error)); }
		},
		renderCall: (args, theme) => new Text(theme.fg("toolTitle", theme.bold("swarm_board ")) + theme.fg("accent", args.seqs?.length ? `seqs ${args.seqs.map((s) => `#${s}`).join(",")}` : args.since !== undefined ? `since #${args.since}` : args.channel ? `#${args.channel}` : "all"), 0, 0),
		renderResult: renderResultFor("swarm_board "),
	});
}
