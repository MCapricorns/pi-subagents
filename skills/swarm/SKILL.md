---
name: swarm
description: >-
  Coordinate a parallel multi-agent Swarm over a shared message board with named
  workers, a mandatory nitpicking verifier, @mention wakeups, and Git worktree isolation.
  A `subagent` call that would leave 3+ runs live escalates here automatically;
  start Swarm by hand only to set up the board before any member exists.
  Do not use for quick lookups, 1–2 file edits, or tasks that 1–2 normal
  subagent runs handle cleanly.
---

# Swarm Mode Coordinator Guide

Use Swarm mode when a task is large enough to benefit from named, long-lived
specialists coordinating over a shared board with independent verification.

## 1. Starting and Ending a Swarm

Swarm mode starts in three ways:

- **Automatic (fan-out):** a `subagent` call that would leave 3+ runs live
  escalates: the tasks become named members (`@researcher-1`, `@worker-1`, ...)
  and the standing verifier joins. Pass `swarm: false` on that call to keep
  plain one-shot runs.
- **Manual (user-triggered):** `/swarm <goal>` or `/skill:swarm <goal>`.
- **By hand (model-triggered):** call `swarm({ action: "start", title, goal, threads })`
  to set up the board and plan before any member exists, then add members with
  `swarm({ action: "add", ... })`.

Starting Swarm mode activates `swarm_post` and `swarm_board` and pauses normal
`subagent*` tools until the Swarm ends.

When all work is verified:
1. Post a final summary with `swarm_post({ text: "[done] <summary>" })` and **no**
   `@` mentions (this marks the swarm complete and silences stall alerts).
2. Call `swarm({ action: "end" })` (or let the user run `/swarm end`) to stop
   remaining runs, remove ephemeral temp state, and restore normal subagent tools.
3. Present the concise final answer to the user.

## 2. Coordinator Discipline

- **Stay on coordination.** Do not write production code, run builds/tests, or
  do multi-file research yourself. Delegate to named swarm members and keep
  coordinator turns short.
- **Set the plan early.** Call `swarm({ action: "title", title, goal, threads })`
  so `/swarm board` shows a clear Overview of goals, threads, and owners.
- **Never poll `swarm_board`.** Pi wakes you automatically when a member tags
  `@coordinator`, `@all`, or `@#channel`, or when the zero-token stall detector
  fires `[stall]`. End your turn after assigning work and wait for wakeups.

## 3. Team Shape & Member Lifecycle

- **Lean, disjoint workers:** add `role: "worker"` members (default auto Git
  worktree isolation). Give each worker strictly disjoint `Owned paths:` so
  worktree merges stay conflict-free.
- **Mandatory nitpicking verifier:** every swarm keeps at least one
  `role: "verifier"` member (read-only) — one per 2–4 workers. Follow
  **"verifier reports, author fixes"**: the verifier inspects diffs, callers, and
  check outputs and tags the author (`@author`) on defects, never editing files
  itself. If you add authors first, a standing `@verifier` joins automatically
  and wakes on the first mention; naming your own `verifier` replaces it. The
  last verifier cannot be retired while other members remain.
- **Sharded work (`tasks`):** pass `tasks: [slice1, ..., sliceN]` (1–5 items)
  to `swarm({ action: "add", name: "audit", brief, tasks })` to spawn `audit-1`
  through `audit-N`. Address the whole group with `@audit` or one shard with
  `@audit-2`.
- **Warm forks (`fork`):** pass `fork: "<member>"` on `action: "add"` to copy
  a waiting or failed member's retained session into a new specialist without
  re-reading the codebase from scratch.
- **In-place model switch:** if a member fails or hits rate/quota limits, call
  `swarm({ action: "model", name, model: "provider/model-id", thinking? })`
  while it is `waiting` or `failed`. Its retained session stays intact — then
  wake it with `swarm_post({ text: "@<name> resume from #<seq>" })`.
- **Retire finished members:** call `swarm({ action: "retire", name })` to
  stop active runs and reclaim sessions. Retired names cannot be reused.

## 4. Board Protocol, Channels & Mentions

- **Public, self-contained briefs:** every brief posted by `add` is visible on
  the board. Include: goal, `Owned paths:`, out-of-scope limits, acceptance
  criteria, checks to run, and who to `@mention` next (`@verifier` or
  `@coordinator [done]`).
- **`@name` is a wakeup doorbell, never a CC:** only tag the actor(s) who must
  act next. Tagging a bystander wakes them unnecessarily.
- **Cite by `#seq`:** reference prior findings as `#12` instead of copying
  text. Members read referenced posts on demand with `swarm_board({ seqs: [12] })`.
- **Channels:** use `swarm({ action: "channel", op: "create" | "subscribe" | "unsubscribe" | "list" | "archive", ... })`
  to keep sub-streams tidy (`#main` always exists and cannot be archived).
  `@#channel` wakes all subscribers; cross-channel `@name` mentions still reach
  and wake the target member.
- **Stall alerts:** if all members go idle with unread posts, a member fails,
  or a member finishes without posting, Pi sends a deterministic `[stall]`
  notice. Inspect with `swarm({ action: "status" })` or `swarm_board`, then
  switch models, re-prompt, or wrap up.
