/** Run inspection, steering, completed-run follow-ups, and destructive cancellation. */

import { existsSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DEFAULT_MAX_RESULT_LINES, errorMessage, loadConfig } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { loadBuiltinAgents } from "../delegation/agents.ts";
import { duplicatePhaseConflict, formatDispatchSlots } from "../delegation/prompt.ts";
import { ensureSafeSubagentsRoot, findSessionFile, getProjectRoot, getResultError, getResultOutput, isFailedResult, sessionExists } from "../execution/spawn.ts";
import { createOwnedTempDir } from "../isolation/temp-hygiene.ts";
import type { DispatchCore } from "./dispatch-core.ts";
import { awaitRunResultsAndFinalize, WaitSchema } from "./await-results.ts";
import { findWriteScopeConflict } from "./lease-guard.ts";
import { isSettlingThread } from "./cancellation.ts";
import { stopThreads } from "./stop.ts";
import { formatExpandedBrief } from "../presentation/format.ts";
import { emptyUsage } from "../execution/run-control.ts";
import { formatDuration, formatTaskSummary, monitor } from "../presentation/monitor.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";
import {
	concurrencyAdmissionConflict,
	dispatchCapacity,
	formatRuntimeCompletionBlock,
	isActiveThread,
	statusDisplayState,
} from "./thread-shared.ts";

function renderFirstLine(result: { content?: unknown }, label: string, theme: Theme): Text {
	const parts = (result.content ?? []) as Array<{ type: string; text?: string }>;
	const text = parts
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join(" ")
		.trim();
	const firstLine = text.split("\n").find((line) => line.trim()) ?? "(no output)";
	return new Text(`${theme.fg("toolTitle", theme.bold(label))}${theme.fg("dim", formatTaskSummary(firstLine, 60, false))}`, 0, 0);
}

function renderExpandedText(result: { content?: unknown }): Text {
	const parts = (result.content ?? []) as Array<{ type: string; text?: string }>;
	const text = stripVTControlCharacters(parts.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n"));
	return new Text(text, 0, 0);
}

/** Brief for a summary follow-up: what the run was asked, what it delivered,
 * which files it touched, and the new instruction — bounded so a long result
 * cannot become the whole context. */
function buildSummaryFollowUp(thread: SubagentThread, message: string): string {
	const prior = thread.lastResult ? getResultOutput(thread.lastResult) : "(no recorded result)";
	const bounded = prior.length > 4_000 ? prior.slice(0, 4_000) + "\n…(truncated; read the files for detail)" : prior;
	const files = thread.lastResult?.referencedFiles ?? [];
	const resultFile = thread.lastResult?.resultFile;
	return [
		`Current objective for this follow-up to run #${thread.id}:`,
		message,
		"",
		"Use the earlier findings as evidence. Verify relevant files in the current workspace before editing.",
		"",
		"Earlier objective:",
		formatTaskSummary(thread.task, 1_200, false),
		"",
		"Earlier result:",
		bounded,
		...(resultFile && existsSync(resultFile) ? [`Full result: ${resultFile}`] : []),
		...(files.length ? ["", "Files referenced in earlier tool calls:", ...files.map((path) => `- ${path}`)] : []),
	].join("\n");
}

export function registerLookupTools(pi: ExtensionAPI, runtime: SubagentRuntime, dispatchCore?: DispatchCore): void {
	pi.registerTool({
		name: "subagent_status",
		label: "Subagent Status",
		description: "Inspect run ownership, progress, and failures. An exact run id also returns its retained result so completed work can be reused. Omit id to list runs. Results arrive automatically; do not poll. Direct model-only tool — call directly, never via tools.subagent_status inside codemode.",
		promptSnippet: "Inspect subagent run status, progress, and retained results (direct tool only, outside codemode)",
		exposure: "model-only",
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			id: Type.Optional(Type.Integer({ minimum: 1, description: "Exact run id; omit to list all runs in this parent session." })),
		}),
		async execute(_toolCallId, params) {
			await runtime.durableRestore;
			const selected = params.id === undefined ? undefined : runtime.threads.get(params.id);
			const retainedResult = selected && (runtime.settledRuns.get(selected.id) ?? selected.lastResult);
			const evidence = selected && retainedResult && retainedResult.exitCode !== -1
				? retainedResult.resultFile && existsSync(retainedResult.resultFile)
					? `Read the retained result: ${retainedResult.resultFile}`
					: formatRuntimeCompletionBlock(runtime, retainedResult, DEFAULT_MAX_RESULT_LINES, selected.cwd)
				: "";
			const threads = params.id === undefined
				? [...runtime.threads.values()].sort((left, right) => left.id - right.id)
				: selected ? [selected] : [];
			const runs = threads.map((thread) => {
				const live = monitor.findRun(thread.id);
				const result = runtime.settledRuns.get(thread.id) ?? thread.lastResult;
				const state = statusDisplayState(thread);
				return {
					id: thread.id,
					agent: thread.agentName,
					cwd: thread.cwd,
					executionCwd: thread.executionCwd,
					taskSummary: formatTaskSummary(thread.task, 80, false),
					state,
					activity: live?.activity,
					recentActivity: live?.recentActivity ?? [],
					lastSteering: thread.lastSteering,
					elapsedMs: monitor.getElapsedMs(thread.id) ?? thread.elapsedMs,
					model: live?.model ?? result?.model,
					thinking: live?.thinking ?? result?.thinking ?? thread.thinkingLevel,
					usage: { ...(live?.usage ?? result?.usage ?? emptyUsage()) },
					exitCode: result?.exitCode,
					stopReason: result?.stopReason,
					errorMessage: result ? getResultError(result) : state === "failed" ? "No failure reason was recorded." : undefined,
					resultFile: result?.resultFile && existsSync(result.resultFile) ? result.resultFile : undefined,
					sessionDir: thread.retired ? undefined : thread.sessionDir ?? result?.sessionDir,
					followUpContext: state === "completed"
						? thread.sessionDir && thread.sessionId && sessionExists(thread.sessionDir, thread.sessionId) ? "session" : "summary"
						: undefined,
					isolation: thread.isolation,
					isolationNote: result?.isolationNote,
					integrationStatus: live?.integrationStatus ?? result?.integrationStatus ?? thread.worktree?.state,
					integrationError: result?.integrationError,
					integrationWorktreePath: result?.integrationWorktreePath ?? (state === "interrupted" ? thread.worktree?.worktreePath : undefined),
					integrationPatchPath: result?.integrationPatchPath,
				};
			});
			const text = runs.length === 0
				? params.id === undefined ? "No subagent runs in this parent session." : `No subagent run matches #${params.id}.`
				: runs.map((run) => {
					const wait = run.state === "queued" ? " — starting" : "";
					const lines = [`#${run.id} ${run.agent} · ${run.state} · ${formatDuration(run.elapsedMs)}${wait}`, `  task: ${run.taskSummary}`];
					if (run.isolationNote) lines.push(`  isolation: ${run.isolationNote}`);
					if (run.lastSteering) lines.push(`  last steering: ${run.lastSteering.disposition} · acknowledged ${formatDuration(Math.max(0, Date.now() - run.lastSteering.acknowledgedAt))} ago${run.lastSteering.requestId ? ` · request ${run.lastSteering.requestId}` : ""} · ${run.lastSteering.message}`);
					if (run.followUpContext) lines.push(`  follow-up: ${run.followUpContext}${run.followUpContext === "summary" ? " (retained session unavailable)" : " available"}`);
					// The trail is the progress answer: what the run has been doing,
					// newest last. It replaces pointing the parent at child session
					// files, which it cannot usefully read mid-run.
					const trail = [...run.recentActivity];
					if (run.activity && trail[trail.length - 1] !== run.activity) trail.push(run.activity);
					if (trail.length > 0) lines.push(`  activity: ${trail.slice(-4).join(" · ")}`);
					if (run.errorMessage) lines.push(`  error: ${formatTaskSummary(run.errorMessage, 300, false)}`);
					// Only actionable paths: the full-result file (set when the
					// completion was truncated) and retained recovery artifacts.
					const paths = [
						run.resultFile ? `full result: ${run.resultFile}` : undefined,
						run.integrationWorktreePath ? `retained worktree: ${run.integrationWorktreePath}` : undefined,
						run.integrationPatchPath ? `retained patch: ${run.integrationPatchPath}` : undefined,
					].filter(Boolean);
					if (paths.length > 0) lines.push(`  ${paths.join("\n  ")}`);
					return lines.join("\n");
				}).join("\n");
			const sections = [text, evidence].filter((section) => section.trim().length > 0);
			return {
				content: [{
					type: "text",
					text: sections.join("\n\n"),
				}],
				details: { runs },
				...(params.id !== undefined && runs.length === 0 ? { isError: true } : {}),
			};
		},
		renderCall(args, theme) {
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent_status "))}${theme.fg("accent", args.id === undefined ? "all" : `#${args.id}`)}`, 0, 0);
		},
		renderResult(result, options, theme) {
			if (options.expanded) return renderExpandedText(result);
			return renderFirstLine(result, "subagent_status ", theme);
		},
	});

	pi.registerTool({
		name: "subagent_message",
		label: "Subagent Message",
		description: "Steer a running child or give a completed run its next bounded objective in the same role and workspace. Steering reports the child's acknowledgement. A continuation uses one dispatch slot. Choose its history with context and use the returned run ID for further work. Direct model-only tool — call directly, never via tools.subagent_message inside codemode.",
		promptSnippet: "Steer a running subagent or send a follow-up to a completed run (direct tool only, outside codemode)",
		exposure: "model-only",
		executionMode: "parallel",
		parameters: Type.Object({
			id: Type.Integer({ minimum: 1, description: "Exact run id in this parent session." }),
			message: Type.String({ minLength: 1, pattern: "\\S", description: "Additional instruction or follow-up question." }),
			context: Type.Optional(stringEnum(["auto", "session", "summary"] as const, { description: "Completed-run history. auto (default): continue a copy of the retained session when available, otherwise start from a bounded summary and report the fallback. session: require the full history, reusing the provider cache key; fails when unavailable. summary: start fresh with only the earlier objective, result, and touched files." })),
			wait: WaitSchema,
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			await runtime.durableRestore;
			const thread = runtime.threads.get(params.id);
			const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], details: {}, isError: true });
			if (signal?.aborted) return fail("Subagent message cancelled before delivery.");
			if (!thread || thread.retired) return fail(`No available run matches #${params.id} in this session.`);
			if (thread.state === "running" && !thread.lifecycleOperation) {
				try {
					const receipt = await thread.control.steer(params.message);
					thread.lastSteering = { ...receipt, message: formatTaskSummary(params.message, 160, false) };
					const status = receipt.disposition === "queued"
						? `Received by #${thread.id} · queued for the next steering boundary. Model execution is not yet confirmed.`
						: `Received by #${thread.id} · handled by an input hook. Delivery to the model is not confirmed.`;
					monitor.setActivity(thread.id, `steering ${receipt.disposition}`);
					return {
						content: [{ type: "text" as const, text: `${status}${receipt.requestId ? `\nChild RPC acknowledgement: ${receipt.requestId}` : ""}\nLeave the run's owned work to the child; end your turn if no disjoint work remains.` }],
						details: { id: thread.id, steering: thread.lastSteering },
					};
				} catch (error) { return fail(`Steering to #${thread.id} was not confirmed: ${errorMessage(error)}`); }
			}
			if (thread.state !== "completed" || thread.lifecycleOperation) {
				const state = statusDisplayState(thread);
				const terminal = !thread.lifecycleOperation && ["parked", "failed", "stopped"].includes(thread.state);
				return fail(`Run #${thread.id} is ${state}; ${terminal
					? "this run cannot be continued with subagent_message. Inspect retained results with subagent_status, then dispatch a corrected brief with subagent or finish the unfinished work in main."
					: "messages require a running or successfully completed run. Results arrive automatically."}`);
			}
			if (!dispatchCore) return fail("Follow-up dispatch is unavailable in this process.");
			const task = `Follow-up to run #${thread.id}:\n${params.message}`;
			const duplicate = duplicatePhaseConflict(runtime.threads.values(), task, thread.cwd);
			if (duplicate) return fail(duplicate);
			const writeConflict = findWriteScopeConflict(runtime, thread.agentName, params.message, thread.cwd, thread.id);
			if (writeConflict) return fail(writeConflict);
			const capacityConflict = concurrencyAdmissionConflict(runtime, 1);
			if (capacityConflict) return fail(`Could not continue #${thread.id}: ${capacityConflict}`);
			const context = params.context ?? "auto";
			const sourceFile = context !== "summary" && thread.sessionDir && thread.sessionId
				? findSessionFile(thread.sessionDir, thread.sessionId) : undefined;
			if (context === "session" && !sourceFile) {
				return fail(`Run #${thread.id} has no available session to continue; use context: "auto" or "summary" for a bounded summary without the earlier history.`);
			}
			let fallbackReason = context === "auto" && !sourceFile ? "Retained session is unavailable." : undefined;
			let copyDir: string | undefined;
			try {
				const config = await loadConfig(runtime.configPath);
				if (sourceFile) {
					ensureSafeSubagentsRoot(runtime.configPath);
					const root = join(getProjectRoot(runtime.configPath, thread.cwd), "sessions");
					copyDir = await createOwnedTempDir(root, "pi-subagent-session-");
					try {
						await copyFile(sourceFile, join(copyDir, basename(sourceFile)));
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (context !== "auto" || (code !== "ENOENT" && code !== "ENOTDIR")) throw error;
						await rm(copyDir, { recursive: true, force: true });
						copyDir = undefined;
						fallbackReason = "Retained session became unavailable before it could be copied.";
					}
				}
				// Another dispatch can update the shared environment while the session
				// is copied. Set this caller's context immediately before admission.
				dispatchCore.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
				if (signal?.aborted) throw new Error("Follow-up cancelled before dispatch.");
				if (runtime.threads.get(thread.id) !== thread || thread.retired || thread.lifecycleOperation || thread.state !== "completed") {
					throw new Error("The source run changed while the follow-up was prepared.");
				}
				const selectedContext = copyDir ? "session" : "summary";
				const wait = params.wait ?? (ctx.hasUI === false);
				const result = await dispatchCore.startBackground(thread.agentName, task, thread.cwd, thread.isolation, {
					deliveryRoute: wait ? "await" : "background",
					...(copyDir
						? { resumeSession: { sessionId: thread.sessionId!, sessionDir: copyDir } }
						: { stdinText: buildSummaryFollowUp(thread, params.message) }),
				});
				if (result.runId === undefined) throw new Error(result.errorMessage || "Follow-up dispatch failed.");
				copyDir = undefined;
				const contextNote = selectedContext === "session" ? "its retained session" : "a summary only";
				const receipt = `Follow-up #${result.runId} from #${thread.id} with ${contextNote}${fallbackReason ? ` (${fallbackReason})` : ""}`;
				const details = { id: result.runId, sourceId: thread.id, context: selectedContext, ...(fallbackReason ? { fallbackReason } : {}) };
				if (wait) {
					const blocks = await awaitRunResultsAndFinalize(runtime, [result.runId], signal, DEFAULT_MAX_RESULT_LINES, thread.cwd, ctx, onUpdate
						? (text) => onUpdate({ content: [{ type: "text", text }], details }) : undefined);
					const settled = runtime.settledRuns.get(result.runId);
					return {
						content: [{ type: "text" as const, text: `${receipt}\n\n${blocks}` }], details,
						...(signal?.aborted || !settled || isFailedResult(settled) ? { isError: true } : {}),
					};
				}
				const { available } = dispatchCapacity(runtime.threads.values());
				return {
					content: [{ type: "text" as const, text: `${receipt} started.\n${formatDispatchSlots(available)} Continue only disjoint work without touching leased files; if none remains, end your turn now without tool calls or polling — its result arrives automatically.` }], details,
				};
			} catch (error) {
				if (copyDir) await rm(copyDir, { recursive: true, force: true }).catch(() => undefined);
				return fail(`Could not continue #${thread.id}: ${errorMessage(error)}`);
			}
		},
		renderCall(args, theme, { expanded }) {
			const heading = theme.fg("toolTitle", theme.bold("subagent_message ")) + theme.fg("accent", `#${args.id ?? "?"}`);
			const message = typeof args.message === "string" ? args.message : "";
			if (expanded) return new Text(message ? heading + "\n" + formatExpandedBrief(message) : heading, 0, 0);
			return new TruncatedText(heading + " " + theme.fg("dim", formatTaskSummary(message, 80, false)));
		},
		renderResult(result, options, theme) {
			if (options.expanded) return renderExpandedText(result);
			return renderFirstLine(result, "subagent_message ", theme);
		},
	});

	function parseExactRunId(raw: string | undefined): number | undefined {
		const cleaned = raw?.trim().replace(/^#/u, "").trim() ?? "";
		if (!/^[1-9]\d*$/u.test(cleaned)) return undefined;
		const parsed = Number(cleaned);
		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}

	// Cancel one or more active runs: aborts the queue controller, which
	// terminates the child and delivers an aborted result (with whatever partial
	// output it produced) so the main agent always knows the run stopped.
	const SubagentStopParams = Type.Object({
		id: Type.Optional(
			Type.String({
				description: "Run id to stop.",
			}),
		),
		all: Type.Optional(Type.Boolean({ description: "Stop every active run (default false)." })),
	});

	pi.registerTool({
		name: "subagent_stop",
		label: "Subagent Stop",
		description: "Destructively stop and retire one run by id, or this session’s active runs with all: true. all takes precedence over id. Other Pi sessions and projects are not targeted. Delivers partial results; stopped runs cannot resume. Direct model-only tool — call directly, never via tools.subagent_stop inside codemode.",
		promptSnippet: "Stop and retire one or all active subagent runs in this session (direct tool only, outside codemode)",
		exposure: "model-only",
		executionMode: "sequential",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: SubagentStopParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			await runtime.durableRestore;
			const candidateIds = params.all === true
				? [...runtime.threads.values()]
					.filter((thread) => isActiveThread(thread) && !thread.retired && !isSettlingThread(thread))
					.map((thread) => thread.id)
				: [...runtime.threads.keys()];
			const requestedId = params.all === true ? undefined : parseExactRunId(params.id);
			if (requestedId !== undefined && runtime.threads.get(requestedId)?.retired) {
				return { content: [{ type: "text", text: `Run #${requestedId} is already stopped.` }], details: {} };
			}
			const targets = params.all === true
				? candidateIds
				: requestedId !== undefined && candidateIds.includes(requestedId) ? [requestedId] : [];

			if (targets.length === 0) {
				const available = [...runtime.threads.keys()].map((id) => `#${id}`).join(", ");
				return {
					content: [{ type: "text", text: params.all === true
						? "No active subagent runs to stop."
						: `No subagent thread matches "${params.id}".${available ? ` Known threads: ${available}.` : ""}` }],
					details: {},
				};
			}

			const { stopped, retainedIntegration, pendingIntegration, completionResults } = await stopThreads(runtime, targets);
			runtime.sendCompletionGroup(completionResults.map((result) => ({
				agent: result.agent,
				block: formatRuntimeCompletionBlock(runtime, result, DEFAULT_MAX_RESULT_LINES, ctx.cwd),
				usage: result.usage,
				model: result.model,
			})));
			return {
				content: [{
					type: "text",
					text: `Stopped ${stopped.length} thread${stopped.length === 1 ? "" : "s"}: ${stopped.join(", ")}. Retained sessions were retired; worktree changes are integrated on settlement.${retainedIntegration.length > 0 ? ` Integration failed for ${retainedIntegration.join(", ")}; inspect its result for retained recovery paths.` : ""}${pendingIntegration.length > 0 ? ` Integration is still settling in the background for ${pendingIntegration.join(", ")}; a recovery record was persisted in case it fails.` : ""}`,
				}],
				details: {},
			};
		},

		renderCall(args, theme) {
			const target = args.all === true
				? "all"
				: typeof args.id === "string" && args.id.trim()
					? `#${stripVTControlCharacters(args.id).trim().replace(/^#/u, "")}`
					: "?";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_stop "))}${theme.fg("accent", target)}`,
				0,
				0,
			);
		},

		renderResult(result, _options, theme) {
			return renderFirstLine(result, "subagent_stop ", theme);
		},
	});
}
