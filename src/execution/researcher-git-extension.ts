/**
 * Read-only Git inspection extension installed automatically for researcher
 * subagents so they can inspect diffs, commits, history, and status without
 * exposing a general shell.
 */

import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RESEARCHER_GIT_TOOL_NAME, runReadOnlyGit } from "./git-read.ts";

const GitReadParams = Type.Object({
	args: Type.Array(Type.String(), {
		minItems: 1,
		description:
			'Git arguments starting with a read-only subcommand (e.g. ["diff", "HEAD^1..HEAD"], ["show", "--stat", "HEAD"], ["log", "-n", "10", "--oneline"], ["status", "--short"]).',
	}),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory relative to the session cwd (or absolute). Use this instead of git -C.",
		}),
	),
});

export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: RESEARCHER_GIT_TOOL_NAME,
		label: "Git Read",
		description: [
			"Run strictly read-only Git inspection queries in a shell-free environment.",
			"Allowed subcommands: diff, show, log, status, blame, annotate, rev-parse, rev-list, merge-base, ls-files, ls-tree, cat-file, describe, name-rev, shortlog, grep, diff-tree, diff-files, diff-index, for-each-ref, show-ref, count-objects, cherry, range-diff, plus read-only modes of branch (--show-current, --list, -a/-r/-v), tag (--list), stash (list/show), worktree (list), reflog (show/exists), remote (-v/show/get-url), notes (list/show), and submodule (status/summary).",
			'Examples: { args: ["diff", "HEAD^1..HEAD"] }, { args: ["log", "-n", "10", "--oneline"] }, { args: ["status", "--short"] }.',
		].join(" "),
		promptSnippet: "Run read-only Git inspection queries (diff, show, log, status, blame, ls-files, rev-parse)",
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: GitReadParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const cwd = resolve(ctx.cwd, params.cwd ?? ".");
			const text = await runReadOnlyGit({ args: params.args, cwd, signal });
			return {
				content: [{ type: "text", text }],
				details: undefined,
			};
		},
	});
}
