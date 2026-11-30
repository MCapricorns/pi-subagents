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
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { errorMessage, getConfigPath, loadConfig } from "./src/configuration/config.ts";
import { runSetup } from "./src/configuration/setup.ts";
import { loadBuiltinAgents } from "./src/delegation/agents.ts";
import { registerSubagentTool } from "./src/delegation/dispatch.ts";
import { installDelegationSections } from "./src/delegation/prompt.ts";
import { buildOrchestrationSection } from "./src/delegation/orchestration.ts";
import { currentSubagentDepth } from "./src/execution/spawn.ts";
import { createDispatchCore } from "./src/lifecycle/dispatch-core.ts";
import { registerCancellationHooks } from "./src/lifecycle/cancellation.ts";
import { registerLeaseGuardHooks } from "./src/lifecycle/lease-guard.ts";
import { createRuntime } from "./src/lifecycle/runtime.ts";
import { bootstrapDurableState } from "./src/lifecycle/thread-restore.ts";
import { registerLookupTools } from "./src/lifecycle/tools.ts";
import { registerAnnouncements } from "./src/presentation/announcements.ts";
import { monitor } from "./src/presentation/monitor.ts";
import { clearActiveRunsWidget } from "./src/presentation/widget.ts";
import { formatBytes, measureStorageUsage, runStorageCleanup } from "./src/isolation/cleanup.ts";

/** Periodic safety net for long-lived or idle Pi sessions; unref'd so it never
 * keeps the process alive and cleared on session shutdown. */
const PERIODIC_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;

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

	pi.registerMessageRenderer("subagent-result", (message, _options, theme) =>
		new Text(
			`${theme.fg("toolTitle", theme.bold("subagent result"))}\n${stripVTControlCharacters(String(message.content ?? ""))}`,
			0,
			0,
		),
	);

	const dispatchCore = createDispatchCore(runtime);
	registerSubagentTool(pi, runtime, dispatchCore);
	registerLookupTools(pi, runtime, dispatchCore);
	registerCancellationHooks(pi, runtime);
	registerLeaseGuardHooks(pi, runtime);

	// Sweep finished/failed widget rows when the user starts a new turn, rather
	// than on tool calls (where rejected or sibling dispatches must keep failures visible).
	// Also run a paced storage cleanup so long sessions without new subagents still reclaim expired artifacts.
	pi.on("input", () => {
		monitor.beginTurn();
		dispatchCore.scheduleCleanup();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clearActiveRunsWidget(ctx);
		await runtime.shutdown();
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
					`${project.path.split(/[\\/]/u).at(-1)} ${formatBytes(project.bytes)} (${project.sessions} sessions, ${project.worktrees} worktrees)`);
				ctx.ui.notify(`pi-subagents storage: ${formatBytes(usage.totalBytes)} in ${usage.projects.length} project(s)${detail.length ? " · " + detail.join(" · ") : ""}.`, "info");
				return;
			}
			try {
				const result = await runStorageCleanup(configPath, { runtime });
				ctx.ui.notify(
					`pi-subagents cleanup: freed ${formatBytes(result.freedBytes)} (${formatBytes(result.before.totalBytes)} → ${formatBytes(result.after.totalBytes)})`
					+ `${result.removedProjects.length ? `; removed ${result.removedProjects.length} idle project root${result.removedProjects.length === 1 ? "" : "s"}` : ""}`
					+ `; kept ${result.parkedRecords} parked recovery record${result.parkedRecords === 1 ? "" : "s"} and every referenced artifact.`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(`pi-subagents cleanup aborted without deleting artifacts: ${errorMessage(error)}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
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
		await runtime.durableRestore;
		const agents = loadBuiltinAgents();
		const sources = [...runtime.threads.values()];
		let orchestration: string;
		try {
			orchestration = buildOrchestrationSection(await loadConfig(configPath), ctx);
		} catch (error) {
			orchestration = "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(error)
				+ " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.";
		}
		installDelegationSections(event.systemPromptOptions.sections, agents, sources, orchestration);
	});
}
