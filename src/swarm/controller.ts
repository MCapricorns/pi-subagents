/**
 * Swarm mode controller: owns the ephemeral temp directory, occupancy lock,
 * live fs.watch board reconciliation, @mention / @#channel / @all wakeups,
 * member lifecycle (add, shard, fork, model switch, retire), active tool
 * swapping, and deterministic zero-token stall detection.
 */

import { watch, type FSWatcher } from "node:fs";
import { copyFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage, loadConfig, type ThinkingLevel } from "../configuration/config.ts";
import { availableModelsInScope, findModelByRef, unavailableModelHint } from "../configuration/models.ts";
import { loadBuiltinAgents } from "../delegation/agents.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import {
	ensureSafeSubagentsRoot,
	findSessionFile,
	getProjectRoot,
	getResultError,
	getSubagentsRoot,
	isFailedResult,
	removeSessionArtifact,
	type SingleResult,
} from "../execution/spawn.ts";
import {
	acquireDirectoryOccupancyLock,
	createOwnedTempDir,
	probeTrustedStorageRoot,
	SESSION_DIR_PREFIX,
	SWARM_DIR_PREFIX,
	type DirectoryOccupancyLock,
} from "../isolation/temp-hygiene.ts";
import { isPathInside } from "../isolation/worktree.ts";
import type { DispatchCore } from "../lifecycle/dispatch-core.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { stopThreads } from "../lifecycle/stop.ts";
import { formatTaskSummary, monitor } from "../presentation/monitor.ts";
import {
	appendBoardPost,
	BOARD_FILE_NAME,
	DEFAULT_CHANNEL,
	formatBoardPage,
	formatBoardPost,
	matchesMemberTarget,
	readAllBoardPostsSince,
	readBoard,
	SWARM_ALL_TOOL_NAMES,
	SWARM_CHILD_TOOL_NAMES,
	validateChannelName,
	validateMemberName,
	writeMembersState,
	writePlanState,
	type BoardPost,
	type ReadBoardOptions,
	type ReadBoardResult,
	type SwarmChannelRecord,
	type SwarmMemberRecord,
	type SwarmMemberRole,
	type SwarmMembersState,
	type SwarmMemberStatus,
	type SwarmPlanState,
	type SwarmPlanThread,
} from "./board.ts";
import { buildSwarmWorkerPrompt } from "./prompt.ts";

const SWARM_MEMBER_EXTENSION_PATH = fileURLToPath(new URL("./member-extension.ts", import.meta.url));
const NORMAL_SUBAGENT_TOOLS = new Set(["subagent", "subagent_status", "subagent_message"]);
const WATCH_DEBOUNCE_MS = 60;

/** Brief of the standing verifier that keeps every swarm honest. */
const STANDING_VERIFIER_BRIEF = [
	"You are the swarm's nitpicking verifier. Stay read-only: never edit files or run mutating commands.",
	"Review each author's delivered work against its brief: hunt for defects, unverified claims, missing checks, and edge cases.",
	"Cite evidence (paths, #seq posts, command output) and tag the author with the exact fix required; approve only when the evidence holds.",
].join("\n");

/** Shared answer for every tool that needs Swarm mode while it is off. */
export const SWARM_INACTIVE_HINT = 'Swarm mode is not active. A `subagent` fan-out of 3+ runs starts it automatically; call swarm({ action: "start", title, goal }) to set up the board first, or ask the user to run /swarm <goal>.';

interface SwarmMemberInternal extends SwarmMemberRecord {
	/** Explicitly configured per-member model override (undefined = follow role config). */
	modelOverride?: string;
	/** Effective model reported by the latest attempt or override. */
	effectiveModel?: string;
	/** Explicitly requested isolation (false = automatic worktree with shared fallback). */
	explicitIsolation: boolean;
	sessionId?: string;
	sessionDir?: string;
	pendingWake: boolean;
	lastMentionedSeq: number;
	activeRunId?: number;
	failureAlertedRunId?: number;
	/** Never-run standing verifier auto-added to keep the mandatory reviewer. */
	autoVerifier?: boolean;
}

interface SwarmMemberView {
	name: string;
	role: SwarmMemberRole;
	state: SwarmMemberStatus;
	cwd: string;
	isolation: "shared" | "worktree";
	channels: string[];
	model?: string;
	thinking?: ThinkingLevel;
	brief: string;
	lastReadSeq: number;
	lastPostSeq: number;
	unread: number;
	runId?: number;
	activity?: string;
	lastError?: string;
}

export interface SwarmSnapshot {
	active: boolean;
	swarmDir?: string;
	title: string;
	goal?: string;
	done: boolean;
	head: number;
	coordinatorLastReadSeq: number;
	unreadByCoordinator: number;
	channels: Record<string, SwarmChannelRecord>;
	members: SwarmMemberView[];
	plan?: SwarmPlanState;
}

interface SwarmTitlePlanInput {
	title?: string;
	goal?: string;
	threads?: SwarmPlanThread[];
}

interface SwarmAddMemberInput {
	name: string;
	role?: SwarmMemberRole;
	brief: string;
	tasks?: string[];
	cwd?: string;
	isolation?: "shared" | "worktree";
	channels?: string[];
	fork?: string;
	model?: string;
	thinking?: ThinkingLevel;
}

interface SwarmModelSwitchInput {
	name: string;
	model?: string;
	thinking?: ThinkingLevel;
}

interface SwarmChannelOpInput {
	op: "create" | "subscribe" | "unsubscribe" | "list" | "archive";
	channel?: string;
	topic?: string;
	name?: string;
}

export interface SwarmController {
	isActive(): boolean;
	getSwarmDir(): string | undefined;
	getSnapshot(): SwarmSnapshot;
	subscribe(listener: () => void): () => void;
	setContext(ctx: ExtensionContext): void;
	start(ctx: ExtensionContext, options?: { title?: string; goal?: string; threads?: SwarmPlanThread[] }): Promise<SwarmSnapshot>;
	end(reason?: string): Promise<void>;
	setTitleAndPlan(input: SwarmTitlePlanInput): Promise<SwarmSnapshot>;
	addMember(input: SwarmAddMemberInput, ctx: ExtensionContext): Promise<{ members: SwarmMemberView[]; posts: BoardPost[]; failures: string[]; autoVerifier?: SwarmMemberView }>;
	switchMemberModel(input: SwarmModelSwitchInput, ctx: ExtensionContext): Promise<SwarmMemberView>;
	retireMember(name: string): Promise<SwarmMemberView>;
	channelOp(input: SwarmChannelOpInput): Promise<string>;
	postAsCoordinator(text: string, channel?: string, ctx?: ExtensionContext): Promise<{
		post: BoardPost;
		wokeMembers: string[];
		queuedMembers: string[];
		markedDone: boolean;
	}>;
	readAsCoordinator(opts?: Pick<ReadBoardOptions, "since" | "seqs" | "channel" | "limit">): Promise<ReadBoardResult>;
	status(): Promise<{ snapshot: SwarmSnapshot; text: string }>;
	formatCompactStatus(): string;
	reconcileBoard(): Promise<void>;
}

function deriveTitle(goal: string): string {
	const cleaned = goal.replace(/\s+/gu, " ").trim();
	if (!cleaned) return "Swarm";
	return formatTaskSummary(cleaned, 48, false);
}

function primaryChannelFor(channels: readonly string[]): string {
	return channels.find((ch) => ch !== DEFAULT_CHANNEL) ?? DEFAULT_CHANNEL;
}

function formatCoordinatorWake(posts: readonly BoardPost[], head: number): string {
	const header = "Swarm board update (" + posts.length + " message" + (posts.length === 1 ? "" : "s") + ", head #" + head + "):";
	const lines = posts.map(formatBoardPost);
	return [header, ...lines].join("\n");
}

function buildWakeupPrompt(options: {
	member: SwarmMemberInternal;
	initialPost?: BoardPost;
	page?: ReadBoardResult;
	forkedFrom?: string;
}): string {
	const { member, initialPost, page, forkedFrom } = options;
	const lines: string[] = [];
	if (initialPost) {
		lines.push(
			forkedFrom
				? "You have joined the swarm as @" + member.name + " (forked from @" + forkedFrom + "'s retained session). Here is your assignment from the board:"
				: "You have joined the swarm as @" + member.name + ". Here is your assignment from the board:",
		);
		lines.push("", formatBoardPost(initialPost));
	} else if (page && page.posts.length > 0) {
		lines.push("New swarm board messages addressing @" + member.name + ":", "", formatBoardPage(page));
	} else {
		lines.push("You were woken on the swarm board as @" + member.name + ". Call swarm_board({ since: " + member.lastReadSeq + " }) to check for updates.");
	}
	lines.push(
		"",
		"Complete your step and post your result or handoff via swarm_post before ending your turn. Prefix final deliverables with [done] and tag only the next actor(s) (e.g. @verifier or @coordinator).",
	);
	return lines.join("\n");
}

export function createSwarmController(
	pi: ExtensionAPI,
	runtime: SubagentRuntime,
	dispatchCore: Pick<DispatchCore, "setEnvironment" | "startBackground">,
): SwarmController {
	let active = false;
	let swarmDir: string | undefined;
	let occupancyLock: DirectoryOccupancyLock | undefined;
	let watcher: FSWatcher | undefined;
	let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
	let endingPromise: Promise<void> | undefined;

	let title = "Swarm";
	let goal: string | undefined;
	let done = false;
	let channels: Record<string, SwarmChannelRecord> = {};
	const members = new Map<string, SwarmMemberInternal>();
	let plan: SwarmPlanState | undefined;

	let boardHead = 0;
	let coordinatorLastReadSeq = 0;
	let processedBoardSeq = 0;
	let lastCoordinatorWakeSeq = 0;
	let lastStallAlertKey: string | undefined;
	let savedActiveTools: string[] | undefined;
	let lastCtx: ExtensionContext | undefined;

	let reconcileInFlight: Promise<void> | undefined;
	let reconcilePending = false;
	let persistInFlight: Promise<void> | undefined;
	let persistPending = false;
	/** Bumped on every start/end so in-flight async work can detect a finished generation. */
	let generation = 0;
	let endedGeneration = -1;
	let startInFlight: Promise<SwarmSnapshot> | undefined;

	const listeners = new Set<() => void>();

	const notifyListeners = (): void => {
		for (const listener of [...listeners]) {
			try {
				listener();
			} catch {
				/* TUI listener errors must not disrupt controller state */
			}
		}
	};

	const toMemberRecord = (member: SwarmMemberInternal): SwarmMemberRecord => ({
		name: member.name,
		role: member.role,
		state: member.state,
		cwd: member.cwd,
		isolation: member.isolation,
		channels: [...member.channels],
		...(member.effectiveModel ?? member.modelOverride ? { model: member.effectiveModel ?? member.modelOverride } : {}),
		...(member.thinking ? { thinking: member.thinking } : {}),
		brief: member.brief,
		lastReadSeq: member.lastReadSeq,
		lastPostSeq: member.lastPostSeq,
		createdAt: member.createdAt,
		...(member.runId !== undefined ? { runId: member.runId } : {}),
		...(member.lastError ? { lastError: member.lastError } : {}),
	});

	const toMemberView = (member: SwarmMemberInternal): SwarmMemberView => {
		const run = member.activeRunId !== undefined ? monitor.findRun(member.activeRunId) : undefined;
		return {
			name: member.name,
			role: member.role,
			state: member.state,
			cwd: member.cwd,
			isolation: member.isolation,
			channels: [...member.channels],
			...(member.modelOverride ?? member.effectiveModel ? { model: member.modelOverride ?? member.effectiveModel } : {}),
			...(member.thinking ? { thinking: member.thinking } : {}),
			brief: member.brief,
			lastReadSeq: member.lastReadSeq,
			lastPostSeq: member.lastPostSeq,
			unread: Math.max(0, boardHead - member.lastReadSeq),
			...(member.runId !== undefined ? { runId: member.runId } : {}),
			...(run?.activity ? { activity: run.activity } : {}),
			...(member.lastError ? { lastError: member.lastError } : {}),
		};
	};

	const writeCurrentMembers = async (): Promise<void> => {
		if (!active || !swarmDir) return;
		const dir = swarmDir;
		const serializedMembers: Record<string, SwarmMemberRecord> = {};
		for (const [name, member] of members.entries()) {
			serializedMembers[name] = toMemberRecord(member);
		}
		const state: SwarmMembersState = {
			title,
			...(goal ? { goal } : {}),
			...(done ? { done } : {}),
			channels: { ...channels },
			members: serializedMembers,
		};
		try {
			await writeMembersState(dir, state);
		} catch {
			/* best-effort persistence */
		}
	};

	/** Coalesced single-flight persistence for members.json so concurrent wakeups
	 * never race atomic rename on Windows or overwrite newer state with older snapshots. */
	const persistMembers = async (): Promise<void> => {
		if (!active || !swarmDir) return;
		if (persistInFlight) {
			persistPending = true;
			await persistInFlight;
			return;
		}
		const run = (async () => {
			do {
				persistPending = false;
				await writeCurrentMembers();
			} while (persistPending && active && swarmDir);
		})();
		persistInFlight = run;
		try {
			await run;
		} finally {
			if (persistInFlight === run) persistInFlight = undefined;
		}
	};

	const getSnapshot = (): SwarmSnapshot => ({
		active,
		...(swarmDir ? { swarmDir } : {}),
		title,
		...(goal ? { goal } : {}),
		done,
		head: boardHead,
		coordinatorLastReadSeq,
		unreadByCoordinator: Math.max(0, boardHead - coordinatorLastReadSeq),
		channels: Object.fromEntries(
			Object.entries(channels).map(([name, record]) => [name, { ...record }]),
		),
		members: [...members.values()].map(toMemberView),
		...(plan ? { plan: { ...(plan.goal ? { goal: { ...plan.goal } } : {}), threads: plan.threads.map((t) => ({ ...t, members: [...t.members] })) } } : {}),
	});

	const hasActiveMember = (): boolean => {
		for (const member of members.values()) {
			if (member.state === "working" || member.state === "queued") return true;
		}
		return false;
	};

	const sendCoordinatorNotice = (customType: "swarm-wake" | "swarm-stall", content: string, details: Record<string, unknown>): void => {
		if (!active || !runtime.sessionActive) return;
		pi.sendMessage({
			customType,
			content,
			display: true,
			details,
		}, { deliverAs: "steer", triggerTurn: true });
	};

	const checkStallOrIdle = (settledMember?: SwarmMemberInternal, settledResult?: SingleResult): void => {
		if (!active || !runtime.sessionActive || done) return;
		if (hasActiveMember()) return;

		const failedMember = settledMember && (settledMember.state === "failed" || (settledResult && isFailedResult(settledResult)))
			? settledMember
			: [...members.values()].find((m) => m.state === "failed" && m.failureAlertedRunId !== (m.runId ?? -1));
		if (failedMember) {
			const detail = (settledMember === failedMember && settledResult ? getResultError(settledResult) : undefined)
				?? failedMember.lastError
				?? "Member run failed.";
			const alertKey = "failed:" + boardHead + ":" + failedMember.name + ":" + (failedMember.runId ?? 0);
			if (lastStallAlertKey !== alertKey) {
				lastStallAlertKey = alertKey;
				failedMember.failureAlertedRunId = failedMember.runId ?? -1;
				sendCoordinatorNotice(
					"swarm-stall",
					"Swarm member @" + failedMember.name + " failed: " + detail
						+ '. Use swarm({ action: "model", name: "' + failedMember.name + '", model: "..." }) to switch models or post @' + failedMember.name + " to retry.",
					{ kind: "failed", head: boardHead, member: failedMember.name },
				);
			}
			return;
		}

		const seenByCoordinator = Math.max(coordinatorLastReadSeq, lastCoordinatorWakeSeq);
		if (boardHead > seenByCoordinator) {
			const firstUnread = seenByCoordinator + 1;
			const alertKey = "unread:" + boardHead;
			if (lastStallAlertKey !== alertKey) {
				lastStallAlertKey = alertKey;
				sendCoordinatorNotice(
					"swarm-stall",
					"[stall] All swarm members are idle; unread board posts #" + firstUnread + "..#" + boardHead + " await coordinator review.",
					{ kind: "unread", head: boardHead, firstUnread },
				);
			}
			return;
		}

		const silentCandidates = settledMember
			? [settledMember, ...[...members.values()].filter((m) => m !== settledMember)]
			: [...members.values()];
		const silent = silentCandidates.find((m) => m.state === "waiting" && m.lastMentionedSeq > m.lastPostSeq);
		if (silent) {
			const alertKey = "silent:" + boardHead + ":" + silent.name + ":" + silent.lastMentionedSeq;
			if (lastStallAlertKey !== alertKey) {
				lastStallAlertKey = alertKey;
				const lastPostText = silent.lastPostSeq > 0 ? "#" + silent.lastPostSeq : "none";
				sendCoordinatorNotice(
					"swarm-stall",
					"[stall] @" + silent.name + " finished without posting to the board (last post: " + lastPostText
						+ '); inspect with swarm({ action: "status" }) or re-prompt via swarm_post.',
					{ kind: "silent", head: boardHead, member: silent.name },
				);
			}
		}
	};

	const wakeMember = async (
		member: SwarmMemberInternal,
		options: { initialPost?: BoardPost; forkedFrom?: string; ctx?: ExtensionContext; allowFromQueued?: boolean } = {},
	): Promise<{ started: boolean; error?: string }> => {
		if (!active || !swarmDir || !runtime.sessionActive || member.state === "retired") {
			return { started: false, error: "Member @" + member.name + " is not active." };
		}
		if (member.state === "working" || (member.state === "queued" && !options.allowFromQueued)) {
			member.pendingWake = true;
			return { started: false };
		}
		const effectiveCtx = options.ctx ?? lastCtx;
		if (!effectiveCtx) {
			return { started: false, error: "Swarm dispatch context is unavailable." };
		}
		lastCtx = effectiveCtx;
		const wakeGeneration = generation;
		const wakeDir = swarmDir;
		const stale = (): boolean => !active || generation !== wakeGeneration || swarmDir !== wakeDir || member.state === "retired";

		let page: ReadBoardResult | undefined;
		if (!options.initialPost) {
			page = await readBoard(swarmDir, {
				since: member.lastReadSeq,
				memberName: member.name,
				memberChannels: member.channels,
			});
			member.lastReadSeq = Math.max(member.lastReadSeq, page.lastReturnedSeq);
		}

		member.state = "working";
		member.pendingWake = false;
		member.lastError = undefined;
		lastStallAlertKey = undefined;
		await persistMembers();
		notifyListeners();

		let config;
		try {
			config = await loadConfig(runtime.configPath);
		} catch (error) {
			if (stale()) return { started: false, error: "Swarm ended before @" + member.name + " could start." };
			const msg = errorMessage(error);
			member.state = "failed";
			member.lastError = msg;
			await persistMembers();
			notifyListeners();
			checkStallOrIdle(member);
			return { started: false, error: msg };
		}
		if (stale()) return { started: false, error: "Swarm ended before @" + member.name + " could start." };
		dispatchCore.setEnvironment({ ctx: effectiveCtx, config, agents: loadBuiltinAgents() });

		const resumeFile = member.sessionDir && member.sessionId
			? findSessionFile(member.sessionDir, member.sessionId)
			: undefined;
		const primaryChannel = primaryChannelFor(member.channels);
		const wakeupPrompt = buildWakeupPrompt({
			member,
			initialPost: options.initialPost,
			page,
			forkedFrom: options.forkedFrom,
		});

		const result = await dispatchCore.startBackground(
			member.role === "worker" ? "worker" : "researcher",
			member.brief,
			member.cwd,
			member.role === "worker" ? member.isolation : "shared",
			{
				deliveryRoute: "background",
				automaticIsolation: member.role === "worker" && !member.explicitIsolation,
				...(resumeFile && member.sessionId && member.sessionDir
					? { resumeSession: { sessionId: member.sessionId, sessionDir: member.sessionDir } }
					: {}),
				stdinText: wakeupPrompt,
				systemPromptSuffix: buildSwarmWorkerPrompt({
					memberName: member.name,
					role: member.role,
					channels: member.channels,
					primaryChannel,
					title,
				}),
				extraExtensions: [SWARM_MEMBER_EXTENSION_PATH],
				extraToolNames: [...SWARM_CHILD_TOOL_NAMES],
				env: {
					PI_SWARM_DIR: swarmDir,
					PI_SWARM_MEMBER: member.name,
					PI_SWARM_CHANNELS: member.channels.join(","),
				},
				...(member.modelOverride ? { modelOverride: member.modelOverride } : {}),
				...(member.thinking ? { thinkingOverride: member.thinking } : {}),
				skipDuplicateCheck: true,
				suppressParentDelivery: true,
				label: "@" + member.name,
				onSettled: (settledResult) => {
					void handleMemberSettled(member, settledResult);
				},
			},
		);

		if (result.runId === undefined) {
			const err = getResultError(result) ?? result.errorMessage ?? ("Failed to start @" + member.name + ".");
			member.state = "failed";
			member.lastError = err;
			member.activeRunId = undefined;
			await persistMembers();
			notifyListeners();
			checkStallOrIdle(member, result);
			return { started: false, error: err };
		}

		member.activeRunId = result.runId;
		member.runId = result.runId;
		if (result.model) member.effectiveModel = result.model;
		if (result.isolation) member.isolation = result.isolation;
		await persistMembers();
		notifyListeners();

		const thread = runtime.threads.get(result.runId);
		if (thread) {
			const launchedRunId = result.runId;
			void thread.generationCompletion.finally(() => {
				if (!active || member.state === "retired" || member.activeRunId !== launchedRunId) return;
				member.activeRunId = undefined;
				member.pendingWake = false;
				member.state = "waiting";
				member.lastError = thread.lastResult?.errorMessage ?? "Run stopped externally.";
				void persistMembers();
				notifyListeners();
			});
		}

		return { started: true };
	};

	const handleMemberSettled = async (member: SwarmMemberInternal, settledResult: SingleResult): Promise<void> => {
		if (!active || member.state === "retired") return;
		member.activeRunId = undefined;
		if (settledResult.sessionId && settledResult.sessionDir) {
			member.sessionId = settledResult.sessionId;
			member.sessionDir = settledResult.sessionDir;
		}
		if (settledResult.model) member.effectiveModel = settledResult.model;
		if (settledResult.isolation) member.isolation = settledResult.isolation;

		const failed = isFailedResult(settledResult);
		member.state = failed ? "failed" : "waiting";
		member.lastError = failed ? getResultError(settledResult) : undefined;
		await persistMembers();
		notifyListeners();

		await reconcileBoard();
		if (!active || !swarmDir || (member.state as SwarmMemberStatus) === "retired") return;

		if (!failed && member.state === "waiting" && (member.pendingWake || member.lastMentionedSeq > member.lastReadSeq)) {
			member.pendingWake = false;
			await wakeMember(member);
			return;
		}

		checkStallOrIdle(member, settledResult);
	};

	const routePosts = async (posts: readonly BoardPost[], ctxOverride?: ExtensionContext): Promise<{
		wokeMembers: string[];
		queuedMembers: string[];
	}> => {
		const memberTriggers = new Set<string>();
		const coordinatorTriggers: BoardPost[] = [];
		let stateChanged = false;

		for (const post of posts) {
			if (post.seq > boardHead) boardHead = post.seq;
			const sender = members.get(post.from);
			if (sender && post.seq > sender.lastPostSeq) {
				sender.lastPostSeq = post.seq;
				stateChanged = true;
			}
			for (const member of members.values()) {
				if (member.state === "retired" || member.name === post.from) continue;
				const addressedByAll = post.all;
				const addressedByChannel = post.channelMentions.some((ch) => member.channels.includes(ch));
				const addressedByName = post.mentions.some((m) => matchesMemberTarget(m, member.name));
				if (addressedByAll || addressedByChannel || addressedByName) {
					if (post.seq > member.lastMentionedSeq) member.lastMentionedSeq = post.seq;
					memberTriggers.add(member.name);
				}
			}
			if (post.from !== "coordinator") {
				if (post.all || post.mentions.includes("coordinator") || post.channelMentions.length > 0) {
					coordinatorTriggers.push(post);
				}
			}
		}

		if (stateChanged) await persistMembers();

		const wokeMembers: string[] = [];
		const queuedMembers: string[] = [];
		const wakeTasks: Array<Promise<unknown>> = [];
		for (const memberName of memberTriggers) {
			const member = members.get(memberName);
			if (!member || member.state === "retired") continue;
			if (member.state === "working" || member.state === "queued") {
				member.pendingWake = true;
				queuedMembers.push(member.name);
			} else {
				wokeMembers.push(member.name);
				wakeTasks.push(wakeMember(member, { ctx: ctxOverride }));
			}
		}
		if (wakeTasks.length > 0) await Promise.all(wakeTasks);

		if (coordinatorTriggers.length > 0) {
			const fresh = coordinatorTriggers.filter((post) => post.seq > lastCoordinatorWakeSeq);
			if (fresh.length > 0) {
				lastCoordinatorWakeSeq = fresh[fresh.length - 1]!.seq;
				sendCoordinatorNotice(
					"swarm-wake",
					formatCoordinatorWake(fresh, boardHead),
					{ seqs: fresh.map((p) => p.seq), head: boardHead },
				);
			}
		}

		if (posts.length > 0) notifyListeners();
		return { wokeMembers, queuedMembers };
	};

	const reconcileBoardInternal = async (): Promise<void> => {
		if (!active || !swarmDir) return;
		const { posts, head } = await readAllBoardPostsSince(swarmDir, processedBoardSeq);
		if (head > boardHead) boardHead = head;
		if (posts.length === 0) return;
		processedBoardSeq = posts[posts.length - 1]!.seq;
		await routePosts(posts);
	};

	/** Advance the coordinator's own cursors over a post it authored. Callers
	 * must reconcile first, so every earlier post written by a member has already
	 * been routed and the cursor never jumps over an unread @mention. */
	const advanceOwnPost = (post: BoardPost): void => {
		coordinatorLastReadSeq = Math.max(coordinatorLastReadSeq, post.seq);
		processedBoardSeq = Math.max(processedBoardSeq, post.seq);
	};

	const reconcileBoard = async (): Promise<void> => {
		if (!active || !swarmDir) return;
		if (reconcileInFlight) {
			reconcilePending = true;
			await reconcileInFlight;
			return;
		}
		const run = (async () => {
			do {
				reconcilePending = false;
				await reconcileBoardInternal();
			} while (reconcilePending && active && swarmDir);
		})();
		reconcileInFlight = run;
		try {
			await run;
		} finally {
			if (reconcileInFlight === run) reconcileInFlight = undefined;
		}
	};

	const scheduleReconcile = (): void => {
		if (!active) return;
		if (reconcileTimer) clearTimeout(reconcileTimer);
		reconcileTimer = setTimeout(() => {
			reconcileTimer = undefined;
			void reconcileBoard().catch(() => undefined);
		}, WATCH_DEBOUNCE_MS);
		reconcileTimer.unref?.();
	};

	const activateSwarmTools = (): void => {
		const current = [...pi.getActiveTools()];
		savedActiveTools = current;
		if (typeof pi.setActiveTools !== "function") return;
		const next = current.filter((name) => !NORMAL_SUBAGENT_TOOLS.has(name));
		for (const toolName of SWARM_ALL_TOOL_NAMES) {
			if (!next.includes(toolName)) next.push(toolName);
		}
		pi.setActiveTools(next);
	};

	const restoreTools = (toolsToRestore: string[] | undefined): void => {
		if (!toolsToRestore || !runtime.sessionActive || typeof pi.setActiveTools !== "function") return;
		pi.setActiveTools(toolsToRestore);
	};

	const requireActive = (): string => {
		if (!active || !swarmDir) {
			throw new Error(SWARM_INACTIVE_HINT);
		}
		return swarmDir;
	};

	const end = async (reason = "Swarm ended."): Promise<void> => {
		if (endingPromise) return endingPromise;
		if (!active) return;
		// Serialize behind an in-progress start() so end() observes the fully
		// registered swarm (lock, watcher, tools) instead of a half-built one.
		const pendingStart = startInFlight;
		let run: Promise<void>;
		run = (async () => {
			if (pendingStart) await pendingStart.catch(() => undefined);
			// Another end() may have finished while this one waited; only the first
			// caller owns teardown.
			if (endedGeneration === generation) return;
			generation++;
			endedGeneration = generation;
			active = false;
			const dirToRemove = swarmDir;
			const lockToRelease = occupancyLock;
			const toolsToRestore = savedActiveTools;
			const activeRunIds: number[] = [];
			const idleSessions: Array<{ sessionDir: string; sessionId?: string }> = [];
			for (const member of members.values()) {
				if (member.activeRunId !== undefined) {
					const thread = runtime.threads.get(member.activeRunId);
					if (thread && !thread.retired) activeRunIds.push(member.activeRunId);
				} else if (member.sessionDir) {
					idleSessions.push({ sessionDir: member.sessionDir, sessionId: member.sessionId });
				}
			}

			if (reconcileTimer) {
				clearTimeout(reconcileTimer);
				reconcileTimer = undefined;
			}
			if (watcher) {
				try { watcher.close(); } catch { /* ignore watcher close errors */ }
				watcher = undefined;
			}
			// Let in-flight members.json writes and board reconciliation observe the
			// finished generation before the directory disappears, so nothing
			// recreates a zombie directory after removal.
			await Promise.allSettled([persistInFlight, reconcileInFlight].filter((pending): pending is Promise<void> => pending !== undefined));

			swarmDir = undefined;
			occupancyLock = undefined;
			savedActiveTools = undefined;
			title = "Swarm";
			goal = undefined;
			done = false;
			channels = {};
			members.clear();
			plan = undefined;
			boardHead = 0;
			coordinatorLastReadSeq = 0;
			processedBoardSeq = 0;
			lastCoordinatorWakeSeq = 0;
			lastStallAlertKey = undefined;

			if (activeRunIds.length > 0 && runtime.sessionActive) {
				await stopThreads(runtime, activeRunIds, reason).catch(() => undefined);
			}
			for (const session of idleSessions) {
				try {
					removeSessionArtifact(session.sessionDir, session.sessionId);
					runtime.sessionDirs.delete(session.sessionDir);
				} catch {
					/* best-effort */
				}
			}

			lockToRelease?.release();
			if (dirToRemove) {
				try {
					const safeRoot = getSubagentsRoot(runtime.configPath);
					// Fail closed: only remove our own directory below a verified (non-symlink,
					// same-owner) storage root.
					if (isPathInside(safeRoot, dirToRemove) && probeTrustedStorageRoot(safeRoot)) {
						await rm(dirToRemove, { recursive: true, force: true }).catch(() => undefined);
					}
				} catch {
					/* fail-closed if subagents root cannot be verified */
				}
			}

			restoreTools(toolsToRestore);
			notifyListeners();
		})();
		endingPromise = run;
		try {
			await run;
		} finally {
			if (endingPromise === run) endingPromise = undefined;
		}
	};

	runtime.shutdownHooks.push(() => end("Parent session shut down."));

	const start = async (
		ctx: ExtensionContext,
		options: { title?: string; goal?: string; threads?: SwarmPlanThread[] } = {},
	): Promise<SwarmSnapshot> => {
		lastCtx = ctx;
		if (active && swarmDir) {
			if (options.title !== undefined || options.goal !== undefined || options.threads !== undefined) {
				return setTitleAndPlan({ title: options.title, goal: options.goal, threads: options.threads });
			}
			return getSnapshot();
		}
		if (startInFlight) return startInFlight;
		const run = (async (): Promise<SwarmSnapshot> => {
		if (endingPromise) await endingPromise;
		if (active && swarmDir) return getSnapshot();
		ensureSafeSubagentsRoot(runtime.configPath);
		const swarmRoot = join(getProjectRoot(runtime.configPath, ctx.cwd), "swarm");
		const dir = await createOwnedTempDir(swarmRoot, SWARM_DIR_PREFIX);
		const lock = acquireDirectoryOccupancyLock(dir, ".active-" + process.pid + "-swarm.lock");
		let started = false;
		try {
		const nowIso = new Date().toISOString();

		swarmDir = dir;
		occupancyLock = lock;
		active = true;
		goal = options.goal?.trim() || undefined;
		title = options.title?.trim() || (goal ? deriveTitle(goal) : "Swarm");
		done = false;
		channels = {
			[DEFAULT_CHANNEL]: { creator: "coordinator", createdAt: nowIso },
		};
		members.clear();
		plan = undefined;
		boardHead = 0;
		coordinatorLastReadSeq = 0;
		processedBoardSeq = 0;
		lastCoordinatorWakeSeq = 0;
		lastStallAlertKey = undefined;

		await writeFile(join(dir, BOARD_FILE_NAME), "", { flag: "a" });
		if (options.threads !== undefined || goal !== undefined) {
			plan = {
				...(goal ? { goal: { title, line: goal } } : {}),
				threads: (options.threads ?? []).map((t) => ({
					id: t.id.trim(),
					title: t.title.trim(),
					goal: t.goal.trim(),
					members: t.members.map((m) => m.trim().toLowerCase()).filter(Boolean),
				})),
			};
			await writePlanState(dir, plan);
		}
		await persistMembers();

		try {
			watcher = watch(dir, (_eventType, fileName) => {
				if (!fileName || fileName === BOARD_FILE_NAME) scheduleReconcile();
			});
			watcher.on("error", () => { /* watcher errors are non-fatal; onSettled and explicit ops reconcile too */ });
			watcher.unref?.();
		} catch {
			watcher = undefined;
		}

		generation++;
			started = true;
			runtime.swarmProjects.add(ctx.cwd);
			activateSwarmTools();
		notifyListeners();
			return getSnapshot();
		} finally {
			if (!started) {
				// Roll back every resource acquired above so a failed start never leaks
				// a lock, a directory, or a half-active swarm.
				if (watcher) {
					try { watcher.close(); } catch { /* ignore */ }
					watcher = undefined;
				}
				active = false;
				swarmDir = undefined;
				occupancyLock = undefined;
				savedActiveTools = undefined;
				members.clear();
				channels = {};
				plan = undefined;
				lock.release();
				await rm(dir, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		})();
		startInFlight = run;
		try {
			return await run;
		} finally {
			if (startInFlight === run) startInFlight = undefined;
		}
	};

	const setTitleAndPlan = async (input: SwarmTitlePlanInput): Promise<SwarmSnapshot> => {
		const dir = requireActive();
		if (input.title !== undefined && input.title.trim()) {
			title = input.title.trim();
		}
		if (input.goal !== undefined) {
			goal = input.goal.trim() || undefined;
		}
		if (input.threads !== undefined || input.goal !== undefined) {
			const nextGoal = goal ? { title, line: goal } : plan?.goal;
			plan = {
				...(nextGoal ? { goal: nextGoal } : {}),
				threads: input.threads
					? input.threads.map((t) => ({
						id: t.id.trim(),
						title: t.title.trim(),
						goal: t.goal.trim(),
						members: t.members.map((m) => m.trim().toLowerCase()).filter(Boolean),
					}))
					: (plan?.threads ?? []),
			};
			await writePlanState(dir, plan);
		}
		await persistMembers();
		notifyListeners();
		return getSnapshot();
	};


	/** A verifier by role, or by the canonical name coordinators give it. */
	const isVerifierMember = (member: SwarmMemberInternal): boolean =>
		member.role === "verifier" || member.name === "verifier";

	/** Every swarm keeps one nitpicking verifier. When the coordinator adds
	 * authors first, a standing read-only verifier joins without a run and wakes
	 * on the first @mention; an explicit verifier of the same name replaces it. */
	const createStandingVerifier = (ctx: ExtensionContext): SwarmMemberInternal => {
		let name = "verifier";
		for (let index = 2; members.has(name); index++) name = "verifier-" + index;
		return {
			name,
			role: "verifier",
			state: "waiting",
			cwd: resolve(ctx.cwd, "."),
			isolation: "shared",
			explicitIsolation: false,
			channels: [DEFAULT_CHANNEL],
			brief: STANDING_VERIFIER_BRIEF,
			lastReadSeq: 0,
			lastPostSeq: 0,
			lastMentionedSeq: 0,
			createdAt: new Date().toISOString(),
			pendingWake: false,
			autoVerifier: true,
		};
	};

	const addMember = async (

		input: SwarmAddMemberInput,
		ctx: ExtensionContext,
	): Promise<{ members: SwarmMemberView[]; posts: BoardPost[]; failures: string[]; autoVerifier?: SwarmMemberView }> => {
		const dir = requireActive();
		lastCtx = ctx;
		const role = input.role ?? "worker";
		const brief = input.brief.trim();
		if (!brief) throw new Error("Brief must contain non-whitespace text.");

		const baseName = input.name.trim().toLowerCase();
		const baseError = validateMemberName(baseName);
		if (baseError) throw new Error(baseError);

		let specs: Array<{ name: string; briefText: string }>;
		if (input.tasks !== undefined) {
			if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > MAX_CONCURRENT_SUBAGENTS) {
				throw new Error("tasks must contain between 1 and " + MAX_CONCURRENT_SUBAGENTS + " non-empty items.");
			}
			specs = input.tasks.map((slice, index) => {
				const trimmed = slice.trim();
				if (!trimmed) throw new Error("tasks[" + index + "] must not be blank.");
				const shardName = baseName + "-" + (index + 1);
				const shardErr = validateMemberName(shardName);
				if (shardErr) throw new Error(shardErr);
				return {
					name: shardName,
					briefText: brief + "\n\nSlice " + (index + 1) + "/" + input.tasks!.length + ":\n" + trimmed,
				};
			});
		} else {
			specs = [{ name: baseName, briefText: brief }];
		}


		for (const spec of specs) {
			const existing = members.get(spec.name);
			// A never-run standing verifier yields its name to an explicit member.
			const yields = existing?.autoVerifier === true && existing.state === "waiting" && !existing.sessionId;
			if (existing && !yields) {
				throw new Error(
					existing.state === "retired"
						? 'Member "@' + spec.name + '" was already retired; retired names cannot be reused.'
						: 'Member "@' + spec.name + '" already exists (' + existing.state + ").",
				);
			}
		}

		if (role !== "worker" && input.isolation === "worktree") {
			throw new Error('Member "@' + baseName + '" has the read-only role "' + role + '"; worktree isolation is available only for worker members.');
		}
		const explicitIsolation = role === "worker" && input.isolation !== undefined;
		const isolation: "shared" | "worktree" = role === "worker" ? (input.isolation ?? "worktree") : "shared";

		const requestedChannels = [...new Set((input.channels ?? []).map((ch) => ch.trim().toLowerCase()).filter(Boolean))];
		for (const ch of requestedChannels) {
			const chErr = validateChannelName(ch);
			if (chErr) throw new Error(chErr);
			const meta = channels[ch];
			if (!meta) throw new Error('Unknown channel "#' + ch + '". Create it first via swarm({ action: "channel", op: "create", channel: "' + ch + '" }).');
			if (meta.archived) throw new Error('Channel "#' + ch + '" is archived.');
		}
		const memberChannels = [DEFAULT_CHANNEL, ...requestedChannels.filter((ch) => ch !== DEFAULT_CHANNEL)];
		const primaryChannel = requestedChannels[0] ?? DEFAULT_CHANNEL;

		let validatedModel: string | undefined;
		if (input.model?.trim()) {
			const ref = input.model.trim();
			const found = findModelByRef(availableModelsInScope(ctx), ref);
			if (!found) {
				throw new Error('Model "' + ref + '" is unavailable in this session. ' + unavailableModelHint(ref, ctx));
			}
			validatedModel = found.provider + "/" + found.id;
		}

		const memberCwd = resolve(ctx.cwd, input.cwd ?? ".");
		let forkName: string | undefined;
		let forkSourceFile: string | undefined;
		let forkSourceSessionId: string | undefined;
		if (input.fork?.trim()) {
			forkName = input.fork.trim().toLowerCase();
			const source = members.get(forkName);
			if (!source) throw new Error('Cannot fork unknown member "@' + forkName + '".');
			if (source.state === "working" || source.state === "queued") {
				throw new Error('Cannot fork "@' + forkName + '" while it is ' + source.state + "; wait until it is waiting or failed.");
			}
			if (source.state === "retired") {
				throw new Error('Cannot fork retired member "@' + forkName + '"; its retained session was removed.');
			}
			if (!source.sessionDir || !source.sessionId) {
				throw new Error('Member "@' + forkName + '" has no retained session to fork.');
			}
			const file = findSessionFile(source.sessionDir, source.sessionId);
			if (!file) {
				throw new Error('Retained session file for "@' + forkName + '" is no longer available on disk.');
			}
			forkSourceFile = file;
			forkSourceSessionId = source.sessionId;
		}

		const copiedDirs: string[] = [];
		const created: SwarmMemberInternal[] = [];
		const posts: BoardPost[] = [];
		const failures: string[] = [];
		try {
			const sessionsRoot = join(getProjectRoot(runtime.configPath, memberCwd), "sessions");
			const nowIso = new Date().toISOString();
			for (const spec of specs) {
				let sessionDir: string | undefined;
				let sessionId: string | undefined;
				if (forkSourceFile && forkSourceSessionId) {
					const copyDir = await createOwnedTempDir(sessionsRoot, SESSION_DIR_PREFIX);
					copiedDirs.push(copyDir);
					await copyFile(forkSourceFile, join(copyDir, basename(forkSourceFile)));
					sessionDir = copyDir;
					sessionId = forkSourceSessionId;
					runtime.retainSession({ sessionDir, sessionId });
				}

				// Adopt the standing verifier in place when the coordinator names its own.
				const standing = members.get(spec.name);
				const member: SwarmMemberInternal = standing?.autoVerifier === true && standing.state === "waiting" && !standing.sessionId
					? standing
					: {
						name: spec.name,
						role,
						state: "queued",
						cwd: memberCwd,
						isolation,
						explicitIsolation,
						channels: [...memberChannels],
						brief: spec.briefText,
						lastReadSeq: 0,
						lastPostSeq: 0,
						lastMentionedSeq: 0,
						createdAt: nowIso,
						pendingWake: false,
					};
				member.role = role;
				member.state = "queued";
				member.cwd = memberCwd;
				member.isolation = isolation;
				member.explicitIsolation = explicitIsolation;
				member.channels = [...memberChannels];
				member.brief = spec.briefText;
				member.lastReadSeq = 0;
				member.lastPostSeq = 0;
				member.lastMentionedSeq = 0;
				member.modelOverride = validatedModel;
				member.effectiveModel = validatedModel;
				member.thinking = input.thinking;
				member.pendingWake = false;
				member.lastError = undefined;
				member.autoVerifier = false;
				if (sessionId && sessionDir) {
					member.sessionId = sessionId;
					member.sessionDir = sessionDir;
				}
				members.set(member.name, member);
				created.push(member);
			}
			done = false;
			await persistMembers();

			// Child processes append to the same board. Route every post that landed
			// since our last pass before advancing the cursor, so a brief posted by
			// the coordinator can never skip an unread @mention from a member.
			await reconcileBoard();
			for (const member of created) {
				const post = await appendBoardPost(dir, {
					from: "coordinator",
					text: "@" + member.name + " " + member.brief,
					channel: primaryChannel,
				});
				posts.push(post);
				if (post.seq > boardHead) boardHead = post.seq;
				advanceOwnPost(post);
				member.lastReadSeq = post.seq;
				member.lastMentionedSeq = post.seq;
			}
			await persistMembers();
			notifyListeners();
		} catch (error) {
			for (const member of created) members.delete(member.name);
			for (const copyDir of copiedDirs) {
				runtime.sessionDirs.delete(copyDir);
				await rm(copyDir, { recursive: true, force: true }).catch(() => undefined);
			}
			await persistMembers();
			throw error;
		}

		// Launch outside the creation rollback block: once a shard has started, its
		// siblings' launch failures must not delete members or sessions that are
		// already in use. Each failure is reported instead.
		for (let i = 0; i < created.length; i++) {
			const member = created[i]!;
			const post = posts[i]!;
			try {
				const outcome = await wakeMember(member, {
					initialPost: post,
					forkedFrom: forkName,
					ctx,
					allowFromQueued: true,
				});
				if (!outcome.started && outcome.error) {
					failures.push("@" + member.name + ": " + outcome.error);
				}
			} catch (error) {
				member.state = "failed";
				member.lastError = errorMessage(error);
				failures.push("@" + member.name + ": " + member.lastError);
			}
		}

		await persistMembers();
		let autoVerifier: SwarmMemberView | undefined;
		if (role !== "verifier" && ![...members.values()].some((m) => isVerifierMember(m) && m.state !== "retired")) {
			const verifier = createStandingVerifier(ctx);
			members.set(verifier.name, verifier);
			await persistMembers();
			notifyListeners();
			autoVerifier = toMemberView(verifier);
		}
		return {
			members: created.map(toMemberView),
			posts,
			failures,
			...(autoVerifier ? { autoVerifier } : {}),
		};
	};

	const switchMemberModel = async (input: SwarmModelSwitchInput, ctx: ExtensionContext): Promise<SwarmMemberView> => {
		requireActive();
		lastCtx = ctx;
		const memberName = input.name.trim().toLowerCase();
		const member = members.get(memberName);
		if (!member) throw new Error('Unknown swarm member "@' + memberName + '".');
		if (member.state !== "waiting" && member.state !== "failed") {
			throw new Error('Cannot switch model for "@' + memberName + '" while it is ' + member.state + "; wait until it is waiting or failed.");
		}
		const trimmedModel = input.model?.trim();
		if (trimmedModel) {
			const found = findModelByRef(availableModelsInScope(ctx), trimmedModel);
			if (!found) {
				throw new Error('Model "' + trimmedModel + '" is unavailable in this session. ' + unavailableModelHint(trimmedModel, ctx));
			}
			member.modelOverride = found.provider + "/" + found.id;
			member.effectiveModel = member.modelOverride;
		} else {
			member.modelOverride = undefined;
			member.effectiveModel = undefined;
		}
		if (input.thinking !== undefined) {
			member.thinking = input.thinking;
		} else if (!trimmedModel) {
			member.thinking = undefined;
		}
		await persistMembers();
		notifyListeners();
		return toMemberView(member);
	};

	const retireMember = async (name: string): Promise<SwarmMemberView> => {
		requireActive();
		const memberName = name.trim().toLowerCase();
		const member = members.get(memberName);
		if (!member) throw new Error('Unknown swarm member "@' + memberName + '".');
		if (member.state === "retired") return toMemberView(member);
		if (isVerifierMember(member)) {
			const remaining = [...members.values()].filter((m) => m !== member && m.state !== "retired");
			if (remaining.length > 0 && !remaining.some(isVerifierMember)) {
				throw new Error('A swarm must keep a verifier: "@' + memberName + '" is the only one left. Add another verifier before retiring it.');
			}
		}

		const runId = member.activeRunId;
		member.state = "retired";
		member.pendingWake = false;
		member.activeRunId = undefined;

		if (runId !== undefined && runtime.sessionActive) {
			await stopThreads(runtime, [runId], "Swarm member @" + memberName + " retired.").catch(() => undefined);
		}
		if (member.sessionDir) {
			try {
				removeSessionArtifact(member.sessionDir, member.sessionId);
				runtime.sessionDirs.delete(member.sessionDir);
			} catch {
				/* best-effort */
			}
			member.sessionDir = undefined;
			member.sessionId = undefined;
		}
		await persistMembers();
		notifyListeners();
		return toMemberView(member);
	};

	const channelOp = async (input: SwarmChannelOpInput): Promise<string> => {
		requireActive();
		if (input.op === "list") {
			const lines = Object.entries(channels).map(([chName, meta]) => {
				const subs = [...members.values()]
					.filter((m) => m.state !== "retired" && m.channels.includes(chName))
					.map((m) => "@" + m.name);
				const flags = [meta.archived ? "archived" : undefined, meta.topic].filter(Boolean).join(" · ");
				return "#" + chName + (flags ? " (" + flags + ")" : "") + " — subscribers: " + (subs.length ? subs.join(", ") : "none");
			});
			return lines.join("\n") || "#main";
		}

		const channel = input.channel?.trim().toLowerCase() ?? "";
		const chErr = validateChannelName(channel);
		if (chErr) throw new Error(chErr);

		if (input.op === "create") {
			if (channels[channel]) throw new Error('Channel "#' + channel + '" already exists.');
			channels[channel] = {
				...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
				creator: "coordinator",
				createdAt: new Date().toISOString(),
			};
			await persistMembers();
			notifyListeners();
			return "Created channel #" + channel + (channels[channel]!.topic ? " — " + channels[channel]!.topic : "") + ".";
		}

		const meta = channels[channel];
		if (!meta) throw new Error('Unknown channel "#' + channel + '".');

		if (input.op === "archive") {
			if (channel === DEFAULT_CHANNEL) throw new Error("Cannot archive #main.");
			meta.archived = true;
			await persistMembers();
			notifyListeners();
			return "Archived channel #" + channel + ".";
		}

		const memberName = input.name?.trim().toLowerCase() ?? "";
		const member = members.get(memberName);
		if (!member) throw new Error('Unknown swarm member "@' + memberName + '".');
		if (member.state === "retired") throw new Error('Member "@' + memberName + '" is retired.');

		if (input.op === "subscribe") {
			if (meta.archived) throw new Error('Cannot subscribe to archived channel "#' + channel + '".');
			if (!member.channels.includes(channel)) member.channels.push(channel);
			await persistMembers();
			notifyListeners();
			return "Subscribed @" + memberName + " to #" + channel + ".";
		}

		if (input.op === "unsubscribe") {
			if (channel === DEFAULT_CHANNEL) throw new Error("Cannot unsubscribe from #main.");
			member.channels = member.channels.filter((ch) => ch !== channel);
			await persistMembers();
			notifyListeners();
			return "Unsubscribed @" + memberName + " from #" + channel + ".";
		}

		throw new Error("Unsupported channel op: " + String(input.op));
	};

	const postAsCoordinator = async (
		text: string,
		channel?: string,
		ctx?: ExtensionContext,
	): Promise<{ post: BoardPost; wokeMembers: string[]; queuedMembers: string[]; markedDone: boolean }> => {
		const dir = requireActive();
		if (ctx) lastCtx = ctx;
		const trimmed = text.trim();
		if (!trimmed) throw new Error("Post text must not be empty.");
		const targetChannel = channel?.trim().toLowerCase() || DEFAULT_CHANNEL;
		const chErr = validateChannelName(targetChannel);
		if (chErr) throw new Error(chErr);
		const meta = channels[targetChannel];
		if (!meta) throw new Error('Unknown channel "#' + targetChannel + '".');
		if (meta.archived) throw new Error('Channel "#' + targetChannel + '" is archived and read-only.');

		// Route every member post that landed since the last pass first, so the
		// cursor never skips an unread @mention and our own post is handled exactly
		// once below.
		await reconcileBoard();
		const post = await appendBoardPost(dir, {
			from: "coordinator",
			text: trimmed,
			channel: targetChannel,
		});
		if (post.seq > boardHead) boardHead = post.seq;
		advanceOwnPost(post);
		lastStallAlertKey = undefined;

		const hasMentions = post.all || post.mentions.length > 0 || post.channelMentions.length > 0;
		let markedDone = false;
		if (/\[done\]/iu.test(post.text) && !hasMentions) {
			done = true;
			markedDone = true;
			await persistMembers();
		} else if (done && hasMentions) {
			done = false;
			await persistMembers();
		}

		const { wokeMembers, queuedMembers } = await routePosts([post], ctx);
		return { post, wokeMembers, queuedMembers, markedDone };
	};

	const readAsCoordinator = async (
		opts: Pick<ReadBoardOptions, "since" | "seqs" | "channel" | "limit"> = {},
	): Promise<ReadBoardResult> => {
		const dir = requireActive();
		const res = await readBoard(dir, opts);
		if (res.head > boardHead) boardHead = res.head;
		if ((!opts.seqs || opts.seqs.length === 0) && (!opts.channel || opts.channel === "*")) {
			coordinatorLastReadSeq = Math.max(coordinatorLastReadSeq, Math.min(res.lastReturnedSeq, res.head));
			notifyListeners();
		}
		return res;
	};

	const formatCompactStatus = (): string => {
		const snap = getSnapshot();
		if (!snap.active) return "Swarm mode is not active.";
		const live = snap.members.filter((m) => m.state !== "retired");
		const working = live.filter((m) => m.state === "working" || m.state === "queued").length;
		const waiting = live.filter((m) => m.state === "waiting").length;
		const failed = live.filter((m) => m.state === "failed").length;
		const header = [
			"Swarm: " + snap.title + (snap.done ? " [done]" : ""),
			"board #" + snap.head + " (" + snap.unreadByCoordinator + " unread)",
			working + " working · " + waiting + " waiting" + (failed ? " · " + failed + " failed" : ""),
		].join(" | ");
		const roster = snap.members.map((m) => {
			const parts = [
				"@" + m.name + " [" + m.role + "] " + m.state,
				m.model ? m.model : undefined,
				m.channels.map((c) => "#" + c).join(","),
				"read:#" + m.lastReadSeq + " post:#" + m.lastPostSeq,
				m.activity ? "(" + m.activity + ")" : undefined,
				m.lastError ? "err: " + formatTaskSummary(m.lastError, 80, false) : undefined,
			].filter(Boolean);
			return "- " + parts.join(" · ");
		});
		return [
			header,
			...(snap.goal ? ["Goal: " + snap.goal] : []),
			"Channels: " + Object.entries(snap.channels).map(([c, meta]) => "#" + c + (meta.archived ? " (archived)" : "")).join(", "),
			...(roster.length ? roster : ["- (no members yet)"]),
		].join("\n");
	};

	const status = async (): Promise<{ snapshot: SwarmSnapshot; text: string }> => {
		requireActive();
		await reconcileBoard();
		return { snapshot: getSnapshot(), text: formatCompactStatus() };
	};

	return {
		isActive: () => active,
		getSwarmDir: () => swarmDir,
		getSnapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		setContext(ctx) {
			lastCtx = ctx;
		},
		start,
		end,
		setTitleAndPlan,
		addMember,
		switchMemberModel,
		retireMember,
		channelOp,
		postAsCoordinator,
		readAsCoordinator,
		status,
		formatCompactStatus,
		reconcileBoard,
	};
}
