/**
 * Routes each run to the runtime configured for its role. Workflow code keeps
 * depending only on `AgentRunner`; roles without an explicit runtime go to the
 * default (Pi), so existing configurations behave exactly as before.
 */

import type { AgentRunner, AgentRunRequest, AgentRunResult } from "./agent.ts";
import { ClaudeCodeRunner } from "./claude/claude-code-runner.ts";
import type { PiBrainConfig } from "./config.ts";

export type RuntimeId = "pi" | "claude-code";

export class CompositeAgentRunner implements AgentRunner {
  readonly #runners: Partial<Record<RuntimeId, AgentRunner>>;
  readonly #runtimeOf: (role: string) => RuntimeId | undefined;

  constructor(
    runners: Partial<Record<RuntimeId, AgentRunner>> & { pi: AgentRunner },
    runtimeOf: (role: string) => RuntimeId | undefined,
  ) {
    this.#runners = runners;
    this.#runtimeOf = runtimeOf;
  }

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    const id = this.#runtimeOf(request.role) ?? "pi";
    const runner = this.#runners[id];
    if (!runner) return Promise.reject(new Error(`runtime "${id}" is not available for role "${request.role}"`));
    return runner.run(request);
  }
}

/**
 * Wraps the Pi runner so roles configured with `runtime: "claude-code"` run
 * through `claude -p`. With no such role the Pi runner is returned untouched.
 */
export function routeRuntimes<T extends AgentRunner>(pi: T, config: PiBrainConfig, cwd: string): T | CompositeAgentRunner {
  const wanted = Object.values(config.roles).some((r) => r.runtime === "claude-code");
  if (!wanted) return pi;
  return new CompositeAgentRunner(
    { pi, "claude-code": new ClaudeCodeRunner({ cwd }) },
    (role) => config.roles[role]?.runtime,
  );
}
