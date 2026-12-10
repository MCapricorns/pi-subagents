import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
	createWorktreeIsolation,
	removeWorktreeGroup,
	runCommand,
	type CommandRunner,
	type WorktreeIsolation,
} from "../src/storage/git.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
	return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function withRepo(
	run: (repository: string, tempBaseDir: string, track: (w: WorktreeIsolation) => WorktreeIsolation) => Promise<void>,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-worktree-git-config-"));
	const repository = join(root, "repository");
	const tempBaseDir = join(root, "worktrees");
	const tracked: WorktreeIsolation[] = [];
	try {
		await mkdir(repository);
		await git(repository, "init");
		await git(repository, "config", "user.name", "Git Config Test");
		await git(repository, "config", "user.email", "gitconfig@example.invalid");
		await git(repository, "config", "core.autocrlf", "false");
		await writeFile(join(repository, ".gitignore"), "node_modules/\n");
		await writeFile(join(repository, "tracked.txt"), "initial\n");
		await git(repository, "add", ".");
		await git(repository, "commit", "-m", "Initial commit");
		await run(repository, tempBaseDir, (w) => {
			tracked.push(w);
			return w;
		});
	} finally {
		try {
			for (const worktree of tracked) await worktree.discard().catch(() => undefined);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}

describe("worktree Git config, symlink ignore, longpaths, and prune handling", () => {
	it("integrates a worker's new file at the correct path despite diff.noprefix=true and color.ui=always", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			await git(repository, "config", "diff.noprefix", "true");
			await git(repository, "config", "color.ui", "always");

			const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir }));
			const targetRel = join("nested", "created-by-worker.txt");
			await mkdir(join(worktree.cwd, "nested"), { recursive: true });
			await writeFile(join(worktree.cwd, targetRel), "created under noprefix and color\n");

			const result = await worktree.finalize();
			assert.deepEqual(result, {
				status: "integrated",
				integrated: true,
				hadChanges: true,
			});
			assert.equal(
				await readFile(join(repository, targetRel), "utf8"),
				"created under noprefix and color\n",
			);
			assert.equal(existsSync(worktree.tempDir), false);
		});
	});

	it("removes node_modules link when git check-ignore in the worktree does not ignore the link", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			const pkgDir = join(repository, "node_modules", "sample-pkg");
			await mkdir(pkgDir, { recursive: true });
			await writeFile(join(pkgDir, "index.js"), "export const ok = true;\n");

			let worktreeCheckIgnoreCalled = false;
			const runner: CommandRunner = async (command, args, options) => {
				if (
					command === "git" &&
					args.includes("check-ignore") &&
					options.cwd !== repository
				) {
					worktreeCheckIgnoreCalled = true;
					return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
				}
				return runCommand(command, args, options);
			};

			const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir, runner }));
			assert.equal(worktreeCheckIgnoreCalled, true);
			assert.equal(existsSync(join(worktree.worktreePath, "node_modules")), false);
			assert.equal(existsSync(join(pkgDir, "index.js")), true);

			const result = await worktree.finalize();
			assert.deepEqual(result, {
				status: "no_changes",
				integrated: false,
				hadChanges: false,
			});
		});
	});

	it("passes -c core.longpaths=true on win32 to all git invocations including setup, diff, apply, and rollback", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			const pkgDir = join(repository, "node_modules", "sample-pkg");
			await mkdir(pkgDir, { recursive: true });
			await writeFile(join(pkgDir, "index.js"), "export const ok = true;\n");

			const recordedArgs: Array<readonly string[]> = [];
			const runner: CommandRunner = async (command, args, options) => {
				if (command === "git") recordedArgs.push(args);
				return runCommand(command, args, options);
			};

			const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir, runner }));
			await writeFile(join(worktree.cwd, "tracked.txt"), "updated\n");
			const result = await worktree.finalize();
			assert.equal(result.status, "integrated");

			assert.ok(recordedArgs.length > 0);
			// Every invocation also carries the command-execution hardening. Hooks must be redirected through an existing regular
			// file: an empty core.hooksPath only moves Git's hook probe to the filesystem root instead of switching hooks off.
			const assertHardened = (args: readonly string[]) => {
				const argv = args.join(" ");
				assert.ok(args.includes("core.fsmonitor=false"), `${argv}: core.fsmonitor is switched off`);
				assert.ok(args.includes("--no-optional-locks"), `${argv}: optional locks are skipped`);
				assert.ok(args.includes("diff.external="), `${argv}: diff.external is overridden`);
				assert.ok(args.includes("merge.default=text"), `${argv}: merge.default is neutralized`);
				const hooksPath = args.find((a) => a.startsWith("core.hooksPath="))?.slice("core.hooksPath=".length);
				assert.ok(hooksPath, `${argv}: core.hooksPath is overridden`);
				assert.equal(statSync(hooksPath!).isFile(), true, `${argv}: core.hooksPath passes through a regular file, so no hook path can exist`);
			};
			for (const args of recordedArgs) {
				if (process.platform === "win32") {
					assert.equal(args[0], "-c");
					assert.equal(args[1], "core.longpaths=true");
				} else {
					assert.notEqual(args[1], "core.longpaths=true");
				}
				assertHardened(args);
			}

			// Verify rollback `worktree remove` also receives the same platform prefix.
			const rollbackArgs: Array<readonly string[]> = [];
			const failingRunner: CommandRunner = async (command, args, options) => {
				if (command === "git") {
					rollbackArgs.push(args);
					if (args.includes("worktree") && args.includes("add")) {
						await runCommand(command, args, options);
						throw new Error("simulated failure after worktree add");
					}
				}
				return runCommand(command, args, options);
			};
			await assert.rejects(
				createWorktreeIsolation(repository, { tempBaseDir, runner: failingRunner }),
				/simulated failure after worktree add/,
			);
			const rollbackRemove = rollbackArgs.find(
				(args) => args.includes("worktree") && args.includes("remove"),
			);
			assert.ok(rollbackRemove, "expected rollback worktree remove invocation");
			if (process.platform === "win32") {
				assert.equal(rollbackRemove[0], "-c");
				assert.equal(rollbackRemove[1], "core.longpaths=true");
			} else {
				assert.notEqual(rollbackRemove[1], "core.longpaths=true");
			}
			assertHardened(rollbackRemove);
		});
	});

	it("never runs a hook or external diff driver planted in the shared .git/config", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			// Linked worktrees share this config, so a child agent can plant these keys. Each script only touches a marker file.
			const toGitPath = (p: string) => p.replaceAll("\\", "/");
			const hooksDir = join(tempBaseDir, "planted-hooks"), marker = join(tempBaseDir, "planted-command-ran.txt");
			await mkdir(hooksDir, { recursive: true });
			const externalDiff = join(tempBaseDir, "planted-external-diff.sh");
			for (const script of [join(hooksDir, "post-index-change"), join(hooksDir, "post-checkout"), externalDiff]) {
				await writeFile(script, `#!/bin/sh\n: > "${toGitPath(marker)}"\nexit 0\n`);
				await chmod(script, 0o755);
			}
			await git(repository, "config", "core.hooksPath", toGitPath(hooksDir));
			await git(repository, "config", "diff.external", toGitPath(externalDiff));

			// Control: without the hardening, both planted commands run during ordinary work in this checkout.
			await writeFile(join(repository, "scratch.txt"), "control\n");
			await git(repository, "add", "-N", "scratch.txt");
			assert.equal(existsSync(marker), true, "control: a plain git add runs the planted post-index-change hook");
			await rm(marker, { force: true });
			await git(repository, "diff", "--", "scratch.txt");
			assert.equal(existsSync(marker), true, "control: a plain git diff runs the planted external diff driver");
			await rm(marker, { force: true });

			const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir }));
			await writeFile(join(worktree.cwd, "by-worker.txt"), "worker edit\n");
			const result = await worktree.finalize();
			assert.deepEqual(result, { status: "integrated", integrated: true, hadChanges: true });
			assert.equal(await readFile(join(repository, "by-worker.txt"), "utf8"), "worker edit\n");
			assert.equal(existsSync(marker), false, "no planted command ran during baseline capture, worktree add, diff, apply, or rollback");
		});
	});

	it("treats git worktree prune failure as non-fatal once tempDir is deleted", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			const runner: CommandRunner = async (command, args, options) => {
				if (command === "git" && args.includes("worktree") && args.includes("prune")) {
					return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("prune failed") };
				}
				return runCommand(command, args, options);
			};

			const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir, runner }));
			await writeFile(join(worktree.cwd, "new-file.txt"), "hello\n");

			const result = await worktree.finalize();
			assert.deepEqual(result, {
				status: "integrated",
				integrated: true,
				hadChanges: true,
			});
			assert.equal(existsSync(worktree.tempDir), false);
			assert.equal(await readFile(join(repository, "new-file.txt"), "utf8"), "hello\n");

			// Direct removeWorktreeGroup call with missing tempDir and failing prune returns undefined.
			const directError = await removeWorktreeGroup(
				{
					originalRoot: repository,
					tempDir: join(tempBaseDir, "already-gone"),
					worktreePath: join(tempBaseDir, "already-gone", "worktree"),
				},
				runner,
			);
			assert.equal(directError, undefined);
		});
	});

	it("integrates despite diff.suppressBlankEmpty, diff.context=0, missing diff.orderFile, and leaked GIT_* env", async () => {
		await withRepo(async (repository, tempBaseDir, track) => {
			await writeFile(join(repository, "tracked.txt"), "line 1\n\nline 3\n");
			await git(repository, "add", "tracked.txt");
			await git(repository, "commit", "-m", "Add blank line");
			await git(repository, "config", "diff.suppressBlankEmpty", "true");
			await git(repository, "config", "diff.context", "0");
			await git(repository, "config", "diff.orderFile", "no-such-orderfile.txt");

			const prevDiffOpts = process.env.GIT_DIFF_OPTS;
			const prevGitDir = process.env.GIT_DIR;
			process.env.GIT_DIFF_OPTS = "-u0";
			process.env.GIT_DIR = join(repository, "nonexistent.git");
			try {
				const worktree = track(await createWorktreeIsolation(repository, { tempBaseDir }));
				await writeFile(join(worktree.cwd, "tracked.txt"), "line 1\n\nline 3 updated\n");
				const result = await worktree.finalize();
				assert.deepEqual(result, { status: "integrated", integrated: true, hadChanges: true });
				assert.equal(await readFile(join(repository, "tracked.txt"), "utf8"), "line 1\n\nline 3 updated\n");
			} finally {
				if (prevDiffOpts === undefined) delete process.env.GIT_DIFF_OPTS;
				else process.env.GIT_DIFF_OPTS = prevDiffOpts;
				if (prevGitDir === undefined) delete process.env.GIT_DIR;
				else process.env.GIT_DIR = prevGitDir;
			}
		});
	});
});
