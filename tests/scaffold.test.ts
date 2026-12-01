/**
 * Integration tests for scaffold.sh's Claude Code support (U12): a minimal
 * CLAUDE.md containing only the documented `@AGENTS.md` import is created
 * when absent, and an existing CLAUDE.md is never modified. The script runs
 * against the real repository templates inside a temporary project; no real
 * project is touched.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let workspace: string;

before(() => {
  workspace = mkdtempSync(join(tmpdir(), "agent-brains-scaffold-"));
});

after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

const scaffold = (project: string, input?: string) => {
  const res = spawnSync("bash", [join(ROOT, "scaffold.sh"), project], {
    encoding: "utf8",
    input,
  });
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
};

const newProject = (name: string): string => {
  const p = join(workspace, name);
  mkdirSync(p, { recursive: true });
  return p;
};

/** lstat-based symlink check that treats a missing path as "not a symlink". */
const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

test("scaffold.sh passes bash -n", () => {
  const res = spawnSync("bash", ["-n", join(ROOT, "scaffold.sh")], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
});

test("scaffold creates AGENTS.md and a minimal CLAUDE.md with the @AGENTS.md import", () => {
  const project = newProject("fresh");
  const res = scaffold(project);

  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(join(project, "AGENTS.md")), "AGENTS.md must be scaffolded first");
  assert.equal(
    readFileSync(join(project, "CLAUDE.md"), "utf8"),
    "@AGENTS.md\n",
    "CLAUDE.md must contain exactly the documented import",
  );
  assert.match(res.stdout, /CLAUDE\.md created/);
});

test("scaffold never overwrites an existing CLAUDE.md", () => {
  const project = newProject("existing-claude");
  writeFileSync(join(project, "CLAUDE.md"), "# my own Claude instructions\n");

  const res = scaffold(project);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    readFileSync(join(project, "CLAUDE.md"), "utf8"),
    "# my own Claude instructions\n",
    "an existing CLAUDE.md must be preserved",
  );
  assert.match(res.stdout, /CLAUDE\.md already exists/);
});

test("a second scaffold run keeps a user-edited CLAUDE.md", () => {
  const project = newProject("rerun");
  assert.equal(scaffold(project).status, 0);
  writeFileSync(join(project, "CLAUDE.md"), "@AGENTS.md\n\n## Claude-specific\nUse plan mode.\n");

  // .ai now exists, so scaffold asks before continuing — answer yes
  const res = scaffold(project, "y\n");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    readFileSync(join(project, "CLAUDE.md"), "utf8"),
    "@AGENTS.md\n\n## Claude-specific\nUse plan mode.\n",
  );
});

test("scaffold skips CLAUDE.md when AGENTS.md is not a regular file", () => {
  const project = newProject("agents-not-a-file");
  mkdirSync(join(project, "AGENTS.md"), { recursive: true });

  const res = scaffold(project);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(join(project, "CLAUDE.md")), "no CLAUDE.md without an importable AGENTS.md");
  assert.match(res.stdout, /CLAUDE\.md skipped/);
});

test("scaffold writes nothing through a dangling CLAUDE.md symlink", () => {
  const project = newProject("claude-dangling");
  const outside = join(workspace, "outside-claude-target");
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(outside, "CLAUDE.md"), join(project, "CLAUDE.md"));

  const res = scaffold(project);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(project, "CLAUDE.md")), "the user symlink must survive");
  assert.ok(
    !existsSync(join(outside, "CLAUDE.md")),
    "nothing may be created at the dangling symlink's target",
  );
  assert.match(res.stdout, /CLAUDE\.md already exists — skipping/);
});

test("scaffold writes nothing into a CLAUDE.md directory", () => {
  const project = newProject("claude-dir-occupied");
  mkdirSync(join(project, "CLAUDE.md"), { recursive: true });

  const res = scaffold(project);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(
    readdirSync(join(project, "CLAUDE.md")),
    [],
    "no file may be nested into the occupied directory",
  );
  assert.match(res.stdout, /CLAUDE\.md already exists — skipping/);
});
