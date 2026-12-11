/** pi-subagents extension entry point: wires runtime, tools, commands, shortcuts, and prompt hooks. */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createDispatchCore } from "./src/agents/dispatcher.ts";
import { detectCodemodeState, registerLeaseGuardHooks } from "./src/agents/guard.ts";
import { buildOrchestrationSection, installDelegationSections, isLiveThread, loadBuiltinAgents, statusDisplayState } from "./src/agents/roles.ts";
import { currentSubagentDepth } from "./src/agents/runner.ts";
import { createRuntime, formatRuntimeCompletionBlock, isSettlingThread, parseExactRunId, registerCancellationHooks, stopThreads, type SubagentThread } from "./src/agents/runtime.ts";
import { registerLookupTools, registerSubagentTool, sendSubagentMessage } from "./src/agents/tools.ts";
import { getConfigPath, loadConfig } from "./src/core/config.ts";
import { cleanDisplayText, formatRetainedWorktreeNote, monitor, plural } from "./src/core/monitor.ts";
import { formatBytes, measureStorageUsage, runStartupCleanup, runStorageCleanup } from "./src/storage/cleanup.ts";
import { errorMessage, getSubagentsRoot } from "./src/storage/fs.ts";
import { createSwarmController, type SwarmController } from "./src/swarm/controller.ts";
import { installSwarmSections, SWARM_SECTION } from "./src/swarm/prompt.ts";
import { createSwarmEscalator, formatRouteNotes, registerSwarmTools } from "./src/swarm/tools.ts";
import { runDoctor } from "./src/ui/doctor.ts";
import { buildMentionSuggestions, LEADING_TOKEN_RE, parseDirectMention } from "./src/ui/mentions.ts";
import { openSubagentsPanel, openSwarmBoardOverlay, readResultPreview, type SubagentsPanelActions } from "./src/ui/panel.ts";
import { runSetup } from "./src/ui/setup.ts";
import { clearActiveRunsWidget, registerAnnouncements, setSwarmWidgetSource } from "./src/ui/widget.ts";

const PERIODIC_CLEANUP_MS = 15 * 60 * 1_000, HIDDEN_SKILL_COMMANDS = new Set(["skill:swarm"]), autocompleteHosts = new WeakSet<object>();

/** Hide `/skill:swarm` from `/` autocomplete and surface live `@mention` targets alongside `@file` suggestions. */
function installAutocompleteProvider(ctx: ExtensionContext, runtime: { threads: ReadonlyMap<number, SubagentThread> }, swarm: Pick<SwarmController, "isActive" | "isSwarmRun" | "getSnapshot">): void {
	const ui = ctx.ui;
	if (!ui || autocompleteHosts.has(ui) || typeof ui.addAutocompleteProvider !== "function") return;
	try {
		ui.addAutocompleteProvider((cur) => ({
			getSuggestions: async (lines, l, c, opts) => {
				const s = await cur.getSuggestions(lines, l, c, opts);
				const baseItems = s ? s.items.filter((i) => !HIDDEN_SKILL_COMMANDS.has(i.value)) : [];
				const line = lines[l] ?? "", before = line.slice(0, c);
				const m = l === 0 ? LEADING_TOKEN_RE.exec(before) : null;
				if (m) {
					const mentions = buildMentionSuggestions(m[0], { swarm: swarm.isActive() ? swarm.getSnapshot() : undefined, isSwarmRun: swarm.isSwarmRun, threads: runtime.threads });
					if (mentions.length) {
						const seen = new Set(mentions.map((x) => x.value));
						const rest = baseItems.filter((x) => !seen.has(x.value));
						return { items: [...mentions, ...rest], prefix: m[0] };
					}
				}
				return !s ? s : baseItems.length === s.items.length ? s : { ...s, items: baseItems };
			},
			applyCompletion: (lines, l, c, item, prefix) => cur.applyCompletion(lines, l, c, item, prefix),
			shouldTriggerFileCompletion: (lines, l, c) => cur.shouldTriggerFileCompletion?.(lines, l, c) ?? true,
		}));
		autocompleteHosts.add(ui);
	} catch { /* never break session start */ }
}

export default function (pi: ExtensionAPI): void {
	if (currentSubagentDepth() >= 1) {
		pi.registerCommand("subagents-setup", { description: "Configure pi-subagents (unavailable in nested sub-agent processes)", handler: async (_a, ctx) => { ctx.ui.notify("pi-subagents setup is unavailable in nested sub-agent processes.", "warning"); } });
		return;
	}
	const configPath = getConfigPath(getAgentDir()), runtime = createRuntime(pi, configPath);
	let resolveSweep!: (sweep: Promise<void>) => void, lastUserRequest: string | undefined;
	const startupSweep = new Promise<void>((r) => { resolveSweep = r; });

	const renderPlain = (type: string, label: string, color: "toolTitle" | "warning") =>
		pi.registerMessageRenderer(type, (msg, _o, theme) => { const body = cleanDisplayText(String(msg.content ?? "")).trimEnd(); return new Text([theme.fg(color, theme.bold(label)), ...(body ? [body] : [])].join("\n"), 0, 0); });
	pi.registerMessageRenderer("subagent-result", (msg, opts, theme) => {
		const details = msg.details as { totals?: string; resultFiles?: string[] } | undefined, body = cleanDisplayText(String(msg.content ?? "")).trimEnd(), files = details?.resultFiles ?? [];
		return new Text([theme.fg("toolTitle", theme.bold("subagent result")), ...(body ? [body] : []), ...(details?.totals ? [theme.fg("dim", `Totals: ${details.totals}`)] : []), ...(opts.expanded ? files.flatMap((p) => ["", theme.fg("dim", `--- ${p} ---`), readResultPreview(p)]) : files.length ? [theme.fg("dim", "(Ctrl+O for full output)")] : [])].join("\n"), 0, 0);
	});
	renderPlain("subagent-message", "subagent message", "toolTitle"); renderPlain("swarm-wake", "swarm board", "toolTitle"); renderPlain("swarm-stall", "swarm alert", "warning"); renderPlain("swarm-cancelled", "swarm cancelled", "warning");

	const dispatchCore = createDispatchCore(runtime), swarm = createSwarmController(pi, runtime, dispatchCore);
	registerSubagentTool(pi, runtime, dispatchCore, { escalate: createSwarmEscalator(swarm, { userGoal: () => lastUserRequest }) });
	registerLookupTools(pi, runtime, dispatchCore); registerSwarmTools(pi, swarm); setSwarmWidgetSource(swarm);
	registerLeaseGuardHooks(pi, runtime);
	/** Tell the user and main how a Swarm ended, including retained or still-finalizing worktree integration. */
	const reportSwarmEnd = (title: string, outcome: string, ended: Awaited<ReturnType<SwarmController["end"]>>, ui: ExtensionContext["ui"] | undefined, display: boolean) => {
		const retained = formatRetainedWorktreeNote(ended.retainedIntegration, ended.recoveryPaths);
		const summary = [`Swarm "${title}" ${outcome}.`, ended.stoppedMembers.length ? `Stopped ${ended.stoppedMembers.join(", ")}.` : "", retained ?? "", ended.pendingIntegration.length ? `Integration is still finalizing for ${ended.pendingIntegration.join(", ")}.` : ""].filter(Boolean).join(" ");
		pi.sendMessage({ customType: "swarm-cancelled", content: summary, display, details: { title, ...ended } }, { deliverAs: "nextTurn", triggerTurn: false });
		ui?.notify(summary, retained ? "warning" : "info");
	};
	/** Tell main which plain runs the user stopped and the user about any retained worktree patches. */
	const reportStopped = (res: Awaited<ReturnType<typeof stopThreads>>, source: string, ctx: ExtensionContext): string => {
		pi.sendMessage({ customType: "subagent-cancelled", content: [`User stopped ${res.stopped.join(", ")} ${source}. Those runs were retired; do not restart them unless requested.`, ...res.completionResults.map((r) => formatRuntimeCompletionBlock(runtime, r, ctx.cwd))].join("\n\n"), display: false, details: { runIds: res.stoppedIds } }, { deliverAs: "nextTurn", triggerTurn: false });
		const retainedNote = formatRetainedWorktreeNote(res.retainedIntegration, res.recoveryPaths);
		return [`Stopped ${plural(res.stopped.length, "subagent run")}: ${res.stopped.join(", ")}.`, ...(retainedNote ? [retainedNote] : []), ...(res.pendingIntegration.length ? [`Integration is still finalizing in the background for ${res.pendingIntegration.join(", ")}.`] : [])].join(" ");
	};
	const cancelUser = registerCancellationHooks(pi, runtime, {
		beforeCancel: async (reason, { context, notifyParent }) => {
			if (!swarm.isActive()) return false;
			const title = swarm.getSnapshot().title, ended = await swarm.end(reason);
			if (notifyParent && runtime.sessionActive) reportSwarmEnd(title, `cancelled (${reason})`, ended, context?.ui, context?.mode !== "tui");
			return true;
		},
	});

	pi.on("input", async (event, ctx) => {
		monitor.beginTurn(); dispatchCore.scheduleCleanup();
		const trimmed = event.text.trim();
		if (event.source !== "extension" && trimmed && !trimmed.startsWith("/")) {
			const mention = parseDirectMention(trimmed, { swarm: swarm.isActive() ? swarm.getSnapshot() : undefined, isSwarmRun: swarm.isSwarmRun, threads: runtime.threads });
			if (mention?.kind === "main") { lastUserRequest = mention.text; return { action: "transform", text: mention.text, ...(event.images ? { images: event.images } : {}) }; }
			// Board posts and run steers carry text only; let input with attached images reach main instead of dropping them.
			if (mention && event.images?.length) ctx.ui.notify("Attached images cannot be routed to subagents or Swarm members; sending this message to main instead.", "info");
			else if (mention?.kind === "swarm") {
				try {
					const res = await swarm.postAsCoordinator(mention.text, mention.channel, ctx), notes = formatRouteNotes(res);
					ctx.ui.notify(`Posted #${res.post.seq} to ${mention.targetLabel}${notes.length ? ` (${notes.join("; ")})` : ""}.`, "info");
				} catch (error) { ctx.ui.notify(`Could not post to ${mention.targetLabel}: ${errorMessage(error)}`, "error"); }
				return { action: "handled" };
			} else if (mention?.kind === "run") {
				const res = await sendSubagentMessage(runtime, dispatchCore, ctx, { id: mention.runId, message: mention.message, wait: false });
				ctx.ui.notify(res.text.split("\n")[0]!, res.ok ? "info" : "warning");
				return { action: "handled" };
			}
			lastUserRequest = trimmed;
		}
		if (/^\/skill:swarm(?:\s|$)/u.test(trimmed)) {
			const goal = trimmed.replace(/^\/skill:swarm\s*/u, "").trim() || undefined;
			if (!swarm.isActive() || goal) {
				try { await swarm.start(ctx, { goal }); }
				catch (error) { ctx.ui.notify(`Could not start Swarm mode: ${errorMessage(error)}`, "error"); }
			}
		}
		return { action: "continue" };
	});
	pi.on("agent_settled", async (event) => {
		if (event.aborted || !swarm.isActive()) return;
		const snap = swarm.getSnapshot();
		if (snap.done && !snap.members.some((m) => m.state === "working" || m.state === "queued") && !swarm.getUnverifiedWorkerReason()) await swarm.end("Swarm completed ([done]).").catch(() => undefined);
	});
	pi.on("session_shutdown", async (_e, ctx) => {
		// The runtime cleanup below must run even if Swarm teardown or widget disposal fails, or session dirs, locks, and worktrees leak.
		// Discard active Swarm worktrees on shutdown instead of applying partial edits into the user's checkout.
		try { await swarm.end("Parent session shut down.", { discardActive: true }); } catch { /* best-effort Swarm teardown */ }
		try { setSwarmWidgetSource(undefined); clearActiveRunsWidget(ctx); } catch { /* the TUI may already be gone */ }
		await runtime.shutdown();
	});

	const panelActions = (ctx: ExtensionContext): SubagentsPanelActions => ({
		stopRun: async (runId) => {
			const res = await stopThreads(runtime, [runId], "Stopped from Alt+S panel.");
			if (!res.stopped.length) return `Run #${runId} was already inactive.`;
			return runtime.sessionActive ? reportStopped(res, "from the Alt+S panel", ctx) : `Stopped ${res.stopped.join(", ")}.`;
		},
		steerRun: async (runId, message) => {
			const res = await sendSubagentMessage(runtime, dispatchCore, ctx, { id: runId, message, wait: false });
			if (!res.ok) throw new Error(res.text);
			return res.text.split("\n")[0]!;
		},
		retireMember: async (name) => {
			const m = await swarm.retireMember(name);
			return `Retired @${m.name}.`;
		},
		postToBoard: async (text, channel) => {
			const res = await swarm.postAsCoordinator(text, channel, ctx);
			return `Posted #${res.post.seq} in #${res.post.channel}.`;
		},
	});
	pi.registerShortcut?.("alt+s", { description: "Open the interactive subagents / swarm panel", handler: async (ctx) => { await openSubagentsPanel(ctx, runtime, swarm, panelActions(ctx)); } });
	pi.registerCommand("subagents-setup", { description: "Configure Researcher, Worker, and Swarm Verifier models and thinking levels", handler: async (_a, ctx) => { await runSetup(ctx, configPath); } });
	pi.registerCommand("subagents-doctor", {
		description: "Inspect pi-subagents config, model availability, Git worktree readiness, and storage health",
		handler: async (_a, ctx) => { const report = await runDoctor(pi, ctx, runtime, swarm); ctx.ui.notify(report.text, report.level); },
	});
	pi.registerCommand("subagents-cleanup", {
		description: "Report and reclaim pi-subagents storage; /subagents-cleanup dry-run only reports",
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode && mode !== "dry-run") return void ctx.ui.notify(`pi-subagents cleanup: unknown argument "${mode}"; nothing was deleted. Use /subagents-cleanup or /subagents-cleanup dry-run.`, "warning");
			if (mode === "dry-run") {
				const u = measureStorageUsage(configPath), detail = u.projects.slice(0, 5).map((p) => `${p.path.split(/[\\/]/u).at(-1)} ${formatBytes(p.bytes)} (${plural(p.sessions, "session")}, ${plural(p.worktrees, "worktree")})`);
				return void ctx.ui.notify(`pi-subagents storage (${getSubagentsRoot(configPath)}): ${formatBytes(u.totalBytes)} in ${plural(u.projects.length, "project")}${detail.length ? " · " + detail.join(" · ") : ""}.${u.totalBytes > 0 ? " Run /subagents-cleanup to reclaim old artifacts." : ""}`, "info");
			}
			try {
				const r = await runStorageCleanup(configPath, { runtime });
				if (!r.freedBytes && !r.removedProjects.length) return void ctx.ui.notify(`pi-subagents cleanup: nothing to reclaim (${formatBytes(r.after.totalBytes)} in active/retained storage).`, "info");
				ctx.ui.notify(`pi-subagents cleanup: ${[`freed ${formatBytes(r.freedBytes)} (${formatBytes(r.before.totalBytes)} → ${formatBytes(r.after.totalBytes)})`, ...(r.removedProjects.length ? [`removed ${plural(r.removedProjects.length, "idle project root")}`] : []), "kept every referenced artifact"].join("; ")}.`, "info");
			} catch (error) { ctx.ui.notify(`pi-subagents cleanup aborted without deleting artifacts: ${errorMessage(error)}`, "error"); }
		},
	});
	pi.registerCommand("subagents-stop", {
		description: "Stop active subagent runs immediately (/subagents-stop [id|all])",
		handler: async (args, ctx) => {
			if (!runtime.sessionActive) return;
			const trimmed = args.trim(), stoppable = (t: SubagentThread) => isLiveThread(t) && !isSettlingThread(t) && !swarm.isSwarmRun(t.id);
			let targets: number[];
			if (!trimmed || trimmed.toLowerCase() === "all") {
				targets = [...runtime.threads.values()].filter(stoppable).map((t) => t.id);
				if (!targets.length) return void ctx.ui.notify(swarm.isActive() ? "No active plain subagent runs to stop. Use /swarm end or swarm({ action: \"retire\" }) for Swarm members." : "No active subagent runs to stop.", "info");
			} else {
				const id = parseExactRunId(trimmed); if (id === undefined) return void ctx.ui.notify(`Invalid run id "${trimmed}". Use /subagents-stop, /subagents-stop all, or /subagents-stop <id>.`, "warning");
				const t = runtime.threads.get(id); if (!t) return void ctx.ui.notify(`No subagent run matches #${id}.`, "warning");
				if (swarm.isSwarmRun(id)) return void ctx.ui.notify(`Run #${id} belongs to the active Swarm; use /swarm end or swarm({ action: "retire" }) instead of /subagents-stop.`, "info");
				if (!stoppable(t)) return void ctx.ui.notify(`Run #${id} is already ${statusDisplayState(t)}.`, "info");
				targets = [id];
			}
			const res = await stopThreads(runtime, targets, "Stopped by /subagents-stop.");
			if (!runtime.sessionActive) return;
			if (!res.stopped.length) return void ctx.ui.notify("No active subagent runs remained to stop.", "info");
			ctx.ui.notify(reportStopped(res, "with /subagents-stop", ctx), formatRetainedWorktreeNote(res.retainedIntegration, res.recoveryPaths) ? "warning" : "info");
		},
	});
	pi.registerCommand("swarm", {
		description: "Start or control Swarm mode (/swarm <goal>, /swarm board, /swarm status, /swarm end)",
		handler: async (args, ctx) => {
			const trimmed = args.trim(), lower = trimmed.toLowerCase();
			if (!trimmed) return void (swarm.isActive() ? await openSwarmBoardOverlay(ctx, runtime, swarm, panelActions(ctx)) : ctx.ui.notify("Swarm mode is inactive. Usage: /swarm <goal> to start · /swarm board · /swarm status · /swarm end", "info"));
			if (lower === "board") return void (await openSwarmBoardOverlay(ctx, runtime, swarm, panelActions(ctx)));
			if (lower === "status") return void ctx.ui.notify(swarm.formatCompactStatus(), "info");
			if (lower === "end" || lower === "off" || lower === "stop") {
				if (!swarm.isActive()) return void ctx.ui.notify("Swarm mode is not active.", "info");
				const title = swarm.getSnapshot().title, ended = await swarm.end("Stopped by /swarm end.");
				return void (runtime.sessionActive ? reportSwarmEnd(title, "ended by /swarm end", ended, ctx.ui, false) : ctx.ui.notify("Swarm mode ended.", "info"));
			}
			const wasActive = swarm.isActive(); let snap;
			try { snap = await swarm.start(ctx, { goal: trimmed }); } catch (error) { return void ctx.ui.notify(`Could not start Swarm mode: ${errorMessage(error)}`, "error"); }
			ctx.ui.notify(`${wasActive ? "Updated active Swarm goal" : "Swarm mode started"}: ${snap.title}. Use /swarm board to inspect or /swarm end to finish.`, "info");
			if (wasActive) return void pi.sendUserMessage(`The user updated the active Swarm goal. Adjust the plan with swarm({ action: "title", ... }) and re-brief or add members only where the new goal requires it.\n\nGoal: ${trimmed}`, { deliverAs: "followUp" });
			pi.sendUserMessage(`Swarm mode is active for the following goal. Set the title/plan with swarm({ action: "title", ... }), add lean disjoint workers, let the mandatory nitpicking verifier (role: "verifier", auto-added if you skip it) critique and approve their work, coordinate over the board, and finish with swarm({ action: "end", summary: "<summary>" }).\n\nGoal: ${trimmed}`, { deliverAs: "followUp" });
		},
	});

	pi.on("session_start", async (_e, ctx) => {
		installAutocompleteProvider(ctx, runtime, swarm);
		const sweep = runStartupCleanup(runtime), timer = setInterval(() => dispatchCore.scheduleCleanup(), PERIODIC_CLEANUP_MS);
		timer.unref(); runtime.shutdownHooks.push(() => { clearInterval(timer); }); dispatchCore.trackCleanup(sweep); resolveSweep(sweep);
	});
	registerAnnouncements(pi, runtime, {
		waitForStartup: () => startupSweep,
		onIdleInterrupt: (ctx) => {
			if (!runtime.sessionActive) return false;
			if (!swarm.isActive() && ![...runtime.threads.values()].some((t) => isLiveThread(t) && !isSettlingThread(t))) return false;
			void cancelUser("Cancelled by user (Escape).", { context: ctx, notifyParent: true }).catch(() => undefined);
			return true;
		},
	});
	const loadOrchestration = (ctx: ExtensionContext) => loadConfig(configPath).then((config) => buildOrchestrationSection(config, ctx), (error) => "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(error) + " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.");
	pi.on("before_agent_start", async (event, ctx) => {
		const activeSet = new Set(pi.getActiveTools()), cm = detectCodemodeState(pi, event.systemPromptOptions?.hiddenTools);
		if (swarm.isActive()) { swarm.setContext(ctx); installSwarmSections(event.systemPromptOptions.sections, swarm.getSnapshot(), await loadOrchestration(ctx), { codemodeMode: cm.mode, scriptToolName: cm.scriptToolName, plainLeaseSources: [...runtime.threads.values()].filter((t) => !swarm.isSwarmRun(t.id)) }); return; }
		delete event.systemPromptOptions.sections[SWARM_SECTION];
		if (!activeSet.has("subagent")) return installDelegationSections(event.systemPromptOptions.sections, [], [...runtime.threads.values()], "");
		installDelegationSections(event.systemPromptOptions.sections, loadBuiltinAgents(), [...runtime.threads.values()], await loadOrchestration(ctx), { codemodeMode: cm.mode, scriptToolName: cm.scriptToolName, swarmAvailable: activeSet.has("swarm") });
	});
}
