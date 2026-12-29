import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import {
  changeFolder, taskProgress, countLines, coverageFindings, guardFindings, parseNameStatus, unjustifiedDeletions,
  type RepoConfig, type Verdict, type VerifiedChange,
} from "@cf/shared";
import { basicAuthHeader, repoGitUrl } from "./ado.ts";
import { githubGitAuthHeader, githubGitUrl, type GitHub } from "./github.ts";

/**
 * What a goal's branch changes, found out by the broker itself: it fetches the
 * branch and the default branch with git, the way a session does, and works
 * out the commit, the changed files, the line count and the findings the code
 * makes from the diff. A review session's own account of the change is not
 * used for any of this; it is only compared with it.
 */

/** As much history as a session's own clone starts with, and as much more as it asks for once. */
const DEPTH = "200";
const DEEPER = "2000";
/** A diff larger than this is not one a review can vouch for. */
const MOST_OUTPUT = 64 * 1024 * 1024;
const BRANCH = /^(?!-)[A-Za-z0-9._/-]{1,250}$/;

/** Where git fetches from and what it runs with. The credential is in the environment, never in the arguments. */
export interface GitAccess {
  url: string;
  env: Record<string, string>;
}

let caFile: string | undefined;
/** The authorities this process trusts (its own and the extra ones), as a file git can read. */
function trustedCa(): string {
  if (!caFile) {
    caFile = join(mkdtempSync(join(tmpdir(), "factory-ca-")), "ca.pem");
    writeFileSync(caFile, getCACertificates("default").join("\n"));
  }
  return caFile;
}

/** Access to a repository with the broker's credential for it, for a fetch and nothing else. */
function access(url: string, authorization: string): GitAccess {
  return {
    url,
    env: {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
      // The request carries the credential: it goes where it was sent and nowhere a redirect points.
      GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
      GIT_SSL_CAINFO: trustedCa(),
    },
  };
}

/** Access to a repository in Azure DevOps with the PAT, for a fetch and nothing else. */
export function adoAccess(organization: string, repo: Pick<RepoConfig, "project" | "repository">, pat: string): GitAccess {
  return access(repoGitUrl(organization, repo), basicAuthHeader(pat));
}

/** Access to a repository on GitHub with the factory's token, for a fetch and nothing else. */
export function githubAccess(github: GitHub, repo: Pick<RepoConfig, "project" | "repository">): GitAccess {
  if (!github.token) throw new Error("The factory has no GitHub token. Run bootstrap/deploy.sh --credentials to give it one.");
  return access(githubGitUrl(github, repo), githubGitAuthHeader(github.token));
}

function git(dir: string, access: GitAccess, args: string[]): Promise<string> {
  // Nothing of the broker's own environment, which holds the credentials, and no system or user configuration.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent", GIT_TERMINAL_PROMPT: "0", ...access.env };
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: dir, env, timeout: 5 * 60_000, maxBuffer: MOST_OUTPUT }, (error, stdout, stderr) => {
      // What git says can hold the address; never the header, which is not in the arguments.
      if (error) reject(new Error(`git ${args[0]} failed: ${(stderr || error.message).trim().split("\n").at(-1)?.slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

/**
 * The change on `branch` against `defaultBranch`, from a fetch of the two.
 * `verdicts` are a review's answers, when there are any: the tests they name
 * are looked up in the fetched commit, for the findings about named tests
 * that do not exist and deleted tests nobody accounted for.
 */
export async function changeFromGit(access: GitAccess, defaultBranch: string, branch: string, verdicts: unknown[] = [], openspecChange?: string): Promise<VerifiedChange> {
  if (!BRANCH.test(branch) || !BRANCH.test(defaultBranch)) throw new Error(`"${branch}" is not a branch name the broker fetches`);
  const dir = mkdtempSync(join(tmpdir(), "factory-change-"));
  try {
    await git(dir, access, ["init", "--quiet", "--bare", "."]);
    const refs = [`+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`];
    await git(dir, access, ["fetch", "--quiet", "--no-tags", "--depth", DEPTH, access.url, ...refs]);
    const head = (await git(dir, access, ["rev-parse", `refs/remotes/origin/${branch}`])).trim();
    const mergeBase = () => git(dir, access, ["merge-base", `refs/remotes/origin/${defaultBranch}`, head]).then((out) => out.trim());
    let from: string;
    try {
      from = await mergeBase();
    } catch {
      // The two shallow histories do not meet yet: fetch more of both, once.
      await git(dir, access, ["fetch", "--quiet", "--no-tags", "--deepen", DEEPER, access.url, ...refs]);
      from = await mergeBase().catch(() => {
        throw new Error(`could not find where ${branch} left ${defaultBranch}`);
      });
    }
    const range = [from, head];
    const files = parseNameStatus(await git(dir, access, ["diff", "--name-status", "-M", ...range]));
    const lines = countLines(await git(dir, access, ["diff", "--numstat", "-M", ...range]));
    const guards = guardFindings(files, await git(dir, access, ["diff", "-M", ...range]));
    let checks: Array<{ class: string; text: string }> = [];
    if (verdicts.length > 0) {
      const tree = new Set<string>();
      for (const path of (await git(dir, access, ["ls-tree", "-r", "--name-only", "-z", head])).split("\0")) {
        // A folder exists when a file in it does.
        for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) tree.add(path.slice(0, end));
      }
      const exists = (path: string) => tree.has(path.replace(/^\.?\/+/, "").replace(/\/+$/, ""));
      try {
        checks = [...unjustifiedDeletions(files, verdicts as Verdict[], exists), ...coverageFindings(verdicts as Verdict[], exists)];
      } catch {
        // A verdict in no usable shape: the API finds that out itself and holds the review.
      }
    }
    // The goal's OpenSpec change as it is on the branch: whether the proposal is there, and which tasks are ticked.
    let openspec: VerifiedChange["openspec"];
    if (openspecChange !== undefined) {
      if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(openspecChange)) throw new Error(`"${openspecChange}" is not a change name the broker looks up`);
      const folder = changeFolder(openspecChange);
      const there = new Set((await git(dir, access, ["ls-tree", "-r", "--name-only", "-z", head, "--", `${folder}/`])).split("\0"));
      const tasks = there.has(`${folder}/tasks.md`) ? taskProgress(await git(dir, access, ["show", `${head}:${folder}/tasks.md`])) : { done: 0, total: 0, open: [] };
      openspec = { proposal: there.has(`${folder}/proposal.md`), tasks: { ...tasks, open: tasks.open.slice(0, 50) } };
    }
    return { head, files, lines, guards, checks, ...(openspec ? { openspec } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The same, for a repository in Azure DevOps. */
export function getChange(organization: string, repo: RepoConfig, pat: string, branch: string, verdicts: unknown[] = [], openspecChange?: string): Promise<VerifiedChange> {
  return changeFromGit(adoAccess(organization, repo, pat), repo.defaultBranch, branch, verdicts, openspecChange);
}

/** The same, for a repository on GitHub. */
export function getGitHubChange(github: GitHub, repo: RepoConfig, branch: string, verdicts: unknown[] = [], openspecChange?: string): Promise<VerifiedChange> {
  return changeFromGit(githubAccess(github, repo), repo.defaultBranch, branch, verdicts, openspecChange);
}
