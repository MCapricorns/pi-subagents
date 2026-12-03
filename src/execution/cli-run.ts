/** Run a child using Pi RPC, with a session retained after settlement. */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { BUILTIN_READ_ONLY_TOOL_NAMES, SUBAGENT_TOOL_NAMES, type AgentConfig } from "../delegation/agents.ts";
import type { ThinkingLevel } from "../configuration/config.ts";
import { isFlatSessionsContainer } from "../isolation/managed-paths.ts";
import { acquireDirectoryOccupancyLock, type DirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { RESEARCHER_GIT_TOOL_NAME } from "./git-read.ts";
import { terminateProcessTree } from "./process-tree.ts";
import { asPlainTextPrompt, emptyUsage, type RunControl, type AttemptControl, type RunResult, type SteeringReceipt, type SubagentLiveEvent } from "./run-control.ts";

const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH";
const PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN";
/** Every tool of an MCP server shares this prefix, whatever its exposure. */
const MCP_TOOL_PREFIX = "mcp__";
const SUBAGENT_KILL_GRACE_MS = 5_000;
/** Brief grace after child exit to drain buffered stdio before breaking inherited pipes. */
const EXIT_CLOSE_GRACE_MS = 500;
const CLI_STARTUP_TIMEOUT_MS = 60_000;
const MAX_REFERENCED_FILES = 20;
const MAX_FAILED_TOOLS = 50;
const MAX_STDOUT_LINE_CHARS = 16 * 1024 * 1024;
export const CHILD_STDERR_MAX_CHARS = 32_000;
const HIDDEN_CONSOLE_PATH = fileURLToPath(new URL("./hidden-console.cjs", import.meta.url));
const RESEARCHER_GIT_EXTENSION_PATH = fileURLToPath(new URL("./researcher-git-extension.ts", import.meta.url));

/** Preload before Node starts Pi; descendants inherit the same console policy. */
function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = { ...env, [DEPTH_ENV_VAR]: String(currentSubagentDepth(env) + 1) };
	// Match Pi 1.7's OSC 7577 policy: never pass the terminal resume token to children.
	delete childEnv[PROGRAM_RESUME_TOKEN_ENV];
	if (process.platform === "win32") {
		for (const key of Object.keys(childEnv)) {
			if (key.toUpperCase() === PROGRAM_RESUME_TOKEN_ENV) delete childEnv[key];
		}
		const preload = `--require ${JSON.stringify(HIDDEN_CONSOLE_PATH.replaceAll("\\", "/"))}`;
		childEnv.NODE_OPTIONS = [env.NODE_OPTIONS, preload].filter(Boolean).join(" ");
	}
	return childEnv;
}

/** Append child stderr while keeping only the newest bounded tail. */
export function appendBoundedStderr(current: string, chunk: string, maxChars = CHILD_STDERR_MAX_CHARS): string {
	const next = current + chunk;
	return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

export function currentSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[DEPTH_ENV_VAR];
	const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Match Pi's `<timestamp>Z_<id>.jsonl` session-file convention. */
export function findSessionFile(sessionDir: string, sessionId: string): string | undefined {
	try {
		const file = readdirSync(sessionDir, { withFileTypes: true })
			.find((entry) => entry.isFile() && entry.name.endsWith(`_${sessionId}.jsonl`));
		return file ? join(sessionDir, file.name) : undefined;
	} catch {
		return undefined;
	}
}

export function sessionExists(sessionDir: string, sessionId: string): boolean {
	return findSessionFile(sessionDir, sessionId) !== undefined;
}

/** Resolve the exact filesystem path representing a session: the specific `.jsonl`
 * file when stored inside the fixed flat `<project>/sessions/` folder, or the
 * dedicated per-run directory for follow-up copies and legacy layouts. */
export function resolveSessionArtifactPath(sessionDir: string | undefined, sessionId?: string): string | undefined {
	if (!sessionDir) return undefined;
	if (!isFlatSessionsContainer(sessionDir)) return sessionDir;
	return sessionId ? findSessionFile(sessionDir, sessionId) : undefined;
}

/** Remove only this session's artifact without ever deleting the shared fixed
 * `<project>/sessions/` directory. */
export function removeSessionArtifact(sessionDir: string | undefined, sessionId?: string): void {
	if (!sessionDir) return;
	if (!isFlatSessionsContainer(sessionDir)) {
		rmSync(sessionDir, { recursive: true, force: true });
		return;
	}
	if (!sessionId) return;
	const file = findSessionFile(sessionDir, sessionId);
	if (file) rmSync(file, { force: true });
}

/** Pi restores cwd from the session header, even when its process starts in a
 * new worktree. Update only this run's private copy, keeping its id and every
 * transcript entry intact; the source run's history remains unchanged. */
async function prepareSessionCwd(file: string, sessionId: string, cwd: string): Promise<void> {
	const transcript = await readFile(file, "utf8");
	const newline = transcript.indexOf("\n");
	const header = JSON.parse(newline < 0 ? transcript : transcript.slice(0, newline));
	if (header?.type !== "session" || header.id !== sessionId) {
		throw new Error(`Invalid retained session header: ${file}`);
	}
	const currentCwd = resolve(cwd);
	if (header.cwd === currentCwd) return;
	await writeFile(file, JSON.stringify({ ...header, cwd: currentCwd }) + (newline < 0 ? "\n" : transcript.slice(newline)), "utf8");
}

/** Resolve how to invoke the same pi build as the current process. */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript !== undefined && (
		currentScript.startsWith("/$bunfs/root/") ||
		/(?:^|[\\/])(?:~BUN|%7EBUN)(?:[\\/]|$)/iu.test(currentScript)
	);
	const execName = basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	// Standalone compiled Pi binaries (Bun single-file or Node SEA) invoke
	// process.execPath directly instead of forwarding process.argv[1].
	if (!isGenericRuntime && (!currentScript || isBunVirtualScript || resolve(currentScript) === resolve(process.execPath))) {
		return { command: process.execPath, args };
	}
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	if (!isGenericRuntime) return { command: process.execPath, args };
	return { command: "pi", args };
}

function extractToolErrorText(content: unknown): string {
	const parts = Array.isArray(content) ? content : [];
	const text = parts
		.filter(
			(part): part is { type: "text"; text: string } =>
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n");
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-3)
		.map((line) => (line.length > 200 ? `${line.slice(0, 200)}…` : line))
		.join("\n");
}

/** Keep compact path evidence for summary follow-ups without retaining tool payloads. */
function recordReferencedFiles(files: Set<string>, value: unknown, depth = 0): void {
	if (depth > 3 || files.size >= MAX_REFERENCED_FILES || !value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (/^(path|paths|file|files|file_path|filePath|target|pattern)$/u.test(key)) {
			for (const candidate of Array.isArray(child) ? child : [child]) {
				if (typeof candidate === "string" && candidate.length <= 200 && /[\\/.]/u.test(candidate)) files.add(candidate);
				if (files.size >= MAX_REFERENCED_FILES) return;
			}
		} else {
			recordReferencedFiles(files, child, depth + 1);
			if (files.size >= MAX_REFERENCED_FILES) return;
		}
	}
}

/** Hand the agent body to the child as a flat PID-tagged file inside the fixed
 * project `tmp/` folder rather than creating a new directory per run.
 * `--append-system-prompt` takes either, but Windows caps argv at 32767 chars.
 * The file is deleted when the attempt ends, and dead-PID leftovers are swept
 * on the next startup. */
async function writePromptToTempFile(
	filePath: string,
	prompt: string,
): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
	await writeFile(filePath, prompt, "utf8");
}


interface ChildLaunchOptions {
	agent: Pick<AgentConfig, "model" | "tools">;
	thinkingLevel: ThinkingLevel;
	sessionDir?: string;
	sessionId?: string;
	/** The session directory already holds the session being resumed. */
	resumeExistingSession?: boolean;
	/** Appended system prompt file, when the role carries one. */
	promptPath?: string;
	/** Extra extensions to load in the child (such as researcher's read-only Git tool). */
	extraExtensions?: readonly string[];
	/** Extra child-owned tool names to allow through --exclude-tools (e.g. swarm_post, swarm_board). */
	extraToolNames?: readonly string[];
	/** Activate researcher's approved indirect tools after they register. */
	toolActivationPath?: string;
}

/** Command line for one child attempt.
 *
 * The allowlist includes active tools and allowed callable indirect tools. Pi
 * keeps their exposure, so naming a codemode/deferred tool does not declare it.
 * Exclude all MCP names when the parent supplied none to keep the boundary. */
export function buildChildLaunchArgs(options: ChildLaunchOptions): string[] {
	const { agent, thinkingLevel } = options;
	const extraToolSet = new Set(options.extraToolNames ?? []);
	const excludedTools: string[] = SUBAGENT_TOOL_NAMES.filter((name) => !extraToolSet.has(name));
	const args: string[] = ["--mode", "rpc"];
	if (options.sessionDir && options.sessionId) {
		args.push("--session-dir", options.sessionDir);
		args.push(options.resumeExistingSession ? "--session" : "--session-id", options.sessionId);
	} else {
		args.push("--no-session");
	}
	if (agent.model) args.push("--model", agent.model);
	args.push("--thinking", thinkingLevel);
	if (agent.tools) {
		if (agent.tools.length > 0) {
			args.push("--tools", agent.tools.join(","));
			if (!agent.tools.some((tool) => tool.startsWith(MCP_TOOL_PREFIX))) excludedTools.push(`${MCP_TOOL_PREFIX}*`);
		} else {
			args.push("--no-tools");
		}
	}
	args.push("--exclude-tools", excludedTools.join(","));
	// Compiled Pi runtimes may ignore NODE_OPTIONS; install before tools run too.
	if (process.platform === "win32") args.push("--extension", HIDDEN_CONSOLE_PATH);
	for (const extensionPath of options.extraExtensions ?? []) args.push("--extension", extensionPath);
	if (options.toolActivationPath) args.push("--extension", options.toolActivationPath);
	if (options.promptPath) args.push("--append-system-prompt", options.promptPath);
	return args;
}


interface RunCliAttemptOptions {
	defaultCwd: string;
	agent: AgentConfig;
	agentName: string;
	task: string;
	cwd?: string;
	thinkingLevel: ThinkingLevel;
	idleTimeoutMs: number;
	sessionDir?: string;
	sessionId?: string;
	scratchRoot: string;
	prompt: string;
	signal?: AbortSignal;
	onLive?: (event: SubagentLiveEvent) => void;
	env?: NodeJS.ProcessEnv;
	control?: RunControl;
	startupTimeoutMs?: number;
	extraExtensions?: readonly string[];
	extraToolNames?: readonly string[];
}

export async function runCliAgentAttempt(options: RunCliAttemptOptions): Promise<RunResult> {
	const { agent, agentName, task, control, signal, onLive } = options;
	const result: RunResult = {
		agent: agentName, task, exitCode: 0, messages: [], stderr: "", usage: emptyUsage(),
		model: agent.model, thinking: options.thinkingLevel,
		sessionId: options.sessionId, sessionDir: options.sessionDir,
	};
	const abortedResult = (): RunResult => ({
		...result,
		exitCode: 1,
		stopReason: "aborted",
		errorMessage: control?.getStopMessage() ?? "Subagent was aborted",
	});
	const attemptToken = randomUUID().replaceAll("-", "").slice(0, 12);
	let promptFilePath: string | undefined;
	let toolActivationPath: string | undefined;
	let scratchLock: DirectoryOccupancyLock | undefined;
	const setupTasks: Array<Promise<unknown>> = [];
	try {
		if (signal?.aborted || control?.isStopRequested()) {
			return abortedResult();
		}
		const extraToolNames = options.extraToolNames ? [...new Set(options.extraToolNames)] : [];
		const activateResearcherTools = agent.name === "researcher" && !!agent.tools?.length;
		let launchTools = agent.tools;
		if (launchTools) {
			const combined = [...launchTools];
			if (activateResearcherTools && !combined.includes(RESEARCHER_GIT_TOOL_NAME)) {
				combined.push(RESEARCHER_GIT_TOOL_NAME);
			}
			for (const extraTool of extraToolNames) {
				if (!combined.includes(extraTool)) combined.push(extraTool);
			}
			if (combined.length !== launchTools.length) launchTools = combined;
		}
		const launchAgent = launchTools === agent.tools ? agent : { ...agent, tools: launchTools };
		if (agent.systemPrompt.trim() || activateResearcherTools) {
			scratchLock = acquireDirectoryOccupancyLock(options.scratchRoot, `.active-${process.pid}-attempt-${attemptToken}.lock`);
			const safeName = agent.name.replace(/[^\w.-]+/g, "_");
			promptFilePath = join(options.scratchRoot, `prompt-${process.pid}-${attemptToken}-${safeName}.md`);
			setupTasks.push(writePromptToTempFile(promptFilePath, agent.systemPrompt));
		}
		if (activateResearcherTools) {
			const nextActivationPath = join(options.scratchRoot, `activate-${process.pid}-${attemptToken}.mjs`);
			toolActivationPath = nextActivationPath;
			setupTasks.push(
				mkdir(options.scratchRoot, { recursive: true, mode: 0o700 }).then(() => writeFile(nextActivationPath, `
export default function (pi) {
 const approved = new Set(${JSON.stringify(launchTools)});
 const builtins = new Set(${JSON.stringify(BUILTIN_READ_ONLY_TOOL_NAMES)});
 const trustedExtra = new Set(${JSON.stringify(extraToolNames)});
 const activate = () => {
  const active = new Set(pi.getActiveTools());
  const registered = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
  const next = [];
  for (const name of approved) {
   const tool = registered.get(name);
   if (!tool || tool.reachesTools || tool.annotations?.destructiveHint) continue;
   if (trustedExtra.has(name)) { next.push(name); continue; }
   const readOnly = tool.annotations?.readOnlyHint ?? (builtins.has(name) && tool.sourceInfo?.source === "builtin");
   if (readOnly && (active.has(name) || tool.exposure === "codemode" || tool.exposure === "deferred")) next.push(name);
  }
  if (next.length !== active.size || next.some(name => !active.has(name))) pi.setActiveTools(next);
  // Only MCP tools register lazily; do not spin 10s waiting for non-MCP tools absent in this child.
  return [...approved].every(name => !name.startsWith("mcp__") || registered.has(name));
 };
 pi.on("before_agent_start", async () => {
  // Match Pi's bounded first-prompt wait for direct MCP tools. These tools
  // retain indirect exposure, so Pi itself would not wait for them.
  const deadline = Date.now() + 10_000;
  while (!activate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
 });
 // Run before Pi snapshots the next turn's tools. Registration may finish
 // while the previous model request or its tool calls are in flight.
 pi.on("turn_end", () => { activate(); });
}
`, "utf8")),
			);
		}
		// Pi matches session headers against process.cwd(). Both must use the same
		// physical directory, including macOS /var aliases and Windows junctions.
		const [executionCwd] = await Promise.all([
			realpath(options.cwd ?? options.defaultCwd),
			...setupTasks,
		]);
		const sessionFile = options.sessionDir && options.sessionId
			? findSessionFile(options.sessionDir, options.sessionId) : undefined;
		if (sessionFile) await prepareSessionCwd(sessionFile, options.sessionId!, executionCwd);
		const combinedExtensions = [
			...(activateResearcherTools ? [RESEARCHER_GIT_EXTENSION_PATH] : []),
			...(options.extraExtensions ?? []),
		];
		const args = buildChildLaunchArgs({
			agent: launchAgent, thinkingLevel: options.thinkingLevel,
			sessionDir: options.sessionDir, sessionId: options.sessionId,
			resumeExistingSession: sessionFile !== undefined,
			extraExtensions: combinedExtensions.length > 0 ? combinedExtensions : undefined,
			extraToolNames: extraToolNames.length > 0 ? extraToolNames : undefined,
			promptPath: promptFilePath, toolActivationPath,
		});
		const invocation = getPiInvocation(args);
		const processGroup = process.platform !== "win32";
		// A stop can land during the file preparation above, before any attempt
		// is attached; it must not still launch a child that is killed at once.
		if (signal?.aborted || control?.isStopRequested()) {
			return abortedResult();
		}
		const proc = spawn(invocation.command, invocation.args, {
			cwd: executionCwd, shell: false, stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			env: childEnvironment(options.env),
			detached: processGroup,
		});
		const token = control?.beginAttempt();
		let closed = false;
		let settled = false;
		let stopping = false;
		let idleTimedOut = false;
		let postSettlementKill = false;
		let lastActivityAt = Date.now();
		let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
		let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
		let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
		let idleTimer: ReturnType<typeof setInterval> | undefined;
		let startupTimer: ReturnType<typeof setTimeout> | undefined;
		let nextRequestId = 0;
		let lastAnswer: Message | undefined;
		const referencedFiles = new Set<string>();
		const pendingSteers = new Map<string, { resolve: (receipt: SteeringReceipt) => void; reject: (error: Error) => void }>();
		let resolveClosed!: () => void;
		const processClosed = new Promise<void>((resolve) => { resolveClosed = resolve; });
		const emit = (event: SubagentLiveEvent): void => {
			try { onLive?.(event); } catch { /* Observers do not own the child lifecycle. */ }
		};
		const clearTimers = (): void => {
			if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
			if (idleTimer) { clearInterval(idleTimer); idleTimer = undefined; }
			if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = undefined; }
			if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = undefined; }
			if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = undefined; }
		};
		const terminate = (): void => {
			if (closed || forceKillTimer) return;
			terminateProcessTree(proc, false, processGroup);
			forceKillTimer = setTimeout(() => {
				if (closed) return;
				terminateProcessTree(proc, true, processGroup);
				if (proc.exitCode != null || proc.signalCode != null) {
					proc.stdout?.destroy();
					proc.stderr?.destroy();
					finishClose(proc.exitCode, proc.signalCode);
				}
			}, SUBAGENT_KILL_GRACE_MS);
			forceKillTimer.unref?.();
		};
		const attempt: AttemptControl = {
			steer(message) {
				if (closed || settled || stopping || !proc.stdin || proc.stdin.destroyed) return Promise.reject(new Error("Subagent has stopped accepting messages."));
				const id = `steer-${++nextRequestId}`;
				return new Promise<SteeringReceipt>((resolve, reject) => {
					const timer = setTimeout(() => {
						if (pendingSteers.delete(id)) reject(new Error("No acknowledgement; message delivery is unconfirmed."));
					}, 10_000);
					timer.unref?.();
					pendingSteers.set(id, { resolve: (receipt) => { clearTimeout(timer); resolve(receipt); }, reject: (error) => { clearTimeout(timer); reject(error); } });
					proc.stdin.write(JSON.stringify({ id, type: "steer", message: asPlainTextPrompt(message) }) + "\n", (error) => {
						if (error) {
							const pending = pendingSteers.get(id);
							if (pending) { pendingSteers.delete(id); pending.reject(error); }
						}
					});
				});
			},
			async stop(reason = "Subagent was aborted") {
				if (!closed && !stopping) {
					stopping = true;
					if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
					if (idleTimer) { clearInterval(idleTimer); idleTimer = undefined; }
					result.exitCode = 1;
					result.stopReason = "aborted";
					result.errorMessage = reason;
					if (token !== undefined) control?.updateAttemptPhase(token, "interrupting");
					emit({ kind: "status", status: "interrupting" });
					terminate();
				}
				await processClosed;
			},
		};
		if (token !== undefined) control?.attach(token, attempt);
		if (proc.pid !== undefined) control?.noteChildPid(proc.pid);
		control?.markStarting();
		const addUsage = (usage: Partial<Usage> | undefined, updateContext: boolean): boolean => {
			if (!usage) return false;
			result.usage.input += usage.input ?? 0;
			result.usage.output += usage.output ?? 0;
			result.usage.cacheRead += usage.cacheRead ?? 0;
			result.usage.cacheWrite += usage.cacheWrite ?? 0;
			result.usage.cost += usage.cost?.total ?? 0;
			if (updateContext && typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
				result.usage.contextTokens = usage.totalTokens;
			}
			return true;
		};
		const processLine = (line: string): void => {
			let record: any;
			try { record = JSON.parse(line); } catch { return; }
			if (record?.type === "extension_ui_request") {
				if (["select", "confirm", "input", "editor"].includes(record.method) && typeof record.id === "string") {
					result.stderr = appendBoundedStderr(result.stderr, `Cancelled child extension ${record.method} dialog: subagents cannot answer interactive requests; approval was not granted.\n`);
					if (!closed && !proc.stdin?.destroyed && !proc.stdin?.writableEnded) {
						proc.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true }) + "\n");
					}
				}
				return;
			}
			if (record?.type === "response") {
				if (record.id === "initial-prompt" && (!record.success || record.data?.disposition === "handled") && !stopping && !closed && !settled) {
					result.dispatchFailed = true;
					result.errorMessage = record.error || "Subagent prompt was handled without starting a run.";
					terminate();
				}
				const pending = pendingSteers.get(record.id);
				if (pending) {
					pendingSteers.delete(record.id);
					if (record.success) {
						const disposition = record.data?.disposition;
						if (disposition !== "queued" && disposition !== "handled") {
							pending.reject(new Error("Invalid steering acknowledgement: missing or unsupported disposition."));
						} else pending.resolve({
							requestId: record.id, acknowledgedAt: Date.now(),
							disposition,
						});
					}
					else pending.reject(new Error(record.error || "Steering was rejected."));
				}
				return;
			}
			const event = record as JsonAgentSessionEvent;
			if (!event || typeof event !== "object") return;
			if (event.type === "agent_start" || event.type === "turn_start") {
				result.activityObserved = true;
				if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
				if (!stopping) {
					if (token !== undefined) control?.updateAttemptPhase(token, "running");
					emit({ kind: "status", status: "running" });
				}
			} else if (event.type === "message_update") {
				const type = event.assistantMessageEvent?.type;
				if (type === "thinking_delta" || type === "text_delta") emit({ kind: type === "thinking_delta" ? "thinking" : "text" });
			} else if (event.type === "tool_execution_start") {
				result.activityObserved = true;
				recordReferencedFiles(referencedFiles, event.args);
				emit({ kind: "tool_start", toolName: event.toolName, args: event.args });
			} else if (event.type === "tool_execution_end") {
				emit({ kind: "tool_end", toolName: event.toolName, isError: event.isError });
				if (event.isError && (result.failedTools?.length ?? 0) < MAX_FAILED_TOOLS) {
					(result.failedTools ??= []).push({ toolName: event.toolName, error: extractToolErrorText(event.result?.content) });
				}
			} else if (event.type === "message_end" && event.message) {
				result.activityObserved = true;
				const message = event.message;
				if (message.role === "assistant") {
					const content = message.content?.filter((part) => part.type === "text") ?? [];
					const latest: Message = { ...message, content };
					if (content.some((part) => part.text.trim())) lastAnswer = latest;
					result.messages = lastAnswer && lastAnswer !== latest ? [lastAnswer, latest] : [latest];
					result.usage.turns++;
					addUsage(message.usage, true);
					if (message.provider && message.model) result.model = message.provider + "/" + message.model;
					if (!stopping && !idleTimedOut && !result.dispatchFailed) {
						result.stopReason = message.stopReason;
						result.errorMessage = message.errorMessage;
					}
					emit({ kind: "usage", usage: { ...result.usage }, model: result.model });
				} else if (message.role === "toolResult" && addUsage(message.usage, false)) {
					emit({ kind: "usage", usage: { ...result.usage }, model: result.model });
				}
			} else if (event.type === "compaction_end") {
				if (addUsage(event.result?.usage, false)) {
					emit({ kind: "usage", usage: { ...result.usage }, model: result.model });
				}
			} else if (event.type === "agent_settled") {
				settled = true;
				if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
				if (idleTimer) { clearInterval(idleTimer); idleTimer = undefined; }
				if (event.aborted && !stopping) {
					result.stopReason = "aborted";
					result.errorMessage ??= "Subagent was aborted";
				}
				// RPC remains alive until stdin closes. A steer racing settlement is
				// unconfirmed, so reject it rather than claim it was delivered.
				for (const pending of pendingSteers.values()) pending.reject(new Error("Subagent settled before acknowledging the message."));
				pendingSteers.clear();
				proc.stdin.end();
				// Pi disposes its runtime (extensions, MCP servers) after stdin EOF.
				// Ending a slow disposal is our own shutdown, not a child failure.
				if (!closed) {
					shutdownTimer ??= setTimeout(() => {
						postSettlementKill = true;
						terminate();
					}, SUBAGENT_KILL_GRACE_MS);
					shutdownTimer.unref?.();
				}
			}
		};
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		let stdoutBuffer = "";
		let stdoutLineOverflow = false;
		const onAbort = (): void => { void attempt.stop("Subagent was aborted"); };
		const finishClose = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
			if (closed) return;
			closed = true;
			clearTimers();
			for (const pending of pendingSteers.values()) pending.reject(new Error("Subagent exited before acknowledging the message."));
			pendingSteers.clear();
			signal?.removeEventListener("abort", onAbort);
			if (!stdoutLineOverflow) {
				stdoutBuffer += stdoutDecoder.end();
				if (stdoutBuffer.trim()) processLine(stdoutBuffer);
			}
			stdoutBuffer = "";
			result.stderr = appendBoundedStderr(result.stderr, stderrDecoder.end());
			// A settlement event does not excuse an abnormal process exit, unless
			// the exit is our own kill of a slow post-settlement shutdown.
			if (!stopping && settled && postSettlementKill) {
				result.stderr = appendBoundedStderr(result.stderr, "Subagent process was terminated after settlement because shutdown exceeded the grace period; its answer is complete.\n");
			} else if (!stopping && (!settled || code !== 0)) {
				const detail = exitSignal ? "signal=" + exitSignal : "code=" + code;
				const error = "Subagent JSON process exited " + (settled ? "after settlement" : "before settling") + " (" + detail + ").";
				result.errorMessage = [result.errorMessage, error, result.stderr.trim()].filter(Boolean).join("\n");
				result.stopReason = "error";
				if (!idleTimedOut) result.dispatchFailed = true;
			}
			if (!stopping && result.stopReason === "length") result.errorMessage = "Subagent answer was truncated at the model output limit.";
			if (!stopping && settled && result.stopReason !== "aborted" && result.messages.length === 0) {
				result.stopReason = "error";
				result.errorMessage ??= "Subagent settled without an assistant answer.";
				result.dispatchFailed = true;
			}
			if (referencedFiles.size > 0) result.referencedFiles = [...referencedFiles];
			result.exitCode = result.dispatchFailed || result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length" ? 1 : 0;
			resolveClosed();
		};
		proc.once("error", (error) => {
			result.dispatchFailed = true;
			result.errorMessage ??= "Failed to start the sub-agent process: " + error.message;
		});
		// A detached descendant that inherited stdout/stderr can keep pipes open
		// indefinitely after the child exits. Drain briefly, then close the pipes.
		proc.once("exit", (code, exitSignal) => {
			if (closed || exitDrainTimer) return;
			exitDrainTimer = setTimeout(() => {
				if (closed) return;
				proc.stdout?.destroy();
				proc.stderr?.destroy();
				finishClose(code, exitSignal);
			}, EXIT_CLOSE_GRACE_MS);
			exitDrainTimer.unref?.();
		});
		proc.once("close", finishClose);
		// EMFILE/ENFILE may return a child without stdio. Register lifecycle
		// handlers first so its queued error and close still settle this attempt.
		proc.stdout?.on("data", (chunk: Buffer) => {
			lastActivityAt = Date.now();
			try {
				const text = stdoutDecoder.write(chunk);
				let start = 0;
				for (let lf = text.indexOf("\n"); lf !== -1; lf = text.indexOf("\n", start)) {
					if (!stdoutLineOverflow) processLine(stdoutBuffer + text.slice(start, lf));
					stdoutBuffer = "";
					stdoutLineOverflow = false;
					start = lf + 1;
				}
				const remainder = text.slice(start);
				if (!stdoutLineOverflow) {
					if (stdoutBuffer.length + remainder.length > MAX_STDOUT_LINE_CHARS) {
						stdoutBuffer = "";
						stdoutLineOverflow = true;
						result.stderr = appendBoundedStderr(result.stderr, "Dropped oversized subagent stdout line exceeding 16 MiB.\n");
					} else {
						stdoutBuffer += remainder;
					}
				}
			} catch {
				stdoutBuffer = "";
				stdoutLineOverflow = true;
			}
		});
		proc.stderr?.on("data", (chunk: Buffer) => { result.stderr = appendBoundedStderr(result.stderr, stderrDecoder.write(chunk)); });
		proc.stdin?.on("error", (error) => {
			if (stopping || closed || settled) return;
			result.dispatchFailed = true;
			result.errorMessage ??= "Subagent stdin failed: " + error.message;
			terminate();
		});
		startupTimer = setTimeout(() => {
			if (stopping || closed || settled) return;
			result.dispatchFailed = true;
			result.errorMessage = "Subagent startup timeout before agent activity.";
			terminate();
		}, options.startupTimeoutMs ?? CLI_STARTUP_TIMEOUT_MS);
		if (options.idleTimeoutMs > 0) {
			idleTimer = setInterval(() => {
				if (settled || stopping || closed || forceKillTimer || Date.now() - lastActivityAt < options.idleTimeoutMs) return;
				idleTimedOut = true;
				result.errorMessage = "Subagent idle timeout: no activity for " + Math.ceil(options.idleTimeoutMs / 1000) + " seconds.";
				result.stopReason = "error";
				terminate();
			}, Math.max(1, Math.min(10_000, Math.floor(options.idleTimeoutMs / 3))));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (signal?.aborted || control?.isStopRequested()) await attempt.stop(control?.getStopMessage());
			else proc.stdin?.write(JSON.stringify({ id: "initial-prompt", type: "prompt", message: asPlainTextPrompt(options.prompt) }) + "\n");
			await processClosed;
			return result;
		} finally {
			if (token !== undefined) control?.detach(token);
		}
	} finally {
		if (setupTasks.length > 0) await Promise.allSettled(setupTasks);
		await Promise.all([
			promptFilePath ? rm(promptFilePath, { force: true }).catch(() => undefined) : undefined,
			toolActivationPath ? rm(toolActivationPath, { force: true }).catch(() => undefined) : undefined,
		]);
		scratchLock?.release();
	}
}
