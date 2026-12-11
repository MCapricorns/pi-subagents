import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, updateConfig } from "../src/core/config.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { getRecoveryManifestPath } from "../src/storage/cleanup.ts";
import { createRuntime } from "../src/agents/runtime.ts";
import { registerAnnouncements } from "../src/ui/widget.ts";

describe("session-start recovery announcements", () => {
	it("continues initialization when the recovery manifest is unreadable", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-announcements-"));
		const configPath = join(root, "agent", "config.json");
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		const pi = {
			getActiveTools: () => [], getAllTools: () => [],
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => handlers.set(name, handler),
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, configPath);
		const notices: string[] = [];
		const widgets: string[] = [];
		let editorHooks = 0;
		try {
			await updateConfig(configPath, (config) => { config.worker.model = "fixture/missing"; });
			const path = getRecoveryManifestPath(configPath);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, "{unfinished");
			let releaseStartup!: () => void;
			const startup = new Promise<void>((resolve) => { releaseStartup = resolve; });
			registerAnnouncements(pi, runtime, { waitForStartup: () => startup, onIdleInterrupt: () => false });
			const started = handlers.get("session_start")!({}, {
				cwd: root, mode: "tui", hasUI: true, modelRegistry: { getAvailable: () => [] }, isIdle: () => true,
				ui: { notify: (message: string) => notices.push(message), setWidget: (id: string) => widgets.push(id), setEditorComponent: () => { editorHooks++; } },
			} as unknown as ExtensionContext);
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(notices, [], "recovery notices wait for the startup sweep");
			assert.deepEqual(widgets, ["pi-subagents"], "the active-runs widget does not wait for the startup sweep");
			assert.equal(editorHooks, 1, "the idle-Esc hook does not wait for the startup sweep");
			releaseStartup();
			await started;
			assert.deepEqual(widgets, ["pi-subagents"]);
			assert.ok(notices.some((message) => /recovery inspection failed.*continuing startup/iu.test(message)));
			assert.equal((await loadConfig(configPath)).worker.model, "fixture/missing");
			assert.ok(notices.some((message) => /preserved.*dispatch is paused/iu.test(message)));
			assert.equal(await readFile(path, "utf8"), "{unfinished", "startup must preserve the unreadable manifest");
		} finally { await runtime.shutdown(); await rm(getSubagentsRoot(configPath), { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
	});

	it("preserves worker settings outside the session scope and warns at startup", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-announcements-"));
		const configPath = join(root, "agent", "config.json");
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		const pi = {
			getActiveTools: () => [], getAllTools: () => [],
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => handlers.set(name, handler),
		} as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, configPath);
		const notices: string[] = [];
		const scoped = { provider: "test", id: "scoped" };
		const outside = { provider: "test", id: "outside" };
		try {
			await updateConfig(configPath, (config) => { config.worker = { model: "test/outside", thinking: "high" }; });
			registerAnnouncements(pi, runtime);
			await handlers.get("session_start")!({}, {
				cwd: root, mode: "print", hasUI: false,
				modelRegistry: { getAvailable: () => [scoped, outside] },
				scopedModels: [{ model: scoped }],
				ui: { notify: (message: string) => notices.push(message) },
			} as unknown as ExtensionContext);
			assert.deepEqual((await loadConfig(configPath)).worker.model, "test/outside");
			const warnings = notices.filter((message) => !/is new here/u.test(message));
			assert.equal(warnings.length, 1);
			assert.match(warnings[0]!, /worker model test\/outside is unavailable.*preserved and dispatch is paused.*\/scoped-models/u);
		} finally { await runtime.shutdown(); await rm(getSubagentsRoot(configPath), { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
	});

	for (const broken of ["{broken", JSON.stringify({ ...DEFAULT_CONFIG, worker: { model: "typo", thinking: "medium" } })]) {
		it(`preserves invalid current settings on session_start and warns: ${broken.slice(0, 20)}`, async () => {
			const root = await mkdtemp(join(tmpdir(), "pi-subagents-announcements-"));
			const configPath = join(root, "agent", "config.json");
			const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
			const pi = {
				getActiveTools: () => [], getAllTools: () => [],
				on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => handlers.set(name, handler),
			} as unknown as ExtensionAPI;
			const runtime = createRuntime(pi, configPath);
			const notices: string[] = [];
			try {
				await mkdir(dirname(configPath), { recursive: true });
				await writeFile(configPath, broken, "utf8");
				registerAnnouncements(pi, runtime);
				await handlers.get("session_start")!({}, {
					cwd: root, mode: "print", hasUI: false,
					modelRegistry: { getAvailable: () => [] },
					scopedModels: [],
					ui: { notify: (message: string) => notices.push(message) },
				} as unknown as ExtensionContext);
				assert.equal(await readFile(configPath, "utf8"), broken);
				const warnings = notices.filter((message) => !/is new here/u.test(message));
				assert.equal(warnings.length, 1);
				assert.match(warnings[0]!, /Dispatch is paused/u);
			} finally { await runtime.shutdown(); await rm(getSubagentsRoot(configPath), { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
		});
	}
});
