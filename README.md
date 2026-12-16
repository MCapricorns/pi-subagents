<p align="center">
  <img src="https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/hero.jpg" alt="pi-subagents — Lead thinks. Cheaper models do the legwork." width="100%" />
</p>

<h1 align="center">pi-subagents</h1>

<p align="center">
  <strong>Your best model thinks; cheaper models do the legwork.</strong><br/>
  Lead/worker orchestration for <a href="https://github.com/earendil-works/pi">Pi</a> with background subagents, retained sessions, and automatic Git worktree isolation.
</p>

<p align="center">
  <img src="https://img.shields.io/npm/v/@ferris1225/pi-subagents?style=flat-square&color=38bdf8&label=npm" alt="npm version" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-34d399?style=flat-square" alt="zero runtime dependencies" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.19-a78bfa?style=flat-square" alt="Node >= 22.19" />
  <img src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square" alt="MIT license" />
</p>

---

## Why pi-subagents?

Main-model context is the scarcest resource in an agent session. **pi-subagents** keeps your strongest model on planning, judgment, review, and the final answer, while delegating exploration, bounded edits, and independent diff audits to separate Pi processes running on cheaper models—each with its own context window and automatic result delivery.

- **Three focused leaf roles:** `researcher` (read-only), `worker` (isolated Git worktree), and `verifier` (independent read-only review).
- **Parallel by default:** up to `maxConcurrent` runs at once (default `8`, max `32`), with write-lease guards that prevent overlapping edits.
- **Full bidirectional messaging:** steer live runs, continue completed runs from retained sessions, or let children message `main` and live siblings over an authenticated RPC bridge.
- **Interactive control, zero ceremony:** one command (`/subagents-setup`), one shortcut (`Alt+S`), zero-turn `@#id` prompt routing, and automatic fail-closed temp cleanup.

## Quick start

```bash
pi install @ferris1225/pi-subagents
```

1. Run `/subagents-setup` to pick a model and thinking level for **Researcher**, **Worker**, and **Verifier**, and to set how many runs may execute at once (**Dispatch slots**).
2. Ask Pi to delegate work—or open `Alt+S` to inspect runs, pick models, steer, continue, or stop them.

## Architecture

<p align="center">
  <img src="https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/architecture.png" alt="pi-subagents architecture: Main session orchestrating researcher, parallel Git worktree workers, and read-only verifier" width="100%" />
</p>

### Roles

| Role | Tools | Default model & thinking | Output |
| --- | --- | --- | --- |
| `researcher` | Strictly read-only (`read`, `grep`, `find`, `ls`, plus read-only indirect tools; no shell, no Git) | Follow main · `medium` | `Answer`, `Evidence` (`path:line`), `Gaps` |
| `worker` | Parent's active tools minus delegation tools, in a temporary Git worktree | Follow main · `medium` | `Status`, `Changes`, `Checks`, `Notes` |
| `verifier` | Strictly read-only, same boundary as `researcher` | Follow worker · **strongest** | `Verdict`, severity-ordered `Findings`, `Unchecked` |

Read-only roles re-filter their active tools inside the child process, so a steered brief can never talk them into a shell or edit tool.

### Tools exposed to main

| Tool | Purpose |
| --- | --- |
| `subagent({ agent, task })`<br/>`subagent({ tasks })` | Start one run or a batch of independent runs (up to `maxConcurrent`, default `8`). Optional `model` + `thinking` pin a single run or any `tasks` item; `isolation` (`"worktree"` \| `"shared"`) overrides defaults; `wait: true` blocks until the first run finishes in interactive mode (or all runs in print/JSON). |
| `subagent_message({ id, message, context?, wait?, model?, thinking? })` | **Steer** a running or queued/starting run (starting messages buffer automatically), or **continue** a completed run in the same role and workspace (`context: "auto"` \| `"session"` \| `"summary"`). Optional `model` + `thinking` override a follow-up run's model. |
| `subagent_status({ id? })` | List session runs or inspect one run's progress, failure, observed last-steering state, and retained result artifact. Results arrive automatically—no polling needed. |

Children also get a model-only, non-blocking `subagent_message({ to, message? })` over a nonce-authenticated RPC bridge (`"main"`, `"peers"`, or `"#<id>"`) for mid-run direction and sibling coordination.

`subagent` is declared as a model-only tool and called directly at top level. `subagent_status` and `subagent_message` are direct tools: `codemode` scripts can also call them, and they register inactive and load on demand when the session starts its first run, so a session that never delegates declares only `subagent` besides Pi's own tools.

A stable, prefix-cache-friendly prompt section teaches main the roles, when to stay in main, how to write briefs, and when to continue vs. start a new run. A top-level tool guideline prefers `subagent` for substantive legwork; the directive tells main to decide whether to delegate before reading code, calls `subagent` directly at top level (never inside `codemode`), notes that `subagent_status` and `subagent_message` also work from scripts, and asks main to read only cited lines when checking a child.

### Stronger delegation policy (optional)

If your model still does too much itself, paste this policy into your project's `AGENTS.md` (adapted from the measured delegation block in [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents)):

```markdown
## Delegation
- Decide whether to delegate before you read any code.
- Broad searches (where something is handled, every caller of a function): launch a `researcher`, parallel for independent questions.
- A change touching more than three files: launch a `worker` with the goal; don't read those files first.
- Independent parts: one `tasks` entry each.
- A quick lookup in one file or a one-line edit: do it yourself.
- Fresh-context review of finished edits: launch a `verifier`.
- Don't redo a subagent's work to check it; read only the lines its report cites.
- You keep the decisions and write the final answer.
```

## Interactive UI & controls

<p align="center">
  <img src="https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/preview.png" alt="Live widget, @#id autocomplete, and Alt+S interactive subagents panel" width="100%" />
</p>

- **Above-editor widget:** shows active and failed runs with role, disambiguated label, short model name, thinking level, state, elapsed clock, and live activity.
- **`Alt+S` panel:** centered overlay over the editor.
  - **Run list & spend ledger:** every session run with role/model token and cost totals, plus `✉` message counts (and any undelivered count). Model names show their final reference segment in full (or omit cleanly on narrow rows).
  - **`Enter` (details):** full model reference, usage, isolation & recovery paths, task brief, **observed message delivery log**, error details, colorized recovery-patch preview, and saved result output.
  - **`m` (or `Enter` in details):** searchable model picker (pre-focused on the role's current setting with its effective thinking level, plus `Follow main`, `Follow worker` for `verifier`, and in-scope models). Continues a completed run, steers a live run, or starts a new run when none is addressable.
  - **`x` twice:** stops the focused active run.
  - **Navigation:** `↑`/`↓` or `j`/`k`, `PgUp`/`PgDn`, `g`/`G`; `Esc`/`Backspace`/`q` back, `Esc`/`q` close.
- **Observed message delivery:** every post-brief message (via `subagent_message`, `@#id`, `Alt+S`, or a sibling) is logged (up to 4 KiB each, newest 50 kept) with its observed state: `delivered` (echoed by the child or accepted in the initial prompt), `queued` / `buffered`, `handled` (consumed by a child input hook before reaching the model), `unconfirmed`, `rejected`, or `dropped`.
- **Direct `@#id` prompt routing:** type `@#12 <message>` at the prompt to steer or continue run `#12` without spending a main-model turn (`@main <message>` bypasses routing). Typing `@` at line start stacks addressable `@#id` targets above `@file` suggestions. Messages with attached images always go to main.
- **Stopping:** `x` in `Alt+S` stops one run; `Esc` (streaming or idle) stops all active runs and clears the widget while keeping autocomplete, `!` bash input, and double-Esc `/tree` intact. `/tree` stops active runs and discards pending results; session shutdown stops active runs and discards unfinished worktrees. Runs idle for 30 minutes stop automatically, and children never self-approve interactive prompts.

## Configuration

`/subagents-setup` writes to `~/.pi/agent/pi-subagents.json` (which you can also edit directly):

```json
{
  "version": 3,
  "maxConcurrent": 8,
  "researcher": { "model": "openai/gpt-5.4", "thinking": "medium" },
  "worker":     { "thinking": "high" },
  "verifier":   {}
}
```

- **Defaults:** `researcher` and `worker` follow the main model at `medium` thinking; `verifier` follows `worker` at its **strongest** supported thinking level. Omitted roles use their defaults.
- **Model tiering:** for best results pin `researcher` and `worker` to a cheaper fast model and `verifier` to a stronger one (`/subagents-setup` or `Alt+S`); otherwise all roles follow main.
- **Fail-closed routing:** if a pinned model (or the worker model that `verifier` follows) becomes unavailable, that role pauses and surfaces `[unavailable]` instead of silently falling back to main; when the same model id is available on another signed-in provider, the error names that reference instead of switching silently. Roles following main—and explicit pins targeting the main model—stay usable even when `/scoped-models` hides main from the picker.
- **Dispatch slots (`maxConcurrent`):** integer `1..32` (default `8`; larger values clamp to `32`, invalid values fall back to `8`). Sets both concurrent execution slots and the maximum batch size for `subagent({ tasks })`. Change it in `/subagents-setup` → **Dispatch slots** or edit the file directly; the new value applies immediately (raising it also releases runs waiting for a slot).
- **Silent upgrades:** older config versions upgrade in place on first read while preserving valid settings. Invalid JSON, newer schema versions, or malformed role values fail closed until repaired via `/subagents-setup`.

## Git worktree isolation & fail-closed storage

- **Automatic Git worktrees:** workers snapshot your checkout—including uncommitted edits and untracked files—into a detached temporary worktree (falling back to shared checkout when no Git repo or committed `HEAD` exists, including runs started from `Alt+S`). On completion, untracked staging, diffing, and patch application run under a per-repo lock via atomic `git apply --check` + `git apply`, falling back to `--3way` only on conflict; failed merges retain the patch and worktree and surface at startup and in `Alt+S`.
- **Git config hardening:** parent Git calls neutralize `core.fsmonitor`, `core.hooksPath`, `diff.external`, and `merge.default=text` while skipping optional locks, preventing a child from planting repo-config hooks or drivers in the parent. (Defense in depth, not a sandbox; checkout filters like Git LFS remain honored.)
- **Config-only `~/.pi/agent/`:** all ephemeral state (`sessions/`, `results/`, `tmp/`, `worktrees/`, recovery manifest) lives under `<tmpdir>/ferris-pi-subagents-<scope>/`.
- **Automatic fail-closed cleanup:** runs at session start, after runs settle, and on prompts (at most once every 5 minutes), reclaiming settled sessions after 30 minutes (or earlier past 256 MB/project or 512 MB total), recovery records after 14 days, and idle project roots after 24 hours. Storage roots are verified via non-symlink + UID checks; an unreadable recovery manifest aborts all deletions in that pass.

## Events for companion extensions

Subscribe via `pi.events.on(...)`:

| Event | Payload |
| --- | --- |
| `pi-subagents:run_started` | `{ runId, agent, cwd, isolation, model, thinking }` |
| `pi-subagents:run_settled` | `{ runId, agent, status, model, thinking, isolation, integrationStatus, elapsedMs, usage }` |

## Development

```bash
npm ci
npm run check   # tsc --noEmit, knip unused-code gate, and full test suite
```

`npm ci` installs the pre-commit hook (`npm run check:staged`). Pushes to `main` run CI on Windows, macOS, and Linux, publish to npm, and create a GitHub Release from the matching section in [CHANGELOG.md](./CHANGELOG.md).

---

<p align="center">
  <a href="./CHANGELOG.md">Changelog</a> · <a href="./LICENSE">MIT License</a>
</p>
