/** Shared Swarm message board, mention parser, state persistence, and cross-process atomic append/read helpers. */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode, isPathInside, withFileLock, writeJsonAtomically } from "../storage/fs.ts";
import type { ThinkingLevel } from "../core/config.ts";

export const SWARM_CHILD_TOOL_NAMES = ["swarm_post", "swarm_board"] as const;
export const SWARM_HELPER_TOOL_NAME = "swarm_spawn", DEFAULT_CHANNEL = "main", BOARD_FILE_NAME = "board.jsonl", DEFAULT_READ_MAX_BYTES = 16_384, SPAWN_REQUESTS_DIR = "requests";
const [LOCK_FILE, MEMBERS_FILE, MEMBER_READS_DIR] = ["board.lock", "members.json", "reads"] as const;
const MAX_RECORDED_READ_SEQS = 2_000, MAX_RECORDED_READ_RANGES = 128;
const IDENTIFIER_PATTERN = "^[a-z][a-z0-9-]{0,31}$", IDENTIFIER_RE = /^[a-z][a-z0-9-]{0,31}$/u, RESERVED_NAMES = new Set(["coordinator", "all"]);
// Allow whitespace, punctuation, Markdown emphasis, and CJK before `@`; reject emails and scoped packages.
const MENTION_RE = /(?<![a-zA-Z0-9.%+\-/\\])(?<![a-zA-Z0-9]_)@(#?[a-zA-Z][a-zA-Z0-9-]{0,31})(?![a-zA-Z0-9_/-]|\.[a-zA-Z0-9])/gu;

export interface SwarmSpawnRequest { id: string; from: string; name: string; role: "worker" | "researcher"; brief: string; isolation?: "shared" | "worktree"; createdAt: string }
export interface BoardPost { seq: number; time: string; from: string; channel: string; text: string; mentions: string[]; all: boolean; channelMentions: string[] }
export interface SwarmChannelRecord { topic?: string; creator: string; archived?: boolean; createdAt: string }
export type SwarmMemberStatus = "queued" | "working" | "waiting" | "failed" | "retired";
export type SwarmMemberRole = "worker" | "researcher" | "verifier";
export interface SwarmMemberRecord {
	name: string; role: SwarmMemberRole; state: SwarmMemberStatus; cwd: string; isolation: "shared" | "worktree";
	channels: string[]; model?: string; thinking?: ThinkingLevel; brief: string; lastReadSeq: number; lastPostSeq: number; createdAt: string; runId?: number; lastError?: string;
}
export interface SwarmMembersState { title: string; goal?: string; done?: boolean; channels: Record<string, SwarmChannelRecord>; members: Record<string, SwarmMemberRecord> }
export interface SwarmPlanThread { id: string; title: string; goal: string; members: string[]; status?: "pending" | "in_progress" | "verifying" | "done" | "blocked" }
export interface ReadBoardOptions { since?: number; seqs?: readonly number[]; includeSeqs?: ReadonlySet<number>; exclude?: (post: BoardPost) => boolean; channel?: string; from?: string; memberName?: string; memberChannels?: readonly string[]; limit?: number; tail?: number; maxBytes?: number }
export interface ReadBoardResult { posts: BoardPost[]; head: number; lastReturnedSeq: number; truncated: boolean; remaining: number }
export interface MemberReadReceipt { seqs: number[]; counts: Record<string, number>; ranges: Array<[number, number]> }

export const normalizeMemberName = (raw: string): string => raw.trim().replace(/^@/u, "").toLowerCase();
export const normalizeChannelName = (raw: string): string => raw.trim().replace(/^#/u, "").toLowerCase();
export const primaryChannelFor = (channels: readonly string[], recs?: Readonly<Record<string, Pick<SwarmChannelRecord, "archived">>>): string =>
	channels.find((ch) => ch !== DEFAULT_CHANNEL && !recs?.[ch]?.archived) ?? DEFAULT_CHANNEL;
export const matchesMemberTarget = (mention: string, memberName: string): boolean =>
	mention === memberName || (memberName.startsWith(`${mention}-`) && /^\d+$/u.test(memberName.slice(mention.length + 1)));
export const validateChannelName = (name: string): string | undefined => (IDENTIFIER_RE.test(name) ? undefined : `Invalid channel name "${name}": must match ${IDENTIFIER_PATTERN}.`);
export const validateMemberName = (name: string): string | undefined =>
	!IDENTIFIER_RE.test(name) ? `Invalid member name "${name}": must match ${IDENTIFIER_PATTERN}.` : RESERVED_NAMES.has(name) ? `Member name "${name}" is reserved.` : undefined;

export function assertChannelWritable(rawChannel: string, channels?: Readonly<Record<string, Pick<SwarmChannelRecord, "archived">>>, missingHint?: string): string {
	const channel = normalizeChannelName(rawChannel), err = validateChannelName(channel);
	if (err) throw new Error(err);
	if (channels) {
		const meta = channels[channel];
		if (!meta) {
			const open = Object.entries(channels).filter(([, m]) => !m.archived).map(([n]) => `#${n}`).join(", ") || "#main";
			throw new Error(`Unknown channel "#${channel}". ${missingHint ?? `Available channels: ${open}.`}`);
		}
		if (meta.archived) throw new Error(`Channel "#${channel}" is archived and read-only.`);
	}
	return channel;
}

export function countSwarmMemberStates(members: ReadonlyArray<{ state: SwarmMemberStatus | string }>) {
	const counts = { working: 0, waiting: 0, failed: 0 };
	for (const { state } of members) { if (state === "working" || state === "queued") counts.working++; else if (state === "waiting" || state === "failed") counts[state]++; }
	return counts;
}

export function findInvalidMentionWarnings(
	post: Pick<BoardPost, "mentions" | "channelMentions">,
	state: { members: ReadonlyArray<{ name: string; state: SwarmMemberStatus }>; channels: Readonly<Record<string, Pick<SwarmChannelRecord, "archived">>> },
): string[] {
	const warnings: string[] = [], active = state.members.filter((m) => m.state !== "retired").map((m) => m.name);
	const retired = state.members.filter((m) => m.state === "retired").map((m) => m.name);
	const openCh = Object.entries(state.channels).filter(([, rec]) => !rec.archived).map(([n]) => `#${n}`).join(", ");
	for (const mention of post.mentions) {
		if (mention === "coordinator" || active.some((n) => matchesMemberTarget(mention, n))) continue;
		// Match shard groups on the retired side too: a whole retired audit-1..N group must report "retired", not "unknown".
		warnings.push(retired.some((n) => matchesMemberTarget(mention, n)) ? `@${mention} is retired and will not wake` : `unknown member @${mention}${active.length ? ` (active: ${active.map((n) => `@${n}`).join(", ")})` : ""}`);
	}
	for (const ch of post.channelMentions) {
		const meta = state.channels[ch];
		if (!meta) warnings.push(`unknown channel @#${ch}${openCh ? ` (available: ${openCh})` : ""}`);
		else if (meta.archived) warnings.push(`channel @#${ch} is archived`);
	}
	return warnings;
}

export function parseMentions(text: string): { mentions: string[]; all: boolean; channelMentions: string[] } {
	const mentions = new Set<string>(), channelMentions = new Set<string>(); let all = false;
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
	const dir = join(swarmDir, SPAWN_REQUESTS_DIR), id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	await mkdir(dir, { recursive: true, mode: 0o700 });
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
			if (typeof p.id === "string" && typeof p.from === "string" && typeof p.name === "string" && (p.role === "worker" || p.role === "researcher") && typeof p.brief === "string") { out.push({ filePath, request: p as SwarmSpawnRequest }); continue; }
		} catch {}
		await rm(filePath, { force: true }).catch(() => undefined);
	}
	return out;
}

async function readAllBoardPosts(swarmDir: string): Promise<{ posts: BoardPost[]; head: number; endsWithNewline: boolean }> {
	let raw: string;
	try { raw = await readFile(join(swarmDir, BOARD_FILE_NAME), "utf8"); } catch (e) { if (errnoCode(e) === "ENOENT") return { posts: [], head: 0, endsWithNewline: true }; throw e; }
	const posts: BoardPost[] = [], strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	let head = 0;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim(); if (!trimmed) continue;
		try {
			const p = JSON.parse(trimmed) as Partial<BoardPost>;
			if (typeof p.seq !== "number" || !Number.isInteger(p.seq) || p.seq <= 0 || typeof p.from !== "string" || typeof p.text !== "string") continue;
			posts.push({ seq: p.seq, time: typeof p.time === "string" ? p.time : "", from: p.from, channel: typeof p.channel === "string" && p.channel ? p.channel : DEFAULT_CHANNEL, text: p.text, mentions: strs(p.mentions), all: p.all === true, channelMentions: strs(p.channelMentions) });
			if (p.seq > head) head = p.seq;
		} catch {}
	}
	return { posts, head, endsWithNewline: raw.length === 0 || raw.endsWith("\n") };
}

export async function appendBoardPost(swarmDir: string, input: { from: string; text: string; channel?: string }): Promise<BoardPost> {
	const text = input.text.trim(); if (!text) throw new Error("Board post text must not be empty.");
	const channel = input.channel ? normalizeChannelName(input.channel) || DEFAULT_CHANNEL : DEFAULT_CHANNEL, parsed = parseMentions(text);
	return withFileLock(join(swarmDir, LOCK_FILE), async () => {
		const { head, endsWithNewline } = await readAllBoardPosts(swarmDir);
		const post: BoardPost = { seq: head + 1, time: new Date().toISOString(), from: input.from, channel, text, ...parsed };
		// Start a fresh line whenever the file does not end in one — including a torn first record with head === 0.
		await appendFile(join(swarmDir, BOARD_FILE_NAME), `${!endsWithNewline ? "\n" : ""}${JSON.stringify(post)}\n`, "utf8");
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
	const suffix = "… (truncated)", buf = Buffer.from(post.text, "utf8");
	let end = Math.min(buf.length, Math.max(16, maxBytes - Buffer.byteLength(`[#${post.seq} #${post.channel} ${post.from} ${formatPostTime(post.time)}] ${suffix}\n`, "utf8")));
	while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
	return { ...post, text: buf.subarray(0, end).toString("utf8") + suffix };
}

/** Paginated, byte-bounded board read; callers must advance cursors only to `lastReturnedSeq`. */
export async function readBoard(swarmDir: string, opts: ReadBoardOptions = {}): Promise<ReadBoardResult> {
	const { posts: allPosts, head } = await readAllBoardPosts(swarmDir);
	const maxBytes = opts.maxBytes ?? DEFAULT_READ_MAX_BYTES, limit = opts.limit && opts.limit > 0 ? opts.limit : Number.POSITIVE_INFINITY;
	const seqSet = opts.seqs?.length ? new Set(opts.seqs) : undefined, includeSeqs = opts.includeSeqs?.size ? opts.includeSeqs : undefined;
	let filtered = seqSet ? allPosts.filter((p) => seqSet.has(p.seq)) : opts.since !== undefined ? allPosts.filter((p) => p.seq > opts.since! || Boolean(includeSeqs?.has(p.seq))) : allPosts;
	if (opts.exclude) filtered = filtered.filter((p) => !opts.exclude!(p));
	const reqChannel = opts.channel ? normalizeChannelName(opts.channel) : undefined;
	if (reqChannel && reqChannel !== "*") filtered = filtered.filter((p) => p.channel === reqChannel);
	else if (!reqChannel && opts.memberChannels) {
		const chSet = new Set([DEFAULT_CHANNEL, ...opts.memberChannels.map((c) => c.toLowerCase())]), member = opts.memberName?.toLowerCase();
		filtered = filtered.filter((p) => Boolean(includeSeqs?.has(p.seq)) || chSet.has(p.channel) || p.all || p.channelMentions.some((c) => chSet.has(c)) || (member !== undefined && (p.from === member || p.mentions.some((m) => matchesMemberTarget(m, member)))));
	}
	const reqFrom = opts.from ? normalizeMemberName(opts.from) : undefined;
	if (reqFrom) filtered = filtered.filter((p) => p.from.toLowerCase() === reqFrom);
	const tailCount = opts.tail && opts.tail > 0 ? Math.floor(opts.tail) : undefined;
	if (tailCount !== undefined && filtered.length > tailCount) filtered = filtered.slice(-tailCount);

	const selected: BoardPost[] = []; let usedBytes = 0, singleOversized = false;
	for (const post of filtered) {
		if (selected.length >= limit) break;
		const lineBytes = Buffer.byteLength(`${formatBoardPost(post)}\n`, "utf8");
		if (selected.length > 0 && usedBytes + lineBytes > maxBytes) break;
		if (selected.length === 0 && lineBytes > maxBytes) { selected.push(truncateSinglePost(post, maxBytes)); singleOversized = true; break; }
		selected.push(post); usedBytes += lineBytes;
	}
	const remaining = Math.max(0, filtered.length - selected.length), lastReturnedSeq = selected.length > 0 ? selected.at(-1)!.seq : Math.min(opts.since ?? 0, head);
	return { posts: selected, head, lastReturnedSeq, truncated: remaining > 0 || singleOversized, remaining };
}

export function formatBoardPage(result: ReadBoardResult, continuation?: { channel?: string; from?: string }): string {
	if (!result.posts.length) return `No matching board posts (head #${result.head}).`;
	const lines = result.posts.map(formatBoardPost);
	if (result.remaining > 0) {
		const args = [`since: ${result.lastReturnedSeq}`, ...(continuation?.channel ? [`channel: ${JSON.stringify(continuation.channel)}`] : []), ...(continuation?.from ? [`from: ${JSON.stringify(continuation.from)}`] : [])].join(", ");
		lines.push(`… (${result.remaining} more post${result.remaining === 1 ? "" : "s"} up to #${result.head}; call swarm_board({ ${args} }) to continue)`);
	}
	return lines.join("\n");
}

export const readMembersState = async (swarmDir: string): Promise<SwarmMembersState | undefined> => { try { return JSON.parse(await readFile(join(swarmDir, MEMBERS_FILE), "utf8")) as SwarmMembersState; } catch { return undefined; } };
export const writeMembersState = (swarmDir: string, state: SwarmMembersState): Promise<void> => writeJsonAtomically(join(swarmDir, MEMBERS_FILE), state);

const readReceiptPath = (swarmDir: string, memberName: string): string | undefined => {
	const name = normalizeMemberName(memberName);
	if (!IDENTIFIER_RE.test(name)) return undefined;
	const dir = join(swarmDir, MEMBER_READS_DIR), target = join(dir, `member-${name}.json`);
	return isPathInside(dir, target) ? target : undefined;
};
export async function readMemberBoardRead(swarmDir: string, memberName: string): Promise<MemberReadReceipt | undefined> {
	const path = readReceiptPath(swarmDir, memberName); if (!path) return undefined;
	try {
		const raw = JSON.parse(await readFile(path, "utf8")) as Partial<MemberReadReceipt>;
		const counts: Record<string, number> = {};
		if (raw.counts && typeof raw.counts === "object") {
			for (const [k, v] of Object.entries(raw.counts)) {
				const seq = Number(k);
				if (Number.isInteger(seq) && seq > 0 && typeof v === "number" && Number.isInteger(v) && v > 0) counts[String(seq)] = v;
			}
		}
		const seqSet = new Set<number>(Object.keys(counts).map(Number));
		if (Array.isArray(raw.seqs)) for (const n of raw.seqs) if (typeof n === "number" && Number.isInteger(n) && n > 0) { seqSet.add(n); counts[String(n)] ??= 1; }
		const seqs = [...seqSet].sort((a, b) => a - b);
		const ranges = Array.isArray(raw.ranges) ? raw.ranges.filter((r): r is [number, number] => Array.isArray(r) && r.length === 2 && typeof r[0] === "number" && typeof r[1] === "number" && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= 0 && r[1] >= r[0]) : [];
		return seqs.length || ranges.length ? { seqs, counts, ranges } : undefined;
	} catch { return undefined; }
}
export async function recordMemberBoardRead(swarmDir: string, memberName: string, update: { seqs?: readonly number[]; range?: [number, number] }): Promise<void> {
	const path = readReceiptPath(swarmDir, memberName); if (!path) return;
	const prev = await readMemberBoardRead(swarmDir, memberName) ?? { seqs: [], counts: {}, ranges: [] }, counts: Record<string, number> = { ...prev.counts };
	for (const n of new Set(update.seqs ?? [])) if (Number.isInteger(n) && n > 0) counts[String(n)] = (counts[String(n)] ?? 0) + 1;
	const seqs = Object.keys(counts).map(Number).sort((a, b) => a - b).slice(-MAX_RECORDED_READ_SEQS);
	const keptCounts = Object.fromEntries(seqs.map((n) => [String(n), counts[String(n)]!])), ranges = [...prev.ranges];
	if (update.range && update.range[1] >= update.range[0] && update.range[1] > 0) ranges.push(update.range);
	ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Array<[number, number]> = [];
	for (const [start, end] of ranges) {
		const last = merged.at(-1);
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	await writeJsonAtomically(path, { seqs, counts: keptCounts, ranges: merged.slice(-MAX_RECORDED_READ_RANGES) });
}
export const clearMemberBoardRead = (swarmDir: string, memberName: string): Promise<void> => {
	const path = readReceiptPath(swarmDir, memberName);
	return path ? rm(path, { force: true }).catch(() => undefined) : Promise.resolve();
};
