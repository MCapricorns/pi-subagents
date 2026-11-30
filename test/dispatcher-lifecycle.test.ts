import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadBuiltinAgents } from "../src/delegation/agents.ts";
import { DEFAULT_CONFIG } from "../src/configuration/config.ts";
import { createDispatchCore } from "../src/lifecycle/dispatch-core.ts";
import { createRuntime } from "../src/lifecycle/runtime.ts";
import { getThreadsManifestPath } from "../src/lifecycle/durable.ts";
import { getSubagentsRoot } from "../src/execution/spawn.ts";
import { resetAutomaticCleanupClock } from "../src/isolation/cleanup.ts";
import { monitor } from "../src/presentation/monitor.ts";

describe("dispatcher completion delivery", () => {
	it("waits for settlement cleanup before shutdown completes", { timeout: 15_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cleanup-shutdown-"));
		const pi = { on: () => undefined, getActiveTools: () => [], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "config.json"));
		const manifest = getThreadsManifestPath(runtime.configPath, root);
		await mkdir(dirname(manifest), { recursive: true });
		await writeFile(manifest, JSON.stringify({ version: 1, records: [] }));
		let entered!: () => void;
		const reading = new Promise<void>((resolve) => { entered = resolve; });
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		const originalRead = fsPromises.readFile;
		let reads = 0;
		t.mock.method(fsPromises, "readFile", async (...args: any[]) => {
			if (String(args[0]) === manifest) { reads++; entered(); await blocked; }
			return (originalRead as any)(...args);
		});
		syncBuiltinESMExports();
		let shutdown: Promise<void> | undefined;
		try {
			const core = createDispatchCore(runtime);
			resetAutomaticCleanupClock();
			core.finishRun(monitor.addRun("researcher", "Completed research"), "done", { silent: true });
			await reading;
			let stopped = false;
			shutdown = runtime.shutdown().then(() => { stopped = true; });
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(stopped, false, "shutdown must wait for an in-flight cleanup pass");
			resetAutomaticCleanupClock();
			core.finishRun(monitor.addRun("researcher", "Settled during shutdown"), "done", { silent: true });
			release();
			await shutdown;
			assert.equal(reads, 1, "settlement cannot start another cleanup after shutdown begins");
		} finally {
			release();
			await (shutdown ?? runtime.shutdown());
			t.mock.restoreAll(); syncBuiltinESMExports();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("starts five disjoint shared writers concurrently, rejects a sixth while full, and admits new work after settlement", { timeout: 45_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-concurrent-shared-"));
		const previousScript = process.argv[1];
		const pi = { on: () => undefined, getActiveTools: () => ["write"], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "config.json"));
		try {
			const child = join(root, "child.mjs");
			await writeFile(child, `
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (command.type !== "prompt") continue;
    send({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    writeFileSync(join(process.cwd(), "started-" + process.pid), "");
    const timer = setInterval(() => {
      if (!existsSync(join(process.cwd(), "release"))) return;
      clearInterval(timer);
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "concurrent execution verified" }], stopReason: "stop" } });
      send({ type: "agent_settled" });
    }, 10);
  }
});`, "utf8");
			process.argv[1] = child;
			const core = createDispatchCore(runtime);
			core.setEnvironment({ ctx: { cwd: root, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });
			const starts = await Promise.all(Array.from({ length: 6 }, (_, id) => core.startBackground("worker", "Write independent file " + id, root, "shared")));
			assert.ok(starts.slice(0, 5).every((result) => result.runId !== undefined && result.exitCode === -1));
			assert.equal(starts[5]?.exitCode, 1);
			assert.match(starts[5]?.errorMessage ?? "", /concurrency limit of 5 active subagents is full/u);
			assert.equal(runtime.threads.size, 5);
			// Wait for all five concurrent children to reach the barrier before any finishes.
			while ((await readdir(root)).filter((name) => name.startsWith("started-")).length < 5) {
				t.signal.throwIfAborted();
				assert.deepEqual([...runtime.settledRuns.values()].filter((result) => result.exitCode !== 0).map((result) => result.errorMessage ?? result.stderr), [], "all five concurrent children must start successfully");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(runtime.settledRuns.size, 0);
			await writeFile(join(root, "release"), "");
			await runtime.backgroundQueue.waitForIdle();
			assert.equal(runtime.settledRuns.size, 5);
			assert.ok([...runtime.settledRuns.values()].every((result) => result.exitCode === 0));

			// Once the five runs settle, slots reopen for remaining phases.
			const sixth = await core.startBackground("worker", "Write independent file 5", root, "shared");
			assert.ok(sixth.runId !== undefined && sixth.exitCode === -1);
			await runtime.backgroundQueue.waitForIdle();
			assert.equal(runtime.settledRuns.size, 6);
			assert.equal(runtime.settledRuns.get(sixth.runId)?.exitCode, 0);
		} finally {
			process.argv[1] = previousScript;
			await writeFile(join(root, "release"), "");
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	for (const scenario of ["success", "failure", "await"] as const) {
		it("delivers " + scenario + " through its actual dispatcher route", async () => {
			const root = await mkdtemp(join(tmpdir(), "pi-subagents-dispatch-delivery-"));
			const previousScript = process.argv[1];
			const messages: Array<{ content: string }> = [];
			const pi = {
				on: () => undefined,
				getActiveTools: () => ["read"],
				getAllTools: () => [],
				sendMessage: (message: { content: string }) => messages.push(message),
			} as unknown as ExtensionAPI;
			const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
			try {
				const child = join(root, "child.mjs");
				await writeFile(child, `
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (command.type !== "prompt") continue;
    send({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "delivery verified" }], stopReason: ${scenario === "failure" ? '"error"' : '"stop"'}, ${scenario === "failure" ? 'errorMessage: "provider failed"' : ''} } });
    send({ type: "agent_settled" });
  }
});`, "utf8");
				process.argv[1] = child;
				const core = createDispatchCore(runtime);
				core.setEnvironment({
					ctx: { cwd: root, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext,
					config: DEFAULT_CONFIG,
					agents: loadBuiltinAgents(),
				});
				const started = await core.startBackground("worker", "Check completion delivery", root, "shared", {
					deliveryRoute: scenario === "await" ? "await" : "background",
				});
				assert.ok(started.runId);
				await runtime.threads.get(started.runId)!.generationCompletion;
				const result = runtime.threads.get(started.runId)!.lastResult!;
				assert.equal(result.exitCode, scenario === "failure" ? 1 : 0, result.errorMessage ?? result.stderr);
				assert.ok(runtime.settledRuns.has(started.runId), "the dispatcher registered the result");
				runtime.completionBatcher.flush();
				assert.equal(messages.length, scenario === "await" ? 0 : 1);
				if (scenario === "await") {
					runtime.completeAwaitDelivery([started.runId]);
					runtime.completionBatcher.flush();
					assert.equal(messages.length, 0, "the awaited result is returned only by its tool call");
				}
				if (messages.length) assert.match(messages[0]!.content, scenario === "failure" ? /provider failed/ : /delivery verified/);
				if (scenario === "success") assert.match(messages[0]!.content, /Review handoff: main/u);
				if (scenario === "failure") assert.doesNotMatch(messages[0]!.content, /Review handoff/u);
			} finally {
				process.argv[1] = previousScript;
				await runtime.shutdown();
				monitor.clear();
				await rm(root, { recursive: true, force: true });
			}
		});
	}
});
