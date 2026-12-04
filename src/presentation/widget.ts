/** A bounded operations ledger: failures and live work. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	formatElapsed, formatTaskSummary, runLabel,
	isRunActiveStatus, monitor, statusIcon, statusLabel, type RunView,
} from "./monitor.ts";
import { formatSwarmWidgetSummary } from "../swarm/board-ui.ts";
import type { SwarmSnapshot } from "../swarm/controller.ts";

const SUBAGENTS_WIDGET_ID = "pi-subagents";
const MAX_WIDGET_LINES = 10;
export const MAX_VISIBLE_WIDGET_TASKS = 4;
const SEPARATOR = " · ";

interface SwarmWidgetSource {
	getSnapshot(): SwarmSnapshot;
	subscribe(cb: () => void): () => void;
}

let swarmWidgetSource: SwarmWidgetSource | undefined;
const swarmSourceListeners = new Set<() => void>();

/** Attach or clear the active session's Swarm controller so the widget header
 * reflects live Swarm state without changing `installActiveRunsWidget` callers. */
export function setSwarmWidgetSource(source: SwarmWidgetSource | undefined): void {
	swarmWidgetSource = source;
	for (const listener of [...swarmSourceListeners]) {
		try { listener(); } catch { /* ignore listener errors */ }
	}
}

function worktreeBadge(run: RunView): string | undefined {
	return run.isolation === "worktree" && run.integrationStatus === "retained" ? "apply failed" : undefined;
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
	priority: number;
	state: string;
}

/** Build the fixed right-side block for wide rows: `[model, think, state, elapsed]`,
 * keeping model and thinking pinned directly before the state so dynamic
 * activity updates on the detail line never shift or hide them. */
function primaryRightBlock(run: RunView, state: string, elapsed: string, width: number): string {
	if (width < 60) return elapsed;
	const tail = [state, elapsed].filter(Boolean);
	const minIdentity = Math.min(28, Math.ceil(width / 2));
	const maxRight = width - minIdentity - 2;
	const model = run.model;
	const thinking = run.thinking ? "think:" + run.thinking : undefined;
	const candidates: Array<Array<string | undefined>> = [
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
	const label = run.label ?? runLabel(run.task, { maxWidth: Math.max(1, width - 18), cwd: run.cwd });
	const narrowState = width < 60 && state !== "running" ? " · " + state : "";

	// A Swarm member run shows its mode, not the child role it happens to use.
	const agent = run.explicitLabel ? "swarm" : run.agent;
	const identity = statusIcon(state === "applying" ? "running" : run.status, theme) + " " + theme.fg("dim", "#" + run.id) + " " + agent + narrowState + " · " + label;

	const elapsed = formatElapsed(run, now);
	const primary = splitLine(identity, primaryRightBlock(run, state, elapsed, width), theme, width);
	return {
		primary, detail: detailLine(run, theme, width),
		priority: run.status === "failed" ? 0 : run.status === "interrupting" ? 1 : run.status === "running" ? 2 : 3,
		state,
	};
}

/** Cap visible runs at MAX_VISIBLE_WIDGET_TASKS so every shown run keeps both
 * its primary row and optional detail line without exceeding MAX_WIDGET_LINES. */
function renderBoard(rows: TaskRow[], theme: Theme, width: number, overview: string): string[] {
	const lines = [overview];
	const ordered = rows
		.map((row, index) => ({ row, index }))
		.sort((a, b) => a.row.priority - b.row.priority || a.index - b.index)
		.slice(0, MAX_VISIBLE_WIDGET_TASKS)
		.map(({ row }) => row);
	for (const row of ordered) {
		lines.push(row.primary);
		if (row.detail) lines.push(row.detail);
	}
	const hiddenTasks = rows.length - ordered.length;
	if (hiddenTasks > 0) {
		lines.push(theme.fg("dim", "… +" + hiddenTasks + (hiddenTasks === 1 ? " task" : " tasks")));
	}
	return lines.slice(0, MAX_WIDGET_LINES).map((line) => truncateToWidth(line, width, "…"));
}

export function formatSubagentWidgetLines(
	runs: readonly RunView[], theme: Theme, width: number, now = Date.now(), swarmSnapshot?: SwarmSnapshot,
): string[] {
	if (width <= 0) return [];
	const visible = runs.filter((run) => isRunActiveStatus(run.status) || run.status === "failed");
	const swarmHeader = swarmSnapshot?.active ? formatSwarmWidgetSummary(swarmSnapshot, theme, width) : undefined;
	if (!visible.length) return swarmHeader ? [swarmHeader] : [];
	const rows = visible.map((run) => runRow(run, theme, width, now));
	if (swarmHeader) return renderBoard(rows, theme, width, swarmHeader);
	const states = new Map<string, number>();
	for (const row of rows) states.set(row.state, (states.get(row.state) ?? 0) + 1);
	const counts = ["failed", "stopping", "running", "applying", "starting", "queued"]
		.filter((state) => states.has(state)).map((state) => states.get(state) + " " + state);
	const baseOverview = theme.bold("Subagents") + theme.fg("dim", "  " + counts.join(SEPARATOR));
	const hintedOverview = baseOverview + theme.fg("dim", SEPARATOR + "Alt+S");
	const overview = visibleWidth(hintedOverview) <= width ? hintedOverview : baseOverview;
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
		const onUpdate = (): void => {
			if (disposed) return;
			invalidate();
			syncTimer();
			tui.requestRender();
		};
		const unsubscribe = monitor.subscribe(onUpdate);
		let unsubscribeSwarm: (() => void) | undefined;
		const bindSwarm = (): void => {
			unsubscribeSwarm?.();
			unsubscribeSwarm = swarmWidgetSource?.subscribe(onUpdate);
			onUpdate();
		};
		swarmSourceListeners.add(bindSwarm);
		unsubscribeSwarm = swarmWidgetSource?.subscribe(onUpdate);
		syncTimer();
		return {
			render: (width: number) => {
				if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
				cachedWidth = width;
				cachedLines = formatSubagentWidgetLines(monitor.getRuns(), theme, width, Date.now(), swarmWidgetSource?.getSnapshot());
				return cachedLines;
			},
			invalidate,
			dispose() {
				disposed = true;
				invalidate();
				unsubscribe();
				unsubscribeSwarm?.();
				unsubscribeSwarm = undefined;
				swarmSourceListeners.delete(bindSwarm);
				if (timer) clearInterval(timer);
				timer = undefined;
			},
		};
	}, { placement: "aboveEditor" });
}

export function clearActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode === "tui") ctx.ui.setWidget(SUBAGENTS_WIDGET_ID, undefined);
}
