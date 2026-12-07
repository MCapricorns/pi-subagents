/** One-time "you are on a new version" notice pointing at Swarm mode. */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureSafeSubagentsRoot } from "../execution/spawn.ts";

const PKG_URL = new URL("../../package.json", import.meta.url);

/** Notify once per installed version; marker stays in managed storage and failed writes stay silent. */
export async function announceVersionOnce(ctx: Pick<ExtensionContext, "ui">, configPath: string): Promise<void> {
	let version: string | undefined;
	try {
		const raw = (JSON.parse(await readFile(fileURLToPath(PKG_URL), "utf8")) as { version?: unknown }).version;
		if (typeof raw === "string") version = raw;
	} catch { return; }
	if (!version) return;
	try {
		// Creates and verifies the managed root (fail-closed) before the marker is read or written.
		const file = join(ensureSafeSubagentsRoot(configPath), "last-announced-version.txt");
		if ((await readFile(file, "utf8").catch(() => "")).trim() === version) return;
		await writeFile(file, version, "utf8");
	} catch { return; }
	ctx.ui.notify(`pi-subagents ${version} is new here. Try Swarm mode for big jobs: /swarm <goal> — named workers plus a nitpicking verifier that reviews their work.`, "info");
}
