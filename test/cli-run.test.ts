import assert from "node:assert/strict";
import childProcess, { spawnSync, type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { appendBoundedStderr, buildChildLaunchArgs, CHILD_STDERR_MAX_CHARS, RunControl, runCliAgentAttempt, runWorker, type SteeringReceipt } from "../src/agents/runner.ts";
import { getResultOutput, isFailedResult, isModelLevelFailure } from "../src/core/monitor.ts";

/** Minimal Pi RPC child: answers the initial prompt by running `onPrompt`. */
const fakeChildScript = (onPrompt: string, onSteer?: string, onUiResponse?: string): string => `
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const assistant = (stopReason, text = "", errorMessage) => send({
 type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage }
});
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", chunk => {
 buffer += chunk;
 let index;
 while ((index = buffer.indexOf("\\n")) >= 0) {
  const command = JSON.parse(buffer.slice(0, index));
  buffer = buffer.slice(index + 1);
  if (command.type === "steer") { ${onSteer ?? ""} continue; }
  if (command.type === "extension_ui_response") { ${onUiResponse ?? ""} continue; }
  if (command.type !== "prompt") continue;
  send({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
  send({ type: "agent_start" });
  ${onPrompt}
 }
});
`;

async function withChild(
	onPrompt: string,
	verify: (result: Awaited<ReturnType<typeof runCliAgentAttempt>>, receipt?: SteeringReceipt) => void,
	stopOnStart = false,
	onSteer?: string,
	env?: NodeJS.ProcessEnv,
	onUiResponse?: string,
	timeoutMs = 10_000,
	idleTimeoutMs = 0,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-cli-test-"));
	const child = join(root, "child.mjs");
	const previousScript = process.argv[1];
	await writeFile(child, fakeChildScript(onPrompt, onSteer, onUiResponse), "utf8");
	try {
		process.argv[1] = child;
		const control = new RunControl("Test native Pi");
		let steering: Promise<SteeringReceipt> | undefined;
		const result = await runCliAgentAttempt({
			defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "" },
			agentName: "worker", task: "Test native Pi", thinkingLevel: "off", idleTimeoutMs,
			scratchRoot: join(root, "tmp"), prompt: "Test native Pi", control, env,
			signal: AbortSignal.timeout(timeoutMs), startupTimeoutMs: 5_000,
			onLive: (event) => {
				if (stopOnStart && event.kind === "status" && event.status === "running") void control.stop("User cancelled");
				if (onSteer && !steering && event.kind === "status" && event.status === "running") {
					steering = control.steer("Please check the caller");
					void steering.catch(() => undefined);
				}
			},
		});
		if (stopOnStart) await control.stop("User cancelled");
		verify(result, steering ? await steering : undefined);
	} finally {
		process.argv[1] = previousScript;
		await rm(root, { recursive: true, force: true });
	}
}

describe("child launch arguments", () => {
	const base = { thinkingLevel: "high" as const };

	function valueOf(args: string[], flag: string): string | undefined {
		const index = args.indexOf(flag);
		return index === -1 ? undefined : args[index + 1];
	}

	it("keeps MCP tools for a role that inherits the parent's tools", () => {
		const args = buildChildLaunchArgs({ ...base, agent: { model: "anthropic/claude-sonnet" } });
		assert.equal(valueOf(args, "--tools"), undefined);
		assert.equal(args.includes("--no-tools"), false);
		assert.equal(valueOf(args, "--exclude-tools"), "subagent,subagent_status,subagent_message,swarm,swarm_post,swarm_board,swarm_spawn");
		assert.equal(valueOf(args, "--model"), "anthropic/claude-sonnet");
		assert.equal(valueOf(args, "--thinking"), "high");
	});

	it("keeps an explicit role list a strict intersection, MCP tools included", () => {
		const readOnly = buildChildLaunchArgs({ ...base, agent: { tools: ["read", "grep"] } });
		assert.equal(valueOf(readOnly, "--tools"), "read,grep");
		assert.equal(valueOf(readOnly, "--exclude-tools"), "subagent,subagent_status,subagent_message,swarm,swarm_post,swarm_board,swarm_spawn,mcp__*");

		const named = buildChildLaunchArgs({ ...base, agent: { tools: ["read", "mcp__docs__search"] } });
		assert.equal(valueOf(named, "--tools"), "read,mcp__docs__search");
		// `--tools` filters MCP tools once an entry names one.
		assert.equal(valueOf(named, "--exclude-tools"), "subagent,subagent_status,subagent_message,swarm,swarm_post,swarm_board,swarm_spawn");

		const swarmChild = buildChildLaunchArgs({
			...base,
			agent: { tools: ["read", "grep", "swarm_post", "swarm_board"] },
			extraToolNames: ["swarm_post", "swarm_board"],
		});
		assert.equal(valueOf(swarmChild, "--tools"), "read,grep,swarm_post,swarm_board");
		assert.equal(valueOf(swarmChild, "--exclude-tools"), "subagent,subagent_status,subagent_message,swarm,swarm_spawn,mcp__*");

		const swarmHelperSpawner = buildChildLaunchArgs({
			...base,
			agent: { tools: ["read", "edit", "swarm_post", "swarm_board", "swarm_spawn"] },
			extraToolNames: ["swarm_post", "swarm_board", "swarm_spawn"],
		});
		assert.equal(valueOf(swarmHelperSpawner, "--exclude-tools"), "subagent,subagent_status,subagent_message,swarm,mcp__*");
	});

	it("installs the console policy as an explicit extension only on Windows", () => {
		const args = buildChildLaunchArgs({ ...base, agent: {} });
		const extension = valueOf(args, "--extension");
		if (process.platform === "win32") assert.match(extension ?? "", /hidden-console\.cjs$/u);
		else assert.equal(extension, undefined);

		const withExtra = buildChildLaunchArgs({
			...base,
			agent: { tools: ["read", "git_read"] },
			extraExtensions: ["/ext/researcher-git-extension.ts"],
			toolActivationPath: "/tmp/activate-researcher-tools.mjs",
		});
		const extensions = withExtra.flatMap((entry, index) => (entry === "--extension" ? [withExtra[index + 1]] : []));
		assert.ok(extensions.includes("/ext/researcher-git-extension.ts"));
		assert.ok(extensions.includes("/tmp/activate-researcher-tools.mjs"));
	});

	it("starts a child without tools when the role resolved to none", () => {
		const args = buildChildLaunchArgs({ ...base, agent: { tools: [] } });
		assert.equal(args.includes("--no-tools"), true);
		assert.equal(valueOf(args, "--tools"), undefined);
	});

	it("resumes an existing session and starts a named one otherwise", () => {
		const fresh = buildChildLaunchArgs({
			...base,
			agent: {},
			sessionDir: "/sessions/run",
			sessionId: "abc",
		});
		assert.equal(valueOf(fresh, "--session-dir"), "/sessions/run");
		assert.equal(valueOf(fresh, "--session-id"), "abc");
		assert.equal(fresh.includes("--session"), false);

		const resumed = buildChildLaunchArgs({
			...base,
			agent: {},
			sessionDir: "/sessions/run",
			sessionId: "abc",
			resumeExistingSession: true,
		});
		assert.equal(valueOf(resumed, "--session"), "abc");
		assert.equal(resumed.includes("--session-id"), false);
		assert.equal(buildChildLaunchArgs({ ...base, agent: {} }).includes("--no-session"), true);
	});
});

describe("stable steering receipts", () => {
	it("preserves the receipt returned by the attached attempt", async () => {
		const control = new RunControl("Fixture");
		const token = control.beginAttempt();
		const receipt: SteeringReceipt = { requestId: "native-7", disposition: "handled", acknowledgedAt: 123 };
		control.attach(token, { stop: async () => {}, steer: async () => receipt });
		control.updateAttemptPhase(token, "running");
		assert.equal(await control.steer("Additional instruction"), receipt);
	});

});


describe("bounded stderr retention", () => {
	it("keeps short output whole and trims long output to its newest tail", () => {
		assert.equal(appendBoundedStderr("ab", "cd", 10), "abcd");
		assert.equal(appendBoundedStderr("abcdef", "ghij", 5), "fghij");
		assert.equal(appendBoundedStderr("", "0123456789", 4), "6789");
	});
});


describe("native RPC child lifecycle", () => {
	it("settles native descriptor exhaustion without an unhandled child error", () => {
		const moduleUrl = new URL("../src/agents/runner.ts", import.meta.url).href;
		const fixture = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module", "--eval", `
import assert from "node:assert/strict";
import { runCliAgentAttempt } from ${JSON.stringify(moduleUrl)};
const nativeProcess = process.binding("process_wrap").Process.prototype;
const originalSpawn = nativeProcess.spawn;
for (const code of ["EMFILE", "ENFILE"]) {
 // Exercise Node's real missing-stdio and next-tick error path without
 // consuming file descriptors or launching a child.
 nativeProcess.spawn = () => process.binding("uv")["UV_" + code];
 try {
  const result = await runCliAgentAttempt({
   defaultCwd: process.cwd(), agent: { name: "researcher", description: "fixture", systemPrompt: "" },
   agentName: "researcher", task: "Test failed spawn", thinkingLevel: "off", idleTimeoutMs: 0,
   scratchRoot: process.cwd(), prompt: "Test failed spawn", startupTimeoutMs: 1_000,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.dispatchFailed, true);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, new RegExp("Failed to start.*" + code));
 } finally { nativeProcess.spawn = originalSpawn; }
}
console.log("fixture survived both spawn failures");
`], { encoding: "utf8", windowsHide: true, timeout: 45_000 });
		assert.ifError(fixture.error);
		assert.equal(fixture.status, 0, fixture.stderr || fixture.stdout);
		assert.match(fixture.stdout, /fixture survived both spawn failures/u);
	});

	it("launches a hidden child while preserving RPC pipes and process-group policy", async (t) => {
		const original = childProcess.spawn;
		const launches: SpawnOptions[] = [];
		t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
			if (command === process.execPath) launches.push(options);
			return original(command, args, options);
		});
		syncBuiltinESMExports();
		t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
		await withChild('assistant("stop", "RPC still works"); send({type:"agent_settled"});', (result) => {
			assert.equal(result.exitCode, 0);
			assert.equal(getResultOutput(result), "RPC still works");
		});
		assert.equal(launches.length, 1);
		assert.equal(launches[0]!.windowsHide, true);
		assert.equal(launches[0]!.shell, false);
		assert.deepEqual(launches[0]!.stdio, ["pipe", "pipe", "pipe"]);
		assert.equal(launches[0]!.detached, process.platform !== "win32");
	});

	it("preloads descendant console handling without replacing the inherited environment", async () => {
		const env = { ...process.env, NODE_OPTIONS: "--no-warnings", PI_SUBAGENT_DEPTH: "2", FIXTURE_VALUE: "kept", OSC7577_TOKEN: "secret-resume-token" };
		await withChild(`assistant("stop", JSON.stringify({
 nodeOptions: process.env.NODE_OPTIONS, depth: process.env.PI_SUBAGENT_DEPTH, value: process.env.FIXTURE_VALUE, resumeToken: process.env.OSC7577_TOKEN
})); send({type:"agent_settled"});`, (result) => {
			assert.equal(result.exitCode, 0, result.stderr);
			const inherited = JSON.parse(getResultOutput(result));
			assert.equal(inherited.depth, "3");
			assert.equal(inherited.value, "kept");
			assert.equal(inherited.resumeToken, undefined);
			if (process.platform === "win32") assert.match(inherited.nodeOptions, /^--no-warnings --require .*hidden-console\.cjs/u);
			else assert.equal(inherited.nodeOptions, "--no-warnings");
		}, false, undefined, env);
		assert.equal(env.NODE_OPTIONS, "--no-warnings");
		assert.equal(env.PI_SUBAGENT_DEPTH, "2");
		assert.equal(env.OSC7577_TOKEN, "secret-resume-token");
	});

	for (const disposition of ["queued", "handled"]) {
		it(`returns the child steering receipt for ${disposition}`, async () => {
			const before = Date.now();
			await withChild("", (result, receipt) => {
				assert.equal(isFailedResult(result), false);
				assert.match(getResultOutput(result), /Please check the caller/u);
				assert.equal(receipt?.requestId, "steer-1");
				assert.equal(receipt?.disposition, disposition);
				assert.ok(receipt!.acknowledgedAt >= before && receipt!.acknowledgedAt <= Date.now());
			}, false, `send({ type: "response", id: command.id, command: "steer", success: true, data: { disposition: ${JSON.stringify(disposition)} } }); assistant("stop", command.message); send({ type: "agent_settled" });`);
		});
	}
	for (const response of [
		{ code: `send({ type: "response", id: command.id, command: "steer", success: true, data: { disposition: "unknown" } }); assistant("stop", "Finished"); send({ type: "agent_settled" });`, error: /Invalid steering acknowledgement/u },
		{ code: `send({ type: "response", id: command.id, command: "steer", success: false, error: "Fixture rejected steer" }); assistant("stop", "Finished"); send({ type: "agent_settled" });`, error: /Fixture rejected steer/u },
		{ code: `send({ type: "response", id: "wrong-id", command: "steer", success: true, data: { disposition: "queued" } }); assistant("stop", "Finished"); send({ type: "agent_settled" });`, error: /settled before acknowledging/u },
		{ code: `process.exit(1);`, error: /exited before acknowledging/u },
	]) {
		it(`rejects unacknowledged or failed steering: ${response.error}`, async () => {
			await assert.rejects(withChild("", () => assert.fail("A receipt must not be invented"), false, response.code), response.error);
		});
	}
	it("fails delivery after the acknowledgement timeout while the child is still running", { timeout: 15_000 }, async () => {
		await assert.rejects(withChild("", () => assert.fail("A receipt must not be invented"), false,
			`setTimeout(() => { assistant("stop", "Finished without acknowledging"); send({ type: "agent_settled" }); }, 10_200);`,
			undefined, undefined, 14_000), /No acknowledgement; message delivery is unconfirmed/u);
	});
	it("cancels select, confirm, input, and editor dialogs without approval", async () => {
		await withChild(`
const responses = [];
for (const method of ["select", "confirm", "input", "editor"]) {
 send({ type: "extension_ui_request", id: "dialog-" + method, method });
}
globalThis.collectUi = (cmd) => {
 responses.push(cmd);
 if (responses.length === 4) { assistant("stop", JSON.stringify(responses)); send({ type: "agent_settled" }); }
};`, (result) => {
			assert.equal(isFailedResult(result), false, result.stderr);
			assert.deepEqual(
				JSON.parse(getResultOutput(result)),
				["select", "confirm", "input", "editor"].map((method) => ({ type: "extension_ui_response", id: `dialog-${method}`, cancelled: true })),
			);
			for (const method of ["select", "confirm", "input", "editor"]) {
				assert.match(result.stderr, new RegExp(`Cancelled child extension ${method} dialog.*approval was not granted`));
			}
		}, false, undefined, undefined, `globalThis.collectUi(command);`);
	});
	it("ignores fire-and-forget UI notifications without responding", async () => {
		await withChild(`send({ type: "extension_ui_request", id: "notification", method: "notify" }); setTimeout(() => { assistant("stop", "Finished"); send({ type: "agent_settled" }); }, 20);`, (result) => {
			assert.equal(isFailedResult(result), false, result.stderr);
			assert.equal(getResultOutput(result), "Finished");
			assert.equal(result.stderr, "");
		}, false, undefined, undefined, `process.exit(3);`);
	});
	it("cancels a live child and waits for its process to close", async () => {
		await withChild('setInterval(() => {}, 1000);', (result) => {
			assert.equal(result.stopReason, "aborted");
			assert.match(result.errorMessage ?? "", /User cancelled/);
			assert.equal(isModelLevelFailure(result), false);
		}, true);
	});
	for (const code of [0, 17]) {
		it(`reports a child exiting with code ${code} before settlement instead of returning only partial output`, async () => {
			await withChild(`assistant("toolUse", "Partial implementation"); process.exit(${code});`, (result) => {
				assert.equal(isFailedResult(result), true);
				assert.match(result.errorMessage ?? "", new RegExp(`exited before settling.*code=${code}`));
				assert.equal(result.stopReason, "error");
				assert.equal(result.dispatchFailed, true);
				assert.equal(isModelLevelFailure(result), false, "a process exit is not evidence of a provider failure");
				assert.match(getResultOutput(result), /Partial implementation/);
			});
		});
	}

	it("reports the OS termination signal when the platform provides it", async () => {
		await withChild('assistant("toolUse"); process.stdout.write("", () => process.kill(process.pid, "SIGTERM"));', (result) => {
			assert.equal(isFailedResult(result), true);
			assert.match(result.errorMessage ?? "", process.platform === "win32" ? /exited before settling.*code=/ : /signal=SIGTERM/);
		});
	});

	it("accepts normal native settlement and process exit", async () => {
		await withChild('assistant("stop", "Finished before exit"); send({ type: "agent_settled" }); process.stdout.write("", () => process.exit(0));', (result) => {
			assert.equal(isFailedResult(result), false);
			assert.equal(result.errorMessage, undefined);
			assert.equal(getResultOutput(result), "Finished before exit");
		});
	});

	it("keeps a settled answer successful when a slow shutdown is ended after the grace period", { timeout: 20_000 }, async () => {
		// The child keeps running after stdin EOF, like Pi disposing slow MCP servers.
		await withChild('assistant("stop", "Complete answer"); send({ type: "agent_settled" }); setInterval(() => undefined, 1_000);', (result) => {
			assert.equal(isFailedResult(result), false);
			assert.equal(result.dispatchFailed, undefined);
			assert.equal(getResultOutput(result), "Complete answer");
			assert.match(result.stderr, /terminated after settlement/u);
		}, false, undefined, undefined, undefined, 18_000);
	});

	it("still reports a child that crashes on its own after settlement", async () => {
		await withChild('assistant("stop", "Answer"); send({ type: "agent_settled" }); process.stdout.write("", () => process.exit(3));', (result) => {
			assert.equal(isFailedResult(result), true);
			assert.match(result.errorMessage ?? "", /exited after settlement \(code=3\)/u);
		});
	});

	it("does not launch a child when a stop lands during launch preparation", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cli-prestop-"));
		const previousScript = process.argv[1];
		try {
			process.argv[1] = join(root, "must-not-run.mjs");
			const control = new RunControl("Prepared then stopped");
			// A non-empty system prompt makes the attempt await a prompt-file write
			// before spawning; the stop lands inside that window.
			const pending = runCliAgentAttempt({
				defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "Do the work." },
				agentName: "worker", task: "Prepared then stopped", thinkingLevel: "off", idleTimeoutMs: 0,
				scratchRoot: join(root, "tmp"), prompt: "Prepared then stopped", control,
				startupTimeoutMs: 5_000,
			});
			await control.stop("User cancelled");
			const result = await pending;
			assert.equal(result.stopReason, "aborted");
			assert.equal(result.errorMessage, "User cancelled");
			assert.equal(control.getPhase(), "stopped");
		} finally {
			process.argv[1] = previousScript;
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a settled answer when a stop lands before the lingering child exits", { timeout: 15_000 }, async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cli-late-stop-"));
		const previousScript = process.argv[1];
		try {
			process.argv[1] = join(root, "child.mjs");
			await writeFile(process.argv[1], fakeChildScript('assistant("stop", "Complete answer"); send({ type: "agent_settled" }); setInterval(() => undefined, 1_000);'), "utf8");
			const control = new RunControl("Late stop");
			let stopping: Promise<void> | undefined;
			const result = await runWorker({
				defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "" },
				agentName: "worker", task: "Late stop", thinkingLevel: "off", idleTimeoutMs: 0,
				sessionRoot: join(root, "sessions"), scratchRoot: join(root, "tmp"), control, signal: AbortSignal.timeout(10_000),
				// The answer and agent_settled arrive in one chunk; stop shortly after, well inside the 5s shutdown grace.
				onLive: (event) => { if (event.kind === "usage" && !stopping) stopping = new Promise((r) => setTimeout(r, 200)).then(() => control.stop("User cancelled")); },
			});
			await stopping;
			assert.equal(isFailedResult(result), false, result.errorMessage);
			assert.equal(result.stopReason, "stop");
			assert.equal(getResultOutput(result), "Complete answer");
			assert.doesNotMatch(result.stderr, /terminated after settlement/u);
			assert.equal(control.getPhase(), "stopped");
		} finally {
			process.argv[1] = previousScript;
			await rm(root, { recursive: true, force: true });
		}
	});

	it("skips a malformed record without dropping the rest of its stdout chunk", async () => {
		await withChild(`process.stdout.write([
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: "not-an-array" } }),
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Answer after bad record" }], stopReason: "stop" } }),
  JSON.stringify({ type: "agent_settled" }), ""].join("\\n"), () => process.exit(0));`, (result) => {
			assert.equal(isFailedResult(result), false, result.errorMessage);
			assert.equal(getResultOutput(result), "Answer after bad record");
			assert.match(result.stderr, /Ignored malformed subagent message_end record/u);
		});
	});

	it("includes stderr without replacing a recorded provider error", async () => {
		await withChild('assistant("error", "", "Provider connection closed"); process.stderr.write("child shutdown detail\\n"); process.exit(23);', (result) => {
			assert.equal(isFailedResult(result), true);
			assert.match(getResultOutput(result), /Provider connection closed/);
			assert.match(result.stderr, /child shutdown detail/);
		});
	});

	it("does not turn a deliberately failing tool call into a failed run", async () => {
		await withChild(`
assistant("toolUse");
send({ type: "tool_execution_end", toolName: "powershell", isError: true,
  result: { content: [{ type: "text", text: "Regression failed as expected (red)" }] } });
assistant("stop", "Implemented the fix; the regression now passes.");
send({ type: "agent_settled" });`, (result) => {
			assert.equal(isFailedResult(result), false);
			assert.equal(result.errorMessage, undefined);
			assert.equal(result.failedTools?.length, 1);
			assert.match(getResultOutput(result), /regression now passes/);
		});
	});

	it("frames records split across chunks and keeps every text block of the final answer", async () => {
		await withChild(`
const record = JSON.stringify({ type: "message_end", message: { role: "assistant",
  content: [{ type: "text", text: "First half." }, { type: "thinking", thinking: "x" }, { type: "text", text: "Second half." }],
  stopReason: "stop" } }) + "\\n";
process.stdout.write(record.slice(0, 17));
setTimeout(() => process.stdout.write(record.slice(17) + JSON.stringify({ type: "agent_settled" }) + "\\n"), 20);`, (result) => {
			assert.equal(isFailedResult(result), false);
			assert.equal(result.usage.turns, 1);
			assert.equal(getResultOutput(result), "First half.\n\nSecond half.");
		});
	});

	it("keeps only the newest bounded stderr tail of a chatty child", async () => {
		await withChild(`process.stderr.write("x".repeat(${CHILD_STDERR_MAX_CHARS * 2}) + "LAST-LINE\\n", () => process.exit(9));`, (result) => {
			assert.equal(isFailedResult(result), true);
			assert.ok(result.stderr.length <= CHILD_STDERR_MAX_CHARS, `stderr is ${result.stderr.length} characters`);
			assert.match(result.stderr, /LAST-LINE\n$/u);
		});
	});

	it("keeps answer and file evidence without retaining large tool results", async () => {
		await withChild(`
assistant("toolUse", "Partial finding");
send({ type: "tool_execution_start", toolName: "read", args: { path: "src/cache.ts" } });
send({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(1024 * 1024) }] } });
assistant("error", "", "Provider unavailable");
send({ type: "agent_settled" });`, (result) => {
			assert.equal(result.messages.length, 2);
			assert.ok(result.messages.every((message) => message.role === "assistant"));
			assert.deepEqual(result.referencedFiles, ["src/cache.ts"]);
			assert.equal(result.usage.turns, 2);
			assert.equal(isModelLevelFailure(result), true);
			assert.match(getResultOutput(result), /Provider unavailable[\s\S]*Partial finding/u);
		});
	});

	it("keeps an idle timeout failure when a late answer arrives during termination", { skip: process.platform === "win32" }, async () => {
		await withChild(`
process.once("SIGTERM", () => { assistant("stop", "Late answer"); send({ type: "agent_settled" }); });`, (result) => {
			assert.equal(result.exitCode, 1);
			assert.equal(result.stopReason, "error");
			assert.match(getResultOutput(result), /Subagent idle timeout[\s\S]*Late answer/u);
		}, false, undefined, undefined, undefined, 5_000, 750);
	});

	it("does not report a truncated final answer as success", async () => {
		await withChild('assistant("length", "Partial answer"); send({ type: "agent_settled" });', (result) => {
			assert.equal(isFailedResult(result), true);
			assert.match(result.errorMessage ?? "", /output limit/);
		});
	});

	it("clears an earlier provider error when Pi's retry succeeds", async () => {
		await withChild(`
assistant("error", "", "Transient provider failure");
send({ type: "auto_retry_start" });
assistant("stop", "Recovered successfully");
send({ type: "agent_settled" });`, (result) => {
			assert.equal(isFailedResult(result), false);
			assert.equal(result.errorMessage, undefined);
			assert.equal(getResultOutput(result), "Recovered successfully");
		});
	});

	it("preserves aborted disposition before first assistant message and ignores non-assistant contextTokens", async () => {
		await withChild(`
send({ type: "message_end", message: { role: "toolResult", usage: { input: 5, output: 2, totalTokens: 99999 } } });
send({ type: "compaction_end", result: { usage: { input: 3, output: 1, totalTokens: 88888 } } });
send({ type: "agent_settled", aborted: true });`, (result) => {
			assert.equal(result.stopReason, "aborted");
			assert.equal(result.dispatchFailed, undefined);
			assert.equal(result.usage.contextTokens, 0);
			assert.equal(result.usage.input, 8);
		});
	});

	it("settles when a detached grandchild inherits stdout and stderr pipes", { timeout: 10_000 }, async () => {
		await withChild(`
import("node:child_process").then(({ spawn }) => {
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], {
    detached: true, stdio: ["ignore", 1, 2], windowsHide: true,
  });
  holder.unref();
  assistant("stop", "Answer before exit");
  send({ type: "agent_settled" });
  process.stdout.write("", () => process.exit(0));
});`, (result) => {
			assert.equal(isFailedResult(result), false, result.errorMessage || result.stderr);
			assert.equal(getResultOutput(result), "Answer before exit");
		});
	});
});

describe("RunControl stop synchronization", () => {
	it("marks stopRequested synchronously, blocks same-tick steer, and keeps the first stop reason", async () => {
		const control = new RunControl("Sync stop");
		const token = control.beginAttempt();
		let stopCalls = 0;
		control.attach(token, {
			stop: async () => { stopCalls++; await new Promise((resolve) => setTimeout(resolve, 10)); },
			steer: async () => ({ disposition: "queued", acknowledgedAt: Date.now() }),
		});
		control.updateAttemptPhase(token, "running");
		const first = control.stop("First reason");
		assert.equal(control.isStopRequested(), true);
		assert.equal(control.getStopMessage(), "First reason");
		await assert.rejects(control.steer("Late steer"), /not accepting steering/u);
		const second = control.stop("Second reason");
		await Promise.all([first, second]);
		assert.equal(stopCalls, 1);
		assert.equal(control.getStopMessage(), "First reason");
	});

	it("buffers steers while queued (folded into initial-prompt) and while starting (flushed via RPC steer on agent_start)", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-subagents-cli-buf-"));
		const child = join(root, "child.mjs");
		const previousScript = process.argv[1];
		// Child holds before emitting agent_start until 80ms so a steer arriving during "starting" is buffered and flushed on agent_start.
		const script = `
const send = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
let initialPrompt = "";
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let idx;
	while ((idx = buffer.indexOf("\\n")) >= 0) {
		const cmd = JSON.parse(buffer.slice(0, idx));
		buffer = buffer.slice(idx + 1);
		if (cmd.type === "prompt") {
			initialPrompt = cmd.message;
			send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
			setTimeout(() => send({ type: "agent_start" }), 80);
		} else if (cmd.type === "steer") {
			send({ type: "response", id: cmd.id, command: "steer", success: true, data: { disposition: "queued" } });
			send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "PROMPT:" + initialPrompt + " | STEER:" + cmd.message }], stopReason: "stop" } });
			send({ type: "agent_settled" });
		}
	}
});
`;
		await writeFile(child, script, "utf8");
		try {
			process.argv[1] = child;
			const control = new RunControl("Buffered steer test", (phase) => {
				if (phase === "starting") {
					// Queue a steer right after initial-prompt was written (phase is still "starting", before agent_start).
					setTimeout(() => { void control.steer("Steer while starting"); }, 15);
				}
			});
			// Buffer a steer while still in "queued" phase before launch.
			const queuedReceipt = await control.steer("Steer while queued");
			assert.equal(queuedReceipt.disposition, "buffered");

			const result = await runCliAgentAttempt({
				defaultCwd: root, agent: { name: "worker", description: "test", systemPrompt: "" },
				agentName: "worker", task: "Initial task", thinkingLevel: "off", idleTimeoutMs: 0,
				scratchRoot: join(root, "tmp"), prompt: "Initial task", control,
				signal: AbortSignal.timeout(10_000), startupTimeoutMs: 5_000,
			});
			assert.equal(isFailedResult(result), false, result.errorMessage ?? result.stderr);
			const out = getResultOutput(result);
			assert.match(out, /PROMPT:Initial task[\s\S]*Mid-run steering updates[\s\S]*Steer while queued/u);
			assert.match(out, /\| STEER:Steer while starting/u);
		} finally {
			process.argv[1] = previousScript;
			await rm(root, { recursive: true, force: true });
		}
	});
});
