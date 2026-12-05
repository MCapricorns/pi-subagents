/** Smart batching and formatting for background subagent completions. */

import type { UsageStats } from "../execution/run-control.ts";
import { formatUsageTokens, sumUsage } from "../presentation/monitor.ts";

const COMPLETION_DEBOUNCE_MS = 150;
const COMPLETION_MAX_WAIT_MS = 1_000;

export interface CompletionBatcher<T> { push(item: T): void; flush(): void; dispose(): T[]; }
export interface CompletionMessageItem { runId?: number; agent: string; block: string; resultFile?: string; usage?: UsageStats; model?: string; }
interface ActiveRunFoot { id: number; agent: string; label?: string; queued?: boolean; starting?: boolean; }

export function createCompletionBatcher<T>(options: { emit: (items: T[]) => void }): CompletionBatcher<T> {
	let pending: T[] = [];
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
	const take = (): T[] => {
		if (debounceTimer) clearTimeout(debounceTimer);
		if (maxWaitTimer) clearTimeout(maxWaitTimer);
		debounceTimer = maxWaitTimer = null;
		const items = pending;
		pending = [];
		return items;
	};
	const flush = (): void => { const items = take(); if (items.length > 0) options.emit(items); };
	const arm = (ms: number): ReturnType<typeof setTimeout> => { const t = setTimeout(flush, ms); t.unref(); return t; };

	return {
		push(item) {
			pending.push(item);
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = arm(COMPLETION_DEBOUNCE_MS);
			if (!maxWaitTimer) maxWaitTimer = arm(COMPLETION_MAX_WAIT_MS);
		},
		flush,
		dispose: take,
	};
}

export function formatCompletionMessage(items: readonly CompletionMessageItem[]): string {
	if (items.length === 0) return "";
	if (items.length === 1) return items[0]!.block;
	return items.map((i) => i.block).join(items.some((i) => i.block.includes("\n")) ? "\n\n" : "\n");
}

/** Per-model `model: tokens $cost` tally in first-seen order without mixing models. */
export function perModelTotals(items: readonly CompletionMessageItem[]): string {
	const byModel = new Map<string, UsageStats[]>();
	for (const item of items) {
		if (item.usage === undefined) continue;
		const key = item.model?.trim() || "unknown model";
		let list = byModel.get(key);
		if (!list) byModel.set(key, (list = []));
		list.push(item.usage);
	}
	if (byModel.size === 0) return "";
	return [...byModel.entries()].map(([model, parts]) => {
		const total = sumUsage(parts);
		const tokens = formatUsageTokens(total);
		return `${model}: ${tokens ? `${tokens} ` : ""}$${total.cost.toFixed(4)}`;
	}).join(" · ");
}

export function formatActiveRunsFooter(runs: readonly ActiveRunFoot[]): string {
	if (runs.length === 0) return "";
	const listed = runs.slice(0, 4);
	const items = listed
		.map((r) => `#${r.id} ${r.agent}${r.label ? `·${r.label}` : ""}${r.queued ? " (queued)" : r.starting ? " (starting)" : ""}`)
		.join(", ");
	const more = runs.length > listed.length ? `, +${runs.length - listed.length} more` : "";
	return `\nStill running: ${items}${more}. Read finished result files now; remaining runs arrive on their own.`;
}
