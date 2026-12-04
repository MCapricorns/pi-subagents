/**
 * Unified keyboard-driven interactive panel for subagent runs and Swarm mode
 * (Alt+S / /subagents / /swarm board).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeybindingsManager,
	type TUI,
} from "@earendil-works/pi-tui";
import { getResultError, getResultOutput } from "../execution/spawn.ts";
import type { IsolationMode } from "../isolation/worktree.ts";
import type { SubagentThread } from "../lifecycle/runtime.ts";
import { statusDisplayState } from "../lifecycle/thread-shared.ts";
import { readAllBoardPostsSince, type BoardPost } from "../swarm/board.ts";
import type { SwarmController, SwarmSnapshot } from "../swarm/controller.ts";
import {
	formatDuration,
	formatElapsed,
	formatTaskSummary,
	formatWorktreeStatus,
	isRunActiveStatus,
	monitor,
	resolveRunLabels,
	statusIcon,
	statusLabel,
	type MonitorStore,
	type RunView,
} from "./monitor.ts";

const VIEWPORT_ROWS = 16;
const LIST_PAGE_STEP = 8;
const EXPANDED_RESULT_MAX_BYTES = 64 * 1024;
/** Newest posts shown in the Board tab and member details; older history stays on disk. */
const BOARD_TAIL_POSTS = 400;
const SEPARATOR = " · ";
const TAB_LABELS = ["1 Overview", "2 Board", "3 Members"] as const;
/** The panel is its own card: a framed dialog on a tinted background, so it never blends into the transcript. */
const CARD_BG = "toolPendingBg" as const;
const HIGHLIGHT_BG = "selectedBg" as const;
const FRAME_COLOR = "borderAccent" as const;
const RULE_COLOR = "borderMuted" as const;
const LIST_HINTS = [
  "↑/↓ j/k move · Enter details · PgUp/PgDn · g/G · Esc/q close",
  "↑/↓ move · Enter details · Esc close",
  "↑↓ · Enter · Esc",
] as const;
const DETAIL_HINTS = [
  "↑/↓ j/k scroll · PgUp/PgDn · g/G · Esc back",
  "↑/↓ scroll · Esc back",
  "↑↓ · Esc back",
] as const;
const SWARM_HINTS = [
  "Tab/1-3 tabs · ↑/↓ j/k move · Enter details · g/G · Esc/q close",
  "Tab/1-3 · ↑/↓ · Enter · Esc close",
  "Tab · ↑↓ · Enter · Esc",
] as const;

interface CardGeometry {
  width: number;
  inset: number;
  content: number;
}

interface PanelListModel {
  title: string;
  summary: string;
  lines: string[];
  blocks: SelectableBlock[];
  selection: number;
  count: number;
  hints: readonly string[];
}

interface PanelDetailModel {
  title: string;
  summary: string;
  body: string[];
  hints: readonly string[];
}

export interface SubagentsPanelRuntime {
	threads: ReadonlyMap<number, SubagentThread>;
	durableRestore?: Promise<void>;
}

type PanelSwarmController = Pick<
	SwarmController,
	"isActive" | "getSwarmDir" | "getSnapshot" | "subscribe" | "formatCompactStatus"
>;

type SwarmMemberView = SwarmSnapshot["members"][number];

type PanelDetail =
	| { kind: "run"; runId: number }
	| { kind: "post"; seq: number }
	| { kind: "member"; memberName: string };

interface PanelRunEntry {
	id: number;
	agent: string;
	task: string;
	label: string;
	/** True when §label§ came from the caller (a Swarm "@member"). */
	explicitLabel?: boolean;
	stateLabel: string;
	iconStatus: RunView["status"];
	priority: number;
	order: number;
	model?: string;
	thinking?: string;
	isolation?: IsolationMode;
	isolationNote?: string;
	integrationStatus?: RunView["integrationStatus"];
	integrationApplied?: boolean;
	integrationError?: string;
	integrationWorktreePath?: string;
	integrationPatchPath?: string;
	cwd?: string;
	executionCwd?: string;
	elapsed: string;
	activity?: string;
	recentActivity: string[];
	errorMessage?: string;
	resultFile?: string;
	inlineOutput?: string;
}

interface SelectableBlock {
	startLine: number;
	endLine: number;
}

/** Read a saved result file safely up to 64 KiB (ANSI-stripped, UTF-8 boundary safe). */
export function readResultPreview(path: string): string {
	try {
		const raw = stripVTControlCharacters(readFileSync(path, "utf8")).trimEnd();
		if (!raw) return "(empty result file)";
		const buf = Buffer.from(raw, "utf8");
		if (buf.length <= EXPANDED_RESULT_MAX_BYTES) return raw;
		let end = EXPANDED_RESULT_MAX_BYTES;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
		return `${buf.subarray(0, end).toString("utf8")}\n… (truncated at 64 KiB; open ${path} for full output)`;
	} catch {
		return `(result file no longer on disk: ${path})`;
	}
}

function sanitizeMultiline(text: string): string {
	return stripVTControlCharacters(text).replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ");
}

/** Board posts carry ISO timestamps; rows and titles only need the time of day. */
function shortPostTime(time: string | undefined): string | undefined {
	if (!time) return undefined;
	const match = /T(\d{2}:\d{2}:\d{2})/u.exec(time);
	return match?.[1] ?? time;
}

function sanitizeInline(text: string): string {
	return stripVTControlCharacters(text).replace(/\s+/gu, " ").trim();
}

function wrapPlainText(text: string, width: number, indent = ""): string[] {
	if (width <= 0) return [];
	const indentWidth = visibleWidth(indent);
	const effectiveIndent = indentWidth < width ? indent : "";
	const contentWidth = Math.max(1, width - visibleWidth(effectiveIndent));
	const out: string[] = [];
	for (const rawLine of sanitizeMultiline(text).split("\n")) {
		if (!rawLine) {
			out.push("");
			continue;
		}
		const wrapped = wrapTextWithAnsi(rawLine, contentWidth);
		for (const part of wrapped) {
			out.push(effectiveIndent + part);
		}
	}
	return out;
}

/** Left text plus an already-styled telemetry block on the right, both fitted to `width`. */
function splitRow(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	const budget = width - rightWidth - 2;
	if (!right || budget < Math.min(24, Math.ceil(width / 2))) {
		return truncateToWidth(left, width, "…");
	}
	const clipped = truncateToWidth(left, budget, "…");
	const pad = Math.max(2, width - visibleWidth(clipped) - rightWidth);
	return clipped + " ".repeat(pad) + right;
}

/** Panel width minus the frame and inner padding, shared by every row builder. */
function cardGeometry(width: number): CardGeometry {
	const total = Math.max(8, width);
	const inner = Math.max(1, total - 2);
	const inset = inner >= 5 ? 1 : 0;
	return { width: total, inset, content: Math.max(1, inner - inset * 2) };
}

function fitToWidth(text: string, width: number): string {
	const clipped = truncateToWidth(text, width, "…");
	const pad = width - visibleWidth(clipped);
	return pad > 0 ? clipped + " ".repeat(pad) : clipped;
}

/** `╭─ title ────── summary ─╮` / `╰─ hints ───── 1/2 ─╯`, always exactly `width` columns. */
function composeBorderRow(
	theme: Theme,
	width: number,
	top: boolean,
	leftLabel?: string,
	rightLabel?: string,
): string {
	const [open, close] = top ? ["╭", "╮"] : ["╰", "╯"];
	const inner = Math.max(0, width - 2);
	const rule = (text: string): string => theme.fg(FRAME_COLOR, text);
	const cost = (left: string, right: string): number =>
		(left ? visibleWidth(left) + 4 : 0) + (right ? visibleWidth(right) + 4 : 0);
	let left = leftLabel ?? "";
	let right = rightLabel ?? "";
	if (right && cost(left, right) > inner) right = "";
	if (left && cost(left, "") > inner) {
		const budget = inner - 4;
		left = budget > 6 ? truncateToWidth(left, budget, "…") : "";
	}
	if (left && cost(left, "") > inner) left = "";
	const leftSeg = left ? rule("─ ") + left + rule(" ") : "";
	const rightSeg = right ? rule(" ") + right + rule(" ─") : "";
	const fill = rule("─".repeat(Math.max(0, inner - visibleWidth(leftSeg) - visibleWidth(rightSeg))));
	return rule(open) + leftSeg + fill + rightSeg + rule(close);
}

/** `Label ─────` section rule used to separate blocks inside a card. */
function sectionHeading(theme: Theme, label: string, width: number, color: "accent" | "error" = "accent"): string {
	const text = label + " ";
	const fill = Math.max(0, width - visibleWidth(text));
	return theme.fg(color, theme.bold(text)) + theme.fg(RULE_COLOR, "─".repeat(fill));
}

function statusColor(status: RunView["status"]): "error" | "warning" | "accent" | "success" | "dim" {
	if (status === "failed") return "error";
	if (status === "interrupting" || status === "queued") return "warning";
	if (status === "running") return "accent";
	if (status === "done") return "success";
	return "dim";
}

/** Map a block selection onto the visible slice, offset by the rows drawn above the scrolled list. */
function sliceVisible(
	lines: readonly string[],
	block: SelectableBlock | undefined,
	scroll: number,
	offset: number,
): { visible: string[]; highlight?: SelectableBlock } {
	const visible = lines.slice(scroll, scroll + VIEWPORT_ROWS);
	if (!block) return { visible };
	const start = Math.max(0, block.startLine - scroll);
	const end = Math.min(visible.length - 1, block.endLine - scroll);
	if (start > end || start >= visible.length) return { visible };
	return { visible, highlight: { startLine: start + offset, endLine: end + offset } };
}

function rightTelemetry(entry: PanelRunEntry, width: number, theme: Theme): string {
	const separator = theme.fg("dim", SEPARATOR);
	const state = theme.fg(statusColor(entry.iconStatus), entry.stateLabel);
	const elapsed = entry.elapsed ? theme.fg("dim", entry.elapsed) : "";
	const tail = [state, elapsed].filter(Boolean).join(separator);
	const plainTail = [entry.stateLabel, entry.elapsed].filter(Boolean).join(SEPARATOR);
	if (width < 52) {
		if (visibleWidth(plainTail) <= Math.floor(width * 0.45)) return tail;
		return elapsed || state;
	}
	const model = entry.model;
	const thinking = entry.thinking ? "think:" + entry.thinking : undefined;
	// Keep at least half the row for the label so a long model name never squeezes the task.
	const maxRight = Math.max(20, Math.floor(width * 0.48));
	for (const group of [[model, thinking], [model], []]) {
		const meta = group.filter((value): value is string => Boolean(value));
		const plain = [...meta, ...(plainTail ? [plainTail] : [])].join(SEPARATOR);
		if (visibleWidth(plain) <= maxRight) {
			return [meta.length ? theme.fg("dim", meta.join(SEPARATOR)) : "", tail].filter(Boolean).join(separator);
		}
	}
	return tail;
}

function resolveRunPresentation(
	thread: SubagentThread | undefined,
	runView: RunView | undefined,
): { stateLabel: string; iconStatus: RunView["status"]; priority: number } {
	if (thread && runView) {
		if (thread.retired) return { stateLabel: "stopped", iconStatus: "parked", priority: 4 };
		if (thread.lifecycleOperation === "stop" || runView.status === "interrupting") {
			return { stateLabel: "stopping", iconStatus: "interrupting", priority: 1 };
		}
		if (isRunActiveStatus(runView.status)) {
			const label = statusLabel(runView);
			return {
				stateLabel: label,
				iconStatus: label === "applying" ? "running" : runView.status,
				priority: runView.status === "running" ? 2 : 3,
			};
		}
		if (runView.status === "failed" || thread.state === "failed") {
			return { stateLabel: "failed", iconStatus: "failed", priority: 0 };
		}
		const label = statusDisplayState(thread);
		if (label === "settling") return { stateLabel: "settling", iconStatus: "running", priority: 2 };
		if (label === "completed") return { stateLabel: "completed", iconStatus: "done", priority: 4 };
		return { stateLabel: label, iconStatus: "parked", priority: 4 };
	}
	if (thread) {
		const label = statusDisplayState(thread);
		if (label === "failed") return { stateLabel: label, iconStatus: "failed", priority: 0 };
		if (label === "stopping") return { stateLabel: label, iconStatus: "interrupting", priority: 1 };
		if (label === "running" || label === "settling") return { stateLabel: label, iconStatus: "running", priority: 2 };
		if (label === "queued") return { stateLabel: label, iconStatus: "queued", priority: 3 };
		if (label === "completed") return { stateLabel: label, iconStatus: "done", priority: 4 };
		return { stateLabel: label, iconStatus: "parked", priority: 4 };
	}
	const view = runView!;
	const label = statusLabel(view);
	const iconStatus = label === "applying" ? "running" : view.status;
	if (view.status === "failed") return { stateLabel: label, iconStatus, priority: 0 };
	if (view.status === "interrupting") return { stateLabel: label, iconStatus, priority: 1 };
	if (view.status === "running") return { stateLabel: label, iconStatus, priority: 2 };
	if (view.status === "queued") return { stateLabel: label, iconStatus, priority: 3 };
	return { stateLabel: label === "done" ? "completed" : label, iconStatus, priority: 4 };
}

function collectPanelRuns(
	runtime: SubagentsPanelRuntime,
	monitorStore: MonitorStore,
	now = Date.now(),
): PanelRunEntry[] {
	const monitorRuns = monitorStore.getRuns();
	const runById = new Map<number, { run: RunView; order: number }>();
	for (const [index, run] of monitorRuns.entries()) {
		runById.set(run.id, { run, order: index });
	}
	const ids = new Set<number>([...runById.keys(), ...runtime.threads.keys()]);
	const entries: PanelRunEntry[] = [];
	let fallbackOrder = monitorRuns.length;

	for (const id of ids) {
		const thread = runtime.threads.get(id);
		const runPair = runById.get(id);
		const runView = runPair?.run;
		const order = runPair ? runPair.order : fallbackOrder++;
		const task = thread?.task ?? runView?.task ?? "";
		const agent = thread?.agentName ?? runView?.agent ?? "subagent";
		const { stateLabel, iconStatus, priority } = resolveRunPresentation(thread, runView);
		const lastResult = thread?.lastResult;
		const errorMessage = lastResult
			? (getResultError(lastResult)
				|| (lastResult.stopReason === "aborted"
					? (lastResult.errorMessage?.trim() || "Subagent was aborted.")
					: undefined))
			: (iconStatus === "failed" ? runView?.activity : undefined);
		const inlineOutput = lastResult ? getResultOutput(lastResult) : undefined;
		const elapsed = runView
			? formatElapsed(runView, now)
			: (thread && thread.elapsedMs > 0 ? formatDuration(thread.elapsedMs) : "");
		const activity = runView?.activity ?? (thread?.waitingFor ? "waiting for " + thread.waitingFor : undefined);

		entries.push({
			id,
			agent,
			task,
			label: runView?.label ?? "",
			...(runView?.explicitLabel ? { explicitLabel: true } : {}),
			stateLabel,
			iconStatus,
			priority,
			order,
			model: runView?.model ?? lastResult?.model,
			thinking: runView?.thinking ?? lastResult?.thinking ?? thread?.thinkingLevel,
			isolation: runView?.isolation ?? thread?.isolation ?? lastResult?.isolation,
			isolationNote: lastResult?.isolationNote,
			integrationStatus: runView?.integrationStatus ?? lastResult?.integrationStatus,
			integrationApplied: lastResult?.integrationApplied,
			integrationError: lastResult?.integrationError,
			integrationWorktreePath: lastResult?.integrationWorktreePath,
			integrationPatchPath: lastResult?.integrationPatchPath,
			cwd: thread?.cwd ?? runView?.cwd,
			executionCwd: thread?.executionCwd,
			elapsed,
			activity,
			recentActivity: runView?.recentActivity ? [...runView.recentActivity] : [],
			errorMessage,
			resultFile: lastResult?.resultFile,
			inlineOutput,
		});
	}

	// Runs listed together must not share a title: colliding labels are re-cut
	// from what differs between the briefs (a unique path or symbol, else the
	// text after the longest common prefix). Explicit "@member" labels stay.
	const labels = resolveRunLabels(entries.map((entry) => ({
		task: entry.task,
		...(entry.explicitLabel ? { explicitLabel: entry.label } : {}),
		...(entry.cwd ? { cwd: entry.cwd } : {}),
	})));
	entries.forEach((entry, index) => { entry.label = labels[index] ?? ""; });

	entries.sort((a, b) => {

		if (a.priority !== b.priority) return a.priority - b.priority;
		if (a.priority < 4) return a.order - b.order;
		return b.id - a.id;
	});
	return entries;
}

function countSwarmMemberStates(snapshot: SwarmSnapshot): { working: number; waiting: number; failed: number; retired: number } {
	let working = 0;
	let waiting = 0;
	let failed = 0;
	let retired = 0;
	for (const member of snapshot.members) {
		if (member.state === "working" || member.state === "queued") working++;
		else if (member.state === "waiting") waiting++;
		else if (member.state === "failed") failed++;
		else if (member.state === "retired") retired++;
	}
	return { working, waiting, failed, retired };
}

function memberStateColor(state: SwarmMemberView["state"]): "accent" | "error" | "success" | "dim" {
	if (state === "working" || state === "queued") return "accent";
	if (state === "failed") return "error";
	if (state === "waiting") return "success";
	return "dim";
}

function clampScroll(scroll: number, totalLines: number): number {
	return Math.max(0, Math.min(scroll, Math.max(0, totalLines - VIEWPORT_ROWS)));
}

function ensureBlockVisible(scroll: number, block: SelectableBlock | undefined, totalLines: number): number {
	let next = scroll;
	if (block) {
		if (block.startLine < next) next = block.startLine;
		else if (block.endLine >= next + VIEWPORT_ROWS) next = block.endLine - VIEWPORT_ROWS + 1;
	}
	return clampScroll(next, totalLines);
}

/** Longest key-hint line that fits the border label budget, dimmed and clipped. */
function formatAdaptiveFooter(theme: Theme, width: number, candidates: readonly string[]): string {
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= width) return theme.fg("dim", candidate);
	}
	return theme.fg("dim", truncateToWidth(candidates.at(-1) ?? "", width, "…"));
}

export class SubagentsPanelComponent implements Component {
	private normalSelection = 0;
	private selectedRunId: number | undefined;
	private normalListScroll = 0;

	private swarmTab: 0 | 1 | 2 = 0;
	private overviewSelection = 0;
	private overviewScroll = 0;
	private overviewTouched = false;
	private boardSelection = 0;
	private selectedPostSeq: number | undefined;
	private boardScroll = 0;
	private membersSelection = 0;
	private selectedMemberName: string | undefined;
	private membersScroll = 0;

	private detail: PanelDetail | undefined;
	private detailScroll = 0;
	private detailPinToBottom = false;
	private lastDetailMaxScroll = 0;

	private posts: BoardPost[] = [];
	private loadVersion = 0;
	private disposed = false;
	private timer: ReturnType<typeof setInterval> | undefined;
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
		runtime: SubagentsPanelRuntime,
		swarmController: PanelSwarmController | undefined,
		tui: TUI,
		theme: Theme,
		keys: KeybindingsManager,
		done: (value: undefined) => void,
		monitorStore: MonitorStore = monitor,
	) {
		this.runtime = runtime;
		this.swarmController = swarmController;
		this.monitorStore = monitorStore;
		this.tui = tui;
		this.theme = theme;
		this.keys = keys;
		this.done = done;

		const syncTimer = (): void => {
			if (this.disposed) return;
			const ticking = this.monitorStore.getRuns().some((run) => isRunActiveStatus(run.status) && run.status !== "queued"
				&& (run.activeSince !== undefined || (run.startedAt !== undefined && run.endedAt === undefined)));
			if (ticking) {
				if (this.timer) return;
				this.timer = setInterval(() => {
					if (!this.disposed) this.tui.requestRender();
				}, 1_000);
				this.timer.unref?.();
			} else if (this.timer) {
				clearInterval(this.timer);
				this.timer = undefined;
			}
		};
		this.unsubMonitor = this.monitorStore.subscribe(() => {
			if (this.disposed) return;
			syncTimer();
			this.tui.requestRender();
		});
		this.unsubSwarm = this.swarmController?.subscribe(() => {
			if (this.disposed) return;
			void this.refreshPosts();
			this.tui.requestRender();
		});
		if (this.swarmController?.isActive()) {
			void this.refreshPosts();
		}
		syncTimer();
	}

	async refreshPosts(): Promise<void> {
		const dir = this.swarmController?.getSwarmDir();
		const version = ++this.loadVersion;
		if (!dir) {
			if (!this.disposed && version === this.loadVersion) this.posts = [];
			return;
		}
		try {
			// Read the newest tail so long boards keep showing the latest posts.
			const { posts } = await readAllBoardPostsSince(dir, 0);
			if (this.disposed || version !== this.loadVersion) return;
			this.posts = posts.slice(-BOARD_TAIL_POSTS);
			this.tui.requestRender();
		} catch {
			/* board may have been cleaned up on end */
		}
	}

	private readCachedResult(path: string): string {
		try {
			const st = statSync(path);
			const cached = this.resultCache.get(path);
			if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.text;
			const text = readResultPreview(path);
			this.resultCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, text });
			return text;
		} catch {
			this.resultCache.delete(path);
			return readResultPreview(path);
		}
	}

	private renderRunOutputLines(entry: PanelRunEntry, width: number): string[] {
		const theme = this.theme;
		const heading = sectionHeading(theme, "Result", width);
		if (entry.resultFile) {
			if (existsSync(entry.resultFile)) {
				return [heading, ...wrapPlainText(this.readCachedResult(entry.resultFile), width, "  ")];
			}
			if (entry.inlineOutput && entry.inlineOutput !== "(no output)") {
				return [
					heading,
					theme.fg("dim", "  (result file no longer on disk; showing inline output)"),
					...wrapPlainText(entry.inlineOutput, width, "  "),
				];
			}
			return [
				heading,
				...wrapPlainText(`(result file no longer on disk: ${entry.resultFile})`, width, "  ")
					.map((line) => theme.fg("dim", line)),
			];
		}
		if (entry.inlineOutput && entry.inlineOutput !== "(no output)") {
			return [heading, ...wrapPlainText(entry.inlineOutput, width, "  ")];
		}
		return [];
	}

	private renderNormalList(entries: readonly PanelRunEntry[], panelWidth: number): PanelListModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const counts = new Map<string, number>();
		for (const entry of entries) counts.set(entry.stateLabel, (counts.get(entry.stateLabel) ?? 0) + 1);
		const summaryParts = ["failed", "stopping", "running", "applying", "settling", "starting", "queued", "interrupted", "completed", "stopped"]
			.filter((state) => counts.has(state))
			.map((state) => counts.get(state) + " " + state);
		const summary = entries.length === 0
			? "0 runs"
			: summaryParts.join(SEPARATOR) + (summaryParts.length > 1 ? SEPARATOR + entries.length + " total" : "");
		const title = theme.fg("accent", theme.bold("Subagents"));

		if (entries.length === 0) {
			this.normalSelection = 0;
			this.selectedRunId = undefined;
			this.normalListScroll = 0;
			return {
				title,
				summary,
				lines: [
					theme.fg("dim", "No subagent runs in this session yet."),
					theme.fg("dim", "Ask the agent to delegate, then reopen this panel."),
				],
				blocks: [],
				selection: 0,
				count: 0,
				hints: ["Esc/q close"],
			};
		}

		if (this.selectedRunId !== undefined) {
			const idx = entries.findIndex((entry) => entry.id === this.selectedRunId);
			if (idx !== -1) this.normalSelection = idx;
		}
		this.normalSelection = Math.max(0, Math.min(this.normalSelection, entries.length - 1));
		this.selectedRunId = entries[this.normalSelection]!.id;

		const lines: string[] = [];
		const blocks: SelectableBlock[] = [];
		for (const [index, entry] of entries.entries()) {
			const selected = index === this.normalSelection;
			const startLine = lines.length;
			const marker = selected ? theme.fg("accent", theme.bold("▸ ")) : "  ";
			const idText = theme.fg("dim", "#" + entry.id);

			// A Swarm member run shows its mode, not the child role it happens to use.
			const agentName = entry.explicitLabel ? "swarm" : entry.agent;
			const agentText = selected ? theme.fg("accent", theme.bold(agentName)) : agentName;

			const label = entry.label || formatTaskSummary(entry.task, Math.max(1, width - 22));
			const left = marker + statusIcon(entry.iconStatus, theme) + " " + idText + " " + agentText + SEPARATOR + label;
			lines.push(splitRow(left, rightTelemetry(entry, width, theme), width));

			const detailBadge = entry.isolation === "worktree" && entry.integrationStatus === "retained"
				? "apply failed"
				: undefined;
			const detailText = entry.errorMessage && entry.iconStatus === "failed"
				? "✗ " + formatTaskSummary(entry.errorMessage, Math.max(1, width - 8), false)
				: entry.activity
					? "↳ " + formatTaskSummary(entry.activity, Math.max(1, width - 8), false)
					: detailBadge;
			if (detailText) {
				const extra = detailBadge && detailText !== detailBadge ? SEPARATOR + detailBadge : "";
				const color = entry.iconStatus === "failed" && detailText.startsWith("✗") ? "error" : "dim";
				lines.push(theme.fg(color, "  " + detailText + extra));
			}
			blocks.push({ startLine, endLine: lines.length - 1 });
		}

		return {
			title,
			summary,
			lines,
			blocks,
			selection: this.normalSelection,
			count: entries.length,
			hints: LIST_HINTS,
		};
	}

	private renderRunDetail(entries: readonly PanelRunEntry[], runId: number, panelWidth: number): PanelDetailModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const entry = entries.find((item) => item.id === runId);
		if (!entry) {
			return {
				title: theme.fg("accent", theme.bold("#" + runId)) + theme.fg("dim", SEPARATOR + "unavailable"),
				summary: "",
				body: ["", theme.fg("dim", "This run is no longer present in the current session.")],
				hints: DETAIL_HINTS,
			};
		}

		const title = statusIcon(entry.iconStatus, theme) + " "
			+ theme.fg("accent", theme.bold("#" + entry.id + " " + entry.agent))
			+ (entry.label ? theme.fg("dim", SEPARATOR + entry.label) : "");
		const summary = [entry.stateLabel, entry.elapsed].filter(Boolean).join(SEPARATOR);

		const body: string[] = [];
		const pushSection = (label: string, color: "accent" | "error" = "accent"): void => {
			if (body.length > 0) body.push("");
			body.push(sectionHeading(theme, label, width, color));
		};
		const pushMeta = (label: string, value: string, color?: "error" | "warning" | "dim"): void => {
			const prefix = theme.bold(label + ": ");
			const wrapped = wrapPlainText(value, Math.max(1, width - 2));
			for (const [idx, line] of wrapped.entries()) {
				const text = idx === 0 ? prefix + (color ? theme.fg(color, line) : line) : "  " + (color ? theme.fg(color, line) : line);
				body.push("  " + text);
			}
		};

		const modelSummary = [
			entry.model ?? "default",
			entry.thinking ? "think:" + entry.thinking : undefined,
		].filter(Boolean).join(SEPARATOR);
		pushMeta("Model", modelSummary);

		const integrationNote = entry.integrationStatus
			? formatWorktreeStatus(entry.integrationStatus, entry.integrationApplied)
			: undefined;
		const isoParts = [
			entry.isolation ?? "shared",
			integrationNote,
			entry.isolationNote,
		].filter(Boolean).join(SEPARATOR);
		pushMeta("Isolation", isoParts);

		if (entry.cwd) pushMeta("Directory", entry.cwd);
		if (entry.executionCwd && entry.executionCwd !== entry.cwd) {
			pushMeta("Worktree cwd", entry.executionCwd);
		}
		if (entry.integrationError) pushMeta("Integration error", entry.integrationError, "error");
		if (entry.integrationWorktreePath) pushMeta("Recovery worktree", entry.integrationWorktreePath, "warning");
		if (entry.integrationPatchPath) pushMeta("Recovery patch", entry.integrationPatchPath, "warning");
		if (entry.resultFile) pushMeta("Result file", entry.resultFile, "dim");

		pushSection("Task");
		body.push(...wrapPlainText(entry.task || "(no task brief)", width, "  "));

		const trail = [...entry.recentActivity];
		if (entry.activity && trail.at(-1) !== entry.activity) trail.push(entry.activity);
		if (trail.length > 0) {
			pushSection("Activity");
			for (const item of trail) {
				const wrapped = wrapPlainText(item, Math.max(1, width - 4));
				for (const [idx, part] of wrapped.entries()) {
					body.push(theme.fg("dim", (idx === 0 ? "  ↳ " : "    ") + part));
				}
			}
		}

		if (entry.errorMessage) {
			pushSection("Error", "error");
			for (const line of wrapPlainText(entry.errorMessage, width, "  ")) {
				body.push(theme.fg("error", line));
			}
		}

		const outputLines = this.renderRunOutputLines(entry, width);
		if (outputLines.length > 0) {
			if (body.length > 0) body.push("");
			body.push(...outputLines);
		}

		return { title, summary, body, hints: DETAIL_HINTS };
	}

	/** Title and counters shared by all three swarm tabs, so the header never jumps when switching. */
	private swarmHeader(snapshot: SwarmSnapshot): { title: string; summary: string } {
		const theme = this.theme;
		const { working, waiting, failed } = countSwarmMemberStates(snapshot);
		const summary = [
			working + " working",
			waiting + " waiting",
			failed > 0 ? failed + " failed" : undefined,
			"#" + snapshot.head + " posts",
		].filter(Boolean).join(SEPARATOR);
		const title = theme.fg("accent", theme.bold("Swarm · " + (snapshot.title || "Swarm")))
			+ (snapshot.done ? theme.fg("success", theme.bold(" · done")) : "");
		return { title, summary };
	}

	private renderSwarmOverview(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const header = this.swarmHeader(snapshot);
		const lines: string[] = [];
		if (snapshot.goal) {
			lines.push(sectionHeading(theme, "Goal", width));
			lines.push(...wrapPlainText(snapshot.goal, width, "  "));
			lines.push("");
		}

		if (snapshot.plan && snapshot.plan.threads.length > 0) {
			lines.push(sectionHeading(theme, "Threads", width));
			for (const thread of snapshot.plan.threads) {
				const roster = thread.members.length ? "  " + thread.members.map((m) => "@" + m).join(" ") : "";
				lines.push("  " + theme.fg("accent", theme.bold(thread.id)) + " " + sanitizeInline(thread.title) + theme.fg("dim", roster));
				if (thread.goal) {
					for (const part of wrapPlainText(thread.goal, width, "    ")) {
						lines.push(theme.fg("dim", part));
					}
				}
			}
			lines.push("");
		}

		lines.push(sectionHeading(theme, "Channels", width));
		for (const [name, meta] of Object.entries(snapshot.channels)) {
			const subs = snapshot.members
				.filter((m) => m.state !== "retired" && m.channels.includes(name))
				.map((m) => "@" + m.name);
			const flags = [meta.archived ? "archived" : undefined, meta.topic ? sanitizeInline(meta.topic) : undefined]
				.filter(Boolean).join(SEPARATOR);
			lines.push(
				"  " + theme.fg("accent", "#" + name)
				+ (flags ? theme.fg("dim", " (" + flags + ")") : "")
				+ theme.fg("dim", "  " + (subs.length ? subs.join(" ") : "coordinator only")),
			);
		}
		lines.push("");

		lines.push(sectionHeading(theme, "Roster", width));
		const blocks: SelectableBlock[] = [];
		const members = snapshot.members;
		if (members.length === 0) {
			lines.push(theme.fg("dim", "  No swarm members added yet."));
			this.overviewSelection = 0;
			return { ...header, lines, blocks, selection: 0, count: 0, hints: SWARM_HINTS };
		}

		if (this.selectedMemberName) {
			const idx = members.findIndex((m) => m.name === this.selectedMemberName);
			if (idx !== -1) this.overviewSelection = idx;
		}
		this.overviewSelection = Math.max(0, Math.min(this.overviewSelection, members.length - 1));
		this.selectedMemberName = members[this.overviewSelection]!.name;

		for (const [index, member] of members.entries()) {
			const selected = index === this.overviewSelection;
			const startLine = lines.length;
			const color = memberStateColor(member.state);
			const marker = selected ? theme.fg("accent", theme.bold("▸ ")) : "  ";
			const nameText = selected ? theme.fg("accent", theme.bold("@" + member.name)) : "@" + member.name;
			const detail = [
				member.role,
				member.model,
				member.activity ? sanitizeInline(member.activity) : undefined,
			].filter(Boolean).join(SEPARATOR);
			lines.push(
				marker + theme.fg(color, "●") + " " + nameText
				+ " " + theme.fg(color, member.state)
				+ (detail ? theme.fg("dim", SEPARATOR) + theme.fg("dim", detail) : ""),
			);
			blocks.push({ startLine, endLine: lines.length - 1 });
		}

		return { ...header, lines, blocks, selection: this.overviewSelection, count: members.length, hints: SWARM_HINTS };
	}

	private renderSwarmBoard(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const header = this.swarmHeader(snapshot);
		const posts = this.posts;
		if (posts.length === 0) {
			this.boardSelection = 0;
			this.selectedPostSeq = undefined;
			return {
				...header,
				lines: [theme.fg("dim", "No board posts yet.")],
				blocks: [],
				selection: 0,
				count: 0,
				hints: SWARM_HINTS,
			};
		}

		if (this.selectedPostSeq !== undefined) {
			const idx = posts.findIndex((p) => p.seq === this.selectedPostSeq);
			if (idx !== -1) this.boardSelection = idx;
		}
		this.boardSelection = Math.max(0, Math.min(this.boardSelection, posts.length - 1));
		this.selectedPostSeq = posts[this.boardSelection]!.seq;

		const lines: string[] = [];
		const blocks: SelectableBlock[] = [];
		for (const [index, post] of posts.entries()) {
			const selected = index === this.boardSelection;
			const startLine = lines.length;
			const marker = selected ? theme.fg("accent", theme.bold("▸ ")) : "  ";
			const metaPrefix = "#" + post.seq + " #" + post.channel + " @" + post.from;
			const timeText = shortPostTime(post.time) ?? "";
			// Leave room for the marker, the meta block, the gap, and the time column so the
			// preview is clipped once instead of being truncated again by splitRow().
			const previewBudget = Math.max(8, width - visibleWidth(metaPrefix) - 6 - visibleWidth(timeText));
			const preview = formatTaskSummary(post.text, previewBudget, false);
			const styledMeta = theme.fg("dim", "#" + post.seq) + " "
				+ theme.fg("accent", "#" + post.channel) + " "
				+ (selected ? theme.fg("accent", theme.bold("@" + post.from)) : theme.bold("@" + post.from));
			const right = theme.fg("dim", shortPostTime(post.time) ?? "");
			lines.push(splitRow(marker + styledMeta + "  " + preview, right, width));
			blocks.push({ startLine, endLine: lines.length - 1 });
		}
		return { ...header, lines, blocks, selection: this.boardSelection, count: posts.length, hints: SWARM_HINTS };
	}

	private renderSwarmMembers(snapshot: SwarmSnapshot, panelWidth: number): PanelListModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const header = this.swarmHeader(snapshot);
		const members = snapshot.members;
		if (members.length === 0) {
			this.membersSelection = 0;
			this.selectedMemberName = undefined;
			return {
				...header,
				lines: [theme.fg("dim", "No swarm members yet.")],
				blocks: [],
				selection: 0,
				count: 0,
				hints: SWARM_HINTS,
			};
		}

		if (this.selectedMemberName) {
			const idx = members.findIndex((m) => m.name === this.selectedMemberName);
			if (idx !== -1) this.membersSelection = idx;
		}
		this.membersSelection = Math.max(0, Math.min(this.membersSelection, members.length - 1));
		this.selectedMemberName = members[this.membersSelection]!.name;

		const lines: string[] = [];
		const blocks: SelectableBlock[] = [];
		for (const [index, member] of members.entries()) {
			const selected = index === this.membersSelection;
			const startLine = lines.length;
			const color = memberStateColor(member.state);
			const marker = selected ? theme.fg("accent", theme.bold("▸ ")) : "  ";
			const nameText = selected
				? theme.fg("accent", theme.bold("@" + member.name))
				: theme.fg(color, "@" + member.name);
			const meta = [
				member.role,
				member.model ?? "default",
				member.thinking ? "think:" + member.thinking : undefined,
			].filter(Boolean).join(SEPARATOR);
			const right = member.unread > 0
				? theme.fg("warning", "✉ " + member.unread)
				: theme.fg("dim", member.isolation);
			lines.push(splitRow(
				marker + theme.fg(color, "●") + " " + nameText + " " + theme.fg(color, member.state) + theme.fg("dim", SEPARATOR) + theme.fg("dim", meta),
				right,
				width,
			));
			if (member.lastError) {
				lines.push(theme.fg("error", "  ✗ " + formatTaskSummary(member.lastError, Math.max(8, width - 6), false)));
			} else if (member.activity) {
				lines.push(theme.fg("dim", "  ↳ " + formatTaskSummary(member.activity, Math.max(8, width - 6), false)));
			}
			blocks.push({ startLine, endLine: lines.length - 1 });
		}
		return { ...header, lines, blocks, selection: this.membersSelection, count: members.length, hints: SWARM_HINTS };
	}

	private renderPostDetail(seq: number, panelWidth: number): PanelDetailModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const post = this.posts.find((item) => item.seq === seq);
		if (!post) {
			return {
				title: theme.fg("accent", theme.bold("Post #" + seq)) + theme.fg("dim", SEPARATOR + "unavailable"),
				summary: "",
				body: [theme.fg("dim", "Board post #" + seq + " is no longer loaded.")],
				hints: DETAIL_HINTS,
			};
		}

		const title = theme.fg("accent", theme.bold("Post #" + post.seq))
			+ theme.fg("dim", " · #" + post.channel + " · @" + post.from);

		const mentionTokens = [
			...post.mentions.map((m) => "@" + m),
			...post.channelMentions.map((ch) => "@#" + ch),
			...(post.all ? ["@all"] : []),
		];

		const body: string[] = [
			"  " + theme.bold("Channel: ") + theme.fg("accent", "#" + post.channel)
				+ theme.fg("dim", SEPARATOR) + theme.bold("From: ") + "@" + post.from,
			...(post.time ? ["  " + theme.bold("Time: ") + theme.fg("dim", post.time)] : []),
			"  " + theme.bold("Mentions: ")
				+ (mentionTokens.length > 0 ? theme.fg("accent", mentionTokens.join(", ")) : theme.fg("dim", "(none)")),
			"",
			sectionHeading(theme, "Message", width),
			...wrapPlainText(post.text, width, "  "),
		];
		return { title, summary: shortPostTime(post.time) ?? "", body, hints: DETAIL_HINTS };
	}

	private renderMemberDetail(snapshot: SwarmSnapshot, memberName: string, panelWidth: number): PanelDetailModel {
		const theme = this.theme;
		const width = cardGeometry(panelWidth).content;
		const member = snapshot.members.find((m) => m.name === memberName);
		if (!member) {
			return {
				title: theme.fg("accent", theme.bold("Member @" + memberName)) + theme.fg("dim", SEPARATOR + "unavailable"),
				summary: "",
				body: [theme.fg("dim", "Member @" + memberName + " is no longer in this swarm.")],
				hints: DETAIL_HINTS,
			};
		}

		const color = memberStateColor(member.state);
		const title = theme.fg(color, "●") + " " + theme.fg("accent", theme.bold("Member @" + member.name));
		const summary = member.role + SEPARATOR + member.state;

		const body: string[] = [];
		const pushSection = (label: string, sectionColor: "accent" | "error" = "accent"): void => {
			if (body.length > 0) body.push("");
			body.push(sectionHeading(theme, label, width, sectionColor));
		};
		const channels = member.channels.length ? member.channels.map((c) => "#" + c).join(" ") : "#main";
		const model = [member.model ?? "default", member.thinking ? "think:" + member.thinking : undefined]
			.filter(Boolean).join(SEPARATOR);

		body.push("  " + theme.bold("Role: ") + member.role + theme.fg("dim", SEPARATOR) + theme.bold("Isolation: ") + member.isolation);
		body.push("  " + theme.bold("Model: ") + model);
		body.push("  " + theme.bold("Channels: ") + channels);
		body.push("  " + theme.bold("Cursors: ") + theme.fg("dim", `read:#${member.lastReadSeq} · post:#${member.lastPostSeq} · unread:${member.unread}`));
		if (member.cwd) {
			body.push(...wrapPlainText("Directory: " + member.cwd, width, "  "));
		}

		const linkedThread = member.runId !== undefined ? this.runtime.threads.get(member.runId) : undefined;
		const linkedRunView = member.runId !== undefined ? this.monitorStore.findRun(member.runId) : undefined;
		const linkedEntry = member.runId !== undefined
			? collectPanelRuns(this.runtime, this.monitorStore).find((item) => item.id === member.runId)
			: undefined;

		if (member.runId !== undefined) {
			const runStatus = linkedEntry ? [linkedEntry.stateLabel, linkedEntry.elapsed].filter(Boolean).join(SEPARATOR) : member.state;
			body.push("  " + theme.bold("Latest run: ") + "#" + member.runId + (runStatus ? theme.fg("dim", SEPARATOR + runStatus) : ""));
		}

		if (member.lastError) {
			pushSection("Error", "error");
			for (const line of wrapPlainText(member.lastError, width, "  ")) {
				body.push(theme.fg("error", line));
			}
		}

		const briefText = member.brief || linkedThread?.task;
		if (briefText) {
			pushSection("Brief");
			body.push(...wrapPlainText(briefText, width, "  "));
		}

		if (linkedThread || linkedRunView || member.activity) {
			const trail = linkedRunView?.recentActivity ? [...linkedRunView.recentActivity] : [];
			const liveActivity = linkedRunView?.activity ?? member.activity;
			if (liveActivity && trail.at(-1) !== liveActivity) trail.push(liveActivity);

			if (linkedThread?.executionCwd && linkedThread.executionCwd !== linkedThread.cwd) {
				body.push("");
				body.push(...wrapPlainText("Worktree cwd: " + linkedThread.executionCwd, width, "  ").map((l) => theme.fg("dim", l)));
			}
			if (linkedEntry?.integrationWorktreePath) {
				body.push(...wrapPlainText("Recovery worktree: " + linkedEntry.integrationWorktreePath, width, "  ").map((l) => theme.fg("warning", l)));
			}
			if (linkedEntry?.integrationPatchPath) {
				body.push(...wrapPlainText("Recovery patch: " + linkedEntry.integrationPatchPath, width, "  ").map((l) => theme.fg("warning", l)));
			}
			if (trail.length > 0) {
				pushSection("Activity");
				for (const item of trail) {
					const wrapped = wrapPlainText(item, Math.max(1, width - 4));
					for (const [idx, part] of wrapped.entries()) {
						body.push(theme.fg("dim", (idx === 0 ? "  ↳ " : "    ") + part));
					}
				}
			}
			if (linkedEntry) {
				const outLines = this.renderRunOutputLines(linkedEntry, width);
				if (outLines.length > 0) {
					body.push("");
					body.push(...outLines);
				}
			}
		}

		const authored = this.posts.filter((p) => p.from === member.name).slice(-10);
		pushSection("Recent Board Posts");
		if (authored.length === 0) {
			body.push(theme.fg("dim", "  (no posts authored yet)"));
		} else {
			for (const post of authored) {
				body.push(
					"  " + theme.fg("dim", "#" + post.seq) + " "
					+ theme.fg("accent", "#" + post.channel)
					+ (post.time ? theme.fg("dim", " (" + post.time + ")") : ""),
				);
				body.push(...wrapPlainText(post.text, width, "    "));
			}
		}

		return { title, summary, body, hints: DETAIL_HINTS };
	}

	private cardPaint(text: string): string {
		return this.theme.bg(CARD_BG, text);
	}

	/** One interior row: `│ content │`, with the selection bar behind the content. */
	private composeCardRow(line: string, geometry: CardGeometry, selected: boolean): string {
		const theme = this.theme;
		const pad = " ".repeat(geometry.inset);
		const edge = this.cardPaint(theme.fg(FRAME_COLOR, "│"));
		const content = fitToWidth(line, geometry.content);
		const painted = selected ? theme.bg(HIGHLIGHT_BG, content) : this.cardPaint(content);
		return edge + this.cardPaint(pad) + painted + this.cardPaint(pad) + edge;
	}

	/** Compose the whole dialog: titled top border, tinted interior rows, hinted bottom border. */
	private renderCard(spec: {
		width: number;
		title?: string;
		summary?: string;
		body: readonly string[];
		highlight?: SelectableBlock;
		hints: readonly string[];
		note?: string;
	}): string[] {
		const theme = this.theme;
		const geometry = cardGeometry(spec.width);
		const noteText = spec.note ?? "";
		const rows: string[] = [
			this.cardPaint(composeBorderRow(theme, geometry.width, true, spec.title, spec.summary)),
		];
		// One blank row of air under the title border keeps the card readable without
		// pushing the visible row count past a short terminal's overlay height.
		const body = ["", ...(spec.body.length > 0 ? spec.body : [""])];
		for (const [index, line] of body.entries()) {
			const contentIndex = index - 1;
			const selected = spec.highlight !== undefined
				&& contentIndex >= spec.highlight.startLine
				&& contentIndex <= spec.highlight.endLine;
			rows.push(this.composeCardRow(line, geometry, selected));
		}
		// Border chrome costs 10 columns with both labels (`╰─ ` + ` ─╯`), so hints
		// and the position counter always fit together.
		const hints = formatAdaptiveFooter(
			theme,
			Math.max(8, geometry.width - 10 - visibleWidth(noteText)),
			spec.hints,
		);
		rows.push(this.cardPaint(composeBorderRow(
			theme,
			geometry.width,
			false,
			hints,
			noteText ? theme.fg("dim", noteText) : undefined,
		)));
		return rows;
	}

	private renderDetailCard(model: PanelDetailModel, width: number): string[] {
		const maxScroll = Math.max(0, model.body.length - VIEWPORT_ROWS);
		this.lastDetailMaxScroll = maxScroll;
		if (this.detailPinToBottom) this.detailScroll = maxScroll;
		else this.detailScroll = Math.max(0, Math.min(this.detailScroll, maxScroll));
		const visible = model.body.slice(this.detailScroll, this.detailScroll + VIEWPORT_ROWS);
		const note = model.body.length > VIEWPORT_ROWS
			? (this.detailScroll + 1) + "-" + Math.min(model.body.length, this.detailScroll + VIEWPORT_ROWS) + "/" + model.body.length
			: undefined;
		return this.renderCard({
			width,
			title: model.title,
			summary: model.summary,
			body: visible,
			hints: model.hints,
			note,
		});
	}

	private renderSwarmTabs(): string {
		const theme = this.theme;
		return TAB_LABELS.map((label, index) => index === this.swarmTab
			? theme.bg(HIGHLIGHT_BG, theme.fg("accent", theme.bold(" " + label + " ")))
			: theme.fg("dim", " " + label + " ")).join(" ");
	}

	render(width: number): string[] {
		if (width <= 0) return [];
		const swarmActive = Boolean(this.swarmController?.isActive());

		if (!swarmActive) {
			if (this.detail && this.detail.kind !== "run") {
				this.detail = undefined;
				this.detailScroll = 0;
				this.detailPinToBottom = false;
			}
			const entries = collectPanelRuns(this.runtime, this.monitorStore);
			if (this.detail?.kind === "run") {
				return this.renderDetailCard(this.renderRunDetail(entries, this.detail.runId, width), width);
			}
			const list = this.renderNormalList(entries, width);
			this.normalListScroll = ensureBlockVisible(this.normalListScroll, list.blocks[list.selection], list.lines.length);
			const sliced = sliceVisible(list.lines, list.blocks[list.selection], this.normalListScroll, 0);
			return this.renderCard({
				width,
				title: list.title,
				summary: list.summary,
				body: sliced.visible,
				highlight: sliced.highlight,
				hints: list.hints,
				note: list.count > 0 ? (list.selection + 1) + "/" + list.count : undefined,
			});
		}

		const snapshot = this.swarmController!.getSnapshot();
		if (this.detail?.kind === "post") {
			return this.renderDetailCard(this.renderPostDetail(this.detail.seq, width), width);
		}
		if (this.detail?.kind === "member") {
			return this.renderDetailCard(this.renderMemberDetail(snapshot, this.detail.memberName, width), width);
		}
		if (this.detail?.kind === "run") {
			this.detail = undefined;
			this.detailScroll = 0;
			this.detailPinToBottom = false;
		}

		const tabPrefix = [this.renderSwarmTabs()];
		let list: PanelListModel;
		if (this.swarmTab === 0) {
			list = this.renderSwarmOverview(snapshot, width);
			if (list.count > 0 && this.overviewTouched) {
				this.overviewScroll = ensureBlockVisible(this.overviewScroll, list.blocks[list.selection], list.lines.length);
			} else {
				this.overviewScroll = clampScroll(this.overviewScroll, list.lines.length);
			}
		} else if (this.swarmTab === 1) {
			list = this.renderSwarmBoard(snapshot, width);
			this.boardScroll = ensureBlockVisible(this.boardScroll, list.blocks[list.selection], list.lines.length);
		} else {
			list = this.renderSwarmMembers(snapshot, width);
			this.membersScroll = ensureBlockVisible(this.membersScroll, list.blocks[list.selection], list.lines.length);
		}

		const scroll = this.swarmTab === 0 ? this.overviewScroll : this.swarmTab === 1 ? this.boardScroll : this.membersScroll;
		const sliced = sliceVisible(list.lines, list.blocks[list.selection], scroll, tabPrefix.length);
		return this.renderCard({
			width,
			title: list.title,
			summary: list.summary,
			body: [...tabPrefix, ...sliced.visible],
			highlight: sliced.highlight,
			hints: list.hints,
			note: list.count > 0 ? (list.selection + 1) + "/" + list.count : undefined,
		});
	}

	private isEscape(data: string): boolean {
		return this.keys.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape) || data === "\x1b";
	}

	private isConfirm(data: string): boolean {
		return this.keys.matches(data, "tui.select.confirm")
			|| matchesKey(data, Key.enter)
			|| matchesKey(data, Key.return)
			|| data === "\r"
			|| data === "\n";
	}

	private isBackspace(data: string): boolean {
		return matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b";
	}

	private isUp(data: string): boolean {
		return data === "k" || this.keys.matches(data, "tui.select.up") || matchesKey(data, Key.up);
	}

	private isDown(data: string): boolean {
		return data === "j" || this.keys.matches(data, "tui.select.down") || matchesKey(data, Key.down);
	}

	private isPageUp(data: string): boolean {
		return this.keys.matches(data, "tui.select.pageUp") || matchesKey(data, Key.pageUp);
	}

	private isPageDown(data: string): boolean {
		return this.keys.matches(data, "tui.select.pageDown") || matchesKey(data, Key.pageDown);
	}

	private openDetail(detail: PanelDetail): void {
		this.detail = detail;
		this.detailScroll = 0;
		this.detailPinToBottom = false;
		this.lastDetailMaxScroll = 0;
	}

	private closeDetail(): void {
		this.detail = undefined;
		this.detailScroll = 0;
		this.detailPinToBottom = false;
	}

	private handleDetailInput(data: string): void {
		if (this.isEscape(data) || this.isBackspace(data) || data === "q") {
			this.closeDetail();
			this.tui.requestRender();
			return;
		}
		if (this.isDown(data)) {
			if (this.detailPinToBottom) this.detailScroll = this.lastDetailMaxScroll;
			this.detailPinToBottom = false;
			this.detailScroll++;
		} else if (this.isUp(data)) {
			if (this.detailPinToBottom) this.detailScroll = this.lastDetailMaxScroll;
			this.detailPinToBottom = false;
			this.detailScroll = Math.max(0, this.detailScroll - 1);
		} else if (this.isPageDown(data)) {
			if (this.detailPinToBottom) this.detailScroll = this.lastDetailMaxScroll;
			this.detailPinToBottom = false;
			this.detailScroll += VIEWPORT_ROWS;
		} else if (this.isPageUp(data)) {
			if (this.detailPinToBottom) this.detailScroll = this.lastDetailMaxScroll;
			this.detailPinToBottom = false;
			this.detailScroll = Math.max(0, this.detailScroll - VIEWPORT_ROWS);
		} else if (data === "g") {
			this.detailPinToBottom = false;
			this.detailScroll = 0;
		} else if (data === "G") {
			this.detailPinToBottom = true;
		}
		this.tui.requestRender();
	}

	private handleNormalListInput(data: string): void {
		if (data === "q" || this.isEscape(data)) {
			this.done(undefined);
			return;
		}
		const entries = collectPanelRuns(this.runtime, this.monitorStore);
		if (entries.length === 0) return;

		if (this.selectedRunId !== undefined) {
			const idx = entries.findIndex((item) => item.id === this.selectedRunId);
			if (idx !== -1) this.normalSelection = idx;
		}
		this.normalSelection = Math.max(0, Math.min(this.normalSelection, entries.length - 1));

		if (this.isConfirm(data)) {
			const selected = entries[this.normalSelection];
			if (selected) {
				this.selectedRunId = selected.id;
				this.openDetail({ kind: "run", runId: selected.id });
			}
			this.tui.requestRender();
			return;
		}

		if (this.isDown(data)) {
			this.normalSelection = Math.min(entries.length - 1, this.normalSelection + 1);
		} else if (this.isUp(data)) {
			this.normalSelection = Math.max(0, this.normalSelection - 1);
		} else if (this.isPageDown(data)) {
			this.normalSelection = Math.min(entries.length - 1, this.normalSelection + LIST_PAGE_STEP);
		} else if (this.isPageUp(data)) {
			this.normalSelection = Math.max(0, this.normalSelection - LIST_PAGE_STEP);
		} else if (data === "g") {
			this.normalSelection = 0;
		} else if (data === "G") {
			this.normalSelection = entries.length - 1;
		}
		this.selectedRunId = entries[this.normalSelection]?.id;
		this.tui.requestRender();
	}

	private switchSwarmTab(next: number): void {
		this.swarmTab = (((next % TAB_LABELS.length) + TAB_LABELS.length) % TAB_LABELS.length) as 0 | 1 | 2;
		if (this.swarmTab === 0) this.overviewTouched = false;
	}

	private handleSwarmListInput(data: string): void {
		if (data === "q" || this.isEscape(data)) {
			this.done(undefined);
			return;
		}
		if (data === "\t" || matchesKey(data, Key.tab)) {
			this.switchSwarmTab(this.swarmTab + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.shift("tab"))) {
			this.switchSwarmTab(this.swarmTab - 1);
			this.tui.requestRender();
			return;
		}
		if (data === "1") {
			this.switchSwarmTab(0);
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.switchSwarmTab(1);
			this.tui.requestRender();
			return;
		}
		if (data === "3") {
			this.switchSwarmTab(2);
			this.tui.requestRender();
			return;
		}

		const snapshot = this.swarmController!.getSnapshot();
		if (this.swarmTab === 0) {
			const members = snapshot.members;
			if (members.length === 0) {
				if (this.isDown(data)) this.overviewScroll++;
				else if (this.isUp(data)) this.overviewScroll = Math.max(0, this.overviewScroll - 1);
				else if (this.isPageDown(data)) this.overviewScroll += VIEWPORT_ROWS;
				else if (this.isPageUp(data)) this.overviewScroll = Math.max(0, this.overviewScroll - VIEWPORT_ROWS);
				else if (data === "g") this.overviewScroll = 0;
				else if (data === "G") this.overviewScroll = Number.MAX_SAFE_INTEGER;
				this.tui.requestRender();
				return;
			}
			this.overviewSelection = Math.max(0, Math.min(this.overviewSelection, members.length - 1));
			if (this.isConfirm(data)) {
				const selected = members[this.overviewSelection];
				if (selected) {
					this.selectedMemberName = selected.name;
					this.openDetail({ kind: "member", memberName: selected.name });
				}
				this.tui.requestRender();
				return;
			}
			if (this.isDown(data)) {
				this.overviewTouched = true;
				this.overviewSelection = Math.min(members.length - 1, this.overviewSelection + 1);
			} else if (this.isUp(data)) {
				if (this.overviewSelection > 0) {
					this.overviewTouched = true;
					this.overviewSelection--;
				} else {
					// At the first roster item: scroll the Goal/Threads header back into view.
					this.overviewTouched = false;
					this.overviewScroll = Math.max(0, this.overviewScroll - 1);
				}
			} else if (this.isPageDown(data)) {
				this.overviewTouched = true;
				this.overviewSelection = Math.min(members.length - 1, this.overviewSelection + LIST_PAGE_STEP);
			} else if (this.isPageUp(data)) {
				this.overviewTouched = true;
				this.overviewSelection = Math.max(0, this.overviewSelection - LIST_PAGE_STEP);
			} else if (data === "g") {
				this.overviewTouched = false;
				this.overviewSelection = 0;
				this.overviewScroll = 0;
			} else if (data === "G") {
				this.overviewTouched = true;
				this.overviewSelection = members.length - 1;
			}
			this.selectedMemberName = members[this.overviewSelection]?.name;
		} else if (this.swarmTab === 1) {
			const posts = this.posts;
			if (posts.length === 0) return;
			this.boardSelection = Math.max(0, Math.min(this.boardSelection, posts.length - 1));
			if (this.isConfirm(data)) {
				const selected = posts[this.boardSelection];
				if (selected) {
					this.selectedPostSeq = selected.seq;
					this.openDetail({ kind: "post", seq: selected.seq });
				}
				this.tui.requestRender();
				return;
			}
			if (this.isDown(data)) {
				this.boardSelection = Math.min(posts.length - 1, this.boardSelection + 1);
			} else if (this.isUp(data)) {
				this.boardSelection = Math.max(0, this.boardSelection - 1);
			} else if (this.isPageDown(data)) {
				this.boardSelection = Math.min(posts.length - 1, this.boardSelection + LIST_PAGE_STEP);
			} else if (this.isPageUp(data)) {
				this.boardSelection = Math.max(0, this.boardSelection - LIST_PAGE_STEP);
			} else if (data === "g") {
				this.boardSelection = 0;
			} else if (data === "G") {
				this.boardSelection = posts.length - 1;
			}
			this.selectedPostSeq = posts[this.boardSelection]?.seq;
		} else {
			const members = snapshot.members;
			if (members.length === 0) return;
			this.membersSelection = Math.max(0, Math.min(this.membersSelection, members.length - 1));
			if (this.isConfirm(data)) {
				const selected = members[this.membersSelection];
				if (selected) {
					this.selectedMemberName = selected.name;
					this.openDetail({ kind: "member", memberName: selected.name });
				}
				this.tui.requestRender();
				return;
			}
			if (this.isDown(data)) {
				this.membersSelection = Math.min(members.length - 1, this.membersSelection + 1);
			} else if (this.isUp(data)) {
				this.membersSelection = Math.max(0, this.membersSelection - 1);
			} else if (this.isPageDown(data)) {
				this.membersSelection = Math.min(members.length - 1, this.membersSelection + LIST_PAGE_STEP);
			} else if (this.isPageUp(data)) {
				this.membersSelection = Math.max(0, this.membersSelection - LIST_PAGE_STEP);
			} else if (data === "g") {
				this.membersSelection = 0;
			} else if (data === "G") {
				this.membersSelection = members.length - 1;
			}
			this.selectedMemberName = members[this.membersSelection]?.name;
		}
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.detail) {
			this.handleDetailInput(data);
			return;
		}
		if (this.swarmController?.isActive()) {
			this.handleSwarmListInput(data);
		} else {
			this.handleNormalListInput(data);
		}
	}

	invalidate(): void {
		/* render computes directly from live runtime, monitor, and swarm state */
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubMonitor();
		this.unsubSwarm?.();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.resultCache.clear();
	}
}

function formatNonTuiSubagentsSummary(runtime: SubagentsPanelRuntime, monitorStore: MonitorStore = monitor): string {
	const entries = collectPanelRuns(runtime, monitorStore);
	if (entries.length === 0) return "No subagent runs in this session yet.";
	const shown = entries.slice(0, 8).map((entry) => `#${entry.id} ${entry.agent} (${entry.stateLabel})`);
	const overflow = entries.length > shown.length ? ` · +${entries.length - shown.length} more` : "";
	return `Subagents (${entries.length} ${entries.length === 1 ? "run" : "runs"}): ${shown.join(SEPARATOR)}${overflow}`;
}

/** Open the unified interactive subagents / swarm panel in TUI mode, or notify
 * a compact status summary in non-TUI modes. */
export async function openSubagentsPanel(
	ctx: Pick<ExtensionContext, "mode" | "ui">,
	runtime: SubagentsPanelRuntime,
	swarmController?: PanelSwarmController,
): Promise<void> {
	if (runtime.durableRestore) await runtime.durableRestore;
	if (ctx.mode !== "tui") {
		if (swarmController?.isActive()) {
			ctx.ui.notify(swarmController.formatCompactStatus(), "info");
		} else {
			ctx.ui.notify(formatNonTuiSubagentsSummary(runtime), "info");
		}
		return;
	}
	await ctx.ui.custom<undefined>(
		(tui, theme, keys, done) => new SubagentsPanelComponent(runtime, swarmController, tui, theme, keys, done),
		{
			overlay: true,
			overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
			blocked: { kind: "question", message: swarmController?.isActive() ? "Swarm board" : "Subagents panel" },
		},
	);
}
