/** One-time "you are on a new version" notice pointing at Swarm mode. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureSafeSubagentsRoot, getSubagentsRoot } from "../execution/spawn.ts";

const PKG_URL = new URL("../../package.json", import.meta.url);

/** Notify once per installed version; marker stays in managed storage and failed writes stay silent. */
export async function announceVersionOnce(ctx: Pick<ExtensionContext, "ui">, configPath: string): Promise<void> {
	let version: string | undefined;
	try {
		const raw = (JSON.parse(await readFile(fileURLToPath(PKG_URL), "utf8")) as { version?: unknown }).version;
		if (typeof raw === "string") version = raw;
	} catch { return; }
	if (!version) return;
	const file = join(getSubagentsRoot(configPath), "last-announced-version.txt");
	if ((await readFile(file, "utf8").catch(() => "")).trim() === version) return;
	try {
		ensureSafeSubagentsRoot(configPath);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, version, "utf8");
	} catch { return; }
	ctx.ui.notify(`pi-subagents ${version} is new here. Try Swarm mode for big jobs: /swarm <goal> — named workers plus a nitpicking verifier that reviews their work.`, "info");
}
