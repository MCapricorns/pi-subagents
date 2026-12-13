/** Live run store, canonical result types/helpers, ANSI/CJK-safe label disambiguation, redaction, and completion formatting. */
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { errorMessage, writeResultArtifact } from "../storage/fs.ts";
import type { IsolationMode, WorktreeFinalizationStatus } from "../storage/git.ts";
import { DEFAULT_MAX_RESULT_LINES } from "./config.ts";

export interface UsageStats { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number; turns: number }
export interface RunResult {
	agent: string; task: string; exitCode: number; messages: Message[]; referencedFiles?: string[];
	stderr: string; usage: UsageStats; model?: string; thinking?: string; stopReason?: string; errorMessage?: string;
	dispatchFailed?: boolean; activityObserved?: boolean; idleTimedOut?: boolean; failedTools?: Array<{ toolName: string; error: string }>;
	sessionId?: string; sessionDir?: string; resultFile?: string; projectCwd?: string; runId?: number;
	isolation?: IsolationMode; isolationNote?: string; integrationStatus?: "pending" | WorktreeFinalizationStatus;
	integrationApplied?: boolean; integrationError?: string; integrationWorktreePath?: string; integrationPatchPath?: string;
}
export type SingleResult = RunResult;
export interface SubagentDetails { mode: "single" | "parallel"; results: SingleResult[]; awaited?: boolean; backgroundIds?: number[] }
export type RunStatus = "queued" | "running" | "interrupting" | "done" | "failed";
export type RunIconStatus = RunStatus | "inactive";
export type RunIntegrationStatus = "pending" | "finalizing" | WorktreeFinalizationStatus;
export interface RunView {
	id: number; agent: string; task: string; label?: string; explicitLabel?: boolean; cwd?: string;
	model?: string; thinking?: string; isolation?: IsolationMode; integrationStatus?: RunIntegrationStatus; integrationApplied?: boolean;
	status: RunStatus; usage: UsageStats; activity?: string; recentActivity?: string[];
	startedAt?: number; activeSince?: number; elapsedMs: number; endedAt?: number;
}

export const emptyUsage = (): UsageStats => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 });
export const RESULT_LINE_CHARS = 100;
export const RUN_STATE_ORDER = ["failed", "stopping", "running", "applying", "settling", "starting", "queued", "completed", "stopped"] as const;
export const isRunActiveStatus = (s: RunStatus): boolean => s === "queued" || s === "running" || s === "interrupting";
export const runPriority = (s: RunIconStatus): number => (s === "failed" ? 0 : s === "interrupting" ? 1 : s === "running" ? 2 : s === "queued" ? 3 : 4);
export const runIconStatus = (r: RunView): RunIconStatus => (statusLabel(r) === "applying" ? "running" : r.status);
export const retainedBadge = (r: { isolation?: IsolationMode; integrationStatus?: RunIntegrationStatus; integrationApplied?: boolean }): string | undefined =>
	r.isolation === "worktree" && r.integrationStatus === "retained" ? (r.integrationApplied ? "cleanup failed" : "apply failed") : undefined;

export function createTickTimer(store: Pick<MonitorStore, "getRuns">, onTick: () => void): { sync(): void; stop(): void } {
	let timer: ReturnType<typeof setInterval> | undefined;
	const stop = () => { if (timer) clearInterval(timer); timer = undefined; };
	return {
		sync() {
			const on = store.getRuns().some((r) => isRunActiveStatus(r.status) && r.status !== "queued" && (r.activeSince !== undefined || (r.startedAt !== undefined && r.endedAt === undefined)));
			if (on && !timer) { timer = setInterval(onTick, 1_000); timer.unref?.(); } else if (!on) stop();
		},
		stop,
	};
}

// --- Result inspection & builders ---
const lastAssistant = (msgs: Message[]) => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role === "assistant") return msgs[i] as Extract<Message, { role: "assistant" }>; return undefined; };
function getFinalOutput(msgs: Message[]): string {
	for (let i = msgs.length - 1; i >= 0; i--) {
		const m = msgs[i];
		if (m?.role !== "assistant") continue;
		const t = m.content.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text] : []));
		if (t.length) return t.join("\n\n");
	}
	return "";
}
export const isFailedResult = (r: SingleResult): boolean => r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted";
export function isModelLevelFailure(r: SingleResult): boolean {
	if (!isFailedResult(r) || r.stopReason === "aborted" || r.dispatchFailed || r.integrationStatus === "retained") return false;
	if (r.idleTimedOut) return true;
	const last = lastAssistant(r.messages);
	return last ? last.stopReason === "error" : (r.failedTools?.length ?? 0) === 0 && r.activityObserved === true;
}
export const getResultError = (r: SingleResult): string | undefined => r.exitCode === -1 || !isFailedResult(r) ? undefined
	: r.errorMessage?.trim() || lastAssistant(r.messages)?.errorMessage?.trim() || r.stderr.trim()
		|| (r.stopReason === "aborted" ? "Subagent was aborted." : `Subagent failed (exit code ${r.exitCode}${r.stopReason ? `, stop reason ${r.stopReason}` : ""}); no failure reason was recorded.`);
export const getResultOutput = (r: SingleResult): string => { const e = getResultError(r), o = getFinalOutput(r.messages); return e && o ? `${e}\n\n--- Partial output ---\n${o}` : e || o || "(no output)"; };
export const queuedResult = (agent: { name: string; model?: string }, task: string, thinking?: string): SingleResult =>
	({ agent: agent.name, task, exitCode: -1, messages: [], stderr: "", usage: emptyUsage(), model: agent.model, ...(thinking ? { thinking } : {}) });
export const failedStartResult = (agentName: string, task: string, message: string): SingleResult =>
	({ agent: agentName, task, exitCode: 1, messages: [], stderr: message, usage: emptyUsage(), errorMessage: message, dispatchFailed: true });
export const dispatchFailedResult = (agent: { name: string; model?: string }, task: string, error: unknown, thinking?: string): SingleResult =>
	({ ...queuedResult(agent, task, thinking), exitCode: 1, stderr: errorMessage(error), stopReason: "error", errorMessage: errorMessage(error), dispatchFailed: true });

// --- Text sanitization, width helpers, and label disambiguation ---
const ELLIPSIS = "…", ELLIPSIS_W = visibleWidth(ELLIPSIS);
const INVISIBLE_RE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFE00-\uFE0E\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (t: string): string[] => [...segmenter.segment(t)].map((s) => s.segment);
export const cleanDisplayText = (t: string): string => stripVTControlCharacters(t).replace(INVISIBLE_RE, "");
export const oneLine = (t: string): string => cleanDisplayText(t).replace(/\s+/g, " ").trim();
const firstLine = (t: string): string => { for (const r of cleanDisplayText(t).split(/\r\n?|\n/u)) { const l = r.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/u, "").replace(/\s+/gu, " ").trim(); if (l) return l; } return ""; };

export function splitRow(left: string, right: string, width: number, minLeft = Math.min(24, Math.ceil(width / 2))): string {
	const budget = width - visibleWidth(right) - 2;
	if (!right || budget < minLeft) return truncateToWidth(left, width, ELLIPSIS);
	const clipped = truncateToWidth(left, budget, ELLIPSIS);
	return clipped + " ".repeat(Math.max(2, width - visibleWidth(clipped) - visibleWidth(right))) + right;
}
function sliceByWidth(segs: readonly string[], maxW: number, fromEnd = false): string {
	let w = 0; const out: string[] = [];
	for (let i = 0; i < segs.length; i++) { const s = segs[fromEnd ? segs.length - 1 - i : i]!, sw = visibleWidth(s); if (w + sw > maxW) break; out.push(s); w += sw; }
	return (fromEnd ? out.reverse() : out).join("");
}
function truncateHeadTail(text: string, maxW: number): string {
	if (visibleWidth(text) <= maxW) return text;
	const segs = graphemes(text), tail = Math.max(8, Math.min(28, Math.round(maxW * 0.35))), head = maxW - ELLIPSIS_W - tail;
	return head <= 0 ? ELLIPSIS + sliceByWidth(segs, Math.max(0, maxW - ELLIPSIS_W), true) : sliceByWidth(segs, head) + ELLIPSIS + sliceByWidth(segs, tail, true);
}
const truncateTail = (t: string, maxW: number) => (visibleWidth(t) <= maxW ? t : sliceByWidth(graphemes(t), Math.max(0, maxW - ELLIPSIS_W)).trimEnd() + ELLIPSIS);
const shrinkRunLabel = (t: string, maxW: number): string => maxW <= 0 ? "" : visibleWidth(t) <= maxW ? t : /[\\/]/u.test(t) && !/\s/u.test(t) ? ELLIPSIS + sliceByWidth(graphemes(t), Math.max(0, maxW - ELLIPSIS_W), true) : truncateHeadTail(t, maxW);

type FragKind = "file" | "rootFile" | "dir" | "quoted" | "symbol" | "compound" | "rootDir";
type KeyFrag = { text: string; index: number; kind: FragKind };
const FRAG_RANK: Readonly<Record<FragKind, number>> = { file: 0, rootFile: 1, dir: 1, quoted: 2, symbol: 2, compound: 3, rootDir: 4 };
const STOPWORDS = new Set("self-contained read-only write-only auto-fix re-review one-line pre-commit".split(" "));
const DIR_ROOTS = new Set("api app assets bin build cli cmd components config controllers core crates dist docs examples fixtures include internal lib libs models modules packages pages pkg public routes scripts sdk services skills src test tests tools utils views web workflows".split(" "));
const FILE_EXTS = new Set("astro bash bat c cc cfg cjs clj cmake cmd conf cpp cs css csv cxx dart env erl ex exs go gql gradle graphql groovy h hpp hs htm html ini java jl js json jsonc jsx kt kts less lock log lua m md mdx mjs mk mm php pl proto ps1 py r rb rs sass scala scss sh sql svelte svg swift tf toml ts tsx txt vue xml yaml yml zsh".split(" "));
const ROOT_FILES = new Set(".editorconfig .gitignore .npmrc agents.md changelog.md claude.md copilot-instructions.md gemini.md jsconfig.json license makefile package-lock.json package.json pnpm-lock.yaml readme.md tsconfig.json yarn.lock".split(" "));
const PATH_RES = [/(?<![A-Za-z0-9_.-])[A-Za-z]:[\\/][^\s"'`()<>|*?[\]{},;]*/gu, /(?<![A-Za-z0-9_./\\-])\/[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?/gu, /(?<![A-Za-z0-9_.-])(?:\.{1,2}[\\/]|~[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+[\\/]?/gu, /(?<![A-Za-z0-9_./\\-])[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,5}(?![A-Za-z0-9_.-])/gu] as const;
const TRAIL_P = /[.,;:!?)\]}'"»。，；：！？、）】」』]+$/u, LEAD_SEP = /^[\s:：,，;；·\-—–|、/]+/u;

function classifyPath(raw: string, cwd?: string): { text: string; kind: FragKind } | undefined {
	const trimmed = raw.replace(TRAIL_P, ""), trail = /[\\/]$/u.test(trimmed);
	let text = trail ? trimmed.replace(/[\\/]+$/u, "") : trimmed;
	if (text.length < 2) return undefined;
	if (cwd) {
		const norm = (v: string) => v.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(), t = norm(text), r = norm(cwd);
		if (r && t === r) return { text, kind: "rootDir" };
		if (r && t.startsWith(r + "/")) text = text.slice(text.length - (t.length - r.length - 1));
	}
	const abs = /^[A-Za-z]:[\\/]/u.test(text) || text.startsWith("/"), segs = text.split(/[\\/]/u).filter(Boolean), base = segs.at(-1);
	if (!base) return undefined;
	const sep = /[\\/]/u.test(text), ext = /\.([A-Za-z][A-Za-z0-9]{0,5})$/u.exec(base)?.[1]?.toLowerCase(), isFile = ext !== undefined && (sep || FILE_EXTS.has(ext));
	if (!isFile && (!sep || (!abs && !(trail || text.includes("\\") || /^(?:\.{1,2}|~)[\\/]/u.test(text) || text.startsWith(".") || segs.length > 2 || DIR_ROOTS.has(segs[0]!.toLowerCase()))))) return undefined;
	return isFile ? { text, kind: !sep && ROOT_FILES.has(base.toLowerCase()) ? "rootFile" : "file" } : { text, kind: abs ? "rootDir" : "dir" };
}
const pickFrag = (frags: readonly KeyFrag[], maxRank: number) => frags.reduce<KeyFrag | undefined>((b, f) => (FRAG_RANK[f.kind] <= maxRank && (!b || FRAG_RANK[f.kind] < FRAG_RANK[b.kind]) ? f : b), undefined);
function extractFrags(text: string, cwd?: string): KeyFrag[] {
	const masked = text.replace(/\bhttps?:\/\/\S+/giu, (u) => " ".repeat(u.length)), found: Array<KeyFrag & { end: number }> = [];
	const add = (v: string, idx: number, kind: FragKind) => { const t = v.trim(); if (t.length >= 4 && !STOPWORDS.has(t)) found.push({ text: t, index: idx, end: idx + v.length, kind }); };
	for (const re of PATH_RES) for (const m of masked.matchAll(re)) { const c = classifyPath(m[0], cwd); if (c) found.push({ ...c, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length }); }
	for (const m of masked.matchAll(/["'`]([^"'`\n]{4,60})["'`]/gu)) if (!/[\\/]/u.test(m[1]!)) { const v = m[1]!.trim().replace(TRAIL_P, ""); add(v, (m.index ?? 0) + m[0].indexOf(m[1]!), /^[A-Za-z_$][\w$-]*(?:\.[\w$-]+)*$/u.test(v) ? "symbol" : "quoted"); }
	for (const [re, kind] of [[/\b(?:[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][a-zA-Z0-9]*)+)\b/gu, "symbol"], [/\b[a-z][a-z0-9]+[-_][a-z0-9][a-z0-9_-]*\b/gu, "compound"]] as const) for (const m of masked.matchAll(re)) add(m[0], m.index ?? 0, kind);
	const kept: Array<KeyFrag & { end: number }> = [];
	for (const c of found.sort((a, b) => (b.end - b.index) - (a.end - a.index) || a.index - b.index)) if (!kept.some((o) => (c.index < o.end && o.index < c.end) || o.text.toLowerCase() === c.text.toLowerCase())) kept.push(c);
	return kept.sort((a, b) => a.index - b.index).map(({ text, index, kind }) => ({ text, index, kind }));
}
function commonEdge(texts: readonly string[], fromEnd = false): string {
	const seq = (t: string) => (fromEnd ? graphemes(t).reverse() : graphemes(t)), first = seq(texts[0] ?? ""), others = texts.slice(1).map(seq);
	let len = first.length;
	for (const o of others) { let i = 0; while (i < len && i < o.length && first[i] === o[i]) i++; len = i; }
	const isW = (v: string) => /[A-Za-z0-9_.\-/\\]/u.test(v);
	while (len > 0 && isW(first[len - 1]!) && (isW(first[len] ?? "") || others.some((o) => isW(o[len] ?? "")))) len--;
	return (fromEnd ? first.slice(0, len).reverse() : first.slice(0, len)).join("");
}
type SharedEdges = { prefix: string; suffix: string };
const sharedEdges = (t: readonly string[]): SharedEdges => ({ prefix: commonEdge(t), suffix: commonEdge(t, true) });
const distinctMiddle = (t: string, e: SharedEdges) => { const s = e.prefix && t.startsWith(e.prefix) ? e.prefix.length : 0, end = e.suffix && t.endsWith(e.suffix) ? t.length - e.suffix.length : t.length; return (end > s ? t.slice(s, end) : "").replace(LEAD_SEP, "").trim() || t; };

export function formatTaskSummary(task: string, maxW: number, keysOnly = true, cwd?: string): string {
	if (maxW <= 0) return "";
	const norm = keysOnly ? firstLine(task) : oneLine(task);
	if (visibleWidth(norm) <= maxW) return norm;
	if (keysOnly) {
		const frags = extractFrags(norm, cwd).filter((f) => FRAG_RANK[f.kind] <= 2);
		if (frags.length) {
			let keys = "", cap = maxW - 1;
			for (const f of frags) { const piece = keys ? ` · ${f.text}` : f.text; if (visibleWidth(keys + piece) > cap) { if (!keys) keys = ELLIPSIS + sliceByWidth(graphemes(piece), Math.max(0, cap - ELLIPSIS_W), true); break; } keys += piece; }
			return keys;
		}
	}
	return truncateHeadTail(norm, maxW);
}
export function runLabel(task: string, o: { maxWidth?: number; cwd?: string; edges?: SharedEdges } = {}): string {
	const maxW = Math.max(1, o.maxWidth ?? 32), src = firstLine(task) || oneLine(task);
	if (!src) return "";
	const frag = pickFrag(extractFrags(src, o.cwd), 2);
	if (!frag && o.edges) return truncateTail(distinctMiddle(src, o.edges), maxW);
	const text = frag?.text ?? src;
	return visibleWidth(text) <= maxW ? text : frag ? shrinkRunLabel(text, maxW) : truncateHeadTail(text, maxW);
}
export function resolveRunLabels(items: readonly { task: string; explicitLabel?: string; cwd?: string }[], o: { maxWidth?: number; preview?: boolean } = {}): string[] {
	const maxW = Math.max(1, o.maxWidth ?? 32), preview = o.preview === true;
	const edges = !preview && items.length > 1 ? sharedEdges(items.map((i) => firstLine(i.task) || oneLine(i.task))) : undefined;
	const labels = items.map((i) => i.explicitLabel?.trim() || (preview ? formatTaskSummary(i.task, maxW, true, i.cwd) : runLabel(i.task, { maxWidth: maxW, cwd: i.cwd, edges })));
	for (let pass = 0; pass < 4; pass++) {
		const groups = new Map<string, number[]>();
		labels.forEach((l, i) => { if (l && !items[i]!.explicitLabel?.trim()) groups.set(l.toLowerCase(), [...(groups.get(l.toLowerCase()) ?? []), i]); });
		let changed = false;
		const setL = (i: number, next: string) => { if (labels[i] !== next) { labels[i] = next; changed = true; } };
		for (const g of groups.values()) {
			if (g.length < 2) continue;
			const tasks = g.map((i) => oneLine(items[i]!.task));
			if (tasks.every((t) => t === tasks[0])) {
				const cwds = g.map((i) => items[i]!.cwd?.trim() ?? "");
				if (cwds.every(Boolean) && new Set(cwds.map((c) => c.toLowerCase())).size === cwds.length) g.forEach((idx, p) => setL(idx, truncateHeadTail(`${labels[idx]} (${cwds[p]!.split(/[\\/]/u).filter(Boolean).at(-1) ?? cwds[p]!})`, maxW)));
				continue;
			}
			const fSets = g.map((i, p) => extractFrags(tasks[p]!, items[i]!.cwd)), counts = new Map<string, number>();
			for (const fs of fSets) for (const k of new Set(fs.map((f) => f.text.toLowerCase()))) counts.set(k, (counts.get(k) ?? 0) + 1);
			const unres: number[] = [];
			g.forEach((idx, p) => { const best = pickFrag(fSets[p]!.filter((f) => f.kind !== "rootDir" && counts.get(f.text.toLowerCase()) === 1), 3); if (best) setL(idx, shrinkRunLabel(best.text, maxW)); else unres.push(idx); });
			if (unres.length > 1) { const tx = unres.map((i) => oneLine(items[i]!.task)), e = sharedEdges(tx); unres.forEach((idx, p) => setL(idx, truncateTail(distinctMiddle(tx[p]!, e), maxW))); }
		}
		if (!changed) break;
	}
	return labels;
}

// --- Formatting, usage, timing, and redaction ---
const WT_LABELS: Partial<Record<RunIntegrationStatus, string>> = { finalizing: "applying changes", integrated: "changes applied", no_changes: "no changes" };
export const formatWorktreeStatus = (status?: RunIntegrationStatus, applied = false): string =>
	status === "retained" ? (applied ? "changes applied · cleanup failed · kept for recovery" : "apply failed · kept for recovery") : (status && WT_LABELS[status]) || "worktree";
const formatTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n));
export function formatUsageTokens(u?: UsageStats): string | undefined {
	const p = u ? ([["↑", u.input], ["↓", u.output], ["R", u.cacheRead], ["W", u.cacheWrite]] as const).filter(([, n]) => n).map(([k, n]) => `${k}${formatTokens(n)}`) : [];
	return p.length ? p.join(" ") : undefined;
}
const formatUsageCompact = (u: UsageStats): string => [formatUsageTokens(u), u.cost ? `$${u.cost.toFixed(4)}` : undefined].filter(Boolean).join(" ");
export const formatUsage = (u: UsageStats): string => [u.turns ? `${u.turns} turn${u.turns > 1 ? "s" : ""}` : undefined, formatUsageCompact(u)].filter(Boolean).join(" ");
const hasUsage = (u?: UsageStats): boolean => Boolean(u && (u.turns > 0 || u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || u.cost > 0));
interface RoleSpendRow { role: string; model?: string; runs: number; usage: UsageStats }
export interface RoleSpendSummary { rows: RoleSpendRow[]; total: UsageStats; compact: string }
export function summarizeRoleSpend(entries: ReadonlyArray<{ role: string; model?: string; usage?: UsageStats }>): RoleSpendSummary {
	const byKey = new Map<string, RoleSpendRow>(), allUsage: UsageStats[] = [];
	for (const e of entries) {
		if (!hasUsage(e.usage)) continue;
		const model = e.model?.trim() || undefined, key = `${e.role}\0${model ?? ""}`;
		const cur = byKey.get(key) ?? { role: e.role, ...(model ? { model } : {}), runs: 0, usage: emptyUsage() };
		cur.runs++;
		cur.usage = sumUsage([cur.usage, e.usage!]);
		byKey.set(key, cur);
		allUsage.push(e.usage!);
	}
	const rows = [...byKey.values()].sort((a, b) => b.usage.cost - a.usage.cost || a.role.localeCompare(b.role));
	const total = sumUsage(allUsage);
	const parts = rows.map((r) => `${r.role}${r.model ? ` (${r.model})` : ""}: ${plural(r.runs, "run")}, ${formatUsage(r.usage)}`);
	const totalStr = rows.length > 1 ? formatUsageCompact(total) : "";
	const compact = parts.length ? `${parts.join(" · ")}${totalStr ? ` | total ${totalStr}` : ""}` : "";
	return { rows, total, compact };
}
export function sumUsage(parts: readonly UsageStats[]): UsageStats {
	const t = emptyUsage();
	for (const p of parts) for (const k of ["input", "output", "cacheRead", "cacheWrite", "cost", "contextTokens", "turns"] as const) t[k] += p[k];
	return t;
}
export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), pad = (n: number) => String(n).padStart(2, "0");
	return s < 60 ? `${s}s` : m < 60 ? `${m}m${pad(s % 60)}s` : `${Math.floor(m / 60)}h${pad(m % 60)}m${pad(s % 60)}s`;
}
const elapsedMsOf = (r: RunView, now = Date.now()) => r.elapsedMs + (r.activeSince !== undefined ? Math.max(0, now - r.activeSince) : 0);
export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
export const formatElapsed = (r: RunView, now = Date.now()): string => (r.startedAt === undefined && r.elapsedMs <= 0 ? "" : formatDuration(elapsedMsOf(r, now)));
export function formatRetainedWorktreeNote(failedIds: readonly string[], paths: readonly string[]): string | undefined {
	const kept = paths.length ? ` (${paths.join(", ")})` : "";
	if (failedIds.length) return `Worktree integration failed for ${failedIds.join(", ")}; recovery artifacts kept${kept}.`;
	return paths.length ? `Worktree changes were applied, but cleanup failed; temporary files kept${kept}.` : undefined;
}
export const formatExpandedBrief = (task: string): string => cleanDisplayText(task).replace(/\r\n?/gu, "\n").split("\n").map((l) => l && "    " + l).join("\n");

export function formatCompletionBlock(result: SingleResult, o: { resultRoot?: string; onArtifact?: (p: string) => void; keepResultFile?: (p: string) => boolean; fallbackMaxLines?: number; label?: string; cwd?: string } = {}): string {
	const failed = isFailedResult(result), ft = result.failedTools ?? [], out = getResultOutput(result);
	const body = failed && ft.length ? [out, "", `⚠ ${ft.length} failed tool call${ft.length === 1 ? "" : "s"}:`, ...ft.map((t) => `- ${t.toolName}: ${t.error.trim() || "(no output)"}`)].join("\n") : out;
	let artifact: string | undefined, saveErr: string | undefined;
	if (result.resultFile) try { if (readFileSync(result.resultFile, "utf8") === body) artifact = result.resultFile; } catch {}
	if (!artifact) {
		if (!o.resultRoot) saveErr = "result root unavailable";
		else try { artifact = writeResultArtifact(body, result.agent, o.resultRoot, { keep: o.keepResultFile }); result.resultFile = artifact; } catch (e) { saveErr = errorMessage(e); }
	}
	if (artifact) o.onArtifact?.(artifact); else delete result.resultFile;
	const id = result.runId !== undefined ? `#${result.runId} ${result.agent}` : result.agent;
	const label = shrinkRunLabel(o.label?.trim() || runLabel(result.task, { cwd: o.cwd ?? result.projectCwd }), 24);
	const wt = result.isolation === "worktree" ? formatWorktreeStatus(result.integrationStatus, result.integrationApplied) : undefined;
	const fail = failed ? formatTaskSummary(getResultError(result) ?? "unknown error", 240, false) + (isModelLevelFailure(result) ? " (model failure — check partial work in main; do not re-run the same brief)" : "") : undefined;
	const lines = [
		[`${failed ? "✗" : "✓"} ${id}`, label || undefined, wt, fail && `failed: ${fail}`, artifact && `result: ${artifact}`].filter(Boolean).join(" · "),
		...(result.isolationNote ? [`Isolation: ${result.isolationNote}`] : []),
		...(result.integrationWorktreePath ? [`Retained worktree: ${result.integrationWorktreePath}`] : []),
		...(result.integrationPatchPath ? [`Retained patch: ${result.integrationPatchPath}`] : []),
		...(result.integrationError ? [`Integration error: ${result.integrationError}`] : []),
	];
	if (!artifact) {
		const lim = Math.max(0, o.fallbackMaxLines ?? DEFAULT_MAX_RESULT_LINES);
		const head = lim ? body.split("\n").slice(0, lim).join("\n").slice(0, lim * RESULT_LINE_CHARS) : "";
		if (head) lines.push("", head);
		lines.push("", `⚠ Result could not be saved (${saveErr ?? "unknown error"})${head.length < body.length ? "; truncated above" : ""}.`);
	}
	return lines.join("\n");
}

const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/(\bauthorization\s*:\s*(?:bearer|basic)\s+)([^\s'"`;,]+)/giu, "$1<redacted>"],
	[/(\bbearer\s+)([A-Za-z0-9._~+/=-]{6,})/giu, "$1<redacted>"],
	[/(\b(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|credential|cookie)\b\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s;&,]+)/giu, "$1<redacted>"],
	[/((?:--?(?:api[-_]?key|access[-_]?token|token|password|secret|credential))\s+)(?:"[^"]*"|'[^']*'|\S+)/giu, "$1<redacted>"],
	[/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{16})\b/gu, "<redacted>"],
];
const sanitizeAct = (v: string) => REDACT_RULES.reduce((t, [re, rep]) => t.replace(re, rep), cleanDisplayText(v)).replace(/\s+/g, " ").trim();
const shortTarget = (v: unknown) => { if (typeof v !== "string") return ""; const c = [...sanitizeAct(v)]; return c.length > 60 ? c.slice(0, 59).join("") + ELLIPSIS : c.join(""); };
const PATH_K = ["path", "file", "filePath"], SEARCH_K = ["pattern", "query", "path"];
const TOOL_K: Readonly<Record<string, readonly string[]>> = { read: PATH_K, edit: PATH_K, write: PATH_K, ls: PATH_K, grep: SEARCH_K, find: SEARCH_K };
const DEF_K = ["command", "cmd", "path", "file", "filePath", "pattern", "query", "url", "task"];
export function formatToolActivity(toolName: string, args: unknown): string {
	const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
	const known = Object.hasOwn(TOOL_K, toolName) ? TOOL_K[toolName] : undefined;
	let target = "";
	for (const k of known ?? DEF_K) if ((target = shortTarget(a[k]))) break;
	if (!target && !known && typeof a.code === "string") target = shortTarget(a.code.split("\n").map((p) => p.trim()).find((p) => p && !p.startsWith("//")));
	const safe = sanitizeAct(toolName) || "tool";
	return target ? `${safe} ${target}` : safe;
}

export class MonitorStore {
	private runs: RunView[] = [];
	private nextId = 1;
	private subs = new Set<() => void>();
	beginTurn(): void { const n = this.runs.filter((r) => isRunActiveStatus(r.status)); if (n.length !== this.runs.length) { this.runs = n; this.notify(); } }
	addRun(agent: string, task: string, model?: string, thinking?: string, isolation?: IsolationMode, o?: { label?: string; cwd?: string }): number {
		const id = this.nextId++, explicit = o?.label?.trim();
		this.runs.push({ id, agent, task, label: explicit ?? "", ...(explicit ? { explicitLabel: true } : {}), ...(o?.cwd ? { cwd: o.cwd } : {}), model, thinking, status: "queued", usage: emptyUsage(), elapsedMs: 0, ...(isolation ? { isolation, integrationStatus: isolation === "worktree" ? "pending" : undefined } : {}) });
		const labels = resolveRunLabels(this.runs.map((r) => ({ task: r.task, ...(r.explicitLabel ? { explicitLabel: r.label } : {}), ...(r.cwd ? { cwd: r.cwd } : {}) })));
		this.runs.forEach((r, i) => { if (!r.explicitLabel) r.label = labels[i] ?? ""; });
		this.notify();
		return id;
	}
	setStatus(id: number, status: RunStatus): void {
		this.mutate(id, (r) => {
			const prev = r.status, term = status === "done" || status === "failed";
			if (prev === status && (!term || r.endedAt !== undefined)) return false;
			const was = prev === "running" || prev === "interrupting", is = status === "running" || status === "interrupting", now = Date.now();
			r.status = status;
			if (is && !was) { r.startedAt ??= now; r.activeSince = now; r.endedAt = undefined; }
			else if (!is && was && r.activeSince !== undefined) { r.elapsedMs += Math.max(0, now - r.activeSince); r.activeSince = undefined; }
			if (term && r.endedAt === undefined) r.endedAt = now;
		});
	}
	setUsage(id: number, usage: UsageStats, model?: string): void { this.mutate(id, (r) => { r.usage = { ...usage }; if (model) r.model = model; }); }
	setModel(id: number, model?: string): void { this.mutate(id, (r) => { if (!model || r.model === model) return false; r.model = model; }); }
	setThinking(id: number, thinking?: string): void { this.mutate(id, (r) => { if (!thinking || r.thinking === thinking) return false; r.thinking = thinking; }); }
	setActivity(id: number, text: string): void { const s = sanitizeAct(text) || undefined; this.mutate(id, (r) => { if (r.activity === s) return false; r.activity = s; if (s) this.pushRecent(r, s); }); }
	recordToolStart(id: number, toolName: string, act: string): void { const t = sanitizeAct(act) || sanitizeAct(toolName) || "tool"; this.mutate(id, (r) => { r.activity = t; this.pushRecent(r, t); }); }
	recordToolEnd(id: number, toolName: string, isError: boolean): void { if (isError) { const t = `✗ ${sanitizeAct(toolName) || "tool"} failed`; this.mutate(id, (r) => { r.activity = t; this.pushRecent(r, t); }); } }
	setIsolation(id: number, iso: IsolationMode, st?: RunIntegrationStatus, applied?: boolean): void {
		this.mutate(id, (r) => {
			const na = applied || undefined;
			if (r.isolation === iso && r.integrationStatus === st && r.integrationApplied === na) return false;
			r.isolation = iso; r.integrationStatus = st; r.integrationApplied = na;
		});
	}
	getElapsedMs(id: number): number | undefined { const r = this.findRun(id); return r ? elapsedMsOf(r) : undefined; }
	findRun(id: number): RunView | undefined { return this.runs.find((r) => r.id === id); }
	getRuns(): RunView[] { return this.runs; }
	clear(): void { if (this.runs.length) { this.runs = []; this.notify(); } }
	removeRun(id: number): RunView | undefined { const i = this.runs.findIndex((r) => r.id === id); if (i === -1) return undefined; const [run] = this.runs.splice(i, 1); this.notify(); return run; }
	/** Wakes subscribers after thread-only data changes (a run's message log); it notifies even when the run already left the store, because panels merge store rows with live threads. */
	touch(_id: number): void { this.notify(); }
	subscribe(cb: () => void): () => void { this.subs.add(cb); return () => { this.subs.delete(cb); }; }
	summarize(r: RunView): string { return [r.agent, r.label, r.model, r.thinking && `thinking ${r.thinking}`, r.isolation === "worktree" && formatWorktreeStatus(r.integrationStatus, r.integrationApplied), formatUsageCompact(r.usage), formatElapsed(r)].filter(Boolean).join(" · "); }
	private mutate(id: number, fn: (r: RunView) => boolean | void): void { const r = this.findRun(id); if (r && fn(r) !== false) this.notify(); }
	private pushRecent(r: RunView, t: string): void { const a = r.recentActivity ?? []; if (a.at(-1) !== t) a.push(t); if (a.length > 6) a.splice(0, a.length - 6); r.recentActivity = a; }
	private notify(): void { for (const cb of this.subs) try { cb(); } catch {} }
}
export const monitor = new MonitorStore();

const ICONS: Readonly<Record<RunIconStatus, readonly ["accent" | "warning" | "dim" | "success" | "error", string]>> = {
	running: ["accent", "●"], interrupting: ["warning", "◐"], inactive: ["dim", "■"], done: ["success", "✓"], failed: ["error", "✗"], queued: ["dim", "○"],
};
export const statusIcon = (s: RunIconStatus, theme: Theme): string => { const [c, g] = ICONS[s] ?? ICONS.queued; return theme.fg(c, g); };
export const statusLabel = (r: RunView): string =>
	r.integrationStatus === "finalizing" && (r.status === "running" || r.status === "queued") ? "applying"
		: r.status === "queued" ? (r.activity?.startsWith("waiting for ") ? "queued" : "starting")
		: r.status === "interrupting" ? "stopping" : r.status;
