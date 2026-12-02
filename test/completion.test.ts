import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatActiveRunsFooter, formatCompletionMessage, perModelTotals, type CompletionMessageItem } from "../src/lifecycle/completion.ts";
import { emptyUsage } from "../src/execution/run-control.ts";

function item(agent: string, model?: string, cost = 0, output = 0): CompletionMessageItem {
	const usage = emptyUsage();
	usage.cost = cost;
	usage.output = output;
	return { agent, block: `${agent} done`, ...(model ? { model } : {}), usage };
}

describe("formatCompletionMessage group totals", () => {
	it("returns the single block unchanged", () => {
		assert.equal(formatCompletionMessage([item("researcher")]), "researcher done");
	});

	it("formats multiple blocks concisely without Totals lines in LLM content while keeping perModelTotals separate", () => {
		const items = [
			item("researcher", "zhipu/glm-4.7", 0.02, 100),
			item("worker", "anthropic/claude-sonnet-4", 1.5, 4_000),
			item("steward", "zhipu/glm-4.7", 0.03, 200),
		];
		const message = formatCompletionMessage(items);
		assert.equal(message, "researcher done\nworker done\nsteward done");
		const totals = perModelTotals(items);
		assert.match(totals, /zhipu\/glm-4\.7: ↓300 \$0\.0500/u);
		assert.match(totals, /anthropic\/claude-sonnet-4: ↓4\.0k \$1\.5000/u);
		assert.ok(!totals.includes("$1.55"), "models must not be summed into one cost");
	});

	it("merges runs that share one model", () => {
		const totals = perModelTotals([item("researcher", "zhipu/glm-4.7", 0.02), item("worker", "zhipu/glm-4.7", 0.03)]);
		assert.equal(totals, "zhipu/glm-4.7: $0.0500");
	});

	it("labels runs without a model ref and skips usage-free items", () => {
		assert.equal(
			perModelTotals([item("researcher"), { agent: "worker", block: "x" }]),
			"unknown model: $0.0000",
		);
		assert.equal(perModelTotals([{ agent: "worker", block: "x" }]), "");
	});
});

describe("formatActiveRunsFooter", () => {
	it("returns empty text when no sibling runs remain", () => {
		assert.equal(formatActiveRunsFooter([]), "");
	});

	it("lists remaining runs and instructs main to read finished result files immediately", () => {
		const footer = formatActiveRunsFooter([
			{ id: 2, agent: "researcher", label: "auth" },
			{ id: 3, agent: "worker", queued: true },
			{ id: 4, agent: "worker", starting: true },
			{ id: 5, agent: "researcher" },
			{ id: 6, agent: "researcher" },
		]);
		assert.equal(
			footer,
			"\nStill running: #2 researcher·auth, #3 worker (queued), #4 worker (starting), #5 researcher, +1 more. Read finished result files now; remaining runs arrive on their own.",
		);
	});
});
