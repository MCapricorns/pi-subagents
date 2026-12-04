/** One-time "you are on a new version" notice that points at Swarm mode. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureSafeSubagentsRoot, getSubagentsRoot } from "../execution/spawn.ts";

const STATE_FILE = "last-announced-version.txt";

async function currentVersion(): Promise<string | undefined> {
	try {
		const raw = await readFile(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8");
		const parsed = JSON.parse(raw) as { version?: unknown };
		return typeof parsed.version === "string" ? parsed.version : undefined;
	} catch {
		return undefined;
	}
}

/** Notify once per installed version. The marker lives in the managed storage
 * root, never in `~/.pi/agent/`, and a failed write stays silent so an
 * unwritable state can never nag on every session. */
export async function announceVersionOnce(
	ctx: Pick<ExtensionContext, "ui">,
	configPath: string,
): Promise<void> {
	const version = await currentVersion();
	if (!version) return;
	const file = join(getSubagentsRoot(configPath), STATE_FILE);
	try {
		if ((await readFile(file, "utf8")).trim() === version) return;
	} catch {
		/* first run on this version */
	}
	try {
		ensureSafeSubagentsRoot(configPath);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, version, "utf8");
	} catch {
		return;
	}
	ctx.ui.notify(
		`pi-subagents ${version} is new here. Try Swarm mode for big jobs: /swarm <goal> — named workers plus a nitpicking verifier that reviews their work.`,
		"info",
	);
}
