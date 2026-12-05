/**
 * pi-brain extension entry point.
 *
 * Registers the commands and wires the ports. Everything below the ports is
 * Pi-free and unit-tested; this file plus src/pi/* are the only Pi surface.
 * Typechecked against @earendil-works/pi-coding-agent 1.5.2 (migrated from
 * 0.84.2, 2026-11-12). Runtime-verified on 1.5.2 at scripted scope (SDK smoke
 * + CLI RPC fixtures — see docs/evals/pi-compatibility/PI-1.5.2-2026-11-12.md),
 * by one real-provider/fullscreen-TUI pilot on 2026-11-13 (all phases, ended
 * `needs_human`), and by three fullscreen real-provider trials on disposable
 * Git fixtures (2026-11-22 → 2026-11-23: feature completion, cancel/successor
 * completion, interrupt/resume). Limits: fixture scope only, raw captures
 * archived outside the repository, provider prompt payloads unavailable, and
 * persisted usage excludes revision-session planner usage plus the interrupted
 * developer call;
 * real-project completion and other platforms remain unverified. See the live
 * validation record in .ai/features/post-stop-plan-revision/tasks.md. The
 * 0.84.2 baseline was exercised by real `/feature` runs from 2026-08-21;
 * historical evidence is recorded in docs/pi-brain/SPIKE.md.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { loadConfig } from "../src/config.ts";
import { routeRuntimes } from "../src/composite-agent-runner.ts";
import { detectStack } from "../src/stack.ts";
import { listProfiles, resolveProfile } from "../src/profiles.ts";
import { RealGitService, ShellVerifyRunner } from "../src/shell.ts";
import { acquireRunLock, describeLock, type AcquireResult } from "../src/run-lock.ts";
import { PiHumanInput } from "../src/pi/human-input.ts";
import { blocksFeatureStart, requestFlowStop, type FlowRunStatus } from "../src/pi/flow-stop.ts";
import { PiAgentRunner } from "../src/pi/pi-agent-runner.ts";
import { runFeatureWorkflow } from "../src/workflows/feature.ts";
import { replayRunLog, validateResumePreconditions, hasPatchChanged, askResumeWithChangedDiff, healAlreadyDecided, type Refusal } from "../src/workflows/resume.ts";
import { resumeRevisionRefusal } from "../src/workflows/revise.ts";
import { usageFromEvents } from "../src/usage.ts";
import type { WorkflowEvent } from "../src/ports.ts";
import { RunLog, readRunLog, listRunIds } from "../src/run-log.ts";
import { fmtTokens, fmtCost, fmtDuration, launchRun, renderUsage, startRun, agentStatus } from "../src/run-launcher.ts";
import { runFlowRevise } from "../src/revise-command.ts";
import { describeRevisionPointer, formatRevisionPointers, revisionPointersOf } from "../src/revision-render.ts";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROFILES_DIR = join(PACKAGE_ROOT, "profiles");
const SKILLS_DIR = join(PACKAGE_ROOT, ".agents", "skills");

/**
 * Only directories holding a SKILL.md count: Pi skips loose `.md` files at the
 * root of `.agents/skills/`. The catalog has no loose `.md` entries today, so
 * this is a structural guard rather than a workaround for legacy files.
 */
function availableSkills(): Set<string> {
  if (!existsSync(SKILLS_DIR)) return new Set<string>();
  return new Set(
    readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter(
        (d) =>
          (d.isDirectory() || d.isSymbolicLink()) &&
          existsSync(join(SKILLS_DIR, d.name, "SKILL.md")),
      )
      .map((d) => d.name),
  );
}

/**
 * Pi can be opened anywhere inside a repository. Config, the lock, the git
 * baseline and .ai/ artefacts must all agree on ONE root, or two terminals in
 * different subdirectories will both think they hold the lock.
 */
function repoRootOf(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return cwd; // not a git repo: degrade to the current directory
  }
}

interface ActiveRun {
  runId: string;
  workflow: string;
  phase: string;
  status: FlowRunStatus;
  events: WorkflowEvent[];
  abort: AbortController;
}

export default function piBrain(pi: ExtensionAPI): void {
  let active: ActiveRun | null = null;

  // -- /feature --------------------------------------------------------------
  pi.registerCommand("feature", {
    description: "Plan -> develop -> verify -> independent review, for one feature",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (active && blocksFeatureStart(active.status)) {
        ctx.ui.notify(`pi-brain is already running ${active.workflow} (${active.phase}).`, "warning");
        return;
      }
      const description = args.trim();
      if (description === "") {
        ctx.ui.notify("Usage: /feature <what you want built>", "warning");
        return;
      }

      const cwd = repoRootOf(ctx.cwd);
      const { config, warnings } = loadConfig(cwd);
      for (const warning of warnings) ctx.ui.notify(`pi-brain config: ${warning}`, "warning");
      const runId = `run-${Date.now().toString(36)}`;
      const abort = new AbortController();
      const run: ActiveRun = {
        runId,
        workflow: "feature",
        phase: "starting",
        status: "running",
        events: [],
        abort,
      };

      // Always resolve the LIVE ctx — captured ones go stale in Pi.
      const human = new PiHumanInput(() => ctx, "live");

      // U7 (F5): the lock is acquired BEFORE the agent runtime and the run
      // log, so a refused /feature leaves no file under .pi/pi-brain/runs/.
      // The ordered sequence is Pi-free and unit-tested (tests/run-start.test.ts).
      await startRun({
        run,
        setActive: (next) => {
          active = next;
        },
        acquireLock: () => acquireRunLock(cwd, { runId, workflow: "feature" }),
        createAgents: async () =>
          routeRuntimes(
            await PiAgentRunner.create({
              cwd,
              askUser: (q) => human.askFromChild(q),
              // U8 (F6): the per-agent-event status is a UI effect fired from the
              // runtime's listener during the run — outside the launcher's own
              // guard. `agentStatus` makes it best-effort so a stale ctx cannot
              // interrupt the agent.
              onEvent: agentStatus((text) => human.status(text)),
            }),
            config,
            cwd,
          ),
        openRunLog: () => RunLog.open(cwd, runId),
        onFailure: (failure) => {
          switch (failure.kind) {
            case "lock_error":
              ctx.ui.notify(`pi-brain: cannot create the run lock in ${cwd}/.pi — ${(failure.error as Error).message}`, "error");
              return;
            case "lock_refused":
              // No "run anyway": one writer per repository is an invariant,
              // not a preference. Two agents editing the same tree corrupt
              // each other's work, and the reviewer's evidence along with it.
              ctx.ui.notify(lockRefusal(failure.lock), "warning");
              return;
            case "runtime_error":
              ctx.ui.notify(`pi-brain: could not start the agent runtime — ${(failure.error as Error).message}`, "error");
              return;
          }
        },
        // Run detached: awaiting here would hold Pi's command loop hostage
        // for the whole pipeline and /flow status|log|stop could never
        // answer. The launcher owns the event sink, the outcome event, the
        // status transitions and the lock release — /flow resume uses the
        // same one, and startRun has handed the lock over for good.
        launch: ({ lock, agents, runLog }) => {
          void launchRun(
            {
              run,
              runLog,
              history: (event) => pi.appendEntry("pi-brain.event", event),
              setStatus: (text) => human.status(text),
              notify: (message, level) => ctx.ui.notify(message, level),
              bell: () => {
                if (config.notifications.bell) process.stdout.write("\x07"); // terminal bell
              },
              lock,
            },
            (events) =>
              runFeatureWorkflow(
                {
                  cwd,
                  profilesDir: PROFILES_DIR,
                  availableSkills: availableSkills(),
                  config,
                  agents,
                  human,
                  verifier: new ShellVerifyRunner(cwd, { timeoutMs: config.verifyTimeoutMs }),
                  git: new RealGitService(),
                  events,
                  signal: abort.signal,
                },
                description,
                runId,
              ),
          );
          ctx.ui.notify(`pi-brain: ${runId} started — /flow status, /flow log, /flow stop.`);
        },
      });
    },
  });

  // -- /flow -----------------------------------------------------------------
  pi.registerCommand("flow", {
    description: "pi-brain run status: status | log | stop | revise",
    getArgumentCompletions: (prefix: string) => {
      // Subcommand completion (also completes the bare `/flow ` argument).
      const subcommands = [
        { value: "status", label: "status", description: "current phase and run id" },
        { value: "log", label: "log", description: "event trace for this run (persisted)" },
        { value: "log-all", label: "log-all", description: "all persisted runs in this repo" },
        { value: "stop", label: "stop", description: "cancel the active run" },
        { value: "resume", label: "resume", description: "resume an interrupted /feature run" },
        { value: "revise", label: "revise", description: "revise an interrupted/stopped run's approved plan" },
      ];
      // After `revise `, complete the argument with persisted run ids
      // (newest first). The completed value replaces the whole argument text
      // (Pi's completion contract), so items carry the `revise <id>` form.
      const reviseArg = /^revise\s+(\S*)$/.exec(prefix);
      if (reviseArg) {
        try {
          return listRunIds(repoRootOf(process.cwd()))
            .slice(0, 10)
            .map((id) => ({
              value: `revise ${id}`,
              label: id,
              description: "persisted run in this repo",
            }));
        } catch {
          return subcommands; // completions are best-effort UI sugar
        }
      }
      return subcommands;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const [subcommand, ...rest] = trimmed.split(/\s+/);

      // Handle resume separately — it doesn't require an active run
      if (subcommand === "resume") {
        const runId = rest[0];
        if (!runId) {
          ctx.ui.notify("Usage: /flow resume <runId>", "warning");
          return;
        }
        await handleResume(runId, ctx, pi, () => active);
        return;
      }

      // Handle revise separately too — it dispatches without an active run
      // (spec.md §6): the ordering, routing, detached session runner and the
      // successor handoff live in the Pi-free src/revise-command.ts, so the
      // command behavior is exercised by tests with injected fakes.
      if (subcommand === "revise") {
        const runId = rest[0];
        if (!runId) {
          ctx.ui.notify("Usage: /flow revise <runId>", "warning");
          return;
        }
        const cwd = repoRootOf(ctx.cwd);
        const { config, warnings } = loadConfig(cwd);
        for (const warning of warnings) ctx.ui.notify(`pi-brain config: ${warning}`, "warning");
        const human = new PiHumanInput(() => ctx, "live");
        await runFlowRevise({
          cwd,
          runId,
          active: active ? { workflow: active.workflow, status: active.status } : null,
          setActive: (next) => {
            active = next;
          },
          notify: (message, level) => ctx.ui.notify(message, level),
          human,
          createAgents: async () =>
            routeRuntimes(
              await PiAgentRunner.create({
                cwd,
                askUser: (q) => new PiHumanInput(() => ctx, "live").askFromChild(q),
                // U8 (F6): best-effort per-agent-event status, same guard as /feature.
                onEvent: agentStatus((text) => new PiHumanInput(() => ctx, "live").status(text)),
              }),
              config,
              cwd,
            ),
          makeAbort: () => new AbortController(),
          config,
          profilesDir: PROFILES_DIR,
          availableSkills: availableSkills(),
          verifier: new ShellVerifyRunner(cwd, { timeoutMs: config.verifyTimeoutMs }),
          git: new RealGitService(),
          history: (event) => pi.appendEntry("pi-brain.event", event),
          setStatus: (text) => human.status(text),
          bell: () => {
            if (config.notifications.bell) process.stdout.write("\x07"); // terminal bell
          },
        });
        return;
      }

      if (!active) {
        ctx.ui.notify("pi-brain: no run in this session.");
        return;
      }
      switch (subcommand || "status") {
        case "stop": {
          const run = active;
          const decision = requestFlowStop(run, () => run.abort.abort());
          switch (decision.action) {
            case "cancellation_requested":
              ctx.ui.notify("pi-brain: cancellation requested; waiting for the workflow to finish…", "warning");
              return;
            case "cancellation_in_progress":
              ctx.ui.notify("pi-brain: cancellation is already in progress.", "warning");
              return;
            case "already_finished":
              ctx.ui.notify(
                `pi-brain: run ${active.runId} is already terminated (${decision.status}); there is nothing to cancel.`,
                "info",
              );
              return;
            case "no_run":
              ctx.ui.notify("pi-brain: no run in this session.");
              return;
          }
        }
        case "log": {
          // Read from the persisted run log (survives scrolling/crashes), not
          // from the in-memory buffer.
          const events = readRunLog(repoRootOf(ctx.cwd), active.runId);
          ctx.ui.notify(
            events.length > 0
              ? events.map(describe).join("\n")
              : active.events.map(describe).join("\n") || "(no events yet)",
          );
          return;
        }
        case "log-all": {
          // Every persisted run in this repo, newest first, one summary line each.
          const root = repoRootOf(ctx.cwd);
          const ids = listRunIds(root);
          if (ids.length === 0) {
            ctx.ui.notify("pi-brain: no persisted runs in this repo.");
            return;
          }
          const lines: string[] = [];
          for (const id of ids) {
            const events = readRunLog(root, id);
            const outcome = events.find((e): e is Extract<WorkflowEvent, { type: "workflow.outcome" }> => e.type === "workflow.outcome");
            const lastReview = [...events]
              .reverse()
              .find((e): e is Extract<WorkflowEvent, { type: "review.completed" }> => e.type === "review.completed");
            // Revision pointers (spec.md §16 rule 6): rendering only. A middle
            // run of a chain shows both; the successor reference can appear
            // while its launch is still incomplete (§9 B7a).
            const pointers = formatRevisionPointers(revisionPointersOf(events));
            lines.push(
              [
                id,
                outcome
                  ? `outcome=${outcome.status}${outcome.reason ? ` (${outcome.reason.slice(0, 80)})` : ""}`
                  : lastReview
                    ? `last=${lastReview.verdict}`
                    : "in-progress-or-interrupted",
                pointers,
              ]
                .filter(Boolean)
                .join("  "),
            );
          }
          ctx.ui.notify(lines.join("\n"));
          return;
        }
        default: {
          // Live usage folded from agent.completed events (per-call deltas),
          // with the same folding the workflow and resume use (S2).
          const agentDone = active.events.filter(
            (e): e is Extract<WorkflowEvent, { type: "agent.completed" }> => e.type === "agent.completed",
          );
          const usageLine = renderUsage(usageFromEvents(agentDone));
          ctx.ui.notify(
            [
              `pi-brain ${active.workflow} [${active.status}] phase=${active.phase} run=${active.runId}`,
              usageLine,
            ]
              .filter(Boolean)
              .join("\n"),
          );
        }
      }
    },
  });

  // -- /flow resume helper --------------------------------------------------
  async function handleResume(
    runId: string,
    ctx: ExtensionCommandContext,
    pi: ExtensionAPI,
    getActive: () => ActiveRun | null,
  ): Promise<void> {
    const cwd = repoRootOf(ctx.cwd);
    const events = readRunLog(cwd, runId);
    if (events.length === 0) {
      ctx.ui.notify(`pi-brain: unknown run ${runId}`, "warning");
      return;
    }

    // The revision lifecycle gate (spec.md §16 rule 3): an open, approved or
    // incompletely-launched revision blocks ordinary resume BEFORE any other
    // check, replay or lock acquisition. Fail-closed, with the repair
    // guidance in the message.
    const revisionRefusal = resumeRevisionRefusal(events, cwd);
    if (revisionRefusal) {
      ctx.ui.notify(`pi-brain: cannot resume ${runId} — ${revisionRefusal.message}`, "warning");
      return;
    }

    const { config, warnings } = loadConfig(cwd);
    for (const warning of warnings) ctx.ui.notify(`pi-brain config: ${warning}`, "warning");

    // Replay the log to get resume state or refusal
    const replay = replayRunLog(events, { maxReviewRounds: config.maxReviewRounds });
    if (!replay.ok) {
      if (replay.refusal.type === "already_decided") {
        // The last review already decided the run; only the outcome events
        // were lost to the crash. Heal the audit trail deterministically —
        // no agent runs, nothing to resume. The same shared heal backs
        // /flow revise (spec.md §5 heal-first row).
        healAlreadyDecided(cwd, runId, replay.refusal);
        ctx.ui.notify(
          `pi-brain: ${runId} had already been ${replay.refusal.status === "completed" ? "approved" : "escalated to a human"} before the interruption — outcome recorded, nothing to resume.`,
          "info",
        );
        return;
      }
      ctx.ui.notify(`pi-brain: cannot resume ${runId} — ${refusalMessage(replay.refusal)}`, "warning");
      return;
    }

    const state = replay.state;

    // Check if there's already an active run
    const currentRun = getActive();
    if (currentRun && blocksFeatureStart(currentRun.status)) {
      ctx.ui.notify("pi-brain: another run is active in this session. Use /flow stop first.", "warning");
      return;
    }

    const abort = new AbortController();

    // Replay guarantees events[0] is workflow.started; description and the
    // original baseline are what the artifacts lookup and diff reconstruction
    // hang on — without them the resume cannot be honest.
    const started = events[0] as Extract<WorkflowEvent, { type: "workflow.started" }>;
    const description = started.description;
    if (!description) {
      ctx.ui.notify(`pi-brain: cannot resume ${runId} — missing description in log`, "warning");
      return;
    }
    if (!started.baseline) {
      ctx.ui.notify(`pi-brain: cannot resume ${runId} — missing baseline in log (old format)`, "warning");
      return;
    }

    // diffSince consumes only repoRoot and baseCommit; branch/headSha are
    // informational and the original values were never persisted. The
    // repository-state digest (U3) is replayed verbatim: the resumed run must
    // compare against the ORIGINAL digest, never take a fresh baseline. Logs
    // without it resume without the repository-state check (with a notice).
    const baseline = {
      repoRoot: cwd,
      branch: "resumed",
      headSha: "unknown",
      baseCommit: started.baseline,
      ...(started.ignoreRulesDigest !== undefined
        ? { ignoreRulesDigest: started.ignoreRulesDigest }
        : {}),
      ...(started.repoStateDigest !== undefined
        ? { repoStateDigest: started.repoStateDigest }
        : {}),
    };

    // Validate preconditions
    const preconditionFailure = await validateResumePreconditions({
      cwd,
      description,
      git: new RealGitService(),
      baseline,
    });
    if (preconditionFailure) {
      ctx.ui.notify(`pi-brain: cannot resume ${runId} — ${refusalMessage(preconditionFailure)}`, "warning");
      return;
    }

    // Acquire lock
    let lock;
    try {
      lock = acquireRunLock(cwd, { runId, workflow: "feature" });
    } catch (err) {
      ctx.ui.notify(`pi-brain: cannot create the run lock in ${cwd}/.pi — ${(err as Error).message}`, "error");
      return;
    }
    if (!lock.ok) {
      ctx.ui.notify(lockRefusal(lock), "warning");
      return;
    }

    // From here to the detached runner, ANY throw (git failure, dialog
    // error, runtime creation) must release the lock — otherwise it stays
    // held by a live pid until this terminal closes, blocking the repo.
    let agents;
    try {
      // Check for changed diff if resuming at review phase
      if (state.phase.startsWith("review #") && state.interruptedPatchSha) {
        const git = new RealGitService();
        const diff = await git.diffSince(baseline);
        if (hasPatchChanged(diff.patch, state.interruptedPatchSha)) {
          const human = new PiHumanInput(() => ctx, "live");
          const shouldResume = await askResumeWithChangedDiff(human);
          if (!shouldResume) {
            ctx.ui.notify(`pi-brain: resume aborted by user`, "warning");
            lock.release();
            return;
          }
        }
      }

      agents = routeRuntimes(
        await PiAgentRunner.create({
          cwd,
          askUser: (q) => new PiHumanInput(() => ctx, "live").askFromChild(q),
          // U8 (F6): best-effort per-agent-event status, same guard as /feature.
          onEvent: agentStatus((text) => new PiHumanInput(() => ctx, "live").status(text)),
        }),
        config,
        cwd,
      );
    } catch (err) {
      lock.release();
      ctx.ui.notify(`pi-brain: could not resume ${runId} — ${(err as Error).message}`, "error");
      return;
    }

    const human = new PiHumanInput(() => ctx, "live");

    // Open the audit log only once every refusal path is past: a refused
    // resume must not append anything to the run's log.
    const runLog = RunLog.open(cwd, runId);

    // Set up the active run
    const run: ActiveRun = {
      runId,
      workflow: "feature",
      phase: state.phase,
      status: "running",
      events: [],
      abort,
    };
    (active as ActiveRun) = run;

    // Run detached, through the same launcher as /feature: the event sink,
    // the outcome emission, the status transitions and the lock release
    // exist once. `resumedPhase` makes workflow.resumed the first new event
    // on disk — synchronously, before the workflow re-enters.
    void launchRun(
      {
        run,
        runLog,
        history: (event) => pi.appendEntry("pi-brain.event", event),
        setStatus: (text) => human.status(text),
        notify: (message, level) => ctx.ui.notify(message, level),
        bell: () => {
          if (config.notifications.bell) process.stdout.write("\x07"); // terminal bell
        },
        lock,
      },
      (events) =>
        runFeatureWorkflow(
          {
            cwd,
            profilesDir: PROFILES_DIR,
            availableSkills: availableSkills(),
            config,
            agents,
            human,
            verifier: new ShellVerifyRunner(cwd, { timeoutMs: config.verifyTimeoutMs }),
            git: new RealGitService(),
            events,
            signal: abort.signal,
          },
          description,
          runId,
          // The persisted baseline is part of the resume state: without it
          // the workflow would re-baseline and hide the interrupted work.
          { ...state, baseline },
        ),
      { resumedPhase: state.phase },
    );
    ctx.ui.notify(`pi-brain: ${runId} resumed from ${state.phase} — /flow status, /flow log, /flow stop.`);
  }

  function refusalMessage(refusal: Refusal): string {
    switch (refusal.type) {
      case "empty_log":
        return "run log not found";
      case "not_feature_workflow":
        return `not a feature workflow (it's ${refusal.workflow})`;
      case "missing_workflow_started":
        return "log missing workflow.started event";
      case "missing_baseline":
        return "log missing baseline (old format, cannot resume)";
      case "corrupt_verify_freeze":
        return "the persisted verify freeze is corrupt (commands/scripts shape or digest mismatch) — cannot safely resume; start a new /feature run";
      case "gate_not_approved":
        return "spec gate was not approved";
      case "terminal_outcome":
        return `run already ended with status: ${refusal.outcome}`;
      case "already_decided":
        return `run already decided (${refusal.status}) — outcome reconstructed instead`;
      case "missing_artifacts":
        return "PRD or tasks files are missing or have wrong marker";
      case "unresolvable_baseline":
        return "baseline commit is no longer accessible";
      default:
        return "unknown refusal";
    }
  }

  // -- /stack ----------------------------------------------------------------
  pi.registerCommand("stack", {
    description: "Show the detected project stack, or inspect a skill profile",
    getArgumentCompletions: () =>
      listProfiles(PROFILES_DIR).map((p) => ({ value: p, label: p, description: "skill profile" })),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const name = args.trim();
      if (name !== "") {
        const resolved = resolveProfile(PROFILES_DIR, name);
        const installed = availableSkills();
        const missing = resolved.skills.filter((s) => !installed.has(s));
        ctx.ui.notify(
          [
            `profile ${name} → ${resolved.skills.length} skills (includes: ${resolved.includes.join(", ")})`,
            resolved.skills.join(", "),
            missing.length > 0 ? `not installed: ${missing.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
        return;
      }
      const stack = detectStack(repoRootOf(ctx.cwd));
      ctx.ui.notify(
        [
          `stack:      ${stack.primary} (${Math.round(stack.confidence * 100)}%)`,
          `frameworks: ${stack.frameworks.join(", ") || "-"}`,
          `evidence:   ${stack.evidence.join("; ") || "-"}`,
          `override:   set "stack" in .pi/pi-brain.json`,
        ].join("\n"),
      );
    },
  });
}

function lockRefusal(lock: Extract<AcquireResult, { ok: false }>): string {
  switch (lock.reason) {
    case "held":
      return (
        `pi-brain: another session already owns this repository — ${describeLock(lock.heldBy)}. ` +
        `Wait for it to finish, or run /flow stop in that terminal.`
      );
    case "held_stale":
      return (
        `pi-brain: ${describeLock(lock.heldBy)} still owns this repository and has held it for a ` +
        `long time. Stop that Pi session first (pid ${lock.heldBy.pid}) — the lock is then taken ` +
        `over automatically. Delete ${lock.lockFile} by hand only if that process no longer exists.`
      );
    case "takeover_in_progress":
      return (
        `pi-brain: another session is claiming this repository's abandoned lock. Try again in a ` +
        `moment; if no other Pi session is running, delete ${lock.markerPath}.`
      );
  }
}

/** Compact token count where an absent counter is "?" (unavailable), not 0. */
function fmtMaybeToken(value: number | undefined): string {
  return value === undefined ? "?" : fmtTokens(value);
}

/**
 * One compact per-call usage line for /flow log (S2): tokens in/out, cache,
 * SDK-exposed cost and elapsed — each only when the call reported it.
 */
function usageSummary(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number; elapsedMs?: number }): string {
  const parts: string[] = [];
  if (usage.input !== undefined || usage.output !== undefined) {
    parts.push(`${fmtMaybeToken(usage.input)} in / ${fmtMaybeToken(usage.output)} out`);
  }
  if (usage.cacheRead !== undefined && usage.cacheRead > 0) parts.push(`r ${fmtTokens(usage.cacheRead)}`);
  if (usage.cacheWrite !== undefined && usage.cacheWrite > 0) parts.push(`w ${fmtTokens(usage.cacheWrite)}`);
  if (usage.cost !== undefined) parts.push(fmtCost(usage.cost));
  if (usage.elapsedMs !== undefined) parts.push(fmtDuration(usage.elapsedMs));
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function describe(event: WorkflowEvent): string {
  // Revision pointers first (spec.md §16 rule 6): a successor's started event
  // and a predecessor's launched event gain the revises=/revised-by= suffix;
  // every other event keeps the rendering below, unchanged.
  const revisionPointer = describeRevisionPointer(event);
  if (revisionPointer !== undefined) return revisionPointer;
  switch (event.type) {
    case "phase.started":
      return `● ${event.phase}`;
    case "agent.started":
      return `  ${event.role} → ${event.model}${event.skills?.length ? ` [${event.skills.join(", ")}]` : ""}`;
    case "agent.completed":
      return `  ${event.role} done${event.usage ? usageSummary(event.usage) : ""}`;
    case "command.completed":
      return `  ${event.exitCode === 0 ? "✓" : "✗"} ${event.command}`;
    case "review.completed":
      return [
        `  review #${event.round}: ${event.verdict}`,
        ...(event.issues && event.issues.length > 0
          ? event.issues.map((i) => `    ${i.id} [${i.severity}] ${i.problem}`)
          : []),
      ].join("\n");
    case "spec.revision.requested":
      return `  plan revision #${event.round} requested: ${event.notes}`;
    case "spec.revision.completed":
      return `  plan revision #${event.round}: completed`;
    case "spec.revision.rejected":
      return `  plan revision #${event.round}: rejected — ${event.reason} (${event.artifactPath})`;
    case "workflow.outcome": {
      const usageLine =
        event.usage && Object.keys(event.usage).length > 0
          ? `\n  tokens: ${Object.entries(event.usage)
              .map(([role, u]) => {
                // Absent is "?" (never measured), not a fabricated zero; the
                // same contract the usage module and /flow status use.
                const parts = [`${role} ${fmtMaybeToken(u?.input)}/${fmtMaybeToken(u?.output)}`];
                if (u?.cacheRead !== undefined) parts.push(`r${fmtTokens(u.cacheRead)}`);
                if (u?.cacheWrite !== undefined) parts.push(`w${fmtTokens(u.cacheWrite)}`);
                if (u?.cost !== undefined) parts.push(fmtCost(u.cost));
                if (u?.elapsedMs !== undefined) parts.push(fmtDuration(u.elapsedMs));
                return parts.join(" ");
              })
              .join(" · ")}`
          : "";
      const reviewLine =
        event.review && event.review.issues.length > 0
          ? `\n  review issues: ${event.review.issues.map((i) => `${i.id}[${i.severity}]`).join(", ")}`
          : "";
      const elapsedLine = event.elapsedMs !== undefined ? `\n  segment elapsed: ${fmtDuration(event.elapsedMs)}` : "";
      return `■ outcome: ${event.status}${event.reason ? ` — ${event.reason}` : ""}${event.summary ? `\n  ${event.summary}` : ""}${usageLine}${reviewLine}${elapsedLine}`;
    }
    default:
      return `  ${event.type}`;
  }
}
