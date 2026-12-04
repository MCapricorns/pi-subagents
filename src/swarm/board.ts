/**
 * Shared Swarm message board, mention parser, channel/member state, and
 * cross-process atomic append/read helpers.
 *
 * Every Swarm's runtime files live inside an owner-marked temporary directory
 * under `<tmpdir>/ferris-pi-subagents-<scope>/<project>/swarm/pi-subagent-swarm-*`:
 *   - board.jsonl   — append-only JSONL message log
 *   - board.lock    — short-lived exclusive lockfile for cross-process appends
 *   - members.json  — atomic metadata, channels, and member roster
 *   - plan.json     — optional structured overview plan (goal + threads)
 */

import { appendFile, open, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ThinkingLevel } from "../configuration/config.ts";
import { writeJsonAtomically } from "../isolation/manifest-mutation.ts";
import { isProcessAlive } from "../isolation/temp-hygiene.ts";

export const SWARM_CHILD_TOOL_NAMES = ["swarm_post", "swarm_board"] as const;
export const SWARM_ALL_TOOL_NAMES = ["swarm", "swarm_post", "swarm_board"] as const;

export const DEFAULT_CHANNEL = "main";
export const BOARD_FILE_NAME = "board.jsonl";
const BOARD_LOCK_FILE_NAME = "board.lock";
const MEMBERS_FILE_NAME = "members.json";
const PLAN_FILE_NAME = "plan.json";
export const DEFAULT_READ_MAX_BYTES = 16_384;

const BOARD_LOCK_TIMEOUT_MS = 4_000;
const BOARD_LOCK_STALE_MS = 15_000;
const BOARD_LOCK_PID_GRACE_MS = 250;
const WIN_RETRYABLE_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const inProcessBoardQueues = new Map<string, Promise<unknown>>();

const IDENTIFIER_RE = /^[a-z][a-z0-9-]{0,31}$/u;
const RESERVED_MEMBER_NAMES = new Set(["coordinator", "all"]);
const MENTION_RE = /(?:^|[\s([{"'`<,;:*_~（【「『《])@(#?[a-zA-Z][a-zA-Z0-9-]{0,31})(?![a-zA-Z0-9_/-]|\.[a-zA-Z0-9])/gu;

export interface BoardPost {
	seq: number;
	time: string;
	from: string;
	channel: string;
	text: string;
	mentions: string[];
	all: boolean;
	channelMentions: string[];
}

export interface SwarmChannelRecord {
	topic?: string;
	creator: string;
	archived?: boolean;
	createdAt: string;
}

export type SwarmMemberStatus = "queued" | "working" | "waiting" | "failed" | "retired";

/** Authors write in their own worktree; `verifier` is the mandatory
 * read-only nitpicker; `researcher` is read-only research. */
export type SwarmMemberRole = "worker" | "researcher" | "verifier";

export interface SwarmMemberRecord {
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
	createdAt: string;
	runId?: number;
	lastError?: string;
}

export interface SwarmMembersState {
	title: string;
	goal?: string;
	done?: boolean;
	channels: Record<string, SwarmChannelRecord>;
	members: Record<string, SwarmMemberRecord>;
}

export interface SwarmPlanThread {
	id: string;
	title: string;
	goal: string;
	members: string[];
}

export interface SwarmPlanState {
	goal?: { title: string; line: string };
	threads: SwarmPlanThread[];
}

interface ParsedMentions {
	mentions: string[];
	all: boolean;
	channelMentions: string[];
}

export interface ReadBoardOptions {
	since?: number;
	seqs?: readonly number[];
	channel?: string;
	memberName?: string;
	memberChannels?: readonly string[];
	limit?: number;
	maxBytes?: number;
}

export interface ReadBoardResult {
	posts: BoardPost[];
	head: number;
	lastReturnedSeq: number;
	truncated: boolean;
	remaining: number;
}

/** Validate a swarm member name; returns an error message or undefined if valid. */
export function validateMemberName(name: string): string | undefined {
	if (!IDENTIFIER_RE.test(name)) {
		return `Invalid member name "${name}": must match ^[a-z][a-z0-9-]{0,31}$.`;
	}
	if (RESERVED_MEMBER_NAMES.has(name)) {
		return `Member name "${name}" is reserved.`;
	}
	return undefined;
}

/** Validate a swarm channel name; returns an error message or undefined if valid. */
export function validateChannelName(name: string): string | undefined {
	if (!IDENTIFIER_RE.test(name)) {
		return `Invalid channel name "${name}": must match ^[a-z][a-z0-9-]{0,31}$.`;
	}
	return undefined;
}

/** Match an `@mention` token against an exact member name or a numbered shard
 * group prefix (`@worker` matches `worker-1`, `worker-2`, etc.). */
export function matchesMemberTarget(mention: string, memberName: string): boolean {
	if (mention === memberName) return true;
	if (!memberName.startsWith(`${mention}-`)) return false;
	return /^\d+$/u.test(memberName.slice(mention.length + 1));
}

/** Parse `@name`, `@#channel`, and `@all` mentions while ignoring emails,
 * scoped packages, and `@#main`. Case-insensitive, deduplicated in order. */
export function parseMentions(text: string): ParsedMentions {
	const mentions: string[] = [];
	const seenMentions = new Set<string>();
	const channelMentions: string[] = [];
	const seenChannels = new Set<string>();
	let all = false;
	MENTION_RE.lastIndex = 0;
	for (const match of text.matchAll(MENTION_RE)) {
		const raw = match[1]!.toLowerCase();
		if (raw === "all") {
			all = true;
			continue;
		}
		if (raw.startsWith("#")) {
			const channel = raw.slice(1);
			if (channel === DEFAULT_CHANNEL) continue;
			if (!seenChannels.has(channel)) {
				seenChannels.add(channel);
				channelMentions.push(channel);
			}
			continue;
		}
		if (!seenMentions.has(raw)) {
			seenMentions.add(raw);
			mentions.push(raw);
		}
	}
	return { mentions, all, channelMentions };
}

function parseBoardLines(raw: string): { posts: BoardPost[]; head: number } {
	const posts: BoardPost[] = [];
	let head = 0;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<BoardPost>;
			if (
				typeof parsed.seq !== "number"
				|| !Number.isInteger(parsed.seq)
				|| parsed.seq <= 0
				|| typeof parsed.from !== "string"
				|| typeof parsed.text !== "string"
			) {
				continue;
			}
			const post: BoardPost = {
				seq: parsed.seq,
				time: typeof parsed.time === "string" ? parsed.time : "",
				from: parsed.from,
				channel: typeof parsed.channel === "string" && parsed.channel ? parsed.channel : DEFAULT_CHANNEL,
				text: parsed.text,
				mentions: Array.isArray(parsed.mentions) ? parsed.mentions.filter((v): v is string => typeof v === "string") : [],
				all: parsed.all === true,
				channelMentions: Array.isArray(parsed.channelMentions)
					? parsed.channelMentions.filter((v): v is string => typeof v === "string")
					: [],
			};
			posts.push(post);
			if (post.seq > head) head = post.seq;
		} catch {
			/* ignore partial or malformed trailing line */
		}
	}
	return { posts, head };
}

async function readAllBoardPosts(swarmDir: string): Promise<{ posts: BoardPost[]; head: number; endsWithNewline: boolean }> {
	try {
		const raw = await readFile(join(swarmDir, BOARD_FILE_NAME), "utf8");
		return { ...parseBoardLines(raw), endsWithNewline: raw.length === 0 || raw.endsWith("\n") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { posts: [], head: 0, endsWithNewline: true };
		throw error;
	}
}

/** Remove a lock left behind by a crashed writer. The file identity (ino, size,
 * and mtime) is re-checked right before unlinking so a lock that was released
 * and re-acquired by a live process in the meantime is never deleted. */
async function tryReapStaleBoardLock(lockPath: string): Promise<void> {
	try {
		const st = await stat(lockPath);
		const ageMs = Date.now() - st.mtimeMs;
		if (ageMs < BOARD_LOCK_PID_GRACE_MS) return;
		const content = await readFile(lockPath, "utf8").catch(() => "");
		const pid = Number.parseInt(content.split(/\s+/u)[0] ?? "", 10);
		const ownerDead = Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
		if (ageMs <= BOARD_LOCK_STALE_MS && !ownerDead) return;
		const current = await stat(lockPath).catch(() => undefined);
		if (!current || current.ino !== st.ino || current.size !== st.size || current.mtimeMs !== st.mtimeMs) return;
		await unlink(lockPath).catch(() => undefined);
	} catch {
		/* lock already released or unreadable */
	}
}

async function unlinkBoardLock(lockPath: string): Promise<void> {
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			await unlink(lockPath);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
				await delay(10 * (attempt + 1));
				continue;
			}
			return;
		}
	}
}

async function withCrossProcessBoardLock<T>(swarmDir: string, fn: () => Promise<T>): Promise<T> {
	const lockPath = join(swarmDir, BOARD_LOCK_FILE_NAME);
	const deadline = Date.now() + BOARD_LOCK_TIMEOUT_MS;
	for (let attempt = 0; ; attempt++) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try {
				await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8");
			} finally {
				await handle.close();
			}
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			const retryable = code === "EEXIST" || (process.platform === "win32" && WIN_RETRYABLE_LOCK_CODES.has(code));
			if (!retryable) throw error;
			if (code === "EEXIST") await tryReapStaleBoardLock(lockPath);
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for swarm board lock: ${lockPath}`);
			}
			const jitter = Math.floor(Math.random() * 18);
			await delay(Math.min(40, 8 + attempt * 2) + jitter);
		}
	}
	try {
		return await fn();
	} finally {
		await unlinkBoardLock(lockPath);
	}
}

function withBoardLock<T>(swarmDir: string, fn: () => Promise<T>): Promise<T> {
	const prior = inProcessBoardQueues.get(swarmDir) ?? Promise.resolve();
	const next = prior.then(
		() => withCrossProcessBoardLock(swarmDir, fn),
		() => withCrossProcessBoardLock(swarmDir, fn),
	);
	const settled = next.finally(() => {
		if (inProcessBoardQueues.get(swarmDir) === settled) {
			inProcessBoardQueues.delete(swarmDir);
		}
	});
	inProcessBoardQueues.set(swarmDir, settled);
	return next;
}

/** Atomically append a post to `board.jsonl` with a strictly monotonic `seq`. */
export async function appendBoardPost(
	swarmDir: string,
	input: { from: string; text: string; channel?: string },
): Promise<BoardPost> {
	const text = input.text.trim();
	if (!text) throw new Error("Board post text must not be empty.");
	const channel = input.channel?.trim().toLowerCase() || DEFAULT_CHANNEL;
	const parsed = parseMentions(text);
	return withBoardLock(swarmDir, async () => {
		const { head, endsWithNewline } = await readAllBoardPosts(swarmDir);
		const post: BoardPost = {
			seq: head + 1,
			time: new Date().toISOString(),
			from: input.from,
			channel,
			text,
			mentions: parsed.mentions,
			all: parsed.all,
			channelMentions: parsed.channelMentions,
		};
		// A crash can leave a partial trailing line without its newline. Start on a
		// fresh line so the new valid record is never glued onto the broken one.
		const prefix = head > 0 && !endsWithNewline ? "\n" : "";
		await appendFile(join(swarmDir, BOARD_FILE_NAME), prefix + `${JSON.stringify(post)}\n`, "utf8");
		return post;
	});
}

/** Read all posts strictly after `since` without byte truncation (for controller routing). */
export async function readAllBoardPostsSince(
	swarmDir: string,
	since = 0,
): Promise<{ posts: BoardPost[]; head: number }> {
	const { posts, head } = await readAllBoardPosts(swarmDir);
	return { posts: posts.filter((post) => post.seq > since), head };
}

function formatPostTime(iso: string): string {
	const match = /T(\d{2}:\d{2})/u.exec(iso);
	return match ? match[1]! : "00:00";
}

export function formatBoardPost(post: BoardPost): string {
	return `[#${post.seq} #${post.channel} ${post.from} ${formatPostTime(post.time)}] ${post.text}`;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = Math.max(0, maxBytes);
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

function truncateSinglePost(post: BoardPost, maxBytes: number): BoardPost {
	const prefix = `[#${post.seq} #${post.channel} ${post.from} ${formatPostTime(post.time)}] `;
	const suffix = "… (truncated)";
	const overhead = Buffer.byteLength(prefix + suffix + "\n", "utf8");
	const budget = Math.max(16, maxBytes - overhead);
	return {
		...post,
		text: truncateUtf8Bytes(post.text, budget) + suffix,
	};
}

/** Paginated, byte-bounded board read. Callers must advance `lastReadSeq` only
 * to `lastReturnedSeq` (never to `head` when `truncated` is true). */
export async function readBoard(
	swarmDir: string,
	opts: ReadBoardOptions = {},
): Promise<ReadBoardResult> {
	const { posts: allPosts, head } = await readAllBoardPosts(swarmDir);
	const maxBytes = opts.maxBytes ?? DEFAULT_READ_MAX_BYTES;
	const limit = opts.limit && opts.limit > 0 ? opts.limit : Number.POSITIVE_INFINITY;

	let filtered: BoardPost[];
	if (opts.seqs && opts.seqs.length > 0) {
		const seqSet = new Set(opts.seqs);
		filtered = allPosts.filter((post) => seqSet.has(post.seq));
	} else if (opts.since !== undefined) {
		filtered = allPosts.filter((post) => post.seq > opts.since!);
	} else {
		filtered = allPosts;
	}

	const requestedChannel = opts.channel?.trim().toLowerCase();
	if (requestedChannel && requestedChannel !== "*") {
		filtered = filtered.filter((post) => post.channel === requestedChannel);
	} else if (!requestedChannel && opts.memberChannels) {
		const channelSet = new Set(opts.memberChannels.map((c) => c.toLowerCase()));
		channelSet.add(DEFAULT_CHANNEL);
		const memberName = opts.memberName?.toLowerCase();
		filtered = filtered.filter((post) => {
			if (channelSet.has(post.channel)) return true;
			if (post.all) return true;
			if (post.channelMentions.some((ch) => channelSet.has(ch))) return true;
			if (memberName) {
				if (post.from === memberName) return true;
				if (post.mentions.some((m) => matchesMemberTarget(m, memberName))) return true;
			}
			return false;
		});
	}

	const selected: BoardPost[] = [];
	let usedBytes = 0;
	let singleOversized = false;

	for (const post of filtered) {
		if (selected.length >= limit) break;
		const lineBytes = Buffer.byteLength(formatBoardPost(post) + "\n", "utf8");
		if (selected.length > 0 && usedBytes + lineBytes > maxBytes) break;
		if (selected.length === 0 && lineBytes > maxBytes) {
			selected.push(truncateSinglePost(post, maxBytes));
			usedBytes = maxBytes;
			singleOversized = true;
			break;
		}
		selected.push(post);
		usedBytes += lineBytes;
	}

	const remaining = Math.max(0, filtered.length - selected.length);
	const truncated = remaining > 0 || singleOversized;
	// Never report a cursor past the board head: a caller passing `since: 999`
	// must not silently mark unread posts as read.
	const lastReturnedSeq = selected.length > 0
		? selected[selected.length - 1]!.seq
		: Math.min(opts.since ?? 0, head);

	return { posts: selected, head, lastReturnedSeq, truncated, remaining };
}

export function formatBoardPage(result: ReadBoardResult): string {
	if (result.posts.length === 0) {
		return `No matching board posts (head #${result.head}).`;
	}
	const lines = result.posts.map(formatBoardPost);
	if (result.remaining > 0) {
		lines.push(
			`… (${result.remaining} more post${result.remaining === 1 ? "" : "s"} up to #${result.head}; call swarm_board({ since: ${result.lastReturnedSeq} }) to continue)`,
		);
	}
	return lines.join("\n");
}

export async function readMembersState(swarmDir: string): Promise<SwarmMembersState | undefined> {
	try {
		return JSON.parse(await readFile(join(swarmDir, MEMBERS_FILE_NAME), "utf8")) as SwarmMembersState;
	} catch {
		return undefined;
	}
}

export async function writeMembersState(swarmDir: string, state: SwarmMembersState): Promise<void> {
	await writeJsonAtomically(join(swarmDir, MEMBERS_FILE_NAME), state);
}

export async function readPlanState(swarmDir: string): Promise<SwarmPlanState | undefined> {
	try {
		return JSON.parse(await readFile(join(swarmDir, PLAN_FILE_NAME), "utf8")) as SwarmPlanState;
	} catch {
		return undefined;
	}
}

export async function writePlanState(swarmDir: string, plan: SwarmPlanState): Promise<void> {
	await writeJsonAtomically(join(swarmDir, PLAN_FILE_NAME), plan);
}
