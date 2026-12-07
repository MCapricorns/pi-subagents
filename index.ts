/** pi-subagents extension entry point: wires runtime, tools, commands, shortcuts, and prompt hooks. */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { errorMessage, getConfigPath, loadConfig } from "./src/configuration/config.ts";
import { runSetup } from "./src/configuration/setup.ts";
import { loadBuiltinAgents } from "./src/delegation/agents.ts";
import { registerSubagentTool } from "./src/delegation/dispatch.ts";
import { buildOrchestrationSection } from "./src/delegation/orchestration.ts";
import { installDelegationSections } from "./src/delegation/prompt.ts";
import { currentSubagentDepth, getSubagentsRoot } from "./src/execution/spawn.ts";
import { formatBytes, measureStorageUsage, runStorageCleanup } from "./src/isolation/cleanup.ts";
import { runStartupCleanup } from "./src/isolation/startup.ts";
import { isSettlingThread, registerCancellationHooks } from "./src/lifecycle/cancellation.ts";
import { createDispatchCore } from "./src/lifecycle/dispatch-core.ts";
import { registerLeaseGuardHooks } from "./src/lifecycle/lease-guard.ts";
import { createRuntime, type SubagentThread } from "./src/lifecycle/runtime.ts";
import { parseExactRunId, stopThreads } from "./src/lifecycle/stop.ts";
import { formatRuntimeCompletionBlock, isLiveThread, statusDisplayState } from "./src/lifecycle/thread-shared.ts";
import { registerLookupTools } from "./src/lifecycle/tools.ts";
import { registerAnnouncements } from "./src/presentation/announcements.ts";
import { formatRetainedWorktreeNote } from "./src/presentation/format.ts";
import { cleanDisplayText, monitor } from "./src/presentation/monitor.ts";
import { openSubagentsPanel, readResultPreview } from "./src/presentation/panel-ui.ts";
import { clearActiveRunsWidget, setSwarmWidgetSource } from "./src/presentation/widget.ts";
import { openSwarmBoardOverlay } from "./src/swarm/board-ui.ts";
import { createSwarmController } from "./src/swarm/controller.ts";
import { createSwarmEscalator } from "./src/swarm/escalate.ts";
import { installSwarmSections, SWARM_SECTION } from "./src/swarm/prompt.ts";
import { registerSwarmTools } from "./src/swarm/tools.ts";

const PERIODIC_CLEANUP_MS = 15 * 60 * 1_000;
const HIDDEN_SKILL_COMMANDS: ReadonlySet<string> = new Set(["skill:swarm"]);
const autocompleteHosts = new WeakSet<object>();
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Drop Pi's generated `/skill:swarm` twin from `/` autocomplete while keeping the skill loadable. */
function hideSkillCommands(ctx: ExtensionContext): void {
	const ui = ctx.ui;
	if (!ui || autocompleteHosts.has(ui) || typeof ui.addAutocompleteProvider !== "function") return;
	try {
		ui.addAutocompleteProvider((cur) => ({
			getSuggestions: async (lines, l, c, opts) => {
				const s = await cur.getSuggestions(lines, l, c, opts);
				if (!s) return s;
				const items = s.items.filter((i) => !HIDDEN_SKILL_COMMANDS.has(i.value));
				return items.length === s.items.length ? s : { ...s, items };
			},
			applyCompletion: (lines, l, c, item, prefix) => cur.applyCompletion(lines, l, c, item, prefix),
			shouldTriggerFileCompletion: (lines, l, c) => cur.shouldTriggerFileCompletion?.(lines, l, c) ?? true,
		}));
		autocompleteHosts.add(ui);
	} catch { /* never break session start */ }
}

export default function (pi: ExtensionAPI): void {
	if (currentSubagentDepth() >= 1) {
		pi.registerCommand("subagents-setup", {
			description: "Configure pi-subagents (unavailable in nested sub-agent processes)",
			handler: async (_a, ctx) => { ctx.ui.notify("pi-subagents setup is unavailable in nested sub-agent processes.", "warning"); },
		});
		return;
	}

	const configPath = getConfigPath(getAgentDir());
	const runtime = createRuntime(pi, configPath);
	let resolveSweep!: (sweep: Promise<void>) => void;
	const startupSweep = new Promise<void>((r) => { resolveSweep = r; });

	const renderPlain = (type: string, label: string, color: "toolTitle" | "warning") =>
		pi.registerMessageRenderer(type, (msg, _o, theme) => {
			const body = cleanDisplayText(String(msg.content ?? "")).trimEnd();
			return new Text([theme.fg(color, theme.bold(label)), ...(body ? [body] : [])].join("\n"), 0, 0);
		});
	pi.registerMessageRenderer("subagent-result", (msg, opts, theme) => {
		const details = msg.details as { totals?: string; resultFiles?: string[] } | undefined;
		const body = cleanDisplayText(String(msg.content ?? "")).trimEnd();
		const files = details?.resultFiles ?? [];
		const lines = [
			theme.fg("toolTitle", theme.bold("subagent result")), ...(body ? [body] : []),
			...(details?.totals ? [theme.fg("dim", `Totals: ${details.totals}`)] : []),
			...(opts.expanded ? files.flatMap((p) => ["", theme.fg("dim", `--- ${p} ---`), readResultPreview(p)])
				: files.length ? [theme.fg("dim", "(Ctrl+O for full output)")] : []),
		];
		return new Text(lines.join("\n"), 0, 0);
	});
	renderPlain("swarm-wake", "swarm board", "toolTitle");
	renderPlain("swarm-stall", "swarm alert", "warning");

	const dispatchCore = createDispatchCore(runtime);
	const swarm = createSwarmController(pi, runtime, dispatchCore);
	// Latest typed user request: the real goal when a fan-out auto-escalates to Swarm.
	let lastUserRequest: string | undefined;
	registerSubagentTool(pi, runtime, dispatchCore, { escalate: createSwarmEscalator(swarm, { userGoal: () => lastUserRequest }) });
	registerLookupTools(pi, runtime, dispatchCore);
	registerSwarmTools(pi, swarm);
	setSwarmWidgetSource(swarm);
	registerCancellationHooks(pi, runtime);
	registerLeaseGuardHooks(pi, runtime, { getSwarmGuard: () => swarm.getCoordinatorGuardInfo() });

	pi.on("input", async (event, ctx) => {
		monitor.beginTurn();
		dispatchCore.scheduleCleanup();
		const trimmed = event.text.trim();
		if (event.source !== "extension" && trimmed && !trimmed.startsWith("/")) lastUserRequest = trimmed;
		if (/^\/skill:swarm(?:\s|$)/u.test(trimmed) && !swarm.isActive()) {
			try { await swarm.start(ctx, { goal: trimmed.replace(/^\/skill:swarm\s*/u, "").trim() || undefined }); }
			catch (error) { ctx.ui.notify(`Could not start Swarm mode: ${errorMessage(error)}`, "error"); }
		}
	});
	pi.on("agent_settled", async (event) => {
		if (event.aborted || !swarm.isActive()) return;
		const snap = swarm.getSnapshot();
		if (snap.done && !snap.members.some((m) => m.state === "working" || m.state === "queued") && !swarm.getUnverifiedWorkerReason()) {
			await swarm.end("Swarm completed ([done]).").catch(() => undefined);
		}
	});
	pi.on("session_before_tree", async () => { await swarm.end("Parent navigated to another conversation branch."); });
	pi.on("session_shutdown", async (_e, ctx) => {
		await swarm.end("Parent session shut down.");
		setSwarmWidgetSource(undefined);
		clearActiveRunsWidget(ctx);
		await runtime.shutdown();
	});

	pi.registerShortcut?.("alt+s", { description: "Open the interactive subagents / swarm panel", handler: async (ctx) => { await openSubagentsPanel(ctx, runtime, swarm); } });
	pi.registerCommand("subagents-setup", { description: "Configure Researcher, Worker, and Swarm Verifier models and thinking levels", handler: async (_a, ctx) => { await runSetup(ctx, configPath); } });

	pi.registerCommand("subagents-cleanup", {
		description: "Report and reclaim pi-subagents storage; /subagents-cleanup dry-run only reports",
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode && mode !== "dry-run") { ctx.ui.notify(`pi-subagents cleanup: unknown argument "${mode}"; nothing was deleted. Use /subagents-cleanup or /subagents-cleanup dry-run.`, "warning"); return; }
			if (mode === "dry-run") {
				const u = measureStorageUsage(configPath);
				const detail = u.projects.slice(0, 5).map((p) => `${p.path.split(/[\\/]/u).at(-1)} ${formatBytes(p.bytes)} (${plural(p.sessions, "session")}, ${plural(p.worktrees, "worktree")})`);
				ctx.ui.notify(`pi-subagents storage (${getSubagentsRoot(configPath)}): ${formatBytes(u.totalBytes)} in ${plural(u.projects.length, "project")}${detail.length ? " · " + detail.join(" · ") : ""}.${u.totalBytes > 0 ? " Run /subagents-cleanup to reclaim old artifacts." : ""}`, "info");
				return;
			}
			try {
				const r = await runStorageCleanup(configPath, { runtime });
				if (!r.freedBytes && !r.removedProjects.length) { ctx.ui.notify(`pi-subagents cleanup: nothing to reclaim (${formatBytes(r.after.totalBytes)} in active/retained storage).`, "info"); return; }
				const parts = [`freed ${formatBytes(r.freedBytes)} (${formatBytes(r.before.totalBytes)} → ${formatBytes(r.after.totalBytes)})`, ...(r.removedProjects.length ? [`removed ${plural(r.removedProjects.length, "idle project root")}`] : []), "kept every referenced artifact"];
				ctx.ui.notify(`pi-subagents cleanup: ${parts.join("; ")}.`, "info");
			} catch (error) { ctx.ui.notify(`pi-subagents cleanup aborted without deleting artifacts: ${errorMessage(error)}`, "error"); }
		},
	});

	pi.registerCommand("subagents-stop", {
		description: "Stop active subagent runs immediately (/subagents-stop [id|all])",
		handler: async (args, ctx) => {
			if (!runtime.sessionActive) return;
			const trimmed = args.trim();
			// Stoppable: live (not retired; a stop retires) and not settling into its final answer.
			const stoppable = (t: SubagentThread): boolean => isLiveThread(t) && !isSettlingThread(t);
			let targets: number[];
			if (!trimmed || trimmed.toLowerCase() === "all") {
				targets = [...runtime.threads.values()].filter(stoppable).map((t) => t.id);
				if (!targets.length) { ctx.ui.notify("No active subagent runs to stop.", "info"); return; }
			} else {
				const id = parseExactRunId(trimmed);
				if (id === undefined) { ctx.ui.notify(`Invalid run id "${trimmed}". Use /subagents-stop, /subagents-stop all, or /subagents-stop <id>.`, "warning"); return; }
				const thread = runtime.threads.get(id);
				if (!thread) { ctx.ui.notify(`No subagent run matches #${id}.`, "warning"); return; }
				if (!stoppable(thread)) { ctx.ui.notify(`Run #${id} is already ${statusDisplayState(thread)}.`, "info"); return; }
				targets = [id];
			}
			const { stopped, stoppedIds, retainedIntegration, pendingIntegration, completionResults } = await stopThreads(runtime, targets, "Stopped by /subagents-stop.");
			if (!runtime.sessionActive) return;
			if (!stopped.length) { ctx.ui.notify("No active subagent runs remained to stop.", "info"); return; }
			pi.sendMessage({
				customType: "subagent-cancelled",
				content: [`User ran /subagents-stop and stopped ${stopped.join(", ")}. Those runs were retired; do not restart them unless requested.`, ...completionResults.map((r) => formatRuntimeCompletionBlock(runtime, r, ctx.cwd))].join("\n\n"),
				display: false, details: { runIds: stoppedIds },
			}, { deliverAs: "nextTurn", triggerTurn: false });
			const recovery = completionResults.filter((r) => r.integrationStatus === "retained").flatMap((r) => [r.integrationPatchPath, r.integrationWorktreePath].filter((v): v is string => Boolean(v)));
			const retainedNote = formatRetainedWorktreeNote(retainedIntegration, recovery);
			const notes = [
				`Stopped ${plural(stopped.length, "subagent run")}: ${stopped.join(", ")}.`,
				...(retainedNote ? [retainedNote] : []),
				...(pendingIntegration.length ? [`Integration is still finalizing in the background for ${pendingIntegration.join(", ")}.`] : []),
			];
			ctx.ui.notify(notes.join(" "), retainedNote ? "warning" : "info");
		},
	});

	pi.registerCommand("swarm", {
		description: "Start or control Swarm mode (/swarm <goal>, /swarm board, /swarm status, /swarm end)",
		handler: async (args, ctx) => {
			const trimmed = args.trim(), lower = trimmed.toLowerCase();
			if (!trimmed) {
				if (swarm.isActive()) await openSwarmBoardOverlay(ctx, runtime, swarm);
				else ctx.ui.notify("Swarm mode is inactive. Usage: /swarm <goal> to start · /swarm board · /swarm status · /swarm end", "info");
				return;
			}
			if (lower === "board") { await openSwarmBoardOverlay(ctx, runtime, swarm); return; }
			if (lower === "status") { ctx.ui.notify(swarm.formatCompactStatus(), "info"); return; }
			if (lower === "end" || lower === "off" || lower === "stop") {
				if (!swarm.isActive()) { ctx.ui.notify("Swarm mode is not active.", "info"); return; }
				await swarm.end("Stopped by /swarm end.");
				ctx.ui.notify("Swarm mode ended; normal subagent tools restored.", "info");
				return;
			}
			const wasActive = swarm.isActive();
			let snap;
			try { snap = await swarm.start(ctx, { goal: trimmed }); }
			catch (error) { ctx.ui.notify(`Could not start Swarm mode: ${errorMessage(error)}`, "error"); return; }
			ctx.ui.notify(`${wasActive ? "Updated active Swarm goal" : "Swarm mode started"}: ${snap.title}. Use /swarm board to inspect or /swarm end to finish.`, "info");
			pi.sendUserMessage(
				`Swarm mode is active for the following goal. Set the title/plan with swarm({ action: "title", ... }), add lean disjoint workers, let the mandatory nitpicking verifier (role: "verifier", auto-added if you skip it) critique and approve their work, coordinate over the board, and finish with swarm({ action: "end", summary: "<summary>" }).\n\nGoal: ${trimmed}`,
				{ deliverAs: "followUp" },
			);
		},
	});

	pi.on("session_start", async (_e, ctx) => {
		hideSkillCommands(ctx);
		const sweep = runStartupCleanup(runtime);
		const timer = setInterval(() => dispatchCore.scheduleCleanup(), PERIODIC_CLEANUP_MS);
		timer.unref();
		runtime.shutdownHooks.push(() => { clearInterval(timer); });
		dispatchCore.trackCleanup(sweep);
		resolveSweep(sweep);
	});
	registerAnnouncements(pi, runtime, { waitForStartup: () => startupSweep });

	const loadOrchestration = (ctx: ExtensionContext) => loadConfig(configPath).then(
		(config) => buildOrchestrationSection(config, ctx),
		(error) => "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(error)
			+ " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.",
	);

	pi.on("before_agent_start", async (event, ctx) => {
		const activeSet = new Set(pi.getActiveTools());
		const scriptToolName = pi.getAllTools().find((t) => t.reachesTools && activeSet.has(t.name))?.name ?? (activeSet.has("codemode") ? "codemode" : undefined);
		const codemodeActive = Boolean(scriptToolName);
		if (swarm.isActive()) {
			swarm.setContext(ctx);
			installSwarmSections(event.systemPromptOptions.sections, swarm.getSnapshot(), await loadOrchestration(ctx), { codemodeActive, scriptToolName });
			return;
		}
		delete event.systemPromptOptions.sections[SWARM_SECTION];
		if (!activeSet.has("subagent")) { installDelegationSections(event.systemPromptOptions.sections, [], [...runtime.threads.values()], ""); return; }
		installDelegationSections(event.systemPromptOptions.sections, loadBuiltinAgents(), [...runtime.threads.values()], await loadOrchestration(ctx), { codemodeActive, scriptToolName, swarmAvailable: activeSet.has("swarm") });
	});
}
