/** A bounded operations ledger: failures and live work. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	formatElapsed, formatTaskSummary, formatUsageCompact,
	isRunActiveStatus, monitor, statusIcon, statusLabel, type RunView,
} from "./monitor.ts";

const SUBAGENTS_WIDGET_ID = "pi-subagents";
const MAX_WIDGET_LINES = 10;
const SEPARATOR = " · ";

function worktreeBadge(run: RunView): string | undefined {
	if (run.isolation !== "worktree") return undefined;
	const state = run.integrationStatus;
	const suffix = state === "finalizing" ? "applying" : state === "integrated" ? "applied"
		: state === "no_changes" ? "clean" : state === "retained" ? "retained" : undefined;
	return "worktree:" + (run.worktreeId ?? "?") + (suffix ? " " + suffix : "");
}

/** Identity owns at least half the row. Drop telemetry before losing it. */
function splitLine(left: string, right: string, theme: Theme, width: number): string {
	const budget = width - visibleWidth(right) - 2;
	if (!right || budget < Math.min(28, Math.ceil(width / 2))) return truncateToWidth(left, width, "…");
	const clipped = truncateToWidth(left, budget, "…");
	return clipped + " ".repeat(width - visibleWidth(clipped) - visibleWidth(right)) + theme.fg("dim", right);
}

interface TaskRow {
	primary: string;
	detail?: string;
	/** A failure must carry its explanation when available. */
	requiredDetail?: boolean;
	priority: number;
	state: string;
}

/** Build the fixed right-side block for wide rows: `[model, think, usage, state, elapsed]`,
 * keeping model, thinking, and token/cost telemetry pinned directly before `running`
 * so dynamic activity updates on the detail line never shift or hide them. */
function primaryRightBlock(run: RunView, state: string, elapsed: string, width: number): string {
	if (width < 60) return elapsed;
	const tail = [state, elapsed].filter(Boolean);
	const minIdentity = Math.min(28, Math.ceil(width / 2));
	const maxRight = width - minIdentity - 2;
	const model = run.model;
	const thinking = run.thinking ? "think:" + run.thinking : undefined;
	const usage = formatUsageCompact(run.usage) || undefined;
	const candidates: Array<Array<string | undefined>> = [
		[model, thinking, usage],
		[model, usage],
		[model, thinking],
		[model],
		[],
	];
	for (const group of candidates) {
		const parts = [...group.filter((part): part is string => Boolean(part)), ...tail];
		const text = parts.join(SEPARATOR);
		if (visibleWidth(text) <= maxRight) return text;
	}
	return tail.join(SEPARATOR);
}

function detailLine(run: RunView, theme: Theme, width: number): string | undefined {
	const badge = worktreeBadge(run);
	const parts: string[] = [];
	if (run.activity) {
		const activityBudget = Math.max(1, width - 6 - (badge ? visibleWidth(badge) + SEPARATOR.length : 0));
		parts.push("↳ " + formatTaskSummary(run.activity, Math.max(1, width - 6), false));
		if (badge && visibleWidth([...parts, badge].join(SEPARATOR)) <= width - 4) {
			parts.push(badge);
		} else if (badge && activityBudget >= 16) {
			parts[0] = "↳ " + formatTaskSummary(run.activity, activityBudget, false);
			if (visibleWidth([...parts, badge].join(SEPARATOR)) <= width - 4) parts.push(badge);
		}
	} else if (badge && visibleWidth(badge) <= width - 4) {
		parts.push(badge);
	}
	return parts.length ? theme.fg("dim", "    " + parts.join(SEPARATOR)) : undefined;
}

function runRow(run: RunView, theme: Theme, width: number, now: number): TaskRow {
	const state = statusLabel(run);
	const label = run.label ?? formatTaskSummary(run.task, Math.max(1, width - 18));
	const narrowState = width < 60 && state !== "running" ? " · " + state : "";
	const identity = statusIcon(state === "applying" ? "running" : run.status, theme) + " " + theme.fg("dim", "#" + run.id) + " " + run.agent + narrowState + " · " + label;
	const elapsed = formatElapsed(run, now);
	const primary = splitLine(identity, primaryRightBlock(run, state, elapsed, width), theme, width);
	return {
		primary, detail: detailLine(run, theme, width),
		requiredDetail: run.status === "failed" && Boolean(run.activity),
		priority: run.status === "failed" ? 0 : run.status === "interrupting" ? 1 : run.status === "running" ? 2 : 3,
		state,
	};
}

function rowCost(row: TaskRow): number { return 1 + Number(Boolean(row.requiredDetail && row.detail)); }

/** Select identities before optional details. Overflow describes only hidden work. */
function renderBoard(rows: TaskRow[], theme: Theme, width: number, overview: string): string[] {
	const totalCost = rows.reduce((cost, row) => cost + rowCost(row), 0);
	const lines = [overview];
	const capacity = MAX_WIDGET_LINES - lines.length - Number(totalCost + lines.length > MAX_WIDGET_LINES);
	const ordered: TaskRow[] = [];
	let used = 0;
	const candidates = rows.map((row, index) => ({ row, index })).sort((a, b) => a.row.priority - b.row.priority || a.index - b.index);
	for (const { row } of candidates) {
		const cost = rowCost(row);
		if (used + cost > capacity) continue;
		ordered.push(row);
		used += cost;
	}
	let detailBudget = capacity - used;
	for (const row of ordered) {
		lines.push(row.primary);
		if (row.detail && (row.requiredDetail || detailBudget > 0)) {
			lines.push(row.detail);
			if (!row.requiredDetail) detailBudget--;
		}
	}
	const hiddenTasks = rows.length - ordered.length;
	if (hiddenTasks > 0) {
		lines.push(theme.fg("dim", "… +" + hiddenTasks + " tasks"));
	}
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

export function formatSubagentWidgetLines(
	runs: readonly RunView[], theme: Theme, width: number, now = Date.now(),
): string[] {
	if (width <= 0) return [];
	const visible = runs.filter((run) => isRunActiveStatus(run.status) || run.status === "failed");
	if (!visible.length) return [];
	const rows = visible.map((run) => runRow(run, theme, width, now));
	const states = new Map<string, number>();
	for (const row of rows) states.set(row.state, (states.get(row.state) ?? 0) + 1);
	const counts = ["failed", "interrupting", "running", "applying", "starting"]
		.filter((state) => states.has(state)).map((state) => states.get(state) + " " + state);
	const overview = theme.bold("Subagents") + theme.fg("dim", "  " + counts.join(SEPARATOR));
	return renderBoard(rows, theme, width, overview);
}

/** Tick only while a rendered elapsed value can change; queued processes have
 * no running clock. Monitor events render transitions. */
function hasTickingContent(): boolean {
	return monitor.getRuns().some((run) => isRunActiveStatus(run.status) && run.status !== "queued"
		&& (run.activeSince !== undefined || (run.startedAt !== undefined && run.endedAt === undefined)));
}

export function installActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(SUBAGENTS_WIDGET_ID, (tui, theme) => {
		let timer: ReturnType<typeof setInterval> | undefined;
		let disposed = false;
		let cachedWidth: number | undefined;
		let cachedLines: readonly string[] | undefined;
		const invalidate = (): void => {
			cachedWidth = undefined;
			cachedLines = undefined;
		};
		const syncTimer = (): void => {
			if (disposed) return;
			if (hasTickingContent()) {
				if (timer) return;
				timer = setInterval(() => {
					invalidate();
					tui.requestRender();
				}, 1_000);
				timer.unref?.();
			} else {
				if (timer) clearInterval(timer);
				timer = undefined;
			}
		};
		const unsubscribe = monitor.subscribe(() => {
			invalidate();
			syncTimer();
			tui.requestRender();
		});
		syncTimer();
		return {
			render: (width: number) => {
				if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
				cachedWidth = width;
				cachedLines = formatSubagentWidgetLines(monitor.getRuns(), theme, width);
				return cachedLines;
			},
			invalidate,
			dispose() {
				disposed = true;
				invalidate();
				unsubscribe();
				if (timer) clearInterval(timer);
				timer = undefined;
			},
		};
	}, { placement: "aboveEditor" });
}

export function clearActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode === "tui") ctx.ui.setWidget(SUBAGENTS_WIDGET_ID, undefined);
}
