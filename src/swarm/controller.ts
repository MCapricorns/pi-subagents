/** Swarm controller: ephemeral storage, occupancy lock, fs.watch + fallback poll sync, wake delivery, member lifecycle, and stall detection. */
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireDirectoryOccupancyLock, createOwnedTempDir, createSerialQueue, ensureSafeSubagentsRoot, errorMessage, findSessionFile, forkRetainedSession, getProjectRoot, getSubagentsRoot, isPathInside, probeTrustedStorageRoot, removeSessionArtifact, resolveSessionArtifactPath, SWARM_DIR_PREFIX, type DirectoryOccupancyLock } from "../storage/fs.ts";
import { availableModelsInScope, currentModelRef, findModelByRef, loadConfig, resolveVerifierModel, strongestThinkingLevel, supportedThinkingLevels, unavailableModelHint, type SubagentsConfig, type ThinkingLevel } from "../core/config.ts";
import { formatDuration, formatTaskSummary, formatTokens, formatWorktreeStatus, getFinalOutput, getResultError, isFailedResult, monitor, summarizeRoleSpend, type RoleSpendSummary, type SingleResult } from "../core/monitor.ts";
import { isActiveThread, loadBuiltinAgents } from "../agents/roles.ts";
import { stopThreads, type SubagentRuntime } from "../agents/runtime.ts";
import type { DispatchCore, StartBackgroundOptions } from "../agents/dispatcher.ts";
import { appendBoardPost, assertChannelWritable, BOARD_FILE_NAME, clearMemberBoardRead, countSwarmMemberStates, DEFAULT_CHANNEL, findInvalidMentionWarnings, formatBoardPage, formatBoardPost, matchesMemberTarget, normalizeChannelName, normalizeMemberName, primaryChannelFor, readAllBoardPostsSince, readBoard, readMemberBoardRead, readSpawnRequests, SPAWN_REQUESTS_DIR, SWARM_CHILD_TOOL_NAMES, SWARM_HELPER_TOOL_NAME, validateChannelName, validateMemberName, writeMembersState, type BoardPost, type ReadBoardOptions, type ReadBoardResult, type SwarmChannelRecord, type SwarmMemberRecord, type SwarmMemberRole, type SwarmMembersState, type SwarmMemberStatus, type SwarmPlanThread } from "./board.ts";
import { buildSwarmWorkerPrompt, handoffTarget } from "./prompt.ts";

const SWARM_MEMBER_EXTENSION_PATH = fileURLToPath(new URL("./member-extension.ts", import.meta.url));
const WATCH_DEBOUNCE_MS = 60, DEFAULT_POLL_INTERVAL_MS = 1_500;
const STANDING_VERIFIER_BRIEF = "You are the swarm's nitpicking verifier. Stay read-only: never edit files or run mutating commands.\nReview each author's delivered work against its brief: hunt for defects, unverified claims, missing checks, and edge cases.\nCite evidence (paths, #seq posts, command output) and tag the author with the exact fix required; approve only when the evidence holds.";
export const SWARM_INACTIVE_HINT = 'Swarm mode is not active. In interactive sessions a `subagent` fan-out of 3+ runs starts it automatically; call swarm({ action: "start", title, goal }) to set up the board first, or ask the user to run /swarm <goal>.';

export type SwarmVerificationState = "none" | "unverified" | "changes_requested" | "verifying" | "verified";
interface SwarmMemberInternal extends SwarmMemberRecord {
	modelOverride?: string; effectiveModel?: string; explicitIsolation: boolean; sessionId?: string; sessionDir?: string; trackedSessionPath?: string;
	pendingInbox: Set<number>; deliveredSeqs: Set<number>; steeredSeqsInRun: number[]; seenReadCounts: Map<number, number>; lastMentionedSeq: number; lastWakePostSeq: number; silentCheckSuppressed?: boolean; deferredWakePosts: BoardPost[];
	activeRunId?: number; runIds: number[]; failureAlertedRunId?: number; autoVerifier?: boolean; isHelper?: boolean; requestedBy?: string;
}
interface SwarmMemberView extends Omit<SwarmMemberRecord, "createdAt"> { unread: number; activity?: string; deferredPosts?: number; isHelper?: boolean; requestedBy?: string }
interface SwarmEndSummary { stoppedMembers: string[]; retainedIntegration: string[]; pendingIntegration: string[]; recoveryPaths: string[]; spendSummary?: string }
export interface SwarmSnapshot {
	active: boolean; swarmDir?: string; title: string; goal?: string; done: boolean; head: number;
	coordinatorLastReadSeq: number; unreadByCoordinator: number; channels: Record<string, SwarmChannelRecord>; members: SwarmMemberView[]; threads: SwarmPlanThread[];
	verificationState?: SwarmVerificationState; spend?: RoleSpendSummary;
}
interface SwarmTitlePlanInput { title?: string; goal?: string; threads?: SwarmPlanThread[] }
interface SwarmAddMemberInput { name: string; role?: SwarmMemberRole; brief: string; tasks?: string[]; cwd?: string; isolation?: "shared" | "worktree"; channels?: string[]; fork?: string; model?: string; thinking?: ThinkingLevel; isHelper?: boolean; requestedBy?: string }
interface SwarmModelSwitchInput { name: string; model?: string; thinking?: ThinkingLevel; resume?: boolean }
interface SwarmChannelOpInput { op: "create" | "subscribe" | "unsubscribe" | "list" | "archive"; channel?: string; topic?: string; name?: string }
interface HeldNotice { customType: "swarm-wake" | "swarm-stall"; content: string; details: Record<string, unknown> }
export type SwarmController = ReturnType<typeof createSwarmController>;

const isActiveState = (s: SwarmMemberStatus) => s === "working" || s === "queued", isRetired = (m: SwarmMemberInternal) => m.state === "retired";
const isIdleStandingVerifier = (m?: SwarmMemberInternal) => m?.autoVerifier === true && m.state === "waiting" && !m.sessionId && m.runId === undefined;
const deriveTitle = (goal: string | undefined, threads: readonly SwarmPlanThread[]) => formatTaskSummary((goal ?? threads.slice(0, 2).map((t) => t.title).join(" + ")).replace(/\s+/gu, " ").trim(), 48, false) || "Swarm";
const normalizePlanThread = (t: SwarmPlanThread): SwarmPlanThread => ({ id: t.id.trim(), title: t.title.trim(), goal: t.goal.trim(), members: [...new Set(t.members.map(normalizeMemberName).filter(Boolean))], ...(t.status ? { status: t.status } : {}) });
const formatCoordinatorWake = (posts: readonly BoardPost[], head: number, extra: readonly string[] = []) => [`Swarm board update (${posts.length} message${posts.length === 1 ? "" : "s"}, head #${head}):`, ...posts.map(formatBoardPost), ...extra].join("\n");
function buildWakeupPrompt(o: { member: SwarmMemberInternal; initialPost?: BoardPost; page?: ReadBoardResult; forkedFrom?: string; resuming?: boolean; verifierName?: string }): string {
	const { member, initialPost, page, forkedFrom, resuming, verifierName } = o, target = handoffTarget(member, verifierName);
	const lead = initialPost ? [`You have joined the swarm as @${member.name}${forkedFrom ? ` (forked from @${forkedFrom}'s retained session)` : ""}. Here is your assignment from the board:`, "", formatBoardPost(initialPost), ...(page?.posts.length ? ["", "Additional swarm board messages received before launch:", "", formatBoardPage(page)] : [])]
		: page?.posts.length ? [`New swarm board messages addressing @${member.name}:`, "", formatBoardPage(page)]
			: [`You were woken on the swarm board as @${member.name}. Call swarm_board({ since: ${member.lastReadSeq} }) to check for updates.`];
	const handoff = member.role === "worker" ? `Complete your step and post your result or handoff via swarm_post before ending your turn. Prefix final deliverables with [done] and tag ${target} (tag @coordinator only if [blocked]).`
		: member.role === "verifier" ? "Complete your read-only verification and critique via swarm_post before ending your turn. Tag the author (@<author>) on defects or missing checks; tag @coordinator [done] only when all evidence holds."
			: `Complete your step and post your result or handoff via swarm_post before ending your turn. Prefix final deliverables with [done] and tag ${target}.`;
	return [...lead, ...(resuming || forkedFrom ? ["", "Workspace files and worktree paths may have changed since your previous turn; re-read files before editing and use relative paths or the current cwd (never reuse an earlier temporary worktree path)."] : []), "", handoff].join("\n");
}
/**
 * Trailing-edge coalescer for the persist/reconcile loops. Callers arriving mid-run share the next pass, and every `run()`
 * settles only once a pass that began after that request has finished — including requests that raced the loop's exit.
 * A caller that joined an already-failing pass is served by a replacement pass; a caller whose own coalesced pass fails
 * rejects with that pass's error instead of silently resolving.
 */
export function createCoalesced(fn: () => Promise<void>, canRun: () => boolean) {
	let activeRun: Promise<void> | undefined, pending = false, started = 0, completed = 0;
	const start = (): Promise<void> => {
		const p = (async () => { do { pending = false; started++; await fn(); completed = started; } while (pending && canRun()); })()
			.finally(() => { if (activeRun === p) activeRun = undefined; });
		activeRun = p; return p;
	};
	return {
		inFlight: () => activeRun,
		async run(): Promise<void> {
			if (!canRun()) return;
			const joined = activeRun;
			if (!joined) return start();
			pending = true;
			const seen = started;
			let failed = false, err: unknown;
			await joined.catch((e) => { failed = true; err = e; });
			if (!canRun()) return;
			// A pass started after this request succeeded -> this caller was served.
			if (completed > seen) return;
			// A pass started after this request threw -> propagate that failure to the waiters it was serving.
			if (failed && started > seen) throw err;
			// Otherwise the joined run exited (or threw on an earlier pass) before starting a pass for this caller:
			// join any replacement run another waiter already started, or start one now.
			if (activeRun && activeRun !== joined) return activeRun;
			return start();
		},
	};
}
const freshState = () => ({ active: false, swarmDir: undefined as string | undefined, occupancyLock: undefined as DirectoryOccupancyLock | undefined, title: "Swarm", autoTitle: true, goal: undefined as string | undefined, done: false, channels: {} as Record<string, SwarmChannelRecord>, threads: [] as SwarmPlanThread[], boardHead: 0, coordinatorLastReadSeq: 0, processedBoardSeq: 0, lastStallAlertKey: undefined as string | undefined, lastVerifierApprovalSeq: 0, lastVerifierCritiqueSeq: 0 });
const VERIFIER_APPROVAL_RE = /\[\s*(?:done|approved|pass(?:ed)?)\s*\]|\b(?:lgtm|approved|sign(?:ed)?\s*off)\b/iu;
const VERIFIER_REJECT_RE = /\[\s*(?:blocked|changes?\s*requested|reject(?:ed)?|fail(?:ed)?)\s*\]|\b(?:not\s+(?:approved|signed\s+off|done|verified)|(?<!\b(?:no|without)\s+)(?:changes?\s+requested|fix(?:es)?\s+required|needs?\s+(?:a\s+)?fix)|rejected|must\s+fix)\b/iu;

export function createSwarmController(pi: ExtensionAPI, runtime: SubagentRuntime, dispatchCore: Pick<DispatchCore, "setEnvironment" | "startBackground">, options: { pollIntervalMs?: number; watchFn?: typeof watch; readMaxBytes?: number } = {}) {
	const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS), watchDir = options.watchFn ?? watch, readMaxBytes = options.readMaxBytes;
	let s = freshState(), watchers: FSWatcher[] = [], reconcileTimer: ReturnType<typeof setTimeout> | undefined, pollTimer: ReturnType<typeof setInterval> | undefined;
	let endingPromise: Promise<SwarmEndSummary> | undefined, startInFlight: Promise<SwarmSnapshot> | undefined;
	let lastCtx: ExtensionContext | undefined, generation = 0, watcherErrored = false, lastBoardSig = "", agentRunActive = false, agentRunEpoch = 0;
	const members = new Map<string, SwarmMemberInternal>(), swarmRunIds = new Set<number>(), swarmProjectCwds = new Set<string>(), listeners = new Set<() => void>();
	const wokenSeqs = new Set<number>(), deliveredSeqs = new Set<number>(), inFlightWakes = new Map<number, { post: BoardPost; sentWhileStreaming: boolean; epoch: number }>(), retriedSeqs = new Set<number>(), heldNotices: HeldNotice[] = [];
	const suppressedSeqs = new Set<number>(), suppressingWorktreeSenders = new Set<string>(), routedToMemberSeqs = new Set<number>(), coordinatorSeenSeqs = new Set<number>();
	const withBoardSync = createSerialQueue(), isGen = (gen: number, dir?: string) => Boolean(s.active && generation === gen && (!dir || s.swarmDir === dir));
	const canNotify = () => s.active && runtime.sessionActive && !runtime.suppressCompletions;
	const isVerifier = (m: SwarmMemberInternal) => m.role === "verifier" || (m.role === "researcher" && m.name === "verifier");
	const liveMembers = () => [...members.values()].filter((m) => m.state !== "retired"), activeVerifiers = () => liveMembers().filter(isVerifier).map((m) => m.name);
	const hasActiveMembers = () => [...members.values()].some((m) => isActiveState(m.state));
	const hasWaitingInbox = () => [...members.values()].some((m) => m.state === "waiting" && m.pendingInbox.size > 0);
	const trackProjectCwd = (cwd: string) => { swarmProjectCwds.add(cwd); runtime.swarmProjects.add(cwd); };
	const closeWatcher = () => { for (const w of watchers.splice(0)) try { w.close(); } catch {} };
	const stopPollTimer = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; } };
	const clearWakeState = () => { wokenSeqs.clear(); deliveredSeqs.clear(); inFlightWakes.clear(); retriedSeqs.clear(); suppressedSeqs.clear(); suppressingWorktreeSenders.clear(); routedToMemberSeqs.clear(); coordinatorSeenSeqs.clear(); heldNotices.length = 0; watcherErrored = false; lastBoardSig = ""; };
	const assertNameFree = (name: string) => { const e = members.get(name); if (e && !isIdleStandingVerifier(e)) throw new Error(e.state === "retired" ? `Member "@${name}" was already retired; retired names cannot be reused.` : `Member "@${name}" already exists (${e.state}).`); };
	const cleanupSessionDir = (dir: string, id?: string) => { try { removeSessionArtifact(dir, id); runtime.sessionDirs.delete(dir); } catch {} };
	const syncSessionTrack = (m: SwarmMemberInternal) => { if (m.trackedSessionPath) { runtime.swarmSessions.delete(m.trackedSessionPath); m.trackedSessionPath = undefined; } if (m.state !== "retired" && m.sessionDir) { m.trackedSessionPath = resolveSessionArtifactPath(m.sessionDir, m.sessionId) ?? m.sessionDir; runtime.swarmSessions.add(m.trackedSessionPath); } };
	const clearTracking = () => { for (const c of swarmProjectCwds) runtime.swarmProjects.delete(c); swarmProjectCwds.clear(); for (const m of members.values()) m.trackedSessionPath = undefined; runtime.swarmSessions.clear(); };
	const notifyListeners = () => { for (const l of [...listeners]) try { l(); } catch {} };
	const requireActive = (): string => { if (!s.active || !s.swarmDir) throw new Error(SWARM_INACTIVE_HINT); return s.swarmDir; };
	const requireMember = (raw: string): SwarmMemberInternal => { const n = normalizeMemberName(raw), m = members.get(n); if (!m) throw new Error(`Unknown swarm member "@${n}".`); return m; };
	const requireModel = (ctx: ExtensionContext, ref: string, models = availableModelsInScope(ctx)) => { const f = findModelByRef(models, ref); if (!f) throw new Error(`Model "${ref}" is unavailable in this session. ${unavailableModelHint(ref, ctx)}`); return f; };
	const verifierUnavailableMsg = (ref: string, reason: string | undefined, ctx: ExtensionContext) => `Swarm verifier model ${ref} is unavailable in this session${reason === "worker" ? " (verifier follows worker)" : ""}. ${unavailableModelHint(ref, ctx)}`;
	const baseFields = (m: SwarmMemberInternal) => ({ name: m.name, role: m.role, state: m.state, cwd: m.cwd, isolation: m.isolation, channels: [...m.channels], brief: m.brief, lastReadSeq: m.lastReadSeq, lastPostSeq: m.lastPostSeq, ...(m.thinking ? { thinking: m.thinking } : {}), ...(m.runId !== undefined ? { runId: m.runId } : {}), ...(m.lastError ? { lastError: m.lastError } : {}) });
	const toMemberRecord = (m: SwarmMemberInternal): SwarmMemberRecord => ({ ...baseFields(m), createdAt: m.createdAt, ...(m.effectiveModel ?? m.modelOverride ? { model: m.effectiveModel ?? m.modelOverride } : {}) });
	const toMemberView = (m: SwarmMemberInternal): SwarmMemberView => {
		const run = m.activeRunId !== undefined ? monitor.findRun(m.activeRunId) : undefined, thread = m.activeRunId !== undefined ? runtime.threads.get(m.activeRunId) : undefined;
		// A launched member whose run still waits for a slot or a write owner is queued, not working (matching the widget).
		const state = m.state === "working" && (thread?.state === "queued" || Boolean(thread?.waitingFor)) ? "queued" : m.state;
		return { ...baseFields(m), state, unread: m.pendingInbox.size, ...(m.modelOverride ?? m.effectiveModel ? { model: m.modelOverride ?? m.effectiveModel } : {}), ...(run?.activity ? { activity: run.activity } : {}), ...(m.deferredWakePosts.length ? { deferredPosts: m.deferredWakePosts.length } : {}), ...(m.isHelper ? { isHelper: true } : {}), ...(m.requestedBy ? { requestedBy: m.requestedBy } : {}) };
	};
	const makeMember = (init: Omit<SwarmMemberInternal, "lastReadSeq" | "lastPostSeq" | "lastMentionedSeq" | "lastWakePostSeq" | "deferredWakePosts" | "pendingInbox" | "deliveredSeqs" | "steeredSeqsInRun" | "seenReadCounts" | "runIds">): SwarmMemberInternal => ({ lastReadSeq: 0, lastPostSeq: 0, lastMentionedSeq: 0, lastWakePostSeq: 0, deferredWakePosts: [], pendingInbox: new Set(), deliveredSeqs: new Set(), steeredSeqsInRun: [], seenReadCounts: new Map(), runIds: [], ...init });
	const persist = createCoalesced(async () => {
		if (!s.active || !s.swarmDir) return;
		const state: SwarmMembersState = { title: s.title, ...(s.goal ? { goal: s.goal } : {}), ...(s.done ? { done: s.done } : {}), channels: { ...s.channels }, members: Object.fromEntries([...members].map(([n, m]) => [n, toMemberRecord(m)])) };
		try { await writeMembersState(s.swarmDir, state); } catch {}
	}, () => Boolean(s.active && s.swarmDir));
	const pollBoardChanges = async (): Promise<void> => {
		if (!s.active || !s.swarmDir || (!hasActiveMembers() && !hasWaitingInbox())) { stopPollTimer(); return; }
		const dir = s.swarmDir; let changed = watcherErrored || hasWaitingInbox();
		try { const st = await stat(join(dir, BOARD_FILE_NAME)), sig = `${st.size}:${st.mtimeMs}`; if (sig !== lastBoardSig) { lastBoardSig = sig; changed = true; } } catch {}
		if (!changed) try { if ((await readdir(join(dir, SPAWN_REQUESTS_DIR))).some((n) => n.endsWith(".json"))) changed = true; } catch {}
		if (changed && s.active && s.swarmDir === dir) await reconcile.run();
	};
	const syncPollTimer = () => {
		if (!s.active || !s.swarmDir || (!hasActiveMembers() && !hasWaitingInbox())) { stopPollTimer(); return; }
		if (!pollTimer) { pollTimer = setInterval(() => { void pollBoardChanges().catch(() => undefined); }, pollIntervalMs); pollTimer.unref?.(); }
	};
	const advanceCoordinatorCursor = () => {
		let next = s.coordinatorLastReadSeq;
		while (next < s.boardHead && (coordinatorSeenSeqs.has(next + 1) || deliveredSeqs.has(next + 1) || routedToMemberSeqs.has(next + 1) || suppressedSeqs.has(next + 1))) next++;
		if (next !== s.coordinatorLastReadSeq) { s.coordinatorLastReadSeq = next; notifyListeners(); }
	};
	const isPostTemporarilyHeld = (post: BoardPost, target: SwarmMemberInternal): boolean => {
		if (target.pendingInbox.has(post.seq)) return false;
		const fromName = normalizeMemberName(post.from), sender = members.get(fromName);
		if (!sender || sender === target) return false;
		if (sender.deferredWakePosts.some((p) => p.seq === post.seq)) return true;
		return sender.isolation === "worktree" && isActiveState(sender.state);
	};
	const isPostSuppressed = (post: BoardPost, target: SwarmMemberInternal): boolean => {
		if (target.pendingInbox.has(post.seq)) return false;
		if (suppressedSeqs.has(post.seq)) return true;
		const fromName = normalizeMemberName(post.from);
		return fromName !== target.name && suppressingWorktreeSenders.has(fromName);
	};
	const isSeqCurrentlyHeld = (seq: number, target: SwarmMemberInternal): boolean => {
		if (suppressedSeqs.has(seq)) return true;
		for (const m of members.values()) if (m !== target && m.deferredWakePosts.some((p) => p.seq === seq)) return true;
		return false;
	};
	const minTempHeldSeqAfter = (afterSeq: number, target: SwarmMemberInternal): number | undefined => {
		let min: number | undefined;
		for (const m of members.values()) if (m !== target) for (const p of m.deferredWakePosts) if (p.seq > afterSeq && (min === undefined || p.seq < min)) min = p.seq;
		return min;
	};
	const syncMemberReads = async (member: SwarmMemberInternal, opts: { clearAfterSync?: boolean; extraHeldSeqs?: ReadonlySet<number> } = {}): Promise<boolean> => {
		const dir = s.swarmDir; if (!s.active || !dir) return false;
		const receipt = await readMemberBoardRead(dir, member.name);
		if (opts.clearAfterSync) await clearMemberBoardRead(dir, member.name);
		if (!receipt) { if (opts.clearAfterSync) member.seenReadCounts.clear(); return false; }
		let changed = false;
		const otherActiveWorktree = [...members.values()].some((m) => m !== member && m.isolation === "worktree" && (isActiveState(m.state) || suppressingWorktreeSenders.has(m.name)));
		for (const seq of receipt.seqs) {
			const count = receipt.counts[String(seq)] ?? 1;
			if (count <= (member.seenReadCounts.get(seq) ?? 0)) continue;
			if (opts.extraHeldSeqs?.has(seq) || isSeqCurrentlyHeld(seq, member)) { member.seenReadCounts.set(seq, count); continue; }
			// Only mark inbox seqs delivered directly (or any non-held seq when no other active worktree could own an unreconciled post at this seq).
			if (member.pendingInbox.delete(seq)) { member.seenReadCounts.set(seq, count); member.deliveredSeqs.add(seq); changed = true; }
			else if (!otherActiveWorktree && seq <= s.processedBoardSeq) { member.seenReadCounts.set(seq, count); member.deliveredSeqs.add(seq); }
		}
		if (!otherActiveWorktree && !opts.extraHeldSeqs?.size) {
			for (const [start, end] of receipt.ranges) {
				if (start > member.lastReadSeq || end <= member.lastReadSeq) continue;
				const cap = minTempHeldSeqAfter(member.lastReadSeq, member), safeEnd = cap !== undefined ? Math.min(end, cap - 1) : end;
				if (safeEnd > member.lastReadSeq) { member.lastReadSeq = safeEnd; changed = true; }
			}
		}
		if (opts.clearAfterSync) member.seenReadCounts.clear();
		return changed;
	};
	const computeSwarmSpend = (): RoleSpendSummary => {
		const entries: Array<{ role: string; model?: string; usage?: SingleResult["usage"] }> = [];
		for (const m of members.values()) {
			const seen = new Set<number>();
			for (const id of [...m.runIds, ...(m.runId !== undefined ? [m.runId] : [])]) {
				if (seen.has(id)) continue; seen.add(id);
				const live = monitor.findRun(id), settled = runtime.settledRuns.get(id) ?? runtime.threads.get(id)?.lastResult;
				const usage = live?.usage ?? settled?.usage, model = live?.model ?? settled?.model ?? m.effectiveModel ?? m.modelOverride;
				if (usage) entries.push({ role: m.role, model, usage });
			}
		}
		return summarizeRoleSpend(entries);
	};
	const getVerificationState = (): SwarmVerificationState => {
		const workers = [...members.values()].filter((m) => m.role === "worker" && (m.runId !== undefined || m.lastPostSeq > 0));
		if (!workers.length) return "none";
		if (liveMembers().some((m) => isVerifier(m) && isActiveState(m.state))) return "verifying";
		const latestW = Math.max(0, ...workers.map((w) => w.lastPostSeq));
		if (s.lastVerifierCritiqueSeq > s.lastVerifierApprovalSeq && s.lastVerifierCritiqueSeq >= latestW) return "changes_requested";
		if (workers.some((w) => isActiveState(w.state) || w.state === "failed")) return "unverified";
		if (s.lastVerifierApprovalSeq > 0 && s.lastVerifierApprovalSeq >= latestW && s.lastVerifierApprovalSeq >= s.lastVerifierCritiqueSeq) return "verified";
		return "unverified";
	};
	const commitState = async () => { syncPollTimer(); await persist.run(); notifyListeners(); };
	const getSnapshot = (): SwarmSnapshot => {
		const spend = computeSwarmSpend();
		return {
			active: s.active, ...(s.swarmDir ? { swarmDir: s.swarmDir } : {}), title: s.title, ...(s.goal ? { goal: s.goal } : {}), done: s.done, head: s.boardHead,
			coordinatorLastReadSeq: s.coordinatorLastReadSeq, unreadByCoordinator: Math.max(0, s.boardHead - s.coordinatorLastReadSeq),
			channels: Object.fromEntries(Object.entries(s.channels).map(([n, r]) => [n, { ...r }])), members: [...members.values()].map(toMemberView), threads: s.threads.map((t) => ({ ...t, members: [...t.members] })),
			verificationState: getVerificationState(), ...(spend.rows.length ? { spend } : {}),
		};
	};
	const emitNotice = (n: HeldNotice) => { if (canNotify()) pi.sendMessage({ customType: n.customType, content: n.content, display: true, details: n.details }, { deliverAs: "steer", triggerTurn: true }); };
	// A notice dropped with an aborted /compact was never shown: unmark its posts so the next stall check can report them again
	// instead of staying blind to them, and release the per-run latch of a dropped member-failure alert for the same reason.
	const discardHeldNotices = () => {
		for (const n of heldNotices) {
			const seqs = (n.details as { seqs?: unknown }).seqs;
			if (Array.isArray(seqs)) for (const seq of seqs) if (typeof seq === "number") { wokenSeqs.delete(seq); inFlightWakes.delete(seq); }
			if (n.customType !== "swarm-stall") continue;
			s.lastStallAlertKey = undefined;
			if (n.details.kind === "failed" && typeof n.details.member === "string") {
				const m = members.get(normalizeMemberName(n.details.member));
				if (m && m.failureAlertedRunId === (m.runId ?? -1)) m.failureAlertedRunId = undefined;
			}
		}
		heldNotices.length = 0;
	};
	const sendCoordinatorNotice = (customType: "swarm-wake" | "swarm-stall", content: string, details: Record<string, unknown>) => { if (!canNotify()) return; const n: HeldNotice = { customType, content, details }; if (runtime.isCompacting) heldNotices.push(n); else emitNotice(n); };
	const flushHeldNotices = () => { if (!canNotify()) return discardHeldNotices(); for (const n of heldNotices.splice(0)) emitNotice(n); };
	const sendStallOnce = (key: string, content: string, details: Record<string, unknown>) => { if (s.lastStallAlertKey === key || !canNotify()) return false; s.lastStallAlertKey = key; sendCoordinatorNotice("swarm-stall", content, details); return true; };

	const notifyMemberFailure = (member: SwarmMemberInternal, settled?: SingleResult) => {
		if (!canNotify() || s.done || member.failureAlertedRunId === (member.runId ?? -1)) return;
		const detail = (settled ? getResultError(settled) : undefined) ?? member.lastError ?? "Member run failed.", retained = settled?.integrationStatus === "retained";
		const paths = retained ? [settled.integrationWorktreePath && `worktree: ${settled.integrationWorktreePath}`, settled.integrationPatchPath && `patch: ${settled.integrationPatchPath}`].filter(Boolean) : [];
		const content = [`Swarm member @${member.name} failed: ${detail} — inspect with swarm({ action: "status", name: "${member.name}" }), switch models with swarm({ action: "model", name: "${member.name}", model: "...", resume: true }), or post @${member.name} to retry.`, ...(retained ? [`Worktree integration failed — outbound handoffs from @${member.name} were held back so reviewers never inspect unapplied edits.${paths.length ? ` Recovery artifacts: ${paths.join(" · ")}` : ""}`] : [])].join("\n");
		if (sendStallOnce(`failed:${s.boardHead}:${member.name}:${member.runId ?? 0}`, content, { kind: "failed", head: s.boardHead, member: member.name, ...(retained ? { integrationRetained: true } : {}) })) member.failureAlertedRunId = member.runId ?? -1;
	};
	const checkStallOrIdle = async (settledMember?: SwarmMemberInternal, settledResult?: SingleResult): Promise<void> => {
		if (!canNotify() || s.done) return;
		const all = [...members.values()], failedMember = settledMember && (settledMember.state === "failed" || (settledResult && isFailedResult(settledResult))) ? settledMember : all.find((m) => m.state === "failed" && m.failureAlertedRunId !== (m.runId ?? -1));
		if (failedMember) return notifyMemberFailure(failedMember, settledMember === failedMember ? settledResult : undefined);
		if (hasActiveMembers()) return;
		if (s.boardHead > s.coordinatorLastReadSeq && s.swarmDir) {
			const checkGen = generation, dir = s.swarmDir; let unread: BoardPost[] = [];
			try { unread = (await readAllBoardPostsSince(dir, s.coordinatorLastReadSeq)).posts.filter((p) => p.from !== "coordinator" && !wokenSeqs.has(p.seq) && !routedToMemberSeqs.has(p.seq) && !suppressedSeqs.has(p.seq)); } catch {}
			if (!isGen(checkGen, dir) || s.done || hasActiveMembers()) return;
			if (unread.length) {
				const first = unread[0]!.seq, last = unread.at(-1)!.seq, key = `unread:${last}:${unread.length}`;
				if (s.lastStallAlertKey !== key) sendStallOnce(key, [`[stall] All swarm members are idle; unread board posts #${first}..#${last} await coordinator review.`, ...unread.slice(-3).map((p) => formatTaskSummary(formatBoardPost(p), 180, false))].join("\n"), { kind: "unread", head: s.boardHead, firstUnread: first });
				return;
			}
		}
		const silent = (settledMember ? [settledMember, ...all.filter((m) => m !== settledMember)] : all).find((m) => m.state === "waiting" && !m.silentCheckSuppressed && m.runId !== undefined && (m.lastPostSeq <= m.lastWakePostSeq || m.lastMentionedSeq > m.lastPostSeq));
		if (silent) sendStallOnce(`silent:${s.boardHead}:${silent.name}:${silent.runId ?? 0}:${silent.lastMentionedSeq}`, `[stall] @${silent.name} finished without posting to the board (last post: ${silent.lastPostSeq > 0 ? `#${silent.lastPostSeq}` : "none"}); inspect with swarm({ action: "status", name: "${silent.name}" }) or re-prompt via swarm_post.`, { kind: "silent", head: s.boardHead, member: silent.name });
	};
	const failMember = async (member: SwarmMemberInternal, error: string, result?: SingleResult): Promise<{ started: false; error: string }> => { Object.assign(member, { state: "failed", lastError: error, activeRunId: undefined }); await commitState(); await checkStallOrIdle(member, result); return { started: false, error }; };

	const wakeMember = async (member: SwarmMemberInternal, opts: { initialPost?: BoardPost; forkedFrom?: string; ctx?: ExtensionContext; allowFromQueued?: boolean; signal?: AbortSignal } = {}): Promise<{ started: boolean; error?: string }> => {
		if (!s.active || !s.swarmDir || !runtime.sessionActive || member.state === "retired") return { started: false, error: `Member @${member.name} is not active.` };
		if (opts.signal?.aborted) return { started: false, error: "Cancelled before launch." };
		if (member.state === "working" || (member.state === "queued" && !opts.allowFromQueued)) return { started: false };
		const effectiveCtx = opts.ctx ?? lastCtx; if (!effectiveCtx) return { started: false, error: "Swarm dispatch context is unavailable." };
		lastCtx = effectiveCtx;
		const wakeGen = generation, wakeDir = s.swarmDir, stale = () => !isGen(wakeGen, wakeDir) || member.state === "retired", staleResult = () => ({ started: false, error: `Swarm ended before @${member.name} could start.` });
		const abortCancel = async (): Promise<{ started: false; error: string }> => { Object.assign(member, { state: "failed", lastError: "Cancelled before launch.", activeRunId: undefined }); await commitState(); return { started: false, error: "Cancelled before launch." }; };
		Object.assign(member, { state: "working", lastError: undefined, lastWakePostSeq: member.lastPostSeq, silentCheckSuppressed: false, deferredWakePosts: [], steeredSeqsInRun: [] }); s.lastStallAlertKey = undefined;
		member.seenReadCounts.clear();
		await clearMemberBoardRead(wakeDir, member.name);
		if (stale()) return staleResult();
		if (opts.signal?.aborted) return abortCancel();
		let page: ReadBoardResult | undefined, nextLastReadSeq = opts.initialPost ? Math.max(member.lastReadSeq, opts.initialPost.seq) : member.lastReadSeq;
		const deliveredSeqsForRun: number[] = opts.initialPost ? [opts.initialPost.seq] : [];
		const inboxSeqs = new Set(member.pendingInbox), prunedMissingInbox: number[] = [];
		if (opts.initialPost) inboxSeqs.delete(opts.initialPost.seq);
		const tempHeldSeqs: number[] = [], maxBytesOpt = readMaxBytes ? { maxBytes: readMaxBytes } : {};
		// `skipDelivered` hides already-delivered non-inbox posts; the inbox-only fallback keeps them so the woken member sees what woke it.
		const makeExclude = (held: number[], skipDelivered: boolean) => (p: BoardPost) => {
			if (normalizeMemberName(p.from) === member.name) return true;
			if (skipDelivered && !inboxSeqs.has(p.seq) && member.deliveredSeqs.has(p.seq)) return true;
			if (isPostSuppressed(p, member)) return true;
			if (isPostTemporarilyHeld(p, member)) { held.push(p.seq); return true; }
			return false;
		};
		const excludeForWake = makeExclude(tempHeldSeqs, true);
		const pruneMissingInbox = (read: ReadBoardResult, delivered: ReadonlySet<number>) => {
			if (read.truncated) return;
			const heldSet = new Set(tempHeldSeqs);
			for (const seq of inboxSeqs) if (seq <= read.head && !delivered.has(seq) && !heldSet.has(seq)) prunedMissingInbox.push(seq);
		};
		try {
			if (!opts.initialPost) {
				page = await readBoard(wakeDir, { since: member.lastReadSeq, includeSeqs: inboxSeqs, exclude: excludeForWake, memberName: member.name, memberChannels: member.channels, ...maxBytesOpt });
				// If sibling chatter filled maxBytes before any pending inbox post could fit, prioritize inbox posts so the woken member always sees what woke it.
				let inboxOnlyFallback = false;
				if (inboxSeqs.size > 0 && !page.posts.some((p) => inboxSeqs.has(p.seq))) {
					const focusedHeld: number[] = [];
					const focused = await readBoard(wakeDir, { seqs: [...inboxSeqs].sort((a, b) => a - b), exclude: makeExclude(focusedHeld, false), ...maxBytesOpt });
					if (focused.posts.length) { page = focused; inboxOnlyFallback = true; tempHeldSeqs.splice(0, tempHeldSeqs.length, ...focusedHeld); }
				}
				deliveredSeqsForRun.push(...page.posts.map((p) => p.seq));
				const deliveredSet = new Set(deliveredSeqsForRun);
				if (inboxOnlyFallback) {
					while (deliveredSet.has(nextLastReadSeq + 1)) nextLastReadSeq++;
				} else {
					const minTempHeld = tempHeldSeqs.length ? Math.min(...tempHeldSeqs) : undefined;
					const candidate = page.truncated ? Math.max(member.lastReadSeq, page.lastReturnedSeq) : Math.max(member.lastReadSeq, page.lastReturnedSeq, page.head);
					nextLastReadSeq = minTempHeld !== undefined ? Math.max(member.lastReadSeq, Math.min(candidate, minTempHeld - 1)) : candidate;
				}
				pruneMissingInbox(page, deliveredSet);
			} else if (inboxSeqs.size > 0) {
				page = await readBoard(wakeDir, { seqs: [...inboxSeqs].sort((a, b) => a - b), exclude: excludeForWake, ...maxBytesOpt });
				deliveredSeqsForRun.push(...page.posts.map((p) => p.seq));
				const deliveredSet = new Set(deliveredSeqsForRun);
				while (deliveredSet.has(nextLastReadSeq + 1)) nextLastReadSeq++;
				pruneMissingInbox(page, deliveredSet);
			}
		} catch (e) { return stale() ? staleResult() : failMember(member, errorMessage(e)); }
		if (stale()) return staleResult();
		if (opts.signal?.aborted) return abortCancel();
		await commitState();
		let config: SubagentsConfig;
		try { config = await loadConfig(runtime.configPath); } catch (e) { return stale() ? staleResult() : failMember(member, errorMessage(e)); }
		if (stale()) return staleResult();
		if (opts.signal?.aborted) return abortCancel();
		dispatchCore.setEnvironment({ ctx: effectiveCtx, config, agents: loadBuiltinAgents() });

		let modelOverride = member.modelOverride, thinkingOverride = member.thinking, allowMainModelOverride = false;
		if (member.role === "verifier") {
			const models = availableModelsInScope(effectiveCtx);
			if (!modelOverride) {
				const v = resolveVerifierModel(config, effectiveCtx, models);
				if (v.unavailableSelectedRef) return failMember(member, verifierUnavailableMsg(v.unavailableSelectedRef, v.unavailableReason, effectiveCtx));
				modelOverride = v.ref; thinkingOverride = thinkingOverride ? (v.model ? (clampThinkingLevel(v.model, thinkingOverride) as ThinkingLevel) : thinkingOverride) : v.thinkingLevel;
				allowMainModelOverride = v.modelSource === "main" || (v.modelSource === "worker" && !config.worker.model);
			} else { const f = findModelByRef(models, modelOverride), pref = thinkingOverride ?? config.verifier?.thinking ?? strongestThinkingLevel(f); thinkingOverride = f ? (clampThinkingLevel(f, pref) as ThinkingLevel) : pref; }
		}
		const resumeFile = member.sessionDir && member.sessionId ? findSessionFile(member.sessionDir, member.sessionId) : undefined, verifierName = activeVerifiers()[0], allowHelpers = member.role === "worker" && !member.isHelper;
		let settledEarly = false;
		const launchOptions: StartBackgroundOptions = {
			deliveryRoute: "background", automaticIsolation: member.role === "worker" && !member.explicitIsolation,
			...(resumeFile && member.sessionId && member.sessionDir ? { resumeSession: { sessionId: member.sessionId, sessionDir: member.sessionDir } } : {}),
			stdinText: buildWakeupPrompt({ member, initialPost: opts.initialPost, page, forkedFrom: opts.forkedFrom, resuming: Boolean(resumeFile && !opts.forkedFrom), verifierName }),
			systemPromptSuffix: buildSwarmWorkerPrompt({ memberName: member.name, role: member.role, channels: member.channels, primaryChannel: primaryChannelFor(member.channels, s.channels), title: s.title, verifierName, allowHelpers, requestedBy: member.requestedBy }),
			extraExtensions: [SWARM_MEMBER_EXTENSION_PATH], extraToolNames: allowHelpers ? [...SWARM_CHILD_TOOL_NAMES, SWARM_HELPER_TOOL_NAME] : [...SWARM_CHILD_TOOL_NAMES],
			env: { PI_SWARM_DIR: wakeDir, PI_SWARM_MEMBER: member.name, PI_SWARM_CHANNELS: member.channels.join(","), ...(allowHelpers ? { PI_SWARM_ALLOW_HELPERS: "1" } : {}) },
			...(modelOverride ? { modelOverride } : {}), ...(thinkingOverride ? { thinkingOverride } : {}), ...(allowMainModelOverride ? { allowMainModelOverride: true } : {}), skipDuplicateCheck: true, suppressParentDelivery: true, unslotted: true, label: `@${member.name}`,
			onSettled: (settled) => { settledEarly = true; void handleMemberSettled(member, settled, wakeGen).catch(() => undefined); },
		};
		let result: SingleResult;
		try { result = await dispatchCore.startBackground(member.role === "worker" ? "worker" : "researcher", member.brief, member.cwd, member.role === "worker" ? member.isolation : "shared", launchOptions); }
		catch (e) { return stale() ? staleResult() : failMember(member, errorMessage(e)); }
		if (stale()) { if (result.runId !== undefined) { if (runtime.sessionActive) await stopThreads(runtime, [result.runId], `Swarm ended before @${member.name} launch finished.`).catch(() => undefined); monitor.removeRun(result.runId); } return staleResult(); }
		if (result.runId === undefined) return failMember(member, getResultError(result) ?? result.errorMessage ?? `Failed to start @${member.name}.`, result);
		for (const seq of deliveredSeqsForRun) { member.pendingInbox.delete(seq); member.deliveredSeqs.add(seq); }
		for (const seq of prunedMissingInbox) member.pendingInbox.delete(seq);
		member.lastReadSeq = Math.max(member.lastReadSeq, nextLastReadSeq);
		swarmRunIds.add(result.runId);
		if (!member.runIds.includes(result.runId)) member.runIds.push(result.runId);
		if (member.role === "worker") s.lastVerifierApprovalSeq = 0;
		const alreadySettled = settledEarly || runtime.settledRuns.has(result.runId);
		Object.assign(member, { runId: result.runId, ...(!alreadySettled ? { activeRunId: result.runId, ...(result.model ? { effectiveModel: result.model } : {}), ...(result.isolation ? { isolation: result.isolation } : {}) } : {}) });
		await commitState();
		const thread = runtime.threads.get(result.runId), launchedRunId = result.runId;
		if (thread && !alreadySettled) void (async () => {
			let cur = thread.generationCompletion;
			while (true) { await cur.catch(() => undefined); if (thread.generationCompletion === cur) break; cur = thread.generationCompletion; }
			if (!isGen(wakeGen, wakeDir) || member.state === "retired" || member.activeRunId !== launchedRunId) return;
			const holdWorktree = member.isolation === "worktree" && thread.lastResult?.integrationStatus !== "integrated";
			if (holdWorktree) { suppressingWorktreeSenders.add(member.name); for (const p of member.deferredWakePosts) suppressedSeqs.add(p.seq); }
			for (const seq of member.steeredSeqsInRun.splice(0)) if (seq > member.lastReadSeq) { member.deliveredSeqs.delete(seq); member.pendingInbox.add(seq); }
			member.seenReadCounts.clear();
			Object.assign(member, { activeRunId: undefined, deferredWakePosts: [], silentCheckSuppressed: true, state: "waiting", lastError: thread.lastResult?.errorMessage ?? "Run stopped externally." });
			if (thread.retired && !thread.sessionDir) { member.sessionDir = member.sessionId = undefined; syncSessionTrack(member); }
			syncPollTimer(); void persist.run(); notifyListeners();
			if (holdWorktree) void withBoardSync(async () => { try { if (isGen(wakeGen, wakeDir)) await reconcileBoardInternal({ suppressWakeFrom: member.name }); } finally { suppressingWorktreeSenders.delete(member.name); } }).catch(() => { suppressingWorktreeSenders.delete(member.name); });
		})();
		return { started: true };
	};
	const wakeWaitingInboxMembers = async (deferWakeMembers?: ReadonlySet<string>): Promise<void> => {
		if (!s.active || !s.swarmDir) return;
		const tasks: Array<Promise<unknown>> = [];
		for (const m of members.values()) if (m.state === "waiting" && m.pendingInbox.size > 0 && !deferWakeMembers?.has(m.name)) tasks.push(wakeMember(m));
		if (tasks.length) await Promise.all(tasks);
	};
	const handleMemberSettled = async (member: SwarmMemberInternal, settledResult: SingleResult, settleGen: number): Promise<void> => {
		if (!isGen(settleGen) || isRetired(member) || members.get(member.name) !== member) return;
		const failed = isFailedResult(settledResult);
		// Claim settlement synchronously so thread.generationCompletion.finally cannot overwrite it.
		member.activeRunId = undefined;
		if (settledResult.sessionId && settledResult.sessionDir) { Object.assign(member, { sessionId: settledResult.sessionId, sessionDir: settledResult.sessionDir }); syncSessionTrack(member); }
		Object.assign(member, { ...(settledResult.model ? { effectiveModel: settledResult.model } : {}), ...(settledResult.isolation ? { isolation: settledResult.isolation } : {}) });
		await withBoardSync(async () => {
			const dir = s.swarmDir; if (!isGen(settleGen, dir) || isRetired(member) || members.get(member.name) !== member) return;
			const deferred = member.deferredWakePosts.splice(0), deferSelf = new Set([member.name]);
			const holdFailedWorktree = failed && member.isolation === "worktree";
			if (holdFailedWorktree) { suppressingWorktreeSenders.add(member.name); for (const p of deferred) suppressedSeqs.add(p.seq); }
			Object.assign(member, { state: failed ? "failed" : "waiting", lastError: failed ? getResultError(settledResult) : undefined });
			try {
				// Only a failed worktree member's posts stay held (its edits never landed); shared/read-only posts route as usual.
				await reconcileBoardInternal(failed ? { ...(holdFailedWorktree ? { suppressWakeFrom: member.name } : {}), deferWakeMembers: deferSelf } : { prependPosts: deferred, flushSender: member.name, deferWakeMembers: deferSelf });
			} finally { if (holdFailedWorktree) suppressingWorktreeSenders.delete(member.name); }
			if (!isGen(settleGen, dir) || isRetired(member)) return;
			await syncMemberReads(member, { clearAfterSync: true });
			if (!isGen(settleGen, dir) || isRetired(member)) return;
			const steeredSeqs = member.steeredSeqsInRun.splice(0);
			if (failed) for (const seq of steeredSeqs) if (seq > member.lastReadSeq) { member.deliveredSeqs.delete(seq); member.pendingInbox.add(seq); }
			if (!failed && !s.done && isGen(settleGen, dir) && member.lastPostSeq <= member.lastWakePostSeq) {
				const answer = getFinalOutput(settledResult.messages).trim();
				if (answer) {
					const clipped = answer.length > 1_800 ? `${answer.slice(0, 1_800).trimEnd()}\n…(truncated)` : answer;
					const autoPost = await appendBoardPost(dir!, { from: member.name, text: `${handoffTarget(member, activeVerifiers()[0])} [done] (auto-posted)\n${clipped}`, channel: primaryChannelFor(member.channels, s.channels) });
					if (!isGen(settleGen, dir)) return;
					await reconcileGapBefore(dir!, autoPost.seq, deferSelf); member.lastPostSeq = Math.max(member.lastPostSeq, autoPost.seq); await routePosts([autoPost], undefined, { flushSender: member.name, deferWakeMembers: deferSelf });
				}
			}
			await commitState();
		});
		if (!isGen(settleGen) || isRetired(member)) return;
		await spawnRequests.run();
		if (!isGen(settleGen) || isRetired(member)) return;
		if (!failed && member.state === "waiting" && member.pendingInbox.size > 0) { await wakeMember(member); return; }
		if (member.state !== "working") await checkStallOrIdle(member, settledResult);
	};
	const routePosts = async (posts: readonly BoardPost[], ctxOverride?: ExtensionContext, opts: { flushSender?: string; suppressWakeFrom?: string; deferWakeMembers?: ReadonlySet<string>; signal?: AbortSignal } = {}): Promise<{ wokeMembers: string[]; queuedMembers: string[]; steeredMembers: string[] }> => {
		const memberTriggers = new Set<string>(), postsByMember = new Map<string, BoardPost[]>(), coordinatorTriggers: BoardPost[] = [], coordinatorNotes: string[] = []; let stateChanged = false;
		for (const post of posts) {
			if (post.seq > s.boardHead) s.boardHead = post.seq;
			const fromName = normalizeMemberName(post.from), sender = members.get(fromName);
			if (fromName === "coordinator") coordinatorSeenSeqs.add(post.seq);
			if (sender && post.seq > sender.lastPostSeq) { sender.lastPostSeq = post.seq; stateChanged = true; }
			let verifierApproved = false;
			if (sender && isVerifier(sender)) {
				const tagsWorker = [...members.values()].some((m) => m.role === "worker" && post.mentions.some((ref) => matchesMemberTarget(ref, m.name)));
				const rejected = VERIFIER_REJECT_RE.test(post.text), approved = VERIFIER_APPROVAL_RE.test(post.text);
				// Tagging a worker counts as a critique unless the post is an explicit approval (e.g. "[done] verified @worker-1's fix").
				if (rejected || (tagsWorker && !approved)) s.lastVerifierCritiqueSeq = Math.max(s.lastVerifierCritiqueSeq, post.seq);
				else if (approved) { s.lastVerifierApprovalSeq = Math.max(s.lastVerifierApprovalSeq, post.seq); verifierApproved = true; }
			}
			if ((opts.suppressWakeFrom && fromName === normalizeMemberName(opts.suppressWakeFrom)) || suppressingWorktreeSenders.has(fromName)) { if (sender?.isolation === "worktree" || suppressingWorktreeSenders.has(fromName)) suppressedSeqs.add(post.seq); continue; }
			if (sender && sender.name !== opts.flushSender && sender.isolation === "worktree" && isActiveState(sender.state)) {
				const immediateCoord = (post.all || post.mentions.includes("coordinator")) && (/\[blocked\]/iu.test(post.text) || !/\[done\]/iu.test(post.text));
				if (immediateCoord) coordinatorTriggers.push(post);
				if ((!immediateCoord || post.all || post.channelMentions.length > 0 || post.mentions.some((m) => m !== "coordinator")) && !sender.deferredWakePosts.some((e) => e.seq === post.seq)) sender.deferredWakePosts.push(post);
				continue;
			}
			const targetsCoordinator = fromName !== "coordinator" && (post.all || post.mentions.includes("coordinator") || post.channelMentions.length > 0);
			for (const member of members.values()) if (member.state !== "retired" && member.name !== fromName && !(verifierApproved && member.role === "worker") && (post.all || post.channelMentions.some((ch) => member.channels.includes(ch)) || post.mentions.some((m) => matchesMemberTarget(m, member.name)))) {
				member.lastMentionedSeq = Math.max(member.lastMentionedSeq, post.seq);
				if (!targetsCoordinator) routedToMemberSeqs.add(post.seq);
				if (!member.deliveredSeqs.has(post.seq)) { member.pendingInbox.add(post.seq); memberTriggers.add(member.name); const list = postsByMember.get(member.name); if (list) list.push(post); else postsByMember.set(member.name, [post]); }
			}
			if (targetsCoordinator) {
				coordinatorTriggers.push(post);
				const verifiers = activeVerifiers();
				if (sender?.role === "worker" && verifiers.length > 0 && /\[done\]/iu.test(post.text) && !/\[blocked\]/iu.test(post.text) && !post.mentions.some((m) => verifiers.some((v) => matchesMemberTarget(m, v)))) {
					coordinatorNotes.push(`Note: @${sender.name} tagged @coordinator directly on #${post.seq} without tagging @${verifiers[0]}. Tag @${verifiers[0]} via swarm_post to review inside the Swarm (or verify directly and pass force: true to end).`);
				} else if (sender && isVerifier(sender) && /\[done\]/iu.test(post.text)) coordinatorNotes.push(`Note: verifier @${sender.name} posted [done] on #${post.seq}. When all work is verified, call swarm({ action: "end", summary: "<summary>" }) before your final answer.`);
			}
		}
		if (stateChanged) await persist.run();
		const wokeMembers: string[] = [], queuedMembers: string[] = [], steeredMembers: string[] = [], wakeTasks: Array<Promise<unknown>> = [];
		for (const name of memberTriggers) {
			if (opts.signal?.aborted) break;
			const m = members.get(name); if (!m || m.state === "retired") continue;
			if (opts.deferWakeMembers?.has(m.name)) queuedMembers.push(m.name);
			else if (isActiveState(m.state)) {
				const targeted = postsByMember.get(m.name) ?? [], thread = m.activeRunId !== undefined ? runtime.threads.get(m.activeRunId) : undefined;
				if (targeted.length && thread && (thread.state === "running" || thread.state === "queued") && !thread.lifecycleOperation) {
					const steerMsg = `New swarm board update for @${m.name} (apply immediately if it changes your instructions):\n${targeted.map(formatBoardPost).join("\n")}`;
					wakeTasks.push((async () => {
						try {
							const receipt = await thread.control.steer(steerMsg);
							if (receipt.disposition === "queued" || receipt.disposition === "buffered") {
								for (const p of targeted) { m.pendingInbox.delete(p.seq); m.deliveredSeqs.add(p.seq); m.steeredSeqsInRun.push(p.seq); }
								m.lastWakePostSeq = Math.max(m.lastWakePostSeq, m.lastPostSeq);
								steeredMembers.push(m.name);
								return;
							}
						} catch { /* fall back to queued next-turn wake */ }
						queuedMembers.push(m.name);
					})());
				} else queuedMembers.push(m.name);
			} else { wokeMembers.push(m.name); wakeTasks.push(wakeMember(m, { ctx: ctxOverride, signal: opts.signal })); }
		}
		if (wakeTasks.length) await Promise.all(wakeTasks);
		if (canNotify()) {
			const fresh = coordinatorTriggers.filter((p) => !wokenSeqs.has(p.seq));
			if (fresh.length) { for (const p of fresh) { wokenSeqs.add(p.seq); inFlightWakes.set(p.seq, { post: p, sentWhileStreaming: agentRunActive, epoch: agentRunEpoch }); } sendCoordinatorNotice("swarm-wake", formatCoordinatorWake(fresh, s.boardHead, [...new Set(coordinatorNotes)]), { seqs: fresh.map((p) => p.seq), head: s.boardHead }); }
		}
		if (posts.length || memberTriggers.size) { syncPollTimer(); notifyListeners(); }
		return { wokeMembers, queuedMembers, steeredMembers };
	};
	const spawnRequests = createCoalesced(async () => {
		if (!s.active || !s.swarmDir || !lastCtx) return;
		const reqDir = s.swarmDir, reqGen = generation;
		for (const { filePath, request } of await readSpawnRequests(reqDir)) {
			if (!isGen(reqGen, reqDir)) return;
			const req = members.get(normalizeMemberName(request.from));
			if (!req || req.state === "retired" || req.isHelper || req.role !== "worker") { await rm(filePath, { force: true }).catch(() => undefined); continue; }
			if (req.isolation === "worktree" && isActiveState(req.state)) continue;
			await rm(filePath, { force: true }).catch(() => undefined);
			try { await addMember({ name: request.name, role: request.role, brief: request.brief, cwd: req.cwd, ...(request.role === "worker" && request.isolation ? { isolation: request.isolation } : {}), channels: req.channels.filter((ch) => ch !== DEFAULT_CHANNEL && !s.channels[ch]?.archived), isHelper: true, requestedBy: req.name }, lastCtx); }
			catch (e) { if (isGen(reqGen, reqDir)) await postAsCoordinator(`@${req.name} [blocked] Could not spawn helper @${normalizeMemberName(request.name)}: ${errorMessage(e)}`, primaryChannelFor(req.channels, s.channels), lastCtx).catch(() => undefined); }
		}
	}, () => Boolean(s.active && s.swarmDir));
	const reconcileBoardInternal = async (opts: { suppressWakeFrom?: string; prependPosts?: readonly BoardPost[]; flushSender?: string; deferWakeMembers?: ReadonlySet<string> } = {}) => {
		const dir = s.swarmDir, gen = generation; if (!dir || !isGen(gen, dir)) return;
		const extraHeldSeqs = opts.prependPosts?.length ? new Set(opts.prependPosts.map((p) => p.seq)) : undefined;
		let readsChanged = false;
		for (const m of members.values()) if (m.state !== "retired" && !opts.deferWakeMembers?.has(m.name) && await syncMemberReads(m, { extraHeldSeqs })) readsChanged = true;
		if (!isGen(gen, dir)) return;
		const { posts: freshPosts, head } = await readAllBoardPostsSince(dir, s.processedBoardSeq);
		if (!isGen(gen, dir)) return;
		if (head > s.boardHead) s.boardHead = head;
		if (freshPosts.length) s.processedBoardSeq = freshPosts.at(-1)!.seq;
		const combined = opts.prependPosts?.length ? [...opts.prependPosts, ...freshPosts] : freshPosts;
		if (combined.length) await routePosts(combined, undefined, opts);
		await wakeWaitingInboxMembers(opts.deferWakeMembers);
		if (readsChanged && !combined.length) { await persist.run(); notifyListeners(); }
	};
	const reconcileGapBefore = async (dir: string, seq: number, deferWakeMembers?: ReadonlySet<string>) => {
		if (seq > s.processedBoardSeq + 1) { const gap = (await readAllBoardPostsSince(dir, s.processedBoardSeq)).posts.filter((p) => p.seq < seq); if (gap.length) { s.processedBoardSeq = gap.at(-1)!.seq; await routePosts(gap, undefined, deferWakeMembers ? { deferWakeMembers } : undefined); } }
		s.boardHead = Math.max(s.boardHead, seq); s.processedBoardSeq = Math.max(s.processedBoardSeq, seq);
	};
	const reconcile = createCoalesced(async () => { await withBoardSync(() => reconcileBoardInternal()); await spawnRequests.run(); }, () => Boolean(s.active && s.swarmDir));
	const scheduleReconcile = () => { if (!s.active) return; if (reconcileTimer) clearTimeout(reconcileTimer); reconcileTimer = setTimeout(() => { reconcileTimer = undefined; void reconcile.run().catch(() => undefined); }, WATCH_DEBOUNCE_MS); reconcileTimer.unref?.(); };
	const applyTitlePlan = (i: SwarmTitlePlanInput) => { if (i.title?.trim()) { s.title = i.title.trim(); s.autoTitle = false; } if (i.goal !== undefined) s.goal = i.goal.trim() || undefined; if (i.threads !== undefined) s.threads = i.threads.map(normalizePlanThread); if (s.autoTitle) s.title = deriveTitle(s.goal, s.threads); };

	const end = async (reason = "Swarm ended.", opts?: { discardActive?: boolean }): Promise<SwarmEndSummary> => {
		const empty = (): SwarmEndSummary => ({ stoppedMembers: [], retainedIntegration: [], pendingIntegration: [], recoveryPaths: [] });
		if (endingPromise) return endingPromise;
		if (!s.active && !startInFlight) return empty();
		const pendingStart = startInFlight;
		const run = (async (): Promise<SwarmEndSummary> => {
			if (pendingStart) await pendingStart.catch(() => undefined);
			if (!s.active) return empty();
			generation++; s.active = false;
			const { swarmDir: dirToRemove, occupancyLock: lockToRelease, title: endedTitle, boardHead: endedHead } = s, spendSummary = computeSwarmSpend().compact || undefined, activeRunIds: number[] = [], stoppedMembers: string[] = [], idleSessions: Array<{ sessionDir: string; sessionId?: string }> = [], allRunIds = [...swarmRunIds];
			for (const m of members.values()) { const t = m.activeRunId !== undefined ? runtime.threads.get(m.activeRunId) : undefined; if (t && !t.retired) { activeRunIds.push(m.activeRunId!); stoppedMembers.push(`@${m.name}`); } else if (m.sessionDir) idleSessions.push({ sessionDir: m.sessionDir, sessionId: m.sessionId }); }
			if (reconcileTimer) { clearTimeout(reconcileTimer); reconcileTimer = undefined; }
			stopPollTimer(); closeWatcher(); for (const id of allRunIds) monitor.removeRun(id);
			swarmRunIds.clear(); clearTracking(); clearWakeState(); notifyListeners();
			await Promise.allSettled([persist.inFlight(), reconcile.inFlight(), spawnRequests.inFlight()].filter((p): p is Promise<void> => p !== undefined));
			s = freshState(); members.clear();
			let stopped: Awaited<ReturnType<typeof stopThreads>> | undefined;
			if (opts?.discardActive) {
				// On session shutdown, stop unfinished Swarm children and discard active worktrees without integrating partial edits.
				const activeThreads = activeRunIds.map((id) => runtime.threads.get(id)).filter((t): t is NonNullable<typeof t> => Boolean(t && !t.retired && t.lifecycleOperation !== "settle"));
				for (const t of activeThreads) { t.lifecycleVersion++; t.lifecycleOperation = "stop"; t.retired = true; t.state = "stopped"; runtime.releaseRunDelivery(t.id); runtime.backgroundQueue.cancel(t.queueController); }
				await Promise.all(activeThreads.map(async (t) => { await t.control.stop(reason).catch(() => undefined); await t.generationCompletion.catch(() => undefined); if (t.worktree && t.worktree.state === "active") await t.worktree.discard().catch(() => undefined); runtime.retireThreadSession(t); runtime.releaseRunLock(t.id); }));
			} else if (activeRunIds.length && runtime.sessionActive) stopped = await stopThreads(runtime, activeRunIds, reason).catch(() => undefined);
			const recoveryPaths = stopped?.recoveryPaths ?? [];
			for (const id of allRunIds) monitor.removeRun(id);
			for (const sess of idleSessions) cleanupSessionDir(sess.sessionDir, sess.sessionId);
			// Retire every settled member thread so ended Swarm runs (whose sessions are gone) never resurface as addressable plain runs; stopping or integrating threads retire themselves when done.
			for (const id of allRunIds) { const t = runtime.threads.get(id); if (t && !t.retired && !isActiveThread(t)) runtime.retireThreadSession(t); }
			lockToRelease?.release();
			if (dirToRemove) try { const root = getSubagentsRoot(runtime.configPath); if (isPathInside(root, dirToRemove) && probeTrustedStorageRoot(root)) await rm(dirToRemove, { recursive: true, force: true }).catch(() => undefined); } catch {}
			notifyListeners();
			runtime.emitEvent("pi-subagents:swarm_ended", { title: endedTitle, reason, head: endedHead, stoppedMembers });
			return { stoppedMembers, retainedIntegration: stopped?.retainedIntegration ?? [], pendingIntegration: stopped?.pendingIntegration ?? [], recoveryPaths, ...(spendSummary ? { spendSummary } : {}) };
		})();
		endingPromise = run; try { return await run; } finally { if (endingPromise === run) endingPromise = undefined; }
	};
	runtime.shutdownHooks.push(async () => { await end("Parent session shut down.", { discardActive: true }); });
	pi.on("session_compact", () => { flushHeldNotices(); });
	pi.on("session_compact_failed", (e) => { if (e?.aborted) discardHeldNotices(); else flushHeldNotices(); });
	pi.on("agent_start", () => { agentRunActive = true; agentRunEpoch++; }); pi.on("agent_end", () => { agentRunActive = false; });
	pi.on("message_end", (e) => { const msg = e.message as { role?: string; customType?: string; details?: { seqs?: unknown } } | undefined; if (msg?.role === "custom" && msg.customType === "swarm-wake" && Array.isArray(msg.details?.seqs)) { for (const seq of msg.details.seqs) if (typeof seq === "number") { deliveredSeqs.add(seq); inFlightWakes.delete(seq); } advanceCoordinatorCursor(); } });
	pi.on("agent_settled", (e) => {
		agentRunActive = false;
		if (e.aborted || !canNotify() || runtime.isCompacting) return;
		const unconfirmed = [...inFlightWakes.values()].filter((w) => w.sentWhileStreaming && w.epoch === agentRunEpoch && !deliveredSeqs.has(w.post.seq) && !retriedSeqs.has(w.post.seq)).map((w) => w.post).sort((a, b) => a.seq - b.seq);
		if (!unconfirmed.length) return;
		for (const p of unconfirmed) retriedSeqs.add(p.seq);
		sendCoordinatorNotice("swarm-wake", formatCoordinatorWake(unconfirmed, s.boardHead), { seqs: unconfirmed.map((p) => p.seq), head: s.boardHead, retry: true });
	});

	const start = async (ctx: ExtensionContext, opts: SwarmTitlePlanInput = {}, signal?: AbortSignal): Promise<SwarmSnapshot> => {
		if (signal?.aborted) throw new Error("Swarm start cancelled.");
		lastCtx = ctx;
		const hasPlanUpdate = opts.title !== undefined || opts.goal !== undefined || opts.threads !== undefined;
		if (s.active && s.swarmDir) return hasPlanUpdate ? setTitleAndPlan(opts) : getSnapshot();
		if (startInFlight) return startInFlight;
		const run = (async (): Promise<SwarmSnapshot> => {
			if (endingPromise) await endingPromise;
			if (signal?.aborted) throw new Error("Swarm start cancelled.");
			if (s.active && s.swarmDir) return getSnapshot();
			ensureSafeSubagentsRoot(runtime.configPath);
			const dir = await createOwnedTempDir(join(getProjectRoot(runtime.configPath, ctx.cwd), "swarm"), SWARM_DIR_PREFIX), lock = acquireDirectoryOccupancyLock(dir, `.active-${process.pid}-swarm.lock`);
			let started = false;
			try {
				clearWakeState(); s = { ...freshState(), active: true, swarmDir: dir, occupancyLock: lock, channels: { [DEFAULT_CHANNEL]: { creator: "coordinator", createdAt: new Date().toISOString() } } };
				applyTitlePlan(opts); members.clear(); swarmRunIds.clear();
				await writeFile(join(dir, BOARD_FILE_NAME), "", { flag: "a" }); await persist.run();
				await mkdir(join(dir, SPAWN_REQUESTS_DIR), { recursive: true, mode: 0o700 });
				if (signal?.aborted) throw new Error("Swarm start cancelled.");
				for (const [target, matches] of [[dir, (f: string | null) => !f || f === BOARD_FILE_NAME || f === SPAWN_REQUESTS_DIR], [join(dir, SPAWN_REQUESTS_DIR), () => true]] as const) {
					try { const w = watchDir(target, (_e, file) => { if (matches(file)) scheduleReconcile(); }); w.on("error", () => { watcherErrored = true; syncPollTimer(); }); w.unref?.(); watchers.push(w); } catch { watcherErrored = true; }
				}
				generation++; started = true; trackProjectCwd(ctx.cwd); notifyListeners();
				const snap = getSnapshot();
				runtime.emitEvent("pi-subagents:swarm_started", { title: snap.title, goal: snap.goal, swarmDir: dir });
				return snap;
			} finally { if (!started) { stopPollTimer(); closeWatcher(); clearWakeState(); s = freshState(); members.clear(); clearTracking(); lock.release(); await rm(dir, { recursive: true, force: true }).catch(() => undefined); } }
		})();
		startInFlight = run; try { return await run; } finally { if (startInFlight === run) startInFlight = undefined; }
	};
	const setTitleAndPlan = async (input: SwarmTitlePlanInput): Promise<SwarmSnapshot> => { requireActive(); applyTitlePlan(input); await commitState(); return getSnapshot(); };
	const createStandingVerifier = (ctx: ExtensionContext, config?: SubagentsConfig): SwarmMemberInternal => {
		let name = "verifier"; for (let i = 2; members.has(name); i++) name = `verifier-${i}`;
		const r = config ? resolveVerifierModel(config, ctx) : undefined;
		return makeMember({ name, role: "verifier", state: "waiting", cwd: resolve(ctx.cwd, "."), isolation: "shared", explicitIsolation: false, channels: [DEFAULT_CHANNEL], brief: STANDING_VERIFIER_BRIEF, createdAt: new Date().toISOString(), autoVerifier: true, ...(r?.ref ? { effectiveModel: r.ref } : {}), ...(r?.thinkingLevel ? { thinking: r.thinkingLevel } : {}) });
	};
	const resolveForkSource = (rawFork: string) => {
		const name = normalizeMemberName(rawFork), src = members.get(name);
		if (!src) throw new Error(`Cannot fork unknown member "@${name}".`);
		if (isActiveState(src.state)) throw new Error(`Cannot fork "@${name}" while it is ${src.state}; wait until it is waiting or failed.`);
		if (src.state === "retired") throw new Error(`Cannot fork retired member "@${name}"; its retained session was removed.`);
		if (!src.sessionDir || !src.sessionId || !findSessionFile(src.sessionDir, src.sessionId)) throw new Error(`Member "@${name}" has no retained session to fork.`);
		return { name, sessionDir: src.sessionDir, sessionId: src.sessionId };
	};

	const addMember = async (input: SwarmAddMemberInput, ctx: ExtensionContext, signal?: AbortSignal): Promise<{ members: SwarmMemberView[]; posts: BoardPost[]; failures: string[]; autoVerifier?: SwarmMemberView }> => {
		if (signal?.aborted) throw new Error("Swarm add cancelled.");
		const dir = requireActive(); lastCtx = ctx; const addGen = generation, role = input.role ?? "worker", brief = input.brief.trim();
		if (!brief) throw new Error("Brief must contain non-whitespace text.");
		const baseName = normalizeMemberName(input.name), baseErr = validateMemberName(baseName); if (baseErr) throw new Error(baseErr);
		let specs = [{ name: baseName, briefText: brief }];
		if (input.tasks !== undefined) {
			if (!Array.isArray(input.tasks) || input.tasks.length < 1) throw new Error("tasks must contain at least one non-empty item.");
			specs = input.tasks.map((slice, idx) => { const trimmed = slice.trim(), name = `${baseName}-${idx + 1}`, err = validateMemberName(name); if (!trimmed) throw new Error(`tasks[${idx}] must not be blank.`); if (err) throw new Error(err); return { name, briefText: `${brief}\n\nSlice ${idx + 1}/${input.tasks!.length}:\n${trimmed}` }; });
		}
		for (const spec of specs) assertNameFree(spec.name);
		if (role !== "worker" && input.isolation === "worktree") throw new Error(`Member "@${baseName}" has the read-only role "${role}"; worktree isolation is available only for worker members.`);
		const explicitIsolation = role === "worker" && input.isolation !== undefined, isolation: "shared" | "worktree" = role === "worker" ? (input.isolation ?? "worktree") : "shared";
		const reqCh = [...new Set((input.channels ?? []).map(normalizeChannelName).filter(Boolean))];
		for (const ch of reqCh) assertChannelWritable(ch, s.channels, `Create it first via swarm({ action: "channel", op: "create", channel: "${ch}" }).`);
		const memberChannels = [DEFAULT_CHANNEL, ...reqCh.filter((ch) => ch !== DEFAULT_CHANNEL)], primaryChannel = reqCh[0] ?? DEFAULT_CHANNEL;
		let validatedModel: string | undefined, validatedThinking: ThinkingLevel | undefined = input.thinking;
		const loadedConfig = await loadConfig(runtime.configPath).catch(() => undefined);
		if (signal?.aborted) throw new Error("Swarm add cancelled.");
		if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
		if (input.model?.trim()) { const f = requireModel(ctx, input.model.trim()); validatedModel = `${f.provider}/${f.id}`; if (validatedThinking) validatedThinking = clampThinkingLevel(f, validatedThinking) as ThinkingLevel; }
		else if (role === "verifier" && loadedConfig) { const v = resolveVerifierModel(loadedConfig, ctx); if (v.unavailableSelectedRef) throw new Error(verifierUnavailableMsg(v.unavailableSelectedRef, v.unavailableReason, ctx)); }
		const memberCwd = resolve(ctx.cwd, input.cwd ?? "."), fork = input.fork?.trim() ? resolveForkSource(input.fork) : undefined, postAuthor = input.requestedBy ? normalizeMemberName(input.requestedBy) : "coordinator";
		const copiedDirs: string[] = [], created: SwarmMemberInternal[] = [], replacedStanding = new Map<string, SwarmMemberInternal>(), posts: BoardPost[] = [], failures: string[] = [];
		let createdStandingVerifier: SwarmMemberInternal | undefined;
		try {
			const nowIso = new Date().toISOString();
			for (const spec of specs) {
				if (signal?.aborted) throw new Error("Swarm add cancelled.");
				if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
				let session: { sessionDir: string; sessionId: string } | undefined;
				if (fork) {
					const forked = await forkRetainedSession(runtime.configPath, memberCwd, fork.sessionDir, fork.sessionId);
					if (!forked) throw new Error(`Retained session file for "@${fork.name}" is no longer available on disk.`);
					copiedDirs.push(forked.sessionDir); session = forked; runtime.retainSession(session);
					if (signal?.aborted) throw new Error("Swarm add cancelled.");
					if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
				}
				assertNameFree(spec.name);
				const existing = members.get(spec.name); if (isIdleStandingVerifier(existing)) replacedStanding.set(spec.name, existing!);
				const member = makeMember({ name: spec.name, role, state: "queued", cwd: memberCwd, isolation, explicitIsolation, channels: [...memberChannels], brief: spec.briefText, createdAt: existing?.createdAt ?? nowIso, modelOverride: validatedModel, effectiveModel: validatedModel, thinking: validatedThinking, autoVerifier: false, ...(input.isHelper ? { isHelper: true } : {}), ...(input.requestedBy ? { requestedBy: postAuthor } : {}), ...(session ?? {}) });
				members.set(member.name, member); if (session) syncSessionTrack(member); created.push(member);
			}
			// A coordinator-chosen verifier under any name replaces every idle standing verifier, so it becomes the handoff target.
			if (role === "verifier") for (const [n, m] of members) if (isIdleStandingVerifier(m)) { replacedStanding.set(n, m); members.delete(n); }
			if (role !== "verifier" && !liveMembers().some(isVerifier)) { createdStandingVerifier = createStandingVerifier(ctx, loadedConfig); members.set(createdStandingVerifier.name, createdStandingVerifier); }
			trackProjectCwd(memberCwd); s.done = false; await persist.run();
			await withBoardSync(async () => {
				if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
				await reconcileBoardInternal();
				if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
				for (const m of created) {
					const post = await appendBoardPost(dir, { from: postAuthor, text: `@${m.name} ${m.brief}`, channel: primaryChannel }); posts.push(post);
					if (!isGen(addGen, dir)) throw new Error("Swarm ended before member could be added.");
					await reconcileGapBefore(dir, post.seq);
					if (postAuthor === "coordinator") { coordinatorSeenSeqs.add(post.seq); s.coordinatorLastReadSeq = Math.max(s.coordinatorLastReadSeq, post.seq); }
					else { const req = members.get(postAuthor); if (req && post.seq > req.lastPostSeq) req.lastPostSeq = post.seq; }
					m.lastMentionedSeq = post.seq; m.pendingInbox.add(post.seq); routedToMemberSeqs.add(post.seq);
				}
			});
			await commitState();
		} catch (error) {
			for (const m of created) {
				if (members.get(m.name) === m) { const prior = replacedStanding.get(m.name); if (prior) members.set(m.name, prior); else members.delete(m.name); }
				if (m.trackedSessionPath) runtime.swarmSessions.delete(m.trackedSessionPath);
			}
			if (createdStandingVerifier && members.get(createdStandingVerifier.name) === createdStandingVerifier) members.delete(createdStandingVerifier.name);
			for (const [n, prior] of replacedStanding) if (!members.has(n)) members.set(n, prior);
			for (const copyDir of copiedDirs) { runtime.sessionDirs.delete(copyDir); await rm(copyDir, { recursive: true, force: true }).catch(() => undefined); }
			if (isGen(addGen, dir)) await persist.run();
			throw error;
		}
		for (let i = 0; i < created.length && isGen(addGen, dir); i++) {
			if (signal?.aborted) { for (const rem of created.slice(i)) { if (rem.state === "queued") { rem.state = "failed"; rem.lastError = "Cancelled before launch."; } failures.push(`@${rem.name}: Cancelled before launch.`); } break; }
			const m = created[i]!;
			try { const out = await wakeMember(m, { initialPost: posts[i], forkedFrom: fork?.name, ctx, allowFromQueued: true, signal }); if (!out.started && out.error) failures.push(`@${m.name}: ${out.error}`); }
			catch (e) { m.state = "failed"; m.lastError = errorMessage(e); failures.push(`@${m.name}: ${m.lastError}`); }
		}
		await commitState(); return { members: created.map(toMemberView), posts, failures, ...(createdStandingVerifier ? { autoVerifier: toMemberView(createdStandingVerifier) } : {}) };
	};
	const switchMemberModel = async (input: SwarmModelSwitchInput, ctx: ExtensionContext, signal?: AbortSignal): Promise<SwarmMemberView> => {
		requireActive(); lastCtx = ctx; const m = requireMember(input.name);
		if (m.state !== "waiting" && m.state !== "failed") throw new Error(`Cannot switch model for "@${m.name}" while it is ${m.state}; wait until it is waiting or failed.`);
		const models = availableModelsInScope(ctx), trimmed = input.model?.trim(); let modelObj = ctx.model;
		if (trimmed) { const f = requireModel(ctx, trimmed, models); m.modelOverride = m.effectiveModel = `${f.provider}/${f.id}`; modelObj = f; }
		else if (input.model !== undefined || input.thinking === undefined) m.modelOverride = m.effectiveModel = undefined;
		else if (m.modelOverride) modelObj = findModelByRef(models, m.modelOverride) ?? ctx.model;
		if (input.thinking !== undefined) m.thinking = modelObj ? (clampThinkingLevel(modelObj, input.thinking) as ThinkingLevel) : input.thinking;
		else if (input.model === undefined || !trimmed) m.thinking = undefined;
		else if (m.thinking && modelObj) m.thinking = clampThinkingLevel(modelObj, m.thinking) as ThinkingLevel;
		await commitState();
		if (input.resume) await postAsCoordinator(`@${m.name} Switched model to ${m.modelOverride ?? "role default"}${m.thinking ? ` (thinking ${m.thinking})` : ""}; resume your task.`, primaryChannelFor(m.channels, s.channels), ctx, { signal });
		return toMemberView(m);
	};
	const retireMember = async (name: string): Promise<SwarmMemberView> => {
		requireActive(); const m = requireMember(name);
		if (m.state === "retired") return toMemberView(m);
		if (isVerifier(m)) { const rem = liveMembers().filter((x) => x !== m); if (rem.length && !rem.some(isVerifier)) throw new Error(`A swarm must keep a verifier: "@${m.name}" is the only one left. Add another verifier before retiring it.`); }
		const retireDir = s.swarmDir, retireGen = generation, { activeRunId, runId } = m, holdWorktree = m.isolation === "worktree" && (isActiveState(m.state) || m.deferredWakePosts.length > 0);
		if (holdWorktree) { suppressingWorktreeSenders.add(m.name); for (const p of m.deferredWakePosts) suppressedSeqs.add(p.seq); }
		m.pendingInbox.clear(); m.seenReadCounts.clear();
		Object.assign(m, { state: "retired", deferredWakePosts: [], activeRunId: undefined });
		try {
			if (activeRunId !== undefined && runtime.sessionActive) await stopThreads(runtime, [activeRunId], `Swarm member @${m.name} retired.`).catch(() => undefined);
			if (holdWorktree && isGen(retireGen, retireDir)) await withBoardSync(() => reconcileBoardInternal({ suppressWakeFrom: m.name }));
		} finally { if (holdWorktree) suppressingWorktreeSenders.delete(m.name); }
		if (runId !== undefined) monitor.removeRun(runId);
		if (m.sessionDir) { cleanupSessionDir(m.sessionDir, m.sessionId); m.sessionDir = m.sessionId = undefined; }
		syncSessionTrack(m); await commitState(); return toMemberView(m);
	};
	const channelOp = async (input: SwarmChannelOpInput): Promise<string> => {
		requireActive();
		if (input.op === "list") return Object.entries(s.channels).map(([ch, meta]) => { const subs = liveMembers().filter((m) => m.channels.includes(ch)).map((m) => `@${m.name}`), flags = [meta.archived && "archived", meta.topic].filter(Boolean).join(" · "); return `#${ch}${flags ? ` (${flags})` : ""} — subscribers: ${subs.length ? subs.join(", ") : "none"}`; }).join("\n");
		const channel = normalizeChannelName(input.channel ?? ""), err = validateChannelName(channel); if (err) throw new Error(err);
		let msg: string;
		if (input.op === "create") {
			if (s.channels[channel]) throw new Error(`Channel "#${channel}" already exists.`);
			const topic = input.topic?.trim(); s.channels[channel] = { ...(topic ? { topic } : {}), creator: "coordinator", createdAt: new Date().toISOString() };
			msg = `Created channel #${channel}${topic ? ` — ${topic}` : ""}.`;
		} else {
			const meta = s.channels[channel]; if (!meta) throw new Error(`Unknown channel "#${channel}".`);
			if (input.op === "archive") { if (channel === DEFAULT_CHANNEL) throw new Error("Cannot archive #main."); meta.archived = true; msg = `Archived channel #${channel}.`; }
			else if (input.op === "subscribe" || input.op === "unsubscribe") {
				const m = requireMember(input.name ?? ""); if (m.state === "retired") throw new Error(`Member "@${m.name}" is retired.`);
				if (input.op === "subscribe") { if (meta.archived) throw new Error(`Cannot subscribe to archived channel "#${channel}".`); if (!m.channels.includes(channel)) m.channels.push(channel); msg = `Subscribed @${m.name} to #${channel}.`; }
				else { if (channel === DEFAULT_CHANNEL) throw new Error("Cannot unsubscribe from #main."); m.channels = m.channels.filter((ch) => ch !== channel); msg = `Unsubscribed @${m.name} from #${channel}.`; }
			} else throw new Error(`Unsupported channel op: ${String(input.op)}`);
		}
		await commitState(); return msg;
	};
	const listModels = (ctx: ExtensionContext, opts: { all?: boolean } = {}): string => {
		const inScope = availableModelsInScope(ctx), mainRef = currentModelRef(ctx), inScopeRefs = new Set(inScope.map((m) => `${m.provider}/${m.id}`));
		const row = (m: (typeof inScope)[number], out = false) => {
			const ref = `${m.provider}/${m.id}`, lv = supportedThinkingLevels(m), cw = m.contextWindow && m.contextWindow > 0 ? formatTokens(m.contextWindow) : undefined, tags = [ref === mainRef && "main", out && "outside /scoped-models"].filter(Boolean);
			const meta = [lv.length && `thinking: ${lv.join("/")}`, cw && `ctx ${cw}`, tags.length && `[${tags.join(", ")}]`].filter(Boolean);
			return `- ${ref}${meta.length ? ` · ${meta.join(" · ")}` : ""}`;
		};
		const lines = inScope.length ? [`Selectable models (${inScope.length}):`, ...inScope.map((m) => row(m))] : ["No selectable models are currently available in this session."];
		if (opts.all) { const ex = ctx.modelRegistry.getAvailable().filter((m) => !inScopeRefs.has(`${m.provider}/${m.id}`)); if (ex.length) lines.push("", `Out-of-scope registry models (${ex.length}):`, ...ex.map((m) => row(m, true))); }
		return lines.join("\n");
	};
	const getUnverifiedWorkerReason = (): string | undefined => {
		const state = getVerificationState();
		if (state === "none" || state === "verified") return undefined;
		const vName = activeVerifiers()[0] ? `@${activeVerifiers()[0]}` : "@verifier";
		if (state === "changes_requested") return `${vName} requested changes on the latest worker deliverable (post #${s.lastVerifierCritiqueSeq}) and has not signed off yet. Address the critique and re-verify before ending, or pass force: true.`;
		if (state === "verifying") return `${vName} is currently verifying worker deliverables. Wait for sign-off before ending, or pass force: true.`;
		return `Worker deliverables have not been reviewed by ${vName} yet. Tag ${vName} via swarm_post to verify inside the Swarm before ending, or pass force: true to end without verification.`;
	};
	const postAsCoordinator = async (text: string, channel?: string, ctx?: ExtensionContext, opts?: { noWake?: boolean; signal?: AbortSignal }) => {
		if (opts?.signal?.aborted) throw new Error("Swarm post cancelled.");
		const dir = requireActive(), postGen = generation, trimmed = text.trim(); if (ctx) lastCtx = ctx; if (!trimmed) throw new Error("Post text must not be empty.");
		const targetChannel = assertChannelWritable(channel?.trim() || DEFAULT_CHANNEL, s.channels);
		const assertLive = () => { if (!isGen(postGen, dir) || opts?.signal?.aborted) throw new Error("Swarm ended before post could be written."); };
		let post!: BoardPost, wokeMembers: string[] = [], queuedMembers: string[] = [], steeredMembers: string[] = [], markedDone = false; const warnings: string[] = [];
		await withBoardSync(async () => {
			assertLive(); await reconcileBoardInternal(); assertLive();
			post = await appendBoardPost(dir, { from: "coordinator", text: trimmed, channel: targetChannel }); assertLive();
			await reconcileGapBefore(dir, post.seq); coordinatorSeenSeqs.add(post.seq); s.coordinatorLastReadSeq = Math.max(s.coordinatorLastReadSeq, post.seq);
			s.lastStallAlertKey = undefined; warnings.push(...findInvalidMentionWarnings(post, { members: [...members.values()], channels: s.channels }));
			const hasMentions = post.all || post.mentions.length > 0 || post.channelMentions.length > 0;
			if (/\[done\]/iu.test(post.text) && !hasMentions) { s.done = markedDone = true; const u = getUnverifiedWorkerReason(); if (u) warnings.push(u); await persist.run(); }
			else if (s.done && hasMentions && !opts?.noWake) { s.done = false; await persist.run(); }
			if (!opts?.noWake) ({ wokeMembers, queuedMembers, steeredMembers } = await routePosts([post], ctx, { signal: opts?.signal })); else notifyListeners();
		});
		return { post, wokeMembers, queuedMembers, steeredMembers, markedDone, warnings };
	};
	const readAsCoordinator = async (opts: Pick<ReadBoardOptions, "since" | "seqs" | "channel" | "from" | "limit" | "tail"> = {}): Promise<ReadBoardResult> => {
		const dir = requireActive(), channel = opts.channel ? normalizeChannelName(opts.channel) : undefined, from = opts.from ? normalizeMemberName(opts.from) : undefined;
		const res = await readBoard(dir, { ...opts, channel, from }); if (res.head > s.boardHead) s.boardHead = res.head;
		if (!opts.seqs?.length && (!channel || channel === "*") && !from && !opts.tail) { s.coordinatorLastReadSeq = Math.max(s.coordinatorLastReadSeq, Math.min(res.lastReturnedSeq, res.head)); notifyListeners(); }
		return res;
	};
	const formatCompactStatus = (): string => {
		const snap = getSnapshot(); if (!snap.active) return "Swarm mode is not active.";
		const { working, waiting, failed } = countSwarmMemberStates(snap.members);
		const threadLines = snap.threads.length ? ["Threads:", ...snap.threads.map((t) => `- ${t.id}${t.status ? ` [${t.status}]` : ""} ${formatTaskSummary(t.title, 80, false)}${t.members.length ? ` (${t.members.map((m) => `@${m}`).join(", ")})` : ""}`)] : [];
		const roster = snap.members.map((m) => { const lr = m.runId !== undefined ? runtime.threads.get(m.runId)?.lastResult : undefined; const wt = m.isolation === "worktree" && lr ? formatWorktreeStatus(lr.integrationStatus, lr.integrationApplied) : undefined; return `- ${[`@${m.name} [${m.role}] ${m.state}`, m.model, m.thinking && `think:${m.thinking}`, wt, m.channels.map((c) => `#${c}`).join(","), `read:#${m.lastReadSeq} post:#${m.lastPostSeq}`, m.unread > 0 && `unread:${m.unread}`, m.deferredPosts && `${m.deferredPosts} held`, m.activity && `(${m.activity})`, m.lastError && `err: ${formatTaskSummary(m.lastError, 80, false)}`].filter(Boolean).join(" · ")}`; });
		const verBadge = snap.verificationState && snap.verificationState !== "none" ? ` | verify: ${snap.verificationState.replace("_", " ")}` : "";
		return [`Swarm: ${snap.title}${snap.done ? " [done]" : ""} | board #${snap.head} (${snap.unreadByCoordinator} unread) | ${working} working · ${waiting} waiting${failed ? ` · ${failed} failed` : ""}${verBadge}`, ...(snap.goal ? [`Goal: ${formatTaskSummary(snap.goal, 200, false)}`] : []), ...threadLines, `Channels: ${Object.entries(snap.channels).map(([c, meta]) => `#${c}${meta.archived ? " (archived)" : ""}`).join(", ")}`, ...(snap.spend?.compact ? [`Spend: ${snap.spend.compact}`] : []), ...(roster.length ? roster : ["- (no members yet)"])].join("\n");
	};
	const formatMemberStatus = async (memberName: string): Promise<string> => {
		const m = requireMember(memberName), v = toMemberView(m), t = m.runId !== undefined ? runtime.threads.get(m.runId) : undefined, rv = m.runId !== undefined ? monitor.findRun(m.runId) : undefined;
		const elapsed = m.runId !== undefined ? (monitor.getElapsedMs(m.runId) ?? t?.elapsedMs ?? 0) : 0, lr = t?.lastResult, wt = lr?.integrationStatus ? formatWorktreeStatus(lr.integrationStatus, lr.integrationApplied) : undefined;
		const trail = [...(rv?.recentActivity ?? [])], liveAct = rv?.activity ?? v.activity; if (liveAct && trail.at(-1) !== liveAct) trail.push(liveAct);
		const recent = s.swarmDir ? (await readBoard(s.swarmDir, { from: m.name, tail: 5, limit: 5 })).posts : [];
		return [
			`@${v.name} [${v.role}] · ${v.state}${elapsed > 0 ? ` · ${formatDuration(elapsed)}` : ""}`, `  model: ${v.model ?? "role default"}${v.thinking ? ` · thinking ${v.thinking}` : ""}`,
			`  isolation: ${v.isolation} · channels: ${v.channels.map((c) => `#${c}`).join(", ")} · cwd: ${v.cwd}`,
			`  board: read #${v.lastReadSeq} · last post #${v.lastPostSeq} · unread ${v.unread}${v.deferredPosts ? ` · ${v.deferredPosts} held until worktree apply` : ""}`,
			`  session: ${m.sessionDir && m.sessionId ? "retained" : "none"}${m.requestedBy ? ` · helper for @${m.requestedBy}` : ""}`,
			...(wt ? [`  worktree: ${wt}`] : []), ...(lr?.integrationWorktreePath ? [`  recovery worktree: ${lr.integrationWorktreePath}`] : []), ...(lr?.integrationPatchPath ? [`  recovery patch: ${lr.integrationPatchPath}`] : []),
			...(trail.length ? [`  activity: ${trail.slice(-5).join(" · ")}`] : []), ...(v.lastError ? [`  error: ${formatTaskSummary(v.lastError, 240, false)}`] : []),
			...(recent.length ? ["  recent posts:", ...recent.map((p) => `    ${formatTaskSummary(formatBoardPost(p), 160, false)}`)] : []),
		].join("\n");
	};
	return {
		isActive: () => s.active, isSwarmRun: (runId: number) => swarmRunIds.has(runId), getSwarmDir: () => s.swarmDir, getSnapshot, getUnverifiedWorkerReason,
		subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, setContext: (ctx: ExtensionContext) => { lastCtx = ctx; },
		start, end, setTitleAndPlan, addMember, switchMemberModel, retireMember, channelOp, listModels, postAsCoordinator, readAsCoordinator, formatCompactStatus,
		reconcileBoard: () => reconcile.run(), status: async (name?: string) => { requireActive(); await reconcile.run(); return { snapshot: getSnapshot(), text: name?.trim() ? await formatMemberStatus(name) : formatCompactStatus() }; },
	};
}
