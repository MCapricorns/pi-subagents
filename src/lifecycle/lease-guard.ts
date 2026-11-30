/**
 * Runtime anti-duplication guard for subagent leases and main-turn tools.
 *
 * Tracks active child tool scopes alongside brief-claimed paths so:
 * - Main cannot concurrently edit/write files owned by an active or settling worker.
 * - Main cannot duplicate active subagents' file reads or identical searches in parallel
 *   with a running child (while still reading result artifacts and reviewing settled work).
 * - Overlapping shared workers are merged within a batch or queued serially behind live owners.
 * - Same-turn tool batches cannot collide across main tools and subagent dispatches.
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { isPathInside } from "../isolation/worktree.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";
import { statusDisplayState } from "./thread-shared.ts";

interface ExtractedTargets {
	files: Set<string>;
	dirs: Set<string>;
}

interface LiveThreadLease {
	inspectedFiles: Set<string>;
	writtenFiles: Set<string>;
	searchSignatures: Set<string>;
}

interface PendingDispatchTask {
	agent: string;
	task: string;
	cwd: string;
	readTargets: ExtractedTargets;
	writeTargets: ExtractedTargets;
}

interface PendingDispatchEntry {
	toolCallId: string;
	tasks: PendingDispatchTask[];
}

interface TurnMainActivity {
	readFiles: Set<string>;
	writtenFiles: Set<string>;
	pendingSteers: Set<string>;
}

interface InFlightMainAction {
	kind: "read" | "write" | "steer";
	key: string;
}

interface LeaseGuardState {
	threadLeases: Map<number, LiveThreadLease>;
	pendingDispatches: Map<string, PendingDispatchEntry>;
	mainActivity: TurnMainActivity;
	inFlightMainActions: Map<string, InFlightMainAction>;
}

const guardStates = new WeakMap<SubagentRuntime, LeaseGuardState>();

function getState(runtime: SubagentRuntime): LeaseGuardState {
	let state = guardStates.get(runtime);
	if (!state) {
		state = {
			threadLeases: new Map(),
			pendingDispatches: new Map(),
			mainActivity: {
				readFiles: new Set(),
				writtenFiles: new Set(),
				pendingSteers: new Set(),
			},
			inFlightMainActions: new Map(),
		};
		guardStates.set(runtime, state);
	}
	return state;
}

function emptyTargets(): ExtractedTargets {
	return { files: new Set(), dirs: new Set() };
}

function normalizedText(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

function isSameOrInside(parent: string, child: string): boolean {
	return isPathInside(comparablePath(parent), comparablePath(child));
}

function isInsideSubagentsRoot(runtime: Pick<SubagentRuntime, "configPath">, candidatePath: string): boolean {
	try {
		return isSameOrInside(getSubagentsRoot(runtime.configPath), candidatePath);
	} catch {
		return false;
	}
}

const NEGATIVE_CLAUSE_RE =
	/(?:\b(?:out[- ]of[- ]scope|not in scope|do not (?:touch|edit|modify|write|change|update|read|inspect|break)|don't (?:touch|edit|modify|write|change|update|read|inspect|break)|must not (?:touch|edit|modify|write|change|update)|never (?:touch|edit|modify|write|change)|avoid (?:touching|editing|modifying|changing)|without (?:touching|editing|modifying|changing)|leave\b[^.!?\n]*\buntouched|keep\b[^.!?\n]*\bunchanged|excluding?|except)\b|范围外|非本任务范围|不要(?:改|修改|动|编辑|写|读|碰)|不(?:修改|改动)|别改|勿(?:改|修改|动|编辑|写)|禁止修改|不包括|除了)/iu;

const EXPLICIT_WRITE_HEADER_RE =
	/^(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|editable (?:files?|paths?)|target (?:files?|paths?)|modify only|edit only|修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)(?:\s*\([^)]*\))?$/iu;

const NEGATIVE_HEADER_RE =
	/^(?:out[- ]of[- ]scope(?:\s+boundaries)?|non[- ]goals?|not in scope|do not (?:touch|edit|modify|write|change|update)|don't (?:touch|edit|modify|write|change|update)|never (?:touch|edit|modify|write|change)|untouched|exclud(?:ed|ing)|范围外|非本任务范围|不修改|不要修改|不要动|勿改|禁止修改|排除)(?:\s*\([^)]*\))?$/iu;

const NON_WRITE_HEADER_RE =
	/^(?:context|background|verified facts?|facts?|reference(?:s|\s+files?)?|read[- ]only(?:\s+(?:files?|paths?))?|existing\s+(?:code|implementation|behavior)|checks?|verification|test\s+commands?|commands?(?:\s+to\s+run)?|acceptance(?:\s+criteria)?|constraints?|notes?|evidence|sources?|callers?|背景|上下文|已知事实|已验证事实|参考|参考文件|只读|检查|验证|验收标准|约束|备注|调用方)(?:\s*\([^)]*\))?$/iu;

const EXPLICIT_WRITE_INLINE_RE =
	/(?:\b(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|modify only|edit only)\b(?:\*{1,2}|_{1,2})?[:\s]|(?:修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)(?:\*{1,2}|_{1,2})?[:：\s])/iu;

const REFERENCE_TAIL_RE =
	/(?:\b(?:based on|follow(?:ing)?(?: the pattern in)?|pattern in|compare(?:d)? (?:with|against)|matching\s+(?:the\s+)?(?:pattern|style|convention|behavior|format)\s+(?:in|of)|see(?: also)?|refer(?:ence|ring)? to|read[- ]only|according to)\b[^,;.!?\n]*|\bper\s+[`"'(\[]?[^\s,;.!?)\]`"']+(?!-)|\b(?:described|defined|declared|documented|specified|exported|shown|located)\s+(?:in|by|at)\s+[`"'(\[]?[^\s,;.!?)\]`"']+|\b(?:using|reusing|importing?)\b[^,;.!?\n]*?\bfrom\s+[`"'(\[]?[^\s,;.!?)\]`"']+|(?:详见|参见)[^，。；！？\n]*|(?:参考|对照|参照|仅作参考|只读|依据|根据|复用|定义在)[^，。；！？\n]*?(?=(?:修改|改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|调整|优化|补充|完善)|[，。；！？\n]|$))/giu;

const WRITE_VERB_RE =
	/\b(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|wire|integrate|migrate|extract|inline|split|merge|format|document|adjust|change|tweak|polish|harden|simplify|deduplicate|stabilize|handle|support|expose|export|register|bind|extend|bump|sync|restore|rework|port|convert|upgrade)\b|改|修改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|重命名|移动|替换|接入|迁移|提取|合并|拆分|调整|优化|补充|完善|增加|去掉|移除|恢复|同步|升级|补测/iu;
/** Indicative state clauses ("index.html is split into parts", "tree is clean",
 * "styles are inline") describe existing state, not an edit. Modal passives
 * ("must be split") still count, and regular verbs' past participles already do
 * not match WRITE_VERB_RE so base forms ("goal is update ...") stay matched. */
const DESCRIPTIVE_PASSIVE_RE =
	/\b(?:is|are|was|were)\s+(?:(?:already|now|then|currently|also|not)\s+)?(?:split|clean|inline)\b/giu;

const SENTENCE_END_RE = /[。!?]+|\.(?=\s|$)/u;
const SENTENCE_SPLIT_RE = /[;；。!?]+|\.(?=\s|$)/u;
const FALLBACK_SUBCLAUSE_SPLIT_RE =
	/[,，]|\b(?:and then|then|before|after)\b|\band\s+(?=(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|read|inspect|check|verify|review|run)\b)|(?:然后|再|并|并且)/iu;
const STRIP_LINE_PREFIX_RE = /^\s*(?:#{1,6}\s+|(?:[-*•]|\d+[.)])\s+)+/u;
const BULLET_OR_INDENTED_RE = /^(?:\s*(?:[-*•]|\d+[.)])\s+|(?:\t| {2,})\S)/u;
const PATH_LIST_CONNECTOR_RE = /^(?:and|&|or|、|和|以及)$/iu;
const CODEMODE_SUBAGENT_TOOL_RE = /\btools\s*(?:\??\.\s*|\[\s*["'`])(subagent(?:_(?:status|message|stop))?)\b/u;

type SectionKind = "explicit-write" | "negative" | "non-write";

const URL_RE = /https?:\/\/\S+/giu;
const SLASH_PATH_RE = /(?<![A-Za-z0-9_@.-])(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_.*\\/-]+/gu;
const BARE_FILE_EXTENSIONS = "ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|yml|yaml|toml|rs|go|py|css|scss|html|sh|ps1|sql|lock|c|cc|cpp|h|hpp|java|rb|php";
const BARE_FILE_RE = new RegExp(`(?<![A-Za-z0-9_.\\\\/-])[A-Za-z0-9_-]+\\.(?:${BARE_FILE_EXTENSIONS})(?![A-Za-z0-9_.(\\\\/-])`, "gu");
const BARE_FILE_EXACT_RE = new RegExp(`^[A-Za-z0-9_-]+\\.(?:${BARE_FILE_EXTENSIONS})$`, "u");
const BROAD_TOP_DIRS = new Set(["src", "test", "tests", "lib", "dist", "docs", "scripts", "packages"]);

function cleanCandidateToken(raw: string): string {
	return raw
		.trim()
		.replace(/^[`"'(\[{<]+/u, "")
		.replace(/[`"'),.;:!?>\]}]+$/u, "")
		.replace(/:\d+(?::\d+)?$/u, "");
}

function classifyPathToken(token: string, cwd: string): { path: string; kind: "file" | "dir" } | undefined {
	const cleaned = cleanCandidateToken(token);
	if (!cleaned || cleaned === "." || cleaned === "..") return undefined;
	if (/[*?{}]/u.test(cleaned)) return undefined;

	const hasSlash = /[\\/]/u.test(cleaned);
	const trailingSlash = /[\\/]$/u.test(cleaned);
	const lastSegment = cleaned.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
	const hasExtension = /\.[A-Za-z0-9]{1,10}$/u.test(lastSegment) && !lastSegment.startsWith(".");

	if (hasSlash && !trailingSlash && !hasExtension) {
		// Reject prose slash pairs such as TUI/RPC, read/write, 3/5 and single-segment
		// slash commands/routes (/subagents-cleanup, /api) unless explicitly prefixed
		// (`./foo`, `C:\foo`), nested (`a/b/c`, `/tmp/repo`), or existing on disk.
		const explicitRel = /^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/])/u.test(cleaned);
		const leadingSlash = cleaned.startsWith("/");
		const segmentCount = cleaned.split(/[\\/]/u).filter(Boolean).length;
		const resolved = resolve(cwd, cleaned);
		if (existsSync(resolved)) {
			try {
				const st = statSync(resolved);
				return { path: comparablePath(resolved), kind: st.isDirectory() ? "dir" : "file" };
			} catch {
				/* fall back to structural classification */
			}
		}
		if (leadingSlash && segmentCount < 2) return undefined;
		if (!explicitRel && !leadingSlash && segmentCount < 3) return undefined;
	}

	const resolved = resolve(cwd, cleaned);
	if (trailingSlash) return { path: comparablePath(resolved), kind: "dir" };
	if (hasExtension) return { path: comparablePath(resolved), kind: "file" };
	if (existsSync(resolved)) {
		try {
			if (statSync(resolved).isDirectory()) return { path: comparablePath(resolved), kind: "dir" };
		} catch {
			/* ignore stat errors */
		}
	}
	return { path: comparablePath(resolved), kind: "file" };
}

function isSpecificDirectory(dirPath: string, cwd: string, explicitWriteScope: boolean): boolean {
	const root = comparablePath(resolve(cwd));
	if (dirPath === root) return false;
	const rel = relative(root, dirPath);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
	const segments = rel.split(/[\\/]/u).filter(Boolean);
	if (segments.length === 0) return false;
	if (!explicitWriteScope && segments.length === 1 && BROAD_TOP_DIRS.has(segments[0]!.toLowerCase())) {
		return false;
	}
	return explicitWriteScope || segments.length >= 2;
}

function collectPathsFromSegment(
	segment: string,
	cwd: string,
	out: ExtractedTargets,
	explicitWriteScope: boolean,
	allowDirs = true,
): void {
	const sanitized = segment.replace(URL_RE, " ");
	const tokens = new Set<string>();
	for (const match of sanitized.matchAll(SLASH_PATH_RE)) tokens.add(match[0]);
	for (const match of sanitized.matchAll(BARE_FILE_RE)) tokens.add(match[0]);
	for (const token of tokens) {
		const classified = classifyPathToken(token, cwd);
		if (!classified) continue;
		if (classified.kind === "file") {
			out.files.add(classified.path);
		} else if (allowDirs && isSpecificDirectory(classified.path, cwd, explicitWriteScope)) {
			out.dirs.add(classified.path);
		}
	}
}

function classifyHeaderLabel(rawLabel: string): SectionKind | undefined {
	const cleaned = rawLabel.replace(/^[*_`\s]+|[*_`\s]+$/gu, "").trim();
	if (!cleaned) return undefined;
	const parts = cleaned.split(/\s*[/&]\s*/u).map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) return undefined;
	if (parts.every((part) => EXPLICIT_WRITE_HEADER_RE.test(part))) return "explicit-write";
	if (parts.every((part) => NEGATIVE_HEADER_RE.test(part))) return "negative";
	if (parts.every((part) => NON_WRITE_HEADER_RE.test(part))) return "non-write";
	return undefined;
}

function parseSectionHeader(rawLine: string): { kind: SectionKind; remainder: string } | undefined {
	const isMarkdownHeading = /^\s*#{1,6}\s+/u.test(rawLine);
	const stripped = rawLine.replace(STRIP_LINE_PREFIX_RE, "").trim();
	if (!stripped) return undefined;
	const colonMatch = /^(?:[*_`]{1,2})?([^:：\n]{1,60}?)(?:[*_`]{1,2})?\s*[:：](?:[*_`]{1,2})?\s*(.*)$/u.exec(stripped);
	if (colonMatch) {
		const kind = classifyHeaderLabel(colonMatch[1]!);
		if (kind) return { kind, remainder: colonMatch[2] ?? "" };
	}
	if (isMarkdownHeading) {
		const kind = classifyHeaderLabel(stripped);
		if (kind) return { kind, remainder: "" };
	}
	return undefined;
}

function stripNegativeTail(text: string): string {
	const negMatch = NEGATIVE_CLAUSE_RE.exec(text);
	return (negMatch ? text.slice(0, negMatch.index) : text).trim();
}

/** A write verb counts only in prose: file names such as `split.mjs` and
 * descriptive state clauses never claim a write. Only classified path tokens
 * are stripped so prose slash pairs such as `Edit/update` keep their intent. */
function hasWriteIntent(text: string, cwd: string): boolean {
	const prose = text
		.replace(URL_RE, " ")
		.replace(SLASH_PATH_RE, (token) => (classifyPathToken(token, cwd) ? " " : token))
		.replace(BARE_FILE_RE, " ")
		.replace(DESCRIPTIVE_PASSIVE_RE, " ");
	return WRITE_VERB_RE.test(prose);
}

function collectExplicitWriteSegment(segment: string, cwd: string, out: ExtractedTargets): void {
	const kept = stripNegativeTail(segment);
	if (!kept) return;
	for (const sub of kept.split(/[,，]/u)) {
		const withoutReference = sub.replace(REFERENCE_TAIL_RE, "").trim();
		if (!withoutReference) continue;
		collectPathsFromSegment(withoutReference, cwd, out, true, true);
	}
}

function isPurePathListLine(trimmed: string, cwd: string): boolean {
	const withoutUrls = trimmed.replace(URL_RE, " ");
	const rawTokens = withoutUrls
		.split(/[\s,，;；]+/u)
		.map((token) => token.trim())
		.filter(Boolean);
	if (rawTokens.length === 0) return false;
	let pathCount = 0;
	for (const token of rawTokens) {
		if (PATH_LIST_CONNECTOR_RE.test(token)) continue;
		const cleaned = cleanCandidateToken(token);
		if (!cleaned || (!/[\\/]/u.test(cleaned) && !BARE_FILE_EXACT_RE.test(cleaned))) return false;
		if (!classifyPathToken(cleaned, cwd)) return false;
		pathCount++;
	}
	return pathCount > 0;
}

function pruneBroadParentDirs(targets: ExtractedTargets): void {
	for (const dir of [...targets.dirs]) {
		let narrowed = false;
		for (const file of targets.files) {
			if (isSameOrInside(dir, file)) {
				narrowed = true;
				break;
			}
		}
		if (!narrowed) {
			for (const otherDir of targets.dirs) {
				if (otherDir !== dir && isSameOrInside(dir, otherDir)) {
					narrowed = true;
					break;
				}
			}
		}
		if (narrowed) targets.dirs.delete(dir);
	}
}

const MERGED_WORKER_HEADER_RE =
	/^One worker owns these (\d+) related parts because they write the same files \([^\n]+\)\. Complete every part as one coherent change\.\r?\n\r?\n(?=## Part 1\r?\n)/u;

/** Combine overlapping same-turn worker briefs into one brief whose individual
 * parts remain independently parseable by `extractBriefTargets`. */
export function formatMergedWorkerTask(parts: readonly string[], overlapPaths: readonly string[]): string {
	return [
		`One worker owns these ${parts.length} related parts because they write the same files (${overlapPaths.join(", ")}). Complete every part as one coherent change.`,
		...parts.map((part, index) => `## Part ${index + 1}\n${part}`),
	].join("\n\n");
}

function splitMergedWorkerParts(task: string): string[] | undefined {
	const header = MERGED_WORKER_HEADER_RE.exec(task);
	if (!header) return undefined;
	const expectedCount = Number(header[1]);
	if (!Number.isInteger(expectedCount) || expectedCount < 2) return undefined;
	let cursor = header[0].length;
	const parts: string[] = [];
	for (let index = 1; index <= expectedCount; index++) {
		const prefix = `## Part ${index}\n`;
		const crlfPrefix = `## Part ${index}\r\n`;
		if (task.startsWith(prefix, cursor)) cursor += prefix.length;
		else if (task.startsWith(crlfPrefix, cursor)) cursor += crlfPrefix.length;
		else return undefined;
		if (index === expectedCount) {
			parts.push(task.slice(cursor));
			break;
		}
		const nextLf = task.indexOf(`\n\n## Part ${index + 1}\n`, cursor);
		const nextCrlf = task.indexOf(`\r\n\r\n## Part ${index + 1}\r\n`, cursor);
		const next = nextLf === -1 ? nextCrlf : nextCrlf === -1 ? nextLf : Math.min(nextLf, nextCrlf);
		if (next === -1) return undefined;
		parts.push(task.slice(cursor, next));
		cursor = next + (next === nextCrlf ? 4 : 2);
	}
	return parts;
}

/** Extract claimed file and specific directory targets from a subagent brief,
 * ignoring negative/out-of-scope sections and (for write mode) context/check
 * sections, reference phrases, and non-write clauses. */
export function extractBriefTargets(task: string, cwd: string, mode: "read" | "write"): ExtractedTargets {
	const mergedParts = splitMergedWorkerParts(task);
	if (mergedParts) {
		const combined = emptyTargets();
		for (const part of mergedParts) {
			const partTargets = extractBriefTargetsSingle(part, cwd, mode);
			for (const file of partTargets.files) combined.files.add(file);
			for (const dir of partTargets.dirs) combined.dirs.add(dir);
		}
		return combined;
	}
	return extractBriefTargetsSingle(task, cwd, mode);
}

function extractBriefTargetsSingle(task: string, cwd: string, mode: "read" | "write"): ExtractedTargets {
	const readOut = emptyTargets();
	const explicitOut = emptyTargets();
	const fallbackSentences: string[] = [];

	const processSentence = (sentence: string): void => {
		const inlineHeader = parseSectionHeader(sentence);
		if (inlineHeader) {
			if (inlineHeader.kind === "negative") return;
			if (inlineHeader.kind === "non-write") {
				if (mode === "read") {
					const kept = stripNegativeTail(inlineHeader.remainder);
					if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
				}
				return;
			}
			if (mode === "read") {
				const kept = stripNegativeTail(inlineHeader.remainder);
				if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
			} else {
				collectExplicitWriteSegment(inlineHeader.remainder, cwd, explicitOut);
			}
			return;
		}
		const kept = stripNegativeTail(sentence);
		if (!kept) return;
		if (mode === "read") {
			collectPathsFromSegment(kept, cwd, readOut, false, true);
			return;
		}
		const inlineMatch = EXPLICIT_WRITE_INLINE_RE.exec(kept);
		if (inlineMatch) {
			collectExplicitWriteSegment(kept.slice(inlineMatch.index), cwd, explicitOut);
			return;
		}
		fallbackSentences.push(kept);
	};

	let activeSection: { kind: SectionKind; strictBulletsOnly: boolean; hasItems: boolean } | undefined;
	for (const rawLine of task.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed) {
			if (activeSection?.hasItems) activeSection = undefined;
			continue;
		}
		const header = parseSectionHeader(rawLine);
		if (header) {
			const rem = header.remainder.trim();
			if (!rem) {
				activeSection = { kind: header.kind, strictBulletsOnly: false, hasItems: false };
				continue;
			}
			const sentences = rem.split(SENTENCE_END_RE).map((part) => part.trim()).filter(Boolean);
			const first = sentences[0] ?? "";
			const semicolonParts = first.split(/[;；]+/u).map((part) => part.trim()).filter(Boolean);
			let delegatedSemicolon = false;
			for (let idx = 0; idx < semicolonParts.length; idx++) {
				const part = semicolonParts[idx]!;
				if (idx > 0 && (parseSectionHeader(part) || NEGATIVE_CLAUSE_RE.exec(part)?.index === 0)) {
					delegatedSemicolon = true;
					processSentence(part);
					continue;
				}
				if (delegatedSemicolon) {
					processSentence(part);
					continue;
				}
				if (header.kind === "explicit-write") {
					if (mode === "read") {
						const kept = stripNegativeTail(part);
						if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
					} else {
						collectExplicitWriteSegment(part, cwd, explicitOut);
					}
				} else if (header.kind === "non-write" && mode === "read") {
					const kept = stripNegativeTail(part);
					if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
				}
			}
			for (const extra of sentences.slice(1)) processSentence(extra);
			activeSection = sentences.length <= 1 && !delegatedSemicolon
				? { kind: header.kind, strictBulletsOnly: true, hasItems: true }
				: undefined;
			continue;
		}

		if (activeSection) {
			const continues = BULLET_OR_INDENTED_RE.test(rawLine)
				|| (!activeSection.strictBulletsOnly && isPurePathListLine(trimmed, cwd));
			if (!continues) activeSection = undefined;
		}

		if (activeSection) {
			activeSection.hasItems = true;
			if (activeSection.kind === "negative") continue;
			if (activeSection.kind === "non-write") {
				if (mode === "write") continue;
				const kept = stripNegativeTail(trimmed);
				if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
				continue;
			}
			if (mode === "read") {
				const kept = stripNegativeTail(trimmed);
				if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true);
			} else {
				collectExplicitWriteSegment(trimmed, cwd, explicitOut);
			}
			continue;
		}

		for (const sentence of trimmed.split(SENTENCE_SPLIT_RE)) {
			const clean = sentence.trim();
			if (clean) processSentence(clean);
		}
	}

	if (mode === "read") return readOut;
	if (explicitOut.files.size > 0 || explicitOut.dirs.size > 0) {
		pruneBroadParentDirs(explicitOut);
		return explicitOut;
	}

	const fallbackOut = emptyTargets();
	for (const sentence of fallbackSentences) {
		for (const sub of sentence.split(FALLBACK_SUBCLAUSE_SPLIT_RE)) {
			const withoutReference = sub.replace(REFERENCE_TAIL_RE, "").trim();
			if (!withoutReference || !hasWriteIntent(withoutReference, cwd)) continue;
			collectPathsFromSegment(withoutReference, cwd, fallbackOut, false, false);
		}
	}
	return fallbackOut;
}

function resolveChildArgPath(
	runtime: Pick<SubagentRuntime, "configPath">,
	thread: Pick<SubagentThread, "cwd" | "executionCwd">,
	rawPath: string,
): string | undefined {
	if (!rawPath || typeof rawPath !== "string") return undefined;
	const trimmed = rawPath.trim();
	if (!trimmed) return undefined;
	if (!isAbsolute(trimmed)) {
		const mapped = resolve(thread.cwd, trimmed);
		return isInsideSubagentsRoot(runtime, mapped) ? undefined : comparablePath(mapped);
	}
	if (isSameOrInside(thread.executionCwd, trimmed)) {
		const rel = relative(thread.executionCwd, trimmed);
		const mapped = resolve(thread.cwd, rel);
		return isInsideSubagentsRoot(runtime, mapped) ? undefined : comparablePath(mapped);
	}
	if (isInsideSubagentsRoot(runtime, trimmed)) return undefined;
	return comparablePath(trimmed);
}

function extractArgPathStrings(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const record = args as Record<string, unknown>;
	const values: string[] = [];
	for (const key of ["path", "file_path", "filePath", "target"]) {
		if (typeof record[key] === "string") values.push(record[key]);
	}
	if (Array.isArray(record.paths)) {
		for (const entry of record.paths) {
			if (typeof entry === "string") values.push(entry);
		}
	}
	return values;
}

function buildSearchSignature(toolName: string, resolvedPath: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	if (toolName === "ls") return `ls|${resolvedPath}`;
	if (toolName === "grep" || toolName === "find") {
		const pattern = typeof record.pattern === "string" ? normalizedText(record.pattern) : "";
		return `${toolName}|${resolvedPath}|${pattern}`;
	}
	return undefined;
}

function getOrCreateThreadLease(state: LeaseGuardState, runId: number): LiveThreadLease {
	let lease = state.threadLeases.get(runId);
	if (!lease) {
		lease = {
			inspectedFiles: new Set(),
			writtenFiles: new Set(),
			searchSignatures: new Set(),
		};
		state.threadLeases.set(runId, lease);
	}
	return lease;
}

/** Track paths and searches executed by an active child so main avoids repeating them. */
export function recordChildToolStart(
	runtime: SubagentRuntime,
	runId: number,
	toolName: string,
	args: unknown,
): void {
	const thread = runtime.threads.get(runId);
	if (!thread || thread.retired) return;
	const state = getState(runtime);
	const lease = getOrCreateThreadLease(state, runId);
	const argPaths = extractArgPathStrings(args);
	if (toolName === "edit" || toolName === "write") {
		for (const raw of argPaths) {
			const resolved = resolveChildArgPath(runtime, thread, raw);
			if (resolved) lease.writtenFiles.add(resolved);
		}
		return;
	}
	if (toolName === "read") {
		for (const raw of argPaths) {
			const resolved = resolveChildArgPath(runtime, thread, raw);
			if (resolved) lease.inspectedFiles.add(resolved);
		}
		return;
	}
	if (toolName === "grep" || toolName === "find" || toolName === "ls") {
		const rawPath = argPaths[0] ?? ".";
		const resolved = resolveChildArgPath(runtime, thread, rawPath);
		if (!resolved) return;
		const sig = buildSearchSignature(toolName, resolved, args);
		if (sig) lease.searchSignatures.add(sig);
	}
}

export function clearThreadLease(runtime: SubagentRuntime, runId: number): void {
	guardStates.get(runtime)?.threadLeases.delete(runId);
}

function isLiveLeaseThread(thread: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">): boolean {
	if (thread.retired) return false;
	return thread.lifecycleOperation !== undefined
		|| thread.state === "queued"
		|| thread.state === "running"
		|| thread.state === "interrupting";
}

function isWriteConflictThread(thread: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">): boolean {
	if (thread.retired) return false;
	return isLiveLeaseThread(thread) || thread.state === "parked";
}

function targetSetOverlaps(left: ExtractedTargets, right: ExtractedTargets): string | undefined {
	for (const file of left.files) {
		if (right.files.has(file)) return file;
		for (const dir of right.dirs) {
			if (isSameOrInside(dir, file)) return file;
		}
	}
	for (const file of right.files) {
		for (const dir of left.dirs) {
			if (isSameOrInside(dir, file)) return file;
		}
	}
	for (const leftDir of left.dirs) {
		for (const rightDir of right.dirs) {
			if (isSameOrInside(leftDir, rightDir) || isSameOrInside(rightDir, leftDir)) return leftDir;
		}
	}
	return undefined;
}

function targetCoversPath(targets: ExtractedTargets, path: string): boolean {
	if (targets.files.has(path)) return true;
	for (const dir of targets.dirs) {
		if (isSameOrInside(dir, path)) return true;
	}
	return false;
}

function displayRelativePath(targetPath: string, baseCwd: string): string {
	const rel = relative(resolve(baseCwd), resolve(targetPath));
	if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replaceAll(sep, "/");
	return targetPath;
}

/** Pairs of worker tasks in one batch whose write scopes overlap. */
export function findBatchWriteOverlaps(
	tasks: ReadonlyArray<{ index: number; agent: string; task: string; cwd: string }>,
): Array<{ left: number; right: number; path: string }> {
	const workers = tasks
		.filter((item) => item.agent === "worker")
		.map((item) => ({ ...item, targets: extractBriefTargets(item.task, item.cwd, "write") }));
	const overlaps: Array<{ left: number; right: number; path: string }> = [];
	for (let i = 0; i < workers.length; i++) {
		for (let j = i + 1; j < workers.length; j++) {
			const left = workers[i]!;
			const right = workers[j]!;
			const overlap = targetSetOverlaps(left.targets, right.targets);
			if (overlap) overlaps.push({ left: left.index, right: right.index, path: displayRelativePath(overlap, left.cwd) });
		}
	}
	return overlaps;
}

/** Workers whose write scope overlaps a new worker brief in the same workspace. */
interface WriteScopeOwners {
	/** Live owners (queued, running, interrupting, or settling) the new run waits for. */
	waitFor: Array<{ id: number; path: string }>;
	/** Set when an interrupted (parked) owner holds the scope; it never releases on its own. */
	blocked?: string;
}

/** Find the workers a new worker brief must wait for. Rejection is reserved for
 * interrupted owners: waiting is cheaper than making main rewrite the brief.
 * Pass `beforeRunId` when re-checking from inside a queued run so only earlier
 * runs are considered (preserving strict DAG ordering without cycles). */
export function findWriteScopeOwners(
	runtime: SubagentRuntime,
	agentName: string,
	task: string,
	cwd: string,
	beforeRunId?: number,
): WriteScopeOwners {
	const owners: WriteScopeOwners = { waitFor: [] };
	if (agentName !== "worker") return owners;
	const candidate = extractBriefTargets(task, cwd, "write");
	if (candidate.files.size === 0 && candidate.dirs.size === 0) return owners;
	const state = guardStates.get(runtime);
	for (const thread of runtime.threads.values()) {
		if (beforeRunId !== undefined && thread.id >= beforeRunId) continue;
		if (thread.agentName !== "worker" || !isWriteConflictThread(thread)) continue;
		const ownerTargets = extractBriefTargets(thread.task, thread.cwd, "write");
		const live = state?.threadLeases.get(thread.id);
		if (live) {
			for (const file of live.writtenFiles) ownerTargets.files.add(file);
		}
		const overlap = targetSetOverlaps(candidate, ownerTargets);
		if (!overlap) continue;
		const label = displayRelativePath(overlap, cwd);
		if (isLiveLeaseThread(thread)) {
			owners.waitFor.push({ id: thread.id, path: label });
		} else if (!owners.blocked) {
			owners.blocked = `Interrupted run #${thread.id} (worker) still owns writes to ${label}. Inspect it with subagent_status, or retire it with subagent_stop({ id: "${thread.id}" }) before another worker takes that path.`;
		}
	}
	return owners;
}

/** Owners a run must wait for. Settled owners are dropped, and two worktree runs
 * are already independent: each edits its own checkout and integration is serialized. */
export function writeOwnersToWait(
	runtime: SubagentRuntime,
	owners: WriteScopeOwners["waitFor"],
	ownWorktree: boolean,
): WriteScopeOwners["waitFor"] {
	return owners.filter(({ id }) => {
		const owner = runtime.threads.get(id);
		if (!owner || (owner.lifecycleOperation === undefined && !isLiveLeaseThread(owner))) return false;
		return !(ownWorktree && owner.isolation === "worktree");
	});
}

/** Return an actionable error when an awaited write owner settled without
 * cleanly releasing its scope (interrupted/parked or retained failed worktree). */
export function findUnresolvedWriteOwner(
	runtime: SubagentRuntime,
	owners: ReadonlyArray<{ id: number; path: string }>,
): string | undefined {
	for (const { id, path } of owners) {
		const owner = runtime.threads.get(id);
		if (!owner) continue;
		if (owner.state === "parked" && !owner.retired) {
			return `Interrupted run #${owner.id} (worker) still owns writes to ${path}. Inspect it with subagent_status, or retire it with subagent_stop({ id: "${owner.id}" }) before another worker takes that path.`;
		}
		if (owner.lastResult?.integrationStatus === "retained") {
			return `Run #${owner.id} (worker) failed to integrate its worktree changes for ${path} (retained for recovery). Inspect it with subagent_status before another worker edits that path.`;
		}
	}
	return undefined;
}

/** How often a waiting run re-checks an owner whose completion promise may
 * have been replaced (stop, settlement) without a fresh resolution. */
const WRITE_OWNER_RECHECK_MS = 2_000;

function settledAbortedOrTimedOut(promise: Promise<unknown>, signal: AbortSignal, ms: number): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = (): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		timer.unref?.();
		signal.addEventListener("abort", done, { once: true });
		promise.then(done, done);
	});
}

/** Wait until every owner has settled, including worktree integration, so the
 * waiting run starts from the integrated result. Owners always started before
 * the waiter, so waits never form a cycle. */
export async function waitForWriteOwners(
	runtime: SubagentRuntime,
	ownerIds: readonly number[],
	signal: AbortSignal,
): Promise<void> {
	for (const id of ownerIds) {
		const owner = runtime.threads.get(id);
		if (!owner) continue;
		while (!signal.aborted && runtime.threads.get(id) === owner && (owner.lifecycleOperation !== undefined || isLiveLeaseThread(owner))) {
			await settledAbortedOrTimedOut(owner.generationCompletion, signal, WRITE_OWNER_RECHECK_MS);
		}
	}
}

export function releasePendingDispatch(runtime: SubagentRuntime, toolCallId: string | undefined): void {
	if (!toolCallId) return;
	guardStates.get(runtime)?.pendingDispatches.delete(toolCallId);
}

function findThreadWriteOwner(
	runtime: SubagentRuntime,
	state: LeaseGuardState,
	targetPath: string,
): { ownerLabel: string } | undefined {
	for (const thread of runtime.threads.values()) {
		if (thread.agentName !== "worker" || !isLiveLeaseThread(thread)) continue;
		const live = state.threadLeases.get(thread.id);
		if (live?.writtenFiles.has(targetPath) || targetCoversPath(extractBriefTargets(thread.task, thread.cwd, "write"), targetPath)) {
			return { ownerLabel: `Run #${thread.id} (worker, ${statusDisplayState(thread)})` };
		}
	}
	for (const pending of state.pendingDispatches.values()) {
		for (const item of pending.tasks) {
			if (item.agent === "worker" && targetCoversPath(item.writeTargets, targetPath)) {
				return { ownerLabel: "A pending worker dispatch in this turn" };
			}
		}
	}
	return undefined;
}

function findThreadReadOwner(
	runtime: SubagentRuntime,
	state: LeaseGuardState,
	targetPath: string,
): { ownerLabel: string } | undefined {
	for (const thread of runtime.threads.values()) {
		if (!isLiveLeaseThread(thread)) continue;
		const live = state.threadLeases.get(thread.id);
		const ownedByWorker = thread.agentName === "worker"
			&& (live?.writtenFiles.has(targetPath) || targetCoversPath(extractBriefTargets(thread.task, thread.cwd, "write"), targetPath));
		const ownedByResearcher = thread.agentName !== "worker"
			&& (live?.inspectedFiles.has(targetPath) || targetCoversPath(extractBriefTargets(thread.task, thread.cwd, "read"), targetPath));
		if (ownedByWorker || ownedByResearcher) {
			return { ownerLabel: `Run #${thread.id} (${thread.agentName}, ${statusDisplayState(thread)})` };
		}
	}
	for (const pending of state.pendingDispatches.values()) {
		for (const item of pending.tasks) {
			const targets = item.agent === "worker" ? item.writeTargets : item.readTargets;
			if (targetCoversPath(targets, targetPath)) {
				return { ownerLabel: `A pending ${item.agent} dispatch in this turn` };
			}
		}
	}
	return undefined;
}

function patternMatchesTask(task: string, pattern: string): boolean {
	if (pattern.length < 6 || !/^[A-Za-z0-9_.-]+$/u.test(pattern)) return false;
	const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, "u").test(task);
}

function findThreadSearchOwner(
	runtime: SubagentRuntime,
	state: LeaseGuardState,
	resolvedPath: string,
	signature: string | undefined,
	pattern: string,
	explicitSubPath: boolean,
): { ownerLabel: string } | undefined {
	for (const thread of runtime.threads.values()) {
		if (!isLiveLeaseThread(thread)) continue;
		const live = state.threadLeases.get(thread.id);
		if (signature && live?.searchSignatures.has(signature)) {
			return { ownerLabel: `Run #${thread.id} (${thread.agentName}, ${statusDisplayState(thread)})` };
		}
		if (
			thread.agentName !== "worker"
			&& pattern
			&& isSameOrInside(thread.cwd, resolvedPath)
			&& patternMatchesTask(thread.task, pattern)
		) {
			return { ownerLabel: `Run #${thread.id} (${thread.agentName}, ${statusDisplayState(thread)})` };
		}
		if (explicitSubPath) {
			const targets = extractBriefTargets(thread.task, thread.cwd, thread.agentName === "worker" ? "write" : "read");
			if (targetCoversPath(targets, resolvedPath)) {
				return { ownerLabel: `Run #${thread.id} (${thread.agentName}, ${statusDisplayState(thread)})` };
			}
		}
	}
	if (explicitSubPath) {
		for (const pending of state.pendingDispatches.values()) {
			for (const item of pending.tasks) {
				const targets = item.agent === "worker" ? item.writeTargets : item.readTargets;
				if (targetCoversPath(targets, resolvedPath)) {
					return { ownerLabel: `A pending ${item.agent} dispatch in this turn` };
				}
			}
		}
	}
	return undefined;
}

function extractSubagentCandidates(
	input: Record<string, unknown>,
	baseCwd: string,
): PendingDispatchTask[] | undefined {
	if (Array.isArray(input.tasks)) {
		if (input.tasks.length === 0 || input.agent !== undefined || input.task !== undefined) return undefined;
		const tasks: PendingDispatchTask[] = [];
		for (const raw of input.tasks) {
			if (!raw || typeof raw !== "object") return undefined;
			const item = raw as Record<string, unknown>;
			if (typeof item.agent !== "string" || typeof item.task !== "string" || !item.task.trim()) return undefined;
			const taskCwd = resolve(baseCwd, typeof item.cwd === "string" ? item.cwd : ".");
			tasks.push({
				agent: item.agent,
				task: item.task,
				cwd: taskCwd,
				readTargets: extractBriefTargets(item.task, taskCwd, "read"),
				writeTargets: item.agent === "worker" ? extractBriefTargets(item.task, taskCwd, "write") : emptyTargets(),
			});
		}
		return tasks;
	}
	if (typeof input.agent === "string" && typeof input.task === "string" && input.task.trim()) {
		return [{
			agent: input.agent,
			task: input.task,
			cwd: baseCwd,
			readTargets: extractBriefTargets(input.task, baseCwd, "read"),
			writeTargets: input.agent === "worker" ? extractBriefTargets(input.task, baseCwd, "write") : emptyTargets(),
		}];
	}
	return undefined;
}

function evaluateSubagentCall(
	state: LeaseGuardState,
	event: ToolCallEvent,
	cwd: string,
): ToolCallEventResult | undefined {
	const input = event.input as Record<string, unknown>;
	const baseCwd = resolve(cwd, typeof input.cwd === "string" ? input.cwd : ".");
	const candidates = extractSubagentCandidates(input, baseCwd);
	if (!candidates) return undefined;

	for (const candidate of candidates) {
		const taskKey = normalizedText(candidate.task);
		const cwdKey = comparablePath(candidate.cwd);

		for (const [pendingId, pending] of state.pendingDispatches.entries()) {
			if (pendingId === event.toolCallId) continue;
			for (const other of pending.tasks) {
				if (comparablePath(other.cwd) === cwdKey && normalizedText(other.task) === taskKey) {
					return {
						block: true,
						reason: "Another subagent call in this same turn already dispatches this exact phase. Avoid duplicate dispatches.",
					};
				}
			}
		}

		if (candidate.agent === "worker") {
			for (const file of candidate.writeTargets.files) {
				if (state.mainActivity.writtenFiles.has(file)) {
					return {
						block: true,
						reason: `Main already edited ${displayRelativePath(file, candidate.cwd)} in this turn; finish the edit in main or dispatch only remaining disjoint work instead of duplicating edits on the same file.`,
					};
				}
			}
		} else if (
			candidate.agent === "researcher"
			&& candidate.readTargets.files.size > 0
			&& candidate.readTargets.dirs.size === 0
			&& [...candidate.readTargets.files].every((file) => state.mainActivity.readFiles.has(file))
		) {
			const first = displayRelativePath([...candidate.readTargets.files][0]!, candidate.cwd);
			return {
				block: true,
				reason: `Main already read ${first} in this turn; reuse what you read instead of dispatching a researcher to inspect the same file.`,
			};
		}
	}

	state.pendingDispatches.set(event.toolCallId, {
		toolCallId: event.toolCallId,
		tasks: candidates,
	});
	return undefined;
}

/** Evaluate a parent tool call against active subagent leases and same-turn activity. */
export function evaluateMainToolCall(
	runtime: SubagentRuntime,
	event: ToolCallEvent,
	cwd: string,
): ToolCallEventResult | undefined {
	if (!runtime.sessionActive) return undefined;
	const state = getState(runtime);

	if (event.toolName === "codemode") {
		const code = typeof event.input.code === "string" ? event.input.code : "";
		const match = CODEMODE_SUBAGENT_TOOL_RE.exec(code);
		if (match) {
			const matchedTool = match[1]!;
			return {
				block: true,
				reason: `${matchedTool} is a direct model-only tool and does not exist on tools.* inside codemode. Call ${matchedTool} directly as a top-level tool call instead of calling it from a codemode script.`,
			};
		}
		return undefined;
	}

	if (event.toolName === "subagent") {
		return evaluateSubagentCall(state, event, cwd);
	}

	if (event.toolName === "subagent_message") {
		const id = typeof event.input.id === "number" ? event.input.id : undefined;
		const message = typeof event.input.message === "string" ? normalizedText(event.input.message) : "";
		if (id !== undefined && message) {
			const key = `${id}|${message}`;
			if (state.mainActivity.pendingSteers.has(key)) {
				return {
					block: true,
					reason: `Duplicate subagent_message to #${id} in the same turn; wait for the child's response instead of sending the same instruction twice.`,
				};
			}
			state.mainActivity.pendingSteers.add(key);
			state.inFlightMainActions.set(event.toolCallId, { kind: "steer", key });
		}
		return undefined;
	}

	if (event.toolName === "edit" || event.toolName === "write") {
		const rawPath = typeof event.input.path === "string" ? event.input.path : "";
		if (!rawPath) return undefined;
		const resolved = comparablePath(resolve(cwd, rawPath));
		if (isInsideSubagentsRoot(runtime, resolved)) return undefined;
		const owner = findThreadWriteOwner(runtime, state, resolved);
		if (owner) {
			return {
				block: true,
				reason: `${owner.ownerLabel} already owns edits to ${displayRelativePath(resolved, cwd)}. Leave leased work to its owner; wait for its automatic result, steer it with subagent_message, or stop it with subagent_stop first.`,
			};
		}
		state.mainActivity.writtenFiles.add(resolved);
		state.inFlightMainActions.set(event.toolCallId, { kind: "write", key: resolved });
		return undefined;
	}

	if (event.toolName === "read") {
		const rawPath = typeof event.input.path === "string" ? event.input.path : "";
		if (!rawPath) return undefined;
		const resolved = comparablePath(resolve(cwd, rawPath));
		if (isInsideSubagentsRoot(runtime, resolved)) return undefined;
		const owner = findThreadReadOwner(runtime, state, resolved);
		if (owner) {
			return {
				block: true,
				reason: `${owner.ownerLabel} already owns ${displayRelativePath(resolved, cwd)}. Do not duplicate leased work in main; wait for its automatic result (end your turn if no disjoint work remains) or stop it with subagent_stop first.`,
			};
		}
		if (event.input.offset === undefined && event.input.limit === undefined) {
			state.mainActivity.readFiles.add(resolved);
			state.inFlightMainActions.set(event.toolCallId, { kind: "read", key: resolved });
		}
		return undefined;
	}

	if (event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls") {
		const rawPath = typeof event.input.path === "string" ? event.input.path.trim() : "";
		const effectivePath = rawPath.replace(/\/?[*?{].*$/u, "").trim();
		const resolved = comparablePath(resolve(cwd, effectivePath || "."));
		if (isInsideSubagentsRoot(runtime, resolved)) return undefined;
		const explicitSubPath = effectivePath.length > 0 && resolved !== comparablePath(resolve(cwd));
		const signature = buildSearchSignature(event.toolName, resolved, event.input);
		const inputRecord = event.input as Record<string, unknown>;
		const pattern = typeof inputRecord.pattern === "string" ? normalizedText(inputRecord.pattern) : "";
		const owner = findThreadSearchOwner(runtime, state, resolved, signature, pattern, explicitSubPath);
		if (owner) {
			return {
				block: true,
				reason: `${owner.ownerLabel} already owns this search/path (${displayRelativePath(resolved, cwd)}). Wait for its automatic result instead of duplicating the search in main.`,
			};
		}
		return undefined;
	}

	return undefined;
}

function resetTurnState(runtime: SubagentRuntime): void {
	const state = guardStates.get(runtime);
	if (!state) return;
	state.pendingDispatches.clear();
	state.mainActivity.readFiles.clear();
	state.mainActivity.writtenFiles.clear();
	state.mainActivity.pendingSteers.clear();
	state.inFlightMainActions.clear();
}

export function registerLeaseGuardHooks(pi: ExtensionAPI, runtime: SubagentRuntime): void {
	pi.on("tool_call", (event, ctx) => evaluateMainToolCall(runtime, event, ctx.cwd));
	pi.on("tool_execution_end", (event) => {
		const state = guardStates.get(runtime);
		if (!state) return;
		if (event.toolName === "subagent") {
			state.pendingDispatches.delete(event.toolCallId);
		}
		const tracked = state.inFlightMainActions.get(event.toolCallId);
		if (tracked) {
			state.inFlightMainActions.delete(event.toolCallId);
			if (event.isError) {
				if (tracked.kind === "read") state.mainActivity.readFiles.delete(tracked.key);
				else if (tracked.kind === "write") state.mainActivity.writtenFiles.delete(tracked.key);
				else state.mainActivity.pendingSteers.delete(tracked.key);
			}
		}
	});
	pi.on("turn_start", () => resetTurnState(runtime));
	pi.on("turn_end", () => resetTurnState(runtime));
	pi.on("agent_settled", () => resetTurnState(runtime));
	pi.on("session_shutdown", () => {
		guardStates.delete(runtime);
	});
}
