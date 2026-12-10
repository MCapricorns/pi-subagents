import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	appendBoardPost,
	assertChannelWritable,
	BOARD_FILE_NAME,
	clearMemberBoardRead,
	DEFAULT_READ_MAX_BYTES,
	findInvalidMentionWarnings,
	formatBoardPage,
	matchesMemberTarget,
	normalizeChannelName,
	normalizeMemberName,
	parseMentions,
	primaryChannelFor,
	readBoard,
	readMemberBoardRead,
	readMembersState,
	readSpawnRequests,
	recordMemberBoardRead,
	validateChannelName,
	validateMemberName,
	writeMembersState,
	writeSpawnRequest,
} from "../src/swarm/board.ts";

describe("swarm mention parser and validation", () => {
	it("parses @name, @all, @#channel while ignoring emails, scoped packages, and @#main", () => {
		const parsed = parseMentions(
			"Hey @Parser and @VERIFIER, check alice@example.com, @earendil-works/pi-tui, @#Backend, @#main, @parser, @all, (@#backend), and @worker-1.",
		);
		assert.equal(parsed.all, true);
		assert.deepEqual(parsed.mentions, ["parser", "verifier", "worker-1"]);
		assert.deepEqual(parsed.channelMentions, ["backend"]);
	});

	it("matches exact member names and numbered shard group prefixes only", () => {
		assert.equal(matchesMemberTarget("worker", "worker"), true);
		assert.equal(matchesMemberTarget("worker", "worker-1"), true);
		assert.equal(matchesMemberTarget("worker", "worker-12"), true);
		assert.equal(matchesMemberTarget("worker", "worker-api"), false);
		assert.equal(matchesMemberTarget("worker-1", "worker-1"), true);
		assert.equal(matchesMemberTarget("worker-1", "worker-2"), false);
	});

	it("validates member and channel names and rejects reserved names", () => {
		assert.equal(validateMemberName("parser"), undefined);
		assert.equal(validateMemberName("worker-1"), undefined);
		assert.match(validateMemberName("coordinator") ?? "", /reserved/u);
		assert.match(validateMemberName("all") ?? "", /reserved/u);
		assert.match(validateMemberName("Upper") ?? "", /Invalid member name/u);
		assert.match(validateMemberName("1bad") ?? "", /Invalid member name/u);
		assert.equal(validateChannelName("main"), undefined);
		assert.equal(validateChannelName("api-v2"), undefined);
		assert.match(validateChannelName("Bad_Chan") ?? "", /Invalid channel name/u);
	});

	it("recognizes @mentions wrapped in Markdown emphasis such as **@verifier** and adjacent to CJK punctuation", () => {
		const parsed = parseMentions("Done. **@verifier** please check, and *@builder* too. 请@parser复核，再叫@audit-1。");
		assert.deepEqual(parsed.mentions, ["verifier", "builder", "parser", "audit-1"]);
		assert.equal(parsed.all, false);
		assert.equal(normalizeMemberName(" @Builder "), "builder");
		assert.equal(normalizeChannelName(" #Backend "), "backend");
		assert.equal(primaryChannelFor(["main", "old", "api"], { main: {}, old: { archived: true }, api: {} }), "api");
		assert.equal(primaryChannelFor(["main", "old"], { main: {}, old: { archived: true } }), "main");
	});

	it("flags unknown, retired, and archived mentions cleanly", () => {
		const warnings = findInvalidMentionWarnings(
			{ mentions: ["ghost", "old-worker", "builder"], channelMentions: ["archived-ch", "missing-ch"] },
			{
				channels: {
					main: {},
					"archived-ch": { archived: true },
				},
				members: [
					{ name: "builder", state: "waiting" },
					{ name: "old-worker", state: "retired" },
				],
			},
		);
		assert.equal(warnings.length, 4);
		assert.ok(warnings.some((w) => /unknown member @ghost/u.test(w)));
		assert.ok(warnings.some((w) => /@old-worker.*retired/u.test(w)));
		assert.ok(warnings.some((w) => /@#archived-ch.*archived/u.test(w)));
		assert.ok(warnings.some((w) => /unknown channel @#missing-ch/u.test(w)));
	});

	it("reports a fully retired shard group as retired and prefers an active shard over a retired namesake", () => {
		const warnings = findInvalidMentionWarnings(
			{ mentions: ["audit", "audit-9", "builder"], channelMentions: [] },
			{
				channels: { main: {} },
				members: [
					{ name: "audit-1", state: "retired" },
					{ name: "audit-2", state: "retired" },
					{ name: "builder", state: "retired" },
					{ name: "builder-2", state: "waiting" },
				],
			},
		);
		assert.deepEqual(warnings, ["@audit is retired and will not wake", "unknown member @audit-9 (active: @builder-2)"]);
	});

	it("validates writable channels via shared assertChannelWritable", () => {
		const channels = { main: {}, api: {}, old: { archived: true } };
		assert.equal(assertChannelWritable("#API", channels), "api");
		assert.throws(() => assertChannelWritable("Bad_Ch", channels), /Invalid channel name/u);
		assert.throws(() => assertChannelWritable("missing", channels), /Unknown channel "#missing".*#main, #api/u);
		assert.throws(() => assertChannelWritable("missing", channels, "Create it first."), /Create it first\./u);
		assert.throws(() => assertChannelWritable("old", channels), /archived and read-only/u);
	});
});

describe("swarm board atomic appends and cursor-safe pagination", () => {
	it("serializes concurrent appendBoardPost calls with strictly monotonic seq and zero corrupt lines", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-concurrent-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		const posts = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				appendBoardPost(dir, { from: "worker-" + ((i % 4) + 1), text: "Update #" + i + " @coordinator" }),
			),
		);
		const seqs = posts.map((p) => p.seq).sort((a, b) => a - b);
		assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));

		const raw = await readFile(join(dir, BOARD_FILE_NAME), "utf8");
		const lines = raw.trim().split("\n");
		assert.equal(lines.length, 20);
		for (const line of lines) {
			const parsed = JSON.parse(line);
			assert.equal(typeof parsed.seq, "number");
		}
		assert.equal(existsSync(join(dir, "board.lock")), false, "board.lock is removed after appends");

		// Stale lock recovery: a leftover board.lock owned by a dead PID is reaped automatically.
		const staleLock = join(dir, "board.lock");
		await writeFile(staleLock, "999999999\n1\n", "utf8");
		const oldTime = new Date(Date.now() - 2_000);
		await utimes(staleLock, oldTime, oldTime);
		const recovered = await appendBoardPost(dir, { from: "worker-1", text: "After stale lock" });
		assert.equal(recovered.seq, 21);
		assert.equal(existsSync(staleLock), false);
	});

	it("filters by channel while preserving cross-channel @mention, @#channel, and @all reach", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-channels-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		await appendBoardPost(dir, { from: "coordinator", channel: "main", text: "Kickoff" });
		await appendBoardPost(dir, { from: "api", channel: "backend", text: "Internal backend chatter" });
		await appendBoardPost(dir, { from: "api", channel: "backend", text: "Need @ui to inspect schema" });
		await appendBoardPost(dir, { from: "api", channel: "backend", text: "Heads up @#frontend" });
		await appendBoardPost(dir, { from: "api", channel: "backend", text: "Stop the line @all" });
		await appendBoardPost(dir, { from: "ui", channel: "frontend", text: "Frontend progress" });

		const uiView = await readBoard(dir, { memberName: "ui", memberChannels: ["main", "frontend"] });
		assert.deepEqual(uiView.posts.map((p) => p.seq), [1, 3, 4, 5, 6]);

		const backendOnly = await readBoard(dir, { channel: "backend" });
		assert.deepEqual(backendOnly.posts.map((p) => p.seq), [2, 3, 4, 5]);

		const allChannels = await readBoard(dir, { channel: "*" });
		assert.deepEqual(allChannels.posts.map((p) => p.seq), [1, 2, 3, 4, 5, 6]);
	});

	it("enforces maxBytes cap without advancing lastReturnedSeq past truncated posts", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-paginate-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		assert.equal(DEFAULT_READ_MAX_BYTES, 16_384);
		for (let i = 1; i <= 8; i++) {
			await appendBoardPost(dir, {
				from: "worker",
				text: "Message " + i + ": " + "x".repeat(120),
			});
		}

		const collected: number[] = [];
		let cursor = 0;
		let pages = 0;
		while (true) {
			const page = await readBoard(dir, { since: cursor, maxBytes: 380 });
			pages++;
			assert.ok(pages <= 10, "pagination must terminate cleanly");
			for (const post of page.posts) collected.push(post.seq);
			if (page.truncated) {
				assert.ok(page.lastReturnedSeq < page.head, "cursor must NEVER advance to head when truncated");
				assert.ok(page.remaining > 0);
				const formatted = formatBoardPage(page);
				assert.match(formatted, new RegExp("since: " + page.lastReturnedSeq, "u"));
			}
			cursor = page.lastReturnedSeq;
			if (!page.truncated) break;
		}
		assert.deepEqual(collected, [1, 2, 3, 4, 5, 6, 7, 8]);
		assert.ok(pages >= 3, "tight byte cap must split across multiple pages");

		const big = await appendBoardPost(dir, { from: "worker", text: "huge-" + "y".repeat(2000) });
		const single = await readBoard(dir, { since: 8, maxBytes: 220 });
		assert.equal(single.posts.length, 1);
		assert.equal(single.lastReturnedSeq, big.seq);
		assert.equal(single.truncated, true);
		assert.equal(single.remaining, 0);
		assert.match(single.posts[0]!.text, /truncated/u);
	});

	it("clamps an over-shooting cursor to the board head instead of marking unread posts as read", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-clamp-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		await appendBoardPost(dir, { from: "worker", text: "one" });
		await appendBoardPost(dir, { from: "worker", text: "two" });
		const beyond = await readBoard(dir, { since: 999 });
		assert.equal(beyond.posts.length, 0);
		assert.equal(beyond.head, 2);
		assert.equal(beyond.lastReturnedSeq, 2, "cursor never exceeds the real head");
		const exact = await readBoard(dir, { since: 2 });
		assert.equal(exact.lastReturnedSeq, 2);
	});

	it("starts a fresh line when a crash left a torn trailing record", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-torn-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		await appendBoardPost(dir, { from: "worker", text: "complete" });
		await writeFile(join(dir, BOARD_FILE_NAME), (await readFile(join(dir, BOARD_FILE_NAME), "utf8")) + '{"seq":2,"text":"torn', "utf8");
		const next = await appendBoardPost(dir, { from: "worker", text: "after crash" });
		assert.equal(next.seq, 2);
		const page = await readBoard(dir, { since: 0 });
		assert.deepEqual(page.posts.map((post) => post.text), ["complete", "after crash"]);
		assert.equal(page.head, 2);
	});

	it("starts a fresh line when the very first record is torn", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-torn-first-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		await writeFile(join(dir, BOARD_FILE_NAME), '{"seq":1,"text":"torn', "utf8");
		const next = await appendBoardPost(dir, { from: "worker", text: "after crash" });
		assert.equal(next.seq, 1);
		const page = await readBoard(dir, { since: 0 });
		assert.deepEqual(page.posts.map((post) => post.text), ["after crash"]);
		assert.equal(page.head, 1);
	});

	it("persists and reloads members.json atomically", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-state-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		const state = {
			title: "Parser refactor",
			goal: "Split parser and verifier",
			channels: { main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" } },
			members: {},
		};
		await writeMembersState(dir, state);
		assert.deepEqual(await readMembersState(dir), state);
	});

	it("filters board reads by from/tail and queues helper spawn requests atomically", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-filter-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		await appendBoardPost(dir, { from: "builder", text: "Post 1" });
		await appendBoardPost(dir, { from: "verifier", text: "Post 2" });
		await appendBoardPost(dir, { from: "builder", text: "Post 3" });
		await appendBoardPost(dir, { from: "builder", text: "Post 4" });

		const byAuthor = await readBoard(dir, { from: "@Builder", tail: 2 });
		assert.deepEqual(byAuthor.posts.map((p) => p.seq), [3, 4]);
		assert.equal(byAuthor.head, 4);

		const req = await writeSpawnRequest(dir, {
			from: "builder",
			name: "helper-check",
			role: "researcher",
			brief: "Check edge cases",
		});
		const loaded = await readSpawnRequests(dir);
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0]?.request.id, req.id);
		assert.equal(loaded[0]?.request.name, "helper-check");
	});

	it("supports includeSeqs, exclude filters, and merged per-member read receipts", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-board-receipts-"));
		t.after(() => rm(dir, { recursive: true, force: true }));

		await appendBoardPost(dir, { from: "coordinator", channel: "main", text: "@worker-1 start" });
		await appendBoardPost(dir, { from: "worker-1", channel: "backend", text: "@verifier deferred worktree post" });
		await appendBoardPost(dir, { from: "worker-2", channel: "main", text: "@verifier ready now" });

		// Exclude held post #2 while reading since #0.
		const withoutHeld = await readBoard(dir, {
			since: 0,
			exclude: (p) => p.seq === 2,
			memberName: "verifier",
			memberChannels: ["main"],
		});
		assert.deepEqual(withoutHeld.posts.map((p) => p.seq), [1, 3]);

		// Later includeSeqs delivers out-of-order #2 even when since >= 3 and #2 is in another channel.
		const outOfOrder = await readBoard(dir, {
			since: 3,
			includeSeqs: new Set([2]),
			memberName: "verifier",
			memberChannels: ["main"],
		});
		assert.deepEqual(outOfOrder.posts.map((p) => p.seq), [2]);

		// Per-member read receipts deduplicate seqs, track counts, merge ranges, reject path traversal, stay safe on Windows reserved names, and clear cleanly.
		assert.equal(await readMemberBoardRead(dir, "verifier"), undefined);
		await recordMemberBoardRead(dir, "verifier", { seqs: [3, 1], range: [0, 3] });
		await recordMemberBoardRead(dir, "verifier", { seqs: [2, 3], range: [3, 5] });
		await recordMemberBoardRead(dir, "verifier", { seqs: [8], range: [7, 8] });
		assert.deepEqual(await readMemberBoardRead(dir, "verifier"), {
			seqs: [1, 2, 3, 8],
			counts: { "1": 1, "2": 1, "3": 2, "8": 1 },
			ranges: [[0, 5], [7, 8]],
		});
		await clearMemberBoardRead(dir, "verifier");
		assert.equal(await readMemberBoardRead(dir, "verifier"), undefined);

		// Invalid / path-traversal names are safely ignored (fail-closed) and Windows device names (e.g. "con") use prefixed filenames safely.
		await recordMemberBoardRead(dir, "../members", { seqs: [1], range: [0, 1] });
		assert.equal(await readMemberBoardRead(dir, "../members"), undefined);
		assert.equal(existsSync(join(dir, "members.json")), false);
		await recordMemberBoardRead(dir, "con", { seqs: [2], range: [0, 2] });
		assert.deepEqual(await readMemberBoardRead(dir, "con"), { seqs: [2], counts: { "2": 1 }, ranges: [[0, 2]] });
		await clearMemberBoardRead(dir, "con");
		assert.equal(await readMemberBoardRead(dir, "con"), undefined);
	});
});
