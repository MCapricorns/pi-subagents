/** Unified keyboard-driven interactive panel for subagent runs and Swarm mode (Alt+S / /swarm board). */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Focusable, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { isLiveThread, statusDisplayState } from "../agents/roles.ts";
import type { SubagentThread } from "../agents/runtime.ts";
import { cleanDisplayText, createTickTimer, formatDuration, formatElapsed, formatTaskSummary, formatUsage, formatWorktreeStatus, getResultError, getResultOutput, isRunActiveStatus, monitor, oneLine, plural, resolveRunLabels, retainedBadge, RUN_STATE_ORDER, runIconStatus, runPriority, splitRow, statusIcon, statusLabel, summarizeRoleSpend, type MonitorStore, type RunIconStatus, type RunView, type SingleResult, type UsageStats } from "../core/monitor.ts";
import { errorMessage, truncateUtf8Bytes } from "../storage/fs.ts";
import type { IsolationMode } from "../storage/git.ts";
import { countSwarmMemberStates, readAllBoardPostsSince, type BoardPost } from "../swarm/board.ts";
import type { SwarmController, SwarmSnapshot, SwarmVerificationState } from "../swarm/controller.ts";
import { formatRightTelemetry } from "./widget.ts";
import { isAddressableRun } from "./mentions.ts";

const SEP = " · ", TAB_LABELS = ["1 Overview", "2 Board", "3 Members"] as const;
const HINTS = {
	list: ["↑/↓ j/k move · Enter details · PgUp/PgDn · g/G · Esc/q close", "↑/↓ move · Enter details · Esc close", "↑↓ · Enter · Esc"],
	listAct: ["↑/↓ move · Enter details · m message · x stop · Esc/q close", "↑/↓ · Enter · m msg · x stop · Esc", "↑↓ · m · x · Esc"],
	detail: ["↑/↓ j/k scroll · PgUp/PgDn · g/G · Esc back", "↑/↓ scroll · Esc back", "↑↓ · Esc back"],
	detailAct: ["↑/↓ scroll · m message · x stop · Esc back", "↑/↓ · m msg · x stop · Esc back", "↑↓ · m · x · Esc"],
	memberDetailAct: ["↑/↓ scroll · m post · x retire · Esc back", "↑/↓ · m post · x retire · Esc back", "↑↓ · m · x · Esc"],
	swarm: ["Tab/1-3 tabs · ↑/↓ j/k move · Enter details · g/G · Esc/q close", "Tab/1-3 · ↑/↓ · Enter · Esc close", "Tab · ↑↓ · Enter · Esc"],
	swarmAct: ["Tab/1-3 · ↑/↓ · Enter · m post · x retire · Esc/q close", "Tab · ↑↓ · m post · x retire · Esc", "Tab · m · x · Esc"],
	board: ["Tab/1-3 tabs · c channel · ↑/↓ j/k move · Enter details · g/G · Esc/q close", "Tab/1-3 · c channel · ↑/↓ · Enter · Esc", "Tab · c · ↑↓ · Enter · Esc"],
	boardAct: ["Tab/1-3 · c channel · m post · ↑/↓ · Enter · Esc/q close", "Tab · c · m post · ↑↓ · Esc", "Tab · c · m · Esc"],
	composer: ["Enter send · Esc cancel", "Enter · Esc"],
} as const;
const STATUS_COLORS: Record<RunIconStatus, "error" | "warning" | "accent" | "success" | "dim"> = { failed: "error", interrupting: "warning", queued: "warning", running: "accent", done: "success", inactive: "dim" };
const DISPLAY_META: Record<string, { iconStatus: RunIconStatus; priority: number }> = { failed: { iconStatus: "failed", priority: 0 }, stopping: { iconStatus: "interrupting", priority: 1 }, running: { iconStatus: "running", priority: 2 }, settling: { iconStatus: "running", priority: 2 }, queued: { iconStatus: "queued", priority: 3 }, completed: { iconStatus: "done", priority: 4 } };

export interface SubagentsPanelRuntime { threads: ReadonlyMap<number, SubagentThread>; }
export interface SubagentsPanelActions {
	stopRun?: (runId: number) => Promise<string | void>;
	steerRun?: (runId: number, message: string) => Promise<string | void>;
	retireMember?: (memberName: string) => Promise<string | void>;
	postToBoard?: (text: string, channel?: string) => Promise<string | void>;
}
type PanelSwarm = Pick<SwarmController, "isActive" | "getSwarmDir" | "getSnapshot" | "subscribe" | "formatCompactStatus">;
type SwarmMemberView = SwarmSnapshot["members"][number];
type PanelDetail = { kind: "run"; runId: number } | { kind: "post"; seq: number } | { kind: "member"; memberName: string };
type ConfirmStop = { kind: "run"; runId: number; label: string } | { kind: "member"; memberName: string; label: string };
type ComposerState = { kind: "run"; runId: number; input: Input } | { kind: "swarm"; channel?: string; input: Input };
type Block = { startLine: number; endLine: number };
type ListModel = { title: string; summary: string; lines: string[]; blocks: Block[]; selection: number; count: number; hints: readonly string[] };
type DetailModel = { title: string; summary: string; body: string[]; hints: readonly string[] };
type TabSlot = "normal" | "overview" | "board" | "members";
interface PanelRunEntry { id: number; agent: string; task: string; label: string; explicitLabel?: boolean; stateLabel: string; iconStatus: RunIconStatus; priority: number; order: number; model?: string; thinking?: string; isolation?: IsolationMode; integrationStatus?: RunView["integrationStatus"]; integrationApplied?: boolean; cwd?: string; executionCwd?: string; elapsed: string; usage?: UsageStats; activity?: string; recentActivity: string[]; errorMessage?: string; result?: SingleResult; }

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

const shortTime = (t?: string) => (t ? /T(\d{2}:\d{2}:\d{2})/u.exec(t)?.[1] ?? t : undefined);
const memberColor = (s: SwarmMemberView["state"]): "accent" | "error" | "success" | "dim" => (s === "working" || s === "queued" ? "accent" : s === "failed" ? "error" : s === "waiting" ? "success" : "dim");
// Hollow dot for queued members, matching the widget's queued icon.
const memberDot = (s: SwarmMemberView["state"]) => (s === "queued" ? "○" : "●");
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
			id, agent: t?.agentName ?? rv?.agent ?? "subagent", task: t?.task ?? rv?.task ?? "", label: rv?.label ?? "", ...(rv?.explicitLabel ? { explicitLabel: true } : {}),
			...pres, order: pair ? pair.order : fallbackOrder++, model: rv?.model ?? lr?.model, thinking: rv?.thinking ?? lr?.thinking ?? t?.thinkingLevel,
			isolation: rv?.isolation ?? t?.isolation ?? lr?.isolation, integrationStatus: rv?.integrationStatus ?? lr?.integrationStatus, integrationApplied: rv?.integrationApplied ?? lr?.integrationApplied,
			cwd: t?.cwd ?? rv?.cwd, executionCwd: t?.executionCwd, elapsed: rv ? formatElapsed(rv, now) : (t && t.elapsedMs > 0 ? formatDuration(t.elapsedMs) : ""),
			usage: rv?.usage ?? lr?.usage,
			activity: rv?.activity ?? (t?.waitingFor ? "waiting for " + t.waitingFor : undefined), recentActivity: rv?.recentActivity ? [...rv.recentActivity] : [],
			errorMessage: lr ? (getResultError(lr) || (lr.stopReason === "aborted" ? (lr.errorMessage?.trim() || "Subagent was aborted.") : undefined)) : (pres.iconStatus === "failed" ? rv?.activity : undefined), result: lr,
		});
	}
	const labels = resolveRunLabels(entries.map((e) => ({ task: e.task, ...(e.explicitLabel ? { explicitLabel: e.label } : {}), ...(e.cwd ? { cwd: e.cwd } : {}) })));
	entries.forEach((e, i) => { e.label = labels[i] ?? ""; });
	return entries.sort((a, b) => a.priority !== b.priority ? a.priority - b.priority : a.priority < 4 ? a.order - b.order : b.id - a.id);
}

export class SubagentsPanelComponent implements Component, Focusable {
	private tabState: Record<TabSlot, { sel: number; scroll: number }> = { normal: { sel: 0, scroll: 0 }, overview: { sel: 0, scroll: 0 }, board: { sel: 0, scroll: 0 }, members: { sel: 0, scroll: 0 } };
	private keysByKind: { run?: number; post?: number; member?: string } = {};
	private s = { swarmTab: 0 as 0 | 1 | 2, overviewTouched: false, detail: undefined as PanelDetail | undefined, detailScroll: 0, pinBottom: false, maxScroll: 0, channel: undefined as string | undefined, openedInSwarm: false, loadVer: 0, loadedHead: -1, disposed: false, focused: false, confirmStop: undefined as ConfirmStop | undefined, composer: undefined as ComposerState | undefined, notice: undefined as { text: string; isError?: boolean } | undefined };
	private posts: BoardPost[] = [];
	private readonly ticker: ReturnType<typeof createTickTimer>;
	private readonly resultCache = new Map<string, { mtimeMs: number; size: number; preview: FilePreview }>();
	private readonly unsubMonitor: () => void;
	private readonly unsubSwarm: (() => void) | undefined;
	private readonly runtime: SubagentsPanelRuntime; private readonly swarm: PanelSwarm | undefined; private readonly tui: TUI; private readonly theme: Theme; private readonly keys: KeybindingsManager; private readonly done: (value: undefined) => void; private readonly store: MonitorStore; private readonly actions: SubagentsPanelActions | undefined;

	constructor(runtime: SubagentsPanelRuntime, swarm: PanelSwarm | undefined, tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: undefined) => void, store: MonitorStore = monitor, actions?: SubagentsPanelActions) {
		this.runtime = runtime; this.swarm = swarm; this.tui = tui; this.theme = theme; this.keys = keys; this.done = done; this.store = store; this.actions = actions;
		this.ticker = createTickTimer(this.store, () => { if (!this.s.disposed) this.tui.requestRender(); });
		this.unsubMonitor = this.store.subscribe(() => { if (!this.s.disposed) { this.ticker.sync(); this.tui.requestRender(); } });
		this.s.openedInSwarm = Boolean(this.swarm?.isActive());
		this.unsubSwarm = this.swarm?.subscribe(() => {
			if (this.s.disposed) return;
			const nowActive = Boolean(this.swarm?.isActive());
			if (this.s.openedInSwarm && !nowActive) { this.s.openedInSwarm = false; this.posts = []; this.s.loadedHead = -1; this.s.channel = undefined; this.done(undefined); return; }
			if (nowActive) this.s.openedInSwarm = true;
			if ((this.swarm?.getSnapshot().head ?? 0) !== this.s.loadedHead) void this.refreshPosts();
			this.tui.requestRender();
		});
		if (this.s.openedInSwarm) void this.refreshPosts();
		this.ticker.sync();
	}

	async refreshPosts(): Promise<void> {
		const dir = this.swarm?.getSwarmDir(), ver = ++this.s.loadVer;
		if (!dir) { if (!this.s.disposed && ver === this.s.loadVer) { this.posts = []; this.s.loadedHead = -1; } return; }
		this.s.loadedHead = this.swarm?.getSnapshot().head ?? 0;
		try { const { posts } = await readAllBoardPostsSince(dir, 0); if (!this.s.disposed && ver === this.s.loadVer) { this.posts = posts.slice(-400); this.tui.requestRender(); } }
		catch { if (ver === this.s.loadVer) this.s.loadedHead = -1; }
	}
	get focused() { return this.s.focused; }
	set focused(v: boolean) { this.s.focused = v; if (this.s.composer) this.s.composer.input.focused = v; }
	private get footerExtraRows() { return (this.s.composer ? 1 : 0) + (this.s.confirmStop || this.s.notice ? 1 : 0); }
	private get rows() { const r = this.tui.terminal?.rows, base = !r || r <= 0 ? 16 : Math.max(4, Math.min(16, Math.floor((r * 85) / 100) - 4)); return Math.max(2, base - this.footerExtraRows); }
	private marker(sel: boolean) { return sel ? this.theme.fg("accent", this.theme.bold("▸ ")) : "  "; }
	private memberPrefix(m: SwarmMemberView, sel: boolean, tint: boolean) { const c = memberColor(m.state), n = sel ? this.theme.fg("accent", this.theme.bold("@" + m.name)) : tint ? this.theme.fg(c, "@" + m.name) : "@" + m.name; return `${this.marker(sel)}${this.theme.fg(c, memberDot(m.state))} ${n} ${this.theme.fg(c, m.state)}`; }
	private unavailable(heading: string, msg: string, blank = false): DetailModel { return { title: this.theme.fg("accent", this.theme.bold(heading)) + this.theme.fg("dim", SEP + "unavailable"), summary: "", body: [...(blank ? [""] : []), this.theme.fg("dim", msg)], hints: HINTS.detail }; }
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
	private formatVerificationBadge(state?: SwarmVerificationState): string {
		if (!state || state === "none") return "";
		if (state === "verified") return this.theme.fg("success", this.theme.bold(" · ✓ verified"));
		if (state === "verifying") return this.theme.fg("accent", " · ● verifying");
		if (state === "changes_requested") return this.theme.fg("error", this.theme.bold(" · ⚠ changes requested"));
		return this.theme.fg("warning", " · ○ unverified");
	}
	private swarmHeader(snap: SwarmSnapshot) {
		const { working, waiting, failed } = countSwarmMemberStates(snap.members), raw = oneLine(snap.title), heading = raw && raw.toLowerCase() !== "swarm" ? "Swarm · " + raw : "Swarm";
		const badge = snap.done ? this.theme.fg("success", this.theme.bold(" · done")) : this.formatVerificationBadge(snap.verificationState);
		return { title: this.theme.fg("accent", this.theme.bold(heading)) + badge, summary: [`${working} working`, `${waiting} waiting`, failed > 0 ? `${failed} failed` : undefined, `#${snap.head} posts`].filter(Boolean).join(SEP) };
	}
	private visiblePosts() { return this.s.channel ? this.posts.filter((p) => p.channel === this.s.channel) : this.posts; }
	private buildList<T, K extends "run" | "post" | "member">(slot: TabSlot, kind: K, items: readonly T[], keyOf: (i: T) => NonNullable<typeof this.keysByKind[K]>, head: { title: string; summary: string; hints: readonly string[]; emptyLines: string[]; preLines?: string[]; resetScroll?: boolean }, renderItem: (item: T, sel: boolean) => string[]): ListModel {
		const lines = [...(head.preLines ?? [])];
		if (!items.length) { this.tabState[slot].sel = 0; if (head.resetScroll) this.tabState[slot].scroll = 0; if (slot !== "overview") this.keysByKind[kind] = undefined; return { title: head.title, summary: head.summary, lines: [...lines, ...head.emptyLines], blocks: [], selection: 0, count: 0, hints: head.hints }; }
		const s = syncSel(items, this.tabState[slot].sel, this.keysByKind[kind], keyOf); this.tabState[slot].sel = s.index; this.keysByKind[kind] = s.key;
		const blocks = items.map((item, i) => { const startLine = lines.length; lines.push(...renderItem(item, i === s.index)); return { startLine, endLine: lines.length - 1 }; });
		return { title: head.title, summary: head.summary, lines, blocks, selection: s.index, count: items.length, hints: head.hints };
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
	private renderNormalList(entries: readonly PanelRunEntry[], width: number): ListModel {
		const theme = this.theme, parts = RUN_STATE_ORDER.map((s) => [s, entries.filter((e) => e.stateLabel === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`);
		const hasAct = Boolean(this.actions?.steerRun || this.actions?.stopRun);
		const spend = summarizeRoleSpend(entries.map((e) => ({ role: e.agent, model: e.model, usage: e.usage })));
		const preLines = spend.compact ? [theme.fg("dim", `Spend: ${formatTaskSummary(spend.compact, Math.max(12, width - 8), false)}`), ""] : undefined;
		return this.buildList("normal", "run", entries, (e) => e.id, {
			title: theme.fg("accent", theme.bold("Subagents")), summary: !entries.length ? "0 runs" : parts.join(SEP) + (parts.length > 1 ? `${SEP}${entries.length} total` : ""),
			hints: entries.length ? (hasAct ? HINTS.listAct : HINTS.list) : ["Esc/q close"], resetScroll: true, ...(preLines ? { preLines } : {}), emptyLines: [theme.fg("dim", "No subagent runs in this session yet."), theme.fg("dim", "Ask the agent to delegate, then reopen this panel.")],
		}, (e, sel) => {
			const name = e.explicitLabel ? "swarm" : e.agent, right = formatRightTelemetry({ model: e.model, thinking: e.thinking, state: e.stateLabel, elapsed: e.elapsed }, { width, minWideWidth: 52, maxRight: Math.max(20, Math.floor(width * 0.48)), narrowFallback: "tail", theme, stateColor: STATUS_COLORS[e.iconStatus] });
			const row = splitRow(`${this.marker(sel)}${statusIcon(e.iconStatus, theme)} ${theme.fg("dim", "#" + e.id)} ${sel ? theme.fg("accent", theme.bold(name)) : name}${SEP}${e.label || formatTaskSummary(e.task, Math.max(1, width - 22))}`, right, width);
			const badge = retainedBadge(e), detail = e.errorMessage && e.iconStatus === "failed" ? "✗ " + formatTaskSummary(e.errorMessage, Math.max(1, width - 8), false) : e.activity ? "↳ " + formatTaskSummary(e.activity, Math.max(1, width - 8), false) : badge;
			return detail ? [row, theme.fg(e.iconStatus === "failed" && detail.startsWith("✗") ? "error" : "dim", "  " + detail + (badge && detail !== badge ? SEP + badge : ""))] : [row];
		});
	}
	private renderRunDetail(entries: readonly PanelRunEntry[], runId: number, width: number): DetailModel {
		const theme = this.theme, e = entries.find((i) => i.id === runId);
		if (!e) return this.unavailable("#" + runId, "This run is no longer present in the current session.", true);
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
		if (e.errorMessage) { pushSection(body, theme, "Error", width, "error"); body.push(...wrapFg(theme, "error", e.errorMessage, width)); }
		this.pushPatchPreview(body, res?.integrationPatchPath, width);
		this.pushActivityAndOutput(body, e.recentActivity, e.activity, e, width);
		const hasAct = Boolean(this.actions?.steerRun || this.actions?.stopRun);
		return { title: `${statusIcon(e.iconStatus, theme)} ${theme.fg("accent", theme.bold(`#${e.id} ${e.agent}`))}${e.label ? theme.fg("dim", SEP + e.label) : ""}`, summary: [e.stateLabel, e.elapsed].filter(Boolean).join(SEP), body, hints: hasAct ? HINTS.detailAct : HINTS.detail };
	}
	private renderSwarmOverview(snap: SwarmSnapshot, width: number): ListModel {
		const theme = this.theme, header = this.swarmHeader(snap), pre: string[] = [];
		if (snap.goal) pre.push(headingRule(theme, "Goal", width), ...wrapPlain(snap.goal, width, "  "), "");
		if (snap.threads.length) {
			pre.push(headingRule(theme, "Threads", width));
			const byName = new Map(snap.members.map((m) => [m.name, m]));
			for (const t of snap.threads) {
				const tag = t.status ? " " + theme.fg(t.status === "done" ? "success" : t.status === "blocked" ? "error" : t.status === "verifying" ? "warning" : "dim", `[${t.status}]`) : "";
				const roster = t.members.map((n) => { const m = byName.get(n); return (m ? theme.fg(memberColor(m.state), memberDot(m.state)) : "") + theme.fg("dim", "@" + oneLine(n)); }).join(" ");
				pre.push(...wrapTextWithAnsi(`${theme.fg("accent", theme.bold(oneLine(t.id)))}${tag} ${oneLine(t.title)}${roster ? "  " + roster : ""}`, Math.max(1, width - 4)).map((p, i) => (i === 0 ? "  " : "    ") + p));
				if (t.goal) pre.push(...wrapFg(theme, "dim", t.goal, width, "    "));
			}
			pre.push("");
		}
		pre.push(headingRule(theme, "Channels", width));
		for (const [name, meta] of Object.entries(snap.channels)) {
			const subs = snap.members.filter((m) => m.state !== "retired" && m.channels.includes(name)).map((m) => "@" + m.name);
			const flags = [meta.archived && "archived", meta.topic && oneLine(meta.topic)].filter(Boolean).join(SEP);
			pre.push(`  ${theme.fg("accent", "#" + name)}${flags ? theme.fg("dim", ` (${flags})`) : ""}${theme.fg("dim", "  " + (subs.length ? subs.join(" ") : "coordinator only"))}`);
		}
		if (snap.spend?.rows.length) {
			pre.push("", headingRule(theme, "Spend", width));
			for (const r of snap.spend.rows) pre.push(`  ${theme.bold(r.role)}${r.model ? theme.fg("dim", ` (${r.model})`) : ""}  ${theme.fg("dim", `${plural(r.runs, "run")} · ${formatUsage(r.usage)}`)}`);
		}
		pre.push("", headingRule(theme, "Roster", width));
		const hasAct = Boolean(this.actions?.postToBoard || this.actions?.retireMember);
		return this.buildList("overview", "member", snap.members, (m) => m.name, { ...header, hints: hasAct ? HINTS.swarmAct : HINTS.swarm, preLines: pre, emptyLines: [theme.fg("dim", "  No swarm members added yet.")] }, (m, sel) => {
			const detail = [m.role, m.model, m.activity && oneLine(m.activity)].filter(Boolean).join(SEP);
			return [`${this.memberPrefix(m, sel, false)}${detail ? theme.fg("dim", SEP + detail) : ""}`];
		});
	}
	private renderSwarmBoard(snap: SwarmSnapshot, width: number): ListModel {
		const theme = this.theme, header = this.swarmHeader(snap), hasPost = Boolean(this.actions?.postToBoard);
		const hints = Object.keys(snap.channels).length > 1 ? (hasPost ? HINTS.boardAct : HINTS.board) : (hasPost ? HINTS.swarmAct : HINTS.swarm);
		return this.buildList("board", "post", this.visiblePosts(), (p) => p.seq, {
			title: header.title + (this.s.channel ? theme.fg("accent", ` [#${this.s.channel}]`) : ""), summary: header.summary, hints,
			emptyLines: [theme.fg("dim", this.s.channel ? `No board posts in #${this.s.channel} yet.` : "No board posts yet.")],
		}, (p, sel) => {
			const time = shortTime(p.time) ?? "", budget = Math.max(8, width - visibleWidth(`#${p.seq} #${p.channel} @${p.from}`) - 6 - visibleWidth(time));
			const meta = `${theme.fg("dim", "#" + p.seq)} ${theme.fg("accent", "#" + p.channel)} ${sel ? theme.fg("accent", theme.bold("@" + p.from)) : theme.bold("@" + p.from)}`;
			return [splitRow(`${this.marker(sel)}${meta}  ${formatTaskSummary(p.text, budget, false)}`, theme.fg("dim", time), width)];
		});
	}
	private renderSwarmMembers(snap: SwarmSnapshot, width: number): ListModel {
		const theme = this.theme, header = this.swarmHeader(snap), hasAct = Boolean(this.actions?.postToBoard || this.actions?.retireMember);
		return this.buildList("members", "member", snap.members, (m) => m.name, { ...header, hints: hasAct ? HINTS.swarmAct : HINTS.swarm, emptyLines: [theme.fg("dim", "No swarm members yet.")] }, (m, sel) => {
			const meta = [m.role, m.model ?? "default", m.thinking && "think:" + m.thinking].filter(Boolean).join(SEP);
			const row = splitRow(`${this.memberPrefix(m, sel, true)}${theme.fg("dim", SEP + meta)}`, m.unread > 0 ? theme.fg("warning", "✉ " + m.unread) : theme.fg("dim", m.isolation), width);
			const sub = m.lastError ? theme.fg("error", "  ✗ " + formatTaskSummary(m.lastError, Math.max(8, width - 6), false)) : m.activity ? theme.fg("dim", "  ↳ " + formatTaskSummary(m.activity, Math.max(8, width - 6), false)) : undefined;
			return sub ? [row, sub] : [row];
		});
	}
	private renderPostDetail(seq: number, width: number): DetailModel {
		const theme = this.theme, p = this.posts.find((i) => i.seq === seq);
		if (!p) return this.unavailable("Post #" + seq, `Board post #${seq} is no longer loaded.`);
		const mentions = [...p.mentions.map((m) => "@" + m), ...p.channelMentions.map((c) => "@#" + c), ...(p.all ? ["@all"] : [])], body: string[] = [];
		pushMetaLines(body, theme, width, [["Channel", `${theme.fg("accent", "#" + oneLine(p.channel))}${theme.fg("dim", SEP)}${theme.bold("From: ")}@${oneLine(p.from)}`], ...(p.time ? [["Time", theme.fg("dim", oneLine(p.time))] as [string, string]] : []), ["Mentions", mentions.length ? theme.fg("accent", oneLine(mentions.join(", "))) : theme.fg("dim", "(none)")]], true);
		pushSection(body, theme, "Message", width); body.push(...wrapPlain(p.text, width, "  "));
		return { title: theme.fg("accent", theme.bold("Post #" + p.seq)) + theme.fg("dim", ` · #${oneLine(p.channel)} · @${oneLine(p.from)}`), summary: oneLine(shortTime(p.time) ?? ""), body, hints: HINTS.detail };
	}
	private renderMemberDetail(snap: SwarmSnapshot, name: string, width: number): DetailModel {
		const theme = this.theme, m = snap.members.find((x) => x.name === name);
		if (!m) return this.unavailable("Member @" + name, `Member @${name} is no longer in this swarm.`);
		const runId = m.runId, lt = runId !== undefined ? this.runtime.threads.get(runId) : undefined, lv = runId !== undefined ? this.store.findRun(runId) : undefined;
		const le = runId !== undefined ? collectPanelRuns(this.runtime, this.store).find((i) => i.id === runId) : undefined;
		const wt = le?.integrationStatus ? formatWorktreeStatus(le.integrationStatus, le.result?.integrationApplied) : undefined, usage = le?.usage ? formatUsage(le.usage) : "", body: string[] = [];
		pushMetaLines(body, theme, width, [
			["Role", `${m.role}${theme.fg("dim", SEP)}${theme.bold("Isolation: ")}${wt && wt !== m.isolation ? `${m.isolation} (${wt})` : m.isolation}`],
			["Model", [m.model ?? "default", m.thinking && "think:" + m.thinking].filter(Boolean).join(SEP)],
			...(usage ? [["Usage", theme.fg("dim", usage)] as [string, string]] : []),
			["Channels", m.channels.length ? m.channels.map((c) => "#" + c).join(" ") : "#main"],
			["Cursors", theme.fg("dim", `read:#${m.lastReadSeq} · post:#${m.lastPostSeq} · unread:${m.unread}${m.deferredPosts ? ` · held:${m.deferredPosts}` : ""}`)],
		], true);
		if (m.cwd) body.push(...wrapPlain("Directory: " + m.cwd, width, "  "));
		if (runId !== undefined) body.push(`  ${theme.bold("Latest run: ")}#${runId}${theme.fg("dim", SEP + (le ? [le.stateLabel, le.elapsed].filter(Boolean).join(SEP) : m.state))}`);
		if (m.lastError) { pushSection(body, theme, "Error", width, "error"); body.push(...wrapFg(theme, "error", m.lastError, width)); }
		const brief = m.brief || lt?.task; if (brief) { pushSection(body, theme, "Brief", width); body.push(...wrapPlain(brief, width, "  ")); }
		if (lt || lv || m.activity) { pushRecoveryLines(body, theme, width, le?.result, lt?.cwd, lt?.executionCwd); this.pushPatchPreview(body, le?.result?.integrationPatchPath, width); this.pushActivityAndOutput(body, lv?.recentActivity, lv?.activity ?? m.activity, le, width); }
		const authored = this.posts.filter((p) => p.from === m.name).slice(-10);
		pushSection(body, theme, "Recent Board Posts", width);
		if (!authored.length) body.push(theme.fg("dim", "  (no posts authored yet)"));
		else for (const p of authored) { body.push(`  ${theme.fg("dim", "#" + p.seq)} ${theme.fg("accent", "#" + oneLine(p.channel))}${p.time ? theme.fg("dim", ` (${oneLine(p.time)})`) : ""}`); body.push(...wrapPlain(p.text, width, "    ")); }
		const hasAct = Boolean(this.actions?.postToBoard || this.actions?.retireMember);
		return { title: `${theme.fg(memberColor(m.state), memberDot(m.state))} ${theme.fg("accent", theme.bold("Member @" + m.name))}`, summary: m.role + SEP + m.state, body, hints: hasAct ? HINTS.memberDetailAct : HINTS.detail };
	}

	private renderCard(s: { width: number; title?: string; summary?: string; body: readonly string[]; highlight?: Block; hints: readonly string[]; note?: string }): string[] {
		const theme = this.theme, g = cardGeo(s.width), note = s.note ?? "", paint = (t: string) => theme.bg("toolPendingBg", t), pad = " ".repeat(g.inset), edge = paint(theme.fg("borderAccent", "│"));
		const rows = [paint(borderRow(theme, g.width, true, s.title, s.summary))];
		const footer: string[] = [];
		if (this.s.confirmStop) footer.push(theme.fg("warning", theme.bold(`Press x again to ${this.s.confirmStop.kind === "run" ? "stop" : "retire"} ${this.s.confirmStop.label} · Esc cancel`)));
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
	private renderListCard(list: ListModel, scroll: number, prefix: readonly string[], width: number) {
		const visible = list.lines.slice(scroll, scroll + this.rows), b = list.blocks[list.selection], st = b ? Math.max(0, b.startLine - scroll) : 0, en = b ? Math.min(visible.length - 1, b.endLine - scroll) : -1;
		return this.renderCard({ width, title: list.title, summary: list.summary, body: [...prefix, ...visible], highlight: b && st <= en && st < visible.length ? { startLine: st + prefix.length, endLine: en + prefix.length } : undefined, hints: list.hints, note: list.count > 0 ? `${list.selection + 1}/${list.count}` : undefined });
	}
	render(width: number): string[] {
		if (width <= 0) return [];
		const cw = cardGeo(width).content;
		if (!this.swarm?.isActive()) {
			if (this.s.detail && this.s.detail.kind !== "run") this.closeDetail();
			const entries = collectPanelRuns(this.runtime, this.store);
			if (this.s.detail?.kind === "run") return this.renderDetailCard(this.renderRunDetail(entries, this.s.detail.runId, cw), width);
			const list = this.renderNormalList(entries, cw); this.tabState.normal.scroll = ensureVisible(this.tabState.normal.scroll, list.blocks[list.selection], list.lines.length, this.rows);
			return this.renderListCard(list, this.tabState.normal.scroll, [], width);
		}
		const snap = this.swarm.getSnapshot();
		if (this.s.detail?.kind === "post") return this.renderDetailCard(this.renderPostDetail(this.s.detail.seq, cw), width);
		if (this.s.detail?.kind === "member") return this.renderDetailCard(this.renderMemberDetail(snap, this.s.detail.memberName, cw), width);
		if (this.s.detail?.kind === "run") this.closeDetail();
		const tabs = TAB_LABELS.map((l, i) => i === this.s.swarmTab ? this.theme.bg("selectedBg", this.theme.fg("accent", this.theme.bold(` ${l} `))) : this.theme.fg("dim", ` ${l} `)).join(" ");
		const slot: TabSlot = this.s.swarmTab === 0 ? "overview" : this.s.swarmTab === 1 ? "board" : "members";
		const list = slot === "overview" ? this.renderSwarmOverview(snap, cw) : slot === "board" ? this.renderSwarmBoard(snap, cw) : this.renderSwarmMembers(snap, cw);
		this.tabState[slot].scroll = slot === "overview" && !(list.count > 0 && this.s.overviewTouched) ? clampScroll(this.tabState.overview.scroll, list.lines.length, this.rows) : ensureVisible(this.tabState[slot].scroll, list.blocks[list.selection], list.lines.length, this.rows);
		return this.renderListCard(list, this.tabState[slot].scroll, [tabs], width);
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
	private closeDetail() { this.s.detail = undefined; this.s.detailScroll = 0; this.s.pinBottom = false; }
	private navigate<T, K extends "run" | "post" | "member">(items: readonly T[], slot: TabSlot, kind: K, keyOf: (i: T) => NonNullable<typeof this.keysByKind[K]>, open: (i: T) => PanelDetail, data: string): void {
		const st = this.tabState[slot];
		if (!items.length) { if (slot === "overview") { st.scroll = this.step(st.scroll, data, this.rows, Number.MAX_SAFE_INTEGER) ?? st.scroll; this.tui.requestRender(); } return; }
		const s = syncSel(items, st.sel, this.keysByKind[kind], keyOf); st.sel = s.index;
		if (this.isKey(data, "confirm")) { const it = items[s.index]; if (it) { this.keysByKind[kind] = keyOf(it); this.s.detail = open(it); this.s.detailScroll = 0; this.s.pinBottom = false; this.s.maxScroll = 0; } }
		else if (slot === "overview" && this.isKey(data, "up") && st.sel === 0) { this.s.overviewTouched = false; st.scroll = Math.max(0, st.scroll - 1); }
		else if (slot === "overview" && data === "g") { this.s.overviewTouched = false; st.sel = 0; st.scroll = 0; }
		else { const next = this.step(s.index, data, 8, items.length - 1) ?? s.index; if (slot === "overview" && (next !== s.index || this.isKey(data, "down") || this.isKey(data, "pgDn") || data === "G")) this.s.overviewTouched = true; st.sel = next; this.keysByKind[kind] = items[next] ? keyOf(items[next]!) : undefined; }
		this.tui.requestRender();
	}
	private setNotice(text: string, isError = false): void { this.s.notice = { text, isError }; if (!this.s.disposed) this.tui.requestRender(); }
	private openComposer(state: ComposerState, prefill = ""): void {
		this.s.confirmStop = undefined; this.s.notice = undefined;
		state.input.focused = this.s.focused;
		if (prefill) state.input.handleInput(prefill);
		this.s.composer = state; this.tui.requestRender();
	}
	private submitComposer(c: ComposerState): void {
		const text = c.input.getValue().trim();
		this.s.composer = undefined;
		if (!text) { this.tui.requestRender(); return; }
		if (c.kind === "run") {
			if (!this.actions?.steerRun) return;
			this.setNotice(`Sending to #${c.runId}…`);
			void this.actions.steerRun(c.runId, text).then((msg) => this.setNotice(msg || `Sent message to #${c.runId}.`), (e) => this.setNotice(errorMessage(e), true));
		} else {
			if (!this.actions?.postToBoard) return;
			this.setNotice("Posting to Swarm board…");
			void this.actions.postToBoard(text, c.channel).then((msg) => { this.setNotice(msg || "Posted to Swarm board."); void this.refreshPosts(); }, (e) => this.setNotice(errorMessage(e), true));
		}
	}
	private triggerStopOrRetire(target: ConfirmStop): void {
		const cur = this.s.confirmStop;
		if (cur && cur.kind === target.kind && (cur.kind === "run" ? cur.runId === (target as { runId: number }).runId : cur.memberName === (target as { memberName: string }).memberName)) {
			this.s.confirmStop = undefined;
			if (target.kind === "run") {
				this.setNotice(`Stopping ${target.label}…`);
				void this.actions?.stopRun?.(target.runId).then((msg) => this.setNotice(msg || `Stopped ${target.label}.`), (e) => this.setNotice(errorMessage(e), true));
			} else {
				this.setNotice(`Retiring ${target.label}…`);
				void this.actions?.retireMember?.(target.memberName).then((msg) => this.setNotice(msg || `Retired ${target.label}.`), (e) => this.setNotice(errorMessage(e), true));
			}
			return;
		}
		this.s.notice = undefined; this.s.confirmStop = target; this.tui.requestRender();
	}
	private handleActionKey(data: string): boolean {
		if (!this.actions) return false;
		if (!this.swarm?.isActive()) {
			const entries = collectPanelRuns(this.runtime, this.store);
			const runId = this.s.detail?.kind === "run" ? this.s.detail.runId : entries[syncSel(entries, this.tabState.normal.sel, this.keysByKind.run, (e) => e.id).index]?.id;
			if (runId === undefined) return false;
			const thread = this.runtime.threads.get(runId);
			if (data === "x" && this.actions.stopRun) {
				if (!thread || !isLiveThread(thread) || thread.lifecycleOperation === "settle") { this.setNotice(`Run #${runId} cannot be stopped right now.`, true); return true; }
				this.triggerStopOrRetire({ kind: "run", runId, label: `#${runId}` }); return true;
			}
			if (data === "m" && this.actions.steerRun) {
				if (!thread || !isAddressableRun(thread)) { this.setNotice(`Run #${runId} cannot accept a message right now.`, true); return true; }
				const prompt = thread.state === "completed" ? `Follow-up #${runId}: ` : `Steer #${runId}: `;
				this.openComposer({ kind: "run", runId, input: new Input({ prompt, placeholder: "type message and press Enter" }) }); return true;
			}
			return false;
		}
		const snap = this.swarm.getSnapshot(), curDetail = this.s.detail;
		const selectedMember = curDetail?.kind === "member" ? snap.members.find((m) => m.name === curDetail.memberName)
			: this.s.swarmTab !== 1 ? snap.members[syncSel(snap.members, this.tabState[this.s.swarmTab === 0 ? "overview" : "members"].sel, this.keysByKind.member, (m) => m.name).index] : undefined;
		if (data === "x" && this.actions.retireMember && selectedMember) {
			if (selectedMember.state === "retired") { this.setNotice(`@${selectedMember.name} is already retired.`, true); return true; }
			this.triggerStopOrRetire({ kind: "member", memberName: selectedMember.name, label: `@${selectedMember.name}` }); return true;
		}
		if (data === "m" && this.actions.postToBoard) {
			const ch = this.s.swarmTab === 1 ? this.s.channel : undefined;
			const prefill = selectedMember && selectedMember.state !== "retired" ? `@${selectedMember.name} ` : "";
			this.openComposer({ kind: "swarm", channel: ch, input: new Input({ prompt: `Post${ch ? ` #${ch}` : ""}: `, placeholder: "@member message" }) }, prefill); return true;
		}
		return false;
	}
	handleInput(data: string): void {
		if (this.s.composer) {
			if (this.isKey(data, "esc")) { this.s.composer = undefined; this.tui.requestRender(); return; }
			if (this.isKey(data, "confirm")) { this.submitComposer(this.s.composer); return; }
			this.s.composer.input.handleInput(data); this.tui.requestRender(); return;
		}
		if (this.s.confirmStop && data !== "x") {
			const wasEsc = this.isKey(data, "esc");
			this.s.confirmStop = undefined;
			if (wasEsc) { this.tui.requestRender(); return; }
		}
		if (data === "m" || data === "x") { if (this.handleActionKey(data)) return; }
		if (this.s.notice) this.s.notice = undefined;
		if (this.s.detail) {
			if (this.isKey(data, "esc") || this.isKey(data, "back") || data === "q") { this.closeDetail(); this.tui.requestRender(); return; }
			if (data === "G") this.s.pinBottom = true;
			else { const n = this.step(this.s.pinBottom ? this.s.maxScroll : this.s.detailScroll, data, this.rows, Number.MAX_SAFE_INTEGER); if (n !== undefined) { this.s.pinBottom = false; this.s.detailScroll = n; } }
			this.tui.requestRender(); return;
		}
		if (data === "q" || this.isKey(data, "esc")) return this.done(undefined);
		if (!this.swarm?.isActive()) return this.navigate(collectPanelRuns(this.runtime, this.store), "normal", "run", (e) => e.id, (e) => ({ kind: "run", runId: e.id }), data);
		const setTab = (next: number) => { this.s.swarmTab = (((next % 3) + 3) % 3) as 0 | 1 | 2; if (this.s.swarmTab === 0) this.s.overviewTouched = false; this.tui.requestRender(); };
		if (data === "\t" || matchesKey(data, Key.tab)) return setTab(this.s.swarmTab + 1);
		if (matchesKey(data, Key.shift("tab"))) return setTab(this.s.swarmTab - 1);
		if (data === "1" || data === "2" || data === "3") return setTab(Number(data) - 1);
		const snap = this.swarm.getSnapshot();
		if (this.s.swarmTab === 1 && data === "c") { const names = Object.keys(snap.channels); if (names.length > 1) { const order = [undefined, ...names]; this.s.channel = order[(order.indexOf(this.s.channel) + 1) % order.length]; this.tabState.board = { sel: 0, scroll: 0 }; this.keysByKind.post = undefined; this.tui.requestRender(); } return; }
		if (this.s.swarmTab === 1) return this.navigate(this.visiblePosts(), "board", "post", (p) => p.seq, (p) => ({ kind: "post", seq: p.seq }), data);
		this.navigate(snap.members, this.s.swarmTab === 0 ? "overview" : "members", "member", (m) => m.name, (m) => ({ kind: "member", memberName: m.name }), data);
	}
	invalidate(): void { this.s.composer?.input.invalidate(); }
	dispose(): void { if (!this.s.disposed) { this.s.disposed = true; this.unsubMonitor(); this.unsubSwarm?.(); this.resultCache.clear(); this.ticker.stop(); } }
}

/** Open the unified interactive subagents / swarm panel in TUI mode, or notify a compact summary otherwise. */
export async function openSubagentsPanel(ctx: Pick<ExtensionContext, "mode" | "ui">, runtime: SubagentsPanelRuntime, swarm?: PanelSwarm, actions?: SubagentsPanelActions): Promise<void> {
	if (ctx.mode !== "tui") {
		if (swarm?.isActive()) return void ctx.ui.notify(swarm.formatCompactStatus(), "info");
		const entries = collectPanelRuns(runtime, monitor);
		if (!entries.length) return void ctx.ui.notify("No subagent runs in this session yet.", "info");
		return void ctx.ui.notify(`Subagents (${entries.length} ${entries.length === 1 ? "run" : "runs"}): ${entries.slice(0, 8).map((e) => `#${e.id} ${e.agent} (${e.stateLabel})`).join(SEP)}${entries.length > 8 ? ` · +${entries.length - 8} more` : ""}`, "info");
	}
	await ctx.ui.custom<undefined>((tui, theme, keys, done) => new SubagentsPanelComponent(runtime, swarm, tui, theme, keys, done, monitor, actions), { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" }, blocked: { kind: "question", message: swarm?.isActive() ? "Swarm board" : "Subagents panel" } });
}
export async function openSwarmBoardOverlay(ctx: Pick<ExtensionContext, "mode" | "ui">, runtime: SubagentsPanelRuntime, controller: SwarmController, actions?: SubagentsPanelActions): Promise<void> {
	if (!controller.isActive()) return void ctx.ui.notify("Swarm mode is not active. Start one with /swarm <goal>.", "info");
	await openSubagentsPanel(ctx, runtime, controller, actions);
}
