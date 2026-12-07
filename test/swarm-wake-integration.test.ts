import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionFactory,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import piSubagents from "../index.ts";
import { getConfigPath } from "../src/core/config.ts";
import { getSubagentsRoot } from "../src/storage/fs.ts";
import { appendBoardPost } from "../src/swarm/board.ts";

interface CapturedRequest {
	turn: number;
	systemPrompt: string;
	declaredTools: string[];
	userTexts: string[];
	toolResults: Array<{ toolCallId: string; toolName: string; isError: boolean; text: string }>;
}

type TurnHandler = (
	req: CapturedRequest,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => Promise<{ blocks?: Array<TextContent | ToolCall>; aborted?: boolean }> | { blocks?: Array<TextContent | ToolCall>; aborted?: boolean };

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

function makeAssistantShell(model: Model<string>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: "stop",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 6_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

async function createWakeTestHarness(onTurn: TurnHandler) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagents-wake-e2e-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	const configPath = getConfigPath(agentDir);
	await writeFile(configPath, JSON.stringify({
		researcher: { model: "fixture/main", thinking: "off" },
		worker: { model: "fixture/main", thinking: "off" },
		verifier: { model: "fixture/main", thinking: "off" },
	}), "utf8");

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const requests: CapturedRequest[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	let widgetComponent: { render(width: number): readonly string[]; dispose?: () => void } | undefined;
	let swarmDir: string | undefined;
	let settledCount = 0;

	const fixtureExtension: ExtensionFactory = (pi) => {
		pi.registerProvider("fixture", {
			baseUrl: "http://127.0.0.1",
			apiKey: "fixture-not-a-secret",
			api: "fixture-wake-e2e",
			models: [{
				id: "main",
				name: "main",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 2_000,
			}],
			streamSimple(model, context, options) {
				const stream = createAssistantMessageEventStream();
				const turn = requests.length + 1;
				const req: CapturedRequest = {
					turn,
					systemPrompt: getCurrentSystemPrompt(context.messages),
					declaredTools: getCurrentTools(context.messages).map((t) => t.name),
					userTexts: context.messages.filter((m) => m.role === "user").map((m) => extractText(m.content)),
					toolResults: context.messages
						.filter((m) => m.role === "toolResult")
						.map((m) => ({
							toolCallId: m.toolCallId,
							toolName: m.toolName,
							isError: m.isError,
							text: extractText(m.content),
						})),
				};
				requests.push(req);

				queueMicrotask(async () => {
					const message = makeAssistantShell(model);
					stream.push({ type: "start", partial: message });
					try {
						const outcome = await onTurn(req, context, options);
						if (outcome.aborted || options?.signal?.aborted) {
							message.stopReason = "aborted";
							message.errorMessage = "Request aborted";
							stream.push({ type: "error", reason: "aborted", error: message });
						} else {
							const blocks = outcome.blocks ?? [{ type: "text", text: "ok" }];
							for (const block of blocks) {
								const index = message.content.length;
								if (block.type === "toolCall") {
									stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
									message.content.push(block);
									stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
								} else {
									stream.push({ type: "text_start", contentIndex: index, partial: message });
									message.content.push(block);
									stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: message });
									stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: message });
								}
							}
							message.stopReason = blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop";
							stream.push({ type: "done", reason: message.stopReason, message });
						}
					} catch (error) {
						message.stopReason = "error";
						message.errorMessage = error instanceof Error ? error.stack ?? error.message : String(error);
						stream.push({ type: "error", reason: "error", error: message });
					}
					stream.end();
				});
				return stream;
			},
		});
	};

	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "fixture",
		defaultModel: "main",
		defaultThinkingLevel: "off",
		defaultTools: ["read", "edit", "write"],
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [fixtureExtension, piSubagents],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, [], "extensions must load cleanly");

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(),
		thinkingLevel: "off",
	});

	const model = session.modelRuntime.getModel("fixture", "main");
	assert.ok(model, "fixture/main model must be registered");
	await session.setModel(model);

	const uiContext = {
		notify: (message: string, type?: string) => { notifications.push({ message, type }); },
		setWidget: (_id: string, factory: unknown) => {
			widgetComponent?.dispose?.();
			widgetComponent = typeof factory === "function"
				? (factory as (tui: { requestRender: () => void }, theme: Theme) => { render(width: number): readonly string[]; dispose?: () => void })({ requestRender: () => undefined }, fakeTheme)
				: undefined;
		},
		setEditorComponent: () => undefined,
		getEditorComponent: () => undefined,
		addAutocompleteProvider: () => undefined,
		confirm: async () => false,
		select: async () => undefined,
		input: async () => undefined,
		editor: async () => undefined,
	} as unknown as ExtensionUIContext;

	await session.bindExtensions({ mode: "tui", uiContext });

	session.subscribe((event) => {
		if (event.type === "agent_settled") settledCount++;
		if (event.type === "tool_execution_end" && event.toolName === "swarm" && !event.isError) {
			const snap = (event.result as { details?: { snapshot?: { swarmDir?: string } } } | undefined)?.details?.snapshot;
			if (snap?.swarmDir) swarmDir = snap.swarmDir;
		}
	});

	const cleanup = async () => {
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } catch { /* ignore */ }
		widgetComponent?.dispose?.();
		session.dispose();
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		await rm(getSubagentsRoot(configPath), { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	};

	return {
		session,
		cwd,
		requests,
		notifications,
		getSwarmDir: () => swarmDir,
		getSettledCount: () => settledCount,
		renderWidget: (width = 100): readonly string[] => widgetComponent ? widgetComponent.render(width) : [],
		cleanup,
	};
}

describe("real Pi SDK swarm-wake E2E integration", () => {
	it("wakes an idle AgentSession with a real follow-up LLM turn, <swarm> prompt, and persisted custom_message", { timeout: 15_000 }, async (t) => {
		const h = await createWakeTestHarness((req) => {
			if (req.turn === 1) {
				return {
					blocks: [{
						type: "toolCall",
						id: "start-swarm-1",
						name: "swarm",
						arguments: { action: "start", title: "Auth Rollout", goal: "Ship auth cleanly" },
					}],
				};
			}
			if (req.turn === 2) return { blocks: [{ type: "text", text: "Swarm initialized; waiting for worker updates." }] };
			return { blocks: [{ type: "text", text: "Acknowledged worker completion." }] };
		});
		t.after(() => h.cleanup());

		await h.session.prompt("Start Swarm for auth rollout");
		assert.equal(h.session.isIdle, true, "session must be idle after turn 1 finishes");
		assert.equal(h.requests.length, 2);
		const swarmDir = h.getSwarmDir();
		assert.ok(swarmDir && existsSync(swarmDir), "swarm directory must exist");
		assert.ok(h.renderWidget(100).some((line) => line.includes("Swarm") && line.includes("Auth Rollout")));

		const settledBeforeWake = h.getSettledCount();
		await appendBoardPost(swarmDir, { from: "worker-1", text: "@coordinator [done] auth ready" });

		await waitFor(
			() => h.requests.length >= 3 && h.getSettledCount() > settledBeforeWake && h.session.isIdle,
			6_000,
			"idle swarm-wake follow-up turn",
		);

		assert.equal(h.requests.length, 3, "AgentSession must genuinely launch one real follow-up LLM turn");
		const wakeReq = h.requests[2]!;
		assert.ok(
			wakeReq.userTexts.some((text) => text.includes("Swarm board update") && text.includes("auth ready")),
			`follow-up LLM request must receive Swarm board update as a user message, got: ${JSON.stringify(wakeReq.userTexts)}`,
		);
		assert.match(wakeReq.systemPrompt, /<swarm>/u, "system prompt must include <swarm> section during wake turn");
		assert.match(wakeReq.systemPrompt, /Auth Rollout/u);

		const wakeEntries = h.session.sessionManager.getEntries().filter(
			(entry): entry is Extract<typeof entry, { type: "custom_message" }> =>
				entry.type === "custom_message" && entry.customType === "swarm-wake",
		);
		assert.equal(wakeEntries.length, 1, "custom_message (swarm-wake) must be recorded in sessionManager");
		assert.equal(wakeEntries[0]!.display, true);
		assert.match(extractText(wakeEntries[0]!.content), /auth ready/u);
	});

	it("drains a streaming-steer swarm-wake into turn 2 automatically without aborting turn 1", { timeout: 15_000 }, async (t) => {
		let refSession: AgentSession | undefined;
		let refSwarmDir: () => string | undefined = () => undefined;

		const h = await createWakeTestHarness(async (req) => {
			if (req.turn === 1) {
				return {
					blocks: [{
						type: "toolCall",
						id: "start-swarm-steer",
						name: "swarm",
						arguments: { action: "start", title: "Release Prep", goal: "Coordinate release" },
					}],
				};
			}
			if (req.turn === 2) return { blocks: [{ type: "text", text: "Swarm ready." }] };
			if (req.turn === 3) {
				// Emit a board post while this parent streamSimple call is actively in-flight.
				const dir = refSwarmDir();
				assert.ok(dir, "swarmDir must be captured before turn 3");
				await appendBoardPost(dir, { from: "worker-2", text: "@coordinator [done] step 2" });
				await waitFor(() => Boolean(refSession?.agent.hasQueuedMessages()), 5_000, "steering swarm-wake to queue mid-stream");
				return { blocks: [{ type: "text", text: "Turn 1 draft completed cleanly." }] };
			}
			return { blocks: [{ type: "text", text: "Turn 2 absorbed step 2 update." }] };
		});
		refSession = h.session;
		refSwarmDir = h.getSwarmDir;
		t.after(() => h.cleanup());

		await h.session.prompt("Start Swarm for release prep");
		assert.equal(h.session.isIdle, true);

		await h.session.prompt("Draft the release summary");
		assert.equal(h.session.isIdle, true);
		assert.equal(h.requests.length, 4, "steered swarm-wake must automatically trigger the next LLM turn");

		// Confirm turn 3 (first turn of the prompt) finished normally without being aborted.
		const assistants = h.session.messages.filter((m): m is AssistantMessage => m.role === "assistant");
		const draftReply = assistants.find((m) => extractText(m.content).includes("Turn 1 draft completed cleanly."));
		assert.ok(draftReply, "mid-flight turn must finish with its full assistant text");
		assert.equal(draftReply.stopReason, "stop", "steering swarm-wake must not abort the in-flight turn");

		const turn2Req = h.requests[3]!;
		assert.ok(
			turn2Req.userTexts.some((text) => text.includes("Swarm board update") && text.includes("step 2")),
			`drained follow-up turn must include step 2 wake message, got: ${JSON.stringify(turn2Req.userTexts)}`,
		);

		const wakeEntries = h.session.sessionManager.getEntries().filter(
			(entry): entry is Extract<typeof entry, { type: "custom_message" }> =>
				entry.type === "custom_message" && entry.customType === "swarm-wake",
		);
		assert.equal(wakeEntries.length, 1);
		assert.equal(wakeEntries[0]!.display, true);
		assert.match(extractText(wakeEntries[0]!.content), /step 2/u);
	});

	it("ends Swarm cleanly on streaming Esc (session.abort), clears widget, keeps all tools usable, and prevents post-abort wakes", { timeout: 15_000 }, async (t) => {
		let markInFlight!: () => void;
		const inFlight = new Promise<void>((r) => { markInFlight = r; });

		const h = await createWakeTestHarness(async (req, _ctx, options) => {
			if (req.turn === 1) {
				return {
					blocks: [{
						type: "toolCall",
						id: "start-swarm-abort",
						name: "swarm",
						arguments: { action: "start", title: "Abortable Swarm", goal: "Verify Esc shutdown" },
					}],
				};
			}
			if (req.turn === 2) return { blocks: [{ type: "text", text: "Swarm active." }] };
			if (req.turn === 3) {
				markInFlight();
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) return resolve();
					options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { aborted: true };
			}
			if (req.turn === 4) {
				const blocks: Array<TextContent | ToolCall> = [
					{ type: "toolCall", id: "read-after-abort", name: "read", arguments: { path: "check.txt" } },
					{ type: "toolCall", id: "swarm-status-after-abort", name: "swarm", arguments: { action: "status" } },
				];
				return { blocks };
			}
			return { blocks: [{ type: "text", text: "Post-abort verification complete." }] };
		});
		t.after(() => h.cleanup());

		await writeFile(join(h.cwd, "check.txt"), "still readable after esc\n", "utf8");
		await h.session.prompt("Start Swarm");
		const swarmDir = h.getSwarmDir();
		assert.ok(swarmDir && existsSync(swarmDir), "swarmDir must exist before abort");
		assert.ok(h.renderWidget(100).length > 0, "widget must render while Swarm is active");

		const activePrompt = h.session.prompt("Run long turn while Swarm is active");
		await inFlight;
		// Append a racing board post right before aborting so even an in-flight debounce timer cannot fire a wake.
		await appendBoardPost(swarmDir, { from: "worker-3", text: "@coordinator [done] post racing abort" });
		await h.session.abort();
		await activePrompt.catch(() => undefined);
		await h.session.waitForIdle();
		await new Promise((r) => setTimeout(r, 200));

		assert.deepEqual(h.renderWidget(100), [], "widget lines must be empty after Esc ends Swarm");
		assert.equal(existsSync(swarmDir), false, "swarm ephemeral directory must be removed after Esc");
		assert.equal(h.requests.length, 3, "ZERO swarm-wake turns may start after session.abort()");
		const wakeEntries = h.session.sessionManager.getEntries().filter(
			(entry) => entry.type === "custom_message" && entry.customType === "swarm-wake",
		);
		assert.equal(wakeEntries.length, 0, "no swarm-wake custom_message may be recorded after abort");

		// Confirm every normal and Swarm/subagent tool remains active and usable after Esc.
		const activeTools = new Set(h.session.getActiveToolNames());
		for (const name of ["read", "edit", "write", "subagent", "subagent_status", "subagent_message", "swarm", "swarm_post", "swarm_board"]) {
			assert.ok(activeTools.has(name), `tool ${name} must remain active after Esc`);
		}

		await h.session.prompt("Verify tools after Esc");
		const postAbortReq = h.requests[4]!;
		const readResult = postAbortReq.toolResults.find((r) => r.toolCallId === "read-after-abort");
		const statusResult = postAbortReq.toolResults.find((r) => r.toolCallId === "swarm-status-after-abort");
		assert.ok(readResult && !readResult.isError && readResult.text.includes("still readable after esc"));
		assert.ok(statusResult && statusResult.isError && statusResult.text.includes("Swarm mode is not active"));
	});
});
