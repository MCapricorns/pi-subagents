/**
 * Pure formatting/result helpers shared by the subagent tool and completion
 * delivery: usage rendering, completion blocks, and synthetic result constructors.
 */

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { DEFAULT_MAX_RESULT_LINES, errorMessage } from "../configuration/config.ts";
import type { AgentConfig } from "../delegation/agents.ts";
import {
	formatTaskSummary,
	formatUsageCompact,
	formatWorktreeStatus,
	runLabel,
	shrinkRunLabel,
} from "./monitor.ts";
import { emptyUsage } from "../execution/run-control.ts";
import {
	getResultError,
	getResultOutput,
	isFailedResult,
	isModelLevelFailure,
	writeResultArtifact,
	type SingleResult,
	type UsageStats,
} from "../execution/spawn.ts";

export function queuedResult(agent: AgentConfig, task: string, thinking?: string): SingleResult {
	return {
		agent: agent.name,
		task,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: agent.model,
		...(thinking ? { thinking } : {}),
	};
}

export function failedStartResult(agentName: string, task: string, errorMessage: string): SingleResult {
	return {
		agent: agentName,
		task,
		exitCode: 1,
		messages: [],
		stderr: errorMessage,
		usage: emptyUsage(),
		errorMessage,
		dispatchFailed: true,
	};
}

/** Failed result for a background task that crashed with an exception (spawn
 * infra, delivery API, ...) instead of returning a normal result. */
export function dispatchFailedResult(agent: AgentConfig, task: string, error: unknown, thinking?: string): SingleResult {
	const message = errorMessage(error);
	return {
		...queuedResult(agent, task, thinking),
		exitCode: 1,
		stderr: message,
		stopReason: "error",
		errorMessage: message,
		dispatchFailed: true,
	};
}

export function formatUsage(usage: UsageStats): string {
	const turns = usage.turns ? `${usage.turns} turn${usage.turns > 1 ? "s" : ""}` : undefined;
	return [turns, formatUsageCompact(usage)].filter(Boolean).join(" ");
}

/** Preserve the brief's paragraphs and indentation when a Pi tool card expands. */
export function formatExpandedBrief(task: string): string {
	return stripVTControlCharacters(task).replace(/\r\n?/gu, "\n").split("\n")
		.map((line) => line && "    " + line).join("\n");
}

interface CompletionFormatOptions {
	/** Project-scoped directory where the full result file is written: <projectRoot>/results. */
	resultRoot?: string;
	/** Called whenever a result artifact is created or reused. */
	onArtifact?: (path: string) => void;
	/** Prevent pruning result artifacts still held by the active session. */
	keepResultFile?: (path: string) => boolean;
	/** Line cap used only when saving the result file fails. */
	fallbackMaxLines?: number;
	/** Display label already resolved for the run (a Swarm "@member" or a
	 * disambiguated task label); derived from the task when omitted. */
	label?: string;
	/** Directory the task's paths are relative to. */
	cwd?: string;
}

/** Display width of the task-derived label folded into the completion heading:
 * tight enough to stay a hint rather than a second copy of the task. */
const COMPLETION_LABEL_MAX = 24;

/** Characters of one full line in the inline fallback budget of a completion block. */
export const RESULT_LINE_CHARS = 100;

/** The result's existing artifact when it already holds exactly this output.
 * Results derived from a delivered one (a crash or stop wrapper) carry its path
 * but different text, so they get their own file. */
function reusableArtifact(result: SingleResult, output: string): string | undefined {
	if (!result.resultFile) return undefined;
	try {
		return readFileSync(result.resultFile, "utf8") === output ? result.resultFile : undefined;
	} catch {
		return undefined;
	}
}

/** Bounded head of an output for inline fallback when no artifact file is
 * available: at most `maxLines` lines and `maxLines * RESULT_LINE_CHARS` chars. */
function truncateHead(output: string, maxLines: number): string {
	const lineLimit = Math.max(0, maxLines);
	if (lineLimit === 0) return "";
	const charLimit = lineLimit * RESULT_LINE_CHARS;
	let head = output.split("\n").slice(0, lineLimit).join("\n");
	if (head.length > charLimit) head = head.slice(0, charLimit);
	return head;
}

export function formatCompletionBlock(
	result: SingleResult,
	options: CompletionFormatOptions = {},
): string {
	const failed = isFailedResult(result);
	const failedTools = result.failedTools ?? [];
	const output = getResultOutput(result);
	const artifactText = failed && failedTools.length > 0
		? [
			output,
			"",
			`⚠ ${failedTools.length} failed tool call${failedTools.length === 1 ? "" : "s"}:`,
			...failedTools.map((tool) => `- ${tool.toolName}: ${tool.error.trim() || "(no output)"}`),
		].join("\n")
		: output;

	let artifact = reusableArtifact(result, artifactText);
	let saveFailure: string | undefined;
	if (!artifact) {
		if (!options.resultRoot) {
			saveFailure = "result root unavailable";
		} else {
			try {
				artifact = writeResultArtifact(artifactText, result.agent, options.resultRoot, {
					keep: options.keepResultFile,
				});
				result.resultFile = artifact;
			} catch (error) {
				saveFailure = errorMessage(error);
			}
		}
	}
	if (artifact) {
		options.onArtifact?.(artifact);
	} else {
		delete result.resultFile;
	}

	const icon = failed ? "✗" : "✓";
	const identity = result.runId !== undefined ? `#${result.runId} ${result.agent}` : result.agent;
	const label = shrinkRunLabel(options.label?.trim() || runLabel(result.task, { cwd: options.cwd ?? result.projectCwd }), COMPLETION_LABEL_MAX);
	const worktreePart = result.isolation === "worktree"
		? formatWorktreeStatus(result.integrationStatus, result.integrationApplied)
		: undefined;
	const failurePart = failed
		? formatTaskSummary(getResultError(result) ?? "unknown error", 240, false)
			+ (isModelLevelFailure(result) ? " (model failure — check partial work in main; do not re-run the same brief)" : "")
		: undefined;
	const summary = [
		`${icon} ${identity}`,
		label || undefined,
		worktreePart,
		failurePart ? `failed: ${failurePart}` : undefined,
		artifact ? `result: ${artifact}` : undefined,
	].filter(Boolean).join(" · ");

	const lines = [summary];
	if (result.isolationNote) lines.push(`Isolation: ${result.isolationNote}`);
	if (result.integrationWorktreePath) lines.push(`Retained worktree: ${result.integrationWorktreePath}`);
	if (result.integrationPatchPath) lines.push(`Retained patch: ${result.integrationPatchPath}`);
	if (result.integrationError) lines.push(`Integration error: ${result.integrationError}`);

	if (!artifact) {
		const fallbackMaxLines = options.fallbackMaxLines ?? DEFAULT_MAX_RESULT_LINES;
		const head = truncateHead(artifactText, fallbackMaxLines);
		if (head) lines.push("", head);
		const truncated = head.length < artifactText.length;
		lines.push(
			"",
			`⚠ Result could not be saved (${saveFailure ?? "unknown error"})${truncated ? "; truncated above" : ""}.`,
		);
	}
	return lines.join("\n");
}
