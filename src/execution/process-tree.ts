/** Process-tree termination shared by Pi children and Git commands. */

import { spawn, type ChildProcess } from "node:child_process";

/** Terminate a spawned child and every process in its tree. Windows uses
 * `taskkill /t`, falling back to a direct kill when taskkill is unavailable or
 * fails. POSIX children spawned as process-group leaders are signalled through
 * the negative pid so non-detached descendants receive the signal too, falling
 * back to the child pid if the process left its group. */
export function terminateProcessTree(proc: ChildProcess, force: boolean, processGroup = false): void {
	// Never signal or taskkill an already-exited pid (the OS may have reused it).
	if (proc.exitCode != null || proc.signalCode != null) return;
	const signal = force ? "SIGKILL" : "SIGTERM";

	if (process.platform === "win32" && proc.pid !== undefined) {
		let fellBack = false;
		const fallback = (): void => {
			if (fellBack || proc.exitCode != null || proc.signalCode != null) return;
			fellBack = true;
			try {
				proc.kill(signal);
			} catch {
				/* process may already be gone */
			}
		};
		try {
			const killer = spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.once("error", fallback);
			killer.once("close", (code) => {
				if (code !== 0) fallback();
			});
		} catch {
			fallback();
		}
		return;
	}

	if (processGroup && proc.pid !== undefined) {
		try {
			process.kill(-proc.pid, signal);
			return;
		} catch {
			/* fall back to signalling the child directly if it detached from its process group */
		}
	}
	try {
		proc.kill(signal);
	} catch {
		/* process may already be gone */
	}
}
