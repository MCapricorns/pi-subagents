/** Strictly read-only Git inspection runner for researcher subagents (shell-free, allowlisted, bounded). */
import { stat } from "node:fs/promises";
import { errorMessage } from "../configuration/config.ts";
import { commandFailure, PLATFORM_GIT_CONFIG, runCommand, SANITIZED_GIT_ENV, type CommandResult, type CommandRunner } from "../isolation/git-command.ts";

export const RESEARCHER_GIT_TOOL_NAME = "git_read";
const GIT_READ_TIMEOUT_MS = 30_000;
const GIT_READ_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const GIT_READ_MAX_LINES = 2_000;
const GIT_READ_MAX_BYTES = 50 * 1024;
const SANITIZED_READ_GIT_ENV: Readonly<Record<string, string | undefined>> = { ...SANITIZED_GIT_ENV, GIT_PAGER: "cat", PAGER: "cat" };

const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(" "));
const DIFF_CAPABLE = wordSet("diff show log diff-tree diff-files diff-index range-diff");
const UNCONDITIONAL = new Set([...DIFF_CAPABLE, ..."status blame annotate rev-parse rev-list merge-base ls-files ls-tree cat-file describe name-rev shortlog grep for-each-ref show-ref count-objects cherry".split(" ")]);
const ALWAYS_BLOCKED_FLAGS = ["--output", "--ext-diff", "--textconv", "--exec", "--paginate", "--open-files-in-pager"];
// Exact long options that merely prefix a blocked one (`--text` vs `--textconv`).
const SAFE_EXACT_FLAGS = wordSet("--text");
/** Git's parse-options accepts any unique prefix of a long option (`--open=sh`), so block every abbreviation too. */
function isBlockedLongFlag(arg: string): boolean {
	if (!arg.startsWith("--")) return false;
	const name = arg.split("=", 1)[0]!;
	return name.length > 2 && !SAFE_EXACT_FLAGS.has(name) && ALWAYS_BLOCKED_FLAGS.some((flag) => flag.startsWith(name));
}
// `opt` flags take an optional value only as `--flag=value` and never consume the next argument.
const FLAG_MODES = {
	branch: {
		bool: wordSet("-a --all -r --remotes -v -vv --verbose -q --quiet -l --list --show-current --no-abbrev --no-column --no-color --omit-empty -i --ignore-case"),
		opt: wordSet("--abbrev --column --color"),
		val: wordSet("--sort --format --contains --no-contains --merged --no-merged --points-at"),
	},
	tag: {
		bool: wordSet("-l --list -i --ignore-case --no-column --no-color --omit-empty"),
		opt: wordSet("--column --color"),
		val: wordSet("--sort --format --contains --no-contains --merged --no-merged --points-at"),
	},
};
const FIRST_ARG_RULES: Record<string, { allowed: readonly string[]; optional?: boolean; allowFlag?: boolean; leadingFlags?: ReadonlySet<string>; blockedAfterFlag?: ReadonlySet<string>; message: (first: string | undefined) => string }> = {
	stash: { allowed: ["list", "show"], message: () => 'git_read only allows "git stash list" or "git stash show".' },
	worktree: { allowed: ["list"], message: () => 'git_read only allows "git worktree list".' },
	reflog: { allowed: ["show", "exists"], optional: true, allowFlag: true, blockedAfterFlag: wordSet("expire delete drop write"), message: (f) => `git_read only allows "git reflog show" or "git reflog exists"; "${f}" is not allowed.` },
	remote: { allowed: ["show", "get-url"], optional: true, leadingFlags: wordSet("-v --verbose"), message: (f) => `git_read only allows "git remote", "git remote -v", "git remote show", or "git remote get-url"; "${f}" is not allowed.` },
	notes: { allowed: ["list", "show", "get-ref"], optional: true, allowFlag: true, blockedAfterFlag: wordSet("add copy append edit merge remove prune"), message: (f) => `git_read only allows "git notes list", "git notes show", or "git notes get-ref"; "${f}" is not allowed.` },
	submodule: { allowed: ["status", "summary"], message: () => 'git_read only allows "git submodule status" or "git submodule summary".' },
};

function validateFlagValueMode(subcommand: "branch" | "tag", rest: readonly string[]): void {
	const { bool, opt, val } = FLAG_MODES[subcommand];
	let listMode = false, expectValue = false, afterDoubleDash = false;
	for (const arg of rest) {
		if (expectValue) { expectValue = false; continue; }
		if (!afterDoubleDash && arg === "--") { afterDoubleDash = true; continue; }
		if (!afterDoubleDash && arg.startsWith("-")) {
			const eq = arg.indexOf("="), flagName = eq >= 0 ? arg.slice(0, eq) : arg;
			if (bool.has(arg)) { if (arg === "-l" || arg === "--list") listMode = true; continue; }
			if (opt.has(flagName)) continue;
			// `git tag -n[<num>]` takes its count only attached and implies list mode.
			if (subcommand === "tag" && /^-n\d*$/u.test(arg)) { listMode = true; continue; }
			if (val.has(flagName)) { if (eq < 0) expectValue = true; continue; }
			throw new Error(`git_read does not allow flag "${arg}" with "git ${subcommand}".`);
		}
		if (!listMode) throw new Error(`git_read only allows read-only listing for "git ${subcommand}" (use --list or --show-current instead of positional creation/mutation arguments).`);
	}
}

/** Validate caller arguments and build the hardened full `git` argv list. */
export function buildReadOnlyGitArgs(args: readonly string[]): string[] {
	if (!Array.isArray(args) || args.length === 0) throw new Error('Provide a non-empty Git argument list starting with the subcommand (for example ["diff", "HEAD^1..HEAD"]).');
	for (const arg of args) if (typeof arg !== "string" || arg.includes("\0")) throw new Error("Git arguments must be strings without NUL bytes.");
	const subcommand = args[0]!;
	if (subcommand.length === 0 || subcommand.startsWith("-")) {
		throw new Error('Pass the git subcommand first (for example ["diff", "HEAD^1..HEAD"]); use the cwd parameter instead of -C and omit global git flags.');
	}
	const isFlagMode = subcommand === "branch" || subcommand === "tag";
	const firstArgRule = Object.hasOwn(FIRST_ARG_RULES, subcommand) ? FIRST_ARG_RULES[subcommand] : undefined;
	if (!UNCONDITIONAL.has(subcommand) && !isFlagMode && !firstArgRule) {
		throw new Error(`git_read only permits read-only git inspection; subcommand "${subcommand}" is not allowed.`);
	}
	const rest = args.slice(1);
	for (const arg of rest) {
		if (arg === "--") break;
		if (!arg.startsWith("-")) continue;
		if (isBlockedLongFlag(arg)) {
			throw new Error(`git_read blocks flag "${arg}" because it writes files or executes external helpers.`);
		}
		if (subcommand === "grep" && !arg.startsWith("--") && arg.includes("O")) {
			throw new Error(`git_read blocks flag "${arg}" with "git grep" because -O opens a pager/editor.`);
		}
	}
	if (isFlagMode) validateFlagValueMode(subcommand, rest);
	else if (firstArgRule) {
		// Skip leading verbosity flags so `remote -v update` is still checked against the sub-mode allowlist.
		let start = 0;
		while (start < rest.length && firstArgRule.leadingFlags?.has(rest[start]!)) start++;
		const first = rest[start];
		const ok = (first === undefined && firstArgRule.optional)
			|| (first !== undefined && ((firstArgRule.allowFlag && first.startsWith("-")) || firstArgRule.allowed.includes(first)));
		if (!ok) throw new Error(firstArgRule.message(first));
		if (first?.startsWith("-") && firstArgRule.blockedAfterFlag) {
			for (const arg of rest) {
				if (arg === "--") break;
				if (!arg.startsWith("-") && firstArgRule.blockedAfterFlag.has(arg)) throw new Error(firstArgRule.message(arg));
			}
		}
	}
	const globals = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "core.pager=cat", "-c", "color.ui=false", ...PLATFORM_GIT_CONFIG];
	const hardening = DIFF_CAPABLE.has(subcommand) || (subcommand === "stash" && rest[0] === "show") ? ["--no-ext-diff", "--no-textconv"] : [];
	return hardening.length > 0 && subcommand === "stash"
		? [...globals, subcommand, rest[0]!, ...hardening, ...rest.slice(1)]
		: [...globals, subcommand, ...hardening, ...rest];
}

export function formatGitReadOutput(raw: string): string {
	if (raw.trim().length === 0) return "(no output)";
	const totalBytes = Buffer.byteLength(raw, "utf8");
	const lines = raw.split(/\r?\n/u);
	if (lines.length <= GIT_READ_MAX_LINES && totalBytes <= GIT_READ_MAX_BYTES) return raw;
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

export async function runReadOnlyGit(options: { args: readonly string[]; cwd: string; signal?: AbortSignal; runner?: CommandRunner }): Promise<string> {
	const gitArgs = buildReadOnlyGitArgs(options.args);
	try {
		if (!(await stat(options.cwd)).isDirectory()) throw new Error(`Working directory is not a directory: ${options.cwd}`);
	} catch (error) { throw new Error(`Cannot access working directory ${options.cwd}: ${errorMessage(error)}`); }
	let result: CommandResult;
	try {
		result = await (options.runner ?? runCommand)("git", gitArgs, {
			cwd: options.cwd, env: SANITIZED_READ_GIT_ENV, timeoutMs: GIT_READ_TIMEOUT_MS,
			maxOutputBytes: GIT_READ_MAX_CAPTURE_BYTES, signal: options.signal,
		});
	} catch (error) {
		const message = errorMessage(error);
		if (message.includes(`exceeded ${GIT_READ_MAX_CAPTURE_BYTES} bytes`)) throw new Error("Git output exceeded 2 MiB; narrow the query with pathspecs, --stat, or -n.");
		throw new Error(`git_read failed: ${message}`);
	}
	if (result.code !== 0) throw commandFailure(`git ${options.args[0]}`, result);
	return formatGitReadOutput(result.stdout.toString("utf8"));
}
