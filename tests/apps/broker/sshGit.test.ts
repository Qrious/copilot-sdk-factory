import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { parseConfig, signSessionToken } from "@cf/shared";
import { changeFromGit } from "../../../apps/broker/src/change.ts";
import { brokerServer } from "../../../apps/broker/src/server.ts";
import { mirrorDir, sshAccess, sshBranchTip, sshCommand, sshCreateBranch, sshGitFor, sshGitUrl, sshProblem, type SshGit } from "../../../apps/broker/src/sshGit.ts";

// Git with GitHub over SSH. A stand-in for the ssh program runs the command
// git asks the other side for (git-upload-pack, git-receive-pack) on a
// repository in a temporary folder: git itself speaks both ends, so the
// broker's copy, the fetch and the push are real. What is not here: an SSH
// server, a key that is checked, and GitHub.
const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "cf-ssh-upstream-"));
const work = mkdtempSync(join(tmpdir(), "cf-ssh-clone-"));
const mirrors = mkdtempSync(join(tmpdir(), "cf-ssh-mirrors-"));
const keyDir = join(root, "keys");
const upstream = join(root, "contoso", "web.git");
const style = join(root, "contoso", "web-style.git");
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
const out = async (cwd: string, ...args: string[]) => (await git(cwd, ...args)).stdout.trim();

const config = parseConfig(`
github:
  git: ssh
  repos:
    - id: web
      owner: contoso
      repository: web
      alongside:
        - { owner: contoso, repository: web-style, path: Style }
`);
const BRANCH = "factory/g1-show-the-date";

let ssh: SshGit;
let lookups = 0;
let endsAfter: number | undefined;
let api: Server;
let broker: Server;
let base = "";
const token = () => signSessionToken({ goalId: "g1", repoId: "web", session: 1, exp: Math.floor(Date.now() / 1000) + 600 }, "key");
const asSession = () => ["-c", `http.extraHeader=Authorization: Bearer ${token()}`];
const sshLog = () => (existsSync(join(root, "ssh.log")) ? readFileSync(join(root, "ssh.log"), "utf8") : "");

before(async () => {
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, "key"), "not a real key\n");
  writeFileSync(join(keyDir, "known_hosts"), "github.com ssh-ed25519 not-a-real-host-key\n");
  // The stand-in: it notes how it was called, and runs what git asked the other side for, with none of the caller's environment.
  const program = join(root, "ssh-stand-in");
  writeFileSync(program, `#!/bin/sh
root='${root}'
echo "$*" >> "$root/ssh.log"
if [ -f "$root/refuse" ]; then cat "$root/refuse" >&2; exit 255; fi
for last; do :; done
case "$last" in
  "git-upload-pack '"*"'") path=\${last#"git-upload-pack '"}; path=\${path%"'"}; exec env -i PATH="$PATH" GIT_PROTOCOL="$GIT_PROTOCOL" git upload-pack "$root$path" ;;
  "git-receive-pack '"*"'") path=\${last#"git-receive-pack '"}; path=\${path%"'"}; exec env -i PATH="$PATH" PROTECT="$root/protect" git receive-pack "$root$path" ;;
  *) echo "the stand-in does not run: $last" >&2; exit 1 ;;
esac
`);
  chmodSync(program, 0o755);
  ssh = { ...sshGitFor(config, keyDir, mirrors), program };

  // GitHub's side: two repositories, the first with a few commits and a rule that can refuse a push.
  for (const [bare, file] of [[upstream, "README.md"], [style, "style.css"]] as const) {
    await git(root, "init", "-q", "--bare", "-b", "main", bare);
    const seed = mkdtempSync(join(work, "seed-"));
    await git(seed, "init", "-q", "-b", "main", ".");
    for (const text of ["one\n", "one\ntwo\n", "one\ntwo\nthree\n"]) {
      writeFileSync(join(seed, file), text);
      await git(seed, "add", ".");
      await git(seed, "commit", "-q", "-m", `Lines: ${text.split("\n").length - 1}`);
    }
    await git(seed, "push", "-q", bare, "main");
  }
  writeFileSync(join(upstream, "hooks", "pre-receive"), `#!/bin/sh\nif [ -f "$PROTECT" ]; then echo "GH006: Protected branch update failed" >&2; exit 1; fi\n`);
  chmodSync(join(upstream, "hooks", "pre-receive"), 0o755);

  api = createServer((_req, res) => {
    lookups += 1;
    res.writeHead(200, { "content-type": "application/json" });
    // After `endsAfter` lookups the goal is on its next session: the token of the first no longer counts.
    res.end(JSON.stringify({ id: "g1", title: "Show the date", description: "", repoId: "web", branch: BRANCH, session: endsAfter !== undefined && lookups > endsAfter ? 2 : 1, status: "running" }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "", githubToken: "not-a-real-github-token", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, githubSsh: ssh,
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  broker.close();
  api.close();
  for (const dir of [root, work, mirrors]) rmSync(dir, { recursive: true, force: true });
});

test("ssh: the broker shows GitHub one key, takes only a pinned host key, and reads no configuration of a user's", () => {
  const command = sshCommand({ host: "github.com", port: 22, keyDir: "/etc/github-ssh", mirrors: "/var/lib/mirrors" });
  assert.match(command, /^'ssh' -F \/dev\/null -i '\/etc\/github-ssh\/key' /);
  for (const option of ["IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes", "StrictHostKeyChecking=yes", "UserKnownHostsFile='/etc/github-ssh/known_hosts'", "GlobalKnownHostsFile=/dev/null", "ForwardAgent=no"]) {
    assert.ok(command.includes(`-o ${option}`), option);
  }
  assert.ok(!/StrictHostKeyChecking=(no|accept-new)/.test(command));
});

test("ssh: a repository's address is the host from factory.yaml, with the port only when it is not 22", () => {
  const repo = { project: "contoso", repository: "web" };
  assert.equal(sshGitUrl({ host: "github.com", port: 22, keyDir: "", mirrors: "" }, repo), "ssh://git@github.com/contoso/web.git");
  assert.equal(sshGitUrl({ host: "ssh.github.com", port: 443, keyDir: "", mirrors: "" }, repo), "ssh://git@ssh.github.com:443/contoso/web.git");
  assert.throws(() => sshGitUrl({ host: "github.com", port: 22, keyDir: "", mirrors: "" }, { project: "..", repository: "web" }), /not a repository name/);
  assert.throws(() => mirrorDir({ host: "github.com", port: 22, keyDir: "", mirrors: "/m" }, { project: "contoso", repository: "-o ProxyCommand=x" }), /not a repository name/);
});

test("ssh: what went wrong is said in words a person can act on", () => {
  const where = { host: "github.com" };
  const repo = { project: "contoso", repository: "web" };
  assert.match(sshProblem("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", where, repo), /refused the factory's SSH key.*single sign-on/);
  assert.match(sshProblem("Host key verification failed.\nfatal: Could not read from remote repository.", where, repo), /host key of github\.com is not one the factory was given.*github-ssh\.sh/);
  assert.match(sshProblem("ERROR: Repository not found.\nfatal: Could not read from remote repository.", where, repo), /no repository contoso\/web for the factory's SSH key/);
  assert.match(sshProblem("ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.", where, repo), /Could not reach github\.com over SSH.*ssh\.github\.com, port 443/);
  assert.match(sshProblem("Load key \"/etc/github-ssh/key\": invalid format\ngit@github.com: Permission denied (publickey).", where, repo), /could not read its SSH key.*github-ssh\.sh --new-key/);
  assert.match(sshProblem("kex_exchange_identification: Connection closed by remote host\nfatal: Could not read from remote repository.", where, repo), /Could not reach github\.com over SSH/);
  // Whatever else git said stays in the broker's log: it can name folders of the broker, and a session reads this.
  const other = sshProblem("fatal: cannot open /var/lib/factory/git-mirrors/contoso/web.git/packed-refs", where, repo);
  assert.match(other, /failed for contoso\/web\. The broker's log says why/);
  assert.ok(!other.includes("/var/lib"));
});

test("ssh: a session clones through the broker as it always does, and the broker fetched from GitHub over SSH with its key", async () => {
  const clone = join(work, "clone");
  await git(work, ...asSession(), "clone", "-q", "--depth", "2", "--branch", "main", `${base}/git/web`, clone);
  assert.equal(readFileSync(join(clone, "README.md"), "utf8"), "one\ntwo\nthree\n");
  assert.equal(await out(clone, "rev-list", "--count", "HEAD"), "2", "a shallow clone, as the runner makes one");
  const called = sshLog();
  assert.match(called, /-i '?[^ ]*keys\/key/);
  assert.match(called, /StrictHostKeyChecking=yes/);
  assert.match(called, /git@github\.com git-upload-pack '\/contoso\/web\.git'/);
  assert.ok(existsSync(join(mirrors, "contoso", "web.git", "HEAD")), "the broker keeps a copy");
  // Nothing of the key or of SSH is in what the session cloned.
  assert.equal(await out(clone, "remote", "get-url", "origin"), `${base}/git/web`);
});

test("ssh: what is new on GitHub is there at a session's next fetch", async () => {
  const other = mkdtempSync(join(work, "colleague-"));
  await git(other, "clone", "-q", upstream, ".");
  writeFileSync(join(other, "README.md"), "one\ntwo\nthree\nfour\n");
  await git(other, "commit", "-q", "-am", "A colleague's line");
  await git(other, "push", "-q", "origin", "main");
  const clone = join(work, "clone");
  await git(clone, ...asSession(), "fetch", "-q", "--depth", "2", "origin", "+refs/heads/main:refs/remotes/origin/main");
  assert.equal(await out(clone, "rev-parse", "origin/main"), await out(upstream, "rev-parse", "main"));
});

test("ssh: a push to the goal's branch reaches GitHub, and a push anywhere else is refused before anything is sent", async () => {
  const clone = join(work, "clone");
  await git(clone, "checkout", "-q", "-b", BRANCH, "origin/main");
  writeFileSync(join(clone, "date.ts"), "export const today = () => new Date();\n");
  await git(clone, "add", ".");
  await git(clone, "commit", "-q", "-m", "Show the date");
  await git(clone, ...asSession(), "push", "-q", "-u", "origin", BRANCH);
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), await out(clone, "rev-parse", "HEAD"), "the commit is on GitHub's side");
  // A second push, from where the first one left the branch.
  writeFileSync(join(clone, "date.ts"), "export const today = (): Date => new Date();\n");
  await git(clone, "commit", "-q", "-am", "Say what it returns");
  await git(clone, ...asSession(), "push", "-q", "origin", BRANCH);
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), await out(clone, "rev-parse", "HEAD"));

  const main = await out(upstream, "rev-parse", "main");
  const calls = sshLog().split("\n").filter((line) => line.includes("git-receive-pack")).length;
  await assert.rejects(git(clone, ...asSession(), "push", "-q", "origin", `${BRANCH}:refs/heads/main`), /403/);
  await assert.rejects(git(clone, ...asSession(), "push", "-q", "origin", `${BRANCH}:refs/heads/elsewhere`), /403/);
  await assert.rejects(git(clone, ...asSession(), "push", "-q", "origin", `:refs/heads/${BRANCH}`), /403|delete/i, "a branch is not deleted");
  assert.equal(await out(upstream, "rev-parse", "main"), main);
  await assert.rejects(git(upstream, "rev-parse", "--verify", "-q", "refs/heads/elsewhere"));
  assert.equal(sshLog().split("\n").filter((line) => line.includes("git-receive-pack")).length, calls, "a refused push never went to GitHub");
});

test("ssh: a push GitHub refuses fails for the session with GitHub's own words, and the branch stays where it was on both sides", async () => {
  const clone = join(work, "clone");
  const before = await out(upstream, "rev-parse", `refs/heads/${BRANCH}`);
  writeFileSync(join(clone, "date.ts"), "export const today = (): Date => new Date(Date.now());\n");
  await git(clone, "commit", "-q", "-am", "Another way");
  writeFileSync(join(root, "protect"), "");
  try {
    const refused = await git(clone, ...asSession(), "push", "origin", BRANCH).then(() => "", (error: { stderr?: string }) => String(error.stderr));
    assert.match(refused, /GH006: Protected branch update failed/);
    // GitHub's words, and not where the broker pushes to or keeps its copy.
    assert.ok(!refused.includes("ssh://") && !refused.includes(mirrors), refused);
  } finally {
    rmSync(join(root, "protect"));
  }
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), before);
  assert.equal(await out(join(mirrors, "contoso", "web.git"), "rev-parse", `refs/heads/${BRANCH}`), before, "the broker's copy did not take what GitHub refused");
  // And once GitHub takes it, the same push goes through.
  await git(clone, ...asSession(), "push", "-q", "origin", BRANCH);
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), await out(clone, "rev-parse", "HEAD"));
});

test("ssh: a push that is not a fast-forward is refused as git refuses any, and a forced one replaces the branch as the runner does after a rebase", async () => {
  const clone = join(work, "clone");
  const other = mkdtempSync(join(work, "colleague-"));
  await git(other, "clone", "-q", "--branch", BRANCH, upstream, ".");
  writeFileSync(join(other, "NOTES.md"), "From a colleague\n");
  await git(other, "add", ".");
  await git(other, "commit", "-q", "-m", "A colleague's note");
  await git(other, "push", "-q", "origin", BRANCH);
  const theirs = await out(other, "rev-parse", "HEAD");
  writeFileSync(join(clone, "date.ts"), "export const today = (): Date => new Date(0);\n");
  await git(clone, "commit", "-q", "-am", "Without their note");
  await assert.rejects(git(clone, ...asSession(), "push", "origin", BRANCH));
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), theirs, "their commit is still the branch's tip");
  await git(clone, ...asSession(), "push", "-q", "--force", "origin", BRANCH);
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), await out(clone, "rev-parse", "HEAD"));
});

test("ssh: a push is one update of the branch, so that none can go through to GitHub while the push as a whole is refused", async () => {
  const clone = join(work, "clone");
  const tip = await out(upstream, "rev-parse", `refs/heads/${BRANCH}`);
  const [one, two] = [await out(clone, "rev-parse", "HEAD~1"), await out(clone, "rev-parse", "HEAD~2")];
  const line = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
  // Two updates of the one branch a session may push to, as git's protocol writes them.
  const body = `${line(`${tip} ${one} refs/heads/${BRANCH}\0 report-status side-band-64k\n`)}${line(`${tip} ${two} refs/heads/${BRANCH}\n`)}0000`;
  const calls = sshLog().split("\n").filter((entry) => entry.includes("git-receive-pack")).length;
  const answer = await fetch(`${base}/git/web/git-receive-pack`, { method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "application/x-git-receive-pack-request" }, body });
  assert.equal(answer.status, 403);
  assert.match(await answer.text(), /updates its branch once; this one has 2 updates/);
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), tip);
  assert.equal(sshLog().split("\n").filter((entry) => entry.includes("git-receive-pack")).length, calls, "nothing was sent to GitHub");
});

test("ssh: a push whose session ended while it waited is not sent on", async () => {
  const clone = join(work, "clone");
  const tip = await out(upstream, "rev-parse", `refs/heads/${BRANCH}`);
  writeFileSync(join(clone, "late.ts"), "export const late = true;\n");
  await git(clone, "add", ".");
  await git(clone, "commit", "-q", "-m", "Too late");
  // The broker asks whether the session still runs when the request arrives, and again when the push's turn comes.
  // A push is two requests (the list of branches, then the push), so the third answer is that second question.
  lookups = 0;
  endsAfter = 2;
  try {
    await assert.rejects(git(clone, ...asSession(), "push", "-q", "origin", BRANCH), /403/);
  } finally {
    endsAfter = undefined;
  }
  assert.equal(lookups, 3, "it was the question at the push's turn that refused it");
  assert.equal(await out(upstream, "rev-parse", `refs/heads/${BRANCH}`), tip, "GitHub's branch is where it was");
  await git(clone, "reset", "-q", "--hard", "HEAD~1");
});

test("ssh: however often the branches are asked for at once, one fetch from GitHub runs and one waits", async () => {
  const fetches = () => sshLog().split("\n").filter((entry) => entry.includes("git-upload-pack '/contoso/web.git'")).length;
  const before = fetches();
  const asked = await Promise.all(Array.from({ length: 12 }, () => fetch(`${base}/git/web/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token()}` } }).then(async (answer) => (await answer.arrayBuffer(), answer.status))));
  assert.deepEqual([...new Set(asked)], [200]);
  assert.ok(fetches() - before <= 3, `twelve requests made ${fetches() - before} fetches from GitHub`);
});

test("ssh: a repository alongside is fetched over SSH too, and never pushed to", async () => {
  const clone = join(work, "style");
  await git(work, ...asSession(), "clone", "-q", "--depth", "1", "--branch", "main", `${base}/git/web/alongside/0`, clone);
  assert.equal(readFileSync(join(clone, "style.css"), "utf8"), "one\ntwo\nthree\n");
  writeFileSync(join(clone, "style.css"), "changed\n");
  await git(clone, "commit", "-q", "-am", "Changed");
  await assert.rejects(git(clone, ...asSession(), "push", "-q", "origin", "main"), /403/);
  assert.ok(!sshLog().includes("git-receive-pack '/contoso/web-style.git'"));
});

test("ssh: a key GitHub refuses is an error the session's clone ends with, in words, and no clone", async () => {
  writeFileSync(join(root, "refuse"), "git@github.com: Permission denied (publickey).\n");
  try {
    const answer = await fetch(`${base}/git/web/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token()}` } });
    assert.equal(answer.status, 502);
    assert.match(await answer.text(), /GitHub refused the factory's SSH key/);
    await assert.rejects(git(work, ...asSession(), "clone", "-q", `${base}/git/web`, join(work, "refused")));
  } finally {
    rmSync(join(root, "refuse"));
  }
});

test("ssh: a branch's tip is read and a new branch is made over SSH, at a commit that is there, and an existing branch is never moved", async () => {
  const repo = { project: "contoso", repository: "web" };
  const main = await out(upstream, "rev-parse", "main");
  assert.equal(await sshBranchTip(ssh, repo, "main"), main);
  assert.equal(await sshBranchTip(ssh, repo, "no-such-branch"), undefined);
  assert.deepEqual(await sshCreateBranch(ssh, repo, "feature/from-main", "main"), { commit: main });
  assert.equal(await out(upstream, "rev-parse", "refs/heads/feature/from-main"), main);
  const older = await out(upstream, "rev-parse", "main~1");
  assert.deepEqual(await sshCreateBranch(ssh, repo, "feature/from-commit", older), { commit: older });
  assert.equal(await out(upstream, "rev-parse", "refs/heads/feature/from-commit"), older);
  // The same again is no error; another commit for a branch that is there is one.
  assert.deepEqual(await sshCreateBranch(ssh, repo, "feature/from-main", main), { commit: main });
  await assert.rejects(sshCreateBranch(ssh, repo, "feature/from-main", older), /already has a branch feature\/from-main/);
  assert.equal(await out(upstream, "rev-parse", "refs/heads/feature/from-main"), main);
  await assert.rejects(sshCreateBranch(ssh, repo, "feature/nowhere", "f".repeat(40)), /is not on a branch or tag of web/);
  await assert.rejects(sshCreateBranch(ssh, repo, "feature/x", "no-such-branch"), /has no branch no-such-branch/);
});

test("ssh: a commit that only the broker's copy holds is not one a branch is made at", async () => {
  // What a session's push can leave behind: an object in the copy that GitHub never got.
  const repo = { project: "contoso", repository: "web" };
  const mirror = mirrorDir(ssh, repo);
  const only = await out(mirror, "commit-tree", "-p", "refs/heads/main", "-m", "Only in the copy", await out(mirror, "rev-parse", "refs/heads/main^{tree}"));
  await git(mirror, "cat-file", "-e", only);
  await assert.rejects(sshCreateBranch(ssh, repo, "feature/only-here", only), /is not on a branch or tag of web/);
  await assert.rejects(git(upstream, "rev-parse", "--verify", "-q", "refs/heads/feature/only-here"));
});

test("ssh: the broker's own look at a branch is a fetch over SSH as well", async () => {
  const change = await changeFromGit(sshAccess(ssh, { project: "contoso", repository: "web" }), "main", BRANCH);
  assert.equal(change.head, await out(upstream, "rev-parse", `refs/heads/${BRANCH}`));
  assert.ok(change.files?.some((file) => file.path === "date.ts"));
});
