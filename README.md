# pi-subagents

![pi-subagents — a lead model orchestrating parallel worktree workers and a read-only verifier](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/hero.jpg)

Your best model thinks, cheaper models do the legwork: lead/worker orchestration for [Pi](https://github.com/earendil-works/pi) with background subagents, retained sessions, and automatic Git worktree isolation.

## Why

Main-model context is the scarcest resource in an agent session. pi-subagents keeps your strongest model on planning, judgment, and review, and hands the legwork to separate Pi processes running on cheaper models, each with its own context window. Results arrive as they finish; main reads them and moves on.

- **Three leaf roles, one tool.** `researcher` (read-only lookups), `worker` (bounded edits, tests, docs), and `verifier` (read-only review of finished work) — all started through `subagent`.
- **Auto Git worktree isolation.** Workers default to a detached temporary worktree snapshotting your checkout, including uncommitted edits; changes apply back atomically when the run finishes, with a 3-way fallback on conflict and a retained patch on failure.
- **Continue, steer, or start — the model chooses.** `subagent_message` continues a completed run with its retained session (fix-ups, re-checks, follow-ups in the same workspace) or steers a live run when requirements change. A new run is only for a different deliverable, role, or workspace.
- **Live controls.** A widget above the editor shows running jobs; `Alt+S` opens a panel where you pick a model and then continue, steer, or start a run; `@#12 <msg>` at the prompt steers or continues run 12 with zero main-model turn; `Esc` cancels unfinished runs.
- **Zero runtime dependencies.** One Pi extension; all runtime artifacts live under the OS temp dir.

![How pi-subagents orchestrates researcher, parallel worktree workers, and the verifier](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/architecture.png)

## Install

```bash
pi install @ferris1225/pi-subagents
```

1. Run `/subagents-setup` to pick a model and thinking level for `Researcher`, `Worker`, and `Verifier`.
2. Ask the agent to delegate. It will call `subagent` itself; you can watch runs in the widget and inspect them with `Alt+S`.

## Roles and models

Opens a 3-role menu (`Researcher`, `Worker`, `Verifier`). Changes save immediately to `~/.pi/agent/pi-subagents.json`:

```json
{
  "version": 3,
  "maxConcurrent": 8,
  "researcher": { "model": "openai/gpt-5.4", "thinking": "medium" },
  "worker":     { "thinking": "high" },
  "verifier":   { }
}
```

- **Defaults:** `Researcher` and `Worker` default to **Follow main** (`medium` thinking). `Verifier` defaults to **Follow worker** at that model's **strongest** supported thinking level, and can also be switched to **Follow main** or a pinned model. Omitting `"verifier"` means `Follow worker · strongest`.
- **Fail-closed routing:** If a pinned model (or a worker that `verifier` follows) becomes unavailable, that role shows `[unavailable]` and pauses instead of silently falling back to the main model. Default `Follow main` roles remain usable even when `/scoped-models` hides the main model from the picker.
- **Dispatch slots:** `maxConcurrent` (a whole number, default `8`, at most `32`) is how many runs execute at once and the most tasks one `subagent({ tasks })` call accepts (a larger batch is rejected); runs beyond the free slots queue for one to open. A larger number is clamped to `32` and any other value falls back to the default, and the file is rewritten with the number in effect.
- **Older files upgrade silently:** a settings file written by an older release is brought to the current version in place the first time it is read, keeping every role setting it still understands. Invalid JSON, a newer version, and malformed model or thinking values still pause dispatch until `/subagents-setup` repairs them.
- An explicit model picked in `Alt+S` (or passed as `subagent({ model, thinking })`) may use the main model even when `/scoped-models` excludes it from the picker.

| Role | Tools | Returns |
| --- | --- | --- |
| `researcher` | Strictly read-only (`read`, `grep`, `find`, `ls`, plus read-only indirect tools) | Cited answer, evidence, gaps |
| `worker` | Your active tools minus delegation tools, in a temporary Git worktree | Status, changes, checks, notes |
| `verifier` | Strictly read-only, like `researcher` | Verdict (approved / changes requested), findings with `path:line`, what stayed unchecked |

Read-only roles re-filter their tools inside the child process, so a steered brief cannot talk them into a shell.

## Tools the model sees

| Tool | What it does |
| --- | --- |
| `subagent({ agent, task })` / `subagent({ tasks })` | Launch one run or a batch of independent runs in parallel (at most `maxConcurrent`, default 8). Optional `model` + `thinking` pin a single run to a specific model; `wait: true` returns on first completion in interactive sessions. |
| `subagent_message({ id, message, context?, model?, thinking? })` | **Steer** a running or queued run, or **continue** a completed one in the same role and workspace. `context: "auto"` (default) reuses a copy of the retained session, `"session"` requires it, `"summary"` starts from a bounded summary. `model`/`thinking` override the follow-up run's model. |
| `subagent_status({ id? })` | List runs, or one run's progress, failure, and retained result. Don't poll — results arrive automatically. |

The stable prompt section names the three roles, when to stay in main, how to write a brief, and the rule above for choosing between continuing, steering, and starting. It does not vary with Pi's codemode setting: Pi's own prompt already explains where workspace tools run.

## Alt+S panel

Press **Alt+S** for a centered panel over the editor:

- **Run list:** every run in the session with its role, label, model name, thinking, state, and elapsed time; the header shows the session's role/model spend ledger. A row names a model by the last segment of its reference (`muse-ember-1.1`, not `magpie/zenmux-builder/meta/muse-ember-1.1`) and shows it in full or not at all, so a long reference no longer disappears from running rows; the detail view keeps the full reference.
- **Enter** opens a run's details: model, usage, isolation, directory, recovery paths, the task, the error, a colorized recovery-patch preview when a worktree merge was retained, and the result file.
- **m** on a run (or **Enter** inside its details) opens the **model list** for that run: its role's configured model first, then every in-scope model, with typing to filter. Pick one and the panel does the right thing — a completed run continues with that model, a live run gets steered, and with no run selected a new one starts.
- **x** twice stops the focused run (a stop notifies the main model so it won't silently restart it).
- With no runs yet, **Enter** starts a new worker run directly.
- Navigation: `↑`/`↓` or `j`/`k`, `PgUp`/`PgDn`, `g`/`G`; in a detail view `Esc`/`Backspace`/`q` go back, in a list `Esc`/`q` close.

## Direct `@#id` routing

Type a leading `@#12 <message>` at the Pi prompt to steer or continue run 12 without spending a main-model turn; `@main <message>` bypasses routing. Typing `@` at line start stacks live run targets above Pi's `@file` suggestions. Input with attached images always goes to main.

## Isolation, stopping & Git hardening

- **Worktree lifecycle:** Workers run in a detached temporary Git worktree by default (`isolation: "worktree" | "shared"` overrides per call; follow-ups preserve the source run's isolation mode and automatic fallback). Patches apply one repo at a time using atomic `git apply --check` + `git apply`, falling back to `--3way` only on conflict; failed merges retain the patch and worktree and surface them at startup and in `Alt+S`.
- **Git config hardening:** Every parent worktree Git command neutralizes `core.fsmonitor`, `core.hooksPath` (pointed at a regular file), `diff.external`, and `merge.default=text` while skipping optional locks, preventing a child from planting repo-config hooks or drivers that execute in the parent. *(Defense in depth, not a sandbox: Git worktree filters such as LFS remain honored for checkout correctness.)*
- **Stopping & shutdown:**
  - **Escape** (streaming or idle) stops unfinished runs, clears the widget, and preserves finished results (leaving autocomplete, `!` bash input, and idle double-Esc `/tree` intact).
  - `/subagents-stop [id|all]` stops runs from the command bar.
  - `/tree` stops active runs and drops their pending results; quitting the session stops active runs and **discards** active worktrees without applying partial edits.
  - Idle runs with no activity for 30 minutes are stopped automatically; subagents never self-approve confirmation dialogs.

## Storage & cleanup

- `~/.pi/agent/` stays **config-only** (`pi-subagents.json`).
- All runtime artifacts (`sessions/`, `results/`, `tmp/`, `worktrees/`, manifests) live under `<tmpdir>/ferris-pi-subagents-<scope>/`, grouped per project.
- Cleanup is **fail-closed**: storage roots are verified via non-symlink + UID trust checks, and an unreadable record in `pi-subagents-recovery.json` aborts deletions with an actionable error naming the manifest rather than risking retained worktree patches.
- `/subagents-cleanup dry-run` inspects disk usage; `/subagents-cleanup` reclaims settled artifacts while keeping live runs and retained recovery files intact.

## Cross-extension event bus (`pi.events`)

Other Pi extensions can subscribe to run lifecycle events via `pi.events.on(...)`:

| Event | Payload |
| --- | --- |
| `pi-subagents:run_started` | `{ runId, agent, cwd, isolation, model, thinking }` |
| `pi-subagents:run_settled` | `{ runId, agent, status, model, thinking, isolation, integrationStatus, elapsedMs, usage }` |

## Commands & shortcuts

| Command / Key | What it does |
| --- | --- |
| `Alt+S` | Open the subagents panel: pick a model, then continue, steer, or start a run |
| `/subagents-setup` | Configure Researcher, Worker, and Verifier models & thinking |
| `/subagents-doctor` | Check config, model scope, Git worktrees, storage, recovery, and spend |
| `/subagents-stop [id\|all]` | Stop active subagent runs |
| `/subagents-cleanup [dry-run]` | Report or reclaim settled temp storage |
| `Esc` *(streaming or idle)* | Cancel unfinished runs and clear the widget |

## Development

```bash
npm ci
npm run check   # tsc --noEmit, knip unused-code gate, and full test suite
```

`npm ci` installs the pre-commit hook (`npm run check:staged`). Pushes to `main` run CI on Windows, macOS, and Linux, then publish to npm and create a GitHub Release whose notes are the version's section in [CHANGELOG.md](./CHANGELOG.md).

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
