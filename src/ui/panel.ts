/** Keyboard-driven Alt+S panel: run list, run details, and a model picker that continues, steers, or starts a run. */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Focusable, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { isLiveThread, statusDisplayState } from "../agents/roles.ts";
import type { RunMessage, SubagentThread } from "../agents/runtime.ts";
import type { RunMessageState } from "../agents/runner.ts";
import { type AgentName } from "../core/config.ts";
import { cleanDisplayText, createTickTimer, formatDuration, formatElapsed, formatTaskSummary, formatUsage, formatWorktreeStatus, getResultError, getResultOutput, isRunActiveStatus, monitor, oneLine, resolveRunLabels, retainedBadge, RUN_STATE_ORDER, runIconStatus, runPriority, splitRow, statusIcon, statusLabel, summarizeRoleSpend, type MonitorStore, type RunIconStatus, type RunView, type SingleResult, type UsageStats } from "../core/monitor.ts";
import { errorMessage, truncateUtf8Bytes } from "../storage/fs.ts";
import type { IsolationMode } from "../storage/git.ts";
import { formatRightTelemetry } from "./widget.ts";
import { isAddressableRun } from "./mentions.ts";

const SEP = " · ", PAGE_SIZE = 10, PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
const HINTS = {
	list: ["↑/↓ move · Enter details · m pick model & act · x stop · Esc close", "↑/↓ · Enter · m · Esc"],
	detail: ["↑/↓ scroll · Enter pick model & act · Esc back", "↑/↓ · Enter · Esc back"],
	picker: ["↑/↓ move · type to filter · Enter select · Esc back", "↑/↓ · Enter · Esc"],
	composer: ["Enter send · Esc cancel", "Enter · Esc"],
} as const;
const STATUS_COLORS: Record<RunIconStatus, "error" | "warning" | "accent" | "success" | "dim"> = { failed: "error", interrupting: "warning", queued: "warning", running: "accent", done: "success", inactive: "dim" };
const MESSAGE_COLORS: Record<RunMessageState, "success" | "warning" | "dim" | "error"> = { delivered: "success", queued: "warning", buffered: "warning", handled: "dim", unconfirmed: "dim", rejected: "error", dropped: "error" };
/** `handled` means an input hook in the child consumed the message, so it must never read like a delivery. */
const HANDLED_NOTE = "Handled by an input hook in the child; it never reached the model.";
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const DISPLAY_META: Record<string, { iconStatus: RunIconStatus; priority: number }> = { failed: { iconStatus: "failed", priority: 0 }, stopping: { iconStatus: "interrupting", priority: 1 }, running: { iconStatus: "running", priority: 2 }, settling: { iconStatus: "running", priority: 2 }, queued: { iconStatus: "queued", priority: 3 }, completed: { iconStatus: "done", priority: 4 } };

export interface SubagentsPanelRuntime { threads: ReadonlyMap<number, SubagentThread> }
/** A picker selection: the role's configured model when `model` is omitted, else a pinned `provider/id` and thinking level. */
interface PanelModelPick { model?: string; thinking?: string }
interface PanelModelOption { value: string; label: string; thinking: readonly string[] }
export interface SubagentsPanelActions {
	/** Models offered to the focused run: its role's configured model first, then every in-scope model. */
	listModels(agent: AgentName): Promise<PanelModelOption[]> | PanelModelOption[];
	/** Continue a completed run, steer a live one, or start a new run when `runId` is omitted. */
	dispatch(input: { runId?: number; agent: AgentName; task: string } & PanelModelPick): Promise<string | void>;
	stopRun(runId: number): Promise<string | void>;
}
type PanelDetail = { kind: "run"; runId: number };
type Block = { startLine: number; endLine: number };
type ListModel = { title: string; summary: string; lines: string[]; blocks: Block[]; selection: number; count: number; hints: readonly string[] };
type DetailModel = { title: string; summary: string; body: string[]; hints: readonly string[] };
interface PanelRunEntry { id: number; agent: string; task: string; label: string; stateLabel: string; iconStatus: RunIconStatus; priority: number; order: number; model?: string; thinking?: string; isolation?: IsolationMode; integrationStatus?: RunView["integrationStatus"]; integrationApplied?: boolean; cwd?: string; executionCwd?: string; elapsed: string; usage?: UsageStats; activity?: string; recentActivity: string[]; errorMessage?: string; result?: SingleResult; messages: RunMessage[] }

/** A file preview: up to 64 KiB of text, an optional truncation note, and the full file's line count. */
interface FilePreview { text: string; note?: string; totalLines: number }
const countLines = (text: string) => { let n = 1; for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++; return n; };
function loadFilePreview(path: string): FilePreview {
	try {
		const raw = cleanDisplayText(readFileSync(path, "utf8")).trimEnd(); if (!raw) return { text: "(empty result file)", totalLines: 1 };
		const clipped = truncateUtf8Bytes(raw, 64 * 1024);
		return { text: clipped.text, totalLines: countLines(raw), ...(clipped.truncated ? { note: `… (truncated at 64 KiB; open ${path} for full output)` } : {}) };
	} catch { return { text: `(result file no longer on disk: ${path})`, totalLines: 1 }; }
}
/** Read a saved result file safely up to 64 KiB (ANSI-stripped, UTF-8 boundary safe). */
export function readResultPreview(path: string): string {
	const p = loadFilePreview(path);
	return p.note ? `${p.text}\n${p.note}` : p.text;
}

const cardGeo = (w: number) => { const width = Math.max(8, w), inner = Math.max(1, width - 2), inset = inner >= 5 ? 1 : 0; return { width, inset, content: Math.max(1, inner - inset * 2) }; };
const clampScroll = (s: number, total: number, rows: number) => Math.max(0, Math.min(s, Math.max(0, total - rows)));
const ensureVisible = (s: number, b: Block | undefined, total: number, rows: number) => clampScroll(!b ? s : b.startLine < s ? b.startLine : b.endLine >= s + rows ? b.endLine - rows + 1 : s, total, rows);
const syncSel = <T, K>(items: readonly T[], cur: number, key: K | undefined, keyOf: (i: T) => K) => {
	if (!items.length) return { index: 0, key: undefined as K | undefined };
	const idx = key !== undefined ? items.findIndex((i) => keyOf(i) === key) : -1, index = Math.max(0, Math.min(idx !== -1 ? idx : cur, items.length - 1));
	return { index, key: keyOf(items[index]!) };
};
function wrapPlain(text: string, width: number, indent = ""): string[] {
	if (width <= 0) return [];
	const eff = visibleWidth(indent) < width ? indent : "", cw = Math.max(1, width - visibleWidth(eff)), out: string[] = [];
	for (const raw of cleanDisplayText(text).replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ").split("\n")) out.push(...(raw ? wrapTextWithAnsi(raw, cw).map((p) => eff + p) : [""]));
	return out;
}
const wrapFg = (theme: Theme, color: "dim" | "error" | "warning", text: string, width: number, indent = "  ") => wrapPlain(text, width, indent).map((l) => theme.fg(color, l));
const headingRule = (theme: Theme, label: string, width: number, color: "accent" | "error" = "accent") => theme.fg(color, theme.bold(label + " ")) + theme.fg("borderMuted", "─".repeat(Math.max(0, width - visibleWidth(label + " "))));
const pushSection = (body: string[], theme: Theme, label: string, width: number, color: "accent" | "error" = "accent") => { if (body.length) body.push(""); body.push(headingRule(theme, label, width, color)); };
function pushMetaLines(body: string[], theme: Theme, width: number, rows: ReadonlyArray<[string, string, ("error" | "warning" | "dim")?]>, styled = false): void {
	for (const [label, value, color] of rows) {
		if (styled) { body.push(`  ${theme.bold(label + ": ")}${value}`); continue; }
		for (const [i, line] of wrapPlain(value, Math.max(1, width - 2)).entries()) body.push("  " + (i === 0 ? theme.bold(label + ": ") : "  ") + (color ? theme.fg(color, line) : line));
	}
}
function pushRecoveryLines(body: string[], theme: Theme, width: number, res: SingleResult | undefined, cwd?: string, execCwd?: string, asMeta = false): void {
	const rows: Array<[string, string, "error" | "warning" | "dim"]> = [
		...(execCwd && execCwd !== cwd ? [["Worktree cwd", execCwd, "dim"] as [string, string, "dim"]] : []),
		...(res?.integrationError ? [["Integration error", res.integrationError, "error"] as [string, string, "error"]] : []),
		...(res?.integrationWorktreePath ? [["Recovery worktree", res.integrationWorktreePath, "warning"] as [string, string, "warning"]] : []),
		...(res?.integrationPatchPath ? [["Recovery patch", res.integrationPatchPath, "warning"] as [string, string, "warning"]] : []),
	];
	if (asMeta) return pushMetaLines(body, theme, width, rows.map(([k, v, c]) => [k, v, k === "Worktree cwd" ? undefined : c]));
	if (rows[0]?.[0] === "Worktree cwd") body.push("");
	for (const [k, v, c] of rows) body.push(...wrapFg(theme, c, `${k}: ${v}`, width));
}
function borderRow(theme: Theme, width: number, top: boolean, left = "", right = ""): string {
	const [open, close] = top ? ["╭", "╮"] : ["╰", "╯"], inner = Math.max(0, width - 2), rule = (t: string) => theme.fg("borderAccent", t);
	const cost = (l: string, r: string) => (l ? visibleWidth(l) + 4 : 0) + (r ? visibleWidth(r) + 4 : 0);
	if (right && cost(left, right) > inner) right = "";
	if (left && cost(left, "") > inner) left = inner - 4 > 6 ? truncateToWidth(left, inner - 4, "…") : "";
	if (left && cost(left, "") > inner) left = "";
	const lSeg = left ? rule("─ ") + left + rule(" ") : "", rSeg = right ? rule(" ") + right + rule(" ─") : "";
	return rule(open) + lSeg + rule("─".repeat(Math.max(0, inner - visibleWidth(lSeg) - visibleWidth(rSeg)))) + rSeg + rule(close);
}
function resolveRunPres(t: SubagentThread | undefined, rv: RunView | undefined): { stateLabel: string; iconStatus: RunIconStatus; priority: number } {
	if (t && rv) {
		if (t.retired) return { stateLabel: "stopped", iconStatus: "inactive", priority: 4 };
		if (t.lifecycleOperation === "stop" || rv.status === "interrupting") return { stateLabel: "stopping", iconStatus: "interrupting", priority: 1 };
		if (isRunActiveStatus(rv.status)) return { stateLabel: statusLabel(rv), iconStatus: runIconStatus(rv), priority: runPriority(rv.status) };
		if (rv.status === "failed" || t.state === "failed") return { stateLabel: "failed", iconStatus: "failed", priority: 0 };
		const l = statusDisplayState(t); return { stateLabel: l, iconStatus: l === "settling" ? "running" : l === "completed" ? "done" : "inactive", priority: l === "settling" ? 2 : 4 };
	}
	if (t) { const l = statusDisplayState(t); return { stateLabel: l, ...(DISPLAY_META[l] ?? { iconStatus: "inactive", priority: 4 }) }; }
	const l = statusLabel(rv!); return { stateLabel: l === "done" ? "completed" : l, iconStatus: runIconStatus(rv!), priority: runPriority(rv!.status) };
}

function collectPanelRuns(runtime: SubagentsPanelRuntime, store: MonitorStore, now = Date.now()): PanelRunEntry[] {
	const monitorRuns = store.getRuns(), runById = new Map(monitorRuns.map((run, order) => [run.id, { run, order }])), entries: PanelRunEntry[] = [];
	let fallbackOrder = monitorRuns.length;
	for (const id of new Set<number>([...runById.keys(), ...runtime.threads.keys()])) {
		const t = runtime.threads.get(id), pair = runById.get(id), rv = pair?.run, lr = t?.lastResult, pres = resolveRunPres(t, rv);
		entries.push({
			id, agent: t?.agentName ?? rv?.agent ?? "subagent", task: t?.task ?? rv?.task ?? "", label: rv?.label ?? "",
			...pres, order: pair ? pair.order : fallbackOrder++, model: rv?.model ?? lr?.model, thinking: rv?.thinking ?? lr?.thinking ?? t?.thinkingLevel,
			isolation: rv?.isolation ?? t?.isolation ?? lr?.isolation, integrationStatus: rv?.integrationStatus ?? lr?.integrationStatus, integrationApplied: rv?.integrationApplied ?? lr?.integrationApplied,
			cwd: t?.cwd ?? rv?.cwd, executionCwd: t?.executionCwd, elapsed: rv ? formatElapsed(rv, now) : (t && t.elapsedMs > 0 ? formatDuration(t.elapsedMs) : ""),
			usage: rv?.usage ?? lr?.usage,
			activity: rv?.activity ?? (t?.waitingFor ? "waiting for " + t.waitingFor : undefined), recentActivity: rv?.recentActivity ? [...rv.recentActivity] : [],
			errorMessage: lr ? (getResultError(lr) || (lr.stopReason === "aborted" ? (lr.errorMessage?.trim() || "Subagent was aborted.") : undefined)) : (pres.iconStatus === "failed" ? rv?.activity : undefined), result: lr,
			messages: t?.messages ?? [],
		});
	}
	const labels = resolveRunLabels(entries.map((e) => ({ task: e.task, ...(e.cwd ? { cwd: e.cwd } : {}) })));
	entries.forEach((e, i) => { e.label = labels[i] ?? ""; });
	return entries.sort((a, b) => a.priority !== b.priority ? a.priority - b.priority : a.priority < 4 ? a.order - b.order : b.id - a.id);
}


type PickerRow = { value: string; label: string; thinking: readonly string[] };
type ComposerState = { kind: "follow-up" | "steer" | "new"; runId?: number; agent: AgentName; model?: string; thinking?: string; input: Input };

export class SubagentsPanelComponent implements Component, Focusable {
	private lastWidth = 80;
	private s = { sel: 0, scroll: 0, key: undefined as number | undefined, detail: undefined as PanelDetail | undefined, detailScroll: 0, pinBottom: false, maxScroll: 0, disposed: false, focused: false, confirmStop: undefined as { runId: number } | undefined, composer: undefined as ComposerState | undefined, notice: undefined as { text: string; isError?: boolean } | undefined,
		picker: undefined as { rows: PickerRow[]; filtered: PickerRow[]; sel: number; search: Input; target: { runId?: number; agent: AgentName } } | undefined };
	private readonly ticker: ReturnType<typeof createTickTimer>;
	private readonly resultCache = new Map<string, { mtimeMs: number; size: number; preview: FilePreview }>();
	private readonly unsubMonitor: () => void;
	private readonly runtime: SubagentsPanelRuntime; private readonly tui: TUI; private readonly theme: Theme; private readonly keys: KeybindingsManager; private readonly done: (value: undefined) => void; private readonly store: MonitorStore; private readonly actions: SubagentsPanelActions | undefined;

	constructor(runtime: SubagentsPanelRuntime, tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: undefined) => void, store: MonitorStore = monitor, actions?: SubagentsPanelActions) {
		this.runtime = runtime; this.tui = tui; this.theme = theme; this.keys = keys; this.done = done; this.store = store; this.actions = actions;
		this.ticker = createTickTimer(this.store, () => { if (!this.s.disposed) this.tui.requestRender(); });
		this.unsubMonitor = this.store.subscribe(() => { if (!this.s.disposed) { this.ticker.sync(); this.tui.requestRender(); } });
		this.ticker.sync();
	}
	get focused() { return this.s.focused; }
	set focused(v: boolean) { this.s.focused = v; if (this.s.composer) this.s.composer.input.focused = v; if (this.s.picker) this.s.picker.search.focused = v; }
	private get footerExtraRows() { return (this.s.composer ? 1 : 0) + (this.s.confirmStop || this.s.notice ? 1 : 0); }
	private get rows() { const r = this.tui.terminal?.rows, base = !r || r <= 0 ? 16 : Math.max(4, Math.min(16, Math.floor((r * 85) / 100) - 4)); return Math.max(2, base - this.footerExtraRows); }
	private marker(sel: boolean) { return sel ? this.theme.fg("accent", this.theme.bold("▸ ")) : "  "; }
	private readCachedFile(file: string): FilePreview {
		try {
			const st = statSync(file), c = this.resultCache.get(file);
			if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.preview;
			const preview = loadFilePreview(file);
			this.resultCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, preview });
			return preview;
		} catch { this.resultCache.delete(file); return loadFilePreview(file); }
	}
	private pushPatchPreview(body: string[], patchPath: string | undefined, width: number): void {
		if (!patchPath || !existsSync(patchPath)) return;
		// Count hidden lines against the whole patch, not the 64 KiB preview, and keep the truncation note out of the diff body.
		const theme = this.theme, preview = this.readCachedFile(patchPath), capped = preview.text.split(/\r?\n/u).slice(0, 120);
		pushSection(body, theme, "Recovery Patch", width);
		for (const line of capped) {
			const wrapped = wrapPlain(line, width, "  ");
			for (const w of wrapped) {
				if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) body.push(theme.bold(w));
				else if (line.startsWith("+")) body.push(theme.fg("success", w));
				else if (line.startsWith("-")) body.push(theme.fg("error", w));
				else if (line.startsWith("@@")) body.push(theme.fg("accent", w));
				else body.push(theme.fg("dim", w));
			}
		}
		const hidden = preview.totalLines - capped.length;
		if (hidden > 0) body.push(theme.fg("dim", `  … (${hidden} more patch lines; open ${patchPath})`));
		else if (preview.note) body.push(...wrapFg(theme, "dim", preview.note, width));
	}
	/** The run's outgoing messages, newest last: a state-coloured header line, the explanation when the state needs one, then the full text. */
	private pushMessages(body: string[], messages: readonly RunMessage[], width: number): void {
		const theme = this.theme; pushSection(body, theme, "Messages", width);
		for (const m of messages) {
			const color = MESSAGE_COLORS[m.state], link = m.runId === undefined ? undefined : m.kind === "follow-up" ? `→ #${m.runId}` : `from #${m.runId}`;
			body.push(theme.fg(color, ["  " + clock(m.sentAt), m.state, m.source, link].filter(Boolean).join(SEP)));
			const note = m.state === "handled" ? HANDLED_NOTE : m.note;
			if (note) body.push(...wrapPlain(note, Math.max(1, width - 6)).map((p, i) => theme.fg(color, (i === 0 ? "    ↳ " : "      ") + p)));
			body.push(...wrapPlain(m.text, width, "    "));
		}
	}
	private pushActivityAndOutput(body: string[], recent: readonly string[] | undefined, live: string | undefined, entry: PanelRunEntry | undefined, width: number): void {
		const trail = recent ? [...recent] : []; if (live && trail.at(-1) !== live) trail.push(live);
		if (trail.length) { pushSection(body, this.theme, "Activity", width); for (const it of trail) for (const [i, p] of wrapPlain(it, Math.max(1, width - 4)).entries()) body.push(this.theme.fg("dim", (i === 0 ? "  ↳ " : "    ") + p)); }
		if (!entry) return;
		const theme = this.theme, heading = headingRule(theme, "Result", width), file = entry.result?.resultFile, inline = entry.result ? getResultOutput(entry.result) : undefined, hasInline = Boolean(inline && inline !== "(no output)");
		let out: string[] = [];
		if (file && existsSync(file)) {
			const { text, note } = this.readCachedFile(file);
			out = [heading, ...wrapPlain(text, width, "  "), ...(note ? wrapFg(theme, "dim", note, width) : [])];
		} else if (file) out = hasInline ? [heading, theme.fg("dim", "  (result file no longer on disk; showing inline output)"), ...wrapPlain(inline!, width, "  ")] : [heading, ...wrapFg(theme, "dim", `(result file no longer on disk: ${file})`, width)];
		else if (hasInline) out = [heading, ...wrapPlain(inline!, width, "  ")];
		if (out.length) { if (body.length) body.push(""); body.push(...out); }
	}
	private buildList<T>(items: readonly T[], keyOf: (i: T) => number, head: { title: string; summary: string; hints: readonly string[]; emptyLines: string[]; preLines?: string[]; resetScroll?: boolean }, renderItem: (item: T, sel: boolean) => string[]): ListModel {
		const lines = [...(head.preLines ?? [])];
		if (!items.length) { this.s.sel = 0; if (head.resetScroll) this.s.scroll = 0; this.s.key = undefined; return { title: head.title, summary: head.summary, lines: [...lines, ...head.emptyLines], blocks: [], selection: 0, count: 0, hints: head.hints }; }
		const sel = syncSel(items, this.s.sel, this.s.key, keyOf); this.s.sel = sel.index; this.s.key = sel.key;
		const blocks = items.map((item, i) => { const startLine = lines.length; lines.push(...renderItem(item, i === sel.index)); return { startLine, endLine: lines.length - 1 }; });
		return { title: head.title, summary: head.summary, lines, blocks, selection: sel.index, count: items.length, hints: head.hints };
	}
	private renderRunList(entries: readonly PanelRunEntry[], width: number): ListModel {
		const theme = this.theme, parts = RUN_STATE_ORDER.map((s) => [s, entries.filter((e) => e.stateLabel === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`);
		const spend = summarizeRoleSpend(entries.map((e) => ({ role: e.agent, model: e.model, usage: e.usage })));
		const preLines = spend.compact ? [theme.fg("dim", `Spend: ${formatTaskSummary(spend.compact, Math.max(12, width - 8), false)}`), ""] : undefined;
		return this.buildList(entries, (e) => e.id, {
			title: theme.fg("accent", theme.bold("Subagents")), summary: !entries.length ? "0 runs" : parts.join(SEP) + (parts.length > 1 ? `${SEP}${entries.length} total` : ""),
			hints: HINTS.list, resetScroll: true, ...(preLines ? { preLines } : {}),
			emptyLines: [theme.fg("dim", "No subagent runs in this session yet."), theme.fg("dim", "Press Enter to start one, or ask the agent to delegate.")],
		}, (e, sel) => {
			const right = formatRightTelemetry({ model: e.model, thinking: e.thinking, state: e.stateLabel, elapsed: e.elapsed }, { width, minWideWidth: 52, maxRight: Math.max(20, Math.floor(width * 0.48)), narrowFallback: "tail", theme, stateColor: STATUS_COLORS[e.iconStatus] });
			const row = splitRow(`${this.marker(sel)}${statusIcon(e.iconStatus, theme)} ${theme.fg("dim", "#" + e.id)} ${sel ? theme.fg("accent", theme.bold(e.agent)) : e.agent}${SEP}${e.label || formatTaskSummary(e.task, Math.max(1, width - 22))}`, right, width);
			const badge = retainedBadge(e), detail = e.errorMessage && e.iconStatus === "failed" ? "✗ " + formatTaskSummary(e.errorMessage, Math.max(1, width - 8), false) : e.activity ? "↳ " + formatTaskSummary(e.activity, Math.max(1, width - 8), false) : badge;
			// The message count rides last so a narrow row clips it before the activity, error, or badge it follows.
			const notDelivered = e.messages.filter((m) => m.state !== "delivered").length, count = e.messages.length ? `✉${e.messages.length}${notDelivered ? `${SEP}${notDelivered} not delivered` : ""}` : "";
			const trail = [detail, badge && detail !== badge ? badge : undefined, count || undefined].filter(Boolean).join(SEP);
			return trail ? [row, theme.fg(e.iconStatus === "failed" && detail?.startsWith("✗") ? "error" : "dim", "  " + trail)] : [row];
		});
	}
	private renderRunDetail(entries: readonly PanelRunEntry[], runId: number, width: number): DetailModel {
		const theme = this.theme, e = entries.find((i) => i.id === runId);
		if (!e) return { title: theme.fg("accent", theme.bold("#" + runId)) + theme.fg("dim", SEP + "unavailable"), summary: "", body: ["", theme.fg("dim", "This run is no longer present in the current session.")], hints: HINTS.detail };
		const body: string[] = [], res = e.result, isoNote = e.integrationStatus ? formatWorktreeStatus(e.integrationStatus, res?.integrationApplied) : undefined;
		const usage = e.usage ? formatUsage(e.usage) : "";
		pushMetaLines(body, theme, width, [
			["Model", [e.model ?? "default", e.thinking && "think:" + e.thinking].filter(Boolean).join(SEP)],
			...(usage ? [["Usage", usage, "dim"] as [string, string, "dim"]] : []),
			["Isolation", [e.isolation ?? "shared", isoNote, res?.isolationNote].filter(Boolean).join(SEP)],
			...(e.cwd ? [["Directory", e.cwd] as [string, string]] : []),
		]);
		pushRecoveryLines(body, theme, width, res, e.cwd, e.executionCwd, true);
		if (res?.resultFile) pushMetaLines(body, theme, width, [["Result file", res.resultFile, "dim"]]);
		pushSection(body, theme, "Task", width); body.push(...wrapPlain(e.task || "(no task brief)", width, "  "));
		if (e.messages.length) this.pushMessages(body, e.messages, width);
		if (e.errorMessage) { pushSection(body, theme, "Error", width, "error"); body.push(...wrapFg(theme, "error", e.errorMessage, width)); }
		this.pushPatchPreview(body, res?.integrationPatchPath, width);
		this.pushActivityAndOutput(body, e.recentActivity, e.activity, e, width);
		return { title: `${statusIcon(e.iconStatus, theme)} ${theme.fg("accent", theme.bold(`#${e.id} ${e.agent}`))}${e.label ? theme.fg("dim", SEP + e.label) : ""}`, summary: [e.stateLabel, e.elapsed].filter(Boolean).join(SEP), body, hints: HINTS.detail };
	}
	/** The model list: the focused run's role default first, then every in-scope model, with thinking levels for the chosen one. */
	private renderPicker(p: NonNullable<SubagentsPanelComponent["s"]["picker"]>, width: number): ListModel {
		const theme = this.theme, target = p.target, run = target.runId !== undefined ? this.runtime.threads.get(target.runId) : undefined;
		const verb = run?.state === "completed" ? "continue" : run && isLiveThread(run) ? "steer" : "new", what = target.runId !== undefined ? `#${target.runId}` : `${target.agent} run`;
		const title = theme.fg("accent", theme.bold(`${verb} ${what}`)) + theme.fg("dim", SEP + "pick a model"), lines = [...p.search.render(width).map((l) => truncateToWidth(l, width, "…"))];
		const start = Math.max(0, Math.min(p.sel - Math.floor(PAGE_SIZE / 2), p.filtered.length - PAGE_SIZE)), visible = p.filtered.slice(start, start + PAGE_SIZE), blocks: Block[] = [];
		if (!visible.length) lines.push(theme.fg("dim", "  No models match. Clear the search."));
		for (const [i, row] of visible.entries()) {
			const sel = start + i === p.sel, thinking = row.thinking.length ? theme.fg("dim", `(thinking: ${row.thinking.at(-1)})`) : "";
			const startLine = lines.length;
			lines.push(truncateToWidth(`${this.marker(sel)}${sel ? theme.fg("accent", theme.bold(row.label)) : row.label}${thinking ? SEP + thinking : ""}`, width, "…"));
			blocks.push({ startLine, endLine: lines.length - 1 });
		}
		lines.push(theme.fg("dim", `${p.filtered.length ? `${p.sel + 1}/${p.filtered.length}` : "0/0"} · Enter ${verb} · type to filter`));
		return { title, summary: "", lines, blocks, selection: p.sel, count: p.filtered.length, hints: HINTS.picker };
	}
	private renderCard(s: { width: number; title?: string; summary?: string; body: readonly string[]; highlight?: Block; hints: readonly string[]; note?: string }): string[] {
		const theme = this.theme, g = cardGeo(s.width), note = s.note ?? "", paint = (t: string) => theme.bg("toolPendingBg", t), pad = " ".repeat(g.inset), edge = paint(theme.fg("borderAccent", "│"));
		const rows = [paint(borderRow(theme, g.width, true, s.title, s.summary))];
		const footer: string[] = [];
		if (this.s.confirmStop) footer.push(theme.fg("warning", theme.bold(`Press x again to stop #${this.s.confirmStop.runId} · Esc cancel`)));
		else if (this.s.notice) footer.push(theme.fg(this.s.notice.isError ? "error" : "success", oneLine(this.s.notice.text)));
		if (this.s.composer) footer.push(this.s.composer.input.render(g.content)[0] ?? "");
		for (const [idx, line] of ["", ...(s.body.length ? s.body : [""]), ...footer].entries()) {
			const ci = idx - 1, sel = s.highlight !== undefined && ci >= s.highlight.startLine && ci <= s.highlight.endLine, clipped = truncateToWidth(line, g.content, "…"), fill = g.content - visibleWidth(clipped), content = fill > 0 ? clipped + " ".repeat(fill) : clipped;
			rows.push(edge + paint(pad) + (sel ? theme.bg("selectedBg", content) : paint(content)) + paint(pad) + edge);
		}
		const activeHints = this.s.composer ? HINTS.composer : s.hints;
		const hw = Math.max(8, g.width - 10 - visibleWidth(note)), hints = theme.fg("dim", activeHints.find((c) => visibleWidth(c) <= hw) ?? truncateToWidth(activeHints.at(-1) ?? "", hw, "…"));
		return [...rows, paint(borderRow(theme, g.width, false, hints, note ? theme.fg("dim", note) : undefined))];
	}
	private renderDetailCard(m: DetailModel, width: number) {
		const rows = this.rows, max = Math.max(0, m.body.length - rows); this.s.maxScroll = max; this.s.detailScroll = this.s.pinBottom ? max : Math.max(0, Math.min(this.s.detailScroll, max));
		return this.renderCard({ width, title: m.title, summary: m.summary, body: m.body.slice(this.s.detailScroll, this.s.detailScroll + rows), hints: m.hints, note: m.body.length > rows ? `${this.s.detailScroll + 1}-${Math.min(m.body.length, this.s.detailScroll + rows)}/${m.body.length}` : undefined });
	}
	private renderListCard(list: ListModel, width: number) {
		const visible = list.lines.slice(this.s.scroll, this.s.scroll + this.rows), b = list.blocks[list.selection], st = b ? Math.max(0, b.startLine - this.s.scroll) : 0, en = b ? Math.min(visible.length - 1, b.endLine - this.s.scroll) : -1;
		return this.renderCard({ width, title: list.title, summary: list.summary, body: visible, highlight: b && st <= en && st < visible.length ? { startLine: st, endLine: en } : undefined, hints: list.hints, note: list.count > 0 ? `${list.selection + 1}/${list.count}` : undefined });
	}
	render(width: number): string[] {
		if (width <= 0) return [];
		this.lastWidth = width;
		if (this.s.composer) return this.renderCard({ width, title: this.theme.fg("accent", this.theme.bold(`${this.s.composer.kind} · ${this.s.composer.runId !== undefined ? "#" + this.s.composer.runId : this.s.composer.agent}`)), body: [this.theme.fg("dim", "Message:"), ...wrapPlain(this.s.composer.input.getValue() || "(type below)", width - 4)], hints: HINTS.composer });
		if (this.s.picker) return this.renderListCard(this.renderPicker(this.s.picker, cardGeo(width).content), width);
		const cw = cardGeo(width).content, entries = collectPanelRuns(this.runtime, this.store);
		if (this.s.detail?.kind === "run") return this.renderDetailCard(this.renderRunDetail(entries, this.s.detail.runId, cw), width);
		const list = this.renderRunList(entries, cw); this.s.scroll = ensureVisible(this.s.scroll, list.blocks[list.selection], list.lines.length, this.rows);
		return this.renderListCard(list, width);
	}
	private isKey(d: string, k: "esc" | "confirm" | "back" | "up" | "down" | "pgUp" | "pgDn"): boolean {
		return k === "esc" ? this.keys.matches(d, "tui.select.cancel") || matchesKey(d, Key.escape) || d === "\x1b"
			: k === "confirm" ? this.keys.matches(d, "tui.select.confirm") || matchesKey(d, Key.enter) || matchesKey(d, Key.return) || d === "\r" || d === "\n"
			: k === "back" ? matchesKey(d, Key.backspace) || d === "\x7f" || d === "\b"
			: k === "up" ? d === "k" || this.keys.matches(d, "tui.select.up") || matchesKey(d, Key.up)
			: k === "down" ? d === "j" || this.keys.matches(d, "tui.select.down") || matchesKey(d, Key.down)
			: k === "pgUp" ? this.keys.matches(d, "tui.select.pageUp") || matchesKey(d, Key.pageUp) : this.keys.matches(d, "tui.select.pageDown") || matchesKey(d, Key.pageDown);
	}
	private step(cur: number, d: string, page: number, max: number) { return this.isKey(d, "down") ? Math.min(max, cur + 1) : this.isKey(d, "up") ? Math.max(0, cur - 1) : this.isKey(d, "pgDn") ? Math.min(max, cur + page) : this.isKey(d, "pgUp") ? Math.max(0, cur - page) : d === "g" ? 0 : d === "G" ? max : undefined; }
	private setNotice(text: string, isError = false): void { this.s.notice = { text, isError }; if (!this.s.disposed) this.tui.requestRender(); }
	private selectedRunId(): number | undefined {
		if (this.s.detail?.kind === "run") return this.s.detail.runId;
		const entries = collectPanelRuns(this.runtime, this.store);
		return entries[syncSel(entries, this.s.sel, this.s.key, (e) => e.id).index]?.id;
	}
	/** Enter: open the model list for the focused run (or for a new run when nothing is focused). */
	private openPicker(): void {
		if (!this.actions) return;
		const runId = this.selectedRunId(), thread = runId !== undefined ? this.runtime.threads.get(runId) : undefined;
		const target = thread && isAddressableRun(thread) ? { runId, agent: thread.agentName as AgentName } : { agent: "worker" as AgentName };
		const search = new Input({ prompt: "Model: ", placeholder: "type to filter" }); search.focused = this.s.focused;
		const options = this.actions.listModels(target.agent);
		const open = (rows: PickerRow[]) => {
			if (this.s.disposed) return;
			this.s.confirmStop = undefined; this.s.notice = undefined;
			this.s.picker = { rows, filtered: rows, sel: Math.max(0, rows.findIndex((r) => r.value === "default")), search, target };
			this.tui.requestRender();
		};
		if (Array.isArray(options)) open(options); else void Promise.resolve(options).then(open, (e) => this.setNotice(errorMessage(e), true));
	}
	private refilterPicker(): void {
		const p = this.s.picker!, q = p.search.getValue().trim();
		p.filtered = q ? fuzzyFilter(p.rows, q, (r) => r.label) : p.rows; p.sel = Math.max(0, Math.min(p.sel, p.filtered.length - 1));
	}
	/** Pick a model: a completed run continues, a live run steers, and anything else opens a new-run composer. */
	private confirmPicker(): void {
		const p = this.s.picker!, row = p.filtered[p.sel]; if (!row) return;
		this.s.picker = undefined;
		const { runId, agent } = p.target, thread = runId !== undefined ? this.runtime.threads.get(runId) : undefined;
		const pick = row.value === "default" ? {} : { model: row.value, thinking: row.thinking.at(-1) };
		const kind: ComposerState["kind"] = thread?.state === "completed" ? "follow-up" : thread && isLiveThread(thread) ? "steer" : "new";
		this.openComposer({ kind, ...(runId !== undefined ? { runId } : {}), agent, ...pick });
	}
	private openComposer(state: Omit<ComposerState, "input">): void {
		this.s.confirmStop = undefined; this.s.notice = undefined;
		const input = new Input({ prompt: `${state.kind} ${state.runId !== undefined ? "#" + state.runId : state.agent}: `, placeholder: state.kind === "new" ? "describe the task and press Enter" : "type message and press Enter" });
		this.s.composer = { ...state, input }; input.focused = this.s.focused; this.tui.requestRender();
	}
	private submitComposer(c: ComposerState): void {
		const text = c.input.getValue().trim();
		this.s.composer = undefined;
		if (!text) { this.tui.requestRender(); return; }
		if (!this.actions) return;
		const { input: _input, kind, ...rest } = c;
		this.setNotice(kind === "new" ? "Starting…" : `Sending to #${c.runId}…`);
		void this.actions.dispatch({ ...rest, task: text }).then((msg) => this.setNotice(msg || (kind === "new" ? "Started." : `Sent to #${c.runId}.`)), (e) => this.setNotice(errorMessage(e), true));
	}
	private triggerStop(runId: number): void {
		if (this.s.confirmStop?.runId === runId) { this.s.confirmStop = undefined; this.setNotice(`Stopping #${runId}…`); void this.actions?.stopRun(runId).then((msg) => this.setNotice(msg || `Stopped #${runId}.`), (e) => this.setNotice(errorMessage(e), true)); return; }
		this.s.notice = undefined; this.s.confirmStop = { runId }; this.tui.requestRender();
	}
	handleInput(data: string): void {
		if (this.s.composer) {
			if (this.isKey(data, "esc")) { this.s.composer = undefined; this.tui.requestRender(); return; }
			if (this.isKey(data, "confirm")) { this.submitComposer(this.s.composer); return; }
			this.s.composer.input.handleInput(data); this.tui.requestRender(); return;
		}
		if (this.s.picker) {
			const p = this.s.picker, s = data.lastIndexOf(PASTE_START), e = data.lastIndexOf(PASTE_END);
			const paste = (p as { inPaste?: boolean }).inPaste === true;
			if (paste || s !== -1) { (p as { inPaste?: boolean }).inPaste = s > e; this.feedSearch(data); return; }
			if (this.isKey(data, "esc")) { this.s.picker = undefined; this.tui.requestRender(); return; }
			if (this.isKey(data, "confirm")) { this.confirmPicker(); return; }
			const n = p.filtered.length;
			if (this.isKey(data, "up")) { if (n) p.sel = (p.sel - 1 + n) % n; }
			else if (this.isKey(data, "down")) { if (n) p.sel = (p.sel + 1) % n; }
			else if (this.isKey(data, "pgUp")) p.sel = Math.max(0, p.sel - PAGE_SIZE);
			else if (this.isKey(data, "pgDn")) p.sel = Math.max(0, Math.min(n - 1, p.sel + PAGE_SIZE));
			else this.feedSearch(data);
			this.tui.requestRender(); return;
		}
		if (this.s.confirmStop && data !== "x") {
			const wasEsc = this.isKey(data, "esc");
			this.s.confirmStop = undefined;
			if (wasEsc) { this.tui.requestRender(); return; }
		}
		if (data === "x" && this.actions) { const id = this.selectedRunId(); if (id !== undefined) { const t = this.runtime.threads.get(id); if (!t || !isLiveThread(t) || t.lifecycleOperation === "settle") { this.setNotice(`Run #${id} cannot be stopped right now.`, true); return; } this.triggerStop(id); return; } }
		if (this.s.notice) this.s.notice = undefined;
		if (this.s.detail) {
			if (this.isKey(data, "esc") || this.isKey(data, "back") || data === "q") { this.s.detail = undefined; this.s.detailScroll = 0; this.s.pinBottom = false; this.tui.requestRender(); return; }
			if (this.isKey(data, "confirm")) return this.openPicker();
			if (data === "G") { this.s.pinBottom = true; if (this.s.maxScroll === 0) this.render(this.lastWidth); }
			else { const n = this.step(this.s.pinBottom ? this.s.maxScroll : this.s.detailScroll, data, this.rows, Number.MAX_SAFE_INTEGER); if (n !== undefined) { this.s.pinBottom = false; this.s.detailScroll = n; } }
			this.tui.requestRender(); return;
		}
		if (data === "q" || this.isKey(data, "esc")) return this.done(undefined);
		const entries = collectPanelRuns(this.runtime, this.store);
		const sel = syncSel(entries, this.s.sel, this.s.key, (e) => e.id); this.s.sel = sel.index; this.s.key = sel.key;
		if (data === "m" && this.actions) { if (sel.key !== undefined) return this.openPicker(); this.setNotice("No run to message yet; press Enter to start one.", true); return; }
		// Enter opens details when a run exists; with nothing to inspect it starts a new run instead.
		if (this.isKey(data, "confirm")) { if (!entries.length) return this.openPicker(); this.s.detail = { kind: "run", runId: entries[sel.index]!.id }; this.s.detailScroll = 0; this.s.pinBottom = false; this.s.maxScroll = 0; this.tui.requestRender(); return; }
		const next = this.step(sel.index, data, 8, entries.length - 1) ?? sel.index;
		this.s.sel = next; this.s.key = entries[next] ? entries[next]!.id : undefined;
		this.tui.requestRender();
	}
	private feedSearch(data: string): void {
		const p = this.s.picker!, before = p.search.getValue().trim();
		p.search.handleInput(data);
		if (p.search.getValue().trim() !== before) this.refilterPicker();
		this.tui.requestRender();
	}
	invalidate() { this.s.picker?.search.invalidate(); this.s.composer?.input.invalidate(); }
	dispose() { this.s.disposed = true; this.unsubMonitor(); this.ticker.stop(); }
}

/** Open the Alt+S panel as a centered overlay. */
export async function openSubagentsPanel(ctx: Pick<ExtensionContext, "mode" | "ui">, runtime: SubagentsPanelRuntime, actions?: SubagentsPanelActions): Promise<void> {
	if (ctx.mode !== "tui") return;
	await ctx.ui.custom<undefined>((tui, theme, keys, done) => new SubagentsPanelComponent(runtime, tui, theme, keys, done, monitor, actions), { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" }, blocked: { kind: "question", message: "Subagents" } });
}
