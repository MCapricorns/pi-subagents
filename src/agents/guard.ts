/** Runtime write-lease protection, same-turn dedup, and Pi codemode adaptive detection/guard. */
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { comparablePath, getSubagentsRoot, isPathInside } from "../storage/fs.ts";
import { isLiveThread, normalizeTaskText, statusDisplayState } from "./roles.ts";
import type { SubagentRuntime, SubagentThread } from "./runtime.ts";

export interface WriteOwner { id: number; path: string }
export type CodemodeMode = "off" | "on" | "only";
export interface CodemodeState { mode: CodemodeMode; scriptToolName?: string }
export type CodemodeDetectionSource = { getActiveTools(): readonly string[]; getAllTools(): readonly { name: string; reachesTools?: unknown }[]; getSettings?: () => { codemode?: { mode?: string } } | undefined };

const WRITE_OWNER_RECHECK_MS = 2_000, BRIEF_CACHE_MAX = 256;
type SectionKind = "explicit-write" | "negative" | "non-write";
interface ExtractedTargets { files: Set<string>; dirs: Set<string> }
interface LeaseGuardState {
	writtenFiles: Map<number, Set<string>>;
	pendingDispatches: Map<string, Array<{ agent: string; task: string; cwd: string; writeTargets: ExtractedTargets }>>;
	seenSteers: Set<string>; inFlightSteers: Map<string, string>;
}

const guardStates = new WeakMap<SubagentRuntime, LeaseGuardState>(), briefTargetCache = new Map<string, ExtractedTargets>();
const emptyTargets = (): ExtractedTargets => ({ files: new Set(), dirs: new Set() });
const splitTrim = (s: string, re: RegExp) => s.split(re).map((p) => p.trim()).filter(Boolean);
const isSameOrInside = (a: string, b: string) => isPathInside(comparablePath(a), comparablePath(b));
/** A worker still owns its write lease while live and until a stop or settlement (including its worktree apply) finishes. */
const isOwnerBusy = (t: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">) => t.lifecycleOperation !== undefined || isLiveThread(t);
const inSubagentsRoot = (rt: Pick<SubagentRuntime, "configPath">, c: string) => { try { return isSameOrInside(getSubagentsRoot(rt.configPath), c); } catch { return false; } };
const getState = (rt: SubagentRuntime): LeaseGuardState => guardStates.get(rt) ?? (() => { const s: LeaseGuardState = { writtenFiles: new Map(), pendingDispatches: new Map(), seenSteers: new Set(), inFlightSteers: new Map() }; guardStates.set(rt, s); return s; })();

export function detectCodemodeState(pi: CodemodeDetectionSource, hiddenTools?: readonly string[]): CodemodeState {
	const active = new Set(pi.getActiveTools());
	const scriptToolName = active.has("codemode") ? "codemode" : pi.getAllTools().find((t) => t.reachesTools && t.name !== "tool_search" && active.has(t.name))?.name;
	if (!scriptToolName) return { mode: "off" };
	return { mode: pi.getSettings?.()?.codemode?.mode === "only" || (hiddenTools?.length ?? 0) > 0 ? "only" : "on", scriptToolName };
}

const EDIT_EN = "touch|edit|modify|write|change|update", EDIT_ZH = "改|修改|动|编辑|写";
const NEGATIVE_CLAUSE_RE = new RegExp(`(?:\\b(?:out[- ]of[- ]scope|not in scope|(?:do not|don't) (?:${EDIT_EN}|read|inspect|break)|must not (?:${EDIT_EN})|never (?:touch|edit|modify|write|change)|(?:avoid|without) (?:touching|editing|modifying|changing)|leave\\b[^.!?\\n]*\\buntouched|keep\\b[^.!?\\n]*\\bunchanged|excluding?|except)\\b|范围外|非本任务范围|不要(?:${EDIT_ZH}|读|碰|触碰)|不(?:修改|改动)|别改|勿(?:${EDIT_ZH}|碰)|禁止(?:修改|触碰)|严禁(?:修改|触碰|改动)|不包括|除了)`, "iu");
const EXPLICIT_WRITE_HEADER_RE = /^(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|editable (?:files?|paths?)|target (?:files?|paths?)|modify only|edit only|修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)$/iu;
const NEGATIVE_HEADER_RE = new RegExp(`^(?:out[- ]of[- ]scope(?:\\s+boundaries)?|non[- ]goals?|not in scope|(?:do not|don't) (?:${EDIT_EN})|never (?:touch|edit|modify|write|change)|untouched|exclud(?:ed|ing)|范围外|非本任务范围|不修改|不要修改|不要动|勿改|禁止修改|排除)$`, "iu");
const NON_WRITE_HEADER_RE = /^(?:context|background|verified facts?|facts?|reference(?:s|\s+files?)?|read[- ]only(?:\s+(?:files?|paths?))?|existing\s+(?:code|implementation|behavior)|checks?|verification|test\s+commands?|commands?(?:\s+to\s+run)?|acceptance(?:\s+criteria)?|constraints?|notes?|evidence|sources?|callers?|current\s+(?:state|behavior|implementation)|背景|上下文|已知事实|已验证事实|参考|参考文件|只读|检查|验证|验收标准|约束|备注|调用方|现状)$/iu;
const EXPLICIT_WRITE_INLINE_RE = /(?:\b(?:owned paths?|write scope|write only|write targets?|files? to (?:edit|modify|change|update|write|touch|create)|modify only|edit only)\b(?:\*{1,2}|_{1,2})?[:\s]|(?:修改文件|改动文件|改动范围|可写路径|可写文件|修改范围|编辑文件|负责文件|目标文件)(?:\*{1,2}|_{1,2})?[:：\s])/iu;
const REFERENCE_TAIL_RE = /(?:\b(?:based on|follow(?:ing)?(?: the pattern in)?|pattern in|compare(?:d)? (?:with|against)|matching\s+(?:the\s+)?(?:pattern|style|convention|behavior|format)\s+(?:in|of)|see(?: also)?|refer(?:ence|ring)? to|read[- ]only|according to)\b[^,;.!?\n]*|\bper\s+[`"'(\[]?[^\s,;.!?)\]`"']+(?!-)|\b(?:described|defined|declared|documented|specified|exported|shown|located)\s+(?:in|by|at)\s+[`"'(\[]?[^\s,;.!?)\]`"']+|\b(?:using|reusing|importing?)\b[^,;.!?\n]*?\bfrom\s+[`"'(\[]?[^\s,;.!?)\]`"']+|(?:详见|参见)[^，。；！？\n]*|(?:参考|对照|参照|仅作参考|只读|依据|根据|复用|定义在)[^，。；！？\n]*?(?=(?:修改|改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|调整|优化|补充|完善)|[，。；！？\n]|$))/giu;
const WRITE_VERB_RE = /\b(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|wire|integrate|migrate|extract|inline|split|merge|format|document|adjust|change|tweak|polish|harden|simplify|deduplicate|stabilize|handle|support|expose|export|register|bind|extend|bump|sync|restore|rework|port|convert|upgrade)\b|改|修改|编辑|修复|更新|创建|实现|重构|新增|删除|重写|清理|重命名|移动|替换|接入|迁移|提取|合并|拆分|调整|优化|补充|完善|增加|去掉|移除|恢复|同步|升级|补测/iu;
const DESCRIPTIVE_PASSIVE_RE = /\b(?:is|are|was|were)\s+(?:(?:already|now|then|currently|also|not)\s+)?(?:split|clean|inline)\b/giu;
const SENTENCE_END_RE = /[。!?]+|\.(?=\s|$)/u, SENTENCE_SPLIT_RE = /[;；。!?]+|\.(?=\s|$)/u;
const FALLBACK_SUBCLAUSE_SPLIT_RE = /[,，]|\b(?:and then|then|before|after)\b|\band\s+(?=(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite|rename|move|replace|clean|read|inspect|check|verify|review|run)\b)|(?:然后|再|并|并且)/iu;
const STRIP_LINE_PREFIX_RE = /^\s*(?:#{1,6}\s+|(?:[-*•]|\d+[.)])\s+)+/u, BULLET_OR_INDENTED_RE = /^(?:\s*(?:[-*•]|\d+[.)])\s+|(?:\t| {2,})\S)/u;
const PATH_LIST_CONNECTOR_RE = /^(?:and|&|or|、|和|以及)$/iu, URL_RE = /https?:\/\/\S+/giu, TOOLS_BRACKET_RE = /\btools(?:\s*\?\.)?\s*\[\s*$/u;
const REGEX_PREV_RE = /(?:^|[([{=,:;!&|?~*%^<>]|(?<!\+)\+|(?<!-)-|(?<![.\w$])(?:return|case|throw|typeof|void|delete|in|of|yield|await))$/u;
const CODEMODE_SUBAGENT_TOOL_RE = /\btools\s*(?:\?\.\s*\[\s*["'`]|\[\s*["'`]|\?\.\s*|\.\s*)(subagent(?:_(?:status|message))?|swarm(?:_(?:post|board|spawn))?)\b/u;
// `~` and path separators in the lookbehind keep `~/x/y` (home paths) from being sliced into `/x/y` or `x/y` against cwd.
const SLASH_PATH_RE = /(?<![A-Za-z0-9_@.~\\/-])(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_.*\\/-]+/gu;
const BARE_EXT = "ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|yml|yaml|toml|rs|go|py|css|scss|html|sh|ps1|sql|lock|c|cc|cpp|h|hpp|java|rb|php";
const BARE_FILE_RE = new RegExp(`(?<![A-Za-z0-9_.\\\\/-])[A-Za-z0-9_-]+\\.(?:${BARE_EXT})(?![A-Za-z0-9_.(\\\\/-])`, "gu");
const BARE_FILE_EXACT_RE = new RegExp(`^[A-Za-z0-9_-]+\\.(?:${BARE_EXT})$`, "u");
const HEADER_RULES = [[EXPLICIT_WRITE_HEADER_RE, "explicit-write"], [NEGATIVE_HEADER_RE, "negative"], [NON_WRITE_HEADER_RE, "non-write"]] as const;
const mergedWorkerHeader = (n: string, paths: string) => `One worker owns these ${n} related parts because they write the same files (${paths}). Complete every part as one coherent change.`;
const MERGED_WORKER_HEADER_RE = new RegExp(`^${mergedWorkerHeader("\0", "\u0001").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace("\0", "(\\d+)").replace("\u0001", "[^\\n]+")}\\r?\\n\\r?\\n(?=## Part 1\\r?\\n)`, "u");
const cleanTok = (raw: string) => raw.trim().replace(/^[`"'(\[{<]+/u, "").replace(/[`"'),.;:!?>\]}]+$/u, "").replace(/:\d+(?::\d+)?$/u, "");
const stripNegativeTail = (t: string) => { const m = NEGATIVE_CLAUSE_RE.exec(t); return (m ? t.slice(0, m.index) : t).trim(); };

function stripJsCommentsAndStrings(code: string): string {
	let out = "", i = 0; const tplBraces: number[] = [];
	const scanStr = (q: string, keep: boolean) => {
		let raw = keep ? q : "";
		while (i < code.length) {
			const ch = code[i]!;
			if (ch === "\\") { raw += code.slice(i, i + 2); i += 2; continue; }
			if (ch === q) { i++; out += keep ? raw + q : '""'; return; }
			if (q === "`" && ch === "$" && code[i + 1] === "{") { i += 2; out += keep ? raw : '"" '; tplBraces.push(0); return; }
			raw += ch; i++;
		}
		out += keep ? raw : '""';
	};
	const scanRegex = (): boolean => {
		let j = i + 1, inClass = false;
		while (j < code.length) {
			const c = code[j]!;
			if (c === "\n" || c === "\r") return false;
			if (c === "\\") { j += 2; continue; }
			if (c === "[") inClass = true; else if (c === "]") inClass = false;
			else if (c === "/" && !inClass) { j++; while (j < code.length && /[a-z]/iu.test(code[j]!)) j++; i = j; out += " /_/ "; return true; }
			j++;
		}
		return false;
	};
	while (i < code.length) {
		const ch = code[i]!, next = code[i + 1];
		if (ch === "/" && next === "/") { i += 2; while (i < code.length && code[i] !== "\n") i++; out += " "; continue; }
		if (ch === "/" && next === "*") { const end = code.indexOf("*/", i + 2); i = end < 0 ? code.length : end + 2; out += " "; continue; }
		if (ch === "/" && REGEX_PREV_RE.test(out.trimEnd()) && scanRegex()) continue;
		if (ch === "'" || ch === '"' || ch === "`") { const keep = TOOLS_BRACKET_RE.test(out); i++; scanStr(ch, keep); continue; }
		if (tplBraces.length && ch === "{") tplBraces[tplBraces.length - 1]!++;
		else if (tplBraces.length && ch === "}") { if (tplBraces[tplBraces.length - 1] === 0) { tplBraces.pop(); i++; out += " "; scanStr("`", false); continue; } tplBraces[tplBraces.length - 1]!--; }
		out += ch; i++;
	}
	return out;
}

function classifyPathToken(token: string, cwd: string): { path: string; kind: "file" | "dir" } | undefined {
	let c = cleanTok(token);
	// A trailing directory glob (`src/session/**`, `src/ui/*`) names that directory; any other glob (`tray*`, `src/*.ts`) stays ambiguous.
	const dirGlob = /(?:[\\/]\*{1,2})+$/u.exec(c);
	if (dirGlob) { const prefix = c.slice(0, dirGlob.index); if (prefix && prefix !== "." && prefix !== "..") c = `${prefix}/`; }
	if (!c || c === "." || c === ".." || /[*?{}]/u.test(c)) return undefined;
	const hasSlash = /[\\/]/u.test(c), trailing = /[\\/]$/u.test(c), segs = c.split(/[\\/]/u).filter(Boolean), last = segs.at(-1) ?? "";
	const hasExt = /\.[A-Za-z0-9]{1,10}$/u.test(last) && !last.startsWith("."), resolved = resolve(cwd, c), comp = comparablePath(resolved);
	let st: ReturnType<typeof statSync> | undefined; try { st = statSync(resolved, { throwIfNoEntry: false }); } catch {}
	if (hasSlash && !trailing && !hasExt) {
		if (st) return { path: comp, kind: st.isDirectory() ? "dir" : "file" };
		const lead = c.startsWith("/");
		if ((lead && segs.length < 2) || (!lead && !/^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/])/u.test(c) && segs.length < 3)) return undefined;
	}
	return { path: comp, kind: trailing || (!hasExt && st?.isDirectory()) ? "dir" : "file" };
}
function collectPathsFromSegment(seg: string, cwd: string, out: ExtractedTargets, explicitWrite: boolean, allowDirs = true): void {
	const clean = seg.replace(URL_RE, " "), root = comparablePath(resolve(cwd));
	for (const tok of new Set([...clean.matchAll(SLASH_PATH_RE), ...clean.matchAll(BARE_FILE_RE)].map((m) => m[0]))) {
		const c = classifyPathToken(tok, cwd); if (!c) continue;
		if (c.kind === "file") { out.files.add(c.path); continue; }
		if (!allowDirs || c.path === root) continue;
		const rel = relative(root, c.path), segs = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(/[\\/]/u).filter(Boolean) : [];
		if (segs.length && (explicitWrite || segs.length >= 2)) out.dirs.add(c.path);
	}
}
/** Drop trailing ASCII or full-width parenthetical qualifiers ("Owned paths（严格限定，禁止触碰 tray*）" → "Owned paths"); unbalanced text is kept as is. */
function stripHeaderQualifiers(s: string): string {
	let depth = 0, cut = -1;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === "(" || ch === "（") { if (depth++ === 0 && cut < 0) cut = i; }
		else if (ch === ")" || ch === "）") { if (depth === 0) return s; depth--; }
		else if (depth === 0 && cut >= 0 && ch.trim()) cut = -1;
	}
	return depth === 0 && cut >= 0 ? s.slice(0, cut).trimEnd() : s;
}
const classifyHeader = (raw: string): SectionKind | undefined => { const p = splitTrim(stripHeaderQualifiers(raw.replace(/^[*_`\s]+|[*_`\s]+$/gu, "")), /\s*[/&]\s*/u); return p.length ? HEADER_RULES.find(([re]) => p.every((s) => re.test(s)))?.[1] : undefined; };
function parseSectionHeader(rawLine: string): { kind: SectionKind; remainder: string } | undefined {
	const isH = /^\s*#{1,6}\s+/u.test(rawLine), stripped = rawLine.replace(STRIP_LINE_PREFIX_RE, "").trim();
	if (!stripped) return undefined;
	// Headers may carry long parenthetical qualifiers whose own colons must not end the header.
	const col = /^(?:[*_`]{1,2})?((?:[^:：\n(（]|\([^)\n]*\)|（[^）\n]*）){1,240}?)(?:[*_`]{1,2})?\s*[:：](?:[*_`]{1,2})?\s*(.*)$/u.exec(stripped), ck = col ? classifyHeader(col[1]!) : undefined;
	return ck ? { kind: ck, remainder: col![2] ?? "" } : isH && classifyHeader(stripped) ? { kind: classifyHeader(stripped)!, remainder: "" } : undefined;
}
const hasWriteIntent = (t: string, cwd: string) => WRITE_VERB_RE.test(t.replace(URL_RE, " ").replace(SLASH_PATH_RE, (tok) => (classifyPathToken(tok, cwd) ? " " : tok)).replace(BARE_FILE_RE, " ").replace(DESCRIPTIVE_PASSIVE_RE, " "));
const collectExplicitWrite = (seg: string, cwd: string, out: ExtractedTargets) => { const k = stripNegativeTail(seg); if (k) for (const sub of k.split(/[,，]/u)) { const c = sub.replace(REFERENCE_TAIL_RE, "").trim(); if (c) collectPathsFromSegment(c, cwd, out, true, true); } };
const isPurePathList = (trimmed: string, cwd: string) => {
	let n = 0;
	for (const tok of splitTrim(trimmed.replace(URL_RE, " "), /[\s,，;；]+/u)) {
		if (PATH_LIST_CONNECTOR_RE.test(tok)) continue;
		const c = cleanTok(tok); if (!c || (!/[\\/]/u.test(c) && !BARE_FILE_EXACT_RE.test(c)) || !classifyPathToken(c, cwd)) return false;
		n++;
	}
	return n > 0;
};

export const formatMergedWorkerTask = (parts: readonly string[], overlapPaths: readonly string[]): string =>
	[mergedWorkerHeader(String(parts.length), overlapPaths.join(", ")), ...parts.map((p, i) => `## Part ${i + 1}\n${p}`)].join("\n\n");
export function splitMergedWorkerParts(task: string): string[] | undefined {
	const h = MERGED_WORKER_HEADER_RE.exec(task), count = h ? Number(h[1]) : 0;
	if (!h || !Number.isInteger(count) || count < 2) return undefined;
	const parts: string[] = [];
	for (let i = 1, cur = h[0].length; i <= count; i++) {
		const m = new RegExp(`^## Part ${i}(\\r?\\n)`, "u").exec(task.slice(cur)); if (!m) return undefined;
		cur += m[0].length; if (i === count) { parts.push(task.slice(cur)); break; }
		const sepRe = new RegExp(`(\\r?\\n)\\1## Part ${i + 1}\\1`, "gu"); sepRe.lastIndex = cur;
		const next = sepRe.exec(task); if (!next) return undefined;
		parts.push(task.slice(cur, next.index)); cur = next.index + next[1]!.length * 2;
	}
	return parts;
}
function extractBriefTargetsSingle(task: string, cwd: string): ExtractedTargets {
	const explicitOut = emptyTargets(), fallback: string[] = [];
	const collect = (kind: SectionKind, text: string) => { if (kind === "explicit-write") collectExplicitWrite(text, cwd, explicitOut); };
	const proc = (s: string) => {
		const h = parseSectionHeader(s); if (h) { collect(h.kind, h.remainder); return; }
		const kept = stripNegativeTail(s); if (!kept) return;
		const inline = EXPLICIT_WRITE_INLINE_RE.exec(kept); if (inline) collectExplicitWrite(kept.slice(inline.index), cwd, explicitOut); else fallback.push(kept);
	};
	let active: { kind: SectionKind; strict: boolean; hasItems: boolean } | undefined;
	for (const rawLine of task.split(/\r?\n/u)) {
		const trimmed = rawLine.trim(); if (!trimmed) { if (active?.hasItems) active = undefined; continue; }
		const h = parseSectionHeader(rawLine);
		if (h) {
			const rem = h.remainder.trim(); if (!rem) { active = { kind: h.kind, strict: false, hasItems: false }; continue; }
			const sents = splitTrim(rem, SENTENCE_END_RE), semis = splitTrim(sents[0] ?? "", /[;；]+/u); let del = false;
			for (let i = 0; i < semis.length; i++) { const p = semis[i]!; if (del || (i > 0 && (parseSectionHeader(p) || NEGATIVE_CLAUSE_RE.exec(p)?.index === 0))) { del = true; proc(p); } else collect(h.kind, p); }
			for (const extra of sents.slice(1)) proc(extra);
			active = sents.length <= 1 && !del ? { kind: h.kind, strict: true, hasItems: true } : undefined;
			continue;
		}
		if (active && !BULLET_OR_INDENTED_RE.test(rawLine) && (active.strict || !isPurePathList(trimmed, cwd))) active = undefined;
		if (active) { active.hasItems = true; collect(active.kind, trimmed); continue; }
		for (const s of splitTrim(trimmed, SENTENCE_SPLIT_RE)) proc(s);
	}
	if (explicitOut.files.size || explicitOut.dirs.size) { for (const d of [...explicitOut.dirs]) if ([...explicitOut.files].some((f) => isSameOrInside(d, f)) || [...explicitOut.dirs].some((o) => o !== d && isSameOrInside(d, o))) explicitOut.dirs.delete(d); return explicitOut; }
	const out = emptyTargets();
	for (const s of fallback) for (const sub of s.split(FALLBACK_SUBCLAUSE_SPLIT_RE)) { const c = sub.replace(REFERENCE_TAIL_RE, "").trim(); if (c && hasWriteIntent(c, cwd)) collectPathsFromSegment(c, cwd, out, false, false); }
	return out;
}
export function extractBriefTargets(task: string, cwd: string): ExtractedTargets {
	const key = `${comparablePath(cwd)}\0${task}`;
	let hit = briefTargetCache.get(key);
	if (!hit) {
		const merged = splitMergedWorkerParts(task);
		if (!merged) hit = extractBriefTargetsSingle(task, cwd);
		else { hit = emptyTargets(); for (const p of merged) { const t = extractBriefTargetsSingle(p, cwd); t.files.forEach((f) => hit!.files.add(f)); t.dirs.forEach((d) => hit!.dirs.add(d)); } }
		if (briefTargetCache.size >= BRIEF_CACHE_MAX) briefTargetCache.delete(briefTargetCache.keys().next().value!);
		briefTargetCache.set(key, hit);
	}
	return { files: new Set(hit.files), dirs: new Set(hit.dirs) };
}

export function recordChildToolStart(runtime: SubagentRuntime, runId: number, toolName: string, args: unknown): void {
	if (toolName !== "edit" && toolName !== "write") return;
	const t = runtime.threads.get(runId); if (!t || t.retired) return;
	const state = getState(runtime), dst = state.writtenFiles.get(runId) ?? (() => { const s = new Set<string>(); state.writtenFiles.set(runId, s); return s; })();
	const r = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	for (const raw of [...["path", "file_path", "filePath", "target"].flatMap((k) => (typeof r[k] === "string" ? [r[k]] : [])), ...(Array.isArray(r.paths) ? r.paths.filter((e): e is string => typeof e === "string") : [])]) {
		const s = raw.trim(); if (!s) continue;
		const mapped = !isAbsolute(s) ? resolve(t.cwd, s) : isSameOrInside(t.executionCwd, s) ? resolve(t.cwd, relative(t.executionCwd, s)) : s;
		if (!inSubagentsRoot(runtime, mapped)) dst.add(comparablePath(mapped));
	}
}
export const clearThreadLease = (runtime: SubagentRuntime, runId: number): void => { guardStates.get(runtime)?.writtenFiles.delete(runId); };
const targetCovers = (t: ExtractedTargets, p: string) => t.files.has(p) || [...t.dirs].some((d) => isSameOrInside(d, p));
const targetsOverlap = (a: ExtractedTargets, b: ExtractedTargets): string | undefined => {
	for (const f of a.files) if (targetCovers(b, f)) return f;
	for (const f of b.files) if (targetCovers(a, f)) return f;
	for (const ld of a.dirs) for (const rd of b.dirs) if (isSameOrInside(ld, rd) || isSameOrInside(rd, ld)) return ld;
	return undefined;
};
const dispRel = (p: string, base: string) => { const r = relative(resolve(base), resolve(p)); return r && !r.startsWith("..") && !isAbsolute(r) ? r.replaceAll(sep, "/") : p; };

export function findBatchWriteOverlaps(tasks: ReadonlyArray<{ index: number; agent: string; task: string; cwd: string }>): Array<{ left: number; right: number; path: string }> {
	const ws = tasks.filter((t) => t.agent === "worker").map((t) => ({ ...t, targets: extractBriefTargets(t.task, t.cwd) })), out: Array<{ left: number; right: number; path: string }> = [];
	for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) { const ov = targetsOverlap(ws[i]!.targets, ws[j]!.targets); if (ov) out.push({ left: ws[i]!.index, right: ws[j]!.index, path: dispRel(ov, ws[i]!.cwd) }); }
	return out;
}
export function findWriteScopeOwners(rt: SubagentRuntime, agent: string, task: string, cwd: string, beforeRunId?: number): WriteOwner[] {
	if (agent !== "worker") return [];
	const cand = extractBriefTargets(task, cwd); if (!cand.files.size && !cand.dirs.size) return [];
	const state = guardStates.get(rt), owners: WriteOwner[] = [];
	for (const t of rt.threads.values()) {
		if ((beforeRunId !== undefined && t.id >= beforeRunId) || t.agentName !== "worker" || !isOwnerBusy(t)) continue;
		const targets = extractBriefTargets(t.task, t.cwd);
		for (const f of state?.writtenFiles.get(t.id) ?? []) targets.files.add(f);
		const ov = targetsOverlap(cand, targets); if (ov) owners.push({ id: t.id, path: dispRel(ov, cwd) });
	}
	return owners;
}
export const writeOwnersToWait = (rt: SubagentRuntime, owners: readonly WriteOwner[], ownWt: boolean): WriteOwner[] =>
	owners.filter(({ id }) => { const o = rt.threads.get(id); return Boolean(o && isOwnerBusy(o) && !(ownWt && o.isolation === "worktree")); });
export function findUnresolvedWriteOwner(rt: SubagentRuntime, owners: readonly WriteOwner[]): string | undefined {
	for (const { id, path } of owners) { const o = rt.threads.get(id); if (o?.lastResult?.integrationStatus === "retained") return `Run #${o.id} (worker) failed to integrate its worktree changes for ${path} (retained for recovery). Inspect it with subagent_status before another worker edits that path.`; }
	return undefined;
}
export async function waitForWriteOwners(rt: SubagentRuntime, ownerIds: readonly number[], signal: AbortSignal): Promise<void> {
	for (const id of ownerIds) {
		const owner = rt.threads.get(id); if (!owner) continue;
		let watched: Promise<void> | undefined, wake: (() => void) | undefined;
		while (!signal.aborted && rt.threads.get(id) === owner && isOwnerBusy(owner)) {
			if (owner.generationCompletion !== watched) { watched = owner.generationCompletion; watched.then(() => wake?.(), () => wake?.()); }
			await new Promise<void>((res) => { const done = () => { clearTimeout(t); signal.removeEventListener("abort", done); if (wake === done) wake = undefined; res(); }; wake = done; const t = setTimeout(done, WRITE_OWNER_RECHECK_MS); t.unref?.(); signal.addEventListener("abort", done, { once: true }); });
		}
	}
}
export const releasePendingDispatch = (rt: SubagentRuntime, id: string): void => { guardStates.get(rt)?.pendingDispatches.delete(id); };
export function pendingDispatchTaskCount(rt: SubagentRuntime, exceptId: string): number { let n = 0; for (const [id, tasks] of guardStates.get(rt)?.pendingDispatches ?? []) if (id !== exceptId) n += tasks.length; return n; }

export function evaluateMainToolCall(runtime: SubagentRuntime, event: ToolCallEvent, cwd: string): ToolCallEventResult | undefined {
	if (!runtime.sessionActive) return undefined;
	const state = getState(runtime), input = event.input as Record<string, unknown>, blk = (reason: string): ToolCallEventResult => ({ block: true, reason });
	if (event.toolName !== "tool_search") {
		const info = runtime.getToolInfos().find((t) => t.name === event.toolName);
		if (info ? Boolean(info.reachesTools) : event.toolName === "codemode") {
			const code = typeof input.code === "string" ? input.code : Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
			const m = CODEMODE_SUBAGENT_TOOL_RE.exec(stripJsCommentsAndStrings(code));
			return m ? blk(`${m[1]!} is a direct model-only tool and does not exist on tools.* inside ${event.toolName}. Call ${m[1]!} directly as a top-level tool call instead of calling it from a ${event.toolName} script.`) : undefined;
		}
	}
	if (event.toolName === "subagent") {
		const baseCwd = resolve(cwd, typeof input.cwd === "string" ? input.cwd : ".");
		const rawItems = Array.isArray(input.tasks) ? (!input.tasks.length || input.agent !== undefined || input.task !== undefined ? undefined : input.tasks) : [{ agent: input.agent, task: input.task }];
		if (!rawItems) return undefined;
		const cands: Array<{ agent: string; task: string; cwd: string; writeTargets: ExtractedTargets }> = [];
		for (const raw of rawItems) {
			if (!raw || typeof raw !== "object") return undefined;
			const r = raw as Record<string, unknown>; if (typeof r.agent !== "string" || typeof r.task !== "string" || !r.task.trim()) return undefined;
			const itemCwd = Array.isArray(input.tasks) ? resolve(baseCwd, typeof r.cwd === "string" ? r.cwd : ".") : baseCwd;
			cands.push({ agent: r.agent, task: r.task, cwd: itemCwd, writeTargets: r.agent === "worker" ? extractBriefTargets(r.task, itemCwd) : emptyTargets() });
		}
		for (const c of cands) { const tk = normalizeTaskText(c.task), ck = comparablePath(c.cwd); for (const [id, pt] of state.pendingDispatches) if (id !== event.toolCallId && pt.some((o) => comparablePath(o.cwd) === ck && normalizeTaskText(o.task) === tk)) return blk("Another subagent call in this same turn already dispatches this exact phase. Avoid duplicate dispatches."); }
		state.pendingDispatches.set(event.toolCallId, cands); return undefined;
	}
	if (event.toolName === "subagent_message") {
		const id = typeof input.id === "number" ? input.id : undefined, msg = typeof input.message === "string" ? normalizeTaskText(input.message) : "";
		if (id !== undefined && msg) { const k = `${id}|${msg}`; if (state.seenSteers.has(k)) return blk(`Duplicate subagent_message to #${id} in the same turn; wait for the child's response instead of sending the same instruction twice.`); state.seenSteers.add(k); state.inFlightSteers.set(event.toolCallId, k); }
		return undefined;
	}
	if (event.toolName === "edit" || event.toolName === "write") {
		const rawPath = typeof input.path === "string" ? input.path : ""; if (!rawPath) return undefined;
		const resolved = comparablePath(resolve(cwd, rawPath)); if (inSubagentsRoot(runtime, resolved)) return undefined;
		let owner: string | undefined;
		for (const t of runtime.threads.values()) if (isOwnerBusy(t) && t.agentName === "worker" && (state.writtenFiles.get(t.id)?.has(resolved) || targetCovers(extractBriefTargets(t.task, t.cwd), resolved))) { owner = `Run #${t.id} (${t.agentName}, ${statusDisplayState(t)})`; break; }
		if (!owner) for (const tasks of state.pendingDispatches.values()) for (const i of tasks) if (i.agent === "worker" && targetCovers(i.writeTargets, resolved)) { owner = "A pending worker dispatch in this turn"; break; }
		if (owner) return blk(`${owner} already owns edits to ${dispRel(resolved, cwd)}. Leave leased work to its owner; wait for its automatic result or steer it with ${runtime.swarmProjects.size > 0 ? "swarm_post" : "subagent_message"}.`);
	}
	return undefined;
}
export function registerLeaseGuardHooks(pi: ExtensionAPI, runtime: SubagentRuntime): void {
	const reset = () => { const s = guardStates.get(runtime); if (s) { s.pendingDispatches.clear(); s.seenSteers.clear(); s.inFlightSteers.clear(); } };
	pi.on("tool_call", (e, ctx) => evaluateMainToolCall(runtime, e, ctx.cwd));
	pi.on("tool_execution_end", (e) => { const s = guardStates.get(runtime); if (!s) return; if (e.toolName === "subagent") s.pendingDispatches.delete(e.toolCallId); const k = s.inFlightSteers.get(e.toolCallId); if (k) { s.inFlightSteers.delete(e.toolCallId); if (e.isError) s.seenSteers.delete(k); } });
	pi.on("turn_start", reset); pi.on("turn_end", reset); pi.on("agent_settled", reset);
	pi.on("session_shutdown", () => { guardStates.delete(runtime); });
}
