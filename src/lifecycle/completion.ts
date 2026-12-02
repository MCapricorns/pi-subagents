/**
 * Smart batching for successful background completions.
 *
 * A short debounce coalesces sibling runs while a max-wait timer, measured from
 * the first item in the open group, bounds delivery latency. Failures are
 * intentionally handled by the caller: flush held successes, then emit the
 * failure directly so it is never delayed.
 */

import { formatUsageTokens, sumUsage } from "../presentation/monitor.ts";
import type { UsageStats } from "../execution/run-control.ts";

const COMPLETION_DEBOUNCE_MS = 150;
const COMPLETION_MAX_WAIT_MS = 1_000;

type TimerHandle = ReturnType<typeof setTimeout>;

interface CompletionBatcherOptions<T> {
	emit: (items: T[]) => void;
}

export interface CompletionBatcher<T> {
	/** Add an item to the current debounced group. */
	push(item: T): void;
	/** Emit any held items immediately as one group. */
	flush(): void;
	/** Clear timers and return held items without emitting them. */
	dispose(): T[];
}

export function createCompletionBatcher<T>(options: CompletionBatcherOptions<T>): CompletionBatcher<T> {
	let pending: T[] = [];
	let debounceTimer: TimerHandle | null = null;
	let maxWaitTimer: TimerHandle | null = null;

	const clearTimers = (): void => {
		if (debounceTimer !== null) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		if (maxWaitTimer !== null) {
			clearTimeout(maxWaitTimer);
			maxWaitTimer = null;
		}
	};

	const emitGroup = (): void => {
		clearTimers();
		if (pending.length === 0) return;
		const items = pending;
		pending = [];
		options.emit(items);
	};

	return {
		push(item: T): void {
			pending.push(item);

			if (debounceTimer !== null) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(emitGroup, COMPLETION_DEBOUNCE_MS);
			debounceTimer.unref();

			if (maxWaitTimer === null) {
				maxWaitTimer = setTimeout(emitGroup, COMPLETION_MAX_WAIT_MS);
				maxWaitTimer.unref();
			}
		},
		flush: emitGroup,
		dispose(): T[] {
			clearTimers();
			const abandoned = pending;
			pending = [];
			return abandoned;
		},
	};
}

export interface CompletionMessageItem {
	runId?: number;
	agent: string;
	block: string;
	/** Full-result artifact path for UI inspection. */
	resultFile?: string;
	/** Final usage of the underlying run; aggregated into the UI totals. */
	usage?: UsageStats;
	/** Model ref that produced this run's usage; group totals stay per model
	 * instead of summing different models' spend into one number. */
	model?: string;
}

/** Format one or more file-backed completion blocks concisely for main's context. */
export function formatCompletionMessage(items: readonly CompletionMessageItem[]): string {
	if (items.length === 0) return "";
	if (items.length === 1) return items[0].block;
	const separator = items.some((item) => item.block.includes("\n")) ? "\n\n" : "\n";
	return items.map((item) => item.block).join(separator);
}

/** One `model ↑x ↓y $z` segment per model, first-seen order — models are never
 * merged, because each model's spend comes out of its own budget. The cost is
 * always present (even `$0.0000`) so every model line reads as a tally. */
export function perModelTotals(items: readonly CompletionMessageItem[]): string {
	const byModel = new Map<string, UsageStats[]>();
	for (const item of items) {
		if (item.usage === undefined) continue;
		const key = item.model?.trim() || "unknown model";
		byModel.set(key, [...(byModel.get(key) ?? []), item.usage]);
	}
	if (byModel.size === 0) return "";
	return [...byModel.entries()]
		.map(([model, parts]) => {
			const total = sumUsage(parts);
			const tokens = formatUsageTokens(total);
			return `${model}: ${tokens ? `${tokens} ` : ""}$${total.cost.toFixed(4)}`;
		})
		.join(" · ");
}

/** Minimal shape of an active run, for the "others still running" footer. Kept
 * decoupled from the monitor's RunView so this stays a pure, easily tested
 * formatter; the caller maps its live runs into this shape. */
interface ActiveRunFoot {
	id: number;
	agent: string;
	/** Optional content label (task-derived) shown next to the agent name. */
	label?: string;
	/** Waiting in a queue (for a slot or an overlapping writer). */
	queued?: boolean;
	/** The child process is still starting. */
	starting?: boolean;
}

/**
 * Compact footer appended when other runs are still active so main reads
 * finished result files right away instead of waiting for siblings.
 */
export function formatActiveRunsFooter(runs: readonly ActiveRunFoot[]): string {
	if (runs.length === 0) return "";
	const listed = runs.slice(0, 4);
	const items = listed
		.map((run) => `#${run.id} ${run.agent}${run.label ? `·${run.label}` : ""}${run.queued ? " (queued)" : run.starting ? " (starting)" : ""}`)
		.join(", ");
	const more = runs.length > listed.length ? `, +${runs.length - listed.length} more` : "";
	return `\nStill running: ${items}${more}. Read finished result files now; remaining runs arrive on their own.`;
}
