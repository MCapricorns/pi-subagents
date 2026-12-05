/** A bounded operations ledger: failures and live work. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatSwarmWidgetSummary } from "../swarm/board-ui.ts";
import type { SwarmSnapshot } from "../swarm/controller.ts";
import {
	formatElapsed, formatTaskSummary, hasTickingRuns, isRunActiveStatus, monitor, runLabel, statusIcon, statusLabel,
	type RunView,
} from "./monitor.ts";

const WIDGET_ID = "pi-subagents";
export const MAX_VISIBLE_WIDGET_TASKS = 4;
const SEP = " · ";

interface SwarmWidgetSource { getSnapshot(): SwarmSnapshot; subscribe(cb: () => void): () => void; }
let swarmWidgetSource: SwarmWidgetSource | undefined;
const swarmSourceListeners = new Set<() => void>();

export function setSwarmWidgetSource(source: SwarmWidgetSource | undefined): void {
	swarmWidgetSource = source;
	for (const listener of [...swarmSourceListeners]) try { listener(); } catch { /* ignore */ }
}

/** Fixed right block for wide rows: [model, think, state, elapsed]. */
function primaryRightBlock(run: RunView, state: string, elapsed: string, width: number): string {
	if (width < 60) return elapsed;
	const tail = [state, elapsed].filter(Boolean);
	const maxRight = width - Math.min(28, Math.ceil(width / 2)) - 2;
	const groups = [[run.model, run.thinking && `think:${run.thinking}`], [run.model], []];
	return groups.map((g) => [...g.filter(Boolean), ...tail].join(SEP)).find((t) => visibleWidth(t) <= maxRight) ?? tail.join(SEP);
}

function detailLine(run: RunView, theme: Theme, width: number): string | undefined {
	const badge = run.isolation === "worktree" && run.integrationStatus === "retained" ? "apply failed" : undefined;
	if (!run.activity) return badge && visibleWidth(badge) <= width - 4 ? theme.fg("dim", "    " + badge) : undefined;
	const fit = (max: number): string => "↳ " + formatTaskSummary(run.activity!, max, false);
	let line = fit(Math.max(1, width - 6));
	if (badge && visibleWidth(line + SEP + badge) <= width - 4) line += SEP + badge;
	else if (badge) {
		const budget = Math.max(1, width - 6 - visibleWidth(badge) - SEP.length);
		if (budget >= 16 && visibleWidth(fit(budget) + SEP + badge) <= width - 4) line = fit(budget) + SEP + badge;
	}
	return theme.fg("dim", "    " + line);
}

export function formatSubagentWidgetLines(
	runs: readonly RunView[], theme: Theme, width: number, now = Date.now(), swarmSnapshot?: SwarmSnapshot,
): string[] {
	if (width <= 0) return [];
	const visible = runs.filter((r) => isRunActiveStatus(r.status) || r.status === "failed");
	const swarmHeader = swarmSnapshot?.active ? formatSwarmWidgetSummary(swarmSnapshot, theme, width) : undefined;
	if (!visible.length) return swarmHeader ? [swarmHeader] : [];
	const rows = visible.map((run) => {
		const state = statusLabel(run), narrowState = width < 60 && state !== "running" ? SEP + state : "";
		const label = run.label ?? runLabel(run.task, { maxWidth: Math.max(1, width - 18), cwd: run.cwd });
		const left = `${statusIcon(state === "applying" ? "running" : run.status, theme)} ${theme.fg("dim", "#" + run.id)} ${run.explicitLabel ? "swarm" : run.agent}${narrowState}${SEP}${label}`;
		const right = primaryRightBlock(run, state, formatElapsed(run, now), width), budget = width - visibleWidth(right) - 2;
		const clipped = right && budget >= Math.min(28, Math.ceil(width / 2)) ? truncateToWidth(left, budget, "…") : "";
		const primary = clipped ? clipped + " ".repeat(width - visibleWidth(clipped) - visibleWidth(right)) + theme.fg("dim", right) : truncateToWidth(left, width, "…");
		return {
			primary, detail: detailLine(run, theme, width), state,
			priority: run.status === "failed" ? 0 : run.status === "interrupting" ? 1 : run.status === "running" ? 2 : 3,
		};
	});
	const counts = ["failed", "stopping", "running", "applying", "starting", "queued"]
		.map((s) => [s, rows.filter((r) => r.state === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`).join(SEP);
	const base = theme.bold("Subagents") + theme.fg("dim", "  " + counts);
	const hinted = base + theme.fg("dim", SEP + "Alt+S");
	const overview = swarmHeader ?? (visibleWidth(hinted) <= width ? hinted : base);
	const ordered = [...rows].sort((a, b) => a.priority - b.priority).slice(0, MAX_VISIBLE_WIDGET_TASKS);
	const lines = [overview, ...ordered.flatMap((r) => (r.detail ? [r.primary, r.detail] : [r.primary]))];
	const hidden = rows.length - ordered.length;
	if (hidden > 0) lines.push(theme.fg("dim", `… +${hidden} task${hidden === 1 ? "" : "s"}`));
	return lines.slice(0, 10).map((line) => truncateToWidth(line, width, "…"));
}

export function installActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(WIDGET_ID, (tui, theme) => {
		let timer: ReturnType<typeof setInterval> | undefined, disposed = false, cache: { width: number; lines: readonly string[] } | undefined;
		const invalidate = (): void => { cache = undefined; };
		const syncTimer = (): void => {
			if (disposed) return;
			const ticking = hasTickingRuns(monitor.getRuns());
			if (ticking && !timer) { timer = setInterval(() => { invalidate(); tui.requestRender(); }, 1_000); timer.unref?.(); }
			else if (!ticking && timer) { clearInterval(timer); timer = undefined; }
		};
		const onUpdate = (): void => { if (!disposed) { invalidate(); syncTimer(); tui.requestRender(); } };
		const unsubMonitor = monitor.subscribe(onUpdate);
		let unsubSwarm = swarmWidgetSource?.subscribe(onUpdate);
		const bindSwarm = (): void => { unsubSwarm?.(); unsubSwarm = swarmWidgetSource?.subscribe(onUpdate); onUpdate(); };
		swarmSourceListeners.add(bindSwarm);
		syncTimer();
		return {
			render: (width: number) => cache?.width === width ? cache.lines
				: (cache = { width, lines: formatSubagentWidgetLines(monitor.getRuns(), theme, width, Date.now(), swarmWidgetSource?.getSnapshot()) }).lines,
			invalidate,
			dispose() {
				disposed = true; invalidate(); unsubMonitor(); unsubSwarm?.();
				swarmSourceListeners.delete(bindSwarm);
				if (timer) clearInterval(timer);
				timer = unsubSwarm = undefined;
			},
		};
	}, { placement: "aboveEditor" });
}
export function clearActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined);
}
