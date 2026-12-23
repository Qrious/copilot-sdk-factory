import assert from "node:assert/strict";
import { test } from "node:test";
import { branchesFor, readStart, startText, targetFor, usableBranch } from "../../../packages/shared/src/startBranch.ts";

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

const sha = "5D1F0C2E9A7B4C3D8E6F1A2B3C4D5E6F7A8B9C0D";

test("start branch: one that is not there yet is created from a branch or from a commit by its whole name", () => {
  assert.deepEqual(readStart({ startBranch: "release/2", createFrom: " main " }, repo), { choice: { startBranch: "release/2", createFrom: "main" } });
  assert.deepEqual(readStart({ startBranch: "release/2", sameBranch: true, createFrom: sha }, repo), { choice: { startBranch: "release/2", sameBranch: true, createFrom: sha.toLowerCase() } });
  assert.deepEqual(readStart({ startBranch: "release/2", createFrom: "" }, repo), { choice: { startBranch: "release/2" } }, "nothing to create from: the branch is taken to be there");
  const problem = (body: Parameters<typeof readStart>[0]) => (readStart(body, repo) as { problem: string }).problem;
  assert.match(problem({ createFrom: "main" }), /give the new branch's name under Start from/);
  assert.match(problem({ startBranch: "main", createFrom: sha }), /main is already there: it is the repository's default branch/);
  assert.match(problem({ startBranch: "linux", createFrom: sha }), /linux is already there: it is the repository's base branch/);
  assert.match(problem({ startBranch: "release/2", createFrom: "two words" }), /neither a branch name nor a commit/);
  assert.match(problem({ startBranch: "release/2", createFrom: "release/2" }), /cannot be created from itself/);
  assert.match(problem({ startBranch: "release/2", createFrom: 7 }), /must be a branch name or a commit/);
});

test("start branch: the task's own branch can have a name a person gives, never a branch the repository starts from", () => {
  assert.deepEqual(readStart({ branchName: " refs/heads/fix/rounding " }, repo), { choice: { branchName: "fix/rounding" } });
  assert.deepEqual(readStart({ startBranch: "release/2", branchName: "fix/rounding" }, repo), { choice: { startBranch: "release/2", branchName: "fix/rounding" } });
  const problem = (body: Parameters<typeof readStart>[0]) => (readStart(body, repo) as { problem: string }).problem;
  assert.match(problem({ branchName: "main" }), /never pushes to main, the repository's default branch/);
  assert.match(problem({ branchName: "linux" }), /never pushes to linux, the repository's base branch/);
  assert.match(problem({ branchName: "two words" }), /is not a branch name/);
  assert.match(problem({ startBranch: "release/2", branchName: "release/2" }), /cannot have the name of the branch it starts from/);
  assert.match(problem({ startBranch: "release/2", sameBranch: true, branchName: "fix/x" }), /continues on release\/2 works on that branch/);
});

test("start branch: the pull request goes where a person says, and saying where it goes anyway is no choice", () => {
  assert.deepEqual(readStart({ targetBranch: "release/2" }, repo), { choice: { targetBranch: "release/2" } });
  assert.deepEqual(readStart({ targetBranch: "main" }, repo), { choice: {} });
  assert.deepEqual(readStart({ startBranch: "feature/x", targetBranch: "feature/x" }, repo), { choice: { startBranch: "feature/x" } });
  assert.deepEqual(readStart({ startBranch: "feature/x", targetBranch: "main" }, repo), { choice: { startBranch: "feature/x", targetBranch: "main" } }, "not where it would go by itself");
  assert.deepEqual(readStart({ startBranch: "feature/x", sameBranch: true, targetBranch: "main" }, repo), { choice: { startBranch: "feature/x", sameBranch: true } });
  assert.deepEqual(readStart({ startBranch: "feature/x", sameBranch: true, targetBranch: "release/2" }, repo), { choice: { startBranch: "feature/x", sameBranch: true, targetBranch: "release/2" } });
  const problem = (body: Parameters<typeof readStart>[0]) => (readStart(body, repo) as { problem: string }).problem;
  assert.match(problem({ branchName: "fix/x", targetBranch: "fix/x" }), /cannot go from fix\/x into fix\/x/);
  assert.match(problem({ startBranch: "feature/x", sameBranch: true, targetBranch: "feature/x" }), /cannot go from feature\/x into feature\/x/);
  assert.match(problem({ targetBranch: "a..b" }), /is not a branch name/);

  assert.equal(targetFor(repo, {}), "main");
  assert.equal(targetFor(repo, { startBranch: "feature/x" }), "feature/x");
  assert.equal(targetFor(repo, { startBranch: "feature/x", sameBranch: true }), "main");
  assert.equal(targetFor(repo, { startBranch: "feature/x", targetBranch: "release/2" }), "release/2");
  assert.equal(startText({ targetBranch: "release/2" }), "Its pull request goes into release/2");
  assert.equal(startText({ startBranch: "release/2", createFrom: "main", createdCommit: sha.toLowerCase() }), "Starts from release/2; its pull request goes into release/2. release/2 was created for this task, from main (commit 5d1f0c2e9a)");
  assert.equal(startText({ startBranch: "release/2", sameBranch: true, createFrom: sha.toLowerCase() }), "Continues on the branch release/2, and on its pull request when it has one. release/2 was created for this task, from commit 5d1f0c2e9a");
});
