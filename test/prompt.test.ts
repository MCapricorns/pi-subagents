import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CodemodeMode } from "../src/agents/guard.ts";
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

function renderSections(
	agents: AgentConfig[],
	leases: Iterable<PhaseLeaseSource> = [],
	options?: { codemodeMode?: CodemodeMode; scriptToolName?: string; swarmAvailable?: boolean },
): string {
	const sections: Record<string, string> = {};
	installDelegationSections(sections, agents, leases, "", options);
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

	it("renders the streamlined orchestration contract within budget and gates codemode guidance", () => {
		const roles = loadBuiltinAgents();
		const directive = renderSections(roles);
		assert.ok(directive.length < 2_900, `directive is ${directive.length} characters`);
		for (const role of roles) {
			assert.equal(directive.split(role.description).length - 1, 1);
			assert.ok(!directive.includes(role.systemPrompt));
		}
		assert.match(directive, /Stay on planning, judgment, and review in main; dispatch `researcher` before planning on unfamiliar code, and `worker` once paths and acceptance criteria are clear\./u);
		assert.match(directive, /Typical researcher work:.*Typical worker work:/su);
		assert.match(directive, /Also stay in main for user-facing design choices, explicit "do it yourself" requests, or steps cheaper to do than brief\. Keep related edits with their tests in one worker; questions and review-only requests authorize research, not edits\./u);
		assert.match(directive, /### Briefs and execution/u);
		assert.match(directive, /Batch with `\{ tasks \}` only for genuinely independent phases \(separate questions or disjoint files\); sequence dependent steps\./u);
		assert.match(directive, /Children may run on smaller models and already load project instructions — don't repeat them\./u);
		assert.match(directive, /Research: question, sources, evidence, what it decides\. Worker: `Owned paths:` \(guards overlapping edits\), out-of-scope limits, acceptance criteria, checks\./u);
		assert.match(directive, /After dispatching, only touch untouched files or end your turn with no tool calls; results arrive as each run finishes\./u);
		assert.match(directive, /Main owns the plan, review, final checks, and the answer\. Read each result file as soon as it arrives \(don't wait for siblings\); treat worker "done" as a handoff, not approval — verify the diff, callers, acceptance criteria, and check evidence\./u);
		assert.match(directive, /Reuse child findings and passing checks while code is unchanged; never redo or re-delegate finished work\./u);
		assert.match(directive, /Prefer `subagent_message` to steer a running child or send fixes to a completed run/u);
		assert.match(directive, /Children cannot see your text replies: whenever you or the user add, change, or correct direction for a live run, call `subagent_message` in that turn instead of replying in text alone\./u);
		assert.doesNotMatch(directive, /codemode/iu);
		assert.doesNotMatch(directive, /Before an authorized push/u);
		assert.doesNotMatch(directive, /workflow/iu);
		assert.doesNotMatch(directive, /Running subagents:|Active phase leases:/u);

		const withoutCodemode = renderSections(roles, [], { codemodeMode: "off" });
		assert.equal(withoutCodemode, directive);
		assert.doesNotMatch(withoutCodemode, /codemode/iu);

		assert.doesNotMatch(directive, /Swarm/u);

		const withCodemode = renderSections(roles, [], { codemodeMode: "on" });
		assert.ok(withCodemode.length < 2_900, `directive with codemode is ${withCodemode.length} characters`);
		assert.match(withCodemode, /Use `codemode` only for small main-side lookups or batches; call `subagent\*` tools directly, never inside `codemode`\./u);

		const withSwarm = renderSections(roles, [], { swarmAvailable: true });
		assert.ok(withSwarm.length < 2_900, `directive with swarm is ${withSwarm.length} characters`);
		assert.match(withSwarm, /A `subagent` call that would leave 3\+ runs live escalates to Swarm automatically in interactive sessions: the tasks become named members and a verifier joins\./u);
		assert.match(withSwarm, /Pass `swarm: false` only when plain runs are clearly better/u);
		assert.doesNotMatch(withSwarm, /codemode/iu);

		const withBoth = renderSections(roles, [], { codemodeMode: "on", swarmAvailable: true });
		assert.ok(withBoth.length < 2_900, `directive with codemode+swarm is ${withBoth.length} characters`);
		assert.match(withBoth, /call `subagent\*` and `swarm\*` tools directly, never inside `codemode`\./u);

		const modeOff = renderSections(roles, [], { codemodeMode: "off" });
		assert.equal(modeOff, directive);
		assert.doesNotMatch(modeOff, /codemode/iu);

		const modeOn = renderSections(roles, [], { codemodeMode: "on", scriptToolName: "codemode" });
		assert.equal(modeOn, withCodemode);
		assert.ok(modeOn.length < 2_900, `directive in codemode=on is ${modeOn.length} characters`);

		const modeOnly = renderSections(roles, [], { codemodeMode: "only", scriptToolName: "codemode" });
		assert.ok(modeOnly.length < 2_900, `directive in codemode=only is ${modeOnly.length} characters`);
		assert.match(modeOnly, /Workspace tools run inside `codemode`; call `subagent\*` tools directly at top level, never inside `codemode`\./u);

		const modeOnlySwarm = renderSections(roles, [], { codemodeMode: "only", scriptToolName: "codemode", swarmAvailable: true });
		assert.ok(modeOnlySwarm.length < 2_900, `directive in codemode=only+swarm is ${modeOnlySwarm.length} characters`);
		assert.match(modeOnlySwarm, /Workspace tools run inside `codemode`; call `subagent\*` and `swarm\*` tools directly at top level, never inside `codemode`\./u);

		const workerOnly = renderSections([agent("worker")]);
		assert.match(workerOnly, /- worker: worker description/u);
		assert.match(workerOnly, /Worker: `Owned paths:`/u);
		assert.match(workerOnly, /treat worker "done" as a handoff/u);
		assert.doesNotMatch(workerOnly, /\bresearcher\b|Research:/u);

		const researcherOnly = renderSections([agent("researcher")]);
		assert.match(researcherOnly, /- researcher: researcher description/u);
		assert.match(researcherOnly, /Research: question, sources, evidence, what it decides\./u);
		assert.doesNotMatch(researcherOnly, /\bworker\b|Worker:/u);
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
		assert.match(sections[DELEGATION_LEASE_SECTION] ?? "", /Running subagents \(leave their files alone; they cannot see your text replies — send mid-run changes or direction via subagent_message\):/u);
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
		assert.match(directive, /2 more active leases omitted/u);
		assert.doesNotMatch(directive, /#13 |#19 /u);
		assert.doesNotMatch(directive, /#1 /u);
		assert.match(directive, /Finished recently[\s\S]*#2 [\s\S]*#3 [\s\S]*#4 [\s\S]*#12 researcher \(completed\)[\s\S]*#16 researcher \(failed\)/u);
	});

	it("counts other calls' occupied slots while listing only the newly accepted run", () => {
		const threads = new Map([
			[19, lease({ id: 19, lifecycleOperation: "settle" })],
			[20, lease({ id: 20, state: "interrupting" })],
			[21, lease({ id: 21, agentName: "worker", task: "Implement duplicate rejection" })],
		]);
		const single = formatPhaseLeaseReceipt([21], threads);
		assert.match(single, /^Accepted 1 subagent run$/mu);
		assert.match(single, /#21 worker \(running\): Implement duplicate rejection/u);
		assert.match(single, /Dispatch slots: 3\/5 free/u);
		assert.doesNotMatch(single, /#19|#20/u);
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
		assert.match(duplicateDispatchRemedy(lease({ id: 7, state: "completed", retired: true })), /still stopping/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 8 })), /let it finish or steer it/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 9, lifecycleOperation: "settle" })), /after integration/u);
		assert.match(duplicateDispatchRemedy(lease({ id: 10, state: "queued" })), /still starting.*subagent_message/u);
	});
});
