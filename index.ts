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

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
import { clearActiveRunsWidget } from "./src/presentation/widget.ts";
import { formatBytes, measureStorageUsage, runStorageCleanup } from "./src/isolation/cleanup.ts";

/** Periodic safety net for long-lived or idle Pi sessions; unref'd so it never
 * keeps the process alive and cleared on session shutdown. */
const PERIODIC_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;

const EXPANDED_RESULT_MAX_BYTES = 64 * 1024;

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function readResultPreview(path: string): string {
	try {
		const raw = stripVTControlCharacters(readFileSync(path, "utf8")).trimEnd();
		if (!raw) return "(empty result file)";
		const buf = Buffer.from(raw, "utf8");
		if (buf.length <= EXPANDED_RESULT_MAX_BYTES) return raw;
		let end = EXPANDED_RESULT_MAX_BYTES;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
		return `${buf.subarray(0, end).toString("utf8")}\n… (truncated at 64 KiB; open ${path} for full output)`;
	} catch {
		return `(result file no longer on disk: ${path})`;
	}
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
		if (!pi.getActiveTools().includes("subagent")) {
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
		installDelegationSections(event.systemPromptOptions.sections, agents, sources, orchestration);
	});
}
