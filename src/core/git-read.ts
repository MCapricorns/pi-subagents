/** Strictly read-only Git inspection runner and researcher child Pi extension (`git_read`). */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errorMessage, truncateUtf8Bytes } from "../storage/fs.ts";
import { commandFailure, GIT_HARDENED_CONFIG, NO_HOOKS_PATH, PLATFORM_GIT_CONFIG, runCommand, SANITIZED_GIT_ENV, type CommandResult, type CommandRunner } from "../storage/git.ts";

export const RESEARCHER_GIT_TOOL_NAME = "git_read";
const TIMEOUT_MS = 30_000, MAX_CAPTURE = 2 * 1024 * 1024, MAX_LINES = 2_000, MAX_BYTES = 50 * 1024;
const READ_ENV: Readonly<Record<string, string | undefined>> = { ...SANITIZED_GIT_ENV, GIT_PAGER: "cat", PAGER: "cat" };
const wordSet = (w: string): ReadonlySet<string> => new Set(w.split(" "));
const DIFF_CAPABLE = wordSet("diff show log diff-tree diff-files diff-index range-diff");
const UNCONDITIONAL = new Set([...DIFF_CAPABLE, ..."status blame annotate rev-parse rev-list merge-base ls-files ls-tree cat-file describe name-rev shortlog grep for-each-ref show-ref count-objects cherry".split(" ")]);
const BLOCKED_LONG = ["--output", "--ext-diff", "--textconv", "--exec", "--paginate", "--open-files-in-pager", "--filters"];
const COMMON_VAL = wordSet("--sort --format --contains --no-contains --merged --no-merged --points-at");
// Signature verification runs gpg/ssh/x509 helpers that repo config can point anywhere: keep it off by default and aim every helper at an impossible child path beneath a regular file (ENOTDIR everywhere, even on +x mounts).
const DISABLED_GPG_PROGRAM = join(NO_HOOKS_PATH, "disabled");
const SIGNATURE_HARDENING = ["-c", "log.showSignature=false", ...["gpg.program", "gpg.ssh.program", "gpg.x509.program"].flatMap((k) => ["-c", `${k}=${DISABLED_GPG_PROGRAM}`])];
const FLAG_MODES = {
	branch: { bool: wordSet("-a --all -r --remotes -v -vv --verbose -q --quiet -l --list --show-current --no-abbrev --no-column --no-color --omit-empty -i --ignore-case"), opt: wordSet("--abbrev --column --color") },
	tag: { bool: wordSet("-l --list -i --ignore-case --no-column --no-color --omit-empty"), opt: wordSet("--column --color") },
};
const FIRST_ARG_RULES: Record<string, { allowed: readonly string[]; optional?: boolean; allowFlag?: boolean; leadingFlags?: ReadonlySet<string>; blockedAfterFlag?: ReadonlySet<string>; message: (f?: string) => string }> = {
	stash: { allowed: ["list", "show"], message: () => 'git_read only allows "git stash list" or "git stash show".' },
	worktree: { allowed: ["list"], message: () => 'git_read only allows "git worktree list".' },
	reflog: { allowed: ["show", "exists"], optional: true, allowFlag: true, blockedAfterFlag: wordSet("expire delete drop write"), message: (f) => `git_read only allows "git reflog show" or "git reflog exists"; "${f}" is not allowed.` },
	remote: { allowed: ["show", "get-url"], optional: true, leadingFlags: wordSet("-v --verbose"), message: (f) => `git_read only allows "git remote", "git remote -v", "git remote show", or "git remote get-url"; "${f}" is not allowed.` },
	notes: { allowed: ["list", "show", "get-ref"], optional: true, allowFlag: true, blockedAfterFlag: wordSet("add copy append edit merge remove prune"), message: (f) => `git_read only allows "git notes list", "git notes show", or "git notes get-ref"; "${f}" is not allowed.` },
	submodule: { allowed: ["status", "summary"], message: () => 'git_read only allows "git submodule status" or "git submodule summary".' },
};

function validateFlagMode(sub: "branch" | "tag", rest: readonly string[]): void {
	const { bool, opt } = FLAG_MODES[sub];
	let listMode = false, expectVal = false, afterDash = false;
	for (const arg of rest) {
		if (expectVal) { expectVal = false; continue; }
		if (!afterDash && arg === "--") { afterDash = true; continue; }
		if (!afterDash && arg.startsWith("-")) {
			const eq = arg.indexOf("="), flag = eq >= 0 ? arg.slice(0, eq) : arg;
			if (bool.has(arg)) { if (arg === "-l" || arg === "--list") listMode = true; continue; }
			if (opt.has(flag)) continue;
			if (sub === "tag" && /^-n\d*$/u.test(arg)) { listMode = true; continue; }
			if (COMMON_VAL.has(flag)) { if (eq < 0) expectVal = true; continue; }
			throw new Error(`git_read does not allow flag "${arg}" with "git ${sub}".`);
		}
		if (!listMode) throw new Error(`git_read only allows read-only listing for "git ${sub}" (use --list or --show-current instead of positional creation/mutation arguments).`);
	}
}

export function buildReadOnlyGitArgs(args: readonly string[]): string[] {
	if (!Array.isArray(args) || !args.length) throw new Error('Provide a non-empty Git argument list starting with the subcommand (for example ["diff", "HEAD^1..HEAD"]).');
	for (const a of args) if (typeof a !== "string" || a.includes("\0")) throw new Error("Git arguments must be strings without NUL bytes.");
	const sub = args[0]!, rest = args.slice(1);
	if (!sub || sub.startsWith("-")) throw new Error('Pass the git subcommand first (for example ["diff", "HEAD^1..HEAD"]); use the cwd parameter instead of -C and omit global git flags.');
	const isFlagMode = sub === "branch" || sub === "tag", rule = Object.hasOwn(FIRST_ARG_RULES, sub) ? FIRST_ARG_RULES[sub] : undefined;
	if (!UNCONDITIONAL.has(sub) && !isFlagMode && !rule) throw new Error(`git_read only permits read-only git inspection; subcommand "${sub}" is not allowed.`);
	for (const arg of rest) {
		if (arg === "--") break;
		if (!arg.startsWith("-")) continue;
		const longName = arg.startsWith("--") ? arg.split("=", 1)[0]! : "";
		if (longName.length > 2 && longName !== "--text" && BLOCKED_LONG.some((f) => f.startsWith(longName))) throw new Error(`git_read blocks flag "${arg}" because it writes files or executes external helpers.`);
		if (sub === "grep" && !arg.startsWith("--") && arg.includes("O")) throw new Error(`git_read blocks flag "${arg}" with "git grep" because -O opens a pager/editor.`);
	}
	if (isFlagMode) validateFlagMode(sub, rest);
	else if (rule) {
		let i = 0; while (i < rest.length && rule.leadingFlags?.has(rest[i]!)) i++;
		const first = rest[i], ok = (first === undefined && rule.optional) || (first !== undefined && ((rule.allowFlag && first.startsWith("-")) || rule.allowed.includes(first)));
		if (!ok) throw new Error(rule.message(first));
		if (first?.startsWith("-") && rule.blockedAfterFlag) for (const a of rest) { if (a === "--") break; if (!a.startsWith("-") && rule.blockedAfterFlag.has(a)) throw new Error(rule.message(a)); }
	}
	const globals = ["--no-pager", "--no-optional-locks", ...GIT_HARDENED_CONFIG, ...SIGNATURE_HARDENING, "-c", "core.pager=cat", "-c", "color.ui=false", ...PLATFORM_GIT_CONFIG];
	if (sub === "stash" && (rest[0] === "show" || rest[0] === "list")) return [...globals, sub, rest[0]!, "--no-ext-diff", "--no-textconv", ...rest.slice(1)];
	if (sub === "reflog" && rest[0] !== "exists") return rest[0] === "show" ? [...globals, sub, "show", "--no-ext-diff", "--no-textconv", ...rest.slice(1)] : [...globals, sub, "--no-ext-diff", "--no-textconv", ...rest];
	if (sub === "remote") {
		let i = 0; while (i < rest.length && FIRST_ARG_RULES.remote!.leadingFlags!.has(rest[i]!)) i++;
		if (rest[i] === "show") {
			const after = rest.slice(i + 1), dash = after.indexOf("--"), flags = dash >= 0 ? after.slice(0, dash) : after;
			return flags.includes("-n") ? [...globals, sub, ...rest] : [...globals, sub, ...rest.slice(0, i + 1), "-n", ...after];
		}
	}
	const harden = DIFF_CAPABLE.has(sub) ? ["--no-ext-diff", "--no-textconv"] : (sub === "blame" || sub === "annotate") ? ["--no-textconv"] : [];
	return [...globals, sub, ...harden, ...rest];
}

export function formatGitReadOutput(raw: string): string {
	if (!raw.trim()) return "(no output)";
	const totalBytes = Buffer.byteLength(raw, "utf8"), lines = raw.split(/\r?\n/u);
	if (lines.length <= MAX_LINES && totalBytes <= MAX_BYTES) return raw;
	const kept: string[] = []; let keptBytes = 0;
	for (const line of lines) {
		const b = Buffer.byteLength(line, "utf8") + (kept.length ? 1 : 0);
		if (kept.length >= MAX_LINES || keptBytes + b > MAX_BYTES) break;
		kept.push(line); keptBytes += b;
	}
	if (kept.length) return `${kept.join("\n")}\n\n[Output truncated to ${kept.length} of ${lines.length} lines (${keptBytes} of ${totalBytes} bytes); narrow with pathspecs, --stat, or -n.]`;
	const clipped = truncateUtf8Bytes(raw, MAX_BYTES);
	return `${clipped.text}\n\n[Output truncated to ${clipped.bytes} bytes of ${totalBytes} bytes; narrow with pathspecs, --stat, or -n.]`;
}

export async function runReadOnlyGit(o: { args: readonly string[]; cwd: string; signal?: AbortSignal; runner?: CommandRunner }): Promise<string> {
	const gitArgs = buildReadOnlyGitArgs(o.args);
	try { if (!(await stat(o.cwd)).isDirectory()) throw new Error(`Working directory is not a directory: ${o.cwd}`); } catch (e) { throw new Error(`Cannot access working directory ${o.cwd}: ${errorMessage(e)}`); }
	let res: CommandResult;
	try { res = await (o.runner ?? runCommand)("git", gitArgs, { cwd: o.cwd, env: READ_ENV, timeoutMs: TIMEOUT_MS, maxOutputBytes: MAX_CAPTURE, signal: o.signal }); }
	catch (e) { const m = errorMessage(e); throw new Error(m.includes(`exceeded ${MAX_CAPTURE} bytes`) ? "Git output exceeded 2 MiB; narrow the query with pathspecs, --stat, or -n." : `git_read failed: ${m}`); }
	if (res.code !== 0) throw commandFailure(`git ${o.args[0]}`, res);
	return formatGitReadOutput(res.stdout.toString("utf8"));
}

export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: RESEARCHER_GIT_TOOL_NAME, label: "Git Read", executionMode: "parallel",
		description: 'Run strictly read-only Git inspection queries in a shell-free environment. Allowed subcommands: diff, show, log, status, blame, annotate, rev-parse, rev-list, merge-base, ls-files, ls-tree, cat-file, describe, name-rev, shortlog, grep, diff-tree, diff-files, diff-index, for-each-ref, show-ref, count-objects, cherry, range-diff, plus read-only modes of branch (--show-current, --list, -a/-r/-v), tag (--list), stash (list/show), worktree (list), reflog (show/exists), remote (-v/show/get-url), notes (list/show), and submodule (status/summary). Examples: { args: ["diff", "HEAD^1..HEAD"] }, { args: ["log", "-n", "10", "--oneline"] }, { args: ["status", "--short"] }.',
		promptSnippet: "Run read-only Git inspection queries (diff, show, log, status, blame, ls-files, rev-parse)",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: Type.Object({
			args: Type.Array(Type.String(), { minItems: 1, description: 'Git arguments starting with a read-only subcommand (e.g. ["diff", "HEAD^1..HEAD"], ["show", "--stat", "HEAD"], ["log", "-n", "10", "--oneline"], ["status", "--short"]).' }),
			cwd: Type.Optional(Type.String({ description: "Optional working directory relative to the session cwd (or absolute). Use this instead of git -C." })),
		}),
		async execute(_id, p, signal, _upd, ctx) { return { content: [{ type: "text", text: await runReadOnlyGit({ args: p.args, cwd: resolve(ctx.cwd, p.cwd ?? "."), signal }) }], details: undefined }; },
	});
}
