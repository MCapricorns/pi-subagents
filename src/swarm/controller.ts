/** Swarm mode controller: ephemeral storage, occupancy lock, fs.watch board sync, wakeups, member lifecycle, tool swap, and stall detection. */

import { watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage, loadConfig, type SubagentsConfig, type ThinkingLevel } from "../configuration/config.ts";
import { availableModelsInScope, currentModelRef, findModelByRef, resolveVerifierModel, strongestThinkingLevel, supportedThinkingLevels, unavailableModelHint } from "../configuration/models.ts";
import { loadBuiltinAgents } from "../delegation/agents.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { ensureSafeSubagentsRoot, findSessionFile, getProjectRoot, getResultError, getSubagentsRoot, isFailedResult, removeSessionArtifact, resolveSessionArtifactPath, type SingleResult } from "../execution/spawn.ts";
import { acquireDirectoryOccupancyLock, createOwnedTempDir, probeTrustedStorageRoot, SESSION_DIR_PREFIX, SWARM_DIR_PREFIX, type DirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { isPathInside } from "../isolation/worktree.ts";
import type { DispatchCore } from "../lifecycle/dispatch-core.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { stopThreads } from "../lifecycle/stop.ts";
import type { StartBackgroundOptions } from "../lifecycle/thread-shared.ts";
import { formatDuration, formatTaskSummary, formatWorktreeStatus, monitor } from "../presentation/monitor.ts";
import {
	appendBoardPost, BOARD_FILE_NAME, countSwarmMemberStates, createSerialQueue, DEFAULT_CHANNEL, findInvalidMentionWarnings,
	formatBoardPage, formatBoardPost, matchesMemberTarget, normalizeChannelName, normalizeMemberName,
	primaryChannelFor, readAllBoardPostsSince, readBoard, readSpawnRequests, SPAWN_REQUESTS_DIR, SWARM_ALL_TOOL_NAMES,
	SWARM_CHILD_TOOL_NAMES, SWARM_HELPER_TOOL_NAME, validateChannelName, validateMemberName, writeMembersState,
	type BoardPost, type ReadBoardOptions, type ReadBoardResult, type SwarmChannelRecord,
	type SwarmMemberRecord, type SwarmMemberRole, type SwarmMembersState, type SwarmMemberStatus, type SwarmPlanThread,
} from "./board.ts";
import { buildSwarmWorkerPrompt, handoffTarget } from "./prompt.ts";

const SWARM_MEMBER_EXTENSION_PATH = fileURLToPath(new URL("./member-extension.ts", import.meta.url));
const NORMAL_SUBAGENT_TOOLS = new Set(["subagent", "subagent_status", "subagent_message"]);
const WATCH_DEBOUNCE_MS = 60;
const STANDING_VERIFIER_BRIEF = "You are the swarm's nitpicking verifier. Stay read-only: never edit files or run mutating commands.\nReview each author's delivered work against its brief: hunt for defects, unverified claims, missing checks, and edge cases.\nCite evidence (paths, #seq posts, command output) and tag the author with the exact fix required; approve only when the evidence holds.";

export const SWARM_INACTIVE_HINT = 'Swarm mode is not active. A `subagent` fan-out of 3+ runs starts it automatically; call swarm({ action: "start", title, goal }) to set up the board first, or ask the user to run /swarm <goal>.';

interface SwarmMemberInternal extends SwarmMemberRecord {
	modelOverride?: string; effectiveModel?: string; explicitIsolation: boolean;
	sessionId?: string; sessionDir?: string; trackedSessionPath?: string;
	pendingWake: boolean; lastMentionedSeq: number; lastWakePostSeq: number;
	silentCheckSuppressed?: boolean; deferredWakePosts: BoardPost[];
	activeRunId?: number; failureAlertedRunId?: number; autoVerifier?: boolean; isHelper?: boolean; requestedBy?: string;
}
interface SwarmMemberView extends Omit<SwarmMemberRecord, "createdAt"> {
	unread: number; activity?: string; deferredPosts?: number; isHelper?: boolean; requestedBy?: string;
}
interface SwarmEndSummary { stoppedMembers: string[]; retainedIntegration: string[]; pendingIntegration: string[]; recoveryPaths: string[] }
export interface SwarmCoordinatorGuardInfo { active: boolean; verifiers: string[]; workers: string[] }
export interface SwarmSnapshot {
	active: boolean; swarmDir?: string; title: string; goal?: string; done: boolean; head: number;
	coordinatorLastReadSeq: number; unreadByCoordinator: number;
	channels: Record<string, SwarmChannelRecord>; members: SwarmMemberView[]; threads: SwarmPlanThread[];
}
interface SwarmTitlePlanInput { title?: string; goal?: string; threads?: SwarmPlanThread[] }
interface SwarmAddMemberInput {
	name: string; role?: SwarmMemberRole; brief: string; tasks?: string[]; cwd?: string; isolation?: "shared" | "worktree";
	channels?: string[]; fork?: string; model?: string; thinking?: ThinkingLevel; isHelper?: boolean; requestedBy?: string;
}
interface SwarmModelSwitchInput { name: string; model?: string; thinking?: ThinkingLevel; resume?: boolean }
interface SwarmChannelOpInput { op: "create" | "subscribe" | "unsubscribe" | "list" | "archive"; channel?: string; topic?: string; name?: string }

export interface SwarmController {
	isActive(): boolean;
	getSwarmDir(): string | undefined;
	getSnapshot(): SwarmSnapshot;
	getCoordinatorGuardInfo(): SwarmCoordinatorGuardInfo;
	getUnverifiedWorkerReason(): string | undefined;
	subscribe(listener: () => void): () => void;
	setContext(ctx: ExtensionContext): void;
	start(ctx: ExtensionContext, options?: SwarmTitlePlanInput): Promise<SwarmSnapshot>;
	end(reason?: string): Promise<SwarmEndSummary>;
	setTitleAndPlan(input: SwarmTitlePlanInput): Promise<SwarmSnapshot>;
	addMember(input: SwarmAddMemberInput, ctx: ExtensionContext): Promise<{ members: SwarmMemberView[]; posts: BoardPost[]; failures: string[]; autoVerifier?: SwarmMemberView }>;
	switchMemberModel(input: SwarmModelSwitchInput, ctx: ExtensionContext): Promise<SwarmMemberView>;
	retireMember(name: string): Promise<SwarmMemberView>;
	channelOp(input: SwarmChannelOpInput): Promise<string>;
	listModels(ctx: ExtensionContext, options?: { all?: boolean }): string;
	postAsCoordinator(text: string, channel?: string, ctx?: ExtensionContext, options?: { noWake?: boolean }): Promise<{ post: BoardPost; wokeMembers: string[]; queuedMembers: string[]; markedDone: boolean; warnings: string[] }>;
	readAsCoordinator(opts?: Pick<ReadBoardOptions, "since" | "seqs" | "channel" | "from" | "limit" | "tail">): Promise<ReadBoardResult>;
	status(name?: string): Promise<{ snapshot: SwarmSnapshot; text: string }>;
	formatCompactStatus(): string;
	reconcileBoard(): Promise<void>;
}

const isActiveState = (state: SwarmMemberStatus): boolean => state === "working" || state === "queued";
const isRetired = (m: SwarmMemberInternal): boolean => m.state === "retired";
const isIdleStandingVerifier = (m?: SwarmMemberInternal): boolean => m?.autoVerifier === true && m.state === "waiting" && !m.sessionId && m.runId === undefined;
/** Auto title: the goal's opening words, else the first two thread titles, else "Swarm". */
const deriveTitle = (goal: string | undefined, threads: readonly SwarmPlanThread[]): string => {
	const source = goal ?? threads.slice(0, 2).map((t) => t.title).join(" + ");
	return formatTaskSummary(source.replace(/\s+/gu, " ").trim(), 48, false) || "Swarm";
};
const normalizePlanThread = (t: SwarmPlanThread): SwarmPlanThread => ({ id: t.id.trim(), title: t.title.trim(), goal: t.goal.trim(), members: [...new Set(t.members.map(normalizeMemberName).filter(Boolean))], ...(t.status ? { status: t.status } : {}) });
const formatContextWindow = (tokens?: number): string | undefined => !tokens || tokens <= 0 ? undefined : tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M` : `${Math.round(tokens / 1_000)}k`;
const formatCoordinatorWake = (posts: readonly BoardPost[], head: number, extra: readonly string[] = []): string =>
	[`Swarm board update (${posts.length} message${posts.length === 1 ? "" : "s"}, head #${head}):`, ...posts.map(formatBoardPost), ...extra].join("\n");

function buildWakeupPrompt(o: { member: SwarmMemberInternal; initialPost?: BoardPost; page?: ReadBoardResult; forkedFrom?: string; resuming?: boolean; verifierName?: string }): string {
	const { member, initialPost, page, forkedFrom, resuming, verifierName } = o;
	const target = handoffTarget(member, verifierName);
	const lead = initialPost
		? [`You have joined the swarm as @${member.name}${forkedFrom ? ` (forked from @${forkedFrom}'s retained session)` : ""}. Here is your assignment from the board:`, "", formatBoardPost(initialPost)]
		: page?.posts.length
			? [`New swarm board messages addressing @${member.name}:`, "", formatBoardPage(page)]
			: [`You were woken on the swarm board as @${member.name}. Call swarm_board({ since: ${member.lastReadSeq} }) to check for updates.`];
	const handoff = member.role === "worker"
		? `Complete your step and post your result or handoff via swarm_post before ending your turn. Prefix final deliverables with [done] and tag ${target} (tag @coordinator only if [blocked]).`
		: member.role === "verifier"
			? "Complete your read-only verification and critique via swarm_post before ending your turn. Tag the author (@<author>) on defects or missing checks; tag @coordinator [done] only when all evidence holds."
			: `Complete your step and post your result or handoff via swarm_post before ending your turn. Prefix final deliverables with [done] and tag ${target}.`;
	return [
		...lead,
		...(resuming || forkedFrom ? ["", "Workspace files and worktree paths may have changed since your previous turn; re-read files before editing and use relative paths or the current cwd (never reuse an earlier temporary worktree path)."] : []),
		"", handoff,
	].join("\n");
}

function extractFinalAssistantText(result: SingleResult): string {
	for (let i = result.messages.length - 1; i >= 0; i--) {
		const msg = result.messages[i];
		if (msg?.role !== "assistant") continue;
		const texts = msg.content.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text.trim()] : []));
		if (texts.length) return texts.join("\n\n");
	}
	return "";
}

/** Single-flight coalescer: concurrent callers share one in-flight pass and trigger at most one trailing rerun. */
function createCoalesced(fn: () => Promise<void>, canRun: () => boolean) {
	let activeRun: Promise<void> | undefined, pending = false;
	return {
		inFlight: () => activeRun,
		async run(): Promise<void> {
			if (!canRun()) return;
			if (activeRun) { pending = true; await activeRun; return; }
			const p = (async () => { do { pending = false; await fn(); } while (pending && canRun()); })();
			activeRun = p;
			try { await p; } finally { if (activeRun === p) activeRun = undefined; }
		},
	};
}

const freshState = () => ({
	active: false, swarmDir: undefined as string | undefined, occupancyLock: undefined as DirectoryOccupancyLock | undefined,
	title: "Swarm", autoTitle: true, goal: undefined as string | undefined, done: false,
	channels: {} as Record<string, SwarmChannelRecord>, threads: [] as SwarmPlanThread[],
	boardHead: 0, coordinatorLastReadSeq: 0, processedBoardSeq: 0, lastCoordinatorWakeSeq: 0,
	lastStallAlertKey: undefined as string | undefined, savedActiveTools: undefined as string[] | undefined,
});

export function createSwarmController(pi: ExtensionAPI, runtime: SubagentRuntime, dispatchCore: Pick<DispatchCore, "setEnvironment" | "startBackground">): SwarmController {
	let s = freshState(), watchers: FSWatcher[] = [], reconcileTimer: ReturnType<typeof setTimeout> | undefined;
	let endingPromise: Promise<SwarmEndSummary> | undefined, startInFlight: Promise<SwarmSnapshot> | undefined;
	let lastCtx: ExtensionContext | undefined, generation = 0, endedGeneration = -1;
	const members = new Map<string, SwarmMemberInternal>(), swarmRunIds = new Set<number>(), swarmProjectCwds = new Set<string>(), listeners = new Set<() => void>();

	const withBoardSync = createSerialQueue();
	const isVerifierMember = (m: SwarmMemberInternal): boolean => m.role === "verifier" || (m.role === "researcher" && m.name === "verifier");
	const liveMembers = (): SwarmMemberInternal[] => [...members.values()].filter((m) => m.state !== "retired");
	const activeVerifierNames = (): string[] => liveMembers().filter(isVerifierMember).map((m) => m.name);
	const trackProjectCwd = (cwd: string): void => { swarmProjectCwds.add(cwd); runtime.swarmProjects.add(cwd); };
	const closeWatcher = (): void => { for (const w of watchers.splice(0)) { try { w.close(); } catch { /* ignore */ } } };
	const assertNameFree = (name: string): void => {
		const existing = members.get(name);
		if (existing && !isIdleStandingVerifier(existing)) throw new Error(existing.state === "retired" ? `Member "@${name}" was already retired; retired names cannot be reused.` : `Member "@${name}" already exists (${existing.state}).`);
	};
	const cleanupSessionDir = (sessionDir: string, sessionId?: string): void => { try { removeSessionArtifact(sessionDir, sessionId); runtime.sessionDirs.delete(sessionDir); } catch { /* best-effort */ } };
	const advanceBoardSeq = (seq: number): void => { s.boardHead = Math.max(s.boardHead, seq); s.processedBoardSeq = Math.max(s.processedBoardSeq, seq); };
	const syncMemberSessionTracking = (member: SwarmMemberInternal): void => {
		if (member.trackedSessionPath) { runtime.swarmSessions.delete(member.trackedSessionPath); member.trackedSessionPath = undefined; }
		if (member.state === "retired" || !member.sessionDir) return;
		member.trackedSessionPath = resolveSessionArtifactPath(member.sessionDir, member.sessionId) ?? member.sessionDir;
		runtime.swarmSessions.add(member.trackedSessionPath);
	};
	const clearTracking = (): void => {
		for (const c of swarmProjectCwds) runtime.swarmProjects.delete(c);
		swarmProjectCwds.clear();
		for (const m of members.values()) m.trackedSessionPath = undefined;
		runtime.swarmSessions.clear();
	};
	const notifyListeners = (): void => { for (const l of [...listeners]) { try { l(); } catch { /* TUI isolation */ } } };
	const requireActive = (): string => { if (!s.active || !s.swarmDir) throw new Error(SWARM_INACTIVE_HINT); return s.swarmDir; };
	const parseChannel = (raw: string): string => { const ch = normalizeChannelName(raw), err = validateChannelName(ch); if (err) throw new Error(err); return ch; };
	const requireMember = (raw: string): SwarmMemberInternal => { const name = normalizeMemberName(raw), m = members.get(name); if (!m) throw new Error(`Unknown swarm member "@${name}".`); return m; };
	const requireModel = (ctx: ExtensionContext, ref: string, models = availableModelsInScope(ctx)) => {
		const found = findModelByRef(models, ref);
		if (!found) throw new Error(`Model "${ref}" is unavailable in this session. ${unavailableModelHint(ref, ctx)}`);
		return found;
	};
	const verifierUnavailableMsg = (ref: string, reason: string | undefined, ctx: ExtensionContext): string =>
		`Swarm verifier model ${ref} is unavailable in this session${reason === "worker" ? " (verifier follows worker)" : ""}. ${unavailableModelHint(ref, ctx)}`;

	const baseFields = (m: SwarmMemberInternal) => ({
		name: m.name, role: m.role, state: m.state, cwd: m.cwd, isolation: m.isolation, channels: [...m.channels],
		brief: m.brief, lastReadSeq: m.lastReadSeq, lastPostSeq: m.lastPostSeq,
		...(m.thinking ? { thinking: m.thinking } : {}), ...(m.runId !== undefined ? { runId: m.runId } : {}), ...(m.lastError ? { lastError: m.lastError } : {}),
	});
	const toMemberRecord = (m: SwarmMemberInternal): SwarmMemberRecord => ({ ...baseFields(m), createdAt: m.createdAt, ...(m.effectiveModel ?? m.modelOverride ? { model: m.effectiveModel ?? m.modelOverride } : {}) });
	const toMemberView = (m: SwarmMemberInternal): SwarmMemberView => {
		const run = m.activeRunId !== undefined ? monitor.findRun(m.activeRunId) : undefined;
		return {
			...baseFields(m), unread: Math.max(0, s.boardHead - m.lastReadSeq),
			...(m.modelOverride ?? m.effectiveModel ? { model: m.modelOverride ?? m.effectiveModel } : {}), ...(run?.activity ? { activity: run.activity } : {}),
			...(m.deferredWakePosts.length ? { deferredPosts: m.deferredWakePosts.length } : {}), ...(m.isHelper ? { isHelper: true } : {}), ...(m.requestedBy ? { requestedBy: m.requestedBy } : {}),
		};
	};
	const makeMember = (init: Omit<SwarmMemberInternal, "lastReadSeq" | "lastPostSeq" | "lastMentionedSeq" | "lastWakePostSeq" | "deferredWakePosts" | "pendingWake">): SwarmMemberInternal =>
		({ lastReadSeq: 0, lastPostSeq: 0, lastMentionedSeq: 0, lastWakePostSeq: 0, deferredWakePosts: [], pendingWake: false, ...init });

	const persist = createCoalesced(async () => {
		if (!s.active || !s.swarmDir) return;
		const state: SwarmMembersState = {
			title: s.title, ...(s.goal ? { goal: s.goal } : {}), ...(s.done ? { done: s.done } : {}),
			channels: { ...s.channels }, members: Object.fromEntries([...members].map(([n, m]) => [n, toMemberRecord(m)])),
		};
		try { await writeMembersState(s.swarmDir, state); } catch { /* best-effort persistence */ }
	}, () => Boolean(s.active && s.swarmDir));
	const commitState = async (): Promise<void> => { await persist.run(); notifyListeners(); };

	const getSnapshot = (): SwarmSnapshot => ({
		active: s.active, ...(s.swarmDir ? { swarmDir: s.swarmDir } : {}), title: s.title, ...(s.goal ? { goal: s.goal } : {}),
		done: s.done, head: s.boardHead, coordinatorLastReadSeq: s.coordinatorLastReadSeq, unreadByCoordinator: Math.max(0, s.boardHead - s.coordinatorLastReadSeq),
		channels: Object.fromEntries(Object.entries(s.channels).map(([n, r]) => [n, { ...r }])), members: [...members.values()].map(toMemberView),
		threads: s.threads.map((t) => ({ ...t, members: [...t.members] })),
	});

	const sendCoordinatorNotice = (customType: "swarm-wake" | "swarm-stall", content: string, details: Record<string, unknown>): void => {
		if (s.active && runtime.sessionActive) pi.sendMessage({ customType, content, display: true, details }, { deliverAs: "steer", triggerTurn: true });
	};
	const sendStallOnce = (alertKey: string, content: string, details: Record<string, unknown>): boolean => {
		if (s.lastStallAlertKey === alertKey) return false;
		s.lastStallAlertKey = alertKey;
		sendCoordinatorNotice("swarm-stall", content, details);
		return true;
	};

	const notifyMemberFailure = (member: SwarmMemberInternal, settled?: SingleResult): void => {
		if (!s.active || !runtime.sessionActive || s.done || member.failureAlertedRunId === (member.runId ?? -1)) return;
		const detail = (settled ? getResultError(settled) : undefined) ?? member.lastError ?? "Member run failed.";
		const retained = settled?.integrationStatus === "retained";
		const paths = retained ? [settled.integrationWorktreePath ? `worktree: ${settled.integrationWorktreePath}` : undefined, settled.integrationPatchPath ? `patch: ${settled.integrationPatchPath}` : undefined].filter(Boolean) : [];
		const content = [
			`Swarm member @${member.name} failed: ${detail} — inspect with swarm({ action: "status", name: "${member.name}" }), switch models with swarm({ action: "model", name: "${member.name}", model: "...", resume: true }), or post @${member.name} to retry.`,
			...(retained ? [`Worktree integration failed — outbound handoffs from @${member.name} were held back so reviewers never inspect unapplied edits.${paths.length ? ` Recovery artifacts: ${paths.join(" · ")}` : ""}`] : []),
		].join("\n");
		if (sendStallOnce(`failed:${s.boardHead}:${member.name}:${member.runId ?? 0}`, content, { kind: "failed", head: s.boardHead, member: member.name, ...(retained ? { integrationRetained: true } : {}) })) {
			member.failureAlertedRunId = member.runId ?? -1;
		}
	};

	const checkStallOrIdle = async (settledMember?: SwarmMemberInternal, settledResult?: SingleResult): Promise<void> => {
		if (!s.active || !runtime.sessionActive || s.done) return;
		const all = [...members.values()];
		const failedMember = settledMember && (settledMember.state === "failed" || (settledResult && isFailedResult(settledResult)))
			? settledMember : all.find((m) => m.state === "failed" && m.failureAlertedRunId !== (m.runId ?? -1));
		if (failedMember) return notifyMemberFailure(failedMember, settledMember === failedMember ? settledResult : undefined);
		if (all.some((m) => isActiveState(m.state))) return;

		const seen = Math.max(s.coordinatorLastReadSeq, s.lastCoordinatorWakeSeq);
		if (s.boardHead > seen) {
			const alertKey = `unread:${s.boardHead}`;
			if (s.lastStallAlertKey !== alertKey) {
				let previews: string[] = [];
				if (s.swarmDir) try { previews = (await readAllBoardPostsSince(s.swarmDir, seen)).posts.slice(-3).map((p) => formatTaskSummary(formatBoardPost(p), 180, false)); } catch { /* best-effort */ }
				sendStallOnce(alertKey, [`[stall] All swarm members are idle; unread board posts #${seen + 1}..#${s.boardHead} await coordinator review.`, ...previews].join("\n"), { kind: "unread", head: s.boardHead, firstUnread: seen + 1 });
			}
			return;
		}
		const silent = (settledMember ? [settledMember, ...all.filter((m) => m !== settledMember)] : all)
			.find((m) => m.state === "waiting" && !m.silentCheckSuppressed && m.runId !== undefined && (m.lastPostSeq <= m.lastWakePostSeq || m.lastMentionedSeq > m.lastPostSeq));
		if (silent) sendStallOnce(`silent:${s.boardHead}:${silent.name}:${silent.runId ?? 0}:${silent.lastMentionedSeq}`, `[stall] @${silent.name} finished without posting to the board (last post: ${silent.lastPostSeq > 0 ? `#${silent.lastPostSeq}` : "none"}); inspect with swarm({ action: "status", name: "${silent.name}" }) or re-prompt via swarm_post.`, { kind: "silent", head: s.boardHead, member: silent.name });
	};
	const failMember = async (member: SwarmMemberInternal, error: string, result?: SingleResult): Promise<{ started: false; error: string }> => {
		Object.assign(member, { state: "failed", lastError: error, activeRunId: undefined });
		await commitState();
		await checkStallOrIdle(member, result);
		return { started: false, error };
	};

	const wakeMember = async (member: SwarmMemberInternal, options: { initialPost?: BoardPost; forkedFrom?: string; ctx?: ExtensionContext; allowFromQueued?: boolean } = {}): Promise<{ started: boolean; error?: string }> => {
		if (!s.active || !s.swarmDir || !runtime.sessionActive || member.state === "retired") return { started: false, error: `Member @${member.name} is not active.` };
		if (member.state === "working" || (member.state === "queued" && !options.allowFromQueued)) { member.pendingWake = true; return { started: false }; }
		const effectiveCtx = options.ctx ?? lastCtx;
		if (!effectiveCtx) return { started: false, error: "Swarm dispatch context is unavailable." };
		lastCtx = effectiveCtx;
		const wakeGen = generation, wakeDir = s.swarmDir;
		const stale = (): boolean => !s.active || generation !== wakeGen || s.swarmDir !== wakeDir || member.state === "retired";
		const staleResult = () => ({ started: false, error: `Swarm ended before @${member.name} could start.` });

		// Claim the member before any await so a concurrent wake sees "working" and queues instead of double-launching.
		Object.assign(member, { state: "working", pendingWake: false, lastError: undefined, lastWakePostSeq: member.lastPostSeq, silentCheckSuppressed: false, deferredWakePosts: [] });
		s.lastStallAlertKey = undefined;
		let page: ReadBoardResult | undefined;
		try {
			if (!options.initialPost) {
				page = await readBoard(wakeDir, { since: member.lastReadSeq, memberName: member.name, memberChannels: member.channels });
				// Full unread range fit in one page -> member scanned through `page.head` even if other channels were filtered out.
				member.lastReadSeq = Math.max(member.lastReadSeq, page.truncated ? page.lastReturnedSeq : Math.max(page.lastReturnedSeq, page.head));
			}
		} catch (error) { return stale() ? staleResult() : failMember(member, errorMessage(error)); }
		if (stale()) return staleResult();
		await commitState();

		let config: SubagentsConfig;
		try { config = await loadConfig(runtime.configPath); } catch (error) { return stale() ? staleResult() : failMember(member, errorMessage(error)); }
		if (stale()) return staleResult();
		dispatchCore.setEnvironment({ ctx: effectiveCtx, config, agents: loadBuiltinAgents() });

		let modelOverride = member.modelOverride, thinkingOverride = member.thinking;
		if (member.role === "verifier") {
			const models = availableModelsInScope(effectiveCtx);
			if (!modelOverride) {
				const vRoute = resolveVerifierModel(config, effectiveCtx, models);
				if (vRoute.unavailableSelectedRef) return failMember(member, verifierUnavailableMsg(vRoute.unavailableSelectedRef, vRoute.unavailableReason, effectiveCtx));
				modelOverride = vRoute.ref;
				thinkingOverride = thinkingOverride ? (vRoute.model ? (clampThinkingLevel(vRoute.model, thinkingOverride) as ThinkingLevel) : thinkingOverride) : vRoute.thinkingLevel;
			} else {
				const found = findModelByRef(models, modelOverride), preferred = thinkingOverride ?? config.verifier?.thinking ?? strongestThinkingLevel(found);
				thinkingOverride = found ? (clampThinkingLevel(found, preferred) as ThinkingLevel) : preferred;
			}
		}

		const resumeFile = member.sessionDir && member.sessionId ? findSessionFile(member.sessionDir, member.sessionId) : undefined;
		const verifierName = activeVerifierNames()[0], allowHelpers = member.role === "worker" && !member.isHelper;
		const launchOptions: StartBackgroundOptions = {
				deliveryRoute: "background", automaticIsolation: member.role === "worker" && !member.explicitIsolation,
				...(resumeFile && member.sessionId && member.sessionDir ? { resumeSession: { sessionId: member.sessionId, sessionDir: member.sessionDir } } : {}),
				stdinText: buildWakeupPrompt({ member, initialPost: options.initialPost, page, forkedFrom: options.forkedFrom, resuming: Boolean(resumeFile && !options.forkedFrom), verifierName }),
				systemPromptSuffix: buildSwarmWorkerPrompt({ memberName: member.name, role: member.role, channels: member.channels, primaryChannel: primaryChannelFor(member.channels, s.channels), title: s.title, verifierName, allowHelpers, requestedBy: member.requestedBy }),
				extraExtensions: [SWARM_MEMBER_EXTENSION_PATH],
				extraToolNames: allowHelpers ? [...SWARM_CHILD_TOOL_NAMES, SWARM_HELPER_TOOL_NAME] : [...SWARM_CHILD_TOOL_NAMES],
				env: { PI_SWARM_DIR: wakeDir, PI_SWARM_MEMBER: member.name, PI_SWARM_CHANNELS: member.channels.join(","), ...(allowHelpers ? { PI_SWARM_ALLOW_HELPERS: "1" } : {}) },
				...(modelOverride ? { modelOverride } : {}), ...(thinkingOverride ? { thinkingOverride } : {}),
				skipDuplicateCheck: true, suppressParentDelivery: true, label: `@${member.name}`,
				onSettled: (settled) => { void handleMemberSettled(member, settled).catch(() => undefined); },
		};
		let result: SingleResult;
		try {
			result = await dispatchCore.startBackground(member.role === "worker" ? "worker" : "researcher", member.brief, member.cwd, member.role === "worker" ? member.isolation : "shared", launchOptions);
		} catch (error) { return stale() ? staleResult() : failMember(member, errorMessage(error)); }

		if (stale()) {
			if (result.runId !== undefined) {
				if (runtime.sessionActive) await stopThreads(runtime, [result.runId], `Swarm ended before @${member.name} launch finished.`).catch(() => undefined);
				monitor.removeRun(result.runId);
			}
			return staleResult();
		}
		if (result.runId === undefined) return failMember(member, getResultError(result) ?? result.errorMessage ?? `Failed to start @${member.name}.`, result);

		swarmRunIds.add(result.runId);
		Object.assign(member, { activeRunId: result.runId, runId: result.runId, ...(result.model ? { effectiveModel: result.model } : {}), ...(result.isolation ? { isolation: result.isolation } : {}) });
		await commitState();

		const thread = runtime.threads.get(result.runId), launchedRunId = result.runId;
		if (thread) void thread.generationCompletion.finally(() => {
			if (!s.active || member.state === "retired" || member.activeRunId !== launchedRunId) return;
			Object.assign(member, { activeRunId: undefined, pendingWake: false, deferredWakePosts: [], silentCheckSuppressed: true, state: "waiting", lastError: thread.lastResult?.errorMessage ?? "Run stopped externally." });
			if (thread.retired && !thread.sessionDir) { member.sessionDir = member.sessionId = undefined; syncMemberSessionTracking(member); }
			void persist.run();
			notifyListeners();
		});
		return { started: true };
	};

	const handleMemberSettled = async (member: SwarmMemberInternal, settledResult: SingleResult): Promise<void> => {
		if (!s.active || member.state === "retired") return;
		const settleGen = generation, failed = isFailedResult(settledResult), deferred = member.deferredWakePosts.splice(0);
		if (settledResult.sessionId && settledResult.sessionDir) {
			Object.assign(member, { sessionId: settledResult.sessionId, sessionDir: settledResult.sessionDir });
			syncMemberSessionTracking(member);
		}
		Object.assign(member, {
			activeRunId: undefined, state: failed ? "failed" : "waiting", lastError: failed ? getResultError(settledResult) : undefined,
			...(settledResult.model ? { effectiveModel: settledResult.model } : {}), ...(settledResult.isolation ? { isolation: settledResult.isolation } : {}),
		});
		await commitState();

		// Flush worktree outbound wakeups only after edits land; suppress on failure so peers never inspect unapplied work.
		await withBoardSync(async () => {
			const dir = s.swarmDir;
			if (!s.active || !dir || generation !== settleGen) return;
			if (!failed && deferred.length) await routePosts(deferred, undefined, { flushSender: member.name });
			await reconcileBoardInternal({ suppressWakeFrom: failed ? member.name : undefined });
			if (!failed && !s.done && s.active && generation === settleGen && s.swarmDir === dir && member.lastPostSeq <= member.lastWakePostSeq) {
				const answer = extractFinalAssistantText(settledResult);
				if (answer) {
					const target = handoffTarget(member, activeVerifierNames()[0]);
					const clipped = answer.length > 1_800 ? `${answer.slice(0, 1_800).trimEnd()}\n…(truncated)` : answer;
					const autoPost = await appendBoardPost(dir, { from: member.name, text: `${target} [done] (auto-posted)\n${clipped}`, channel: primaryChannelFor(member.channels, s.channels) });
					if (!s.active || generation !== settleGen || s.swarmDir !== dir) return;
					await reconcileGapBefore(dir, autoPost.seq);
					member.lastPostSeq = Math.max(member.lastPostSeq, autoPost.seq);
					await routePosts([autoPost], undefined, { flushSender: member.name });
				}
			}
		});
		const stillValid = (): boolean => Boolean(s.active && s.swarmDir && generation === settleGen && !isRetired(member));
		if (!stillValid()) return;
		await spawnRequests.run();
		if (!stillValid()) return;
		if (!failed && member.state === "waiting" && (member.pendingWake || (member.lastMentionedSeq > member.lastReadSeq && member.lastMentionedSeq > member.lastPostSeq))) {
			member.pendingWake = false;
			await wakeMember(member);
			return;
		}
		await checkStallOrIdle(member, settledResult);
	};

	const routePosts = async (posts: readonly BoardPost[], ctxOverride?: ExtensionContext, options: { flushSender?: string; suppressWakeFrom?: string } = {}): Promise<{ wokeMembers: string[]; queuedMembers: string[] }> => {
		const memberTriggers = new Set<string>(), coordinatorTriggers: BoardPost[] = [], coordinatorNotes: string[] = [];
		let stateChanged = false;
		for (const post of posts) {
			if (post.seq > s.boardHead) s.boardHead = post.seq;
			const sender = members.get(post.from);
			if (sender && post.seq > sender.lastPostSeq) { sender.lastPostSeq = post.seq; stateChanged = true; }
			if (options.suppressWakeFrom && post.from === options.suppressWakeFrom) continue;
			// Hold active worktree workers' outbound wakeups until settlement so reviewers inspect applied files.
			if (sender && sender.name !== options.flushSender && sender.isolation === "worktree" && isActiveState(sender.state)) {
				if (!sender.deferredWakePosts.some((e) => e.seq === post.seq)) sender.deferredWakePosts.push(post);
				continue;
			}
			for (const member of members.values()) {
				if (member.state === "retired" || member.name === post.from) continue;
				if (post.all || post.channelMentions.some((ch) => member.channels.includes(ch)) || post.mentions.some((m) => matchesMemberTarget(m, member.name))) {
					member.lastMentionedSeq = Math.max(member.lastMentionedSeq, post.seq);
					memberTriggers.add(member.name);
				}
			}
			if (post.from !== "coordinator" && (post.all || post.mentions.includes("coordinator") || post.channelMentions.length > 0)) {
				coordinatorTriggers.push(post);
				const verifiers = activeVerifierNames();
				if (sender?.role === "worker" && verifiers.length > 0 && !/\[blocked\]/iu.test(post.text) && !post.mentions.some((m) => verifiers.some((v) => matchesMemberTarget(m, v)))) {
					coordinatorNotes.push(`Note: @${sender.name} tagged @coordinator directly on #${post.seq} without tagging @${verifiers[0]}. Do not verify or edit in main — post @${verifiers[0]} to review inside the Swarm.`);
				} else if (sender && isVerifierMember(sender) && /\[done\]/iu.test(post.text)) {
					coordinatorNotes.push(`Note: verifier @${sender.name} posted [done] on #${post.seq}. When all work is verified, call swarm({ action: "end", summary: "<summary>" }) before your final answer.`);
				}
			}
		}
		if (stateChanged) await persist.run();

		const wokeMembers: string[] = [], queuedMembers: string[] = [], wakeTasks: Array<Promise<unknown>> = [];
		for (const name of memberTriggers) {
			const member = members.get(name);
			if (!member || member.state === "retired") continue;
			if (isActiveState(member.state)) { member.pendingWake = true; queuedMembers.push(member.name); }
			else { wokeMembers.push(member.name); wakeTasks.push(wakeMember(member, { ctx: ctxOverride })); }
		}
		if (wakeTasks.length) await Promise.all(wakeTasks);

		const fresh = coordinatorTriggers.filter((p) => p.seq > s.lastCoordinatorWakeSeq);
		if (fresh.length) {
			s.lastCoordinatorWakeSeq = fresh.at(-1)!.seq;
			sendCoordinatorNotice("swarm-wake", formatCoordinatorWake(fresh, s.boardHead, [...new Set(coordinatorNotes)]), { seqs: fresh.map((p) => p.seq), head: s.boardHead });
		}
		if (posts.length) notifyListeners();
		return { wokeMembers, queuedMembers };
	};

	const spawnRequests = createCoalesced(async (): Promise<void> => {
		if (!s.active || !s.swarmDir || !lastCtx) return;
		const reqDir = s.swarmDir, reqGen = generation;
		for (const { filePath, request } of await readSpawnRequests(reqDir)) {
			if (!s.active || s.swarmDir !== reqDir || generation !== reqGen) return;
			const requester = members.get(normalizeMemberName(request.from));
			if (!requester || requester.state === "retired" || requester.isHelper || requester.role !== "worker") { await rm(filePath, { force: true }).catch(() => undefined); continue; }
			// Defer helper launch until an active worktree requester integrates its edits.
			if (requester.isolation === "worktree" && isActiveState(requester.state)) continue;
			await rm(filePath, { force: true }).catch(() => undefined);
			try {
				await addMember({
					name: request.name, role: request.role, brief: request.brief, cwd: requester.cwd,
					...(request.role === "worker" && request.isolation ? { isolation: request.isolation } : {}),
					channels: requester.channels.filter((ch) => ch !== DEFAULT_CHANNEL && !s.channels[ch]?.archived), isHelper: true, requestedBy: requester.name,
				}, lastCtx);
			} catch (error) {
				if (s.active && s.swarmDir === reqDir && generation === reqGen) {
					await postAsCoordinator(`@${requester.name} [blocked] Could not spawn helper @${normalizeMemberName(request.name)}: ${errorMessage(error)}`, primaryChannelFor(requester.channels, s.channels), lastCtx).catch(() => undefined);
				}
			}
		}
	}, () => Boolean(s.active && s.swarmDir));

	const reconcileBoardInternal = async (options: { suppressWakeFrom?: string } = {}): Promise<void> => {
		if (!s.active || !s.swarmDir) return;
		const { posts, head } = await readAllBoardPostsSince(s.swarmDir, s.processedBoardSeq);
		if (head > s.boardHead) s.boardHead = head;
		if (posts.length) { s.processedBoardSeq = posts.at(-1)!.seq; await routePosts(posts, undefined, options); }
	};
	const reconcileGapBefore = async (dir: string, seq: number): Promise<void> => {
		if (seq > s.processedBoardSeq + 1) {
			const gap = (await readAllBoardPostsSince(dir, s.processedBoardSeq)).posts.filter((p) => p.seq < seq);
			if (gap.length) { s.processedBoardSeq = gap.at(-1)!.seq; await routePosts(gap); }
		}
		advanceBoardSeq(seq);
	};
	const syncOwnPost = async (dir: string, post: BoardPost): Promise<void> => {
		await reconcileGapBefore(dir, post.seq);
		s.coordinatorLastReadSeq = Math.max(s.coordinatorLastReadSeq, post.seq);
	};
	const reconcile = createCoalesced(async () => { await withBoardSync(() => reconcileBoardInternal()); await spawnRequests.run(); }, () => Boolean(s.active && s.swarmDir));
	const scheduleReconcile = (): void => {
		if (!s.active) return;
		if (reconcileTimer) clearTimeout(reconcileTimer);
		reconcileTimer = setTimeout(() => { reconcileTimer = undefined; void reconcile.run().catch(() => undefined); }, WATCH_DEBOUNCE_MS);
		reconcileTimer.unref?.();
	};
	const activateSwarmTools = (): void => {
		const current = [...pi.getActiveTools()];
		s.savedActiveTools = current;
		if (typeof pi.setActiveTools === "function") pi.setActiveTools([...new Set([...current.filter((n) => !NORMAL_SUBAGENT_TOOLS.has(n)), ...SWARM_ALL_TOOL_NAMES])]);
	};
	/** Apply title/goal/threads; an auto title follows the goal and threads until a title is set explicitly. */
	const applyTitlePlan = (input: SwarmTitlePlanInput): void => {
		const title = input.title?.trim();
		if (title) { s.title = title; s.autoTitle = false; }
		if (input.goal !== undefined) s.goal = input.goal.trim() || undefined;
		if (input.threads !== undefined) s.threads = input.threads.map(normalizePlanThread);
		if (s.autoTitle) s.title = deriveTitle(s.goal, s.threads);
	};
	const emptyEndSummary = (): SwarmEndSummary => ({ stoppedMembers: [], retainedIntegration: [], pendingIntegration: [], recoveryPaths: [] });

	const end = async (reason = "Swarm ended."): Promise<SwarmEndSummary> => {
		if (endingPromise) return endingPromise;
		if (!s.active && !startInFlight) return emptyEndSummary();
		const pendingStart = startInFlight;
		const run = (async (): Promise<SwarmEndSummary> => {
			if (pendingStart) await pendingStart.catch(() => undefined);
			if (!s.active || endedGeneration === generation) return emptyEndSummary();
			endedGeneration = ++generation;
			s.active = false;
			const { swarmDir: dirToRemove, occupancyLock: lockToRelease, savedActiveTools: toolsToRestore } = s;
			const activeRunIds: number[] = [], stoppedMembers: string[] = [], idleSessions: Array<{ sessionDir: string; sessionId?: string }> = [], allRunIds = [...swarmRunIds];
			for (const member of members.values()) {
				if (member.activeRunId !== undefined) {
					const thread = runtime.threads.get(member.activeRunId);
					if (thread && !thread.retired) { activeRunIds.push(member.activeRunId); stoppedMembers.push(`@${member.name}`); }
				} else if (member.sessionDir) idleSessions.push({ sessionDir: member.sessionDir, sessionId: member.sessionId });
			}
			if (reconcileTimer) { clearTimeout(reconcileTimer); reconcileTimer = undefined; }
			closeWatcher();
			for (const id of allRunIds) monitor.removeRun(id);
			swarmRunIds.clear();
			clearTracking();
			notifyListeners();

			await Promise.allSettled([persist.inFlight(), reconcile.inFlight(), spawnRequests.inFlight()].filter((p): p is Promise<void> => p !== undefined));
			s = freshState();
			members.clear();

			const stopped = activeRunIds.length && runtime.sessionActive ? await stopThreads(runtime, activeRunIds, reason).catch(() => undefined) : undefined;
			const recoveryPaths = stopped?.completionResults.filter((r) => r.integrationStatus === "retained").flatMap((r) => [r.integrationPatchPath, r.integrationWorktreePath].filter((v): v is string => Boolean(v))) ?? [];
			for (const id of allRunIds) monitor.removeRun(id);
			for (const session of idleSessions) cleanupSessionDir(session.sessionDir, session.sessionId);
			lockToRelease?.release();
			if (dirToRemove) {
				try {
					const safeRoot = getSubagentsRoot(runtime.configPath);
					if (isPathInside(safeRoot, dirToRemove) && probeTrustedStorageRoot(safeRoot)) await rm(dirToRemove, { recursive: true, force: true }).catch(() => undefined);
				} catch { /* fail-closed if subagents root cannot be verified */ }
			}
			if (toolsToRestore && runtime.sessionActive && typeof pi.setActiveTools === "function") pi.setActiveTools(toolsToRestore);
			notifyListeners();
			return { stoppedMembers, retainedIntegration: stopped?.retainedIntegration ?? [], pendingIntegration: stopped?.pendingIntegration ?? [], recoveryPaths };
		})();
		endingPromise = run;
		try { return await run; } finally { if (endingPromise === run) endingPromise = undefined; }
	};
	runtime.shutdownHooks.push(async () => { await end("Parent session shut down."); });

	const start = async (ctx: ExtensionContext, options: SwarmTitlePlanInput = {}): Promise<SwarmSnapshot> => {
		lastCtx = ctx;
		if (s.active && s.swarmDir) return options.title !== undefined || options.goal !== undefined || options.threads !== undefined ? setTitleAndPlan(options) : getSnapshot();
		if (startInFlight) return startInFlight;
		const run = (async (): Promise<SwarmSnapshot> => {
			if (endingPromise) await endingPromise;
			if (s.active && s.swarmDir) return getSnapshot();
			ensureSafeSubagentsRoot(runtime.configPath);
			const dir = await createOwnedTempDir(join(getProjectRoot(runtime.configPath, ctx.cwd), "swarm"), SWARM_DIR_PREFIX);
			const lock = acquireDirectoryOccupancyLock(dir, `.active-${process.pid}-swarm.lock`);
			let started = false;
			try {
				s = { ...freshState(), active: true, swarmDir: dir, occupancyLock: lock, channels: { [DEFAULT_CHANNEL]: { creator: "coordinator", createdAt: new Date().toISOString() } } };
				applyTitlePlan(options);
				members.clear(); swarmRunIds.clear();
				await writeFile(join(dir, BOARD_FILE_NAME), "", { flag: "a" });
				await persist.run();
				// Watch the requests folder directly too: Linux inotify does not report writes inside subfolders.
				await mkdir(join(dir, SPAWN_REQUESTS_DIR), { recursive: true, mode: 0o700 });
				for (const [target, matches] of [[dir, (file: string | null) => !file || file === BOARD_FILE_NAME || file === SPAWN_REQUESTS_DIR], [join(dir, SPAWN_REQUESTS_DIR), () => true]] as const) {
					try {
						const w = watch(target, (_e, file) => { if (matches(file)) scheduleReconcile(); });
						w.on("error", () => {});
						w.unref?.();
						watchers.push(w);
					} catch { /* polling via reconcile on posts and settles still works */ }
				}
				generation++; started = true;
				trackProjectCwd(ctx.cwd);
				activateSwarmTools();
				notifyListeners();
				return getSnapshot();
			} finally {
				if (!started) { closeWatcher(); s = freshState(); members.clear(); clearTracking(); lock.release(); await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
			}
		})();
		startInFlight = run;
		try { return await run; } finally { if (startInFlight === run) startInFlight = undefined; }
	};

	const setTitleAndPlan = async (input: SwarmTitlePlanInput): Promise<SwarmSnapshot> => {
		requireActive();
		applyTitlePlan(input);
		await commitState();
		return getSnapshot();
	};

	const createStandingVerifier = (ctx: ExtensionContext, config?: SubagentsConfig): SwarmMemberInternal => {
		let name = "verifier";
		for (let i = 2; members.has(name); i++) name = `verifier-${i}`;
		const resolved = config ? resolveVerifierModel(config, ctx) : undefined;
		return makeMember({
			name, role: "verifier", state: "waiting", cwd: resolve(ctx.cwd, "."), isolation: "shared", explicitIsolation: false,
			channels: [DEFAULT_CHANNEL], brief: STANDING_VERIFIER_BRIEF, createdAt: new Date().toISOString(), autoVerifier: true,
			...(resolved?.ref ? { effectiveModel: resolved.ref } : {}), ...(resolved?.thinkingLevel ? { thinking: resolved.thinkingLevel } : {}),
		});
	};

	const resolveForkSource = (rawFork: string): { name: string; file: string; sessionId: string } => {
		const name = normalizeMemberName(rawFork), source = members.get(name);
		if (!source) throw new Error(`Cannot fork unknown member "@${name}".`);
		if (isActiveState(source.state)) throw new Error(`Cannot fork "@${name}" while it is ${source.state}; wait until it is waiting or failed.`);
		if (source.state === "retired") throw new Error(`Cannot fork retired member "@${name}"; its retained session was removed.`);
		if (!source.sessionDir || !source.sessionId) throw new Error(`Member "@${name}" has no retained session to fork.`);
		const file = findSessionFile(source.sessionDir, source.sessionId);
		if (!file) throw new Error(`Retained session file for "@${name}" is no longer available on disk.`);
		return { name, file, sessionId: source.sessionId };
	};

	const addMember = async (input: SwarmAddMemberInput, ctx: ExtensionContext): Promise<{ members: SwarmMemberView[]; posts: BoardPost[]; failures: string[]; autoVerifier?: SwarmMemberView }> => {
		const dir = requireActive();
		lastCtx = ctx;
		const addGen = generation, role = input.role ?? "worker", brief = input.brief.trim();
		if (!brief) throw new Error("Brief must contain non-whitespace text.");
		const baseName = normalizeMemberName(input.name), baseErr = validateMemberName(baseName);
		if (baseErr) throw new Error(baseErr);

		let specs = [{ name: baseName, briefText: brief }];
		if (input.tasks !== undefined) {
			if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > MAX_CONCURRENT_SUBAGENTS) throw new Error(`tasks must contain between 1 and ${MAX_CONCURRENT_SUBAGENTS} non-empty items.`);
			specs = input.tasks.map((slice, idx) => {
				const trimmed = slice.trim(), name = `${baseName}-${idx + 1}`, err = validateMemberName(name);
				if (!trimmed) throw new Error(`tasks[${idx}] must not be blank.`);
				if (err) throw new Error(err);
				return { name, briefText: `${brief}\n\nSlice ${idx + 1}/${input.tasks!.length}:\n${trimmed}` };
			});
		}
		for (const spec of specs) assertNameFree(spec.name);
		if (role !== "worker" && input.isolation === "worktree") throw new Error(`Member "@${baseName}" has the read-only role "${role}"; worktree isolation is available only for worker members.`);
		const explicitIsolation = role === "worker" && input.isolation !== undefined, isolation: "shared" | "worktree" = role === "worker" ? (input.isolation ?? "worktree") : "shared";
		const requestedChannels = [...new Set((input.channels ?? []).map(normalizeChannelName).filter(Boolean))];
		for (const ch of requestedChannels) {
			parseChannel(ch);
			const meta = s.channels[ch];
			if (!meta) throw new Error(`Unknown channel "#${ch}". Create it first via swarm({ action: "channel", op: "create", channel: "${ch}" }).`);
			if (meta.archived) throw new Error(`Channel "#${ch}" is archived.`);
		}
		const memberChannels = [DEFAULT_CHANNEL, ...requestedChannels.filter((ch) => ch !== DEFAULT_CHANNEL)], primaryChannel = requestedChannels[0] ?? DEFAULT_CHANNEL;

		let validatedModel: string | undefined, validatedThinking: ThinkingLevel | undefined = input.thinking;
		const loadedConfig = await loadConfig(runtime.configPath).catch(() => undefined);
		if (input.model?.trim()) {
			const found = requireModel(ctx, input.model.trim());
			validatedModel = `${found.provider}/${found.id}`;
			if (validatedThinking) validatedThinking = clampThinkingLevel(found, validatedThinking) as ThinkingLevel;
		} else if (role === "verifier" && loadedConfig) {
			const vRoute = resolveVerifierModel(loadedConfig, ctx);
			if (vRoute.unavailableSelectedRef) throw new Error(verifierUnavailableMsg(vRoute.unavailableSelectedRef, vRoute.unavailableReason, ctx));
		}

		const memberCwd = resolve(ctx.cwd, input.cwd ?? "."), fork = input.fork?.trim() ? resolveForkSource(input.fork) : undefined;
		const copiedDirs: string[] = [], created: SwarmMemberInternal[] = [], replacedStanding = new Map<string, SwarmMemberInternal>(), posts: BoardPost[] = [], failures: string[] = [];
		let createdStandingVerifier: SwarmMemberInternal | undefined;
		const postAuthor = input.requestedBy ? normalizeMemberName(input.requestedBy) : "coordinator";

		try {
			const sessionsRoot = join(getProjectRoot(runtime.configPath, memberCwd), "sessions"), nowIso = new Date().toISOString();
			for (const spec of specs) {
				let session: { sessionDir: string; sessionId: string } | undefined;
				if (fork) {
					const sessionDir = await createOwnedTempDir(sessionsRoot, SESSION_DIR_PREFIX);
					copiedDirs.push(sessionDir);
					await copyFile(fork.file, join(sessionDir, basename(fork.file)));
					session = { sessionDir, sessionId: fork.sessionId };
					runtime.retainSession(session);
				}
				// Re-check after the awaits above: a concurrent add (helper request, escalation) may have taken the name.
				assertNameFree(spec.name);
				const existing = members.get(spec.name);
				if (isIdleStandingVerifier(existing)) replacedStanding.set(spec.name, existing!);
				const member = makeMember({
					name: spec.name, role, state: "queued", cwd: memberCwd, isolation, explicitIsolation, channels: [...memberChannels],
					brief: spec.briefText, createdAt: existing?.createdAt ?? nowIso, modelOverride: validatedModel, effectiveModel: validatedModel,
					thinking: validatedThinking, autoVerifier: false, ...(input.isHelper ? { isHelper: true } : {}), ...(input.requestedBy ? { requestedBy: postAuthor } : {}), ...(session ?? {}),
				});
				members.set(member.name, member);
				if (session) syncMemberSessionTracking(member);
				created.push(member);
			}
			// Register standing verifier before launching workers so Turn-1 prompts know its @name.
			if (role !== "verifier" && !liveMembers().some(isVerifierMember)) {
				createdStandingVerifier = createStandingVerifier(ctx, loadedConfig);
				members.set(createdStandingVerifier.name, createdStandingVerifier);
			}
			trackProjectCwd(memberCwd);
			s.done = false;
			await persist.run();
			await withBoardSync(async () => {
				if (!s.active || s.swarmDir !== dir || generation !== addGen) return;
				await reconcileBoardInternal();
				for (const member of created) {
					const post = await appendBoardPost(dir, { from: postAuthor, text: `@${member.name} ${member.brief}`, channel: primaryChannel });
					posts.push(post);
					if (postAuthor === "coordinator") await syncOwnPost(dir, post);
					else {
						await reconcileGapBefore(dir, post.seq);
						const requester = members.get(postAuthor);
						if (requester && post.seq > requester.lastPostSeq) requester.lastPostSeq = post.seq;
					}
					member.lastReadSeq = member.lastMentionedSeq = post.seq;
				}
			});
			await commitState();
		} catch (error) {
			for (const m of created) {
				const prior = replacedStanding.get(m.name);
				if (prior) members.set(m.name, prior); else members.delete(m.name);
				if (m.trackedSessionPath) runtime.swarmSessions.delete(m.trackedSessionPath);
			}
			if (createdStandingVerifier) members.delete(createdStandingVerifier.name);
			for (const copyDir of copiedDirs) { runtime.sessionDirs.delete(copyDir); await rm(copyDir, { recursive: true, force: true }).catch(() => undefined); }
			await persist.run();
			throw error;
		}
		for (let i = 0; i < created.length && s.active && generation === addGen; i++) {
			const member = created[i]!;
			try {
				const outcome = await wakeMember(member, { initialPost: posts[i], forkedFrom: fork?.name, ctx, allowFromQueued: true });
				if (!outcome.started && outcome.error) failures.push(`@${member.name}: ${outcome.error}`);
			} catch (error) { member.state = "failed"; member.lastError = errorMessage(error); failures.push(`@${member.name}: ${member.lastError}`); }
		}
		await commitState();
		return { members: created.map(toMemberView), posts, failures, ...(createdStandingVerifier ? { autoVerifier: toMemberView(createdStandingVerifier) } : {}) };
	};

	const switchMemberModel = async (input: SwarmModelSwitchInput, ctx: ExtensionContext): Promise<SwarmMemberView> => {
		requireActive();
		lastCtx = ctx;
		const member = requireMember(input.name);
		if (member.state !== "waiting" && member.state !== "failed") throw new Error(`Cannot switch model for "@${member.name}" while it is ${member.state}; wait until it is waiting or failed.`);
		const models = availableModelsInScope(ctx), trimmed = input.model?.trim();
		let modelObj = ctx.model;
		if (trimmed) {
			const found = requireModel(ctx, trimmed, models);
			member.modelOverride = member.effectiveModel = `${found.provider}/${found.id}`;
			modelObj = found;
		} else if (input.model !== undefined || input.thinking === undefined) member.modelOverride = member.effectiveModel = undefined;
		else if (member.modelOverride) modelObj = findModelByRef(models, member.modelOverride) ?? ctx.model;
		if (input.thinking !== undefined) member.thinking = modelObj ? (clampThinkingLevel(modelObj, input.thinking) as ThinkingLevel) : input.thinking;
		else if (input.model === undefined || !trimmed) member.thinking = undefined;
		else if (member.thinking && modelObj) member.thinking = clampThinkingLevel(modelObj, member.thinking) as ThinkingLevel;
		await commitState();
		if (input.resume) await postAsCoordinator(`@${member.name} Switched model to ${member.modelOverride ?? "role default"}${member.thinking ? ` (thinking ${member.thinking})` : ""}; resume your task.`, primaryChannelFor(member.channels, s.channels), ctx);
		return toMemberView(member);
	};

	const retireMember = async (name: string): Promise<SwarmMemberView> => {
		requireActive();
		const member = requireMember(name);
		if (member.state === "retired") return toMemberView(member);
		if (isVerifierMember(member)) {
			const remaining = liveMembers().filter((m) => m !== member);
			if (remaining.length && !remaining.some(isVerifierMember)) throw new Error(`A swarm must keep a verifier: "@${member.name}" is the only one left. Add another verifier before retiring it.`);
		}
		const { activeRunId, runId } = member;
		Object.assign(member, { state: "retired", pendingWake: false, deferredWakePosts: [], activeRunId: undefined });
		if (activeRunId !== undefined && runtime.sessionActive) await stopThreads(runtime, [activeRunId], `Swarm member @${member.name} retired.`).catch(() => undefined);
		if (runId !== undefined) monitor.removeRun(runId);
		if (member.sessionDir) { cleanupSessionDir(member.sessionDir, member.sessionId); member.sessionDir = member.sessionId = undefined; }
		syncMemberSessionTracking(member);
		await commitState();
		return toMemberView(member);
	};

	const channelOp = async (input: SwarmChannelOpInput): Promise<string> => {
		requireActive();
		if (input.op === "list") {
			return Object.entries(s.channels).map(([chName, meta]) => {
				const subs = liveMembers().filter((m) => m.channels.includes(chName)).map((m) => `@${m.name}`);
				const flags = [meta.archived ? "archived" : undefined, meta.topic].filter(Boolean).join(" · ");
				return `#${chName}${flags ? ` (${flags})` : ""} — subscribers: ${subs.length ? subs.join(", ") : "none"}`;
			}).join("\n");
		}
		const channel = parseChannel(input.channel ?? "");
		let message: string;
		if (input.op === "create") {
			if (s.channels[channel]) throw new Error(`Channel "#${channel}" already exists.`);
			const topic = input.topic?.trim();
			s.channels[channel] = { ...(topic ? { topic } : {}), creator: "coordinator", createdAt: new Date().toISOString() };
			message = `Created channel #${channel}${topic ? ` — ${topic}` : ""}.`;
		} else {
			const meta = s.channels[channel];
			if (!meta) throw new Error(`Unknown channel "#${channel}".`);
			if (input.op === "archive") {
				if (channel === DEFAULT_CHANNEL) throw new Error("Cannot archive #main.");
				meta.archived = true;
				message = `Archived channel #${channel}.`;
			} else if (input.op === "subscribe" || input.op === "unsubscribe") {
				const member = requireMember(input.name ?? "");
				if (member.state === "retired") throw new Error(`Member "@${member.name}" is retired.`);
				if (input.op === "subscribe") {
					if (meta.archived) throw new Error(`Cannot subscribe to archived channel "#${channel}".`);
					if (!member.channels.includes(channel)) member.channels.push(channel);
					message = `Subscribed @${member.name} to #${channel}.`;
				} else {
					if (channel === DEFAULT_CHANNEL) throw new Error("Cannot unsubscribe from #main.");
					member.channels = member.channels.filter((ch) => ch !== channel);
					message = `Unsubscribed @${member.name} from #${channel}.`;
				}
			} else throw new Error(`Unsupported channel op: ${String(input.op)}`);
		}
		await commitState();
		return message;
	};

	const listModels = (ctx: ExtensionContext, options: { all?: boolean } = {}): string => {
		const inScope = availableModelsInScope(ctx), mainRef = currentModelRef(ctx), inScopeRefs = new Set(inScope.map((m) => `${m.provider}/${m.id}`));
		const formatRow = (model: (typeof inScope)[number], outOfScope = false): string => {
			const ref = `${model.provider}/${model.id}`, levels = supportedThinkingLevels(model), ctxWin = formatContextWindow(model.contextWindow);
			const tags = [ref === mainRef ? "main" : undefined, outOfScope ? "outside /scoped-models" : undefined].filter(Boolean);
			const meta = [levels.length ? `thinking: ${levels.join("/")}` : undefined, ctxWin ? `ctx ${ctxWin}` : undefined, tags.length ? `[${tags.join(", ")}]` : undefined].filter(Boolean);
			return `- ${ref}${meta.length ? ` · ${meta.join(" · ")}` : ""}`;
		};
		const lines = inScope.length ? [`Selectable models (${inScope.length}):`, ...inScope.map((m) => formatRow(m))] : ["No selectable models are currently available in this session."];
		if (options.all) {
			const extras = ctx.modelRegistry.getAvailable().filter((m) => !inScopeRefs.has(`${m.provider}/${m.id}`));
			if (extras.length) lines.push("", `Out-of-scope registry models (${extras.length}):`, ...extras.map((m) => formatRow(m, true)));
		}
		return lines.join("\n");
	};

	const getUnverifiedWorkerReason = (): string | undefined => {
		const live = liveMembers(), workers = live.filter((m) => m.role === "worker" && (m.runId !== undefined || m.lastPostSeq > 0));
		if (!workers.length) return undefined;
		const latestWorker = Math.max(0, ...workers.map((w) => w.lastPostSeq)), verifiers = live.filter(isVerifierMember);
		const latestVerifier = Math.max(0, ...verifiers.map((v) => v.lastPostSeq));
		if (latestVerifier > 0 && (latestWorker === 0 || latestVerifier >= latestWorker)) return undefined;
		const target = verifiers[0] ? `@${verifiers[0].name}` : "@verifier";
		return `Worker deliverables have not been reviewed by ${target} yet. Tag ${target} via swarm_post to verify inside the Swarm before ending, or pass force: true to end without verification.`;
	};
	const postAsCoordinator = async (text: string, channel?: string, ctx?: ExtensionContext, options?: { noWake?: boolean }) => {
		const dir = requireActive(), trimmed = text.trim();
		if (ctx) lastCtx = ctx;
		if (!trimmed) throw new Error("Post text must not be empty.");
		const targetChannel = channel?.trim() ? parseChannel(channel) : DEFAULT_CHANNEL, meta = s.channels[targetChannel];
		if (!meta) throw new Error(`Unknown channel "#${targetChannel}".`);
		if (meta.archived) throw new Error(`Channel "#${targetChannel}" is archived and read-only.`);
		let post!: BoardPost, wokeMembers: string[] = [], queuedMembers: string[] = [], markedDone = false;
		const warnings: string[] = [];
		await withBoardSync(async () => {
			await reconcileBoardInternal();
			post = await appendBoardPost(dir, { from: "coordinator", text: trimmed, channel: targetChannel });
			await syncOwnPost(dir, post);
			s.lastStallAlertKey = undefined;
			warnings.push(...findInvalidMentionWarnings(post, { members: [...members.values()], channels: s.channels }));
			const hasMentions = post.all || post.mentions.length > 0 || post.channelMentions.length > 0;
			if (/\[done\]/iu.test(post.text) && !hasMentions) {
				s.done = markedDone = true;
				const unverified = getUnverifiedWorkerReason();
				if (unverified) warnings.push(unverified);
				await persist.run();
			} else if (s.done && hasMentions && !options?.noWake) { s.done = false; await persist.run(); }
			if (!options?.noWake) ({ wokeMembers, queuedMembers } = await routePosts([post], ctx));
			else notifyListeners();
		});
		return { post, wokeMembers, queuedMembers, markedDone, warnings };
	};
	const readAsCoordinator = async (opts: Pick<ReadBoardOptions, "since" | "seqs" | "channel" | "from" | "limit" | "tail"> = {}): Promise<ReadBoardResult> => {
		const dir = requireActive(), channel = opts.channel ? normalizeChannelName(opts.channel) : undefined, from = opts.from ? normalizeMemberName(opts.from) : undefined;
		const res = await readBoard(dir, { ...opts, channel, from });
		if (res.head > s.boardHead) s.boardHead = res.head;
		if (!opts.seqs?.length && (!channel || channel === "*") && !from && !opts.tail) { s.coordinatorLastReadSeq = Math.max(s.coordinatorLastReadSeq, Math.min(res.lastReturnedSeq, res.head)); notifyListeners(); }
		return res;
	};

	const formatCompactStatus = (): string => {
		const snap = getSnapshot();
		if (!snap.active) return "Swarm mode is not active.";
		const { working, waiting, failed } = countSwarmMemberStates(snap.members);
		const threadLines = snap.threads.length
			? ["Threads:", ...snap.threads.map((t) => `- ${t.id}${t.status ? ` [${t.status}]` : ""} ${formatTaskSummary(t.title, 80, false)}${t.members.length ? ` (${t.members.map((m) => `@${m}`).join(", ")})` : ""}`)]
			: [];
		const roster = snap.members.map((m) => {
			const thread = m.runId !== undefined ? runtime.threads.get(m.runId) : undefined;
			const wt = m.isolation === "worktree" && thread?.lastResult ? formatWorktreeStatus(thread.lastResult.integrationStatus, thread.lastResult.integrationApplied) : undefined;
			return `- ${[`@${m.name} [${m.role}] ${m.state}`, m.model, m.thinking ? `think:${m.thinking}` : undefined, wt, m.channels.map((c) => `#${c}`).join(","), `read:#${m.lastReadSeq} post:#${m.lastPostSeq}`, m.deferredPosts ? `${m.deferredPosts} held` : undefined, m.activity ? `(${m.activity})` : undefined, m.lastError ? `err: ${formatTaskSummary(m.lastError, 80, false)}` : undefined].filter(Boolean).join(" · ")}`;
		});
		return [
			`Swarm: ${snap.title}${snap.done ? " [done]" : ""} | board #${snap.head} (${snap.unreadByCoordinator} unread) | ${working} working · ${waiting} waiting${failed ? ` · ${failed} failed` : ""}`,
			...(snap.goal ? [`Goal: ${formatTaskSummary(snap.goal, 200, false)}`] : []), ...threadLines,
			`Channels: ${Object.entries(snap.channels).map(([c, meta]) => `#${c}${meta.archived ? " (archived)" : ""}`).join(", ")}`,
			...(roster.length ? roster : ["- (no members yet)"]),
		].join("\n");
	};

	const formatMemberStatus = async (memberName: string): Promise<string> => {
		const member = requireMember(memberName), view = toMemberView(member);
		const thread = member.runId !== undefined ? runtime.threads.get(member.runId) : undefined;
		const runView = member.runId !== undefined ? monitor.findRun(member.runId) : undefined;
		const elapsed = member.runId !== undefined ? (monitor.getElapsedMs(member.runId) ?? thread?.elapsedMs ?? 0) : 0;
		const lr = thread?.lastResult, wt = lr?.integrationStatus ? formatWorktreeStatus(lr.integrationStatus, lr.integrationApplied) : undefined;
		const trail = [...(runView?.recentActivity ?? [])], liveAct = runView?.activity ?? view.activity;
		if (liveAct && trail.at(-1) !== liveAct) trail.push(liveAct);
		const recent = s.swarmDir ? (await readBoard(s.swarmDir, { from: member.name, tail: 5, limit: 5 })).posts : [];
		return [
			`@${view.name} [${view.role}] · ${view.state}${elapsed > 0 ? ` · ${formatDuration(elapsed)}` : ""}`,
			`  model: ${view.model ?? "role default"}${view.thinking ? ` · thinking ${view.thinking}` : ""}`,
			`  isolation: ${view.isolation} · channels: ${view.channels.map((c) => `#${c}`).join(", ")} · cwd: ${view.cwd}`,
			`  board: read #${view.lastReadSeq} · last post #${view.lastPostSeq} · unread ${view.unread}${view.deferredPosts ? ` · ${view.deferredPosts} held until worktree apply` : ""}`,
			`  session: ${member.sessionDir && member.sessionId ? "retained" : "none"}${member.requestedBy ? ` · helper for @${member.requestedBy}` : ""}`,
			...(wt ? [`  worktree: ${wt}`] : []),
			...(lr?.integrationWorktreePath ? [`  recovery worktree: ${lr.integrationWorktreePath}`] : []),
			...(lr?.integrationPatchPath ? [`  recovery patch: ${lr.integrationPatchPath}`] : []),
			...(trail.length ? [`  activity: ${trail.slice(-5).join(" · ")}`] : []),
			...(view.lastError ? [`  error: ${formatTaskSummary(view.lastError, 240, false)}`] : []),
			...(recent.length ? ["  recent posts:", ...recent.map((p) => `    ${formatTaskSummary(formatBoardPost(p), 160, false)}`)] : []),
		].join("\n");
	};

	return {
		isActive: () => s.active, getSwarmDir: () => s.swarmDir, getSnapshot, getUnverifiedWorkerReason,
		getCoordinatorGuardInfo: () => {
			if (!s.active) return { active: false, verifiers: [], workers: [] };
			const live = liveMembers();
			return { active: true, verifiers: live.filter(isVerifierMember).map((m) => m.name), workers: live.filter((m) => m.role === "worker").map((m) => m.name) };
		},
		subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		setContext: (ctx) => { lastCtx = ctx; },
		start, end, setTitleAndPlan, addMember, switchMemberModel, retireMember, channelOp,
		listModels, postAsCoordinator, readAsCoordinator, formatCompactStatus, reconcileBoard: () => reconcile.run(),
		status: async (name?: string) => { requireActive(); await reconcile.run(); return { snapshot: getSnapshot(), text: name?.trim() ? await formatMemberStatus(name) : formatCompactStatus() }; },
	};
}
