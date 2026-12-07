/** Unified keyboard-driven interactive panel for subagent runs and Swarm mode (Alt+S / /subagents / /swarm board). */

import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type KeybindingsManager, type TUI,
} from "@earendil-works/pi-tui";
import { getResultError, getResultOutput, type SingleResult } from "../execution/spawn.ts";
import type { IsolationMode } from "../isolation/worktree.ts";
import type { SubagentThread } from "../lifecycle/runtime.ts";
import { statusDisplayState } from "../lifecycle/thread-shared.ts";
import { countSwarmMemberStates, readAllBoardPostsSince, type BoardPost } from "../swarm/board.ts";
import type { SwarmController, SwarmSnapshot } from "../swarm/controller.ts";
import {
	cleanDisplayText, createTickTimer, formatDuration, formatElapsed, formatTaskSummary, formatWorktreeStatus,
	isRunActiveStatus, monitor, oneLine, resolveRunLabels, retainedBadge, RUN_STATE_ORDER, runIconStatus, runPriority,
	splitRow, statusIcon, statusLabel, type MonitorStore, type RunIconStatus, type RunView,
} from "./monitor.ts";

const MAX_VIEWPORT_ROWS = 16;
const MIN_VIEWPORT_ROWS = 4;
const OVERLAY_MAX_HEIGHT_PERCENT = 85;
/** Card chrome around the scrolling body: top border, air row, tab row, bottom border. */
const CARD_CHROME_ROWS = 4;
const SEP = " · ";
const TAB_LABELS = ["1 Overview", "2 Board", "3 Members"] as const;
const HINTS = {
	list: ["↑/↓ j/k move · Enter details · PgUp/PgDn · g/G · Esc/q close", "↑/↓ move · Enter details · Esc close", "↑↓ · Enter · Esc"],
	detail: ["↑/↓ j/k scroll · PgUp/PgDn · g/G · Esc back", "↑/↓ scroll · Esc back", "↑↓ · Esc back"],
	swarm: ["Tab/1-3 tabs · ↑/↓ j/k move · Enter details · g/G · Esc/q close", "Tab/1-3 · ↑/↓ · Enter · Esc close", "Tab · ↑↓ · Enter · Esc"],
	board: ["Tab/1-3 tabs · c channel · ↑/↓ j/k move · Enter details · g/G · Esc/q close", "Tab/1-3 · c channel · ↑/↓ · Enter · Esc", "Tab · c · ↑↓ · Enter · Esc"],
} as const;

export interface SubagentsPanelRuntime { threads: ReadonlyMap<number, SubagentThread>; }
type PanelSwarmController = Pick<SwarmController, "isActive" | "getSwarmDir" | "getSnapshot" | "subscribe" | "formatCompactStatus">;
type SwarmMemberView = SwarmSnapshot["members"][number];
type PanelDetail = { kind: "run"; runId: number } | { kind: "post"; seq: number } | { kind: "member"; memberName: string };
type SelectableBlock = { startLine: number; endLine: number };
type PanelListModel = { title: string; summary: string; lines: string[]; blocks: SelectableBlock[]; selection: number; count: number; hints: readonly string[] };
type PanelDetailModel = { title: string; summary: string; body: string[]; hints: readonly string[] };
interface PanelRunEntry {
	id: number; agent: string; task: string; label: string; explicitLabel?: boolean;
	stateLabel: string; iconStatus: RunIconStatus; priority: number; order: number;
	model?: string; thinking?: string; isolation?: IsolationMode; integrationStatus?: RunView["integrationStatus"]; integrationApplied?: boolean;
	cwd?: string; executionCwd?: string; elapsed: string; activity?: string; recentActivity: string[];
	errorMessage?: string; result?: SingleResult;
}

/** Read a saved result file safely up to 64 KiB (ANSI-stripped, UTF-8 boundary safe). */
export function readResultPreview(path: string): string {
	try {
		const raw = cleanDisplayText(readFileSync(path, "utf8")).trimEnd();
		if (!raw) return "(empty result file)";
		const buf = Buffer.from(raw, "utf8");
		if (buf.length <= 64 * 1024) return raw;
		let end = 64 * 1024;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
		return `${buf.subarray(0, end).toString("utf8")}\n… (truncated at 64 KiB; open ${path} for full output)`;
	} catch { return `(result file no longer on disk: ${path})`; }
}

const shortPostTime = (t?: string): string | undefined => (t ? /T(\d{2}:\d{2}:\d{2})/u.exec(t)?.[1] ?? t : undefined);
const STATUS_COLORS: Record<RunIconStatus, "error" | "warning" | "accent" | "success" | "dim"> = {
	failed: "error", interrupting: "warning", queued: "warning", running: "accent", done: "success", inactive: "dim",
};
const memberStateColor = (state: SwarmMemberView["state"]): "accent" | "error" | "success" | "dim" =>
	state === "working" || state === "queued" ? "accent" : state === "failed" ? "error" : state === "waiting" ? "success" : "dim";

function wrapPlainText(text: string, width: number, indent = ""): string[] {
	if (width <= 0) return [];
	const effective = visibleWidth(indent) < width ? indent : "";
	const contentWidth = Math.max(1, width - visibleWidth(effective));
	const out: string[] = [];
	for (const raw of cleanDisplayText(text).replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ").split("\n")) {
		if (!raw) { out.push(""); continue; }
		for (const part of wrapTextWithAnsi(raw, contentWidth)) out.push(effective + part);
	}
	return out;
}
const wrapFg = (theme: Theme, color: "dim" | "error" | "warning", text: string, width: number, indent = "  "): string[] =>
	wrapPlainText(text, width, indent).map((l) => theme.fg(color, l));

function cardGeometry(width: number): { width: number; inset: number; content: number } {
	const total = Math.max(8, width), inner = Math.max(1, total - 2), inset = inner >= 5 ? 1 : 0;
	return { width: total, inset, content: Math.max(1, inner - inset * 2) };
}
/** `╭─ title ────── summary ─╮` / `╰─ hints ───── 1/2 ─╯`, always exactly `width` columns. */
function composeBorderRow(theme: Theme, width: number, top: boolean, leftLabel?: string, rightLabel?: string): string {
	const [open, close] = top ? ["╭", "╮"] : ["╰", "╯"];
	const inner = Math.max(0, width - 2), rule = (t: string): string => theme.fg("borderAccent", t);
	const cost = (l: string, r: string): number => (l ? visibleWidth(l) + 4 : 0) + (r ? visibleWidth(r) + 4 : 0);
	let left = leftLabel ?? "", right = rightLabel ?? "";
	if (right && cost(left, right) > inner) right = "";
	if (left && cost(left, "") > inner) left = inner - 4 > 6 ? truncateToWidth(left, inner - 4, "…") : "";
	if (left && cost(left, "") > inner) left = "";
	const leftSeg = left ? rule("─ ") + left + rule(" ") : "", rightSeg = right ? rule(" ") + right + rule(" ─") : "";
	const fill = rule("─".repeat(Math.max(0, inner - visibleWidth(leftSeg) - visibleWidth(rightSeg))));
	return rule(open) + leftSeg + fill + rightSeg + rule(close);
}
function sectionHeading(theme: Theme, label: string, width: number, color: "accent" | "error" = "accent"): string {
	const text = label + " ";
	return theme.fg(color, theme.bold(text)) + theme.fg("borderMuted", "─".repeat(Math.max(0, width - visibleWidth(text))));
}
/** Body rows that fit inside the overlay's max height, so short terminals never clip the bottom border. */
function viewportRowsFor(terminalRows: number | undefined): number {
	if (!terminalRows || terminalRows <= 0) return MAX_VIEWPORT_ROWS;
	const overlayRows = Math.floor((terminalRows * OVERLAY_MAX_HEIGHT_PERCENT) / 100);
	return Math.max(MIN_VIEWPORT_ROWS, Math.min(MAX_VIEWPORT_ROWS, overlayRows - CARD_CHROME_ROWS));
}
const clampScroll = (scroll: number, total: number, rows: number): number => Math.max(0, Math.min(scroll, Math.max(0, total - rows)));
function ensureBlockVisible(scroll: number, block: SelectableBlock | undefined, total: number, rows: number): number {
	const next = !block ? scroll : block.startLine < scroll ? block.startLine
		: block.endLine >= scroll + rows ? block.endLine - rows + 1 : scroll;
	return clampScroll(next, total, rows);
}
function syncSelection<T, K>(items: readonly T[], current: number, key: K | undefined, keyOf: (item: T) => K): { index: number; key: K | undefined } {
	if (!items.length) return { index: 0, key: undefined };
	const idx = key !== undefined ? items.findIndex((item) => keyOf(item) === key) : -1;
	const index = Math.max(0, Math.min(idx !== -1 ? idx : current, items.length - 1));
	return { index, key: keyOf(items[index]!) };
}
function buildBlocks<T>(lines: string[], items: readonly T[], selectedIdx: number, renderItem: (item: T, selected: boolean) => string[]): SelectableBlock[] {
	return items.map((item, i) => {
		const startLine = lines.length;
		lines.push(...renderItem(item, i === selectedIdx));
		return { startLine, endLine: lines.length - 1 };
	});
}

function rightTelemetry(entry: PanelRunEntry, width: number, theme: Theme): string {
	const sep = theme.fg("dim", SEP), state = theme.fg(STATUS_COLORS[entry.iconStatus], entry.stateLabel);
	const elapsed = entry.elapsed ? theme.fg("dim", entry.elapsed) : "";
	const tail = [state, elapsed].filter(Boolean).join(sep), plainTail = [entry.stateLabel, entry.elapsed].filter(Boolean).join(SEP);
	if (width < 52) return visibleWidth(plainTail) <= Math.floor(width * 0.45) ? tail : (elapsed || state);
	const maxRight = Math.max(20, Math.floor(width * 0.48)), thinking = entry.thinking ? "think:" + entry.thinking : undefined;
	for (const group of [[entry.model, thinking], [entry.model], []]) {
		const meta = group.filter((v): v is string => Boolean(v));
		if (visibleWidth([...meta, ...(plainTail ? [plainTail] : [])].join(SEP)) <= maxRight) {
			return [meta.length ? theme.fg("dim", meta.join(SEP)) : "", tail].filter(Boolean).join(sep);
		}
	}
	return tail;
}

const DISPLAY_META: Record<string, { iconStatus: RunIconStatus; priority: number }> = {
	failed: { iconStatus: "failed", priority: 0 }, stopping: { iconStatus: "interrupting", priority: 1 },
	running: { iconStatus: "running", priority: 2 }, settling: { iconStatus: "running", priority: 2 },
	queued: { iconStatus: "queued", priority: 3 }, completed: { iconStatus: "done", priority: 4 },
};
function resolveRunPresentation(thread: SubagentThread | undefined, runView: RunView | undefined): { stateLabel: string; iconStatus: RunIconStatus; priority: number } {
	if (thread && runView) {
		if (thread.retired) return { stateLabel: "stopped", iconStatus: "inactive", priority: 4 };
		if (thread.lifecycleOperation === "stop" || runView.status === "interrupting") return { stateLabel: "stopping", iconStatus: "interrupting", priority: 1 };
		if (isRunActiveStatus(runView.status)) {
			return { stateLabel: statusLabel(runView), iconStatus: runIconStatus(runView), priority: runPriority(runView.status) };
		}
		if (runView.status === "failed" || thread.state === "failed") return { stateLabel: "failed", iconStatus: "failed", priority: 0 };
		const label = statusDisplayState(thread);
		if (label === "settling") return { stateLabel: label, iconStatus: "running", priority: 2 };
		return { stateLabel: label, iconStatus: label === "completed" ? "done" : "inactive", priority: 4 };
	}
	if (thread) {
		const stateLabel = statusDisplayState(thread);
		return { stateLabel, ...(DISPLAY_META[stateLabel] ?? { iconStatus: "inactive", priority: 4 }) };
	}
	const view = runView!, label = statusLabel(view);
	return { stateLabel: label === "done" ? "completed" : label, iconStatus: runIconStatus(view), priority: runPriority(view.status) };
}

function collectPanelRuns(runtime: SubagentsPanelRuntime, monitorStore: MonitorStore, now = Date.now()): PanelRunEntry[] {
	const monitorRuns = monitorStore.getRuns();
	const runById = new Map(monitorRuns.map((run, order) => [run.id, { run, order }]));
	const entries: PanelRunEntry[] = [];
	let fallbackOrder = monitorRuns.length;
	for (const id of new Set<number>([...runById.keys(), ...runtime.threads.keys()])) {
		const thread = runtime.threads.get(id), pair = runById.get(id), runView = pair?.run, lastResult = thread?.lastResult;
		const { stateLabel, iconStatus, priority } = resolveRunPresentation(thread, runView);
		const errorMessage = lastResult
			? (getResultError(lastResult) || (lastResult.stopReason === "aborted" ? (lastResult.errorMessage?.trim() || "Subagent was aborted.") : undefined))
			: (iconStatus === "failed" ? runView?.activity : undefined);
		entries.push({
			id, agent: thread?.agentName ?? runView?.agent ?? "subagent", task: thread?.task ?? runView?.task ?? "",
			label: runView?.label ?? "", ...(runView?.explicitLabel ? { explicitLabel: true } : {}),
			stateLabel, iconStatus, priority, order: pair ? pair.order : fallbackOrder++,
			model: runView?.model ?? lastResult?.model, thinking: runView?.thinking ?? lastResult?.thinking ?? thread?.thinkingLevel,
			isolation: runView?.isolation ?? thread?.isolation ?? lastResult?.isolation,
			integrationStatus: runView?.integrationStatus ?? lastResult?.integrationStatus,
			integrationApplied: runView?.integrationApplied ?? lastResult?.integrationApplied,
			cwd: thread?.cwd ?? runView?.cwd, executionCwd: thread?.executionCwd,
			elapsed: runView ? formatElapsed(runView, now) : (thread && thread.elapsedMs > 0 ? formatDuration(thread.elapsedMs) : ""),
			activity: runView?.activity ?? (thread?.waitingFor ? "waiting for " + thread.waitingFor : undefined),
			recentActivity: runView?.recentActivity ? [...runView.recentActivity] : [],
			errorMessage, result: lastResult,
		});
	}
	const labels = resolveRunLabels(entries.map((e) => ({
		task: e.task, ...(e.explicitLabel ? { explicitLabel: e.label } : {}), ...(e.cwd ? { cwd: e.cwd } : {}),
	})));
	entries.forEach((e, i) => { e.label = labels[i] ?? ""; });
	return entries.sort((a, b) => a.priority !== b.priority ? a.priority - b.priority : a.priority < 4 ? a.order - b.order : b.id - a.id);
}

function pushSection(body: string[], theme: Theme, label: string, width: number, color: "accent" | "error" = "accent"): void {
	if (body.length) body.push("");
	body.push(sectionHeading(theme, label, width, color));
}
function pushActivityTrail(body: string[], theme: Theme, recent: readonly string[] | undefined, live: string | undefined, width: number): void {
	const trail = recent ? [...recent] : [];
	if (live && trail.at(-1) !== live) trail.push(live);
	if (!trail.length) return;
	pushSection(body, theme, "Activity", width);
	for (const item of trail) {
		for (const [idx, part] of wrapPlainText(item, Math.max(1, width - 4)).entries()) {
			body.push(theme.fg("dim", (idx === 0 ? "  ↳ " : "    ") + part));
		}
	}
}

export class SubagentsPanelComponent implements Component {
	private sel = { normal: 0, overview: 0, board: 0, members: 0 };
	private scroll = { normal: 0, overview: 0, board: 0, members: 0 };
	private selectedRunId: number | undefined;
	private selectedPostSeq: number | undefined;
	private selectedMemberName: string | undefined;
	private swarmTab: 0 | 1 | 2 = 0;
	private overviewTouched = false;
	private detail: PanelDetail | undefined;
	private detailScroll = 0;
	private detailPinToBottom = false;
	private lastDetailMaxScroll = 0;
	private posts: BoardPost[] = [];
	private channelFilter: string | undefined;
	private openedInSwarm = false;
	private loadVersion = 0;
	/** Board head of the last post load, so member-activity updates do not re-read the whole board. */
	private loadedHead = -1;
	private disposed = false;
	private readonly ticker: ReturnType<typeof createTickTimer>;
	private readonly resultCache = new Map<string, { mtimeMs: number; size: number; text: string }>();
	private readonly runtime: SubagentsPanelRuntime;
	private readonly swarmController: PanelSwarmController | undefined;
	private readonly monitorStore: MonitorStore;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	private readonly done: (value: undefined) => void;
	private readonly unsubMonitor: () => void;
	private readonly unsubSwarm: (() => void) | undefined;

	constructor(
		runtime: SubagentsPanelRuntime, swarmController: PanelSwarmController | undefined, tui: TUI,
		theme: Theme, keys: KeybindingsManager, done: (value: undefined) => void, monitorStore: MonitorStore = monitor,
	) {
		this.runtime = runtime; this.swarmController = swarmController; this.monitorStore = monitorStore;
		this.tui = tui; this.theme = theme; this.keys = keys; this.done = done;
		this.ticker = createTickTimer(this.monitorStore, () => { if (!this.disposed) this.tui.requestRender(); });
		this.unsubMonitor = this.monitorStore.subscribe(() => { if (!this.disposed) { this.ticker.sync(); this.tui.requestRender(); } });
		this.openedInSwarm = Boolean(this.swarmController?.isActive());
		this.unsubSwarm = this.swarmController?.subscribe(() => {
			if (this.disposed) return;
			const nowActive = Boolean(this.swarmController?.isActive());
			if (this.openedInSwarm && !nowActive) { this.openedInSwarm = false; this.posts = []; this.loadedHead = -1; this.channelFilter = undefined; this.done(undefined); return; }
			if (nowActive) this.openedInSwarm = true;
			if ((this.swarmController?.getSnapshot().head ?? 0) !== this.loadedHead) void this.refreshPosts();
			this.tui.requestRender();
		});
		if (this.openedInSwarm) void this.refreshPosts();
		this.ticker.sync();
	}

	async refreshPosts(): Promise<void> {
		const dir = this.swarmController?.getSwarmDir(), version = ++this.loadVersion;
		if (!dir) { if (!this.disposed && version === this.loadVersion) { this.posts = []; this.loadedHead = -1; } return; }
		this.loadedHead = this.swarmController?.getSnapshot().head ?? 0;
		try {
			const { posts } = await readAllBoardPostsSince(dir, 0);
			if (this.disposed || version !== this.loadVersion) return;
			this.posts = posts.slice(-400);
			this.tui.requestRender();
		} catch { if (version === this.loadVersion) this.loadedHead = -1; /* board may have been cleaned up on end; retry on the next update */ }
	}

	private renderRunOutputLines(entry: PanelRunEntry, width: number): string[] {
		const theme = this.theme, heading = sectionHeading(theme, "Result", width);
		const file = entry.result?.resultFile, inline = entry.result ? getResultOutput(entry.result) : undefined;
		const hasInline = Boolean(inline && inline !== "(no output)");
		if (file) {
			if (existsSync(file)) {
				let text: string;
				try {
					const st = statSync(file), cached = this.resultCache.get(file);
					text = cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size ? cached.text : readResultPreview(file);
					if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) this.resultCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
				} catch { this.resultCache.delete(file); text = readResultPreview(file); }
				return [heading, ...wrapPlainText(text, width, "  ")];
			}
			if (hasInline) return [heading, theme.fg("dim", "  (result file no longer on disk; showing inline output)"), ...wrapPlainText(inline!, width, "  ")];
			return [heading, ...wrapFg(theme, "dim", `(result file no longer on disk: ${file})`, width)];
		}
		return hasInline ? [heading, ...wrapPlainText(inline!, width, "  ")] : [];
	}

	private marker(selected: boolean): string { return selected ? this.theme.fg("accent", this.theme.bold("▸ ")) : "  "; }
	/** Visible body rows for the current terminal height (falls back to the full viewport without a terminal). */
	private get rows(): number { return viewportRowsFor(this.tui.terminal?.rows); }
	private memberPrefix(m: SwarmMemberView, selected: boolean, tintName: boolean): string {
		const color = memberStateColor(m.state);
		const name = selected ? this.theme.fg("accent", this.theme.bold("@" + m.name)) : tintName ? this.theme.fg(color, "@" + m.name) : "@" + m.name;
		return `${this.marker(selected)}${this.theme.fg(color, "●")} ${name} ${this.theme.fg(color, m.state)}`;
	}
	private emptyList(title: string, summary: string, lines: string[], hints: readonly string[]): PanelListModel {
		return { title, summary, lines, blocks: [], selection: 0, count: 0, hints };
	}
	private unavailableDetail(heading: string, msg: string, leadingBlank = false): PanelDetailModel {
		return {
			title: this.theme.fg("accent", this.theme.bold(heading)) + this.theme.fg("dim", SEP + "unavailable"),
			summary: "", body: [...(leadingBlank ? [""] : []), this.theme.fg("dim", msg)], hints: HINTS.detail,
		};
	}

	private renderNormalList(entries: readonly PanelRunEntry[], panelWidth: number): PanelListModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content;
		const parts = RUN_STATE_ORDER
			.map((s) => [s, entries.filter((e) => e.stateLabel === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`);
		const summary = !entries.length ? "0 runs" : parts.join(SEP) + (parts.length > 1 ? `${SEP}${entries.length} total` : "");
		const title = theme.fg("accent", theme.bold("Subagents"));
		if (!entries.length) {
			this.sel.normal = 0; this.selectedRunId = undefined; this.scroll.normal = 0;
			return this.emptyList(title, summary, [theme.fg("dim", "No subagent runs in this session yet."), theme.fg("dim", "Ask the agent to delegate, then reopen this panel.")], ["Esc/q close"]);
		}
		const synced = syncSelection(entries, this.sel.normal, this.selectedRunId, (e) => e.id);
		this.sel.normal = synced.index; this.selectedRunId = synced.key;
		const lines: string[] = [];
		const blocks = buildBlocks(lines, entries, this.sel.normal, (entry, selected) => {
			const agentName = entry.explicitLabel ? "swarm" : entry.agent;
			const agentText = selected ? theme.fg("accent", theme.bold(agentName)) : agentName;
			const label = entry.label || formatTaskSummary(entry.task, Math.max(1, width - 22));
			const row = splitRow(`${this.marker(selected)}${statusIcon(entry.iconStatus, theme)} ${theme.fg("dim", "#" + entry.id)} ${agentText}${SEP}${label}`, rightTelemetry(entry, width, theme), width);
			const badge = retainedBadge(entry);
			const detail = entry.errorMessage && entry.iconStatus === "failed"
				? "✗ " + formatTaskSummary(entry.errorMessage, Math.max(1, width - 8), false)
				: entry.activity ? "↳ " + formatTaskSummary(entry.activity, Math.max(1, width - 8), false) : badge;
			if (!detail) return [row];
			const color = entry.iconStatus === "failed" && detail.startsWith("✗") ? "error" : "dim";
			return [row, theme.fg(color, "  " + detail + (badge && detail !== badge ? SEP + badge : ""))];
		});
		return { title, summary, lines, blocks, selection: this.sel.normal, count: entries.length, hints: HINTS.list };
	}

	private renderRunDetail(entries: readonly PanelRunEntry[], runId: number, panelWidth: number): PanelDetailModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, entry = entries.find((i) => i.id === runId);
		if (!entry) return this.unavailableDetail("#" + runId, "This run is no longer present in the current session.", true);
		const title = `${statusIcon(entry.iconStatus, theme)} ${theme.fg("accent", theme.bold(`#${entry.id} ${entry.agent}`))}${entry.label ? theme.fg("dim", SEP + entry.label) : ""}`;
		const body: string[] = [], res = entry.result;
		const pushMeta = (label: string, value: string, color?: "error" | "warning" | "dim"): void => {
			const prefix = theme.bold(label + ": ");
			for (const [idx, line] of wrapPlainText(value, Math.max(1, width - 2)).entries()) {
				const styled = color ? theme.fg(color, line) : line;
				body.push("  " + (idx === 0 ? prefix + styled : "  " + styled));
			}
		};
		pushMeta("Model", [entry.model ?? "default", entry.thinking && "think:" + entry.thinking].filter(Boolean).join(SEP));
		const isoNote = entry.integrationStatus ? formatWorktreeStatus(entry.integrationStatus, res?.integrationApplied) : undefined;
		pushMeta("Isolation", [entry.isolation ?? "shared", isoNote, res?.isolationNote].filter(Boolean).join(SEP));
		if (entry.cwd) pushMeta("Directory", entry.cwd);
		if (entry.executionCwd && entry.executionCwd !== entry.cwd) pushMeta("Worktree cwd", entry.executionCwd);
		if (res?.integrationError) pushMeta("Integration error", res.integrationError, "error");
		if (res?.integrationWorktreePath) pushMeta("Recovery worktree", res.integrationWorktreePath, "warning");
		if (res?.integrationPatchPath) pushMeta("Recovery patch", res.integrationPatchPath, "warning");
		if (res?.resultFile) pushMeta("Result file", res.resultFile, "dim");
		pushSection(body, theme, "Task", width);
		body.push(...wrapPlainText(entry.task || "(no task brief)", width, "  "));
		pushActivityTrail(body, theme, entry.recentActivity, entry.activity, width);
		if (entry.errorMessage) { pushSection(body, theme, "Error", width, "error"); body.push(...wrapFg(theme, "error", entry.errorMessage, width)); }
		const outputLines = this.renderRunOutputLines(entry, width);
		if (outputLines.length) { if (body.length) body.push(""); body.push(...outputLines); }
		return { title, summary: [entry.stateLabel, entry.elapsed].filter(Boolean).join(SEP), body, hints: HINTS.detail };
	}

	private swarmHeader(snapshot: SwarmSnapshot): { title: string; summary: string } {
		const theme = this.theme, { working, waiting, failed } = countSwarmMemberStates(snapshot.members);
		const summary = [`${working} working`, `${waiting} waiting`, failed > 0 ? `${failed} failed` : undefined, `#${snapshot.head} posts`].filter(Boolean).join(SEP);
		const rawTitle = snapshot.title.trim();
		const heading = rawTitle && rawTitle.toLowerCase() !== "swarm" ? "Swarm · " + rawTitle : "Swarm";
		return { title: theme.fg("accent", theme.bold(heading)) + (snapshot.done ? theme.fg("success", theme.bold(" · done")) : ""), summary };
	}

	private visibleBoardPosts(): BoardPost[] { return this.channelFilter ? this.posts.filter((p) => p.channel === this.channelFilter) : this.posts; }

	private renderSwarmOverview(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, header = this.swarmHeader(snapshot), lines: string[] = [];
		if (snapshot.goal) lines.push(sectionHeading(theme, "Goal", width), ...wrapPlainText(snapshot.goal, width, "  "), "");
		if (snapshot.threads.length) {
			lines.push(sectionHeading(theme, "Threads", width));
			const byName = new Map(snapshot.members.map((m) => [m.name, m]));
			for (const t of snapshot.threads) {
				const tag = t.status ? " " + theme.fg(t.status === "done" ? "success" : t.status === "blocked" ? "error" : t.status === "verifying" ? "warning" : "dim", `[${t.status}]`) : "";
				const roster = t.members.map((n) => { const m = byName.get(n); return (m ? theme.fg(memberStateColor(m.state), "●") : "") + theme.fg("dim", "@" + n); }).join(" ");
				// Wrap (never clip) so long titles keep their owners visible inside the card.
				const head = `${theme.fg("accent", theme.bold(t.id))}${tag} ${oneLine(t.title)}${roster ? "  " + roster : ""}`;
				lines.push(...wrapTextWithAnsi(head, Math.max(1, width - 4)).map((part, i) => (i === 0 ? "  " : "    ") + part));
				if (t.goal) lines.push(...wrapFg(theme, "dim", t.goal, width, "    "));
			}
			lines.push("");
		}
		lines.push(sectionHeading(theme, "Channels", width));
		for (const [name, meta] of Object.entries(snapshot.channels)) {
			const subs = snapshot.members.filter((m) => m.state !== "retired" && m.channels.includes(name)).map((m) => "@" + m.name);
			const flags = [meta.archived && "archived", meta.topic && oneLine(meta.topic)].filter(Boolean).join(SEP);
			lines.push(`  ${theme.fg("accent", "#" + name)}${flags ? theme.fg("dim", ` (${flags})`) : ""}${theme.fg("dim", "  " + (subs.length ? subs.join(" ") : "coordinator only"))}`);
		}
		lines.push("", sectionHeading(theme, "Roster", width));
		const members = snapshot.members;
		if (!members.length) {
			this.sel.overview = 0; lines.push(theme.fg("dim", "  No swarm members added yet."));
			return this.emptyList(header.title, header.summary, lines, HINTS.swarm);
		}
		const synced = syncSelection(members, this.sel.overview, this.selectedMemberName, (m) => m.name);
		this.sel.overview = synced.index; this.selectedMemberName = synced.key;
		const blocks = buildBlocks(lines, members, this.sel.overview, (m, selected) => {
			const detail = [m.role, m.model, m.activity && oneLine(m.activity)].filter(Boolean).join(SEP);
			return [`${this.memberPrefix(m, selected, false)}${detail ? theme.fg("dim", SEP) + theme.fg("dim", detail) : ""}`];
		});
		return { ...header, lines, blocks, selection: this.sel.overview, count: members.length, hints: HINTS.swarm };
	}

	private renderSwarmBoard(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, header = this.swarmHeader(snapshot);
		const hints = Object.keys(snapshot.channels).length > 1 ? HINTS.board : HINTS.swarm;
		const title = header.title + (this.channelFilter ? theme.fg("accent", ` [#${this.channelFilter}]`) : ""), posts = this.visibleBoardPosts();
		if (!posts.length) {
			this.sel.board = 0; this.selectedPostSeq = undefined;
			return this.emptyList(title, header.summary, [theme.fg("dim", this.channelFilter ? `No board posts in #${this.channelFilter} yet.` : "No board posts yet.")], hints);
		}
		const synced = syncSelection(posts, this.sel.board, this.selectedPostSeq, (p) => p.seq);
		this.sel.board = synced.index; this.selectedPostSeq = synced.key;
		const lines: string[] = [];
		const blocks = buildBlocks(lines, posts, this.sel.board, (post, selected) => {
			const timeText = shortPostTime(post.time) ?? "";
			const budget = Math.max(8, width - visibleWidth(`#${post.seq} #${post.channel} @${post.from}`) - 6 - visibleWidth(timeText));
			const meta = `${theme.fg("dim", "#" + post.seq)} ${theme.fg("accent", "#" + post.channel)} ${selected ? theme.fg("accent", theme.bold("@" + post.from)) : theme.bold("@" + post.from)}`;
			return [splitRow(`${this.marker(selected)}${meta}  ${formatTaskSummary(post.text, budget, false)}`, theme.fg("dim", timeText), width)];
		});
		return { ...header, title, lines, blocks, selection: this.sel.board, count: posts.length, hints };
	}

	private renderSwarmMembers(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, header = this.swarmHeader(snapshot), members = snapshot.members;
		if (!members.length) {
			this.sel.members = 0; this.selectedMemberName = undefined;
			return this.emptyList(header.title, header.summary, [theme.fg("dim", "No swarm members yet.")], HINTS.swarm);
		}
		const synced = syncSelection(members, this.sel.members, this.selectedMemberName, (m) => m.name);
		this.sel.members = synced.index; this.selectedMemberName = synced.key;
		const lines: string[] = [];
		const blocks = buildBlocks(lines, members, this.sel.members, (m, selected) => {
			const meta = [m.role, m.model ?? "default", m.thinking && "think:" + m.thinking].filter(Boolean).join(SEP);
			const right = m.unread > 0 ? theme.fg("warning", "✉ " + m.unread) : theme.fg("dim", m.isolation);
			const row = splitRow(`${this.memberPrefix(m, selected, true)}${theme.fg("dim", SEP)}${theme.fg("dim", meta)}`, right, width);
			const sub = m.lastError ? theme.fg("error", "  ✗ " + formatTaskSummary(m.lastError, Math.max(8, width - 6), false))
				: m.activity ? theme.fg("dim", "  ↳ " + formatTaskSummary(m.activity, Math.max(8, width - 6), false)) : undefined;
			return sub ? [row, sub] : [row];
		});
		return { ...header, lines, blocks, selection: this.sel.members, count: members.length, hints: HINTS.swarm };
	}

	private renderPostDetail(seq: number, panelWidth: number): PanelDetailModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, post = this.posts.find((i) => i.seq === seq);
		if (!post) return this.unavailableDetail("Post #" + seq, `Board post #${seq} is no longer loaded.`);
		const mentions = [...post.mentions.map((m) => "@" + m), ...post.channelMentions.map((c) => "@#" + c), ...(post.all ? ["@all"] : [])];
		return {
			title: theme.fg("accent", theme.bold("Post #" + post.seq)) + theme.fg("dim", ` · #${post.channel} · @${post.from}`),
			summary: shortPostTime(post.time) ?? "", hints: HINTS.detail,
			body: [
				`  ${theme.bold("Channel: ")}${theme.fg("accent", "#" + post.channel)}${theme.fg("dim", SEP)}${theme.bold("From: ")}@${post.from}`,
				...(post.time ? [`  ${theme.bold("Time: ")}${theme.fg("dim", post.time)}`] : []),
				`  ${theme.bold("Mentions: ")}${mentions.length ? theme.fg("accent", mentions.join(", ")) : theme.fg("dim", "(none)")}`,
				"", sectionHeading(theme, "Message", width), ...wrapPlainText(post.text, width, "  "),
			],
		};
	}

	private renderMemberDetail(snapshot: SwarmSnapshot, memberName: string, panelWidth: number): PanelDetailModel {
		const theme = this.theme, width = cardGeometry(panelWidth).content, member = snapshot.members.find((m) => m.name === memberName);
		if (!member) return this.unavailableDetail("Member @" + memberName, `Member @${memberName} is no longer in this swarm.`);
		const runId = member.runId;
		const linkedThread = runId !== undefined ? this.runtime.threads.get(runId) : undefined;
		const linkedRunView = runId !== undefined ? this.monitorStore.findRun(runId) : undefined;
		const linkedEntry = runId !== undefined ? collectPanelRuns(this.runtime, this.monitorStore).find((i) => i.id === runId) : undefined;
		const wtStatus = linkedEntry?.integrationStatus ? formatWorktreeStatus(linkedEntry.integrationStatus, linkedEntry.result?.integrationApplied) : undefined;
		const isoLabel = wtStatus && wtStatus !== member.isolation ? `${member.isolation} (${wtStatus})` : member.isolation;
		const body: string[] = [
			`  ${theme.bold("Role: ")}${member.role}${theme.fg("dim", SEP)}${theme.bold("Isolation: ")}${isoLabel}`,
			`  ${theme.bold("Model: ")}${[member.model ?? "default", member.thinking && "think:" + member.thinking].filter(Boolean).join(SEP)}`,
			`  ${theme.bold("Channels: ")}${member.channels.length ? member.channels.map((c) => "#" + c).join(" ") : "#main"}`,
			`  ${theme.bold("Cursors: ")}${theme.fg("dim", `read:#${member.lastReadSeq} · post:#${member.lastPostSeq} · unread:${member.unread}`)}`,
			...(member.cwd ? wrapPlainText("Directory: " + member.cwd, width, "  ") : []),
		];
		if (runId !== undefined) {
			const runStatus = linkedEntry ? [linkedEntry.stateLabel, linkedEntry.elapsed].filter(Boolean).join(SEP) : member.state;
			body.push(`  ${theme.bold("Latest run: ")}#${runId}${runStatus ? theme.fg("dim", SEP + runStatus) : ""}`);
		}
		if (member.lastError) { pushSection(body, theme, "Error", width, "error"); body.push(...wrapFg(theme, "error", member.lastError, width)); }
		const briefText = member.brief || linkedThread?.task;
		if (briefText) { pushSection(body, theme, "Brief", width); body.push(...wrapPlainText(briefText, width, "  ")); }
		if (linkedThread || linkedRunView || member.activity) {
			const res = linkedEntry?.result;
			if (linkedThread?.executionCwd && linkedThread.executionCwd !== linkedThread.cwd) body.push("", ...wrapFg(theme, "dim", "Worktree cwd: " + linkedThread.executionCwd, width));
			if (res?.integrationError) body.push(...wrapFg(theme, "error", "Integration error: " + res.integrationError, width));
			if (res?.integrationWorktreePath) body.push(...wrapFg(theme, "warning", "Recovery worktree: " + res.integrationWorktreePath, width));
			if (res?.integrationPatchPath) body.push(...wrapFg(theme, "warning", "Recovery patch: " + res.integrationPatchPath, width));
			pushActivityTrail(body, theme, linkedRunView?.recentActivity, linkedRunView?.activity ?? member.activity, width);
			const outLines = linkedEntry ? this.renderRunOutputLines(linkedEntry, width) : [];
			if (outLines.length) body.push("", ...outLines);
		}
		const authored = this.posts.filter((p) => p.from === member.name).slice(-10);
		pushSection(body, theme, "Recent Board Posts", width);
		if (!authored.length) body.push(theme.fg("dim", "  (no posts authored yet)"));
		else for (const post of authored) {
			body.push(`  ${theme.fg("dim", "#" + post.seq)} ${theme.fg("accent", "#" + post.channel)}${post.time ? theme.fg("dim", ` (${post.time})`) : ""}`);
			body.push(...wrapPlainText(post.text, width, "    "));
		}
		return {
			title: `${theme.fg(memberStateColor(member.state), "●")} ${theme.fg("accent", theme.bold("Member @" + member.name))}`,
			summary: member.role + SEP + member.state, body, hints: HINTS.detail,
		};
	}

	private renderCard(spec: {
		width: number; title?: string; summary?: string; body: readonly string[];
		highlight?: SelectableBlock; hints: readonly string[]; note?: string;
	}): string[] {
		const theme = this.theme, g = cardGeometry(spec.width), noteText = spec.note ?? "";
		const paint = (t: string): string => theme.bg("toolPendingBg", t), pad = " ".repeat(g.inset), edge = paint(theme.fg("borderAccent", "│"));
		const rows = [paint(composeBorderRow(theme, g.width, true, spec.title, spec.summary))];
		// One blank row of air under the title border without exceeding short-terminal overlay height.
		for (const [index, line] of ["", ...(spec.body.length > 0 ? spec.body : [""])].entries()) {
			const ci = index - 1, selected = spec.highlight !== undefined && ci >= spec.highlight.startLine && ci <= spec.highlight.endLine;
			const clipped = truncateToWidth(line, g.content, "…"), fill = g.content - visibleWidth(clipped);
			const content = fill > 0 ? clipped + " ".repeat(fill) : clipped;
			rows.push(edge + paint(pad) + (selected ? theme.bg("selectedBg", content) : paint(content)) + paint(pad) + edge);
		}
		const hintWidth = Math.max(8, g.width - 10 - visibleWidth(noteText));
		const hints = theme.fg("dim", spec.hints.find((c) => visibleWidth(c) <= hintWidth) ?? truncateToWidth(spec.hints.at(-1) ?? "", hintWidth, "…"));
		rows.push(paint(composeBorderRow(theme, g.width, false, hints, noteText ? theme.fg("dim", noteText) : undefined)));
		return rows;
	}

	private renderDetailCard(model: PanelDetailModel, width: number): string[] {
		const rows = this.rows, maxScroll = Math.max(0, model.body.length - rows);
		this.lastDetailMaxScroll = maxScroll;
		this.detailScroll = this.detailPinToBottom ? maxScroll : Math.max(0, Math.min(this.detailScroll, maxScroll));
		const visible = model.body.slice(this.detailScroll, this.detailScroll + rows);
		const note = model.body.length > rows ? `${this.detailScroll + 1}-${Math.min(model.body.length, this.detailScroll + rows)}/${model.body.length}` : undefined;
		return this.renderCard({ width, title: model.title, summary: model.summary, body: visible, hints: model.hints, note });
	}
	private renderListCard(list: PanelListModel, scroll: number, prefix: readonly string[], width: number): string[] {
		const visible = list.lines.slice(scroll, scroll + this.rows), block = list.blocks[list.selection];
		const start = block ? Math.max(0, block.startLine - scroll) : 0, end = block ? Math.min(visible.length - 1, block.endLine - scroll) : -1;
		const highlight = block && start <= end && start < visible.length ? { startLine: start + prefix.length, endLine: end + prefix.length } : undefined;
		return this.renderCard({
			width, title: list.title, summary: list.summary, body: [...prefix, ...visible], highlight,
			hints: list.hints, note: list.count > 0 ? `${list.selection + 1}/${list.count}` : undefined,
		});
	}

	render(width: number): string[] {
		if (width <= 0) return [];
		if (!this.swarmController?.isActive()) {
			if (this.detail && this.detail.kind !== "run") this.closeDetail();
			const entries = collectPanelRuns(this.runtime, this.monitorStore);
			if (this.detail?.kind === "run") return this.renderDetailCard(this.renderRunDetail(entries, this.detail.runId, width), width);
			const list = this.renderNormalList(entries, width);
			this.scroll.normal = ensureBlockVisible(this.scroll.normal, list.blocks[list.selection], list.lines.length, this.rows);
			return this.renderListCard(list, this.scroll.normal, [], width);
		}
		const snapshot = this.swarmController.getSnapshot();
		if (this.detail?.kind === "post") return this.renderDetailCard(this.renderPostDetail(this.detail.seq, width), width);
		if (this.detail?.kind === "member") return this.renderDetailCard(this.renderMemberDetail(snapshot, this.detail.memberName, width), width);
		if (this.detail?.kind === "run") this.closeDetail();
		const tabs = TAB_LABELS.map((l, i) => i === this.swarmTab
			? this.theme.bg("selectedBg", this.theme.fg("accent", this.theme.bold(` ${l} `))) : this.theme.fg("dim", ` ${l} `)).join(" ");
		const list = this.swarmTab === 0 ? this.renderSwarmOverview(snapshot, width)
			: this.swarmTab === 1 ? this.renderSwarmBoard(snapshot, width) : this.renderSwarmMembers(snapshot, width);
		const key = this.swarmTab === 0 ? "overview" : this.swarmTab === 1 ? "board" : "members";
		this.scroll[key] = this.swarmTab === 0 && !(list.count > 0 && this.overviewTouched)
			? clampScroll(this.scroll.overview, list.lines.length, this.rows) : ensureBlockVisible(this.scroll[key], list.blocks[list.selection], list.lines.length, this.rows);
		return this.renderListCard(list, this.scroll[key], [tabs], width);
	}

	private isKey(data: string, kind: "esc" | "confirm" | "back" | "up" | "down" | "pgUp" | "pgDn"): boolean {
		if (kind === "esc") return this.keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape) || data === "\x1b";
		if (kind === "confirm") return this.keys.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter) || matchesKey(data, Key.return) || data === "\r" || data === "\n";
		if (kind === "back") return matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b";
		if (kind === "up") return data === "k" || this.keys.matches(data, "tui.select.up") || matchesKey(data, Key.up);
		if (kind === "down") return data === "j" || this.keys.matches(data, "tui.select.down") || matchesKey(data, Key.down);
		if (kind === "pgUp") return this.keys.matches(data, "tui.select.pageUp") || matchesKey(data, Key.pageUp);
		return this.keys.matches(data, "tui.select.pageDown") || matchesKey(data, Key.pageDown);
	}
	private stepIndex(current: number, data: string, pageStep: number, max: number): number | undefined {
		if (this.isKey(data, "down")) return Math.min(max, current + 1);
		if (this.isKey(data, "up")) return Math.max(0, current - 1);
		if (this.isKey(data, "pgDn")) return Math.min(max, current + pageStep);
		if (this.isKey(data, "pgUp")) return Math.max(0, current - pageStep);
		return data === "g" ? 0 : data === "G" ? max : undefined;
	}
	private openDetail(detail: PanelDetail): void { this.detail = detail; this.detailScroll = 0; this.detailPinToBottom = false; this.lastDetailMaxScroll = 0; }
	private closeDetail(): void { this.detail = undefined; this.detailScroll = 0; this.detailPinToBottom = false; }

	private navigateList<T, K>(
		items: readonly T[], slot: "normal" | "board" | "members", currentKey: K | undefined,
		keyOf: (item: T) => K, setKey: (key: K | undefined) => void, open: (item: T) => PanelDetail, data: string,
	): void {
		if (!items.length) return;
		const synced = syncSelection(items, this.sel[slot], currentKey, keyOf);
		this.sel[slot] = synced.index;
		if (this.isKey(data, "confirm")) {
			const selected = items[synced.index];
			if (selected) { setKey(keyOf(selected)); this.openDetail(open(selected)); }
		} else {
			this.sel[slot] = this.stepIndex(synced.index, data, 8, items.length - 1) ?? synced.index;
			const next = items[this.sel[slot]];
			setKey(next ? keyOf(next) : undefined);
		}
		this.tui.requestRender();
	}

	private handleSwarmListInput(data: string): void {
		const setTab = (next: number): void => {
			this.swarmTab = (((next % TAB_LABELS.length) + TAB_LABELS.length) % TAB_LABELS.length) as 0 | 1 | 2;
			if (this.swarmTab === 0) this.overviewTouched = false;
			this.tui.requestRender();
		};
		if (data === "\t" || matchesKey(data, Key.tab)) return setTab(this.swarmTab + 1);
		if (matchesKey(data, Key.shift("tab"))) return setTab(this.swarmTab - 1);
		if (data === "1" || data === "2" || data === "3") return setTab(Number(data) - 1);
		const snapshot = this.swarmController!.getSnapshot();
		if (this.swarmTab === 0) {
			const members = snapshot.members;
			if (!members.length) {
				this.scroll.overview = this.stepIndex(this.scroll.overview, data, this.rows, Number.MAX_SAFE_INTEGER) ?? this.scroll.overview;
				this.tui.requestRender(); return;
			}
			const synced = syncSelection(members, this.sel.overview, this.selectedMemberName, (m) => m.name);
			this.sel.overview = synced.index;
			if (this.isKey(data, "confirm")) {
				const s = members[synced.index];
				if (s) { this.selectedMemberName = s.name; this.openDetail({ kind: "member", memberName: s.name }); }
				this.tui.requestRender(); return;
			}
			if (this.isKey(data, "up") && this.sel.overview === 0) { this.overviewTouched = false; this.scroll.overview = Math.max(0, this.scroll.overview - 1); }
			else if (data === "g") { this.overviewTouched = false; this.sel.overview = 0; this.scroll.overview = 0; }
			else {
				const next = this.stepIndex(this.sel.overview, data, 8, members.length - 1) ?? this.sel.overview;
				if (next !== this.sel.overview || this.isKey(data, "down") || this.isKey(data, "pgDn") || data === "G") this.overviewTouched = true;
				this.sel.overview = next;
			}
			this.selectedMemberName = members[this.sel.overview]?.name;
			this.tui.requestRender();
		} else if (this.swarmTab === 1) {
			if (data === "c") {
				const names = Object.keys(snapshot.channels);
				if (names.length > 1) {
					const order: Array<string | undefined> = [undefined, ...names];
					this.channelFilter = order[(order.indexOf(this.channelFilter) + 1) % order.length];
					this.sel.board = 0; this.selectedPostSeq = undefined; this.scroll.board = 0;
					this.tui.requestRender();
				}
				return;
			}
			this.navigateList(this.visibleBoardPosts(), "board", this.selectedPostSeq, (p) => p.seq, (k) => { this.selectedPostSeq = k; }, (p) => ({ kind: "post", seq: p.seq }), data);
		} else {
			this.navigateList(snapshot.members, "members", this.selectedMemberName, (m) => m.name, (k) => { this.selectedMemberName = k; }, (m) => ({ kind: "member", memberName: m.name }), data);
		}
	}

	handleInput(data: string): void {
		if (this.detail) {
			if (this.isKey(data, "esc") || this.isKey(data, "back") || data === "q") { this.closeDetail(); this.tui.requestRender(); return; }
			if (data === "G") this.detailPinToBottom = true;
			else {
				const next = this.stepIndex(this.detailPinToBottom ? this.lastDetailMaxScroll : this.detailScroll, data, this.rows, Number.MAX_SAFE_INTEGER);
				if (next !== undefined) { this.detailPinToBottom = false; this.detailScroll = next; }
			}
			this.tui.requestRender(); return;
		}
		if (data === "q" || this.isKey(data, "esc")) { this.done(undefined); return; }
		if (this.swarmController?.isActive()) return this.handleSwarmListInput(data);
		this.navigateList(collectPanelRuns(this.runtime, this.monitorStore), "normal", this.selectedRunId, (e) => e.id, (k) => { this.selectedRunId = k; }, (e) => ({ kind: "run", runId: e.id }), data);
	}

	invalidate(): void { /* render computes directly from live state */ }
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true; this.unsubMonitor(); this.unsubSwarm?.(); this.resultCache.clear(); this.ticker.stop();
	}
}

/** Open the unified interactive subagents / swarm panel in TUI mode, or notify a compact summary otherwise. */
export async function openSubagentsPanel(
	ctx: Pick<ExtensionContext, "mode" | "ui">, runtime: SubagentsPanelRuntime, swarmController?: PanelSwarmController,
): Promise<void> {
	if (ctx.mode !== "tui") {
		if (swarmController?.isActive()) return void ctx.ui.notify(swarmController.formatCompactStatus(), "info");
		const entries = collectPanelRuns(runtime, monitor);
		if (!entries.length) return void ctx.ui.notify("No subagent runs in this session yet.", "info");
		const shown = entries.slice(0, 8).map((e) => `#${e.id} ${e.agent} (${e.stateLabel})`).join(SEP);
		const overflow = entries.length > 8 ? ` · +${entries.length - 8} more` : "";
		return void ctx.ui.notify(`Subagents (${entries.length} ${entries.length === 1 ? "run" : "runs"}): ${shown}${overflow}`, "info");
	}
	await ctx.ui.custom<undefined>(
		(tui, theme, keys, done) => new SubagentsPanelComponent(runtime, swarmController, tui, theme, keys, done),
		{
			overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
			blocked: { kind: "question", message: swarmController?.isActive() ? "Swarm board" : "Subagents panel" },
		},
	);
}
