import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/configuration/config.ts";
import { loadBuiltinAgents } from "../src/delegation/agents.ts";
import { resolveDispatchModelRoute } from "../src/lifecycle/thread-shared.ts";
import {
	availableModelsInScope,
	buildModelPickerItems,
	CURRENT_MAIN_MODEL,
	findModelByRef,
	FOLLOW_WORKER_MODEL,
	resolveAgentModelRoute,
	resolveVerifierModel,
	strongestThinkingLevel,
	type AgentModelRouteInput,
	type ResolvedAgentModelRoute,
} from "../src/configuration/models.ts";

function model(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "azure-openai-responses",
		provider,
		baseUrl: "https://example.test",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
}

describe("agent model route boundaries", () => {
	it("routes each role independently and blocks only the unavailable assignment", () => {
		const main = model("test", "main");
		const research = model("test", "research");
		const worker = model("test", "worker");
		const ctx = { model: main, scopedModels: [], modelRegistry: { getAvailable: () => [main, research, worker] } } as unknown as ExtensionContext;
		const config = { ...DEFAULT_CONFIG, researcher: { model: "test/research", thinking: "low" as const }, worker: { model: "test/worker", thinking: "high" as const } };
		const [researcherAgent, workerAgent] = loadBuiltinAgents();
		assert.equal(resolveDispatchModelRoute(researcherAgent!, config, ctx).agent.model, "test/research");
		assert.equal(resolveDispatchModelRoute(researcherAgent!, config, ctx).thinkingLevel, "low");
		assert.equal(resolveDispatchModelRoute(workerAgent!, config, ctx).agent.model, "test/worker");
		assert.equal(resolveDispatchModelRoute(workerAgent!, config, ctx).thinkingLevel, "high");
		config.researcher.model = "test/unavailable";
		const blocked = resolveDispatchModelRoute(researcherAgent!, config, ctx);
		assert.equal(blocked.agent.model, undefined);
		assert.match(blocked.error!, /researcher model test\/unavailable/u);
		assert.equal(resolveDispatchModelRoute(workerAgent!, config, ctx).error, undefined);
	});
	const cases: Array<{ name: string; input: AgentModelRouteInput; expected: ResolvedAgentModelRoute }> = [
		{ name: "main only", input: { mainRef: "test/main", availableRefs: [] }, expected: { primaryRef: "test/main" } },
		{ name: "identical selection", input: { selectedRef: "test/main", mainRef: "test/main", availableRefs: ["test/main"] }, expected: { primaryRef: "test/main" } },
		{ name: "selection without main", input: { selectedRef: "test/worker", availableRefs: ["test/worker"] }, expected: { primaryRef: "test/worker" } },
		{ name: "configured worker", input: { selectedRef: " test/worker ", mainRef: " test/main ", availableRefs: ["test/worker"] }, expected: { primaryRef: "test/worker" } },
		{ name: "unavailable selection", input: { selectedRef: "test/missing", mainRef: "test/main", availableRefs: [] }, expected: { primaryRef: undefined, unavailableSelectedRef: "test/missing" } },
		{ name: "unavailable selection without main", input: { selectedRef: "test/missing", availableRefs: [] }, expected: { primaryRef: undefined, unavailableSelectedRef: "test/missing" } },
		{ name: "missing catalog", input: { selectedRef: "test/worker", mainRef: "test/main" }, expected: { primaryRef: "test/worker" } },
		{ name: "empty references", input: { selectedRef: " ", mainRef: " " }, expected: { primaryRef: undefined } },
	];
	for (const { name, input, expected } of cases) {
		it(name, () => assert.deepEqual(resolveAgentModelRoute(input), expected));
	}
});

describe("setup model catalog", () => {
	it("requires an exact provider reference without historical aliases", () => {
		const current = model("azure", "gpt-5.4");
		assert.equal(findModelByRef([current], "azure/gpt-5.4"), current);
		assert.equal(findModelByRef([current], "azure-openai-responses/gpt-5.4"), undefined);
		assert.deepEqual(resolveAgentModelRoute({ selectedRef: "azure-openai-responses/gpt-5.4", mainRef: "azure/gpt-5.4", availableRefs: ["azure/gpt-5.4"] }),
			{ primaryRef: undefined, unavailableSelectedRef: "azure-openai-responses/gpt-5.4" });
	});
	it("lists Follow main first, then saved and main models, labelled by exact reference", () => {
		const entries = [
			{ ...model("team-proxy", "deployment-a"), name: "Friendly Model" },
			{ ...model("team-proxy", "deployment-b"), name: "Friendly Model" },
			{ ...model("other-provider", "deployment-a"), name: "deployment-a" },
		];
		const items = buildModelPickerItems({ models: [...entries, entries[0]!], configuredRef: "team-proxy/deployment-b", mainRef: "team-proxy/deployment-a" });
		assert.equal(items.length, 4, "exact duplicates are removed");
		assert.equal(items[0]?.value, CURRENT_MAIN_MODEL);
		assert.equal(items[0]?.saved, false);
		assert.equal(items[0]?.label, "Follow main (now team-proxy/deployment-a)");
		assert.deepEqual(items.slice(1).map((item) => item.value), ["team-proxy/deployment-b", "team-proxy/deployment-a", "other-provider/deployment-a"]);
		assert.equal(items[1]?.saved, true);
		assert.equal(items[1]?.label, "team-proxy/deployment-b · Friendly Model");
		assert.equal(items[2]?.label, "team-proxy/deployment-a · Friendly Model · main");
		assert.equal(items[3]?.label, "other-provider/deployment-a", "a name equal to the id is not repeated");
		const dynamic = buildModelPickerItems({ models: entries, mainRef: "team-proxy/deployment-a" });
		assert.equal(dynamic[0]?.saved, true);
		assert.ok(dynamic.slice(1).every((item) => item.saved === false));
	});

	it("uses live availability and metadata within the session scope, preserving configured providers", () => {
		const live = model("configured-proxy", "one");
		const outside = model("test", "outside");
		const stale = model("configured-proxy", "removed");
		const modelRegistry = { getAvailable: () => [live, outside] };
		const context = { model: live, modelRegistry, scopedModels: [
			{ model: { ...live, name: "Stale snapshot" }, thinkingLevel: "low" },
			{ model: stale, thinkingLevel: "high" },
		] } as unknown as Parameters<typeof availableModelsInScope>[0];
		assert.deepEqual(availableModelsInScope(context), [live]);
		assert.equal(buildModelPickerItems({ models: availableModelsInScope(context) })[1]?.value, "configured-proxy/one");
		assert.deepEqual(availableModelsInScope({ ...context, scopedModels: [] }), [live, outside]);
	});

	it("resolves verifier model to Worker's strongest mode by default, supports Follow main / pinned / fail-closed", () => {
		const main = model("test", "main");
		const worker = { ...model("openai", "gpt-5.4"), reasoning: true };
		const plain = { ...model("test", "plain"), reasoning: false };
		const ctx = { model: main, scopedModels: [], modelRegistry: { getAvailable: () => [main, worker, plain] } } as unknown as ExtensionContext;

		// Default: follow worker at strongest thinking level.
		const cfgWorker = { ...DEFAULT_CONFIG, worker: { model: "openai/gpt-5.4", thinking: "low" as const } };
		const def = resolveVerifierModel(cfgWorker, ctx);
		assert.equal(def.ref, "openai/gpt-5.4");
		assert.equal(def.modelSource, "worker");
		assert.equal(def.thinkingSource, "strongest");
		assert.equal(def.thinkingLevel, strongestThinkingLevel(worker));
		assert.equal(strongestThinkingLevel(plain), "off");

		// Fail-closed when worker model is unavailable and verifier follows worker.
		const missingWorker = { ...DEFAULT_CONFIG, worker: { model: "test/missing", thinking: "medium" as const } };
		const blocked = resolveVerifierModel(missingWorker, ctx);
		assert.equal(blocked.ref, undefined);
		assert.equal(blocked.unavailableSelectedRef, "test/missing");

		// Follow main with explicit thinking.
		const followMain = resolveVerifierModel({ ...cfgWorker, verifier: { model: "main", thinking: "medium" } }, ctx);
		assert.equal(followMain.ref, "test/main");
		assert.equal(followMain.modelSource, "main");
		assert.equal(followMain.thinkingSource, "configured");
		assert.equal(followMain.thinkingLevel, "medium");

		// Pinned verifier model with strongest default.
		const pinned = resolveVerifierModel({ ...cfgWorker, verifier: { model: "test/plain" } }, ctx);
		assert.equal(pinned.ref, "test/plain");
		assert.equal(pinned.modelSource, "pinned");
		assert.equal(pinned.thinkingLevel, "off");

		// Model picker places Follow worker first when requested.
		const picker = buildModelPickerItems({
			models: [main, worker],
			mainRef: "test/main",
			workerRef: "openai/gpt-5.4",
			includeFollowWorker: true,
			followWorkerSelected: true,
		});
		assert.equal(picker[0]?.value, FOLLOW_WORKER_MODEL);
		assert.equal(picker[0]?.saved, true);
		assert.equal(picker[1]?.value, CURRENT_MAIN_MODEL);
	});
});
