/** Shared Swarm message board, mention parser, state persistence, and cross-process atomic append/read helpers. */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ThinkingLevel } from "../configuration/config.ts";
import { writeJsonAtomically } from "../isolation/manifest-mutation.ts";
import { isProcessAlive } from "../isolation/temp-hygiene.ts";

export const SWARM_CHILD_TOOL_NAMES = ["swarm_post", "swarm_board"] as const;
export const SWARM_HELPER_TOOL_NAME = "swarm_spawn";
export const SWARM_ALL_TOOL_NAMES = ["swarm", "swarm_post", "swarm_board"] as const;
export const DEFAULT_CHANNEL = "main";
export const BOARD_FILE_NAME = "board.jsonl";
export const DEFAULT_READ_MAX_BYTES = 16_384;
export const SPAWN_REQUESTS_DIR = "requests";

const [LOCK_FILE, MEMBERS_FILE] = ["board.lock", "members.json"] as const;
const [LOCK_TIMEOUT_MS, LOCK_STALE_MS, LOCK_PID_GRACE_MS] = [4_000, 15_000, 250] as const;
const WIN_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const IDENTIFIER_PATTERN = "^[a-z][a-z0-9-]{0,31}$";
const IDENTIFIER_RE = /^[a-z][a-z0-9-]{0,31}$/u;
const RESERVED_NAMES = new Set(["coordinator", "all"]);
// Allow whitespace, punctuation, Markdown emphasis, and CJK before `@`, while
// rejecting email local-parts (`alice@example.com`) and scoped packages (`@scope/pkg`).
const MENTION_RE = /(?<![a-zA-Z0-9.%+\-/\\])(?<![a-zA-Z0-9]_)@(#?[a-zA-Z][a-zA-Z0-9-]{0,31})(?![a-zA-Z0-9_/-]|\.[a-zA-Z0-9])/gu;
const inProcessBoardQueues = new Map<string, Promise<void>>();

export interface SwarmSpawnRequest { id: string; from: string; name: string; role: "worker" | "researcher"; brief: string; isolation?: "shared" | "worktree"; createdAt: string }
export interface BoardPost { seq: number; time: string; from: string; channel: string; text: string; mentions: string[]; all: boolean; channelMentions: string[] }
export interface SwarmChannelRecord { topic?: string; creator: string; archived?: boolean; createdAt: string }
export type SwarmMemberStatus = "queued" | "working" | "waiting" | "failed" | "retired";
export type SwarmMemberRole = "worker" | "researcher" | "verifier";
export interface SwarmMemberRecord {
	name: string; role: SwarmMemberRole; state: SwarmMemberStatus; cwd: string; isolation: "shared" | "worktree";
	channels: string[]; model?: string; thinking?: ThinkingLevel; brief: string;
	lastReadSeq: number; lastPostSeq: number; createdAt: string; runId?: number; lastError?: string;
}
export interface SwarmMembersState { title: string; goal?: string; done?: boolean; channels: Record<string, SwarmChannelRecord>; members: Record<string, SwarmMemberRecord> }
export interface SwarmPlanThread { id: string; title: string; goal: string; members: string[]; status?: "pending" | "in_progress" | "verifying" | "done" | "blocked" }
export interface ReadBoardOptions { since?: number; seqs?: readonly number[]; channel?: string; from?: string; memberName?: string; memberChannels?: readonly string[]; limit?: number; tail?: number; maxBytes?: number }
export interface ReadBoardResult { posts: BoardPost[]; head: number; lastReturnedSeq: number; truncated: boolean; remaining: number }

export const normalizeMemberName = (raw: string): string => raw.trim().replace(/^@/u, "").toLowerCase();
export const normalizeChannelName = (raw: string): string => raw.trim().replace(/^#/u, "").toLowerCase();
export const primaryChannelFor = (
	channels: readonly string[],
	channelRecords?: Readonly<Record<string, Pick<SwarmChannelRecord, "archived">>>,
): string => channels.find((ch) => ch !== DEFAULT_CHANNEL && !channelRecords?.[ch]?.archived) ?? DEFAULT_CHANNEL;
export const matchesMemberTarget = (mention: string, memberName: string): boolean =>
	mention === memberName || (memberName.startsWith(`${mention}-`) && /^\d+$/u.test(memberName.slice(mention.length + 1)));
export const validateChannelName = (name: string): string | undefined =>
	IDENTIFIER_RE.test(name) ? undefined : `Invalid channel name "${name}": must match ${IDENTIFIER_PATTERN}.`;
export const validateMemberName = (name: string): string | undefined =>
	!IDENTIFIER_RE.test(name) ? `Invalid member name "${name}": must match ${IDENTIFIER_PATTERN}.` : RESERVED_NAMES.has(name) ? `Member name "${name}" is reserved.` : undefined;

export function countSwarmMemberStates(members: ReadonlyArray<{ state: SwarmMemberStatus | string }>) {
	const counts = { working: 0, waiting: 0, failed: 0 };
	for (const { state } of members) {
		if (state === "working" || state === "queued") counts.working++;
		else if (state === "waiting" || state === "failed") counts[state]++;
	}
	return counts;
}

export function findInvalidMentionWarnings(
	post: Pick<BoardPost, "mentions" | "channelMentions">,
	state: { members: ReadonlyArray<{ name: string; state: SwarmMemberStatus }>; channels: Readonly<Record<string, Pick<SwarmChannelRecord, "archived">>> },
): string[] {
	const warnings: string[] = [];
	const active = state.members.filter((m) => m.state !== "retired").map((m) => m.name);
	const retired = new Set(state.members.filter((m) => m.state === "retired").map((m) => m.name));
	const openCh = Object.entries(state.channels).filter(([, rec]) => !rec.archived).map(([n]) => `#${n}`).join(", ");
	for (const mention of post.mentions) {
		if (mention === "coordinator" || active.some((n) => matchesMemberTarget(mention, n))) continue;
		warnings.push(retired.has(mention)
			? `@${mention} is retired and will not wake`
			: `unknown member @${mention}${active.length ? ` (active: ${active.map((n) => `@${n}`).join(", ")})` : ""}`);
	}
	for (const ch of post.channelMentions) {
		const meta = state.channels[ch];
		if (!meta) warnings.push(`unknown channel @#${ch}${openCh ? ` (available: ${openCh})` : ""}`);
		else if (meta.archived) warnings.push(`channel @#${ch} is archived`);
	}
	return warnings;
}

export function parseMentions(text: string): { mentions: string[]; all: boolean; channelMentions: string[] } {
	const mentions = new Set<string>(), channelMentions = new Set<string>();
	let all = false;
	MENTION_RE.lastIndex = 0;
	for (const match of text.matchAll(MENTION_RE)) {
		const raw = match[1]!.toLowerCase();
		if (raw === "all") all = true;
		else if (raw.startsWith("#")) { const ch = raw.slice(1); if (ch !== DEFAULT_CHANNEL) channelMentions.add(ch); }
		else mentions.add(raw);
	}
	return { mentions: [...mentions], all, channelMentions: [...channelMentions] };
}

export async function writeSpawnRequest(swarmDir: string, input: Omit<SwarmSpawnRequest, "id" | "createdAt">): Promise<SwarmSpawnRequest> {
	const dir = join(swarmDir, SPAWN_REQUESTS_DIR);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const request: SwarmSpawnRequest = { ...input, id, createdAt: new Date().toISOString() };
	await writeJsonAtomically(join(dir, `${id}.json`), request);
	return request;
}

export async function readSpawnRequests(swarmDir: string): Promise<Array<{ filePath: string; request: SwarmSpawnRequest }>> {
	const dir = join(swarmDir, SPAWN_REQUESTS_DIR);
	let entries: string[];
	try { entries = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort(); } catch { return []; }
	const out: Array<{ filePath: string; request: SwarmSpawnRequest }> = [];
	for (const name of entries) {
		const filePath = join(dir, name);
		try {
			const p = JSON.parse(await readFile(filePath, "utf8")) as Partial<SwarmSpawnRequest>;
			if (typeof p.id === "string" && typeof p.from === "string" && typeof p.name === "string" && (p.role === "worker" || p.role === "researcher") && typeof p.brief === "string") {
				out.push({ filePath, request: p as SwarmSpawnRequest });
				continue;
			}
		} catch { /* malformed */ }
		await rm(filePath, { force: true }).catch(() => undefined);
	}
	return out;
}

async function readAllBoardPosts(swarmDir: string): Promise<{ posts: BoardPost[]; head: number; endsWithNewline: boolean }> {
	let raw: string;
	try { raw = await readFile(join(swarmDir, BOARD_FILE_NAME), "utf8"); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { posts: [], head: 0, endsWithNewline: true };
		throw error;
	}
	const posts: BoardPost[] = [];
	let head = 0;
	const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const p = JSON.parse(trimmed) as Partial<BoardPost>;
			if (typeof p.seq !== "number" || !Number.isInteger(p.seq) || p.seq <= 0 || typeof p.from !== "string" || typeof p.text !== "string") continue;
			posts.push({
				seq: p.seq, time: typeof p.time === "string" ? p.time : "", from: p.from,
				channel: typeof p.channel === "string" && p.channel ? p.channel : DEFAULT_CHANNEL,
				text: p.text, mentions: strs(p.mentions), all: p.all === true, channelMentions: strs(p.channelMentions),
			});
			if (p.seq > head) head = p.seq;
		} catch { /* ignore partial or malformed trailing line */ }
	}
	return { posts, head, endsWithNewline: raw.length === 0 || raw.endsWith("\n") };
}

/** Reap a crashed writer's lock after verifying (ino, size, mtimeMs) unchanged. Our own pid counts as
 * crashed: the in-process queue serializes every lock holder here, so such a lock is a failed unlink. */
async function tryReapStaleBoardLock(lockPath: string): Promise<void> {
	try {
		const st = await stat(lockPath);
		const ageMs = Date.now() - st.mtimeMs;
		if (ageMs < LOCK_PID_GRACE_MS) return;
		const pid = Number.parseInt((await readFile(lockPath, "utf8").catch(() => "")).split(/\s+/u)[0] ?? "", 10);
		if (ageMs <= LOCK_STALE_MS && !(Number.isInteger(pid) && pid > 0 && (pid === process.pid || !isProcessAlive(pid)))) return;
		const cur = await stat(lockPath).catch(() => undefined);
		if (cur && cur.ino === st.ino && cur.size === st.size && cur.mtimeMs === st.mtimeMs) await unlink(lockPath).catch(() => undefined);
	} catch { /* lock already released or unreadable */ }
}

async function unlinkBoardLock(lockPath: string): Promise<void> {
	for (let attempt = 0; attempt < 4; attempt++) {
		try { await unlink(lockPath); return; } catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform === "win32" && code && WIN_RETRY_CODES.has(code)) { await delay(10 * (attempt + 1)); continue; }
			return;
		}
	}
}

async function withCrossProcessBoardLock<T>(swarmDir: string, fn: () => Promise<T>): Promise<T> {
	const lockPath = join(swarmDir, LOCK_FILE);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (let attempt = 0; ; attempt++) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try { await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8"); } finally { await handle.close(); }
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (code !== "EEXIST" && !(process.platform === "win32" && WIN_RETRY_CODES.has(code))) throw error;
			if (code === "EEXIST") await tryReapStaleBoardLock(lockPath);
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for swarm board lock: ${lockPath}`);
			await delay(Math.min(40, 8 + attempt * 2) + Math.floor(Math.random() * 18));
		}
	}
	try { return await fn(); } finally { await unlinkBoardLock(lockPath); }
}

/** Run tasks one at a time in call order. The stored tail never rejects, so a failed task surfaces only to its caller. */
export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return (fn) => {
		const next = tail.then(fn);
		tail = next.then(() => undefined, () => undefined);
		return next;
	};
}

function withBoardLock<T>(swarmDir: string, fn: () => Promise<T>): Promise<T> {
	const prior = inProcessBoardQueues.get(swarmDir) ?? Promise.resolve();
	const next = prior.then(() => withCrossProcessBoardLock(swarmDir, fn));
	// The queued tail swallows failures (callers get them via `next`), so it never becomes an unhandled rejection.
	const settled: Promise<void> = next.then(() => undefined, () => undefined).then(() => { if (inProcessBoardQueues.get(swarmDir) === settled) inProcessBoardQueues.delete(swarmDir); });
	inProcessBoardQueues.set(swarmDir, settled);
	return next;
}

export async function appendBoardPost(swarmDir: string, input: { from: string; text: string; channel?: string }): Promise<BoardPost> {
	const text = input.text.trim();
	if (!text) throw new Error("Board post text must not be empty.");
	const channel = input.channel ? normalizeChannelName(input.channel) || DEFAULT_CHANNEL : DEFAULT_CHANNEL;
	const parsed = parseMentions(text);
	return withBoardLock(swarmDir, async () => {
		const { head, endsWithNewline } = await readAllBoardPosts(swarmDir);
		const post: BoardPost = { seq: head + 1, time: new Date().toISOString(), from: input.from, channel, text, ...parsed };
		// Prefix a newline if a prior crash left a torn trailing line without `\n`.
		await appendFile(join(swarmDir, BOARD_FILE_NAME), `${head > 0 && !endsWithNewline ? "\n" : ""}${JSON.stringify(post)}\n`, "utf8");
		return post;
	});
}

export async function readAllBoardPostsSince(swarmDir: string, since = 0): Promise<{ posts: BoardPost[]; head: number }> {
	const { posts, head } = await readAllBoardPosts(swarmDir);
	return { posts: posts.filter((p) => p.seq > since), head };
}

const formatPostTime = (iso: string): string => /T(\d{2}:\d{2})/u.exec(iso)?.[1] ?? "00:00";
export const formatBoardPost = (post: BoardPost): string => `[#${post.seq} #${post.channel} ${post.from} ${formatPostTime(post.time)}] ${post.text}`;

function truncateSinglePost(post: BoardPost, maxBytes: number): BoardPost {
	const suffix = "… (truncated)";
	const overhead = Buffer.byteLength(`[#${post.seq} #${post.channel} ${post.from} ${formatPostTime(post.time)}] ${suffix}\n`, "utf8");
	const buf = Buffer.from(post.text, "utf8");
	let end = Math.min(buf.length, Math.max(16, maxBytes - overhead));
	while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
	return { ...post, text: buf.subarray(0, end).toString("utf8") + suffix };
}

/** Paginated, byte-bounded board read; callers must advance cursors only to `lastReturnedSeq`. */
export async function readBoard(swarmDir: string, opts: ReadBoardOptions = {}): Promise<ReadBoardResult> {
	const { posts: allPosts, head } = await readAllBoardPosts(swarmDir);
	const maxBytes = opts.maxBytes ?? DEFAULT_READ_MAX_BYTES;
	const limit = opts.limit && opts.limit > 0 ? opts.limit : Number.POSITIVE_INFINITY;
	const seqSet = opts.seqs?.length ? new Set(opts.seqs) : undefined;
	let filtered = seqSet
		? allPosts.filter((p) => seqSet.has(p.seq))
		: opts.since !== undefined ? allPosts.filter((p) => p.seq > opts.since!) : allPosts;

	const reqChannel = opts.channel ? normalizeChannelName(opts.channel) : undefined;
	if (reqChannel && reqChannel !== "*") {
		filtered = filtered.filter((p) => p.channel === reqChannel);
	} else if (!reqChannel && opts.memberChannels) {
		const chSet = new Set([DEFAULT_CHANNEL, ...opts.memberChannels.map((c) => c.toLowerCase())]);
		const member = opts.memberName?.toLowerCase();
		filtered = filtered.filter((p) =>
			chSet.has(p.channel) || p.all || p.channelMentions.some((c) => chSet.has(c))
			|| (member !== undefined && (p.from === member || p.mentions.some((m) => matchesMemberTarget(m, member)))));
	}
	const reqFrom = opts.from ? normalizeMemberName(opts.from) : undefined;
	if (reqFrom) filtered = filtered.filter((p) => p.from.toLowerCase() === reqFrom);
	const tailCount = opts.tail && opts.tail > 0 ? Math.floor(opts.tail) : undefined;
	if (tailCount !== undefined && filtered.length > tailCount) filtered = filtered.slice(-tailCount);

	const selected: BoardPost[] = [];
	let usedBytes = 0, singleOversized = false;
	for (const post of filtered) {
		if (selected.length >= limit) break;
		const lineBytes = Buffer.byteLength(`${formatBoardPost(post)}\n`, "utf8");
		if (selected.length > 0 && usedBytes + lineBytes > maxBytes) break;
		if (selected.length === 0 && lineBytes > maxBytes) { selected.push(truncateSinglePost(post, maxBytes)); singleOversized = true; break; }
		selected.push(post);
		usedBytes += lineBytes;
	}
	const remaining = Math.max(0, filtered.length - selected.length);
	// Never report a cursor past the board head (`since: 999` must not mark unread posts read).
	const lastReturnedSeq = selected.length > 0 ? selected.at(-1)!.seq : Math.min(opts.since ?? 0, head);
	return { posts: selected, head, lastReturnedSeq, truncated: remaining > 0 || singleOversized, remaining };
}

export function formatBoardPage(result: ReadBoardResult, continuation?: { channel?: string; from?: string }): string {
	if (result.posts.length === 0) return `No matching board posts (head #${result.head}).`;
	const lines = result.posts.map(formatBoardPost);
	if (result.remaining > 0) {
		const args = [
			`since: ${result.lastReturnedSeq}`,
			...(continuation?.channel ? [`channel: ${JSON.stringify(continuation.channel)}`] : []),
			...(continuation?.from ? [`from: ${JSON.stringify(continuation.from)}`] : []),
		].join(", ");
		lines.push(`… (${result.remaining} more post${result.remaining === 1 ? "" : "s"} up to #${result.head}; call swarm_board({ ${args} }) to continue)`);
	}
	return lines.join("\n");
}

const readJson = async <T>(filePath: string): Promise<T | undefined> => {
	try { return JSON.parse(await readFile(filePath, "utf8")) as T; } catch { return undefined; }
};
export const readMembersState = (swarmDir: string) => readJson<SwarmMembersState>(join(swarmDir, MEMBERS_FILE));
export const writeMembersState = (swarmDir: string, state: SwarmMembersState) => writeJsonAtomically(join(swarmDir, MEMBERS_FILE), state);
