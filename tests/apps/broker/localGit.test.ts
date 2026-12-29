import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { parseConfig, signSessionToken } from "@cf/shared";
import { localRepoDir, serveRepository } from "../../../apps/broker/src/localGit.ts";
import { brokerServer } from "../../../apps/broker/src/server.ts";

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "cf-local-repos-"));
const work = mkdtempSync(join(tmpdir(), "cf-local-clone-"));
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "protocol.version=2", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos:
    - id: orders-api
      project: Source A
      repository: orders-api
      alongside:
        - { local: orders-aspire, branch: my-fixes, path: Orders.Aspire }
        - { local: not-there, path: Missing }
    - { id: portal-web, project: Source B, repository: portal-web }
`);

let broker: Server;
let api: Server;
let currentSession = 1;
let base = "";
const token = (repoId = "orders-api") => signSessionToken({ goalId: "g1", repoId, session: 1, exp: Math.floor(Date.now() / 1000) + 60 }, "key");
const asSession = (t = token()) => ["-c", `http.extraHeader=Authorization: Bearer ${t}`];

before(async () => {
  // A person's clone, with a commit on a branch that exists nowhere else.
  const repo = join(root, "orders-aspire");
  await git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "AppHost.cs"), "// as it is upstream\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "Upstream");
  await git(repo, "checkout", "-q", "-b", "my-fixes");
  writeFileSync(join(repo, "AppHost.cs"), "// with my local fix\n");
  await git(repo, "commit", "-q", "-am", "Local fix");
  // Not committed: this must not reach a session.
  writeFileSync(join(repo, "scratch.txt"), "work in progress\n");

  // The API, for the one thing the broker asks it here: which session of the goal runs now.
  api = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "g1", repoId: req.url?.includes("g2") ? "portal-web" : "orders-api", branch: "factory/g1", session: currentSession }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, localReposDir: root,
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  broker.close();
  api.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

test("a local repository is a folder with a git repository in it, by a plain name", () => {
  assert.equal(localRepoDir(root, "orders-aspire"), join(root, "orders-aspire"));
  assert.equal(localRepoDir(root, "not-there"), undefined);
  assert.equal(localRepoDir(root, "../orders-aspire"), undefined);
  assert.equal(localRepoDir(join(root, "orders-aspire"), ".git"), undefined);
});

test("a session clones a local repository alongside: the committed branch, as the runner clones it", async () => {
  const dir = join(work, "Orders.Aspire");
  await git(work, ...asSession(), "clone", "-q", "--depth", "1", "--branch", "my-fixes", `${base}/git/orders-api/alongside/0`, dir);
  assert.equal(readFileSync(join(dir, "AppHost.cs"), "utf8"), "// with my local fix\n");
  assert.equal(existsSync(join(dir, "scratch.txt")), false, "uncommitted work stays out");
});

test("a full clone of a local repository has its history", async () => {
  const dir = join(work, "full");
  await git(work, ...asSession(), "clone", "-q", "--branch", "my-fixes", `${base}/git/orders-api/alongside/0`, dir);
  const { stdout } = await git(dir, "log", "--format=%s");
  assert.deepEqual(stdout.trim().split("\n"), ["Local fix", "Upstream"]);
});

test("a push to a local repository is refused, and it stays as it was", async () => {
  const dir = join(work, "full");
  await assert.rejects(git(dir, ...asSession(), "push", "origin", "HEAD:refs/heads/from-a-session"), /403/);
  const { stdout } = await git(join(root, "orders-aspire"), "branch", "--format=%(refname:short)");
  assert.deepEqual(stdout.trim().split("\n").sort(), ["main", "my-fixes"]);
});

test("a local repository is only for sessions of the repository that names it, with a token", async () => {
  const refs = "/git/orders-api/alongside/0/info/refs?service=git-upload-pack";
  assert.equal((await fetch(`${base}${refs}`)).status, 401);
  assert.equal((await fetch(`${base}${refs}`, { headers: { authorization: `Bearer ${token("portal-web")}` } })).status, 403);
  assert.equal((await fetch(`${base}/git/portal-web/alongside/0/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token("portal-web")}` } })).status, 404);
});

test("a local repository that is not in the folder says what to do", async () => {
  const response = await fetch(`${base}/git/orders-api/alongside/1/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token()}` } });
  assert.equal(response.status, 404);
  assert.match(((await response.json()) as { error: string }).error, /not-there.*local-repos folder.*deploy\.sh/);
});

test("a repository alongside is fetched only while the session runs: a token that outlived its session gets nothing", async () => {
  currentSession = 2;
  try {
    const answer = await fetch(`${base}/git/orders-api/alongside/0/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token()}` } });
    assert.equal(answer.status, 403);
    assert.match(await answer.text(), /This session has ended/);
    await assert.rejects(git(work, ...asSession(), "clone", "-q", "--branch", "my-fixes", `${base}/git/orders-api/alongside/0`, join(work, "after-the-session")));
  } finally {
    currentSession = 1;
  }
});

test("git that takes longer than the broker waits is stopped, with what it started, and the request ends with an error in words", async () => {
  // A stand-in for git that starts a helper and never finishes, as a push would whose hook hangs.
  const bin = mkdtempSync(join(tmpdir(), "cf-slow-git-"));
  writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 60 &\necho $! > "${bin}/helper"\nwait\n`);
  chmodSync(join(bin, "git"), 0o755);
  const slow = createServer((req, res) => {
    serveRepository(req, res, "/nonexistent", { service: "upload-pack", advertise: true, env: { PATH: `${bin}:/usr/bin:/bin` }, what: "a slow repository", deadline: 400 })
      .catch((error: Error & { status?: number }) => { res.writeHead(error.status ?? 500); res.end(error.message); });
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await fetch(`http://127.0.0.1:${(slow.address() as AddressInfo).port}/`);
    assert.equal(answer.status, 502);
    assert.match(await answer.text(), /git took longer on a slow repository than the broker waits/);
    const helper = Number(readFileSync(join(bin, "helper"), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.throws(() => process.kill(helper, 0), "the helper it started is gone too");
  } finally {
    slow.close();
    rmSync(bin, { recursive: true, force: true });
  }
});
