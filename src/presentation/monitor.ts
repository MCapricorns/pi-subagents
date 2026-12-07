/** Sub-agent monitor: module-level store tracking runs, timing, activity, and label disambiguation. */

import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { emptyUsage, type UsageStats } from "../execution/run-control.ts";
import type { IsolationMode, WorktreeFinalizationStatus } from "../isolation/worktree.ts";

type RunStatus = "queued" | "running" | "interrupting" | "done" | "failed";
export type RunIconStatus = RunStatus | "inactive";
type RunIntegrationStatus = "pending" | "finalizing" | WorktreeFinalizationStatus;

export const isRunActiveStatus = (status: RunStatus): boolean =>
	status === "queued" || status === "running" || status === "interrupting";

/** True while any run has an advancing elapsed clock (queued runs never tick). */
const hasTickingRuns = (runs: readonly RunView[]): boolean =>
	runs.some((r) => isRunActiveStatus(r.status) && r.status !== "queued"
		&& (r.activeSince !== undefined || (r.startedAt !== undefined && r.endedAt === undefined)));

/** A 1-second repaint timer that runs only while some run's elapsed clock is ticking. */
export function createTickTimer(store: Pick<MonitorStore, "getRuns">, onTick: () => void): { sync(): void; stop(): void } {
	let timer: ReturnType<typeof setInterval> | undefined;
	const stop = (): void => { if (timer) clearInterval(timer); timer = undefined; };
	return {
		sync() {
			const ticking = hasTickingRuns(store.getRuns());
			if (ticking && !timer) { timer = setInterval(onTick, 1_000); timer.unref?.(); }
			else if (!ticking) stop();
		},
		stop,
	};
}

/** Display order for run-state counts in headers. */
export const RUN_STATE_ORDER = ["failed", "stopping", "running", "applying", "settling", "starting", "queued", "completed", "stopped"] as const;
/** Sort rank: failures first, then stopping, running, queued, finished. */
export const runPriority = (status: RunIconStatus): number =>
	status === "failed" ? 0 : status === "interrupting" ? 1 : status === "running" ? 2 : status === "queued" ? 3 : 4;
/** Icon for a live run; a queued run that is applying worktree changes shows as running. */
export const runIconStatus = (run: RunView): RunIconStatus => (statusLabel(run) === "applying" ? "running" : run.status);
/** Short badge for a kept worktree: "apply failed" only when its changes did not land. */
export const retainedBadge = (r: { isolation?: IsolationMode; integrationStatus?: RunIntegrationStatus; integrationApplied?: boolean }): string | undefined =>
	r.isolation === "worktree" && r.integrationStatus === "retained" ? (r.integrationApplied ? "cleanup failed" : "apply failed") : undefined;

/** `left … right` in exactly `width` columns; drops `right` when `left` would get fewer than `minLeft` columns. */
export function splitRow(left: string, right: string, width: number, minLeft = Math.min(24, Math.ceil(width / 2))): string {
	const budget = width - visibleWidth(right) - 2;
	if (!right || budget < minLeft) return truncateToWidth(left, width, ELLIPSIS);
	const clipped = truncateToWidth(left, budget, ELLIPSIS);
	return clipped + " ".repeat(Math.max(2, width - visibleWidth(clipped) - visibleWidth(right))) + right;
}

const WORKTREE_LABELS: Partial<Record<RunIntegrationStatus, string>> = {
	finalizing: "applying changes", integrated: "changes applied", no_changes: "no changes",
};
export function formatWorktreeStatus(status: RunIntegrationStatus | undefined, applied = false): string {
	if (status === "retained") return applied ? "changes applied · cleanup failed · kept for recovery" : "apply failed · kept for recovery";
	return (status && WORKTREE_LABELS[status]) || "worktree";
}

export interface RunView {
	id: number; agent: string; task: string; label?: string; explicitLabel?: boolean; cwd?: string;
	model?: string; thinking?: string; isolation?: IsolationMode; integrationStatus?: RunIntegrationStatus; integrationApplied?: boolean; worktreeId?: string;
	status: RunStatus; usage: UsageStats; activity?: string; recentActivity?: string[];
	startedAt?: number; activeSince?: number; elapsedMs: number; endedAt?: number;
}

type FragmentKind = "file" | "rootFile" | "dir" | "quoted" | "symbol" | "compound" | "rootDir";
type KeyFragment = { text: string; index: number; kind: FragmentKind };

const ELLIPSIS = "…";
const ELLIPSIS_W = visibleWidth(ELLIPSIS);
const FRAGMENT_RANK: Readonly<Record<FragmentKind, number>> = {
	file: 0, rootFile: 1, dir: 1, quoted: 2, symbol: 2, compound: 3, rootDir: 4,
};
const STOPWORDS = new Set("self-contained read-only write-only auto-fix re-review one-line pre-commit".split(" "));
const KNOWN_DIR_ROOTS = new Set((
	"api app assets bin build cli cmd components config controllers core crates dist docs examples fixtures include "
	+ "internal lib libs models modules packages pages pkg public routes scripts sdk services skills src test tests tools utils views web workflows"
).split(" "));
const FILE_EXTENSIONS = new Set((
	"astro bash bat c cc cfg cjs clj cmake cmd conf cpp cs css csv cxx dart env erl ex exs go gql gradle graphql groovy "
	+ "h hpp hs htm html ini java jl js json jsonc jsx kt kts less lock log lua m md mdx mjs mk mm php pl proto ps1 py r "
	+ "rb rs sass scala scss sh sql svelte svg swift tf toml ts tsx txt vue xml yaml yml zsh"
).split(" "));
const GENERIC_ROOT_FILES = new Set((
	".editorconfig .gitignore .npmrc agents.md changelog.md claude.md copilot-instructions.md gemini.md "
	+ "jsconfig.json license makefile package-lock.json package.json pnpm-lock.yaml readme.md tsconfig.json yarn.lock"
).split(" "));
const PATH_REGEXES = [
	/(?<![A-Za-z0-9_.-])[A-Za-z]:[\\/][^\s"'`()<>|*?[\]{},;]*/gu,
	/(?<![A-Za-z0-9_./\\-])\/[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?/gu,
	/(?<![A-Za-z0-9_.-])(?:\.{1,2}[\\/]|~[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+[\\/]?/gu,
	/(?<![A-Za-z0-9_./\\-])[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,5}(?![A-Za-z0-9_.-])/gu,
] as const;
const QUOTED = /["'`]([^"'`\n]{4,60})["'`]/gu;
const SYMBOL = /\b(?:[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][a-zA-Z0-9]*)+)\b/gu;
const COMPOUND = /\b[a-z][a-z0-9]+[-_][a-z0-9][a-z0-9_-]*\b/gu;
const URL_RE = /\bhttps?:\/\/\S+/giu;
const TRAILING_PUNCT = /[.,;:!?)\]}'"»。，；：！？、）】」』]+$/u;
const LEADING_SEP = /^[\s:：,，;；·\-—–|、/]+/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (text: string): string[] => [...segmenter.segment(text)].map((s) => s.segment);
// Invisible format characters (zero-width spaces, bidi controls, variation selectors, tag characters).
// pi-tui measures them as width 0, but many terminals draw them as boxes, which garbles rows and pushes
// them past card borders. ZWJ (U+200D) and the emoji selector (U+FE0F) stay so emoji sequences survive.
const INVISIBLE_FORMAT_RE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFE00-\uFE0E\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
/** Text safe to draw in the TUI: no ANSI/control sequences and no invisible format characters. */
export const cleanDisplayText = (text: string): string => stripVTControlCharacters(text).replace(INVISIBLE_FORMAT_RE, "");
export const oneLine = (text: string): string => cleanDisplayText(text).replace(/\s+/g, " ").trim();
function firstMeaningfulLine(text: string): string {
	for (const raw of cleanDisplayText(text).split(/\r\n?|\n/u)) {
		const line = raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/u, "").replace(/\s+/gu, " ").trim();
		if (line) return line;
	}
	return "";
}

/** Classify a path-shaped token, rejecting prose pairs ("read/write") and property accesses ("run.label"). */
function classifyPath(raw: string, cwd?: string): { text: string; kind: FragmentKind } | undefined {
	const trimmed = raw.replace(TRAILING_PUNCT, ""), trailingSep = /[\\/]$/u.test(trimmed);
	let text = trailingSep ? trimmed.replace(/[\\/]+$/u, "") : trimmed;
	if (text.length < 2) return undefined;
	if (cwd) {
		const norm = (v: string): string => v.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
		const target = norm(text), root = norm(cwd);
		if (root && target === root) return { text, kind: "rootDir" };
		if (root && target.startsWith(root + "/")) text = text.slice(text.length - (target.length - root.length - 1));
	}
	const absolute = /^[A-Za-z]:[\\/]/u.test(text) || text.startsWith("/");
	const segments = text.split(/[\\/]/u).filter(Boolean), base = segments.at(-1);
	if (!base) return undefined;
	const hasSep = /[\\/]/u.test(text);
	const ext = /\.([A-Za-z][A-Za-z0-9]{0,5})$/u.exec(base)?.[1]?.toLowerCase();
	const isFile = ext !== undefined && (hasSep || FILE_EXTENSIONS.has(ext));
	if (!isFile && !hasSep) return undefined;
	if (!isFile && !absolute && !(trailingSep || text.includes("\\") || /^(?:\.{1,2}|~)[\\/]/u.test(text)
		|| text.startsWith(".") || segments.length > 2 || KNOWN_DIR_ROOTS.has(segments[0]!.toLowerCase()))) return undefined;
	if (isFile) return { text, kind: !hasSep && GENERIC_ROOT_FILES.has(base.toLowerCase()) ? "rootFile" : "file" };
	return { text, kind: absolute ? "rootDir" : "dir" };
}

function pickFragment(fragments: readonly KeyFragment[], maxRank: number): KeyFragment | undefined {
	let best: KeyFragment | undefined;
	for (const f of fragments) {
		if (FRAGMENT_RANK[f.kind] <= maxRank && (!best || FRAGMENT_RANK[f.kind] < FRAGMENT_RANK[best.kind])) best = f;
	}
	return best;
}

function extractKeyFragments(text: string, cwd?: string): KeyFragment[] {
	const masked = text.replace(URL_RE, (u) => " ".repeat(u.length));
	const found: Array<KeyFragment & { end: number }> = [];
	const add = (value: string, index: number, kind: FragmentKind): void => {
		const t = value.trim();
		if (t.length >= 4 && !STOPWORDS.has(t)) found.push({ text: t, index, end: index + value.length, kind });
	};
	for (const re of PATH_REGEXES) for (const m of masked.matchAll(re)) {
		const c = classifyPath(m[0], cwd);
		if (c) found.push({ ...c, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
	}
	for (const m of masked.matchAll(QUOTED)) {
		const content = m[1]!;
		if (/[\\/]/u.test(content)) continue;
		const v = content.trim().replace(TRAILING_PUNCT, "");
		add(v, (m.index ?? 0) + m[0].indexOf(content), /^[A-Za-z_$][\w$-]*(?:\.[\w$-]+)*$/u.test(v) ? "symbol" : "quoted");
	}
	for (const [re, kind] of [[SYMBOL, "symbol"], [COMPOUND, "compound"]] as const) {
		for (const m of masked.matchAll(re)) add(m[0], m.index ?? 0, kind);
	}
	const kept: Array<KeyFragment & { end: number }> = [];
	for (const c of found.sort((a, b) => (b.end - b.index) - (a.end - a.index) || a.index - b.index)) {
		if (!kept.some((o) => (c.index < o.end && o.index < c.end) || o.text.toLowerCase() === c.text.toLowerCase())) kept.push(c);
	}
	return kept.sort((a, b) => a.index - b.index).map(({ text, index, kind }) => ({ text, index, kind }));
}

function sliceGraphemes(segments: readonly string[], maxWidth: number, fromEnd = false): string {
	let width = 0;
	const out: string[] = [];
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[fromEnd ? segments.length - 1 - i : i]!, w = visibleWidth(seg);
		if (width + w > maxWidth) break;
		out.push(seg); width += w;
	}
	return (fromEnd ? out.reverse() : out).join("");
}

function truncateHeadTail(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	const segs = graphemes(text);
	const tailMax = Math.max(8, Math.min(28, Math.round(maxWidth * 0.35)));
	const headMax = maxWidth - ELLIPSIS_W - tailMax;
	if (headMax <= 0) return `${ELLIPSIS}${sliceGraphemes(segs, Math.max(0, maxWidth - ELLIPSIS_W), true)}`;
	return `${sliceGraphemes(segs, headMax)}${ELLIPSIS}${sliceGraphemes(segs, tailMax, true)}`;
}

/** One-line task preview capped by display columns (grapheme-safe). */
export function formatTaskSummary(task: string, maxWidth: number, keysOnly = true, cwd?: string): string {
	if (maxWidth <= 0) return "";
	const normalized = keysOnly ? firstMeaningfulLine(task) : oneLine(task);
	if (visibleWidth(normalized) <= maxWidth) return normalized;
	if (keysOnly) {
		const frags = extractKeyFragments(normalized, cwd).filter((f) => FRAGMENT_RANK[f.kind] <= 2);
		if (frags.length > 0) {
			const keyMax = maxWidth - 1;
			let keys = "";
			for (const f of frags) {
				const piece = keys ? ` · ${f.text}` : f.text;
				if (visibleWidth(keys + piece) > keyMax) {
					if (!keys) keys = `${ELLIPSIS}${sliceGraphemes(graphemes(piece), Math.max(0, keyMax - ELLIPSIS_W), true)}`;
					break;
				}
				keys += piece;
			}
			return keys;
		}
	}
	return truncateHeadTail(normalized, maxWidth);
}

/** Short content label derived from a task's highest-ranked fragment, falling back to head…tail. */
export function runLabel(task: string, options: { maxWidth?: number; cwd?: string; edges?: SharedEdges } = {}): string {
	const maxWidth = Math.max(1, options.maxWidth ?? 32);
	const source = firstMeaningfulLine(task) || oneLine(task);
	if (!source) return "";
	const fragment = pickFragment(extractKeyFragments(source, options.cwd), 2);
	if (!fragment && options.edges) return truncateTail(distinctMiddle(source, options.edges), maxWidth);
	const text = fragment?.text ?? source;
	if (visibleWidth(text) <= maxWidth) return text;
	return fragment ? shrinkRunLabel(text, maxWidth) : truncateHeadTail(text, maxWidth);
}

export function shrinkRunLabel(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	if (/[\\/]/u.test(text) && !/\s/u.test(text)) return `${ELLIPSIS}${sliceGraphemes(graphemes(text), Math.max(0, maxWidth - 1), true)}`;
	return truncateHeadTail(text, maxWidth);
}

/** Longest shared grapheme prefix (or suffix), backed off so it never splits a word. */
function commonEdge(texts: readonly string[], fromEnd = false): string {
	const seq = (t: string): string[] => (fromEnd ? graphemes(t).reverse() : graphemes(t));
	const first = seq(texts[0] ?? ""), others = texts.slice(1).map(seq);
	let len = first.length;
	for (const other of others) { let i = 0; while (i < len && i < other.length && first[i] === other[i]) i++; len = i; }
	const isWord = (v: string): boolean => /[A-Za-z0-9_.\-/\\]/u.test(v);
	while (len > 0 && isWord(first[len - 1]!) && (isWord(first[len] ?? "") || others.some((o) => isWord(o[len] ?? "")))) len--;
	const edge = first.slice(0, len);
	return (fromEnd ? edge.reverse() : edge).join("");
}
/** Head-only truncation: the opening words of the distinguishing middle are the best label. */
const truncateTail = (text: string, maxWidth: number): string =>
	visibleWidth(text) <= maxWidth ? text : `${sliceGraphemes(graphemes(text), Math.max(0, maxWidth - ELLIPSIS_W)).trimEnd()}${ELLIPSIS}`;
/** Prefix and suffix shared by every task shown together (e.g. a common preamble and "never commit" footer). */
interface SharedEdges { prefix: string; suffix: string }
const sharedEdges = (texts: readonly string[]): SharedEdges => ({ prefix: commonEdge(texts), suffix: commonEdge(texts, true) });
/** The part of `text` that differs from its siblings, or `text` itself when nothing distinct remains. */
function distinctMiddle(text: string, edges: SharedEdges): string {
	const start = edges.prefix && text.startsWith(edges.prefix) ? edges.prefix.length : 0;
	const end = edges.suffix && text.endsWith(edges.suffix) ? text.length - edges.suffix.length : text.length;
	return (end > start ? text.slice(start, end) : "").replace(LEADING_SEP, "").trim() || text;
}

function resolveCollision(
	group: readonly number[], items: readonly { task: string; explicitLabel?: string; cwd?: string }[], labels: readonly string[], maxWidth: number,
): Map<number, string> {
	const resolved = new Map<number, string>();
	const tasks = group.map((i) => oneLine(items[i]!.task));
	if (tasks.every((t) => t === tasks[0])) {
		const cwds = group.map((i) => items[i]!.cwd?.trim() ?? "");
		if (cwds.every(Boolean) && new Set(cwds.map((c) => c.toLowerCase())).size === cwds.length) {
			group.forEach((index, pos) => resolved.set(index, truncateHeadTail(`${labels[index]} (${cwds[pos]!.split(/[\\/]/u).filter(Boolean).at(-1) ?? cwds[pos]!})`, maxWidth)));
		}
		return resolved;
	}
	const fragmentSets = group.map((i, pos) => extractKeyFragments(tasks[pos]!, items[i]!.cwd));
	const counts = new Map<string, number>();
	for (const frags of fragmentSets) for (const k of new Set(frags.map((f) => f.text.toLowerCase()))) counts.set(k, (counts.get(k) ?? 0) + 1);
	const unresolved: number[] = [];
	group.forEach((index, pos) => {
		const best = pickFragment(fragmentSets[pos]!.filter((f) => f.kind !== "rootDir" && counts.get(f.text.toLowerCase()) === 1), 3);
		if (best) resolved.set(index, shrinkRunLabel(best.text, maxWidth));
		else unresolved.push(index);
	});
	if (unresolved.length > 1) {
		const texts = unresolved.map((i) => oneLine(items[i]!.task)), edges = sharedEdges(texts);
		unresolved.forEach((index, pos) => resolved.set(index, truncateTail(distinctMiddle(texts[pos]!, edges), maxWidth)));
	}
	return resolved;
}

/** Disambiguate labels for runs shown together while keeping explicit "@member" labels intact. */
export function resolveRunLabels(
	items: readonly { task: string; explicitLabel?: string; cwd?: string }[],
	options: { maxWidth?: number; preview?: boolean } = {},
): string[] {
	const maxWidth = Math.max(1, options.maxWidth ?? 32), preview = options.preview === true;
	// Fallback labels for sibling runs skip the text they all share, so they name what differs.
	const edges = !preview && items.length > 1 ? sharedEdges(items.map((item) => firstMeaningfulLine(item.task) || oneLine(item.task))) : undefined;
	const labels = items.map((item) => item.explicitLabel?.trim()
		|| (preview ? formatTaskSummary(item.task, maxWidth, true, item.cwd) : runLabel(item.task, { maxWidth, cwd: item.cwd, edges })));
	for (let pass = 0; pass < 4; pass++) {
		const groups = new Map<string, number[]>();
		labels.forEach((label, i) => {
			if (!label || items[i]!.explicitLabel?.trim()) return;
			const k = label.toLowerCase();
			groups.set(k, [...(groups.get(k) ?? []), i]);
		});
		let changed = false;
		for (const group of groups.values()) {
			if (group.length < 2) continue;
			for (const [i, label] of resolveCollision(group, items, labels, maxWidth)) {
				if (labels[i] !== label) { labels[i] = label; changed = true; }
			}
		}
		if (!changed) break;
	}
	return labels;
}

const formatTokens = (n: number): string =>
	n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
export function formatUsageTokens(usage: UsageStats | undefined): string | undefined {
	if (!usage) return undefined;
	const parts = ([["↑", usage.input], ["↓", usage.output], ["R", usage.cacheRead], ["W", usage.cacheWrite]] as const)
		.filter(([, n]) => n).map(([p, n]) => `${p}${formatTokens(n)}`);
	return parts.length ? parts.join(" ") : undefined;
}
export function formatUsageCompact(usage: UsageStats): string {
	return [formatUsageTokens(usage), usage.cost ? `$${usage.cost.toFixed(4)}` : undefined].filter(Boolean).join(" ");
}
const USAGE_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cost", "contextTokens", "turns"] as const;
export function sumUsage(parts: readonly UsageStats[]): UsageStats {
	const total = emptyUsage();
	for (const p of parts) for (const k of USAGE_KEYS) total[k] += p[k];
	return total;
}

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const pad = (n: number): string => String(n).padStart(2, "0"), m = Math.floor(s / 60);
	return m < 60 ? `${m}m${pad(s % 60)}s` : `${Math.floor(m / 60)}h${pad(m % 60)}m${pad(s % 60)}s`;
}
const elapsedMsOf = (run: RunView, now = Date.now()): number =>
	run.elapsedMs + (run.activeSince !== undefined ? Math.max(0, now - run.activeSince) : 0);
export function formatElapsed(run: RunView, now = Date.now()): string {
	return run.startedAt === undefined && run.elapsedMs <= 0 ? "" : formatDuration(elapsedMsOf(run, now));
}

const REDACTED = "<redacted>";
const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/(\bauthorization\s*:\s*(?:bearer|basic)\s+)([^\s'"`;,]+)/giu, `$1${REDACTED}`],
	[/(\bbearer\s+)([A-Za-z0-9._~+/=-]{6,})/giu, `$1${REDACTED}`],
	[/(\b(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|credential|cookie)\b\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s;&,]+)/giu, `$1${REDACTED}`],
	[/((?:--?(?:api[-_]?key|access[-_]?token|token|password|secret|credential))\s+)(?:"[^"]*"|'[^']*'|\S+)/giu, `$1${REDACTED}`],
	[/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{16})\b/gu, REDACTED],
];
function sanitizeActivityText(value: string): string {
	let text = cleanDisplayText(value);
	for (const [re, repl] of REDACT_RULES) text = text.replace(re, repl);
	return text.replace(/\s+/g, " ").trim();
}
function shortTarget(value: unknown): string {
	if (typeof value !== "string") return "";
	const chars = [...sanitizeActivityText(value)];
	return chars.length > 60 ? `${chars.slice(0, 59).join("")}${ELLIPSIS}` : chars.join("");
}
function scriptLine(value: unknown): string {
	if (typeof value !== "string") return "";
	const line = value.split("\n").map((p) => p.trim()).find((p) => p.length > 0 && !p.startsWith("//"));
	return line ? shortTarget(line) : "";
}
const PATH_KEYS = ["path", "file", "filePath"], SEARCH_KEYS = ["pattern", "query", "path"];
const TOOL_TARGET_KEYS: Readonly<Record<string, readonly string[]>> = {
	read: PATH_KEYS, edit: PATH_KEYS, write: PATH_KEYS, ls: PATH_KEYS, grep: SEARCH_KEYS, find: SEARCH_KEYS,
};
const DEFAULT_TARGET_KEYS = ["command", "cmd", "path", "file", "filePath", "pattern", "query", "url", "task"];

/** Concise "tool target" activity string; adapts via generic arg probing (no shell/codemode switch). */
export function formatToolActivity(toolName: string, args: unknown): string {
	const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
	const known = Object.hasOwn(TOOL_TARGET_KEYS, toolName) ? TOOL_TARGET_KEYS[toolName] : undefined;
	let target = "";
	for (const key of known ?? DEFAULT_TARGET_KEYS) if ((target = shortTarget(a[key]))) break;
	if (!target && !known) target = scriptLine(a.code);
	const safeTool = sanitizeActivityText(toolName) || "tool";
	return target ? `${safeTool} ${target}` : safeTool;
}

export class MonitorStore {
	private runs: RunView[] = [];
	private nextId = 1;
	private subscribers = new Set<() => void>();

	beginTurn(): void {
		const next = this.runs.filter((r) => isRunActiveStatus(r.status));
		if (next.length !== this.runs.length) { this.runs = next; this.notify(); }
	}
	addRun(
		agent: string, task: string, model?: string, thinking?: string,
		isolation?: IsolationMode, options?: { label?: string; cwd?: string },
	): number {
		const id = this.nextId++, explicitLabel = options?.label?.trim();
		this.runs.push({
			id, agent, task, label: explicitLabel ?? "",
			...(explicitLabel ? { explicitLabel: true } : {}), ...(options?.cwd ? { cwd: options.cwd } : {}),
			model, thinking, status: "queued", usage: emptyUsage(), elapsedMs: 0,
			...(isolation ? { isolation, integrationStatus: isolation === "worktree" ? "pending" : undefined } : {}),
		});
		const labels = resolveRunLabels(this.runs.map((r) => ({
			task: r.task, ...(r.explicitLabel ? { explicitLabel: r.label } : {}), ...(r.cwd ? { cwd: r.cwd } : {}),
		})));
		this.runs.forEach((r, i) => { if (!r.explicitLabel) r.label = labels[i] ?? ""; });
		this.notify();
		return id;
	}
	setStatus(id: number, status: RunStatus): void {
		this.mutate(id, (run) => {
			const prev = run.status, terminal = status === "done" || status === "failed";
			if (prev === status && (!terminal || run.endedAt !== undefined)) return false;
			const wasExec = prev === "running" || prev === "interrupting";
			const isExec = status === "running" || status === "interrupting", now = Date.now();
			run.status = status;
			if (isExec && !wasExec) { run.startedAt ??= now; run.activeSince = now; run.endedAt = undefined; }
			else if (!isExec && wasExec && run.activeSince !== undefined) {
				run.elapsedMs += Math.max(0, now - run.activeSince); run.activeSince = undefined;
			}
			if (terminal && run.endedAt === undefined) run.endedAt = now;
		});
	}
	setUsage(id: number, usage: UsageStats, model?: string): void {
		this.mutate(id, (r) => { r.usage = { ...usage }; if (model) r.model = model; });
	}
	setModel(id: number, model?: string): void {
		this.mutate(id, (r) => { if (!model || r.model === model) return false; r.model = model; });
	}
	setThinking(id: number, thinking?: string): void {
		this.mutate(id, (r) => { if (!thinking || r.thinking === thinking) return false; r.thinking = thinking; });
	}
	setActivity(id: number, text: string): void {
		const safe = sanitizeActivityText(text) || undefined;
		this.mutate(id, (r) => { if (r.activity === safe) return false; r.activity = safe; if (safe) this.pushRecent(r, safe); });
	}
	recordToolStart(id: number, toolName: string, activity: string): void {
		this.recordAct(id, sanitizeActivityText(activity) || sanitizeActivityText(toolName) || "tool");
	}
	recordToolEnd(id: number, toolName: string, isError: boolean): void {
		if (isError) this.recordAct(id, `✗ ${sanitizeActivityText(toolName) || "tool"} failed`);
	}
	/** `applied` marks a retained worktree whose changes did land (only its cleanup failed). */
	setIsolation(id: number, isolation: IsolationMode, integrationStatus?: RunIntegrationStatus, worktreeId?: string, applied?: boolean): void {
		this.mutate(id, (r) => {
			const nextId = worktreeId ?? r.worktreeId, nextApplied = applied || undefined;
			if (r.isolation === isolation && r.integrationStatus === integrationStatus && r.worktreeId === nextId && r.integrationApplied === nextApplied) return false;
			r.isolation = isolation; r.integrationStatus = integrationStatus; r.worktreeId = nextId; r.integrationApplied = nextApplied;
		});
	}
	getElapsedMs(id: number): number | undefined { const r = this.findRun(id); return r ? elapsedMsOf(r) : undefined; }
	findRun(id: number): RunView | undefined { return this.runs.find((r) => r.id === id); }
	getRuns(): RunView[] { return this.runs; }
	clear(): void { if (this.runs.length) { this.runs = []; this.notify(); } }
	removeRun(id: number): RunView | undefined {
		const idx = this.runs.findIndex((r) => r.id === id);
		if (idx === -1) return undefined;
		const [run] = this.runs.splice(idx, 1);
		this.notify();
		return run;
	}
	subscribe(cb: () => void): () => void { this.subscribers.add(cb); return () => { this.subscribers.delete(cb); }; }
	summarize(run: RunView): string {
		return [
			run.agent, run.label, run.model, run.thinking && `thinking ${run.thinking}`,
			run.isolation === "worktree" && formatWorktreeStatus(run.integrationStatus, run.integrationApplied),
			formatUsageCompact(run.usage), formatElapsed(run),
		].filter(Boolean).join(" · ");
	}
	private recordAct(id: number, text: string): void {
		this.mutate(id, (r) => { r.activity = text; this.pushRecent(r, text); });
	}
	private mutate(id: number, fn: (run: RunView) => boolean | void): void {
		const run = this.findRun(id);
		if (run && fn(run) !== false) this.notify();
	}
	private pushRecent(run: RunView, text: string): void {
		const recent = run.recentActivity ?? [];
		if (recent.at(-1) !== text) recent.push(text);
		if (recent.length > 6) recent.splice(0, recent.length - 6);
		run.recentActivity = recent;
	}
	private notify(): void {
		for (const cb of this.subscribers) try { cb(); } catch { /* ignore subscriber errors */ }
	}
}

export const monitor = new MonitorStore();

const STATUS_ICONS: Readonly<Record<RunIconStatus, readonly ["accent" | "warning" | "dim" | "success" | "error", string]>> = {
	running: ["accent", "●"], interrupting: ["warning", "◐"], inactive: ["dim", "■"],
	done: ["success", "✓"], failed: ["error", "✗"], queued: ["dim", "○"],
};
export function statusIcon(status: RunIconStatus, theme: Theme): string {
	const [color, glyph] = STATUS_ICONS[status] ?? STATUS_ICONS.queued;
	return theme.fg(color, glyph);
}
export function statusLabel(run: RunView): string {
	if (run.integrationStatus === "finalizing" && (run.status === "running" || run.status === "queued")) return "applying";
	if (run.status === "queued") return run.activity?.startsWith("waiting for ") ? "queued" : "starting";
	return run.status === "interrupting" ? "stopping" : run.status;
}
