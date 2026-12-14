/** pi-subagents extension entry point: wires runtime, tools, commands, shortcuts, and prompt hooks. */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createDispatchCore } from "./src/agents/dispatcher.ts";
import { registerLeaseGuardHooks } from "./src/agents/guard.ts";
import { buildOrchestrationSection, installDelegationSections, isLiveThread, loadBuiltinAgents } from "./src/agents/roles.ts";
import { currentSubagentDepth } from "./src/agents/runner.ts";
import { createRuntime, formatRuntimeCompletionBlock, isSettlingThread, registerCancellationHooks, stopThreads, type SubagentThread } from "./src/agents/runtime.ts";
import { defaultIsolationMode, registerLookupTools, registerSubagentTool, sendSubagentMessage } from "./src/agents/tools.ts";
import { availableModelsInScope, buildRoleModelPickerItems, CURRENT_MAIN_MODEL, currentModelRef, effectiveRoleThinking, findModelByRef, FOLLOW_WORKER_MODEL, getConfigPath, isThinkingLevel, loadConfig, resolveRoleModel, supportedThinkingLevels } from "./src/core/config.ts";
import { cleanDisplayText, formatRetainedWorktreeNote, getResultOutput, monitor, plural } from "./src/core/monitor.ts";
import { runStartupCleanup } from "./src/storage/cleanup.ts";
import { errorMessage } from "./src/storage/fs.ts";
import { buildMentionSuggestions, LEADING_TOKEN_RE, parseDirectMention } from "./src/ui/mentions.ts";
import { openSubagentsPanel, readResultPreview, type SubagentsPanelActions } from "./src/ui/panel.ts";
import { runSetup } from "./src/ui/setup.ts";
import { clearActiveRunsWidget, registerAnnouncements } from "./src/ui/widget.ts";

const PERIODIC_CLEANUP_MS = 15 * 60 * 1_000, autocompleteHosts = new WeakSet<object>();

/** Stack live `@#id` mention targets above Pi's `@file` suggestions. */
function installAutocompleteProvider(ctx: ExtensionContext, runtime: { threads: ReadonlyMap<number, SubagentThread> }): void {
	const ui = ctx.ui;
	if (!ui || autocompleteHosts.has(ui) || typeof ui.addAutocompleteProvider !== "function") return;
	try {
		ui.addAutocompleteProvider((cur) => ({
			getSuggestions: async (lines, l, c, opts) => {
				const s = await cur.getSuggestions(lines, l, c, opts);
				const line = lines[l] ?? "", m = l === 0 ? LEADING_TOKEN_RE.exec(line.slice(0, c)) : null;
				if (!m) return s;
				const mentions = buildMentionSuggestions(m[0], runtime.threads);
				if (!mentions.length) return s;
				const seen = new Set(mentions.map((x) => x.value)), rest = (s?.items ?? []).filter((x) => !seen.has(x.value));
				return { items: [...mentions, ...rest], prefix: m[0] };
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
	let resolveSweep!: (sweep: Promise<void>) => void;
	const startupSweep = new Promise<void>((r) => { resolveSweep = r; });

	pi.registerMessageRenderer("subagent-result", (msg, opts, theme) => {
		const details = msg.details as { totals?: string; resultFiles?: string[] } | undefined, body = cleanDisplayText(String(msg.content ?? "")).trimEnd(), files = details?.resultFiles ?? [];
		return new Text([theme.fg("toolTitle", theme.bold("subagent result")), ...(body ? [body] : []), ...(details?.totals ? [theme.fg("dim", `Totals: ${details.totals}`)] : []), ...(opts.expanded ? files.flatMap((p) => ["", theme.fg("dim", `--- ${p} ---`), readResultPreview(p)]) : files.length ? [theme.fg("dim", "(Ctrl+O for full output)")] : [])].join("\n"), 0, 0);
	});
	pi.registerMessageRenderer("subagent-message", (msg, _o, theme) => {
		const body = cleanDisplayText(String(msg.content ?? "")).trimEnd();
		return new Text([theme.fg("toolTitle", theme.bold("subagent message")), ...(body ? [body] : [])].join("\n"), 0, 0);
	});

	const dispatchCore = createDispatchCore(runtime);
	registerSubagentTool(pi, runtime, dispatchCore);
	registerLookupTools(pi, runtime, dispatchCore);
	registerLeaseGuardHooks(pi, runtime);
	/** Tell main which runs the user stopped and the user about any retained worktree patches. */
	const reportStopped = (res: Awaited<ReturnType<typeof stopThreads>>, source: string, ctx: ExtensionContext): string => {
		pi.sendMessage({ customType: "subagent-cancelled", content: [`User stopped ${res.stopped.join(", ")} ${source}. Those runs were retired; do not restart them unless requested.`, ...res.completionResults.map((r) => formatRuntimeCompletionBlock(runtime, r, ctx.cwd))].join("\n\n"), display: false, details: { runIds: res.stoppedIds } }, { deliverAs: "nextTurn", triggerTurn: false });
		const retainedNote = formatRetainedWorktreeNote(res.retainedIntegration, res.recoveryPaths);
		return [`Stopped ${plural(res.stopped.length, "subagent run")}: ${res.stopped.join(", ")}.`, ...(retainedNote ? [retainedNote] : []), ...(res.pendingIntegration.length ? [`Integration is still finalizing in the background for ${res.pendingIntegration.join(", ")}.`] : [])].join(" ");
	};
	const cancelUser = registerCancellationHooks(pi, runtime);

	pi.on("input", async (event, ctx) => {
		monitor.beginTurn(); dispatchCore.scheduleCleanup();
		const trimmed = event.text.trim();
		if (event.source !== "extension" && trimmed && !trimmed.startsWith("/")) {
			const mention = parseDirectMention(trimmed, runtime.threads);
			if (mention?.kind === "main") return { action: "transform", text: mention.text, ...(event.images ? { images: event.images } : {}) };
			// Steers carry text only; let input with attached images reach main instead of dropping them.
			if (mention && event.images?.length) ctx.ui.notify("Attached images cannot be routed to subagents; sending this message to main instead.", "info");
			else if (mention?.kind === "run") {
				const res = await sendSubagentMessage(runtime, dispatchCore, ctx, { id: mention.runId, message: mention.message, wait: false }, { source: "user" });
				ctx.ui.notify(res.text.split("\n")[0]!, res.ok ? "info" : "warning");
				return { action: "handled" };
			}
		}
		return { action: "continue" };
	});
	pi.on("session_shutdown", async (_e, ctx) => {
		try { clearActiveRunsWidget(ctx); } catch { /* the TUI may already be gone */ }
		await runtime.shutdown();
	});

	const panelActions = (ctx: ExtensionContext): SubagentsPanelActions => ({
		listModels: async (agent) => {
			const config = await loadConfig(configPath), models = availableModelsInScope(ctx), mainRef = currentModelRef(ctx);
			const roleResolved = resolveRoleModel(config, agent, ctx, models), workerResolved = agent === "verifier" ? resolveRoleModel(config, "worker", ctx, models) : undefined;
			return buildRoleModelPickerItems(config, agent, ctx, models).flatMap((item) => {
				if (item.saved) {
					const thinking = supportedThinkingLevels(roleResolved.model).length ? [roleResolved.thinkingLevel] : [];
					return [{ value: "default", label: item.label + " (current)", thinking }];
				}
				if (item.value === CURRENT_MAIN_MODEL) {
					if (!mainRef) return [];
					const thinking = supportedThinkingLevels(ctx.model).length ? [effectiveRoleThinking(config, agent, ctx.model)] : [];
					return [{ value: mainRef, label: item.label, thinking }];
				}
				if (item.value === FOLLOW_WORKER_MODEL) {
					const wRef = workerResolved?.ref ?? workerResolved?.unavailableSelectedRef;
					if (!wRef) return [];
					const thinking = supportedThinkingLevels(workerResolved?.model).length ? [effectiveRoleThinking(config, agent, workerResolved?.model)] : [];
					return [{ value: wRef, label: item.label, thinking }];
				}
				const model = findModelByRef(models, item.value) ?? (item.value === mainRef ? ctx.model : undefined);
				const thinking = supportedThinkingLevels(model).length ? [effectiveRoleThinking(config, agent, model)] : [];
				return [{ value: item.value, label: item.label, thinking }];
			});
		},
		dispatch: async ({ runId, agent, task, model, thinking }) => {
			const level = isThinkingLevel(thinking) ? thinking : undefined;
			if (runId !== undefined) {
				// Live runs steer immediately (ignoring model/thinking); completed runs continue with their retained session and any picked model.
				const res = await sendSubagentMessage(runtime, dispatchCore, ctx, { id: runId, message: task, wait: false, ...(model ? { model, thinking: level } : {}) }, { source: "panel" });
				if (!res.ok) throw new Error(res.text);
				return res.text.split("\n")[0]!;
			}
			const config = await loadConfig(configPath);
			dispatchCore.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
			const result = await dispatchCore.startBackground(agent, task, ctx.cwd, defaultIsolationMode(agent), { automaticIsolation: true, ...(model ? { modelOverride: model, thinkingOverride: level } : {}) });
			if (result.exitCode !== -1 || result.runId === undefined) throw new Error(getResultOutput(result).trim() || "The run could not start.");
			return `Started #${result.runId} ${agent}${model ? ` on ${model}` : ""}.`;
		},
		stopRun: async (runId) => {
			const res = await stopThreads(runtime, [runId], "Stopped from Alt+S panel.");
			if (!res.stopped.length) return `Run #${runId} was already inactive.`;
			return runtime.sessionActive ? reportStopped(res, "from the Alt+S panel", ctx) : `Stopped ${res.stopped.join(", ")}.`;
		},
	});
	pi.registerShortcut?.("alt+s", { description: "Open the subagents panel: pick a model, then continue, steer, or start a run", handler: async (ctx) => { await openSubagentsPanel(ctx, runtime, panelActions(ctx)); } });
	pi.registerCommand("subagents-setup", { description: "Configure Researcher, Worker, and Verifier models and thinking levels, and dispatch slots (maxConcurrent)", handler: async (_a, ctx) => { await runSetup(ctx, configPath); } });

	pi.on("session_start", async (_e, ctx) => {
		installAutocompleteProvider(ctx, runtime);
		const sweep = runStartupCleanup(runtime), timer = setInterval(() => dispatchCore.scheduleCleanup(), PERIODIC_CLEANUP_MS);
		timer.unref(); runtime.shutdownHooks.push(() => { clearInterval(timer); }); dispatchCore.trackCleanup(sweep); resolveSweep(sweep);
	});
	registerAnnouncements(pi, runtime, {
		waitForStartup: () => startupSweep,
		onIdleInterrupt: (ctx) => {
			if (!runtime.sessionActive || ![...runtime.threads.values()].some((t) => isLiveThread(t) && !isSettlingThread(t))) return false;
			void cancelUser("Cancelled by user (Escape).", { context: ctx, notifyParent: true }).catch(() => undefined);
			return true;
		},
	});
	// The slot limit rides along with the orchestration text so the lease header reports the configured limit; when the settings cannot be read, the scheduler's own capacity is the truthful number.
	const loadOrchestration = (ctx: ExtensionContext) => loadConfig(configPath).then(
		(config) => ({ text: buildOrchestrationSection(config, ctx), maxConcurrent: config.maxConcurrent }),
		(error) => ({ text: "Subagent dispatch is paused because settings could not be loaded: " + errorMessage(error) + " Only the user can repair the settings or run /subagents-setup. Do not substitute main-model subagents.", maxConcurrent: runtime.backgroundQueue.capacity }),
	);
	pi.on("before_agent_start", async (event, ctx) => {
		const active = pi.getActiveTools().includes("subagent"), { text, maxConcurrent } = await loadOrchestration(ctx);
		installDelegationSections(event.systemPromptOptions.sections, active ? loadBuiltinAgents() : [], [...runtime.threads.values()], active ? text : "", maxConcurrent);
	});
}
