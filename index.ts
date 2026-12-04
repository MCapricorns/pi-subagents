/**
 * pi-subagents — focused sub-agent delegation for pi.
 *
 * Assembly point: builds the shared runtime and registers everything.
 * The heavy lifting lives in focused modules:
 *   - delegation/    — built-in roles, routing prompts, and tool contract
 *   - configuration/ — persisted settings, model routes, and setup UI
 *   - execution/     — background tasks, native RPC transport, and run control
 *   - lifecycle/     — durable threads, restoration, controls, and delivery
 *   - isolation/     — Git worktrees, recovery, and temporary-state hygiene
 *   - presentation/  — announcements, formatting, monitor, and the active-run
 *     widget
 *
 * Also registers the `/subagents-setup` command and a `before_agent_start` hook
 * that installs the delegation directive as replaceable prompt sections so the
 * main model can choose useful, self-contained work to delegate.
 *
 * The tool is not registered inside child sub-agent processes, which prevents
 * runaway recursion and keeps child context windows clean.
 */

import { stripVTControlCharacters } from "node:util";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { errorMessage, getConfigPath, loadConfig } from "./src/configuration/config.ts";
import { runSetup } from "./src/configuration/setup.ts";
import { loadBuiltinAgents } from "./src/delegation/agents.ts";
import { registerSubagentTool } from "./src/delegation/dispatch.ts";
import { installDelegationSections } from "./src/delegation/prompt.ts";
import { buildOrchestrationSection } from "./src/delegation/orchestration.ts";
import { currentSubagentDepth, getSubagentsRoot } from "./src/execution/spawn.ts";
import { createDispatchCore } from "./src/lifecycle/dispatch-core.ts";
import { isSettlingThread, registerCancellationHooks } from "./src/lifecycle/cancellation.ts";
import { registerLeaseGuardHooks } from "./src/lifecycle/lease-guard.ts";
import { createRuntime } from "./src/lifecycle/runtime.ts";
import { parseExactRunId, stopThreads } from "./src/lifecycle/stop.ts";
import { bootstrapDurableState } from "./src/lifecycle/thread-restore.ts";
import { formatRuntimeCompletionBlock, isActiveThread, statusDisplayState } from "./src/lifecycle/thread-shared.ts";
import { registerLookupTools } from "./src/lifecycle/tools.ts";
import { registerAnnouncements } from "./src/presentation/announcements.ts";
import { monitor } from "./src/presentation/monitor.ts";
import { openSubagentsPanel, readResultPreview } from "./src/presentation/panel-ui.ts";
import { clearActiveRunsWidget, setSwarmWidgetSource } from "./src/presentation/widget.ts";
import { formatBytes, measureStorageUsage, runStorageCleanup } from "./src/isolation/cleanup.ts";
import { openSwarmBoardOverlay } from "./src/swarm/board-ui.ts";
import { createSwarmController } from "./src/swarm/controller.ts";
import { installSwarmSections, SWARM_SECTION } from "./src/swarm/prompt.ts";
import { registerSwarmTools } from "./src/swarm/tools.ts";

/** Periodic safety net for long-lived or idle Pi sessions; unref'd so it never
 * keeps the process alive and cleared on session shutdown. */
const PERIODIC_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;

/** Pi registers one `/skill:<name>` command per loaded SKILL.md; `/swarm` is the
 * command users should see, so its generated twin is dropped from the `/` menu. */
const HIDDEN_SKILL_COMMANDS: ReadonlySet<string> = new Set(["skill:swarm"]);
const autocompleteFilterHosts = new WeakSet<object>();

/** Filter Pi's skill-derived commands out of autocomplete for this UI host.
 * The skill itself stays loaded, and typing the command by hand still works. */
function hideSkillCommands(ctx: ExtensionContext): void {
	const ui = ctx.ui;
	if (!ui || autocompleteFilterHosts.has(ui)) return;
	if (typeof ui.addAutocompleteProvider !== "function") return;
	try {
		ui.addAutocompleteProvider((current) => ({
			getSuggestions: async (lines, cursorLine, cursorCol, options) => {
				const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
				if (!suggestions) return suggestions;
				const items = suggestions.items.filter((item) => !HIDDEN_SKILL_COMMANDS.has(item.value));
				return items.length === suggestions.items.length ? suggestions : { ...suggestions, items };
			},
			applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
				current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
			shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) =>
				current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
		}));
		// Only remember hosts that accepted the provider, so a failed install retries.
		autocompleteFilterHosts.add(ui);
	} catch {
		// A menu that cannot be filtered must never break session start.
	}
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export default function (pi: ExtensionAPI): void {
	// Recursion guard: sub-agent children are leaf processes. The `subagent` tool is
	// excluded from their toolset at spawn (--exclude-tools); this check is defense
	// in depth so a child can never expose the tool back to its model, even if
	// another extension ignores the depth marker.
	if (currentSubagentDepth() >= 1) {
		pi.registerCommand("subagents-setup", {
			description: "Configure pi-subagents (unavailable in nested sub-agent processes)",
			handler: async (_args, ctx) => {
				ctx.ui.notify("pi-subagents setup is unavailable in nested sub-agent processes.", "warning");
			},
		});
		return;
	}

	const configPath = getConfigPath(getAgentDir());
	const runtime = createRuntime(pi, configPath);

	pi.registerMessageRenderer("subagent-result", (message, options, theme) => {
		const details = message.details as { totals?: string; resultFiles?: string[] } | undefined;
		const body = stripVTControlCharacters(String(message.content ?? "")).trimEnd();
		const lines = [theme.fg("toolTitle", theme.bold("subagent result"))];
		if (body) lines.push(body);
		if (details?.totals) lines.push(theme.fg("dim", `Totals: ${details.totals}`));
		const resultFiles = details?.resultFiles ?? [];
		if (options.expanded) {
			for (const path of resultFiles) {
				lines.push("", theme.fg("dim", `--- ${path} ---`), readResultPreview(path));
			}
		} else if (resultFiles.length > 0) {
			lines.push(theme.fg("dim", "(Ctrl+O for full output)"));
		}
		return new Text(lines.join("\n"), 0, 0);
	});

	const dispatchCore = createDispatchCore(runtime);
	const swarmController = createSwarmController(pi, runtime, dispatchCore);
	registerSubagentTool(pi, runtime, dispatchCore);
	registerLookupTools(pi, runtime, dispatchCore);
	registerSwarmTools(pi, swarmController);
	setSwarmWidgetSource(swarmController);
	registerCancellationHooks(pi, runtime);
	registerLeaseGuardHooks(pi, runtime);

	pi.registerMessageRenderer("swarm-wake", (message, _options, theme) => {
		const body = stripVTControlCharacters(String(message.content ?? "")).trimEnd();
		const lines = [theme.fg("toolTitle", theme.bold("swarm board"))];
		if (body) lines.push(body);
		return new Text(lines.join("\n"), 0, 0);
	});

	pi.registerMessageRenderer("swarm-stall", (message, _options, theme) => {
		const body = stripVTControlCharacters(String(message.content ?? "")).trimEnd();
		const lines = [theme.fg("warning", theme.bold("swarm alert"))];
		if (body) lines.push(body);
		return new Text(lines.join("\n"), 0, 0);
	});

	// Sweep finished/failed widget rows when the user starts a new turn, rather
	// than on tool calls (where rejected or sibling dispatches must keep failures visible).
	// Also run a paced storage cleanup so long sessions without new subagents still reclaim expired artifacts.
	pi.on("input", async (event, ctx) => {
		monitor.beginTurn();
		dispatchCore.scheduleCleanup();
		const trimmed = event.text.trim();
		if (/^\/skill:swarm(?:\s|$)/u.test(trimmed) && !swarmController.isActive()) {
			const goal = trimmed.replace(/^\/skill:swarm\s*/u, "").trim() || undefined;
			await swarmController.start(ctx, { goal });
		}
	});

	pi.on("session_before_tree", async () => {
		await swarmController.end("Parent navigated to another conversation branch.");
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// End Swarm mode first while the session is still active, so member runs are
		// retired instead of being persisted as parked recovery threads by shutdown.
		await swarmController.end("Parent session shut down.");
		setSwarmWidgetSource(undefined);
		clearActiveRunsWidget(ctx);
		await runtime.shutdown();
	});

	pi.registerCommand("subagents", {
		description: "Open the interactive subagents / swarm panel (↑/↓ select, Enter details, Esc back/close)",
		handler: async (_args, ctx) => {
			await openSubagentsPanel(ctx, runtime, swarmController);
		},
	});

	pi.registerShortcut?.("alt+s", {
		description: "Open the interactive subagents / swarm panel",
		handler: async (ctx) => {
			await openSubagentsPanel(ctx, runtime, swarmController);
		},
	});

	pi.registerCommand("subagents-setup", {
		description: "Configure Researcher and Worker models and thinking levels",
		handler: async (_args, ctx) => {
			await runSetup(ctx, configPath);
		},
	});

	pi.registerCommand("subagents-cleanup", {
		description: "Report and reclaim pi-subagents storage; /subagents-cleanup dry-run only reports",
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode !== "" && mode !== "dry-run") {
				ctx.ui.notify(`pi-subagents cleanup: unknown argument "${mode}"; nothing was deleted. Use /subagents-cleanup or /subagents-cleanup dry-run.`, "warning");
				return;
			}
			if (mode === "dry-run") {
				const usage = measureStorageUsage(configPath);
				const detail = usage.projects.slice(0, 5).map((project) =>
					`${project.path.split(/[\\/]/u).at(-1)} ${formatBytes(project.bytes)} (${plural(project.sessions, "session")}, ${plural(project.worktrees, "worktree")})`);
				ctx.ui.notify(
					`pi-subagents storage (${getSubagentsRoot(configPath)}): ${formatBytes(usage.totalBytes)} in ${plural(usage.projects.length, "project")}${detail.length ? " · " + detail.join(" · ") : ""}.${usage.totalBytes > 0 ? " Run /subagents-cleanup to reclaim old artifacts." : ""}`,
					"info",
				);
				return;
			}
			try {
				const result = await runStorageCleanup(configPath, { runtime });
				if (result.freedBytes === 0 && result.removedProjects.length === 0) {
					ctx.ui.notify(
						`pi-subagents cleanup: nothing to reclaim (${formatBytes(result.after.totalBytes)} in active/retained storage).`,
						"info",
					);
					return;
				}
				const summary = [
					`freed ${formatBytes(result.freedBytes)} (${formatBytes(result.before.totalBytes)} → ${formatBytes(result.after.totalBytes)})`,
					...(result.removedProjects.length ? [`removed ${plural(result.removedProjects.length, "idle project root")}`] : []),
					...(result.parkedRecords > 0
						? [`kept ${plural(result.parkedRecords, "parked recovery record")} and every referenced artifact`]
						: ["kept every referenced artifact"]),
				].join("; ");
				ctx.ui.notify(`pi-subagents cleanup: ${summary}.`, "info");
			} catch (error) {
				ctx.ui.notify(`pi-subagents cleanup aborted without deleting artifacts: ${errorMessage(error)}`, "error");
			}
		},
	});

	pi.registerCommand("subagents-stop", {
		description: "Stop active subagent runs immediately (/subagents-stop [id|all])",
		handler: async (args, ctx) => {
			await runtime.durableRestore;
			if (!runtime.sessionActive) return;
			const trimmed = args.trim();
			const stopAll = trimmed === "" || trimmed.toLowerCase() === "all";
			let targets: number[];
			if (stopAll) {
				targets = [...runtime.threads.values()]
					.filter((thread) => isActiveThread(thread) && !thread.retired && !isSettlingThread(thread))
					.map((thread) => thread.id);
				if (targets.length === 0) {
					ctx.ui.notify("No active subagent runs to stop.", "info");
					return;
				}
			} else {
				const requestedId = parseExactRunId(trimmed);
				if (requestedId === undefined) {
					ctx.ui.notify(`Invalid run id "${trimmed}". Use /subagents-stop, /subagents-stop all, or /subagents-stop <id>.`, "warning");
					return;
				}
				const thread = runtime.threads.get(requestedId);
				if (!thread) {
					ctx.ui.notify(`No subagent run matches #${requestedId}.`, "warning");
					return;
				}
				if (thread.retired || thread.lifecycleOperation === "stop" || isSettlingThread(thread) || (!isActiveThread(thread) && thread.state !== "parked")) {
					ctx.ui.notify(`Run #${requestedId} is already ${statusDisplayState(thread)}.`, "info");
					return;
				}
				targets = [requestedId];
			}
			const { stopped, stoppedIds, retainedIntegration, pendingIntegration, completionResults } = await stopThreads(
				runtime,
				targets,
				"Stopped by /subagents-stop.",
			);
			if (!runtime.sessionActive) return;
			if (stopped.length === 0) {
				ctx.ui.notify("No active subagent runs remained to stop.", "info");
				return;
			}
			const blocks = completionResults.map((result) => formatRuntimeCompletionBlock(runtime, result, ctx.cwd));
			pi.sendMessage({
				customType: "subagent-cancelled",
				content: [
					`User ran /subagents-stop and stopped ${stopped.join(", ")}. Those runs were retired; do not restart them unless requested.`,
					...blocks,
				].join("\n\n"),
				display: false,
				details: { runIds: stoppedIds },
			}, { deliverAs: "nextTurn", triggerTurn: false });
			const recoveryPaths = completionResults
				.filter((result) => result.integrationStatus === "retained")
				.flatMap((result) =>
					[result.integrationPatchPath, result.integrationWorktreePath].filter((value): value is string => Boolean(value)),
				);
			const notes = [
				`Stopped ${plural(stopped.length, "subagent run")}: ${stopped.join(", ")}.`,
				...(retainedIntegration.length
					? [`Integration failed for ${retainedIntegration.join(", ")}; recovery artifacts kept${recoveryPaths.length ? ` (${recoveryPaths.join(", ")})` : ""}.`]
					: []),
				...(pendingIntegration.length ? [`Integration is still finalizing in the background for ${pendingIntegration.join(", ")}.`] : []),
			];
			ctx.ui.notify(notes.join(" "), retainedIntegration.length ? "warning" : "info");
		},
	});

	pi.registerCommand("swarm", {
		description: "Start or control Swarm mode (/swarm <goal>, /swarm board, /swarm status, /swarm end)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const lower = trimmed.toLowerCase();
			if (!trimmed) {
				if (swarmController.isActive()) {
					await openSwarmBoardOverlay(ctx, runtime, swarmController);
				} else {
					ctx.ui.notify("Swarm mode is inactive. Usage: /swarm <goal> to start · /swarm board · /swarm status · /swarm end", "info");
				}
				return;
			}
			if (lower === "board") {
				await openSwarmBoardOverlay(ctx, runtime, swarmController);
				return;
			}
			if (lower === "status") {
				ctx.ui.notify(swarmController.formatCompactStatus(), "info");
				return;
			}
			if (lower === "end" || lower === "off" || lower === "stop") {
				if (!swarmController.isActive()) {
					ctx.ui.notify("Swarm mode is not active.", "info");
					return;
				}
				await swarmController.end("Stopped by /swarm end.");
				ctx.ui.notify("Swarm mode ended; normal subagent tools restored.", "info");
				return;
			}
			const snap = await swarmController.start(ctx, { goal: trimmed });
			ctx.ui.notify(`Swarm mode started: ${snap.title}. Use /swarm board to inspect or /swarm end to finish.`, "info");
			pi.sendUserMessage(
				`Swarm mode is active for the following goal. Set the title/plan with swarm({ action: "title", ... }), add lean disjoint workers, let the mandatory nitpicking verifier (role: "verifier", auto-added if you skip it) review their work, coordinate over the board, post [done] <summary> once the verifier approved, and call swarm({ action: "end" }).\n\nGoal: ${trimmed}`,
				{ deliverAs: "followUp" },
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		hideSkillCommands(ctx);
		// Wait only for pruning + local thread restore so startup UI/widget setup
		// is never blocked behind cross-project disk sweeps; serialize and drain the sweep on shutdown.
		const sweep = bootstrapDurableState(runtime, ctx.cwd);
		const periodicCleanup = setInterval(() => dispatchCore.scheduleCleanup(), PERIODIC_CLEANUP_INTERVAL_MS);
		periodicCleanup.unref();
		runtime.shutdownHooks.push(() => { clearInterval(periodicCleanup); });
		dispatchCore.trackCleanup(sweep);
		await runtime.durableRestore;
	});
	registerAnnouncements(pi, runtime);

	// Install the routing contract as replaceable prompt sections.
	// A full systemPrompt return forces an opaque prompt and invalidates the cache.
	pi.on("before_agent_start", async (event, ctx) => {
		const activeTools = pi.getActiveTools();
		if (swarmController.isActive()) {
			swarmController.setContext(ctx);
			const [, configResult] = await Promise.all([
				runtime.durableRestore,
				loadConfig(configPath).then(
					(config) => ({ ok: true as const, config }),
					(error) => ({ ok: false as const, error }),
				),
			]);
			const orchestration = configResult.ok
				? buildOrchestrationSection(configResult.config, ctx)
				: "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(configResult.error)
					+ " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.";
			installSwarmSections(event.systemPromptOptions.sections, swarmController.getSnapshot(), orchestration, {
				codemodeActive: activeTools.includes("codemode"),
			});
			return;
		}
		delete event.systemPromptOptions.sections[SWARM_SECTION];
		if (!activeTools.includes("subagent")) {
			await runtime.durableRestore;
			installDelegationSections(event.systemPromptOptions.sections, [], [...runtime.threads.values()], "");
			return;
		}
		const agents = loadBuiltinAgents();
		const [, configResult] = await Promise.all([
			runtime.durableRestore,
			loadConfig(configPath).then(
				(config) => ({ ok: true as const, config }),
				(error) => ({ ok: false as const, error }),
			),
		]);
		const sources = [...runtime.threads.values()];
		const orchestration = configResult.ok
			? buildOrchestrationSection(configResult.config, ctx)
			: "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(configResult.error)
				+ " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.";
		installDelegationSections(event.systemPromptOptions.sections, agents, sources, orchestration, {
			codemodeActive: activeTools.includes("codemode"),
			swarmAvailable: activeTools.includes("swarm"),
		});
	});
}
