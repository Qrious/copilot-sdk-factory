import assert from "node:assert/strict";
import { test } from "node:test";
import { branchesFor, readStart, startText, usableBranch } from "../../../packages/shared/src/startBranch.ts";

const repo = { defaultBranch: "main", baseBranch: "linux" };

test("start branch: left out, or the default branch itself, is the repository's own start", () => {
  assert.deepEqual(readStart({}, repo), { choice: {} });
  assert.deepEqual(readStart({ startBranch: "  " }, repo), { choice: {} });
  assert.deepEqual(readStart({ startBranch: "main" }, repo), { choice: {} });
  assert.deepEqual(readStart({ startBranch: "refs/heads/main" }, repo), { choice: {} });
});

test("start branch: a branch to start from, with or without continuing on it", () => {
  assert.deepEqual(readStart({ startBranch: " feature/orders-export " }, repo), { choice: { startBranch: "feature/orders-export" } });
  assert.deepEqual(readStart({ startBranch: "refs/heads/feature/x", sameBranch: true }, repo), { choice: { startBranch: "feature/x", sameBranch: true } });
  assert.deepEqual(readStart({ startBranch: "linux" }, repo), { choice: { startBranch: "linux" } }, "starting from the base branch on a branch of its own is allowed");
  assert.deepEqual(readStart({ startBranch: "feature/x", sameBranch: "yes" }, repo), { choice: { startBranch: "feature/x" } }, "only true continues");
});

test("start branch: what cannot be asked for is said in words", () => {
  const problem = (body: Parameters<typeof readStart>[0]) => (readStart(body, repo) as { problem: string }).problem;
  assert.match(problem({ sameBranch: true }), /say which branch/);
  assert.match(problem({ startBranch: "main", sameBranch: true }), /never pushes to main, the default branch/);
  assert.match(problem({ startBranch: "linux", sameBranch: true }), /never pushes to linux, the repository's base branch/);
  assert.match(problem({ startBranch: 7 }), /must be a branch name/);
  for (const bad of ["two words", "-flag", "a..b", "x;rm -rf", "feature/", "a//b", "x.lock", "$(id)", "a:b", "+main"]) {
    assert.equal(usableBranch(bad), false, bad);
    assert.match(problem({ startBranch: bad }), /is not a branch name/, bad);
  }
});

test("start branch: a task of its own goes back into its start branch; one that continues is compared with the default branch", () => {
  const full = { id: "r", defaultBranch: "main", baseBranch: "linux" };
  assert.equal(branchesFor(full, {}), full, "no choice: the repository as configured");
  assert.deepEqual(branchesFor(full, { startBranch: "feature/x" }), { id: "r", defaultBranch: "feature/x" }, "and the base branch is left out");
  assert.deepEqual(branchesFor(full, { startBranch: "feature/x", sameBranch: true }), { id: "r", defaultBranch: "main" });
  assert.equal(startText({}), undefined);
  assert.match(startText({ startBranch: "feature/x" })!, /pull request goes into feature\/x/);
  assert.match(startText({ startBranch: "feature/x", sameBranch: true })!, /Continues on the branch feature\/x/);
});
