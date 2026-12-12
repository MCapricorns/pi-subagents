<div align="center">

![pi-subagents — a lead model orchestrating parallel worktree workers under mandatory verifier sign-off](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/hero.jpg)

# pi-subagents

**Your best model thinks. Cheaper models do the legwork.**

Lead/worker orchestration and Swarm mode for [Pi](https://github.com/earendil-works/pi): your strongest model plans and reviews while cheaper models research, implement, and test in parallel — with automatic Git worktree isolation, a mandatory strongest verifier, live `Alt+S` interactive controls, direct `@mention` routing, and zero runtime dependencies.

[![npm version](https://img.shields.io/npm/v/@ferris1225/pi-subagents?logo=npm&color=cb3837)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![npm downloads](https://img.shields.io/npm/dm/@ferris1225/pi-subagents?logo=npm&label=downloads%2Fmonth&color=0ea5e9)](https://www.npmjs.com/package/@ferris1225/pi-subagents)
[![Pi Packages](https://img.shields.io/badge/pi.dev-packages-6366f1)](https://pi.dev/packages/@ferris1225/pi-subagents)
[![zero runtime deps](https://img.shields.io/badge/runtime%20deps-0-10b981)](./package.json)
[![license](https://img.shields.io/npm/l/@ferris1225/pi-subagents?color=64748b)](./LICENSE)

</div>

![pi-subagents — live widget, direct @mention autocomplete, and Alt+S interactive panel](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/preview.png)

## Quick start

```bash
pi install npm:@ferris1225/pi-subagents
```

1. Run `/subagents-setup` to pick a model and thinking level for `Researcher`, `Worker`, and `Verifier (Swarm)`.
2. Run `/subagents-doctor` any time to verify config, `/scoped-models` availability, Git worktree readiness, codemode detection, and storage health.
3. Give the main model a task — it delegates bounded research, implementation, tests, and fixes automatically while keeping design decisions and final review.

Requires Pi `>= 1.7.0` and Node.js `>= 22.19.0`.

## Why pi-subagents

- **Tiered models + spend ledger.** Keep your strongest model on planning and verification while cheaper/faster models handle exploration and edits, with per-role/model token and cost breakdowns in `Alt+S`, Swarm end summaries, and `/subagents-doctor`. (Saves main-model budget, not total tokens — briefs, separate contexts, and review still consume tokens.)
- **Auto Git worktree isolation.** Up to five plain workers run in parallel (Swarm members are uncapped), each in its own detached Git worktree snapped from your current checkout (including dirty edits), merged back one repo at a time with atomic apply / 3-way fallback and inline colorized patch diff previews on conflict.
- **Auto-escalating Swarm + mandatory strongest verifier.** In interactive sessions, 3+ live runs automatically switch into Swarm mode on a shared board with `@mention` wakeups, channels, and a read-only `@verifier` that defaults to **Worker's model at its strongest thinking level** and gates `swarm({ action: "end" })` until changes are signed off.
- **Zero-turn `@mention` routing.** Type `@member <msg>`, `@#channel <msg>`, `@all <msg>`, or `@#12 <msg>` right at the Pi prompt (with live `@` autocomplete) to steer runs or message Swarm members without spending a main-model turn.
- **Interactive `Alt+S` control panel.** Inspect live briefs, activity trails, full saved outputs, Usage telemetry, and colorized Recovery Patches — plus press `m` to steer/post inline or double-press `x` to stop a run or retire a member.
- **Codemode-native, zero runtime dependencies.** Adapts per turn to normal mode, `codemode: "on"`, and `codemode: "only"` while keeping `subagent*` and `swarm*` directly callable at top level.

![How pi-subagents orchestrates researcher, parallel worktree workers, and the mandatory Swarm verifier](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/architecture.png)

## Settings & diagnostics

### `/subagents-setup`

Opens a 3-role menu (`Researcher`, `Worker`, `Verifier (Swarm)`). Changes save immediately to `~/.pi/agent/pi-subagents.json`:

```json
{
  "version": 2,
  "researcher": { "thinking": "medium" },
  "worker": { "model": "provider/model-id", "thinking": "low" },
  "verifier": { "model": "main", "thinking": "max" }
}
```

- **Defaults:** `Researcher` and `Worker` default to **Follow main** (`medium` thinking). `Verifier (Swarm)` defaults to **Follow worker** at that model's **strongest** supported thinking level, and can also be switched to **Follow main** or a pinned model (omitting `"verifier"` means `Follow worker · strongest`).
- **Fail-closed routing:** If a pinned model (or a worker that `verifier` follows) becomes unavailable, that role shows `[unavailable]` and pauses instead of silently falling back to the main model. Default `Follow main` roles remain usable even when `/scoped-models` hides the main model from the picker.
- **Safe config handling:** Broken JSON or an unknown `version` pauses new dispatches without overwriting your file; `/subagents-setup` offers to repair it.

### `/subagents-doctor`

One-command read-only health check covering:

- v2 config parsing and role/verifier model resolution (including `/scoped-models` and credential hints)
- Git version and worktree availability for the current working directory
- Temp storage root trust (`probeTrustedStorageRoot`), disk usage, and `pi-subagents-recovery.json` manifest health
- Active `codemode` mode, free plain dispatch slots (`N/5`; Swarm members never use one), Swarm state, and current-session Role/Model Spend Ledger

## Roles & tools

| Role | Capabilities | Output |
| --- | --- | --- |
| `researcher` | Strictly read-only (`read`, `grep`, `find`, `ls`, plus shell-free `git_read`) | Cited answer, evidence, gaps |
| `worker` | Main model's active tools — adapts to normal mode, `codemode: "on"`, and `codemode: "only"` | Status, changes, checks run, notes |
| `verifier` *(Swarm)* | Strictly read-only (`read`, `grep`, `find`, `ls`, `git_read`); defaults to Worker's model at strongest thinking | Defect critique (`@author`) or `[done]` sign-off |

Plain subagent runs never delegate, commit, push, or release, yet support full bidirectional messaging (main ↔ child and sibling ↔ sibling) via `subagent_message`. Finished runs keep their session so corrections continue the same run via `subagent_message` instead of starting over, and save their full output to disk (press **Ctrl+O** on the result message to expand).

| Tool | Purpose |
| --- | --- |
| `subagent({ agent, task })` / `subagent({ tasks })` | Launch one run or up to five independent runs in parallel (`wait: true` returns on first completion in interactive sessions; `swarm: false` disables auto-escalation) |
| `subagent_status({ id? })` | Inspect live progress, result file, session, and worktree status (omit `id` to list all) |
| `subagent_message({ id, message })` | Main → child: steer an active (running or queued/starting) subagent, or continue a finished one; inside plain children, `subagent_message({ to: "main" \| "peers" \| "#<id>", message? })` messages main, lists live siblings, or steers a live sibling |
| `swarm({ action })` | Control Swarm mode: `start`, `title`, `add` (single, any number of sharded `tasks`, or warm `fork`), `models`, `model` (`resume: true`), `retire`, `channel`, `status`, `end` (`summary`, `force`) |
| `swarm_post({ text, channel? })` | Post to the shared board; `@name`, `@#channel`, or `@all` wake idle targets and steer working members live (warns on unknown/retired targets; CJK-adjacent safe) |
| `swarm_board({ since?, seqs?, channel?, from?, tail?, limit? })` | Read or filter board history on demand — no polling needed |
| `swarm_spawn({ name, role?, brief, isolation? })` | Available to top-level Swarm workers to spawn bounded depth-1 helpers in the same Swarm |
| `git_read({ args })` | Read-only shell-free Git inspection automatically provided to `researcher` and `verifier` runs |

## Direct `@mention` routing

While runs or a Swarm are active, type a leading `@target` directly in the Pi prompt — Pi routes it immediately with **zero main-model turn**, and typing `@` at line start stacks live targets above Pi's normal `@file` suggestions:

| Input | What happens |
| --- | --- |
| `@verifier check the edge cases` | Posts to the Swarm board and wakes `@verifier` (also matches shard group prefixes like `@audit`) |
| `@all wrap up current checks` | Broadcasts to all active Swarm members on `#main` |
| `@#backend pause migrations` | Posts to active Swarm channel `#backend` and wakes its subscribers |
| `@#12 also cover empty input` | Steers running or queued plain run `#12`, or continues completed run `#12` via `subagent_message` |
| `@main summarize what landed` | Strips `@main` and sends the message directly to the main model |

Paths like `@src/index.ts`, unknown names, or bare `@mentions` without a message pass through to Pi untouched.

## Swarm mode & verifier sign-off gate

- **Automatic or manual start:** In interactive sessions, any `subagent` call that would leave 3+ runs live automatically escalates to Swarm mode (using your latest request as the goal and creating plan threads `T1`, `T2`, ...). Start manually anytime with `/swarm <goal>` or `swarm({ action: "start", ... })`.
- **No member cap:** Swarm members (including `swarm_spawn` helpers) start immediately outside the five plain-run dispatch slots, and `swarm({ action: "add", tasks })` accepts any number of shards. Each live member is its own Pi process, so size the swarm to your machine and model budget.
- **Full tool freedom with write-lease safety:** Main keeps all workspace, shell, `codemode`, MCP, `subagent*`, and `swarm*` tools active without mutating toolsets. Only colliding edits to files currently leased by an active worker are blocked (covering both direct edits and nested `codemode` `tools.edit`/`tools.write` calls).
- **Reliable shared board & inbox:** Every member maintains a real per-member unread inbox (`pendingInbox` + `deliveredSeqs`), so own posts, unrelated sibling chatter, truncated wakeup pages, and out-of-order worktree handoffs never drop messages or cause false `✉ N` badges. Worktree workers hold outbound `[done]` deliverables, peer/verifier wakeups, and child board visibility until Git integration succeeds (so reviewers never inspect unapplied edits), while mid-run `@coordinator` questions and `[blocked]` posts wake main immediately for live guidance.
- **True Verifier Sign-off Gate:** A standing `@verifier` joins automatically whenever authors are added and cannot be retired while other members remain. Live status badges track verification state in `Alt+S` and `swarm({ action: "status" })`:
  - `○ unverified` — worker changes landed, not yet reviewed
  - `● verifying` — verifier is actively inspecting
  - `⚠ changes requested` — verifier posted critique tagging an author/worker to fix (does **not** satisfy sign-off)
  - `✓ verified` — verifier signed off after the latest worker edits (`[done]` / approval without requesting fixes)
  - `swarm({ action: "end" })` refuses to end while changes remain unverified or under `changes requested` unless `force: true` is passed, and returns the Swarm's Role/Model Spend Ledger when ending.

## Interactive `Alt+S` panel & live widget

Open the unified panel anytime with **Alt+S** or `/swarm board`:

- **Navigation:** `↑`/`↓` or `j`/`k` move/scroll · `Enter` opens run/member/post details · `Tab` or `1`–`3` switch Overview / Board / Members in Swarm mode · `c` cycles channels in Board · in a detail view `q`, `Backspace`, or `Esc` goes back · from a list `q` or `Esc` closes the panel.
- **Swarm view:** While a Swarm is active, `Alt+S` shows only the Swarm tabs; stop plain (non-Swarm) runs with `/subagents-stop`.
- **Inline composer (`m`):** Press `m` on a queued or running plain run to steer it, on a completed one to send a follow-up, or in Swarm tabs to post directly to the board (auto-prefills `@member ` when focused on a member).
- **Safe stop/retire (`x`):** Double-press `x` to confirm stopping a plain run or retiring a Swarm member (`Esc` cancels confirmation; stopping a plain run notifies the main model so it won't silently restart it).
- **Rich diagnostics inside details:** Every Run Detail and Member Detail displays `Usage` telemetry (turns, tokens, cache, cost), activity trails, saved output preview, and — whenever a worktree conflict retained a patch — an inline colorized **`Recovery Patch`** unified diff preview (capped at 120 lines).
- **Role/Model Spend Ledger:** Summarized automatically across Normal list header, Swarm Overview, `swarm({ action: "end" })`, and `/subagents-doctor`.
- **Clean above-editor widget:** Shows up to four live jobs with distinct titles, model/thinking/state/elapsed telemetry on the right (keeping token clutter out of the widget), strips invisible Unicode control/bidi characters, and disappears cleanly when Swarm ends.

## Isolation, stopping & Git hardening

- **Worktree lifecycle:** Workers run in a detached temporary Git worktree by default, snapshotting your current checkout including uncommitted edits and untracked files (`isolation: "worktree" | "shared"` overrides per call; `subagent_message` preserves the source run's isolation mode and automatic fallback). Worktree patches apply one repo at a time using atomic `git apply --check` + `git apply`, falling back to `--3way` only on conflict; failed merges retain the patch and worktree and surface them at startup and in `Alt+S`.
- **Git config & `git_read` hardening:** Every parent worktree Git command neutralizes `core.fsmonitor`, `core.hooksPath` (pointed at a regular file), `diff.external`, and `merge.default=text` while skipping optional locks, preventing a child from planting repo-config hooks or drivers that execute in the parent. `git_read` further enforces `-n` on `remote show` (no network/SSH calls), `--no-ext-diff --no-textconv` on diffs/reflog/stash/blame, blocks `--filters`, and disables signature-verification helpers (`log.showSignature=false`, `gpg.program` / `gpg.ssh.program` / `gpg.x509.program` pointed at an impossible child path beneath a regular file). *(Defense in depth, not a sandbox: Git worktree filters such as LFS remain honored for checkout correctness.)*
- **Stopping & shutdown:**
  - **Escape** (streaming or idle) immediately ends an active Swarm or stops unfinished plain runs, clears the widget, and preserves finished results (leaving autocomplete, `!` bash input, and idle double-Esc `/tree` intact).
  - `/subagents-stop [id|all]` stops plain runs from the command bar (Swarm runs are stopped via `/swarm end`, `Alt+S`, or `swarm({ action: "retire" })`).
  - `/tree` stops active runs and drops their pending results; quitting the session stops active runs and **discards** active worktrees without applying partial edits.
  - Idle runs with no activity for 30 minutes are stopped automatically; subagents never self-approve confirmation dialogs.

## Storage & cleanup

- `~/.pi/agent/` stays **config-only** (`pi-subagents.json`).
- All runtime artifacts (`sessions/`, `results/`, `tmp/`, `worktrees/`, `swarm/`, manifests) live under `<tmpdir>/ferris-pi-subagents-<scope>/`, grouped per project.
- Cleanup is **fail-closed**: storage roots are verified via non-symlink + UID trust checks, and an unreadable record in `pi-subagents-recovery.json` aborts deletions with an actionable error naming the manifest rather than risking retained worktree patches.
- `/subagents-cleanup dry-run` inspects disk usage; `/subagents-cleanup` reclaims settled artifacts while keeping live runs and retained recovery files intact.

## Cross-extension event bus (`pi.events`)

Other Pi extensions can subscribe to subagent and Swarm lifecycle events via `pi.events.on(...)`:

| Event | Payload |
| --- | --- |
| `pi-subagents:run_started` | `{ runId, agent, cwd, isolation, model, thinking }` |
| `pi-subagents:run_settled` | `{ runId, agent, status, model, thinking, isolation, integrationStatus, elapsedMs, usage }` |
| `pi-subagents:swarm_started` | `{ title, goal, swarmDir }` |
| `pi-subagents:swarm_ended` | `{ title, reason, head, stoppedMembers }` |

## Commands & shortcuts

| Command / Key | What it does |
| --- | --- |
| `Alt+S` | Open the interactive Subagents / Swarm panel |
| `/subagents-setup` | Configure Researcher, Worker, and Swarm Verifier models & thinking |
| `/subagents-doctor` | Check config, model scope, Git worktrees, storage, codemode, and spend |
| `/subagents-stop [id\|all]` | Stop active plain subagent runs |
| `/subagents-cleanup [dry-run]` | Report or reclaim settled temp storage |
| `/swarm <goal> \| board \| status \| end` | Start or control Swarm mode |
| `Esc` *(streaming or idle)* | End active Swarm or cancel unfinished runs |

## Development

```bash
npm ci
npm run check   # tsc --noEmit, knip unused-code gate, and full test suite
```

`npm ci` installs the pre-commit hook (`npm run check:staged`). Pushes to `main` run CI on Windows, macOS, and Linux, publish to npm, and create a GitHub Release automatically.

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
