# pi-subagents agent instructions

Project-local rules. Pi appends these after the global
`~/.pi/agent/AGENTS.md`, so both are in context — when a rule here and a
global rule differ, treat the one here as the intended behavior for this repo.

## Review before committing

When asked to review changes or prepare a push, proactively dispatch a read-only
subagent to audit the diff for dead code, unused files/exports/dependencies, and
correctness or safety edge cases (such as fail-closed storage/manifest checks or
leaked test temp directories). Give it the diff and changed paths, and ask for
reference evidence. Include uses through Pi's extension entry point, the Windows
preload, and test fixtures.

Before committing, review the findings, remove confirmed dead code, and run
`npm run check`, confirming tests leave no `ferris-pi-subagents-*` directories
behind in `os.tmpdir()`. Delegate a bounded cleanup to a worker when it can
proceed independently. Main reviews the cleanup and owns the final check and
release.

## Storage and cleanup invariants

- Keep `~/.pi/agent/` config-only (`pi-subagents.json`). All ephemeral runtime
  artifacts (`sessions/`, `results/`, `tmp/`, `worktrees/`, manifests) must live
  under `getSubagentsRoot(configPath)` in `os.tmpdir()`.
- Keep cleanup fail-closed: verify storage roots via `probeTrustedStorageRoot`
  (non-symlink + UID match) and validate manifests before deleting artifacts;
  never `rm -rf` an empty or newly created project directory by `mtime` alone;
  on Windows, never `rmdirSync` managed subdirectories while a project still has
  active runs (prune only once the entire project directory is empty and
  inactive).
- Every test calling `createRuntime`, `getSubagentsRoot`, or manifest writers
  must remove `getSubagentsRoot(configPath)` in its teardown (`finally`,
  `t.after`, or `cleanup`) so `npm test` leaks zero temp directories.

## Prompt calibration invariants

- Pi surfaces delegation guidance through tool `promptSnippet` and
  `promptGuidelines` in `src/agents/tools.ts` and the `<subagents>` directive in
  `src/agents/roles.ts` (kept under the `2900`-character budget enforced by
  `test/prompt.test.ts`). The delegation preference lives in the `subagent`
  guideline so it appears at the top of the prompt (`<rules>`); the directive
  carries role routing, the overuse limits, and a mode-independent rule that
  `subagent` is called directly (never inside `codemode`), while
  `subagent_status` and `subagent_message` also work from scripts.
- State each behavioural rule once. The "children cannot see your text replies"
  rule, for example, lives only in `<subagents>`; `subagent_message` carries no
  duplicate `promptGuidelines`, and receipts (`BACKGROUND_RECEIPT_TAIL`) stay
  neutral rather than urging the model to keep working.
- Preserve the calibrated delegation balance: proactively prefer `subagent` for
  substantive legwork (multi-file exploration, bounded implementation, tests or
  docs, check fixes, read-only review), while explicitly forbidding overuse on
  direct answers, reading 1–2 known files, trivial edits, or micro-splitting
  tightly coupled changes. The next step after a result is the cheapest one:
  continue the run with `subagent_message` when it holds the context, start a
  new run only for a different deliverable, role, or workspace.

## Tool exposure invariants

- `subagent` is `exposure: "model-only"` and always declared while active;
  `codemode` scripts cannot call it.
- `subagent_status` and `subagent_message` are `exposure: "direct"` with
  `defaultActive: false`. `runtime.activateRunTools()` activates them when a
  session starts its first run, so sessions that never delegate declare only
  `subagent`; once active, codemode scripts can call them too.

## Release on green

After finishing a code change in this repo, once `npm run check`
passes, finalize the work without waiting to be asked:

1. Choose the smallest release version and keep `package.json` plus
   `package-lock.json` synchronized (the root `version` field and the top
   `"packages": { "": { "version" } }` entry).
   - Reuse the current package version when it is already greater than the npm
     release and belongs to the same unpublished body of work; never bump the
     same pending release twice.
   - Otherwise increment only the patch segment for every change, including
     features and breaking changes (`7.0.0` → `7.0.1`). Keep major and minor fixed
     unless the user explicitly supplies a different release version.
   - Patch numbers have no digit limit: `7.0.99` → `7.0.100`, then `7.0.101`.
     Never roll a patch increment into the minor or major segment.
2. Commit the change and the version bump together as one logical change,
   following the commit conventions below. Keep the pre-commit unused-code
   check enabled so it verifies the staged tree.
3. Push to the current branch's upstream. A version that lands on `main` is
   published by `.github/workflows/publish.yml` and tagged as a GitHub
   Release — do not `npm publish` locally.

Before the commit, update the README when the change affects user-visible
behavior (widget display, tool messages, config, commands) — keep it in sync
with what users actually see, and update `CHANGELOG.md` for the release.

Skip the automatic bump/commit/push only when the user explicitly says not to,
or when the check fails (fix first, then finalize).

## Leaf subagent exception

A leaf subagent never bumps versions, commits, pushes, publishes, tags, or releases.
The parent main agent owns those actions after integrating the child's work and
running the final gate. This exception overrides **Release on green** for leaves.

## Conventions

- Commits: `type(scope): imperative English`; types
  `feat|fix|refactor|docs|test|chore|perf|ci`. Keep one logical change per
  commit; stage only intended paths/hunks from this task.
- Never hardcode, log, or embed secrets.
