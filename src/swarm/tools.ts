/**
 * Parent-side Swarm coordinator tools (`swarm`, `swarm_post`, `swarm_board`).
 *
 * `swarm` is registered with `defaultActive: true` and `exposure: "model-only"`
 * (and no `promptGuidelines`) as the escalation entry point, while `swarm_post`
 * and `swarm_board` stay `defaultActive: false` until Swarm mode is active.
 * Starting Swarm mode swaps `swarm_post`/`swarm_board` in and `subagent*` out;
 * ending Swarm mode restores the exact previous active tool set.
 */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { errorMessage } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { formatTaskSummary } from "../presentation/monitor.ts";
import { formatBoardPage } from "./board.ts";
import type { SwarmController } from "./controller.ts";

const THINKING_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const PlanThreadSchema = Type.Object({
	id: Type.String({ minLength: 1, pattern: "\\S", description: "Short thread identifier (e.g. T1)." }),
	title: Type.String({ minLength: 1, pattern: "\\S", description: "Thread title." }),
	goal: Type.String({ minLength: 1, pattern: "\\S", description: "Thread goal or deliverable." }),
	members: Type.Array(Type.String({ minLength: 1 }), { description: "Assigned member names." }),
});

const SwarmParams = Type.Object({
	action: stringEnum(["start", "end", "title", "add", "model", "retire", "channel", "status"] as const, {
		description: "Swarm control action: start (activate Swarm mode for heavy multi-stream tasks), title (set title/goal/plan), add (spawn member or sharded group), model (switch waiting/failed member model), retire (stop and remove member), channel (create/subscribe/unsubscribe/list/archive), status, or end (stop Swarm and restore normal subagent tools).",
	}),
	title: Type.Optional(Type.String({ description: 'Swarm title (action: "start" or "title").' })),
	goal: Type.Optional(Type.String({ description: 'High-level swarm goal (action: "start" or "title").' })),
	threads: Type.Optional(Type.Array(PlanThreadSchema, { description: 'Structured plan threads shown in /swarm board (action: "start" or "title").' })),
	name: Type.Optional(Type.String({ description: 'Member name (lowercase ^[a-z][a-z0-9-]{0,31}$; not "coordinator" or "all").' })),
	role: Type.Optional(stringEnum(["worker", "researcher", "verifier"] as const, { description: 'Member role (action: "add"; default: "worker"). "verifier" is the mandatory read-only nitpicker that reviews authors; "researcher" is read-only research.' })),
	brief: Type.Optional(Type.String({ description: 'Public, self-contained assignment brief posted to the board (action: "add").' })),
	tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, pattern: "\\S" }), {
		minItems: 1,
		maxItems: MAX_CONCURRENT_SUBAGENTS,
		description: 'Optional 1–5 sharded slices for action: "add"; spawns <name>-1..<name>-N addressed together as @<name>.',
	})),
	cwd: Type.Optional(Type.String({ description: 'Member working directory relative to session cwd (action: "add").' })),
	isolation: Type.Optional(stringEnum(["shared", "worktree"] as const, { description: 'Isolation mode for worker members (action: "add"; default: auto worktree).' })),
	channels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'Existing channels to subscribe the new member to (action: "add").' })),
	fork: Type.Optional(Type.String({ description: 'Copy a waiting/failed member\'s retained session into the new member (action: "add").' })),
	model: Type.Optional(Type.String({ description: 'Model ref provider/model-id (action: "add" or "model"; omit in "model" to clear override).' })),
	thinking: Type.Optional(stringEnum(THINKING_VALUES, { description: 'Thinking level override (action: "add" or "model").' })),
	op: Type.Optional(stringEnum(["create", "subscribe", "unsubscribe", "list", "archive"] as const, { description: 'Channel operation (action: "channel").' })),
	channel: Type.Optional(Type.String({ description: 'Channel name (action: "channel").' })),
	topic: Type.Optional(Type.String({ description: 'Channel topic (action: "channel", op: "create").' })),
});

function renderFirstLine(result: { content?: unknown }, label: string, theme: Theme): Text {
	const parts = (result.content ?? []) as Array<{ type: string; text?: string }>;
	const text = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join(" ").trim();
	const firstLine = text.split("\n").find((line) => line.trim()) ?? "(no output)";
	return new Text(theme.fg("toolTitle", theme.bold(label)) + theme.fg("dim", formatTaskSummary(firstLine, 72, false)), 0, 0);
}

function renderExpandedText(result: { content?: unknown }): Text {
	const parts = (result.content ?? []) as Array<{ type: string; text?: string }>;
	const text = stripVTControlCharacters(
		parts.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n"),
	);
	return new Text(text, 0, 0);
}

function failResult(message: string) {
	return { content: [{ type: "text" as const, text: message }], details: {}, isError: true };
}

export function registerSwarmTools(pi: ExtensionAPI, controller: SwarmController): void {
	const INACTIVE_HINT = 'Swarm mode is not active. Call swarm({ action: "start", title, goal }) for heavy multi-stream work, or ask the user to run /swarm <goal>.';

	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description: 'Start or manage a multi-agent Swarm over a shared board. Use action: "start" ONLY when a task spans 3+ genuinely independent parallel streams or needs dedicated author + read-only verifier board coordination; use normal subagent for simpler work. Every Swarm keeps a nitpicking verifier (auto-added with the first member). Other actions (title, add, model, retire, channel, status, end) require an active Swarm.',
		promptSnippet: "Start or manage a multi-agent Swarm (shared board, named workers, verifiers) for heavy multi-stream tasks",
		defaultActive: true,
		exposure: "model-only",
		executionMode: "sequential",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: true,
		},
		parameters: SwarmParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			controller.setContext(ctx);
			try {
				if (params.action === "start") {
					const alreadyActive = controller.isActive();
					const snap = await controller.start(ctx, {
						title: params.title,
						goal: params.goal,
						threads: params.threads,
					});
					if (alreadyActive) {
						return {
							content: [{
								type: "text",
								text: "Swarm mode is already active.\n" + controller.formatCompactStatus(),
							}],
							details: { snapshot: snap, alreadyActive: true },
						};
					}
					return {
						content: [{
							type: "text",
							text: "Swarm mode started: " + snap.title
								+ (snap.goal ? " — " + snap.goal : "")
								+ '. Tools swarm_post and swarm_board are now active; normal subagent tools are paused until swarm({ action: "end" }) or /swarm end. Add members with swarm({ action: "add", ... }).',
						}],
						details: { snapshot: snap, alreadyActive: false },
					};
				}
				if (!controller.isActive()) {
					return failResult(INACTIVE_HINT);
				}
				switch (params.action) {
					case "end": {
						const snap = controller.getSnapshot();
						const memberCount = snap.members.length;
						await controller.end("Ended by swarm tool.");
						return {
							content: [{
								type: "text",
								text: "Swarm mode ended (" + snap.title + ", #" + snap.head + " post" + (snap.head === 1 ? "" : "s")
									+ ", " + memberCount + " member" + (memberCount === 1 ? "" : "s")
									+ "); normal subagent tools restored.",
							}],
							details: { endedTitle: snap.title, head: snap.head, memberCount },
						};
					}
					case "title": {
						const snap = await controller.setTitleAndPlan({
							title: params.title,
							goal: params.goal,
							threads: params.threads,
						});
						const threadCount = snap.plan?.threads.length ?? 0;
						return {
							content: [{
								type: "text",
								text: "Updated swarm plan: " + snap.title
									+ (snap.goal ? " — " + snap.goal : "")
									+ (threadCount ? " (" + threadCount + " thread" + (threadCount === 1 ? "" : "s") + ")" : ""),
							}],
							details: { snapshot: snap },
						};
					}
					case "add": {
						if (!params.name?.trim()) return failResult('action: "add" requires name.');
						if (!params.brief?.trim()) return failResult('action: "add" requires a non-empty brief.');
						const added = await controller.addMember({
							name: params.name,
							role: params.role,
							brief: params.brief,
							tasks: params.tasks,
							cwd: params.cwd,
							isolation: params.isolation,
							channels: params.channels,
							fork: params.fork,
							model: params.model,
							thinking: params.thinking,
						}, ctx);
						const names = added.members.map((m) => "@" + m.name + " [" + m.role + "]").join(", ");
						const seqs = added.posts.map((p) => "#" + p.seq).join(", ");
						const failNote = added.failures.length ? "\nStartup failures:\n- " + added.failures.join("\n- ") : "";
						return {
							content: [{
								type: "text",
								text: "Added " + names + " (brief posted at " + seqs + ")." + failNote
								+ (added.autoVerifier ? "\nStanding verifier @" + added.autoVerifier.name + " joined (read-only, role verifier, idle until you or an author tag it): every swarm keeps a nitpicking reviewer." : ""),
							}],
							details: added,
							...(added.failures.length === added.members.length ? { isError: true } : {}),
						};
					}
					case "model": {
						if (!params.name?.trim()) return failResult('action: "model" requires name.');
						const member = await controller.switchMemberModel({
							name: params.name,
							model: params.model,
							thinking: params.thinking,
						}, ctx);
						return {
							content: [{
								type: "text",
								text: "Updated @" + member.name + " model to " + (member.model ?? "role default")
									+ (member.thinking ? " (thinking: " + member.thinking + ")" : "")
									+ ". Post @" + member.name + " on the board to wake it on the new model.",
							}],
							details: { member },
						};
					}
					case "retire": {
						if (!params.name?.trim()) return failResult('action: "retire" requires name.');
						const member = await controller.retireMember(params.name);
						return {
							content: [{ type: "text", text: "Retired @" + member.name + " (name cannot be reused)." }],
							details: { member },
						};
					}
					case "channel": {
						if (!params.op) return failResult('action: "channel" requires op (create|subscribe|unsubscribe|list|archive).');
						const text = await controller.channelOp({
							op: params.op,
							channel: params.channel,
							topic: params.topic,
							name: params.name,
						});
						return { content: [{ type: "text", text }], details: { op: params.op, channel: params.channel } };
					}
					case "status": {
						const result = await controller.status();
						return { content: [{ type: "text", text: result.text }], details: { snapshot: result.snapshot } };
					}
				}
			} catch (error) {
				return failResult(errorMessage(error));
			}
		},
		renderCall(args, theme) {
			const detail = [args.action, args.name ? "@" + args.name : undefined, args.op, args.channel ? "#" + args.channel : undefined]
				.filter(Boolean)
				.join(" ");
			return new TruncatedText(theme.fg("toolTitle", theme.bold("swarm ")) + theme.fg("accent", detail || "…"));
		},
		renderResult(result, options, theme) {
			if (options.expanded) return renderExpandedText(result);
			return renderFirstLine(result, "swarm ", theme);
		},
	});

	pi.registerTool({
		name: "swarm_post",
		label: "Swarm Post",
		description: "Post a message to the Swarm board as coordinator. Mention @name, @#channel, or @all to wake target members. Post [done] <summary> without @ mentions to mark the swarm complete and silence stall alerts.",
		promptSnippet: "Post a message to the Swarm board as coordinator",
		defaultActive: false,
		exposure: "model-only",
		executionMode: "sequential",
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		parameters: Type.Object({
			text: Type.String({ minLength: 1, pattern: "\\S", description: "Message to post on the board." }),
			channel: Type.Optional(Type.String({ description: 'Target channel name (default: "main").' })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!controller.isActive()) {
				return failResult(INACTIVE_HINT);
			}
			try {
				const res = await controller.postAsCoordinator(params.text, params.channel, ctx);
				const notes: string[] = [];
				if (res.wokeMembers.length) notes.push("woke " + res.wokeMembers.map((m) => "@" + m).join(", "));
				if (res.queuedMembers.length) notes.push("queued " + res.queuedMembers.map((m) => "@" + m).join(", "));
				if (res.markedDone) notes.push("swarm marked [done]");
				return {
					content: [{
						type: "text",
						text: "Posted #" + res.post.seq + " in #" + res.post.channel + (notes.length ? " (" + notes.join("; ") + ")" : ""),
					}],
					details: res,
				};
			} catch (error) {
				return failResult(errorMessage(error));
			}
		},
		renderCall(args, theme) {
			const channel = typeof args.channel === "string" && args.channel.trim() ? "#" + args.channel.trim() + " " : "";
			const preview = typeof args.text === "string" ? formatTaskSummary(args.text, 72, false) : "";
			return new TruncatedText(theme.fg("toolTitle", theme.bold("swarm_post ")) + theme.fg("accent", channel) + theme.fg("dim", preview));
		},
		renderResult(result, options, theme) {
			if (options.expanded) return renderExpandedText(result);
			return renderFirstLine(result, "swarm_post ", theme);
		},
	});

	pi.registerTool({
		name: "swarm_board",
		label: "Swarm Board",
		description: "Read paginated posts from the Swarm board. Do not poll — Pi wakes you automatically on @coordinator, @all, @#channel, or [stall].",
		promptSnippet: "Read paginated Swarm board posts",
		defaultActive: false,
		exposure: "model-only",
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			since: Type.Optional(Type.Integer({ minimum: 0, description: "Read posts strictly after this sequence number." })),
			seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
			channel: Type.Optional(Type.String({ description: 'Filter by channel name, or "*" for all channels.' })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum number of posts to return." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!controller.isActive()) {
				return failResult(INACTIVE_HINT);
			}
			controller.setContext(ctx);
			try {
				const res = await controller.readAsCoordinator(params);
				return {
					content: [{ type: "text", text: formatBoardPage(res) }],
					details: res,
				};
			} catch (error) {
				return failResult(errorMessage(error));
			}
		},
		renderCall(args, theme) {
			const detail = args.seqs?.length
				? "seqs " + args.seqs.map((s) => "#" + s).join(",")
				: args.since !== undefined
					? "since #" + args.since
					: args.channel
						? "#" + args.channel
						: "all";
			return new Text(theme.fg("toolTitle", theme.bold("swarm_board ")) + theme.fg("accent", detail), 0, 0);
		},
		renderResult(result, options, theme) {
			if (options.expanded) return renderExpandedText(result);
			return renderFirstLine(result, "swarm_board ", theme);
		},
	});
}
