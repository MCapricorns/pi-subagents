import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
	BUILTIN_AGENT_NAMES, DEFAULT_CONFIG, DEFAULT_IDLE_TIMEOUT_SEC, DEFAULT_MAX_CONCURRENT_SUBAGENTS, DEFAULT_MAX_RESULT_LINES, FOLLOW_WORKER_MODEL,
	initializeConfig, loadConfig, MAX_CONCURRENT_SUBAGENTS_LIMIT, normalizeConfig, updateConfig,
} from "../src/core/config.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-config-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return { root, path: join(root, "pi-subagents.json") };
}

describe("worker configuration", () => {
	it("ships implementation and read-only research with independent default settings", () => {
		assert.deepEqual(BUILTIN_AGENT_NAMES, ["researcher", "worker", "verifier"]);
		assert.deepEqual(DEFAULT_CONFIG, { version: 3, maxConcurrent: 8, researcher: { thinking: "medium" }, worker: { thinking: "medium" }, verifier: { model: FOLLOW_WORKER_MODEL } }, "the verifier omits thinking so it always runs its model's strongest level");
		assert.deepEqual(DEFAULT_CONFIG.verifier, normalizeConfig(undefined).verifier, "verifier defaults to Worker's model at its strongest thinking");
		assert.equal(DEFAULT_MAX_CONCURRENT_SUBAGENTS, 8);
		assert.equal(MAX_CONCURRENT_SUBAGENTS_LIMIT, 32);
		assert.equal(DEFAULT_MAX_RESULT_LINES, 120);
		assert.equal(DEFAULT_IDLE_TIMEOUT_SEC, 1800);
	});

	it("ignores legacy role preferences and anything that is not an object", () => {
		for (const raw of [undefined, null, [], { agentModels: { worker: "test/old" }, agentThinkingLevels: { worker: "max" } }, { version: 0, model: "test/old", thinking: "high" }]) {
			assert.deepEqual(normalizeConfig(raw), DEFAULT_CONFIG);
		}
		assert.deepEqual(normalizeConfig({ ...DEFAULT_CONFIG, worker: { model: " test/worker ", thinking: "high" }, agentModels: { sentinel: "test/review" } }),
			{ ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } });
		for (const model of ["noslash", "/model", "provider/", "bad ref/model", 10]) {
			assert.deepEqual(normalizeConfig({ ...DEFAULT_CONFIG, worker: { model, thinking: "ultra" } }), DEFAULT_CONFIG);
		}
	});

	it("reads the slot limit as a positive whole number, clamps it to the ceiling, and uses the default for anything else", () => {
		const limitOf = (maxConcurrent: unknown) => normalizeConfig({ ...DEFAULT_CONFIG, maxConcurrent }).maxConcurrent;
		assert.equal(limitOf(12), 12);
		assert.equal(limitOf(1), 1);
		assert.equal(limitOf(MAX_CONCURRENT_SUBAGENTS_LIMIT + 1), MAX_CONCURRENT_SUBAGENTS_LIMIT, "a larger whole number is clamped, not rejected");
		assert.deepEqual([0, -3, 2.5, "8", null].map((value) => limitOf(value)), [8, 8, 8, 8, 8], "anything that is not a positive whole number means the default");
		assert.equal(normalizeConfig({ version: 2, worker: { thinking: "high" } }).maxConcurrent, DEFAULT_MAX_CONCURRENT_SUBAGENTS, "a file from before the setting existed gets the default");
	});

	it("creates missing settings once and keeps current settings untouched", async (t) => {
		const { path } = await fixture(t);
		assert.equal(await initializeConfig(path), "created");
		await updateConfig(path, (config) => { config.worker = { model: "test/worker", thinking: "high" }; });
		const time = new Date("2000-01-01T00:00:00Z");
		await utimes(path, time, time);
		const before = await stat(path);
		assert.equal(await initializeConfig(path), undefined);
		assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } });
	});

	for (const legacy of [JSON.stringify({ agentModels: { worker: "test/old", sentinel: "test/review" }, agentThinkingLevels: { worker: "max" } }), JSON.stringify({ version: 1, model: "test/old", thinking: "high" })]) {
		it("silently upgrades legacy settings on the first read without keeping the legacy file: " + legacy.slice(0, 35), async (t) => {
			const { root, path } = await fixture(t);
			await writeFile(path, legacy);
			const recovery = join(root, "recovery.json");
			await writeFile(recovery, "keep recovery evidence");
			assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG, "a legacy file reads as the defaults: its model preferences belong to a schema this release no longer has");
			assert.deepEqual(JSON.parse(await readFile(path, "utf8")), DEFAULT_CONFIG, "the upgrade is stored without a prompt");
			assert.equal(await initializeConfig(path), undefined, "and nothing is left for setup to report");
			assert.equal(await readFile(recovery, "utf8"), "keep recovery evidence");
			assert.deepEqual((await readdir(root)).sort(), ["pi-subagents.json", "recovery.json"]);
		});
	}

	it("upgrades a version 2 file in place, keeping every role setting and adding the default slot limit", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, JSON.stringify({ version: 2, researcher: { model: "test/search", thinking: "low" }, worker: { thinking: "high" } }));
		const expected = { ...DEFAULT_CONFIG, researcher: { model: "test/search", thinking: "low" }, worker: { thinking: "high" } };
		assert.deepEqual(await loadConfig(path), expected);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected, "the upgrade is stored without a prompt");
		const time = new Date("2000-01-01T00:00:00Z");
		await utimes(path, time, time);
		const before = await stat(path);
		await loadConfig(path);
		assert.equal((await stat(path)).mtimeMs, before.mtimeMs, "an upgraded file is not rewritten again");
	});

	it("stores an update to an older file in the current format", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, JSON.stringify({ version: 2, worker: { model: "test/worker", thinking: "high" } }));
		await updateConfig(path, (config) => { config.researcher.model = "test/search"; });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...DEFAULT_CONFIG, researcher: { thinking: "medium", model: "test/search" }, worker: { model: "test/worker", thinking: "high" } });
	});

	it("rewrites the slot limit only when the file does not state the one in effect", async (t) => {
		const { path } = await fixture(t);
		const storedLimit = async () => JSON.parse(await readFile(path, "utf8")).maxConcurrent;
		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, maxConcurrent: 12 }));
		const stated = await readFile(path, "utf8");
		assert.equal((await loadConfig(path)).maxConcurrent, 12);
		assert.equal(await readFile(path, "utf8"), stated, "a valid limit is never rewritten");
		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, maxConcurrent: 500 }));
		assert.equal((await loadConfig(path)).maxConcurrent, MAX_CONCURRENT_SUBAGENTS_LIMIT);
		assert.equal(await storedLimit(), MAX_CONCURRENT_SUBAGENTS_LIMIT, "a clamped limit is stored as the number in effect");
		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, maxConcurrent: "8" }));
		assert.equal((await loadConfig(path)).maxConcurrent, DEFAULT_MAX_CONCURRENT_SUBAGENTS);
		assert.equal(await storedLimit(), DEFAULT_MAX_CONCURRENT_SUBAGENTS, "so is the default that replaced an unusable value");
		await writeFile(path, JSON.stringify({ version: 3, worker: { thinking: "high" } }));
		assert.equal((await loadConfig(path)).maxConcurrent, DEFAULT_MAX_CONCURRENT_SUBAGENTS);
		assert.equal(await storedLimit(), DEFAULT_MAX_CONCURRENT_SUBAGENTS, "a current file that omits the limit gains the default");
	});

	it("keeps serving upgraded settings when the file cannot be rewritten yet", async (t) => {
		const { path } = await fixture(t);
		const older = JSON.stringify({ version: 2, worker: { model: "test/worker", thinking: "high" } });
		await writeFile(path, older);
		const original = fs.writeFile;
		t.mock.method(fs, "writeFile", async (...args: any[]) => {
			if (String(args[0]).endsWith(".tmp")) throw new Error("disk full");
			return (original as any)(...args);
		});
		syncBuiltinESMExports();
		try {
			assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } }, "an upgrade that cannot be stored yet still takes effect");
			assert.equal(await readFile(path, "utf8"), older, "and the older file is left as it was");
		} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		await loadConfig(path);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } }, "the next load stores the upgrade");
	});

	it("leaves a newer-version file alone until setup replaces it", async (t) => {
		const { path } = await fixture(t);
		const content = JSON.stringify({ version: 4, researcher: { thinking: "medium" }, worker: { model: "test/future", thinking: "high" } });
		await writeFile(path, content);
		await assert.rejects(loadConfig(path), /Unsupported or invalid settings in .*pi-subagents\.json \(version 4\)/u);
		assert.equal(await readFile(path, "utf8"), content, "a file this release does not understand is never rewritten by a read");
		assert.equal(await initializeConfig(path), undefined);
		assert.equal(await readFile(path, "utf8"), content);
		assert.equal(await initializeConfig(path, { repair: true }), "replaced-unreadable");
		assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG);
	});

	it("upgrades a file that lost its version number, keeping the role settings it still states", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, JSON.stringify({ researcher: { thinking: "medium" }, worker: { model: "test/pinned", thinking: "low" } }));
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/pinned", thinking: "low" } });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...DEFAULT_CONFIG, worker: { model: "test/pinned", thinking: "low" } });
	});

	it("gives an omitted role section that role's default at any version", async (t) => {
		const { path } = await fixture(t);
		const { researcher: _researcher, verifier: _verifier, ...partial } = DEFAULT_CONFIG;
		await writeFile(path, JSON.stringify({ ...partial, worker: { model: "test/worker" } }));
		const content = await readFile(path, "utf8");
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "medium" } });
		assert.equal(await initializeConfig(path), undefined, "a current file with an omitted section is already complete");
		assert.equal(await readFile(path, "utf8"), content);
		await writeFile(path, JSON.stringify({ agentModels: { worker: "test/old" } }));
		assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG, "a legacy file has no role sections at all and still upgrades");
	});
	it("reports a malformed version number instead of treating it as an older file", async (t) => {
		const { path } = await fixture(t);
		for (const version of ["3", null, true, 3.5]) {
			const raw = JSON.stringify({ version, worker: { model: "test/worker" } });
			await writeFile(path, raw);
			await assert.rejects(loadConfig(path), /Unsupported or invalid settings in .*pi-subagents\.json/u);
			assert.equal(await readFile(path, "utf8"), raw, "never rewritten");
			assert.equal(await initializeConfig(path), undefined);
		}
	});

	it("re-reads under the lock, so a concurrent writer's newer content is never overwritten", async (t) => {
		const { path } = await fixture(t);
		const older = JSON.stringify({ version: 2, worker: { model: "test/old" } }), newer = JSON.stringify({ ...DEFAULT_CONFIG, worker: { model: "test/new", thinking: "high" } });
		await writeFile(path, newer);
		const original = fs.readFile;
		let reads = 0;
		t.mock.method(fs, "readFile", async (...args: any[]) => (String(args[0]) === path && ++reads === 1 ? older : (original as any)(...args)));
		syncBuiltinESMExports();
		try {
			assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/new", thinking: "high" } }, "the settings returned are the ones seen under the lock");
			assert.equal(await readFile(path, "utf8"), newer, "a stale first read never overwrites what another writer stored since");
		} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	});

	it("preserves unparseable JSON instead of overwriting half-edited settings", async (t) => {
		const { path } = await fixture(t);
		const broken = "{broken";
		await writeFile(path, broken);
		assert.equal(await initializeConfig(path), undefined);
		assert.equal(await readFile(path, "utf8"), broken);
		await assert.rejects(loadConfig(path), /Invalid JSON in .*pi-subagents\.json/u);
	});

	it("accepts a leading UTF-8 BOM without overwriting valid settings", async (t) => {
		const { path } = await fixture(t);
		const content = "\uFEFF" + JSON.stringify({ ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } });
		await writeFile(path, content, "utf8");
		assert.equal(await initializeConfig(path), undefined);
		assert.equal(await readFile(path, "utf8"), content);
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } });
	});

	it("serializes simultaneous initialization so only one caller reports the upgrade", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, JSON.stringify({ agentModels: { worker: "test/old" } }));
		const results = await Promise.all([initializeConfig(path), initializeConfig(path), initializeConfig(path)]);
		assert.equal(results.filter((result) => result === "upgraded").length, 1);
		assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG);
	});

	it("serializes updates to independent roles without losing either change", async (t) => {
		const { path } = await fixture(t);
		await Promise.all([
			updateConfig(path, (config) => { config.researcher.model = "test/search"; }),
			updateConfig(path, (config) => { config.worker.thinking = "high"; }),
		]);
		assert.deepEqual(await loadConfig(path), {
			...DEFAULT_CONFIG, researcher: { thinking: "medium", model: "test/search" }, worker: { thinking: "high" },
		});
	});

	it("keeps a malformed role untouched until setup repairs it, whichever release wrote the file", async (t) => {
		const researcher = { model: "test/search", thinking: "high" };
		for (const version of [2, 3]) {
			const { path } = await fixture(t);
			const raw = JSON.stringify({ version, researcher, worker: null });
			await writeFile(path, raw);
			await assert.rejects(loadConfig(path), /Invalid "worker" section in .*pi-subagents\.json/u);
			assert.equal(await readFile(path, "utf8"), raw, "a malformed value is reported, never silently repaired or upgraded over");
			assert.equal(await initializeConfig(path), undefined);
			assert.equal(await readFile(path, "utf8"), raw);
			assert.equal(await initializeConfig(path, { repair: true }), "repaired");
			assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, researcher });
		}
	});

	it("rejects and preserves invalid model references and thinking levels without silently choosing defaults", async (t) => {
		const { path } = await fixture(t);
		for (const model of ["typo", "provider/", "", null]) {
			const raw = JSON.stringify({ ...DEFAULT_CONFIG, worker: { model, thinking: "medium" } });
			await writeFile(path, raw);
			await assert.rejects(loadConfig(path), /Invalid worker\.model .* in .*pi-subagents\.json/u);
			assert.equal(await initializeConfig(path), undefined);
			assert.equal(await readFile(path, "utf8"), raw);
			await assert.rejects(loadConfig(path), /Invalid worker\.model /u);
		}
		const badThinking = JSON.stringify({ ...DEFAULT_CONFIG, researcher: { model: "test/search", thinking: "medium" }, worker: { model: "test/worker", thinking: "High" } });
		await writeFile(path, badThinking);
		await assert.rejects(loadConfig(path), /Invalid worker\.thinking "High" in .*pi-subagents\.json: must be one of off, minimal, low, medium, high, xhigh, max/u);
		assert.equal(await initializeConfig(path), undefined);
		assert.equal(await readFile(path, "utf8"), badThinking);
		assert.equal(await initializeConfig(path, { repair: true }), "repaired");
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, researcher: { model: "test/search", thinking: "medium" }, worker: { model: "test/worker", thinking: "medium" } });
	});

	it("repairs a broken file only when setup asks, keeping every valid field", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, "{broken");
		assert.equal(await initializeConfig(path, { repair: true }), "replaced-unreadable");
		assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG);

		await writeFile(path, JSON.stringify({
			...DEFAULT_CONFIG,
			researcher: { model: "test/researcher", thinking: "low" },
			worker: { model: "typo", thinking: "high" },
		}));
		assert.equal(await initializeConfig(path, { repair: true }), "repaired");
		assert.deepEqual(await loadConfig(path), {
			...DEFAULT_CONFIG,
			researcher: { model: "test/researcher", thinking: "low" },
			worker: { thinking: "high" },
		});
		assert.equal(await initializeConfig(path, { repair: true }), undefined, "a valid file is never rewritten");
	});

	it("preserves the old file when preparing its replacement fails", async (t) => {
		const { path } = await fixture(t);
		const legacy = JSON.stringify({ agentModels: { worker: "test/old" } });
		await writeFile(path, legacy);
		const original = fs.writeFile;
		t.mock.method(fs, "writeFile", async (...args: any[]) => {
			if (String(args[0]).endsWith(".tmp")) throw new Error("disk full");
			return (original as any)(...args);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(initializeConfig(path), /disk full/u);
			assert.equal(await readFile(path, "utf8"), legacy);
		} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	});

	it("does not delete unreadable settings", async (t) => {
		const { path } = await fixture(t);
		const { mkdir } = await import("node:fs/promises");
		await mkdir(path);
		await assert.rejects(initializeConfig(path));
		assert.ok((await stat(path)).isDirectory());
		await assert.rejects(loadConfig(path));
	});

	it("validates, normalizes, and repairs verifier settings fail-closed", async (t) => {
		const { path } = await fixture(t);
		// An empty or missing verifier block falls back to the role default: follow worker at the strongest thinking level.
		assert.deepEqual(normalizeConfig({ ...DEFAULT_CONFIG, verifier: {} }), DEFAULT_CONFIG, "empty verifier block means follow worker");
		assert.deepEqual(normalizeConfig({ version: 2, researcher: { thinking: "medium" }, worker: { thinking: "medium" } }), DEFAULT_CONFIG, "a two-role config gains the verifier default");
		assert.deepEqual(
			normalizeConfig({ ...DEFAULT_CONFIG, verifier: { model: "main", thinking: "xhigh" } }),
			{ ...DEFAULT_CONFIG, verifier: { model: "main", thinking: "xhigh" } },
			'"main" is the legacy follow-main spelling and is kept as such',
		);
		assert.deepEqual(
			normalizeConfig({ ...DEFAULT_CONFIG, verifier: { model: " test/strong " } }),
			{ ...DEFAULT_CONFIG, verifier: { model: "test/strong" } },
		);

		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, verifier: { model: "main", thinking: "high" } }));
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, verifier: { model: "main", thinking: "high" } });

		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, verifier: { model: "bad-ref", thinking: "high" } }));
		await assert.rejects(loadConfig(path), /Invalid verifier\.model/u);
		assert.equal(await initializeConfig(path, { repair: true }), "repaired");
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, verifier: { model: FOLLOW_WORKER_MODEL, thinking: "high" } }, "an invalid model falls back to follow worker while the saved thinking is kept");

		await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, verifier: { model: "test/strong", thinking: "turbo" } }));
		await assert.rejects(loadConfig(path), /Invalid verifier\.thinking/u);
		assert.equal(await initializeConfig(path, { repair: true }), "repaired");
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, verifier: { model: "test/strong" } }, "an invalid thinking falls back to the strongest level");
	});
});
