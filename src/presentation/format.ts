/** Result helpers shared by the subagent tool and completion delivery; `formatCompletionBlock` also saves the result file. */

import { readFileSync } from "node:fs";
import { DEFAULT_MAX_RESULT_LINES, errorMessage } from "../configuration/config.ts";
import type { AgentConfig } from "../delegation/agents.ts";
import { emptyUsage } from "../execution/run-control.ts";
import {
	getResultError, getResultOutput, isFailedResult, isModelLevelFailure, writeResultArtifact,
	type SingleResult, type UsageStats,
} from "../execution/spawn.ts";
import { cleanDisplayText, formatTaskSummary, formatUsageCompact, formatWorktreeStatus, runLabel, shrinkRunLabel } from "./monitor.ts";

const COMPLETION_LABEL_MAX = 24;
export const RESULT_LINE_CHARS = 100;

interface CompletionFormatOptions {
	resultRoot?: string;
	onArtifact?: (path: string) => void;
	keepResultFile?: (path: string) => boolean;
	fallbackMaxLines?: number;
	label?: string;
	cwd?: string;
}

export function queuedResult(agent: AgentConfig, task: string, thinking?: string): SingleResult {
	return { agent: agent.name, task, exitCode: -1, messages: [], stderr: "", usage: emptyUsage(), model: agent.model, ...(thinking ? { thinking } : {}) };
}

export function failedStartResult(agentName: string, task: string, message: string): SingleResult {
	return { agent: agentName, task, exitCode: 1, messages: [], stderr: message, usage: emptyUsage(), errorMessage: message, dispatchFailed: true };
}

export function dispatchFailedResult(agent: AgentConfig, task: string, error: unknown, thinking?: string): SingleResult {
	const message = errorMessage(error);
	return { ...queuedResult(agent, task, thinking), exitCode: 1, stderr: message, stopReason: "error", errorMessage: message, dispatchFailed: true };
}

export function formatUsage(usage: UsageStats): string {
	return [usage.turns ? `${usage.turns} turn${usage.turns > 1 ? "s" : ""}` : undefined, formatUsageCompact(usage)].filter(Boolean).join(" ");
}

/** Stop/end notice for kept worktrees: failed integrations by run id, else applied changes whose cleanup failed. */
export function formatRetainedWorktreeNote(failedIds: readonly string[], recoveryPaths: readonly string[]): string | undefined {
	const kept = recoveryPaths.length ? ` (${recoveryPaths.join(", ")})` : "";
	if (failedIds.length) return `Worktree integration failed for ${failedIds.join(", ")}; recovery artifacts kept${kept}.`;
	return recoveryPaths.length ? `Worktree changes were applied, but cleanup failed; temporary files kept${kept}.` : undefined;
}

export function formatExpandedBrief(task: string): string {
	return cleanDisplayText(task).replace(/\r\n?/gu, "\n").split("\n").map((l) => l && "    " + l).join("\n");
}

function reusableArtifact(result: SingleResult, output: string): string | undefined {
	if (!result.resultFile) return undefined;
	try { return readFileSync(result.resultFile, "utf8") === output ? result.resultFile : undefined; }
	catch { return undefined; }
}

function truncateHead(output: string, maxLines: number): string {
	const limit = Math.max(0, maxLines);
	return limit ? output.split("\n").slice(0, limit).join("\n").slice(0, limit * RESULT_LINE_CHARS) : "";
}

export function formatCompletionBlock(result: SingleResult, options: CompletionFormatOptions = {}): string {
	const failed = isFailedResult(result);
	const failedTools = result.failedTools ?? [];
	const output = getResultOutput(result);
	const artifactText = failed && failedTools.length > 0
		? [output, "", `⚠ ${failedTools.length} failed tool call${failedTools.length === 1 ? "" : "s"}:`, ...failedTools.map((t) => `- ${t.toolName}: ${t.error.trim() || "(no output)"}`)].join("\n")
		: output;

	let artifact = reusableArtifact(result, artifactText);
	let saveFailure: string | undefined;
	if (!artifact) {
		if (!options.resultRoot) saveFailure = "result root unavailable";
		else try {
			artifact = writeResultArtifact(artifactText, result.agent, options.resultRoot, { keep: options.keepResultFile });
			result.resultFile = artifact;
		} catch (error) { saveFailure = errorMessage(error); }
	}
	if (artifact) options.onArtifact?.(artifact);
	else delete result.resultFile;

	const identity = result.runId !== undefined ? `#${result.runId} ${result.agent}` : result.agent;
	const label = shrinkRunLabel(options.label?.trim() || runLabel(result.task, { cwd: options.cwd ?? result.projectCwd }), COMPLETION_LABEL_MAX);
	const worktreePart = result.isolation === "worktree" ? formatWorktreeStatus(result.integrationStatus, result.integrationApplied) : undefined;
	const failurePart = failed
		? formatTaskSummary(getResultError(result) ?? "unknown error", 240, false)
			+ (isModelLevelFailure(result) ? " (model failure — check partial work in main; do not re-run the same brief)" : "")
		: undefined;
	const lines = [[
		`${failed ? "✗" : "✓"} ${identity}`, label || undefined, worktreePart,
		failurePart && `failed: ${failurePart}`, artifact && `result: ${artifact}`,
	].filter(Boolean).join(" · ")];
	if (result.isolationNote) lines.push(`Isolation: ${result.isolationNote}`);
	if (result.integrationWorktreePath) lines.push(`Retained worktree: ${result.integrationWorktreePath}`);
	if (result.integrationPatchPath) lines.push(`Retained patch: ${result.integrationPatchPath}`);
	if (result.integrationError) lines.push(`Integration error: ${result.integrationError}`);
	if (!artifact) {
		const head = truncateHead(artifactText, options.fallbackMaxLines ?? DEFAULT_MAX_RESULT_LINES);
		if (head) lines.push("", head);
		lines.push("", `⚠ Result could not be saved (${saveFailure ?? "unknown error"})${head.length < artifactText.length ? "; truncated above" : ""}.`);
	}
	return lines.join("\n");
}
