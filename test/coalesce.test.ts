import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCoalesced } from "../src/swarm/controller.ts";

/** Let every pending microtask (and nothing else) run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Coalescer whose `fn` blocks until the test releases the current pass with `gates[n]()`. */
function harness(fn?: () => Promise<void>) {
	const gates: Array<() => void> = [];
	let calls = 0, live = true;
	const coalesced = createCoalesced(fn ?? (() => { calls++; return new Promise<void>((resolve) => { gates.push(resolve); }); }), () => live);
	return { coalesced, gates, calls: () => calls, end: () => { live = false; } };
}
const tracked = (run: Promise<void>) => { const state = { done: false }; void run.then(() => { state.done = true; }, () => { state.done = true; }); return state; };

describe("createCoalesced", () => {
	it("shares one trailing pass between callers that arrive while a run is active", async () => {
		const h = harness();
		const initiator = tracked(h.coalesced.run());
		const a = tracked(h.coalesced.run()), b = tracked(h.coalesced.run());
		await flush();
		assert.equal(h.calls(), 1);
		assert.ok(h.coalesced.inFlight(), "the first pass is in flight");
		h.gates[0]!();
		await flush();
		assert.equal(h.calls(), 2, "the two requests coalesce into a single trailing pass");
		assert.deepEqual([initiator.done, a.done, b.done], [false, false, false], "callers wait for the pass that serves them");
		h.gates[1]!();
		await flush();
		assert.deepEqual([initiator.done, a.done, b.done], [true, true, true]);
		assert.equal(h.coalesced.inFlight(), undefined, "the run is forgotten once it settles");
	});

	it("serves requests that raced the loop's exit and makes every waiter await the replacement run", async () => {
		const h = harness();
		const initiator = h.coalesced.run();
		// Finish the only pass, then re-request from jobs that run after the loop has left but before the finished run is
		// cleared: the window in which such requests were dropped (and later callers returned before being served).
		h.gates[0]!();
		let late!: ReturnType<typeof tracked>, later!: ReturnType<typeof tracked>;
		queueMicrotask(() => { late = tracked(h.coalesced.run()); later = tracked(h.coalesced.run()); });
		await flush();
		assert.equal(h.calls(), 2, "the racing request starts a replacement run");
		assert.deepEqual([late.done, later.done], [false, false], "both callers wait for the replacement run");
		h.gates[1]!();
		await flush();
		assert.deepEqual([late.done, later.done], [true, true]);
		await initiator;
	});

	it("stops without another pass once canRun() turns false, and recovers from a rejecting pass", async () => {
		const rejecting = harness(async () => { throw new Error("board unreadable"); });
		await assert.rejects(rejecting.coalesced.run(), /board unreadable/u);
		assert.equal(rejecting.coalesced.inFlight(), undefined, "a failed run does not stay registered as in flight");

		const h = harness();
		const initiator = tracked(h.coalesced.run()), joined = tracked(h.coalesced.run());
		h.end();
		h.gates[0]!();
		await flush();
		assert.equal(h.calls(), 1, "a request that can no longer run is not served");
		assert.deepEqual([initiator.done, joined.done], [true, true]);
		await h.coalesced.run();
		assert.equal(h.calls(), 1);
	});

	it("serves a caller that joined a failing pass with a replacement pass instead of inheriting that failure", async () => {
		const outcome = (run: Promise<void>) => run.then(() => "resolved", (e: unknown) => `rejected: ${String(e)}`);
		let calls = 0;
		const flaky = createCoalesced(async () => { if (++calls === 1) throw new Error("board busy"); }, () => true);
		const initiator = outcome(flaky.run());
		let joined!: Promise<string>;
		queueMicrotask(() => { joined = outcome(flaky.run()); });
		await flush();
		assert.equal(await initiator, "rejected: Error: board busy", "the caller that started the failing pass still sees the failure");
		assert.equal(await joined, "resolved", "the joining caller is served by a pass of its own");
		assert.equal(calls, 2);
		assert.equal(flaky.inFlight(), undefined, "the replacement run is forgotten once it settles");
	});

	it("propagates a failure from a coalesced pass instead of silently resolving waiters", async () => {
		let calls = 0;
		let releaseFirst!: () => void;
		const coalesced = createCoalesced(async () => {
			if (++calls === 1) await new Promise<void>((r) => { releaseFirst = r; });
			else throw new Error("coalesced pass failed");
		}, () => true);
		const first = coalesced.run();
		const waiter = coalesced.run();
		releaseFirst();
		await first.catch(() => undefined);
		await assert.rejects(waiter, /coalesced pass failed/u);
		assert.equal(calls, 2);
	});
});
