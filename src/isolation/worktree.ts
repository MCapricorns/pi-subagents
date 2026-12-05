/** Detached Git worktree isolation for write-capable sub-agents (binary patch apply, 3-way merge, rollback). */
import { existsSync, symlinkSync } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorMessage } from "../configuration/config.ts";
import { commandOutputExcerpt, GIT_COMMAND_TIMEOUT_MS, GIT_OUTPUT_MAX_BYTES, PLATFORM_GIT_CONFIG, runCommand, SANITIZED_GIT_ENV, type CommandResult, type CommandRunner } from "./git-command.ts";
import { comparablePath } from "./managed-paths.ts";
import { replaceManifestFile } from "./manifest-mutation.ts";
import { acquireDirectoryOccupancyLock, createOwnedTempDir, WORKTREE_DIR_PREFIX, type DirectoryOccupancyLock } from "./temp-hygiene.ts";

export type IsolationMode = "shared" | "worktree";
export type WorktreeFinalizationStatus = "integrated" | "no_changes" | "retained";

export interface WorktreeFinalization {
	status: WorktreeFinalizationStatus; integrated: boolean; hadChanges: boolean;
	worktreePath?: string; patchPath?: string; error?: string;
}

export interface WorktreeIsolation {
	readonly originalCwd: string; readonly originalRoot: string; readonly cwd: string;
	readonly worktreePath: string; readonly tempDir: string; readonly patchPath: string; readonly head: string;
	readonly state: "active" | "finalizing" | WorktreeFinalizationStatus;
	discard(): Promise<void>;
	finalize(): Promise<WorktreeFinalization>;
}

export class WorktreeUnavailableError extends Error {
	readonly reason: "not a Git repository" | "no committed HEAD";
	constructor(reason: "not a Git repository" | "no committed HEAD") {
		super(`Worktree isolation unavailable: ${reason}.`);
		this.name = "WorktreeUnavailableError";
		this.reason = reason;
	}
}

interface WorktreeTarget { originalCwd: string; originalRoot: string; indexPath: string; relativeCwd: string; head: string; }
interface WorktreeCreateOptions { runner?: CommandRunner; tempBaseDir: string; baselineCache?: Map<string, string>; }

const repositoryOperationTails = new Map<string, Promise<void>>();
const activeWorktreeLocks = new Map<string, DirectoryOccupancyLock>();

function registerWorktreeLock(tempDir: string, lock: DirectoryOccupancyLock): void {
	const key = comparablePath(tempDir);
	activeWorktreeLocks.get(key)?.release();
	activeWorktreeLocks.set(key, lock);
}

export function releaseWorktreeLock(tempDir: string): void {
	const key = comparablePath(tempDir);
	const lock = activeWorktreeLocks.get(key);
	if (!lock) return;
	activeWorktreeLocks.delete(key);
	lock.release();
}

/** Serialize per-repo index snapshots, patch merges, and Git worktree metadata mutations. */
function runInRepositoryWorktreeLock<T>(repositoryRoot: string, operation: () => Promise<T>): Promise<T> {
	const key = comparablePath(repositoryRoot);
	const previous = repositoryOperationTails.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const tail = previous.catch(() => undefined).then(() => gate);
	repositoryOperationTails.set(key, tail);
	return previous.catch(() => undefined).then(operation).finally(() => {
		release();
		void tail.then(() => { if (repositoryOperationTails.get(key) === tail) repositoryOperationTails.delete(key); });
	});
}

export function worktreeGroupId(worktree: Pick<WorktreeIsolation, "tempDir">): string {
	const base = worktree.tempDir.split(/[\\/]/).filter(Boolean).pop() ?? worktree.tempDir;
	return base.startsWith(WORKTREE_DIR_PREFIX) ? base.slice(WORKTREE_DIR_PREFIX.length) : base;
}

const commandFailure = (action: string, result: CommandResult): Error => {
	const detail = commandOutputExcerpt(result);
	return new Error(`${action} failed (exit ${result.code})${detail ? `: ${detail}` : "."}`);
};

const invokeGit = (runner: CommandRunner, cwd: string, args: readonly string[], env?: Record<string, string>): Promise<CommandResult> =>
	runner("git", PLATFORM_GIT_CONFIG.length ? [...PLATFORM_GIT_CONFIG, ...args] : args, {
		cwd, env: env ? { ...SANITIZED_GIT_ENV, ...env } : { ...SANITIZED_GIT_ENV },
		timeoutMs: GIT_COMMAND_TIMEOUT_MS, maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
	});

async function runGit(runner: CommandRunner, cwd: string, args: readonly string[], action: string, env?: Record<string, string>): Promise<CommandResult> {
	let result: CommandResult;
	try { result = await invokeGit(runner, cwd, args, env); }
	catch (error) { throw new Error(`${action} failed: ${errorMessage(error)}`); }
	if (result.code !== 0) throw commandFailure(action, result);
	return result;
}

/** True only when candidate is root itself or a descendant (`..cache` is a real child). */
export function isPathInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function overlapsAnyPath(target: string, paths: Iterable<string>): boolean {
	for (const claim of paths) if (isPathInside(target, claim) || isPathInside(claim, target)) return true;
	return false;
}

/** Remove worktree via Git, then Node `rm` (authoritative on Windows long paths), then prune metadata. */
async function removeWorktreeGroupUnlocked(paths: { originalRoot?: string; tempDir: string; worktreePath: string }, runner: CommandRunner = runCommand): Promise<string | undefined> {
	releaseWorktreeLock(paths.tempDir);
	let removeError: string | undefined;
	if (paths.originalRoot && existsSync(paths.worktreePath)) {
		try { await runGit(runner, paths.originalRoot, ["worktree", "remove", "--force", paths.worktreePath], `Removing isolated worktree ${paths.worktreePath}`); }
		catch (error) { removeError = errorMessage(error); }
	}
	try { await rm(paths.tempDir, { recursive: true, force: true }); }
	catch (error) {
		const rmError = errorMessage(error);
		return removeError ? `${removeError}; removing temporary directory failed: ${rmError}` : `Removing temporary directory failed: ${rmError}`;
	}
	if (!paths.originalRoot) return undefined;
	try { await runGit(runner, paths.originalRoot, ["worktree", "prune"], `Pruning Git worktree metadata for ${paths.originalRoot}`); }
	catch (error) { return existsSync(paths.tempDir) ? errorMessage(error) : undefined; }
	return undefined;
}

export function removeWorktreeGroup(paths: { originalRoot?: string; tempDir: string; worktreePath: string }, runner: CommandRunner = runCommand): Promise<string | undefined> {
	return paths.originalRoot ? runInRepositoryWorktreeLock(paths.originalRoot, () => removeWorktreeGroupUnlocked(paths, runner)) : removeWorktreeGroupUnlocked(paths, runner);
}

/** Stage checkout state into a private index copy so the user's real Git index is never touched. */
async function withStagedIndexCopy<T>(
	runner: CommandRunner, root: string, indexCopy: string,
	prepare: (env: Record<string, string>) => Promise<void>, stageAction: string,
	fn: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
	const env = { GIT_INDEX_FILE: indexCopy };
	try {
		await prepare(env);
		await runGit(runner, root, ["-c", "core.safecrlf=false", "add", "-A", "--", "."], stageAction, env);
		return await fn(env);
	} finally { await rm(indexCopy, { force: true }).catch(() => undefined); }
}

async function resolveWorktreeTarget(cwd: string, runner: CommandRunner): Promise<WorktreeTarget> {
	const requested = resolve(cwd);
	try { if (!(await stat(requested)).isDirectory()) throw new Error("not a directory"); }
	catch (error) { throw new Error(`Worktree isolation requires an existing directory; cwd ${requested} is unavailable (${errorMessage(error)}).`); }
	const originalCwd = await realpath(requested);
	let topLevel: CommandResult;
	try { topLevel = await runGit(runner, originalCwd, ["rev-parse", "--show-toplevel", "--git-path", "index"], `Git repository discovery for ${originalCwd}`); }
	catch (error) {
		if (error instanceof Error && /not a git repository/iu.test(error.message)) throw new WorktreeUnavailableError("not a Git repository");
		throw new Error(`Worktree isolation requires cwd to be inside a Git worktree/repository: ${errorMessage(error)}`);
	}
	const lines = topLevel.stdout.toString("utf8").replace(/\r?\n$/u, "").split("\n");
	const reportedRoot = (lines[0] ?? "").replace(/\r$/u, ""), reportedIndex = (lines[1] ?? "").replace(/\r$/u, "");
	if (!reportedRoot) throw new Error(`Git repository discovery for ${originalCwd} returned no top-level path.`);
	const originalRoot = await realpath(resolve(reportedRoot));
	if (!isPathInside(originalRoot, originalCwd)) throw new Error(`Requested cwd ${originalCwd} is not inside Git worktree root ${originalRoot}.`);
	const indexPath = reportedIndex ? resolve(originalCwd, reportedIndex) : join(originalRoot, ".git", "index");
	let headResult: CommandResult;
	try {
		headResult = await invokeGit(runner, originalRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		if (headResult.code === 1 && !headResult.stdout.length && !headResult.stderr.length) throw new WorktreeUnavailableError("no committed HEAD");
		if (headResult.code !== 0) throw commandFailure(`Resolving HEAD for ${originalRoot}`, headResult);
	} catch (error) {
		if (error instanceof WorktreeUnavailableError) throw error;
		throw new Error(`Worktree isolation requires a repository with a committed HEAD: ${errorMessage(error)}`);
	}
	return { originalCwd, originalRoot, indexPath, relativeCwd: relative(originalRoot, originalCwd), head: headResult.stdout.toString("utf8").trim() };
}

function createWorktreeHandle(
	originalCwd: string, originalRoot: string, cwd: string, worktreePath: string,
	tempDir: string, patchPath: string, head: string, runner: CommandRunner,
): WorktreeIsolation {
	let currentState: WorktreeIsolation["state"] = "active";
	let finalization: Promise<WorktreeFinalization> | undefined;
	let discardPromise: Promise<void> | undefined;

	const retained = (hadChanges: boolean, integrated: boolean, error: string): WorktreeFinalization => ({
		status: "retained", integrated, hadChanges,
		...(existsSync(worktreePath) ? { worktreePath } : {}),
		...(existsSync(patchPath) ? { patchPath } : {}), error,
	});

	async function applyPatchThreeWay(): Promise<boolean> {
		const indexPath = resolve(originalRoot, (await runGit(runner, originalRoot, ["rev-parse", "--git-path", "index"], `Resolving index path for ${originalRoot}`)).stdout.toString("utf8").trim());
		if (!existsSync(indexPath)) {
			await runGit(runner, originalRoot, ["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--whitespace=nowarn", patchPath], `Applying isolated patch to ${originalRoot}`);
			return true;
		}
		await withStagedIndexCopy(
			runner, originalRoot, join(tempDir, "apply-index"),
			() => copyFile(indexPath, join(tempDir, "apply-index")),
			`Staging checkout state for isolated merge in ${originalRoot}`,
			(env) => runGit(runner, originalRoot, ["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--3way", "--whitespace=nowarn", patchPath], `Three-way applying isolated patch to ${originalRoot}`, env),
		);
		return true;
	}

	async function finalizeOnce(): Promise<WorktreeFinalization> {
		let hadChanges = false, integrated = false;
		try {
			await runGit(runner, worktreePath, ["-c", "core.safecrlf=false", "add", "-N", "--", "."], `Collecting untracked files in isolated worktree ${worktreePath}`);
			const diff = await runGit(runner, worktreePath, [
				"-c", "diff.suppressBlankEmpty=false", "-c", "diff.ignoreSubmodules=none", "diff",
				"--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
				"--no-relative", "--submodule=short", "-O/dev/null", "-U3", head, "--",
			], `Collecting isolated changes from ${worktreePath}`);
			hadChanges = diff.stdout.length > 0;
			if (hadChanges) {
				const tmpPatch = `${patchPath}.${process.pid}.${Date.now()}.tmp`;
				try { await writeFile(tmpPatch, diff.stdout); await replaceManifestFile(tmpPatch, patchPath); }
				finally { await rm(tmpPatch, { force: true }).catch(() => undefined); }
			}
			const cleanupError = await runInRepositoryWorktreeLock(originalRoot, async () => {
				if (hadChanges) integrated = await applyPatchThreeWay();
				return removeWorktreeGroupUnlocked({ originalRoot, worktreePath, tempDir }, runner);
			});
			return cleanupError ? retained(hadChanges, integrated, cleanupError) : { status: hadChanges ? "integrated" : "no_changes", integrated, hadChanges };
		} catch (error) {
			return retained(hadChanges, integrated, errorMessage(error));
		} finally { releaseWorktreeLock(tempDir); }
	}

	return {
		originalCwd, originalRoot, cwd, worktreePath, tempDir, patchPath, head,
		get state() { return currentState; },
		discard() {
			if (discardPromise) return discardPromise;
			if (finalization) return finalization.then(() => undefined);
			currentState = "finalizing";
			return (discardPromise = removeWorktreeGroup({ originalRoot, worktreePath, tempDir }, runner).then((error) => {
				if (error) { currentState = "retained"; throw new Error(error); }
				currentState = "no_changes";
			}));
		},
		finalize() {
			if (finalization) return finalization;
			if (discardPromise) return discardPromise.then(() => ({ status: "no_changes" as const, integrated: false, hadChanges: false }), (err) => retained(false, false, errorMessage(err)));
			currentState = "finalizing";
			return (finalization = finalizeOnce().then((res) => { currentState = res.status; return res; }));
		},
	};
}

const isNodeModulesIgnored = async (runner: CommandRunner, cwd: string): Promise<boolean> =>
	(await invokeGit(runner, cwd, ["check-ignore", "-q", "--", "node_modules"])).code === 0;

/** Best-effort junction/symlink of ignored `node_modules`; unlink if the worktree does not ignore the link itself. */
async function linkNodeModules(runner: CommandRunner, originalRoot: string, worktreePath: string, originIgnored?: boolean): Promise<void> {
	const target = join(originalRoot, "node_modules"), link = join(worktreePath, "node_modules");
	if (!existsSync(target) || existsSync(link)) return;
	try {
		if (!(originIgnored ?? await isNodeModulesIgnored(runner, originalRoot))) return;
		symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
		try { if (!await isNodeModulesIgnored(runner, worktreePath)) await unlink(link); }
		catch { await unlink(link).catch(() => undefined); }
	} catch { /* optimization only */ }
}

/** Snapshot caller's current files as an unreferenced synthetic commit without modifying its real index or refs. */
function createWorktreeBaseline(target: WorktreeTarget, tempDir: string, runner: CommandRunner): Promise<string> {
	const indexCopy = join(tempDir, "baseline-index");
	return withStagedIndexCopy(
		runner, target.originalRoot, indexCopy,
		(env) => existsSync(target.indexPath)
			? copyFile(target.indexPath, indexCopy)
			: runGit(runner, target.originalRoot, ["read-tree", target.head], "Initializing caller baseline index", env).then(() => undefined),
		"Capturing caller working tree baseline",
		async (env) => {
			const treeId = (await runGit(runner, target.originalRoot, ["write-tree"], "Writing caller baseline tree", env)).stdout.toString("utf8").trim();
			if (!treeId) throw new Error("Git returned no caller baseline tree id.");
			const commitId = (await runGit(runner, target.originalRoot, [
				"-c", "user.name=pi-subagents", "-c", "user.email=pi-subagents@example.invalid",
				"commit-tree", treeId, "-p", target.head, "-m", "pi-subagents caller baseline",
			], "Creating caller baseline commit")).stdout.toString("utf8").trim();
			if (!commitId) throw new Error("Git returned no caller baseline commit id.");
			return commitId;
		},
	);
}

export async function isWorktreeAvailable(cwd: string, runner: CommandRunner = runCommand): Promise<boolean> {
	try { await resolveWorktreeTarget(cwd, runner); return true; } catch { return false; }
}

/** Create a detached worktree from the caller's current non-ignored files, mirroring its relative subdirectory. */
export async function createWorktreeIsolation(cwd: string, options: WorktreeCreateOptions): Promise<WorktreeIsolation> {
	const runner = options.runner ?? runCommand;
	const target = await resolveWorktreeTarget(cwd, runner);
	const tempDir = await createOwnedTempDir(resolve(options.tempBaseDir), WORKTREE_DIR_PREFIX);
	registerWorktreeLock(tempDir, acquireDirectoryOccupancyLock(tempDir, `.active-${process.pid}-worktree.lock`));
	const worktreePath = join(tempDir, "worktree"), patchPath = join(tempDir, "changes.patch");
	const originNodeModulesIgnored = existsSync(join(target.originalRoot, "node_modules"))
		? isNodeModulesIgnored(runner, target.originalRoot).catch(() => false) : Promise.resolve(false);
	try {
		const baseline = await runInRepositoryWorktreeLock(target.originalRoot, async () => {
			const cacheKey = `${target.originalRoot}\0${target.head}`;
			const commit = options.baselineCache?.get(cacheKey) ?? await createWorktreeBaseline(target, tempDir, runner);
			await runGit(runner, target.originalRoot, ["worktree", "add", "--detach", worktreePath, commit], `Creating detached worktree from ${target.originalRoot}`);
			options.baselineCache?.set(cacheKey, commit);
			return commit;
		});
		const isolatedCwd = target.relativeCwd ? join(worktreePath, target.relativeCwd) : worktreePath;
		await mkdir(isolatedCwd, { recursive: true });
		await linkNodeModules(runner, target.originalRoot, worktreePath, await originNodeModulesIgnored);
		return createWorktreeHandle(target.originalCwd, target.originalRoot, isolatedCwd, worktreePath, tempDir, patchPath, baseline, runner);
	} catch (error) {
		await originNodeModulesIgnored;
		const rollbackError = await removeWorktreeGroup({ originalRoot: target.originalRoot, worktreePath, tempDir }, runner);
		const retainedPaths = [worktreePath, patchPath, tempDir].filter((p) => existsSync(p));
		throw new Error(
			`Could not create isolated Git worktree: ${errorMessage(error)}${rollbackError ? ` Rollback errors: ${rollbackError}` : ""}${retainedPaths.length > 0 ? ` Retained artifacts: ${retainedPaths.join(", ")}` : ""}`,
		);
	}
}
