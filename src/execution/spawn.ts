/** Sub-agent result handling, storage roots, and native Pi CLI launch orchestration. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { DEFAULT_THINKING_LEVEL, errorMessage as formatErrorMessage, type ThinkingLevel } from "../configuration/config.ts";
import type { AgentConfig } from "../delegation/agents.ts";
import { acquireDirectoryOccupancyLock, listProjectDirs, probeTrustedStorageRoot, readPlainDirEntries } from "../isolation/temp-hygiene.ts";
import { currentSubagentDepth, findSessionFile, removeSessionArtifact, resolveSessionArtifactPath, runCliAgentAttempt, sessionExists } from "./cli-run.ts";
import { emptyUsage, RunControl, type RunResult, type SubagentLiveEvent, type UsageStats } from "./run-control.ts";

export { currentSubagentDepth, findSessionFile, removeSessionArtifact, resolveSessionArtifactPath, RunControl, sessionExists };
export type { SubagentLiveEvent, UsageStats };

const RESULT_ARTIFACT_MAX_AGE_MS = 24 * 60 * 60 * 1_000, RESULT_ARTIFACT_MAX_FILES_PER_PROJECT = 100, RESULT_ARTIFACT_MAX_BYTES_PER_PROJECT = 32 * 1024 * 1024;
const RESULT_ARTIFACT_NAME = /^(?:pi-subagent-\d{13,}-[0-9a-f]{12}|\d{13,}-[a-z0-9]{6})-[\w.-]+\.md$/;
const PROJECT_ROOTS_DIR_NAME = "ferris-pi-subagents";
const RESUME_CONTINUATION_RULES =
	"Use the earlier session history as evidence. The current objective below takes precedence over earlier task requests; preserve earlier constraints unless it changes them. Reuse relevant completed work and checks, and re-run relevant checks after any new edits. The workspace may have changed while this thread was inactive: before editing a file, re-read it unless you read it during this continuation. The current cwd is authoritative; do not reuse paths to an earlier temporary worktree. Finish with the result-only handoff your role requires.";

export interface SingleResult extends RunResult {}
export interface SubagentDetails { mode: "single" | "parallel"; results: SingleResult[]; awaited?: boolean; backgroundIds?: number[]; }

/** Resolve deepest existing ancestor through realpath so OS path aliases never split a storage key. */
function canonicalizePath(path: string): string {
	let ancestor = resolve(path);
	const missing: string[] = [];
	for (;;) {
		try { return join(realpathSync.native(ancestor), ...missing); }
		catch {
			const parent = dirname(ancestor);
			if (parent === ancestor) return resolve(path);
			missing.unshift(basename(ancestor));
			ancestor = parent;
		}
	}
}
const shortDigest = (input: string): string => createHash("sha256").update(input).digest("hex").slice(0, 12);

/** Deterministic temp root scoped by POSIX uid and canonical agent dir (literal os.tmpdir() base preserved). */
export function getSubagentsRoot(configPath: string): string {
	const agentDir = canonicalizePath(dirname(configPath));
	const normalized = process.platform === "win32" ? agentDir.toLowerCase() : agentDir;
	const uid = typeof process.getuid === "function" ? `${process.getuid()}-` : "";
	return join(resolve(tmpdir()), `${PROJECT_ROOTS_DIR_NAME}-${uid}${shortDigest(normalized)}`);
}
export const getLegacySubagentsRoot = (configPath: string): string => join(dirname(configPath), PROJECT_ROOTS_DIR_NAME);
export function ensureSafeSubagentsRoot(configPath: string): string {
	const root = getSubagentsRoot(configPath);
	if (!probeTrustedStorageRoot(root)) { mkdirSync(root, { recursive: true, mode: 0o700 }); probeTrustedStorageRoot(root); }
	return root;
}
export function getProjectRoot(configPath: string, cwd?: string): string {
	if (!cwd) return join(getSubagentsRoot(configPath), "default");
	let canonical = canonicalizePath(cwd);
	if (process.platform === "win32") canonical = canonical.toLowerCase();
	const slug = basename(canonical).replace(/[^\w.-]+/g, "_") || "project";
	return join(getSubagentsRoot(configPath), `${slug}-${shortDigest(canonical)}`);
}

interface ResultArtifactRetentionOptions { now?: number; keepProject?: (projectDir: string) => boolean; keep?: (path: string) => boolean; }

/** Prune expired and over-budget Markdown result artifacts (newest kept first; unknown files/symlinks untouched). */
function pruneResultArtifacts(resultsDir: string, options: ResultArtifactRetentionOptions = {}): number {
	const now = options.now ?? Date.now(), entries = readPlainDirEntries(resultsDir);
	if (!entries) return 0;
	const artifacts = entries
		.filter((e) => e.isFile() && !e.isSymbolicLink() && RESULT_ARTIFACT_NAME.test(e.name))
		.flatMap((e) => {
			const path = join(resultsDir, e.name);
			try { const st = statSync(path); return [{ path, mtimeMs: st.mtimeMs, size: st.size }]; }
			catch { return []; }
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let keptCount = 0, keptBytes = 0, freedBytes = 0;
	for (const a of artifacts) {
		const keep = options.keep?.(a.path)
			|| (now - a.mtimeMs <= RESULT_ARTIFACT_MAX_AGE_MS
				&& keptCount < RESULT_ARTIFACT_MAX_FILES_PER_PROJECT
				&& (keptCount === 0 || keptBytes + a.size <= RESULT_ARTIFACT_MAX_BYTES_PER_PROJECT));
		if (keep) { keptCount++; keptBytes += a.size; continue; }
		try { rmSync(a.path, { force: true }); freedBytes += a.size; } catch { /* best-effort */ }
	}
	return freedBytes;
}
export function sweepProjectResultArtifacts(durableRoot: string, options: ResultArtifactRetentionOptions = {}): number {
	let freedBytes = 0;
	for (const projectDir of listProjectDirs(durableRoot)) {
		if (!options.keepProject?.(projectDir)) freedBytes += pruneResultArtifacts(join(projectDir, "results"), options);
	}
	return freedBytes;
}
export function writeResultArtifact(output: string, agentName: string, resultsRoot: string, options?: { keep?: (path: string) => boolean }): string {
	const safeName = agentName.replace(/[^\w.-]+/g, "_") || "agent";
	const filePath = join(resultsRoot, `pi-subagent-${Date.now()}-${randomUUID().replaceAll("-", "").slice(0, 12)}-${safeName}.md`);
	for (let attempt = 0; ; attempt++) {
		mkdirSync(resultsRoot, { recursive: true, mode: 0o700 });
		try { writeFileSync(filePath, output, "utf8"); break; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && attempt === 0) continue; throw error; }
	}
	pruneResultArtifacts(resultsRoot, options);
	return filePath;
}

function lastAssistantMessage(messages: Message[]): Extract<Message, { role: "assistant" }> | undefined {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") return messages[i] as Extract<Message, { role: "assistant" }>;
	return undefined;
}
function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const texts = msg.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []));
		if (texts.length > 0) return texts.join("\n\n");
	}
	return "";
}
export const isFailedResult = (result: SingleResult): boolean =>
	result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";

export function isModelLevelFailure(result: SingleResult): boolean {
	if (!isFailedResult(result) || result.stopReason === "aborted" || result.dispatchFailed || result.integrationStatus === "retained") return false;
	if (result.idleTimedOut) return true;
	const finalAssistant = lastAssistantMessage(result.messages);
	if (finalAssistant) return finalAssistant.stopReason === "error";
	return (result.failedTools?.length ?? 0) === 0 && result.activityObserved === true;
}
export function getResultError(result: SingleResult): string | undefined {
	if (result.exitCode === -1 || !isFailedResult(result)) return undefined;
	return result.errorMessage?.trim()
		|| lastAssistantMessage(result.messages)?.errorMessage?.trim()
		|| result.stderr.trim()
		|| (result.stopReason === "aborted"
			? "Subagent was aborted."
			: `Subagent failed (exit code ${result.exitCode}${result.stopReason ? `, stop reason ${result.stopReason}` : ""}); no failure reason was recorded.`);
}
export function getResultOutput(result: SingleResult): string {
	const error = getResultError(result), output = getFinalOutput(result.messages);
	return error && output ? `${error}\n\n--- Partial output ---\n${output}` : error || output || "(no output)";
}
export const buildResumePrompt = (task: string, reason: string): string =>
	`You are resuming an earlier sub-agent session after ${reason}. ${RESUME_CONTINUATION_RULES}\n\nCurrent objective:\n${task.trim()}\n\nComplete the remaining work for this objective.`;

interface RunSingleOptions {
	defaultCwd: string; agent: AgentConfig; agentName: string; task: string; cwd?: string;
	thinkingLevel?: ThinkingLevel; idleTimeoutMs?: number; sessionDir?: string; sessionId?: string;
	sessionRoot: string; scratchRoot: string; stdinText?: string;
	resolveAgentBeforeLaunch?: (agent: AgentConfig) => AgentConfig;
	signal?: AbortSignal; onLive?: (event: SubagentLiveEvent) => void; env?: NodeJS.ProcessEnv;
	extraExtensions?: readonly string[]; extraToolNames?: readonly string[]; control?: RunControl;
}
const makeFailedResult = (options: RunSingleOptions, overrides: Partial<SingleResult> = {}): SingleResult => ({
	agent: options.agentName, task: options.control?.getObjective() ?? options.task, exitCode: 1,
	messages: [], stderr: "", usage: emptyUsage(), model: options.agent.model, thinking: options.thinkingLevel,
	sessionId: options.sessionId, sessionDir: options.sessionDir, stopReason: "aborted",
	errorMessage: options.control?.getStopMessage() ?? "Subagent was aborted", ...overrides,
});
function applyControlledStop(options: RunSingleOptions, base?: SingleResult): SingleResult | undefined {
	if (!options.control?.isStopRequested()) return undefined;
	const r = base ?? makeFailedResult(options);
	r.task = options.control.getObjective(); r.exitCode = 1; r.stopReason = "aborted"; r.errorMessage = options.control.getStopMessage();
	return r;
}

/** Run one worker generation, retaining its session in `<project>/sessions/` for follow-ups. */
export async function runWorker(options: RunSingleOptions): Promise<SingleResult> {
	const finish = (r: SingleResult): SingleResult => { options.control?.markSettled(); return r; };
	if (options.control?.isStopRequested() || options.signal?.aborted) return finish(applyControlledStop(options) ?? makeFailedResult(options));
	const sessionId = options.sessionId ?? randomUUID(), sessionDir = options.sessionDir ?? options.sessionRoot;
	if (!options.sessionDir) await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	const dropSession = (r: SingleResult): void => {
		try { removeSessionArtifact(sessionDir, sessionId); } catch { /* best-effort */ }
		r.sessionId = undefined; r.sessionDir = undefined;
	};
	const baseOptions: RunSingleOptions = {
		...options, sessionDir, sessionId,
		...(options.sessionDir && options.stdinText === undefined ? { stdinText: buildResumePrompt(options.task, "a follow-up was requested") } : {}),
	};
	const preLaunchStop = applyControlledStop(baseOptions);
	if (preLaunchStop || options.signal?.aborted) {
		const aborted = preLaunchStop ?? makeFailedResult(options);
		if (!options.sessionDir) dropSession(aborted);
		return finish(aborted);
	}
	try {
		if (!options.sessionDir) options.onLive?.({ kind: "session", sessionId, sessionDir });
		options.onLive?.({ kind: "model", model: options.agent.model, thinking: options.thinkingLevel });
	} catch { /* never throw from event handling */ }
	const sessionLock = acquireDirectoryOccupancyLock(sessionDir, `.active-${process.pid}-session-${sessionId.slice(0, 8)}.lock`);
	let result: SingleResult;
	try {
		const objective = options.control?.getObjective() ?? baseOptions.task;
		result = await runCliAgentAttempt({
			defaultCwd: baseOptions.defaultCwd, agent: options.resolveAgentBeforeLaunch?.(options.agent) ?? options.agent,
			agentName: baseOptions.agentName, task: objective, cwd: baseOptions.cwd,
			thinkingLevel: baseOptions.thinkingLevel ?? DEFAULT_THINKING_LEVEL, idleTimeoutMs: baseOptions.idleTimeoutMs ?? 0,
			sessionDir, sessionId, scratchRoot: baseOptions.scratchRoot, prompt: baseOptions.stdinText ?? `Task: ${objective}`,
			signal: baseOptions.signal, onLive: baseOptions.onLive, env: baseOptions.env,
			extraExtensions: baseOptions.extraExtensions, extraToolNames: baseOptions.extraToolNames, control: baseOptions.control,
		});
	} catch (error) {
		const message = formatErrorMessage(error);
		result = makeFailedResult(options, { task: options.task, stderr: message, sessionId: undefined, sessionDir: undefined, stopReason: "error", errorMessage: message, dispatchFailed: true });
	} finally { sessionLock.release(); }
	// A stop that lands after the child already settled with a usable answer keeps that answer.
	if (isFailedResult(result) || result.dispatchFailed) result = applyControlledStop(baseOptions, result) ?? result;
	if (Boolean(options.sessionDir) || sessionExists(sessionDir, sessionId) || (!result.dispatchFailed && result.stopReason !== "aborted")) {
		result.sessionId ??= sessionId; result.sessionDir ??= sessionDir;
	} else dropSession(result);
	result.task = options.control?.getObjective() ?? result.task;
	return finish(result);
}
