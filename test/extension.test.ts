import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { CustomEditor, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import registerExtension from "../index.ts";
import { monitor } from "../src/core/monitor.ts";
import { getProjectRoot, getSubagentsRoot } from "../src/storage/fs.ts";
import { formatSubagentWidgetLines } from "../src/ui/widget.ts";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** Poll until `predicate()` holds: cancellation paths do real file I/O, which a fixed short wait can outrun on a loaded machine. */
async function waitFor(predicate: () => boolean, timeoutMs = 6_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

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
	const legacyManifest = join(getProjectRoot(configPath, projectDir), "pi-subagents-threads.json");
	await mkdir(dirname(legacyManifest), { recursive: true });
	await writeFile(legacyManifest, JSON.stringify({ version: 1, records: [{ durableId: "ext-7", runId: 7 }] }));
	const startCtx = { cwd: projectDir, hasUI: false, mode: "print", scopedModels: [], modelRegistry: { getAvailable: () => [] }, ui: ctx.ui };
	for (const handler of startHandlers) await handler({}, startCtx);
	assert.equal(existsSync(legacyManifest), false, "session start discards a leftover run-recovery manifest");
	await stopCmd("", { ...ctx, cwd: projectDir } as unknown as ExtensionCommandContext);
	assert.match(notices.at(-1)!.message, /No active subagent runs to stop/u);
	await stopCmd("#7", { ...ctx, cwd: projectDir } as unknown as ExtensionCommandContext);
	assert.match(notices.at(-1)!.message, /No subagent run matches #7/u);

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

it("ends active Swarm, clears widget, handles idle Esc, and restarts cleanly after Esc", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-ext-esc-"));
	const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, depth: process.env.PI_SUBAGENT_DEPTH };
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_SUBAGENT_DEPTH;
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any>>>();
	const commands = new Map<string, CommandHandler>();
	const sent: Array<{ message: any; options: any }> = [];
	const notices: Array<{ message: string; level: string }> = [];
	const plainTheme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
	type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;
	let editorFactory: EditorFactory | undefined;
	let widgetComp: { render(w: number): readonly string[]; dispose(): void } | undefined;
	let idle = true;
	const ctx = {
		cwd: root, mode: "tui", hasUI: true, isIdle: () => idle,
		scopedModels: [], modelRegistry: { getAvailable: () => [] },
		ui: {
			notify: (message: string, level: string) => notices.push({ message, level }),
			setWidget: (_id: string, factory?: (tui: TUI, theme: Theme) => any) => {
				widgetComp?.dispose();
				widgetComp = factory ? factory({ requestRender() {} } as unknown as TUI, plainTheme) : undefined;
			},
			getEditorComponent: () => editorFactory,
			setEditorComponent: (next?: EditorFactory) => { editorFactory = next; },
		},
	} as unknown as ExtensionCommandContext;
	const pi = {
		on: (event: string, handler: (event: any, ctx: any) => Promise<any>) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, cmd: { handler: CommandHandler }) => commands.set(name, cmd.handler),
		registerShortcut: () => undefined,
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		registerTool: () => undefined,
		getActiveTools: () => ["read", "edit", "subagent", "swarm", "swarm_post", "swarm_board"],
		getAllTools: () => [],
		sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
		sendUserMessage: () => undefined,
	} as unknown as ExtensionAPI;
	t.after(async () => {
		for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
		widgetComp?.dispose();
		monitor.clear();
		for (const [k, v] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["PI_SUBAGENT_DEPTH", previous.depth]] as const) {
			if (v === undefined) delete process.env[k]; else process.env[k] = v;
		}
		await rm(getSubagentsRoot(join(root, "pi-subagents.json")), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	registerExtension(pi);
	for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
	const swarmCmd = commands.get("swarm")!;

	// 1. Streaming Esc (`agent_settled({ aborted: true })`) ends Swarm, clears stale/failed monitor rows, and emits one swarm-cancelled.
	await swarmCmd("Auth overhaul", ctx);
	const staleId = monitor.addRun("worker", "Previous failed task");
	monitor.setStatus(staleId, "failed");
	assert.ok(widgetComp && widgetComp.render(100).length > 0, "widget shows active Swarm + failed run");
	for (const h of handlers.get("agent_settled") ?? []) await h({ aborted: true }, ctx);
	assert.deepEqual(monitor.getRuns(), [], "stale failed rows pruned on Esc");
	assert.deepEqual(widgetComp!.render(100), [], "widget disappears cleanly after streaming Esc");
	assert.deepEqual(formatSubagentWidgetLines(monitor.getRuns(), plainTheme, 100), []);
	await swarmCmd("status", ctx);
	assert.match(notices.at(-1)!.message, /not active/u);
	assert.equal(sent.filter((s) => s.message.customType === "swarm-cancelled").length, 1);
	assert.equal(sent.find((s) => s.message.customType === "swarm-cancelled")?.options.triggerTurn, false);
	assert.equal(sent.filter((s) => s.message.customType === "swarm-wake" || s.message.customType === "swarm-stall").length, 0);
	// Repeated Esc is idempotent with no duplicate receipt.
	for (const h of handlers.get("agent_settled") ?? []) await h({ aborted: true }, ctx);
	assert.equal(sent.filter((s) => s.message.customType === "swarm-cancelled").length, 1);

	// 2. Restart cleanly after Esc, then interrupt via idle Esc editor hook (no origEscape / /tree).
	await swarmCmd("Second swarm after Esc", ctx);
	assert.ok(widgetComp!.render(100).some((l) => /Second swarm after Esc/u.test(l)));
	assert.ok(editorFactory, "session_start installs idle-Esc editor hook");
	const editorTheme = { borderColor: (s: string) => s, selectList: { selectedPrefix: (s: string) => s, selectedText: (s: string) => s, description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s } } as unknown as EditorTheme;
	const appKeys = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "escape", description: "Cancel" } }) as unknown as Parameters<EditorFactory>[2];
	const editor = editorFactory({ requestRender() {} } as unknown as TUI, editorTheme, appKeys) as CustomEditor;
	let origEsc = 0;
	editor.onEscape = () => { origEsc++; };
	idle = true;
	editor.handleInput("\x1b");
	assert.equal(origEsc, 0, "idle Esc consumes the key instead of invoking /tree");
	assert.deepEqual(widgetComp!.render(100), [], "widget clears immediately on idle Esc");
	// The cancellation receipt follows once Swarm teardown (real file I/O) has finished.
	await waitFor(() => sent.filter((s) => s.message.customType === "swarm-cancelled").length === 2, 6_000, "the idle-Esc swarm-cancelled receipt");
	assert.equal(sent.filter((s) => s.message.customType === "swarm-cancelled").length, 2);
	assert.equal(origEsc, 0, "the editor's own Esc handler is never invoked for the idle Esc");
	await swarmCmd("status", ctx);
	assert.match(notices.at(-1)!.message, /not active/u);
});

it("session_shutdown still shuts the runtime down when the TUI is already gone", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-ext-shutdown-"));
	const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, depth: process.env.PI_SUBAGENT_DEPTH };
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_SUBAGENT_DEPTH;
	const shutdownHandlers: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const commands = new Map<string, CommandHandler>();
	const notices: Array<{ message: string; level: string }> = [];
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => { if (event === "session_shutdown") shutdownHandlers.push(handler); },
		registerCommand: (name: string, command: { handler: CommandHandler }) => commands.set(name, command.handler),
		registerShortcut: () => undefined,
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		registerTool: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		sendMessage: () => undefined,
		sendUserMessage: () => undefined,
	} as unknown as ExtensionAPI;
	t.after(async () => {
		monitor.clear();
		for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["PI_SUBAGENT_DEPTH", previous.depth]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(getSubagentsRoot(join(root, "pi-subagents.json")), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	});
	// A TUI context whose widget API fails, as it can once the terminal UI has been torn down ahead of the extension.
	const ctx = {
		cwd: root, mode: "tui", hasUI: true, isIdle: () => true, scopedModels: [], modelRegistry: { getAvailable: () => [] },
		ui: { notify: (message: string, level: string) => notices.push({ message, level }), setWidget: () => { throw new Error("TUI is gone"); } },
	} as unknown as ExtensionCommandContext;
	registerExtension(pi);
	monitor.addRun("worker", "Still registered when the session ends");

	for (const handler of shutdownHandlers) await handler({}, ctx);
	assert.deepEqual(monitor.getRuns(), [], "the runtime shut down although disposing the widget threw");
	await commands.get("subagents-stop")!("abc", ctx);
	assert.deepEqual(notices, [], "and it is no longer active: tools that need a live session stay silent instead of answering");
});
