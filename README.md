<div align="center">

# pi-subagents

**Your best model thinks. Cheaper models do the legwork.**

Lead/worker orchestration for [Pi](https://github.com/earendil-works/pi): main plans and reviews,
background subagents research and build on the models you choose.

[![npm version](https://img.shields.io/npm/v/@ferris1225/pi-subagents?logo=npm&color=cb3837)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![npm downloads](https://img.shields.io/npm/dm/@ferris1225/pi-subagents?logo=npm&label=downloads%2Fmonth)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![license](https://img.shields.io/npm/l/@ferris1225/pi-subagents)](./LICENSE)

</div>

---

## Why

A frontier model is great at judgment and expensive at typing. pi-subagents keeps
your main model on planning, review, and the final answer, and hands
self-contained steps to subagents running on their own models, in their own
context, in parallel.

- **Delegates by default.** Research and bounded implementation go to subagents;
  main stays on decisions and review.
- **Two roles.** `researcher` is read-only and cites evidence; `worker` edits,
  tests, and reports checks.
- **Pick models in a menu.** `/subagents-setup` sets each role's model and
  thinking level.
- **Parallel and safe.** Up to five runs at once, workers isolated in Git
  worktrees, diffs applied one at a time without touching your index or HEAD.
- **Retained sessions.** Send a finished run a focused correction instead of
  starting over.

The aim is less main-model usage, not fewer total tokens: briefs, separate
contexts, and review cost tokens too. No savings benchmark is claimed.

## Quick start

```bash
pi install npm:@ferris1225/pi-subagents
```

1. Pick a capable main model with Pi's selector. Main always owns review.
2. Run `/subagents-setup` and choose models for **Researcher** and **Worker**.
3. Give main your task. It dispatches subagents on its own.

Requires **Pi ≥ 1.7.0** and **Node.js ≥ 22.19.0**.

## Setup

`/subagents-setup` opens a plain menu; every change saves immediately.

- **Model** opens a searchable list (type to filter, `↑`/`↓` and PgUp/PgDn,
  Enter to pick, Esc to go back). **Follow main** tracks the main window's
  model; anything else pins the role to that model.
- **Thinking** lists only levels the role's model supports. A saved level the
  model can't run is clamped and shown as `low (high saved)`.
- A pinned model that is no longer available shows `[unavailable]` and pauses
  that role until you pick another. Main is never used as a silent fallback.
- Resetting both roles asks for confirmation.

Settings live in `~/.pi/agent/pi-subagents.json` (`--agent-dir` or
`PI_CODING_AGENT_DIR` overrides the directory):

```json
{
  "version": 2,
  "researcher": { "thinking": "medium" },
  "worker": { "model": "provider/model-id", "thinking": "low" }
}
```

Bad JSON, an unknown `version`, or invalid values pause new dispatches and
leave your file untouched; `/subagents-setup` offers to repair it. Old v0/v1
files migrate to defaults.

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

1. **Plan.** Main settles the decisions and writes briefs: goal, facts, owned
   paths, acceptance criteria, checks.
2. **Dispatch.** Main defaults to one `subagent({ agent, task })` run and uses
   `subagent({ tasks })` only for independent tasks on separate files. It keeps
   working on unrelated files or ends its turn.
3. **Review.** Each run writes its full output to a file and sends a short
   summary back as soon as it finishes. Main reads finished results immediately
   instead of waiting for siblings, then checks the real diff and check output.
   A worker's "done" is a handoff, not approval.
4. **Correct or accept.** Fixes go back to the same worker through its saved
   session; main owns final checks, commits, and the answer.

Main keeps design decisions, direct answers, reading 1–2 known files, quick
1–2 edit tweaks, and anything you ask it to do itself.

| Role | Access | Returns |
| --- | --- | --- |
| `researcher` | Pi's read-only tools (`read`, `grep`, `find`, `ls`), read-only Git inspection (`git_read`); no edits or arbitrary commands | `Answer`, `Evidence`, `Gaps` |
| `worker` | Main's live tools, including `codemode`, plus `grep`/`find`/`ls` | `Status`, `Changes`, `Checks`, `Notes` |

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
| `subagent({ agent, task })` / `subagent({ tasks })` | Start one run (default) or up to five independent runs |
| `subagent_status({ id })` | Progress, result, session, and recovery details; omit `id` to list |
| `subagent_message({ id, message })` | Steer a running child or give a finished run its next step |

- `wait` is off by default in interactive sessions: runs work in the background
  and each completion wakes main when it finishes. Passing `wait: true` across
  concurrent runs returns on the first finished run and leaves the rest in the
  background; print/JSON sessions still await every run.
- The same task in the same directory cannot be dispatched twice while a run
  owns it. Reuse its result or continue it with `subagent_message`.
- Write locks come from `Owned paths:` lines in the brief (otherwise inferred
  from the brief text). Overlapping writes never force a rewrite: batch workers
  that touch the same shared files merge into one worker, a new shared-directory
  worker queues behind an overlapping run, and only an interrupted owner blocks
  a duplicate dispatch.
- Up to five runs execute at once; extra runs queue (`queued` ·
  `waiting for a free slot`). Main tool calls against files a subagent owns are
  blocked until that run finishes or is stopped.
- Every finished run saves its output to a file and delivers a compact summary
  with `result: <path>`; press **Ctrl+O** on the message to expand saved results
  (up to 64 KiB each).

## Swarm mode (`/swarm`)

For work too big for one or two runs — 3+ parallel streams, or multi-module
changes that benefit from an author plus a read-only verifier — switch to
Swarm mode.

- **Start:** `/swarm <goal>`, or let main escalate with
  `swarm({ action: "start", title, goal })`. A bundled skill teaches main when
  that is worth it, so routine work stays on normal `subagent` runs.
- **Shape:** main becomes the coordinator over a shared message board; named
  workers (each in its own Git worktree) and read-only verifiers collaborate
  through `@mention` wakeups, channels, and a `[stall]` detector.
- **Status and teardown:** `/swarm status` for a compact roster, `/swarm end`
  (or `swarm({ action: "end" })`) to stop members, remove ephemeral board
  state, and restore normal `subagent*` tools.

| Tool | Purpose |
| --- | --- |
| `swarm({ action })` | `start`, `title` (goal/plan threads), `add` (one worker/verifier, 1–5 sharded `tasks`, or warm `fork`), `model` (switch a waiting/failed member in place), `retire`, `channel`, `status`, `end` |
| `swarm_post({ text, channel? })` | Post to the board; tag `@name`, `@#channel`, or `@all`, or post `[done] <summary>` when finished |
| `swarm_board({ since?, seqs?, channel?, limit? })` | Read cursor-safe paginated posts; no polling — Pi wakes the coordinator on mentions and stalls |

Swarm children get direct `swarm_post` / `swarm_board` tools while staying
read-only on repository files. All Swarm state lives in an owner-marked temp
directory under `<project>/swarm/` and is cleaned up when the Swarm ends or Pi
shuts down.

## Panel (Alt+S)

Press **`Alt+S`**, or run `/subagents` (so does `/swarm board`, or `/swarm`
while a Swarm is active). The panel is a framed card over the transcript, so it
reads as a dialog, not as more chat output.

- **Rows:** `▸` marks the selection and its row is highlighted; the state badge
  is colored (`running`, `queued`, `done`, `failed`…), followed by model,
  thinking level, and elapsed time. Long labels end in `…` instead of pushing
  the right column off-screen.
- **Keys:** `↑`/`↓` or `j`/`k` move, PgUp/PgDn and `g`/`G` jump, **Enter**
  opens details, **Esc** steps back, **q** closes. In Swarm mode, `Tab` or
  `1`–`3` switch **Overview**, **Board**, and **Members**.
- **Details:** full brief, activity trail, errors, model/isolation/recovery
  paths, and the saved result output, scrollable in the same card.

The active-runs widget above the editor shows up to four runs at once (row plus
`↳` activity line), collapses the rest into `… +X tasks`, trims secondary
columns on narrow terminals, and keeps failed runs visible until your next input.

## Isolation and control

- Workers run in a temporary Git worktree by default, snapshotting tracked and
  untracked non-ignored files including uncommitted changes; researchers are
  read-only in your directory. Force a mode with
  `isolation: "worktree" | "shared"`. Without a committed `HEAD`, workers edit
  your directory directly and notify once per directory.
- Worktree diffs apply one at a time per repository. If applying or cleaning up
  fails, the patch and worktree are kept and surfaced at startup with
  `git apply` / cleanup steps. Worktrees isolate Git edits, not OS permissions
  or network access.
- **Stopping:** while main is working, **Escape** stops unfinished subagents and
  keeps finished results for your next message. In the background use
  `/subagents-stop [id|all]`. `/tree` stops active runs and discards their
  unmerged results; quitting saves interrupted work for recovery.
- A run with no output or tool activity for **30 minutes** is stopped as inactive.
- Children never auto-approve confirmation dialogs. Model failures return to main
  with partial work preserved; main is never silently used instead.

## Storage

Runtime files live in your OS temp directory
(`<tmpdir>/ferris-pi-subagents-<scope>/`, private `0o700` on POSIX), grouped per
project into `sessions/`, `tmp/`, `results/`, `worktrees/`, and `swarm/`, so
`~/.pi/agent/` keeps only `pi-subagents.json`. Active directories hold a lock
marker so other processes never delete live state.

- Cleanup runs on startup, finished runs, user turns, and every 15 minutes:
  finished sessions expire after 30 minutes (256 MB per project, 512 MB total),
  result files after 24 hours, idle project folders after 24 hours, and
  interrupted/recovery records after 14 days once their processes exited.
- Live runs, unfinished checkpoints, recovery artifacts, and referenced result
  files are never removed automatically.

`/subagents-cleanup dry-run` reports the folder and usage;
`/subagents-cleanup` reclaims finished sessions and unreferenced files.

## Development

```bash
npm ci
npm run check   # tsc + knip unused-code checks, then the test suite
```

`npm ci` installs a pre-commit hook that runs the unused-code checks on staged
files. Native integration tests use a local fixture provider, so they make no
paid model calls. Pushes to `main` run CI on Windows, macOS, and Linux; a new
version on `main` is published to npm with a GitHub Release.

The prompt design draws on [Devin Fusion](https://cognition.com/blog/local-fusion),
[Antigravity's orchestrator](https://antigravity.google/docs/models#orchestrator),
and Anthropic's [multi-agent](https://www.anthropic.com/research/multi-agent-research-system)
and [context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) write-ups.

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
