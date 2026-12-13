import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsPromises, { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { getRecoveryManifestPath, noteAutomaticCleanupRun } from "../src/storage/cleanup.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { emptyUsage, getResultOutput, monitor, statusLabel } from "../src/core/monitor.ts";
import { formatPhaseLeaseReceipt, loadBuiltinAgents } from "../src/agents/roles.ts";
import { RunControl } from "../src/agents/runner.ts";
import { createRuntime, steerThread } from "../src/agents/runtime.ts";
import { createDispatchCore } from "../src/agents/dispatcher.ts";

describe("dispatcher completion delivery", () => {
	it("waits for settlement cleanup before shutdown completes", { timeout: 15_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cleanup-shutdown-"));
		const pi = { on: () => undefined, getActiveTools: () => [], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "config.json"));
		const manifest = getRecoveryManifestPath(runtime.configPath);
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
			noteAutomaticCleanupRun(0);
			core.finishRun(monitor.addRun("researcher", "Completed research"), "done", { silent: true });
			await reading;
			let stopped = false;
			shutdown = runtime.shutdown().then(() => { stopped = true; });
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(stopped, false, "shutdown must wait for an in-flight cleanup pass");
			noteAutomaticCleanupRun(0);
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

	it("honours a configured slot limit of five: five disjoint shared writers run concurrently and a sixth queues until a slot frees", { timeout: 45_000 }, async (t) => {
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
			core.setEnvironment({ ctx: { cwd: root, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext, config: { ...DEFAULT_CONFIG, maxConcurrent: 5 }, agents: loadBuiltinAgents() });
			const starts = await Promise.all(Array.from({ length: 6 }, (_, id) => core.startBackground("worker", "Write independent file " + id, root, "shared")));
			assert.ok(starts.every((result) => result.runId !== undefined && result.exitCode === -1), "a sixth run queues instead of being rejected");
			assert.equal(runtime.threads.size, 6);
			// Wait for five concurrent children to reach the barrier before any finishes; the sixth holds no slot yet.
			while ((await readdir(root)).filter((name) => name.startsWith("started-")).length < 5) {
				t.signal.throwIfAborted();
				assert.deepEqual([...runtime.settledRuns.values()].filter((result) => result.exitCode !== 0).map((result) => result.errorMessage ?? result.stderr), [], "all five concurrent children must start successfully");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal((await readdir(root)).filter((name) => name.startsWith("started-")).length, 5, "the sixth waits for a free slot");
			const sixth = monitor.findRun(starts[5]!.runId!)!;
			assert.equal(sixth.status, "queued");
			assert.equal(statusLabel(sixth), "queued");
			assert.equal(sixth.activity, "waiting for a free slot (5 running)");
			assert.equal(runtime.settledRuns.size, 0);
			await writeFile(join(root, "release"), "");
			await runtime.backgroundQueue.waitForIdle();
			assert.equal(runtime.settledRuns.size, 6);
			assert.ok([...runtime.settledRuns.values()].every((result) => result.exitCode === 0));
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
				const notices: string[] = [];
				core.setEnvironment({
					ctx: { cwd: root, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: (msg: string) => notices.push(msg) } } as unknown as ExtensionContext,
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
				if (messages.length) {
					const content = messages[0]!.content;
					assert.match(content, scenario === "failure" ? /provider failed/ : /result: /);
					assert.doesNotMatch(content, /Review handoff/u);
				}
				if (scenario === "success") assert.ok(result.resultFile);
				if (scenario === "failure") {
					assert.ok(notices.some((note) => new RegExp(`^✗ #${started.runId} worker stopped: its model failed \\(provider failed\\)$`, "u").test(note)), notices.join("\n"));
				}
			} finally {
				process.argv[1] = previousScript;
				await runtime.shutdown();
				monitor.clear();
				await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
				await rm(root, { recursive: true, force: true });
			}
		});
	}

	it("queues overlapping writers without starving free slots and aborts if an awaited owner retains a failed integration", { timeout: 30_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-write-wait-"));
		const previousScript = process.argv[1];
		const pi = { on: () => undefined, getActiveTools: () => ["read", "write"], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
		try {
			await mkdir(join(root, "src"), { recursive: true });
			await writeFile(join(root, "src", "a.ts"), "initial");
			const child = join(root, "child.mjs");
			await writeFile(child, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
    if (command.message.includes("HOLD-A")) {
      writeFileSync(join(process.cwd(), "started-a"), "");
      const timer = setInterval(() => {
        if (!existsSync(join(process.cwd(), "release-a"))) return;
        clearInterval(timer);
        writeFileSync(join(process.cwd(), "src", "a.ts"), "updated-by-owner");
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "owner done" }], stopReason: "stop" } });
        send({ type: "agent_settled" });
      }, 10);
      continue;
    }
    const text = command.message.includes("WAIT-A")
      ? readFileSync(join(process.cwd(), "src", "a.ts"), "utf8")
      : "disjoint done";
    send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
    send({ type: "agent_settled" });
  }
});`, "utf8");
			process.argv[1] = child;
			const core = createDispatchCore(runtime);
			core.setEnvironment({ ctx: { cwd: root, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });

			const owner = await core.startBackground("worker", "Edit src/a.ts HOLD-A", root, "shared");
			assert.ok(owner.runId);
			while (!(await readdir(root)).includes("started-a")) {
				t.signal.throwIfAborted();
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			// Queue 4 overlapping writers behind #1; none may hold an execution slot.
			const waiters = await Promise.all([1, 2, 3, 4].map((step) =>
				core.startBackground("worker", `Edit src/a.ts WAIT-A step ${step}`, root, "shared")));
			assert.equal(runtime.backgroundQueue.activeCount, 1, "write-blocked runs must not occupy execution slots");
			assert.match(formatPhaseLeaseReceipt([waiters[0]!.runId!], runtime.threads, DEFAULT_CONFIG.maxConcurrent), new RegExp(`queued after #${owner.runId} \\(src/a\\.ts\\)`, "u"));

			// An unrelated run must execute and finish immediately while #1 is still blocked.
			const disjoint = await core.startBackground("researcher", "Inspect src/other.ts DISJOINT", root, "shared");
			assert.ok(disjoint.runId);
			await runtime.threads.get(disjoint.runId)!.generationCompletion;
			assert.equal(runtime.settledRuns.get(disjoint.runId)?.exitCode, 0);
			assert.equal(runtime.settledRuns.has(owner.runId), false, "disjoint run finished while overlapping writers were still blocked");

			await writeFile(join(root, "release-a"), "");
			await runtime.backgroundQueue.waitForIdle();
			assert.equal(getResultOutput(runtime.settledRuns.get(waiters[0]!.runId!)!), "updated-by-owner");
			assert.equal(runtime.threads.get(waiters[0]!.runId!)?.waitingFor, undefined);

			// An awaited owner that fails with a retained worktree must abort queued waiters instead of letting them proceed.
			let settleSynthetic!: () => void;
			const syntheticId = 900;
			runtime.threads.set(syntheticId, {
				id: syntheticId,
				durableId: "fixture-900",
				agentName: "worker",
				task: "Edit src/retained.ts",
				cwd: root,
				executionCwd: root,
				isolation: "worktree",
				state: "running",
				control: new RunControl("Edit src/retained.ts"),
				generationCompletion: new Promise<void>((resolve) => { settleSynthetic = resolve; }),
				lifecycleVersion: 0,
				elapsedMs: 0,
				finalizeIsolation: async () => undefined,
			});
			const blockedWaiter = await core.startBackground("worker", "Update src/retained.ts after synthetic owner", root, "shared");
			assert.ok(blockedWaiter.runId);
			const synthetic = runtime.threads.get(syntheticId)!;
			synthetic.state = "failed";
			synthetic.lastResult = {
				agent: "worker", task: synthetic.task, exitCode: 1, messages: [], stderr: "conflict", usage: emptyUsage(),
				integrationStatus: "retained",
			};
			settleSynthetic();
			await runtime.threads.get(blockedWaiter.runId)!.generationCompletion;
			const abortedResult = runtime.settledRuns.get(blockedWaiter.runId)!;
			assert.equal(abortedResult.exitCode, 1);
			assert.match(abortedResult.errorMessage ?? "", /failed to integrate its worktree changes for src\/retained\.ts/u);
		} finally {
			process.argv[1] = previousScript;
			await writeFile(join(root, "release-a"), "").catch(() => undefined);
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("drops steers buffered on a run that fails before its child starts, and keeps the failure reason", { timeout: 20_000 }, async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-steer-crash-"));
		const pi = { on: () => undefined, getActiveTools: () => [], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
		try {
			// The settings on disk name a model this session cannot provide. Dispatch checks the in-memory settings, the run re-reads the file and fails.
			await writeFile(join(root, "pi-subagents.json"), JSON.stringify({ ...DEFAULT_CONFIG, worker: { model: "fixture/missing", thinking: "low" } }));
			const model = { provider: "fixture", id: "main", reasoning: true };
			const core = createDispatchCore(runtime);
			core.setEnvironment({ ctx: { cwd: root, scopedModels: [], model, modelRegistry: { getAll: () => [model], getAvailable: () => [model] }, ui: { notify: () => undefined } } as unknown as ExtensionContext, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });
			const started = await core.startBackground("worker", "Edit src/a.ts", root, "shared");
			const thread = runtime.threads.get(started.runId!)!;
			assert.equal((await steerThread(thread, "First check the callers", "main")).disposition, "buffered");
			await thread.generationCompletion;
			assert.equal(thread.state, "failed");
			assert.equal(runtime.settledRuns.get(thread.id)!.dispatchFailed, true, "the run failed before any child process existed");
			assert.deepEqual(thread.messages!.map((m) => [m.kind, m.source, m.text, m.state]), [["steer", "main", "First check the callers", "dropped"]], "the buffered steer is dropped once the run is over");
			assert.match(thread.messages![0]!.note ?? "", /^Run failed: worker model fixture\/missing is unavailable in this session\./u);
		} finally {
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});

	it("re-snapshots the worktree baseline instead of reusing a batch baselineCache after waiting for an overlapping shared writer", { timeout: 30_000 }, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-baseline-wait-"));
		const repo = join(root, "repo");
		const previousScript = process.argv[1];
		const pi = { on: () => undefined, getActiveTools: () => ["read", "write"], getAllTools: () => [], sendMessage: () => undefined } as unknown as ExtensionAPI;
		const runtime = createRuntime(pi, join(root, "pi-subagents.json"));
		try {
			await mkdir(join(repo, "src"), { recursive: true });
			execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo, stdio: "ignore" });
			await writeFile(join(repo, "src", "a.ts"), "v1");
			await writeFile(join(repo, "src", "b.ts"), "v1");
			execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });

			const child = join(root, "child.mjs");
			await writeFile(child, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
    if (command.message.includes("SHARED-A")) {
      writeFileSync(join(process.cwd(), "started-shared"), "");
      const timer = setInterval(() => {
        if (!existsSync(join(process.cwd(), "release-shared"))) return;
        clearInterval(timer);
        writeFileSync(join(process.cwd(), "src", "a.ts"), "v2-from-shared");
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "shared updated" }], stopReason: "stop" } });
        send({ type: "agent_settled" });
      }, 10);
      continue;
    }
    const text = command.message.includes("WT-A")
      ? readFileSync(join(process.cwd(), "src", "a.ts"), "utf8")
      : "wt-b done";
    send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
    send({ type: "agent_settled" });
  }
});`, "utf8");
			process.argv[1] = child;
			const core = createDispatchCore(runtime);
			core.setEnvironment({ ctx: { cwd: repo, scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: { notify: () => undefined } } as unknown as ExtensionContext, config: DEFAULT_CONFIG, agents: loadBuiltinAgents() });

			const shared = await core.startBackground("worker", "Edit src/a.ts SHARED-A", repo, "shared");
			assert.ok(shared.runId);
			while (!(await readdir(repo)).includes("started-shared")) {
				t.signal.throwIfAborted();
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			// Batch shares one baselineCache: wtB populates it before shared writes v2,
			// while wtA waits for shared and must NOT reuse wtB's stale v1 snapshot.
			const baselineCache = new Map<string, string>();
			const [wtB, wtA] = await Promise.all([
				core.startBackground("worker", "Edit src/b.ts WT-B", repo, "worktree", { baselineCache }),
				core.startBackground("worker", "Edit src/a.ts WT-A", repo, "worktree", { baselineCache }),
			]);
			assert.ok(wtB.runId && wtA.runId);
			await runtime.threads.get(wtB.runId)!.generationCompletion;
			assert.equal(baselineCache.size, 1, "sibling worktree populated the shared batch baselineCache");

			await writeFile(join(repo, "release-shared"), "");
			await runtime.backgroundQueue.waitForIdle();
			const wtAResult = runtime.settledRuns.get(wtA.runId)!;
			assert.equal(wtAResult.exitCode, 0, wtAResult.errorMessage ?? wtAResult.stderr);
			assert.equal(getResultOutput(wtAResult), "v2-from-shared", "waited worktree must see the shared writer's finished edits");
		} finally {
			process.argv[1] = previousScript;
			await writeFile(join(repo, "release-shared"), "").catch(() => undefined);
			await runtime.shutdown();
			monitor.clear();
			await rm(getSubagentsRoot(runtime.configPath), { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	});
});
