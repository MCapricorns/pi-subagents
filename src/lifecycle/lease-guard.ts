/**
 * Runtime anti-duplication guard for subagent leases and main-turn tools.
 *
 * Tracks active child tool scopes alongside brief-claimed paths so:
 * - Main cannot concurrently edit/write files owned by an active or settling worker.
 * - Main cannot duplicate active subagents' file reads or identical searches in parallel
 *   with a running child (while still reading result artifacts and reviewing settled work).
 * - Two concurrent workers cannot claim overlapping write files in the same workspace.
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
	/(?:\b(?:out[- ]of[- ]scope|do not (?:touch|edit|modify|write|change|update|read|inspect)|don't (?:touch|edit|modify|write|change|update|read|inspect)|never (?:touch|edit|modify|write|change)|without (?:touching|editing|modifying|changing)|leave\b[^.!?\n]*\buntouched|excluding?|except)\b|范围外|不要(?:改|修改|动|编辑|写|读|碰)|勿(?:改|修改|动|编辑|写)|禁止修改|不包括|除了)/iu;

const EXPLICIT_WRITE_SCOPE_RE =
	/(?:\b(?:owned paths?|write scope|write only|files? to (?:edit|modify|change|update|write)|write targets?)\b[:\s]|(?:修改文件|改动范围|可写路径)[:：\s])/iu;

const REFERENCE_TAIL_RE =
	/(?:\b(?:based on|following(?: the pattern in)?|pattern in|compare(?:d)? (?:with|against)|matching|see(?: also)?|refer(?:ence|ring)? to|read[- ]only)\b[^,;.!?\n]*|(?:参考|对照|参照|仅作参考|只读)[^，。；！？\n]*)/giu;

const PURE_READ_VERB_RE = /\b(?:read|inspect|check|verify|review|view|compare|follow|reference|see)\b|查看|检查|读取|参考|对照/iu;
const WRITE_VERB_RE = /\b(?:edit|write|fix|modify|update|create|implement|refactor|add|remove|delete|patch|rewrite)\b|改|修改|编辑|修复|更新|创建|实现|重构|新增|删除|重写/iu;

const URL_RE = /https?:\/\/\S+/giu;
const SLASH_PATH_RE = /(?<![A-Za-z0-9_@.-])(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_.*\\/-]+/gu;
const BARE_FILE_RE =
	/(?<![A-Za-z0-9_.\\/-])[A-Za-z0-9_-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|yml|yaml|toml|rs|go|py|css|scss|html|sh|ps1|sql|lock|c|cc|cpp|h|hpp|java|rb|php)(?![A-Za-z0-9_.(\\/-])/gu;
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
		// Reject prose slash pairs such as TUI/RPC, read/write, 3/5 unless
		// explicitly prefixed (`./foo`), nested (`a/b/c`), or existing on disk.
		const explicitRel = /^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/)/u.test(cleaned);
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
		if (!explicitRel && segmentCount < 3) return undefined;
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
		} else if (isSpecificDirectory(classified.path, cwd, explicitWriteScope)) {
			out.dirs.add(classified.path);
		}
	}
}

/** Extract claimed file and specific directory targets from a subagent brief,
 * ignoring negative/out-of-scope clauses and (for write mode) reference tails. */
export function extractBriefTargets(task: string, cwd: string, mode: "read" | "write"): ExtractedTargets {
	const out = emptyTargets();
	const rawClauses = task.split(/\r?\n|[;；。!?]+|\.(?=\s|$)/u);
	const positiveClauses: string[] = [];

	for (const raw of rawClauses) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const negMatch = NEGATIVE_CLAUSE_RE.exec(trimmed);
		const kept = negMatch ? trimmed.slice(0, negMatch.index).trim() : trimmed;
		if (kept) positiveClauses.push(kept);
	}

	if (mode === "read") {
		for (const clause of positiveClauses) {
			collectPathsFromSegment(clause, cwd, out, false);
		}
		return out;
	}

	const explicitClauses = positiveClauses.filter((clause) => EXPLICIT_WRITE_SCOPE_RE.test(clause));
	const candidates = explicitClauses.length > 0 ? explicitClauses : positiveClauses;

	for (const clause of candidates) {
		const subclauses = clause.split(/[,，]/u);
		for (const sub of subclauses) {
			const withoutReference = sub.replace(REFERENCE_TAIL_RE, "").trim();
			if (!withoutReference) continue;
			if (
				!EXPLICIT_WRITE_SCOPE_RE.test(clause)
				&& PURE_READ_VERB_RE.test(withoutReference)
				&& !WRITE_VERB_RE.test(withoutReference)
			) {
				continue;
			}
			collectPathsFromSegment(withoutReference, cwd, out, EXPLICIT_WRITE_SCOPE_RE.test(clause));
		}
	}
	return out;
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

/** Reject launching a worker whose write targets overlap an active, settling,
 * or parked worker in the same workspace. */
export function findWriteScopeConflict(
	runtime: SubagentRuntime,
	agentName: string,
	task: string,
	cwd: string,
	ignoreRunId?: number,
): string | undefined {
	if (agentName !== "worker") return undefined;
	const candidate = extractBriefTargets(task, cwd, "write");
	if (candidate.files.size === 0 && candidate.dirs.size === 0) return undefined;
	const state = guardStates.get(runtime);
	for (const thread of runtime.threads.values()) {
		if (thread.id === ignoreRunId || thread.agentName !== "worker" || !isWriteConflictThread(thread)) continue;
		const ownerTargets = extractBriefTargets(thread.task, thread.cwd, "write");
		const live = state?.threadLeases.get(thread.id);
		if (live) {
			for (const file of live.writtenFiles) ownerTargets.files.add(file);
		}
		const overlap = targetSetOverlaps(candidate, ownerTargets);
		if (overlap) {
			const label = displayRelativePath(overlap, cwd);
			const stateLabel = statusDisplayState(thread);
			return `Run #${thread.id} (worker) already owns writes to ${label} (${stateLabel}). Steer it with subagent_message or wait until it finishes before dispatching another worker to the same path.`;
		}
	}
	return undefined;
}

/** Check pairwise write-scope conflicts between candidate worker tasks in a single batch. */
export function findBatchWriteScopeConflict(
	tasks: ReadonlyArray<{ index: number; agent: string; task: string; cwd: string }>,
): string | undefined {
	const workers = tasks
		.filter((item) => item.agent === "worker")
		.map((item) => ({ ...item, targets: extractBriefTargets(item.task, item.cwd, "write") }));
	for (let i = 0; i < workers.length; i++) {
		for (let j = i + 1; j < workers.length; j++) {
			const left = workers[i]!;
			const right = workers[j]!;
			const overlap = targetSetOverlaps(left.targets, right.targets);
			if (overlap) {
				const label = displayRelativePath(overlap, left.cwd);
				return `overlapping write scope on ${label} between tasks[${left.index}] and tasks[${right.index}]; merge them into one worker brief or assign disjoint paths.`;
			}
		}
	}
	return undefined;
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
				if (candidate.agent === "worker" && other.agent === "worker") {
					const overlap = targetSetOverlaps(candidate.writeTargets, other.writeTargets);
					if (overlap) {
						return {
							block: true,
							reason: `Another worker call in this same turn already claims edits to ${displayRelativePath(overlap, candidate.cwd)}. Combine them or assign disjoint write paths.`,
						};
					}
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
