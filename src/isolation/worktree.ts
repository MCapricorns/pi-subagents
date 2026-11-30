/**
 * Detached Git worktree isolation for write-capable sub-agents.
 *
 * A handle is created by its background task and stays owned by the logical run
 * until finalization or discard. Finalize is idempotent: it records a binary
 * patch, applies it to the original working tree without touching its index,
 * then removes/prunes the temporary worktree. Failed integration deliberately
 * retains both the worktree and patch.
 */

import { existsSync, symlinkSync } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorMessage } from "../configuration/config.ts";
import {
	GIT_COMMAND_TIMEOUT_MS,
	GIT_OUTPUT_MAX_BYTES,
	runCommand,
	type CommandResult,
	type CommandRunner,
} from "./git-command.ts";
import { comparablePath } from "./managed-paths.ts";
import { replaceManifestFile } from "./manifest-mutation.ts";
import { acquireDirectoryOccupancyLock, createOwnedTempDir, type DirectoryOccupancyLock } from "./temp-hygiene.ts";

export type IsolationMode = "shared" | "worktree";

const WORKTREE_TEMP_DIR_PREFIX = "pi-subagent-worktree-";

/** Git environment variables that redirect repository/index discovery or alter
 * diff formatting must not leak from parent hooks/rebases into isolation commands. */
const SANITIZED_GIT_ENV: Readonly<Record<string, string | undefined>> = {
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

/** Serialize original-repository index snapshots, patch integration, and Git
 * worktree metadata mutations per repository root so concurrent parallel workers
 * never collide on `.git/worktrees` creation, locks, or `worktree prune` while
 * their child processes execute in parallel inside detached worktrees. */
function runInRepositoryWorktreeLock<T>(
	repositoryRoot: string,
	operation: () => Promise<T>,
): Promise<T> {
	const key = comparablePath(repositoryRoot);
	const previous = repositoryOperationTails.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	const tail = previous.catch(() => undefined).then(() => gate);
	repositoryOperationTails.set(key, tail);
	return previous
		.catch(() => undefined)
		.then(operation)
		.finally(() => {
			release();
			void tail.then(() => {
				if (repositoryOperationTails.get(key) === tail) repositoryOperationTails.delete(key);
			});
		});
}

/** Short stable identity of one isolated worktree group (the mkdtemp suffix). */
export function worktreeGroupId(worktree: Pick<WorktreeIsolation, "tempDir">): string {
	const base = worktree.tempDir.split(/[\\/]/).filter(Boolean).pop() ?? worktree.tempDir;
	return base.startsWith(WORKTREE_TEMP_DIR_PREFIX)
		? base.slice(WORKTREE_TEMP_DIR_PREFIX.length)
		: base;
}

interface WorktreeTarget {
	/** Canonical cwd requested by the caller. */
	originalCwd: string;
	/** Canonical top-level directory of the source Git worktree. */
	originalRoot: string;
	/** Path from originalRoot to originalCwd (empty for the root). */
	relativeCwd: string;
	head: string;
}

/** Persistable projection of one worktree handle for crash/reload recovery. */
export interface WorktreeSnapshot {
	originalCwd: string;
	originalRoot: string;
	cwd: string;
	worktreePath: string;
	tempDir: string;
	patchPath: string;
	head: string;
	integrationBaseHead: string;
	state: "active" | "retained" | "integrated" | "no_changes";
	/** Present when a retained worktree already applied its patch and only cleanup failed. */
	integrated?: boolean;
}

interface WorktreeCreateOptions {
	runner?: CommandRunner;
	/** Parent directory for the worktree group: the project-scoped worktrees root. */
	tempBaseDir: string;
	/** Immutable baselines shared only by tasks in one parallel dispatch. */
	baselineCache?: Map<string, string>;
}

export type WorktreeFinalizationStatus = "integrated" | "no_changes" | "retained";

export interface WorktreeFinalization {
	status: WorktreeFinalizationStatus;
	/** True once the patch was successfully applied to the original worktree. */
	integrated: boolean;
	hadChanges: boolean;
	worktreePath?: string;
	patchPath?: string;
	error?: string;
}

export interface WorktreeIsolation {
	readonly originalCwd: string;
	readonly originalRoot: string;
	readonly cwd: string;
	readonly worktreePath: string;
	readonly tempDir: string;
	readonly patchPath: string;
	readonly head: string;
	/** Diff base retained in snapshots so recovery never reapplies integrated work. */
	readonly integrationBaseHead: string;
	readonly state: "active" | "finalizing" | WorktreeFinalizationStatus;
	/** True once the patch has been applied to the original working tree. */
	readonly integrated?: boolean;
	/** Remove an unused worktree whose dispatch was cancelled. */
	discard(): Promise<void>;
	/** Idempotent across stale generations and repeated stop/shutdown paths. */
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

const ERROR_OUTPUT_MAX = 8_000;

function outputText(result: CommandResult): string {
	const text = (result.stderr.length > 0 ? result.stderr : result.stdout).toString("utf8").trim();
	if (text.length <= ERROR_OUTPUT_MAX) return text;
	return `${text.slice(0, ERROR_OUTPUT_MAX - 1)}…`;
}

function commandFailure(action: string, result: CommandResult): Error {
	const detail = outputText(result);
	return new Error(`${action} failed (exit ${result.code})${detail ? `: ${detail}` : "."}`);
}

function gitArgs(args: readonly string[]): readonly string[] {
	// core.longpaths only exists in Git for Windows, and some POSIX builds
	// reject unknown -c core keys, so the flag stays platform-gated.
	return process.platform === "win32" ? ["-c", "core.longpaths=true", ...args] : args;
}

function gitEnv(extra?: Record<string, string>): Record<string, string | undefined> {
	return extra ? { ...SANITIZED_GIT_ENV, ...extra } : { ...SANITIZED_GIT_ENV };
}

async function runGit(
	runner: CommandRunner,
	cwd: string,
	args: readonly string[],
	action: string,
	env?: Record<string, string>,
): Promise<CommandResult> {
	let result: CommandResult;
	try {
		result = await runner("git", gitArgs(args), {
			cwd,
			env: gitEnv(env),
			timeoutMs: GIT_COMMAND_TIMEOUT_MS,
			maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
		});
	} catch (error) {
		throw new Error(`${action} failed: ${errorMessage(error)}`);
	}
	if (result.code !== 0) throw commandFailure(action, result);
	return result;
}

/** True only when candidate is root itself or a descendant (cross-platform). */
export function isPathInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	// Compare the first segment, not the prefix: `..cache` is a real child.
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Delete one isolated worktree group: Git's own removal keeps metadata
 * authoritative, but Git on Windows cannot always delete deep checkouts
 * ("Filename too long"), so the Node removal decides the outcome and the prune
 * clears any stale registration left behind. Returns an error string when
 * artifacts still exist afterwards. */
async function removeWorktreeGroupUnlocked(
	paths: { originalRoot?: string; tempDir: string; worktreePath: string },
	runner: CommandRunner = runCommand,
): Promise<string | undefined> {
	releaseWorktreeLock(paths.tempDir);
	let removeError: string | undefined;
	if (paths.originalRoot && existsSync(paths.worktreePath)) {
		try {
			await runGit(
				runner,
				paths.originalRoot,
				["worktree", "remove", "--force", paths.worktreePath],
				`Removing isolated worktree ${paths.worktreePath}`,
			);
		} catch (error) {
			removeError = errorMessage(error);
		}
	}
	try {
		await rm(paths.tempDir, { recursive: true, force: true });
	} catch (error) {
		const rmError = errorMessage(error);
		return removeError
			? `${removeError}; removing temporary directory failed: ${rmError}`
			: `Removing temporary directory failed: ${rmError}`;
	}
	if (!paths.originalRoot) return undefined;
	try {
		await runGit(
			runner,
			paths.originalRoot,
			["worktree", "prune"],
			`Pruning Git worktree metadata for ${paths.originalRoot}`,
		);
	} catch (error) {
		// Temp artifacts are already deleted; stale worktree metadata alone is non-fatal.
		if (!existsSync(paths.tempDir)) return undefined;
		return errorMessage(error);
	}
	return undefined;
}

export async function removeWorktreeGroup(
	paths: { originalRoot?: string; tempDir: string; worktreePath: string },
	runner: CommandRunner = runCommand,
): Promise<string | undefined> {
	if (!paths.originalRoot) return removeWorktreeGroupUnlocked(paths, runner);
	return runInRepositoryWorktreeLock(paths.originalRoot, () => removeWorktreeGroupUnlocked(paths, runner));
}

interface RepositoryLocation {
	originalCwd: string;
	originalRoot: string;
}

/** Resolve the canonical repository root without requiring a committed HEAD.
 * Manifest validation uses this for empty repositories as well as normal
 * worktrees; worktree creation validates HEAD separately below. */
async function resolveRepositoryLocation(
	cwd: string,
	runner: CommandRunner,
): Promise<RepositoryLocation> {
	const requested = resolve(cwd);
	try {
		if (!(await stat(requested)).isDirectory()) throw new Error("not a directory");
	} catch (error) {
		throw new Error(
			`Worktree isolation requires an existing directory; cwd ${requested} is unavailable (${errorMessage(error)}).`,
		);
	}
	const originalCwd = await realpath(requested);
	let topLevel: CommandResult;
	try {
		topLevel = await runGit(
			runner,
			originalCwd,
			["rev-parse", "--show-toplevel"],
			`Git repository discovery for ${originalCwd}`,
		);
	} catch (error) {
		if (error instanceof Error && /not a git repository/iu.test(error.message)) {
			throw new WorktreeUnavailableError("not a Git repository");
		}
		throw new Error(
			`Worktree isolation requires cwd to be inside a Git worktree/repository: ${errorMessage(error)}`,
		);
	}
	const reportedRoot = topLevel.stdout.toString("utf8").replace(/\r?\n$/u, "");
	if (!reportedRoot) {
		throw new Error(`Git repository discovery for ${originalCwd} returned no top-level path.`);
	}
	const originalRoot = await realpath(resolve(reportedRoot));
	if (!isPathInside(originalRoot, originalCwd)) {
		throw new Error(
			`Requested cwd ${originalCwd} is not inside Git worktree root ${originalRoot}.`,
		);
	}
	return { originalCwd, originalRoot };
}

export async function resolveRepositoryRoot(cwd: string): Promise<string> {
	return (await resolveRepositoryLocation(cwd, runCommand)).originalRoot;
}

/** Resolve and validate the Git repository/worktree that contains cwd. */
async function resolveWorktreeTarget(
	cwd: string,
	runner: CommandRunner,
): Promise<WorktreeTarget> {
	const { originalCwd, originalRoot } = await resolveRepositoryLocation(cwd, runner);
	let headResult: CommandResult;
	try {
		headResult = await runner("git", gitArgs(["rev-parse", "--verify", "--quiet", "HEAD"]), {
			cwd: originalRoot,
			env: gitEnv(),
			timeoutMs: GIT_COMMAND_TIMEOUT_MS,
			maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
		});
		if (headResult.code === 1 && !headResult.stdout.length && !headResult.stderr.length) {
			throw new WorktreeUnavailableError("no committed HEAD");
		}
		if (headResult.code !== 0) throw commandFailure(`Resolving HEAD for ${originalRoot}`, headResult);
	} catch (error) {
		if (error instanceof WorktreeUnavailableError) throw error;
		throw new Error(
			`Worktree isolation requires a repository with a committed HEAD: ${errorMessage(error)}`,
		);
	}
	return {
		originalCwd,
		originalRoot,
		relativeCwd: relative(originalRoot, originalCwd),
		head: headResult.stdout.toString("utf8").trim(),
	};
}

class GitWorktreeIsolation implements WorktreeIsolation {
	private currentState: WorktreeIsolation["state"] = "active";
	private alreadyIntegrated = false;
	private finalization?: Promise<WorktreeFinalization>;
	private discardPromise?: Promise<void>;
	readonly originalCwd: string;
	readonly originalRoot: string;
	readonly cwd: string;
	readonly worktreePath: string;
	readonly tempDir: string;
	readonly patchPath: string;
	readonly head: string;
	private readonly runner: CommandRunner;
	/** A restored base may represent work already integrated into the parent. */
	readonly integrationBaseHead: string;

	constructor(
		originalCwd: string,
		originalRoot: string,
		cwd: string,
		worktreePath: string,
		tempDir: string,
		patchPath: string,
		head: string,
		runner: CommandRunner,
		integrationBaseHead: string = head,
		restored?: {
			state: WorktreeIsolation["state"];
			integrated?: boolean;
		},
	) {
		this.originalCwd = originalCwd;
		this.originalRoot = originalRoot;
		this.cwd = cwd;
		this.worktreePath = worktreePath;
		this.tempDir = tempDir;
		this.patchPath = patchPath;
		this.head = head;
		this.runner = runner;
		this.integrationBaseHead = integrationBaseHead;
		if (restored) {
			this.currentState = restored.state;
			this.alreadyIntegrated = restored.state === "integrated" || restored.integrated === true;
			if (restored.state === "integrated" || restored.state === "no_changes") {
				const integrated = restored.state === "integrated";
				this.finalization = Promise.resolve({ status: restored.state, integrated, hadChanges: integrated });
			}
		}
	}

	get state(): WorktreeIsolation["state"] {
		return this.currentState;
	}

	get integrated(): boolean {
		return this.alreadyIntegrated;
	}

	discard(): Promise<void> {
		if (this.discardPromise) return this.discardPromise;
		if (this.finalization) {
			return this.finalization.then(() => undefined);
		}
		this.currentState = "finalizing";
		releaseWorktreeLock(this.tempDir);
		this.discardPromise = removeWorktreeGroup(
			{ originalRoot: this.originalRoot, worktreePath: this.worktreePath, tempDir: this.tempDir },
			this.runner,
		).then((error) => {
			if (error) {
				this.currentState = "retained";
				throw new Error(error);
			}
			this.currentState = "no_changes";
		});
		return this.discardPromise;
	}

	finalize(): Promise<WorktreeFinalization> {
		if (this.finalization) return this.finalization;
		if (this.discardPromise) {
			return this.discardPromise.then(
				() => ({ status: "no_changes" as const, integrated: false, hadChanges: false }),
				(error) => this.retainedResult(false, false, errorMessage(error)),
			);
		}
		this.currentState = "finalizing";
		this.finalization = this.finalizeOnce().then((result) => {
			this.currentState = result.status;
			return result;
		});
		return this.finalization;
	}

	private async collectChanges(): Promise<CommandResult> {
		await runGit(
			this.runner,
			this.worktreePath,
			["-c", "core.safecrlf=false", "add", "-N", "--", "."],
			`Collecting untracked files in isolated worktree ${this.worktreePath}`,
		);
		return runGit(
			this.runner,
			this.worktreePath,
			[
				"-c", "diff.suppressBlankEmpty=false",
				"-c", "diff.ignoreSubmodules=none",
				"diff",
				"--binary",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				"--src-prefix=a/",
				"--dst-prefix=b/",
				"--no-relative",
				"--submodule=short",
				"-O/dev/null",
				"-U3",
				this.head,
				"--",
			],
			`Collecting isolated changes from ${this.worktreePath}`,
		);
	}

	/** Replace any earlier attempt's patch atomically so retrying finalization on
	 * a restored worktree never fails with EEXIST or leaves a partial patch. */
	private async writePatchAtomically(content: Buffer): Promise<void> {
		const temporaryPath = `${this.patchPath}.${process.pid}.${Date.now()}.tmp`;
		try {
			await writeFile(temporaryPath, content);
			await replaceManifestFile(temporaryPath, this.patchPath);
		} finally {
			await rm(temporaryPath, { force: true }).catch(() => undefined);
		}
	}

	private async finalizeOnce(): Promise<WorktreeFinalization> {
		// If a previous attempt already applied the patch and only cleanup failed,
		// retry removal without re-applying the patch to the caller's working tree.
		if (this.alreadyIntegrated) {
			try {
				releaseWorktreeLock(this.tempDir);
				const cleanupError = await runInRepositoryWorktreeLock(this.originalRoot, () =>
					removeWorktreeGroupUnlocked(
						{ originalRoot: this.originalRoot, worktreePath: this.worktreePath, tempDir: this.tempDir },
						this.runner,
					),
				);
				if (cleanupError) return this.retainedResult(true, true, cleanupError);
				return { status: "integrated", integrated: true, hadChanges: true };
			} catch (error) {
				return this.retainedResult(true, true, errorMessage(error));
			}
		}
		let hadChanges = false;
		let integrated = false;
		try {
			const diff = await this.collectChanges();
			hadChanges = diff.stdout.length > 0;
			if (hadChanges) await this.writePatchAtomically(diff.stdout);
			const cleanupError = await runInRepositoryWorktreeLock(this.originalRoot, async () => {
				if (hadChanges) {
					integrated = await this.applyPatchThreeWay();
					this.alreadyIntegrated = integrated;
				}
				releaseWorktreeLock(this.tempDir);
				return removeWorktreeGroupUnlocked(
					{ originalRoot: this.originalRoot, worktreePath: this.worktreePath, tempDir: this.tempDir },
					this.runner,
				);
			});
			if (cleanupError) {
				return this.retainedResult(hadChanges, integrated, cleanupError);
			}
			return {
				status: hadChanges ? "integrated" : "no_changes",
				integrated,
				hadChanges,
			};
		} catch (error) {
			return this.retainedResult(
				hadChanges,
				integrated,
				errorMessage(error),
			);
		} finally {
			releaseWorktreeLock(this.tempDir);
		}
	}

	private retainedResult(
		hadChanges: boolean,
		integrated: boolean,
		error: string,
	): WorktreeFinalization {
		return {
			status: "retained",
			integrated,
			hadChanges,
			...(existsSync(this.worktreePath) ? { worktreePath: this.worktreePath } : {}),
			...(existsSync(this.patchPath) ? { patchPath: this.patchPath } : {}),
			error,
		};
	}

	/** Apply the patch as a three-way merge against its recorded preimage
	 * blobs, so parallel workers that touched disjoint regions (or disjoint
	 * files) of the same checkout integrate cleanly instead of the whole patch
	 * failing on context drift. A genuine overlap still fails and retains the
	 * artifacts, with conflict markers left in place for the main model to
	 * resolve. `--3way` implies `--index` and demands a working tree matching
	 * that index, so everything runs against a private copy of the checkout's
	 * index: the copy first absorbs the current unstaged state (`add -A`),
	 * making the working tree "ours" of the merge, and the user's real staged
	 * state is never touched. The repository lane serializes finalization, and
	 * each `git apply` validates and writes in one process. */
	private async applyPatchThreeWay(): Promise<boolean> {
		const indexCopy = join(this.tempDir, "apply-index");
		try {
			const indexPath = resolve(
				this.originalRoot,
				(await runGit(
					this.runner,
					this.originalRoot,
					["rev-parse", "--git-path", "index"],
					`Resolving index path for ${this.originalRoot}`,
				)).stdout.toString("utf8").trim(),
			);
			if (!existsSync(indexPath)) {
				await runGit(
					this.runner,
					this.originalRoot,
					["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--whitespace=nowarn", this.patchPath],
					`Applying isolated patch to ${this.originalRoot}`,
				);
				return true;
			}
			await copyFile(indexPath, indexCopy);
			await runGit(
				this.runner,
				this.originalRoot,
				["-c", "core.safecrlf=false", "add", "-A", "--", "."],
				`Staging checkout state for isolated merge in ${this.originalRoot}`,
				{ GIT_INDEX_FILE: indexCopy },
			);
			await runGit(
				this.runner,
				this.originalRoot,
				["-c", "apply.ignoreWhitespace=no", "apply", "--binary", "--3way", "--whitespace=nowarn", this.patchPath],
				`Three-way applying isolated patch to ${this.originalRoot}`,
				{ GIT_INDEX_FILE: indexCopy },
			);
			return true;
		} finally {
			await rm(indexCopy, { force: true }).catch(() => undefined);
		}
	}
}

/** Link the origin checkout's `node_modules` into a fresh worktree, because a
 * worktree holds only tracked files and the verification commands a child is
 * asked to run (`npm run check`, `npm test`) would otherwise fail on missing
 * dependencies. A junction is used on Windows: unlike a directory symlink it
 * needs neither administrator rights nor Developer Mode. The link is skipped
 * unless Git ignores the directory, since Git descends into it and an unignored
 * `node_modules` would enter the integration patch and be written back over the
 * real dependency tree. Best effort — a worktree without the link is still
 * usable, so failure must never abort isolation. */
async function isNodeModulesIgnored(runner: CommandRunner, cwd: string): Promise<boolean> {
	const result = await runner("git", gitArgs(["check-ignore", "-q", "--", "node_modules"]), {
		cwd,
		env: gitEnv(),
		timeoutMs: GIT_COMMAND_TIMEOUT_MS,
		maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
	});
	return result.code === 0;
}

async function linkNodeModules(
	runner: CommandRunner,
	originalRoot: string,
	worktreePath: string,
): Promise<void> {
	const target = join(originalRoot, "node_modules");
	const link = join(worktreePath, "node_modules");
	if (!existsSync(target) || existsSync(link)) return;
	try {
		if (!await isNodeModulesIgnored(runner, originalRoot)) return;
		symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
		// Directory-only patterns (e.g. `node_modules/`) match real directories in
		// originalRoot, not POSIX symlinks in the worktree; verify against the
		// created link so unignored links cannot enter integration patches.
		try {
			if (!await isNodeModulesIgnored(runner, worktreePath)) await unlink(link);
		} catch {
			// unlink removes only the link (a POSIX symlink or a Windows junction),
			// never the shared dependency tree it points to.
			await unlink(link).catch(() => undefined);
		}
	} catch {
		/* dependency linking is an optimization, never a setup requirement */
	}
}

/** Capture the caller's current files without staging into its real index or
 * advancing any ref. The detached worktree keeps this synthetic commit alive
 * and uses it as both its initial checkout and its integration diff base. */
async function createWorktreeBaseline(
	target: WorktreeTarget,
	tempDir: string,
	runner: CommandRunner,
): Promise<string> {
	const indexCopy = join(tempDir, "baseline-index");
	const env = { GIT_INDEX_FILE: indexCopy };
	try {
		const indexPath = resolve(
			target.originalRoot,
			(await runGit(
				runner,
				target.originalRoot,
				["rev-parse", "--git-path", "index"],
				"Resolving caller baseline index path",
			)).stdout.toString("utf8").trim(),
		);
		if (existsSync(indexPath)) {
			await copyFile(indexPath, indexCopy);
		} else {
			await runGit(
				runner, target.originalRoot, ["read-tree", target.head],
				"Initializing caller baseline index", env,
			);
		}
		await runGit(
			runner, target.originalRoot, ["-c", "core.safecrlf=false", "add", "-A", "--", "."],
			"Capturing caller working tree baseline", env,
		);
		const tree = await runGit(
			runner, target.originalRoot, ["write-tree"],
			"Writing caller baseline tree", env,
		);
		const treeId = tree.stdout.toString("utf8").trim();
		if (!treeId) throw new Error("Git returned no caller baseline tree id.");
		const commit = await runGit(
			runner,
			target.originalRoot,
			[
				"-c", "user.name=pi-subagents",
				"-c", "user.email=pi-subagents@example.invalid",
				"commit-tree", treeId,
				"-p", target.head,
				"-m", "pi-subagents caller baseline",
			],
			"Creating caller baseline commit",
		);
		const commitId = commit.stdout.toString("utf8").trim();
		if (!commitId) throw new Error("Git returned no caller baseline commit id.");
		return commitId;
	} finally {
		await rm(indexCopy, { force: true }).catch(() => undefined);
	}
}

/** Whether automatic isolation would get a worktree in `cwd` (a Git
 * repository with a committed HEAD). Any probe failure counts as unavailable. */
export async function isWorktreeAvailable(cwd: string, runner: CommandRunner = runCommand): Promise<boolean> {
	try {
		await resolveWorktreeTarget(cwd, runner);
		return true;
	} catch {
		return false;
	}
}

/**
 * Create a detached worktree from the caller's current non-ignored files. The
 * returned cwd mirrors the caller's subdirectory inside that new worktree.
 */
export async function createWorktreeIsolation(
	cwd: string,
	options: WorktreeCreateOptions,
): Promise<WorktreeIsolation> {
	const runner = options.runner ?? runCommand;
	const target = await resolveWorktreeTarget(cwd, runner);
	const tempBase = resolve(options.tempBaseDir);
	// Ownership is how a later load tells a worktree still in use from one a
	// crash abandoned, since neither has a durable record until it checkpoints.
	const tempDir = await createOwnedTempDir(tempBase, WORKTREE_TEMP_DIR_PREFIX);
	registerWorktreeLock(tempDir, acquireDirectoryOccupancyLock(tempDir, `.active-${process.pid}-worktree.lock`));
	const worktreePath = join(tempDir, "worktree");
	const patchPath = join(tempDir, "changes.patch");
	try {
		const baseline = await runInRepositoryWorktreeLock(target.originalRoot, async () => {
			const cacheKey = `${target.originalRoot}\0${target.head}`;
			const commit = options.baselineCache?.get(cacheKey) ?? await createWorktreeBaseline(target, tempDir, runner);
			await runGit(
				runner,
				target.originalRoot,
				["worktree", "add", "--detach", worktreePath, commit],
				`Creating detached worktree from ${target.originalRoot}`,
			);
			options.baselineCache?.set(cacheKey, commit);
			return commit;
		});
		const isolatedCwd = target.relativeCwd ? join(worktreePath, target.relativeCwd) : worktreePath;
		// A requested subdirectory can be untracked/empty in the source worktree;
		// recreate the directory so the child still starts at the equivalent path.
		await mkdir(isolatedCwd, { recursive: true });
		await linkNodeModules(runner, target.originalRoot, worktreePath);

		return new GitWorktreeIsolation(
			target.originalCwd,
			target.originalRoot,
			isolatedCwd,
			worktreePath,
			tempDir,
			patchPath,
			baseline,
			runner,
		);
	} catch (error) {
		releaseWorktreeLock(tempDir);
		// Remove the worktree, then delete tempDir, then prune Git metadata in order.
		const rollbackError = await removeWorktreeGroup(
			{ originalRoot: target.originalRoot, worktreePath, tempDir },
			runner,
		);
		const retainedPaths = [worktreePath, patchPath, tempDir].filter((path) => existsSync(path));
		const cause = errorMessage(error);
		throw new Error(
			`Could not create isolated Git worktree: ${cause}${rollbackError ? ` Rollback errors: ${rollbackError}` : ""}${retainedPaths.length > 0 ? ` Retained artifacts: ${retainedPaths.join(", ")}` : ""}`,
		);
	}
}

/** Snapshot only states whose filesystem or repository objects still exist.
 * Transient (`finalizing`) and discarded handles are not persistable. */
export function worktreeSnapshot(worktree: WorktreeIsolation): WorktreeSnapshot | undefined {
	const state = worktree.state;
	if (state !== "active" && state !== "retained" && state !== "integrated" && state !== "no_changes") {
		return undefined;
	}
	return {
		originalCwd: worktree.originalCwd,
		originalRoot: worktree.originalRoot,
		cwd: worktree.cwd,
		worktreePath: worktree.worktreePath,
		tempDir: worktree.tempDir,
		patchPath: worktree.patchPath,
		head: worktree.head,
		integrationBaseHead: worktree.integrationBaseHead,
		state,
		...(state === "retained" && worktree.integrated ? { integrated: true } : {}),
	};
}

/** Validate an untrusted persisted snapshot; null when it is unusable. */
export function normalizeWorktreeSnapshot(value: unknown): WorktreeSnapshot | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as Record<string, unknown>;
	const fields: Record<string, string> = {};
	for (const key of [
		"originalCwd",
		"originalRoot",
		"cwd",
		"worktreePath",
		"tempDir",
		"patchPath",
		"head",
		"integrationBaseHead",
	] as const) {
		if (typeof raw[key] !== "string" || !raw[key]) return null;
		fields[key] = raw[key] as string;
	}
	if (raw.state !== "active" && raw.state !== "retained" && raw.state !== "integrated" && raw.state !== "no_changes") {
		return null;
	}
	return {
		originalCwd: fields.originalCwd!,
		originalRoot: fields.originalRoot!,
		cwd: fields.cwd!,
		worktreePath: fields.worktreePath!,
		tempDir: fields.tempDir!,
		patchPath: fields.patchPath!,
		head: fields.head!,
		integrationBaseHead: fields.integrationBaseHead!,
		state: raw.state,
		...(raw.state === "retained" && raw.integrated === true ? { integrated: true } : {}),
	};
}

/** Rebuild a handle from a persisted snapshot. Returns undefined when the
 * on-disk worktree that an active/retained snapshot promises is gone; settled
 * states (integrated/no_changes) intentionally need no filesystem. */
export async function restoreWorktreeIsolation(
	snapshot: WorktreeSnapshot,
): Promise<WorktreeIsolation | undefined> {
	const needsWorktree = snapshot.state === "active" || (snapshot.state === "retained" && !snapshot.integrated);
	if (needsWorktree && !existsSync(snapshot.worktreePath)) {
		return undefined;
	}
	if (
		snapshot.state === "retained" &&
		snapshot.integrated &&
		!existsSync(snapshot.worktreePath) &&
		!existsSync(snapshot.patchPath) &&
		!existsSync(snapshot.tempDir)
	) {
		return undefined;
	}
	return new GitWorktreeIsolation(
		snapshot.originalCwd,
		snapshot.originalRoot,
		snapshot.cwd,
		snapshot.worktreePath,
		snapshot.tempDir,
		snapshot.patchPath,
		snapshot.head,
		runCommand,
		snapshot.integrationBaseHead,
		{
			state: snapshot.state,
			integrated: snapshot.integrated,
		},
	);
}
