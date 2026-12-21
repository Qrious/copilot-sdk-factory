import type { Assignment } from "@cf/shared";
import { git } from "./git.ts";

/**
 * Setting up the session's clone, and getting its work onto the goal's branch
 * at the end.
 *
 * Usually a session starts from the default branch and its branch goes
 * straight into the pull request. A repository can also name a base branch:
 * one that carries what the code needs to build and run here (Linux support,
 * say) but must not go into the pull request. Then the session works on the
 * base branch, and at the end only the agent's own commits are moved onto
 * the default branch (`git rebase --onto`), so the pull request holds just
 * those. A follow-up session puts the same picture back together: the base
 * branch with the goal's earlier commits applied on top.
 */

const DEPTH = "200";

export interface Prepared {
  /** HEAD once the clone is ready; commits after it are this session's. */
  startHead: string;
  /** Where the session started. */
  base: string;
}

export interface Delivered {
  /** New commits made in this session. */
  commits: number;
  pushed: boolean;
  /** Set when the work could not be put on the goal's branch, saying why and where it is instead. */
  problem?: string;
}

const remote = (branch: string) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;

/**
 * `settings` are git settings the clone needs from the start, as key and
 * value: the broker's authorization header. They are used for the clone and
 * then saved in the clone, because every later fetch and push needs them too.
 */
export async function prepare(assignment: Assignment, cloneUrl: string, workRoot: string, workspace: string, settings: Array<[string, string]> = []): Promise<Prepared> {
  const base = assignment.baseBranch ?? assignment.defaultBranch;
  await git(workRoot, [...settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "clone", "--depth", DEPTH, "--branch", base, cloneUrl, workspace]);
  for (const [key, value] of settings) await git(workspace, ["config", key, value]);
  await git(workspace, ["config", "user.name", assignment.commitName]);
  await git(workspace, ["config", "user.email", assignment.commitEmail]);
  if (assignment.baseBranch) await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.defaultBranch)]);

  if (assignment.followUp?.branchExists) {
    await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.branch)]);
    if (!assignment.baseBranch) {
      await git(workspace, ["checkout", "-b", assignment.branch, `origin/${assignment.branch}`]);
    } else {
      // The branch on the server is the default branch plus the agent's
      // commits; put those commits back on top of the base branch.
      await git(workspace, ["checkout", "-b", assignment.branch, `origin/${base}`]);
      const range = `origin/${assignment.defaultBranch}..origin/${assignment.branch}`;
      if (Number((await git(workspace, ["rev-list", "--count", range])).stdout.trim()) > 0) {
        try {
          await git(workspace, ["cherry-pick", "--allow-empty", "--keep-redundant-commits", range]);
        } catch (error) {
          await git(workspace, ["cherry-pick", "--abort"]).catch(() => {});
          throw new Error(`The goal's earlier commits do not apply to ${base}: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
  } else {
    await git(workspace, ["checkout", "-b", assignment.branch]);
  }
  return { startHead: (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim(), base };
}

/** Commits what the session left uncommitted, so a stopped session's work is not lost with its pod. */
export async function commitLeftovers(workspace: string, title: string): Promise<boolean> {
  if ((await git(workspace, ["status", "--porcelain"])).stdout.trim() === "") return false;
  await git(workspace, ["add", "-A"]);
  await git(workspace, ["commit", "-m", `${title}\n\nCommitted by the factory runner: the session ended with uncommitted changes.`]);
  return true;
}

export async function deliver(assignment: Assignment, workspace: string, prepared: Prepared): Promise<Delivered> {
  const commits = Number((await git(workspace, ["rev-list", "--count", `${prepared.startHead}..HEAD`])).stdout.trim());
  if (commits === 0) return { commits, pushed: false };

  if (!assignment.baseBranch) {
    await git(workspace, ["push", "-u", "origin", assignment.branch]);
    return { commits, pushed: true };
  }

  // Only what the agent did goes to the default branch.
  try {
    await git(workspace, ["rebase", "--onto", `origin/${assignment.defaultBranch}`, `origin/${assignment.baseBranch}`]);
  } catch (error) {
    await git(workspace, ["rebase", "--abort"]).catch(() => {});
    const aside = `${assignment.branch}-on-${assignment.baseBranch.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
    await git(workspace, ["push", "--force", "origin", `HEAD:refs/heads/${aside}`]);
    return {
      commits,
      pushed: false,
      problem: `The changes conflict with ${assignment.defaultBranch} once ${assignment.baseBranch}'s own commits are left out, so no pull request was opened. The work is on the branch ${aside} (on top of ${assignment.baseBranch}). Detail: ${error instanceof Error ? error.message : error}`,
    };
  }
  // The branch is rebuilt from the base branch each session, so it is replaced, not added to.
  await git(workspace, ["push", "--force", "origin", `HEAD:refs/heads/${assignment.branch}`]);
  return { commits, pushed: true };
}

/**
 * Clones the repositories that go alongside the session's own (for example an
 * Aspire AppHost), each into its own folder next to it. Read only: the broker
 * forwards fetches for them and refuses pushes, and the runner never commits
 * in them. A failed clone is reported and the session goes on without it.
 */
export async function cloneAlongside(assignment: Assignment, brokerUrl: string, workRoot: string, settings: Array<[string, string]> = []): Promise<Array<{ name: string; path: string; error?: string }>> {
  const results: Array<{ name: string; path: string; error?: string }> = [];
  for (const repo of assignment.alongside) {
    const dir = `${workRoot}/${repo.path}`;
    try {
      await git(workRoot, [...settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "clone", "--depth", DEPTH, "--branch", repo.branch, `${brokerUrl}${repo.gitPath}`, dir]);
      for (const [key, value] of settings) await git(dir, ["config", key, value]);
      results.push({ name: repo.name, path: dir });
    } catch (error) {
      results.push({ name: repo.name, path: dir, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}
