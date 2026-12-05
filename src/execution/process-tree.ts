/** Process-tree termination shared by Pi children and Git commands. */

import { spawn, type ChildProcess } from "node:child_process";

/** Terminate a child and its process tree (`taskkill /t` on Windows, negative-pid group on POSIX). */
export function terminateProcessTree(proc: ChildProcess, force: boolean, processGroup = false): void {
	// Never signal or taskkill an already-exited pid (the OS may have reused it).
	if (proc.exitCode != null || proc.signalCode != null) return;
	const signal = force ? "SIGKILL" : "SIGTERM";
	const killDirect = (): void => { try { proc.kill(signal); } catch { /* already gone */ } };

	if (process.platform === "win32" && proc.pid !== undefined) {
		let fellBack = false;
		const fallback = (): void => {
			if (fellBack || proc.exitCode != null || proc.signalCode != null) return;
			fellBack = true;
			killDirect();
		};
		try {
			const killer = spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
			killer.once("error", fallback);
			killer.once("close", (code) => { if (code !== 0) fallback(); });
		} catch { fallback(); }
		return;
	}
	if (processGroup && proc.pid !== undefined) {
		try { process.kill(-proc.pid, signal); return; } catch { /* detached from group; fall back */ }
	}
	killDirect();
}
