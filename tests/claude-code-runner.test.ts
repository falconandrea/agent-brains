import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

import {
  ClaudeCodeRunner,
  buildClaudeArgs,
  claudeChildEnv,
  type SpawnFn,
} from "../src/claude/claude-code-runner.ts";
import { CompositeAgentRunner } from "../src/composite-agent-runner.ts";
import { FakeAgentRunner, type AgentRunRequest } from "../src/agent.ts";

const request = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  runId: "r1",
  role: "reviewer",
  cwd: "/repo",
  prompt: "review this",
  readOnly: true,
  model: { model: "sonnet" },
  resultTool: { name: "submit_review", description: "d", parameters: { type: "object" } },
  ...over,
});

const OK = JSON.stringify({
  subtype: "success",
  is_error: false,
  result: "done",
  structured_output: { verdict: "approved", summary: "s", issues: [] },
  total_cost_usd: 0.01,
  duration_ms: 1200,
  usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 9 },
  modelUsage: { "claude-sonnet-5-5": {} },
});

function fakeSpawn(stdout: string, code = 0, seen: { args?: string[]; env?: NodeJS.ProcessEnv; stdin?: string } = {}): SpawnFn {
  return (_cmd, args, opts) => {
    seen.args = args;
    seen.env = opts.env;
    const ee = new EventEmitter() as any;
    ee.stdout = Readable.from([stdout]);
    ee.stderr = Readable.from([""]);
    ee.stdin = { end: (d: string) => { seen.stdin = d; setImmediate(() => ee.emit("close", code)); } };
    ee.kill = () => true;
    return ee;
  };
}

test("args are read-only, no-persistence and carry model + schema", () => {
  const args = buildClaudeArgs(request());
  assert.deepEqual(args.slice(0, 3), ["-p", "--output-format", "json"]);
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.ok(args.includes("--json-schema"));
  assert.ok(!args.includes("--bare"));
});

test("API credentials are stripped so the subscription login is used", () => {
  const env = claudeChildEnv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", PATH: "/bin" });
  assert.deepEqual(env, { PATH: "/bin" });
});

test("a successful call maps structured output and usage", async () => {
  const seen: any = {};
  const runner = new ClaudeCodeRunner({ cwd: "/repo", spawn: fakeSpawn(OK, 0, seen) });
  const res = await runner.run(request());
  assert.equal(res.aborted, false);
  assert.deepEqual(res.structured, { verdict: "approved", summary: "s", issues: [] });
  assert.equal(res.usage?.cacheRead, 100);
  assert.equal(res.usage?.cost, 0.01);
  assert.equal(res.usage?.model, "claude-sonnet-5-5");
  assert.equal(seen.stdin, "review this");
});

test("writable roles are refused", async () => {
  const runner = new ClaudeCodeRunner({ cwd: "/repo", spawn: fakeSpawn(OK) });
  await assert.rejects(runner.run(request({ readOnly: false, role: "developer" })), /read-only/);
});

test("error results and non-JSON output reject", async () => {
  const bad = JSON.stringify({ subtype: "error_max_turns", is_error: true, result: "x" });
  await assert.rejects(new ClaudeCodeRunner({ cwd: "/r", spawn: fakeSpawn(bad) }).run(request()), /failed/);
  await assert.rejects(new ClaudeCodeRunner({ cwd: "/r", spawn: fakeSpawn("nope") }).run(request()), /non-JSON/);
});

test("an already-aborted signal never spawns", async () => {
  const ac = new AbortController();
  ac.abort();
  const runner = new ClaudeCodeRunner({ cwd: "/r", spawn: () => { throw new Error("spawned"); } });
  assert.equal((await runner.run(request({ signal: ac.signal }))).aborted, true);
});

test("composite routes by role runtime and defaults to pi", async () => {
  const mk = (tag: string) => new FakeAgentRunner((req) => ({ role: req.role, text: tag, aborted: false }));
  const composite = new CompositeAgentRunner(
    { pi: mk("pi"), "claude-code": mk("claude") },
    (role) => (role === "reviewer" ? "claude-code" : undefined),
  );
  assert.equal((await composite.run(request())).text, "claude");
  assert.equal((await composite.run(request({ role: "developer" }))).text, "pi");
});

import { normalizeConfig, DEFAULT_CONFIG } from "../src/config.ts";

test("config rejects unknown runtimes and claude-code on writable roles", () => {
  const raw = structuredClone(DEFAULT_CONFIG);
  raw.roles.reviewer = { ...raw.roles.reviewer, runtime: "claude-code" };
  raw.roles.developer = { ...raw.roles.developer, runtime: "claude-code" };
  raw.roles.planner = { ...raw.roles.planner, runtime: "bogus" as never };
  const { config, warnings } = normalizeConfig(raw);
  assert.equal(config.roles.reviewer?.runtime, "claude-code");
  assert.equal(config.roles.developer?.runtime, undefined);
  assert.equal(config.roles.planner?.runtime, undefined);
  assert.equal(warnings.length, 2);
});

import { isReadOnlyRequest, claudeToolsFor } from "../src/claude/claude-code-runner.ts";

test("a planner-shaped request (read-only tools, no readOnly flag) is accepted and mapped", async () => {
  const planner = request({ role: "planner", readOnly: undefined, tools: ["read", "grep", "find", "ls"], resultTool: undefined });
  assert.equal(isReadOnlyRequest(planner), true);
  assert.deepEqual(claudeToolsFor(planner), ["Read", "Grep", "Glob"]);
  const args = buildClaudeArgs(planner);
  assert.match(args[args.indexOf("--append-system-prompt") + 1] ?? "", /cannot ask the user questions/);
  const res = await new ClaudeCodeRunner({ cwd: "/r", spawn: fakeSpawn(OK) }).run(planner);
  assert.equal(res.aborted, false);
});

test("a request with a mutating tool is still refused", () => {
  assert.equal(isReadOnlyRequest(request({ readOnly: undefined, tools: ["read", "write"] })), false);
  assert.equal(isReadOnlyRequest(request({ readOnly: undefined, tools: undefined })), false);
});

test("config keeps claude-code on the planner without a readOnly flag", () => {
  const raw = structuredClone(DEFAULT_CONFIG);
  raw.roles.planner = { ...raw.roles.planner, runtime: "claude-code" };
  const { config, warnings } = normalizeConfig(raw);
  assert.equal(config.roles.planner?.runtime, "claude-code");
  assert.equal(warnings.length, 0);
});
