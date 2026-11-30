/**
 * THE ONLY FILE THAT TOUCHES THE PI SDK (with human-input.ts and the extension).
 *
 * Pi ships no stable version pin — everything is confined here so an API change
 * costs one file. Typechecked against @earendil-works/pi-coding-agent 1.5.2
 * (migrated from 0.84.2, 2026-11-12).
 *
 * Runtime status on 1.5.2: scripted scope via the SDK/workflow smoke
 * (`npm run smoke:pi`, loopback responses) and isolated Pi CLI 1.5.2 RPC
 * fixture runs (gate approval, /flow stop, SIGKILL + /flow resume); one
 * real-provider/fullscreen-TUI pilot on 2026-11-13 (all phases, ended
 * `needs_human`); and three fullscreen real-provider trials on disposable Git
 * fixtures (2026-11-22 → 2026-11-23: feature completion, cancel/successor
 * completion, interrupt/resume). Limits: fixture scope, raw captures archived
 * outside the repository, provider prompt payloads unavailable, and persisted
 * usage excludes revision-session planner usage plus the interrupted developer
 * call;
 * real-project completion and other platforms remain unverified. Historical
 * 0.84.2 evidence (the spike and real `/feature` runs from 2026-08-21) is in
 * docs/pi-brain/SPIKE.md; 1.5.2 evidence is in
 * docs/evals/pi-compatibility/PI-1.5.2-2026-11-12.md and the live validation
 * record in .ai/features/post-stop-plan-revision/tasks.md.
 */

import {
  createAgentSession,
  createEditToolDefinition,
  createWriteToolDefinition,
  defineTool,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { AgentRunner, AgentRunRequest, AgentRunResult, ResultToolSpec } from "../agent.ts";
import { dedupeAgentsFiles, type AgentsFileConflict } from "../context-dedup.ts";
import { usageFromAgentEnds, type CallUsageDetail } from "../usage.ts";
import { toTypeBox, type JsonSchemaNode } from "./json-schema.ts";
import {
  ASK_USER_BATCH_PARAMETERS,
  BATCH_ANSWER_HINT,
  parseBatchQuestions,
  renderBatchQuestions,
} from "./ask-user-batch.ts";
import { humanInputToolForRequest } from "./human-input-policy.ts";
import { guardEditOperations, guardWriteOperations } from "../write-guard.ts";

export interface PiAgentRunnerDeps {
  /** Repo root. Also drives session naming and tool path resolution. */
  cwd: string;
  /** Operational trace for the TUI. Never raw model output. */
  onEvent?: (event: {
    runId: string;
    role: string;
    type: string;
    detail?: string;
    /**
     * A whitelist of non-sensitive tool arguments (S2 instrumentation):
     * `path`/`pattern` when the call carries them as strings. Never rendered,
     * never persisted — callers use it to count reads/rereads.
     */
    args?: { path?: string; pattern?: string };
  }) => void;
  /**
   * Bridge for `ask_user` raised from inside a child run. Returning null means
   * "nobody answered" and the child is told to assume and continue.
   * @spike may hit Pi's stale-ctx rule — see SPIKE.md step 4.
   */
  askUser?: (question: {
    question: string;
    reason?: string;
    options?: string[];
  }) => Promise<string | null>;
}

/** Built-in tools that cannot mutate the repository. */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

const NO_ANSWER =
  "The user is not available right now. Pick the most reasonable option, state the " +
  "assumption explicitly in your final report, and continue.";

/**
 * Per-role skill filtering (spec §8.3). `skillsOverride` is a transformer over
 * whatever discovery found, so passing cwd/agentDir here keeps normal
 * discovery working — it is only bypassed when the loader itself is omitted.
 *
 * Exported so the S2 baseline can audit what the loader actually injects
 * (discovered vs routed context) without duplicating this construction.
 *
 * `noExtensions` is a child constraint, not an optimization: once the loader
 * is reloaded (see buildLoadedResourceLoader), a loader without this flag
 * activates every extension registered for the agent dir / project — in
 * production the agent dir registers the pi-brain package, whose
 * `./extensions` would give workflow-owned child sessions the workflow's own
 * commands and extension tools (recursion the workflow never authorized).
 * Children receive context files and router-filtered skills only; prompts and
 * themes stay enabled because they never reach the child's system prompt or
 * its tool allowlist.
 */
export function buildResourceLoader(
  request: Pick<AgentRunRequest, "cwd" | "skills" | "contextFiles">,
): DefaultResourceLoader {
  const wanted = request.skills;
  const extra = request.contextFiles;
  return new DefaultResourceLoader({
    cwd: request.cwd,
    agentDir: getAgentDir(),
    noExtensions: true,
    skillsOverride: (base) => ({
      skills: wanted ? base.skills.filter((s) => wanted.includes(s.name)) : base.skills,
      diagnostics: base.diagnostics,
    }),
    ...(extra
      ? {
          agentsFilesOverride: (base) => {
            const merged = dedupeAgentsFiles(request.cwd, base.agentsFiles, extra);
            warnContextConflicts(merged.conflicts);
            return { agentsFiles: merged.files };
          },
        }
      : {}),
  });
}

/**
 * P1 fix (2026-10-26 review): `createAgentSession()` uses a caller-supplied
 * resource loader AS IS — Pi SDK 0.84.2 reloads only a loader it constructed
 * internally. An unreloaded `DefaultResourceLoader` reports zero agents-files,
 * zero skills and zero extensions, so child sessions built from one ran with
 * no injected context and no skills at all: the loader-level audits were true
 * but measured a component the session never consumed. The loader must be
 * LOADED before the session is created from it. Exported so the offline
 * integration test (tests/pi-session-injection.test.ts) and the eval harness
 * exercise the exact production entry point.
 */
export async function buildLoadedResourceLoader(
  request: Pick<AgentRunRequest, "cwd" | "skills" | "contextFiles">,
): Promise<DefaultResourceLoader> {
  const loader = buildResourceLoader(request);
  await loader.reload();
  return loader;
}

/**
 * S1: a same-path content conflict must not disappear silently. The merge
 * already chose the winner deterministically (explicit injection over
 * discovery); this is the visible half of that contract. Written to stderr so
 * it is visible in the TUI/logs without changing the child prompt.
 */
function warnContextConflicts(conflicts: readonly AgentsFileConflict[]): void {
  for (const conflict of conflicts) {
    const winner =
      conflict.winner === "injected" ? "request.contextFiles content" : "discovered file content";
    const loser =
      conflict.loser === "injected" ? "request.contextFiles content" : "discovered file content";
    process.stderr.write(
      `pi-brain: context conflict for ${conflict.path}: ${winner} wins over ${loser} ` +
        `(sha256 ${conflict.winnerSha256.slice(0, 12)} vs ${conflict.loserSha256.slice(0, 12)}); ` +
        "entries were deduplicated by canonical path.\n",
    );
  }
}

export class PiAgentRunner implements AgentRunner {
  readonly #modelRuntime: ModelRuntime;
  readonly #deps: PiAgentRunnerDeps;

  private constructor(modelRuntime: ModelRuntime, deps: PiAgentRunnerDeps) {
    this.#modelRuntime = modelRuntime;
    this.#deps = deps;
  }

  /** One runtime shared by every child so auth/catalogs resolve once. */
  static async create(deps: PiAgentRunnerDeps): Promise<PiAgentRunner> {
    return new PiAgentRunner(await ModelRuntime.create(), deps);
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (request.signal?.aborted) {
      return { role: request.role, text: "", aborted: true };
    }
    let structured: unknown;

    const customTools: ToolDefinition[] = [];
    if (request.resultTool) {
      customTools.push(
        buildResultTool(request.resultTool, (payload) => {
          structured = payload;
        }),
      );
    }
    const humanInputTool = this.#deps.askUser ? humanInputToolForRequest(request) : null;
    if (humanInputTool !== null) {
      customTools.push(
        humanInputTool === "ask_user_batch"
          ? this.#buildAskUserBatchTool()
          : this.#buildAskUserTool(),
      );
    }
    // U1/F2: writable roles get guarded write/edit definitions. Custom tools
    // override same-named built-ins in the session's tool registry, so the
    // model keeps the exact tools it had and only the filesystem operations
    // gain the repo-root path policy. Read-only roles get nothing, so their
    // allowlist stays read-only.
    customTools.push(...guardedWriteTools(request, this.#deps.cwd));

    // Model resolution can hit the network (auth probes) and the session build
    // can be long. An abort during either arrives as a rejection, and must be
    // reported as a cancellation rather than a failure.
    let session;
    try {
      ({ session } = await createAgentSession({
        cwd: request.cwd,
        sessionManager: SessionManager.inMemory(request.cwd),
        modelRuntime: this.#modelRuntime,
        // P1 fix: load the loader (context files + filtered skills, no
        // extensions) BEFORE the session is created from it — the SDK does
        // not reload a caller-supplied loader.
        resourceLoader: await buildLoadedResourceLoader(request),
        model: await this.#resolveModel(request),
        thinkingLevel: request.model?.thinking,
        customTools,
        tools: resolveTools(request, customTools),
      }));
    } catch (err) {
      if (isAbort(err, request.signal)) return { role: request.role, text: "", aborted: true };
      throw err;
    }

    let usage: CallUsageDetail | undefined;
    // One session.prompt() can end the agent loop more than once (automatic
    // retries, compaction recovery): each agent_end carries the messages of
    // its own execution. Keep every batch and fold them together at the end —
    // replacing per event would retain only the last execution's usage.
    const agentEndBatches: unknown[][] = [];
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        this.#deps.onEvent?.({
          runId: request.runId,
          role: request.role,
          type: "tool",
          detail: event.toolName,
          args: toolTraceArgs(event.args),
        });
      } else if (event.type === "agent_end") {
        // S2: full per-call usage — tokens, cache, SDK-exposed cost and the
        // resolved provider/model — not just input/output. The fold is
        // defensive (untyped SDK payload) and lives in the Pi-free usage
        // module, where it is unit-tested (including multi-agent_end calls).
        agentEndBatches.push(event.messages);
        this.#deps.onEvent?.({ runId: request.runId, role: request.role, type: "agent_end" });
      }
    });

    const onAbort = (): void => void session.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    // The signal may have fired while the session was being created, before the
    // listener existed — adding a listener to an already-aborted signal does
    // nothing, so check once more before spending a single token.
    if (request.signal?.aborted) {
      request.signal.removeEventListener("abort", onAbort);
      session.dispose();
      return { role: request.role, text: "", aborted: true };
    }

    try {
      // S2: wall-clock of the whole agent call — prompt to agent end,
      // tool rounds included. Reported even when usage is undefined (an
      // aborted call still took time).
      const callStartedAt = Date.now();
      try {
        await session.prompt(request.prompt);
      } finally {
        // Fold every agent_end batch of this call (retries included), then
        // add the call's wall-clock. elapsedMs is reported even when no
        // execution exposed any token/cost data.
        usage = { ...(usageFromAgentEnds(agentEndBatches) ?? {}), elapsedMs: Date.now() - callStartedAt };
      }
      return {
        role: request.role,
        text: lastAssistantText(session.messages),
        structured,
        usage,
        aborted: request.signal?.aborted ?? false,
      };
    } catch (err) {
      if (isAbort(err, request.signal)) {
        return { role: request.role, text: "", structured, usage, aborted: true };
      }
      throw err;
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      session.dispose();
    }
  }

  /**
   * A role that names only a provider must still land on that provider — falling
   * back to Pi's default model would silently give the reviewer the developer's
   * model and destroy the independent-review property (spec §5.4).
   */
  async #resolveModel(request: AgentRunRequest) {
    const { provider, model } = request.model ?? {};
    if (!provider && !model) return undefined; // no preference: Pi's default

    if (provider && model) {
      const resolved = this.#modelRuntime.getModel(provider, model);
      if (resolved) return resolved;
      throw new Error(
        `role '${request.role}': model '${provider}/${model}' is unknown to Pi. ` +
          `Check the id, or run /login for that provider.`,
      );
    }

    if (provider) {
      // getModels() is the catalogue; only getAvailable() reflects working auth.
      const usable = await this.#modelRuntime.getAvailable(provider, {
        signal: request.signal,
      });
      const first = usable[0];
      if (first) return first;
      throw new Error(
        `role '${request.role}': provider '${provider}' has no authenticated model. ` +
          `Run /login ${provider}, or set roles.${request.role}.model in the config.`,
      );
    }

    throw new Error(
      `role '${request.role}': model '${model}' was given without a provider. ` +
        `Set roles.${request.role}.provider too.`,
    );
  }

  #buildAskUserTool(): ToolDefinition {
    const askUser = this.#deps.askUser;
    return defineTool({
      name: "ask_user",
      label: "Ask user",
      description:
        "Ask the human ONE question that materially changes product behaviour, " +
        "architecture, scope or compatibility. Exactly one decision per call: a " +
        "short question plus 2-3 concrete options. Additional decisions go in " +
        "separate sequential calls — NEVER batch several questions into one call " +
        "and never embed unnumbered extra questions in the question text. Do NOT " +
        "use this tool for routine implementation choices.",
      parameters: Type.Object({
        question: Type.String({ description: "The question, phrased for a busy human." }),
        reason: Type.Optional(Type.String({ description: "Why the answer changes the outcome." })),
        options: Type.Optional(Type.Array(Type.String())),
      }),
      execute: async (_id, params) => {
        // A malformed call (empty/placeholder question, or degenerate options
        // like bare numbers — the model filling the schema wrongly) must
        // bounce back to the child as a tool error, never reach the user's
        // screen as a garbage dialog.
        const question = (params.question ?? "").trim();
        const options = (params.options ?? []).map((o: unknown) => String(o ?? "").trim());
        const garbage = options.filter((o: string) => !o || /^[0-9.]+$/.test(o));
        if (!question || /^placeholder$/i.test(question) || garbage.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: "ERROR: ask_user was called with an unusable question/options payload " +
                  "(empty/placeholder question, or options that are bare numbers — they look " +
                  "like a schema-filling mistake). Call it again with a concrete question and " +
                  "2-3 meaningful, human-readable option labels, one decision per call.",
              },
            ],
            details: {},
          };
        }
        const answer = await askUser?.(params);
        return { content: [{ type: "text", text: answer ?? NO_ANSWER }], details: {} };
      },
    });
  }

  /**
   * The planner's ONLY ask tool (roadmap F0.1). The structured batch is
   * rendered as one numbered message and routed through the same
   * child-question callback as `ask_user` — with no `options`, so
   * `PiHumanInput.askFromChild` always takes the freeform `input()` path,
   * including for a one-question batch.
   */
  #buildAskUserBatchTool(): ToolDefinition {
    const askUser = this.#deps.askUser;
    return defineTool({
      name: "ask_user_batch",
      label: "Ask user (batch)",
      description:
        "Ask the human about every open product/design decision in ONE call: " +
        "1-6 decisions, each with a short question, 2-3 concrete options, " +
        "a recommendedOption containing the letter A, B or C of the chosen " +
        "option, and a non-empty recommendationReason. The user answers the whole numbered " +
        "list in a single free-form message. Call this once during planning; " +
        "a second call is allowed only when the first answers open a " +
        "genuinely blocking new ambiguity. Never use it for facts " +
        "discoverable in the repository — look those up.",
      parameters: ASK_USER_BATCH_PARAMETERS,
      execute: async (_id, params) => {
        const parsed = parseBatchQuestions(params);
        if (!parsed.ok) {
          return {
            content: [
              {
                type: "text",
                text:
                  `ERROR: ask_user_batch payload rejected: ${parsed.error}. ` +
                  "Call again with 1-6 well-formed decisions.",
              },
            ],
            details: {},
          };
        }
        const answer = await askUser?.({
          question: renderBatchQuestions(parsed.questions),
          reason: BATCH_ANSWER_HINT,
        });
        return { content: [{ type: "text", text: answer ?? NO_ANSWER }], details: {} };
      },
    });
  }
}

/** An abort surfaces as AbortError from the SDK, or simply as a fired signal. */
function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const name = (err as { name?: string } | null)?.name;
  return name === "AbortError";
}

/**
 * Whitelist of non-sensitive tool arguments for the onEvent trace (S2): only
 * string `path`/`pattern` fields pass, never full tool payloads (write/edit
 * args carry file contents) — the trace is for counting reads/rereads.
 */
function toolTraceArgs(args: unknown): { path?: string; pattern?: string } | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { path, pattern } = args as { path?: unknown; pattern?: unknown };
  const next: { path?: string; pattern?: string } = {};
  if (typeof path === "string" && path !== "") next.path = path;
  if (typeof pattern === "string" && pattern !== "") next.pattern = pattern;
  return Object.keys(next).length > 0 ? next : undefined;
}

function buildResultTool(spec: ResultToolSpec, capture: (payload: unknown) => void): ToolDefinition {
  return defineTool({
    name: spec.name,
    label: spec.name,
    description: spec.description,
    parameters: toTypeBox(spec.parameters as JsonSchemaNode),
    execute: async (_id, params) => {
      capture(params);
      return { content: [{ type: "text", text: "recorded" }], details: {} };
    },
  });
}

/**
 * Guarded write/edit tool definitions for writable roles (U1/F2). The session
 * registry keys tools by name and custom tools win over built-ins, so these
 * REPLACE Pi's write/edit: same names, same schemas, same rendering — only the
 * filesystem operations are wrapped by the path policy in `src/write-guard.ts`.
 *
 * Replacement, never grant: an explicit allowlist decides which write-capable
 * tools exist at all, and only the tools it already declares get a guarded
 * replacement (U1 review P1 — the planner declares `read/grep/find/ls`
 * without `readOnly`, so pushing write/edit into its allowlist would silently
 * grant write access before approval). Roles without an allowlist fall back
 * to Pi's defaults (which include write/edit), both guarded. Read-only roles
 * get an empty list and keep the read-only allowlist.
 *
 * The `any` generics mirror the SDK's own `AnyToolDefinition` idiom
 * (`defineTool` returns the same intersection): concrete write/edit
 * definitions are not variance-assignable to the default `ToolDefinition`.
 */
export function guardedWriteTools(
  request: Pick<AgentRunRequest, "readOnly" | "cwd" | "tools">,
  repoRoot: string,
): ToolDefinition<any, any, any>[] {
  if (request.readOnly) return [];
  const allowed = request.tools;
  const guarded: ToolDefinition<any, any, any>[] = [];
  if (allowed === undefined || allowed.includes("write")) {
    guarded.push(createWriteToolDefinition(request.cwd, { operations: guardWriteOperations(repoRoot) }));
  }
  if (allowed === undefined || allowed.includes("edit")) {
    guarded.push(createEditToolDefinition(request.cwd, { operations: guardEditOperations(repoRoot) }));
  }
  return guarded;
}

/**
 * `tools` is an allowlist over built-ins AND custom tools, so custom tool names
 * must be listed explicitly whenever an allowlist is given. Exported so the
 * write-guard tests can build a session exactly the way `run()` does.
 */
export function resolveTools(request: AgentRunRequest, customTools: ToolDefinition[]): string[] | undefined {
  const custom = customTools.map((t) => t.name);
  if (request.readOnly) return [...READ_ONLY_TOOLS, ...custom];
  if (request.tools) return [...request.tools, ...custom];
  return undefined; // Pi's defaults: read, bash, edit, write + custom tools
}

function lastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: string; content?: unknown };
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: string }).type === "text",
      )
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text !== "") return text;
  }
  return "";
}
