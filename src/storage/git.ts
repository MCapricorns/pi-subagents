/** Process-tree termination, bounded Git command runner, and detached Git worktree isolation. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	acquireDirectoryOccupancyLock, comparablePath, createOwnedTempDir, errorMessage, ignore, isPathInside,
	replaceManifestFile, withKeyedQueue, WORKTREE_DIR_PREFIX, type DirectoryOccupancyLock,
} from "./fs.ts";

export type IsolationMode = "shared" | "worktree";
export type WorktreeFinalizationStatus = "integrated" | "no_changes" | "retained";
export interface CommandRunOptions { cwd: string; timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string | undefined>; signal?: AbortSignal }
export interface CommandResult { code: number; stdout: Buffer; stderr: Buffer }
export type CommandRunner = (command: string, args: readonly string[], options: CommandRunOptions) => Promise<CommandResult>;
export interface WorktreeFinalization { status: WorktreeFinalizationStatus; integrated: boolean; hadChanges: boolean; worktreePath?: string; patchPath?: string; error?: string }
export interface WorktreeIsolation {
	readonly originalCwd: string; readonly originalRoot: string; readonly cwd: string;
	readonly worktreePath: string; readonly tempDir: string; readonly patchPath: string; readonly head: string;
	readonly state: "active" | "finalizing" | WorktreeFinalizationStatus;
	discard(): Promise<void>; finalize(): Promise<WorktreeFinalization>;
}
export class WorktreeUnavailableError extends Error {
	readonly reason: "not a Git repository" | "no committed HEAD";
	constructor(reason: "not a Git repository" | "no committed HEAD") { super(`Worktree isolation unavailable: ${reason}.`); this.name = "WorktreeUnavailableError"; this.reason = reason; }
}

const GIT_COMMAND_TIMEOUT_MS = 120_000, GIT_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
export const PLATFORM_GIT_CONFIG: readonly string[] = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
export const SANITIZED_GIT_ENV: Readonly<Record<string, string | undefined>> = {
	GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined,
	GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_PREFIX: undefined,
	GIT_DIFF_OPTS: undefined, GIT_EXTERNAL_DIFF: undefined, GIT_TERMINAL_PROMPT: "0",
};
const activeWorktreeLocks = new Map<string, DirectoryOccupancyLock>();

export function terminateProcessTree(proc: ChildProcess, force: boolean, processGroup = false): void {
	if (proc.exitCode != null || proc.signalCode != null) return;
	const sig = force ? "SIGKILL" : "SIGTERM", direct = () => { try { proc.kill(sig); } catch {} };
	if (process.platform === "win32" && proc.pid !== undefined) {
		let fellBack = false;
		const fallback = () => { if (!fellBack && proc.exitCode == null && proc.signalCode == null) { fellBack = true; direct(); } };
		try {
			const k = spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
			k.once("error", fallback); k.once("close", (c) => { if (c !== 0) fallback(); });
		} catch { fallback(); }
		return;
	}
	if (processGroup && proc.pid !== undefined) { try { process.kill(-proc.pid, sig); return; } catch {} }
	direct();
}

export function commandFailure(action: string, res: CommandResult): Error {
	const raw = (res.stderr.length ? res.stderr : res.stdout).toString("utf8").trim();
	return new Error(`${action} failed (exit ${res.code})${raw ? `: ${raw.length <= 8_000 ? raw : raw.slice(0, 7_999) + "…"}` : "."}`);
}

export const runCommand: CommandRunner = (command, args, options) => new Promise((resolveRes, reject) => {
	if (options.signal?.aborted) { reject(new Error("Command aborted")); return; }
	const useGroup = process.platform !== "win32";
	const env = options.env ? { ...process.env } : undefined;
	if (env && options.env) for (const [k, v] of Object.entries(options.env)) if (v === undefined) delete env[k]; else env[k] = v;
	const child = spawn(command, [...args], { cwd: options.cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: useGroup, ...(env ? { env } : {}) });
	const stdout: Buffer[] = [], stderr: Buffer[] = [], max = options.maxOutputBytes ?? GIT_OUTPUT_MAX_BYTES;
	let bytes = 0, done = false, failure: Error | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined, forceKill: ReturnType<typeof setTimeout> | undefined;
	const fail = (err: Error) => {
		if (failure || done) return;
		failure = err; terminateProcessTree(child, false, useGroup);
		forceKill ??= setTimeout(() => terminateProcessTree(child, true, useGroup), 2_000); forceKill.unref();
	};
	const push = (dst: Buffer[], c: Buffer | string) => {
		if (failure || done) return;
		const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
		if ((bytes += b.length) > max) fail(new Error(`Command output exceeded ${max} bytes: ${command}`)); else dst.push(b);
	};
	const onAbort = () => fail(new Error("Command aborted"));
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutMs && options.timeoutMs > 0) { timeout = setTimeout(() => fail(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`)), options.timeoutMs); timeout.unref(); }
	const finish = (code: number | null) => {
		if (done) return;
		done = true; options.signal?.removeEventListener("abort", onAbort); clearTimeout(timeout); clearTimeout(forceKill);
		if (failure) reject(failure); else resolveRes({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
	};
	child.stdout?.on("data", (c: Buffer | string) => push(stdout, c));
	child.stderr?.on("data", (c: Buffer | string) => push(stderr, c));
	child.once("error", (err) => { fail(err); if (child.pid === undefined) finish(null); });
	child.once("close", finish);
	child.stdin?.once("error", ignore); child.stdin?.end();
});

export function releaseWorktreeLock(tempDir: string): void {
	const k = comparablePath(tempDir), l = activeWorktreeLocks.get(k);
	if (l) { activeWorktreeLocks.delete(k); l.release(); }
}
const withRepoLock = <T>(root: string, op: () => Promise<T>): Promise<T> => withKeyedQueue(`repo:${comparablePath(root)}`, op);
// Linked worktrees share the main repo's .git/config, so a child agent can plant core.fsmonitor / core.hooksPath /
// diff.external / merge.default there to make OUR later git calls run its commands in the parent process. Neutralize all
// four on every invocation (and skip optional locks), shared with researcher's read-only git_read in core/git-read.ts:
// - Hooks resolve to `<core.hooksPath>/<name>`. An empty value is not "off": Git then probes `<filesystem root>/<name>`
//   (its own install root on Windows), which a same-user process can plant in root containers or user-local Git installs.
//   Pointing the lookup through this module — a regular file — leaves no hook path that can ever exist.
// - An empty diff.external is not "off" either (Git 2.56 still tries to spawn the empty driver and fails), so every diff
//   here must keep passing --no-ext-diff, which is the real guard.
// - `merge.default=text` neutralizes planted default merge drivers during `git apply --3way`.
// - Deliberately not covered: filter.<name>.* clean/smudge drivers (e.g. Git LFS) and explicit `.gitattributes` merge
//   drivers stay honored, because disabling them would corrupt checkouts that rely on them.
const NO_HOOKS_PATH = fileURLToPath(import.meta.url);
export const GIT_HARDENED_CONFIG = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NO_HOOKS_PATH}`, "-c", "diff.external=", "-c", "merge.default=text"] as const;
const invokeGit = (runner: CommandRunner, cwd: string, args: readonly string[], env?: Record<string, string>) =>
	runner("git", [...PLATFORM_GIT_CONFIG, ...GIT_HARDENED_CONFIG, "--no-optional-locks", ...args], {
		cwd, env: { ...SANITIZED_GIT_ENV, ...env }, timeoutMs: GIT_COMMAND_TIMEOUT_MS, maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
	});
async function runGit(runner: CommandRunner, cwd: string, args: readonly string[], action: string, env?: Record<string, string>): Promise<CommandResult> {
	let r: CommandResult;
	try { r = await invokeGit(runner, cwd, args, env); } catch (e) { throw new Error(`${action} failed: ${errorMessage(e)}`); }
	if (r.code !== 0) throw commandFailure(action, r);
	return r;
}
async function withStagedIndex<T>(runner: CommandRunner, root: string, idx: string, prep: (env: Record<string, string>) => Promise<void>, action: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
	const env = { GIT_INDEX_FILE: idx };
	try { await prep(env); await runGit(runner, root, ["-c", "core.safecrlf=false", "add", "-A", "--", "."], action, env); return await fn(env); }
	finally { await rm(idx, { force: true }).catch(ignore); }
}

async function removeGroupUnlocked(p: { originalRoot?: string; tempDir: string; worktreePath: string }, runner: CommandRunner = runCommand): Promise<string | undefined> {
	releaseWorktreeLock(p.tempDir);
	let rmWtErr: string | undefined;
	if (p.originalRoot && existsSync(p.worktreePath)) {
		try { await runGit(runner, p.originalRoot, ["worktree", "remove", "--force", p.worktreePath], `Removing isolated worktree ${p.worktreePath}`); }
		catch (e) { rmWtErr = errorMessage(e); }
	}
	try { await rm(p.tempDir, { recursive: true, force: true }); }
	catch (e) { const m = errorMessage(e); return rmWtErr ? `${rmWtErr}; removing temporary directory failed: ${m}` : `Removing temporary directory failed: ${m}`; }
	if (!p.originalRoot) return undefined;
	try { await runGit(runner, p.originalRoot, ["worktree", "prune"], `Pruning Git worktree metadata for ${p.originalRoot}`); }
	catch (e) { return existsSync(p.tempDir) ? errorMessage(e) : undefined; }
	return undefined;
}
export const removeWorktreeGroup = (p: { originalRoot?: string; tempDir: string; worktreePath: string }, runner: CommandRunner = runCommand): Promise<string | undefined> =>
	p.originalRoot ? withRepoLock(p.originalRoot, () => removeGroupUnlocked(p, runner)) : removeGroupUnlocked(p, runner);

async function resolveWorktreeTarget(cwd: string, runner: CommandRunner) {
	const req = resolve(cwd);
	try { if (!(await stat(req)).isDirectory()) throw new Error("not a directory"); }
	catch (e) { throw new Error(`Worktree isolation requires an existing directory; cwd ${req} is unavailable (${errorMessage(e)}).`); }
	const originalCwd = await realpath(req);
	let top: CommandResult;
	try { top = await runGit(runner, originalCwd, ["rev-parse", "--show-toplevel", "--git-path", "index"], `Git repository discovery for ${originalCwd}`); }
	catch (e) {
		if (e instanceof Error && /not a git repository/iu.test(e.message)) throw new WorktreeUnavailableError("not a Git repository");
		throw new Error(`Worktree isolation requires cwd to be inside a Git worktree/repository: ${errorMessage(e)}`);
	}
	const [reportedRoot = "", reportedIndex = ""] = top.stdout.toString("utf8").replace(/\r?\n$/u, "").split("\n").map((s) => s.replace(/\r$/u, ""));
	if (!reportedRoot) throw new Error(`Git repository discovery for ${originalCwd} returned no top-level path.`);
	const originalRoot = await realpath(resolve(reportedRoot));
	if (!isPathInside(originalRoot, originalCwd)) throw new Error(`Requested cwd ${originalCwd} is not inside Git worktree root ${originalRoot}.`);
	const indexPath = reportedIndex ? resolve(originalCwd, reportedIndex) : join(originalRoot, ".git", "index");
	try {
		const h = await invokeGit(runner, originalRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		if (h.code === 1 && !h.stdout.length && !h.stderr.length) throw new WorktreeUnavailableError("no committed HEAD");
		if (h.code !== 0) throw commandFailure(`Resolving HEAD for ${originalRoot}`, h);
		return { originalCwd, originalRoot, indexPath, relativeCwd: relative(originalRoot, originalCwd), head: h.stdout.toString("utf8").trim() };
	} catch (e) { if (e instanceof WorktreeUnavailableError) throw e; throw new Error(`Worktree isolation requires a repository with a committed HEAD: ${errorMessage(e)}`); }
}
const isNmIgnored = async (runner: CommandRunner, cwd: string) => (await invokeGit(runner, cwd, ["check-ignore", "-q", "--", "node_modules"])).code === 0;
export const isWorktreeAvailable = async (cwd: string, runner: CommandRunner = runCommand): Promise<boolean> => { try { await resolveWorktreeTarget(cwd, runner); return true; } catch { return false; } };

export async function createWorktreeIsolation(cwd: string, options: { runner?: CommandRunner; tempBaseDir: string; baselineCache?: Map<string, string> }): Promise<WorktreeIsolation> {
	const runner = options.runner ?? runCommand, t = await resolveWorktreeTarget(cwd, runner);
	const tempDir = await createOwnedTempDir(resolve(options.tempBaseDir), WORKTREE_DIR_PREFIX);
	const k = comparablePath(tempDir); activeWorktreeLocks.get(k)?.release();
	activeWorktreeLocks.set(k, acquireDirectoryOccupancyLock(tempDir, `.active-${process.pid}-worktree.lock`));
	const worktreePath = join(tempDir, "worktree"), patchPath = join(tempDir, "changes.patch");
	const originNm = existsSync(join(t.originalRoot, "node_modules")) ? isNmIgnored(runner, t.originalRoot).catch(() => false) : Promise.resolve(false);
	try {
		const head = await withRepoLock(t.originalRoot, async () => {
			const cacheKey = `${t.originalRoot}\0${t.head}`;
			const commit = options.baselineCache?.get(cacheKey) ?? await withStagedIndex(
				runner, t.originalRoot, join(tempDir, "baseline-index"),
				(env) => existsSync(t.indexPath) ? copyFile(t.indexPath, join(tempDir, "baseline-index")) : runGit(runner, t.originalRoot, ["read-tree", t.head], "Initializing caller baseline index", env).then(ignore),
				"Capturing caller working tree baseline",
				async (env) => {
					const tree = (await runGit(runner, t.originalRoot, ["write-tree"], "Writing caller baseline tree", env)).stdout.toString("utf8").trim();
					if (!tree) throw new Error("Git returned no caller baseline tree id.");
					const cid = (await runGit(runner, t.originalRoot, ["-c", "user.name=pi-subagents", "-c", "user.email=pi-subagents@example.invalid", "commit-tree", tree, "-p", t.head, "-m", "pi-subagents caller baseline"], "Creating caller baseline commit")).stdout.toString("utf8").trim();
					if (!cid) throw new Error("Git returned no caller baseline commit id.");
					return cid;
				},
			);
			await runGit(runner, t.originalRoot, ["worktree", "add", "--detach", worktreePath, commit], `Creating detached worktree from ${t.originalRoot}`);
			options.baselineCache?.set(cacheKey, commit);
			return commit;
		});
		const isolatedCwd = t.relativeCwd ? join(worktreePath, t.relativeCwd) : worktreePath;
		await mkdir(isolatedCwd, { recursive: true });
		const nmSrc = join(t.originalRoot, "node_modules"), nmDst = join(worktreePath, "node_modules");
		if (existsSync(nmSrc) && !existsSync(nmDst) && await originNm) {
			try { symlinkSync(nmSrc, nmDst, process.platform === "win32" ? "junction" : "dir"); if (!await isNmIgnored(runner, worktreePath).catch(() => false)) await unlink(nmDst).catch(ignore); } catch {}
		}
		let currentState: WorktreeIsolation["state"] = "active", finalization: Promise<WorktreeFinalization> | undefined, discardPromise: Promise<void> | undefined;
		const retained = (hadChanges: boolean, integrated: boolean, error: string): WorktreeFinalization =>
			({ status: "retained", integrated, hadChanges, ...(existsSync(worktreePath) ? { worktreePath } : {}), ...(existsSync(patchPath) ? { patchPath } : {}), error });
		const finalizeOnce = async (): Promise<WorktreeFinalization> => {
			let hadChanges = false, integrated = false;
			try {
				await runGit(runner, worktreePath, ["-c", "core.safecrlf=false", "add", "-N", "--", "."], `Collecting untracked files in isolated worktree ${worktreePath}`);
				const diff = await runGit(runner, worktreePath, ["-c", "diff.suppressBlankEmpty=false", "-c", "diff.ignoreSubmodules=none", "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", "--submodule=short", "-O/dev/null", "-U3", head, "--"], `Collecting isolated changes from ${worktreePath}`);
				if ((hadChanges = diff.stdout.length > 0)) {
					const tmp = `${patchPath}.${process.pid}.${Date.now()}.tmp`;
					try { await writeFile(tmp, diff.stdout); await replaceManifestFile(tmp, patchPath); } finally { await rm(tmp, { force: true }).catch(ignore); }
				}
				const err = await withRepoLock(t.originalRoot, async () => {
					if (hadChanges) {
						const idx = resolve(t.originalRoot, (await runGit(runner, t.originalRoot, ["rev-parse", "--git-path", "index"], `Resolving index path for ${t.originalRoot}`)).stdout.toString("utf8").trim());
						const directArgs = ["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--whitespace=nowarn", patchPath];
						const check = existsSync(idx) ? await invokeGit(runner, t.originalRoot, ["-c", "apply.ignoreWhitespace=no", "apply", "--check", "--binary", "--whitespace=nowarn", patchPath]) : undefined;
						if (!existsSync(idx) || check?.code === 0) await runGit(runner, t.originalRoot, directArgs, `Applying isolated patch to ${t.originalRoot}`);
						else await withStagedIndex(runner, t.originalRoot, join(tempDir, "apply-index"), () => copyFile(idx, join(tempDir, "apply-index")), `Staging checkout state for isolated merge in ${t.originalRoot}`, async (env) => {
							try { await runGit(runner, t.originalRoot, ["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--3way", "--whitespace=nowarn", patchPath], `Three-way applying isolated patch to ${t.originalRoot}`, env); }
							catch (e) { throw new Error(`${errorMessage(e)} (conflict markers or partial hunks may remain in the working tree; inspect \`git status\` before applying the retained patch)`); }
						});
						integrated = true;
					}
					return removeGroupUnlocked({ originalRoot: t.originalRoot, worktreePath, tempDir }, runner);
				});
				return err ? retained(hadChanges, integrated, err) : { status: hadChanges ? "integrated" : "no_changes", integrated, hadChanges };
			} catch (e) { return retained(hadChanges, integrated, errorMessage(e)); } finally { releaseWorktreeLock(tempDir); }
		};
		return {
			originalCwd: t.originalCwd, originalRoot: t.originalRoot, cwd: isolatedCwd, worktreePath, tempDir, patchPath, head,
			get state() { return currentState; },
			discard() {
				if (discardPromise) return discardPromise;
				if (finalization) return finalization.then(ignore);
				currentState = "finalizing";
				return (discardPromise = removeWorktreeGroup({ originalRoot: t.originalRoot, worktreePath, tempDir }, runner).then((e) => { if (e) { currentState = "retained"; throw new Error(e); } currentState = "no_changes"; }));
			},
			finalize() {
				if (finalization) return finalization;
				if (discardPromise) return discardPromise.then(() => ({ status: "no_changes" as const, integrated: false, hadChanges: false }), (e) => retained(false, false, errorMessage(e)));
				currentState = "finalizing";
				return (finalization = finalizeOnce().then((res) => { currentState = res.status; return res; }));
			},
		};
	} catch (e) {
		await originNm;
		const rb = await removeWorktreeGroup({ originalRoot: t.originalRoot, worktreePath, tempDir }, runner);
		const kept = [worktreePath, patchPath, tempDir].filter((p) => existsSync(p));
		throw new Error(`Could not create isolated Git worktree: ${errorMessage(e)}${rb ? ` Rollback errors: ${rb}` : ""}${kept.length ? ` Retained artifacts: ${kept.join(", ")}` : ""}`);
	}
}
