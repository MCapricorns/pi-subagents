import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";

const IGNORED_HOOK_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

function canonicalPath(path) {
	const resolved = realpathSync.native(path);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function hasCustomDefaultHooks(defaultDir) {
	if (!existsSync(defaultDir)) return false;
	return readdirSync(defaultDir, { withFileTypes: true }).some((entry) =>
		(entry.isFile() || entry.isSymbolicLink()) &&
		!entry.name.endsWith(".sample") &&
		!IGNORED_HOOK_FILES.has(entry.name.toLowerCase()),
	);
}

function installGitHooks() {
	// The npm lifecycle also runs outside a Git checkout. Only configure this project.
	const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
	if (root.status !== 0 || canonicalPath(root.stdout.trim()) !== canonicalPath(".") || !existsSync(".githooks/pre-commit")) return;

	const hooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { encoding: "utf8" });
	if (hooksPath.status === 0 && hooksPath.stdout.trim() === ".githooks") return;
	if (hooksPath.status !== 0 && hooksPath.status !== 1) throw new Error("Could not read Git's hook configuration.");

	const defaultDir = execFileSync("git", ["rev-parse", "--git-path", "hooks"], { encoding: "utf8" }).trim();
	if (hooksPath.status === 0 || hasCustomDefaultHooks(defaultDir)) {
		console.log("Existing Git hooks retained. Add `npm run check:staged` to your pre-commit hook to run the unused-code check.");
		return;
	}

	execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"]);
}

installGitHooks();
