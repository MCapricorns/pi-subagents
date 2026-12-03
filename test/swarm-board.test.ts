import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	appendBoardPost,
	BOARD_FILE_NAME,
	DEFAULT_READ_MAX_BYTES,
	formatBoardPage,
	matchesMemberTarget,
	parseMentions,
	readBoard,
	readMembersState,
	readPlanState,
	validateChannelName,
	validateMemberName,
	writeMembersState,
	writePlanState,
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

	it("recognizes @mentions wrapped in Markdown emphasis such as **@verifier**", () => {
		const parsed = parseMentions("Done. **@verifier** please check, and *@builder* too.");
		assert.deepEqual(parsed.mentions, ["verifier", "builder"]);
		assert.equal(parsed.all, false);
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

	it("persists and reloads members.json and plan.json atomically", async (t) => {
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

		const plan = {
			goal: { title: "Parser refactor", line: "Split parser and verifier" },
			threads: [{ id: "T1", title: "Parser", goal: "Rewrite tokenizer", members: ["parser"] }],
		};
		await writePlanState(dir, plan);
		assert.deepEqual(await readPlanState(dir), plan);
	});
});
