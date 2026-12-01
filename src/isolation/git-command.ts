/** Bounded, abortable process runner used by Git isolation operations. */

import { spawn } from "node:child_process";
import { terminateProcessTree } from "../execution/process-tree.ts";

interface CommandRunOptions {
	cwd: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	/** Extra environment overrides merged over process.env; undefined deletes an inherited key. */
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
}

export interface CommandResult {
	code: number;
	stdout: Buffer;
	stderr: Buffer;
}

/** Injectable, shell-free command runner used by every Git operation. */
export type CommandRunner = (
	command: string,
	args: readonly string[],
	options: CommandRunOptions,
) => Promise<CommandResult>;

export const GIT_COMMAND_TIMEOUT_MS = 120_000;
const GIT_COMMAND_KILL_GRACE_MS = 2_000;
export const GIT_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const GIT_ERROR_OUTPUT_MAX_CHARS = 8_000;

/** Git environment variables that redirect repository/index discovery or alter
 * diff formatting must not leak from parent hooks/rebases into child git runs. */
export const SANITIZED_GIT_ENV: Readonly<Record<string, string | undefined>> = {
	GIT_DIR: undefined,
	GIT_WORK_TREE: undefined,
	GIT_INDEX_FILE: undefined,
	GIT_COMMON_DIR: undefined,
	GIT_OBJECT_DIRECTORY: undefined,
	GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
	GIT_PREFIX: undefined,
	GIT_DIFF_OPTS: undefined,
	GIT_EXTERNAL_DIFF: undefined,
	GIT_TERMINAL_PROMPT: "0",
};

/** core.longpaths only exists in Git for Windows, and some POSIX builds
 * reject unknown -c core keys, so the flag stays platform-gated. */
export const PLATFORM_GIT_CONFIG: readonly string[] =
	process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

/** Extract bounded stderr/stdout excerpt for Git error reporting. */
export function commandOutputExcerpt(result: CommandResult, maxChars = GIT_ERROR_OUTPUT_MAX_CHARS): string {
	const text = (result.stderr.length > 0 ? result.stderr : result.stdout).toString("utf8").trim();
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars - 1)}…`;
}

function resolveCommandEnv(overrides: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv | undefined {
	if (!overrides) return undefined;
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

/** Default argument-safe runner. Output is bounded before binary patches enter
 * memory, and timeout terminates the complete checkout-filter process tree. */
export const runCommand: CommandRunner = (command, args, options) =>
	new Promise<CommandResult>((resolveResult, reject) => {
		if (options.signal?.aborted) {
			reject(new Error("Command aborted"));
			return;
		}
		const usePosixProcessGroup = process.platform !== "win32";
		const env = resolveCommandEnv(options.env);
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			shell: false,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
			detached: usePosixProcessGroup,
			...(env ? { env } : {}),
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const maxOutputBytes = options.maxOutputBytes ?? GIT_OUTPUT_MAX_BYTES;
		let outputBytes = 0;
		let finished = false;
		let failure: Error | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

		const terminate = (): void => {
			terminateProcessTree(child, false, usePosixProcessGroup);
			if (!forceKillTimer) {
				forceKillTimer = setTimeout(
					() => terminateProcessTree(child, true, usePosixProcessGroup),
					GIT_COMMAND_KILL_GRACE_MS,
				);
				forceKillTimer.unref();
			}
		};
		const fail = (error: Error): void => {
			if (failure || finished) return;
			failure = error;
			terminate();
		};
		const append = (target: Buffer[], chunk: Buffer | string): void => {
			if (failure || finished) return;
			const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			outputBytes += value.length;
			if (outputBytes > maxOutputBytes) {
				fail(new Error(`Command output exceeded ${maxOutputBytes} bytes: ${command}`));
				return;
			}
			target.push(value);
		};
		const onAbort = (): void => fail(new Error("Command aborted"));
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
			timeout = setTimeout(
				() => fail(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`)),
				options.timeoutMs,
			);
			timeout.unref();
		}

		child.stdout?.on("data", (chunk: Buffer | string) => append(stdout, chunk));
		child.stderr?.on("data", (chunk: Buffer | string) => append(stderr, chunk));
		child.once("error", (error) => fail(error));
		child.once("close", (code) => {
			if (finished) return;
			finished = true;
			options.signal?.removeEventListener("abort", onAbort);
			if (timeout) clearTimeout(timeout);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			if (failure) {
				reject(failure);
				return;
			}
			resolveResult({
				code: code ?? 1,
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr),
			});
		});
		child.stdin?.once("error", () => undefined);
		child.stdin?.end();
	});
