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
import { errorMessage, type ThinkingLevel } from "../configuration/config.ts";
import { BUILTIN_READ_ONLY_TOOL_NAMES, SUBAGENT_TOOL_NAMES, type AgentConfig } from "../delegation/agents.ts";
import { isFlatSessionsContainer } from "../isolation/managed-paths.ts";
import { replaceManifestFile } from "../isolation/manifest-mutation.ts";
import { acquireDirectoryOccupancyLock, type DirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { RESEARCHER_GIT_TOOL_NAME } from "./git-read.ts";
import { terminateProcessTree } from "./process-tree.ts";
import { asPlainTextPrompt, emptyUsage, type AttemptControl, type RunControl, type RunResult, type SteeringReceipt, type SubagentLiveEvent } from "./run-control.ts";

const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH", PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN", MCP_TOOL_PREFIX = "mcp__";
const SUBAGENT_KILL_GRACE_MS = 5_000, EXIT_CLOSE_GRACE_MS = 500, CLI_STARTUP_TIMEOUT_MS = 60_000;
const MAX_REFERENCED_FILES = 20, MAX_FAILED_TOOLS = 50, MAX_STDOUT_LINE_CHARS = 16 * 1024 * 1024;
export const CHILD_STDERR_MAX_CHARS = 32_000;
const HIDDEN_CONSOLE_PATH = fileURLToPath(new URL("./hidden-console.cjs", import.meta.url));
const RESEARCHER_GIT_EXTENSION_PATH = fileURLToPath(new URL("./researcher-git-extension.ts", import.meta.url));
const INTERACTIVE_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const unref = <T extends { unref?: () => unknown }>(timer: T): T => { timer.unref?.(); return timer; };
/** Preload before Node starts Pi on Windows; never pass the terminal resume token to children. */
function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = { ...env, [DEPTH_ENV_VAR]: String(currentSubagentDepth(env) + 1) };
	delete childEnv[PROGRAM_RESUME_TOKEN_ENV];
	if (process.platform === "win32") {
		for (const key of Object.keys(childEnv)) if (key.toUpperCase() === PROGRAM_RESUME_TOKEN_ENV) delete childEnv[key];
		childEnv.NODE_OPTIONS = [env.NODE_OPTIONS, `--require ${JSON.stringify(HIDDEN_CONSOLE_PATH.replaceAll("\\", "/"))}`].filter(Boolean).join(" ");
	}
	return childEnv;
}
export const appendBoundedStderr = (cur: string, chunk: string, max = CHILD_STDERR_MAX_CHARS): string => { const next = cur + chunk; return next.length <= max ? next : next.slice(next.length - max); };
export const currentSubagentDepth = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number.parseInt(env[DEPTH_ENV_VAR] ?? "0", 10); return Number.isFinite(n) && n > 0 ? n : 0; };
export function findSessionFile(sessionDir: string, sessionId: string): string | undefined {
	try {
		const file = readdirSync(sessionDir, { withFileTypes: true }).find((e) => e.isFile() && e.name.endsWith(`_${sessionId}.jsonl`));
		return file ? join(sessionDir, file.name) : undefined;
	} catch { return undefined; }
}
export const sessionExists = (sessionDir: string, sessionId: string): boolean => findSessionFile(sessionDir, sessionId) !== undefined;
export const resolveSessionArtifactPath = (sessionDir: string | undefined, sessionId?: string): string | undefined =>
	!sessionDir ? undefined : isFlatSessionsContainer(sessionDir) ? (sessionId ? findSessionFile(sessionDir, sessionId) : undefined) : sessionDir;
/** Remove only this session's artifact without ever deleting the shared `<project>/sessions/` directory. */
export function removeSessionArtifact(sessionDir: string | undefined, sessionId?: string): void {
	const target = resolveSessionArtifactPath(sessionDir, sessionId);
	if (target) rmSync(target, isFlatSessionsContainer(sessionDir!) ? { force: true } : { recursive: true, force: true });
}
/** Point a retained transcript at the current cwd via temp file + atomic rename, since it is the only copy. */
async function prepareSessionCwd(file: string, sessionId: string, cwd: string): Promise<void> {
	const transcript = await readFile(file, "utf8"), newline = transcript.indexOf("\n");
	const header = JSON.parse(newline < 0 ? transcript : transcript.slice(0, newline));
	if (header?.type !== "session" || header.id !== sessionId) throw new Error(`Invalid retained session header: ${file}`);
	const currentCwd = resolve(cwd);
	if (header.cwd === currentCwd) return;
	const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try { await writeFile(tmp, JSON.stringify({ ...header, cwd: currentCwd }) + (newline < 0 ? "\n" : transcript.slice(newline)), "utf8"); await replaceManifestFile(tmp, file); }
	finally { await rm(tmp, { force: true }).catch(() => undefined); }
}
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isBunVirtual = script !== undefined && (script.startsWith("/$bunfs/root/") || /(?:^|[\\/])(?:~BUN|%7EBUN)(?:[\\/]|$)/iu.test(script));
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(basename(process.execPath).toLowerCase());
	if (!isGenericRuntime && (!script || isBunVirtual || resolve(script) === resolve(process.execPath))) return { command: process.execPath, args };
	if (script && !isBunVirtual && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	return !isGenericRuntime ? { command: process.execPath, args } : { command: "pi", args };
}
const extractToolErrorText = (content: unknown): string => (Array.isArray(content) ? content : [])
	.filter((p): p is { type: "text"; text: string } => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
	.map((p) => p.text).join("\n").split("\n").map((l) => l.trim()).filter(Boolean).slice(-3)
	.map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l)).join("\n");
function recordReferencedFiles(files: Set<string>, value: unknown, depth = 0): void {
	if (depth > 3 || files.size >= MAX_REFERENCED_FILES || !value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (/^(path|paths|file|files|file_path|filePath|target|pattern)$/u.test(key)) {
			for (const c of Array.isArray(child) ? child : [child]) if (typeof c === "string" && c.length <= 200 && /[\\/.]/u.test(c) && files.size < MAX_REFERENCED_FILES) files.add(c);
		} else recordReferencedFiles(files, child, depth + 1);
		if (files.size >= MAX_REFERENCED_FILES) return;
	}
}
const buildResearcherActivationScript = (launchTools: readonly string[] | undefined, extraToolNames: readonly string[]): string => [
	"export default function (pi) {",
	` const approved = new Set(${JSON.stringify(launchTools)}), builtins = new Set(${JSON.stringify(BUILTIN_READ_ONLY_TOOL_NAMES)}), trusted = new Set(${JSON.stringify(extraToolNames)});`,
	" const activate = () => { const active = new Set(pi.getActiveTools()), reg = new Map(pi.getAllTools().map(t => [t.name, t])), next = []; for (const n of approved) { const t = reg.get(n); if (!t || t.reachesTools || t.annotations?.destructiveHint) continue; if (trusted.has(n)) { next.push(n); continue; } const ro = t.annotations?.readOnlyHint ?? (builtins.has(n) && t.sourceInfo?.source === 'builtin'); if (ro && (active.has(n) || t.exposure === 'codemode' || t.exposure === 'deferred')) next.push(n); } if (next.length !== active.size || next.some(n => !active.has(n))) pi.setActiveTools(next); return [...approved].every(n => !n.startsWith('mcp__') || reg.has(n)); };",
	" pi.on('before_agent_start', async () => { for (const end = Date.now() + 10_000; !activate() && Date.now() < end; ) await new Promise(r => setTimeout(r, 25)); });",
	" pi.on('turn_end', () => { activate(); });\n}\n",
].join("\n");
interface ChildLaunchOptions {
	agent: Pick<AgentConfig, "model" | "tools">; thinkingLevel: ThinkingLevel;
	sessionDir?: string; sessionId?: string; resumeExistingSession?: boolean; promptPath?: string;
	extraExtensions?: readonly string[]; extraToolNames?: readonly string[]; toolActivationPath?: string;
}
/** Command line for one child attempt; excludes nested subagent tools and unrequested MCP tools. */
export function buildChildLaunchArgs(options: ChildLaunchOptions): string[] {
	const { agent, thinkingLevel } = options, extraToolSet = new Set(options.extraToolNames ?? []);
	const excludedTools: string[] = SUBAGENT_TOOL_NAMES.filter((name) => !extraToolSet.has(name));
	const args: string[] = [
		"--mode", "rpc",
		...(options.sessionDir && options.sessionId ? ["--session-dir", options.sessionDir, options.resumeExistingSession ? "--session" : "--session-id", options.sessionId] : ["--no-session"]),
		...(agent.model ? ["--model", agent.model] : []), "--thinking", thinkingLevel,
	];
	if (agent.tools?.length) {
		args.push("--tools", agent.tools.join(","));
		if (!agent.tools.some((t) => t.startsWith(MCP_TOOL_PREFIX))) excludedTools.push(`${MCP_TOOL_PREFIX}*`);
	} else if (agent.tools) args.push("--no-tools");
	args.push("--exclude-tools", excludedTools.join(","));
	const exts = [...(process.platform === "win32" ? [HIDDEN_CONSOLE_PATH] : []), ...(options.extraExtensions ?? []), ...(options.toolActivationPath ? [options.toolActivationPath] : [])];
	for (const ext of exts) args.push("--extension", ext);
	if (options.promptPath) args.push("--append-system-prompt", options.promptPath);
	return args;
}
interface RunCliAttemptOptions {
	defaultCwd: string; agent: AgentConfig; agentName: string; task: string; cwd?: string;
	thinkingLevel: ThinkingLevel; idleTimeoutMs: number; sessionDir?: string; sessionId?: string;
	scratchRoot: string; prompt: string; signal?: AbortSignal; onLive?: (event: SubagentLiveEvent) => void;
	env?: NodeJS.ProcessEnv; control?: RunControl; startupTimeoutMs?: number;
	extraExtensions?: readonly string[]; extraToolNames?: readonly string[];
}
export async function runCliAgentAttempt(options: RunCliAttemptOptions): Promise<RunResult> {
	const { agent, agentName, task, control, signal, onLive } = options;
	const result: RunResult = {
		agent: agentName, task, exitCode: 0, messages: [], stderr: "", usage: emptyUsage(),
		model: agent.model, thinking: options.thinkingLevel, sessionId: options.sessionId, sessionDir: options.sessionDir,
	};
	const abortedResult = (): RunResult => ({ ...result, exitCode: 1, stopReason: "aborted", errorMessage: control?.getStopMessage() ?? "Subagent was aborted" });
	const attemptToken = randomUUID().replaceAll("-", "").slice(0, 12), scratchFiles: string[] = [], setupTasks: Array<Promise<unknown>> = [];
	let scratchLock: DirectoryOccupancyLock | undefined;
	const addScratch = (name: string, content: string): string => {
		const p = join(options.scratchRoot, name);
		scratchFiles.push(p);
		setupTasks.push(mkdir(dirname(p), { recursive: true, mode: 0o700 }).then(() => writeFile(p, content, "utf8")));
		return p;
	};
	try {
		if (signal?.aborted || control?.isStopRequested()) return abortedResult();
		const extraToolNames = options.extraToolNames ? [...new Set(options.extraToolNames)] : [];
		const activateResearcher = agent.name === "researcher" && !!agent.tools?.length;
		const launchTools = agent.tools ? [...new Set([...agent.tools, ...(activateResearcher ? [RESEARCHER_GIT_TOOL_NAME] : []), ...extraToolNames])] : undefined;
		let promptPath: string | undefined, toolActivationPath: string | undefined;
		if (agent.systemPrompt.trim() || activateResearcher) {
			scratchLock = acquireDirectoryOccupancyLock(options.scratchRoot, `.active-${process.pid}-attempt-${attemptToken}.lock`);
			promptPath = addScratch(`prompt-${process.pid}-${attemptToken}-${agent.name.replace(/[^\w.-]+/g, "_")}.md`, agent.systemPrompt);
		}
		if (activateResearcher) toolActivationPath = addScratch(`activate-${process.pid}-${attemptToken}.mjs`, buildResearcherActivationScript(launchTools, extraToolNames));
		const [executionCwd] = await Promise.all([realpath(options.cwd ?? options.defaultCwd), ...setupTasks]);
		const sessionFile = options.sessionDir && options.sessionId ? findSessionFile(options.sessionDir, options.sessionId) : undefined;
		if (sessionFile) await prepareSessionCwd(sessionFile, options.sessionId!, executionCwd);
		const combinedExtensions = [...(activateResearcher ? [RESEARCHER_GIT_EXTENSION_PATH] : []), ...(options.extraExtensions ?? [])];
		const args = buildChildLaunchArgs({
			agent: launchTools ? { ...agent, tools: launchTools } : agent, thinkingLevel: options.thinkingLevel,
			sessionDir: options.sessionDir, sessionId: options.sessionId, resumeExistingSession: sessionFile !== undefined,
			extraExtensions: combinedExtensions.length > 0 ? combinedExtensions : undefined,
			extraToolNames: extraToolNames.length > 0 ? extraToolNames : undefined, promptPath, toolActivationPath,
		});
		if (signal?.aborted || control?.isStopRequested()) return abortedResult();
		const invocation = getPiInvocation(args), processGroup = process.platform !== "win32";
		const proc = spawn(invocation.command, invocation.args, {
			cwd: executionCwd, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnvironment(options.env), detached: processGroup,
		});
		const token = control?.beginAttempt(), referencedFiles = new Set<string>();
		const pendingSteers = new Map<string, { resolve: (r: SteeringReceipt) => void; reject: (e: Error) => void }>();
		const timers: Partial<Record<"forceKill" | "shutdown" | "exitDrain" | "startup" | "idle", ReturnType<typeof setTimeout>>> = {};
		const clearTimers = (...keys: Array<keyof typeof timers>): void => { for (const k of keys) { clearTimeout(timers[k]); timers[k] = undefined; } };
		let closed = false, settled = false, stopping = false, stoppedAfterSettlement = false, postSettlementKill = false;
		let lastActivityAt = Date.now(), nextRequestId = 0, lastAnswer: Message | undefined, resolveClosed!: () => void;
		const processClosed = new Promise<void>((r) => { resolveClosed = r; });
		const emit = (event: SubagentLiveEvent): void => { try { onLive?.(event); } catch { /* observer error */ } };
		const setPhase = (status: "running" | "interrupting"): void => { if (token !== undefined) control?.updateAttemptPhase(token, status); emit({ kind: "status", status }); };
		const appendStderr = (chunk: string): void => { result.stderr = appendBoundedStderr(result.stderr, chunk); };
		const rejectSteers = (msg: string): void => { for (const p of pendingSteers.values()) p.reject(new Error(msg)); pendingSteers.clear(); };
		const destroyAndClose = (code: number | null, exitSignal: NodeJS.Signals | null): void => { proc.stdout?.destroy(); proc.stderr?.destroy(); finishClose(code, exitSignal); };
		const terminate = (): void => {
			if (closed || timers.forceKill) return;
			terminateProcessTree(proc, false, processGroup);
			timers.forceKill = unref(setTimeout(() => {
				if (closed) return;
				terminateProcessTree(proc, true, processGroup);
				if (proc.exitCode != null || proc.signalCode != null) destroyAndClose(proc.exitCode, proc.signalCode);
			}, SUBAGENT_KILL_GRACE_MS));
		};
		const failDispatch = (message: string, preserveExisting = false): void => {
			if (stopping || closed || settled) return;
			result.dispatchFailed = true; result.errorMessage = preserveExisting ? (result.errorMessage ?? message) : message; terminate();
		};
		const attempt: AttemptControl = {
			steer(message) {
				if (closed || settled || stopping || !proc.stdin || proc.stdin.destroyed) return Promise.reject(new Error("Subagent has stopped accepting messages."));
				const id = `steer-${++nextRequestId}`;
				return new Promise<SteeringReceipt>((res, rej) => {
					const t = unref(setTimeout(() => { if (pendingSteers.delete(id)) rej(new Error("No acknowledgement; message delivery is unconfirmed.")); }, 10_000));
					pendingSteers.set(id, { resolve: (r) => { clearTimeout(t); res(r); }, reject: (e) => { clearTimeout(t); rej(e); } });
					proc.stdin.write(JSON.stringify({ id, type: "steer", message: asPlainTextPrompt(message) }) + "\n", (err) => {
						if (err) { const p = pendingSteers.get(id); if (p) { pendingSteers.delete(id); p.reject(err); } }
					});
				});
			},
			async stop(reason = "Subagent was aborted") {
				// After settlement the answer is final: end the lingering process without rewriting the result.
				if (!closed && settled && !stopping) { stoppedAfterSettlement = true; clearTimers("shutdown"); terminate(); }
				else if (!closed && !stopping) {
					stopping = true; clearTimers("startup", "idle"); result.exitCode = 1; result.stopReason = "aborted"; result.errorMessage = reason;
					setPhase("interrupting"); terminate();
				}
				await processClosed;
			},
		};
		if (token !== undefined) control?.attach(token, attempt);
		control?.markStarting();

		const recordUsage = (usage: Partial<Usage> | undefined, updateContext: boolean, alwaysEmit = false): void => {
			if (usage) {
				result.usage.input += usage.input ?? 0; result.usage.output += usage.output ?? 0;
				result.usage.cacheRead += usage.cacheRead ?? 0; result.usage.cacheWrite += usage.cacheWrite ?? 0; result.usage.cost += usage.cost?.total ?? 0;
				if (updateContext && typeof usage.totalTokens === "number" && usage.totalTokens > 0) result.usage.contextTokens = usage.totalTokens;
			}
			if (usage || alwaysEmit) emit({ kind: "usage", usage: { ...result.usage }, model: result.model });
		};
		/** Parse one stdout record; a malformed record is skipped without losing the rest of the stream. */
		const processLine = (line: string): void => {
			let record: any;
			try { record = JSON.parse(line); } catch { return; }
			if (!record || typeof record !== "object") return;
			try { handleRecord(record); }
			catch (error) { appendStderr(`Ignored malformed subagent ${String(record.type)} record: ${errorMessage(error)}\n`); }
		};
		const handleRecord = (record: any): void => {
			if (record.type === "extension_ui_request") {
				if (INTERACTIVE_UI_METHODS.has(record.method) && typeof record.id === "string") {
					appendStderr(`Cancelled child extension ${record.method} dialog: subagents cannot answer interactive requests; approval was not granted.\n`);
					if (!closed && !proc.stdin?.destroyed && !proc.stdin?.writableEnded) proc.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true }) + "\n");
				}
				return;
			}
			if (record.type === "response") {
				if (record.id === "initial-prompt" && (!record.success || record.data?.disposition === "handled")) failDispatch(record.error || "Subagent prompt was handled without starting a run.");
				const p = pendingSteers.get(record.id);
				if (p) {
					pendingSteers.delete(record.id);
					if (!record.success) p.reject(new Error(record.error || "Steering was rejected."));
					else if (record.data?.disposition !== "queued" && record.data?.disposition !== "handled") p.reject(new Error("Invalid steering acknowledgement: missing or unsupported disposition."));
					else p.resolve({ requestId: record.id, acknowledgedAt: Date.now(), disposition: record.data.disposition });
				}
				return;
			}
			const event = record as JsonAgentSessionEvent;
			if (event.type === "agent_start" || event.type === "turn_start") {
				result.activityObserved = true; clearTimers("startup");
				if (!stopping) setPhase("running");
			} else if (event.type === "message_update") {
				const t = event.assistantMessageEvent?.type;
				if (t === "thinking_delta" || t === "text_delta") emit({ kind: t === "thinking_delta" ? "thinking" : "text" });
			} else if (event.type === "tool_execution_start") {
				result.activityObserved = true; recordReferencedFiles(referencedFiles, event.args); emit({ kind: "tool_start", toolName: event.toolName, args: event.args });
			} else if (event.type === "tool_execution_end") {
				emit({ kind: "tool_end", toolName: event.toolName, isError: event.isError });
				if (event.isError && (result.failedTools?.length ?? 0) < MAX_FAILED_TOOLS) (result.failedTools ??= []).push({ toolName: event.toolName, error: extractToolErrorText(event.result?.content) });
			} else if (event.type === "message_end" && event.message) {
				result.activityObserved = true;
				const msg = event.message;
				if (msg.role === "assistant") {
					const content = msg.content?.filter((p) => p.type === "text") ?? [], latest: Message = { ...msg, content };
					if (content.some((p) => p.text.trim())) lastAnswer = latest;
					result.messages = lastAnswer && lastAnswer !== latest ? [lastAnswer, latest] : [latest];
					result.usage.turns++;
					if (msg.provider && msg.model) result.model = msg.provider + "/" + msg.model;
					if (!stopping && !result.idleTimedOut && !result.dispatchFailed) { result.stopReason = msg.stopReason; result.errorMessage = msg.errorMessage; }
					recordUsage(msg.usage, true, true);
				} else if (msg.role === "toolResult") recordUsage(msg.usage, false);
			} else if (event.type === "compaction_end") recordUsage(event.result?.usage, false);
			else if (event.type === "agent_settled") {
				settled = true; clearTimers("startup", "idle");
				if (event.aborted && !stopping) { result.stopReason = "aborted"; result.errorMessage ??= "Subagent was aborted"; }
				rejectSteers("Subagent settled before acknowledging the message."); proc.stdin.end();
				if (!closed) timers.shutdown ??= unref(setTimeout(() => { postSettlementKill = true; terminate(); }, SUBAGENT_KILL_GRACE_MS));
			}
		};
		const stdoutDecoder = new StringDecoder("utf8"), stderrDecoder = new StringDecoder("utf8");
		let stdoutBuffer = "", stdoutLineOverflow = false;
		const onAbort = (): void => { void attempt.stop("Subagent was aborted"); };
		const finishClose = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
			if (closed) return;
			closed = true; clearTimers("startup", "idle", "forceKill", "shutdown", "exitDrain");
			rejectSteers("Subagent exited before acknowledging the message."); signal?.removeEventListener("abort", onAbort);
			if (!stdoutLineOverflow) { stdoutBuffer += stdoutDecoder.end(); if (stdoutBuffer.trim()) processLine(stdoutBuffer); }
			stdoutBuffer = ""; appendStderr(stderrDecoder.end());
			if (!stopping && settled && (postSettlementKill || stoppedAfterSettlement)) {
				if (postSettlementKill) appendStderr("Subagent process was terminated after settlement because shutdown exceeded the grace period; its answer is complete.\n");
			} else if (!stopping && (!settled || code !== 0)) {
				const err = `Subagent JSON process exited ${settled ? "after settlement" : "before settling"} (${exitSignal ? "signal=" + exitSignal : "code=" + code}).`;
				result.errorMessage = [result.errorMessage, err, result.stderr.trim()].filter(Boolean).join("\n");
				result.stopReason = "error"; if (!result.idleTimedOut) result.dispatchFailed = true;
			}
			if (!stopping && result.stopReason === "length") result.errorMessage = "Subagent answer was truncated at the model output limit.";
			if (!stopping && settled && result.stopReason !== "aborted" && result.messages.length === 0) {
				result.stopReason = "error"; result.errorMessage ??= "Subagent settled without an assistant answer."; result.dispatchFailed = true;
			}
			if (referencedFiles.size > 0) result.referencedFiles = [...referencedFiles];
			result.exitCode = result.dispatchFailed || result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length" ? 1 : 0;
			resolveClosed();
		};
		proc.once("error", (err) => { result.dispatchFailed = true; result.errorMessage ??= "Failed to start the sub-agent process: " + err.message; });
		proc.once("exit", (code, exitSignal) => { if (!closed && !timers.exitDrain) timers.exitDrain = unref(setTimeout(() => { if (!closed) destroyAndClose(code, exitSignal); }, EXIT_CLOSE_GRACE_MS)); });
		proc.once("close", finishClose);
		proc.stdout?.on("data", (chunk: Buffer) => {
			lastActivityAt = Date.now();
			try {
				const text = stdoutDecoder.write(chunk);
				let start = 0;
				for (let lf; (lf = text.indexOf("\n", start)) !== -1; start = lf + 1) {
					if (!stdoutLineOverflow) processLine(stdoutBuffer + text.slice(start, lf));
					stdoutBuffer = ""; stdoutLineOverflow = false;
				}
				const rem = text.slice(start);
				if (!stdoutLineOverflow && stdoutBuffer.length + rem.length > MAX_STDOUT_LINE_CHARS) { stdoutBuffer = ""; stdoutLineOverflow = true; appendStderr("Dropped oversized subagent stdout line exceeding 16 MiB.\n"); }
				else if (!stdoutLineOverflow) stdoutBuffer += rem;
			} catch { stdoutBuffer = ""; stdoutLineOverflow = true; }
		});
		proc.stderr?.on("data", (chunk: Buffer) => appendStderr(stderrDecoder.write(chunk)));
		proc.stdin?.on("error", (err) => failDispatch("Subagent stdin failed: " + err.message, true));
		timers.startup = setTimeout(() => failDispatch("Subagent startup timeout before agent activity."), options.startupTimeoutMs ?? CLI_STARTUP_TIMEOUT_MS);
		if (options.idleTimeoutMs > 0) {
			timers.idle = setInterval(() => {
				if (settled || stopping || closed || timers.forceKill || Date.now() - lastActivityAt < options.idleTimeoutMs) return;
				result.idleTimedOut = true; result.errorMessage = "Subagent idle timeout: no activity for " + Math.ceil(options.idleTimeoutMs / 1000) + " seconds.";
				result.stopReason = "error"; terminate();
			}, Math.max(1, Math.min(10_000, Math.floor(options.idleTimeoutMs / 3))));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (signal?.aborted || control?.isStopRequested()) await attempt.stop(control?.getStopMessage());
			else proc.stdin?.write(JSON.stringify({ id: "initial-prompt", type: "prompt", message: asPlainTextPrompt(options.prompt) }) + "\n");
			await processClosed; return result;
		} finally { if (token !== undefined) control?.detach(token); }
	} finally {
		if (setupTasks.length > 0) await Promise.allSettled(setupTasks);
		await Promise.all(scratchFiles.map((p) => rm(p, { force: true }).catch(() => undefined)));
		scratchLock?.release();
	}
}
