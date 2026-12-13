import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
	BUILTIN_AGENT_NAMES, DEFAULT_CONFIG, DEFAULT_IDLE_TIMEOUT_SEC, DEFAULT_MAX_RESULT_LINES, FOLLOW_WORKER_MODEL,
	initializeConfig, loadConfig, normalizeConfig, updateConfig,
} from "../src/core/config.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-config-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return { root, path: join(root, "pi-subagents.json") };
}

describe("worker configuration", () => {
	it("ships implementation and read-only research with independent default settings", () => {
		assert.deepEqual(BUILTIN_AGENT_NAMES, ["researcher", "worker", "verifier"]);
		assert.deepEqual(DEFAULT_CONFIG, { version: 2, researcher: { thinking: "medium" }, worker: { thinking: "medium" }, verifier: { model: FOLLOW_WORKER_MODEL } }, "the verifier omits thinking so it always runs its model's strongest level");
		assert.deepEqual(DEFAULT_CONFIG.verifier, normalizeConfig(undefined).verifier, "verifier defaults to Worker's model at its strongest thinking");
		assert.equal(DEFAULT_MAX_RESULT_LINES, 120);
		assert.equal(DEFAULT_IDLE_TIMEOUT_SEC, 1800);
	});

	it("accepts only the new schema and ignores every legacy role preference", () => {
		for (const raw of [undefined, null, [], { agentModels: { worker: "test/old" }, agentThinkingLevels: { worker: "max" } }, { version: 0, model: "test/old", thinking: "high" }]) {
			assert.deepEqual(normalizeConfig(raw), DEFAULT_CONFIG);
		}
		assert.deepEqual(normalizeConfig({ ...DEFAULT_CONFIG, worker: { model: " test/worker ", thinking: "high" }, agentModels: { sentinel: "test/review" } }),
			{ ...DEFAULT_CONFIG, worker: { model: "test/worker", thinking: "high" } });
		for (const model of ["noslash", "/model", "provider/", "bad ref/model", 10]) {
			assert.deepEqual(normalizeConfig({ ...DEFAULT_CONFIG, worker: { model, thinking: "ultra" } }), DEFAULT_CONFIG);
		}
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
		it("migrates legacy settings and initializes defaults without keeping legacy files: " + legacy.slice(0, 35), async (t) => {
			const { root, path } = await fixture(t);
			await writeFile(path, legacy);
			const recovery = join(root, "recovery.json");
			await writeFile(recovery, "keep recovery evidence");
			await assert.rejects(loadConfig(path), /Expected version 2/u, "dispatch never turns a bad config into main-model spending");
			assert.equal(await readFile(path, "utf8"), legacy, "dispatch reads do not own initialization");
			assert.equal(await initializeConfig(path), "reset");
			assert.deepEqual(JSON.parse(await readFile(path, "utf8")), DEFAULT_CONFIG);
			assert.equal(await readFile(recovery, "utf8"), "keep recovery evidence");
			assert.deepEqual((await readdir(root)).sort(), ["pi-subagents.json", "recovery.json"]);
		});
	}

	it("preserves unknown version and non-legacy missing-version settings until setup repairs them", async (t) => {
		for (const content of [
			JSON.stringify({ version: 3, researcher: { thinking: "medium" }, worker: { model: "test/future", thinking: "high" } }),
			JSON.stringify({ researcher: { thinking: "medium" }, worker: { model: "test/pinned", thinking: "low" } }),
		]) {
			const { path } = await fixture(t);
			await writeFile(path, content);
			assert.equal(await initializeConfig(path), undefined);
			assert.equal(await readFile(path, "utf8"), content);
			await assert.rejects(loadConfig(path), /Unsupported or invalid settings in .*pi-subagents\.json/u);
			assert.equal(await initializeConfig(path, { repair: true }), "replaced-unreadable");
			assert.deepEqual(await loadConfig(path), DEFAULT_CONFIG);
		}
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

	it("serializes simultaneous initialization so only one caller reports a reset", async (t) => {
		const { path } = await fixture(t);
		await writeFile(path, JSON.stringify({ agentModels: { worker: "test/old" } }));
		const results = await Promise.all([initializeConfig(path), initializeConfig(path), initializeConfig(path)]);
		assert.equal(results.filter((result) => result === "reset").length, 1);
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

	it("keeps a malformed current-version role untouched until setup repairs it", async (t) => {
		const { path } = await fixture(t);
		const researcher = { model: "test/search", thinking: "high" };
		const raw = JSON.stringify({ version: 2, researcher, worker: null });
		await writeFile(path, raw);
		await assert.rejects(loadConfig(path), /Invalid "worker" section in .*pi-subagents\.json/u);
		assert.equal(await initializeConfig(path), undefined);
		assert.equal(await readFile(path, "utf8"), raw);
		assert.equal(await initializeConfig(path, { repair: true }), "repaired");
		assert.deepEqual(await loadConfig(path), { ...DEFAULT_CONFIG, researcher });
	});

	it("rejects and preserves invalid current-version model references and thinking levels without silently choosing defaults", async (t) => {
		const { path } = await fixture(t);
		for (const model of ["typo", "provider/", "", null]) {
			const raw = JSON.stringify({ ...DEFAULT_CONFIG, worker: { model, thinking: "medium" } });
			await writeFile(path, raw);
			await assert.rejects(loadConfig(path), /Invalid worker\.model .* in .*pi-subagents\.json/u);
			assert.equal(await initializeConfig(path), undefined);
			assert.equal(await readFile(path, "utf8"), raw);
			await assert.rejects(loadConfig(path), /Invalid worker\.model /u);
		}
		const badThinking = JSON.stringify({ version: 2, researcher: { model: "test/search", thinking: "medium" }, worker: { model: "test/worker", thinking: "High" } });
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
