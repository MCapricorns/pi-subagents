import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildReadOnlyGitArgs,
	formatGitReadOutput,
	runReadOnlyGit,
} from "../src/core/git-read.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

describe("buildReadOnlyGitArgs", () => {
	it("hardens allowed read-only inspection queries", () => {
		const diffArgs = buildReadOnlyGitArgs(["diff", "HEAD^1..HEAD"]);
		assert.ok(diffArgs.includes("--no-pager"));
		assert.ok(diffArgs.includes("--no-optional-locks"));
		assert.ok(diffArgs.includes("diff.external="));
		assert.ok(diffArgs.includes("core.fsmonitor=false"));
		const diffIndex = diffArgs.indexOf("diff");
		assert.deepEqual(diffArgs.slice(diffIndex), ["diff", "--no-ext-diff", "--no-textconv", "HEAD^1..HEAD"]);

		const stashShow = buildReadOnlyGitArgs(["stash", "show", "-p", "stash@{0}"]);
		const stashIndex = stashShow.indexOf("stash");
		assert.deepEqual(stashShow.slice(stashIndex), ["stash", "show", "--no-ext-diff", "--no-textconv", "-p", "stash@{0}"]);

		const stashList = buildReadOnlyGitArgs(["stash", "list", "-p"]);
		assert.deepEqual(stashList.slice(stashList.indexOf("stash")), ["stash", "list", "--no-ext-diff", "--no-textconv", "-p"]);

		const reflogShow = buildReadOnlyGitArgs(["reflog", "show", "-p", "-n", "1"]);
		assert.deepEqual(reflogShow.slice(reflogShow.indexOf("reflog")), ["reflog", "show", "--no-ext-diff", "--no-textconv", "-p", "-n", "1"]);

		const blameArgs = buildReadOnlyGitArgs(["blame", "index.ts"]);
		assert.deepEqual(blameArgs.slice(blameArgs.indexOf("blame")), ["blame", "--no-textconv", "index.ts"]);

		const remoteShow = buildReadOnlyGitArgs(["remote", "-v", "show", "origin"]);
		assert.deepEqual(remoteShow.slice(remoteShow.indexOf("remote")), ["remote", "-v", "show", "-n", "origin"]);
		const remoteShowLocal = buildReadOnlyGitArgs(["remote", "show", "-n", "origin"]);
		assert.equal(remoteShowLocal.filter((a) => a === "-n").length, 1);
		const remoteShowAfterDash = buildReadOnlyGitArgs(["remote", "show", "--", "origin", "-n"]);
		assert.deepEqual(remoteShowAfterDash.slice(remoteShowAfterDash.indexOf("remote")), ["remote", "show", "-n", "--", "origin", "-n"]);

		assert.ok(diffArgs.some((a) => a.startsWith("core.hooksPath=")), "git_read shares core.hooksPath hardening");
		const logArgs = buildReadOnlyGitArgs(["log", "--show-signature", "-n", "1"]);
		assert.ok(logArgs.includes("log.showSignature=false"), "signature display is off by default");
		const hooksPlaceholder = logArgs.find((a) => a.startsWith("core.hooksPath="))!.slice("core.hooksPath=".length);
		for (const key of ["gpg.program", "gpg.ssh.program", "gpg.x509.program"]) {
			const v = logArgs.find((a) => a.startsWith(`${key}=`));
			assert.equal(v?.slice(key.length + 1), join(hooksPlaceholder, "disabled"), `${key} points at an impossible child path beneath the regular-file hooks placeholder`);
			assert.ok(logArgs.indexOf(v!) < logArgs.indexOf("log"), `${key} is a global -c option`);
		}

		for (const valid of [
			["status", "--short"],
			["log", "-n", "10", "--oneline"],
			["show", "HEAD^1:README.md"],
			["blame", "-L", "1,10", "index.ts"],
			["rev-parse", "--abbrev-ref", "HEAD"],
			["ls-files"],
			["grep", "-n", "researcher"],
			["branch"],
			["branch", "--show-current"],
			["branch", "-a", "--contains", "HEAD"],
			["branch", "--list", "feat/*"],
			["tag"],
			["tag", "-l", "v7.*"],
			["tag", "--sort=-creatordate", "--list"],
			["stash", "list"],
			["worktree", "list"],
			["reflog", "show", "-n", "5"],
			["remote", "-v"],
			["notes", "list"],
			["submodule", "status"],
			["diff", "--", "--output"],
			["diff", "--text", "--exit-code", "--output-indicator-new=+"],
			["grep", "--text", "--only-matching", "foo"],
			["branch", "--color", "--list", "feat/*"],
			["branch", "--abbrev=7", "--column", "-v"],
			["tag", "-n", "v7.*"],
			["tag", "-n3", "--sort=-creatordate"],
			["remote", "--verbose"],
			["remote", "-v", "show", "origin"],
			["remote", "get-url", "origin"],
		]) {
			assert.doesNotThrow(() => buildReadOnlyGitArgs(valid), JSON.stringify(valid));
		}
	});

	it("rejects global flags, write subcommands, external helpers, and mutating sub-modes", () => {
		for (const blocked of [
			[],
			["bad\0arg"],
			["-c", "diff.external=sh", "diff"],
			["-C", "..", "status"],
			["--git-dir=.git", "status"],
			["commit", "-m", "x"],
			["reset", "--hard"],
			["checkout", "."],
			["switch", "main"],
			["restore", "."],
			["add", "."],
			["push"],
			["pull"],
			["fetch"],
			["clean", "-fd"],
			["config", "user.name", "evil"],
			["diff", "--output=/tmp/out.patch"],
			["diff", "--output", "/tmp/out.patch"],
			["diff", "--ext-diff"],
			["log", "--textconv"],
			["show", "--exec=sh"],
			["grep", "-O", "vim", "foo"],
			["grep", "-nO", "vim", "foo"],
			["grep", "--open-files-in-pager=sh", "foo"],
			// Git accepts unique long-option prefixes, so abbreviations of blocked flags must fail too.
			["grep", "--open=calc.exe", "foo"],
			["grep", "--op", "foo"],
			["grep", "--textc", "foo"],
			["diff", "--outp=/tmp/out.patch"],
			["diff", "--ext"],
			["log", "--pag"],
			["cat-file", "--filters", "HEAD:README.md"],
			// Optional-value flags never consume the next argument, which stays a creation target.
			["branch", "--color", "evil"],
			["branch", "--abbrev", "evil"],
			["branch", "--column", "evil"],
			["tag", "--column", "v9"],
			["tag", "--color", "v9"],
			["tag", "-nx", "v9"],
			["branch", "new-branch"],
			["branch", "-D", "main"],
			["branch", "--", "new-branch"],
			["tag", "v9.9.9"],
			["tag", "-d", "v1.0.0"],
			["tag", "-v", "v1.0.0"],
			["stash"],
			["stash", "pop"],
			["worktree", "add", "../wt"],
			["worktree", "prune"],
			["reflog", "expire"],
			["reflog", "--all", "delete", "HEAD@{0}"],
			["remote", "add", "origin", "https://example.invalid/repo.git"],
			["remote", "-v", "update"],
			["remote", "--verbose", "-v", "add", "x", "https://example.invalid/repo.git"],
			["remote", "-v", "remove", "origin"],
			["remote", "-v", "set-url", "origin", "https://example.invalid/repo.git"],
			["remote", "-v", "prune", "origin"],
			["notes", "add", "-m", "hi"],
			["notes", "--ref=foo", "add", "-m", "hi"],
			["submodule", "update", "--init"],
		]) {
			assert.throws(() => buildReadOnlyGitArgs(blocked), Error, `Expected rejection for ${JSON.stringify(blocked)}`);
		}
		for (const proto of [["toString"], ["constructor", "x"]]) {
			assert.throws(() => buildReadOnlyGitArgs(proto), /git_read only permits read-only git inspection/u);
		}
	});
});

describe("formatGitReadOutput", () => {
	it("normalizes empty output and truncates oversized diffs cleanly", () => {
		assert.equal(formatGitReadOutput("   \n"), "(no output)");
		assert.equal(formatGitReadOutput("ok\n"), "ok\n");
		const manyLines = Array.from({ length: 2_500 }, (_, i) => `line ${i}`).join("\n");
		const truncatedLines = formatGitReadOutput(manyLines);
		assert.match(truncatedLines, /\[Output truncated to 2000 of 2500 lines/u);
		const wide = "x".repeat(60 * 1024);
		const truncatedBytes = formatGitReadOutput(wide);
		assert.match(truncatedBytes, /\[Output truncated to 51200 bytes/u);
	});

	it("truncates >50 KiB single-line multi-byte UTF-8 without splitting characters into U+FFFD", () => {
		// 51200 % 3 === 2, so slicing raw bytes at 51200 lands mid-character.
		const multiByte = "你".repeat(20_000);
		const truncated = formatGitReadOutput(multiByte);
		assert.equal(truncated.includes("\uFFFD"), false, "no replacement character on UTF-8 boundary");
		assert.match(truncated, /\[Output truncated to 51198 bytes of 60000 bytes/u);

		// 1-byte prefix + 4-byte emoji also lands mid-character at 51200.
		const emojiLine = "a" + "😀".repeat(15_000);
		const truncatedEmoji = formatGitReadOutput(emojiLine);
		assert.equal(truncatedEmoji.includes("\uFFFD"), false, "no replacement character on 4-byte emoji boundary");
		assert.match(truncatedEmoji, /\[Output truncated to 51197 bytes of 60001 bytes/u);
	});
});

describe("runReadOnlyGit", () => {
	it("executes git diff HEAD^1..HEAD against a real repository and rejects aborted signals", async () => {
		const repo = await mkdtemp(join(tmpdir(), "pi-subagents-git-read-"));
		try {
			git(repo, "init");
			git(repo, "config", "user.name", "Test User");
			git(repo, "config", "user.email", "test@example.invalid");
			await writeFile(join(repo, "file.txt"), "first\n", "utf8");
			git(repo, "add", "file.txt");
			git(repo, "commit", "-m", "initial");
			await writeFile(join(repo, "file.txt"), "second\n", "utf8");
			git(repo, "add", "file.txt");
			git(repo, "commit", "-m", "second");

			const diff = await runReadOnlyGit({ args: ["diff", "HEAD^1..HEAD"], cwd: repo });
			assert.match(diff, /-first/u);
			assert.match(diff, /\+second/u);

			const status = await runReadOnlyGit({ args: ["status", "--short"], cwd: repo });
			assert.equal(status, "(no output)");

			await assert.rejects(
				runReadOnlyGit({ args: ["status"], cwd: repo, signal: AbortSignal.abort() }),
				/Command aborted/u,
			);
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});
});
