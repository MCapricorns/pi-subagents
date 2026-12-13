# pi-subagents

![pi-subagents — a lead model orchestrating parallel worktree workers and a read-only verifier](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/hero.jpg)

Your best model thinks, cheaper models do the legwork: lead/worker orchestration for [Pi](https://github.com/earendil-works/pi) with background subagents, retained sessions, and automatic Git worktree isolation.

## How it works

Main-model context is the scarcest resource in an agent session. pi-subagents keeps your strongest model on planning, judgment, and review, and hands the legwork to separate Pi processes that run on cheaper models, each with its own context window. Results arrive as they finish.

| Role | Tools | Returns |
| --- | --- | --- |
| `researcher` | Strictly read-only (`read`, `grep`, `find`, `ls`, plus read-only indirect tools) | Cited answer, evidence, gaps |
| `worker` | Your active tools minus delegation tools, in a temporary Git worktree | Status, changes, checks, notes |
| `verifier` | Strictly read-only, like `researcher` | Verdict (approved / changes requested), findings with `path:line`, what stayed unchecked |

Read-only roles re-filter their tools inside the child process, so a steered brief cannot talk them into a shell.

The model starts and steers runs with three tools:

| Tool | What it does |
| --- | --- |
| `subagent({ agent, task })` / `subagent({ tasks })` | Launch one run or a batch of independent runs in parallel (at most `maxConcurrent`, default 8). Optional `model` + `thinking` pin a single run to a specific model; `wait: true` returns on first completion in interactive sessions. |
| `subagent_message({ id, message, context?, model?, thinking? })` | **Steer** a running or queued run, or **continue** a completed one in the same role and workspace. `context: "auto"` (default) reuses a copy of the retained session, `"session"` requires it, `"summary"` starts from a bounded summary. `model`/`thinking` override the follow-up run's model. |
| `subagent_status({ id? })` | List runs, or one run's progress, failure, and retained result. Don't poll: results arrive automatically. |

A stable prompt section names the roles, when to stay in main, how to write a brief, and the rule for choosing between continuing, steering, and starting a run. It does not vary with Pi's codemode setting.

![How pi-subagents orchestrates researcher, parallel worktree workers, and the verifier](https://raw.githubusercontent.com/MCapricorns/pi-subagents/main/assets/architecture.png)

## Install

```bash
pi install @ferris1225/pi-subagents
```

One Pi extension with zero runtime dependencies.

1. Run `/subagents-setup` to pick a model and thinking level for `Researcher`, `Worker`, and `Verifier`. It is the only command the extension adds.
2. Ask the agent to delegate. It calls `subagent` itself; watch runs in the widget above the editor and inspect them with `Alt+S`.

## Settings

`/subagents-setup` saves immediately to `~/.pi/agent/pi-subagents.json`, which can also be edited by hand:

```json
{
  "version": 3,
  "maxConcurrent": 8,
  "researcher": { "model": "openai/gpt-5.4", "thinking": "medium" },
  "worker":     { "thinking": "high" },
  "verifier":   { }
}
```

- **Defaults:** `Researcher` and `Worker` follow the main model at `medium` thinking. `Verifier` follows the worker model at its **strongest** supported thinking level and can also be switched to follow main or to a pinned model. An omitted role takes its default.
- **Fail-closed routing:** If a pinned model (or the worker that `verifier` follows) becomes unavailable, that role shows `[unavailable]` and pauses instead of silently falling back to the main model. Roles that follow main stay usable even when `/scoped-models` hides the main model from the picker. An explicit model picked in `Alt+S` or passed as `subagent({ model, thinking })` may use the main model for the same reason.
- **Dispatch slots:** `maxConcurrent` (a whole number, default `8`, at most `32`) is how many runs execute at once and the most tasks one `subagent({ tasks })` call accepts; a larger batch is rejected, and runs beyond the free slots queue for one to open. A larger number is clamped to `32` and any other value falls back to the default; the file is then rewritten with the number in effect.
- **Older files upgrade silently:** A settings file written by an older release is brought to the current version in place the first time it is read, keeping every role setting it still understands. Invalid JSON, a newer version, and malformed model or thinking values still pause dispatch until `/subagents-setup` repairs them.

## Widget, panel, and stopping

- **Widget:** The area above the editor lists active runs with their role, task, model name, thinking, state, and elapsed time.
- **`Alt+S` panel:** A centered panel over the editor.
  - **Run list:** every run in the session with its role, label, model name, thinking, state, and elapsed time; the header shows the session's role/model spend ledger. A row names a model by the last segment of its reference (`muse-ember-1.1`, not `magpie/zenmux-builder/meta/muse-ember-1.1`) and shows it in full or not at all, so a long reference never disappears from a running row.
  - **Enter** opens the details of a run: its full model reference, usage, isolation, directory, recovery paths, the task, the messages sent to it, the error, a colorized recovery-patch preview when a worktree merge was retained, and the result file.
  - **Messages:** every message sent to a run after its brief, whether by the main model through `subagent_message`, by you with `@#id`, from the panel, or by a sibling run, is listed with its time, source, text (up to 4 KiB; the newest 50 are kept), and with what was actually observed. `delivered` appears only once the child echoed the message into its own conversation, or accepted the first prompt that carries it: a steer buffered before the run started, or a follow-up. `queued` and `buffered` mean it is still waiting; `handled` means an input hook in the child consumed it, so it never reached the model; `unconfirmed` means no acknowledgement or a rewritten echo arrived, or the run was stopped before the child could confirm delivery; `rejected` and `dropped` come with the reason. The run row shows the count and how many are not delivered. A delivered message reached the context of the child; whether the model acted on it is a separate question.
  - **m** on a run (or **Enter** inside its details) opens the model list for that run: the model configured for its role first, then every in-scope model, with typing to filter. A completed run continues with the picked model, a live run gets steered, and with no run selected a new one starts.
  - **x** twice stops the focused run.
  - With no runs yet, **Enter** starts a new worker run directly.
  - Navigation: `↑`/`↓` or `j`/`k`, `PgUp`/`PgDn`, `g`/`G`; in a detail view `Esc`/`Backspace`/`q` go back, in a list `Esc`/`q` close.
- **`@#id` at the prompt:** A leading `@#12 <message>` steers or continues run 12 without spending a main-model turn; `@main <message>` bypasses routing. Typing `@` at line start stacks live run targets above the `@file` suggestions. Input with attached images always goes to main.
- **Stopping:** `x` in the panel stops one run; **Esc** (while streaming or idle) stops every unfinished run and clears the widget, preserving finished results and leaving autocomplete, `!` bash input, and the idle double-Esc `/tree` intact. `/tree` stops active runs and drops their pending results; quitting the session stops active runs and **discards** their worktrees without applying partial edits. A stop notifies the main model so it does not silently restart the run. A run with no activity for 30 minutes is stopped automatically, and subagents never self-approve confirmation dialogs.

## Isolation and Git hardening

- **Worktree lifecycle:** Workers run in a detached temporary Git worktree by default (`isolation: "worktree" | "shared"` overrides per call; follow-ups keep the source run's isolation mode and automatic fallback). The worktree snapshots the checkout, including uncommitted edits. Patches apply one repo at a time using atomic `git apply --check` + `git apply`, falling back to `--3way` only on conflict; a failed merge retains the patch and worktree and surfaces at startup and in `Alt+S`.
- **Git config hardening:** Every parent worktree Git command neutralizes `core.fsmonitor`, `core.hooksPath` (pointed at a regular file), `diff.external`, and `merge.default=text` while skipping optional locks, preventing a child from planting repo-config hooks or drivers that execute in the parent. This is defense in depth, not a sandbox: worktree filters such as LFS are still honored so that checkouts stay correct.

## Storage

- `~/.pi/agent/` stays **config-only** (`pi-subagents.json`).
- All runtime artifacts (`sessions/`, `results/`, `tmp/`, `worktrees/`, manifests) live under `<tmpdir>/ferris-pi-subagents-<scope>/`, grouped per project.
- Cleanup is automatic: it runs at session start and again after each run settles and with each prompt you send (at most once every 5 minutes), reclaiming the sessions of settled runs once they are 30 minutes old (earlier once a 256 MB per-project or 512 MB total budget is exceeded), recovery records after 14 days, and project roots idle for a day. Live runs and retained recovery files stay untouched.
- It is **fail-closed**: storage roots are verified through non-symlink + UID trust checks, and an unreadable record in `pi-subagents-recovery.json` aborts every deletion in that round and is reported at startup rather than risking a retained worktree patch.

## Events for other extensions

Other Pi extensions can subscribe to run lifecycle events via `pi.events.on(...)`:

| Event | Payload |
| --- | --- |
| `pi-subagents:run_started` | `{ runId, agent, cwd, isolation, model, thinking }` |
| `pi-subagents:run_settled` | `{ runId, agent, status, model, thinking, isolation, integrationStatus, elapsedMs, usage }` |

## Development

```bash
npm ci
npm run check   # tsc --noEmit, knip unused-code gate, and full test suite
```

`npm ci` installs the pre-commit hook (`npm run check:staged`). Pushes to `main` run CI on Windows, macOS, and Linux, then publish to npm and create a GitHub Release whose notes are the version's section in [CHANGELOG.md](./CHANGELOG.md).

[Changelog](./CHANGELOG.md) · [MIT license](./LICENSE)
