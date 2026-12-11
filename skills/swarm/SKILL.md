---
name: swarm
description: >-
  Coordinate a parallel multi-agent Swarm over a shared message board with named
  workers, a mandatory nitpicking verifier, @mention wakeups, and Git worktree isolation.
  In interactive sessions, a `subagent` call that would leave 3+ runs live
  escalates here automatically; start Swarm by hand only to set up the board
  before any member exists.
  Do not use for quick lookups, 1–2 file edits, or tasks that 1–2 normal
  subagent runs handle cleanly.
---

# Swarm Mode Coordinator Guide

Use Swarm mode when a task is large enough to benefit from named, long-lived
specialists coordinating over a shared board with independent verification.

## 1. Starting and Ending a Swarm

Swarm mode starts in three ways:

- **Automatic (fan-out, interactive sessions):** a `subagent` call that would leave 3+ runs live
  escalates: the tasks become named members (`@researcher-1`, `@worker-1`, ...)
  and plan threads, the user's latest request becomes the goal, and the
  standing verifier joins. Pass `swarm: false` on that call to keep plain
  one-shot runs.
- **Manual (user-triggered):** `/swarm <goal>` or `/skill:swarm <goal>`.
- **By hand (model-triggered):** call `swarm({ action: "start", title, goal, threads })`
  to set up the board and plan before any member exists, then add members with
  `swarm({ action: "add", ... })`.

`swarm`, `swarm_post`, and `swarm_board` stay available alongside your normal
workspace, shell, `codemode`, MCP, and `subagent*` tools. Write leases still
guard active workers' owned files from colliding edits in main.

When all work is verified:
1. Call `swarm({ action: "end", summary: "<concise final summary>" })` (this posts
   `[done]`, stops remaining runs, clears the widget/panel, removes ephemeral
   temp state, and returns the Swarm's role/model spend summary). If worker
   deliverables have not yet been signed off by `@verifier` — or if `@verifier`
   posted a `changes_requested` critique tagging an author without a subsequent
   approval after the fix — `end` refuses unless `@verifier` signs off first or
   you pass `force: true`.
2. Present the concise final answer to the user.

## 2. Coordinator Discipline

- **Lead by delegating, inspect freely.** Delegate substantive edits, checks,
  and reviews to named Swarm members while staying free to inspect files, run
  quick checks, or handle small unowned main-side glue directly. Never edit
  files currently leased by an active worker; steer that worker over the board
  instead.
- **Set the plan early.** Call `swarm({ action: "title", title, goal, threads })`
  (with thread `status`: `pending` | `in_progress` | `verifying` | `done` | `blocked`)
  so `/swarm board` shows a clear Overview of goals, threads, and owners. An
  auto title follows the goal until you set `title` yourself.
- **Never poll `swarm_board`.** Pi wakes you automatically when a member tags
  `@coordinator`, `@all`, or `@#channel`, or when the zero-token stall detector
  fires `[stall]`. End your turn after assigning work and wait for wakeups.

## 3. Team Shape, Verifier Strength & Member Lifecycle

- **Lean, disjoint workers:** add `role: "worker"` members (default auto Git
  worktree isolation). The worktree snapshots your current checkout including
  uncommitted edits and untracked files, so do not force `isolation: "shared"`
  just to share dirty work. Give each worker strictly disjoint `Owned paths:` so
  worktree merges stay conflict-free. Top-level workers can also request bounded
  depth-1 helpers via `swarm_spawn` inside the same Swarm.
- **Strongest mandatory verifier:** every swarm keeps at least one
  `role: "verifier"` member (read-only), defaulting to **Worker's model at its
  strongest supported thinking level**. Follow **"verifier reports, author fixes"**:
  the verifier inspects diffs, callers, and check outputs and tags the author
  (`@author`) on defects (marking verification `changes_requested`), never
  editing files itself; once fixes land, tag `@verifier` again for final
  `[done]` / approval sign-off (`verified`). If you add authors first, a
  standing `@verifier` joins automatically before workers launch; naming your
  own `verifier` replaces it. The last verifier cannot be retired while other
  members remain.
- **Sharded work (`tasks`):** pass `tasks: [slice1, ..., sliceN]` (no cap)
  to `swarm({ action: "add", name: "audit", brief, tasks })` to spawn `audit-1`
  through `audit-N`. Address the whole group with `@audit` or one shard with
  `@audit-2`. Swarm members start at once and never wait for the five plain
  `subagent` slots; each is its own process, so keep shards genuinely disjoint.
- **Warm forks (`fork`):** pass `fork: "<member>"` on `action: "add"` to copy
  a waiting or failed member's retained session into a new specialist without
  re-reading the codebase from scratch.
- **Inspect models & switch in place:** call `swarm({ action: "models" })` (works
  even before Swarm starts) to list available models, or
  `swarm({ action: "status", name })` for one member's full state/errors. If a
  member fails or hits quota limits, call
  `swarm({ action: "model", name, model: "provider/model-id", thinking?, resume: true })`
  while it is `waiting` or `failed` to switch models in place and resume its
  retained session immediately.
- **Retire finished members:** call `swarm({ action: "retire", name })` to
  stop active runs and reclaim sessions. Retired names cannot be reused.

## 4. Board Protocol, Channels & Multi-Agent Critique

- **Public, self-contained briefs & results:** every brief and completed result
  lands on the shared board (if a member finishes cleanly with output without
  calling `swarm_post`, Pi auto-publishes its result to the board and wakes
  `@verifier`/`@coordinator`). Worktree workers hold outbound wakeups until
  Git integration succeeds so reviewers never see unapplied edits.
- **`@name` is a wakeup doorbell, never a CC:** only tag the actor(s) who must
  act next. `swarm_post` warns immediately if a mention targets an unknown or
  retired member or archived channel, and works cleanly next to CJK punctuation.
- **Cite by `#seq` & filter on demand:** reference prior findings as `#12`
  instead of copying text. Read specific posts or authors with
  `swarm_board({ seqs: [12] })` or `swarm_board({ from: "verifier", tail: 5 })`.
- **Channels:** use `swarm({ action: "channel", op: "create" | "subscribe" | "unsubscribe" | "list" | "archive", ... })`
  to keep sub-streams tidy (`#main` always exists and cannot be archived).
  `@#channel` wakes all subscribers; cross-channel `@name` mentions still reach
  and wake the target member.
- **User direct steering:** users can message any member directly from the
  prompt (`@member <msg>`, `@#channel <msg>`, `@all <msg>`) or use the `Alt+S`
  panel (`m` to post, double-`x` to retire) without spending a coordinator turn.
- **Stall alerts:** if all members go idle with unread posts, a member fails,
  or a member finishes silently with empty output, Pi sends a deterministic
  `[stall]` notice. Inspect with `swarm({ action: "status", name? })` or
  `swarm_board`, then switch models (`resume: true`), re-prompt, or wrap up.
