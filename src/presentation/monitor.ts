/**
 * Sub-agent monitor: a module-level singleton store that tracks subagent runs
 * for the current turn.
 *
 * The store notifies wait/status consumers on every mutation. Each run carries
 * timing information plus a concise activity string ("thinking",
 * "read src/index.ts", ...). Settled rows stay until the next beginTurn so the
 * footer can count them beside live siblings; the widget ignores them. Tool
 * results are the durable user-facing record.
 */

import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { emptyUsage, type UsageStats } from "../execution/run-control.ts";
import type { IsolationMode, WorktreeFinalizationStatus } from "../isolation/worktree.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A queued run is waiting for a write owner, a concurrency slot, or child startup. */
type RunStatus = "queued" | "running" | "interrupting" | "parked" | "done" | "failed";

export function isRunActiveStatus(status: RunStatus): boolean {
	return status === "queued" || status === "running" || status === "interrupting";
}

type RunIntegrationStatus = "pending" | "finalizing" | WorktreeFinalizationStatus;

/** Unified user- and model-facing description of worktree integration state. */
export function formatWorktreeStatus(status: RunIntegrationStatus | undefined, applied = false): string {
	switch (status) {
		case "finalizing":
			return "applying changes";
		case "integrated":
			return "changes applied";
		case "no_changes":
			return "no changes";
		case "retained":
			return applied
				? "changes applied · cleanup failed · kept for recovery"
				: "apply failed · kept for recovery";
		default:
			return "worktree";
	}
}

export interface RunView {
	id: number;
	agent: string;
	task: string;
	/** Short content label derived from the task (paths/symbols), shown next to
	 * the agent name so concurrent same-agent runs are told apart by what they
	 * are doing, not just by their run id. */
	label?: string;

	/** True when `label` was chosen by the caller (a Swarm "@member") and must
	 * never be re-derived from the task. */
	explicitLabel?: boolean;
	/** Directory the task's paths are relative to; the workspace root itself is
	 * never a distinguishing fragment. */
	cwd?: string;
	model?: string;
	/** Effective thinking strength this run was launched with (setup override or role default). */
	thinking?: string;
	isolation?: IsolationMode;
	integrationStatus?: RunIntegrationStatus;
	worktreeId?: string;
	status: RunStatus;
	usage: UsageStats;
	/** Concise current activity ("thinking", "read src/index.ts"); last writer wins. */
	activity?: string;
	/** Newest-last rolling window of recent activity lines, so a progress query
	 * answers "what has it been doing" without reading child artifacts. */
	recentActivity?: string[];
	/** Epoch ms when this logical run first started executing. */
	startedAt?: number;
	/** Epoch ms when the current active segment started. */
	activeSince?: number;
	/** Cumulative active execution time from closed segments; parked time is excluded. */
	elapsedMs: number;
	/** Epoch ms when the latest active segment stopped. */
	endedAt?: number;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const TASK_SUMMARY_ELLIPSIS = "…";
/** Columns reserved at the END of a truncated summary so the distinguishing
 * keywords (paths, symbols, ...) survive; the head gets the rest. */
const TASK_SUMMARY_TAIL_MAX = 28;
/** Tail share of a non-default maxWidth (narrow summaries keep a usable tail). */
const TASK_SUMMARY_TAIL_SHARE = 0.35;
const TASK_SUMMARY_TAIL_MIN = 8;
const TASK_SUMMARY_KEY_SEP = " · ";
/** kebab/snake words that are task boilerplate, never distinguishing signal. */
const KEY_FRAGMENT_STOPWORDS = new Set([
	"self-contained",
	"read-only",
	"write-only",
	"auto-fix",
	"re-review",
	"one-line",
	"pre-commit",
]);
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(text: string): string[] {
	return [...graphemeSegmenter.segment(text)].map((segment) => segment.segment);
}

function oneLine(text: string): string {
	return stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
}


type FragmentKind = "file" | "rootFile" | "dir" | "quoted" | "symbol" | "compound" | "rootDir";

interface KeyFragment {
	text: string;
	index: number;
	kind: FragmentKind;
}

/** What a task touches beats how it is phrased, and a workspace root never
 * beats readable prose. */
const FRAGMENT_RANK: Readonly<Record<FragmentKind, number>> = {
	file: 0,
	rootFile: 1,
	dir: 1,
	quoted: 2,
	symbol: 2,
	compound: 3,
	rootDir: 4,
};
/** Kinds that may stand alone as a label; a bare compound word or a workspace
 * root never does. */
const LABEL_MAX_RANK = 2;

/** First segments that make an extensionless slash token a real directory, so
 * prose pairs ("read/write", "client/server", "input/output") are not paths. */
const KNOWN_DIR_ROOTS = new Set([
	"api", "app", "assets", "bin", "build", "cli", "cmd", "components", "config", "controllers",
	"core", "crates", "dist", "docs", "examples", "fixtures", "include", "internal", "lib", "libs",
	"models", "modules", "packages", "pages", "pkg", "public", "routes", "scripts", "sdk", "services",
	"skills", "src", "test", "tests", "tools", "utils", "views", "web", "workflows",
]);

/** Extensions a bare `name.ext` token needs to count as a file; property
 * accesses (run.label, os.tmpdir) and versions (v7.0.21) never qualify. */
const FILE_EXTENSIONS = new Set([
	"astro", "bash", "bat", "c", "cc", "cfg", "cjs", "clj", "cmake", "cmd", "conf", "cpp", "cs", "css", "csv",
	"cxx", "dart", "env", "erl", "ex", "exs", "go", "gql", "gradle", "graphql", "groovy", "h", "hpp", "hs",
	"htm", "html", "ini", "java", "jl", "js", "json", "jsonc", "jsx", "kt", "kts", "less", "lock", "log", "lua",
	"m", "md", "mdx", "mjs", "mk", "mm", "php", "pl", "proto", "ps1", "py", "r", "rb", "rs", "sass", "scala",
	"scss", "sh", "sql", "svelte", "svg", "swift", "tf", "toml", "ts", "tsx", "txt", "vue", "xml", "yaml", "yml",
	"zsh",
]);

/** Root-level project files nearly every brief in a repo names; they identify
 * the workspace, not the task. */
const GENERIC_ROOT_FILES = new Set([
	".editorconfig", ".gitignore", ".npmrc", "agents.md", "changelog.md", "claude.md",
	"copilot-instructions.md", "gemini.md", "jsconfig.json", "license", "makefile", "package-lock.json",
	"package.json", "pnpm-lock.yaml", "readme.md", "tsconfig.json", "yarn.lock",
]);

const WINDOWS_PATH = /(?<![A-Za-z0-9_.-])[A-Za-z]:[\\/][^\s"'`()<>|*?[\]{},;]*/gu;
const UNIX_PATH = /(?<![A-Za-z0-9_./\\-])\/[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?/gu;
const RELATIVE_PATH = /(?<![A-Za-z0-9_.-])(?:\.{1,2}[\\/]|~[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+[\\/]?/gu;
const BARE_FILE = /(?<![A-Za-z0-9_./\\-])[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,5}(?![A-Za-z0-9_.-])/gu;
const QUOTED = /["'`]([^"'`\n]{4,60})["'`]/gu;
const SYMBOL = /\b(?:[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][a-zA-Z0-9]*)+)\b/gu;
const COMPOUND = /\b[a-z][a-z0-9]+[-_][a-z0-9][a-z0-9_-]*\b/gu;
const URL = /\bhttps?:\/\/\S+/giu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"»。，；：！？、）】」』]+$/u;
const LEADING_SEPARATORS = /^[\s:：,，;；·\-—–|、/]+/u;

/** The first line that carries content, without markdown heading or list
 * markers: a label names a task by its opening, not by its tail. */
function firstMeaningfulLine(text: string): string {
	for (const raw of stripVTControlCharacters(text).split(/\r\n?|\n/u)) {
		const line = raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/u, "").replace(/\s+/gu, " ").trim();
		if (line) return line;
	}
	return "";
}

/** Path relative to `cwd`: "" for `cwd` itself, undefined when outside it. */
function relativeToCwd(text: string, cwd: string): string | undefined {
	const normalize = (value: string): string => value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
	const target = normalize(text);
	const root = normalize(cwd);
	if (!root) return undefined;
	if (target === root) return "";
	if (!target.startsWith(root + "/")) return undefined;
	return text.slice(text.length - (target.length - root.length - 1));
}

/** Classify one path-shaped token, or drop it when it is not a path at all.
 * Sentence punctuation is not part of a path, a workspace root never beats
 * prose, and "read/write" is a phrase rather than a directory. */
function classifyPath(raw: string, cwd?: string): { text: string; kind: FragmentKind } | undefined {
	const trimmed = raw.replace(TRAILING_PUNCTUATION, "");
	const trailingSeparator = /[\\/]$/u.test(trimmed);
	let text = trailingSeparator ? trimmed.replace(/[\\/]+$/u, "") : trimmed;
	if (text.length < 2) return undefined;
	if (cwd) {
		const relative = relativeToCwd(text, cwd);
		if (relative === "") return { text, kind: "rootDir" };
		if (relative !== undefined) text = relative;
	}
	const absolute = /^[A-Za-z]:[\\/]/u.test(text) || text.startsWith("/");
	const segments = text.split(/[\\/]/u).filter(Boolean);
	const base = segments.at(-1);
	if (!base) return undefined;
	const extension = /\.([A-Za-z][A-Za-z0-9]{0,5})$/u.exec(base)?.[1]?.toLowerCase();
	const isFile = extension !== undefined && (/[\\/]/u.test(text) || FILE_EXTENSIONS.has(extension));
	if (!isFile && !/[\\/]/u.test(text)) return undefined;
	if (!isFile && !absolute) {
		const directory = trailingSeparator
			|| text.includes("\\")
			|| /^(?:\.{1,2}|~)[\\/]/u.test(text)
			|| text.startsWith(".")
			|| segments.length > 2
			|| KNOWN_DIR_ROOTS.has(segments[0]!.toLowerCase());
		if (!directory) return undefined;
	}
	if (isFile) {
		const generic = !/[\\/]/u.test(text) && GENERIC_ROOT_FILES.has(base.toLowerCase());
		return { text, kind: generic ? "rootFile" : "file" };
	}
	return { text, kind: absolute ? "rootDir" : "dir" };
}

/** Keep the longest span per region (a full path covers its own sub-tokens),
 * drop repeats, and return what is left in reading order. */
function dedupeFragments(found: ReadonlyArray<KeyFragment & { end: number }>): KeyFragment[] {
	const ordered = [...found].sort((a, b) => (b.end - b.index) - (a.end - a.index) || a.index - b.index);
	const kept: Array<KeyFragment & { end: number }> = [];
	for (const candidate of ordered) {
		if (kept.some((other) => candidate.index < other.end && other.index < candidate.end)) continue;
		if (kept.some((other) => other.text.toLowerCase() === candidate.text.toLowerCase())) continue;
		kept.push(candidate);
	}
	return kept
		.sort((a, b) => a.index - b.index)
		.map(({ text, index, kind }) => ({ text, index, kind }));
}

/** Highest-ranked fragment (earliest on a tie) within `maxRank`. */
function pickFragment(fragments: readonly KeyFragment[], maxRank: number): KeyFragment | undefined {
	let best: KeyFragment | undefined;
	for (const fragment of fragments) {
		if (FRAGMENT_RANK[fragment.kind] > maxRank) continue;
		if (!best || FRAGMENT_RANK[fragment.kind] < FRAGMENT_RANK[best.kind]) best = fragment;
	}
	return best;
}

/**
 * Pull the most distinguishing fragments out of a task: file paths, quoted
 * phrases, camelCase/PascalCase symbols and kebab/snake compounds. Sorted by
 * first occurrence and deduped (a path covers its own sub-fragments). These
 * are what make parallel tasks of the same agent look different.
 */
function extractKeyFragments(text: string, cwd?: string): KeyFragment[] {
	// A URL is a reference, not a path: blank it so its slashes never match.
	const masked = text.replace(URL, (url) => " ".repeat(url.length));
	const found: Array<KeyFragment & { end: number }> = [];
	const add = (value: string, index: number, kind: FragmentKind): void => {
		const trimmed = value.trim();
		if (trimmed.length < 4 || KEY_FRAGMENT_STOPWORDS.has(trimmed)) return;
		found.push({ text: trimmed, index, end: index + value.length, kind });
	};
	const addPath = (raw: string, index: number): void => {
		const classified = classifyPath(raw, cwd);
		if (classified) found.push({ ...classified, index, end: index + raw.length });
	};
	for (const match of masked.matchAll(WINDOWS_PATH)) addPath(match[0], match.index ?? 0);
	for (const match of masked.matchAll(UNIX_PATH)) addPath(match[0], match.index ?? 0);
	for (const match of masked.matchAll(RELATIVE_PATH)) addPath(match[0], match.index ?? 0);
	for (const match of masked.matchAll(BARE_FILE)) addPath(match[0], match.index ?? 0);
	for (const match of masked.matchAll(QUOTED)) {
		const content = match[1]!;
		// A quoted path is classified by the path tokens inside it.
		if (/[\\/]/u.test(content)) continue;
		const index = (match.index ?? 0) + match[0].indexOf(content);
		const value = content.trim().replace(TRAILING_PUNCTUATION, "");
		const identifier = /^[A-Za-z_$][\w$-]*(?:\.[\w$-]+)*$/u.test(value);
		add(value, index, identifier ? "symbol" : "quoted");
	}
	for (const match of masked.matchAll(SYMBOL)) add(match[0], match.index ?? 0, "symbol");
	for (const match of masked.matchAll(COMPOUND)) add(match[0], match.index ?? 0, "compound");
	return dedupeFragments(found);
}

function takeGraphemes(segments: string[], maxWidth: number): string {
	let width = 0;
	const out: string[] = [];
	for (const segment of segments) {
		const segmentWidth = visibleWidth(segment);
		if (width + segmentWidth > maxWidth) break;
		out.push(segment);
		width += segmentWidth;
	}
	return out.join("");
}

function tailGraphemes(segments: string[], maxWidth: number): string {
	let width = 0;
	const tail: string[] = [];
	for (let i = segments.length - 1; i >= 0; i--) {
		const segmentWidth = visibleWidth(segments[i]);
		if (width + segmentWidth > maxWidth) break;
		tail.unshift(segments[i]);
		width += segmentWidth;
	}
	return tail.join("");
}


/** `head…tail` cut that keeps the distinguishing end of a long text. */
function truncateHeadTail(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	const segments = graphemes(text);
	const ellipsisWidth = visibleWidth(TASK_SUMMARY_ELLIPSIS);
	const tailMax = Math.max(
		TASK_SUMMARY_TAIL_MIN,
		Math.min(TASK_SUMMARY_TAIL_MAX, Math.round(maxWidth * TASK_SUMMARY_TAIL_SHARE)),
	);
	const headMax = maxWidth - ellipsisWidth - tailMax;
	if (headMax <= 0) {
		return `${TASK_SUMMARY_ELLIPSIS}${tailGraphemes(segments, Math.max(0, maxWidth - ellipsisWidth))}`;
	}
	return `${takeGraphemes(segments, headMax)}${TASK_SUMMARY_ELLIPSIS}${tailGraphemes(segments, tailMax)}`;
}

/**
 * One-line task preview, capped by `maxWidth` display columns.
 * `keysOnly` (default): the first meaningful line is shown as-is when it fits,
 * otherwise its distinguishing fragments (paths, quoted phrases, symbols) are
 * shown bare — the agent name is already displayed next to the task line, so
 * templated prose ("researcher: trace how ...") adds nothing. `keysOnly:
 * false` keeps the whole text as `head…tail` (used for completion messages,
 * where the Task line is the reader's only context). `cwd` relativizes paths
 * and drops the workspace root. Grapheme-safe — CJK, ZWJ emoji and combining
 * sequences are never split.
 */
export function formatTaskSummary(task: string, maxWidth: number, keysOnly = true, cwd?: string): string {
	if (maxWidth <= 0) return "";
	const normalized = keysOnly ? firstMeaningfulLine(task) : oneLine(task);
	if (visibleWidth(normalized) <= maxWidth) return normalized;
	if (keysOnly) {
		const fragments = extractKeyFragments(normalized, cwd)
			.filter((fragment) => FRAGMENT_RANK[fragment.kind] <= LABEL_MAX_RANK);
		if (fragments.length > 0) {
			const keyMax = maxWidth - 1;
			const ellipsisWidth = visibleWidth(TASK_SUMMARY_ELLIPSIS);
			let keys = "";
			for (const fragment of fragments) {
				const piece = keys ? `${TASK_SUMMARY_KEY_SEP}${fragment.text}` : fragment.text;
				const total = keys + piece;
				if (visibleWidth(total) > keyMax) {
					// Budget exhausted: keep what fits, unless nothing fits yet.
					if (!keys) {
						// A single over-long fragment keeps its tail
						// (extension/symbol) and is prefixed with the ellipsis.
						keys = `${TASK_SUMMARY_ELLIPSIS}${tailGraphemes(graphemes(piece), Math.max(0, keyMax - ellipsisWidth))}`;
					}
					break;
				}
				keys = total;
			}
			return keys;
		}
	}
	return truncateHeadTail(normalized, maxWidth);
}

/** Max display width of a run's content label. */
const RUN_LABEL_MAX = 32;

interface RunLabelOptions {
	/** Columns the label may use; defaults to RUN_LABEL_MAX. */
	maxWidth?: number;
	/** Directory the task's paths are relative to; the workspace root itself is ignored. */
	cwd?: string;
}

/**
 * Short content label for a run, derived from its task: the single most
 * distinguishing fragment so concurrent same-agent runs are told apart by WHAT
 * they do, not just their run id. A file path outranks a directory, which
 * outranks a quoted phrase or symbol (a kebab-case word like "edge-case"
 * never beats "src/config.ts", and a workspace root never beats prose); a long
 * path keeps its tail (the filename is the recognisable part); a task with no
 * recognizable fragment falls back to `head…tail` of its first line.
 * Grapheme-safe.
 */
export function runLabel(task: string, options: RunLabelOptions = {}): string {
	const maxWidth = Math.max(1, options.maxWidth ?? RUN_LABEL_MAX);
	const source = firstMeaningfulLine(task) || oneLine(task);
	if (!source) return "";
	const fragment = pickFragment(extractKeyFragments(source, options.cwd), LABEL_MAX_RANK);
	const text = fragment?.text ?? source;
	if (visibleWidth(text) <= maxWidth) return text;
	return fragment ? shrinkRunLabel(text, maxWidth) : truncateHeadTail(text, maxWidth);
}

/** Narrow an already-extracted run label to a smaller budget. A path keeps
 * its tail because the filename is the recognisable part; prose keeps both
 * ends so a second squeeze never trades the distinguishing words away.
 * Grapheme-safe. */
export function shrinkRunLabel(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	if (/[\\/]/u.test(text) && !/\s/u.test(text)) {
		return `${TASK_SUMMARY_ELLIPSIS}${tailGraphemes(graphemes(text), Math.max(0, maxWidth - 1))}`;
	}
	return truncateHeadTail(text, maxWidth);
}

/** Bounded passes: each one re-cuts only the labels that still collide. */
const RESOLVE_PASSES = 4;

interface LabelCandidate {
	task: string;
	/** Explicit display label (a Swarm "@member"); never rewritten. */
	explicitLabel?: string;
	/** Directory the task's paths are relative to; the workspace root itself is ignored. */
	cwd?: string;
}

interface ResolveRunLabelsOptions {
	/** Columns each label may use; defaults to RUN_LABEL_MAX. */
	maxWidth?: number;
	/** Fill the width with as many key fragments as fit (tool-call previews)
	 * instead of one distinguishing fragment (row labels). */
	preview?: boolean;
}

function initialLabel(item: LabelCandidate, maxWidth: number, preview: boolean): string {
	const explicit = item.explicitLabel?.trim();
	if (explicit) return explicit;
	return preview
		? formatTaskSummary(item.task, maxWidth, true, item.cwd)
		: runLabel(item.task, { maxWidth, cwd: item.cwd });
}

/** Last path segment of a directory, used to tell identical briefs apart. */
function cwdTail(cwd: string): string {
	return cwd.split(/[\\/]/u).filter(Boolean).at(-1) ?? cwd;
}

function isWordGrapheme(value: string): boolean {
	return /[A-Za-z0-9_.\-/\\]/u.test(value);
}

/** Longest common prefix of the texts, never cutting an ASCII word,
 * identifier, or path in half. Grapheme-safe. */
function commonPrefix(texts: readonly string[]): string {
	const first = graphemes(texts[0] ?? "");
	const others = texts.slice(1).map((text) => graphemes(text));
	let length = first.length;
	for (const other of others) {
		let index = 0;
		while (index < length && index < other.length && first[index] === other[index]) index++;
		length = index;
	}
	while (length > 0 && isWordGrapheme(first[length - 1]!) && others.some((other) => isWordGrapheme(other[length] ?? ""))) {
		length--;
	}
	return first.slice(0, length).join("");
}

/** New labels for one group of runs whose current labels are identical. */
function resolveCollision(
	group: readonly number[],
	items: readonly LabelCandidate[],
	labels: readonly string[],
	maxWidth: number,
): Map<number, string> {
	const resolved = new Map<number, string>();
	const tasks = group.map((index) => oneLine(items[index]!.task));
	if (tasks.every((task) => task === tasks[0])) {
		// Identical briefs can only be told apart by where they run.
		const cwds = group.map((index) => items[index]!.cwd?.trim() ?? "");
		if (cwds.every(Boolean) && new Set(cwds.map((cwd) => cwd.toLowerCase())).size === cwds.length) {
			group.forEach((index, position) => {
				resolved.set(index, truncateHeadTail(`${labels[index]} (${cwdTail(cwds[position]!)})`, maxWidth));
			});
		}
		return resolved;
	}
	const fragmentSets = group.map((index, position) => extractKeyFragments(tasks[position]!, items[index]!.cwd));
	const counts = new Map<string, number>();
	for (const fragments of fragmentSets) {
		for (const fragment of new Set(fragments.map((candidate) => candidate.text.toLowerCase()))) {
			counts.set(fragment, (counts.get(fragment) ?? 0) + 1);
		}
	}
	const unresolved: number[] = [];
	group.forEach((index, position) => {
		// A fragment only one sibling names is the cheapest honest difference.
		const unique = fragmentSets[position]!.filter((fragment) =>
			fragment.kind !== "rootDir" && counts.get(fragment.text.toLowerCase()) === 1);
		const best = pickFragment(unique, 3);
		if (best) resolved.set(index, shrinkRunLabel(best.text, maxWidth));
		else unresolved.push(index);
	});
	if (unresolved.length > 1) {
		// Nothing unique to name: keep what differs after the shared opening.
		const texts = unresolved.map((index) => oneLine(items[index]!.task));
		const prefix = commonPrefix(texts);
		for (const [position, index] of unresolved.entries()) {
			const remainder = texts[position]!.slice(prefix.length).replace(LEADING_SEPARATORS, "");
			resolved.set(index, truncateHeadTail(remainder || texts[position]!, maxWidth));
		}
	}
	return resolved;
}

/**
 * Labels for runs shown together, so siblings never share one title: each
 * starts from its own task, then colliding labels are re-cut from what really
 * differs — a unique path or symbol, else the text after the longest common
 * prefix. Explicit labels stay untouched.
 */
export function resolveRunLabels(items: readonly LabelCandidate[], options: ResolveRunLabelsOptions = {}): string[] {
	const maxWidth = Math.max(1, options.maxWidth ?? RUN_LABEL_MAX);
	const preview = options.preview === true;
	const labels = items.map((item) => initialLabel(item, maxWidth, preview));
	for (let pass = 0; pass < RESOLVE_PASSES; pass++) {
		const groups = new Map<string, number[]>();
		for (const [index, label] of labels.entries()) {
			if (!label || items[index]!.explicitLabel?.trim()) continue;
			const key = label.toLowerCase();
			groups.set(key, [...(groups.get(key) ?? []), index]);
		}
		let changed = false;
		for (const group of groups.values()) {
			if (group.length < 2) continue;
			for (const [index, label] of resolveCollision(group, items, labels, maxWidth)) {
				if (labels[index] === label) continue;
				labels[index] = label;
				changed = true;
			}
		}
		if (!changed) break;
	}
	return labels;
}

function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return String(count);
}

/** Token flow in the pi-footer vocabulary: ↑input ↓output, R cache-read,
 * W cache-write; zero components are omitted. No cost — callers place it as
 * its own droppable part. */
export function formatUsageTokens(usage: UsageStats | undefined): string | undefined {
	if (!usage) return undefined;
	const parts: string[] = [];
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	return parts.length > 0 ? parts.join(" ") : undefined;
}

export function formatUsageCompact(usage: UsageStats): string {
	return [formatUsageTokens(usage), usageCostPart(usage)].filter(Boolean).join(" ");
}

/** Cost as its own droppable part: `$0.0421`, undefined when nothing accrued. */
function usageCostPart(usage: UsageStats | undefined): string | undefined {
	return usage?.cost ? `$${usage.cost.toFixed(4)}` : undefined;
}

/** Aggregate usage across the runs of a completion group. */
export function sumUsage(parts: readonly UsageStats[]): UsageStats {
	const total = emptyUsage();
	for (const part of parts) {
		total.input += part.input;
		total.output += part.output;
		total.cacheRead += part.cacheRead;
		total.cacheWrite += part.cacheWrite;
		total.cost += part.cost;
		total.contextTokens += part.contextTokens;
		total.turns += part.turns;
	}
	return total;
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	// Seconds stay visible at every magnitude: a long-running run is judged
	// by whether it is still moving, and "5s ago" is exactly that signal.
	if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${String(minutes % 60).padStart(2, "0")}m${String(seconds).padStart(2, "0")}s`;
}

function elapsedMilliseconds(run: RunView, now: number = Date.now()): number {
	let elapsed = run.elapsedMs;
	if (run.activeSince !== undefined) elapsed += Math.max(0, now - run.activeSince);
	return elapsed;
}

export function formatElapsed(run: RunView, now: number = Date.now()): string {
	if (run.startedAt === undefined && run.elapsedMs <= 0) return "";
	return formatDuration(elapsedMilliseconds(run, now));
}

/** Max length of the argument target inside a formatted activity line. */
const ACTIVITY_TARGET_MAX = 60;

const REDACTED = "<redacted>";

/** Remove credentials embedded in otherwise ordinary activity strings such as
 * shell commands and HTTP headers. */
function redactSensitiveText(value: string): string {
	let text = stripVTControlCharacters(value);
	text = text.replace(
		/(\bauthorization\s*:\s*(?:bearer|basic)\s+)([^\s'"`;,]+)/giu,
		`$1${REDACTED}`,
	);
	text = text.replace(
		/(\bbearer\s+)([A-Za-z0-9._~+/=-]{6,})/giu,
		`$1${REDACTED}`,
	);
	text = text.replace(
		/(\b(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|credential|cookie)\b\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s;&,]+)/giu,
		`$1${REDACTED}`,
	);
	text = text.replace(
		/((?:--?(?:api[-_]?key|access[-_]?token|token|password|secret|credential))\s+)(?:"[^"]*"|'[^']*'|\S+)/giu,
		`$1${REDACTED}`,
	);
	return text.replace(
		/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{16})\b/gu,
		REDACTED,
	);
}

/** Monitor activity is returned to the parent model and rendered in the terminal,
 * so treat every live string as untrusted before it reaches store state. */
function sanitizeActivityText(value: string): string {
	return redactSensitiveText(value).replace(/\s+/g, " ").trim();
}

function shortTarget(value: unknown): string {
	if (typeof value !== "string") return "";
	const oneLine = sanitizeActivityText(value);
	// Slice by code point so emoji / CJK-ext never leave a lone surrogate.
	const chars = [...oneLine];
	return chars.length > ACTIVITY_TARGET_MAX ? `${chars.slice(0, ACTIVITY_TARGET_MAX - 1).join("")}…` : oneLine;
}

/** A code-mode script's first meaningful line: the earliest line that is not
 * blank and not a `//` comment, shortened like any other activity target. */
function scriptLine(value: unknown): string {
	if (typeof value !== "string") return "";
	const line = value
		.split("\n")
		.map((part) => part.trim())
		.find((part) => part.length > 0 && !part.startsWith("//"));
	return line ? shortTarget(line) : "";
}

/** Newest-last rolling window of what a run has been doing, surfaced to the
 * parent model as a progress trail. */
const RECENT_ACTIVITY_MAX = 6;

/** Concise "what is it doing" text for a tool call: the tool name plus its single
 * most telling argument (path, command, pattern, ...) — never a raw JSON blob. */
export function formatToolActivity(toolName: string, args: unknown): string {
	const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
	const pick = (...keys: string[]): string => {
		for (const key of keys) {
			const s = shortTarget(a[key]);
			if (s) return s;
		}
		return "";
	};
	let target: string;
	switch (toolName) {
		// Pi ships one shell tool per platform flavor, all with a `command`
		// parameter: a Windows parent that swapped bash for powershell must still
		// show the command it is running, not a bare tool name.
		case "bash":
		case "powershell":
		case "shell":
			target = pick("command");
			break;
		case "read":
		case "edit":
		case "write":
		case "ls":
			target = pick("path", "file", "filePath");
			break;
		case "grep":
		case "find":
			target = pick("pattern", "query", "path");
			break;
		case "codemode":
			// A script is source, not a target: name its first meaningful line so the
			// trail shows what the child is doing instead of a code blob.
			target = scriptLine(a.code);
			break;
		default:
			target = pick("path", "command", "query", "pattern", "url", "file", "task");
	}
	const safeToolName = sanitizeActivityText(toolName) || "tool";
	return target ? `${safeToolName} ${target}` : safeToolName;
}

// ---------------------------------------------------------------------------
// MonitorStore
// ---------------------------------------------------------------------------

export class MonitorStore {
	private runs: RunView[] = [];
	private nextId = 1;
	private subscribers = new Set<() => void>();

	beginTurn(): void {
		// Clear finished runs from a previous turn, but keep active and parked
		// threads so concurrent work is not wiped between parent turns.
		const next = this.runs.filter(
			(r) => isRunActiveStatus(r.status) || r.status === "parked",
		);
		if (next.length === this.runs.length) return;
		this.runs = next;
		this.notify();
	}

	/** Reserve a stable id for a durable result that must remain independently
	 * addressable without appearing as a live monitor row. */
	reserveRunId(): number {
		return this.nextId++;
	}

	/** Keep newly allocated ids above a restored id so reload-restored threads
	 * never collide with runs started in the current process. */
	ensureNextIdAbove(id: number): void {
		if (id >= this.nextId) this.nextId = id + 1;
	}


	/** Re-register a durable thread restored from a previous process. The row
	 * keeps its stable id and historical elapsed time. */
	restoreRun(view: Pick<RunView, "id" | "agent" | "task" | "status"> & Partial<RunView>): void {
		if (this.find(view.id)) return;
		const explicitLabel = view.label?.trim();
		this.runs.push({
			usage: emptyUsage(),
			elapsedMs: 0,
			...view,
			label: explicitLabel || runLabel(view.task, { cwd: view.cwd }),
			...(explicitLabel ? { explicitLabel: true } : {}),
		});
		this.ensureNextIdAbove(view.id);
		this.refreshLabels();
		this.notify();
	}

	addRun(
		agent: string,
		task: string,
		model?: string,
		thinking?: string,
		isolation?: IsolationMode,
		options?: { label?: string; cwd?: string },
	): number {
		const id = this.reserveRunId();
		const explicitLabel = options?.label?.trim();
		this.runs.push({
			id,
			agent,
			task,
			label: explicitLabel || runLabel(task, { cwd: options?.cwd }),
			...(explicitLabel ? { explicitLabel: true } : {}),
			...(options?.cwd ? { cwd: options.cwd } : {}),
			model,
			thinking,
			status: "queued",
			usage: emptyUsage(),
			elapsedMs: 0,
			...(isolation ? { isolation, integrationStatus: isolation === "worktree" ? "pending" : undefined } : {}),
		});
		this.refreshLabels();
		this.notify();
		return id;
	}

	/** A task-derived label depends on which runs are shown together: a new
	 * sibling can make an earlier label ambiguous, so every non-explicit label
	 * is re-cut whenever the roster changes. */
	private refreshLabels(): void {
		const labels = resolveRunLabels(this.runs.map((run) => ({
			task: run.task,
			...(run.explicitLabel ? { explicitLabel: run.label } : {}),
			...(run.cwd ? { cwd: run.cwd } : {}),
		})));
		this.runs.forEach((run, index) => {
			if (!run.explicitLabel) run.label = labels[index] ?? "";
		});
	}

	setStatus(id: number, status: RunStatus): void {
		const run = this.find(id);
		if (!run) return;
		const previousStatus = run.status;
		const terminal = status === "parked" || status === "done" || status === "failed";
		if (previousStatus === status && (!terminal || run.endedAt !== undefined)) return;
		const wasExecuting = previousStatus === "running" || previousStatus === "interrupting";
		const isExecuting = status === "running" || status === "interrupting";
		const now = Date.now();
		run.status = status;
		if (isExecuting && !wasExecuting) {
			run.startedAt ??= now;
			run.activeSince = now;
			run.endedAt = undefined;
		} else if (!isExecuting && wasExecuting && run.activeSince !== undefined) {
			run.elapsedMs += Math.max(0, now - run.activeSince);
			run.activeSince = undefined;
		}
		if (terminal && run.endedAt === undefined) {
			run.endedAt = now;
		}
		this.notify();
	}
	setUsage(id: number, usage: UsageStats, model?: string): void {
		const run = this.find(id);
		if (!run) return;
		run.usage = { ...usage };
		if (model) run.model = model;
		this.notify();
	}

	/** Record the model of the current attempt. */
	setModel(id: number, model?: string): void {
		const run = this.find(id);
		if (!run || !model || run.model === model) return;
		run.model = model;
		this.notify();
	}

	/** Record the capability-clamped thinking level for the active model. */
	setThinking(id: number, thinking?: string): void {
		const run = this.find(id);
		if (!run || !thinking || run.thinking === thinking) return;
		run.thinking = thinking;
		this.notify();
	}

	/** Update the run's current one-line activity (what it is doing now). */
	setActivity(id: number, text: string): void {
		const run = this.find(id);
		if (!run) return;
		const safe = sanitizeActivityText(text) || undefined;
		// Every streamed thinking/text delta reports the same activity; skip the
		// notification (and the widget re-render it triggers) when nothing changed.
		if (run.activity === safe) return;
		run.activity = safe;
		if (safe) this.pushRecentActivity(run, safe);
		this.notify();
	}

	/** Record a tool starting and update the run's visible activity. */
	recordToolStart(id: number, toolName: string, activity: string): void {
		const run = this.find(id);
		if (!run) return;
		const safeToolName = sanitizeActivityText(toolName) || "tool";
		const safeActivity = sanitizeActivityText(activity) || safeToolName;
		run.activity = safeActivity;
		this.pushRecentActivity(run, safeActivity);
		this.notify();
	}

	/** Record a failed tool; successful completions keep their last activity
	 * until the next model event supplies a more useful description. */
	recordToolEnd(id: number, toolName: string, isError: boolean): void {
		if (!isError) return;
		const run = this.find(id);
		if (!run) return;
		const failed = `✗ ${sanitizeActivityText(toolName) || "tool"} failed`;
		run.activity = failed;
		this.pushRecentActivity(run, failed);
		this.notify();
	}

	setIsolation(
		id: number,
		isolation: IsolationMode,
		integrationStatus?: RunIntegrationStatus,
		worktreeId?: string,
	): void {
		const run = this.find(id);
		if (!run) return;
		const nextWorktreeId = worktreeId ?? run.worktreeId;
		if (run.isolation === isolation && run.integrationStatus === integrationStatus && run.worktreeId === nextWorktreeId) return;
		run.isolation = isolation;
		run.integrationStatus = integrationStatus;
		run.worktreeId = nextWorktreeId;
		this.notify();
	}

	getElapsedMs(id: number): number | undefined {
		const run = this.find(id);
		return run ? elapsedMilliseconds(run) : undefined;
	}

	/** Look up a run by id without removing it. */
	findRun(id: number): RunView | undefined {
		return this.find(id);
	}

	/** Remove all runs (used on session shutdown so stale state never leaks
	 * into the next session). Does not reset the id counter so in-flight
	 * finishRun calls from the old session remain safe no-ops. */
	clear(): void {
		if (this.runs.length === 0) return;
		this.runs = [];
		this.notify();
	}

	/** Remove a run after publication. Returns the removed run. */
	removeRun(id: number): RunView | undefined {
		const index = this.runs.findIndex((r) => r.id === id);
		if (index === -1) return undefined;
		const [run] = this.runs.splice(index, 1);
		this.notify();
		return run;
	}

	getRuns(): RunView[] {
		return this.runs;
	}

	subscribe(cb: () => void): () => void {
		this.subscribers.add(cb);
		return () => {
			this.subscribers.delete(cb);
		};
	}

	summarize(run: RunView): string {
		const usage = formatUsageCompact(run.usage);
		const parts = [run.agent, run.label].filter((part): part is string => Boolean(part));
		if (run.model) parts.push(run.model);
		if (run.thinking) parts.push(`thinking ${run.thinking}`);
		if (run.isolation === "worktree") parts.push(formatWorktreeStatus(run.integrationStatus));
		if (usage) parts.push(usage);
		const elapsed = formatElapsed(run);
		if (elapsed) parts.push(elapsed);
		return parts.join(" · ");
	}

	private find(id: number): RunView | undefined {
		return this.runs.find((r) => r.id === id);
	}

	/** Newest-last rolling activity window; consecutive duplicates collapse. */
	private pushRecentActivity(run: RunView, text: string): void {
		const recent = run.recentActivity ?? [];
		if (recent[recent.length - 1] !== text) recent.push(text);
		if (recent.length > RECENT_ACTIVITY_MAX) recent.splice(0, recent.length - RECENT_ACTIVITY_MAX);
		run.recentActivity = recent;
	}

	private notify(): void {
		for (const cb of this.subscribers) {
			try {
				cb();
			} catch {
				/* subscriber errors must not break the store */
			}
		}
	}
}

export const monitor = new MonitorStore();

// ---------------------------------------------------------------------------
// Status icons
// ---------------------------------------------------------------------------

export function statusIcon(status: RunStatus, theme: Theme): string {
	switch (status) {
		case "running":
			return theme.fg("accent", "●");
		case "interrupting":
			return theme.fg("warning", "◐");
		case "parked":
			return theme.fg("dim", "■");
		case "done":
			return theme.fg("success", "✓");
		case "failed":
			return theme.fg("error", "✗");
		default:
			return theme.fg("dim", "○");
	}
}

/** The widget and the waiting tool card show the same lifecycle transition. */
export function statusLabel(run: RunView): string {
	if (run.integrationStatus === "finalizing" && (run.status === "running" || run.status === "queued")) return "applying";
	if (run.status === "queued") return run.activity?.startsWith("waiting for ") ? "queued" : "starting";
	if (run.status === "interrupting") return "stopping";
	if (run.status === "parked") return "interrupted";
	return run.status;
}
