import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { abandonRebase, commitLeftovers, continueReplay, deliver, prepare, rebaseOnto, rebasePrompt, replay, resolvePrompt } from "../../../apps/runner/src/workspace.ts";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** A bare "server" repository with main, and linux = main + LINUX_ONLY.md. */
function server(): { root: string; url: string } {
  const root = mkdtempSync(join(tmpdir(), "cf-ws-"));
  const bare = join(root, "server.git");
  const seed = join(root, "seed");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bare]);
  execFileSync("git", ["init", "--initial-branch=main", seed]);
  writeFileSync(join(seed, "app.txt"), "one\ntwo\nthree\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-m", "Initial");
  sh(seed, "push", bare, "main");
  sh(seed, "checkout", "-b", "linux");
  writeFileSync(join(seed, "LINUX_ONLY.md"), "linux\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-m", "Linux support");
  sh(seed, "push", bare, "linux");
  return { root, url: `file://${bare}` };
}

const assignment = (extra: Partial<Assignment> = {}): Assignment => ({
  goalId: "g1", title: "Task", description: "d", tier: "routine", repoId: "r", defaultBranch: "main", branch: "factory/g1-task",
  gitPath: "/git/r", path: "repo", alongside: [], commands: {}, model: "auto", timeoutMinutes: 5, commitName: "Factory", commitEmail: "f@f.invalid", ...extra,
});

function session(srv: { root: string; url: string }, a: Assignment, n: number) {
  const workRoot = join(srv.root, `work${n}`);
  execFileSync("mkdir", ["-p", workRoot]);
  return { workRoot, workspace: join(workRoot, "repo") };
}

const log = (url: string, range: string) => execFileSync("git", ["--git-dir", url.replace("file://", ""), "log", "--format=%s", range]).toString().trim().split("\n").filter(Boolean);
const files = (url: string, ref: string) => execFileSync("git", ["--git-dir", url.replace("file://", ""), "ls-tree", "-r", "--name-only", ref]).toString().trim().split("\n");

test("workspace: without a base branch, the branch is cut from the default branch and pushed as it is", async () => {
  const srv = server();
  const a = assignment();
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  assert.equal(existsSync(join(workspace, "LINUX_ONLY.md")), false);
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 0, pushed: false }, "nothing done, nothing pushed");
  writeFileSync(join(workspace, "new.txt"), "x\n");
  assert.equal(await commitLeftovers(workspace, "Task"), true);
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 1, pushed: true });
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["Task"]);
});

test("workspace: with a base branch, the session works on it but only its own commits reach the default branch, also across follow-ups", async () => {
  const srv = server();
  const a = assignment({ baseBranch: "linux" });
  const first = session(srv, a, 1);
  const p1 = await prepare(a, srv.url, first.workRoot, first.workspace, [["http.http://broker.invalid/.extraHeader", "Authorization: Bearer t"]]);
  assert.equal(existsSync(join(first.workspace, "LINUX_ONLY.md")), true, "the session starts from linux");
  assert.equal(sh(first.workspace, "config", "http.http://broker.invalid/.extraHeader"), "Authorization: Bearer t", "the broker header is saved for later fetches and pushes");
  writeFileSync(join(first.workspace, "feature.txt"), "feature\n");
  sh(first.workspace, "add", "-A");
  sh(first.workspace, "commit", "-m", "Add feature");
  assert.deepEqual(await deliver(a, first.workspace, p1), { commits: 1, pushed: true });
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["Add feature"], "only the agent's commit, on main");
  assert.ok(!files(srv.url, "factory/g1-task").includes("LINUX_ONLY.md"));

  // A follow-up rebuilds linux + the earlier commit, adds one, and replaces the branch.
  const follow = assignment({ baseBranch: "linux", followUp: { message: "more", history: [], branchExists: true } });
  const second = session(srv, follow, 2);
  const p2 = await prepare(follow, srv.url, second.workRoot, second.workspace);
  assert.equal(readFileSync(join(second.workspace, "feature.txt"), "utf8"), "feature\n", "the earlier work is back");
  assert.equal(existsSync(join(second.workspace, "LINUX_ONLY.md")), true, "on top of linux again");
  writeFileSync(join(second.workspace, "more.txt"), "more\n");
  sh(second.workspace, "add", "-A");
  sh(second.workspace, "commit", "-m", "Add more");
  assert.deepEqual(await deliver(follow, second.workspace, p2), { commits: 1, pushed: true }, "one new commit in this session");
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["Add more", "Add feature"]);
  assert.ok(!files(srv.url, "factory/g1-task").includes("LINUX_ONLY.md"));
});

test("workspace: work that only applies on top of the base branch goes to a side branch, with no pull request", async () => {
  const srv = server();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  // Editing the base branch's own file cannot be moved onto main.
  writeFileSync(join(workspace, "LINUX_ONLY.md"), "linux, changed\n");
  sh(workspace, "commit", "-am", "Change the linux file");
  const result = await deliver(a, workspace, prepared);
  assert.equal(result.pushed, false);
  assert.match(result.problem ?? "", /conflict with main.*factory\/g1-task-on-linux/s);
  assert.deepEqual(log(srv.url, "linux..factory/g1-task-on-linux"), ["Change the linux file"]);
  assert.throws(() => log(srv.url, "main..factory/g1-task"), "the goal's branch was not pushed");
});

/** A server whose linux branch also changed a file main has: packages.txt, as a shared package list would be. */
function shared(): { root: string; url: string } {
  const srv = server();
  const seed = join(srv.root, "seed"), bare = srv.url.replace("file://", "");
  sh(seed, "checkout", "main");
  writeFileSync(join(seed, "packages.txt"), "alpha 1.0\nbeta 1.0\ngamma 1.0\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-m", "Packages");
  sh(seed, "push", bare, "main");
  sh(seed, "checkout", "linux");
  sh(seed, "merge", "main", "-m", "Merge main");
  writeFileSync(join(seed, "packages.txt"), "alpha 1.0\nbeta 2.0-linux\ngamma 1.0\n");
  sh(seed, "commit", "-am", "Linux needs beta 2");
  sh(seed, "push", bare, "linux");
  return srv;
}
const show = (url: string, ref: string, file: string) => execFileSync("git", ["--git-dir", url.replace("file://", ""), "show", `${ref}:${file}`]).toString();

test("workspace: a commit that does not apply to the default branch stops the move, the conflict is resolved, and only the agent's commits are pushed", async () => {
  const srv = shared();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  // The agent bumps beta on the base branch, where it is 2.0-linux; on main it is 1.0.
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.1-linux\ngamma 1.0\n");
  sh(workspace, "commit", "-am", "Bump beta");
  writeFileSync(join(workspace, "app.txt"), "one\ntwo\nthree\nfour\n");
  sh(workspace, "commit", "-am", "Add four");

  let state = await replay(a, workspace, prepared);
  assert.equal(state?.state, "conflict");
  assert.deepEqual(state?.conflicts, ["packages.txt"]);
  assert.ok(state?.differs.includes("packages.txt") && state.differs.includes("LINUX_ONLY.md"), "the files the base branch changed are named");
  const asked = resolvePrompt(a, state!);
  assert.match(asked, /moving your commits onto "main"/);
  assert.match(asked, /- packages\.txt/);
  assert.match(asked, /Bring over nothing that belongs to "linux"/);

  // The agent's turn: the bump, as it fits main.
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.1\ngamma 1.0\n");
  state = await continueReplay(workspace, state!);
  assert.equal(state.state, "done");
  const result = await deliver(a, workspace, prepared, state);
  assert.equal(result.pushed, true);
  assert.deepEqual(result.resolved, ["packages.txt"]);
  assert.equal(result.commits, 2);
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["Add four", "Bump beta"]);
  assert.equal(show(srv.url, "factory/g1-task", "packages.txt"), "alpha 1.0\nbeta 2.1\ngamma 1.0\n");
  assert.ok(!files(srv.url, "factory/g1-task").includes("LINUX_ONLY.md"), "nothing of the base branch came along");
});

test("workspace: conflicts left in a file end the move, and the work goes to the side branch as it was", async () => {
  const srv = shared();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.1-linux\ngamma 1.0\n");
  sh(workspace, "commit", "-am", "Bump beta");
  let state = await replay(a, workspace, prepared);
  // The agent's turn changed nothing: the markers are still there.
  state = await continueReplay(workspace, state!);
  assert.equal(state.state, "failed");
  assert.match(state.detail ?? "", /left in packages\.txt/);
  const result = await deliver(a, workspace, prepared, state);
  assert.equal(result.pushed, false);
  assert.match(result.problem ?? "", /factory\/g1-task-on-linux.*left in packages\.txt/s);
  assert.deepEqual(log(srv.url, "linux..factory/g1-task-on-linux"), ["Bump beta"]);
  assert.equal(show(srv.url, "factory/g1-task-on-linux", "packages.txt"), "alpha 1.0\nbeta 2.1-linux\ngamma 1.0\n");
  assert.throws(() => log(srv.url, "main..factory/g1-task"), "the goal's branch was not pushed");
});

test("workspace: a move the session ended by itself, or one that still holds the base branch's commits, is not pushed", async () => {
  const srv = shared();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.1-linux\ngamma 1.0\n");
  sh(workspace, "commit", "-am", "Bump beta");
  const state = await replay(a, workspace, prepared);
  // The agent abandons the move: the branch is back on the base branch, with its commits.
  sh(workspace, "rebase", "--abort");
  const after = await continueReplay(workspace, state!);
  assert.equal(after.state, "failed");
  // Even told that it is done, deliver checks for itself.
  const result = await deliver(a, workspace, prepared, { ...state!, state: "done", conflicts: [] });
  assert.equal(result.pushed, false);
  assert.match(result.problem ?? "", /holds commits of linux|does not start from main/);
  assert.throws(() => log(srv.url, "main..factory/g1-task"), "the goal's branch was not pushed");
});

test("workspace: a commit that the resolution leaves empty is dropped, and a second stop is asked about again", async () => {
  const srv = shared();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.1-linux\ngamma 1.0\n");
  sh(workspace, "commit", "-am", "Bump beta");
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.2-linux\ngamma 1.0\n");
  sh(workspace, "commit", "-am", "Bump beta again");
  let state = await replay(a, workspace, prepared);
  // First stop: the agent decides main keeps its own beta, so this commit has nothing left in it.
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 1.0\ngamma 1.0\n");
  state = await continueReplay(workspace, state!);
  assert.equal(state.state, "conflict", "the second commit stops as well");
  writeFileSync(join(workspace, "packages.txt"), "alpha 1.0\nbeta 2.2\ngamma 1.0\n");
  state = await continueReplay(workspace, state);
  assert.equal(state.state, "done");
  const result = await deliver(a, workspace, prepared, state);
  assert.equal(result.pushed, true);
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["Bump beta again"]);
});

test("workspace: a change to a file only the base branch has does not bring that file to the default branch", async () => {
  const srv = shared();
  const a = assignment({ baseBranch: "linux" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  writeFileSync(join(workspace, "LINUX_ONLY.md"), "linux, changed\n");
  sh(workspace, "commit", "-am", "Change the linux file");
  writeFileSync(join(workspace, "app.txt"), "one\ntwo\nthree\nfour\n");
  sh(workspace, "commit", "-am", "Add four");
  let state = await replay(a, workspace, prepared);
  assert.deepEqual(state?.conflicts, ["LINUX_ONLY.md"]);
  // The agent leaves the file where the conflict put it, so it would arrive on main as a new file.
  state = await continueReplay(workspace, state!);
  assert.equal(state.state, "done");
  const result = await deliver(a, workspace, prepared, state);
  assert.equal(result.pushed, false);
  assert.match(result.problem ?? "", /adds LINUX_ONLY\.md, which only linux has/);
  assert.deepEqual(log(srv.url, "linux..factory/g1-task-on-linux"), ["Add four", "Change the linux file"]);
});

test("workspace: a goal's first session refuses a branch that is already on the server", async () => {
  const srv = server();
  const seed = join(srv.root, "seed");
  sh(seed, "push", srv.url.replace("file://", ""), "main:refs/heads/feature/7-export");
  const a = assignment({ branch: "feature/7-export" });
  const { workRoot, workspace } = session(srv, a, 1);
  await assert.rejects(prepare(a, srv.url, workRoot, workspace), /feature\/7-export already exists.*did not make it/s);
});

test("workspace: a task that starts from a picked branch is cut from it, and holds its commits", async () => {
  const srv = server();
  const a = assignment({ defaultBranch: "linux", rulesBranch: "main" });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  assert.equal(prepared.base, "linux");
  writeFileSync(join(workspace, "new.txt"), "new\n");
  sh(workspace, "add", "-A");
  sh(workspace, "commit", "-m", "On the feature");
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 1, pushed: true });
  assert.deepEqual(log(srv.url, "linux..factory/g1-task"), ["On the feature"], "against its start branch, the branch holds the task's commit only");
});

test("workspace: a task that continues on a branch adds its commits to that branch, from the first session on", async () => {
  const srv = server();
  const a = assignment({ branch: "linux", existingBranch: true });
  const { workRoot, workspace } = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  assert.equal(sh(workspace, "rev-parse", "--abbrev-ref", "HEAD"), "linux");
  assert.ok(files(srv.url, "linux").includes("LINUX_ONLY.md"));
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 0, pushed: false }, "what was on the branch already is not this session's work");
  writeFileSync(join(workspace, "more.txt"), "more\n");
  sh(workspace, "add", "-A");
  sh(workspace, "commit", "-m", "Went on");
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 1, pushed: true });
  assert.deepEqual(log(srv.url, "linux").slice(0, 2), ["Went on", "Linux support"], "on top of what was there");
});

test("workspace: a start branch that is not on the server is said in plain words", async () => {
  const srv = server();
  const gone = assignment({ defaultBranch: "feature/typo" });
  const one = session(srv, gone, 1);
  await assert.rejects(prepare(gone, srv.url, one.workRoot, one.workspace), /The branch feature\/typo is not in r, so the session could not start from it/);
  const same = assignment({ branch: "feature/typo", existingBranch: true });
  const two = session(srv, same, 2);
  await assert.rejects(prepare(same, srv.url, two.workRoot, two.workspace), /The branch feature\/typo is not in r, so the session could not continue on it/);
});

/** main gets a commit after the goal's branch left it: `file` with `text`. */
function mainMoves(srv: { root: string; url: string }, file: string, text: string) {
  const seed = join(srv.root, "seed");
  sh(seed, "checkout", "main");
  writeFileSync(join(seed, file), text);
  sh(seed, "add", "-A");
  sh(seed, "commit", "-m", `Main changes ${file}`);
  sh(seed, "push", srv.url.replace("file://", ""), "main");
}

/** A goal's branch on the server with one commit that changes app.txt's second line. */
async function goalBranch(srv: { root: string; url: string }) {
  const a = assignment();
  const first = session(srv, a, 1);
  const prepared = await prepare(a, srv.url, first.workRoot, first.workspace);
  writeFileSync(join(first.workspace, "app.txt"), "one\nTWO by the goal\nthree\n");
  sh(first.workspace, "add", "-A");
  sh(first.workspace, "commit", "-m", "The goal's change");
  await deliver(a, first.workspace, prepared);
  return a;
}

test("auto-fix: the runner rebases the goal's branch onto its target by itself, and the push replaces the branch", async () => {
  const srv = server();
  const a = { ...(await goalBranch(srv)), followUp: { message: "m", history: [], branchExists: true } };
  mainMoves(srv, "other.txt", "from main\n");
  const { workRoot, workspace } = session(srv, a, 2);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  const state = await rebaseOnto(a, workspace, prepared);
  assert.deepEqual([state.state, state.commits, state.differs], ["done", 1, ["other.txt"]]);
  assert.deepEqual(await deliver(a, workspace, prepared), { commits: 1, pushed: true });
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["The goal's change"]);
  assert.ok(files(srv.url, "factory/g1-task").includes("other.txt"), "on top of the new main");

  // Nothing to do when the branch is on top already: no rewrite, no push.
  const again = session(srv, a, 3);
  const preparedAgain = await prepare(a, srv.url, again.workRoot, again.workspace);
  assert.equal((await rebaseOnto(a, again.workspace, preparedAgain)).state, "done");
  assert.equal(preparedAgain.rebasedFrom, undefined);
  assert.deepEqual(await deliver(a, again.workspace, preparedAgain), { commits: 0, pushed: false });
});

test("auto-fix: a rebase that stops on a conflict waits for it to be resolved, then goes on; the agent is told which files and what main changed", async () => {
  const srv = server();
  const a = { ...(await goalBranch(srv)), followUp: { message: "m", history: [], branchExists: true } };
  mainMoves(srv, "app.txt", "one\nTWO by main\nthree\n");
  const { workRoot, workspace } = session(srv, a, 2);
  const prepared = await prepare(a, srv.url, workRoot, workspace);
  const stopped = await rebaseOnto(a, workspace, prepared);
  assert.deepEqual([stopped.state, stopped.conflicts], ["conflict", ["app.txt"]]);
  const told = rebasePrompt(a, stopped, "Then fix the build.");
  assert.match(told, /^This is the factory, not a person\./);
  assert.match(told, /Files in conflict right now:\n- app\.txt/);
  assert.match(told, /Do not run git rebase, git commit, git add or git push yourself/);
  assert.match(told, /> Then fix the build\./);
  assert.match((await deliver(a, workspace, prepared)).problem!, /not finished, so nothing was pushed/);
  // Markers left in the file: not resolved.
  assert.equal((await continueReplay(workspace, stopped)).state, "failed");
  writeFileSync(join(workspace, "app.txt"), "one\nTWO by main and by the goal\nthree\n");
  const done = await continueReplay(workspace, stopped);
  assert.deepEqual([done.state, done.resolved], ["done", ["app.txt"]]);
  assert.deepEqual(await deliver(a, workspace, prepared, done), { commits: 1, pushed: true, resolved: ["app.txt"] });
  assert.equal(show(srv.url, "factory/g1-task", "app.txt"), "one\nTWO by main and by the goal\nthree\n");
  assert.deepEqual(log(srv.url, "main..factory/g1-task"), ["The goal's change"]);
});

test("auto-fix: a rebase that is given up leaves the branch as it was, and a branch that moved meanwhile is not pushed over", async () => {
  const srv = server();
  const a = { ...(await goalBranch(srv)), followUp: { message: "m", history: [], branchExists: true } };
  const before = log(srv.url, "factory/g1-task");
  mainMoves(srv, "app.txt", "one\nTWO by main\nthree\n");
  const one = session(srv, a, 2);
  const prepared = await prepare(a, srv.url, one.workRoot, one.workspace);
  const stopped = await rebaseOnto(a, one.workspace, prepared);
  await abandonRebase(one.workspace, prepared, stopped);
  assert.equal(sh(one.workspace, "rev-parse", "HEAD"), stopped.original);
  assert.deepEqual(await deliver(a, one.workspace, prepared), { commits: 0, pushed: false });
  assert.deepEqual(log(srv.url, "factory/g1-task"), before);

  // Someone pushes to the goal's branch while the runner rebases: the lease refuses the push.
  const other = server();
  await goalBranch(other);
  mainMoves(other, "other.txt", "x\n");
  const two = session(other, a, 3);
  const preparedTwo = await prepare(a, other.url, two.workRoot, two.workspace);
  const seed = join(other.root, "seed");
  sh(seed, "fetch", other.url.replace("file://", ""), "factory/g1-task");
  sh(seed, "checkout", "-B", "theirs", "FETCH_HEAD");
  writeFileSync(join(seed, "theirs.txt"), "t\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-m", "Pushed by someone meanwhile");
  sh(seed, "push", other.url.replace("file://", ""), "HEAD:refs/heads/factory/g1-task");
  assert.equal((await rebaseOnto(a, two.workspace, preparedTwo)).state, "done");
  await assert.rejects(deliver(a, two.workspace, preparedTwo), /stale info|rejected/);
  assert.equal(log(other.url, "factory/g1-task")[0], "Pushed by someone meanwhile");

  assert.match((await rebaseOnto(assignment({ baseBranch: "linux" }), two.workspace, preparedTwo)).detail!, /only a branch the goal made/);
  assert.match((await rebaseOnto(assignment({ existingBranch: true }), two.workspace, preparedTwo)).detail!, /only a branch the goal made/);
});
