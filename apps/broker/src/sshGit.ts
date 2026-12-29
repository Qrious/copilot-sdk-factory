import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { HttpError, log, type FactoryConfig, type RepoConfig } from "@cf/shared";
import type { GitAccess } from "./change.ts";
import { pushProblem, readPush } from "./gitProxy.ts";
import { FETCH_WITHIN, LIST_WITHIN, serveRepository } from "./localGit.ts";

/**
 * Git with GitHub over SSH (`github.git: ssh`), for an organization that
 * allows nothing else. A session still speaks HTTP to the broker and holds no
 * key. Behind it the broker keeps a copy of the repository (a mirror), brings
 * it up to date over SSH before it lists the branches, and answers the fetch
 * from the copy. A push is read as any push is (`pushProblem`), taken into
 * the copy, and passed on to GitHub before it counts: when GitHub refuses it,
 * the session's push fails with what GitHub said.
 *
 * The key is the broker's alone, and it is shown to one host, whose host key
 * was pinned when the factory was set up. Nothing of a user's SSH
 * configuration is read.
 */

type Repo = Pick<RepoConfig, "project" | "repository">;

export interface SshGit {
  host: string;
  port: number;
  /** The folder with `key` (the private key) and `known_hosts` (the host's pinned keys). */
  keyDir: string;
  /** Where the broker keeps its copies of the repositories. */
  mirrors: string;
  /** The ssh program, for a stand-in in tests. */
  program?: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH = /^(?!-)[A-Za-z0-9._/-]{1,250}$/;
const WHOLE_COMMIT = /^[0-9a-f]{40}$/;
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The settings from factory.yaml and the broker's own folders. */
export function sshGitFor(config: FactoryConfig, keyDir: string, mirrors: string): SshGit {
  return { host: config.github.ssh.host, port: config.github.ssh.port, keyDir, mirrors };
}

/**
 * What git runs for a connection: this key and no other, no agent, no
 * question asked, and the host's key must be one of those pinned in
 * `known_hosts`. Nothing is read from a configuration file.
 */
export function sshCommand(ssh: SshGit): string {
  const options = [
    "IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes", "PreferredAuthentications=publickey",
    "StrictHostKeyChecking=yes", `UserKnownHostsFile=${quote(join(ssh.keyDir, "known_hosts"))}`, "GlobalKnownHostsFile=/dev/null", "UpdateHostKeys=no",
    "ForwardAgent=no", "ClearAllForwardings=yes", "ConnectTimeout=20", "ServerAliveInterval=30", "LogLevel=ERROR",
  ];
  return [quote(ssh.program ?? "ssh"), "-F", "/dev/null", "-i", quote(join(ssh.keyDir, "key")), ...options.flatMap((option) => ["-o", option])].join(" ");
}

/** The repository's address for git over SSH. */
export function sshGitUrl(ssh: SshGit, repo: Repo): string {
  if (!NAME.test(repo.project) || !NAME.test(repo.repository)) throw new HttpError(400, `"${repo.project}/${repo.repository}" is not a repository name GitHub would give`);
  return `ssh://git@${ssh.host}${ssh.port === 22 ? "" : `:${ssh.port}`}/${repo.project}/${repo.repository}.git`;
}

/** The folder of the broker's copy. */
export function mirrorDir(ssh: SshGit, repo: Repo): string {
  if (!NAME.test(repo.project) || !NAME.test(repo.repository)) throw new HttpError(400, `"${repo.project}/${repo.repository}" is not a repository name GitHub would give`);
  return join(ssh.mirrors, repo.project, `${repo.repository}.git`);
}

/** What git runs with: nothing of the broker's own environment, which holds the credentials, and no system or user configuration. */
function gitEnv(ssh: SshGit, more: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent", GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: sshCommand(ssh), GIT_SSH_VARIANT: "ssh", ...more,
  };
}

/** Access for the broker's own fetch of a branch (`change.ts`). */
export function sshAccess(ssh: SshGit, repo: Repo): GitAccess {
  return { url: sshGitUrl(ssh, repo), env: { GIT_SSH_COMMAND: sshCommand(ssh), GIT_SSH_VARIANT: "ssh" } };
}

/**
 * What went wrong, in words a person can act on, from what ssh and git wrote
 * (`said`). None of `said` itself is passed on: a session reads this too.
 */
export function sshProblem(said: string, ssh: Pick<SshGit, "host">, repo: Repo): string {
  const name = `${repo.project}/${repo.repository}`;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .* host key is known/i.test(said)) {
    return `The SSH host key of ${ssh.host} is not one the factory was given. Run bootstrap/github-ssh.sh to read it again, and compare the fingerprint with what GitHub publishes before you accept it`;
  }
  // Before a refused key: a key ssh could not read is refused as well, and that is not the account's doing.
  if (/Load key|invalid format|bad permissions|UNPROTECTED PRIVATE KEY|Identity file .* not accessible/i.test(said)) {
    return `The broker could not read its SSH key. Run bootstrap/github-ssh.sh --new-key to give it another, and add the public key it prints to your GitHub account`;
  }
  if (/Permission denied \(publickey/i.test(said)) {
    return `GitHub refused the factory's SSH key. Add the factory's public key to your GitHub account (bootstrap/github-ssh.sh prints it again), and authorize it for the organization when it uses single sign-on`;
  }
  if (/Repository not found|does not appear to be a git repository/i.test(said)) {
    return `GitHub has no repository ${name} for the factory's SSH key: its name in factory.yaml is not as it is now, or the key's account cannot read it (an organization with single sign-on wants the key authorized)`;
  }
  if (/Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|Network is unreachable|No route to host|Connection closed|Connection reset/i.test(said)) {
    return `Could not reach ${ssh.host} over SSH. If port 22 is closed where the factory runs, GitHub also answers on ssh.github.com, port 443 (github.ssh in factory.yaml)`;
  }
  // Anything else git said may name folders of the broker: it is in the broker's log, not in what a session is told.
  return `git over SSH with ${ssh.host} failed for ${name}. The broker's log says why`;
}

/** The longest one git command of the broker's own may take: a first fetch of a large repository is the longest. */
const OWN_WITHIN = 15 * 60_000;

function git(ssh: SshGit, repo: Repo, args: string[], more: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // A process group of its own, so that the ssh it started stops with it when it takes too long.
    const child = spawn("git", args, { env: gitEnv(ssh, more), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    let said = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* it ended by itself just now */ }
    }, OWN_WITHIN);
    child.stdout.on("data", (chunk: Buffer) => { if (out.length < 16 * 1024 * 1024) out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (said.length < 4000) said += chunk.toString("utf8"); });
    child.on("error", (error) => { clearTimeout(timer); reject(new HttpError(502, `The broker could not run git: ${error.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !late) return resolve(out);
      log("git over SSH failed", { repository: `${repo.project}/${repo.repository}`, command: args.find((arg) => !arg.startsWith("-") && arg !== mirrorDir(ssh, repo)) ?? "", said: late ? "stopped: it took too long" : said.trim().split("\n").slice(-3).join(" | ").slice(0, 500) });
      reject(new HttpError(502, late ? `git over SSH with ${ssh.host} took longer than the broker waits, and was stopped` : sshProblem(said, ssh, repo)));
    });
  });
}

/**
 * What a push into the copy runs before it counts: the same update, sent to
 * GitHub, and only from where the session saw the branch (the lease). GitHub
 * refusing it refuses the session's push, with GitHub's own words. A branch
 * is never deleted this way, and a push is one update: two for one branch
 * could leave GitHub at the first while the push as a whole is refused.
 * GitHub and the copy are two repositories, so one can take what the other
 * then does not; the next fetch into the copy puts it where GitHub is.
 */
const PRE_RECEIVE = `#!/bin/sh
# Written by the factory's broker (apps/broker/src/sshGit.ts). Do not change it here.
read -r old new ref || exit 1
if read -r more; then echo "A push updates one branch, once" >&2; exit 1; fi
case "$new" in *[!0]*) ;; *) echo "The factory does not delete branches" >&2; exit 1 ;; esac
case "$old" in *[!0]*) lease="--force-with-lease=$ref:$old" ;; *) lease="--force-with-lease=$ref:" ;; esac
# What GitHub says goes back to the session; the lines with the address the broker pushes to do not.
if said=$(git push --quiet "$FACTORY_UPSTREAM" "$lease" "$new:$ref" 2>&1); then exit 0; fi
printf '%s\\n' "$said" | grep -v -e "failed to push some refs to" -e "^To " >&2
exit 1
`;

/** Packing a fetch for a session is done within the broker's own memory: one thread, and a bound on what it holds. */
const MODEST = ["pack.threads=1", "pack.windowMemory=64m", "pack.deltaCacheSize=32m"];

/** One thing at a time per copy: a fetch and a push into the same copy would trip over each other's branches. */
const turns = new Map<string, Promise<unknown>>();
const waiting = new Map<string, number>();
/** More than this waiting for one copy is not a queue any more: the next is told to come back. */
const MOST_WAITING = 24;
function inTurn<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const ahead = waiting.get(dir) ?? 0;
  if (ahead >= MOST_WAITING) return Promise.reject(new HttpError(503, "The broker has too much waiting for this repository. Try again in a moment"));
  waiting.set(dir, ahead + 1);
  const run = () => {
    waiting.set(dir, (waiting.get(dir) ?? 1) - 1);
    return work();
  };
  const next = (turns.get(dir) ?? Promise.resolve()).then(run, run);
  turns.set(dir, next.catch(() => undefined));
  return next;
}

/** How long a push may take, with what GitHub does with it. */
const PUSH_WITHIN = 10 * 60_000;
/** A push larger than this is not a task's work (bytes). */
const MOST_PUSHED = 512 * 1024 * 1024;

/** A fetch into a copy that has not started yet: whoever asks meanwhile shares it, since it starts after they asked. */
const pending = new Map<string, Promise<void>>();

/**
 * Makes the copy when there is none, and brings its branches and tags to
 * where GitHub has them. Asked for again while one still waits its turn, it
 * is that one: however often a session asks, one fetch runs and one waits.
 */
export function refresh(ssh: SshGit, repo: Repo): Promise<void> {
  const dir = mirrorDir(ssh, repo);
  const url = sshGitUrl(ssh, repo);
  const shared = pending.get(dir);
  if (shared) return shared;
  const mine = inTurn(dir, async () => {
    pending.delete(dir);
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(dir, { recursive: true });
      await git(ssh, repo, ["-c", "init.defaultBranch=main", "init", "--quiet", "--bare", dir]);
    }
    const hook = join(dir, "hooks", "pre-receive");
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(hook, PRE_RECEIVE);
    chmodSync(hook, 0o755);
    await git(ssh, repo, ["-C", dir, "fetch", "--quiet", "--prune", "--no-tags", url, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
  });
  pending.set(dir, mine);
  // Refused at the door (too much waiting): it never started, so it is not one to share.
  mine.catch(() => { if (pending.get(dir) === mine) pending.delete(dir); });
  return mine;
}

/**
 * Answers one git request of a session from the broker's copy. `upstreamPath`
 * comes from `gitUpstreamPath`, so it is one of git's three requests, and a
 * push only where the route allows one. With `pushTo`, a push is read first
 * and taken only when it updates that branch and nothing else.
 */
export async function serveSshGit(req: IncomingMessage, res: ServerResponse, ssh: SshGit, repo: Repo, upstreamPath: string, pushTo?: string, stillAllowed?: () => Promise<unknown>): Promise<void> {
  const dir = mirrorDir(ssh, repo);
  const what = `the broker's copy of ${repo.project}/${repo.repository}`;
  if (upstreamPath.startsWith("/info/refs?service=")) {
    const service = upstreamPath.endsWith("=git-receive-pack") ? "receive-pack" : "upload-pack";
    // Up to date first: what a session is shown is what GitHub has now.
    await refresh(ssh, repo);
    // Whoever asked may have left while the fetch ran.
    if (res.destroyed || req.socket.destroyed) return;
    return serveRepository(req, res, dir, { service, advertise: true, env: gitEnv(ssh), what, deadline: LIST_WITHIN });
  }
  if (upstreamPath === "/git-upload-pack") {
    // The copy is gone when the broker's pod was replaced between the two requests of one fetch.
    if (!existsSync(join(dir, "HEAD"))) await refresh(ssh, repo);
    return serveRepository(req, res, dir, { service: "upload-pack", advertise: false, env: gitEnv(ssh), config: MODEST, what, deadline: FETCH_WITHIN });
  }
  if (upstreamPath !== "/git-receive-pack" || pushTo === undefined) throw new HttpError(403, "Only git fetch is answered for this repository");
  if (req.headers["content-encoding"]) throw new HttpError(403, "A push is sent unpacked, so that the broker can read which branch it updates");
  const push = await readPush(req);
  const problem = pushProblem(push.commands, pushTo);
  if (problem) throw new HttpError(403, problem);
  // One update, once: each is sent on to GitHub by itself, and a second one for the same branch could fail after the first went through.
  if (push.commands.length !== 1) throw new HttpError(403, `A push updates its branch once; this one has ${push.commands.length} updates`);
  if (!existsSync(join(dir, "HEAD"))) await refresh(ssh, repo);
  const env = gitEnv(ssh, { FACTORY_UPSTREAM: sshGitUrl(ssh, repo) });
  return inTurn(dir, async () => {
    // The push may have waited its turn: whoever sent it must still be there, and still be allowed to push.
    // (The connection, not the request: a request whose body has all arrived counts as destroyed already.)
    if (res.destroyed || req.socket.destroyed) return;
    await stillAllowed?.();
    await serveRepository(req, res, dir, { service: "receive-pack", advertise: false, env, config: ["receive.denyDeletes=true", `receive.maxInputSize=${MOST_PUSHED}`], first: push.read, what, deadline: PUSH_WITHIN });
  });
}

/** The commit a branch stands at on GitHub, or undefined when there is no such branch. */
export async function sshBranchTip(ssh: SshGit, repo: Repo, branch: string): Promise<string | undefined> {
  if (!BRANCH.test(branch)) return undefined;
  const listed = await git(ssh, repo, ["ls-remote", sshGitUrl(ssh, repo), `refs/heads/${branch}`]);
  for (const line of listed.split("\n")) {
    const [commit, ref] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${branch}` && commit && WHOLE_COMMIT.test(commit)) return commit;
  }
  return undefined;
}

/**
 * Makes a new branch at a commit that is already on a branch or tag of the
 * repository on GitHub, or at another branch's tip. A new branch only: the push says the branch must not
 * be there, so one that appeared meanwhile is left as it is.
 */
export async function sshCreateBranch(ssh: SshGit, repo: Repo, branch: string, from: string): Promise<{ commit: string }> {
  if (!BRANCH.test(branch)) throw new Error(`"${branch.slice(0, 80)}" is not a branch name the factory makes`);
  const commit = WHOLE_COMMIT.test(from.toLowerCase()) ? from.toLowerCase() : await sshBranchTip(ssh, repo, from);
  if (!commit) throw new Error(`${repo.repository} has no branch ${from}. If you meant a commit, give all 40 characters of its name`);
  const there = await sshBranchTip(ssh, repo, branch);
  if (there === commit) return { commit };
  if (there) throw new Error(`${repo.repository} already has a branch ${branch}, at commit ${there.slice(0, 10)}. Start from it without creating it, or give another name`);
  await refresh(ssh, repo);
  const dir = mirrorDir(ssh, repo);
  // On a branch or tag GitHub has, as just fetched. That the copy holds the commit says nothing: a session's
  // push can leave objects there that GitHub never got, and a branch must start at a commit that is already there.
  let onGitHub = "";
  try {
    onGitHub = await git(ssh, repo, ["-C", dir, "for-each-ref", "--count=1", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/tags"]);
  } catch { /* no such commit at all */ }
  if (onGitHub.trim() === "") throw new Error(`The commit ${commit.slice(0, 10)} is not on a branch or tag of ${repo.repository}`);
  await git(ssh, repo, ["-C", dir, "push", "--quiet", sshGitUrl(ssh, repo), `--force-with-lease=refs/heads/${branch}:`, `${commit}:refs/heads/${branch}`]);
  return { commit };
}
