# Pi capability spike

Run this **before** trusting the Pi APIs on a new baseline. The code in
`src/pi/` was originally written against pi.dev docs; the spike script imports
the Pi SDK directly and verifies the primitives it relies on (0.84.2,
2026-08-17) without executing `src/pi/`. Real `/feature` runs have since
exercised the assembled pipeline (see [After the spike](#after-the-spike)).

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi              # then /login for the providers you want
cd ~/dev/personal/agent-brains
pi -e ./spike/spike-extension.ts
> /spike
```

## What it proves

| # | Check | Consequence if it fails |
|---|---|---|
| 0 | **skills actually load from the package** (see below) | every skill-routing check below is meaningless |
| 1 | `pi.registerCommand` — `/spike` runs | nothing works; re-read the extensions docs |
| 2 | `ctx.ui.confirm` from a command handler | no approval gate; workflow needs another UI path |
| 3 | `createAgentSession` with an explicitly chosen model | roles cannot use different models — the whole premise |
| 4 | **child calls `ask_user` → parent TUI answers mid-run** | see below |
| 5 | child events observed via `session.subscribe` | no live status; fall back to phase-level status only |
| 6 | structured output captured by a result tool | reviewer output must be parsed from prose — bad |
| 7 | `skillsOverride` filters skills per child | no per-role skill routing; all roles get everything |
| 8 | `pi.appendEntry` persists state | no crash-tolerant run history |

## Check 0 first — do the skills even load?

`package.json` points the **package** loader at `./.agents/skills`, a directory
that follows the **`.agents/skills` convention**. Those are two different
discovery rule sets in Pi's docs (package: top-level `.md` counts as a skill;
`.agents/skills`: top-level `.md` is skipped). Which one wins for this path is
not settled by the docs.

```bash
pi install .
pi
> /skill:            # tab-complete: are our skills listed?
```

The catalog currently has 67 skill directories containing `SKILL.md` (and no
loose `.md` files at the root); that is a catalog count, not a guaranteed
count of Pi entries. Check the list by name: `designer` and
`product-thinking` now carry `SKILL.md` and must appear like any other skill.
Pi also discovers user-level skills under `~/.agents/skills`, and the
2026-08-17 run saw four collisions where the user copy won and the repository
copy was skipped, so rule those out before attributing a count difference to
`pi.skills`. If skills are missing, or `.agents/workflows/*.md` symlinks show
up as bogus skills, fix the `pi.skills` path before spending time on checks
1–8.

## Step 4 is the risky one

The docs warn: *"captured old contexts go stale — only use the ctx handed to
withSession"*. pi-brain calls `ctx.ui.input()` from inside a custom tool that is
executing deep inside a child `session.prompt()` that may have started minutes
earlier. Two ways this can fail:

- the captured parent `ctx` is stale → throws, or silently does nothing;
- the TUI is blocked while the child run holds the loop → deadlock.

**Fallback, already implemented:** construct `PiHumanInput` with
`mode: "deferred"` (`src/pi/human-input.ts`). Child questions are queued, the
child is told to decide and state its assumption, and the queue is flushed at
the next phase boundary. Costs Scenario E from the spec; costs nothing else.

Change the mode in `extensions/pi-brain.ts` — it is the only place that picks it.

## Also worth checking manually

- **Reviewer read-only.** `tools: ["read","grep","find","ls"]` has no shell, but
  the reviewer needs `git diff`/tests. If that turns out to matter, add a
  `bash_readonly` custom tool with a command allowlist instead of granting
  `bash`.
- **Skill leak.** After check 7, print the child's `systemPrompt` and confirm no
  Laravel skill is listed in an Astro project (spec Scenario B).
- **Usage data.** Look for token/cost fields on `agent_end` / `turn_end`. If Pi
  does not expose them, drop the cost summary — it is explicitly optional.

## Record the result

Append the outcome here (date, Pi version, which checks passed) so the next
session does not have to re-run it blind.

| Date | Pi version | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-08-17 | 0.84.2 | ✅ | | | | | | | | | ~57 skills load, no bogus workflow entries. `designer`/`product-thinking` failed YAML (unquoted `: ` in description — fixed). 4 collisions with `~/.agents/skills` (tdd, grill-with-docs, improve-codebase-architecture, vercel-react-best-practices): user-level copies win, repo copies skipped — the two tdd copies *differ*. Restart Pi to confirm the two fixes load. |
| 2026-08-17 | 0.84.2 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | All checks passed. Reached the final line, which only prints if no check threw. **Check 4 passed** — `ctx.ui.input` from inside a custom tool mid-`session.prompt()` works; the `mode: "deferred"` fallback stays available but is not needed. Check 7: filtered child saw only `code-review`, no laravel/astro leak. |

## After the spike

The spike settled the primitives on 0.84.2 (2026-08-17). Real `/feature` runs
then exercised the assembled pipeline from 2026-08-21: approval gates,
`ask_user` mid-run, review rounds, classified warnings, and the owned run-state
log persisted and read back via `/flow log` (2026-08-21 → 2026-08-23). The
field validation of that run-state log is recorded in [IDEAS.md](./IDEAS.md).

These runs are historical evidence on 0.84.2, not validation of the current
1.5.2 baseline. On 1.5.2, scripted-scope evidence (SDK smoke and isolated CLI
RPC fixtures) is complemented by two live periods: one real-provider/fullscreen
TUI pilot on 2026-11-13 (all phases, ended `needs_human`) and three fullscreen
real-provider trials on disposable Git fixtures on 2026-11-22 → 2026-11-23
(feature completion, cancel/successor completion, interrupt/resume). The
trials' limits stay explicit: fixture scope only, raw PTY/JSONL captures
archived outside this repository, provider prompt payloads unavailable, and
persisted usage missing revision-session planner usage plus the interrupted
developer call. Real-project completion, fix loops and other platforms remain
unobserved. See
[PI-1.5.2-2026-11-12.md](../evals/pi-compatibility/PI-1.5.2-2026-11-12.md),
[REAL-TUI-2026-11-13.md](../evals/pi-compatibility/REAL-TUI-2026-11-13.md) and
the [live validation record](../../.ai/features/post-stop-plan-revision/tasks.md#live-validation-2026-11-22-to-2026-11-23).
