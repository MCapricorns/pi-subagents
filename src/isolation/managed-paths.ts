/** Canonical filesystem guards for paths read from the recovery manifest. */
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { isMissingPathError } from "./temp-hygiene.ts";

const WORKTREE_DIR_NAME = /^pi-subagent-worktree-.+$/i, PROJECT_DIR_NAME = /^.+-[0-9a-f]{12}$/i;

export const comparablePath = (path: string): string => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
export const isCanonicalAbsolute = (path: string): boolean => isAbsolute(path) && path === resolve(path);
export const samePath = (left: string, right: string): boolean => comparablePath(left) === comparablePath(right);
export const isFlatSessionsContainer = (sessionDir: string): boolean => basename(resolve(sessionDir)).toLowerCase() === "sessions";

/** Fail-closed plain direct-child check: missing passes; symlinks/wrong kind fail; permission errors throw. */
async function isOptionalPlainDirectChild(root: string, candidate: string, kind: "directory" | "file"): Promise<boolean> {
	try {
		const entry = await lstat(candidate);
		if (entry.isSymbolicLink() || !(kind === "directory" ? entry.isDirectory() : entry.isFile())) return false;
	} catch (error) {
		if (isMissingPathError(error)) return true;
		throw error;
	}
	try {
		const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
		return samePath(dirname(realCandidate), realRoot);
	} catch (error) {
		if (isMissingPathError(error)) return false;
		throw error;
	}
}

async function isTrustedRoot(root: string): Promise<boolean> {
	try {
		const entry = await lstat(root);
		return !entry.isSymbolicLink() && entry.isDirectory() && (typeof process.getuid !== "function" || entry.uid === process.getuid());
	} catch (error) {
		if (isMissingPathError(error)) return true;
		throw error;
	}
}

/** Return a recovery group only when every path matches `<root>/<project>/worktrees/<group>/{worktree,changes.patch}`. */
export async function managedRecoveryGroup(configPath: string, paths: { worktreePath?: string; patchPath?: string }): Promise<string | undefined> {
	const { worktreePath, patchPath } = paths;
	if ((worktreePath && !isCanonicalAbsolute(worktreePath)) || (patchPath && !isCanonicalAbsolute(patchPath))) return undefined;
	const fromW = worktreePath ? dirname(worktreePath) : undefined, fromP = patchPath ? dirname(patchPath) : undefined;
	const group = fromW ?? fromP;
	if (!group || (fromW && fromP && !samePath(fromW, fromP))) return undefined;
	if ((worktreePath && !samePath(worktreePath, join(group, "worktree"))) || (patchPath && !samePath(patchPath, join(group, "changes.patch")))) return undefined;
	const worktreesRoot = dirname(group), projectRoot = dirname(worktreesRoot), subagentsRoot = getSubagentsRoot(configPath);
	if (!await isTrustedRoot(subagentsRoot) || !samePath(worktreesRoot, join(projectRoot, "worktrees")) || !samePath(dirname(projectRoot), subagentsRoot)) return undefined;
	if (!isCanonicalAbsolute(projectRoot) || !PROJECT_DIR_NAME.test(basename(projectRoot)) || !isCanonicalAbsolute(group) || !WORKTREE_DIR_NAME.test(basename(group))) return undefined;
	for (const [parent, child, kind] of [
		[subagentsRoot, projectRoot, "directory"], [projectRoot, worktreesRoot, "directory"], [worktreesRoot, group, "directory"],
		...(worktreePath ? [[group, worktreePath, "directory"]] : []), ...(patchPath ? [[group, patchPath, "file"]] : []),
	] as Array<[string, string, "directory" | "file"]>) {
		if (!await isOptionalPlainDirectChild(parent, child, kind)) return undefined;
	}
	return group;
}
