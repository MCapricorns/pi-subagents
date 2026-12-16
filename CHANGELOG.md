# Changelog

## 7.0.39

- **Delegation guidance is visible again in a `codemode`-only setup:** the `subagent` tool regains a `promptGuidelines` entry so Pi renders the preference for multi-file exploration, bounded implementation, tests/docs, check fixes, and read-only review in the top-of-prompt `<rules>` section; `<subagents>` now tells main to decide whether to delegate before reading code, states `subagent` is called directly at top level, never inside `codemode` scripts, notes that `subagent_status` and `subagent_message` also work from scripts, and asks main to read only cited lines when checking a child.
- **Per-task model and thinking overrides:** each `subagent({ tasks })` item accepts `model` and `thinking`, matching single-run pins, including merged overlapping workers and schema validation.
- **On-demand lookup tools:** `subagent_status` and `subagent_message` now register inactive with direct exposure; the first run activates them (`runtime.activateRunTools`), so sessions that never delegate declare only `subagent`, and `codemode` scripts can call them once loaded.
- **Provider-aware unavailable-model hints:** when a pinned model is unavailable, the error names an available model with the same id on another provider instead of switching silently, or reports `/scoped-models` exclusions as before.
- **Docs and SDK:** README gains an optional `AGENTS.md` delegation-policy block and a model-tiering tip; Pi SDK dependencies move to 1.10 (`@earendil-works/pi-*` dev `1.10.0`, peer `>=1.10.0`).

## 7.0.38

- **`maxConcurrent` is now configurable from `/subagents-setup`:** the menu gains a **Dispatch slots** row (after the three roles) that shows the current value and opens a picker for `1..32` (the saved value marked `✓`, the default `8` marked `(default)`), plus **Reset to default (8)**. Previously the slot limit could only be changed by editing `pi-subagents.json` by hand. The new value applies immediately: raising it also releases runs waiting for a slot, lowering it affects runs that have not acquired a slot yet.

## 7.0.37

- **Worktree, retention, and lease-guard fixes:**
  - **Serialize concurrent worktree staging & diffing under the repo lock:** `git add -N` and `git diff` during worktree finalization now run inside `withRepoLock`, eliminating a Windows `.git/objects` loose-object race (`Permission denied` creating the empty blob) when multiple worktrees finish concurrently.
  - **Reclaim settled follow-up session directories on schedule and under disk budgets:** forked `pi-subagent-session-*` directories are no longer pinned in `protectedPathsOf` after settlement, so they expire after 30 minutes or under the 256 MB/project and 512 MB/total caps while active runs remain protected.
  - **Preserve inherited write leases on `subagent_message` follow-ups:** continuing a completed `worker` now reserves its `Owned paths:` in the same turn and carries `scopeTask` onto the follow-up thread so short follow-up briefs keep the worker's files leased against overlapping edits.
- **`Alt+S` panel & `/subagents-setup` fixes:**
  - **Accurate `Follow main` / `Follow worker` routing and thinking preview:** only the saved `(current)` row maps to `"default"` (displaying its effective thinking level); non-saved `Follow main` and `Follow worker` rows now pin to the live main or worker model instead of silently falling back to the saved setting, and `verifier` configured to `Follow main` (`"main"`) stays marked `(current)` in both `/subagents-setup` and `Alt+S`.
  - **Search box `j`/`k` typing & multi-chunk bracketed paste:** disabled vim `j`/`k` navigation inside the `Alt+S` model search input so model names containing `j` or `k` (`kimi`, `deepseek`, `haiku`, `grok`) filter normally; unified multi-chunk bracketed-paste tracking across the `Alt+S` composer, `Alt+S` picker, and `/subagents-setup` picker (including split end markers).
  - **Non-Git `Alt+S` launches & mid-picker state races:** new workers started from `Alt+S` now enable `automaticIsolation` (falling back to `shared` outside committed Git repos), and runs that fail or settle while the model picker is open start a clean new run in that role instead of messaging the dead `runId`.
- **Subagent prompts, dispatch schemas, and code cleanup:**
  - **Sharpened delegation & child-bridge prompts:** `<subagents>` stays single-sourced (removing duplicate `subagent` `promptGuidelines`), instructs main to pass exact file/result/patch paths to read-only roles (since `researcher` and `verifier` have no Git or `subagent_status`), clarifies non-blocking child `subagent_message` usage without routine progress-ping wakes, preserves multi-line briefs while remapping stale worktree `referencedFiles` in summary follow-ups, surfaces observed `delivered`/`dropped` state on `subagent_status` `last steering`, and rejects whitespace-only `model` pins.
  - **Codebase deduplication & dead-code removal:** unified `buildRoleModelPickerItems`, `isSteerableThread`, and `createPasteTracker`; simplified `summarizeRoleSpend` and `monitor.touch()`; removed unused `explicitLabel`, `pruneMonitor`, dead thinking-override branches, and 14 needlessly exported internal types.

## 7.0.36

- **Bug fixes from code audit:**
  - **`@#id` mention autocomplete now emits `@#id`:** selecting a suggestion from leading `@` autocomplete now inserts `@#<id>` (matching `parseDirectMention`) instead of `@<id>`, still filters on both `@6` and `@#6`, and offers `@main` when typing `@m` while addressable runs exist.
  - **`subagent_message` tool schema exposes `model` and `thinking`:** the tool parameters now match `sendSubagentMessage` and the README so follow-up runs can pin a model and thinking level directly; whitespace-only `model` values no longer forward `thinking` without a model.
  - **Bracketed paste in `Alt+S` model search:** multi-chunk pastes (3+ chunks) stay in paste mode until the closing escape sequence arrives.
- **Leaner tool schemas, prompts, and codebase:**
  - Tightened `subagent` and `subagent_message` tool and parameter descriptions, removed the duplicate "prefer `subagent_message`" line already stated in `<subagents>`, fixed `isolation` wording to cover both read-only roles (`researcher` and `verifier`), and trimmed redundant signatures from the child communication prompt.
  - Removed remaining Swarm-era dead code (`withFileLock`, `thread.messagingEnabled`, `slotted` queue flag, `PanelDetail` union, unused `styled`/`asMeta` branches and `buildList` wrapper in `panel.ts`, duplicate `RunResult` alias, stale `skills` entries in `package.json`), internalized Git-only constants, extracted `createChildBridgeHandler`, and deduplicated role defaults, output rules, and `index.ts` dispatch/renderer wiring.
- **Redesigned README, hero banner, architecture diagram, and UI preview:** replaced stale Swarm-era visuals (`assets/hero.jpg`, `assets/architecture.png`, `assets/preview.png`) and refreshed `README.md` around the current three-role architecture, tools, `@#id` routing, observed message delivery log, and v3 settings.

## 7.0.35

- **The panel shows what a run was really told.** Every message sent to a run after its brief (through `subagent_message`, `@#id` at the prompt, the `Alt+S` panel, or a sibling run) is logged with its time, source, and text (up to 4 KiB), and reported with what was observed rather than what was attempted: `delivered` only once the child echoed the message into its own conversation or accepted the first prompt that carries it (a steer buffered before the run started, or a follow-up), `queued` or `buffered` while it is still waiting, `handled` when an input hook in the child consumed it so that it never reached the model, `unconfirmed` when no acknowledgement or a rewritten echo arrived or the run was stopped before the child could confirm delivery, and `rejected` or `dropped` with the reason. `Alt+S` lists them under the task and counts them on the run row. A delivered message entered the context of the child; whether the model acted on it is not something the extension can see.
- **One command is left: `/subagents-setup`.** `/subagents-doctor`, `/subagents-cleanup`, and `/subagents-stop` are gone together with the code only they used. Stop a run with `x` in the panel or with `Esc`. Storage is reclaimed automatically at session start, after each run settles, and with each prompt you send (at most once every 5 minutes) under the same fail-closed rules, which are now tested through the automatic cleanup paths.
- **README rewritten** in the order the extension is used: how it works, install, settings, widget and panel, isolation, storage, events.

## 7.0.34

- **Run rows show the model's name.** The `Alt+S` run list and the widget above the editor name a model by the last segment of its reference (`muse-ember-1.1` for `magpie/zenmux-builder/meta/muse-ember-1.1`). A row shows the model in full or not at all, so a long reference used to vanish from running rows once the elapsed time made the right column too wide, while the same run still showed it while queued. The detail view and receipts keep the full reference.

## 7.0.33

- **Eight dispatch slots, configurable.** `maxConcurrent` in `pi-subagents.json` (default `8`, at most `32`) replaces the fixed limit of five. It sets how many runs execute at once, how many tasks one `subagent({ tasks })` call accepts (a larger batch is rejected), and the slot counts in receipts, the prompt's lease header, and `/subagents-doctor`; runs beyond the free slots keep queueing for one to open. A larger value is clamped and an unusable one falls back to the default, and the file then stores the number in effect. The settings schema version is now 3.
- **Older settings files upgrade silently.** Reading a file written by an older release (schema version 2 or earlier, or no version at all) brings it to the current version in place, keeping every role setting it still reads, instead of pausing dispatch with an unsupported-version error. Setup no longer announces the upgrade, and an omitted role section takes that role's default at any version. Invalid JSON, a newer version, and malformed model or thinking values still fail closed until `/subagents-setup` repairs them.

## 7.0.32

- **Swarm mode removed.** The board, channels, `swarm*` tools, `/swarm` command, skill, auto-escalation at 3+ live runs, standing verifier, and sign-off gate are gone. Every run is a plain slotted run; `unslotted` dispatch, `beforeCancel` hooks, and Swarm-only storage protection went with them.
- **`verifier` is a first-class leaf role.** Dispatch it with `subagent({ agent: "verifier", task })` for an independent read-only review of finished work; it returns `Verdict: approved | changes requested`, `Findings:` with `path:line`, and `Unchecked:`. It is read-only like `researcher`, defaults to Worker's model at its strongest thinking level, and follows main or a pinned model when configured. The `verifier` config section now holds `model`/`thinking` like every other role (omitting `thinking` means "strongest"; the legacy `"main"` follow-main spelling still loads).
- **Simplified, deduplicated system prompt.** The stable `<subagents>` section names the three roles, when to stay in main, how to brief, and one rule for picking the next step: continue a finished run with `subagent_message` when it holds the context, start a new run only for a different deliverable, role, or workspace. The "children cannot see your text replies" reminder appears once instead of three times, receipts no longer urge the model to keep working, and the lease header is back to one line. Read-only roles state up front that they have no shell and no Git.
- **Alt+S panel rebuilt around a model list.** The run list keeps details (usage, isolation, recovery paths, colorized patch preview, result file) and the spend ledger. Press `m` on a run (or Enter in its details) to open the model list for that run — its role's model first, then every in-scope model, type to filter — and the panel continues a completed run, steers a live one, or starts a new run with the picked model. With no runs, Enter starts a worker directly. `x` twice stops a run.
- **`subagent` and `subagent_message` accept `model` + `thinking`** to pin a run (or a follow-up run) to a specific model; an explicit pick may use the main model even when `/scoped-models` hides it.
- **`git_read` removed.** Read-only roles no longer get a shell-free Git tool; the researcher prompt tells them to report Git-dependent claims under `Gaps` instead of guessing, and main (which has a shell) or a worker can run them.
- **Codemode prompt adaptation removed.** `<subagents>` no longer varies with Pi's codemode setting (Pi's own prompt already explains where workspace tools run), and the guard that blocked `tools.subagent(...)` inside scripts is gone. Child-side tool activation for read-only roles and indirect tools is unchanged runtime behaviour.
- **Startup is quieter.** A worker outage pauses a verifier that follows it; the notice now says so once on the worker row instead of reporting the same missing model twice.
- **Esc always clears the widget.** A user cancel now prunes finished rows even with nothing left to stop.
- **Release notes come from this file.** CI extracts the version's section from `CHANGELOG.md` (`scripts/release-notes.mjs`), fails the publish when it is missing or empty, and uses it as the GitHub Release body instead of a generated link.
- **Smaller codebase.** Production code drops from about 6,150 to 4,300 lines: `src/swarm/*`, `skills/swarm`, `src/core/git-read.ts`, and seven Swarm/codemode/git-read test files are deleted, and the remaining tests cover the new panel flow and role routing.

## 7.0.31

- **Uncapped Swarm members:** Swarm members (and `swarm_spawn` helpers) start immediately outside the five plain-run dispatch slots (`unslotted` queue entries that never hold a slot or count toward free slots), and `swarm({ action: "add", tasks })` accepts any number of shards.
- **Write-lease fixes (falsely serialized shared workers):**
  - Parse `**Owned paths（严格限定，禁止触碰 …）：**`-style headers: longer headers, trailing ASCII or full-width parenthetical qualifiers (whose own colons no longer end the header), `禁止触碰` / `严禁修改` / `勿碰` / `不要触碰` negative clauses, and `现状` / `current state` context lines that never yield write targets.
  - Treat trailing directory globs (`src/session/**`, `src/ui/*`) as directory targets instead of dropping them; other globs (`tray*`, `src/*.ts`) stay ignored.
  - Stop slicing `~/…` home paths into cwd- or drive-relative targets (the source of `waiting for #20 (d:\.pi\agent\models.json)`).
  - Keep the write lease of a stopping or settling worker (even once retired) until its stop or worktree apply finishes, for both new dispatches and main's edit guard.
- **Swarm correctness:**
  - Verifier verdicts: "no changes requested" / "no fix required" no longer read as a critique, and an explicit approval that mentions a worker (`@coordinator [done] Verified @worker-1's fix`) stays `verified` without waking the worker.
  - A failed shared or read-only member's posts route normally; only a failed worktree member's posts stay held (its edits never landed).
  - A coordinator-chosen verifier under any name replaces every idle standing verifier (restored if the add fails).
  - Board reconciliation bails out if the Swarm ends or restarts mid-pass; wake inbox reads share one exclude/prune helper.
  - Ending a Swarm retires its settled member threads, so their deleted sessions never resurface as addressable plain runs (`@#id`, `@` autocomplete, `Alt+S` `m`).
  - `Alt+S` shows a launched member as `○ queued` while its run is starting or waiting on a write owner, matching the widget.
  - `swarm start` on an active Swarm with plan parameters reports "updated its plan"; `/swarm <goal>` on an active Swarm sends a short goal-update follow-up instead of the full staffing prompt.
  - `swarm_spawn` and the worker prompt explain that helpers requested from a Git worktree start after the requester's turn.
  - Tool schemas and the Swarm skill state that auto Git worktrees snapshot the checkout including uncommitted edits and untracked files, so `shared` is rarely needed.
- **Stop & end reporting:** Esc cancel and `/swarm end` report retained or still-finalizing worktree integration to the user and main; `Alt+S` stop and `/subagents-stop` share one message with the retained-patch note.
- **UI:**
  - Install the active-runs widget and idle-Esc hook at session start before awaiting config checks, announcements, and the startup cleanup sweep.
  - `Alt+S` `m` opens a `Steer` composer for queued runs; `@mention` input with attached images goes to main with a notice instead of dropping the images.
  - Recovery Patch previews count hidden lines against the whole patch (not the 64 KiB preview) and show the truncation note as a note rather than a diff line.
  - A dispatch toast says "crashed" when a run had started and "could not start" otherwise.
  - README key help now matches the panel (detail views: `q`/`Backspace`/`Esc` go back; lists: `q`/`Esc` close) and notes that plain runs are stopped with `/subagents-stop` while a Swarm is active.
- **Storage, Git & scripts hardening:**
  - Accept recovery records whose paths use another spelling of the temp root (e.g. Windows 8.3 short vs long names) instead of dropping them; an untrusted storage root now aborts the manifest mutation rather than discarding records.
  - `createOwnedTempDir` fails closed: if the owner marker cannot be written, the directory is removed and the error rethrown.
  - Storage cleanup also protects an active run's worktree temp directory.
  - Warn when a retained worktree's recovery record cannot be persisted, naming the retained paths.
  - `git_read` disables `log.showSignature` and points `gpg.program`, `gpg.ssh.program`, and `gpg.x509.program` at an impossible child path beneath a regular file (`ENOTDIR` everywhere).
  - `scripts/check-staged.mjs` removes its `pi-subagents-staged-*` snapshot on Ctrl-C / SIGTERM.
  - The child messaging bridge waits 15 s so the parent's 10 s sibling-steer error reaches the child.
  - Remove dead code: the `tmp/pi-subagents-*` orphan sweep, a no-op worktree lock release, the optional `getProjectRoot` cwd and its `default` branch, a redundant stop-path condition, and an unreachable Swarm-run guard in the panel stop action.

## 7.0.30

- **Full bidirectional communication (Main ↔ Child and Sibling ↔ Sibling):**
  - Add a minimal child-only extension (`src/agents/child-messaging.ts`) wired over a per-launch nonce-authenticated RPC bridge (`PI_SUBAGENT_BRIDGE_TOKEN`) for plain subagents: children can call `subagent_message({ to: "main", message })` to message and wake main mid-run (compaction-safe and suppression-guarded during cancellation/branch switching), `subagent_message({ to: "peers" })` to list live sibling runs, and `subagent_message({ to: "#<id>", message })` to steer a live sibling directly (with an isolated-worktree notice when applicable). Untrusted child interactive dialogs remain cancelled.
  - Allow active Swarm `worktree` members' non-`[done]` `@coordinator` posts (questions, clarifications, progress) to wake main immediately for live two-way guidance while keeping `[done]` handoffs and peer/verifier wakeups deferred until clean worktree integration; restrict the "tagged `@coordinator` without `@verifier`" reminder to `[done]` posts.
  - Broaden mid-run steering guidance in `<subagents>`, `<subagent_leases>`, `<swarm>`, and `subagent_message` / `swarm_post` `promptGuidelines` to cover both user requirement changes and main's own feedback or course corrections.

## 7.0.29

- **Reliable mid-run subagent & Swarm instruction steering:**
  - Calibrate `<subagents>`, `<subagent_leases>`, `<swarm>`, and `subagent_message` / `swarm_post` tool `promptGuidelines` to state explicitly that children cannot see main's text replies — mid-run user instruction changes must be relayed via `subagent_message` or `swarm_post` in that turn instead of only replying in text.
  - Buffer steering messages sent via `subagent_message` (or `@#id`) while a plain run is `queued` or `starting`: pre-launch steers are folded into the initial prompt and startup-window steers flush via RPC `steer` on `agent_start` / `turn_start` instead of rejecting early.
  - Steer active `working` Swarm members live when `swarm_post` (or direct `@member` routing) targets them, reporting `steered @name`, updating auto-post tracking, and restoring steered posts back to `pendingInbox` if the steered turn fails or stops before completing (with automatic fallback to `queued` next-turn wake when steering is unavailable).
  - Align `parseDirectMention` and `buildMentionSuggestions` so only addressable plain runs (`queued`, `running`, `completed` without an active lifecycle operation) are suggested and intercepted; `@#<failed|stopped>` passes through to main instead of swallowing the user's message.
- **Dead & duplicate code cleanup and UTF-8 safety:**
  - Remove unreachable `endedGeneration` guard and duplicate compaction tracking in `src/swarm/controller.ts` (reading `runtime.isCompacting` directly), and remove redundant idle/`!` checks in `index.ts` `onIdleInterrupt`.
  - Consolidate shared helpers across layers: `writeFileAtomically` (reused by `fs.ts`, `git.ts`, `runner.ts`), `truncateUtf8Bytes` (reused by `git-read.ts`, `board.ts`, `panel.ts` — fixing multi-byte UTF-8 boundary slicing in `git_read`), `toolReply` + `THINKING_LEVELS` + `describeRoleModels` in `src/core/config.ts`, `recoveryPaths` returned by `stopThreads`, `LEADING_TOKEN_RE` shared between `mentions.ts` and `index.ts`, and `runStartupCleanup` unified onto `collectClaimed` + `overlapsAnyPath` while staying fail-closed.

## 7.0.28

- **Interactive `Alt+S` control panel & signature diagnostics:**
  - Add inline composer (`m`) to steer/continue plain runs or post directly to the Swarm board (with `@member ` prefill and cursor positioned at the end of the prefill) and double-press `x` confirmation to stop plain runs (notifying main with `subagent-cancelled`) or retire Swarm members.
  - Add an inline colorized **`Recovery Patch`** unified diff preview (capped at 120 lines) in Run Detail and Member Detail whenever a worktree integration retains a patch, plus `Usage` telemetry rows.
  - Add a **Role/Model Spend Ledger** (`summarizeRoleSpend`) surfaced in the `Alt+S` Normal list, Swarm Overview, `swarm({ action: "end" })` summary, and `/subagents-doctor`.
- **True Verifier Sign-off Gate & live verification badges:**
  - Track Swarm verification state (`unverified`, `verifying`, `changes_requested`, `verified`) in snapshots, `swarm({ action: "status" })`, and `Alt+S` headers: verifier critique tagging an author/worker records `changes_requested` and keeps `swarm({ action: "end" })` gated until a follow-up sign-off lands after the latest worker edits.
- **Direct `@mention` prompt routing & `@` autocomplete:**
  - Route leading `@member <msg>`, `@shard-prefix <msg>`, `@all <msg>`, `@#channel <msg>`, and `@#id <msg>` directly from the Pi prompt with zero main-model turn, plus `@main <msg>` passthrough stripping; stack live mention suggestions above Pi's `@file` autocomplete while keeping `/skill:swarm` hidden.
- **`/subagents-doctor` & cross-extension `pi.events` bus:**
  - Add `/subagents-doctor` for instant read-only diagnostics of v2 config, role/verifier model scope, Git worktree readiness, storage trust & disk usage, recovery manifest health, codemode state, slot capacity, and session spend.
  - Emit `pi-subagents:run_started`, `pi-subagents:run_settled`, `pi-subagents:swarm_started`, and `pi-subagents:swarm_ended` on `pi.events`.
- **Pi Package Gallery image & refreshed README:**
  - Add `pi.image` in `package.json` plus generated showcase (`assets/preview.png`) and architecture (`assets/architecture.png`) visuals, and rewrite `README.md` to match the full feature set and hardening guarantees.
- **Security, Git hardening, and fail-closed audit fixes:**
  - Harden shared Git commands (`GIT_HARDENED_CONFIG`) across worktree isolation and `git_read`: neutralize `core.fsmonitor`, `core.hooksPath` (pointed through a regular file rather than empty), `diff.external`, and `merge.default=text`, skip optional locks, inject `-n` on `git_read remote show` (blocking remote network/SSH queries), enforce `--no-ext-diff --no-textconv` on `reflog`/`stash`/`blame`/`annotate`, and block `--filters`. (Defense in depth, not a sandbox — worktree checkout filters such as Git LFS remain honored.)
  - Make worktree integration apply cleanly first via atomic `git apply --check` + `git apply`, falling back to `--3way` only when clean apply fails (with an explicit conflict-marker warning if `--3way` fails).
  - Discard active worktrees cleanly on `session_shutdown` (`runtime.shutdown()` and `swarm.end(..., { discardActive: true })`) instead of applying partial edits or leaving orphan worktrees; shutdown cleanup always runs even if Swarm teardown or widget disposal throws.
  - Keep recovery protection strictly fail-closed: reject non-object/array/corrupt recovery manifests (`runId`/`createdAt`) instead of dropping records, read/prune recovery records first in `runStartupCleanup` (aborting all deletions on error and protecting live Swarm dirs via `pruneInactiveProjects`), deduplicate expired groups, delete artifacts before removing records, and name the manifest path in errors.
  - Fix default `Follow main` / Swarm `verifier` routing when `/scoped-models` excludes the main model (`allowMainModel`), while keeping explicit pins fail-closed.
  - Fix Swarm and runtime races: preserve coalesced runner pass failures for `k >= 2` waiters and guard `addMember` across async boundaries (`isGen` + object-identity rollback), handle `wakeMember` early settlement and external-stop recovery without wiping `pendingInbox`, exclude Swarm runs from `/subagents-stop`, guard `spawn` `"error"` without `pid`, `.unref()` runner startup/idle timers, handle case-insensitive `NODE_OPTIONS` on Windows, protect newly written result artifacts during pruning, retry Windows directory lock release, wrap `withFileLock` handle close on write failure, recursively walk `dirMtimeWithFiles`, sanitize dynamic panel/tool text via `oneLine()`, release `wait: true` same-turn reservations once runs start, preserve `automaticIsolation` on `subagent_message` follow-ups, handle crash-torn first board records and retired shard mentions, and unmark wake/stall bookkeeping discarded by aborted `/compact`.
- **Dead & duplicate code cleanup:**
  - Remove `worktreeGroupId()`, `RunView.worktreeId`, `listProjectDirs`'s `throwOnError`, `ResultArtifactRetentionOptions.keepProject`, unused `"read"` mode & `BROAD_TOP_DIRS` in `extractBriefTargets`, redundant `storage/git.ts` exports (`overlapsAnyPath`, `isPathInside`, `GIT_COMMAND_TIMEOUT_MS`), duplicate `plural`/`ignore`/lock-retry/directory-age/widget-state helpers, unused `protectedPaths` and prompt options, and share `GIT_HARDENED_CONFIG`.
- **Tests & Docs:**
  - Add `test/features.test.ts` and `test/coalesce.test.ts`, harden harness temp-root isolation and timers across the suite, and update `README.md`, `skills/swarm/SKILL.md`, and tool/prompt descriptions.

## 7.0.27

- Fix Swarm members showing `waiting` with unread `✉ N` envelopes and failing to wake or read queued messages:
  - Replace global `boardHead - lastReadSeq` member unread counts with a real per-member pending inbox (`pendingInbox` + `deliveredSeqs`), so own posts, unrelated sibling briefs/handoffs, and held worktree posts no longer create false `✉ N` warning badges on idle `waiting` members.
  - Guarantee reliable member wakeups across out-of-order deferred worktree completions (`includeSeqs` + `exclude`), `maxBytes`-truncated wakeup pages (excluding self-posts and prioritizing pending inbox posts over sibling chatter), pre-launch mentions targeting `queued` members, and failed launch retries (preserving unread inbox and `lastReadSeq` until launch succeeds).
  - Sync child `swarm_board` reads back via validated, Windows-safe per-member read receipts (`reads/member-<name>.json` with per-seq read counts and merged ranges) while hiding unapplied active-worktree posts from child board reads, suppressing stale pre-flush receipts and duplicate re-wakes.
  - Harden settlement ordering and worktree isolation boundaries: run Turn 1 auto-post and helper `swarm_spawn` requests before waking Turn 2, suppress unreconciled posts on failed/retired/externally stopped worktree members, avoid spurious `[stall]` alerts on handled peer handoffs, and advance coordinator read cursor contiguously only once coordinator-targeting wakes are confirmed via `message_end`.

## 7.0.26

- Fix Escape leaving Swarm running and the widget stuck: streaming Esc (`agent_settled({ aborted: true })`) now ends active Swarm before cancelling plain threads, stops in-flight shard/escalation spawns, clears stale monitor rows so the widget disappears and stops its tick timer immediately, and blocks settling workers from resurrecting an ended Swarm. Added an idle-Esc TUI editor hook (`installIdleEscapeHook`) that interrupts active Swarm or background runs when the parent turn is idle while preserving autocomplete, `!` bash mode, streaming abort, double-Esc `/tree`, and pre-existing custom editors.
- Harden `swarm-wake` delivery end-to-end: replaced scalar wake tracking with per-seq sets so out-of-order worktree completions are never dropped, hold and flush notices cleanly across `/compact` (discarding on `end()`), add a lightweight unref'd safety-net poll while members work in case `fs.watch` drops events, confirm delivery via `message_end` with a single coalesced retry if cleared before delivery, and wake the coordinator immediately on worktree `[blocked]` posts.
- Switch to full all-tools availability in normal and Swarm mode: removed Swarm coordinator tool lockout, read/search blocking, and `pi.setActiveTools` swapping (`swarm_post` and `swarm_board` stay `defaultActive: true` and `exposure: "model-only"`). Kept write-lease collision protection on active/settling worker files (both direct and nested `codemode` edits), duplicate-dispatch guards, and comment/string-safe script checks.
- Support Pi `codemode: "only"`, `codemode: "on"`, and normal mode adaptively per turn (`detectCodemodeState`): excludes `tool_search` from script-tool detection, adapts `<subagents>` and `<swarm>` guidance while keeping `<subagents>` under 2,900 chars, switches child `swarm_post`/`swarm_board`/`swarm_spawn` to `exposure: "model-only"` so `codemode: "only"` never hides or evicts them, and keeps startup-registered `codemode`/`deferred` tools indirect in worker children.
- Refactor the codebase from 51 files across 7 cyclic folders (`8,598` LOC) into a strictly acyclic 5-layer layout (`storage` -> `core` -> `agents` -> `swarm` -> `ui` -> `index.ts`, 22 production files, ~39% fewer production lines) with deduplicated file locking, storage sweeps, tab/panel navigation, and right-column telemetry.

## 7.0.25

- Fix the Swarm goal after auto-escalation. The goal used to read "Auto-escalated from a subagent fan-out of N parallel runs."; it is now the user's latest request. Escalated threads no longer get a hard-coded `in_progress` status that never changed. An auto title follows the goal (or the first two thread titles) until a title is set explicitly, so `/swarm <goal>` on a running swarm also renames it. The write-only `plan.json` and the duplicate `plan.goal` copy are gone; snapshots carry `threads` directly.
- Fix garbled Swarm thread rows (`T4`, `T5`, ...) spilling past the `Alt+S` overlay. Task texts can carry invisible characters (variation selectors, tag characters, bidi controls, zero-width spaces) that measure 0 columns but render as boxes in many terminals; every panel, widget, and tool row now strips them. Long thread titles wrap with their owners visible, and the panel sizes its body to the overlay so short terminals no longer clip the bottom border.
- Give sibling runs labels that name what differs: fallback labels skip the preamble and footer that all briefs share (for example "never commit or push"), instead of keeping the common ending.
- Fix Swarm crashes and races: a failed board-lock append no longer surfaces as an unhandled rejection, a member settling while the swarm ends no longer writes into a removed board, concurrent wakes can no longer launch one member twice or leave it stuck `working`, a concurrent add can no longer silently replace a member, a stale board lock held by this process is reaped, and helper requests are watched directly so Linux sees them.
- Fix `git_read` read-only bypasses: abbreviated dangerous options (`git grep --open=...`, `--textc`), `branch`/`tag` options with optional values (`--color evil` created branch `evil`), and `remote -v update|add|...`.
- Fix branch navigation during an in-flight parent cancel: it now also stops settling workers and drops their pending results instead of joining the softer cancel.
- Keep a finished answer when a stop arrives after the run settled, skip one malformed child record instead of the rest of its chunk, rewrite retained transcripts atomically, and keep retained result files during the startup sweep.
- Show `apply failed` only when a kept worktree's changes did not land (`cleanup failed` otherwise), in the widget, panel, `/subagents-stop`, and Swarm end notices.
- Stop re-reading the whole board on every member activity update, and coalesce automatic cleanup passes when several runs finish together.
- Remove dead and duplicate code: the constant `generation` plumbing, write-only fields (`parentCwd`, child pid tracking, guard `members`), duplicated serial queues, tool-schema helpers, row layout, tick timers, run icon/priority rules, and command-failure messages.

## 7.0.24

- Enforce Swarm coordinator discipline: while Swarm is active, main blocks non-Swarm workspace, shell, `codemode`, and MCP tools dynamically (allowing only `swarm`, `swarm_post`, `swarm_board`, and reading retained artifacts under the subagents temp root). Standing `@verifier` now registers before workers launch, and `swarm({ action: "end" })` guards against ending with unverified worker work unless `force: true` is passed.
- Fix Swarm teardown leaving UI artifacts behind: ending Swarm clears all Swarm runs (including failed runs) from the monitor widget immediately, auto-closes an open `/swarm board` overlay, and `agent_settled` auto-ends a `[done]` Swarm once no members remain live.
- Default Swarm `verifier` to **Worker's model at its strongest supported thinking level** (`clampThinkingLevel(model, "max")`), failing closed when unavailable. Redesigned `/subagents-setup` into a 3-role menu (`Researcher`, `Worker`, `Verifier (Swarm)`) with optional `"verifier"` settings in `pi-subagents.json`.
- Make the shared board genuinely work for multi-agent critique and continuation: auto-publish completed member output to the board if a member forgot `swarm_post`, defer worktree worker outbound wakeups until Git integration succeeds (dropping them and alerting coordinator on integration failure), protect Swarm flat sessions from `/subagents-cleanup`, add `from`/`tail` board filters, CJK-safe `@mention` parsing, invalid-mention warnings, channel cycling (`c`) in the Board tab, and `swarm` tool upgrades (`models`, `status(name)`, `model(resume: true)`, `end(summary, force)`).
- Add bounded child orchestration (`swarm_spawn`): top-level Swarm workers can request depth-1 `researcher` or `worker` helpers inside the same Swarm (helpers cannot spawn further helpers).
- Remove hardcoded shell and `codemode` tool assumptions across agents, lease guard, monitor activity formatting, and prompts so everything adapts dynamically to any shell and `codemode` `"on"` / `"only"` modes.
- Consolidate and simplify the codebase across all 50 source modules (cutting ~51.9% of source lines from 17,500 to 8,418 while keeping every test, public contract, and fail-closed safety invariant intact).

## 7.0.23

- Escalate to Swarm automatically: a `subagent` call that would leave three or more runs live starts Swarm mode and adds the tasks as named members, and the standing verifier joins with the first one. Pass `swarm: false` on that call to keep plain runs; headless sessions never escalate. Before, the only nudge was one hint line in a launch receipt, so a fan-out of five runs could run without Swarm.
- Remove the `/subagents` command from the menu. `Alt+S` and `/swarm board` still open the panel.
- Stop recovering interrupted runs across sessions. When the process ends, unfinished runs are gone: nothing is saved, nothing comes back on the next start, and no notice is shown. Quitting now deletes this session's run sessions and result files, and leftover run-recovery manifests from older versions are discarded so their artifacts are reclaimed. A finished run whose worktree integration failed is still kept and shown at startup.

## 7.0.22

- Give every concurrent subagent its own title. Labels now ignore workspace roots, prose pairs (`read/write`), property accesses (`run.label`), and URLs; colliding labels are re-cut from what differs between the briefs (a unique path or symbol, else the text after the longest common prefix); identical briefs in different folders get the folder name.
- Add a first-class Swarm `verifier` role and make it mandatory: a standing read-only `@verifier` joins with the first member when only authors are added, an explicit verifier of the same name replaces it, and the last verifier cannot be retired while other members remain.
- Show Swarm member rows as `swarm · @name` in the widget and panel, so Swarm runs and normal subagents are easy to tell apart.
- Nudge toward Swarm when one `subagent` call fans out three or more runs.
- Tell the user once per new version that Swarm mode is available (`/swarm <goal>`).
- Rewrite `README.md` in plain language and trim it.

## 7.0.21

- Redesign the `Alt+S` panel as a framed card dialog: rounded border with the
  title in the top border, key hints and position in the bottom border, tinted
  interior, a selection bar on the active row, `Label ───` section rules,
  status-colored state labels, and one row of padding. It now reads as a
  floating dialog instead of blending into the transcript; detail views drop
  their inner border rows so 16 content rows stay visible, long model/thinking
  telemetry yields to the task label, board rows show a short time column, and
  isolation no longer repeats "worktree · worktree".
- Hide Pi's auto-registered `/skill:swarm` from the `/` menu while the bundled
  skill stays loaded for the model: `/swarm` is the only swarm command users
  see, and typing `/skill:swarm` by hand still starts a Swarm.
- Trim this changelog and `README.md`: superseded sections and 5.x/6.x history
  are gone in favor of the current 7.0 line.

## 7.0.20

- Add native **Swarm mode** for heavy multi-stream work: a shared message
  board (`board.jsonl`, cross-process atomic appends), named long-lived
  members in their own Git worktrees, read-only `researcher` verifiers
  ("verifier reports, author fixes"), `@name` / `@#channel` / `@all` wakeups,
  channels, sharded `tasks`, warm `fork`, in-place `model` switching, and a
  deterministic zero-token `[stall]` detector. Start it manually with
  `/swarm <goal>` or `/skill:swarm`, or let main escalate via
  `swarm({ action: "start" })` when a task spans 3+ independent streams. Swarm state
  lives in an owner-marked temp directory under `<project>/swarm/` and is
  cleaned up on `/swarm end`, `/tree`, and shutdown (before runs are
  persisted as parked recovery threads).
- Ship a bundled progressive-disclosure `skills/swarm/SKILL.md` coordinator guide
  (`pi.skills` in `package.json`) with explicit difficulty and
  negative triggers so routine work stays on normal `subagent` runs.
- Add a unified keyboard-driven panel (`Alt+S`, `/subagents`, `/swarm board`):
  `↑`/`↓` or `j`/`k` navigate, `Enter` opens a run's full brief,
  activity trail, errors, recovery paths, and saved result output (or a board
  post / swarm member detail), and `Esc` steps back or closes.
- Cap the active-runs widget at 4 complete runs (main row plus `↳` detail line) and
  collapse the 5th and later runs into `… +X tasks` so no row is ever half-clipped.
- Remove the `subagent_stop` tool interface. Stopping stays available to the user
  via `/subagents-stop [id|all]`, Escape, and `/tree`; model-facing hints now
  ask the user to retire interrupted runs.
- Streamline the delegation prompts against Pi's system prompt: `<subagents>` drops from
  ~2,870 to ~2,150 characters with no duplicated `<rules>` or tool-schema text,
  `codemode` guidance is emitted only while `codemode` is active, the Swarm
  escalation line only while the `swarm` tool is active, and `wait` schemas
  now describe `subagent` and `subagent_message` semantics separately.

## 7.0.19

- Stream concurrent subagent completions back to main one by one instead of
  blocking until every run finishes:
  - In interactive sessions, `wait: true` now returns as soon as the first run
    settles (across both `subagent({ tasks })` batches and parallel
    `subagent` / `subagent_message` tool calls), hands unfinished siblings off
    to background delivery, and flushes any newly finished background run so
    main can read it right away. Print/JSON sessions still await every run in
    the call before exiting.
  - Render handed-off runs as `running in background` on collapsed tool cards
    instead of `incomplete` or an error.
  - Update the `Still running:` footer, background receipts, tool schemas,
    `<subagents>` prompt directive, and `README.md` so main omits `wait` for
    concurrent runs and reads each finished result file immediately instead of
    waiting for still-running siblings.

## 7.0.18

- Preserve unknown-version or invalid `thinking` configs instead of resetting
  them on startup, report config paths and invalid values on load errors, ask
  for confirmation before resetting both roles in `/subagents-setup`, and
  surface `/scoped-models` vs missing credentials in unavailable-model hints.
- Deliver every finished run through a saved result file (`result: <path>`),
  with collapsed summaries and `Ctrl+O` full-output expansion in
  `subagent-result` messages, `Totals:` kept in message metadata/UI, protected
  current-session result files, and a `100` file / `32 MB` project cap.
- Show `queued` and `waiting for a free slot (N running)` when runs wait for
  free slots, normalize `stopping` and human-readable worktree status labels,
  include run task labels in toasts and Escape summaries, toast shared fallback
  once per directory, add `/subagents-stop [id|all]`, and notify users when
  `/tree` stops active runs.
- Fix stale recovery notifications by dropping expired `#id` labels and adding
  `git apply` / cleanup steps, omit `<subagents>` prompt sections when the
  `subagent` tool is inactive, remove repo-local push audit instructions from
  shared prompts, focus workers on brief-named/targeted checks, and refresh
  `README.md`.
- Reduce background latency and blocking I/O across cleanup (`directoryBytesAsync`,
  `settledSessionsAsync`, `isIdleSinceAsync`, single-pass size cache), worktree
  setup (`rev-parse` consolidation, pre-lock `check-ignore`), `bootstrapDurableState`
  repository root caching, `waitForWriteOwners` single-listener wakeup,
  `cli-run`, `stopThreads`, `pruneThreadRecords`, `restoreDurableThreads`, and
  `shutdown` parallelization.
- Upgrade `typescript` to `^7.0.2` and `knip` to `6.49.0`, and consolidate
  duplicate manifest, git, path, and lease helpers.

## 7.0.17

- Stop making main rewrite briefs after a write-scope or capacity conflict
  (one rejected five-task batch cost over three minutes of regeneration):
  - Merge same-turn workers that would write the same files in the shared
    checkout into one worker; two worktree workers stay parallel.
  - Queue a new worker behind an overlapping running worker until it settles
    instead of rejecting it, unless both run in worktrees. Only an interrupted
    owner still rejects.
  - Queue runs beyond the five free slots instead of rejecting them; one batch
    still takes at most five tasks.
  - Allow overlapping worker calls in the same turn; dispatch now orders them.
- Stop inferring write targets from file names that contain a verb (such as
  `split.mjs`) and from descriptive passives ("index.html is split into…").
- Ask for concise briefs in the `task` parameter description.
- Show only model, thinking level, state, and elapsed time on the widget row;
  token and cost totals move out of the widget.

## 7.0.16

- Calibrate tool guidelines, parameter descriptions, and `<subagents>` prompt
  sections so main defaults to a single `subagent({ agent, task })` run and
  reserves `subagent({ tasks })` for genuinely independent phases with disjoint
  write scopes, while clearly surfacing automatic Git worktree isolation (and
  `isolation: "shared" | "worktree"` overrides) for `worker` runs.
- Fix false-positive `Parallel admission rejected` write-scope conflicts in
  `src/lifecycle/lease-guard.ts` (`extractBriefTargets`):
  - Parse multi-line Markdown sections, blank lines after headings, semicolons,
    and bold/Chinese headers (such as `**Owned paths**:`, `**修改文件**：`,
    `Out-of-scope:`, `Context:`, `Checks:`) accurately without leaking context,
    checks, or out-of-scope items into write scopes.
  - Require write verbs in fallback prose extraction, split compound read+write
    clauses, tighten reference-phrase stripping (preserving `per-file`, `常见`,
    `根据 ... 修改 ...`, `matching`), slice mid-sentence `write only` clauses
    from the label onward, and stop claiming whole directories from casual prose.
  - Point overlapping-batch conflict errors directly at merging related work
    into a single `subagent({ agent: "worker", task })` run or declaring
    disjoint `Owned paths:`.
- Prevent `TypeError: tools.subagent_stop does not exist` inside `codemode`:
  add direct-only `promptSnippet` / descriptions to `subagent_status`,
  `subagent_message`, and `subagent_stop`, and block `codemode` scripts that
  reference `tools.subagent*` with an explicit top-level call instruction.
- Flatten fresh child sessions and transient prompt/activation files into the
  fixed per-project `sessions/` and `tmp/` folders (no per-run random folder
  spam) and hold an OS-level occupancy lock inside active temp directories while
  runs are executing or settling so temp folders cannot be deleted mid-run.
- Pin model, thinking level, and token/cost telemetry at a fixed position before
  `running` on the widget's primary row so live activity updates on the detail
  row never shift or hide telemetry.
- Raise the inline completion result threshold from 40 lines / 8,000 characters
  to 120 lines / 12,000 characters and tighten `researcher`/`worker` structured
  handoff rules to stay concise without pasting raw diffs or code dumps.

## 7.0.15

- Add a runtime lease guard (`src/lifecycle/lease-guard.ts`) that tracks active
  subagent tool scopes alongside brief-claimed paths and same-turn activity:
  - Block main `edit`/`write` calls targeting files owned or actively edited by
    a running or settling `worker`, and block main `read`/`grep`/`find`/`ls` calls
    that duplicate an active `researcher`'s targets or searches (while keeping
    result files and settled artifacts readable).
  - Reject overlapping `worker` write scopes across parallel batches, fresh
    dispatches, and follow-up continuations while still allowing shared
    read-only reference paths and explicit out-of-scope exclusions.
  - Prevent same-turn overlap across main tools, duplicate `subagent` calls,
    and duplicate `subagent_message` steers.
- Tighten background launch receipts, completion handoffs (for both `worker`
  and `researcher`), and the `<subagents>` / `<subagent_leases>` prompt
  directives so main ends its turn when no disjoint work remains and reuses
  verified child findings and passing checks instead of redoing them.

## 7.0.14

- Fix CI on Windows and macOS runners: the managed storage root was built from
  a `realpath()`-resolved `os.tmpdir()`, which differs from the literal
  `os.tmpdir()` when CI exposes `TEMP`/`TMPDIR` as a symlink or short-path
  alias. That made the storage-location assertion fail and blocked the publish
  workflow from 7.0.10 through 7.0.13. Keep canonicalizing the agent directory
  and project cwd (where aliases can genuinely split a storage key), but keep
  the root a literal direct child of `os.tmpdir()`.
- Strengthen the storage-root test to assert the root is a direct child of
  `os.tmpdir()`, not merely somewhere underneath it.

## 7.0.13

- Also guarantee the built-in retrieval tools for `worker` subagents. Pi only
  registers the tool names passed via `--tools`, so a parent whose loadout leaves
  `grep`/`find`/`ls` inactive (the default) previously gave the worker no way to
  enumerate or search the tree except through a script tool. Both roles now share
  the same fail-closed guarantee: a same-named shadowing or explicitly
  non-read-only extension is still skipped.
- Update `README.md` role table and add a worker regression test.

## 7.0.12

- Always give `researcher` subagents Pi's built-in read-only retrieval tools
  (`read`, `grep`, `find`, `ls`), even when the parent session keeps them
  inactive or exposes retrieval only through a script tool such as codemode.
  Previously the child inherited only the parent's active read-only tools, so it
  could end up with just `read` and be unable to enumerate or search every file.
  Same-named shadowing or explicitly non-read-only extensions are still excluded
  (fail-closed), so the read-only boundary is unchanged.
- Update `README.md` role table and add a regression test for the missing
  retrieval tools.

## 7.0.11

- Add a strictly read-only `git_read` tool for `researcher` subagents so they
  can inspect diffs (`git diff HEAD^1..HEAD`), commits, history, status, blame,
  and refs in a shell-free environment without exposing write commands, file
  `--output` flags, or external diff/textconv hooks.
- Update `researcher` catalog/prompt metadata and `README.md` to reflect
  read-only Git inspection support, and add unit plus native Pi CLI
  integration coverage for `git_read`.

## 7.0.10

- Move subagent runtime storage from `~/.pi/agent/ferris-pi-subagents/` into a
  scoped, user-private directory under the OS temp directory (`os.tmpdir()`),
  and automatically drain legacy `~/.pi/agent/ferris-pi-subagents/` directories
  once no recovery manifests remain.
- Fix unbounded storage growth: remove settled overflow result files and empty
  project directories on session shutdown, run automatic cleanup on user turns
  and a 15-minute idle timer in addition to startup and settlement, prevent
  sweep-refreshed empty container directories from resetting idle project expiry,
  expire abandoned worktree recovery records after 14 days, and tighten budgets
  (256 MB per project, 512 MB total, 24 h / 20 files / 32 MB result artifacts,
  24 h idle project roots, 1 h unmarked temp directories, 14 d parked/recovery
  records). Make `/subagents-cleanup` immediately reclaim settled threads'
  sessions and result artifacts.
- Refine main, `researcher`, and `worker` prompts and Pi tool guidelines so
  main delegates substantive exploration and implementation by default without
  micro-splitting or overusing subagents, children stick strictly to write scope
  and observed evidence, and isolated workers avoid Git branch/commit side effects.
- Remove dead code and duplication: drop unused per-finalization checkpoint
  commits (`createCheckpoint`), `WorktreeSetupError`, redundant `runControllers`
  shadow map, unused `RunControl` serialization queue, unused parameters,
  unreachable branches, and duplicate helpers.

## 7.0.0 – 7.0.9

Older 7.0 releases, one line each:

- **7.0.9** — Delegation became the default, setup turned into a plain menu, Pi 1.7.0 required, lifecycle and isolation hardened.
- **7.0.8** — Shorter prompts, one Git snapshot per batch, tighter session retention, recovery fixes.
- **7.0.7** — Free-slot receipts, role-tailored briefs, expandable dispatch cards.
- **7.0.6** — Escape progress and run stats, unused-code gate before a push.
- **7.0.5** — Shorter prompts, batch working directory, clearer launch and apply output.
- **7.0.4** — Five concurrent runs, serialized Git lanes, stronger batching guidance.
- **7.0.3** — Escape and worktree-integration stop fixes.
- **7.0.2** — Orchestration prompts rewritten, worktree patch robustness.
- **7.0.1** — `scout`→`researcher` and `artisan`→`worker` renames, configuration v2.
- **7.0.0** — Lead/worker orchestration only (sentinel removed), versioned worker settings.

## Earlier releases

5.x and 6.x predate the lead/worker rewrite; see the
[GitHub releases](https://github.com/MCapricorns/pi-subagents/releases) page for
their notes.
