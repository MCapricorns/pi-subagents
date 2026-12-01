import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import registerExtension from "../index.ts";
import { getProjectRoot, getSubagentsRoot } from "../src/execution/spawn.ts";
import { upsertThreadRecord } from "../src/lifecycle/durable.ts";
import { monitor } from "../src/presentation/monitor.ts";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

it("deletes storage only for /subagents-cleanup without an unknown argument", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-extension-"));
	const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, depth: process.env.PI_SUBAGENT_DEPTH };
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_SUBAGENT_DEPTH;
	const commands = new Map<string, CommandHandler>();
	const startHandlers: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const shutdownHandlers: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const renderers = new Map<string, (message: any, options: { expanded: boolean }, theme: Theme) => any>();
	const sent: Array<{ message: any; options: any }> = [];
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
			if (event === "session_start") startHandlers.push(handler);
			if (event === "session_shutdown") shutdownHandlers.push(handler);
		},
		registerCommand: (name: string, command: { handler: CommandHandler }) => commands.set(name, command.handler),
		registerMessageRenderer: (type: string, fn: (message: any, options: { expanded: boolean }, theme: Theme) => any) => renderers.set(type, fn),
		registerEntryRenderer: () => undefined,
		registerTool: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
	} as unknown as ExtensionAPI;
	t.after(async () => {
		for (const handler of shutdownHandlers) await handler({}, { mode: "print", ui: {} });
		monitor.clear();
		for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["PI_SUBAGENT_DEPTH", previous.depth]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(getSubagentsRoot(join(root, "pi-subagents.json")), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	registerExtension(pi);

	// A session whose owner died is exactly what a real cleanup reclaims.
	const session = join(getProjectRoot(join(root, "pi-subagents.json"), join(root, "project")), "sessions", "pi-subagent-session-dead");
	await mkdir(session, { recursive: true });
	await writeFile(join(session, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 0 }));
	const notices: Array<{ message: string; level: string }> = [];
	const ctx = { ui: { notify: (message: string, level: string) => notices.push({ message, level }) } } as unknown as ExtensionCommandContext;
	const cleanup = commands.get("subagents-cleanup");
	assert.ok(cleanup);

	await cleanup("--dry-run", ctx);
	assert.equal(existsSync(session), true);
	assert.deepEqual(notices.at(-1)?.level, "warning");
	assert.match(notices.at(-1)!.message, /unknown argument "--dry-run"; nothing was deleted/u);

	await cleanup("dry-run", ctx);
	assert.equal(existsSync(session), true);
	assert.match(notices.at(-1)!.message, /^pi-subagents storage \(.*\): .*1 session.*Run \/subagents-cleanup/u);

	await cleanup("", ctx);
	assert.equal(existsSync(session), false);
	assert.match(notices.at(-1)!.message, /^pi-subagents cleanup: freed/u);

	await cleanup("", ctx);
	assert.match(notices.at(-1)!.message, /^pi-subagents cleanup: nothing to reclaim/u);

	const stopCmd = commands.get("subagents-stop");
	assert.ok(stopCmd);
	await stopCmd("", ctx);
	assert.match(notices.at(-1)!.message, /No active subagent runs to stop/u);
	await stopCmd("abc", ctx);
	assert.match(notices.at(-1)!.message, /Invalid run id "abc"/u);
	await stopCmd("#99", ctx);
	assert.match(notices.at(-1)!.message, /No subagent run matches #99/u);

	const projectDir = join(root, "project");
	await mkdir(projectDir, { recursive: true });
	const configPath = join(root, "pi-subagents.json");
	await upsertThreadRecord(configPath, {
		durableId: "ext-parked-7",
		runId: 7,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		generation: 1,
		agentName: "worker",
		task: "stopped parked test",
		cwd: projectDir,
		executionCwd: projectDir,
		isolation: "shared",
		state: "parked",
		elapsedMs: 1,
		childPids: [],
	});
	const startCtx = { cwd: projectDir, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: ctx.ui };
	for (const handler of startHandlers) await handler({}, startCtx);
	await stopCmd("", { ...ctx, cwd: projectDir } as unknown as ExtensionCommandContext);
	assert.match(notices.at(-1)!.message, /No active subagent runs to stop/u);
	await stopCmd("#7", { ...ctx, cwd: projectDir } as unknown as ExtensionCommandContext);
	assert.match(notices.at(-1)!.message, /Stopped 1 subagent run: #7 worker/u);
	assert.equal(sent.at(-1)?.message.customType, "subagent-cancelled");
	assert.deepEqual(sent.at(-1)?.message.details, { runIds: [7] });
	await stopCmd("#7", { ...ctx, cwd: projectDir } as unknown as ExtensionCommandContext);
	assert.match(notices.at(-1)!.message, /Run #7 is already stopped\./u);

	const renderer = renderers.get("subagent-result");
	assert.ok(renderer);
	const plainTheme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
	const resultPath = join(root, "result-preview.txt");
	await writeFile(resultPath, "full saved file content", "utf8");
	const msg = {
		content: "✓ #1 worker · Fix cache · result: " + resultPath,
		details: { totals: "test/m: ↓10 $0.0010", resultFiles: [resultPath] },
	};
	const collapsed = renderer(msg, { expanded: false }, plainTheme).render(120).join("\n");
	assert.match(collapsed, /✓ #1 worker/u);
	assert.match(collapsed, /Totals: test\/m: ↓10 \$0\.0010/u);
	assert.match(collapsed, /Ctrl\+O for full output/u);
	assert.doesNotMatch(collapsed, /full saved file content/u);
	const expanded = renderer(msg, { expanded: true }, plainTheme).render(120).join("\n");
	assert.match(expanded, /full saved file content/u);
	assert.doesNotMatch(expanded, /Ctrl\+O for full output/u);
});
