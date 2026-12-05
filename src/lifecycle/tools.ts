/** Run inspection, steering, and completed-run follow-ups. */

import { existsSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { errorMessage, loadConfig } from "../configuration/config.ts";
import { stringEnum } from "../configuration/schema.ts";
import { loadBuiltinAgents } from "../delegation/agents.ts";
import { BACKGROUND_RECEIPT_TAIL, duplicatePhaseConflict, formatDispatchSlots } from "../delegation/prompt.ts";
import { emptyUsage } from "../execution/run-control.ts";
import { ensureSafeSubagentsRoot, findSessionFile, getProjectRoot, getResultError, getResultOutput, isFailedResult, sessionExists } from "../execution/spawn.ts";
import { createOwnedTempDir, isMissingPathError, SESSION_DIR_PREFIX } from "../isolation/temp-hygiene.ts";
import { formatExpandedBrief } from "../presentation/format.ts";
import { formatDuration, formatTaskSummary, monitor } from "../presentation/monitor.ts";
import { awaitRunResultsAndFinalize, FollowUpWaitSchema } from "./await-results.ts";
import type { DispatchCore } from "./dispatch-core.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";
import { dispatchCapacity, formatRuntimeCompletionBlock, statusDisplayState } from "./thread-shared.ts";

const toolReply = <T>(text: string, details: T, isError = false) => ({ content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) });
const renderTitle = (theme: Theme, label: string, accent: string) => theme.fg("toolTitle", theme.bold(label)) + theme.fg("accent", accent);
function renderResultText(result: { content?: unknown }, expanded: boolean, label: string, theme: Theme): Text {
	const parts = (result.content ?? []) as Array<{ type: string; text?: string }>;
	if (expanded) return new Text(stripVTControlCharacters(parts.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n")), 0, 0);
	const first = parts.map((p) => (typeof p.text === "string" ? p.text : "")).join(" ").trim().split("\n").find((l) => l.trim()) ?? "(no output)";
	return new Text(`${theme.fg("toolTitle", theme.bold(label))}${theme.fg("dim", formatTaskSummary(first, 60, false))}`, 0, 0);
}
function buildSummaryFollowUp(thread: SubagentThread, message: string): string {
	const prior = thread.lastResult ? getResultOutput(thread.lastResult) : "(no recorded result)", files = thread.lastResult?.referencedFiles ?? [], rf = thread.lastResult?.resultFile;
	const bounded = prior.length > 4_000 ? prior.slice(0, 4_000) + "\n…(truncated; read the files for detail)" : prior;
	return [`Current objective for this follow-up to run #${thread.id}:\n${message}`, "Use the earlier findings as evidence. Verify relevant files in the current workspace before editing.", `Earlier objective:\n${formatTaskSummary(thread.task, 1_200, false)}`, `Earlier result:\n${bounded}${rf && existsSync(rf) ? `\nFull result: ${rf}` : ""}`, ...(files.length ? [`Files referenced in earlier tool calls:\n${files.map((p) => `- ${p}`).join("\n")}`] : [])].join("\n\n");
}

export function registerLookupTools(pi: ExtensionAPI, runtime: SubagentRuntime, dispatchCore?: DispatchCore): void {
	const baseMeta = { exposure: "model-only" as const, executionMode: "parallel" as const };
	pi.registerTool({
		...baseMeta, name: "subagent_status", label: "Subagent Status",
		description: "List runs, or pass an exact id to see one run's progress, failure, and retained result. Do not poll — results arrive automatically.",
		promptSnippet: "Inspect subagent run status, progress, and retained results",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: Type.Object({ id: Type.Optional(Type.Integer({ minimum: 1, description: "Exact run id; omit to list all runs in this session." })) }),
		async execute(_toolCallId, params) {
			const selected = params.id === undefined ? undefined : runtime.threads.get(params.id), retained = selected && (runtime.settledRuns.get(selected.id) ?? selected.lastResult);
			const evidence = selected && retained && retained.exitCode !== -1 ? (retained.resultFile && existsSync(retained.resultFile) ? `Read the retained result: ${retained.resultFile}` : formatRuntimeCompletionBlock(runtime, retained, selected.cwd)) : "";
			const threads = params.id === undefined ? [...runtime.threads.values()].sort((a, b) => a.id - b.id) : selected ? [selected] : [];
			const runs = threads.map((t) => {
				const live = monitor.findRun(t.id), r = runtime.settledRuns.get(t.id) ?? t.lastResult, state = statusDisplayState(t);
				return {
					id: t.id, agent: t.agentName, cwd: t.cwd, executionCwd: t.executionCwd, taskSummary: formatTaskSummary(t.task, 80, false), state, waitingFor: t.waitingFor,
					activity: live?.activity, recentActivity: live?.recentActivity ?? [], lastSteering: t.lastSteering, elapsedMs: monitor.getElapsedMs(t.id) ?? t.elapsedMs,
					model: live?.model ?? r?.model, thinking: live?.thinking ?? r?.thinking ?? t.thinkingLevel, usage: { ...(live?.usage ?? r?.usage ?? emptyUsage()) }, exitCode: r?.exitCode, stopReason: r?.stopReason,
					errorMessage: r ? getResultError(r) : state === "failed" ? "No failure reason was recorded." : undefined, resultFile: r?.resultFile && existsSync(r.resultFile) ? r.resultFile : undefined,
					sessionDir: t.retired ? undefined : t.sessionDir ?? r?.sessionDir, followUpContext: state === "completed" ? (t.sessionDir && t.sessionId && sessionExists(t.sessionDir, t.sessionId) ? "session" : "summary") : undefined,
					isolation: t.isolation, isolationNote: r?.isolationNote, integrationStatus: live?.integrationStatus ?? r?.integrationStatus ?? t.worktree?.state,
					integrationError: r?.integrationError, integrationWorktreePath: r?.integrationWorktreePath, integrationPatchPath: r?.integrationPatchPath,
				};
			});
			const text = runs.length === 0 ? (params.id === undefined ? "No subagent runs in this parent session." : `No subagent run matches #${params.id}.`) : runs.map((run) => {
				const wait = run.state !== "queued" ? "" : run.waitingFor ? ` — waiting for ${run.waitingFor}` : run.activity?.startsWith("waiting for ") ? ` — ${run.activity}` : " — starting";
				const trail = [...run.recentActivity, ...(run.activity && run.recentActivity.at(-1) !== run.activity ? [run.activity] : [])];
				const paths = [run.resultFile && `full result: ${run.resultFile}`, run.integrationWorktreePath && `retained worktree: ${run.integrationWorktreePath}`, run.integrationPatchPath && `retained patch: ${run.integrationPatchPath}`].filter(Boolean);
				return [
					`#${run.id} ${run.agent} · ${run.state} · ${formatDuration(run.elapsedMs)}${wait}\n  task: ${run.taskSummary}`, run.isolationNote && `  isolation: ${run.isolationNote}`,
					run.lastSteering && `  last steering: ${run.lastSteering.disposition} · acknowledged ${formatDuration(Math.max(0, Date.now() - run.lastSteering.acknowledgedAt))} ago${run.lastSteering.requestId ? ` · request ${run.lastSteering.requestId}` : ""} · ${run.lastSteering.message}`,
					run.followUpContext && `  follow-up: ${run.followUpContext}${run.followUpContext === "summary" ? " (retained session unavailable)" : " available"}`,
					trail.length > 0 && `  activity: ${trail.slice(-4).join(" · ")}`, run.errorMessage && `  error: ${formatTaskSummary(run.errorMessage, 300, false)}`, paths.length > 0 && `  ${paths.join("\n  ")}`,
				].filter(Boolean).join("\n");
			}).join("\n");
			return toolReply([text, evidence].filter((s) => s.trim().length > 0).join("\n\n"), { runs }, params.id !== undefined && runs.length === 0);
		},
		renderCall: (args, theme) => new Text(renderTitle(theme, "subagent_status ", args.id === undefined ? "all" : `#${args.id}`), 0, 0),
		renderResult: (result, options, theme) => renderResultText(result, Boolean(options.expanded), "subagent_status ", theme),
	});
	pi.registerTool({
		...baseMeta, name: "subagent_message", label: "Subagent Message",
		description: "Steer a running child (returns its acknowledgement), or give a completed run its next bounded step in the same role and workspace (uses one dispatch slot and returns a new run id). A follow-up continues an existing run, so it never escalates to Swarm.",
		promptSnippet: "Steer a running subagent or continue a completed run",
		parameters: Type.Object({
			id: Type.Integer({ minimum: 1, description: "Exact run id in this session." }), message: Type.String({ minLength: 1, pattern: "\\S", description: "Steering instruction or follow-up step." }),
			context: Type.Optional(stringEnum(["auto", "session", "summary"] as const, { description: "Completed-run history. auto (default): continue a copy of the retained session if available, else start from a bounded summary and report the fallback. session: require full history (reuses provider cache; fails if unavailable). summary: start fresh from earlier objective, result, and touched files." })), wait: FollowUpWaitSchema,
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const thread = runtime.threads.get(params.id), fail = (text: string) => toolReply(text, {}, true);
			if (signal?.aborted) return fail("Subagent message cancelled before delivery.");
			if (!thread || thread.retired) return fail(`No available run matches #${params.id} in this session.`);
			if (thread.state === "running" && !thread.lifecycleOperation) {
				try {
					const receipt = await thread.control.steer(params.message), queued = receipt.disposition === "queued";
					thread.lastSteering = { ...receipt, message: formatTaskSummary(params.message, 160, false) };
					monitor.setActivity(thread.id, queued ? "message queued" : "message handled");
					return toolReply(`Received by #${thread.id} · ${queued ? "queued for the next steering boundary. Model execution is not yet confirmed." : "handled by an input hook. Delivery to the model is not confirmed."}\nLeave the run's owned work to the child; end your turn if no disjoint work remains.`, { id: thread.id, steering: thread.lastSteering });
				} catch (error) { return fail(`Steering to #${thread.id} was not confirmed: ${errorMessage(error)}`); }
			}
			if (thread.state !== "completed" || thread.lifecycleOperation) {
				const terminal = !thread.lifecycleOperation && (thread.state === "failed" || thread.state === "stopped");
				return fail(`Run #${thread.id} is ${statusDisplayState(thread)}; ${terminal ? "this run cannot be continued with subagent_message. Inspect retained results with subagent_status, then dispatch a corrected brief with subagent or finish the unfinished work in main." : "messages require a running or successfully completed run. Results arrive automatically."}`);
			}
			if (!dispatchCore) return fail("Follow-up dispatch is unavailable in this process.");
			const task = `Follow-up to run #${thread.id}:\n${params.message}`, duplicate = duplicatePhaseConflict(runtime.threads.values(), task, thread.cwd);
			if (duplicate) return fail(duplicate);
			const context = params.context ?? "auto", sourceFile = context !== "summary" && thread.sessionDir && thread.sessionId ? findSessionFile(thread.sessionDir, thread.sessionId) : undefined;
			if (context === "session" && !sourceFile) return fail(`Run #${thread.id} has no available session to continue; use context: "auto" or "summary" for a bounded summary without the earlier history.`);
			let fallbackReason = context === "auto" && !sourceFile ? "Retained session is unavailable." : undefined, copyDir: string | undefined;
			try {
				const config = await loadConfig(runtime.configPath);
				if (sourceFile) {
					ensureSafeSubagentsRoot(runtime.configPath);
					copyDir = await createOwnedTempDir(join(getProjectRoot(runtime.configPath, thread.cwd), "sessions"), SESSION_DIR_PREFIX);
					try { await copyFile(sourceFile, join(copyDir, basename(sourceFile))); } catch (error) {
						if (context !== "auto" || !isMissingPathError(error)) throw error;
						await rm(copyDir, { recursive: true, force: true }); copyDir = undefined; fallbackReason = "Retained session became unavailable before it could be copied.";
					}
				}
				dispatchCore.setEnvironment({ ctx, config, agents: loadBuiltinAgents() });
				if (signal?.aborted) throw new Error("Follow-up cancelled before dispatch.");
				if (runtime.threads.get(thread.id) !== thread || thread.retired || thread.lifecycleOperation || thread.state !== "completed") throw new Error("The source run changed while the follow-up was prepared.");
				const selectedContext = copyDir ? "session" : "summary", wait = params.wait ?? (ctx.hasUI === false);
				const result = await dispatchCore.startBackground(thread.agentName, task, thread.cwd, thread.isolation, { deliveryRoute: wait ? "await" : "background", ...(copyDir ? { resumeSession: { sessionId: thread.sessionId!, sessionDir: copyDir } } : { stdinText: buildSummaryFollowUp(thread, params.message) }) });
				if (result.runId === undefined) throw new Error(result.errorMessage || "Follow-up dispatch failed.");
				copyDir = undefined;
				const receipt = `Follow-up #${result.runId} from #${thread.id} with ${selectedContext === "session" ? "its retained session" : "a summary only"}${fallbackReason ? ` (${fallbackReason})` : ""}`;
				const details = { id: result.runId, sourceId: thread.id, context: selectedContext, ...(fallbackReason ? { fallbackReason } : {}) };
				if (!wait) return toolReply(`${receipt} ${runtime.threads.get(result.runId)?.waitingFor ? `queued after ${runtime.threads.get(result.runId)!.waitingFor}` : "started"}.\n${formatDispatchSlots(dispatchCapacity(runtime.threads.values()).available)} ${BACKGROUND_RECEIPT_TAIL}`, details);
				const awaited = await awaitRunResultsAndFinalize(runtime, [result.runId], signal, thread.cwd, ctx, { mode: ctx.hasUI === false ? "all" : "first", onProgress: onUpdate ? (text) => onUpdate({ content: [{ type: "text", text }], details }) : undefined });
				const settled = runtime.settledRuns.get(result.runId);
				return toolReply(`${receipt}\n\n${awaited.text}`, details, Boolean(signal?.aborted) || (!awaited.backgroundIds.includes(result.runId) && (!settled || isFailedResult(settled))));
			} catch (error) {
				if (copyDir) await rm(copyDir, { recursive: true, force: true }).catch(() => undefined);
				return fail(`Could not continue #${thread.id}: ${errorMessage(error)}`);
			}
		},
		renderCall: (args, theme, { expanded }) => {
			const h = renderTitle(theme, "subagent_message ", `#${args.id ?? "?"}`), m = typeof args.message === "string" ? args.message : "";
			return expanded ? new Text(m ? h + "\n" + formatExpandedBrief(m) : h, 0, 0) : new TruncatedText(h + " " + theme.fg("dim", formatTaskSummary(m, 80, false)));
		},
		renderResult: (result, options, theme) => renderResultText(result, Boolean(options.expanded), "subagent_message ", theme),
	});
}
