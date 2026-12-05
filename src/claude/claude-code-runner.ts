/**
 * `AgentRunner` backed by the official Claude Code binary in headless mode
 * (`claude -p`). Pilot scope: READ-ONLY roles with an optional structured
 * result (the reviewer). It never touches the Pi SDK.
 *
 * Policy notes (Anthropic legal-and-compliance, checked 2026-12-04):
 *  - the unmodified `claude` binary is launched with the user's own login;
 *  - no `--bare`, no copied OAuth tokens, no proxy;
 *  - ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are stripped from the child
 *    environment so the subscription login is what actually authenticates.
 */

import { spawn as nodeSpawn } from "node:child_process";

import type { AgentRunner, AgentRunRequest, AgentRunResult } from "../agent.ts";
import type { CallUsageDetail } from "../usage.ts";

/** Built-in Claude Code tools that cannot mutate the repository. */
export const CLAUDE_READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

/** Pi read-only built-ins and their Claude Code equivalents. */
const PI_TO_CLAUDE_TOOL: Record<string, string> = { read: "Read", grep: "Grep", find: "Glob", ls: "Glob" };

/** A request is safe for this runtime when it is explicitly read-only or its tool allowlist cannot mutate. */
export function isReadOnlyRequest(request: AgentRunRequest): boolean {
  if (request.readOnly === true) return true;
  return !!request.tools && request.tools.length > 0 && request.tools.every((t) => t in PI_TO_CLAUDE_TOOL);
}

const NO_QUESTIONS_NOTE =
  "You cannot ask the user questions in this run. Where information is missing, choose the most " +
  "reasonable option, state each assumption explicitly in your output, and continue.";

export const DEFAULT_CLAUDE_TIMEOUT_MS = 15 * 60 * 1000;

export interface SpawnedProcess {
  stdout: AsyncIterable<Buffer | string> | NodeJS.ReadableStream;
  stderr: AsyncIterable<Buffer | string> | NodeJS.ReadableStream;
  stdin: { end(data: string): void };
  on(event: "close", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => SpawnedProcess;

export interface ClaudeCodeRunnerDeps {
  cwd: string;
  /** Executable name or path. Defaults to `claude`. */
  command?: string;
  timeoutMs?: number;
  /** Injected in tests; defaults to `child_process.spawn`. */
  spawn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
}

/** Child environment: the parent's, minus credentials that would bypass the subscription login. */
export function claudeChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

export function claudeToolsFor(request: AgentRunRequest): string[] {
  const mapped = (request.tools ?? []).map((t) => PI_TO_CLAUDE_TOOL[t]).filter((t): t is string => !!t);
  return mapped.length > 0 ? [...new Set(mapped)] : CLAUDE_READ_ONLY_TOOLS;
}

export function buildClaudeArgs(request: AgentRunRequest): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--tools",
    claudeToolsFor(request).join(","),
  ];
  if (request.model?.model) args.push("--model", request.model.model);
  if (request.resultTool) {
    args.push("--json-schema", JSON.stringify(request.resultTool.parameters));
  }
  const context = (request.contextFiles ?? [])
    .map((f) => `# ${f.path}\n\n${f.content}`)
    .join("\n\n---\n\n");
  const system = request.allowHumanInput === false ? context : [context, NO_QUESTIONS_NOTE].filter(Boolean).join("\n\n---\n\n");
  if (system) args.push("--append-system-prompt", system);
  return args;
}

async function collect(stream: AsyncIterable<Buffer | string> | NodeJS.ReadableStream): Promise<string> {
  let out = "";
  for await (const chunk of stream as AsyncIterable<Buffer | string>) out += chunk.toString();
  return out;
}

export function parseClaudeResult(
  role: AgentRunRequest["role"],
  stdout: string,
  elapsedMs: number,
): AgentRunResult {
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("claude -p returned non-JSON output");
  }
  if (parsed.is_error === true || parsed.subtype !== "success") {
    throw new Error(`claude -p failed (${parsed.subtype ?? "unknown"}): ${String(parsed.result ?? "").slice(0, 300)}`);
  }
  const u = parsed.usage ?? {};
  const modelId = parsed.modelUsage ? Object.keys(parsed.modelUsage)[0] : undefined;
  const usage: CallUsageDetail = {
    ...(typeof u.input_tokens === "number" ? { input: u.input_tokens } : {}),
    ...(typeof u.output_tokens === "number" ? { output: u.output_tokens } : {}),
    ...(typeof u.cache_read_input_tokens === "number" ? { cacheRead: u.cache_read_input_tokens } : {}),
    ...(typeof u.cache_creation_input_tokens === "number" ? { cacheWrite: u.cache_creation_input_tokens } : {}),
    ...(typeof parsed.total_cost_usd === "number" ? { cost: parsed.total_cost_usd } : {}),
    elapsedMs: typeof parsed.duration_ms === "number" ? parsed.duration_ms : elapsedMs,
    provider: "claude-code",
    ...(modelId ? { model: modelId } : {}),
  };
  return {
    role,
    text: typeof parsed.result === "string" ? parsed.result : "",
    ...(parsed.structured_output !== undefined ? { structured: parsed.structured_output } : {}),
    usage,
    aborted: false,
  };
}

export class ClaudeCodeRunner implements AgentRunner {
  readonly #deps: ClaudeCodeRunnerDeps;

  constructor(deps: ClaudeCodeRunnerDeps) {
    this.#deps = deps;
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (!isReadOnlyRequest(request)) {
      throw new Error(
        `claude-code runtime supports read-only roles only (pilot); role "${request.role}" is writable`,
      );
    }
    if (request.signal?.aborted) return { role: request.role, text: "", aborted: true };

    const spawnFn = this.#deps.spawn ?? (nodeSpawn as unknown as SpawnFn);
    const started = Date.now();
    const child = spawnFn(this.#deps.command ?? "claude", buildClaudeArgs(request), {
      cwd: request.cwd || this.#deps.cwd,
      env: claudeChildEnv(this.#deps.env ?? process.env),
    });

    let aborted = false;
    let timedOut = false;
    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGTERM");
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, this.#deps.timeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS);

    const closed = new Promise<number | null>((resolve, reject) => {
      child.on("close", resolve);
      child.on("error", reject);
    });
    child.stdin.end(request.prompt);

    try {
      const [stdout, stderr, code] = await Promise.all([collect(child.stdout), collect(child.stderr), closed]);
      if (aborted) return { role: request.role, text: "", aborted: true };
      if (timedOut) throw new Error(`claude -p timed out after ${this.#deps.timeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS}ms`);
      if (code !== 0 && stdout.trim() === "") {
        throw new Error(`claude -p exited with code ${code}: ${stderr.slice(0, 300)}`);
      }
      return parseClaudeResult(request.role, stdout, Date.now() - started);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }
}
