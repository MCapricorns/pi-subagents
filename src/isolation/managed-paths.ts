/** Canonical filesystem guards for paths read from the recovery manifest. */

import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { isMissingPathError } from "./temp-hygiene.ts";

const WORKTREE_DIR_NAME = /^pi-subagent-worktree-.+$/i;
const PROJECT_DIR_NAME = /^.+-[0-9a-f]{12}$/i;

export function comparablePath(path: string): string {
	const normalized = resolve(path);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isCanonicalAbsolute(path: string): boolean {
	return isAbsolute(path) && path === resolve(path);
}

export function samePath(left: string, right: string): boolean {
	return comparablePath(left) === comparablePath(right);
}

/** Inspect a path with lstat (without following symlinks) so dangling links
 * cannot pass as missing and permission errors propagate fail-closed. */
async function probePlainPath(path: string, kind: "directory" | "file"): Promise<"missing" | "valid" | "invalid"> {
	try {
		const entry = await lstat(path);
		if (entry.isSymbolicLink()) return "invalid";
		return (kind === "directory" ? entry.isDirectory() : entry.isFile()) ? "valid" : "invalid";
	} catch (error) {
		if (isMissingPathError(error)) return "missing";
		throw error;
	}
}

async function isDirectRealChild(root: string, candidate: string): Promise<boolean> {
	try {
		const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
		return samePath(dirname(realCandidate), realRoot);
	} catch (error) {
		if (isMissingPathError(error)) return false;
		throw error;
	}
}

async function isOptionalPlainDirectChild(
	root: string,
	candidate: string,
	kind: "directory" | "file",
): Promise<boolean> {
	const status = await probePlainPath(candidate, kind);
	if (status === "missing") return true;
	if (status === "invalid") return false;
	return isDirectRealChild(root, candidate);
}

async function isManagedDirectory(
	root: string,
	candidate: string,
	namePattern: RegExp,
): Promise<boolean> {
	if (!isCanonicalAbsolute(candidate) || !samePath(dirname(candidate), root) || !namePattern.test(basename(candidate))) {
		return false;
	}
	return isOptionalPlainDirectChild(root, candidate, "directory");
}

async function isManagedContainer(root: string, candidate: string, name: string): Promise<boolean> {
	if (!samePath(candidate, join(root, name))) return false;
	return isOptionalPlainDirectChild(root, candidate, "directory");
}

async function isTrustedRoot(root: string): Promise<boolean> {
	try {
		const entry = await lstat(root);
		if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
		if (typeof process.getuid === "function" && entry.uid !== process.getuid()) return false;
		return true;
	} catch (error) {
		if (isMissingPathError(error)) return true;
		throw error;
	}
}

/** True when `sessionDir` is the fixed per-project `sessions/` container rather
 * than a dedicated per-run `pi-subagent-session-*` subdirectory. */
export function isFlatSessionsContainer(sessionDir: string): boolean {
	return basename(resolve(sessionDir)).toLowerCase() === "sessions";
}

/** Return a recovery group only when every persisted artifact has the fixed
 * `<root>/<project>/worktrees/<group>/{worktree,changes.patch}` shape. Existing
 * path components must also stay inside that shape after junction resolution. */
export async function managedRecoveryGroup(
	configPath: string,
	paths: { worktreePath?: string; patchPath?: string },
): Promise<string | undefined> {
	if (paths.worktreePath && !isCanonicalAbsolute(paths.worktreePath)) return undefined;
	if (paths.patchPath && !isCanonicalAbsolute(paths.patchPath)) return undefined;
	const fromWorktree = paths.worktreePath ? dirname(paths.worktreePath) : undefined;
	const fromPatch = paths.patchPath ? dirname(paths.patchPath) : undefined;
	const group = fromWorktree ?? fromPatch;
	if (!group || (fromWorktree && fromPatch && !samePath(fromWorktree, fromPatch))) return undefined;
	if (paths.worktreePath && !samePath(paths.worktreePath, join(group, "worktree"))) return undefined;
	if (paths.patchPath && !samePath(paths.patchPath, join(group, "changes.patch"))) return undefined;
	const worktreesRoot = dirname(group);
	const projectRoot = dirname(worktreesRoot);
	const subagentsRoot = getSubagentsRoot(configPath);
	if (!await isTrustedRoot(subagentsRoot)) return undefined;
	if (!samePath(worktreesRoot, join(projectRoot, "worktrees")) || !samePath(dirname(projectRoot), subagentsRoot)) {
		return undefined;
	}
	if (!await isManagedDirectory(subagentsRoot, projectRoot, PROJECT_DIR_NAME)) return undefined;
	if (!await isManagedContainer(projectRoot, worktreesRoot, "worktrees")) return undefined;
	if (!await isManagedDirectory(worktreesRoot, group, WORKTREE_DIR_NAME)) return undefined;
	const [validWorktree, validPatch] = await Promise.all([
		paths.worktreePath ? isOptionalPlainDirectChild(group, paths.worktreePath, "directory") : true,
		paths.patchPath ? isOptionalPlainDirectChild(group, paths.patchPath, "file") : true,
	]);
	return validWorktree && validPatch ? group : undefined;
}
