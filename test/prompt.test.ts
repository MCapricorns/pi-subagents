import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentConfig } from "../src/delegation/agents.ts";
import { loadBuiltinAgents } from "../src/delegation/agents.ts";
import {
	DELEGATION_LEASE_SECTION,
	DELEGATION_SECTION,
	duplicateDispatchRemedy,
	formatPhaseLeaseReceipt,
	installDelegationSections,
	type PhaseLeaseSource,
} from "../src/delegation/prompt.ts";

function renderSections(agents: AgentConfig[], leases: Iterable<PhaseLeaseSource> = []): string {
	const sections: Record<string, string> = {};
	installDelegationSections(sections, agents, leases);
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

	it("renders the orchestration, parallel concurrency, non-duplication, and background-wait contract within budget", () => {
		const roles = loadBuiltinAgents();
		const directive = renderSections(roles);
		assert.ok(directive.length < 2_900, `directive is ${directive.length} characters`);
		for (const role of roles) {
			assert.equal(directive.split(role.description).length - 1, 1);
			assert.ok(!directive.includes(role.systemPrompt));
		}
		assert.match(directive, /Dispatch by default for substantive legwork/u);
		assert.match(directive, /Use `researcher` before planning on unfamiliar code instead of reading many files in main; dispatch `worker` once paths and acceptance criteria are clear/u);
		assert.match(directive, /Typical researcher work:.*Typical worker work:/su);
		assert.match(directive, /Avoid overuse — stay in main for direct answers, reading 1–2 known files, quick 1–2 edit tweaks, design choices the user must make/u);
		assert.match(directive, /Don't split tightly coupled edits across workers, and don't dispatch when writing the brief costs more than doing the step/u);
		assert.match(directive, /Questions and review-only requests authorize research, not edits/u);
		assert.match(directive, /Main owns the plan, review, final checks, and the answer/u);
		assert.match(directive, /Read each run's result file as soon as it arrives — don't wait for siblings; treat worker "done" as a handoff, not approval: verify the integrated diff, callers, acceptance criteria, and check evidence/u);
		assert.match(directive, /Never sleep or poll; call delegation tools directly, outside `codemode`/u);
		assert.match(directive, /Default to one `subagent\(\{ agent, task \}\)` run; use `subagent\(\{ tasks \}\)` \(5 max\) only for genuinely independent phases/u);
		assert.match(directive, /disjoint files.*keep related edits with their tests in one worker/u);
		assert.match(directive, /Workers edit separate Git worktrees/u);
		assert.match(directive, /Reuse child findings and passing checks.*never redo or re-delegate finished work/u);
		assert.match(directive, /Children see none of this conversation and may run on smaller models/u);
		assert.match(directive, /Research: question, sources, evidence, and what the answer will decide\. Implementation: `Owned paths:`/u);
		assert.match(directive, /Omit `wait` for concurrent runs \(use `wait: true` only for one blocking run when nothing else is left\)/u);
		assert.match(directive, /Prefer `subagent_message` to steer a running child or send fixes to a completed run/u);
		assert.doesNotMatch(directive, /Before an authorized push/u);
		assert.doesNotMatch(directive, /workflow/iu);
		assert.doesNotMatch(directive, /Running subagents:|Active phase leases:/u);

		const workerOnly = renderSections([agent("worker")]);
		assert.match(workerOnly, /- worker: worker description/u);
		assert.match(workerOnly, /Git worktrees/u);
		assert.doesNotMatch(workerOnly, /\bresearcher\b/u);

		const researcherOnly = renderSections([agent("researcher")]);
		assert.match(researcherOnly, /- researcher: researcher description/u);
		assert.doesNotMatch(researcherOnly, /Git worktrees/u);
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
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /#3 researcher \(running\)/u);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /4\/5 free/u);

		installDelegationSections(sections, loadBuiltinAgents(), [lease({ id: 3, task: "Map a different entry point" })]);
		assert.equal(sections[DELEGATION_SECTION], stable);
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /Map a different entry point/u);

		installDelegationSections(sections, [], []);
		assert.equal(sections[DELEGATION_SECTION], undefined);
		assert.equal(sections[DELEGATION_LEASE_SECTION], undefined);
	});

	it("shows all five concurrent active leases and five recent settled phases while bounding overflow", () => {
		const directive = renderSections(loadBuiltinAgents(), [
			lease({ id: 8, state: "parked", task: "An older interrupted owner" }),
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
		]);
		for (const id of [11, 14, 15, 17, 18]) {
			assert.match(directive, new RegExp(`#${id} `, "u"));
		}
		assert.match(directive, /Dispatch slots: 0\/5 free/u);
		assert.match(directive, /3 more active leases omitted/u);
		assert.doesNotMatch(directive, /#8 |#13 |#19 /u);
		assert.doesNotMatch(directive, /#1 /u);
		assert.match(directive, /Finished recently[\s\S]*#2 [\s\S]*#3 [\s\S]*#4 [\s\S]*#12 researcher \(completed\)[\s\S]*#16 researcher \(failed\)/u);
	});

	it("counts other calls' occupied slots while listing only the newly accepted run", () => {
		const threads = new Map([
			[18, lease({ id: 18, state: "parked" })],
			[19, lease({ id: 19, lifecycleOperation: "settle" })],
			[20, lease({ id: 20, state: "interrupting" })],
			[21, lease({ id: 21, agentName: "worker", task: "Implement duplicate rejection" })],
		]);
		const single = formatPhaseLeaseReceipt([21], threads);
		assert.match(single, /^Accepted 1 subagent run$/mu);
		assert.match(single, /#21 worker \(running\): Implement duplicate rejection/u);
		assert.match(single, /Dispatch slots: 3\/5 free/u);
		assert.doesNotMatch(single, /#18|#19|#20/u);
		assert.match(single, /Do only work that touches none of these runs' files/u);
		assert.match(single, /end your turn now with no tool calls and no polling/u);
		assert.match(single, /Each result arrives as soon as its run finishes; read it right away\./u);
		assert.doesNotMatch(single, /never blocks|dispatch more|keep working/u);
	});

	it("lists every run a parallel launch started", () => {
		const sources = [
			...[21, 22, 23, 24].map((id) => lease({ id, task: `Inspect module ${id}` })),
			lease({ id: 25, state: "completed", task: "Inspect the last module" }),
		];
		const batch = formatPhaseLeaseReceipt(sources.map((source) => source.id), new Map(sources.map((source) => [source.id, source])));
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
		assert.match(duplicateDispatchRemedy(lease({ id: 6, state: "parked" })), /subagent_stop\(\{ id: "6" \}\)/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 7, state: "completed", retired: true })), /still stopping/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 8 })), /let it finish or steer it/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 9, lifecycleOperation: "settle" })), /after integration/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 10, state: "queued" })), /still starting/u);
	});
});
