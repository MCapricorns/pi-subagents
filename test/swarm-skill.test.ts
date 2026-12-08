import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readMemberBoardRead, writeMembersState } from "../src/swarm/board.ts";
import registerSwarmMemberExtension from "../src/swarm/member-extension.ts";

describe("bundled swarm skill and package manifest", () => {
	it("ships skills/swarm/SKILL.md with progressive-disclosure frontmatter and difficulty triggers", async () => {
		const raw = await readFile(new URL("../skills/swarm/SKILL.md", import.meta.url), "utf8");
		const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(raw);
		assert.ok(match, "SKILL.md must begin with YAML frontmatter");
		const [, frontmatter, body] = match;

		assert.match(frontmatter!, /^name:\s*swarm\s*$/mu);
		assert.doesNotMatch(frontmatter!, /disable-model-invocation:\s*true/u, "model-driven progressive disclosure must stay enabled");
		assert.match(frontmatter!, /^description:/mu);
		assert.match(frontmatter!, /3\+|high-complexity/iu, "description must specify complexity threshold");
		assert.match(frontmatter!, /Do not use/u, "description must include explicit negative triggers");

		assert.match(body!, /\/swarm/u);
		assert.match(body!, /action:\s*"start"/u);
		assert.match(body!, /action:\s*"end"/u);
	});

	it("exposes ./skills in package.json files and pi.skills without modifying unrelated fields", async () => {
		const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
		assert.ok(Array.isArray(pkg.files) && pkg.files.includes("skills"));
		assert.ok(Array.isArray(pkg.pi?.skills) && pkg.pi.skills.includes("./skills"));
	});
});

describe("swarm member child extension", () => {
	it("no-ops when PI_SWARM_DIR or PI_SWARM_MEMBER is missing", () => {
		const prevDir = process.env.PI_SWARM_DIR;
		const prevMember = process.env.PI_SWARM_MEMBER;
		delete process.env.PI_SWARM_DIR;
		delete process.env.PI_SWARM_MEMBER;
		try {
			const tools: string[] = [];
			registerSwarmMemberExtension({
				registerTool: (tool: any) => tools.push(tool.name),
			} as unknown as ExtensionAPI);
			assert.deepEqual(tools, []);
		} finally {
			if (prevDir !== undefined) process.env.PI_SWARM_DIR = prevDir;
			if (prevMember !== undefined) process.env.PI_SWARM_MEMBER = prevMember;
		}
	});

	it("registers model-only swarm_post and swarm_board tools and performs channel-validated round-trips", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-member-ext-"));
		const prevDir = process.env.PI_SWARM_DIR;
		const prevMember = process.env.PI_SWARM_MEMBER;
		const prevChannels = process.env.PI_SWARM_CHANNELS;
		t.after(async () => {
			if (prevDir === undefined) delete process.env.PI_SWARM_DIR; else process.env.PI_SWARM_DIR = prevDir;
			if (prevMember === undefined) delete process.env.PI_SWARM_MEMBER; else process.env.PI_SWARM_MEMBER = prevMember;
			if (prevChannels === undefined) delete process.env.PI_SWARM_CHANNELS; else process.env.PI_SWARM_CHANNELS = prevChannels;
			await rm(dir, { recursive: true, force: true });
		});

		await writeMembersState(dir, {
			title: "Member ext test",
			channels: {
				main: { creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" },
				api: { topic: "API work", creator: "coordinator", createdAt: "2026-01-01T00:00:00.000Z" },
				old: { creator: "coordinator", archived: true, createdAt: "2026-01-01T00:00:00.000Z" },
			},
			members: {
				builder: {
					name: "builder",
					role: "worker",
					state: "working",
					cwd: dir,
					isolation: "shared",
					channels: ["main", "api"],
					brief: "Implement API",
					lastReadSeq: 0,
					lastPostSeq: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			},
		});

		process.env.PI_SWARM_DIR = dir;
		process.env.PI_SWARM_MEMBER = "builder";
		process.env.PI_SWARM_CHANNELS = "main,api";

		const tools = new Map<string, any>();
		registerSwarmMemberExtension({
			registerTool: (tool: any) => tools.set(tool.name, tool),
		} as unknown as ExtensionAPI);

		assert.deepEqual([...tools.keys()].sort(), ["swarm_board", "swarm_post"]);
		assert.equal(tools.get("swarm_post").exposure, "model-only");
		assert.equal(tools.get("swarm_board").exposure, "model-only");

		const posted = await tools.get("swarm_post").execute("t1", { text: "@verifier [done] API ready" });
		assert.notEqual(posted.isError, true);
		assert.match(posted.content[0].text, /Posted #1 in #api \(mentions: @verifier\)/u);

		const archived = await tools.get("swarm_post").execute("t2", { text: "nope", channel: "old" });
		assert.equal(archived.isError, true);
		assert.match(archived.content[0].text, /archived/u);

		const unknown = await tools.get("swarm_post").execute("t3", { text: "nope", channel: "missing" });
		assert.equal(unknown.isError, true);
		assert.match(unknown.content[0].text, /Unknown channel/u);

		const board = await tools.get("swarm_board").execute("t4", {});
		assert.match(board.content[0].text, /\[#1 #api builder \d{2}:\d{2}\] @verifier \[done\] API ready/u);
		assert.deepEqual(await readMemberBoardRead(dir, "builder"), { seqs: [1], counts: { "1": 1 }, ranges: [[0, 1]] });

		// When PI_SWARM_ALLOW_HELPERS=1, depth-1 workers also receive direct swarm_spawn.
		const prevHelpers = process.env.PI_SWARM_ALLOW_HELPERS;
		process.env.PI_SWARM_ALLOW_HELPERS = "1";
		try {
			const helperTools = new Map<string, any>();
			registerSwarmMemberExtension({
				registerTool: (tool: any) => helperTools.set(tool.name, tool),
			} as unknown as ExtensionAPI);
			assert.deepEqual([...helperTools.keys()].sort(), ["swarm_board", "swarm_post", "swarm_spawn"]);
			assert.equal(helperTools.get("swarm_spawn").exposure, "model-only");
			const spawned = await helperTools.get("swarm_spawn").execute("t5", {
				name: "parser-check",
				role: "researcher",
				brief: "Audit parser edge cases",
			});
			assert.notEqual(spawned.isError, true);
			assert.match(spawned.content[0].text, /Requested helper @parser-check/u);
		} finally {
			if (prevHelpers === undefined) delete process.env.PI_SWARM_ALLOW_HELPERS;
			else process.env.PI_SWARM_ALLOW_HELPERS = prevHelpers;
		}
	});

	it("catches filesystem and validation errors in all three child tools and returns isError replies", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-swarm-member-err-"));
		const prevDir = process.env.PI_SWARM_DIR;
		const prevMember = process.env.PI_SWARM_MEMBER;
		const prevHelpers = process.env.PI_SWARM_ALLOW_HELPERS;
		t.after(async () => {
			if (prevDir === undefined) delete process.env.PI_SWARM_DIR; else process.env.PI_SWARM_DIR = prevDir;
			if (prevMember === undefined) delete process.env.PI_SWARM_MEMBER; else process.env.PI_SWARM_MEMBER = prevMember;
			if (prevHelpers === undefined) delete process.env.PI_SWARM_ALLOW_HELPERS; else process.env.PI_SWARM_ALLOW_HELPERS = prevHelpers;
			await rm(dir, { recursive: true, force: true });
		});

		// Create board.jsonl as a directory (EISDIR on read/append) and requests as a file (EEXIST on mkdir) for cross-platform fs errors.
		const { mkdir, writeFile } = await import("node:fs/promises");
		await mkdir(join(dir, "board.jsonl"));
		await writeFile(join(dir, "requests"), "file", "utf8");
		process.env.PI_SWARM_DIR = dir;
		process.env.PI_SWARM_MEMBER = "builder";
		process.env.PI_SWARM_ALLOW_HELPERS = "1";

		const tools = new Map<string, any>();
		registerSwarmMemberExtension({ registerTool: (tool: any) => tools.set(tool.name, tool) } as unknown as ExtensionAPI);

		const blankPost = await tools.get("swarm_post").execute("e1", { text: "   " });
		assert.equal(blankPost.isError, true);
		assert.match(blankPost.content[0].text, /must not be empty/u);

		const fsPost = await tools.get("swarm_post").execute("e2", { text: "hello" });
		assert.equal(fsPost.isError, true);
		assert.ok(fsPost.content[0].text.length > 0);

		const fsBoard = await tools.get("swarm_board").execute("e3", {});
		assert.equal(fsBoard.isError, true);
		assert.ok(fsBoard.content[0].text.length > 0);

		const fsSpawn = await tools.get("swarm_spawn").execute("e4", { name: "helper-a", role: "researcher", brief: "Check" });
		assert.equal(fsSpawn.isError, true);
		assert.ok(fsSpawn.content[0].text.length > 0);
	});
});
