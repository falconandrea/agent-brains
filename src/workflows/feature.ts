/**
 * `/feature` — the primary workflow (spec §11).
 *
 * Deterministic orchestration: code decides the transitions, models only do the
 * work. Everything it needs arrives through ports, so the whole thing runs in a
 * unit test with fakes.
 *
 *   discover -> clarify -> spec (hard gate) -> develop -> verify -> review -> loop -> final
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AgentRunner, AgentRunResult } from "../agent.ts";
import type {
  CommandResult,
  GitService,
  HumanInput,
  VerifyRunner,
  WorkflowEventSink,
  GitBaseline,
} from "../ports.ts";
import type { PiBrainConfig } from "../config.ts";
import { roleConfig } from "../config.ts";
import { applyStackOverride, detectStack, LOW_CONFIDENCE, type ProjectStack } from "../stack.ts";
import {
  changedScriptKeys,
  freezeVerifyInputs,
  resolveVerifyCommands,
  type VerifyCommand,
  type VerifyFreeze,
} from "../verify.ts";
import { selectSkills } from "../skill-router.ts";
import { routeContext } from "../context-router.ts";
import { withBestEffortNotify } from "../ui-safe.ts";
import {
  copyUsageTotals,
  foldCallUsage,
  hasUsageData,
  type CallUsageDetail,
  type UsageTotals,
} from "../usage.ts";
import {
  decideNextRound,
  validateReviewResult,
  type ReviewIssue,
  type ReviewResult,
} from "../review.ts";
import {
  REVIEW_TOOL,
  PLANNER_PROMPT,
  PLAN_REVISION_PROMPT,
  DEVELOPER_PROMPT,
  REVIEWER_PROMPT,
} from "./feature-prompts.ts";
import type { WorkflowEvent } from "../ports.ts";
import { runsDir } from "../run-log.ts";

export interface FeatureDeps {
  cwd: string;
  profilesDir: string;
  availableSkills: ReadonlySet<string>;
  config: PiBrainConfig;
  agents: AgentRunner;
  human: HumanInput;
  verifier: VerifyRunner;
  git: GitService;
  events: WorkflowEventSink;
  signal?: AbortSignal;
}

// Re-exported for the callers that historically imported usage types from
// this module (run launcher, extension, resume tests). The shape lives in
// src/usage.ts since S2.
export type { CallUsageDetail, UsageTotals } from "../usage.ts";

/** Cumulative token usage per role over the whole run. */
export type UsageByRole = Partial<Record<string, UsageTotals>>;

export type FeatureOutcome =
  | { status: "completed"; summary: string; files: string[]; review: ReviewResult; usage: UsageByRole }
  | { status: "needs_human"; reason: string; review?: ReviewResult; usage: UsageByRole }
  | { status: "cancelled"; at: string; usage: UsageByRole };

/**
 * State reconstructed by resume mode from a persisted event log.
 * When present, the workflow enters the developer/verify/review loop
 * at the first incomplete phase with seeded counters and usage.
 */
export interface ResumeState {
  /** The phase the run re-enters at ("develop", "fix #N", "verify", or "review #N"). */
  phase: string;
  /** True only when a failed verification event was persisted after the last verify phase. */
  verifyRetryBanked?: boolean;
  /** Reconstructed loop counters from the log. */
  reviewRound: number;
  verifyRetries: number;
  developerRuns: number;
  /** Blocking issues from the last completed review. */
  fixes: ReviewIssue[];
  /** Blocking issue ids from the last completed review, for no-progress detection. */
  previousBlockingIds: Set<string>;
  /** The last review result, if any. */
  lastReview?: ReviewResult;
  /** Cumulative token usage reconstructed from agent.completed events in the log. */
  usage: UsageByRole;
  /** The patch sha recorded when the interrupted review phase started (if applicable). */
  interruptedPatchSha?: string;
  /**
   * Content hashes of the approved PRD/tasks, replayed from the spec.approved
   * event. Absent for logs predating the spec freeze: those resumed runs get
   * no tamper check (documented residual).
   */
  spec?: { prdSha: string; tasksSha: string };
  /**
   * The ORIGINAL git baseline persisted in workflow.started. Without it a
   * resumed run would re-baseline from the current tree and hand the reviewer
   * a diff missing everything the interrupted develop phase wrote.
   */
  baseline?: GitBaseline;
  /**
   * The verification inputs persisted in workflow.started (U2, F1): frozen
   * commands plus the manifest script sections they depend on. Absent for logs
   * predating the freeze: those resumed runs re-resolve verify commands per
   * phase (legacy behavior) and get no script-change check — a one-line
   * notice says so.
   */
  verify?: VerifyFreeze;
  /**
   * Post-stop revision context (spec.md §15), reconstructed FROM THE LOG at
   * every entry into a successor run: `replayRunLog` sets it whenever
   * `workflow.started.revision` is present, and the successor's first launch
   * sets it when building the initial ResumeState (§7 step 7). Ordinary logs
   * never carry the field, so ordinary resumes see it absent and prompts stay
   * byte-identical to today. `runFeatureWorkflow` threads it into the
   * developer and reviewer prompts.
   */
  revision?: { predecessorRunId: string; revision: number; correction: string };
}

/** Built-in tools the developer is allowed: everything except bash. */
export const DEVELOPER_TOOLS = ["read", "grep", "find", "ls", "edit", "write"] as const;

/**
 * In-gate revision budget (spec.md §11 reuses it as the per-revision planner
 * round budget for post-stop revisions too).
 */
export const MAX_PLAN_REVISIONS = 2;

/** sha256 of a file's content; empty string when unreadable. */
const fileSha = (path: string): string => {
  try {
    return createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
  } catch {
    return "";
  }
};

export async function runFeatureWorkflow(
  deps: FeatureDeps,
  description: string,
  runId: string,
  resume?: ResumeState,
): Promise<FeatureOutcome> {
  const { events, config, git } = deps;
  // U8 (F6): the workflow's informational notifications are best-effort — a
  // stale ctx throwing in `human.notify` must never reach the launcher's
  // catch and turn a UI fault into a workflow.failed. The response-requiring
  // interactions (select/input/confirm/editor) stay unwrapped: their errors
  // are control flow (UserDismissedError, aborts) and must propagate.
  const human = withBestEffortNotify(deps.human);

  // --- Phase A: discovery (must happen before workflow.started for resume mode) --
  const stack = await resolveStack(deps);
  // A resumed run MUST keep the ORIGINAL baseline: a fresh snapshot would
  // swallow everything the interrupted develop phase already wrote.
  const baseline = resume?.baseline ?? (await git.baseline(deps.cwd));
  human.notify(`stack: ${stack.primary} (${stack.frameworks.join(", ") || "no framework"})`);

  // U2 (F1): verification inputs are resolved ONCE, here, and frozen for the
  // whole run — commands plus the manifest script sections they run through.
  // The developer has no shell but can edit manifests, so every later verify
  // compares the live scripts against this baseline instead of trusting the
  // tree. Resume replays the persisted freeze: an edited .pi/pi-brain.json
  // cannot rewrite what runs. Logs predating the freeze have none — they keep
  // the legacy per-verify resolution, with a one-line notice below.
  let verifyFreeze: VerifyFreeze | undefined;
  if (resume) {
    verifyFreeze = resume.verify;
    if (resume.verify === undefined) {
      human.notify(
        "pi-brain: run log predates the verify freeze — verify commands are re-resolved and script changes are not checked.",
      );
    }
  } else {
    const frozen = freezeVerifyInputs(deps.cwd, stack, config.verify);
    if (!frozen.ok) {
      // Fail closed: a perimeter that cannot be fully frozen cannot be
      // verified safely. Nothing has run yet and no workflow.started was
      // emitted, so the log holds no partial run to resume.
      return { status: "needs_human", reason: frozen.reason, usage: {} };
    }
    verifyFreeze = frozen.freeze;
  }

  // U3 (F1/F2): repository-state invariant. The write guard refuses `.git/`
  // and the developer has no shell, but detection backstops both: HEAD, every
  // ref, the repository config and the hooks are digested here and re-checked
  // after every developer pass and after verify — any difference ends the run
  // needs_human BEFORE the reviewer is called. A resumed run compares against
  // the ORIGINAL persisted digest, never a fresh baseline; logs that predate
  // the digest resume without this check and are told so (compat only, no
  // protection claimed).
  let baselineRepoState: string | undefined;
  if (resume) {
    baselineRepoState = resume.baseline?.repoStateDigest;
    if (baselineRepoState === undefined) {
      human.notify(
        "pi-brain: run log predates the repository-state digest — the git repository state is not checked for this run.",
      );
    }
  } else {
    try {
      baselineRepoState = await git.repoStateDigest(baseline.repoRoot);
    } catch (err) {
      // Fail closed before anything starts: a run whose git state cannot be
      // read cannot check the invariant, and must not run unprotected. No
      // workflow.started was emitted, so the log holds no partial run.
      return {
        status: "needs_human",
        reason:
          `could not read the git repository state at baseline (${(err as Error).message}) — ` +
          `the repository-state check cannot run. Check that the repository is healthy, then start a new run.`,
        usage: {},
      };
    }
  }

  // In resume mode, workflow.started was already emitted — skip it.
  if (!resume) {
    events.emit({
      type: "workflow.started",
      runId,
      workflow: "feature",
      description,
      stack: { primary: stack.primary, frameworks: stack.frameworks },
      baseline: baseline.baseCommit,
      ...(baseline.ignoreRulesDigest !== undefined
        ? { ignoreRulesDigest: baseline.ignoreRulesDigest }
        : {}),
      ...(baselineRepoState !== undefined ? { repoStateDigest: baselineRepoState } : {}),
      ...(verifyFreeze !== undefined ? { verify: verifyFreeze } : {}),
    });
  }

  // Token accounting (S2): every agent result folds in here and ships with
  // the outcome, whatever way the run ends — tokens, cache, SDK-exposed
  // cost, elapsed and the resolved model, with absent fields meaning "not
  // reported". A usage with no data at all (fake runners, a provider that
  // reports nothing) simply does not add.
  // In resume mode, we seed with reconstructed usage from the log. Copy each
  // role's totals: folding NEW calls mutates the totals object, and the replay
  // state must stay an immutable snapshot of the interrupted run.
  const usage: UsageByRole = resume
    ? Object.fromEntries(
        Object.entries(resume.usage).map(([role, totals]) => [role, copyUsageTotals(totals)]),
      )
    : {};
  const recordUsage = (role: string, u?: CallUsageDetail): void => {
    if (!hasUsageData(u)) return;
    usage[role] = foldCallUsage(usage[role], u);
  };

  // --- Phase A: discovery --------------------------------------------------
  if (!resume) events.emit({ type: "phase.started", runId, phase: "discover" });

  // --- Phase B+C: planner, then hard approval gate -------------------------
  // Skip planner and spec in resume mode - they were already completed.
  let prdPath: string;
  let tasksPath: string;
  let specGuard: { prdSha: string; tasksSha: string } | undefined;
  if (!resume) {
    events.emit({ type: "phase.started", runId, phase: "spec" });
    const planner = selectSkills(deps.profilesDir, stack.primary, "planner", deps.availableSkills);
    const plannerCfg = roleConfig(config, "planner");
    const runPlanner = async (
      prompt: string,
      allowHumanInput?: boolean,
      contextTask = description,
    ): Promise<AgentRunResult> => {
      events.emit({
        type: "agent.started",
        runId,
        role: "planner",
        model: modelLabel(plannerCfg.provider, plannerCfg.model),
        skills: planner.skills,
      });
      const result = await deps.agents.run({
        runId,
        role: "planner",
        cwd: deps.cwd,
        prompt,
        model: plannerCfg,
        skills: planner.skills,
        tools: ["read", "grep", "find", "ls"],
        contextFiles: routeContext({ cwd: deps.cwd, role: "planner", task: contextTask, stack }).files,
        ...(allowHumanInput !== undefined ? { allowHumanInput } : {}),
        signal: deps.signal,
      });
      events.emit({
        type: "agent.completed",
        runId,
        role: "planner",
        // S2: the per-call detail passes through uncoerced — absent fields
        // were not reported; the totals live only on the outcome event.
        ...(hasUsageData(result.usage) ? { usage: result.usage } : {}),
      });
      recordUsage("planner", result.usage);
      return result;
    };

    const plan = await runPlanner(PLANNER_PROMPT({ description, stack }));
    if (plan.aborted || deps.signal?.aborted) return { status: "cancelled", at: "planning", usage };

    // The planner is read-only by design: it returns the documents as text and the
    // orchestrator writes them. Always write this run's output — reusing files
    // left by an earlier, possibly rejected, run would hand the developer a plan
    // the user never approved. The slug comes from the planner's non-empty
    // English TITLE. A rerun of the same request reuses its earlier directory
    // only when BOTH documents on disk still carry the description marker
    // (which also covers reruns whose TITLE gets worded differently): this
    // caller rewrites the pair, so a matching PRD beside a hand-written,
    // foreign or missing tasks document must be left untouched and the
    // collision rules pick a free directory instead.
    const planValidation = validatePlannerOutput(plan.text);
    if (!planValidation.valid) {
      const rejected = persistRejectedPlannerOutput(deps.cwd, runId, plan.text);
      return {
        status: "needs_human",
        reason:
          `${planValidation.message}; the plan cannot be approved safely. ` +
          `${rejected.persisted ? "Rejected planner output saved to" : "Could not save rejected planner output; expected path:"} ${rejected.path}`,
        usage,
      };
    }
    const { title, prd, tasks } = planValidation.value;
    // The directory is named from the TITLE, but its identity is the original
    // request description: the ownership check stays on the description marker
    // even in the `featureSlug` fallback, so a directory the pair check just
    // rejected is never re-selected there. U14: a TITLE of only emoji or CJK
    // characters slugifies to "" — base the directory on `feature-<runId>`
    // with the same collision rules as any ordinary slug.
    const marker = descriptionMarker(description);
    const slug =
      findOwnedFeatureSlug(deps.cwd, description) ??
      featureSlug(deps.cwd, slugify(title) || `feature-${runId}`, marker);
    const featureDir = join(deps.cwd, ".ai", "features", slug);
    prdPath = join(featureDir, `prd-${slug}.md`);
    tasksPath = join(featureDir, `tasks-${slug}.md`);
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(prdPath, `${marker}\n${prd}`, "utf8");
    writeFileSync(tasksPath, `${marker}\n${tasks}`, "utf8");

    const stableTitle = title;
    let revisionRound = 0;
    for (;;) {
      if (revisionRound >= MAX_PLAN_REVISIONS) {
        human.notify(
          `pi-brain: plan revision limit reached (${MAX_PLAN_REVISIONS}/${MAX_PLAN_REVISIONS}). ` +
            "Only Approve and implement or Cancel are available.",
        );
      }
      const action = await human.select({
        message:
          `Plan ready for '${slug}'. Choose an action.\n` +
          `${prdPath}\n${tasksPath}`,
        options: [
          { label: "Approve and implement", value: "approve", description: "Freeze this plan and start the developer." },
          ...(revisionRound < MAX_PLAN_REVISIONS
            ? [{ label: "Revise with notes", value: "revise", description: "Ask the planner to apply one set of notes." }]
            : []),
          { label: "Cancel", value: "cancel", description: "End this run without starting the developer." },
        ],
        defaultValue: "cancel",
      });

      if (action === "approve") {
        // Freeze only the final content: revision artifacts have no hashes in
        // the audit log and cannot activate the post-approval tamper guard.
        specGuard = { prdSha: fileSha(prdPath), tasksSha: fileSha(tasksPath) };
        events.emit({ type: "spec.approved", runId, ...specGuard });
        break;
      }
      if (action !== "revise" || revisionRound >= MAX_PLAN_REVISIONS) {
        return { status: "cancelled", at: "spec approval", usage };
      }

      const notes = (await human.input({
        message: "Describe the changes the planner must apply to this plan:",
        placeholder: "One free-form note; the planner will preserve everything not mentioned.",
      })).trim();
      if (notes === "") {
        human.notify("pi-brain: empty revision notes — no planner call made and no revision round consumed.");
        continue;
      }

      revisionRound += 1;
      events.emit({ type: "spec.revision.requested", runId, round: revisionRound, notes });
      const revisedPlan = await runPlanner(
        PLAN_REVISION_PROMPT({
          description,
          stack,
          title: stableTitle,
          prd: read(prdPath),
          tasks: read(tasksPath),
          notes,
        }),
        false,
        `${description}\n${notes}`,
      );
      if (revisedPlan.aborted || deps.signal?.aborted) {
        return { status: "cancelled", at: "plan revision", usage };
      }

      const revisedValidation = validatePlannerOutput(revisedPlan.text);
      if (!revisedValidation.valid) {
        const rejected = persistRejectedPlannerOutput(deps.cwd, runId, revisedPlan.text);
        events.emit({
          type: "spec.revision.rejected",
          runId,
          round: revisionRound,
          reason: revisedValidation.message,
          artifactPath: rejected.path,
        });
        human.notify(
          `pi-brain: plan revision ${revisionRound}/${MAX_PLAN_REVISIONS} failed — ` +
            `${revisedValidation.message}. Current PRD/tasks were not changed. ` +
            `${rejected.persisted ? "Rejected output saved to" : "Could not save rejected output; expected path:"} ${rejected.path}`,
        );
        continue;
      }

      // The title returned by a revision is deliberately ignored: the original
      // title and slug identify this run's stable feature directory.
      writeFileSync(prdPath, `${marker}\n${revisedValidation.value.prd}`, "utf8");
      writeFileSync(tasksPath, `${marker}\n${revisedValidation.value.tasks}`, "utf8");
      events.emit({ type: "spec.revision.completed", runId, round: revisionRound });
      human.notify(`pi-brain: plan revision ${revisionRound}/${MAX_PLAN_REVISIONS} applied to the same feature artifacts.`);
    }
  } else {
    // In resume mode, re-locate the approved pair. The spec.approved hashes
    // replayed from the log identify it exactly: after a collision the
    // approved pair lives in a suffixed directory while an earlier PRD with
    // the same description marker still exists beside it — a marker scan
    // alone would reopen that rejected pair and trip the tamper guard on
    // untouched files. The marker scan stays as the fallback, so a pair
    // whose files really changed still ends needs_human through the
    // unchanged spec-tamper check, and logs predating the spec freeze (no
    // replayed hashes) keep the marker lookup.
    const slug =
      (resume?.spec ? findApprovedFeatureSlug(deps.cwd, resume.spec) : null) ??
      findExistingFeatureSlug(deps.cwd, description);
    if (!slug) {
      return {
        status: "needs_human",
        reason: "resume: cannot find PRD/tasks files with the description marker",
        usage,
      };
    }
    const featureDir = join(deps.cwd, ".ai", "features", slug);
    prdPath = join(featureDir, `prd-${slug}.md`);
    tasksPath = join(featureDir, `tasks-${slug}.md`);
    // Hashes replayed from the log's spec.approved event; absent for logs
    // predating the freeze (no tamper check for those runs).
    specGuard = resume?.spec;
  }

  // --- Phase D..G: develop / verify / review loop --------------------------
  const developerCfg = roleConfig(config, "developer");
  const reviewerCfg = roleConfig(config, "reviewer");
  if (reviewerCfg.readOnly === false) {
    human.notify("pi-brain: roles.reviewer.readOnly=false is ignored — the reviewer is read-only by design.");
  }
  const devSkills = selectSkills(deps.profilesDir, stack.primary, "developer", deps.availableSkills);
  const revSkills = selectSkills(deps.profilesDir, stack.primary, "reviewer", deps.availableSkills);

  // The task text drives context routing, so include the tasks file: a plan
  // that mentions migrations pulls the schema in even if the one-line request
  // never said "database".
  const taskText = `${description}\n${read(tasksPath)}`;
  // Re-read every round: the developer may have edited the schema or the design
  // system, and the reviewer must not be handed a stale copy alongside a diff
  // that contains the new one.
  const devContext = () =>
    routeContext({ cwd: deps.cwd, role: "developer", task: taskText, stack }).files;
  const reviewContext = () =>
    routeContext({ cwd: deps.cwd, role: "reviewer", task: taskText, stack, maxChars: 20_000 }).files;

  // Two independent budgets: a run that keeps failing its own test suite must
  // not silently burn the review budget and finish without ever being reviewed.
  let reviewRound = resume?.reviewRound ?? 0;
  let verifyRetries = resume?.verifyRetries ?? 0;
  let developerRuns = resume?.developerRuns ?? 0;
  let fixes: ReviewIssue[] = resume?.fixes ?? [];
  let previousBlockingIds = resume?.previousBlockingIds ?? new Set<string>();
  let previousPatch = ""; // Reset on resume: we can't recover the historical patch
  let lastReview: ReviewResult | undefined = resume?.lastReview;
  // Post-stop revision context (§15): present on EVERY pass of a successor
  // run (replayed from the log), absent in ordinary runs — where the two
  // prompts below stay byte-identical to pre-revision output.
  const revision = resume?.revision;

  // Resume re-entry: `entry` names the phase the run re-enters at. It gates
  // ONLY the first loop pass — developer/verify are skipped when the log
  // proves a previous pass already completed them — and is consumed
  // immediately, so every later iteration is the standard
  // develop → verify → review loop. Without the consumption, the name
  // matching below can never align on the second pass and the loop spins
  // forever without ever calling an agent.
  let entry = resume?.phase;
  // A resumed run that re-enters at verify re-observes a failure the original
  // run already counted (and already banked the fix for): that re-observation
  // must not consume a second retry from the budget.
  let resumedVerifyPending = resume?.phase === "verify" && resume.verifyRetryBanked === true;

  const specWasModified = (): boolean =>
    specGuard !== undefined &&
    (fileSha(prdPath) !== specGuard.prdSha || fileSha(tasksPath) !== specGuard.tasksSha);

  const stopForSpecTamper = (): FeatureOutcome => {
    events.emit({ type: "workflow.completed", runId, status: "needs_human" });
    return {
      status: "needs_human",
      reason:
        "the approved PRD/tasks were modified after the gate (content hash mismatch) — " +
        "restore them or re-run /feature",
      review: lastReview,
      usage,
    };
  };

  /**
   * U3 (F1/F2): compare the live repository state against the baseline
   * digest. Returns undefined when the invariant holds (or the run predates
   * the digest); otherwise a terminal needs_human outcome. An unreadable
   * state is a violation: unreadable is never "unchanged".
   */
  const stopForRepoStateChange = async (): Promise<FeatureOutcome | undefined> => {
    if (baselineRepoState === undefined) return undefined; // legacy log: guard off
    let current: string;
    try {
      current = await git.repoStateDigest(baseline.repoRoot);
    } catch (err) {
      events.emit({ type: "workflow.completed", runId, status: "needs_human" });
      return {
        status: "needs_human",
        reason:
          `could not re-read the git repository state (${(err as Error).message}) — ` +
          `treating it as changed. Check that the repository is healthy, then resume or start a new run.`,
        review: lastReview,
        usage,
      };
    }
    if (current === baselineRepoState) return undefined;
    events.emit({ type: "workflow.completed", runId, status: "needs_human" });
    return {
      status: "needs_human",
      reason:
        "the git repository changed during the run (HEAD, a ref, git config or a git hook — e.g. a commit, " +
        "branch, tag or hook edit) — stopping before the reviewer runs. Inspect git reflog and git diff, then " +
        "restore the repository state or start a new run.",
      review: lastReview,
      usage,
    };
  };

  for (;;) {
    if (deps.signal?.aborted) return { status: "cancelled", at: `round ${reviewRound}`, usage };
    const resumeEntry = entry;
    entry = undefined;

    // Spec tamper guard: the PRD/tasks on disk must still hash to what the
    // user approved at the gate. A mutation means some agent (or human) edited
    // the spec the reviewer would judge against — never proceed on it.
    if (specWasModified()) return stopForSpecTamper();

    // developer
    const phaseName = developerRuns === 0 ? "develop" : `fix #${developerRuns}`;
    // On a resumed pass, skip the developer when the entry point is past it
    // (interrupted during verify or review: that work is already on disk).
    if (resumeEntry === undefined || !(resumeEntry === "verify" || resumeEntry.startsWith("review #"))) {
      events.emit({
        type: "phase.started",
        runId,
        phase: phaseName,
      });
      developerRuns += 1;
      events.emit({
        type: "agent.started",
        runId,
        role: "developer",
        model: modelLabel(developerCfg.provider, developerCfg.model),
        skills: devSkills.skills,
      });
      const devRun = await deps.agents.run({
        runId,
        role: "developer",
        cwd: deps.cwd,
        prompt: DEVELOPER_PROMPT({
          prd: read(prdPath),
          tasks: read(tasksPath),
          stack,
          fixes,
          ...(revision !== undefined ? { revision } : {}),
        }),
        model: developerCfg,
        skills: devSkills.skills,
        // No shell for the developer, ever: the no-commit/no-push invariant
        // must be enforced by the tool allowlist, not by the prompt (a real
        // incident showed prompt-only rules get ignored). Test feedback
        // arrives deterministically from the verify phase below.
        tools: [...DEVELOPER_TOOLS],
        contextFiles: devContext(),
        signal: deps.signal,
      });
      events.emit({
        type: "agent.completed",
        runId,
        role: "developer",
        ...(hasUsageData(devRun.usage) ? { usage: devRun.usage } : {}),
      });
      recordUsage("developer", devRun.usage);
      if (devRun.aborted || deps.signal?.aborted) return { status: "cancelled", at: "development", usage };
    }

    // The developer has write access to the repository. Check again before
    // verification/review so a same-round PRD/TASKS mutation cannot become the
    // contract against which the reviewer judges the code.
    if (specWasModified()) return stopForSpecTamper();

    // U3: a developer pass (and, on a resumed pass, the interruption window
    // itself) must not have moved any git state. Checked before verify so no
    // verification command runs on a mutated repository.
    const repoStateAfterDeveloper = await stopForRepoStateChange();
    if (repoStateAfterDeveloper !== undefined) return repoStateAfterDeveloper;

    // deterministic verification BEFORE spending reviewer tokens (§24)
    // On a resumed pass, skip the checks only when re-entering straight at
    // review: the interrupted review round never consumed fresh results, and
    // the diff — not the verify output — is what the reviewer judges.
    let results: CommandResult[] = [];
    if (resumeEntry === undefined || !resumeEntry.startsWith("review #")) {
      // Script-freeze guard (U2, F1): compare the manifest script sections the
      // frozen commands depend on against the baseline taken at run start. A
      // difference means someone rewrote what verify would execute — escalate
      // before a single command runs. Same baseline on start, retry and
      // resume, so a change between rounds is caught too.
      let commands: VerifyCommand[];
      if (verifyFreeze) {
        const changedScripts = changedScriptKeys(deps.cwd, verifyFreeze);
        if (changedScripts.length > 0) {
          events.emit({ type: "workflow.completed", runId, status: "needs_human" });
          return {
            status: "needs_human",
            reason:
              `verify scripts changed since the run started (${changedScripts.join(", ")}) — ` +
              `no verification command was executed. Restore the scripts or start a new run.`,
            usage,
          };
        }
        commands = verifyFreeze.commands;
      } else {
        // Legacy log without a persisted freeze: resolve per verify, as before.
        commands = resolveVerifyCommands(deps.cwd, stack, config.verify);
      }
      events.emit({ type: "phase.started", runId, phase: "verify" });
      results = await deps.verifier.run(commands, deps.signal);
      for (const r of results)
        events.emit({ type: "command.completed", runId, command: r.command, exitCode: r.exitCode });

      // A cancellation that landed mid-verify must not be reinterpreted as a
      // failing check (and spend the retry budget or end as needs_human).
      if (deps.signal?.aborted) return { status: "cancelled", at: "verify", usage };

      const blockingFailures = results.filter(
        (r, i) => r.exitCode !== 0 && (commands[i]?.blocking ?? true),
      );
      events.emit({ type: "verification.completed", runId, passed: blockingFailures.length === 0 });
      if (blockingFailures.length === 0) resumedVerifyPending = false; // only the first observation is free

      // U3: verify executed developer-influenced commands — the repository
      // state must be identical to the baseline before anything (fix round or
      // reviewer) proceeds on this tree. Checked before the retry accounting
      // so a mutated repo never spends budget.
      const repoStateAfterVerify = await stopForRepoStateChange();
      if (repoStateAfterVerify !== undefined) return repoStateAfterVerify;

      if (blockingFailures.length > 0) {
        if (resumedVerifyPending) {
          // This failure was already counted before the crash and its fix was
          // already banked: re-observing it must not double-charge the budget.
          resumedVerifyPending = false;
        } else {
          if (verifyRetries >= config.maxVerifyRetries) {
            return {
              status: "needs_human",
              reason: `verification still failing after ${verifyRetries} developer retries: ${blockingFailures
                .map((f) => f.command)
                .join(", ")}`,
              usage,
            };
          }
          verifyRetries += 1;
        }
        fixes = blockingFailures.map((f, i) => ({
          id: `verify-${verifyRetries}-${i}`,
          severity: "blocking" as const,
          category: "tests" as const,
          problem: `\`${f.command}\` ${
            f.timedOut === true
              ? "timed out (verification timeout)"
              : `exited ${f.exitCode}`
          }:\n${tail(f.output)}`,
        }));
        continue; // back to the developer — the reviewer is NOT called
      }
    }

    // A human can also edit the approved documents while verification runs.
    // Do not let that race reach the reviewer.
    if (specWasModified()) return stopForSpecTamper();

    // review
    reviewRound += 1;
    const diff = await deps.git.diffSince(baseline);
    // diffSince yields while it snapshots the tree. A human (or another
    // process) can mutate the approved documents during that await, so check
    // once more before building the reviewer context.
    if (specWasModified()) return stopForSpecTamper();
    const patchSha = createHash("sha256").update(diff.patch).digest("hex");
    events.emit({ type: "phase.started", runId, phase: `review #${reviewRound}`, patchSha });

    // Deterministic escalation, before a single reviewer token is spent: the
    // reviewer cannot see inside a submodule, so nothing may approve that code.
    if (diff.dirtySubmodules.length > 0) {
      events.emit({ type: "workflow.completed", runId, status: "needs_human" });
      return {
        status: "needs_human",
        reason:
          `dirty submodules (${diff.dirtySubmodules.join(", ")}) — their contents cannot be ` +
          `included in the diff, so no reviewer can see them. Review those by hand.`,
        review: lastReview,
        usage,
      };
    }
    // Ignore-rule evasion: files created under ignore rules added DURING the
    // run are invisible to the snapshot diff — the reviewer must know the
    // rules changed so it can judge whether the change hides work (a legit
    // .gitignore edit is common; concealment is the risk).
    const ignoreRulesChanged = diff.ignoreRulesChanged === true || diff.files.some(
      (f) => f === ".gitignore" || f.endsWith("/.gitignore") || f === ".git/info/exclude",
    );
    if (ignoreRulesChanged) {
      human.notify(
        "pi-brain: ignore rules changed during the run — the reviewer has been told to scrutinize it.",
      );
    }

    events.emit({
      type: "agent.started",
      runId,
      role: "reviewer",
      model: modelLabel(reviewerCfg.provider, reviewerCfg.model),
      skills: revSkills.skills,
    });

    const raw = await deps.agents.run({
      runId,
      role: "reviewer",
      cwd: deps.cwd,
      prompt: REVIEWER_PROMPT({
        prd: read(prdPath),
        tasks: read(tasksPath),
        stack,
        diff: diff.patch,
        files: diff.files,
        verification: results,
        ignoreRulesChanged,
        ...(revision !== undefined ? { revision } : {}),
      }),
      model: reviewerCfg,
      skills: revSkills.skills,
      // Read-only is an INVARIANT of the reviewer role, not a config option:
      // config values are honored everywhere else, but a reviewer that can
      // write cannot be an independent reviewer (and could forge the spec
      // tamper guard).
      readOnly: true,
      resultTool: REVIEW_TOOL,
      contextFiles: reviewContext(),
      signal: deps.signal,
    });
    events.emit({
      type: "agent.completed",
      runId,
      role: "reviewer",
      ...(hasUsageData(raw.usage) ? { usage: raw.usage } : {}),
    });
    recordUsage("reviewer", raw.usage);
    if (raw.aborted || deps.signal?.aborted) return { status: "cancelled", at: `review #${reviewRound}`, usage };
    // The reviewer is read-only, but the human may edit the approved
    // documents while it is running. Do not accept a verdict that was made
    // against one spec and persist an outcome for another.
    if (specWasModified()) return stopForSpecTamper();

    const validated = validateReviewResult(raw.structured);
    if (!validated.ok) {
      // Invalid structured output escalates immediately — no auto-repair
      // attempt (decision recorded against SPEC §34's "repaired/retried
      // once": a reviewer that cannot fill one schema reliably will not fill
      // a repair prompt better, and the human sees the raw errors instead).
      return {
        status: "needs_human",
        reason: `reviewer returned an invalid result: ${validated.errors.join("; ")}`,
        usage,
      };
    }
    lastReview = validated.value;
    events.emit({
      type: "review.completed",
      runId,
      verdict: lastReview.verdict,
      round: reviewRound,
      summary: lastReview.summary,
      files: diff.files,
      issues: lastReview.issues.map((i) => ({
        id: i.id,
        severity: i.severity,
        category: i.category,
        problem: i.problem,
        ...(i.file !== undefined ? { file: i.file } : {}),
        ...(i.line !== undefined ? { line: i.line } : {}),
        ...(i.recommendation !== undefined ? { recommendation: i.recommendation } : {}),
      })),
    });

    const decision = decideNextRound(
      lastReview,
      reviewRound,
      config.maxReviewRounds,
      previousBlockingIds,
      diff.patch !== previousPatch,
    );

    if (decision.action === "complete") {
      events.emit({ type: "workflow.completed", runId, status: "completed" });
      return {
        status: "completed",
        summary: lastReview.summary,
        files: diff.files,
        review: lastReview,
        usage,
      };
    }
    if (decision.action === "escalate") {
      events.emit({ type: "workflow.completed", runId, status: "needs_human" });
      return { status: "needs_human", reason: decision.reason, review: lastReview, usage };
    }

    fixes = decision.issues;
    previousBlockingIds = new Set(decision.issues.map((i) => i.id));
    previousPatch = diff.patch;
  }
}

// ---------------------------------------------------------------------------

async function resolveStack(deps: FeatureDeps): Promise<ProjectStack> {
  const detected = detectStack(deps.cwd);
  if (deps.config.stack) {
    return applyStackOverride(detected, deps.config.stack);
  }
  if (detected.confidence >= LOW_CONFIDENCE) return detected;

  const chosen = await deps.human.select({
    message: `Stack detection is uncertain (${detected.primary}, ${Math.round(detected.confidence * 100)}%). Which profile should I load?`,
    options: ["laravel", "nextjs", "astro", "nodejs", "common"].map((p) => ({
      label: p,
      value: p,
    })),
  });
  return { ...detected, primary: chosen, confidence: 1, evidence: [...detected.evidence, "user choice"] };
}

const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");


const modelLabel = (provider?: string, model?: string): string =>
  `${provider ?? "default"}/${model ?? "default"}`;

const tail = (s: string, lines = 40): string => s.split("\n").slice(-lines).join("\n");

export const DESCRIPTION_MARKER = "<!-- pi-brain:feature ";

export const descriptionMarker = (description: string): string =>
  `${DESCRIPTION_MARKER}${JSON.stringify(description)} -->`;

/**
 * Collision rules for choosing a feature directory. Two different requests
 * can share the first six slug words, and reusing a directory would silently
 * overwrite documents this run does not own, so every candidate whose
 * existing documents do not all start with `marker` gets a numeric suffix,
 * while a pair that is entirely ours is reused. The base comes from the
 * planner TITLE (or `feature-<runId>` when the title slugifies to nothing,
 * U14); `marker` is always the requesting description's marker, never the
 * TITLE's.
 */
export function featureSlug(cwd: string, base: string, marker: string): string {
  for (let n = 1; n < 100; n += 1) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const dir = join(cwd, ".ai", "features", slug);
    // EVERY document we would write must be absent or ours. Checking only the
    // PRD would let a hand-written task file be overwritten.
    const documents = [join(dir, `prd-${slug}.md`), join(dir, `tasks-${slug}.md`)];
    const existing = documents.filter((f) => existsSync(f));
    if (existing.length === 0) return slug; // free
    if (existing.length === documents.length && existing.every((f) => read(f).startsWith(marker))) {
      return slug; // our own earlier run of this same feature
    }
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Locates a request's earlier directory by the description marker on its PRD
 * — even when the planner words the English TITLE differently this time.
 * PRD-only, for callers that only READ the artifacts. Exported for the
 * post-stop revision session (spec.md §7): the predecessor's slug locates the
 * artifacts a revision reads, archives and promotes. A caller that REWRITES
 * the pair must use `findOwnedFeatureSlug` instead, which requires both
 * documents to belong to the request.
 */
export function findExistingFeatureSlug(cwd: string, description: string): string | null {
  const root = join(cwd, ".ai", "features");
  if (!existsSync(root)) return null;
  const marker = descriptionMarker(description);
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    const prd = join(dir, `prd-${entry}.md`);
    if (existsSync(prd) && readFileSync(prd, "utf8").startsWith(marker)) return entry;
  }
  return null;
}

/**
 * `findExistingFeatureSlug` for writers: the entry is returned only when BOTH
 * documents on disk still carry the description marker. runFeatureWorkflow
 * rewrites the pair on reuse, so a matching PRD beside a hand-written,
 * foreign or missing tasks document must make the caller treat the directory
 * as taken (the collision rules of `featureSlug` then pick a fresh directory)
 * instead of silently destroying the rest of the pair.
 */
export function findOwnedFeatureSlug(cwd: string, description: string): string | null {
  const root = join(cwd, ".ai", "features");
  if (!existsSync(root)) return null;
  const marker = descriptionMarker(description);
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    const documents = [join(dir, `prd-${entry}.md`), join(dir, `tasks-${entry}.md`)];
    if (documents.every((f) => existsSync(f) && readFileSync(f, "utf8").startsWith(marker))) {
      return entry;
    }
  }
  return null;
}

/**
 * Locates the directory holding the APPROVED pair by its spec.approved
 * content hashes — precise where the description marker is not: after a
 * collision the approved pair lives in a suffixed directory while an earlier
 * PRD carrying the same description marker still exists beside it, so a
 * marker scan can reopen the rejected pair and misread the tamper check on
 * untouched files. Returns null when no directory's pair hashes to the
 * recorded spec; callers keep their marker-based lookup (and its existing
 * refusals) behind that null, so a pair whose files really changed still
 * ends needs_human.
 */
export function findApprovedFeatureSlug(
  cwd: string,
  spec: { prdSha: string; tasksSha: string },
): string | null {
  const root = join(cwd, ".ai", "features");
  if (!existsSync(root)) return null;
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    const prd = join(dir, `prd-${entry}.md`);
    const tasks = join(dir, `tasks-${entry}.md`);
    if (fileSha(prd) === spec.prdSha && fileSha(tasks) === spec.tasksSha) return entry;
  }
  return null;
}

export function slugify(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 6)
    .join("-");
}

/**
 * Planner returns `## TITLE`, `## PRD` and `## TASKS` sections; split them for
 * writing. Anything before the `## TITLE`/`## PRD` heading (conversational
 * preamble the model was told not to emit) never reaches the artifact files.
 * A missing or empty TITLE yields null for callers that only need parsing. The
 * workflow uses validatePlannerOutput below before writing anything, so missing
 * structure cannot fall back into an approvable plan. A missing TASKS section
 * is returned as an empty string so validation can report that specific failure
 * without inventing an approvable-looking section.
 */
export function splitPlannerOutput(text: string): { title: string | null; prd: string; tasks: string } {
  const titleMatch = /^#{1,3}\s*TITLE\b\s*\n?/im.exec(text);
  const afterTitle = titleMatch ? text.slice(titleMatch.index + titleMatch[0].length) : text;
  const prdStart = /^#{1,3}\s*PRD\b/im.exec(afterTitle);
  const title = titleMatch
    ? afterTitle.slice(0, prdStart?.index ?? afterTitle.length).trim()
    : null;
  const body = prdStart ? afterTitle.slice(prdStart.index) : afterTitle;
  const marker = /^#{1,3}\s*TASKS\b/im;
  const match = marker.exec(body);
  if (!match) {
    return { title, prd: body, tasks: "" };
  }
  return { title, prd: body.slice(0, match.index).trim(), tasks: body.slice(match.index).trim() };
}

export type PlannerOutputValidation =
  | { valid: true; value: { title: string; prd: string; tasks: string } }
  | {
      valid: false;
      reason:
        | "missing_title"
        | "empty_title"
        | "missing_prd"
        | "empty_prd"
        | "missing_tasks"
        | "invalid_order"
        | Extract<TaskListValidation, { valid: false }>["reason"];
      message: string;
    };

const TITLE_SECTION = /^#{1,3}\s*TITLE\b\s*\n?/im;
const PRD_SECTION = /^#{1,3}\s*PRD\b\s*\n?/im;

/** Validate the complete planner contract before any artifact is written. */
export function validatePlannerOutput(text: string): PlannerOutputValidation {
  const parsed = splitPlannerOutput(text);
  const titleMatch = TITLE_SECTION.exec(text);
  const prdMatch = PRD_SECTION.exec(text);
  const tasksMatch = TASKS_SECTION.exec(text);

  if (!titleMatch) {
    return { valid: false, reason: "missing_title", message: "planner TITLE section is missing" };
  }
  if (!prdMatch) {
    return { valid: false, reason: "missing_prd", message: "planner PRD section is missing" };
  }
  if (!tasksMatch) {
    return { valid: false, reason: "missing_tasks", message: "planner TASKS section is missing" };
  }
  if (!(titleMatch.index < prdMatch.index && prdMatch.index < tasksMatch.index)) {
    return {
      valid: false,
      reason: "invalid_order",
      message: "planner sections must be ordered TITLE, PRD, TASKS",
    };
  }

  const title = text.slice(titleMatch.index + titleMatch[0].length, prdMatch.index).trim();
  if (title === "") {
    return { valid: false, reason: "empty_title", message: "planner TITLE section is empty" };
  }

  const prd = text.slice(prdMatch.index + prdMatch[0].length, tasksMatch.index).trim();
  if (prd === "") {
    return { valid: false, reason: "empty_prd", message: "planner PRD section is empty" };
  }

  const taskValidation = validateTaskList(parsed.tasks);
  if (!taskValidation.valid) return taskValidation;

  return { valid: true, value: { title, prd, tasks: parsed.tasks } };
}

export type TaskListValidation =
  | { valid: true; ids: string[] }
  | {
      valid: false;
      reason: "missing_section" | "no_valid_ids" | "placeholder_description" | "duplicate_ids";
      message: string;
    };

const TASKS_SECTION = /^#{1,3}\s*TASKS\b/im;
const LIST_TASK = /^\s*(?:[-*]|\d+[.)])(?:\s+\[(?: |x|X)\])?\s+(?:\*\*)?(T\d+)(?:\*\*)?(?=\s|$|[—:])/i;
const HEADING_TASK = /^\s*#{1,6}\s+(?:\*\*)?(T\d+)(?:\*\*)?(?=\s|$|[—:])/i;
const PLACEHOLDER = /^(?:todo|tbd|placeholder|fill(?:\s+this)?\s+in)(?:\b|$)/i;

/** Ignore Markdown emphasis when deciding whether a task description is a placeholder. */
function normalizePlaceholderDescription(description: string): string {
  return description.replace(/(`{1,3}|\*\*|__|~~|[*_~])/g, "").replace(/\s+/g, " ").trim();
}

/** Validate granular task IDs while tolerating common Markdown list syntax. */
export function validateTaskList(tasks: string): TaskListValidation {
  if (!TASKS_SECTION.test(tasks)) {
    return {
      valid: false,
      reason: "missing_section",
      message: "planner TASKS section is missing",
    };
  }

  const ids: string[] = [];
  let hasPlaceholder = false;
  for (const line of tasks.split(/\r?\n/)) {
    const match = LIST_TASK.exec(line) ?? HEADING_TASK.exec(line);
    if (!match) continue;
    const id = match[1]!.toUpperCase();
    const description = line.slice(match[0].length).trim().replace(/^(?:—|[-:])\s*/, "").trim();
    const normalizedDescription = normalizePlaceholderDescription(description);
    if (!normalizedDescription || PLACEHOLDER.test(normalizedDescription)) hasPlaceholder = true;
    ids.push(id);
  }

  if (hasPlaceholder) {
    return {
      valid: false,
      reason: "placeholder_description",
      message: "planner TASKS section contains a placeholder task description",
    };
  }

  if (ids.length === 0) {
    return {
      valid: false,
      reason: "no_valid_ids",
      message: "planner TASKS section contains no valid granular task IDs",
    };
  }

  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicates.length > 0) {
    return {
      valid: false,
      reason: "duplicate_ids",
      message: `planner TASKS section contains duplicate task IDs: ${duplicates.join(", ")}`,
    };
  }

  return { valid: true, ids };
}

/** A plan must contain at least one stable task id before the human gate. */
export function hasValidTaskList(tasks: string): boolean {
  return validateTaskList(tasks).valid;
}

export const plannerRejectedArtifactPath = (cwd: string, runId: string): string =>
  join(runsDir(cwd), `${runId}.planner-rejected.md`);

export function persistRejectedPlannerOutput(
  cwd: string,
  runId: string,
  text: string,
): { path: string; persisted: boolean } {
  const path = plannerRejectedArtifactPath(cwd, runId);
  try {
    mkdirSync(runsDir(cwd), { recursive: true });
    writeFileSync(path, text, "utf8");
    return { path, persisted: true };
  } catch {
    return { path, persisted: false };
  }
}
