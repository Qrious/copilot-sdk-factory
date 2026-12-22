import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { changeFromGit } from "../../../apps/broker/src/change.ts";

// A repository on disk stands in for Azure DevOps: the broker fetches it with git, as it would the real one.
const origin = mkdtempSync(join(tmpdir(), "cf-change-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim();
const write = (path: string, text: string) => {
  mkdirSync(join(origin, path, ".."), { recursive: true });
  writeFileSync(join(origin, path), text);
};
after(() => rmSync(origin, { recursive: true, force: true }));

git("init", "--quiet", "--initial-branch", "main");
write("src/export.ts", "export const a = 1;\n");
write("src/old-name.ts", Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n");
write("tests/export.test.ts", "test('a', () => {});\n");
write("tests/gone.test.ts", "test('gone', () => {});\n");
git("add", "-A");
git("commit", "--quiet", "-m", "start");
git("checkout", "--quiet", "-b", "factory/g1-change");
write("src/export.ts", "export const a = 2;\nexport const b = 3;\n");
write("tests/export.test.ts", "test.skip('a', () => {});\n");
git("mv", "src/old-name.ts", "src/new-name.ts");
git("rm", "--quiet", "tests/gone.test.ts");
git("add", "-A");
git("commit", "--quiet", "-m", "the change");
const head = git("rev-parse", "HEAD");
// The default branch moves on after the branch left it; that is no part of the change.
git("checkout", "--quiet", "main");
write("README.md", "later\n");
git("add", "-A");
git("commit", "--quiet", "-m", "later on main");

const access = { url: `file://${origin}`, env: {} };

test("the broker finds out what a branch changes from its own fetch: the commit, the files, the lines and the skipped test", async () => {
  const change = await changeFromGit(access, "main", "factory/g1-change");
  assert.equal(change.head, head);
  assert.deepEqual(change.files, [
    { path: "src/export.ts", status: "M", test: false },
    { path: "src/new-name.ts", status: "R", test: false, from: "src/old-name.ts" },
    { path: "tests/export.test.ts", status: "M", test: true },
    { path: "tests/gone.test.ts", status: "D", test: true },
  ]);
  assert.equal(change.lines, 6, "two added and one deleted in the source, one each in the test, one deleted test line; nothing of main's later commit");
  assert.deepEqual(change.guards?.map((g) => g.class), ["skipped"]);
  assert.deepEqual(change.checks, []);
});

test("the broker looks up the tests a verdict names in the commit it fetched", async () => {
  const verdict = {
    verdict: "approve", summary: "", test_gaps: [], concerns: [], prior_findings: [],
    functional_impact: { present: false, uncertain: false, description: "", evidence: "" },
    hunks: [{ file: "src/export.ts", hunk: "*", class: "task", evidence: "", covered_by: ["tests/export.test.ts::a", "tests/missing.test.ts"] }],
    // The deleted test is said to have gone with code that is still there.
    obsolete_tests: [{ test: "tests/gone.test.ts", removed_code: "src/export.ts" }],
  };
  const change = await changeFromGit(access, "main", "factory/g1-change", [verdict]);
  assert.deepEqual(change.checks?.map((c) => c.class).sort(), ["coverage", "deleted_to_pass"]);
  assert.match(change.checks!.find((c) => c.class === "coverage")!.text, /tests\/missing.test.ts is named/);
  // A verdict in no shape at all is the API's to refuse; the facts still come back.
  assert.equal((await changeFromGit(access, "main", "factory/g1-change", [{ nonsense: true }])).head, head);
});

test("a branch that is not there, or a name that is not a branch name, is an error and not an empty change", async () => {
  await assert.rejects(changeFromGit(access, "main", "factory/nope"), /git fetch failed/);
  await assert.rejects(changeFromGit(access, "main", "--upload-pack=x"), /not a branch name the broker fetches/);
});

test("the broker reads the goal's OpenSpec change from the branch: whether the proposal is there, and which tasks are ticked", async () => {
  git("checkout", "--quiet", "factory/g1-change");
  write("openspec/changes/g1-export/proposal.md", "## Why\n\nBecause.\n");
  write("openspec/changes/g1-export/tasks.md", "## 1. Tasks\n\n- [x] 1.1 Add the writer\n- [ ] 1.2 Add the endpoint\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "the change's files");
  git("checkout", "--quiet", "main");
  const found = await changeFromGit(access, "main", "factory/g1-change", [], "g1-export");
  assert.deepEqual(found.openspec, { proposal: true, tasks: { done: 1, total: 2, open: ["1.2 Add the endpoint"] } });
  assert.deepEqual((await changeFromGit(access, "main", "factory/g1-change", [], "g1-other")).openspec, { proposal: false, tasks: { done: 0, total: 0, open: [] } }, "another change's files do not count");
  assert.equal((await changeFromGit(access, "main", "factory/g1-change")).openspec, undefined, "not looked up unless asked");
  await assert.rejects(changeFromGit(access, "main", "factory/g1-change", [], "../../etc"), /not a change name/);
});
