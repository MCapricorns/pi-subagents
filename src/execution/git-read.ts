/**
 * Strictly read-only Git inspection runner for researcher subagents.
 *
 * Enforces a shell-free spawn, an explicit subcommand allowlist, flag
 * validation to block file writes (--output) and external helpers
 * (--ext-diff, --textconv, -c, pager hooks), and bounded output.
 */

import { stat } from "node:fs/promises";
import { errorMessage } from "../configuration/config.ts";
import { runCommand, type CommandResult, type CommandRunner } from "../isolation/git-command.ts";

export const RESEARCHER_GIT_TOOL_NAME = "git_read";

const GIT_READ_TIMEOUT_MS = 30_000;
const GIT_READ_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const GIT_READ_MAX_LINES = 2_000;
const GIT_READ_MAX_BYTES = 50 * 1024;
const GIT_READ_ERROR_MAX_CHARS = 8_000;

const SANITIZED_READ_GIT_ENV: Readonly<Record<string, string | undefined>> = {
	GIT_DIR: undefined,
	GIT_WORK_TREE: undefined,
	GIT_INDEX_FILE: undefined,
	GIT_COMMON_DIR: undefined,
	GIT_OBJECT_DIRECTORY: undefined,
	GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
	GIT_PREFIX: undefined,
	GIT_DIFF_OPTS: undefined,
	GIT_EXTERNAL_DIFF: undefined,
	GIT_PAGER: "cat",
	PAGER: "cat",
	GIT_TERMINAL_PROMPT: "0",
};

const DIFF_CAPABLE_SUBCOMMANDS = new Set([
	"diff",
	"show",
	"log",
	"diff-tree",
	"diff-files",
	"diff-index",
	"range-diff",
]);

const UNCONDITIONAL_READ_ONLY_SUBCOMMANDS = new Set([
	...DIFF_CAPABLE_SUBCOMMANDS,
	"status",
	"blame",
	"annotate",
	"rev-parse",
	"rev-list",
	"merge-base",
	"ls-files",
	"ls-tree",
	"cat-file",
	"describe",
	"name-rev",
	"shortlog",
	"grep",
	"for-each-ref",
	"show-ref",
	"count-objects",
	"cherry",
]);

const CONDITIONAL_SUBCOMMANDS = new Set([
	"branch",
	"tag",
	"stash",
	"worktree",
	"reflog",
	"remote",
	"notes",
	"submodule",
]);

const ALWAYS_BLOCKED_FLAGS = new Set([
	"--output",
	"--ext-diff",
	"--textconv",
	"--exec",
	"--paginate",
	"--open-files-in-pager",
]);

const ALWAYS_BLOCKED_FLAG_PREFIXES = [
	"--output=",
	"--exec=",
	"--open-files-in-pager=",
];

const BRANCH_BOOLEAN_FLAGS = new Set([
	"-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
	"-q", "--quiet", "-l", "--list", "--show-current",
	"--no-abbrev", "--no-column", "--no-color", "--omit-empty",
	"-i", "--ignore-case",
]);

const BRANCH_VALUE_FLAGS = new Set([
	"--abbrev", "--column", "--color", "--sort", "--format",
	"--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
]);

const TAG_BOOLEAN_FLAGS = new Set([
	"-l", "--list", "-i", "--ignore-case", "--no-column", "--no-color", "--omit-empty",
]);

const TAG_VALUE_FLAGS = new Set([
	"-n", "--column", "--color", "--sort", "--format",
	"--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
]);

function validateFlagValueMode(
	subcommand: "branch" | "tag",
	rest: readonly string[],
	booleanFlags: ReadonlySet<string>,
	valueFlags: ReadonlySet<string>,
): void {
	let listMode = false;
	let expectValue = false;
	let afterDoubleDash = false;

	for (const arg of rest) {
		if (expectValue) {
			expectValue = false;
			continue;
		}
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) {
			const eqIndex = arg.indexOf("=");
			const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
			if (booleanFlags.has(arg)) {
				if (arg === "-l" || arg === "--list") listMode = true;
				continue;
			}
			if (valueFlags.has(flagName)) {
				if (eqIndex < 0) expectValue = true;
				continue;
			}
			throw new Error(`git_read does not allow flag "${arg}" with "git ${subcommand}".`);
		}
		if (!listMode) {
			throw new Error(
				`git_read only allows read-only listing for "git ${subcommand}" (use --list or --show-current instead of positional creation/mutation arguments).`,
			);
		}
	}
}

function validateConditionalSubcommand(subcommand: string, rest: readonly string[]): void {
	switch (subcommand) {
		case "branch":
			validateFlagValueMode("branch", rest, BRANCH_BOOLEAN_FLAGS, BRANCH_VALUE_FLAGS);
			return;
		case "tag":
			validateFlagValueMode("tag", rest, TAG_BOOLEAN_FLAGS, TAG_VALUE_FLAGS);
			return;
		case "stash": {
			const action = rest[0];
			if (action !== "list" && action !== "show") {
				throw new Error('git_read only allows "git stash list" or "git stash show".');
			}
			return;
		}
		case "worktree": {
			if (rest[0] !== "list") {
				throw new Error('git_read only allows "git worktree list".');
			}
			return;
		}
		case "reflog": {
			const first = rest[0];
			if (first !== undefined && !first.startsWith("-") && first !== "show" && first !== "exists") {
				throw new Error(`git_read only allows "git reflog show" or "git reflog exists"; "${first}" is not allowed.`);
			}
			return;
		}
		case "remote": {
			const first = rest[0];
			if (first !== undefined && first !== "-v" && first !== "--verbose" && first !== "show" && first !== "get-url") {
				throw new Error(`git_read only allows "git remote", "git remote -v", "git remote show", or "git remote get-url"; "${first}" is not allowed.`);
			}
			return;
		}
		case "notes": {
			const first = rest[0];
			if (first !== undefined && !first.startsWith("-") && first !== "list" && first !== "show" && first !== "get-ref") {
				throw new Error(`git_read only allows "git notes list", "git notes show", or "git notes get-ref"; "${first}" is not allowed.`);
			}
			return;
		}
		case "submodule": {
			const first = rest[0];
			if (first !== "status" && first !== "summary") {
				throw new Error('git_read only allows "git submodule status" or "git submodule summary".');
			}
			return;
		}
	}
}

function validateSharedFlags(subcommand: string, rest: readonly string[]): void {
	for (const arg of rest) {
		if (arg === "--") break;
		if (!arg.startsWith("-")) continue;
		if (ALWAYS_BLOCKED_FLAGS.has(arg) || ALWAYS_BLOCKED_FLAG_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
			throw new Error(`git_read blocks flag "${arg}" because it writes files or executes external helpers.`);
		}
		if (subcommand === "grep" && !arg.startsWith("--") && arg.includes("O")) {
			throw new Error(`git_read blocks flag "${arg}" with "git grep" because -O opens a pager/editor.`);
		}
	}
}

/** Validate caller arguments and build the hardened full `git` argv list. */
export function buildReadOnlyGitArgs(args: readonly string[]): string[] {
	if (!Array.isArray(args) || args.length === 0) {
		throw new Error('Provide a non-empty Git argument list starting with the subcommand (for example ["diff", "HEAD^1..HEAD"]).');
	}
	for (const arg of args) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new Error("Git arguments must be strings without NUL bytes.");
		}
	}
	const subcommand = args[0]!;
	if (subcommand.length === 0 || subcommand.startsWith("-")) {
		throw new Error(
			'Pass the git subcommand first (for example ["diff", "HEAD^1..HEAD"]); use the cwd parameter instead of -C and omit global git flags.',
		);
	}
	if (!UNCONDITIONAL_READ_ONLY_SUBCOMMANDS.has(subcommand) && !CONDITIONAL_SUBCOMMANDS.has(subcommand)) {
		throw new Error(`git_read only permits read-only git inspection; subcommand "${subcommand}" is not allowed.`);
	}
	const rest = args.slice(1);
	validateSharedFlags(subcommand, rest);
	if (CONDITIONAL_SUBCOMMANDS.has(subcommand)) {
		validateConditionalSubcommand(subcommand, rest);
	}

	const hardenedGlobals = [
		"--no-pager",
		"--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "diff.external=",
		"-c", "core.pager=cat",
		"-c", "color.ui=false",
		...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
	];
	const subcommandHardening =
		DIFF_CAPABLE_SUBCOMMANDS.has(subcommand) || (subcommand === "stash" && rest[0] === "show")
			? ["--no-ext-diff", "--no-textconv"]
			: [];
	if (subcommandHardening.length > 0 && subcommand === "stash") {
		return [...hardenedGlobals, subcommand, rest[0]!, ...subcommandHardening, ...rest.slice(1)];
	}
	return [...hardenedGlobals, subcommand, ...subcommandHardening, ...rest];
}

export function formatGitReadOutput(raw: string): string {
	if (raw.trim().length === 0) return "(no output)";
	const totalBytes = Buffer.byteLength(raw, "utf8");
	const lines = raw.split(/\r?\n/u);
	if (lines.length <= GIT_READ_MAX_LINES && totalBytes <= GIT_READ_MAX_BYTES) {
		return raw;
	}
	const kept: string[] = [];
	let keptBytes = 0;
	for (const line of lines) {
		if (kept.length >= GIT_READ_MAX_LINES) break;
		const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
		if (keptBytes + lineBytes > GIT_READ_MAX_BYTES) break;
		kept.push(line);
		keptBytes += lineBytes;
	}
	if (kept.length === 0) {
		const sliced = Buffer.from(raw, "utf8").subarray(0, GIT_READ_MAX_BYTES).toString("utf8");
		return `${sliced}\n\n[Output truncated to ${GIT_READ_MAX_BYTES} bytes of ${totalBytes} bytes; narrow with pathspecs, --stat, or -n.]`;
	}
	return `${kept.join("\n")}\n\n[Output truncated to ${kept.length} of ${lines.length} lines (${keptBytes} of ${totalBytes} bytes); narrow with pathspecs, --stat, or -n.]`;
}

function formatErrorOutput(result: CommandResult): string {
	const raw = (result.stderr.length > 0 ? result.stderr : result.stdout).toString("utf8").trim();
	if (raw.length <= GIT_READ_ERROR_MAX_CHARS) return raw;
	return `${raw.slice(0, GIT_READ_ERROR_MAX_CHARS - 1)}…`;
}

export async function runReadOnlyGit(options: {
	args: readonly string[];
	cwd: string;
	signal?: AbortSignal;
	runner?: CommandRunner;
}): Promise<string> {
	const gitArgs = buildReadOnlyGitArgs(options.args);
	try {
		const info = await stat(options.cwd);
		if (!info.isDirectory()) throw new Error(`Working directory is not a directory: ${options.cwd}`);
	} catch (error) {
		throw new Error(`Cannot access working directory ${options.cwd}: ${errorMessage(error)}`);
	}

	const runner = options.runner ?? runCommand;
	let result: CommandResult;
	try {
		result = await runner("git", gitArgs, {
			cwd: options.cwd,
			env: SANITIZED_READ_GIT_ENV,
			timeoutMs: GIT_READ_TIMEOUT_MS,
			maxOutputBytes: GIT_READ_MAX_CAPTURE_BYTES,
			signal: options.signal,
		});
	} catch (error) {
		const message = errorMessage(error);
		if (message.includes(`exceeded ${GIT_READ_MAX_CAPTURE_BYTES} bytes`)) {
			throw new Error("Git output exceeded 2 MiB; narrow the query with pathspecs, --stat, or -n.");
		}
		throw new Error(`git_read failed: ${message}`);
	}
	if (result.code !== 0) {
		const detail = formatErrorOutput(result);
		throw new Error(`git ${options.args[0]} failed (exit ${result.code})${detail ? `: ${detail}` : "."}`);
	}
	return formatGitReadOutput(result.stdout.toString("utf8"));
}
