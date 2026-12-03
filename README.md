<div align="center">

# pi-subagents

**Your best model thinks. Cheaper models do the legwork.**

Lead/worker orchestration for [Pi](https://github.com/earendil-works/pi): main plans and reviews,
background subagents research and build on the models you choose.

[![npm version](https://img.shields.io/npm/v/@ferris1225/pi-subagents?logo=npm&color=cb3837)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![npm downloads](https://img.shields.io/npm/dm/@ferris1225/pi-subagents?logo=npm&label=downloads%2Fmonth)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![total downloads](https://img.shields.io/npm/dt/@ferris1225/pi-subagents?label=total%20downloads)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![CI](https://img.shields.io/github/actions/workflow/status/MCapricorns/pi-subagents/publish.yml?branch=main&label=CI&logo=github)](https://github.com/MCapricorns/pi-subagents/actions/workflows/publish.yml)
[![node](https://img.shields.io/node/v/@ferris1225/pi-subagents?logo=node.js)](./package.json)
[![license](https://img.shields.io/npm/l/@ferris1225/pi-subagents)](./LICENSE)

</div>

---

## Why

A frontier model is great at judgment and expensive at typing. pi-subagents keeps
your main model on planning, review, and the final answer, and hands
self-contained steps to subagents running on their own models, in their own
context, in parallel.

- **Delegates by default.** Main gets a clear contract: research and bounded
  implementation go to subagents; main stays on decisions and review.
- **Two focused roles.** `researcher` is read-only with citations; `worker`
  implements, tests, and reports evidence.
- **Pick models from a menu.** `/subagents-setup` sets each role's model and
  thinking level in a few keystrokes.
- **Parallel and safe.** Up to five background runs, each worker in its own Git
  worktree, integrated back serially without touching your index or HEAD.
- **Retained sessions.** Send a completed run a focused correction instead of
  starting over.

> [!NOTE]
> The aim is less main-model usage, not fewer total tokens: briefs, separate
> contexts, and review cost tokens too. No savings benchmark is claimed.

## Quick start

```bash
pi install npm:@ferris1225/pi-subagents
```

1. Pick a capable main model with Pi's model selector. Main always owns review.
2. Run `/subagents-setup` and choose models for **Researcher** and **Worker**.
3. Give main your task. It dispatches subagents on its own.

Requires **Pi ≥ 1.7.0** and **Node.js ≥ 22.19.0**.

## Setup menu

`/subagents-setup` opens a plain menu. Pick a row, change it, and you're back at
the menu. Every change saves immediately.

```text
Subagents · models & thinking
→ Researcher model    Follow main (anthropic/claude-opus)
  Researcher thinking medium
  Worker model        openai/gpt-mini
  Worker thinking     low
  Reset both roles to Follow main · medium
  Done
```

- **Model** opens a searchable list: type to filter, ↑/↓ and PgUp/PgDn to move,
  Enter to pick, Esc to go back. **Follow main** tracks whatever model the main
  window uses; any other entry pins the role to that model.
- **Thinking** lists only the levels the role's model supports. A saved level the
  model can't run is clamped and shown as `low (high saved)`.
- A pinned model that is no longer available shows `[unavailable]` and pauses
  that role until you pick another (and suggests checking `/scoped-models` or
  logging in / adding an API key). Main is never used as a silent fallback.
- Resetting both roles asks for confirmation before overwriting saved settings.

Settings live in `~/.pi/agent/pi-subagents.json` (`--agent-dir` or
`PI_CODING_AGENT_DIR` overrides the directory):

```json
{
  "version": 2,
  "researcher": { "thinking": "medium" },
  "worker": { "model": "provider/model-id", "thinking": "low" }
}
```

Bad JSON, an unknown `version`, invalid model refs, or invalid `thinking`
values pause new dispatches and keep your file untouched so you can fix it. Old
v0/v1 files migrate automatically to defaults (run `/subagents-setup` to pick
models again); running `/subagents-setup` on a broken file offers to repair
valid role settings or replace it.

## How it works

```mermaid
flowchart LR
  U[You] --> M["Main model<br/>plan · review · answer"]
  M -- brief --> R["researcher<br/>read-only"]
  M -- brief --> W1["worker<br/>worktree"]
  M -- brief --> W2["worker<br/>worktree"]
  R -- answer + evidence --> M
  W1 -- diff + checks --> M
  W2 -- diff + checks --> M
```

1. **Plan.** Main resolves the decisions that shape the approach and splits the
   work into briefs: goal, facts, owned paths, acceptance criteria, checks.
2. **Dispatch.** Main defaults to one `subagent({ agent, task })` run (with each
   `worker` automatically isolated in a Git worktree) and uses
   `subagent({ tasks })` only for genuinely independent tasks on separate files.
   Main keeps working on unrelated files or ends its turn.
3. **Review.** Each finished run writes its full output to a file and sends a
   short summary back to main as soon as it finishes (after any worktree diff
   is applied). Main reads each result file right away instead of waiting for
   other running siblings, and checks the real diff, callers, and check
   results. A worker's "done" is a handoff, not approval.
4. **Correct or accept.** Fixes go back to the same worker via its saved
   session. Main owns final checks, commits, and the answer.

Main stays in charge of design decisions, direct answers, reading 1–2 known
files, quick 1–2 edit tweaks, and anything you ask it to do itself — keeping
tightly coupled work cohesive instead of over-splitting. Questions and
review-only requests never authorize edits.

| Role | Access | Returns |
| --- | --- | --- |
| `researcher` | Pi's built-in read-only retrieval tools (`read`, `grep`, `find`, `ls`) plus proven read-only extensions and `git_read`; no edits or arbitrary commands | `Answer`, `Evidence`, `Gaps` |
| `worker` | Main's live tools, including codemode, plus Pi's built-in retrieval tools (`grep`, `find`, `ls`) | `Status`, `Changes`, `Checks`, `Notes` |

Children never delegate, bump versions, commit, push, or release.

## Tools

```ts
subagent({
  agent: "worker",
  task: [
    "Fix cache invalidation in src/cache.ts and its regression test.",
    "Acceptance: a write invalidates the matching key only.",
    "Owned paths: src/cache.ts, test/cache.test.ts. Run the cache tests.",
  ].join("\n"),
});
```

| Tool | Purpose |
| --- | --- |
| `subagent({ agent, task })` / `subagent({ tasks: [...] })` | Start one run (default), or batch up to five genuinely independent runs |
| `subagent_status({ id })` | Progress, result, session, and recovery details; omit `id` to list |
| `subagent_message({ id, message })` | Steer a running child or give a finished run its next step |

- `wait` is off by default in interactive sessions (runs work in the background
  and each completion wakes main as soon as it finishes) and on in print/JSON
  sessions. In interactive sessions, passing `wait: true` across concurrent runs
  returns as soon as the first run finishes and leaves remaining runs in the
  background so main can read each result right away; print/JSON sessions still
  wait for the full batch before exiting.
- The same task in the same directory cannot be dispatched twice while a run
  owns it; reuse its result or continue it with `subagent_message`.
- Write locks come from explicit `Owned paths:` lines in the brief (otherwise
  the guard infers files from the brief text). Overlapping writes never force
  main to rewrite a brief:
  - Workers in the same `subagent({ tasks })` batch that touch overlapping
    shared files are merged into one worker; worktree workers stay parallel.
  - A new shared-directory worker that overlaps a running one waits in a queue
    (`queued` · `waiting for #N (path)`) instead of colliding.
  - Only an interrupted run that still holds an unfinished checkpoint blocks a
    duplicate dispatch until inspected or stopped.
- Up to five runs execute at once. Extra runs wait in a queue (`queued` ·
  `waiting for a free slot (5 running)`) rather than failing. One `subagent({ tasks })`
  call accepts up to five tasks.
- Main tool calls against files or searches currently owned by a subagent (or
  repeated in the same turn) are blocked until that run finishes or is stopped.
- `subagent`, `subagent_status`, and `subagent_message` are direct tools and
  are blocked inside `codemode`.
- `subagent_message` uses `context: "auto"` by default (continues the saved
  session, or falls back to a bounded summary if expired); `"session"` and
  `"summary"` require one or the other.
- Every finished run saves its full output to a file and delivers a compact
  one- or two-line summary with `result: <path>` (falling back to a truncated
  inline preview only if saving the file fails).
- Press **Ctrl+O** on a `subagent` dispatch card to read each brief and working
  directory; press **Ctrl+O** on a `subagent result` message to expand the saved
  result files (up to 64 KiB each).

## Swarm mode (`/swarm`)

When a task is too big for one or two independent subagent runs — for example
3+ parallel streams or multi-module changes that benefit from dedicated
author + read-only verifier loops — switch to **Swarm mode**.

In Swarm mode, your main model acts purely as the coordinator over a shared
message board while named workers (each in its own Git worktree) and read-only
`researcher` verifiers collaborate via `@mention` wakeups.

- **Manual activation:** run `/swarm <goal>` (or `/skill:swarm <goal>`) to
  start a Swarm directly.
- **Automatic escalation:** the bundled `swarm` skill and `swarm` tool stay
  available with progressive disclosure so main can escalate heavy multi-stream
  tasks on its own via `swarm({ action: "start", title, goal })`, while routine
  tasks stay on normal `subagent` runs with zero prompt bloat.
- **Live interactive panel:** press **`Alt+S`** or run `/swarm board` (or
  `/swarm` while active) to open the interactive TUI panel with **Overview**,
  **Board**, and **Members** tabs (`Tab`/`1`–`3` switch tabs, `↑`/`↓` or `j`/`k`
  select, `Enter` opens full post or member details, `Esc` goes back and closes).
  The active-runs widget also displays a live Swarm summary header above running
  members.
- **Status & teardown:** run `/swarm status` for a compact roster, or
  `/swarm end` (or `swarm({ action: "end" })`) to stop active members, remove
  ephemeral board state, and restore normal `subagent*` tools.

| Tool | Purpose |
| --- | --- |
| `swarm({ action })` | `start`, `title` (goal/plan threads), `add` (single worker/verifier, 1–5 sharded `tasks`, or warm `fork`), `model` (switch a waiting/failed member's model in place while keeping its session), `retire`, `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `status`, `end` |
| `swarm_post({ text, channel? })` | Post to the shared board (activates only during Swarm mode); tag `@name`, `@#channel`, or `@all` to wake targets, or post `[done] <summary>` with no `@` mentions when finished |
| `swarm_board({ since?, seqs?, channel?, limit? })` | Read cursor-safe paginated board posts (activates only during Swarm mode); no polling needed — Pi wakes the coordinator automatically on `@coordinator`, `@all`, `@#channel`, or deterministic `[stall]` alerts |

Swarm children automatically receive direct `swarm_post` and `swarm_board`
tools (even read-only `researcher` verifiers, while staying strictly read-only
on repository files and commands). All Swarm state (`board.jsonl`,
`members.json`, `plan.json`) lives inside an ephemeral owner-marked directory
under `<project>/swarm/` in your OS temp directory and is cleaned up
automatically when the Swarm ends or Pi shuts down.

## Isolation and control

- Workers run in a temporary Git worktree by default, snapshotting tracked and
  untracked non-ignored files (including uncommitted changes). Researchers are
  read-only and always use your directory (`shared`). If the directory has no
  committed `HEAD`, workers edit your directory directly and notify once per
  directory. Force a mode with `isolation: "worktree" | "shared"`.
- Finished worktree diffs apply one at a time per repository. If applying or
  cleaning up fails, the patch file and worktree directory are kept and surfaced
  at startup with `git apply` / cleanup steps until you apply or remove them.
  Worktrees isolate Git edits, not OS permissions or network access.
- **Stopping runs:**
  - While **main is actively working**, pressing **Escape** stops all
    unfinished subagents (runs that already finished their model work still
    finish applying their worktree changes) and keeps already-finished results
    for your next message.
  - Once main ends its turn and runs continue in the background, Escape no
    longer cancels them; use **`/subagents-stop`** (or `/subagents-stop <id>` /
    `/subagents-stop all`) anytime to stop active runs immediately.
  - Switching branches with **`/tree`** stops active subagents, discards their
    unmerged results, and notifies you which runs stopped. Switching sessions or
    quitting stops active runs and saves interrupted work for recovery on reload.
- **Idle timeout:** A run that produces no output or tool activity for **30 minutes**
  is stopped automatically as inactive.
- **Status widget & interactive panel (`Alt+S` / `/subagents`):** The widget
  above the editor shows up to **4** complete runs at once (each with its main
  row — status icon, `#id`, role, short task label, optional model/thinking,
  state, and elapsed time — plus its live `↳` activity/error line underneath).
  When 5 or more runs are active, the 5th slot collapses remaining runs into
  `… +X tasks` so no row renders half-clipped. Narrow terminals trim secondary
  columns first while preserving `#id`, role, state, and timer; failed runs stay
  visible until your next input. Press **`Alt+S`** (or run `/subagents`) anytime
  to open the interactive panel: use `↑`/`↓` (or `j`/`k`) to navigate all
  session runs, **`Enter`** to inspect a run's full brief, live activity trail,
  errors, recovery paths, and saved result output, and **`Esc`** to step back or
  close. Per-run usage appears on collapsed tool cards and Escape summaries,
  while multi-run `Totals:` appear on `subagent result` messages.
- Confirmation dialogs in children are cancelled, never auto-approved. Model
  failures return to main with partial work preserved; a failed run is never
  silently retried on main's model.

## Storage

Runtime files live in your OS temp directory (`<tmpdir>/ferris-pi-subagents-<scope>/`,
private `0o700` on POSIX), grouped per project into `sessions/`, `tmp/`,
`results/`, `worktrees/`, and `swarm/` folders — keeping `~/.pi/agent/`
limited to `pi-subagents.json`. Active temp directories hold a small lock marker while in
use so other processes never delete live run state.

- Finished runs' session copies and temporary result files are cleaned up when
  Pi exits, and empty project folders are removed automatically. Result files
  from the current open session stay protected while that session is active.
- During active sessions, cleanup runs periodically (on startup, finished runs,
  user turns, and every 15 minutes): finished sessions expire after 30 minutes
  (256 MB per project, 512 MB total); result files expire after 24 hours (up to
  100 files / 32 MB per project); idle project folders expire after 24 hours; and
  interrupted or failed-integration recovery records expire after 14 days once
  their processes have exited.
- Live runs, unfinished checkpoints, failed-integration recovery artifacts, and
  referenced result files are never removed automatically. Old
  `~/.pi/agent/ferris-pi-subagents/` directories are cleaned up automatically
  once no recovery records remain.

`/subagents-cleanup dry-run` prints the storage folder location and current
usage; `/subagents-cleanup` immediately reclaims finished sessions and
unreferenced files. `/subagents-stop [id|all]` stops active runs in the current
session.

## Development

```bash
npm ci
npm run check   # tsc + knip unused-code checks, then the test suite
```

`npm ci` installs a pre-commit hook that runs the unused-code checks
(`tsc` + `knip`) on staged files (`npm run check:staged` for custom hooks). Native integration tests use a local
fixture provider, so they make no paid model calls. Pushes to `main` run CI on
Windows, macOS, and Linux; a new version on `main` is published to npm with a
GitHub Release.

The prompt design draws on [Devin Fusion](https://cognition.com/blog/local-fusion),
[Antigravity's orchestrator](https://antigravity.google/docs/models#orchestrator),
and Anthropic's [multi-agent](https://www.anthropic.com/research/multi-agent-research-system)
and [context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) write-ups.

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
