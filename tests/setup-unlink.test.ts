/**
 * Integration tests for the setup.sh / unlink.sh safety contract (F1/F2/F5 in
 * the code-review follow-ups PRD):
 *
 * - only symlinks whose resolved destination is inside this repository's
 *   canonical store (or its .agents / .agents/workflows / .opencode) are
 *   removed or refreshed — foreign links survive setup AND unlink;
 * - a profile manifest is resolved and validated BEFORE anything is mutated,
 *   so an invalid profile leaves an existing installation intact;
 * - real files/directories occupying a skill path are preserved, never given a
 *   nested symlink, and never counted as installed;
 * - repeated setup and profile switches stay functional.
 *
 * Everything runs inside a temporary workspace: the scripts are copied into a
 * fixture "agent-brains" repository with its own tiny skill store and
 * profiles. Neither this repository nor any real linked project is touched.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let workspace: string;
let fixture: string;
let store: string; // fixture/.agents/skills — the canonical skill store
let foreignStore: string; // a skill store the "user" manages independently

/** lstat-based symlink check that treats a missing path as "not a symlink". */
const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const linkDest = (p: string): string => readlinkSync(p);
const real = (p: string): string => realpathSync(p);
/** Remove a symlink (unlink — rmSync refuses symlinks that point to directories). */
const rmLink = (p: string): void => {
  unlinkSync(p);
};

const makeSkill = (base: string, name: string, body: string): void => {
  mkdirSync(join(base, name), { recursive: true });
  writeFileSync(join(base, name, "SKILL.md"), `---\nname: ${name}\n---\n${body}\n`);
};

before(() => {
  workspace = mkdtempSync(join(tmpdir(), "agent-brains-setup-"));
  fixture = join(workspace, "agent-brains-fixture");
  mkdirSync(fixture, { recursive: true });
  cpSync(join(ROOT, "setup.sh"), join(fixture, "setup.sh"));
  cpSync(join(ROOT, "unlink.sh"), join(fixture, "unlink.sh"));

  store = join(fixture, ".agents", "skills");
  for (const name of ["alpha", "beta", "gamma"]) makeSkill(store, name, `canonical ${name}`);
  mkdirSync(join(fixture, ".agents", "workflows"), { recursive: true });
  writeFileSync(join(fixture, ".agents", "workflows", "feature.md"), "# workflow\n");
  mkdirSync(join(fixture, ".opencode"), { recursive: true });
  writeFileSync(join(fixture, ".opencode", "opencode.json"), "{}\n");

  const profiles = join(fixture, "profiles");
  mkdirSync(profiles, { recursive: true });
  writeFileSync(join(profiles, "p-one.list"), "alpha\nbeta\n");
  writeFileSync(join(profiles, "p-two.list"), "@include shared\ngamma\n");
  writeFileSync(join(profiles, "shared.list"), "alpha\n");
  writeFileSync(join(profiles, "bad-include.list"), "@include does-not-exist\nalpha\n");
  writeFileSync(join(profiles, "bad-entry.list"), "../outside\nalpha\n");
  writeFileSync(join(profiles, "cycle-a.list"), "@include cycle-b\nalpha\n");
  writeFileSync(join(profiles, "cycle-b.list"), "@include cycle-a\nbeta\n");

  foreignStore = join(workspace, "foreign-skills");
  makeSkill(foreignStore, "foreign-skill", "user-managed");
});

after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

const run = (script: string, args: string[]): RunResult => {
  const res = spawnSync("bash", [join(fixture, script), ...args], { encoding: "utf8" });
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
};

const setup = (project: string, profile?: string): RunResult =>
  run("setup.sh", profile === undefined ? [project] : [project, profile]);

const unlink = (project: string, scope?: string): RunResult =>
  run("unlink.sh", scope === undefined ? [project] : [project, scope]);

const newProject = (name: string): string => {
  const p = join(workspace, name);
  mkdirSync(p, { recursive: true });
  return p;
};

const foreignSkillLink = (project: string, name = "foreign-skill"): void => {
  mkdirSync(join(project, ".agents", "skills"), { recursive: true });
  symlinkSync(join(foreignStore, name), join(project, ".agents", "skills", name));
};

// ---------------------------------------------------------------------------

test("setup.sh and unlink.sh pass bash -n", () => {
  for (const script of ["setup.sh", "unlink.sh"]) {
    const res = spawnSync("bash", ["-n", join(fixture, script)], { encoding: "utf8" });
    assert.equal(res.status, 0, `${script} syntax error:\n${res.stderr}`);
  }
});

test("curated setup links profile skills, workflows and .opencode", () => {
  const project = newProject("basic");
  const res = setup(project, "p-one");

  assert.equal(res.status, 0, res.stderr);
  assert.equal(linkDest(join(project, ".agents", "skills", "alpha")), real(join(store, "alpha")));
  assert.equal(linkDest(join(project, ".agents", "skills", "beta")), real(join(store, "beta")));
  assert.ok(!existsSync(join(project, ".agents", "skills", "gamma")));
  assert.ok(isSymlink(join(project, ".agents", "workflows")));
  assert.ok(isSymlink(join(project, ".opencode")));
  assert.match(res.stdout, /2 skills linked/);
});

test("setup preserves foreign skill symlinks, including one occupying a profile skill name", () => {
  const project = newProject("foreign-skills");
  foreignSkillLink(project);
  // a foreign link that occupies a name the profile wants to install
  symlinkSync(join(foreignStore, "foreign-skill"), join(project, ".agents", "skills", "alpha"));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);

  const skills = join(project, ".agents", "skills");
  assert.equal(linkDest(join(skills, "alpha")), join(foreignStore, "foreign-skill"), "foreign alpha must not be replaced");
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));
  assert.equal(linkDest(join(skills, "beta")), real(join(store, "beta")));
  assert.match(res.stdout, /alpha.*foreign/i);
  // only the correctly linked beta counts as installed
  assert.match(res.stdout, /1 skills linked/);
});

test("setup preserves a foreign .agents/workflows symlink", () => {
  const project = newProject("foreign-workflows");
  const foreignWorkflows = join(workspace, "foreign-workflows");
  mkdirSync(foreignWorkflows, { recursive: true });
  writeFileSync(join(foreignWorkflows, "custom.md"), "# custom\n");
  mkdirSync(join(project, ".agents"), { recursive: true });
  symlinkSync(foreignWorkflows, join(project, ".agents", "workflows"));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(linkDest(join(project, ".agents", "workflows")), foreignWorkflows, "foreign workflows link must survive");
  assert.ok(existsSync(join(foreignWorkflows, "custom.md")));
});

test("setup and unlink preserve a foreign whole-dir .agents symlink", () => {
  const project = newProject("foreign-agents");
  const foreignAgents = join(workspace, "foreign-agents-dir");
  mkdirSync(join(foreignAgents, "skills"), { recursive: true });
  symlinkSync(foreignAgents, join(project, ".agents"));

  const curated = setup(project, "p-one");
  assert.notEqual(curated.status, 0, "curated setup must refuse a foreign .agents symlink");
  assert.ok(isSymlink(join(project, ".agents")), ".agents link itself must survive");
  assert.equal(linkDest(join(project, ".agents")), foreignAgents);
  assert.ok(!existsSync(join(foreignAgents, "skills", "alpha")), "nothing may be written through the foreign link");

  const full = setup(project, "full");
  assert.equal(full.status, 0, full.stderr);
  assert.ok(isSymlink(join(project, ".agents")), "full setup must not replace a foreign .agents link");
  assert.equal(linkDest(join(project, ".agents")), foreignAgents);

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(join(project, ".agents")), "unlink must keep a foreign .agents link");
  assert.equal(linkDest(join(project, ".agents")), foreignAgents);
});

test("invalid profiles fail before any mutation", () => {
  for (const profile of ["no-such-profile", "bad-include", "bad-entry", "cycle-a"]) {
    const project = newProject(`invalid-${profile}`);
    const res = setup(project, profile);
    assert.notEqual(res.status, 0, `${profile} must fail`);
    assert.ok(!existsSync(join(project, ".opencode")), `${profile}: no .opencode may be created`);
    assert.ok(!existsSync(join(project, ".agents")), `${profile}: no .agents may be created`);
    assert.ok(!existsSync(join(project, ".claude")), `${profile}: no .claude may be created`);
  }
});

test("an invalid manifest leaves an existing installation intact", () => {
  const project = newProject("invalid-after-install");
  assert.equal(setup(project, "p-one").status, 0);

  const res = setup(project, "bad-include");
  assert.notEqual(res.status, 0, "bad-include must fail");

  const skills = join(project, ".agents", "skills");
  assert.equal(linkDest(join(skills, "alpha")), real(join(store, "alpha")), "existing managed links must survive");
  assert.equal(linkDest(join(skills, "beta")), real(join(store, "beta")));
  assert.ok(isSymlink(join(project, ".agents", "workflows")), "workflows link must survive");
  assert.ok(isSymlink(join(project, ".opencode")), ".opencode link must survive");
});

test("repeated setup is idempotent and keeps foreign links", () => {
  const project = newProject("idempotent");
  foreignSkillLink(project);
  assert.equal(setup(project, "p-one").status, 0);

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  const skills = join(project, ".agents", "skills");
  assert.equal(linkDest(join(skills, "alpha")), real(join(store, "alpha")));
  assert.equal(linkDest(join(skills, "beta")), real(join(store, "beta")));
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));
  assert.match(res.stdout, /2 skills linked/);
});

test("profile switches refresh managed links and preserve foreign ones", () => {
  const project = newProject("switch");
  foreignSkillLink(project);
  assert.equal(setup(project, "p-one").status, 0);
  assert.equal(setup(project, "p-two").status, 0);

  const skills = join(project, ".agents", "skills");
  assert.equal(linkDest(join(skills, "alpha")), real(join(store, "alpha")));
  assert.ok(!existsSync(join(skills, "beta")), "stale managed link must be removed by the switch");
  assert.equal(linkDest(join(skills, "gamma")), real(join(store, "gamma")));
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));

  assert.equal(setup(project, "p-one").status, 0);
  assert.ok(existsSync(join(skills, "beta")));
  assert.ok(!existsSync(join(skills, "gamma")));
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));
});

test("relative symlink destinations are resolved for ownership", () => {
  const project = newProject("relative");
  assert.equal(setup(project, "p-one").status, 0);
  const skills = join(project, ".agents", "skills");

  // a relative link INTO the canonical store is ours: refreshed by setup…
  // (both endpoints are made physical first, so the relative target resolves
  // through the real filesystem rather than through the /var symlink)
  rmLink(join(skills, "beta"));
  symlinkSync(relative(real(skills), real(join(store, "beta"))), join(skills, "beta"));
  assert.equal(setup(project, "p-one").status, 0);
  assert.equal(linkDest(join(skills, "beta")), real(join(store, "beta")), "managed relative link must be refreshed");

  // …and removed by unlink.
  rmLink(join(skills, "beta"));
  symlinkSync(relative(real(skills), real(join(store, "beta"))), join(skills, "beta"));
  assert.equal(unlink(project).status, 0);
  assert.ok(!existsSync(join(skills, "beta")), "managed relative link must be unlinked");

  // a relative FOREIGN link survives both.
  mkdirSync(skills, { recursive: true });
  symlinkSync(relative(skills, join(foreignStore, "foreign-skill")), join(skills, "rel-foreign"));
  assert.equal(setup(project, "p-one").status, 0);
  assert.ok(isSymlink(join(skills, "rel-foreign")));
  assert.equal(unlink(project).status, 0);
  assert.ok(isSymlink(join(skills, "rel-foreign")), "foreign relative link must survive unlink");
});

test("unlink removes only managed links and keeps directories that hold foreign content", () => {
  const project = newProject("unlink-mixed");
  foreignSkillLink(project);
  assert.equal(setup(project, "p-one").status, 0);

  const res = unlink(project);
  assert.equal(res.status, 0, res.stderr);
  const skills = join(project, ".agents", "skills");
  assert.ok(!existsSync(join(skills, "alpha")));
  assert.ok(!existsSync(join(skills, "beta")));
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));
  assert.ok(existsSync(skills), "skills dir must be kept while it holds a foreign link");
  assert.ok(existsSync(join(project, ".agents")), ".agents must be kept while non-empty");
  assert.ok(!isSymlink(join(project, ".agents", "workflows")), "managed workflows link must be removed");
  assert.ok(!existsSync(join(project, ".opencode")), "managed .opencode link must be removed");
});

test("unlink preserves a foreign .opencode symlink", () => {
  const project = newProject("unlink-opencode");
  const foreignOpencode = join(workspace, "foreign-opencode");
  mkdirSync(foreignOpencode, { recursive: true });
  symlinkSync(foreignOpencode, join(project, ".opencode"));

  const res = unlink(project, "opencode");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(project, ".opencode")));
  assert.equal(linkDest(join(project, ".opencode")), foreignOpencode);
});

test("a real directory occupying a skill path is preserved, not nested-linked, not counted", () => {
  const project = newProject("conflict-dir");
  const localSkill = join(project, ".agents", "skills", "alpha");
  mkdirSync(localSkill, { recursive: true });
  writeFileSync(join(localSkill, "SKILL.md"), "--- user-owned ---\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!isSymlink(localSkill), "local directory must stay a real directory");
  assert.ok(!existsSync(join(localSkill, "alpha")), "no nested alpha/alpha symlink may be created");
  assert.equal(readFileSync(join(localSkill, "SKILL.md"), "utf8"), "--- user-owned ---\n");
  assert.equal(linkDest(join(project, ".agents", "skills", "beta")), real(join(store, "beta")));
  assert.match(res.stdout, /alpha.*(directory|real|exists)/i);
  assert.match(res.stdout, /1 skills linked/);

  // repeated setup stays stable
  const again = setup(project, "p-one");
  assert.equal(again.status, 0, again.stderr);
  assert.ok(!isSymlink(localSkill));
  assert.ok(!existsSync(join(localSkill, "alpha")));
});

test("a real file occupying a skill path is preserved", () => {
  const project = newProject("conflict-file");
  const localSkill = join(project, ".agents", "skills", "alpha");
  mkdirSync(dirname(localSkill), { recursive: true });
  writeFileSync(localSkill, "user file\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!isSymlink(localSkill));
  assert.equal(readFileSync(localSkill, "utf8"), "user file\n");
  assert.match(res.stdout, /1 skills linked/);
});

test("profile switches preserve local content occupying skill paths", () => {
  const project = newProject("switch-conflict");
  const localSkill = join(project, ".agents", "skills", "alpha");
  mkdirSync(localSkill, { recursive: true });
  writeFileSync(join(localSkill, "SKILL.md"), "--- user-owned ---\n");

  assert.equal(setup(project, "p-two").status, 0);
  assert.ok(!isSymlink(localSkill));
  assert.equal(readFileSync(join(localSkill, "SKILL.md"), "utf8"), "--- user-owned ---\n");
  assert.equal(linkDest(join(project, ".agents", "skills", "gamma")), real(join(store, "gamma")));

  assert.equal(setup(project, "p-one").status, 0);
  assert.ok(!isSymlink(localSkill));
  assert.equal(readFileSync(join(localSkill, "SKILL.md"), "utf8"), "--- user-owned ---\n");
  assert.equal(linkDest(join(project, ".agents", "skills", "beta")), real(join(store, "beta")));
});

test("switching curated → full replaces only fully-managed dirs with the whole-dir symlink", () => {
  const managedOnly = newProject("to-full-managed");
  assert.equal(setup(managedOnly, "p-one").status, 0);
  assert.equal(setup(managedOnly, "full").status, 0);
  assert.ok(isSymlink(join(managedOnly, ".agents")));
  assert.equal(linkDest(join(managedOnly, ".agents")), real(join(fixture, ".agents")));
  assert.equal(unlink(managedOnly).status, 0);
  assert.ok(!existsSync(join(managedOnly, ".agents")));

  // A dir holding foreign content cannot be converted: the curated
  // installation must be left INTACT (no managed link removed) and the
  // command must fail rather than silently skip the whole-dir link.
  const withForeign = newProject("to-full-foreign");
  foreignSkillLink(withForeign);
  assert.equal(setup(withForeign, "p-one").status, 0);
  const res = setup(withForeign, "full");
  assert.notEqual(res.status, 0, "blocked conversion must fail, not skip with success");
  assert.ok(!isSymlink(join(withForeign, ".agents")), "must not create the whole-dir link over a real dir");
  const skills = join(withForeign, ".agents", "skills");
  assert.equal(linkDest(join(skills, "alpha")), real(join(store, "alpha")), "curated links must survive");
  assert.equal(linkDest(join(skills, "beta")), real(join(store, "beta")), "curated links must survive");
  assert.equal(linkDest(join(skills, "foreign-skill")), join(foreignStore, "foreign-skill"));
  assert.ok(isSymlink(join(withForeign, ".agents", "workflows")), "workflows link must survive");
  assert.match(`${res.stdout}\n${res.stderr}`, /left intact/i);
});

test("repeated full setup never traverses a foreign symlinked .agents", () => {
  const project = newProject("full-foreign-traverse");
  const foreignAgents = join(workspace, "foreign-agents-traverse");
  // the foreign dir holds a link INTO our canonical store: it lives in
  // content we do not own, so nothing may remove it — not even setup full
  // run repeatedly over the symlinked .agents
  mkdirSync(join(foreignAgents, "skills"), { recursive: true });
  symlinkSync(join(store, "alpha"), join(foreignAgents, "skills", "alpha"));

  symlinkSync(foreignAgents, join(project, ".agents"));
  for (let i = 0; i < 2; i++) {
    const res = setup(project, "full");
    assert.equal(res.status, 0, res.stderr);
    assert.ok(isSymlink(join(project, ".agents")));
    assert.equal(linkDest(join(project, ".agents")), foreignAgents);
    assert.ok(isSymlink(join(foreignAgents, "skills", "alpha")), "links inside the foreign dir must survive");
  }
});

test("repeated full setup leaves the canonical store untouched", () => {
  // a symlink inside the store pointing back into the store (as created by
  // skill managers): a repeated full setup must not sweep the store itself
  const alias = join(store, "store-alias");
  symlinkSync(join(store, "alpha"), alias);
  try {
    const project = newProject("full-store-safe");
    assert.equal(setup(project, "full").status, 0);
    assert.equal(setup(project, "full").status, 0, "second run traversed .agents into the store");
    assert.ok(isSymlink(alias), "symlinks inside the canonical store must survive");
    assert.ok(existsSync(join(alias, "SKILL.md")), "alias must still resolve");
  } finally {
    rmLink(alias);
  }
});

test("hidden managed links are included in the curated→full conversion", () => {
  const project = newProject("to-full-hidden");
  assert.equal(setup(project, "p-one").status, 0);
  const skills = join(project, ".agents", "skills");
  // a hidden symlink into the canonical store is attributable to
  // agent-brains: if validation counts it as removable, cleanup must too —
  // otherwise links get removed, full is skipped, and the command succeeds
  symlinkSync(join(store, "alpha"), join(skills, ".alias"));

  const res = setup(project, "full");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(project, ".agents")), "conversion must complete, not half-happen");
  assert.equal(linkDest(join(project, ".agents")), real(join(fixture, ".agents")));
});

test("hidden links are refreshed/unlinked like visible ones (managed removed, foreign kept)", () => {
  const project = newProject("hidden-refresh");
  assert.equal(setup(project, "p-one").status, 0);
  const skills = join(project, ".agents", "skills");
  symlinkSync(join(store, "alpha"), join(skills, ".h-managed"));
  symlinkSync(join(foreignStore, "foreign-skill"), join(skills, ".h-foreign"));

  assert.equal(setup(project, "p-two").status, 0);
  assert.ok(!existsSync(join(skills, ".h-managed")), "hidden managed link must be removed by the profile switch");
  assert.ok(isSymlink(join(skills, ".h-foreign")), "hidden foreign link must survive setup");

  symlinkSync(join(store, "alpha"), join(skills, ".h-managed2"));
  assert.equal(unlink(project).status, 0);
  assert.ok(!existsSync(join(skills, ".h-managed2")), "hidden managed link must be unlinked");
  assert.ok(isSymlink(join(skills, ".h-foreign")), "hidden foreign link must survive unlink");
});

test("a real file at .agents/skills blocks the curated→full conversion before any removal", () => {
  const project = newProject("to-full-skills-file");
  assert.equal(setup(project, "p-one").status, 0);
  const skills = join(project, ".agents", "skills");
  for (const name of ["alpha", "beta"]) rmLink(join(skills, name));
  rmSync(skills, { recursive: true });
  writeFileSync(skills, "user file\n");

  const res = setup(project, "full");
  assert.notEqual(res.status, 0, "must fail, not skip with success");
  assert.equal(readFileSync(skills, "utf8"), "user file\n", "the local file must be preserved");
  assert.ok(!isSymlink(join(project, ".agents")), "no whole-dir link over a real dir");
  assert.ok(isSymlink(join(project, ".agents", "workflows")), "managed workflows link must survive");
  assert.match(`${res.stdout}\n${res.stderr}`, /left intact/i);
});

test("curated setup refuses .agents or .agents/skills real files before any mutation", () => {
  const skillsFile = newProject("curated-skills-file");
  mkdirSync(join(skillsFile, ".agents"), { recursive: true });
  writeFileSync(join(skillsFile, ".agents", "skills"), "x\n");
  const r1 = setup(skillsFile, "p-one");
  assert.notEqual(r1.status, 0);
  assert.equal(readFileSync(join(skillsFile, ".agents", "skills"), "utf8"), "x\n");
  assert.ok(!existsSync(join(skillsFile, ".opencode")), "must fail before linking anything");

  const agentsFile = newProject("curated-agents-file");
  writeFileSync(join(agentsFile, ".agents"), "x\n");
  const r2 = setup(agentsFile, "p-one");
  assert.notEqual(r2.status, 0);
  assert.equal(readFileSync(join(agentsFile, ".agents"), "utf8"), "x\n");
  assert.ok(!existsSync(join(agentsFile, ".opencode")), "must fail before linking anything");
});

test("full conversion of a skills → canonical-store symlink works without .agents/workflows", () => {
  // second fixture repository WITHOUT .agents/workflows: removal of the
  // whole-store skills link must not depend on workflows presence
  const fx2 = join(workspace, "fixture-no-workflows");
  mkdirSync(fx2, { recursive: true });
  cpSync(join(ROOT, "setup.sh"), join(fx2, "setup.sh"));
  cpSync(join(ROOT, "unlink.sh"), join(fx2, "unlink.sh"));
  const store2 = join(fx2, ".agents", "skills");
  for (const name of ["alpha", "beta"]) makeSkill(store2, name, `fx2 ${name}`);
  mkdirSync(join(fx2, ".opencode"), { recursive: true });
  writeFileSync(join(fx2, ".opencode", "opencode.json"), "{}\n");
  mkdirSync(join(fx2, "profiles"), { recursive: true });
  writeFileSync(join(fx2, "profiles", "p-one.list"), "alpha\nbeta\n");

  const project = newProject("full-no-workflows");
  mkdirSync(join(project, ".agents"), { recursive: true });
  symlinkSync(store2, join(project, ".agents", "skills"));

  const res = spawnSync("bash", [join(fx2, "setup.sh"), project, "full"], { encoding: "utf8" });
  assert.equal(res.status ?? -1, 0, res.stderr ?? "");
  assert.ok(isSymlink(join(project, ".agents")), "conversion must replace the real dir with the whole-dir link");
  assert.equal(linkDest(join(project, ".agents")), real(join(fx2, ".agents")));
});

test("switching full → curated removes the managed whole-dir link and installs the profile", () => {
  const project = newProject("from-full");
  assert.equal(setup(project, "full").status, 0);
  assert.equal(setup(project, "p-one").status, 0);
  assert.ok(!isSymlink(join(project, ".agents")));
  assert.equal(linkDest(join(project, ".agents", "skills", "alpha")), real(join(store, "alpha")));
  assert.equal(linkDest(join(project, ".agents", "skills", "beta")), real(join(store, "beta")));
});

test("opencode-only setup describes portable adapters and names the optional command", () => {
  const project = newProject("opencode-warning");
  const res = setup(project, "opencode");

  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(project, ".opencode")), ".opencode must still be linked");
  assert.ok(!existsSync(join(project, ".agents")), "opencode-only must not link .agents");
  assert.match(res.stdout, /portable/);
  assert.match(res.stdout, /native\s+skill\s+tool/);
  assert.match(res.stdout, /setup\.sh.*" full/);
  assert.match(res.stdout, new RegExp(`"${real(project).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" full`));

  // Other profiles keep their existing behaviour (no opencode-only note
  // body, even when the run itself is not labelled "opencode-only").
  const curated = setup(newProject("profile-no-warning"), "p-one");
  assert.equal(curated.status, 0, curated.stderr);
  assert.doesNotMatch(
    curated.stdout,
    /are portable|native\s+skill\s+tool|To link \.agents too/,
  );
});

test("setup adds Pi runtime ignore entries exactly once across repeated runs", () => {
  const project = newProject("gitignore-pi-runtime");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  for (let i = 0; i < 2; i++) {
    const res = setup(project, "p-one");
    assert.equal(res.status, 0, res.stderr);
  }

  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(lines.includes("node_modules"), "existing entries must be preserved");
  for (const entry of [".pi/pi-brain.lock", ".pi/pi-brain/"]) {
    assert.equal(
      lines.filter((line) => line === entry).length,
      1,
      `${entry} must appear exactly once`,
    );
  }
});

test("setup separates new .gitignore entries when the file lacks a trailing newline", () => {
  const project = newProject("gitignore-no-final-newline");
  writeFileSync(join(project, ".gitignore"), ".opencode\n.agents");

  for (let i = 0; i < 2; i++) {
    const res = setup(project, "p-one");
    assert.equal(res.status, 0, res.stderr);
  }

  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(lines.includes(".opencode"), ".opencode must remain an exact entry");
  assert.ok(lines.includes(".agents"), ".agents must remain an exact entry");
  assert.ok(
    !lines.some((line) => line.startsWith(".agents.pi/")),
    "a new entry must not be concatenated to the previous last line",
  );
  for (const entry of [".pi/pi-brain.lock", ".pi/pi-brain/"]) {
    assert.equal(
      lines.filter((line) => line === entry).length,
      1,
      `${entry} must appear exactly once`,
    );
  }
});

// ---------------------------------------------------------------------------
// U12 — Claude Code support: .claude/skills mirrors the linked skills dir.
// The link is relative (../.agents/skills), so profile switches and
// full↔curated conversions are reflected through it without touching it.
// ---------------------------------------------------------------------------

const claudeLink = (project: string): string => join(project, ".claude", "skills");

/** The provenance manifest path, computed exactly like the scripts do. */
const metadataManifestPath = (project: string): string => {
  const res = spawnSync("git", ["-C", project, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
  if (res.status !== 0) return join(project, ".claude", ".agent-brains-manifest");
  const gitDir = res.stdout.trim();
  // keyed by the path RELATIVE to the worktree root: stable when the whole
  // checkout is moved or renamed, distinct per project in a shared worktree
  const prefix = spawnSync("git", ["-C", project, "rev-parse", "--show-prefix"], { encoding: "utf8" }).stdout.trim();
  const key = execFileSync("git", ["-C", project, "hash-object", "--stdin"], {
    input: `/${prefix}`,
    encoding: "utf8",
  })
    .toString()
    .trim();
  return join(gitDir, "agent-brains", `manifest-${key}`);
};

test("curated setup links .claude/skills to the profiled skills dir", () => {
  const project = newProject("claude-curated");
  const res = setup(project, "p-one");

  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(claudeLink(project)));
  assert.equal(linkDest(claudeLink(project)), "../.agents/skills", "the link must be relative");
  assert.equal(
    real(claudeLink(project)),
    real(join(project, ".agents", "skills")),
    "it must resolve to the project's linked skills dir",
  );
  assert.ok(existsSync(join(claudeLink(project), "alpha", "SKILL.md")));
  assert.ok(existsSync(join(claudeLink(project), "beta", "SKILL.md")));
  assert.ok(!existsSync(join(claudeLink(project), "gamma", "SKILL.md")));
  assert.match(res.stdout, /\.claude\/skills → \.agents\/skills/);
});

test("full setup links .claude/skills and a second run is a no-op for the link", () => {
  const project = newProject("claude-full");
  const res = setup(project, "full");

  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(claudeLink(project)));
  assert.equal(linkDest(claudeLink(project)), "../.agents/skills");
  assert.ok(
    existsSync(join(claudeLink(project), "alpha", "SKILL.md")),
    "skills must resolve through the whole-dir .agents link",
  );

  const again = setup(project, "full");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /\.claude\/skills already linked correctly/);
  assert.equal(linkDest(claudeLink(project)), "../.agents/skills");

  // unlink restores the project: the managed link is removed (even dangling
  // after the .agents whole-dir symlink was removed) and .claude goes with it
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(!existsSync(claudeLink(project)));
  assert.ok(!existsSync(join(project, ".claude")));
  assert.ok(!existsSync(join(project, ".agents")));
});

test("opencode-only setup creates no .claude/skills", () => {
  const project = newProject("claude-opencode-only");
  const res = setup(project, "opencode");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(join(project, ".claude")));
});

test("profile switches are reflected through the .claude/skills link without touching it", () => {
  const project = newProject("claude-switch");
  assert.equal(setup(project, "p-one").status, 0);
  assert.equal(linkDest(claudeLink(project)), "../.agents/skills");
  assert.ok(!existsSync(join(claudeLink(project), "gamma")));

  assert.equal(setup(project, "p-two").status, 0);
  assert.equal(linkDest(claudeLink(project)), "../.agents/skills", "the link itself must not change");
  assert.ok(existsSync(join(claudeLink(project), "gamma")), "the new profile must be visible through it");

  // and the curated→full conversion keeps working through the same link
  assert.equal(setup(project, "full").status, 0);
  assert.ok(isSymlink(claudeLink(project)));
  assert.ok(existsSync(join(claudeLink(project), "alpha", "SKILL.md")));
});

test("setup preserves a real directory or file at .claude/skills", () => {
  const project = newProject("claude-real-dir");
  mkdirSync(join(claudeLink(project), "user-skill"), { recursive: true });
  writeFileSync(join(claudeLink(project), "user-skill", "SKILL.md"), "--- user-owned ---\n");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!isSymlink(claudeLink(project)), "the real directory must stay a real directory");
  assert.equal(
    readFileSync(join(claudeLink(project), "user-skill", "SKILL.md"), "utf8"),
    "--- user-owned ---\n",
  );
  assert.match(res.stdout, /\.claude\/skills exists and is NOT a symlink/);
  // a preserved real skills dir must stay visible to Git: the ignore rule
  // belongs to the managed link only
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(lines.includes(".agents"), ".agents is still ignored");
  assert.ok(!lines.includes(".claude/skills"), "no ignore rule for a preserved real skills dir");

  // a real FILE at .claude/skills and a real file at .claude are equally kept
  const fileProject = newProject("claude-file");
  mkdirSync(join(fileProject, ".claude"), { recursive: true });
  writeFileSync(join(claudeLink(fileProject)), "user file\n");
  const res2 = setup(fileProject, "p-one");
  assert.equal(res2.status, 0, res2.stderr);
  assert.equal(readFileSync(join(claudeLink(fileProject)), "utf8"), "user file\n");

  const dotClaudeFile = newProject("claude-dot-file");
  writeFileSync(join(dotClaudeFile, ".claude"), "not a dir\n");
  const res3 = setup(dotClaudeFile, "p-one");
  assert.equal(res3.status, 0, res3.stderr);
  assert.equal(readFileSync(join(dotClaudeFile, ".claude"), "utf8"), "not a dir\n");
  assert.match(res3.stdout, /\.claude exists and is NOT a directory/);
});

test("setup never writes through a symlinked .claude", () => {
  const external = join(workspace, "external-claude");
  mkdirSync(external, { recursive: true });
  const project = newProject("claude-symlinked");
  symlinkSync(external, join(project, ".claude"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(join(external, "skills")), "nothing may be written into the external directory");
  assert.match(res.stdout, /\.claude is a symlink .* — preserved/);
  assert.ok(isSymlink(join(project, ".claude")));
  // no managed link, no ignore rule
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"));
  // the rest of the installation is unaffected
  assert.equal(linkDest(join(project, ".agents", "skills", "alpha")), real(join(store, "alpha")));
  assert.ok(isSymlink(join(project, ".opencode")));
});

test("unlink never traverses a symlinked .claude", () => {
  const external = join(workspace, "external-claude-unlink");
  mkdirSync(external, { recursive: true });
  const project = newProject("claude-symlinked-unlink");
  symlinkSync(external, join(project, ".claude"));
  // a pre-existing skills link inside the external directory
  symlinkSync(join(foreignStore, "foreign-skill"), join(external, "skills"));

  const res = unlink(project);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(external, "skills")), "the external link must survive unlink");
  assert.equal(linkDest(join(external, "skills")), join(foreignStore, "foreign-skill"));
  assert.ok(isSymlink(join(project, ".claude")));
  assert.match(res.stdout, /\.claude is a symlink .* — preserved/);
});

test("unlink keeps a pre-existing empty .claude when nothing was installed", () => {
  const project = newProject("claude-empty-no-setup");
  mkdirSync(join(project, ".claude"), { recursive: true });

  const res = unlink(project);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(join(project, ".claude")), "an empty pre-existing .claude must survive unlink");
  assert.ok(!existsSync(join(project, ".agents")));
  assert.ok(!existsSync(join(project, ".opencode")));
});

test("unlink preserves a user alias onto local-only skills", () => {
  const project = newProject("claude-user-alias");
  // a user's own .agents tree with local skills and no agent-brains content
  mkdirSync(join(project, ".agents", "skills", "mine"), { recursive: true });
  writeFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "--- mine ---\n");
  // and their own .claude alias onto it, byte-identical to our minted form
  mkdirSync(join(project, ".claude"), { recursive: true });
  symlinkSync("../.agents/skills", join(project, ".claude", "skills"));

  const res = unlink(project);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "a user alias must survive unlink");
  assert.equal(linkDest(join(project, ".claude", "skills")), "../.agents/skills");
  assert.equal(
    readFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "utf8"),
    "--- mine ---\n",
  );
  assert.ok(existsSync(join(project, ".agents")), "the user's .agents tree must survive");
  assert.match(res.stdout, /no agent-brains manifest/);
});

test("setup leaves a user alias in place without adopting it", () => {
  const project = newProject("claude-alias-not-adopted");
  mkdirSync(join(project, ".agents", "skills", "mine"), { recursive: true });
  writeFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "--- mine ---\n");
  mkdirSync(join(project, ".claude"), { recursive: true });
  symlinkSync("../.agents/skills", join(project, ".claude", "skills"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  // a found link pointing at the surface is NOT agent-brains': it stays,
  // it is not recorded, and it gets no .gitignore rule
  assert.match(res.stdout, /not created by agent-brains — left in place, not recorded/);
  assert.doesNotMatch(res.stdout, /already linked correctly/);
  assert.equal(linkDest(join(project, ".claude", "skills")), "../.agents/skills");
  assert.ok(isSymlink(join(project, ".agents", "skills", "alpha")), "managed links are still installed beside user content");
  assert.ok(existsSync(join(project, ".claude", "skills", "alpha", "SKILL.md")), "the alias still exposes the managed surface");
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"), "no ignore rule for a link agent-brains did not create");
  assert.ok(!existsSync(join(project, ".claude", ".agent-brains-manifest")), "nothing may be recorded for a found link");
  assert.equal(
    readFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "utf8"),
    "--- mine ---\n",
    "user content must be preserved",
  );

  // unlink restores the initial state: the alias and the user's .agents tree
  // survive, our managed links go
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(join(project, ".claude", "skills")));
  assert.equal(linkDest(join(project, ".claude", "skills")), "../.agents/skills");
  assert.ok(existsSync(join(project, ".claude")));
  assert.ok(!existsSync(join(project, ".agents", "skills", "alpha")));
  assert.equal(readFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "utf8"), "--- mine ---\n");
});

test("a user link to the canonical store plus a pre-existing empty .claude survive a setup/unlink cycle", () => {
  const project = newProject("claude-user-absolute-link");
  // the reviewer's reproduction: an ABSOLUTE link to the canonical store,
  // whose physical destination coincides with the full-mode surface
  const userStore = real(join(fixture, ".agents", "skills"));
  mkdirSync(join(project, ".claude"), { recursive: true });
  symlinkSync(userStore, join(project, ".claude", "skills"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  // setup full accepts the link (the physical destination is the surface)
  const res = setup(project, "full");
  assert.equal(res.status, 0, res.stderr);
  // ownership is RAW-target based: an absolute link, even to the same
  // destination, is not the minted link — preserved as foreign, unrecorded
  assert.match(res.stdout, /\.claude\/skills is a foreign symlink .* — preserved/);
  assert.doesNotMatch(res.stdout, /already linked correctly/);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "the user's link must not be replaced");
  assert.equal(linkDest(join(project, ".claude", "skills")), userStore);
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"), "no ignore rule for a link agent-brains did not create");
  assert.ok(!existsSync(join(project, ".claude", ".agent-brains-manifest")), "nothing recorded for a found link");

  // unlink restores the initial state exactly
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "the user link must survive unlink");
  assert.equal(linkDest(join(project, ".claude", "skills")), userStore);
  assert.ok(existsSync(join(project, ".claude")), "the pre-existing .claude must survive unlink");
  assert.ok(!existsSync(join(project, ".agents")));
  assert.match(un.stdout, /no agent-brains manifest/);
});

test("unlink removes a link setup created even when the surface holds no managed skills", () => {
  const project = newProject("claude-zero-linked");
  // every profile skill occupied by local content, workflows as a real dir:
  // setup installs zero managed skills but still creates .claude/skills
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(project, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(project, ".agents", "skills", name, "SKILL.md"), "--- user-owned ---\n");
  }
  mkdirSync(join(project, ".agents", "workflows"), { recursive: true });

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /0 skills linked/);
  assert.match(res.stdout, /\.claude\/skills → \.agents\/skills/);
  assert.ok(existsSync(metadataManifestPath(project)), "the created link must be recorded");

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(!existsSync(join(project, ".claude", "skills")), "a setup-created link must be removed even without managed skills");
  assert.ok(!existsSync(join(project, ".claude")), "the recorded .claude dir goes when empty");
  // the user's own content is untouched
  assert.equal(readFileSync(join(project, ".agents", "skills", "alpha", "SKILL.md"), "utf8"), "--- user-owned ---\n");
  assert.ok(existsSync(join(project, ".agents", "workflows")));
});

test("unlink removes the .claude/skills gitignore rule together with its link", () => {
  const project = newProject("claude-rule-follows-link");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  assert.ok(readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"));

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"), "the rule must not outlive its link");
  assert.ok(lines.includes(".agents"), "unrelated entries stay");
  assert.ok(lines.includes("node_modules"), "user entries stay");
  // a real directory re-created at the same path is visible to Git again
  mkdirSync(join(project, ".claude", "skills", "local"), { recursive: true });
  writeFileSync(join(project, ".claude", "skills", "local", "SKILL.md"), "--- local ---\n");
});

test(
  "setup leaves no unowned .claude ignore rule when its manifest is read-only",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 ? "root bypasses read-only mode bits" : false },
  () => {
  const project = newProject("claude-readonly-manifest");
  execFileSync("git", ["init", "-q", project]);

  const first = setup(project, "p-one");
  assert.equal(first.status, 0, first.stderr);
  const manifest = metadataManifestPath(project);
  let contents = readFileSync(manifest, "utf8");
  assert.ok(contents.includes(".claude/skills ../.agents/skills\n"));
  assert.ok(!contents.includes(".gitignore .claude/skills\n"));

  // Create the ignore file only after the link's ownership is recorded, then
  // make the manifest read-only before setup claims its new ignore rule.
  writeFileSync(join(project, ".gitignore"), "node_modules\n.agents\n.opencode\n.pi/pi-brain.lock\n.pi/pi-brain/\n");
  chmodSync(manifest, 0o444);
  const retry = setup(project, "p-one");
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /could not update the provenance manifest/);
  assert.ok(isSymlink(claudeLink(project)), "the already-owned skills link remains installed");
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"));
  contents = readFileSync(manifest, "utf8");
  assert.ok(!contents.includes(".gitignore .claude/skills\n"), "a failed record write must not claim the rule");

  // A later matching rule belongs to the user and must survive unlink.
  chmodSync(manifest, 0o644);
  writeFileSync(join(project, ".gitignore"), `${readFileSync(join(project, ".gitignore"), "utf8")}.claude/skills\n`);
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"));
  },
);

test("unlink keeps the manifest when a recorded link changed since setup", () => {
  const project = newProject("claude-changed-link");
  assert.equal(setup(project, "p-one").status, 0);
  // the user re-pointed the recorded link elsewhere
  rmLink(join(project, ".claude", "skills"));
  symlinkSync(join(foreignStore, "foreign-skill"), join(project, ".claude", "skills"));

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "a changed recorded link must be preserved");
  assert.equal(linkDest(join(project, ".claude", "skills")), join(foreignStore, "foreign-skill"));
  assert.ok(existsSync(metadataManifestPath(project)), "the manifest must survive a preserved recorded path");
  assert.match(un.stdout, /changed since setup/);
  assert.ok(existsSync(join(project, ".claude")));
});

test("full setup with a refused .agents and a symlinked .claude adds no ignore rule", () => {
  const project = newProject("claude-bypass-guard");
  const external = join(workspace, "external-claude-bypass");
  mkdirSync(external, { recursive: true });
  // the external skills link points at the canonical store: a filesystem-
  // derived ignore decision would pass; the installation outcome must not
  symlinkSync(join(fixture, ".agents", "skills"), join(external, "skills"));
  mkdirSync(join(project, ".agents", "skills"), { recursive: true });
  writeFileSync(join(project, ".agents", "skills", "user.md"), "user\n");
  symlinkSync(external, join(project, ".claude"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  const res = setup(project, "full");
  assert.equal(res.status, 0, res.stderr);
  // the full-mode ownership guard fires first: no installation happened, so
  // the ignore decision must not re-derive ownership from the filesystem
  // (the external skills link DOES point at the canonical store)
  assert.match(res.stdout, /\.agents whole-dir link not in place — \.claude\/skills not created/);
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"), "the ignore decision must follow the installation step, not the filesystem");
  assert.ok(isSymlink(join(external, "skills")), "the external link must survive");
});

// ---------------------------------------------------------------------------
// Third review round: raw-target provenance, manifest-path guards, exclusive
// temp file, tracked gitignore rule ownership, Git exclusion without
// .gitignore.
// ---------------------------------------------------------------------------

test("setup never writes through a symlinked manifest", () => {
  const project = newProject("claude-manifest-symlink");
  const externalManifest = join(workspace, "external-manifest.txt");
  writeFileSync(externalManifest, "external-manifest-content\n");
  mkdirSync(join(project, ".claude"), { recursive: true });
  symlinkSync(externalManifest, join(project, ".claude", ".agent-brains-manifest"));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /agent-brains-manifest is a symlink .* — preserved, \.claude\/skills not created/);
  assert.equal(
    readFileSync(externalManifest, "utf8"),
    "external-manifest-content\n",
    "the external file must not receive our records",
  );
  assert.ok(!existsSync(join(project, ".claude", "skills")), "no link without a verifiable manifest");
  // the guard stops only the Claude step: the rest of the install is normal
  assert.ok(isSymlink(join(project, ".opencode")));
  assert.ok(existsSync(join(project, ".agents", "skills", "alpha", "SKILL.md")));
});

test("setup refuses a directory at the manifest path without leaving an unrecorded link", () => {
  const project = newProject("claude-manifest-dir");
  mkdirSync(join(project, ".claude", ".agent-brains-manifest"), { recursive: true });

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /provenance manifest exists and is NOT an agent-brains manifest/);
  assert.ok(!existsSync(join(project, ".claude", "skills")), "the link must not exist unrecorded");
  assert.ok(isSymlink(join(project, ".opencode")), "the guard stops only the Claude step");
});

test("unlink never writes through a symlinked temp file during the gitignore rewrite", () => {
  const project = newProject("claude-tmp-symlink");
  const externalFile = join(workspace, "external-tmp-target.txt");
  writeFileSync(externalFile, "do-not-touch\n");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  // the attacker-controlled fixed temp path setup's rewrite used before
  symlinkSync(externalFile, join(project, ".gitignore.agent-brains-tmp"));

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.equal(readFileSync(externalFile, "utf8"), "do-not-touch\n", "the external file must be untouched");
  assert.ok(!isSymlink(join(project, ".gitignore")), ".gitignore must stay a regular file");
  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(!lines.includes(".claude/skills"), "the recorded rule is still removed");
  assert.ok(lines.includes("node_modules"), "other entries survive the rewrite");
});

test("unlink preserves a user substitution of the recorded link (absolute alias, same destination)", () => {
  const project = newProject("claude-absolute-substitution");
  assert.equal(setup(project, "p-one").status, 0);
  // the user replaced the minted relative link with an absolute alias to the
  // same physical destination: raw targets differ, so it is no longer ours
  rmLink(join(project, ".claude", "skills"));
  const surfaceReal = real(join(project, ".agents", "skills"));
  symlinkSync(surfaceReal, join(project, ".claude", "skills"));
  assert.ok(existsSync(join(project, ".claude", "skills", "alpha", "SKILL.md")));

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "the substitution must survive unlink");
  assert.equal(linkDest(join(project, ".claude", "skills")), surfaceReal);
  assert.match(un.stdout, /changed since setup/);
  assert.ok(existsSync(join(project, ".claude", ".agent-brains-manifest")), "the manifest keeps tracking the changed path");
});

test("unlink removes the recorded link even when the surface is already gone", () => {
  const project = newProject("claude-dangling-recorded");
  assert.equal(setup(project, "p-one").status, 0);
  // the user removed the whole .agents tree first: the recorded link hangs
  rmSync(join(project, ".agents"), { recursive: true });

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  // the RAW target still matches the recorded minted form, so the link is
  // ours and removable despite being dangling
  assert.ok(!existsSync(join(project, ".claude", "skills")));
  assert.ok(!existsSync(join(project, ".claude")));
  assert.match(un.stdout, /\.claude\/skills symlink removed/);
});

test("a pre-existing gitignore rule is never claimed; a recorded rule is cleaned without its link", () => {
  // a rule the user had BEFORE setup stays theirs: setup adds nothing and
  // records nothing, unlink removes the link but leaves the rule
  const preExisting = newProject("claude-rule-preexisting");
  writeFileSync(join(preExisting, ".gitignore"), ".claude/skills\nnode_modules\n");
  assert.equal(setup(preExisting, "p-one").status, 0);
  assert.equal(
    readFileSync(join(preExisting, ".claude", ".agent-brains-manifest"), "utf8").includes(".gitignore .claude/skills"),
    false,
    "a rule setup did not add must not be recorded",
  );
  const un = unlink(preExisting);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(
    readFileSync(join(preExisting, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "the user's own rule must survive unlink",
  );
  assert.ok(!existsSync(join(preExisting, ".claude", "skills")));

  // a rule setup ADDED is recorded and cleaned even when the link was
  // removed by hand before unlink
  const recorded = newProject("claude-rule-recorded");
  writeFileSync(join(recorded, ".gitignore"), "node_modules\n");
  assert.equal(setup(recorded, "p-one").status, 0);
  assert.equal(
    readFileSync(join(recorded, ".claude", ".agent-brains-manifest"), "utf8").includes(".gitignore .claude/skills"),
    true,
    "an added rule must be recorded",
  );
  rmLink(join(recorded, ".claude", "skills"));
  const un2 = unlink(recorded);
  assert.equal(un2.status, 0, un2.stderr);
  assert.ok(
    !readFileSync(join(recorded, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "a recorded rule must be cleaned even without its link",
  );
  assert.ok(readFileSync(join(recorded, ".gitignore"), "utf8").split(/\r?\n/).includes("node_modules"));
});

test("a repo project keeps its manifest in the Git metadata, invisible to Git", () => {
  const project = newProject("claude-manifest-git");
  execFileSync("git", ["init", "-q", project]);
  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(join(project, ".gitignore")), "setup still never creates a .gitignore");
  const metadataManifest = metadataManifestPath(project);
  assert.ok(existsSync(metadataManifest), "the manifest must live inside the Git metadata");
  assert.equal(
    readFileSync(metadataManifest, "utf8").split(/\r?\n/)[0],
    "# agent-brains manifest",
    "the manifest must carry the creation marker",
  );
  assert.ok(!existsSync(join(project, ".claude", ".agent-brains-manifest")), "no fallback manifest in a repository");
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "the manifest must not appear as untracked");
});

test("a foreign .claude/skills symlink survives setup AND unlink", () => {
  const project = newProject("claude-foreign-link");
  mkdirSync(join(project, ".claude"), { recursive: true });
  symlinkSync(join(foreignStore, "foreign-skill"), claudeLink(project));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(isSymlink(claudeLink(project)));
  assert.equal(linkDest(claudeLink(project)), join(foreignStore, "foreign-skill"));
  assert.match(res.stdout, /\.claude\/skills is a foreign symlink/);

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.ok(isSymlink(claudeLink(project)), "foreign link must survive unlink");
  assert.equal(linkDest(claudeLink(project)), join(foreignStore, "foreign-skill"));
  assert.ok(existsSync(join(project, ".claude")), ".claude must be kept while it holds a foreign link");
});

test("full setup over a foreign real .agents dir does not attach .claude/skills", () => {
  const project = newProject("claude-full-foreign-agents");
  mkdirSync(join(project, ".agents", "skills"), { recursive: true });
  writeFileSync(join(project, ".agents", "skills", "user.md"), "user content\n");

  const res = setup(project, "full");
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!isSymlink(join(project, ".agents")), "the foreign .agents dir must be preserved");
  assert.ok(!existsSync(join(project, ".claude")), "no .claude/skills may point at content we do not own");
  assert.match(res.stdout, /\.claude\/skills not created/);
});

test("unlink removes the managed .claude/skills link; .claude is removed only when empty", () => {
  const project = newProject("claude-unlink-empty");
  assert.equal(setup(project, "p-one").status, 0);
  const res = unlink(project);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\.claude\/skills symlink removed/);
  assert.ok(!existsSync(claudeLink(project)));
  assert.ok(!existsSync(join(project, ".claude")), "an empty .claude must not survive unlink");
  assert.ok(!existsSync(join(project, ".agents")));
  assert.ok(!existsSync(join(project, ".opencode")));

  // user content in .claude survives unlink and keeps the directory in place
  const withContent = newProject("claude-unlink-content");
  assert.equal(setup(withContent, "p-one").status, 0);
  writeFileSync(join(withContent, ".claude", "settings.local.json"), "{}\n");
  const res2 = unlink(withContent);
  assert.equal(res2.status, 0, res2.stderr);
  assert.ok(!existsSync(join(claudeLink(withContent))));
  assert.equal(
    readFileSync(join(withContent, ".claude", "settings.local.json"), "utf8"),
    "{}\n",
    "user content must be preserved",
  );
  assert.match(res2.stdout, /\.claude\/ kept — has content beyond the removed link/);
});

test("setup adds .claude/skills to .gitignore exactly once across repeated runs", () => {
  const project = newProject("gitignore-claude-skills");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  for (let i = 0; i < 2; i++) {
    const res = setup(project, "p-one");
    assert.equal(res.status, 0, res.stderr);
  }

  const lines = readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(lines.includes("node_modules"), "existing entries must be preserved");
  assert.equal(
    lines.filter((line) => line === ".claude/skills").length,
    1,
    ".claude/skills must appear exactly once",
  );
});

// ---------------------------------------------------------------------------
// Fourth review round: no writes through a symlinked .gitignore or .git/info,
// .gitignore permissions preserved, manifest marker ownership, anchored and
// newline-safe local exclusion.
// ---------------------------------------------------------------------------

test("setup never appends rules through a symlinked .gitignore", () => {
  const project = newProject("gitignore-symlink-setup");
  const external = join(workspace, "external-gitignore.txt");
  writeFileSync(external, "user-rules\n");
  symlinkSync(external, join(project, ".gitignore"));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /gitignore is a symlink .* — gitignore update skipped/);
  assert.equal(
    readFileSync(external, "utf8"),
    "user-rules\n",
    "no rule may land in the external file",
  );
  // the rest of the installation is unaffected
  assert.ok(isSymlink(join(project, ".opencode")));
  assert.ok(existsSync(join(project, ".agents", "skills", "alpha", "SKILL.md")));
  assert.ok(existsSync(join(project, ".claude", ".agent-brains-manifest")));
});

test("setup never writes into an external .git/info directory", () => {
  const project = newProject("gitinfo-symlink-setup");
  execFileSync("git", ["init", "-q", project]);
  const externalInfo = join(workspace, "external-git-info");
  mkdirSync(externalInfo, { recursive: true });
  writeFileSync(join(externalInfo, "exclude"), "keep-me\n");
  rmSync(join(project, ".git", "info"), { recursive: true });
  symlinkSync(externalInfo, join(project, ".git", "info"));

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    readFileSync(join(externalInfo, "exclude"), "utf8"),
    "keep-me\n",
    "the external exclude file must not receive our entry",
  );
  assert.ok(!existsSync(join(externalInfo, ".agent-brains-manifest")), "nothing external may be created");
});

test("unlink preserves the .gitignore permissions across the rewrite", () => {
  const project = newProject("gitignore-mode");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  chmodSync(join(project, ".gitignore"), 0o644);
  const modeBefore = statSync(join(project, ".gitignore")).mode & 0o777;
  assert.equal(modeBefore, 0o644);

  assert.equal(setup(project, "p-one").status, 0);
  assert.equal(
    statSync(join(project, ".gitignore")).mode & 0o777,
    modeBefore,
    "setup's append must not change the mode either",
  );

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.equal(
    statSync(join(project, ".gitignore")).mode & 0o777,
    modeBefore,
    "the rewrite must restore the original permissions",
  );
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"));
});

test("a foreign regular manifest never authorizes removals", () => {
  const project = newProject("claude-foreign-manifest");
  mkdirSync(join(project, ".claude"), { recursive: true });
  mkdirSync(join(project, ".agents", "skills", "mine"), { recursive: true });
  writeFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "--- mine ---\n");
  symlinkSync("../.agents/skills", join(project, ".claude", "skills"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  execFileSync("git", ["init", "-q", project]);
  // a foreign regular file at the metadata path: setup must refuse it and
  // never append records that unlink could honor
  const foreignManifest = metadataManifestPath(project);
  mkdirSync(dirname(foreignManifest), { recursive: true });
  writeFileSync(foreignManifest, ".claude/skills ../.agents/skills\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /provenance manifest exists and is NOT an agent-brains manifest — preserved/);
  assert.equal(
    readFileSync(foreignManifest, "utf8"),
    ".claude/skills ../.agents/skills\n",
    "no record may be appended to a foreign manifest",
  );
  assert.ok(
    !readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "no gitignore rule without our own manifest",
  );

  // unlink must refuse the foreign file: its records never authorize
  // removals, and the file itself is never deleted
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /no agent-brains manifest/);
  assert.equal(readFileSync(foreignManifest, "utf8"), ".claude/skills ../.agents/skills\n");
  assert.ok(isSymlink(join(project, ".claude", "skills")), "the user's alias must survive");
  assert.equal(readFileSync(join(project, ".agents", "skills", "mine", "SKILL.md"), "utf8"), "--- mine ---\n");
});

test("unlink refuses a symlinked manifest that setup would refuse too", () => {
  const project = newProject("claude-manifest-symlink-unlink");
  const externalManifest = join(workspace, "external-unlink-manifest.txt");
  writeFileSync(externalManifest, ".claude/skills ../.agents/skills\n");
  assert.equal(setup(project, "p-one").status, 0);
  // after a legit setup, the manifest is swapped for a symlink carrying
  // records that look exactly like ours
  rmSync(join(project, ".claude", ".agent-brains-manifest"));
  symlinkSync(externalManifest, join(project, ".claude", ".agent-brains-manifest"));

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /no agent-brains manifest/);
  assert.ok(isSymlink(join(project, ".claude", "skills")), "the link must not be removed through the symlinked manifest");
  assert.equal(readFileSync(externalManifest, "utf8"), ".claude/skills ../.agents/skills\n", "the external manifest must be untouched");
  assert.ok(existsSync(join(project, ".claude")));
});

test("a subdirectory project keeps its manifest in the repository's Git metadata", () => {
  const repo = newProject("claude-subdir-repo");
  execFileSync("git", ["init", "-q", repo]);
  const project = join(repo, "sub", "dir", "proj");
  mkdirSync(project, { recursive: true });

  const res = spawnSync("bash", [join(fixture, "setup.sh"), project, "p-one"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(join(project, ".gitignore")), "setup still never creates a .gitignore");
  const metadataManifest = metadataManifestPath(project);
  assert.ok(existsSync(metadataManifest), "the manifest must live inside the repository's Git metadata");
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "the manifest must not appear as untracked");
});

// ---------------------------------------------------------------------------
// Fifth review round: the exclusion checks follow the manifest validation
// outcome, the rewrite preserves bytes exactly, the exclusion goes to the
// shared info/exclude for linked worktrees and escapes glob metacharacters.
// ---------------------------------------------------------------------------

test("a linked worktree keeps its manifest in its own Git metadata", () => {
  const main = newProject("wt-main");
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"]);
  execFileSync("git", ["-C", main, "worktree", "add", join(workspace, "wt-linked")]);
  const project = join(workspace, "wt-linked");

  // the main checkout keeps a USER manifest: the worktree installation must
  // never hide it (the old shared-exclude entry did exactly that)
  mkdirSync(join(main, ".claude"), { recursive: true });
  writeFileSync(join(main, ".claude", ".agent-brains-manifest"), "user manifest\n");

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  const privateManifest = metadataManifestPath(project);
  assert.ok(existsSync(privateManifest), "the worktree manifest must live in the worktree's own metadata");
  const sharedExclude = join(main, ".git", "info", "exclude");
  if (existsSync(sharedExclude)) {
    assert.ok(
      !readFileSync(sharedExclude, "utf8").includes("agent-brains-manifest"),
      "no shared-exclude entry may hide manifests in other worktrees",
    );
  }
  const checkIgnore = spawnSync("git", ["-C", main, "check-ignore", ".claude/.agent-brains-manifest"], { encoding: "utf8" });
  assert.notEqual(checkIgnore.status, 0, "the main checkout's manifest must stay visible");
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "the worktree manifest must not appear as untracked");

  // unlink in the worktree removes the worktree manifest and leaves the
  // main checkout's file alone
  assert.equal(unlink(project).status, 0);
  assert.ok(!existsSync(privateManifest), "the worktree manifest is cleaned by its own unlink");
  assert.equal(readFileSync(join(main, ".claude", ".agent-brains-manifest"), "utf8"), "user manifest\n");
  const checkIgnore2 = spawnSync("git", ["-C", main, "check-ignore", ".claude/.agent-brains-manifest"], { encoding: "utf8" });
  assert.notEqual(checkIgnore2.status, 0, "still visible after the worktree unlink");
});

test("a project under a directory with metacharacters keeps its manifest in the Git metadata", () => {
  const repo = newProject("claude-glob-repo");
  execFileSync("git", ["init", "-q", repo]);
  const project = join(repo, "pkg[web]", "proj");
  mkdirSync(project, { recursive: true });

  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  // the manifest lives inside the Git metadata: no ignore pattern is written
  // at all, so a metacharacter directory name cannot be misread as a glob
  assert.ok(existsSync(metadataManifestPath(project)));
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "the manifest must not appear as untracked");
});

test("the gitignore rewrite preserves the original trailing-newline convention", () => {
  const project = newProject("claude-last-line-no-nl");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  // simulate a user edit stripping the final newline (entries unchanged):
  // the rewrite must not add one back behind the user's back
  const beforeContent = readFileSync(join(project, ".gitignore"), "utf8");
  const stripped = beforeContent.replace(/\n$/, "");
  writeFileSync(join(project, ".gitignore"), stripped);
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").endsWith("\n"));

  const expected = stripped
    .split(/\r?\n/)
    .filter((line) => line !== ".claude/skills")
    .join("\n");
  assert.equal(unlink(project).status, 0);
  assert.equal(
    readFileSync(join(project, ".gitignore"), "utf8"),
    expected,
    "every other line stays byte for byte, without an added trailing newline",
  );
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").endsWith("\n"));

  // a file that DID end with a newline keeps it
  const project2 = newProject("claude-last-line-nl");
  writeFileSync(join(project2, ".gitignore"), "node_modules\n");
  assert.equal(setup(project2, "p-one").status, 0);
  assert.equal(unlink(project2).status, 0);
  assert.ok(readFileSync(join(project2, ".gitignore"), "utf8").endsWith("\n"));
});

// ---------------------------------------------------------------------------
// Sixth review round: a failed cleanup keeps the record pending, and the
// replacement happens only after a successful rewrite.
// ---------------------------------------------------------------------------

test("a failed gitignore cleanup keeps the record pending for a second unlink", () => {
  const project = newProject("claude-cleanup-retry");
  execFileSync("git", ["init", "-q", project]);
  const stubDir = join(workspace, "stub-awk");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "awk"), "#!/bin/sh\nexit 2\n");
  chmodSync(join(stubDir, "awk"), 0o755);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  const metadataManifest = metadataManifestPath(project);
  const stubEnv = { ...process.env, PATH: `${stubDir}:${process.env.PATH}` };

  assert.equal(setup(project, "p-one").status, 0);

  // first unlink with a broken awk: the rule stays in place AND the
  // manifest record survives, so the cleanup stays pending
  const failed = spawnSync("bash", [join(fixture, "unlink.sh"), project], { encoding: "utf8", env: stubEnv });
  assert.equal(failed.status, 1, "an incomplete cleanup must not report success");
  assert.doesNotMatch(failed.stdout, /🎉 Done!/);
  assert.match(failed.stdout, /cleanup is incomplete/);
  assert.match(failed.stdout, /could not rewrite .gitignore safely — '\.claude\/skills' left in place/);
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"),
    "the rule must stay after a failed rewrite",
  );
  // the completed link cleanup dropped its own record; the pending rule
  // record survives (finding: completed records must not be replayed)
  assert.doesNotMatch(
    readFileSync(metadataManifest, "utf8"),
    /^\.claude\/skills /m,
    "the completed link record must be dropped",
  );
  // a pending removal is recorded as an intent carrying the artifact
  // identity, so an interrupted retry can be reconciled
  assert.match(
    readFileSync(metadataManifest, "utf8"),
    /^\.gitignore \.claude\/skills( removing \S+)?$/m,
    "the pending rule record must survive",
  );

  // a second unlink with a working awk completes the pending cleanup
  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Removed '\.claude\/skills' from \.gitignore/);
  assert.ok(
    !readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"),
    "the pending rule is removed by the retry",
  );
  assert.ok(!existsSync(metadataManifest), "the manifest is cleaned once the cleanup completed");
});

// ---------------------------------------------------------------------------
// Seventh review round: the manifest location is keyed per project, its
// parent directory is never followed through a symlink, a failed replacement
// keeps the record pending, and a later git init can recover the manifest.
// ---------------------------------------------------------------------------

test("setup and unlink never follow a symlinked manifest parent directory", () => {
  const repo = newProject("claude-manifest-parent-symlink");
  execFileSync("git", ["init", "-q", repo]);
  const external = join(workspace, "external-manifest-dir");
  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, "keep.txt"), "keep\n");
  symlinkSync(external, join(repo, ".git", "agent-brains"));

  const res = setup(repo, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /the manifest directory is a symlink .* — preserved, \.claude\/skills not created/);
  assert.ok(!existsSync(join(repo, ".claude", "skills")), "no link may be created through a symlinked parent");
  assert.deepEqual(readdirSync(external), ["keep.txt"], "nothing may be written outside the repository");

  const un = unlink(repo);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /the manifest directory is a symlink .* — its manifest is not used/);
  assert.deepEqual(readdirSync(external), ["keep.txt"], "nothing may be removed outside the repository");
});

test("a failed .gitignore replacement is reported and keeps the record pending", () => {
  const project = newProject("claude-mv-retry");
  execFileSync("git", ["init", "-q", project]);
  // fail only the move that replaces .gitignore: the manifest rewrite works
  const realMv = execFileSync("bash", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
  const stubDir = join(workspace, "stub-mv");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, "mv"),
    `#!/bin/sh\nfor last; do :; done\ncase "$last" in\n  */.gitignore) exit 1 ;;\nesac\nexec ${realMv} "$@"\n`,
  );
  chmodSync(join(stubDir, "mv"), 0o755);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  const metadataManifest = metadataManifestPath(project);
  assert.equal(setup(project, "p-one").status, 0);

  const failed = spawnSync("bash", [join(fixture, "unlink.sh"), project], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  });
  assert.equal(failed.status, 1, "an incomplete cleanup must not report success");
  assert.doesNotMatch(failed.stdout, /🎉 Done!/);
  assert.match(failed.stdout, /cleanup is incomplete/);
  assert.match(failed.stdout, /could not replace \.gitignore — '\.claude\/skills' left in place/);
  assert.doesNotMatch(failed.stdout, /Removed '\.claude\/skills' from \.gitignore/);
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"),
    "the rule must stay after a failed replacement",
  );
  // the link cleanup completed, so its record is gone; the rule removal
  // failed, so its record was put back for the retry
  assert.doesNotMatch(readFileSync(metadataManifest, "utf8"), /^\.claude\/skills /m);
  assert.match(readFileSync(metadataManifest, "utf8"), /^\.gitignore \.claude\/skills( removing \S+)?$/m);

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Removed '\.claude\/skills' from \.gitignore/);
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"));
  assert.ok(!existsSync(metadataManifest), "the manifest is cleaned once the retry completed");
});

test("two projects sharing one worktree keep separate manifests", () => {
  const repo = newProject("claude-two-projects");
  execFileSync("git", ["init", "-q", repo]);
  const a = join(repo, "a");
  const b = join(repo, "b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });

  assert.equal(setup(a, "p-one").status, 0);
  const manifestA = metadataManifestPath(a);
  assert.ok(existsSync(manifestA), "a's manifest lives in its keyed metadata slot");

  // b has a user alias at the same relative target, without any setup there
  mkdirSync(join(b, ".claude"), { recursive: true });
  symlinkSync("../.agents/skills", join(b, ".claude", "skills"));

  const un = unlink(b);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /no agent-brains manifest/);
  assert.ok(isSymlink(join(b, ".claude", "skills")), "b's user alias must survive");
  assert.ok(existsSync(manifestA), "a's manifest must not be consumed by b's unlink");
  assert.ok(isSymlink(join(a, ".claude", "skills")), "a's link must survive");
  assert.ok(
    readFileSync(manifestA, "utf8").includes(".claude/skills ../.agents/skills"),
    "a's record must stay intact",
  );
});

test("unlink recovers a manifest written before a later git init", () => {
  const project = newProject("claude-late-git-init");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const legacy = join(project, ".claude", ".agent-brains-manifest");
  assert.ok(existsSync(legacy), "outside Git the manifest lives in .claude");

  execFileSync("git", ["init", "-q", project]);
  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /recovering the manifest from before this project became a Git repository/);
  assert.ok(!existsSync(join(project, ".claude", "skills")));
  assert.ok(!existsSync(legacy), "the legacy manifest is cleaned by the recovery");
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"));
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "no manifest is left visible after git init");
});

test("setup migrates a pre-git manifest into the Git metadata", () => {
  const project = newProject("claude-late-git-setup");
  assert.equal(setup(project, "p-one").status, 0);
  const legacy = join(project, ".claude", ".agent-brains-manifest");
  assert.ok(existsSync(legacy));

  execFileSync("git", ["init", "-q", project]);
  const res = setup(project, "p-one");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /moved the provenance manifest into the Git metadata/);
  assert.ok(!existsSync(legacy), "the legacy manifest must not stay visible");
  const migrated = metadataManifestPath(project);
  assert.ok(existsSync(migrated));
  assert.ok(readFileSync(migrated, "utf8").includes(".claude/skills ../.agents/skills"));
  const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"));

  assert.equal(unlink(project).status, 0);
  assert.ok(!existsSync(migrated));
});

// ---------------------------------------------------------------------------
// Eighth review round: the manifest key survives moving the checkout, a
// completed record is never replayed, a non-directory manifest path is a
// reported conflict, and an incomplete cleanup exits non-zero.
// ---------------------------------------------------------------------------

test("moving the whole checkout keeps the provenance manifest reachable", () => {
  const repo = newProject("claude-moved");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  assert.equal(setup(repo, "full").status, 0);
  assert.ok(existsSync(metadataManifestPath(repo)));

  const moved = join(workspace, "claude-moved-renamed");
  renameSync(repo, moved);

  const un = unlink(moved);
  assert.equal(un.status, 0, un.stderr);
  assert.doesNotMatch(un.stdout, /no agent-brains manifest/);
  assert.ok(!existsSync(join(moved, ".claude", "skills")), "the recorded link must be removed after the move");
  assert.ok(!existsSync(join(moved, ".agents")));
  assert.ok(
    !readFileSync(join(moved, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "the recorded rule must be removed after the move",
  );
  assert.ok(!existsSync(metadataManifestPath(moved)), "the manifest must be cleaned after the move");
  const porcelain = execFileSync("git", ["-C", moved, "status", "--porcelain"], { encoding: "utf8" });
  assert.ok(!porcelain.includes("agent-brains"), "no manifest is left visible after the move");
});

test("a completed record never removes a .gitignore rule the user re-adds", () => {
  const project = newProject("claude-readded-rule");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);

  // the user replaces the recorded link with real content
  rmLink(claudeLink(project));
  mkdirSync(join(project, ".claude", "skills", "local"), { recursive: true });
  writeFileSync(join(project, ".claude", "skills", "local", "SKILL.md"), "--- local ---\n");

  const first = unlink(project);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(
    !readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "the rule follows the removed link",
  );
  const manifest = metadataManifestPath(project);
  assert.ok(existsSync(manifest), "the preserved path keeps the manifest");
  assert.doesNotMatch(
    readFileSync(manifest, "utf8"),
    /^\.gitignore \.claude\/skills$/m,
    "the completed rule record must be dropped",
  );
  assert.match(readFileSync(manifest, "utf8"), /^\.claude\/skills /m, "the preserved link record must stay");

  // the user re-adds the same rule for their own real directory
  writeFileSync(
    join(project, ".gitignore"),
    `${readFileSync(join(project, ".gitignore"), "utf8")}.claude/skills\n`,
  );
  const second = unlink(project);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "a rule the user added after the completed cleanup must survive",
  );
  assert.ok(existsSync(join(project, ".claude", "skills", "local", "SKILL.md")), "the user content stays");
});

test("a non-directory at the manifest path is reported and the Claude step is skipped", () => {
  const project = newProject("claude-manifest-file");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".git", "agent-brains"), "not a directory\n");
  writeFileSync(join(project, ".gitignore"), "node_modules\n");

  const res = setup(project, "full");
  assert.equal(res.status, 0, res.stderr, "an occupied optional path must not abort the run");
  assert.match(
    res.stdout,
    /provenance manifest directory is not a directory .* — preserved, \.claude\/skills not created/,
  );
  assert.match(res.stdout, /🎉 Done!/, "the other steps still complete");
  assert.ok(isSymlink(join(project, ".opencode")));
  assert.ok(isSymlink(join(project, ".agents")));
  assert.ok(!existsSync(join(project, ".claude")), "no .claude may be created for a refused step");
  assert.ok(!readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"));
  assert.equal(readFileSync(join(project, ".git", "agent-brains"), "utf8"), "not a directory\n");

  const un = unlink(project);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /provenance manifest directory is not a directory .* — its manifest is not used/);
  assert.ok(!existsSync(join(project, ".agents")));
  assert.equal(readFileSync(join(project, ".git", "agent-brains"), "utf8"), "not a directory\n");
});

test("a failed manifest write never leaves a completed .gitignore removal to replay", () => {
  const project = newProject("claude-manifest-write-retry");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const metadataManifest = metadataManifestPath(project);
  const manifestBefore = readFileSync(metadataManifest, "utf8");

  // only the manifest rewrite fails (its temp file lives in agent-brains/);
  // the .gitignore replacement would still succeed
  const realMktemp = execFileSync("bash", ["-c", "command -v mktemp"], { encoding: "utf8" }).trim();
  const stubDir = join(workspace, "stub-mktemp-manifest");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, "mktemp"),
    `#!/bin/sh\ncase "$1" in\n  */agent-brains/manifest-*) exit 1 ;;\nesac\nexec ${realMktemp} "$@"\n`,
  );
  chmodSync(join(stubDir, "mktemp"), 0o755);

  const failed = spawnSync("bash", [join(fixture, "unlink.sh"), project], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  });
  assert.equal(failed.status, 1);
  assert.match(
    failed.stdout,
    /could not update the provenance manifest — '\.claude\/skills' left in \.gitignore/,
  );
  assert.ok(isSymlink(claudeLink(project)), "nothing may be removed before the manifest write succeeds");
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "the rule must stay while its record is pending",
  );
  assert.equal(readFileSync(metadataManifest, "utf8"), manifestBefore, "the records must stay pending");

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.ok(!existsSync(claudeLink(project)), "the retry removes the recorded link");
  assert.ok(
    !readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "the retry removes the recorded rule",
  );
  assert.ok(!existsSync(metadataManifest), "the retry completes the cleanup");
});

// ---------------------------------------------------------------------------
// Tenth review round: a removal is committed in the manifest (as an intent
// carrying the artifact identity) BEFORE the artifact is touched. A SIGTERM
// between the two phases used to lose the record and let the next unlink
// report Done! with the artifact still in place; the retry must now reconcile
// the intent, while a replacement made after the attempt is preserved.
// ---------------------------------------------------------------------------

/** A stub executable that runs `kill -TERM $PPID` when it matches `guard`. */
const killingStub = (
  name: string,
  tool: string,
  guard: string,
): { dir: string; env: NodeJS.ProcessEnv } => {
  const real = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
  const dir = join(workspace, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, tool),
    `#!/bin/sh\ncase "$*" in\n  *${guard}*) kill -TERM "$PPID"; exit 143 ;;\nesac\nexec ${real} "$@"\n`,
  );
  chmodSync(join(dir, tool), 0o755);
  return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } };
};

test("a SIGTERM between the recorded intent and the link removal is reconciled by the next unlink", () => {
  const project = newProject("claude-intent-link");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const metadataManifest = metadataManifestPath(project);
  const stub = killingStub("stub-intent-rm", "rm", ".claude/skills");

  const killed = spawnSync("bash", [join(fixture, "unlink.sh"), project], { encoding: "utf8", env: stub.env });
  assert.notEqual(killed.status, 0, "the killed run must not report success");
  assert.ok(isSymlink(claudeLink(project)), "the link is still there when the run is interrupted");
  assert.match(
    readFileSync(metadataManifest, "utf8"),
    /^\.claude\/skills \.\.\/\.agents\/skills removing link:\d+:\d+$/m,
    "the pending removal must be recorded before the artifact is touched",
  );

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /\.claude\/skills symlink removed/);
  assert.doesNotMatch(retry.stdout, /preserved/, "the untouched link must be resumed, not preserved");
  assert.ok(!existsSync(claudeLink(project)));
  assert.ok(!existsSync(metadataManifest), "the reconciled cleanup leaves no record behind");
});

test("a SIGTERM between the recorded intent and the rule removal is reconciled by the next unlink", () => {
  const project = newProject("claude-intent-rule");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const metadataManifest = metadataManifestPath(project);
  const stub = killingStub("stub-intent-mv", "mv", ".gitignore");

  const killed = spawnSync("bash", [join(fixture, "unlink.sh"), project], { encoding: "utf8", env: stub.env });
  assert.notEqual(killed.status, 0);
  const rules = (): string[] => readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(rules().includes(".claude/skills"), "the rule is still there when the run is interrupted");
  assert.match(
    readFileSync(metadataManifest, "utf8"),
    /^\.gitignore \.claude\/skills removing file:\d+:\d+$/m,
    "the pending rule removal must be recorded before .gitignore is rewritten",
  );

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Removed '\.claude\/skills' from \.gitignore/);
  assert.ok(!rules().includes(".claude/skills"));
  assert.ok(!existsSync(metadataManifest));
});

test("a rule the user re-adds after an interrupted removal is preserved by later unlinks", () => {
  const project = newProject("claude-intent-rule-readd");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const metadataManifest = metadataManifestPath(project);
  const stub = killingStub("stub-intent-mv-readd", "mv", ".gitignore");

  spawnSync("bash", [join(fixture, "unlink.sh"), project], { encoding: "utf8", env: stub.env });
  // the user edits .gitignore after the interruption (here: re-adds the rule)
  assert.ok(readFileSync(join(project, ".gitignore"), "utf8").includes(".claude/skills"));
  writeFileSync(join(project, ".gitignore"), "node_modules\n.claude/skills\n");

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /\.gitignore changed after an interrupted removal — '\.claude\/skills' preserved/);
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "a rule the user put back must survive",
  );
  assert.ok(!existsSync(metadataManifest), "the stale intent is dropped; nothing stays pending");

  const third = unlink(project);
  assert.equal(third.status, 0, third.stderr);
  assert.ok(
    readFileSync(join(project, ".gitignore"), "utf8").split(/\r?\n/).includes(".claude/skills"),
    "a later unlink must not remove it either",
  );
});

test("a link the user replaces after an interrupted removal is preserved", () => {
  const project = newProject("claude-intent-link-replaced");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const stub = killingStub("stub-intent-rm-replaced", "rm", ".claude/skills");
  spawnSync("bash", [join(fixture, "unlink.sh"), project], { encoding: "utf8", env: stub.env });

  // the user replaces the link with their own one (same raw target, new inode)
  rmLink(claudeLink(project));
  symlinkSync("../.agents/skills", claudeLink(project));

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /\.claude\/skills changed after an interrupted removal — preserved/);
  assert.ok(isSymlink(claudeLink(project)), "the user's replacement must stay");
});

test("a removal that completed but could not be finalized is only finalized by the retry", () => {
  const project = newProject("claude-intent-finalize");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, ".gitignore"), "node_modules\n");
  assert.equal(setup(project, "p-one").status, 0);
  const metadataManifest = metadataManifestPath(project);

  // fail only the SECOND manifest rewrite: the intent is written, the link is
  // removed, and its finalization fails
  const realMktemp = execFileSync("bash", ["-c", "command -v mktemp"], { encoding: "utf8" }).trim();
  const counter = join(workspace, "finalize-count");
  const stubDir = join(workspace, "stub-finalize-mktemp");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, "mktemp"),
    `#!/bin/sh\ncase "$1" in\n  */agent-brains/manifest-*)\n    n=$(cat "${counter}" 2>/dev/null || echo 0)\n    n=$((n + 1)); printf '%s' "$n" > "${counter}"\n    [ "$n" -ge 2 ] && exit 1 ;;\nesac\nexec ${realMktemp} "$@"\n`,
  );
  chmodSync(join(stubDir, "mktemp"), 0o755);
  const failed = spawnSync("bash", [join(fixture, "unlink.sh"), project], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
  });
  assert.equal(failed.status, 1, "an unfinished cleanup must not report success");
  assert.doesNotMatch(failed.stdout, /🎉 Done!/);
  assert.ok(!existsSync(claudeLink(project)), "the link removal itself completed");
  assert.match(readFileSync(metadataManifest, "utf8"), /removing/, "the intent stays until it is finalized");

  const retry = unlink(project);
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /\.claude\/skills symlink removed/);
  assert.ok(!existsSync(metadataManifest), "the retry finalizes without acting on anything else");
});
