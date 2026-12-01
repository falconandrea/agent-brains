# Tasks: main review hardening

PRD: `.ai/features/main-review-hardening/prd-main-review-hardening.md`.
Finding ids (F1–F14) refer to the PRD table. Each milestone is its own cycle.

## Integration status (2026-10-12)

Imported from `6c16a01` onto `main` after `07d74d7`. U5 is already covered
by code-review-follow-ups T5–T6. U1–U8 are implemented: U1–U7 are committed
on `main` (U1 `b074318`, U2 `71706cf`, U3 `95806aa`, U4 `fa5303f`, U6
`0815222`, U7 `8d45508`, U8 `f065e5a`; U5 in `07d74d7`). U9–U11 are
committed in `af37cf6`. U12 is implemented (2026-11-30);
U13 is complete (2026-11-30) and
U14 is committed in `b9e85db`; U15 is implemented (2026-10-22) and U16 is
complete (2026-10-24). Use the
existing `verifyTimeoutMs` interface rather than introducing a seconds-based
setting. Documentation integration does not authorize implementation.

## File Map

| File | Responsibility in this feature |
|---|---|
| `src/write-guard.ts` (new) | Pure path policy: allowed iff inside the repo root and not under `.git/` or `.pi/`, after symlink resolution |
| `src/pi/pi-agent-runner.ts` | Replace built-in `write`/`edit` for writable roles with guarded definitions |
| `src/verify.ts` | Script-dependency digest for resolved commands |
| `src/workflows/feature.ts` | Resolve verify once, script-change and repo-state checks, slug fallback |
| `src/workflows/resume.ts` | Replay persisted verify commands and the state digest |
| `src/ports.ts` | Optional `verify` / `scriptsDigest` / `repoStateDigest` fields; `GitService.repoState()` |
| `src/shell.ts` | Snapshot pathspec exclusion, repo-state digest, process-group timeout |
| `src/config.ts` | Existing `verifyTimeoutMs`, validated (U5 complete) |
| `src/review.ts` | F13 option B (selected; implementation pending) |
| `src/run-launcher.ts` (new) | Event sink, outcome emission and detached runner shared by `/feature` and resume |
| `src/ui-safe.ts` (new) | Best-effort UI effects: `safeUi`, `agentStatus`, `withBestEffortNotify` (U8, F6) |
| `extensions/pi-brain.ts` | Wiring only: lock first, launcher, safe UI calls |
| `.opencode/agents/solution-capture.md` (new), `.agents/workflows/solution-capture.md` (new symlink) | Workflow parity |
| `setup.sh`, `scaffold.sh`, `unlink.sh` | Pi runtime ignore entries, opencode-only warning, Claude Code links (`setup.sh`), `CLAUDE.md` import (`scaffold.sh`), owned-artifact removal (`unlink.sh`) |
| `README.md`, `docs/pi-brain/README.md`, `docs/plans/pi-plugin-adoption-roadmap.md` | Docs, stale statements, F14 measurement |
| `tests/*.test.ts` | One test file per behaviour below |

## M1 — pi-brain harness

- [x] **U1 — Developer write-path guard** (F2). `src/write-guard.ts`,
  `src/pi/pi-agent-runner.ts`, `tests/write-guard.test.ts`.
  Completed 2026-10-14 (uncommitted), after a review round that fixed three
  P1s.
  `checkWritablePath` is the Pi-free policy: resolve the target through its
  nearest existing ancestor (so not-yet-created files and symlinked ancestors
  are caught; a dangling symlink is followed link by link via `lstat` +
  `readlink` — not mistaken for a new file — so its true destination is
  judged; a `".."` inside a symlink target keeps its raw component sequence
  and is resolved by the kernel, never collapsed lexically — otherwise
  `dangling -> link-out/../victim.txt` would be judged as `repo/victim.txt`
  while the write lands outside), then allow only paths inside the repo root
  whose repo-relative segments contain no `.git` or `.pi`; unresolvable paths
  fail closed.
  `guardedWriteTools()` in `pi-agent-runner.ts` feeds Pi's
  `createWrite/EditToolDefinition` guarded `operations` (built-ins replaced by
  name via `customTools`, read-only roles get none) and only replaces
  write-capable tools already present in the role's explicit allowlist — the
  planner (`read/grep/find/ls`, no `readOnly`) gains nothing (review P1).
  Refusals throw `WriteGuardError`, which Pi's agent loop renders as a tool
  error naming the refused path, before any filesystem effect.
  Tests: 27 in `tests/write-guard.test.ts` — the nine required scenarios
  (absolute outside, `../` escape, `.git/hooks/pre-commit`,
  `.pi/pi-brain.json`, symlink out, symlinked ancestor into `.git`, nested
  allowed, new-file creation, write/edit refusals with no filesystem effect),
  `.gitignore`-stays-editable, in-repo symlink allowed, read-only exclusion,
  the two dangling-symlink regressions and the two `".."`-in-target
  regressions (relative and absolute variants, each at policy level and
  through the real write tool: no file created outside the repo or under
  `.git`), and two session-level tests with a real offline
  `createAgentSession` — the developer session resolves `write` to the
  guarded definition, the planner-shaped session (same wiring as `run()` via
  the exported `resolveTools`) gets no write/edit at all.
  Mutation-checked all five decision branches (containment, protected
  segments, dangling-symlink follow, lexical-`..` collapse, allowlist filter):
  each mutation fails exactly its own tests. `npm test` 296/296, typecheck,
  `git diff --check` clean.

- [x] **U2 — Freeze verify inputs** (F1). `src/verify.ts`, `src/ports.ts`,
  `src/workflows/feature.ts`, `src/workflows/resume.ts`, `extensions/pi-brain.ts`,
  `tests/feature-workflow.test.ts`, `tests/resume.test.ts`.
  Completed 2026-10-15 (uncommitted), after three review rounds (P1 compound
  command bypass + P2 `verify: null` crash + validation in round 2; P1 nested
  manifest bypass + capture/replay alignment in round 3; P1 manifest created
  mid-run escaping the diff + perimeter persistence in round 4). TDD
  throughout (34 tests red-first across the rounds; the changed-script gate,
  the nested scan and the perimeter re-scan each mutation-killed exactly their
  blocking tests).
  `freezeVerifyInputs` in `src/verify.ts` resolves the commands once and
  snapshots the involved manifest script sections. Sections are frozen
  wholesale, not per key: `pre/post` hooks and script-to-script calls make
  key-scoped freezing trivially bypassable. Manifest involvement:
  stack-resolved commands (plain, single, our own shape) freeze the
  ecosystem's ROOT manifest (`package.json` for node primaries — npm/pnpm/
  yarn/bun all run package.json scripts via `<pm> run`; `composer.json` for
  Laravel); explicit `config.verify` freezes the whole reachable perimeter —
  both root manifests PLUS every nested `package.json`/`composer.json` in the
  tree. The perimeter (`"root"` | `"tree"`) is persisted on the freeze and
  re-resolved by `changedScriptKeys` before EVERY verify (start, rounds,
  resume), so a manifest CREATED mid-run — nested `frontend/package.json` that
  did not exist at freeze time — is a detected change, not a silent pass
  (round 4 P1: the diff only walked the baseline paths, reproduced then
  fixed). Arbitrary shell cannot be tokenized safely and the `cd`/`--prefix`/
  workspace forms execute a subfolder manifest the root snapshot never saw
  (round 3 P1: `cd frontend && npm run test` froze only the root, so a
  hijacked `frontend/package.json scripts.test` ran — reproduced, then fixed);
  round 2 P1 was the compound `true && npm run test` that froze only
  composer.json, and wrappers/`sh -c '…'` defeat heuristics too. A missing
  root manifest snapshots as `{}`, so creating it mid-run is a detected change
  as well; a newly created nested manifest is caught by the perimeter
  re-scan.
  The nested scan skips `node_modules`, `vendor`, `.git`, `.pi`,
  `bower_components` and symlinked directories; above `MAX_FROZEN_MANIFESTS`
  (200) `freezeVerifyInputs` returns `{ok:false, reason}` and the workflow
  fails closed `needs_human` (an incompletely frozen perimeter is never
  verified).
  The freeze (`commands`, `scripts`, `scriptsDigest`) persists on
  `workflow.started` (optional, backward compatible). Before every verify —
  start, fix rounds, resume — `changedScriptKeys` diffs the live sections
  against it; any change ends the run `needs_human` before any command runs,
  naming the changed keys. Script bodies compare by canonical content
  (composer bodies may be arrays). Capture and replay share `isPlainRecord`,
  so a non-object `scripts` section is captured as `{}` — the program can
  never emit a freeze its own replay would call corrupt (round 3 standards).
  Resume: `resume.ts` validates the freeze structurally AND checks
  `scriptsDigest` binds to `scripts` (round 2 P2/standards: `verify: null`
  crashed the replay, and `scripts: []` passed as a valid empty guard,
  silently voiding protection). Absent field → legacy path (per-verify
  re-resolution + one-line notice); present but corrupt → resume REFUSED
  (`corrupt_verify_freeze`, message wired in `extensions/pi-brain.ts`
  refusalMessage) — protection is never silently downgraded. The workflow
  prefers the persisted freeze over the freshly loaded config, so an edited
  `.pi/pi-brain.json` cannot rewrite what runs.
  Tests: `tests/unit.test.ts` (freeze/diff/digest; conservative explicit
  freeze incl. the compound repro, wrappers/options/cd/workspace shapes and
  the nested-frontend regression; nested-manifest + composer cases;
  scan exclusions; stack-default scoping; over-cap refusal; capture/replay
  alignment; perimeter persisted; created-after-freeze + new-subfolder
  re-scan; root-only scope; array-body regression),
  `tests/feature-workflow.test.ts` (persisted + executed on unchanged
  scripts; changed `test` script → needs_human, zero commands, no verify
  phase; explicit `config.verify` on Laravel → blocked; compound
  `true && npm run test` regression → blocked; nested
  `cd frontend && npm run test` regression → blocked with zero
  verifier/reviewer calls; nested manifest CREATED mid-run → blocked;
  change between rounds caught against the original baseline; resume uses
  persisted commands despite edited config; resume blocked on post-crash
  script change; resume blocked when a nested manifest appears after the
  crash with a tree perimeter; legacy log → notice + re-resolve),
  `tests/resume.test.ts` (freeze replayed with digest binding and preserved
  perimeter; legacy absent → state.verify undefined; a freeze without a
  perimeter normalizes to root-only; 16 corrupt shapes refused incl.
  `verify: null`, `verify: []`, `scripts: []`, section arrays, digest
  mismatch, unknown perimeter; isResumable false).
  Limits: what a script BODY runs (other files, `node_modules/.bin`,
  `vendor/bin`) is not resolved or frozen — and U3 does not close that gap
  (it snapshots git state, not arbitrary working-tree files); the nested scan
  excludes dependency/VCS directories and symlinked dirs (a script executed
  from inside one is outside the perimeter); a legacy freeze without the
  perimeter field normalizes to root-only, so those resumed runs keep the
  round-3 behavior (no tree re-scan); explicit config over-freezes (whole
  perimeter, e.g. package.json on Laravel even when unused) and above 200
  manifests refuses rather than truncating. Documented in
  `docs/pi-brain/README.md`.

- [x] **U3 — Repository-state invariant** (F1, F2). `src/shell.ts`,
  `src/ports.ts`, `src/workflows/feature.ts`, `extensions/pi-brain.ts`,
  `tests/git.test.ts`, `tests/feature-workflow.test.ts`.
  Completed 2026-10-16 (uncommitted), TDD throughout (27 tests red-first;
  every guard and digest section mutation-killed by exactly its own tests).
  `repoStateDigest` in `src/shell.ts` (pure git/fs, no Pi) hashes: HEAD as
  commit id AND symbolic name (a pure branch switch moves the symref without
  touching any ref object), `for-each-ref` output (object id, type, symref
  target, name; deterministic sort), the config file resolved through
  `rev-parse --git-common-dir` (in a linked worktree `.git` is a FILE and
  config/hooks live in the main repo's common dir), a per-worktree
  `config.worktree`, the recursive listing of the common `hooks/` dir — name,
  **permission bits** and content of every entry, symlinks followed, a
  symlink-loop guard so a self-referential dir cannot recurse forever — and —
  when configured at any scope — the `core.hooksPath` location.
  Read failures propagate: unreadable is never unchanged, and "read as
  absent" is kept strictly apart from "could not read" — a missing config or
  hook is a state (`<missing>`), every other error (unreadable file, an entry
  of the wrong type, a `core.hooksPath` that exists but cannot be enumerated)
  throws instead of collapsing into a stable marker. `git config --get`
  distinguishes an absent key (exit 1, the normal case) from a real config
  failure. The workflow owns
  the decision: `RealGitService.repoStateDigest` is taken once at baseline
  (failure → `needs_human` before anything starts, nothing persisted),
  persisted on `workflow.started.repoStateDigest`, and re-checked by
  `stopForRepoStateChange` after every developer pass (including fix rounds
  and the resume re-entry, where it also covers the interruption window) and
  after every verify — before the retry accounting, so a mutated repo never
  spends budget. Any difference or read failure ends the run `needs_human`
  before the reviewer, naming what to inspect (`git reflog`, `git diff`).
  Resume replays the ORIGINAL digest (`extensions/pi-brain.ts` reconstructs
  it into the resume baseline); a log without it resumes with the check
  inactive and exactly one notice saying so — compat, never claimed
  protection.
  Tests: `tests/git.test.ts` (real temp repos: unchanged repo stable; new
  commit/branch/tag; branch switch without new commit; config change; hook
  create/edit/remove restoring baseline; a hook made executable with identical
  content is a change — P1 regression; working-tree edits NOT flagged;
  custom `core.hooksPath`; a nonexistent configured `core.hooksPath` is a
  stable state and populating it later is detected; linked worktree — shared
  refs/config/hooks seen from the worktree, own commit seen, plain worktree
  edit not flagged; unborn repo; non-repo fails closed; fails closed on an
  unreadable hook file, an unreadable `.git/config`, a configured
  `core.hooksPath` that exists but cannot be listed, and one that points at a
  file instead of a dir — P1 regressions; fails closed on a `core.hooksPath`
  and a `config.worktree` sitting behind an inaccessible parent directory —
  P2 regressions), `tests/feature-workflow.test.ts` (digest
  persisted; change after develop → needs_human with zero verify commands and
  no reviewer; change during verify → needs_human, reviewer not called;
  change in fix round caught against the original digest; resume blocked on
  a change made during the interruption with no fresh baseline; matching
  digest resume completes; legacy log without digest runs unprotected with
  exactly one notice; unreadable at re-check and at baseline both fail
  closed).
  Mutation checks: post-develop check disabled → exactly the after-develop
  and resume-blocked tests fail; post-verify check disabled → exactly the
  during-verify test; refs/hooks/config/HEAD sections dropped → exactly their
  own tests (branch/tag, hooks, config, branch-switch; a new commit is caught
  by HEAD+refs together); service swallowing read errors → exactly the
  fail-closed test; resume taking a fresh digest → exactly the two resume
  tests. Review round 2 (two P1s): dropping the permission bits → exactly the
  chmod-activation regression fails; turning an unreadable hook file back into
  a marker → exactly the unreadable-hook regression; swallowing `digestDir`
  errors for `core.hooksPath` → exactly the two hooksPath fail-closed
  regressions. Review round 3 (P2): `existsSync` restored in `digestDir` →
  exactly the `core.hooksPath` behind-an-inaccessible-parent regression;
  `existsSync` restored in `stateFileForDigest` → exactly the `config.worktree`
  one. `npm test` 359/359, `npm run typecheck` clean,
  `git diff --check` clean.
  Limits: git metadata only — swapped working-tree files (e.g. a test-runner
  binary) are invisible (U2 covers manifests, not script bodies); pseudo-refs
  (`ORIG_HEAD`, `MERGE_HEAD`, `FETCH_HEAD`) are not hashed (anything that
  matters moves HEAD or a real ref); detection is after the fact — a push
  already happened by the time it is caught; a legitimate human commit
  mid-run also stops the run (intended, documented). A non-regular entry in a
  hooks dir (FIFO, socket, device node) is digested by type and mode only — it
  is never opened, since reading a FIFO would block. An unreadable
  `.git/config` is refused by git itself before our own read, so the
  `.git/config` fail-closed test passes through git's refusal rather than
  discriminating `stateFileForDigest`; that guard is discriminated through the
  `config.worktree`-behind-an-inaccessible-parent regression instead. Both
  `digestDir` and `stateFileForDigest` use `statSync(…, {throwIfNoEntry:
  false})` so only a genuine ENOENT reads as absent, never a permission error.
  Documented in `docs/pi-brain/README.md`.

- [x] **U4 — Exclude pi-brain runtime files from snapshots** (F3). `src/shell.ts`,
  `tests/git.test.ts`.
  Completed 2026-10-17 (uncommitted), TDD: five exclusion tests red-first on
  the exact F3 reproduction; the committed-`.pi/pi-brain.json` test passed
  before the change and still passes (a conservation test, not a regression).
  `snapshotTree` adds exclude pathspecs to the scratch-index
  `git add -A -- .`: `:(exclude).pi/pi-brain.lock*` — the glob covers the
  lock, its takeover marker `lock.takeover-<inode>` and its staging file
  `lock.<pid>.<runId>.tmp` — and `:(exclude).pi/pi-brain/` (the run-log
  tree). The `-- .` semantics are otherwise unchanged, the scratch index
  stays a scratch index (real index, working tree and .gitignore untouched),
  and the same snapshot procedure serves the baseline, every later diff and
  the submodule dirtiness check — so runtime files inside a submodule no
  longer mark it dirty either (intended: same F3 rationale).
  Tracked runtime files (committed by mistake) are covered by construction:
  `read-tree` seeds HEAD's version into the scratch index and `git add` skips
  the excluded paths entirely — modifications, deletions and new siblings are
  never staged, both snapshots carry HEAD's version, the paths cancel out.
  Tests (`tests/git.test.ts`, real temporary repos, no .gitignore): lock +
  marker + staging + run log created after baseline → empty file list AND
  empty patch (the PRD reproduction); runtime files already present at the
  baseline (the real ordering — the lock is acquired before the workflow
  starts) and removed before the diff → still empty (probes the baseline
  side: a baseline-only exclusion would surface as a deletion); rewritten
  after an earlier empty diff → still empty; a committed
  `.pi/pi-brain.json` edit → exactly `[".pi/pi-brain.json"]` with the content
  in the patch; an applicative edit + new source file + a NEW untracked
  `.pi/pi-brain.json` next to runtime noise → exactly those three paths and
  no run-log content in the patch; runtime files tracked in HEAD then
  modified/appended/deleted → empty (the seed does not reintroduce them).
  Mutation checks: dropping the lock exclusion → exactly the five lock tests;
  dropping the dir exclusion → exactly the four run-log tests; exact-name
  lock exclusion (no `*`) → exactly the four tests whose lock siblings change
  between the snapshots; widening the exclusion to all of `.pi/` → exactly
  the two json-visibility tests. `npm test` 365/365,
  `npm run typecheck` clean, `git diff --check` clean.
  Limits: the exclusion is path-based — anything under those paths is hidden
  from the review diff, not just pi-brain's own files; the developer write
  guard (U1) closes the write/edit channel into `.pi/`, but `bash` remains
  available to writable roles without an explicit tools allowlist, so that
  side channel is narrowed, not closed. U11 (.gitignore entries via
  `setup.sh`) is still the defence-in-depth layer for `git status` and
  ordinary commits.

- [x] **U5 — Verify timeout with process-group kill** (F4). `src/shell.ts`,
  `src/config.ts`, `tests/unit.test.ts` (or a new `tests/shell.test.ts`).
  Completed in `07d74d7` (code-review-follow-ups T5–T6). Each command is
  bounded by `verifyTimeoutMs` (default 600000, bounds 1000–3600000).
  Timeout/abort sends SIGTERM then SIGKILL to the process group and waits
  for cleanup; results report timeouts in ms and unconfirmed cleanup explicitly.
  Group termination is POSIX-only, with shell-only fallback elsewhere.
  Tests: `tests/shell-verify.test.ts`, `tests/unit.test.ts` and
  `tests/feature-workflow.test.ts` cover timeout, abort, cleanup and config.
  Original acceptance: a script that backgrounds a sleeping child and then sleeps itself. With
  a 1 s timeout it is reported as timed out, and the child PID no longer exists.
  An invalid config value produces a warning plus the default.

- [x] **U6 — Shared run launcher** (F7). `src/run-launcher.ts`,
  `extensions/pi-brain.ts`, `tests/run-launcher.test.ts`.
  Completed 2026-10-17 (baseline `fa5303f`, uncommitted on `main`), TDD: 9
  tests red-first, nine mutation checks each killed by exactly its covering
  tests.
  `launchRun(deps, runWorkflow, options?)` in `src/run-launcher.ts` is
  Pi-free (no Pi import; history/status/notify/bell/lock all injected) and
  owns the event sink (in-memory buffer for `/flow`, best-effort Pi-side
  history — a throw is swallowed so the run log still receives every event —
  run-log append, phase tracking), the `workflow.outcome` event (built in
  one place, verbatim payload: conditional reason/summary/files/review
  spreads, optional per-issue fields, usage mapped to input/output with
  `cost` dropped), the run-state transitions, completion /
  UserDismissedError-cancellation / error handling, and the lock release
  exactly once (finally). The workflow call is an injected callback invoked
  INSIDE the run body, so a synchronous throw from deps construction
  (agents/verifier/git) is handled like a rejection — no leaked lock.
  `/feature` and `/flow resume` both call it; resume passes
  `{ resumedPhase }` so `workflow.resumed` is emitted synchronously as the
  first new event in every sink, and the reconstructed ORIGINAL baseline
  (incl. the U3 `repoStateDigest`) still flows through the extension's
  callback into `{ ...state, baseline }` — untouched. Detached execution
  unchanged (`void launchRun(...)`); the started/resumed notifies stay at
  the call sites; `/flow status|log|stop` untouched.
  To keep the launcher free of `src/pi/`, `UserDismissedError` moved from
  `src/pi/human-input.ts` to `src/ports.ts` (identical class and message;
  the HumanInput port contract now owns its error — the extension was the
  only other importer). `renderOutcome`/`renderUsage`/`fmtTokens` moved
  verbatim into the launcher (single owner of the completion path including
  its UI text); `/flow status` and `/flow log` import the last two back.
  The extension keeps wiring only (−140 lines): lock acquisition order in
  `/feature` deliberately untouched (F5/U7), and best-effort UI in the
  detached runner deliberately untouched (F6/U8) — both now have exactly one
  place to be fixed.
  Tests (`tests/run-launcher.test.ts`, 10): completed, needs_human,
  cancelled outcome, UserDismissedError, thrown workflow error, synchronous
  wiring throw, throwing Pi history (run log continues), full outcome
  payload, resume ordering of `workflow.resumed`, and — from the review
  round — a run-log callback throwing on the resumed marker (the finally
  still releases the lock exactly once). Every path asserts events, final
  status and lock released exactly once, plus lock still held while the
  workflow is pending.
  Review round: the `workflow.resumed` emission moved inside the run body's
  try/finally — a sink callback throwing on that first event (broken
  run-log dep) can no longer bypass the lock release, and since the body
  runs synchronously up to the first await the marker is still emitted
  before the workflow is invoked and before `launchRun` returns (ordering
  re-pinned by the same resume test; the placement mutation still kills
  exactly that test on the final code). The header's "never rejects"
  promise was corrected: until U8 a throwing UI effect (notify/bell/status)
  can still reject the promise — F6, unchanged from the former inline
  runners.
  `npm test` 375/375, `npm run typecheck` clean, `git diff --check` clean.

- [x] **U7 — Lock before side effects in `/feature`** (F5).
  `extensions/pi-brain.ts`, `src/run-launcher.ts`, `tests/run-start.test.ts`.
  Completed 2026-10-17 (baseline `0815222`, uncommitted on `main`).
  `/feature` acquires the run lock BEFORE `RunLog.open` and
  `PiAgentRunner.create`: a refused run opens neither the audit log (no
  `.pi/pi-brain/runs/<runId>.jsonl` for `/flow log-all` to list as
  `in-progress-or-interrupted`) nor the agent runtime. The ordering is
  extracted into the Pi-free `startRun` in `src/run-launcher.ts` — the module
  U6 created for the shared execution cycle, whose header already reserved
  this fix — so it can be tested with fakes and no Pi session or model: every
  effect (lock, runtime, log, active-state, UI reporting, hand-off) is
  injected. `startRun` acquires the lock, publishes the run as active, builds
  the runtime, and only then opens the log. A refused/throwing lock publishes
  nothing (active cleared, the old net state) and creates nothing; a runtime
  failure releases the lock exactly once and restores `active = null`; on
  success the lock's ownership passes to `launch`, whose `launchRun` releases
  it when the run settles, and `startRun` never releases it — the two paths
  are disjoint, so no run can release twice. `/feature` keeps the detached
  `void launchRun(...)` hand-off, the started notify and the lock-refusal
  wording; the `onFailure` switch carries the three messages (`lock_error`,
  `lock_refused`, `runtime_error`). Resume, the U1–U4 guards, the U5 timeout
  and the U6 launcher are untouched; F13 untouched.
  Tests (`tests/run-start.test.ts`, 5, fakes-only): refused lock →
  `order === ["lock"]`, no runtime, no log, never active; lock throw → the
  same; runtime failure → `["lock", "agents"]` (no log), released exactly
  once, active `[run, null]`; success → `["lock", "agents", "log", "launch"]`,
  log last, lock handed to the launcher and NOT released by `startRun`; a
  composition test hands the lock to the real `launchRun` and observes it
  held while the fake workflow is pending and released exactly once on
  settle. Mutation checks, each killed by exactly its covering tests:
  dropping the runtime-failure release → the runtime-failure test; dropping
  the active restore → the same; a double release after the hand-off → the
  success and composition tests.
  Deviation from the original file map (extension-only): the sequence lives in
  `src/run-launcher.ts` + `tests/run-start.test.ts` because the U7 test
  mandate (fakes, no Pi/model) cannot be met against an inline
  `PiAgentRunner.create`; the extension keeps wiring only.
  `npm test` 380/380, `npm run typecheck` clean, `git diff --check` clean.

- [x] **U8 — Best-effort UI in the detached runner** (F6). `src/run-launcher.ts`,
  `src/workflows/feature.ts`, `src/ui-safe.ts` (new), `extensions/pi-brain.ts`,
  `tests/run-launcher.test.ts`, `tests/feature-workflow.test.ts`.
  Completed on top of `8d45508`, committed on `main` in `f065e5a`; TDD: 10 tests
  red-first (8 launcher + 2 workflow), six mutation checks each killed by
  exactly its covering tests.
  A `safeUi(effect, fn)` helper (Pi-free `src/ui-safe.ts`) runs the launcher's
  three UI effects — the outcome/error `notify`, the terminal `bell`, and the
  `setStatus` line (both the per-phase set in the event sink and the clearing
  set in the `finally`) — in a try/catch that reports the failure exactly once
  on stderr (`pi-brain: <effect> failed: <message>`) and swallows it. Because
  a UI throw no longer reaches the body's `catch`, it can no longer persist a
  contradictory `workflow.failed` after `workflow.outcome`, flip a completed
  run to `failed`, reject the promise the extension discards with
  `void launchRun(...)`, or skip `deps.lock.release()`. Guarding `setStatus`
  inside the sink also stops a UI hiccup on `phase.started` from aborting the
  workflow's own `events.emit` call (which would have turned it into a
  workflow failure).
  The launcher alone did NOT cover every UI path (two gaps closed under
  review). (1) `/feature` and `/flow resume` build their
  `PiAgentRunner.create({ onEvent })` callbacks calling `human.status(...)`
  DIRECTLY, and the runtime fires them from its session listener DURING the
  run — outside the launcher's body. The exported `agentStatus(setStatus)`
  builds the per-agent-event status line and routes it through the same
  `safeUi` guard; both `onEvent` callbacks in `extensions/pi-brain.ts` go
  through it. (2) `runFeatureWorkflow` calls `human.notify(...)` in ~9 places
  (the first is the stack line); `PiHumanInput.notify` calls
  `ctx.ui.notify()` unguarded, so a UI throw reached the launcher's `catch`
  and became a `workflow.failed`. `runFeatureWorkflow` now wraps `deps.human`
  once with the exported `withBestEffortNotify(human)` (same `ui-safe.ts`),
  which guards ONLY the informational `notify` channel and delegates
  confirm/select/input/editor untouched — their errors are control flow
  (`UserDismissedError`, aborts) and must propagate. `safeUi` moved into the
  Pi-free `src/ui-safe.ts` so run-launcher, the extension's `agentStatus` and
  the workflow decorator share one implementation.
  Scope is deliberately narrow: only the UI effects go through
  `safeUi`/`agentStatus`/`withBestEffortNotify`. Real workflow failures still
  reach the `catch` (classified `cancelled`/`failed`, `workflow.failed`
  persisted, the error `notify` then guarded so it cannot rethrow), and
  persistence failures (`RunLog.append`) are not absorbed — a throwing audit
  trail still rejects loudly and still releases the lock, exactly as before.
  Tests (`tests/run-launcher.test.ts`, 18 total, 8 new): a throwing outcome
  `notify` (log ends with `workflow.outcome` only, promise resolves, lock
  released once, one stderr line, the bell still rings); a throwing `bell`; a
  throwing status clear (deterministic, one call); a throwing status on
  `phase.started` (the phase still advances, the run stays `completed`, the
  log keeps `workflow.started`, `phase.started`, `workflow.outcome`); a
  workflow rejection combined with a throwing error `notify` (still
  `failed` + `workflow.failed`, reported once, not rethrown); a throwing
  run log (still rejects loudly, lock released once); a throwing status
  during an agent event through `agentStatus` (the runtime's `onEvent` path —
  the status text is still built for every event, each throw reported once,
  never thrown); and `agentStatus` passing a working status through
  unchanged. `tests/feature-workflow.test.ts` (2 new, workflow level): a
  throwing `human.notify` still completes the run (its `workflow.completed`
  is the last event, no `workflow.failed`, each failed notify reported on
  stderr exactly once) and a throwing `select` still REJECTS — response
  interactions stay propagable. Mutation checks:
  removing the sink `setStatus` guard → exactly the `phase.started` test;
  removing the `finally` guard → the status-clear and the `phase.started`
  tests; removing the catch-path `notify` guard → exactly the workflow-error
  test; making `safeUi` swallow without reporting → exactly the four
  reported-once tests; removing the guard inside `agentStatus` → exactly the
  agent-event test; dropping the guard inside `withBestEffortNotify` →
  exactly the `human.notify` workflow regression.
  `npm test` 390/390, `npm run typecheck` clean, `git diff --check` clean.
  Limits: the report is one line per failing UI call, not one per run — a
  UI surface that throws on every `phase.started` still prints one line per
  event (a broken/stale Pi UI is already anomalous; the alternative, a
  once-per-run latch, would hide distinct failures). The extension wiring is
  typecheck-only (no live Pi session was driven, same as before): the manual
  check (a stale ctx UI no longer kills the run) is not automated, but the
  shared `safeUi`/`agentStatus`/`withBestEffortNotify` guards the wiring calls
  ARE unit-tested — including the runtime's `onEvent` path and the workflow's
  internal notifications.

## M2 — multi-tool setup parity

- [x] **U9 — `solution-capture` workflow pointers** (F8).
  `.opencode/agents/solution-capture.md`, `.agents/workflows/solution-capture.md`,
  `README.md`, `tests/repo.test.ts`.
  Completed 2026-10-22 (uncommitted on `main`). Added the OpenCode pointer in the
  same format as the existing six and the workflow symlink to
  `.agents/skills/solution-capture/SKILL.md`. The README workflow section now
  has a `Workflow skill | OpenCode pointer | Workflow link` table for all seven
  workflows; the repo test parses that table and asserts, for every row, that
  the pointer exists and references the declared workflow link, and that the
  link resolves to the matching `SKILL.md`.
  Verification: targeted repo test, `npm test` 393/393, typecheck clean.

- [x] **U10 — Coherent opencode-only mode** (F9). `setup.sh`, `README.md`,
  `tests/setup-unlink.test.ts`.
  Completed 2026-10-22 (uncommitted on `main`). `setup.sh <proj> opencode` now
  warns that the OpenCode pointers read `.agents/workflows/*.md`, which is not
  linked in that mode, and prints the exact command to link it:
  `"<repo>/setup.sh" "<project>" full` (a curated profile also works). The
  README documents the same warning and command. A fixture smoke test asserts
  the warning, the exact command, that `.agents` remains unlinked, and that a
  curated run does not print the warning body (matched directly, not via the
  "opencode-only" label, which the body does not contain).
  Verification: targeted setup test, `bash -n setup.sh`, `npm test` 394/394.

- [x] **U11 — Pi runtime ignore entries** (F3, defence in depth). `setup.sh`,
  `tests/setup-unlink.test.ts`.
  Completed 2026-10-22 (uncommitted on `main`). When the target already has a
  `.gitignore`, setup adds `.pi/pi-brain.lock` and `.pi/pi-brain/` through the
  existing idempotent helper (same as `.agents`/`.opencode`). The helper inserts
  a separating newline when the file does not end with one, so the append can
  never corrupt the previous last entry (reproduced:
  `.agents` + `.pi/pi-brain.lock` became `.agents.pi/pi-brain.lock`). It still
  never creates a `.gitignore` and leaves the opencode-only early-exit path
  unchanged. Fixture tests run the same profile twice and assert each entry
  appears exactly once while pre-existing entries survive, including a
  `.gitignore` whose last line has no final newline.
  Verification: targeted setup test, `bash -n setup.sh`, `npm test` 394/394.

- [x] **U12 — Claude Code support** (F10). `setup.sh`, `scaffold.sh`,
  `unlink.sh`, `templates/CLAUDE.md` (new), `README.md`,
  `tests/setup-unlink.test.ts`, `tests/scaffold.test.ts` (new).
  Completed 2026-11-30 (uncommitted on `main`). Docs verification first,
  against the official Claude Code documentation (checked 2026-11-30,
  Claude Code ~v2.1.33x; sources linked from the README):
  (1) `AGENTS.md` is read natively since v2.1.277 through the built-in
  `cc-plugin-agents-md@builtin` plugin, but with the default
  `claude-md-or-agents-md` setting only when no `CLAUDE.md`/`CLAUDE.local.md`
  exists in the working directory or above it, and some sessions cannot read
  it directly at all — the documented always-works fallback is a `CLAUDE.md`
  containing the `@AGENTS.md` import (never read twice).
  (https://code.claude.com/docs/en/memory)
  (2) `.agents/skills` is NOT discovered: project skills are read only from
  `.claude/skills/<name>/SKILL.md`; a symlinked skill-folder ENTRY inside a
  skills directory is documented-supported, while the support level for the
  `.claude/skills` directory itself being a symlink is NOT documented.
  (https://code.claude.com/docs/en/skills,
  https://code.claude.com/docs/en/claude-directory)
  Adaptations, preserving existing files/directories/links:
  `setup.sh` (full and every curated profile; not `opencode`-only) creates
  `.claude/skills` as a RELATIVE symlink `../.agents/skills` to the same
  linked skills dir the profile maintains, so profile switches and
  full↔curated conversions are reflected through the link without touching
  it; in `full` mode the link is attached only when the whole-dir `.agents`
  link is agent-brains' own (a foreign real dir or foreign symlink is never
  adopted). The surface is optional to setup, so conflicts warn-and-preserve
  instead of failing: a foreign symlink or real file/directory at
  `.claude/skills` (or a `.claude` that is a file) is preserved and
  reported. `.claude/skills` joins `.gitignore` via the existing idempotent
  helper. `scaffold.sh` creates `templates/CLAUDE.md` → `CLAUDE.md`
  (containing exactly `@AGENTS.md`) only when absent and only when
  `AGENTS.md` is a regular file; an existing `CLAUDE.md` is never modified.
  `unlink.sh` removes `.claude/skills` with the `agents` scope ONLY when it
  is the minted link: ownership is matched on the exact relative target
  textually, because a resolve-based comparison cannot normalize a dangling
  link — after `unlink_agents` removed `.agents`, the physical parent
  `<project>/.claude/../.agents` no longer exists and `physical_destination`
  returns the un-normalized path, misjudging our link as foreign
  (reproduced, then fixed). `.claude/` is removed only when left empty.
  Tests: 77 fixture tests in `tests/setup-unlink.test.ts` (curated
  and full linking with resolution checks; second run no-op; profile switch
  and curated→full reflected through the untouched link; real dir/file at
  `.claude/skills` and a real-file `.claude` preserved, with no gitignore
  rule for the preserved real dir; foreign `.claude/skills` symlink
  surviving setup AND unlink; full over a foreign real `.agents` not
  attaching the link; unlink removing the recorded link, `.claude` removed
  when recorded-and-empty and kept with user content; gitignore entry
  exactly once across runs; setup and unlink never traversing a symlinked
  `.claude`; a pre-existing empty `.claude` surviving unlink; user links
  and aliases surviving setup AND unlink without adoption; a setup-created
  link surviving-then-removed across the zero-managed-skills case; the
  gitignore rule following its link; the manifest kept when a recorded link
  changed; the full-mode guard outranking a symlinked `.claude` for the
  ignore decision) and 7 in `tests/scaffold.test.ts` (bash -n; fresh
  scaffold creates AGENTS.md + exact `@AGENTS.md\n` CLAUDE.md; existing
  CLAUDE.md never overwritten; second run keeps a user-edited CLAUDE.md;
  AGENTS.md not a regular file → CLAUDE.md skipped; a dangling CLAUDE.md
  symlink and a CLAUDE.md directory are preserved with nothing written
  through or into them). Ten review rounds added the review regressions
  listed below; the earlier round counts (9 + 14 + 15 + 7 + 7 + 3 + 5 + 4
  + 1 + 5) grew into the current set through renames and supersessions.
  Smoke runs in temporary fixtures against the real repo: `laravel`
  (curated, with pre-existing `.claude/settings.local.json` — preserved;
  second run prints "already linked correctly" and one gitignore entry;
  unlink restores everything but user content) and `full` (67 skills
  reachable through the link; foreign-real-`.agents` full run creates no
  `.claude`; unlink removes link and empty `.claude/`).
  Verification (initial): `bash -n setup.sh unlink.sh scaffold.sh`,
  `npm test` 732/732, `npm run typecheck`, `git diff --check`.  Limits: no authenticated Claude Code session was available — the live
  confirmation that the CLI loads the instructions (AGENTS.md directly or
  via the import) and discovers the skills through the `.claude/skills`
  link is EXPLICITLY PENDING; the README records the docs-verified support
  levels and the fallback (per-skill entry symlinks inside a real
  `.claude/skills/` directory) if discovery skips a linked directory.
  Review round (2026-11-30, six reproduced findings, fixed before commit):
  (P1, setup+unlink) a symlinked `.claude` made setup write into the
  external directory and report success for a link that stayed dangling
  (the relative target resolves from the link's real parent), and made
  unlink remove a pre-existing link from the external directory — both
  scripts now refuse to traverse a symlinked `.claude` (warn-and-preserve)
  before touching `.claude/skills`.
  (P1, scaffold) `copy_if_missing`'s bare `-f` check wrote THROUGH a
  dangling `CLAUDE.md` symlink (creating the target file) and INTO a
  `CLAUDE.md` directory (`CLAUDE.md/CLAUDE.md`) — the CLAUDE.md step now
  creates the file only when the path is truly absent (`-e`/`-L` guard;
  `copy_if_missing` itself is unchanged for the other templates, whose
  same-shaped behavior is pre-existing and outside U12 scope).
  (P2, unlink) the minted relative target alone could not distinguish a
  user's own `../.agents/skills` alias from our link, and a pre-existing
  empty `.claude` was removed without any setup — unlink now requires the
  link to resolve to the surface AND the surface to be attributable to this
  repository (`agents_surface_is_managed`: whole-dir link or curated
  managed links), runs BEFORE `unlink_agents` so the surface is still
  inspectable (an already-removed surface is conservatively preserved), and
  removes `.claude/` only after a managed link was actually removed.
  (P2, setup) `.claude/skills` was added to `.gitignore` even when the path
  was a preserved real directory, hiding user skills from Git
  (`git check-ignore` confirmed) — the rule is now added only when the
  managed link is in place.
  (P2, review-side regression found while fixing) the physical comparison
  replaced the textual one: in `full` mode `link_points_to` resolves
  THROUGH the whole-dir `.agents` symlink, landing in the canonical store,
  and misjudged our own link as foreign on a second run — ownership is now
  `claude_link_points_at_surface`, comparing the link's physical resolution
  against the physically resolved surface in both scripts.
  (P3, README) documented that `.claude/CLAUDE.md` also prevails over
  `AGENTS.md` under the default setting, that the import fallback applies
  to sessions loading the project `CLAUDE.md`, and that `managed-only`
  excludes the project `CLAUDE.md` at launch.
  First-round regressions added: symlinked-`.claude` setup/unlink
  preservation (external content untouched, no gitignore rule), occupied
  `CLAUDE.md` paths (dangling symlink, real directory) creating nothing, a
  pre-existing empty `.claude` surviving unlink, a user alias to local-only
  skills surviving unlink, setup adopting a user alias once the surface is
  managed (superseded by the second round: a found link is never adopted),
  gitignore rule absent for a preserved real `.claude/skills` dir.
  Second review round (2026-12-01, three reproduced findings + one guard
  bypass, all before commit — destination inference replaced by recorded
  provenance): a link's destination alone cannot distinguish what setup
  CREATED from what it FOUND, and both error directions were reproduced —
  (P1) a user's absolute link to the canonical store was accepted by a
  full-mode setup and then REMOVED by unlink, together with a pre-existing
  empty `.claude/`; (P2, inverse) with every profile skill occupied by
  local content and `.agents/workflows` present as a real directory, setup
  installed zero managed skills yet created `.claude/skills`, which unlink
  then classified as foreign and left behind; (P2) the `.claude/skills`
  `.gitignore` rule survived the setup→unlink transition and hid a real
  `.claude/skills/local/SKILL.md` re-created afterwards (`git check-ignore`
  confirmed); (P2, standards) the gitignore update re-derived ownership
  from the filesystem and touched `.claude/skills` THROUGH a symlinked
  `.claude` that the installation step had just refused — in full mode with
  a refused local `.agents` it added the rule anyway.
  Fix: a project-local provenance manifest, `.claude/.agent-brains-manifest`
  (same model as install-global-skills.sh's global manifest): setup records
  only what it CREATED (`.claude/skills`, and `.claude` when it created the
  directory); unlink removes exactly the recorded paths while they are
  still unchanged — the link, the `.gitignore` rule that hides it (removed
  with the link so a re-created real directory stays visible to Git), and
  the recorded `.claude/` when empty — and keeps the manifest whenever a
  recorded path survived the unchanged-guard. A found link pointing at the
  same surface is left in place, unrecorded, and gets no ignore rule; a
  missing manifest means nothing in `.claude` is agent-brains'; the
  `.agents`-surface attribution helper became dead code and was removed.
  The ignore decision now consumes the installation step's outcome
  (`CLAUDE_SKILLS_LINK_OWNED`) instead of re-deriving it, and the manifest
  itself is gitignored when written (a committed manifest must never make
  another user's own link look recorded).
  Review-round regressions added: user absolute link + pre-existing empty
  `.claude` surviving a full setup/unlink cycle; zero-managed-skills setup
  link removed by unlink; gitignore rule removed with its link while
  unrelated and user entries stay; manifest kept when a recorded link
  changed; found alias left unrecorded with no ignore rule through a full
  setup/unlink cycle; refused-full-mode + symlinked `.claude` adding no
  ignore rule.
  progress.md keeps only status, limits and the open gap; this card is the
  detailed record.
  Third review round (2026-12-01, five reproduced findings, all before
  commit — the manifest itself got the same hardening as the links it
  tracks): (P1, standards) setup wrote THROUGH a symlinked
  `.claude/.agent-brains-manifest` into an external file, and a directory
  at that path aborted setup AFTER `.claude/skills` existed, unrecorded —
  the manifest path is now validated (symlink/non-file → refuse) before
  any mutation and the records are written BEFORE the link is created;
  (P1, standards) unlink's `.gitignore` rewrite used a FIXED temp path:
  with `.gitignore.agent-brains-tmp` symlinked to an external file it
  overwrote that file and moved the symlink over `.gitignore` — the temp
  file is now created exclusively via `mktemp` in the same directory, a
  symlinked `.gitignore` is never rewritten, and the unlink side learned
  the same manifest-path guards; (P1, spec) recorded-link verification
  compared PHYSICAL destinations, so an absolute user substitution of the
  recorded link (same destination) was deleted while the original minted
  link, dangling after a manual `.agents` removal, was preserved — the
  manifest now records the EXACT minted target and ownership is verified
  against `readlink`'s raw output: substitutions survive, dangling
  recorded links are removed; (P2, spec) the `.gitignore` rule ownership
  was implicit — unlink removed a pre-existing user rule, and a rule setup
  added survived manual link removal hiding local skills — the rule
  addition is now recorded (`.gitignore .claude/skills`) and cleaned
  exactly when recorded; (P2, spec) the manifest itself showed up as
  untracked in a repository without `.gitignore` — setup now also writes
  the exclusion into `.git/info/exclude` (local-only, never committed,
  git optional, path resolved against the target after `--git-path`
  returned a relative path that would otherwise have hit whatever
  repository the process CWD pointed at — caught while testing).
  `claude_link_points_at_surface` became dead code and was removed from
  both scripts.
  Third-round regressions added: symlinked manifest and directory-at-manifest
  refusing the step with nothing written through or left unrecorded; tmp
  symlink leaving the external file intact with `.gitignore` still a
  regular file; absolute substitution surviving unlink with the manifest
  kept; dangling recorded link removed after manual `.agents` removal; a
  pre-existing rule never recorded and surviving unlink while a recorded
  rule is cleaned without its link; manifest excluded via `.git/info/exclude`
  in a repository without `.gitignore` (setup still never creates one) and
  absent from `git status`.
  progress.md keeps only status, limits and the open gap; this card is the
  detailed record.
  Fourth review round (2026-12-01, five reproduced findings, all before
  commit — the Git write paths and the manifest itself got the refusal
  guards they lacked): (P1, standards) setup appended rules THROUGH a
  symlinked `.gitignore` into an external file — a rewrite unlink then
  refused to clean; the whole gitignore block is now skipped and reported
  for a symlinked `.gitignore` (no entry of any kind is appended through
  it); (P1, standards) unlink's gitignore rewrite also wrote through a
  symlinked `.git/info` directory into an external exclude file —
  `ensure_git_exclude_entry` now resolves `.git/info` physically and
  refuses unless it stays inside the resolved git dir (the same
  physical-containment reasoning the write guard uses for the repo);
  (P2, standards) the mktemp→mv rewrite tightened `.gitignore` from 0644
  to 0600 — the original mode is now captured (BSD and GNU stat) and
  restored on the temp file before the move; (P1, spec) setup appended its
  records to a PRE-EXISTING foreign regular manifest and unlink then
  honored (and deleted) it, and unlink also accepted a symlinked manifest
  setup would refuse — the manifest is now created fresh with a marker
  first line (`# agent-brains manifest`), and BOTH scripts validate it the
  same way before use: regular, non-symlinked, marker-carrying, or nothing
  is read, recorded, removed or deleted; (P2, spec) the local exclusion
  was visible to Git in two cases — a project in a subdirectory (the entry
  is now anchored to the worktree root via `--show-prefix`, e.g.
  `/sub/dir/proj/.claude/.agent-brains-manifest`) and an `info/exclude`
  lacking a final newline (the append is now separator-safe, same rule as
  the `.gitignore` helper); the entry loss with a missing `info/` directory
  is also covered (it is created inside the resolved git dir only).
  Fourth-round regressions added: symlinked `.gitignore` receiving no rules
  with the rest of the install unaffected; symlinked `.git/info` leaving
  the external exclude untouched; `.gitignore` mode preserved through
  setup's append and unlink's rewrite; a foreign regular manifest refusing
  setup, surviving unlink with its content intact; a symlinked manifest at
  unlink refusing removal of a link whose records look ours; the exclude
  entry anchored with the project prefix and absent from `git status` for
  a subdirectory project; newline-safe append into `info/exclude`.
  progress.md keeps only status, limits and the open gap; this card is the
  detailed record.
  Fifth review round (2026-12-01, four reproduced findings, all before
  commit — the exclusion checks follow the manifest validation outcome and
  the rewrite became byte-exact): (P2, standards) setup still hid a
  manifest it had REFUSED — the final exclusion checks probed the path
  with `-f`, which matched a foreign regular file, so `.gitignore` and
  `info/exclude` hid the user's own file (`git check-ignore` confirmed) —
  both checks are now gated on the manifest validation outcome
  (`CLAUDE_MANIFEST_OURS`), never on a path probe; (P3, standards) the
  unlink rewrite modified the user's last line: with no final newline, the
  grep-based filter added one — the rewrite is now byte-exact (awk joins
  the kept lines and restores the original trailing-newline convention);
  (P2, spec) in a LINKED worktree the entry went into the private
  `.git/worktrees/<name>/info/exclude`, which Git does not read — the
  entry now goes to the SHARED exclude via `--git-common-dir` (resolved
  against the target, keeping the relative-path guard), so a worktree's
  manifest is covered too; (P2, spec) a project under a directory with
  gitignore metacharacters (`pkg[web]`) produced an unescaped pattern that
  Git read as a glob — the `--show-prefix` prefix is now escaped as a
  literal path (`*`, `?`, `[`; a lone `]` is already literal).
  `--absolute-git-dir`/`--git-path` were replaced by
  `--git-common-dir` + `--show-prefix`; the worktree-private exclude
  finding subsumed the relative-path containment guard from round 3, which
  is kept.
  Fifth-round regressions added: a refused foreign manifest receiving no
  gitignore rule, no exclude entry and staying check-ignore-clean; a
  linked worktree excluding the manifest through the shared exclude with
  the private one never created; a `pkg[web]` project producing an escaped
  anchored entry and a clean `git status`; a gitignore whose last line
  lacks the newline keeping it through the recorded-rule rewrite (and a
  newline-ending file keeping its trailing newline).
  Sixth review round (2026-12-01, three reproduced findings, all before
  commit — the manifest moved into the Git metadata, removing the entire
  exclusion surface; the rewrite became failure-safe): (P1, standards) the
  rewrite swallowed an awk failure (`|| :`) and moved the temp over
  `.gitignore` anyway — a simulated awk exit 2 left a ZERO-BYTE
  `.gitignore` while reporting the rule removed — the awk status is now
  checked and the replacement happens ONLY after a successful rewrite
  (failure → temp deleted, warning, rule left in place, exit 1);
  (P2, spec) a failed cleanup (simulated mktemp failure) left the rule in
  `.gitignore` but DELETED the manifest, so a second unlink could not
  recognize or remove the rule — a failed cleanup now keeps the manifest
  record pending (the caller marks `keep_manifest`), and a later unlink
  completes it (verified with the broken-awk → working-awk sequence);
  (P2, spec) the shared anchored exclusion hid foreign manifests in OTHER
  worktrees: a user manifest in the main checkout stayed check-ignore
  hidden after a worktree-only setup and unlink — the manifest now lives
  INSIDE the Git metadata (`<git-dir>/agent-brains/manifest`, resolved via
  `--absolute-git-dir`: per-worktree private for linked worktrees, shared
  `.git` for normal repos; `.claude/` fallback only outside Git), which
  Git never scans — no ignore rule, no exclusion entry, no escaping, no
  worktree leak; `ensure_git_exclude_entry` and the manifest gitignore
  rule were deleted wholesale, and the manifest-path guards (marker,
  regular file, non-symlinked) apply identically in both scripts at the
  new location.
  Sixth-round regressions added: a repo project keeping its manifest in
  the Git metadata (marker first line, invisible to `git status`, no
  fallback file); a foreign file at the metadata path refusing setup and
  unlink with its content intact and no link/rule created; a subdirectory
  project keeping the manifest in the repository's Git metadata; a linked
  worktree keeping the manifest in its OWN metadata while the main
  checkout's user manifest stays check-ignore-clean through the worktree's
  setup AND unlink; a metacharacter directory needing no exclusion at all;
  a broken awk leaving the rule and the manifest record in place with the
  second unlink completing the cleanup; no manifest rule in `.gitignore`
  anywhere.
  Seventh review round (2026-12-01, four reproduced findings, all before
  commit — the manifest became per-project and containment-safe): (P1,
  standards) with `.git/agent-brains` symlinked to an external directory,
  setup wrote the manifest outside the repository — the guard only checked
  the final file; BOTH scripts now require the manifest's parent directory
  to resolve to itself (`claude_manifest_parent_ok`), refusing to write or
  read through a symlinked parent; (P2, standards) a failed `mv` was still
  reported as success, with the rule kept in `.gitignore`, the manifest
  deleted and "Removed" printed — the replacement is now checked like the
  rewrite (failure → temp deleted, warning, rule left, exit 1, record kept
  pending for a retry); (P1, spec) two projects sharing one worktree shared
  the metadata manifest, so unlink in one consumed the other's records —
  the manifest name now carries a hash of the project's own resolved path
  (`manifest-<project-key>`), isolating siblings in the same repository
  and worktree; (P2, spec) after setup outside Git and a later `git init`,
  unlink looked only in the metadata and left the link, the ignore rule and
  the now-visible legacy manifest — unlink now recovers
  `.claude/.agent-brains-manifest` (marker-validated) and completes the
  cleanup, and setup migrates it into the metadata, so neither leaves the
  old file visible in `git status`. The relocation also exposed a subshell
  bug: `CLAUDE_MANIFEST_DIR` was assigned inside a command substitution and
  lost — replaced by `claude_manifest_locate` setting both globals in the
  parent shell.
  Seventh-round regressions added: a symlinked manifest parent refusing
  setup and unlink with the external directory untouched; a failing `mv`
  keeping rule and record for a successful retry; two subdirectory projects
  in one worktree keeping separate manifests with a user alias surviving;
  unlink recovering a pre-git manifest (link, rule and legacy file cleaned,
  no `git status` leftover); setup migrating a pre-git manifest into the
  metadata.
  Eighth review round (2026-12-01, four reproduced findings, all before
  commit — the rollback completes across renames and never replays a
  record): (P2, spec) renaming the checkout changed the absolute-path
  manifest key, so unlink could not find the moved manifest and left the
  link and rule behind — the key is now the project path RELATIVE to its
  worktree root (`rev-parse --show-prefix`), stable when the whole checkout
  moves while still isolating projects in one worktree; (P2, spec) a record
  whose cleanup had succeeded stayed in the manifest, so after the user
  replaced the link with a real directory and re-added the same
  `.gitignore` rule, a second unlink deleted the user's rule — every record
  is now dropped as soon as its cleanup succeeds (`claude_manifest_remove`,
  grep-based so it does not depend on the tool that may have failed), and
  only genuinely pending records keep the manifest; (P2, standards) a
  regular file at `.git/agent-brains` passed the guards and `mkdir` aborted
  setup AFTER `.opencode` and `.agents` were written — a non-directory at
  the manifest path is now reported and the Claude step skipped, with the
  rest of the run completing; (P3, standards) a failed `mv` left the record
  for a retry but unlink still printed `Done!` and exited 0, contradicting
  the recorded behavior — unlink now tracks real cleanup failures and exits
  1 without `Done!`, while a user-changed recorded path stays a non-error
  preservation.
  Eighth-round regressions added: unlink after renaming the checkout; a
  re-added user rule surviving a second unlink while the preserved link
  record stays; a non-directory manifest path skipped in setup and unlink
  with the rest of the install intact; the two failure paths asserting exit
  1, no `Done!` and the pending record.
  Ninth review round (2026-12-01, one reproduced P2 finding, before commit
  — record and artifact can no longer disagree): the `.gitignore` rule was
  removed BEFORE its manifest record was dropped, so a failure to write the
  manifest (reproduced by failing `mktemp` only for the manifest temp file)
  exited 1 while leaving the record of an already completed removal — a
  rule the user re-added was then deleted by the next unlink. Both the
  link and the rule now write a pending-removal record BEFORE the artifact
  is touched; a failed record write touches nothing (the retry starts from
  the same state), and a failed artifact removal leaves that record
  pending so the cleanup stays retryable. The recorded `.claude/skills`
  link gets the same ordering for the same reason.
  Ninth-round regression added: with only the manifest rewrite failing, the
  first unlink exits 1 with link, rule and records untouched, and the retry
  completes the whole cleanup.
  Tenth review round (2026-12-01, one reproduced P2 finding, before commit
  — an interrupted cleanup is reconciled, never silently completed): a
  SIGTERM (reproduced with a stubbed `rm`/`mv` killing its parent) between
  the round-nine record update and the artifact removal lost the record, so
  the next unlink exited 0, printed `Done!` and left the link or the rule
  behind. A removal is now a two-phase operation recorded in the manifest
  itself: the pending record is replaced by an INTENT (`<record> removing
  <identity>`) before the artifact is touched, and the intent is dropped
  only after the removal succeeds. The identity is the symlink's own
  device:inode or the regular file's checksum:size (an mtime is only
  accurate to the second), so a retry resumes the removal when the
  artifact is still the very object the interrupted attempt described, and
  preserves it — dropping the stale intent with a warning — when it
  changed (the user replaced the link or put the rule back). A removal
  that completed but whose finalization failed is finalized without
  touching anything else.
  Tenth-round regressions added: SIGTERM before the link removal and
  before the rule removal each reconciled by the next unlink; a rule
  re-added after an interruption preserved across two later unlinks; a
  user-replaced link preserved; a completed removal with a failed
  finalization finalized by the retry only.
  Verification (after all ten rounds): `bash -n setup.sh unlink.sh
  scaffold.sh`, `npm test` 775/775, `npm run typecheck`, `git diff
  --check`, plus fixture smoke runs of every reproduced finding against
  the real scripts (all review rounds).

  Setup records ownership before adding the `.claude/skills` ignore rule.
  The read-only manifest regression verifies that setup skips the rule
  when it cannot record ownership and that unlink preserves an identical
  rule later added by the user. Local verification: 776/776 tests,
  typecheck, Bash syntax checks, and `git diff --check`.
  An abrupt interruption between recording ownership and appending the
  rule can still leave a stale ownership record.

## M3 — cleanup and decisions

- [x] **U13 — Stale statements** (F11; completed 2026-11-30).
  `extensions/pi-brain.ts`, `src/pi/pi-agent-runner.ts`,
  `docs/pi-brain/README.md`, `docs/pi-brain/SPIKE.md`.
  Satisfy: headers say "exercised by real runs since 2026-08-21, see SPIKE.md".
  The test count is updated or the hard-coded number is removed. The
  `availableSkills` comment matches the current tree.
  Completed: the extension and runner headers now name the real `/feature`
  runs from 2026-08-21 as historical 0.84.2 evidence while keeping the 1.5.2
  limits explicit (scripted scope, the 2026-11-13 pilot, and the 2026-11-22 →
  2026-11-23 fixture trials, each with its documented limits). SPIKE.md
  records the real-run period separately from the 2026-08-17 spike and
  repeats those baseline limits. The README status row no longer hard-codes a
  test count (the suite has grown past it), and the `availableSkills` comment
  no longer claims legacy loose `.md` files remain — the catalog has none.
  Verification: reference/link check, `git diff --check`.

- [x] **U14 — Empty slug fallback** (F12; completed 2026-11-29, committed in
  `b9e85db`). `src/workflows/feature.ts`,
  `tests/feature-workflow.test.ts`.
  Satisfy: a TITLE whose slug is empty produces `feature-<runId>`, and the
  collision rules of `featureSlug` still apply.
  Tests: an emoji-only title and a CJK-only title.
  Completed together with the artifact-selection fix recorded in
  [progress.md](../../memory/progress.md): `featureSlug` now takes the slug
  base and the ownership marker as separate arguments, and the workflow
  passes `feature-<runId>` as the base when a valid planner TITLE slugifies
  to "" (emoji-only or CJK-only titles), with the same numeric-suffix
  collision rules as ordinary slugs. The ownership identity in the collision
  loop is the request description's marker, never the TITLE's, so the
  fallback cannot re-select a directory the pair-ownership check just
  rejected. Regression tests go through `runFeatureWorkflow`: an emoji-only
  title, a CJK-only title and a collision on the `feature-<runId>` fallback
  name (the pre-existing pair preserved byte for byte, the new plan written
  to `feature-<runId>-2`). Each new test failed against the unfixed code,
  where the empty slug scattered artifacts as `prd-.md`/`tasks-.md` in the
  features root.
  Verification: `npm test` 716/716, `npm run typecheck`, `git diff --check`.
  Review follow-up (2026-11-29): the collision the selection fix introduces
  let resume and `/flow revise` reopen the pre-collision pair — both used the
  PRD-only `findExistingFeatureSlug`, matched the rejected pair's PRD first
  and tripped the tamper check on untouched files. Both callers now locate
  the approved pair by the replayed spec.approved hashes
  (`findApprovedFeatureSlug`) with the marker scan kept as the fallback, so a
  pair whose files really changed still ends needs_human through the
  unchanged refusals. Regressions, both failing before the fix: the collision
  case continued to a resume (`tests/feature-workflow.test.ts`), and a revise
  opening against a marker-matching decoy beside the approved suffixed pair
  (`tests/revise-acceptance.test.ts`). The TITLE-marker fixture was
  strengthened (both pre-existing documents carry the TITLE's marker): the
  first fixture stayed green under a regression to TITLE-based ownership in
  `featureSlug`, the strengthened one fails. Promotion into a genuinely
  ambiguous tree still refuses fail-closed (`locateRepairSlug`), by design.
  Verification: `npm test` 718/718, `npm run typecheck`, `git diff --check`.

- [x] **U15 — `changes_requested` policy** (F13; completed 2026-10-22).
  `src/review.ts`, `tests/unit.test.ts`, `tests/feature-workflow.test.ts`.
  Satisfy: escalate `changes_requested` with zero blocking issues as
  `needs_human` without a fix round; approved reviews with only warnings still
  complete. The selected option is implemented, and one test pins it in each
  direction (approved + warnings, changes_requested + warnings).
  The regression failed before the fix (completed instead of escalated).
  Unit cases cover empty, warning-only and suggestion-only issues at the first
  and last round; the workflow test checks `needs_human`, preserved review and
  exactly one developer/reviewer pass. No runtime schema or resume change.

- [x] **U16 — Measure parent-session skill load** (F14).
  `docs/plans/pi-plugin-adoption-roadmap.md`.
  Coordinate with roadmap C4: measure before S1 deduplication and alongside
  S2 instrumentation. Keep parent discovery distinct from child injection.
  Satisfy: record the number of skills and the total description size that a
  parent Pi session receives after `pi install .`, plus whether profile
  filtering would matter. Investigation only; no code change.
  Completed 2026-10-24 against Pi 0.84.2 in an isolated home, agent dir and
  neutral project. Runtime observation: 64 skills discovered from the installed
  package, 59 rendered in the parent prompt (five `disable-model-invocation`
  exclusions), 17,706 bytes of visible descriptions, a 29,525-byte skills block
  and a 32,236-byte base parent prompt; all 64 came from `pi.skills` with no
  collisions or identical descriptions. Profile projection: `nodejs` would cut
  the block by 62.6%, `full` by only 4.6%, but filtering removes capabilities
  and has no measured quality or cost benefit, so it is not recommended here.
  Child injection remains separate (e.g. `nodejs` planner: 12 rendered skills /
  5,070-byte block); context-file duplication was measured later by S2
  (`context-overlap`: 1 canonical `AGENTS.md`, 2 entries, 220 duplicated
  bytes). Evidence, commands, controlled symlink/copy duplicate checks and
  limits:
  [U16 report](../../../docs/evals/pi-skill-load/U16-2026-10-24.md).
  C4's S1 deduplication is implemented (2026-10-25, uncommitted for review)
  and removed the 220-byte duplication; two review findings
  (first-injection precedence, symlink + `..`) were fixed on 2026-10-26 with
  regressions. Its measured benefit remains open because the single rerun
  cannot separate it from exploration-path variance.
  No runtime, profile or skill changed.
