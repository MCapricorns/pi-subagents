/** Windows preload hiding console windows for descendant tools/extensions (CJS for NODE_OPTIONS --require). */
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const installed = Symbol.for("pi-subagents.hidden-console");

function installHiddenConsole() {
	if (process.platform !== "win32" || childProcess.ChildProcess.prototype.spawn[installed]) return;
	const originalSpawn = childProcess.ChildProcess.prototype.spawn;
	function hiddenSpawn(options) { return originalSpawn.call(this, { ...options, windowsHide: true, detached: false }); }
	hiddenSpawn[installed] = true;
	childProcess.ChildProcess.prototype.spawn = hiddenSpawn;

	for (const name of ["spawnSync", "execFileSync", "execSync"]) {
		const original = childProcess[name];
		childProcess[name] = function (...args) {
			const hasArgs = Array.isArray(args[1]) || (args[1] == null && args.length > 2);
			const idx = name !== "execSync" && hasArgs ? 2 : 1;
			const opts = args[idx];
			if (opts === undefined || (typeof opts === "object" && opts !== null && !Array.isArray(opts))) {
				args[idx] = { ...opts, windowsHide: true, detached: false };
			}
			return original.apply(this, args);
		};
	}
	syncBuiltinESMExports();
}

installHiddenConsole();
module.exports = installHiddenConsole;
