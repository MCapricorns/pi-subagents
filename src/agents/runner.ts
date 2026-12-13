/** Bounded background task queue, logical-run control, and native Pi RPC worker execution. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { acquireDirectoryOccupancyLock, errorMessage, findSessionFile, removeSessionArtifact, sessionExists, writeFileAtomically, type DirectoryOccupancyLock } from "../storage/fs.ts";
import { terminateProcessTree } from "../storage/git.ts";
import { DEFAULT_MAX_CONCURRENT_SUBAGENTS, DEFAULT_THINKING_LEVEL, type ThinkingLevel } from "../core/config.ts";
import { emptyUsage, getResultError, isFailedResult, type RunResult, type SingleResult, type UsageStats } from "../core/monitor.ts";
import { CHILD_BRIDGE_PREFIX } from "./child-messaging.ts";
import { BUILTIN_READ_ONLY_TOOL_NAMES, isReadOnlyRole, SUBAGENT_TOOL_NAMES, type AgentConfig, type ToolMetadata } from "./roles.ts";

const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH", PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN", MCP_TOOL_PREFIX = "mcp__";
const SUBAGENT_KILL_GRACE_MS = 5_000, EXIT_CLOSE_GRACE_MS = 500, CLI_STARTUP_TIMEOUT_MS = 60_000, STEER_ACK_TIMEOUT_MS = 10_000;
const MAX_REFERENCED_FILES = 20, MAX_FAILED_TOOLS = 50, MAX_STDOUT_LINE_CHARS = 16 * 1024 * 1024;
export const CHILD_STDERR_MAX_CHARS = 32_000;
const HIDDEN_CONSOLE_PATH = fileURLToPath(new URL("../core/hidden-console.cjs", import.meta.url));
const INTERACTIVE_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const RESUME_CONTINUATION_RULES =
	"Use the earlier session history as evidence. The current objective below takes precedence over earlier task requests; preserve earlier constraints unless it changes them. Reuse relevant completed work and checks, and re-run relevant checks after any new edits. The workspace may have changed while this thread was inactive: before editing a file, re-read it unless you read it during this continuation. The current cwd is authoritative; do not reuse paths to an earlier temporary worktree. Finish with the result-only handoff your role requires.";
const unref = <T extends { unref?: () => unknown }>(t: T): T => { t.unref?.(); return t; };
/** Reason recorded for steers that never reached the child; a run that finished normally yields undefined so the caller supplies its default. */
export const steerDropNote = (r: SingleResult): string | undefined =>
	r.stopReason === "aborted" ? `Run stopped: ${r.errorMessage?.trim() || "Subagent was aborted"}` : isFailedResult(r) ? `Run failed: ${(getResultError(r) ?? "").split("\n")[0]!.trim().slice(0, 200)}` : undefined;

export type SubagentLiveEvent =
	| { kind: "status"; status: "running" | "interrupting" } | { kind: "model"; model?: string; thinking?: ThinkingLevel }
	| { kind: "usage"; usage: UsageStats; model?: string } | { kind: "session"; sessionId: string; sessionDir: string }
	| { kind: "tool_start"; toolName: string; args: unknown } | { kind: "tool_end"; toolName: string; isError: boolean }
	| { kind: "thinking" } | { kind: "text" };
type RunControlPhase = "queued" | "starting" | "running" | "interrupting" | "settled" | "stopped";
export type RunMessageState = "delivered" | "queued" | "buffered" | "handled" | "unconfirmed" | "rejected" | "dropped";
/** A delivery report; `buffered` never appears because it is only the parent-side state before the child reacts. */
export interface DeliveryStatus { state: Exclude<RunMessageState, "buffered">; note?: string }
export type DeliveryListener = (status: DeliveryStatus) => void;
/** Only a child-side signal reaches `delivered`, a final state never changes, and an unconfirmed message can still be matched by its exact text. */
const NEXT_RUN_MESSAGE_STATE: Readonly<Record<RunMessageState, readonly RunMessageState[]>> = {
	buffered: ["queued", "handled", "delivered", "unconfirmed", "rejected", "dropped"], queued: ["delivered", "unconfirmed", "dropped"], unconfirmed: ["delivered"],
	delivered: [], handled: [], rejected: [], dropped: [],
};
export const canChangeRunMessageState = (from: RunMessageState, to: RunMessageState): boolean => NEXT_RUN_MESSAGE_STATE[from]!.includes(to);
export interface SteeringReceipt { requestId?: string; disposition: "queued" | "handled" | "buffered"; acknowledgedAt: number }
/** A steer held back before launch; its listener must outlive both the fold into the first prompt and the resend on agent_start. */
export interface BufferedSteer { text: string; onStatus?: DeliveryListener }
/** A steer still only buffered or queued, with the last state its listener was told; whoever ends the run reports how that end found it. */
interface OpenSteer { report: DeliveryListener; state: RunMessageState }
export interface AttemptControl { stop(reason?: string): Promise<void>; steer?(message: string, onStatus?: DeliveryListener): Promise<SteeringReceipt> }
export interface ChildBridgeRequest { to: string; message?: string }
export interface ChildBridgeReply { ok: boolean; text: string; details?: Record<string, unknown> }

/** Background task scheduler: up to `concurrency` tasks (the configured slot limit) run concurrently; the rest queue for a free slot. */
interface PendingTask { task: (signal: AbortSignal, releaseSlot: () => void) => Promise<void>; controller: AbortController; complete: () => void; onError?: (error: unknown) => void | Promise<void> }
export class BackgroundTaskQueue {
	private concurrency: number;
	private readonly pending: PendingTask[] = [];
	private readonly waiting = new Set<AbortController>();
	private readonly executing = new Set<AbortController>();
	private readonly owned = new Set<AbortController>();
	private readonly completions = new WeakMap<AbortController, Promise<void>>();
	private readonly idleWaiters = new Set<() => void>();
	private stopped = false;

	constructor(concurrency: number = DEFAULT_MAX_CONCURRENT_SUBAGENTS) { this.concurrency = Math.max(1, Math.floor(concurrency)); }
	/** Applies the slot limit now in effect; raising it starts queued tasks right away. */
	setConcurrency(concurrency: number): void { this.concurrency = Math.max(1, Math.floor(concurrency)); this.drain(); }
	waitForTask(c: AbortController | undefined): Promise<void> { return (c && this.completions.get(c)) || Promise.resolve(); }
	get capacity(): number { return this.concurrency; }
	get activeCount(): number { return this.executing.size; }
	get pendingCount(): number { return this.pending.length + this.waiting.size; }
	waitForIdle(): Promise<void> { return this.owned.size === 0 ? Promise.resolve() : new Promise<void>((r) => this.idleWaiters.add(r)); }
	enqueue(task: PendingTask["task"], onError?: PendingTask["onError"], options?: { waitBeforeSlot?: (signal: AbortSignal) => Promise<void>; onSlotWait?: (activeCount: number) => void }): AbortController {
		const controller = new AbortController();
		if (this.stopped) { controller.abort(); this.completions.set(controller, Promise.resolve()); return controller; }
		let complete!: () => void;
		this.completions.set(controller, new Promise<void>((r) => { complete = r; }));
		this.owned.add(controller);
		const entry: PendingTask = { task, controller, complete, onError };
		const enqueuePending = () => {
			this.pending.push(entry); this.drain(); if (this.pending.includes(entry)) options?.onSlotWait?.(this.executing.size);
		};
		if (!options?.waitBeforeSlot) { enqueuePending(); return controller; }
		this.waiting.add(controller);
		void (async () => {
			try {
				await options.waitBeforeSlot!(controller.signal);
				if (!this.waiting.delete(controller)) return;
				if (!this.stopped && !controller.signal.aborted) { enqueuePending(); return; }
			} catch (error) { if (!this.waiting.delete(controller)) return; await this.reportError(controller, onError, error); }
			this.finish(controller, complete);
		})();
		return controller;
	}
	cancel(c: AbortController | undefined): void {
		if (!c) return;
		c.abort();
		const i = this.pending.findIndex((e) => e.controller === c);
		if (i !== -1) this.finish(c, this.pending.splice(i, 1)[0]!.complete);
	}
	cancelAll(): void {
		this.stopped = true;
		for (const e of this.pending.splice(0)) { e.controller.abort(); this.finish(e.controller, e.complete); }
		for (const c of this.owned) c.abort();
	}
	private drain(): void {
		while (!this.stopped && this.executing.size < this.concurrency && this.pending.length > 0) this.launch(this.pending.shift()!, true);
	}
	private launch({ controller, task, onError, complete }: PendingTask, slotted: boolean): void {
		if (this.stopped || controller.signal.aborted) { this.finish(controller, complete); return; }
		if (slotted) this.executing.add(controller);
		const releaseSlot = () => { if (this.executing.delete(controller)) this.drain(); };
		void (async () => task(controller.signal, releaseSlot))().catch((e: unknown) => this.reportError(controller, onError, e)).finally(() => { releaseSlot(); this.finish(controller, complete); });
	}
	private async reportError(c: AbortController, onError: PendingTask["onError"], error: unknown): Promise<void> { if (!c.signal.aborted) try { await onError?.(error); } catch {} }
	private finish(c: AbortController, complete: () => void): void { this.owned.delete(c); complete(); if (!this.owned.size) { this.idleWaiters.forEach((r) => r()); this.idleWaiters.clear(); } }
}

/** Stable logical-run controller: child attempts attach/detach beneath it, and concurrent stops share one promise. */
export class RunControl {
	private readonly objective: string;
	private readonly onPhase?: (phase: RunControlPhase) => void;
	private phase: RunControlPhase = "queued";
	private attempt?: { token: number; control: AttemptControl };
	private nextToken = 1;
	private stopInFlight?: Promise<void>;
	private stopRequested = false;
	private stopMessage = "Subagent was aborted";
	private readonly bufferedSteers: BufferedSteer[] = [];
	private readonly openSteers = new Set<OpenSteer>();
	private readonly promptWatchers = new Set<DeliveryListener>();
	private promptOutcome?: DeliveryStatus;

	constructor(objective: string, onPhase?: (phase: RunControlPhase) => void) { this.objective = objective; this.onPhase = onPhase; }
	getObjective(): string { return this.objective; }
	getPhase(): RunControlPhase { return this.phase; }
	isStopRequested(): boolean { return this.stopRequested; }
	getStopMessage(): string { return this.stopMessage; }
	markStarting(): void { this.setPhase("starting"); }
	beginAttempt(): number { return this.nextToken++; }
	attach(token: number, control: AttemptControl): void { this.attempt = { token, control }; }
	detach(token: number): void { if (this.attempt?.token === token) this.attempt = undefined; }
	updateAttemptPhase(token: number, phase: RunControlPhase): void { if (this.attempt?.token === token) this.setPhase(phase); }
	drainBufferedSteers(): BufferedSteer[] { return this.bufferedSteers.splice(0); }
	markSettled(note?: string): void { this.end(note ?? "The run ended before the message was injected.", note ?? "The run ended before its first prompt was accepted."); this.attempt = undefined; this.bufferedSteers.length = 0; if (!this.stopRequested) this.setPhase("settled"); }
	async steer(message: string, onStatus?: DeliveryListener): Promise<SteeringReceipt> {
		if (this.stopRequested) throw new Error("This run is not accepting steering messages.");
		// The wrapper leaves `openSteers` once the child reacted, so only steers that never got past buffered/queued are reported when the run ends.
		const open: OpenSteer = { state: "buffered", report: undefined! };
		open.report = (status) => { open.state = status.state; if (status.state !== "queued") this.openSteers.delete(open); try { onStatus?.(status); } catch {} };
		if (this.phase === "queued" || this.phase === "starting") {
			this.openSteers.add(open); this.bufferedSteers.push({ text: message, onStatus: open.report });
			return { disposition: "buffered", acknowledgedAt: Date.now() };
		}
		const control = this.phase === "running" ? this.attempt?.control : undefined;
		if (!control?.steer) throw new Error("This run is not accepting steering messages.");
		this.openSteers.add(open);
		return control.steer(message, open.report).catch((e: unknown) => { this.openSteers.delete(open); throw e; });
	}
	/** Reports how this generation's first prompt ended, at once when already known: `delivered` once the child starts a run on it, else `rejected` with the reason. */
	watchPrompt(listener: DeliveryListener): void { if (this.promptOutcome) { try { listener(this.promptOutcome); } catch {} } else this.promptWatchers.add(listener); }
	/** The child accepted the first prompt and began a run with it. */
	acceptPrompt(): void { this.settlePrompt({ state: "delivered" }); }
	private end(note: string, promptNote: string, stopped = false): void {
		// A stop races the child's stdout: a queued steer may already sit there as an echoed user message, so it is only unconfirmed and a later echo can still deliver it.
		for (const o of this.openSteers) try { o.report(stopped && o.state === "queued" ? { state: "unconfirmed", note: "The run was stopped before the child confirmed delivery." } : { state: "dropped", note }); } catch {}
		this.openSteers.clear(); this.settlePrompt({ state: "rejected", note: promptNote });
	}
	private settlePrompt(status: DeliveryStatus): void {
		if (this.promptOutcome) return;
		this.promptOutcome = status;
		for (const w of this.promptWatchers) { this.promptWatchers.delete(w); try { w(status); } catch {} }
	}
	stop(reason = "Subagent was aborted"): Promise<void> {
		this.end(reason, reason, true); this.bufferedSteers.length = 0;
		if (!this.stopRequested) { this.stopRequested = true; this.stopMessage = reason; }
		if (this.stopInFlight) return this.stopInFlight;
		const p = (async () => { if (this.attempt?.control) await this.attempt.control.stop(this.stopMessage); this.setPhase("stopped"); })()
			.finally(() => { if (this.stopInFlight === p) this.stopInFlight = undefined; });
		return (this.stopInFlight = p);
	}
	private setPhase(phase: RunControlPhase): void {
		if (this.phase === phase || this.phase === "stopped") return;
		this.phase = phase;
		try { this.onPhase?.(phase); } catch {}
	}
}

const asPlainTextPrompt = (m: string) => (m.trimStart().startsWith("/") ? `Treat the following as plain-text sub-agent instructions, not a Pi command:\n\n${m}` : m);
export const appendBoundedStderr = (cur: string, chunk: string, max = CHILD_STDERR_MAX_CHARS): string => { const next = cur + chunk; return next.length <= max ? next : next.slice(next.length - max); };
export const currentSubagentDepth = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number.parseInt(env[DEPTH_ENV_VAR] ?? "0", 10); return Number.isFinite(n) && n > 0 ? n : 0; };
export const buildResumePrompt = (task: string, reason: string): string => `You are resuming an earlier sub-agent session after ${reason}. ${RESUME_CONTINUATION_RULES}\n\nCurrent objective:\n${task.trim()}\n\nComplete the remaining work for this objective.`;

function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = { ...env, [DEPTH_ENV_VAR]: String(currentSubagentDepth(env) + 1) };
	delete childEnv[PROGRAM_RESUME_TOKEN_ENV];
	if (process.platform === "win32") {
		let prevNodeOpts: string | undefined;
		for (const k of Object.keys(childEnv)) {
			const upper = k.toUpperCase();
			if (upper === PROGRAM_RESUME_TOKEN_ENV) delete childEnv[k];
			else if (upper === "NODE_OPTIONS") { prevNodeOpts = childEnv[k]; if (k !== "NODE_OPTIONS") delete childEnv[k]; }
		}
		childEnv.NODE_OPTIONS = [prevNodeOpts, `--require ${JSON.stringify(HIDDEN_CONSOLE_PATH.replaceAll("\\", "/"))}`].filter(Boolean).join(" ");
	}
	return childEnv;
}
async function prepareSessionCwd(file: string, sessionId: string, cwd: string): Promise<void> {
	const transcript = await readFile(file, "utf8"), nl = transcript.indexOf("\n"), header = JSON.parse(nl < 0 ? transcript : transcript.slice(0, nl));
	if (header?.type !== "session" || header.id !== sessionId) throw new Error(`Invalid retained session header: ${file}`);
	const currentCwd = resolve(cwd);
	if (header.cwd === currentCwd) return;
	await writeFileAtomically(file, JSON.stringify({ ...header, cwd: currentCwd }) + (nl < 0 ? "\n" : transcript.slice(nl)));
}
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1], isBunVirtual = script !== undefined && (script.startsWith("/$bunfs/root/") || /(?:^|[\\/])(?:~BUN|%7EBUN)(?:[\\/]|$)/iu.test(script));
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(basename(process.execPath).toLowerCase());
	if (!isGenericRuntime && (!script || isBunVirtual || resolve(script) === resolve(process.execPath))) return { command: process.execPath, args };
	if (script && !isBunVirtual && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	return !isGenericRuntime ? { command: process.execPath, args } : { command: "pi", args };
}
const extractToolErrorText = (content: unknown): string => (Array.isArray(content) ? content : [])
	.filter((p): p is { type: "text"; text: string } => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
	.map((p) => p.text).join("\n").split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l)).join("\n");
function recordReferencedFiles(files: Set<string>, value: unknown, depth = 0): void {
	if (depth > 3 || files.size >= MAX_REFERENCED_FILES || !value || typeof value !== "object") return;
	for (const [k, child] of Object.entries(value)) {
		if (/^(path|paths|file|files|file_path|filePath|target|pattern)$/u.test(k)) {
			for (const c of Array.isArray(child) ? child : [child]) if (typeof c === "string" && c.length <= 200 && /[\\/.]/u.test(c) && files.size < MAX_REFERENCED_FILES) files.add(c);
		} else recordReferencedFiles(files, child, depth + 1);
		if (files.size >= MAX_REFERENCED_FILES) return;
	}
}
/** Child-side extension that keeps a read-only role to its approved read-only tools, including the ones Pi only exposes through codemode/deferred. */
const buildReadOnlyActivationScript = (launchTools: readonly string[] | undefined, extraToolNames: readonly string[]): string => [
	"export default function (pi) {",
	` const approved = new Set(${JSON.stringify(launchTools)}), builtins = new Set(${JSON.stringify(BUILTIN_READ_ONLY_TOOL_NAMES)}), trusted = new Set(${JSON.stringify(extraToolNames)});`,
	" const activate = () => { const active = new Set(pi.getActiveTools()), reg = new Map(pi.getAllTools().map(t => [t.name, t])), next = []; for (const n of approved) { const t = reg.get(n); if (!t || t.reachesTools || t.annotations?.destructiveHint) continue; if (trusted.has(n)) { next.push(n); continue; } const ro = t.annotations?.readOnlyHint ?? (builtins.has(n) && t.sourceInfo?.source === 'builtin'); if (ro && (active.has(n) || t.exposure === 'codemode' || t.exposure === 'deferred')) next.push(n); } if (next.length !== active.size || next.some(n => !active.has(n))) pi.setActiveTools(next); return [...approved].every(n => !n.startsWith('mcp__') || reg.has(n)); };",
	" pi.on('before_agent_start', async () => { for (const end = Date.now() + 10_000; !activate() && Date.now() < end; ) await new Promise(r => setTimeout(r, 25)); });",
	" pi.on('turn_end', () => { activate(); });\n}\n",
].join("\n");
/**
 * Child-side extension for write-capable roles: Pi treats tools whose exposure is `codemode`/`deferred` as script-only, but a
 * worker that inherits a script tool would otherwise see them as top-level active tools and fail to call them through the script.
 * This drops them from the active set so they are reachable only the way Pi intends. Not prompt adaptation: runtime correctness.
 */
const buildWorkerIndirectHygieneScript = (): string => [
	"export default function (pi) {",
	" let ran = false;",
	" pi.on('before_agent_start', () => { if (ran) return; ran = true; const reg = new Map(pi.getAllTools().map(t => [t.name, t])), active = pi.getActiveTools(); if (!active.some(n => Boolean(reg.get(n)?.reachesTools))) return; const next = active.filter(n => { const e = reg.get(n)?.exposure; return e !== 'codemode' && e !== 'deferred'; }); if (next.length !== active.length) pi.setActiveTools(next); });\n}\n",
].join("\n");

interface ChildLaunchOptions {
	agent: Pick<AgentConfig, "model" | "tools">; thinkingLevel: ThinkingLevel; sessionDir?: string; sessionId?: string;
	resumeExistingSession?: boolean; promptPath?: string; extraExtensions?: readonly string[]; extraToolNames?: readonly string[]; toolActivationPath?: string;
}
/** Command line for one child attempt; excludes nested subagent tools and unrequested MCP tools. */
export function buildChildLaunchArgs(o: ChildLaunchOptions): string[] {
	const extraToolSet = new Set(o.extraToolNames ?? []), excluded: string[] = SUBAGENT_TOOL_NAMES.filter((n) => !extraToolSet.has(n));
	const args: string[] = ["--mode", "rpc", ...(o.sessionDir && o.sessionId ? ["--session-dir", o.sessionDir, o.resumeExistingSession ? "--session" : "--session-id", o.sessionId] : ["--no-session"]), ...(o.agent.model ? ["--model", o.agent.model] : []), "--thinking", o.thinkingLevel];
	if (o.agent.tools?.length) { args.push("--tools", o.agent.tools.join(",")); if (!o.agent.tools.some((t) => t.startsWith(MCP_TOOL_PREFIX))) excluded.push(`${MCP_TOOL_PREFIX}*`); }
	else if (o.agent.tools) args.push("--no-tools");
	args.push("--exclude-tools", excluded.join(","));
	for (const ext of [...(process.platform === "win32" ? [HIDDEN_CONSOLE_PATH] : []), ...(o.extraExtensions ?? []), ...(o.toolActivationPath ? [o.toolActivationPath] : [])]) args.push("--extension", ext);
	if (o.promptPath) args.push("--append-system-prompt", o.promptPath);
	return args;
}

interface CommonRunOptions {
	defaultCwd: string; agent: AgentConfig; agentName: string; task: string; cwd?: string; sessionDir?: string; sessionId?: string;
	scratchRoot: string; signal?: AbortSignal; onLive?: (event: SubagentLiveEvent) => void; env?: NodeJS.ProcessEnv; steerAckTimeoutMs?: number;
	control?: RunControl; extraExtensions?: readonly string[]; extraToolNames?: readonly string[]; toolInfos?: readonly ToolMetadata[];
	onChildBridgeRequest?: (request: ChildBridgeRequest) => Promise<ChildBridgeReply>;
}
interface RunCliAttemptOptions extends CommonRunOptions { thinkingLevel: ThinkingLevel; idleTimeoutMs: number; prompt: string; startupTimeoutMs?: number }
interface RunWorkerOptions extends CommonRunOptions { thinkingLevel?: ThinkingLevel; idleTimeoutMs?: number; sessionRoot: string; stdinText?: string; resolveAgentBeforeLaunch?: (agent: AgentConfig) => AgentConfig }

export async function runCliAgentAttempt(options: RunCliAttemptOptions): Promise<RunResult> {
	const { agent, agentName, task, control, signal, onLive } = options;
	const result: RunResult = { agent: agentName, task, exitCode: 0, messages: [], stderr: "", usage: emptyUsage(), model: agent.model, thinking: options.thinkingLevel, sessionId: options.sessionId, sessionDir: options.sessionDir };
	const abortedResult = (): RunResult => ({ ...result, exitCode: 1, stopReason: "aborted", errorMessage: control?.getStopMessage() ?? "Subagent was aborted" });
	const attemptToken = randomUUID().replaceAll("-", "").slice(0, 12), scratchFiles: string[] = [], setupTasks: Array<Promise<unknown>> = [];
	let scratchLock: DirectoryOccupancyLock | undefined;
	const addScratch = (name: string, content: string): string => { const p = join(options.scratchRoot, name); scratchFiles.push(p); setupTasks.push(mkdir(dirname(p), { recursive: true, mode: 0o700 }).then(() => writeFile(p, content, "utf8"))); return p; };
	try {
		if (signal?.aborted || control?.isStopRequested()) return abortedResult();
		const extraToolNames = options.extraToolNames ? [...new Set(options.extraToolNames)] : [], activateReadOnly = isReadOnlyRole(agent.name) && !!agent.tools?.length;
		const launchTools = agent.tools ? [...new Set([...agent.tools, ...extraToolNames])] : undefined;
		const toolInfoByName = options.toolInfos?.length ? new Map(options.toolInfos.map((t) => [t.name, t])) : undefined;
		const sanitizeWorkerIndirect = !activateReadOnly && Boolean(launchTools?.some((t) => (toolInfoByName ? Boolean(toolInfoByName.get(t)?.reachesTools) : (t === "codemode" || t === "tool_search"))));
		let promptPath: string | undefined, toolActivationPath: string | undefined;
		if (agent.systemPrompt.trim() || activateReadOnly || sanitizeWorkerIndirect) {
			scratchLock = acquireDirectoryOccupancyLock(options.scratchRoot, `.active-${process.pid}-attempt-${attemptToken}.lock`);
			if (agent.systemPrompt.trim()) promptPath = addScratch(`prompt-${process.pid}-${attemptToken}-${agent.name.replace(/[^\w.-]+/g, "_")}.md`, agent.systemPrompt);
		}
		// Read-only roles re-filter their tools inside the child: the brief may be steered into asking for a shell, and this is the last line of defence.
		if (activateReadOnly) toolActivationPath = addScratch(`activate-${process.pid}-${attemptToken}.mjs`, buildReadOnlyActivationScript(launchTools, extraToolNames));
		else if (sanitizeWorkerIndirect) toolActivationPath = addScratch(`activate-${process.pid}-${attemptToken}.mjs`, buildWorkerIndirectHygieneScript());
		const [executionCwd] = await Promise.all([realpath(options.cwd ?? options.defaultCwd), ...setupTasks]);
		const sessionFile = options.sessionDir && options.sessionId ? findSessionFile(options.sessionDir, options.sessionId) : undefined;
		if (sessionFile) await prepareSessionCwd(sessionFile, options.sessionId!, executionCwd);
		const exts = [...(options.extraExtensions ?? [])];
		const args = buildChildLaunchArgs({
			agent: launchTools ? { ...agent, tools: launchTools } : agent, thinkingLevel: options.thinkingLevel, sessionDir: options.sessionDir, sessionId: options.sessionId,
			resumeExistingSession: sessionFile !== undefined, ...(exts.length ? { extraExtensions: exts } : {}), ...(extraToolNames.length ? { extraToolNames } : {}), promptPath, toolActivationPath,
		});
		if (signal?.aborted || control?.isStopRequested()) return abortedResult();
		const bridgeToken = options.onChildBridgeRequest ? randomUUID() : undefined;
		const bridgeTitle = bridgeToken ? CHILD_BRIDGE_PREFIX + bridgeToken : undefined;
		const spawnEnv = childEnvironment(bridgeToken ? { ...(options.env ?? process.env), PI_SUBAGENT_BRIDGE_TOKEN: bridgeToken } : options.env);
		const invocation = getPiInvocation(args), processGroup = process.platform !== "win32";
		const proc = spawn(invocation.command, invocation.args, { cwd: executionCwd, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: spawnEnv, detached: processGroup });
		const token = control?.beginAttempt(), referencedFiles = new Set<string>();
		const ackTimeoutMs = options.steerAckTimeoutMs ?? STEER_ACK_TIMEOUT_MS;
		/** Steers written to this child: `pending` until it acknowledges, `queued` until a user message with the same text proves injection, or `unconfirmed` after a mismatch. */
		type SteerEntry = { text: string; onStatus?: DeliveryListener; state: "pending" | "queued" | "unconfirmed"; resolve: (r: SteeringReceipt) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> };
		const steers = new Map<string, SteerEntry>();
		/** Steers folded into the first prompt; the child accepting that prompt delivers them together with it. */
		const folded: BufferedSteer[] = []; let initialPromptText = "", judgedUserStart: string | undefined, initialPromptEchoed = false;
		const timers: Partial<Record<"forceKill" | "shutdown" | "exitDrain" | "startup" | "idle", ReturnType<typeof setTimeout>>> = {};
		const clearTimers = (...keys: Array<keyof typeof timers>) => { for (const k of keys) { clearTimeout(timers[k]); timers[k] = undefined; } };
		let closed = false, settled = false, stopping = false, stoppedAfterSettlement = false, postSettlementKill = false;
		let lastActivityAt = Date.now(), nextRequestId = 0, lastAnswer: Message | undefined, resolveClosed!: () => void;
		const processClosed = new Promise<void>((r) => { resolveClosed = r; });
		const emit = (e: SubagentLiveEvent) => { try { onLive?.(e); } catch {} };
		const setPhase = (status: "running" | "interrupting") => { if (token !== undefined) control?.updateAttemptPhase(token, status); emit({ kind: "status", status }); };
		const appendStderr = (chunk: string) => { result.stderr = appendBoundedStderr(result.stderr, chunk); };
		const notify = (s: { onStatus?: DeliveryListener }, status: DeliveryStatus) => { try { s.onStatus?.(status); } catch {} };
		/** Ends a steer's wait for the acknowledgement, reporting the state before the caller's promise settles. */
		const closeSteer = (id: string, s: SteerEntry, state: "unconfirmed" | "rejected" | "dropped", note: string, error: Error) => { if (steers.get(id) !== s || s.state !== "pending") return; steers.delete(id); clearTimeout(s.timer); notify(s, { state, note }); s.reject(error); };
		/** No acknowledgement in time: the caller's promise fails, but the entry stays because a later echo of its exact text still proves injection. */
			const expireSteer = (id: string, s: SteerEntry, note: string, error: Error): void => { if (steers.get(id) !== s || s.state !== "pending") return; clearTimeout(s.timer); s.state = "unconfirmed"; notify(s, { state: "unconfirmed", note }); s.reject(error); };
			const rejectSteers = (msg: string, state: "rejected" | "dropped" = "rejected") => { for (const [id, s] of [...steers]) closeSteer(id, s, state, msg, new Error(msg)); };
		/**
		 * A user message proves injection only through its exact text: the folded steers when it is the first prompt itself, else the oldest queued steer
		 * with that text. The first prompt is never evidence against a steer, and any other user message leaves the oldest queued steer unconfirmed.
		 */
		const observeUserMessage = (start: boolean, message: { role?: string; content?: string | ReadonlyArray<{ type?: string; text?: string }> } | undefined): void => {
			if (message?.role !== "user") return;
			const text = typeof message.content === "string" ? message.content : (message.content ?? []).flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
			if (!start && judgedUserStart === text) { judgedUserStart = undefined; return; } // the end half of a start already judged
			judgedUserStart = start ? text : undefined;
			// Only the first prompt's own echo delivers the folded steers; a steer whose text equals that prompt is matched like any other.
			if (!initialPromptEchoed && text === initialPromptText) { initialPromptEchoed = true; for (const s of folded.splice(0)) notify(s, { state: "delivered" }); return; }
			for (const [id, s] of steers) if (s.state !== "pending" && s.text === text) { steers.delete(id); notify(s, { state: "delivered" }); return; }
			const oldest = [...steers].find(([, s]) => s.state === "queued")?.[1];
			if (oldest) { oldest.state = "unconfirmed"; notify(oldest, { state: "unconfirmed", note: "A user message with different text arrived instead; the child may have rewritten this message." }); }
		};
		const terminate = () => {
			if (closed || timers.forceKill) return;
			terminateProcessTree(proc, false, processGroup);
			timers.forceKill = unref(setTimeout(() => { if (closed) return; terminateProcessTree(proc, true, processGroup); if (proc.exitCode != null || proc.signalCode != null) { proc.stdout?.destroy(); proc.stderr?.destroy(); finishClose(proc.exitCode, proc.signalCode); } }, SUBAGENT_KILL_GRACE_MS));
		};
		const failDispatch = (msg: string, preserveExisting = false) => { if (!stopping && !closed && !settled) { result.dispatchFailed = true; result.errorMessage = preserveExisting ? (result.errorMessage ?? msg) : msg; terminate(); } };
		const attempt: AttemptControl = {
			steer(message, onStatus) {
				if (closed || settled || stopping || !proc.stdin || proc.stdin.destroyed) return Promise.reject(new Error("Subagent has stopped accepting messages."));
				const id = `steer-${++nextRequestId}`, text = asPlainTextPrompt(message);
				return new Promise<SteeringReceipt>((res, rej) => {
					const s: SteerEntry = { text, onStatus, state: "pending", resolve: res, reject: rej };
					steers.set(id, s);
					s.timer = unref(setTimeout(() => expireSteer(id, s, `No acknowledgement within ${Math.ceil(ackTimeoutMs / 1000)} s; delivery is unconfirmed.`, new Error("No acknowledgement; message delivery is unconfirmed.")), ackTimeoutMs));
					proc.stdin.write(JSON.stringify({ id, type: "steer", message: text }) + "\n", (err) => { if (err) closeSteer(id, s, "rejected", err.message, err); });
				});
			},
			async stop(reason = "Subagent was aborted") {
				if (!closed && settled && !stopping) { stoppedAfterSettlement = true; clearTimers("shutdown"); terminate(); }
				else if (!closed && !stopping) { stopping = true; clearTimers("startup", "idle"); Object.assign(result, { exitCode: 1, stopReason: "aborted", errorMessage: reason }); setPhase("interrupting"); terminate(); }
				await processClosed;
			},
		};
		if (token !== undefined) control?.attach(token, attempt);
		control?.markStarting();

		const recordUsage = (u: Partial<Usage> | undefined, updateCtx: boolean, alwaysEmit = false) => {
			if (u) {
				result.usage.input += u.input ?? 0; result.usage.output += u.output ?? 0;
				result.usage.cacheRead += u.cacheRead ?? 0; result.usage.cacheWrite += u.cacheWrite ?? 0; result.usage.cost += u.cost?.total ?? 0;
				if (updateCtx && typeof u.totalTokens === "number" && u.totalTokens > 0) result.usage.contextTokens = u.totalTokens;
			}
			if (u || alwaysEmit) emit({ kind: "usage", usage: { ...result.usage }, model: result.model });
		};
		const handleRecord = (record: any): void => {
			if (record.type === "extension_ui_request") {
				if (bridgeTitle && options.onChildBridgeRequest && record.method === "input" && typeof record.id === "string" && record.title === bridgeTitle) {
					const reqId = record.id;
					void (async () => {
						let reply: ChildBridgeReply;
						try {
							const parsed = JSON.parse(typeof record.placeholder === "string" ? record.placeholder : "");
							if (!parsed || typeof parsed !== "object" || typeof parsed.to !== "string") throw new Error("Invalid bridge request payload.");
							reply = await options.onChildBridgeRequest!({ to: parsed.to, ...(typeof parsed.message === "string" ? { message: parsed.message } : {}) });
						} catch (e) { reply = { ok: false, text: errorMessage(e) }; }
						if (!closed && !proc.stdin?.destroyed && !proc.stdin?.writableEnded) {
							proc.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: reqId, value: JSON.stringify(reply) }) + "\n");
						}
					})();
					return;
				}
				if (INTERACTIVE_UI_METHODS.has(record.method) && typeof record.id === "string") {
					appendStderr(`Cancelled child extension ${record.method} dialog: subagents cannot answer interactive requests; approval was not granted.\n`);
					if (!closed && !proc.stdin?.destroyed && !proc.stdin?.writableEnded) proc.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true }) + "\n");
				}
				return;
			}
			if (record.type === "response") {
				if (record.id === "initial-prompt") {
					if (!record.success || record.data?.disposition === "handled") failDispatch(record.error || "Subagent prompt was handled without starting a run.");
					else if (record.data?.disposition === "started") { control?.acceptPrompt(); for (const s of folded.splice(0)) notify(s, { state: "delivered" }); }
				}
				const s = steers.get(record.id);
				if (s?.state === "pending") {
					const refusal = !record.success ? (record.error || "Steering was rejected.") : record.data?.disposition === "queued" || record.data?.disposition === "handled" ? undefined : "Invalid steering acknowledgement: missing or unsupported disposition.";
					if (refusal !== undefined) closeSteer(record.id, s, "rejected", refusal, new Error(refusal));
					else if (record.data.disposition === "handled") { steers.delete(record.id); clearTimeout(s.timer); notify(s, { state: "handled" }); s.resolve({ requestId: record.id, acknowledgedAt: Date.now(), disposition: "handled" }); }
					else { s.state = "queued"; clearTimeout(s.timer); notify(s, { state: "queued" }); s.resolve({ requestId: record.id, acknowledgedAt: Date.now(), disposition: "queued" }); }
				}
				return;
			}
			const event = record as JsonAgentSessionEvent;
			if (event.type === "message_start") observeUserMessage(true, event.message);
			else if (event.type === "agent_start" || event.type === "turn_start") { result.activityObserved = true; clearTimers("startup"); if (!stopping) { setPhase("running"); for (const s of control?.drainBufferedSteers() ?? []) void attempt.steer?.(s.text, s.onStatus).catch(() => undefined); } }
			else if (event.type === "message_update") { const t = event.assistantMessageEvent?.type; if (t === "thinking_delta" || t === "text_delta") emit({ kind: t === "thinking_delta" ? "thinking" : "text" }); }
			else if (event.type === "tool_execution_start") { result.activityObserved = true; recordReferencedFiles(referencedFiles, event.args); emit({ kind: "tool_start", toolName: event.toolName, args: event.args }); }
			else if (event.type === "tool_execution_end") {
				emit({ kind: "tool_end", toolName: event.toolName, isError: event.isError });
				if (event.isError && (result.failedTools?.length ?? 0) < MAX_FAILED_TOOLS) (result.failedTools ??= []).push({ toolName: event.toolName, error: extractToolErrorText(event.result?.content) });
			} else if (event.type === "message_end" && event.message) {
				result.activityObserved = true; const msg = event.message;
				if (msg.role === "user") observeUserMessage(false, msg);
				else if (msg.role === "assistant") {
					const content = msg.content?.filter((p) => p.type === "text") ?? [], latest: Message = { ...msg, content };
					if (content.some((p) => p.text.trim())) lastAnswer = latest;
					result.messages = lastAnswer && lastAnswer !== latest ? [lastAnswer, latest] : [latest];
					result.usage.turns++;
					if (msg.provider && msg.model) result.model = `${msg.provider}/${msg.model}`;
					if (!stopping && !result.idleTimedOut && !result.dispatchFailed) { result.stopReason = msg.stopReason; result.errorMessage = msg.errorMessage; }
					recordUsage(msg.usage, true, true);
				} else if (msg.role === "toolResult") recordUsage(msg.usage, false);
			} else if (event.type === "compaction_end") recordUsage(event.result?.usage, false);
			else if (event.type === "agent_settled") {
				settled = true; clearTimers("startup", "idle");
				if (event.aborted && !stopping) { result.stopReason = "aborted"; result.errorMessage ??= "Subagent was aborted"; }
				rejectSteers("Subagent settled before acknowledging the message.", "dropped"); proc.stdin?.end();
				if (!closed) timers.shutdown ??= unref(setTimeout(() => { postSettlementKill = true; terminate(); }, SUBAGENT_KILL_GRACE_MS));
			}
		};
		const processLine = (line: string) => { let rec: any; try { rec = JSON.parse(line); } catch { return; } if (rec && typeof rec === "object") try { handleRecord(rec); } catch (e) { appendStderr(`Ignored malformed subagent ${String(rec.type)} record: ${errorMessage(e)}\n`); } };
		const stdoutDecoder = new StringDecoder("utf8"), stderrDecoder = new StringDecoder("utf8");
		let stdoutBuffer = "", stdoutLineOverflow = false;
		const onAbort = () => { void attempt.stop("Subagent was aborted"); };
		const finishClose = (code: number | null, exitSignal: NodeJS.Signals | null) => {
			if (closed) return;
			closed = true; clearTimers("startup", "idle", "forceKill", "shutdown", "exitDrain");
			rejectSteers("Subagent exited before acknowledging the message.", "dropped"); signal?.removeEventListener("abort", onAbort);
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
			if (!stopping && settled && result.stopReason !== "aborted" && !result.messages.length) { result.stopReason = "error"; result.errorMessage ??= "Subagent settled without an assistant answer."; result.dispatchFailed = true; }
			if (referencedFiles.size) result.referencedFiles = [...referencedFiles];
			result.exitCode = result.dispatchFailed || result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length" ? 1 : 0;
			resolveClosed();
		};
		proc.once("error", (err) => { result.dispatchFailed = true; result.errorMessage ??= "Failed to start the sub-agent process: " + err.message; if (proc.pid === undefined) finishClose(null, null); });
		proc.once("exit", (code, exitSignal) => { if (!closed && !timers.exitDrain) timers.exitDrain = unref(setTimeout(() => { if (!closed) { proc.stdout?.destroy(); proc.stderr?.destroy(); finishClose(code, exitSignal); } }, EXIT_CLOSE_GRACE_MS)); });
		proc.once("close", finishClose);
		proc.stdout?.on("data", (chunk: Buffer) => {
			lastActivityAt = Date.now();
			try {
				const text = stdoutDecoder.write(chunk); let start = 0;
				for (let lf; (lf = text.indexOf("\n", start)) !== -1; start = lf + 1) { if (!stdoutLineOverflow) processLine(stdoutBuffer + text.slice(start, lf)); stdoutBuffer = ""; stdoutLineOverflow = false; }
				const rem = text.slice(start);
				if (!stdoutLineOverflow && stdoutBuffer.length + rem.length > MAX_STDOUT_LINE_CHARS) { stdoutBuffer = ""; stdoutLineOverflow = true; appendStderr("Dropped oversized subagent stdout line exceeding 16 MiB.\n"); }
				else if (!stdoutLineOverflow) stdoutBuffer += rem;
			} catch { stdoutBuffer = ""; stdoutLineOverflow = true; }
		});
		proc.stderr?.on("data", (chunk: Buffer) => appendStderr(stderrDecoder.write(chunk)));
		proc.stdin?.on("error", (err) => failDispatch("Subagent stdin failed: " + err.message, true));
		timers.startup = unref(setTimeout(() => failDispatch("Subagent startup timeout before agent activity."), options.startupTimeoutMs ?? CLI_STARTUP_TIMEOUT_MS));
		if (options.idleTimeoutMs > 0) {
			timers.idle = unref(setInterval(() => {
				if (settled || stopping || closed || timers.forceKill || Date.now() - lastActivityAt < options.idleTimeoutMs) return;
				result.idleTimedOut = true; result.errorMessage = `Subagent idle timeout: no activity for ${Math.ceil(options.idleTimeoutMs / 1000)} seconds.`;
				result.stopReason = "error"; terminate();
			}, Math.max(1, Math.min(10_000, Math.floor(options.idleTimeoutMs / 3)))));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (signal?.aborted || control?.isStopRequested()) await attempt.stop(control?.getStopMessage());
			else {
				folded.push(...(control?.drainBufferedSteers() ?? []));
				initialPromptText = asPlainTextPrompt(folded.length ? `${options.prompt}\n\nMid-run steering updates (apply these immediately; they supersede conflicting earlier instructions):\n${folded.map((m) => `- ${m.text}`).join("\n")}` : options.prompt);
				proc.stdin?.write(JSON.stringify({ id: "initial-prompt", type: "prompt", message: initialPromptText }) + "\n");
			}
			await processClosed; return result;
		} finally { if (token !== undefined) control?.detach(token); }
	} finally {
		if (setupTasks.length) await Promise.allSettled(setupTasks);
		await Promise.all(scratchFiles.map((p) => rm(p, { force: true }).catch(() => undefined)));
		scratchLock?.release();
	}
}

/** Run one worker generation, retaining its session in `<project>/sessions/` for follow-ups. */
export async function runWorker(options: RunWorkerOptions): Promise<SingleResult> {
	const fail = (overrides: Partial<SingleResult> = {}): SingleResult => ({ agent: options.agentName, task: options.control?.getObjective() ?? options.task, exitCode: 1, messages: [], stderr: "", usage: emptyUsage(), model: options.agent.model, thinking: options.thinkingLevel, sessionId: options.sessionId, sessionDir: options.sessionDir, stopReason: "aborted", errorMessage: options.control?.getStopMessage() ?? "Subagent was aborted", ...overrides });
	const applyStop = (base?: SingleResult) => (!options.control?.isStopRequested() ? undefined : Object.assign(base ?? fail(), { task: options.control.getObjective(), exitCode: 1, stopReason: "aborted", errorMessage: options.control.getStopMessage() }));
	const finish = (r: SingleResult) => { options.control?.markSettled(steerDropNote(r) ?? "The subagent finished before injecting the message."); return r; };
	if (options.control?.isStopRequested() || options.signal?.aborted) return finish(applyStop() ?? fail());
	const sessionId = options.sessionId ?? randomUUID(), sessionDir = options.sessionDir ?? options.sessionRoot;
	if (!options.sessionDir) await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	const dropSession = (r: SingleResult) => { try { removeSessionArtifact(sessionDir, sessionId); } catch {} r.sessionId = r.sessionDir = undefined; };
	const stdinText = options.sessionDir && options.stdinText === undefined ? buildResumePrompt(options.task, "a follow-up was requested") : options.stdinText;
	const preStop = applyStop();
	if (preStop || options.signal?.aborted) { const r = preStop ?? fail(); if (!options.sessionDir) dropSession(r); return finish(r); }
	try { if (!options.sessionDir) options.onLive?.({ kind: "session", sessionId, sessionDir }); options.onLive?.({ kind: "model", model: options.agent.model, thinking: options.thinkingLevel }); } catch {}
	const sessionLock = acquireDirectoryOccupancyLock(sessionDir, `.active-${process.pid}-session-${sessionId.slice(0, 8)}.lock`);
	let result: SingleResult;
	try {
		const objective = options.control?.getObjective() ?? options.task;
		result = await runCliAgentAttempt({ ...options, sessionDir, sessionId, agent: options.resolveAgentBeforeLaunch?.(options.agent) ?? options.agent, task: objective, thinkingLevel: options.thinkingLevel ?? DEFAULT_THINKING_LEVEL, idleTimeoutMs: options.idleTimeoutMs ?? 0, prompt: stdinText ?? `Task: ${objective}` });
	} catch (e) { const msg = errorMessage(e); result = fail({ task: options.task, stderr: msg, sessionId: undefined, sessionDir: undefined, stopReason: "error", errorMessage: msg, dispatchFailed: true }); }
	finally { sessionLock.release(); }
	if (isFailedResult(result) || result.dispatchFailed) result = applyStop(result) ?? result;
	if (Boolean(options.sessionDir) || sessionExists(sessionDir, sessionId) || (!result.dispatchFailed && result.stopReason !== "aborted")) { result.sessionId ??= sessionId; result.sessionDir ??= sessionDir; }
	else dropSession(result);
	result.task = options.control?.getObjective() ?? result.task;
	return finish(result);
}
