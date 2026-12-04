import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/configuration/config.ts";
import { getSubagentsRoot } from "../src/execution/spawn.ts";
import { announceVersionOnce } from "../src/presentation/update-notice.ts";

it("announces a new version once and stays silent afterwards", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-update-notice-"));
	const configPath = join(root, "pi-subagents.json");
	await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG), "utf8");
	const notices: string[] = [];
	const ctx = { ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionContext;
	try {
		await announceVersionOnce(ctx, configPath);
		await announceVersionOnce(ctx, configPath);
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /is new here.*\/swarm <goal>.*verifier/u);
	} finally {
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
});
