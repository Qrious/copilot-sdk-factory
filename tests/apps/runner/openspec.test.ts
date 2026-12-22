import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Assignment } from "@cf/shared";
import { fixPrompt, openspecSection, validateChange, writeChange } from "../../../apps/runner/src/openspec.ts";
import { prompt } from "../../../apps/runner/src/session.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-openspec-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  writeFileSync(join(dir, "README.md"), "start\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "start");
  return dir;
}
const log = (dir: string) => execFileSync("git", ["log", "--format=%s"], { cwd: dir, encoding: "utf8" }).trim().split("\n");

test("openspec: the runner writes the change once, only inside its own folder, and commits it", async () => {
  const dir = repo();
  const spec = { changeId: "g1-export", tasksPerSession: 0, files: {
    "openspec/changes/g1-export/proposal.md": "## Why\n\nBecause.\n",
    "openspec/changes/g1-export/tasks.md": "## 1. Tasks\n\n- [ ] 1.1 Do it\n",
    "openspec/specs/orders/spec.md": "not the runner's to write",
    "openspec/changes/g1-export/../../../AGENTS.md": "nor this",
  } };
  assert.deepEqual(await writeChange(dir, spec), ["openspec/changes/g1-export/proposal.md", "openspec/changes/g1-export/tasks.md"]);
  assert.ok(!existsSync(join(dir, "openspec/specs")) && !existsSync(join(dir, "AGENTS.md")));
  assert.equal(log(dir)[0], "OpenSpec change g1-export: proposal, tasks and spec deltas");
  // A later session finds the files there, with the ticks earlier sessions made, and leaves them.
  writeFileSync(join(dir, "openspec/changes/g1-export/tasks.md"), "## 1. Tasks\n\n- [x] 1.1 Do it\n");
  assert.deepEqual(await writeChange(dir, spec), []);
  assert.match(readFileSync(join(dir, "openspec/changes/g1-export/tasks.md"), "utf8"), /\[x\]/);
  assert.deepEqual(await writeChange(dir, { changeId: "g1-export", tasksPerSession: 0 }), [], "no files to write after the first session");
});

test("openspec: the CLI's verdict on the change is valid, invalid with what it said, or not checked when there is no CLI", async () => {
  const asked: string[][] = [];
  const run = (code: number | "missing", output = "") => async (command: string, args: string[]) => { asked.push([command, ...args]); return { code, output }; };
  assert.deepEqual(await validateChange("/w", "g1-export", run(0)), { state: "valid" });
  assert.deepEqual(asked[0], ["openspec", "validate", "g1-export", "--strict", "--no-interactive"]);
  assert.deepEqual(await validateChange("/w", "g1-export", run(1, "MODIFIED \"X\" must include at least one scenario")), { state: "invalid", output: "MODIFIED \"X\" must include at least one scenario" });
  assert.equal((await validateChange("/w", "g1-export", run("missing"))).state, "unchecked");
  assert.match(fixPrompt("g1-export", "no scenario"), /openspec validate g1-export --strict[\s\S]*no scenario[\s\S]*openspec\/changes\/g1-export\//);
});

test("openspec: a build session is told to work through the tasks, tick what is done, and leave the main specs alone", () => {
  const assignment = { goalId: "g1", title: "Export", description: "Add it.", tier: "routine", repoId: "orders-api", defaultBranch: "main", branch: "factory/g1", path: "repo", alongside: [], commands: {}, timeoutMinutes: 30, openspec: { changeId: "g1-export", tasksPerSession: 2 } } as unknown as Assignment;
  const section = openspecSection(assignment).join("\n");
  assert.match(section, /`openspec\/changes\/g1-export\/`/);
  assert.match(section, /at most 2 in this session/);
  assert.match(section, /Tick nothing that is not done/);
  assert.match(section, /Do not change `openspec\/specs\/`/);
  assert.match(prompt(assignment), /# The OpenSpec change/);
  assert.doesNotMatch(openspecSection({ ...assignment, openspec: { changeId: "g1-export", tasksPerSession: 0 } }).join("\n"), /at most/);
  assert.doesNotMatch(prompt({ ...assignment, openspec: undefined }), /OpenSpec/);
});
