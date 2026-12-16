import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DELEGATION_LEASE_SECTION,
	DELEGATION_SECTION,
	duplicateDispatchRemedy,
	formatPhaseLeaseReceipt,
	installDelegationSections,
	loadBuiltinAgents,
	type AgentConfig,
	type PhaseLeaseSource,
} from "../src/agents/roles.ts";
import { DEFAULT_MAX_CONCURRENT_SUBAGENTS } from "../src/core/config.ts";

function renderSections(
	agents: AgentConfig[],
	leases: Iterable<PhaseLeaseSource> = [],
	maxConcurrent?: number,
): string {
	const sections: Record<string, string> = {};
	installDelegationSections(sections, agents, leases, "", maxConcurrent);
	return Object.values(sections).join("\n\n");
}

function agent(name: string): AgentConfig {
	return {
		name,
		description: `${name} description`,
		systemPrompt: "body",
	};
}

function lease(partial: Partial<PhaseLeaseSource> & Pick<PhaseLeaseSource, "id">): PhaseLeaseSource {
	return {
		agentName: "researcher",
		task: "Trace the routing flow across src modules",
		cwd: process.cwd(),
		state: "running",
		...partial,
	};
}

describe("renderSections", () => {
	it("omits the directive when no role or lease exists", () => {
		assert.equal(renderSections([]), "");
	});

	it("renders the streamlined orchestration contract within budget", () => {
		const roles = loadBuiltinAgents();
		const directive = renderSections(roles);
		assert.ok(directive.length < 2_900, `directive is ${directive.length} characters`);
		for (const role of roles) {
			assert.equal(directive.split(role.description).length - 1, 1);
			assert.ok(!directive.includes(role.systemPrompt));
		}
		assert.match(directive, /Decide whether to delegate before reading code: dispatch `researcher` on unfamiliar scope instead of reading many files yourself, `worker` once paths and acceptance criteria are clear, and `verifier` for an independent read-only review of finished edits; main keeps planning, judgment, and the final answer\./u);
		assert.match(directive, /Do it in main instead for direct answers, user-facing design choices, explicit "do it yourself" requests, reading 1–2 known files, quick 1–2 file tweaks, tightly coupled changes, or anything cheaper to do than to brief\./u);
		assert.match(directive, /### Briefs/u);
		assert.match(directive, /Worker: `Owned paths:` \(guards overlapping edits\), out-of-scope limits, acceptance criteria, checks to run\. Keep related edits with their tests in one worker\./u);
		assert.match(directive, /Research or verification: question, sources, what it decides; name exact files \(and any result or patch paths\) to inspect — read-only roles have no Git or run lookup\./u);
		assert.match(directive, /Call `subagent` directly at top level, never inside `codemode`; `subagent_status` and `subagent_message` also work from scripts\./u);
		assert.match(directive, /Batch with `\{ tasks \}` only for genuinely independent phases \(separate questions or disjoint files\); sequence dependent steps\./u);
		assert.match(directive, /### Runs/u);
		assert.match(directive, /After dispatching, work only on files no run owns, or end your turn without tool calls; don't poll/u);
		assert.match(directive, /Pick the cheapest next step: continue a completed run with `subagent_message` when it already holds the context \(a fix-up, re-check, or follow-up in the same workspace\); start a new run only for a different deliverable, role, or workspace\./u, "the prompt tells the model how to choose between continuing and starting");
		assert.match(directive, /Children cannot see your text replies\. To change or correct direction for a live run, call `subagent_message` in that turn\. Check failures with `subagent_status` before re-briefing or taking over\./u);
		assert.match(directive, /### Review\n- Read each result as soon as it arrives \(don't wait for siblings\)\. Main owns the plan, review, and final checks; treat worker "done" as a handoff, not approval — verify the diff, callers, acceptance criteria, and check evidence yourself or with a `verifier` run\. Reuse child findings and passing checks while code is unchanged; read only cited lines to check a child, and never redo or re-delegate finished work\./u);
		assert.doesNotMatch(directive, /Swarm|swarm/iu);
		assert.doesNotMatch(directive, /Before an authorized push|workflow|Running subagents:|Active phase leases:/u);

		// The stable prompt names every built-in role so one cached contract serves all sessions; only the catalog line follows the configured agents.
		const workerOnly = renderSections([agent("worker")]);
		assert.match(workerOnly, /- worker: worker description/u);
		assert.match(workerOnly, /Worker: `Owned paths:`/u);
		assert.match(workerOnly, /treat worker "done" as a handoff/u);
		assert.doesNotMatch(workerOnly, /- researcher:/u);

		const researcherOnly = renderSections([agent("researcher")]);
		assert.match(researcherOnly, /- researcher: researcher description/u);
		assert.match(researcherOnly, /Research or verification:/u);
		assert.doesNotMatch(researcherOnly, /- worker:/u);
	});

	it("keeps the stable contract cached when only leases change", () => {
		const sections: Record<string, string> = {};
		installDelegationSections(sections, loadBuiltinAgents(), []);
		assert.match(sections[DELEGATION_SECTION] ?? "", /- researcher: /u);
		assert.equal(sections[DELEGATION_LEASE_SECTION], undefined);

		installDelegationSections(sections, loadBuiltinAgents(), [lease({ id: 3 })]);
		const stable = sections[DELEGATION_SECTION];
		assert.match(stable ?? "", /- researcher: /u);
		assert.doesNotMatch(stable ?? "", /Running subagents|Active phase leases/u);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /Running subagents \(leave their files alone\):/u);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /#3 researcher \(running\)/u);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /7\/8 free/u);

		installDelegationSections(sections, loadBuiltinAgents(), [lease({ id: 3, task: "Map a different entry point" })]);
		assert.equal(sections[DELEGATION_SECTION], stable);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /Map a different entry point/u);

		installDelegationSections(sections, [], []);
		assert.equal(sections[DELEGATION_SECTION], undefined);
		assert.equal(sections[DELEGATION_LEASE_SECTION], undefined);
	});

	it("lists active leases up to the configured limit, counting the overflow, and finished runs independently of it", () => {
		const directive = renderSections(loadBuiltinAgents(), [
			lease({ id: 1, state: "completed" }),
			lease({ id: 2, state: "completed" }),
			lease({ id: 3, state: "completed" }),
			lease({ id: 4, state: "completed" }),
			lease({ id: 11, task: "Map dispatch ownership" }),
			lease({ id: 12, state: "completed" }),
			lease({ id: 13, agentName: "worker", state: "completed", lifecycleOperation: "settle", task: "Apply focused edit" }),
			lease({ id: 14, task: "Inspect config schema" }),
			lease({ id: 15, task: "Inspect worktree lock" }),
			lease({ id: 16, state: "failed" }),
			lease({ id: 17, task: "Inspect widget rows" }),
			lease({ id: 18, state: "queued", task: "Check the public entry point" }),
			lease({ id: 19, lifecycleOperation: "stop", task: "Release the previous worktree" }),
		], 5);
		// Seven runs are live (running, queued, interrupting, settling, stopping); five of them are listed and two are counted as omitted.
		for (const id of [11, 14, 15, 17]) assert.match(directive, new RegExp(`#${id} `, "u"));
		assert.match(directive, /Dispatch slots: 0\/5 free/u);
		assert.match(directive, /2 more active leases omitted/u);
		assert.match(directive, /#13 worker \(settling\)/u, "a settling run stays visible so the model knows its result is imminent");
		assert.doesNotMatch(directive, /#18 |#19 /u, "the overflow runs are only counted");
		assert.match(directive, /Finished recently[\s\S]*#1 [\s\S]*#2 [\s\S]*#3 [\s\S]*#4 [\s\S]*#12 researcher \(completed\)[\s\S]*#16 researcher \(failed\)/u, "finished runs are listed up to MAX_RECENT_LEASES whatever the slot limit");
	});

	it("caps the finished-runs list regardless of a high slot limit", () => {
		const directive = renderSections(loadBuiltinAgents(), Array.from({ length: 12 }, (_, i) => lease({ id: i + 1, state: "completed", task: `Inspect module ${i + 1}` })), 20);
		assert.match(directive, /Dispatch slots: 20\/20 free/u);
		assert.match(directive, /#5 researcher \(completed\): Inspect module 5/u);
		assert.match(directive, /#12 researcher \(completed\): Inspect module 12/u);
		assert.doesNotMatch(directive, /#4 /u, "only the eight most recent finished runs are listed");
	});

	it("counts other calls' occupied slots while listing only the newly accepted run", () => {
		const threads = new Map([
			[19, lease({ id: 19, lifecycleOperation: "settle" })],
			[20, lease({ id: 20, state: "interrupting" })],
			[21, lease({ id: 21, agentName: "worker", task: "Implement duplicate rejection" })],
		]);
		const single = formatPhaseLeaseReceipt([21], threads, DEFAULT_MAX_CONCURRENT_SUBAGENTS);
		assert.match(single, /^Accepted 1 subagent run$/mu);
		assert.match(single, /#21 worker \(running\): Implement duplicate rejection/u);
		assert.match(single, /Dispatch slots: 6\/8 free/u);
		assert.doesNotMatch(single, /#19|#20/u);
		assert.match(single, /Results arrive automatically; don't poll/u);
		assert.doesNotMatch(single, /never blocks|dispatch more|keep working/u);
	});

	it("lists every run a parallel launch started", () => {
		const sources = [
			...[21, 22, 23, 24].map((id) => lease({ id, task: `Inspect module ${id}` })),
			lease({ id: 25, state: "completed", task: "Inspect the last module" }),
		];
		const batch = formatPhaseLeaseReceipt(sources.map((source) => source.id), new Map(sources.map((source) => [source.id, source])), DEFAULT_MAX_CONCURRENT_SUBAGENTS);
		assert.match(batch, /^Accepted 5 subagent runs$/mu);
		for (const id of [21, 22, 23, 24]) assert.match(batch, new RegExp(`#${id} researcher \\(running\\): Inspect module ${id}`, "u"));
		assert.match(batch, /#25 researcher \(completed\): Inspect the last module/u);
		assert.doesNotMatch(batch, /omitted/u);
	});
});

describe("duplicateDispatchRemedy", () => {
	it("keeps follow-up work with the owning run instead of moving it to main", () => {
		assert.match(duplicateDispatchRemedy(lease({ id: 4, state: "completed" })), /subagent_message\(\{ id: 4/u);
		const failed = duplicateDispatchRemedy(lease({ id: 5, state: "failed" }));
		assert.match(failed, /dispatch a corrected brief/u);
		assert.match(failed, /Do not repeat the same brief/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 7, state: "completed", retired: true })), /still stopping/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 8 })), /let it finish or steer it/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 9, lifecycleOperation: "settle" })), /after integration/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 10, state: "queued" })), /still starting.*subagent_message/u);
	});
});
