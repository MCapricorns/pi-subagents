<div align="center">

# pi-subagents

**Your best model thinks. Cheaper models do the legwork.**

Subagent delegation for [Pi](https://github.com/earendil-works/pi): the main model plans and reviews, background subagents research and build on the models you pick.

[![npm version](https://img.shields.io/npm/v/@ferris1225/pi-subagents?logo=npm&color=cb3837)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![npm downloads](https://img.shields.io/npm/dm/@ferris1225/pi-subagents?logo=npm&label=downloads%2Fmonth)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![license](https://img.shields.io/npm/l/@ferris1225/pi-subagents)](./LICENSE)

</div>

## What you get

- **Two roles.** `researcher` only reads and reports evidence. `worker` edits, runs checks, and reports what it ran.
- **Runs in parallel.** Up to five at once. Each worker edits its own Git worktree, so they cannot step on each other.
- **Results come back as files.** Each run saves its full output and sends a short summary, so the main model reads results as they land.
- **Fixes go to the same run.** A finished run keeps its session, so a correction continues it instead of starting over.
- **Swarm mode for big jobs.** Three or more live runs switch to it automatically. Named members coordinate on a shared board, and every Swarm keeps a nitpicking verifier.

It saves main-model usage, not total tokens. Briefs, separate contexts, and review cost tokens too.

## Install

```bash
pi install npm:@ferris1225/pi-subagents
```

1. Run `/subagents-setup` and pick a model and thinking level for each role.
2. Give the main model a task. It decides what to delegate.

Needs Pi ≥ 1.7.0 and Node.js ≥ 22.19.0.

## Settings

`/subagents-setup` is a 3-role menu (`Researcher`, `Worker`, `Verifier (Swarm)`); pick a role to edit its model, thinking level, or reset it. Every change saves right away.

- **Model:** type to filter, `↑`/`↓` to move, Enter to pick. `Researcher` and `Worker` default to **Follow main** (`medium` thinking). `Verifier (Swarm)` defaults to **Follow worker** at that model's **strongest** supported thinking level, and can also be switched to **Follow main** or a pinned model.
- **Thinking:** only levels the chosen model supports. A saved level the model cannot run is lowered.
- A model that is no longer available shows `[unavailable]` and pauses that role (including a verifier following an unavailable worker). The main model is never used as a silent stand-in.
- **Reset** lets you clear one role or all roles back to defaults.

Settings live in `~/.pi/agent/pi-subagents.json`:

```json
{
  "version": 2,
  "researcher": { "thinking": "medium" },
  "worker": { "model": "provider/model-id", "thinking": "low" },
  "verifier": { "model": "main", "thinking": "max" }
}
```

The `verifier` block is optional; omitting it means `Follow worker · strongest`. Broken JSON or an unknown `version` pauses new runs and leaves the file alone. `/subagents-setup` offers to repair it.

## How a run works

1. Main writes a brief: goal, known facts, owned paths, what "done" looks like, which checks to run.
2. Main starts one run with `subagent({ agent, task })`, or several with `subagent({ tasks })` when the tasks are independent.
3. Each run works in the background and reports when it finishes.
4. Main reads the result, checks the real diff and check output, then accepts it, sends a correction with `subagent_message`, or finishes the job itself.

Main keeps design decisions, direct answers, reading one or two files, and small edits.

| Role | Can do | Returns |
| --- | --- | --- |
| `researcher` | Read-only tools and read-only Git inspection | Answer, evidence, gaps |
| `worker` | The main model's active tools — adapts automatically to normal mode, `codemode: "on"`, and `codemode: "only"` | Status, changes, checks, notes |

Subagents never delegate, commit, push, or release. In both normal mode and `codemode: "only"` mode, `subagent*` and `swarm*` stay directly callable at top level while workspace tools follow Pi's active mode.

## Tools

| Tool | What it does |
| --- | --- |
| `subagent({ agent, task })` / `subagent({ tasks })` | Start one run, or up to five independent ones |
| `subagent_status({ id })` | Progress, result, session, and worktree integration details; omit `id` to list all |
| `subagent_message({ id, message })` | Steer a running run, or give a finished one its next step |

- Runs start in the background and wake main when they finish. `wait: true` returns on the first finished run and leaves the rest running.
- The same task in the same folder cannot start twice while a run owns it.
- Write locks come from `Owned paths:` in the brief. Workers that would touch the same files merge into one; a later overlapping worker queues.
- Every finished run saves its output to a file. Press **Ctrl+O** on the message to read it.

## Swarm mode

Use it when one or two runs are not enough: three or more parallel streams, or work that needs authors and an independent nitpicking reviewer discussing findings on a shared board.

- **Start:** by itself, as soon as a `subagent` call would leave three or more runs live; those tasks become named members and plan threads (`T1`, `T2`, ...), and the swarm's goal is your latest request. `/swarm <goal>` starts it by hand, and main can call `swarm({ action: "start", title, goal })` to set up the board first. Until a title is set explicitly, it follows the goal (or the first thread titles). A `subagent` call with `swarm: false` keeps plain runs.
- **Full tool freedom with write-lease safety:** all workspace, shell, `codemode`, MCP, `subagent*`, and `swarm*` tools stay available in normal and Swarm mode without mutating active tool sets. Only colliding edits to files leased by an active worker are blocked (both direct edits and nested `codemode` `tools.edit`/`tools.write` calls).
- **Shared board & reliable wakeups:** named `worker`, `researcher`, and `verifier` members post results and critique each other via `swarm_post` and `swarm_board` (top-level `model-only` tools so `codemode: "only"` never hides them) with `@mention` wakeups (including CJK-adjacent mentions) and channels. Each member tracks a per-member unread inbox of messages actually targeting it: out-of-order worktree handoffs, truncated wakeup pages, queued pre-launch mentions, and failed launch retries never drop inbox messages, and child `swarm_board` reads sync back to clear read state without redundant re-wakes. Coordinator `swarm-wake` delivery handles out-of-order worktree completions, holds safely across `/compact`, retries once if cleared before delivery, wakes immediately on worktree `[blocked]` posts, and backs `fs.watch` with a lightweight poll while members work. If a member finishes cleanly with output but forgot `swarm_post`, its result is auto-published to the board. Worktree workers hold peer/verifier wakeups (and child board reads) until Git integration succeeds so reviewers never inspect unapplied edits.
- **Bounded helper delegation:** top-level Swarm workers can spawn depth-capped `researcher` or `worker` helpers into the same Swarm via `swarm_spawn` (helpers cannot spawn further helpers).
- **Strongest mandatory verifier:** the verifier is strictly read-only (`read`, `grep`, `find`, `ls`, `git_read`) and defaults to **Worker's model at its strongest thinking level**. A standing `@verifier` joins automatically when authors are added, the last verifier cannot be retired while other members remain, and `swarm({ action: "end" })` guards against ending with unverified worker changes (unless `force: true`).
- **Clean exit:** call `swarm({ action: "end", summary })` (or `/swarm end`), post `[done]` and finish the turn, or press **Escape** (streaming or idle) to stop members, dismiss the widget, auto-close the open panel, and clean up ephemeral state.

| Tool | What it does |
| --- | --- |
| `swarm({ action })` | `start`, `title`, `add` (one member, 1–5 shards, or a fork), `models`, `model` (supports `resume: true`), `retire`, `channel`, `status` (optional `name`), `end` (optional `summary`, `force`) |
| `swarm_post({ text, channel? })` | Post to the board; tag `@name`, `@#channel`, or `@all` (warns on unknown/retired targets) |
| `swarm_board({ since?, seqs?, channel?, from?, tail?, limit? })` | Read or filter board posts; no polling needed |
| `swarm_spawn({ name, role?, brief, isolation? })` | Available to top-level Swarm workers to request a bounded helper inside the same Swarm |

## Panel and widget

- **Alt+S** (or `/swarm board`) opens the panel: `↑`/`↓` or `j`/`k` to move, Enter for details, `c` to cycle board channels, Esc to go back, `q` to close. In Swarm mode, Tab or `1`–`3` switch Overview, Board, and Members; the `✉ N` badge on a member row appears only when real undelivered messages addressing that member are queued (never for own or unrelated sibling posts), member details also show held worktree handoffs (`held:N`), and the overlay closes automatically when Swarm ends. Long thread titles wrap with their owners still visible, and the panel shrinks to fit short terminals.
- The widget above the editor shows up to four running jobs and what each is doing right now (and disappears cleanly when Swarm ends). Every row has its own title, so parallel runs never look the same. A kept worktree shows `apply failed` only when its changes did not land; otherwise it shows `cleanup failed`.
- Invisible characters (zero-width spaces, bidi controls, variation selectors, tag characters) are stripped from everything the panel, widget, and tool rows draw, so a task text carrying them can no longer garble a row or push it past the border.

## Isolation and stopping

- Workers edit a temporary Git worktree by default; researchers stay read-only in your folder. Force a mode with `isolation: "worktree" | "shared"`.
- Worktree changes apply one at a time per repository. If applying fails, the patch and worktree are kept and shown at startup.
- **Escape** immediately ends an active Swarm or stops unfinished background runs — both while streaming and when the parent turn is idle — clears the widget, and keeps finished results for your next message (autocomplete, `!` bash input, and double-Esc `/tree` when idle with nothing active stay untouched). `/subagents-stop [id|all]` stops plain runs from the command bar. `/tree` stops runs and drops their results; quitting stops unfinished runs and keeps nothing from them.
- A run with no activity for 30 minutes is stopped.
- Subagents never approve confirmation dialogs on their own.

## Storage

Runtime files live in your OS temp folder (`<tmpdir>/ferris-pi-subagents-<scope>/`), grouped per project. `~/.pi/agent/` keeps only `pi-subagents.json`.

- Old sessions, result files, and idle project folders are cleaned up automatically. Live runs and artifacts kept after a failed worktree integration are never deleted.
- `/subagents-cleanup dry-run` reports usage; `/subagents-cleanup` reclaims what is no longer needed.

## Development

```bash
npm ci
npm run check   # type check, unused-code check, then the test suite
```

`npm ci` installs a pre-commit hook. Pushes to `main` run CI on Windows, macOS, and Linux, and publish a new version with a GitHub Release.

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
