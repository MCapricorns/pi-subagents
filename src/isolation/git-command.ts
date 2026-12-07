/** Bounded, abortable process runner used by Git isolation operations. */
import { spawn } from "node:child_process";
import { terminateProcessTree } from "../execution/process-tree.ts";

interface CommandRunOptions { cwd: string; timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string | undefined>; signal?: AbortSignal; }
export interface CommandResult { code: number; stdout: Buffer; stderr: Buffer; }
export type CommandRunner = (command: string, args: readonly string[], options: CommandRunOptions) => Promise<CommandResult>;

export const GIT_COMMAND_TIMEOUT_MS = 120_000, GIT_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const GIT_COMMAND_KILL_GRACE_MS = 2_000;

/** Strip inherited Git env overrides that redirect repo/index discovery or diff format. */
export const SANITIZED_GIT_ENV: Readonly<Record<string, string | undefined>> = {
	GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined,
	GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_PREFIX: undefined,
	GIT_DIFF_OPTS: undefined, GIT_EXTERNAL_DIFF: undefined, GIT_TERMINAL_PROMPT: "0",
};

/** core.longpaths is Git-for-Windows-only; keep it platform-gated. */
export const PLATFORM_GIT_CONFIG: readonly string[] = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

function commandOutputExcerpt(result: CommandResult, maxChars = 8_000): string {
	const text = (result.stderr.length > 0 ? result.stderr : result.stdout).toString("utf8").trim();
	return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/** Error for a command that ran but exited non-zero, with a bounded output excerpt. */
export function commandFailure(action: string, result: CommandResult): Error {
	const detail = commandOutputExcerpt(result);
	return new Error(`${action} failed (exit ${result.code})${detail ? `: ${detail}` : "."}`);
}

/** Argument-safe runner with bounded output capture and full process-tree timeout termination. */
export const runCommand: CommandRunner = (command, args, options) => new Promise<CommandResult>((resolveResult, reject) => {
	if (options.signal?.aborted) { reject(new Error("Command aborted")); return; }
	const usePosixGroup = process.platform !== "win32";
	const env = options.env ? { ...process.env } : undefined;
	if (env && options.env) for (const [k, v] of Object.entries(options.env)) if (v === undefined) delete env[k]; else env[k] = v;
	const child = spawn(command, [...args], {
		cwd: options.cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
		detached: usePosixGroup, ...(env ? { env } : {}),
	});
	const stdout: Buffer[] = [], stderr: Buffer[] = [];
	const maxOutputBytes = options.maxOutputBytes ?? GIT_OUTPUT_MAX_BYTES;
	let outputBytes = 0, finished = false, failure: Error | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined, forceKillTimer: ReturnType<typeof setTimeout> | undefined;

	const fail = (error: Error): void => {
		if (failure || finished) return;
		failure = error;
		terminateProcessTree(child, false, usePosixGroup);
		forceKillTimer ??= setTimeout(() => terminateProcessTree(child, true, usePosixGroup), GIT_COMMAND_KILL_GRACE_MS);
		forceKillTimer.unref();
	};
	const append = (target: Buffer[], chunk: Buffer | string): void => {
		if (failure || finished) return;
		const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		if ((outputBytes += value.length) > maxOutputBytes) fail(new Error(`Command output exceeded ${maxOutputBytes} bytes: ${command}`));
		else target.push(value);
	};
	const onAbort = (): void => fail(new Error("Command aborted"));
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
		timeout = setTimeout(() => fail(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`)), options.timeoutMs);
		timeout.unref();
	}
	child.stdout?.on("data", (chunk: Buffer | string) => append(stdout, chunk));
	child.stderr?.on("data", (chunk: Buffer | string) => append(stderr, chunk));
	child.once("error", fail);
	child.once("close", (code) => {
		if (finished) return;
		finished = true;
		options.signal?.removeEventListener("abort", onAbort);
		clearTimeout(timeout); clearTimeout(forceKillTimer);
		if (failure) reject(failure);
		else resolveResult({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
	});
	child.stdin?.once("error", () => undefined);
	child.stdin?.end();
});
