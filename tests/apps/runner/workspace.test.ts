import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { commitLeftovers, deliver, prepare } from "../../../apps/runner/src/workspace.ts";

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
