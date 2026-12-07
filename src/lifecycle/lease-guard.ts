/** Runtime anti-duplication guard for Swarm coordinator rules, subagent leases, and main-turn tools. */

import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { normalizeTaskText } from "../delegation/prompt.ts";
import { getSubagentsRoot } from "../execution/spawn.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { isPathInside } from "../isolation/worktree.ts";
import { SWARM_ALL_TOOL_NAMES } from "../swarm/board.ts";
import type { SwarmCoordinatorGuardInfo } from "../swarm/controller.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";
import { isLiveThread, statusDisplayState } from "./thread-shared.ts";

const SWARM_COORDINATOR_ALLOWED_TOOLS: ReadonlySet<string> = new Set(SWARM_ALL_TOOL_NAMES);
const WRITE_OWNER_RECHECK_MS = 2_000;
type MainActionKind = "read" | "write" | "steer";
type SectionKind = "explicit-write" | "negative" | "non-write";
interface ExtractedTargets { files: Set<string>; dirs: Set<string>; }
interface LiveThreadLease { inspectedFiles: Set<string>; writtenFiles: Set<string>; searchSignatures: Set<string>; }
interface PendingDispatchTask { agent: string; task: string; cwd: string; readTargets: ExtractedTargets; writeTargets: ExtractedTargets; }
interface LeaseGuardState { threadLeases: Map<number, LiveThreadLease>; pendingDispatches: Map<string, PendingDispatchTask[]>; mainActivity: Record<MainActionKind, Set<string>>; inFlightMainActions: Map<string, { kind: MainActionKind; key: string }>; }
/** A live worker whose write scope overlaps a candidate brief, with the first overlapping path. */
export interface WriteOwner { id: number; path: string; }

const guardStates = new WeakMap<SubagentRuntime, LeaseGuardState>();
const emptyTargets = (): ExtractedTargets => ({ files: new Set(), dirs: new Set() });
const splitTrim = (s: string, re: RegExp): string[] => s.split(re).map((p) => p.trim()).filter(Boolean);
const splitSegments = (p: string): string[] => p.split(/[\\/]/u).filter(Boolean);
const isSameOrInside = (parent: string, child: string): boolean => isPathInside(comparablePath(parent), comparablePath(child));
const isOwnerBusy = (t: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">): boolean => t.lifecycleOperation !== undefined || isLiveThread(t);
const runOwnerLabel = (t: Pick<SubagentThread, "id" | "agentName" | "state" | "lifecycleOperation" | "retired">): string => `Run #${t.id} (${t.agentName}, ${statusDisplayState(t)})`;
const block = (reason: string): ToolCallEventResult => ({ block: true, reason });
const isInsideSubagentsRoot = (runtime: Pick<SubagentRuntime, "configPath">, candidate: string): boolean => { try { return isSameOrInside(getSubagentsRoot(runtime.configPath), candidate); } catch { return false; } };
function getState(runtime: SubagentRuntime): LeaseGuardState {
	let s = guardStates.get(runtime);
	if (!s) guardStates.set(runtime, (s = { threadLeases: new Map(), pendingDispatches: new Map(), mainActivity: { read: new Set(), write: new Set(), steer: new Set() }, inFlightMainActions: new Map() }));
	return s;
}

const NEGATIVE_CLAUSE_RE = /(?:\b(?:out[- ]of[- ]scope|not in scope|do not (?:touch|edit|modify|write|change|update|read|inspect|break)|don't (?:touch|edit|modify|write|change|update|read|inspect|break)|must not (?:touch|edit|modify|write|change|update)|never (?:touch|edit|modify|write|change)|avoid (?:touching|editing|modifying|changing)|without (?:touching|editing|modifying|changing)|leave\b[^.!?\n]*\buntouched|keep\b[^.!?\n]*\bunchanged|excluding?|except)\b|范围外|非本任务范围|不要(?:改|修改|动|编辑|写|读|碰)|不(?:修改|改动)|别改|勿(?:改|修改|动|编辑|写)|禁止修改|不包括|除了)/iu;
const EXPLICIT_WRITE_HEADER_RE = /^(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|editable (?:files?|paths?)|target (?:files?|paths?)|modify only|edit only|修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)(?:\s*\([^)]*\))?$/iu;
const NEGATIVE_HEADER_RE = /^(?:out[- ]of[- ]scope(?:\s+boundaries)?|non[- ]goals?|not in scope|do not (?:touch|edit|modify|write|change|update)|don't (?:touch|edit|modify|write|change|update)|never (?:touch|edit|modify|write|change)|untouched|exclud(?:ed|ing)|范围外|非本任务范围|不修改|不要修改|不要动|勿改|禁止修改|排除)(?:\s*\([^)]*\))?$/iu;
const NON_WRITE_HEADER_RE = /^(?:context|background|verified facts?|facts?|reference(?:s|\s+files?)?|read[- ]only(?:\s+(?:files?|paths?))?|existing\s+(?:code|implementation|behavior)|checks?|verification|test\s+commands?|commands?(?:\s+to\s+run)?|acceptance(?:\s+criteria)?|constraints?|notes?|evidence|sources?|callers?|背景|上下文|已知事实|已验证事实|参考|参考文件|只读|检查|验证|验收标准|约束|备注|调用方)(?:\s*\([^)]*\))?$/iu;
const EXPLICIT_WRITE_INLINE_RE = /(?:\b(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|modify only|edit only)\b(?:\*{1,2}|_{1,2})?[:\s]|(?:修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)(?:\*{1,2}|_{1,2})?[:：\s])/iu;
const REFERENCE_TAIL_RE = /(?:\b(?:based on|follow(?:ing)?(?: the pattern in)?|pattern in|compare(?:d)? (?:with|against)|matching\s+(?:the\s+)?(?:pattern|style|convention|behavior|format)\s+(?:in|of)|see(?: also)?|refer(?:ence|ring)? to|read[- ]only|according to)\b[^,;.!?\n]*|\bper\s+[`"'(\[]?[^\s,;.!?)\]`"']+(?!-)|\b(?:described|defined|declared|documented|specified|exported|shown|located)\s+(?:in|by|at)\s+[`"'(\[]?[^\s,;.!?)\]`"']+|\b(?:using|reusing|importing?)\b[^,;.!?\n]*?\bfrom\s+[`"'(\[]?[^\s,;.!?)\]`"']+|(?:详见|参见)[^，。；！？\n]*|(?:参考|对照|参照|仅作参考|只读|依据|根据|复用|定义在)[^，。；！？\n]*?(?=(?:修改|改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|调整|优化|补充|完善)|[，。；！？\n]|$))/giu;
const WRITE_VERB_RE = /\b(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|wire|integrate|migrate|extract|inline|split|merge|format|document|adjust|change|tweak|polish|harden|simplify|deduplicate|stabilize|handle|support|expose|export|register|bind|extend|bump|sync|restore|rework|port|convert|upgrade)\b|改|修改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|重命名|移动|替换|接入|迁移|提取|合并|拆分|调整|优化|补充|完善|增加|去掉|移除|恢复|同步|升级|补测/iu;
const DESCRIPTIVE_PASSIVE_RE = /\b(?:is|are|was|were)\s+(?:(?:already|now|then|currently|also|not)\s+)?(?:split|clean|inline)\b/giu;
const SENTENCE_END_RE = /[。!?]+|\.(?=\s|$)/u;
const SENTENCE_SPLIT_RE = /[;；。!?]+|\.(?=\s|$)/u;
const FALLBACK_SUBCLAUSE_SPLIT_RE = /[,，]|\b(?:and then|then|before|after)\b|\band\s+(?=(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|read|inspect|check|verify|review|run)\b)|(?:然后|再|并|并且)/iu;
const STRIP_LINE_PREFIX_RE = /^\s*(?:#{1,6}\s+|(?:[-*•]|\d+[.)])\s+)+/u;
const BULLET_OR_INDENTED_RE = /^(?:\s*(?:[-*•]|\d+[.)])\s+|(?:\t| {2,})\S)/u;
const PATH_LIST_CONNECTOR_RE = /^(?:and|&|or|、|和|以及)$/iu;
const CODEMODE_SUBAGENT_TOOL_RE = /\btools\s*(?:\??\.\s*|\[\s*["'`])(subagent(?:_(?:status|message))?|swarm(?:_(?:post|board))?)\b/u;
const URL_RE = /https?:\/\/\S+/giu;
const SLASH_PATH_RE = /(?<![A-Za-z0-9_@.-])(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_.*\\/-]+/gu;
const BARE_FILE_EXTENSIONS = "ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|yml|yaml|toml|rs|go|py|css|scss|html|sh|ps1|sql|lock|c|cc|cpp|h|hpp|java|rb|php";
const BARE_FILE_RE = new RegExp(`(?<![A-Za-z0-9_.\\\\/-])[A-Za-z0-9_-]+\\.(?:${BARE_FILE_EXTENSIONS})(?![A-Za-z0-9_.(\\\\/-])`, "gu");
const BARE_FILE_EXACT_RE = new RegExp(`^[A-Za-z0-9_-]+\\.(?:${BARE_FILE_EXTENSIONS})$`, "u");
const BROAD_TOP_DIRS = new Set(["src", "test", "tests", "lib", "dist", "docs", "scripts", "packages"]);
const HEADER_RULES = [[EXPLICIT_WRITE_HEADER_RE, "explicit-write"], [NEGATIVE_HEADER_RE, "negative"], [NON_WRITE_HEADER_RE, "non-write"]] as const;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
// One sentence template drives both formatMergedWorkerTask and its parser, so they cannot drift apart.
const mergedWorkerHeader = (count: string, paths: string): string => `One worker owns these ${count} related parts because they write the same files (${paths}). Complete every part as one coherent change.`;
const MERGED_WORKER_HEADER_RE = new RegExp(`^${escapeRegExp(mergedWorkerHeader("\0", "\u0001")).replace("\0", "(\\d+)").replace("\u0001", "[^\\n]+")}\\r?\\n\\r?\\n(?=## Part 1\\r?\\n)`, "u");

const cleanCandidateToken = (raw: string): string => raw.trim().replace(/^[`"'(\[{<]+/u, "").replace(/[`"'),.;:!?>\]}]+$/u, "").replace(/:\d+(?::\d+)?$/u, "");

function classifyPathToken(token: string, cwd: string): { path: string; kind: "file" | "dir" } | undefined {
	const cleaned = cleanCandidateToken(token);
	if (!cleaned || cleaned === "." || cleaned === ".." || /[*?{}]/u.test(cleaned)) return undefined;
	const hasSlash = /[\\/]/u.test(cleaned), trailingSlash = /[\\/]$/u.test(cleaned);
	const segments = splitSegments(cleaned), last = segments.at(-1) ?? "";
	const hasExtension = /\.[A-Za-z0-9]{1,10}$/u.test(last) && !last.startsWith(".");
	const resolved = resolve(cwd, cleaned), comp = comparablePath(resolved);
	let existingStat: ReturnType<typeof statSync> | undefined;
	try { existingStat = statSync(resolved, { throwIfNoEntry: false }); } catch { /* ignore */ }
	if (hasSlash && !trailingSlash && !hasExtension) {
		if (existingStat) return { path: comp, kind: existingStat.isDirectory() ? "dir" : "file" };
		const leadingSlash = cleaned.startsWith("/");
		if ((leadingSlash && segments.length < 2) || (!leadingSlash && !/^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/])/u.test(cleaned) && segments.length < 3)) return undefined;
	}
	return { path: comp, kind: trailingSlash || (!hasExtension && existingStat?.isDirectory()) ? "dir" : "file" };
}

function isSpecificDirectory(dirPath: string, cwd: string, explicitWriteScope: boolean): boolean {
	const root = comparablePath(resolve(cwd));
	if (dirPath === root) return false;
	const rel = relative(root, dirPath);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
	const segments = splitSegments(rel);
	if (segments.length === 0 || (!explicitWriteScope && segments.length === 1 && BROAD_TOP_DIRS.has(segments[0]!.toLowerCase()))) return false;
	return explicitWriteScope || segments.length >= 2;
}

function collectPathsFromSegment(segment: string, cwd: string, out: ExtractedTargets, explicitWriteScope: boolean, allowDirs = true): void {
	const sanitized = segment.replace(URL_RE, " ");
	const tokens = new Set<string>([...sanitized.matchAll(SLASH_PATH_RE), ...sanitized.matchAll(BARE_FILE_RE)].map((m) => m[0]));
	for (const token of tokens) {
		const c = classifyPathToken(token, cwd);
		if (!c) continue;
		if (c.kind === "file") out.files.add(c.path);
		else if (allowDirs && isSpecificDirectory(c.path, cwd, explicitWriteScope)) out.dirs.add(c.path);
	}
}

function classifyHeaderLabel(rawLabel: string): SectionKind | undefined {
	const parts = splitTrim(rawLabel.replace(/^[*_`\s]+|[*_`\s]+$/gu, ""), /\s*[/&]\s*/u);
	return parts.length ? HEADER_RULES.find(([re]) => parts.every((p) => re.test(p)))?.[1] : undefined;
}

function parseSectionHeader(rawLine: string): { kind: SectionKind; remainder: string } | undefined {
	const isHeading = /^\s*#{1,6}\s+/u.test(rawLine), stripped = rawLine.replace(STRIP_LINE_PREFIX_RE, "").trim();
	if (!stripped) return undefined;
	const colon = /^(?:[*_`]{1,2})?([^:：\n]{1,60}?)(?:[*_`]{1,2})?\s*[:：](?:[*_`]{1,2})?\s*(.*)$/u.exec(stripped);
	const colonKind = colon ? classifyHeaderLabel(colon[1]!) : undefined;
	if (colonKind) return { kind: colonKind, remainder: colon![2] ?? "" };
	const headingKind = isHeading ? classifyHeaderLabel(stripped) : undefined;
	return headingKind ? { kind: headingKind, remainder: "" } : undefined;
}

const stripNegativeTail = (text: string): string => { const m = NEGATIVE_CLAUSE_RE.exec(text); return (m ? text.slice(0, m.index) : text).trim(); };
const hasWriteIntent = (text: string, cwd: string): boolean =>
	WRITE_VERB_RE.test(text.replace(URL_RE, " ").replace(SLASH_PATH_RE, (t) => (classifyPathToken(t, cwd) ? " " : t)).replace(BARE_FILE_RE, " ").replace(DESCRIPTIVE_PASSIVE_RE, " "));

function collectExplicitWriteSegment(segment: string, cwd: string, out: ExtractedTargets): void {
	const kept = stripNegativeTail(segment);
	if (!kept) return;
	for (const sub of kept.split(/[,，]/u)) { const clean = sub.replace(REFERENCE_TAIL_RE, "").trim(); if (clean) collectPathsFromSegment(clean, cwd, out, true, true); }
}

function isPurePathListLine(trimmed: string, cwd: string): boolean {
	let pathCount = 0;
	for (const token of splitTrim(trimmed.replace(URL_RE, " "), /[\s,，;；]+/u)) {
		if (PATH_LIST_CONNECTOR_RE.test(token)) continue;
		const cleaned = cleanCandidateToken(token);
		if (!cleaned || (!/[\\/]/u.test(cleaned) && !BARE_FILE_EXACT_RE.test(cleaned)) || !classifyPathToken(cleaned, cwd)) return false;
		pathCount++;
	}
	return pathCount > 0;
}

function pruneBroadParentDirs(targets: ExtractedTargets): void {
	for (const dir of [...targets.dirs]) {
		if ([...targets.files].some((f) => isSameOrInside(dir, f)) || [...targets.dirs].some((d) => d !== dir && isSameOrInside(dir, d))) targets.dirs.delete(dir);
	}
}

export function formatMergedWorkerTask(parts: readonly string[], overlapPaths: readonly string[]): string {
	return [
		mergedWorkerHeader(String(parts.length), overlapPaths.join(", ")),
		...parts.map((part, i) => `## Part ${i + 1}\n${part}`),
	].join("\n\n");
}

export function splitMergedWorkerParts(task: string): string[] | undefined {
	const header = MERGED_WORKER_HEADER_RE.exec(task), expectedCount = header ? Number(header[1]) : 0;
	if (!header || !Number.isInteger(expectedCount) || expectedCount < 2) return undefined;
	let cursor = header[0].length;
	const parts: string[] = [];
	for (let i = 1; i <= expectedCount; i++) {
		const nl = task.startsWith(`## Part ${i}\n`, cursor) ? 1 : task.startsWith(`## Part ${i}\r\n`, cursor) ? 2 : 0;
		if (!nl) return undefined;
		cursor += `## Part ${i}`.length + nl;
		if (i === expectedCount) { parts.push(task.slice(cursor)); break; }
		const sepRe = new RegExp(`(\\r?\\n)\\1## Part ${i + 1}\\1`, "gu");
		sepRe.lastIndex = cursor;
		const next = sepRe.exec(task);
		if (!next) return undefined;
		parts.push(task.slice(cursor, next.index));
		cursor = next.index + next[1]!.length * 2;
	}
	return parts;
}

export function extractBriefTargets(task: string, cwd: string, mode: "read" | "write"): ExtractedTargets {
	const mergedParts = splitMergedWorkerParts(task);
	if (!mergedParts) return extractBriefTargetsSingle(task, cwd, mode);
	const combined = emptyTargets();
	for (const part of mergedParts) {
		const t = extractBriefTargetsSingle(part, cwd, mode);
		for (const f of t.files) combined.files.add(f);
		for (const d of t.dirs) combined.dirs.add(d);
	}
	return combined;
}

function extractBriefTargetsSingle(task: string, cwd: string, mode: "read" | "write"): ExtractedTargets {
	const readOut = emptyTargets(), explicitOut = emptyTargets(), fallbackSentences: string[] = [];
	const collectSection = (kind: SectionKind, text: string): void => {
		if (kind === "negative") return;
		if (mode === "read") { const kept = stripNegativeTail(text); if (kept) collectPathsFromSegment(kept, cwd, readOut, false, true); }
		else if (kind === "explicit-write") collectExplicitWriteSegment(text, cwd, explicitOut);
	};
	const processSentence = (sentence: string): void => {
		const inlineHeader = parseSectionHeader(sentence);
		if (inlineHeader) { collectSection(inlineHeader.kind, inlineHeader.remainder); return; }
		const kept = stripNegativeTail(sentence);
		if (!kept) return;
		if (mode === "read") { collectPathsFromSegment(kept, cwd, readOut, false, true); return; }
		const inlineMatch = EXPLICIT_WRITE_INLINE_RE.exec(kept);
		if (inlineMatch) collectExplicitWriteSegment(kept.slice(inlineMatch.index), cwd, explicitOut);
		else fallbackSentences.push(kept);
	};
	let activeSection: { kind: SectionKind; strictBulletsOnly: boolean; hasItems: boolean } | undefined;
	for (const rawLine of task.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed) { if (activeSection?.hasItems) activeSection = undefined; continue; }
		const header = parseSectionHeader(rawLine);
		if (header) {
			const rem = header.remainder.trim();
			if (!rem) { activeSection = { kind: header.kind, strictBulletsOnly: false, hasItems: false }; continue; }
			const sentences = splitTrim(rem, SENTENCE_END_RE), semicolonParts = splitTrim(sentences[0] ?? "", /[;；]+/u);
			let delegatedSemicolon = false;
			for (let i = 0; i < semicolonParts.length; i++) {
				const part = semicolonParts[i]!;
				if (delegatedSemicolon || (i > 0 && (parseSectionHeader(part) || NEGATIVE_CLAUSE_RE.exec(part)?.index === 0))) { delegatedSemicolon = true; processSentence(part); }
				else collectSection(header.kind, part);
			}
			for (const extra of sentences.slice(1)) processSentence(extra);
			activeSection = sentences.length <= 1 && !delegatedSemicolon ? { kind: header.kind, strictBulletsOnly: true, hasItems: true } : undefined;
			continue;
		}
		if (activeSection && !BULLET_OR_INDENTED_RE.test(rawLine) && (activeSection.strictBulletsOnly || !isPurePathListLine(trimmed, cwd))) activeSection = undefined;
		if (activeSection) { activeSection.hasItems = true; collectSection(activeSection.kind, trimmed); continue; }
		for (const s of splitTrim(trimmed, SENTENCE_SPLIT_RE)) processSentence(s);
	}
	if (mode === "read") return readOut;
	if (explicitOut.files.size > 0 || explicitOut.dirs.size > 0) { pruneBroadParentDirs(explicitOut); return explicitOut; }
	const fallbackOut = emptyTargets();
	for (const sentence of fallbackSentences) {
		for (const sub of sentence.split(FALLBACK_SUBCLAUSE_SPLIT_RE)) {
			const clean = sub.replace(REFERENCE_TAIL_RE, "").trim();
			if (clean && hasWriteIntent(clean, cwd)) collectPathsFromSegment(clean, cwd, fallbackOut, false, false);
		}
	}
	return fallbackOut;
}

function resolveChildArgPath(runtime: Pick<SubagentRuntime, "configPath">, thread: Pick<SubagentThread, "cwd" | "executionCwd">, rawPath: string): string | undefined {
	const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
	if (!trimmed) return undefined;
	const mapped = !isAbsolute(trimmed) ? resolve(thread.cwd, trimmed) : isSameOrInside(thread.executionCwd, trimmed) ? resolve(thread.cwd, relative(thread.executionCwd, trimmed)) : trimmed;
	return isInsideSubagentsRoot(runtime, mapped) ? undefined : comparablePath(mapped);
}

function extractArgPathStrings(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const rec = args as Record<string, unknown>;
	const values = ["path", "file_path", "filePath", "target"].flatMap((k) => (typeof rec[k] === "string" ? [rec[k]] : []));
	if (Array.isArray(rec.paths)) for (const e of rec.paths) if (typeof e === "string") values.push(e);
	return values;
}

function buildSearchSignature(toolName: string, resolvedPath: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	if (toolName === "ls") return `ls|${resolvedPath}`;
	if (toolName === "grep" || toolName === "find") {
		const p = (args as Record<string, unknown>).pattern;
		return `${toolName}|${resolvedPath}|${typeof p === "string" ? normalizeTaskText(p) : ""}`;
	}
	return undefined;
}

export function recordChildToolStart(runtime: SubagentRuntime, runId: number, toolName: string, args: unknown): void {
	const thread = runtime.threads.get(runId);
	if (!thread || thread.retired) return;
	const state = getState(runtime);
	let lease = state.threadLeases.get(runId);
	if (!lease) state.threadLeases.set(runId, (lease = { inspectedFiles: new Set(), writtenFiles: new Set(), searchSignatures: new Set() }));
	const argPaths = extractArgPathStrings(args);
	if (toolName === "edit" || toolName === "write" || toolName === "read") {
		const target = toolName === "read" ? lease.inspectedFiles : lease.writtenFiles;
		for (const raw of argPaths) { const p = resolveChildArgPath(runtime, thread, raw); if (p) target.add(p); }
	} else if (toolName === "grep" || toolName === "find" || toolName === "ls") {
		const resolved = resolveChildArgPath(runtime, thread, argPaths[0] ?? ".");
		const sig = resolved && buildSearchSignature(toolName, resolved, args);
		if (sig) lease.searchSignatures.add(sig);
	}
}

export const clearThreadLease = (runtime: SubagentRuntime, runId: number): void => { guardStates.get(runtime)?.threadLeases.delete(runId); };
const targetCoversPath = (targets: ExtractedTargets, path: string): boolean => targets.files.has(path) || [...targets.dirs].some((d) => isSameOrInside(d, path));
function targetSetOverlaps(left: ExtractedTargets, right: ExtractedTargets): string | undefined {
	for (const f of left.files) if (targetCoversPath(right, f)) return f;
	for (const f of right.files) if (targetCoversPath(left, f)) return f;
	for (const ld of left.dirs) for (const rd of right.dirs) if (isSameOrInside(ld, rd) || isSameOrInside(rd, ld)) return ld;
	return undefined;
}
function displayRelativePath(targetPath: string, baseCwd: string): string {
	const rel = relative(resolve(baseCwd), resolve(targetPath));
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replaceAll(sep, "/") : targetPath;
}

export function findBatchWriteOverlaps(tasks: ReadonlyArray<{ index: number; agent: string; task: string; cwd: string }>): Array<{ left: number; right: number; path: string }> {
	const workers = tasks.filter((t) => t.agent === "worker").map((t) => ({ ...t, targets: extractBriefTargets(t.task, t.cwd, "write") }));
	const overlaps: Array<{ left: number; right: number; path: string }> = [];
	for (let i = 0; i < workers.length; i++) {
		for (let j = i + 1; j < workers.length; j++) {
			const overlap = targetSetOverlaps(workers[i]!.targets, workers[j]!.targets);
			if (overlap) overlaps.push({ left: workers[i]!.index, right: workers[j]!.index, path: displayRelativePath(overlap, workers[i]!.cwd) });
		}
	}
	return overlaps;
}

export function findWriteScopeOwners(runtime: SubagentRuntime, agentName: string, task: string, cwd: string, beforeRunId?: number): WriteOwner[] {
	const owners: WriteOwner[] = [];
	if (agentName !== "worker") return owners;
	const candidate = extractBriefTargets(task, cwd, "write");
	if (candidate.files.size === 0 && candidate.dirs.size === 0) return owners;
	const state = guardStates.get(runtime);
	for (const thread of runtime.threads.values()) {
		if ((beforeRunId !== undefined && thread.id >= beforeRunId) || thread.agentName !== "worker" || !isLiveThread(thread)) continue;
		const ownerTargets = extractBriefTargets(thread.task, thread.cwd, "write");
		for (const file of state?.threadLeases.get(thread.id)?.writtenFiles ?? []) ownerTargets.files.add(file);
		const overlap = targetSetOverlaps(candidate, ownerTargets);
		if (overlap) owners.push({ id: thread.id, path: displayRelativePath(overlap, cwd) });
	}
	return owners;
}

export const writeOwnersToWait = (runtime: SubagentRuntime, owners: readonly WriteOwner[], ownWorktree: boolean): WriteOwner[] =>
	owners.filter(({ id }) => { const o = runtime.threads.get(id); return Boolean(o && isOwnerBusy(o) && !(ownWorktree && o.isolation === "worktree")); });

export function findUnresolvedWriteOwner(runtime: SubagentRuntime, owners: readonly WriteOwner[]): string | undefined {
	for (const { id, path } of owners) {
		const o = runtime.threads.get(id);
		if (o?.lastResult?.integrationStatus === "retained") return `Run #${o.id} (worker) failed to integrate its worktree changes for ${path} (retained for recovery). Inspect it with subagent_status before another worker edits that path.`;
	}
	return undefined;
}

export async function waitForWriteOwners(runtime: SubagentRuntime, ownerIds: readonly number[], signal: AbortSignal): Promise<void> {
	for (const id of ownerIds) {
		const owner = runtime.threads.get(id);
		if (!owner) continue;
		let watched: Promise<void> | undefined, wake: (() => void) | undefined;
		const notify = () => wake?.();
		while (!signal.aborted && runtime.threads.get(id) === owner && isOwnerBusy(owner)) {
			if (owner.generationCompletion !== watched) { watched = owner.generationCompletion; watched.then(notify, notify); }
			await new Promise<void>((res) => {
				const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); if (wake === done) wake = undefined; res(); };
				wake = done;
				const timer = setTimeout(done, WRITE_OWNER_RECHECK_MS);
				timer.unref?.();
				signal.addEventListener("abort", done, { once: true });
			});
		}
	}
}

export const releasePendingDispatch = (runtime: SubagentRuntime, toolCallId: string): void => { guardStates.get(runtime)?.pendingDispatches.delete(toolCallId); };
export function pendingDispatchTaskCount(runtime: SubagentRuntime, exceptToolCallId: string): number {
	const state = guardStates.get(runtime);
	if (!state) return 0;
	let count = 0;
	for (const [id, tasks] of state.pendingDispatches) if (id !== exceptToolCallId) count += tasks.length;
	return count;
}

function findPendingOwner(state: LeaseGuardState, targetPath: string, workersOnly: boolean): string | undefined {
	for (const tasks of state.pendingDispatches.values()) {
		for (const item of tasks) {
			if ((!workersOnly || item.agent === "worker") && targetCoversPath(item.agent === "worker" ? item.writeTargets : item.readTargets, targetPath)) {
				return `A pending ${item.agent} dispatch in this turn`;
			}
		}
	}
	return undefined;
}

function findPathOwner(runtime: SubagentRuntime, state: LeaseGuardState, targetPath: string, workersOnly: boolean): string | undefined {
	for (const t of runtime.threads.values()) {
		if (!isLiveThread(t) || (workersOnly && t.agentName !== "worker")) continue;
		const isWorker = t.agentName === "worker", live = state.threadLeases.get(t.id);
		if ((isWorker ? live?.writtenFiles : live?.inspectedFiles)?.has(targetPath) || targetCoversPath(extractBriefTargets(t.task, t.cwd, isWorker ? "write" : "read"), targetPath)) return runOwnerLabel(t);
	}
	return findPendingOwner(state, targetPath, workersOnly);
}

const patternMatchesTask = (task: string, pattern: string): boolean =>
	pattern.length >= 6 && /^[A-Za-z0-9_.-]+$/u.test(pattern) && new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(pattern)}(?![A-Za-z0-9_.-])`, "u").test(task);

function findThreadSearchOwner(runtime: SubagentRuntime, state: LeaseGuardState, resolvedPath: string, signature: string | undefined, pattern: string, explicitSubPath: boolean): string | undefined {
	for (const t of runtime.threads.values()) {
		if (!isLiveThread(t)) continue;
		if (signature && state.threadLeases.get(t.id)?.searchSignatures.has(signature)) return runOwnerLabel(t);
		if (t.agentName !== "worker" && pattern && isSameOrInside(t.cwd, resolvedPath) && patternMatchesTask(t.task, pattern)) return runOwnerLabel(t);
		if (explicitSubPath && targetCoversPath(extractBriefTargets(t.task, t.cwd, t.agentName === "worker" ? "write" : "read"), resolvedPath)) return runOwnerLabel(t);
	}
	return explicitSubPath ? findPendingOwner(state, resolvedPath, false) : undefined;
}

const pendingTask = (agent: string, task: string, cwd: string): PendingDispatchTask =>
	({ agent, task, cwd, readTargets: extractBriefTargets(task, cwd, "read"), writeTargets: agent === "worker" ? extractBriefTargets(task, cwd, "write") : emptyTargets() });

function extractSubagentCandidates(input: Record<string, unknown>, baseCwd: string): PendingDispatchTask[] | undefined {
	if (Array.isArray(input.tasks)) {
		if (input.tasks.length === 0 || input.agent !== undefined || input.task !== undefined) return undefined;
		const tasks: PendingDispatchTask[] = [];
		for (const raw of input.tasks) {
			if (!raw || typeof raw !== "object") return undefined;
			const item = raw as Record<string, unknown>;
			if (typeof item.agent !== "string" || typeof item.task !== "string" || !item.task.trim()) return undefined;
			tasks.push(pendingTask(item.agent, item.task, resolve(baseCwd, typeof item.cwd === "string" ? item.cwd : ".")));
		}
		return tasks;
	}
	return typeof input.agent === "string" && typeof input.task === "string" && input.task.trim() ? [pendingTask(input.agent, input.task, baseCwd)] : undefined;
}

function evaluateSubagentCall(state: LeaseGuardState, event: ToolCallEvent, cwd: string): ToolCallEventResult | undefined {
	const input = event.input as Record<string, unknown>;
	const candidates = extractSubagentCandidates(input, resolve(cwd, typeof input.cwd === "string" ? input.cwd : "."));
	if (!candidates) return undefined;
	for (const c of candidates) {
		const taskKey = normalizeTaskText(c.task), cwdKey = comparablePath(c.cwd);
		for (const [pendingId, pendingTasks] of state.pendingDispatches) {
			if (pendingId !== event.toolCallId && pendingTasks.some((o) => comparablePath(o.cwd) === cwdKey && normalizeTaskText(o.task) === taskKey)) {
				return block("Another subagent call in this same turn already dispatches this exact phase. Avoid duplicate dispatches.");
			}
		}
		if (c.agent === "worker") {
			for (const file of c.writeTargets.files) {
				if (state.mainActivity.write.has(file)) return block(`Main already edited ${displayRelativePath(file, c.cwd)} in this turn; finish the edit in main or dispatch only remaining disjoint work instead of duplicating edits on the same file.`);
			}
		} else if (c.agent === "researcher" && c.readTargets.files.size > 0 && c.readTargets.dirs.size === 0 && [...c.readTargets.files].every((f) => state.mainActivity.read.has(f))) {
			return block(`Main already read ${displayRelativePath([...c.readTargets.files][0]!, c.cwd)} in this turn; reuse what you read instead of dispatching a researcher to inspect the same file.`);
		}
	}
	state.pendingDispatches.set(event.toolCallId, candidates);
	return undefined;
}

const isReachingTool = (runtime: SubagentRuntime, toolName: string): boolean => {
	const info = runtime.getToolInfos().find((t) => t.name === toolName);
	return info ? Boolean(info.reachesTools) : toolName === "codemode";
};
const recordMainAction = (state: LeaseGuardState, toolCallId: string, kind: MainActionKind, key: string): void => {
	state.mainActivity[kind].add(key);
	state.inFlightMainActions.set(toolCallId, { kind, key });
};
function formatSwarmBlockReason(toolName: string, guard: SwarmCoordinatorGuardInfo): string {
	const actors = [...guard.verifiers.map((n) => `@${n} (verifier)`), ...guard.workers.slice(0, 3).map((n) => `@${n}`)];
	const nextStep = actors.length > 0
		? `Delegate technical work inside Swarm — tag ${actors.join(", ")} via swarm_post, add a member via swarm({ action: "add", ... }), or end Swarm first with swarm({ action: "end" }).`
		: 'Delegate technical work inside Swarm by adding a worker/researcher via swarm({ action: "add", ... }), or end Swarm first with swarm({ action: "end" }).';
	return `Swarm mode is active: main is the coordinator and cannot call "${toolName}" directly. ${nextStep}`;
}

export function evaluateMainToolCall(runtime: SubagentRuntime, event: ToolCallEvent, cwd: string, swarmGuard?: SwarmCoordinatorGuardInfo): ToolCallEventResult | undefined {
	if (!runtime.sessionActive) return undefined;
	const state = getState(runtime), input = event.input as Record<string, unknown>, rawPath = typeof input.path === "string" ? input.path : "";
	if (swarmGuard?.active) {
		if (SWARM_COORDINATOR_ALLOWED_TOOLS.has(event.toolName)) return undefined;
		if (event.toolName === "read" && rawPath && isInsideSubagentsRoot(runtime, comparablePath(resolve(cwd, rawPath)))) return undefined;
		return block(formatSwarmBlockReason(event.toolName, swarmGuard));
	}
	if (isReachingTool(runtime, event.toolName)) {
		const code = typeof input.code === "string" ? input.code : Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
		const match = CODEMODE_SUBAGENT_TOOL_RE.exec(code);
		return match ? block(`${match[1]!} is a direct model-only tool and does not exist on tools.* inside ${event.toolName}. Call ${match[1]!} directly as a top-level tool call instead of calling it from a ${event.toolName} script.`) : undefined;
	}
	if (event.toolName === "subagent") return evaluateSubagentCall(state, event, cwd);
	if (event.toolName === "subagent_message") {
		const id = typeof input.id === "number" ? input.id : undefined, message = typeof input.message === "string" ? normalizeTaskText(input.message) : "";
		if (id !== undefined && message) {
			const key = `${id}|${message}`;
			if (state.mainActivity.steer.has(key)) return block(`Duplicate subagent_message to #${id} in the same turn; wait for the child's response instead of sending the same instruction twice.`);
			recordMainAction(state, event.toolCallId, "steer", key);
		}
		return undefined;
	}
	if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "read") {
		if (!rawPath) return undefined;
		const resolved = comparablePath(resolve(cwd, rawPath));
		if (isInsideSubagentsRoot(runtime, resolved)) return undefined;
		const isWrite = event.toolName !== "read", owner = findPathOwner(runtime, state, resolved, isWrite);
		if (owner) {
			const rel = displayRelativePath(resolved, cwd);
			return block(isWrite
				? `${owner} already owns edits to ${rel}. Leave leased work to its owner; wait for its automatic result or steer it with ${runtime.swarmProjects.size > 0 ? "swarm_post" : "subagent_message"}.`
				: `${owner} already owns ${rel}. Do not duplicate leased work in main; wait for its automatic result (end your turn if no disjoint work remains).`);
		}
		if (isWrite || (input.offset === undefined && input.limit === undefined)) recordMainAction(state, event.toolCallId, isWrite ? "write" : "read", resolved);
		return undefined;
	}
	if (event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls") {
		const effectivePath = rawPath.trim().replace(/\/?[*?{].*$/u, "").trim(), resolved = comparablePath(resolve(cwd, effectivePath || "."));
		if (isInsideSubagentsRoot(runtime, resolved)) return undefined;
		const explicitSubPath = effectivePath.length > 0 && resolved !== comparablePath(resolve(cwd));
		const pattern = typeof input.pattern === "string" ? normalizeTaskText(input.pattern) : "";
		const owner = findThreadSearchOwner(runtime, state, resolved, buildSearchSignature(event.toolName, resolved, input), pattern, explicitSubPath);
		if (owner) return block(`${owner} already owns this search/path (${displayRelativePath(resolved, cwd)}). Wait for its automatic result instead of duplicating the search in main.`);
	}
	return undefined;
}

function resetTurnState(runtime: SubagentRuntime): void {
	const state = guardStates.get(runtime);
	if (!state) return;
	state.pendingDispatches.clear();
	for (const set of Object.values(state.mainActivity)) set.clear();
	state.inFlightMainActions.clear();
}

export function registerLeaseGuardHooks(pi: ExtensionAPI, runtime: SubagentRuntime, options: { getSwarmGuard?: () => SwarmCoordinatorGuardInfo } = {}): void {
	pi.on("tool_call", (event, ctx) => evaluateMainToolCall(runtime, event, ctx.cwd, options.getSwarmGuard?.()));
	pi.on("tool_execution_end", (event) => {
		const state = guardStates.get(runtime);
		if (!state) return;
		if (event.toolName === "subagent") state.pendingDispatches.delete(event.toolCallId);
		const tracked = state.inFlightMainActions.get(event.toolCallId);
		if (tracked) { state.inFlightMainActions.delete(event.toolCallId); if (event.isError) state.mainActivity[tracked.kind].delete(tracked.key); }
	});
	const reset = (): void => resetTurnState(runtime);
	pi.on("turn_start", reset);
	pi.on("turn_end", reset);
	pi.on("agent_settled", reset);
	pi.on("session_shutdown", () => { guardStates.delete(runtime); });
}
