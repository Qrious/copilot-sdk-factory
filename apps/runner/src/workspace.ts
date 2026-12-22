import type { Assignment } from "@cf/shared";
import { existsSync, readFileSync } from "node:fs";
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
 * those. Where one does not apply there, the agent gets a turn to resolve the
 * conflict (see `Replay`); the runner still checks what comes out. A follow-up session puts the same picture back together: the base
 * branch with the goal's earlier commits applied on top.
 */

const DEPTH = "200";

export interface Prepared {
  /** HEAD once the clone is ready; commits after it are this session's. */
  startHead: string;
  /** Where the session started. */
  base: string;
  /** Set once the runner has put the branch on top of its target (auto-fix): the commit the branch was at on the server, which the push then replaces. */
  rebasedFrom?: string;
}

export interface Delivered {
  /** New commits made in this session. */
  commits: number;
  pushed: boolean;
  /** Set when the work could not be put on the goal's branch, saying why and where it is instead. */
  problem?: string;
  /** Files whose conflicts with the default branch the agent resolved on the way. They were not built there. */
  resolved?: string[];
}

const remote = (branch: string) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;

/**
 * `settings` are git settings the clone needs from the start, as key and
 * value: the broker's authorization header. They are used for the clone and
 * then saved in the clone, because every later fetch and push needs them too.
 */
export async function prepare(assignment: Assignment, cloneUrl: string, workRoot: string, workspace: string, settings: Array<[string, string]> = []): Promise<Prepared> {
  const base = assignment.baseBranch ?? assignment.defaultBranch;
  try {
    await git(workRoot, [...settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "clone", "--depth", DEPTH, "--branch", base, cloneUrl, workspace]);
  } catch (error) {
    // A start branch is typed by a person; say so when it is not there, instead of git's own words only.
    if (/Remote branch .* not found/i.test(error instanceof Error ? error.message : String(error))) throw new Error(`The branch ${base} is not in ${assignment.repoId}, so the session could not start from it. Check the name and start the task again.`);
    throw error;
  }
  for (const [key, value] of settings) await git(workspace, ["config", key, value]);
  await git(workspace, ["config", "user.name", assignment.commitName]);
  await git(workspace, ["config", "user.email", assignment.commitEmail]);
  if (assignment.baseBranch) await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.defaultBranch)]);

  // An answer to a review continues the branch the review looked at.
  // So does a goal that continues on a branch a person named: it was there before the goal.
  if (assignment.followUp?.branchExists || assignment.fix || assignment.existingBranch) {
    try {
      await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.branch)]);
    } catch (error) {
      if (!assignment.existingBranch || assignment.followUp?.branchExists || assignment.fix) throw error;
      throw new Error(`The branch ${assignment.branch} is not in ${assignment.repoId}, so the session could not continue on it. Check the name and start the task again.`);
    }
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
    // A goal's first session makes its branch. A branch of that name that is already on the server is someone
    // else's (the naming pattern can produce names people use too), and must not be pushed over.
    if ((await git(workspace, ["ls-remote", "--heads", "origin", `refs/heads/${assignment.branch}`])).stdout.trim() !== "") {
      throw new Error(`The branch ${assignment.branch} already exists in ${assignment.repoId}, and this goal did not make it. Remove or rename that branch, or change how branches are named (Factory, Branch names), and start the task again.`);
    }
    await git(workspace, ["checkout", "-b", assignment.branch]);
  }
  return { startHead: (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim(), base };
}

/**
 * A clone for a review session: the goal's branch as it is on the server,
 * checked out without a local branch, and the commit it left the default
 * branch at. The change under review is everything between the two.
 */
export async function prepareReview(assignment: Assignment, cloneUrl: string, workRoot: string, workspace: string, settings: Array<[string, string]> = []): Promise<{ head: string; from: string; rules: string }> {
  await git(workRoot, [...settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "clone", "--depth", DEPTH, "--branch", assignment.defaultBranch, cloneUrl, workspace]);
  for (const [key, value] of settings) await git(workspace, ["config", key, value]);
  await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.branch)]);
  await git(workspace, ["checkout", "--detach", `origin/${assignment.branch}`]);
  const head = (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim();
  const mergeBase = () => git(workspace, ["merge-base", `origin/${assignment.defaultBranch}`, "HEAD"]).then((out) => out.stdout.trim());
  let from: string;
  try {
    from = await mergeBase();
  } catch {
    // The two shallow histories do not meet yet: fetch more of both, once.
    await git(workspace, ["fetch", "--deepen", "2000", "origin", remote(assignment.defaultBranch), remote(assignment.branch)]);
    from = await mergeBase().catch(() => {
      throw new Error(`Could not find where ${assignment.branch} left ${assignment.defaultBranch}, so there is no change to review`);
    });
  }
  // The repository's own review rules come from the commit the change left its target at. When that target is a branch a
  // person picked for the task, they come from the repository's real default branch: a start branch may hold anything.
  let rules = from;
  if (assignment.rulesBranch) {
    await git(workspace, ["fetch", "--depth", "1", "origin", remote(assignment.rulesBranch)]);
    rules = (await git(workspace, ["rev-parse", `origin/${assignment.rulesBranch}`])).stdout.trim();
  }
  return { head, from, rules };
}

/** Commits what the session left uncommitted, so a stopped session's work is not lost with its pod. */
export async function commitLeftovers(workspace: string, title: string): Promise<boolean> {
  if ((await git(workspace, ["status", "--porcelain"])).stdout.trim() === "") return false;
  await git(workspace, ["add", "-A"]);
  await git(workspace, ["commit", "-m", `${title}\n\nCommitted by the factory runner: the session ended with uncommitted changes.`]);
  return true;
}

/**
 * Moving the agent's commits from the base branch onto the default branch,
 * one step at a time. Where a commit does not apply, it stops with the
 * conflicts in the files, so the agent can be asked to resolve them; the
 * runner, not the agent, takes each step and decides whether it is done.
 */
export interface Replay {
  /** Where the work stood on the base branch, for the side branch if this does not work out. */
  original: string;
  commits: number;
  /** `conflict`: stopped, with `conflicts` waiting to be resolved. `done`: every commit is on the default branch. `failed`: given up. */
  state: "conflict" | "done" | "failed";
  /** The files in conflict at this stop. */
  conflicts: string[];
  /** Every file that was in conflict at some stop and has been resolved. */
  resolved: string[];
  /** Files the base branch changed: a change to one of them was made against text the default branch does not have. */
  differs: string[];
  /** Why it failed. */
  detail?: string;
}

/** The most stops a replay may make for conflicts before it is given up. */
export const REPLAY_STOPS = 5;
const MARKER = /^(<{7}|>{7})( |$)/m;

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const unmerged = async (workspace: string) => lines((await git(workspace, ["diff", "--name-only", "--diff-filter=U"])).stdout);
const midway = (workspace: string) => existsSync(`${workspace}/.git/rebase-merge`) || existsSync(`${workspace}/.git/rebase-apply`);

/**
 * Auto-fix: puts the goal's branch on top of the branch its pull request goes
 * into, the way `git rebase` does, as a step the runner takes by itself. No
 * agent is involved unless it stops on a conflict; then it is the same stop
 * and go as a replay, and `continueReplay` takes the next steps.
 *
 * Only for a branch the goal made: it rewrites the branch, and the push that
 * follows replaces what is on the server (`deliver`).
 */
export async function rebaseOnto(assignment: Assignment, workspace: string, prepared: Prepared): Promise<Replay> {
  const target = `origin/${assignment.defaultBranch}`;
  const original = (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim();
  const state: Replay = { original, commits: 0, state: "done", conflicts: [], resolved: [], differs: [] };
  const fail = (detail: string): Replay => ({ ...state, state: "failed", detail });
  if (assignment.baseBranch || assignment.existingBranch) return fail("The runner rebases only a branch the goal made, in a repository without a base branch.");
  if ((await git(workspace, ["status", "--porcelain"])).stdout.trim() !== "") return fail("The clone has uncommitted changes.");
  // The newest target, and enough of both histories to find where they part.
  await git(workspace, ["fetch", "--depth", DEPTH, "origin", remote(assignment.defaultBranch)]);
  const from = async () => (await git(workspace, ["merge-base", target, "HEAD"])).stdout.trim();
  let fork: string;
  try {
    fork = await from();
  } catch {
    try {
      await git(workspace, ["fetch", "--deepen", "2000", "origin", remote(assignment.defaultBranch), remote(assignment.branch)]);
      fork = await from();
    } catch {
      return fail(`Could not find where ${assignment.branch} left ${assignment.defaultBranch}.`);
    }
  }
  state.commits = Number((await git(workspace, ["rev-list", "--count", `${fork}..HEAD`])).stdout.trim());
  // What the target changed since: a conflict is a change of the goal's against one of these.
  state.differs = lines((await git(workspace, ["diff", "--name-only", fork, target])).stdout);
  if (fork === (await git(workspace, ["rev-parse", target])).stdout.trim()) return state;
  prepared.rebasedFrom = original;
  try {
    await git(workspace, ["rebase", "--onto", target, fork]);
  } catch (error) {
    await stopped(workspace, state, error);
  }
  return state;
}

/** Gives a rebase up and puts the branch back as it was on the server. */
export async function abandonRebase(workspace: string, prepared: Prepared, state: Replay): Promise<void> {
  if (midway(workspace)) await git(workspace, ["rebase", "--abort"]).catch(() => {});
  await git(workspace, ["reset", "--hard", state.original]).catch(() => {});
  delete prepared.rebasedFrom;
}

/** What the agent is told when the runner's rebase onto the pull request's target has stopped on conflicts. */
export function rebasePrompt(assignment: Assignment, state: Replay, then = ""): string {
  const target = assignment.defaultBranch;
  const differs = state.differs.slice(0, 40);
  return [
    `This is the factory, not a person. The pull request of "${assignment.branch}" conflicts with "${target}", so the factory is putting your commits on top of "${target}" as it is now (a rebase), and one of them does not apply.`,
    "",
    "Files in conflict right now:",
    ...state.conflicts.map((file) => `- ${file}`),
    "",
    ...(differs.length > 0 ? [`Files "${target}" changed since this branch left it${state.differs.length > differs.length ? " (the first 40)" : ""}:`, ...differs.map((file) => `- ${file}`), ""] : []),
    "What to do:",
    `1. Open each file in conflict. Between the markers, the first part is "${target}" as it is now and the second is your commit. Read what "${target}" changed there (git log -p origin/${target} -- <file>) before you choose.`,
    "2. Write the text that keeps both: what your commit was for, on top of what the target now has. Remove every conflict marker. Do not drop the target's change to make yours fit.",
    "3. Build and run the tests that cover those files, if the conflict was in code.",
    "4. Stop there. Do not run git rebase, git commit, git add or git push yourself: the factory takes the next step when your turn ends, and it may stop again at a later commit.",
    ...(then ? ["", "Once the rebase is through you are asked about the rest:", "", then.split("\n").map((line) => `> ${line}`).join("\n")] : []),
  ].join("\n");
}

/** Starts the replay. Undefined when there is no base branch or nothing to move. */
export async function replay(assignment: Assignment, workspace: string, prepared: Prepared): Promise<Replay | undefined> {
  if (!assignment.baseBranch) return undefined;
  const commits = Number((await git(workspace, ["rev-list", "--count", `${prepared.startHead}..HEAD`])).stdout.trim());
  if (commits === 0) return undefined;
  const original = (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim();
  const base = `origin/${assignment.baseBranch}`, target = `origin/${assignment.defaultBranch}`;
  // What the base branch itself changed, from where the two part; when the clone does not reach that far back, everything that differs.
  const differs = await git(workspace, ["diff", "--name-only", `${target}...${base}`]).catch(() => git(workspace, ["diff", "--name-only", target, base])).then((out) => lines(out.stdout), () => []);
  const state: Replay = { original, commits, state: "done", conflicts: [], resolved: [], differs };
  try {
    await git(workspace, ["rebase", "--onto", target, base]);
  } catch (error) {
    await stopped(workspace, state, error);
  }
  return state;
}

async function stopped(workspace: string, state: Replay, error: unknown): Promise<void> {
  state.conflicts = midway(workspace) ? await unmerged(workspace) : [];
  state.state = state.conflicts.length > 0 ? "conflict" : "failed";
  if (state.state === "failed") state.detail = error instanceof Error ? error.message : String(error);
}

/**
 * Takes the next step after the agent had its turn at the conflicts: checks
 * that none is left in the files, and goes on. It may stop again at a later
 * commit (`conflict`), finish (`done`) or give up (`failed`).
 */
export async function continueReplay(workspace: string, state: Replay): Promise<Replay> {
  if (state.state !== "conflict") return state;
  if (!midway(workspace)) return { ...state, state: "failed", detail: "The move was ended or abandoned during the session, so its result cannot be trusted." };
  const left = state.conflicts.filter((file) => existsSync(`${workspace}/${file}`) && MARKER.test(readFileSync(`${workspace}/${file}`, "utf8")));
  if (left.length > 0) return { ...state, state: "failed", detail: `Conflicts were left in ${left.join(", ")}.` };
  const next: Replay = { ...state, resolved: [...new Set([...state.resolved, ...state.conflicts])], conflicts: [], state: "done" };
  try {
    await git(workspace, ["add", "-A"]);
    // A commit that the resolution left with nothing in it is dropped.
    const empty = await git(workspace, ["diff", "--cached", "--quiet"]).then(() => true, () => false);
    await git(workspace, ["-c", "core.editor=true", "rebase", empty ? "--skip" : "--continue"]);
  } catch (error) {
    await stopped(workspace, next, error);
  }
  return next;
}

/** What the agent is told when the replay has stopped on conflicts. */
export function resolvePrompt(assignment: Assignment, state: Replay): string {
  const base = assignment.baseBranch ?? "", target = assignment.defaultBranch;
  const differs = state.differs.slice(0, 40);
  return [
    `Your work is done on "${base}". The factory is now moving your commits onto "${target}", which is where the pull request goes, and one of them does not apply there.`,
    "",
    `Why: "${base}" carries changes that "${target}" does not have. Your commit changed text that is different, or not there, on "${target}".`,
    "",
    "Files in conflict right now:",
    ...state.conflicts.map((file) => `- ${file}`),
    ...(differs.length > 0 ? ["", `Files that "${base}" itself changed (${state.differs.length > differs.length ? `the first ${differs.length} of ${state.differs.length}` : "all of them"}):`, ...differs.map((file) => `- ${file}`)] : []),
    "",
    "What to do:",
    `- Open each file in conflict and resolve it so that your change fits "${target}" as "${target}" is. Between the markers, the first side is "${target}" and the second is your commit.`,
    `- Bring over nothing that belongs to "${base}": if a line only exists because of "${base}", it does not go into the result. Keep your own change, adapted where it has to be.`,
    "- Remove every conflict marker. Change no other file.",
    "- Do not run git rebase, merge, reset, checkout or commit, and do not push. The factory takes the next step itself when you are done, and may come back with another commit.",
    `- "${target}" cannot be built or tested here, so do not try. End with a short note: for each file, what you kept and what you left out, and anything a reviewer must check.`,
  ].join("\n");
}

/** The result must sit on the default branch and hold none of the base branch's own commits or files. */
async function onlyOwnCommits(assignment: Assignment, workspace: string): Promise<string | undefined> {
  const base = `origin/${assignment.baseBranch}`, target = `origin/${assignment.defaultBranch}`;
  if (midway(workspace)) return "The move was not finished.";
  if (!(await git(workspace, ["merge-base", "--is-ancestor", target, "HEAD"]).then(() => true, () => false))) return `The result does not start from ${assignment.defaultBranch}.`;
  const theirs = new Set(lines((await git(workspace, ["rev-list", `${target}..${base}`])).stdout));
  if (lines((await git(workspace, ["rev-list", `${target}..HEAD`])).stdout).some((commit) => theirs.has(commit))) return `The result holds commits of ${assignment.baseBranch}.`;
  // A file that only the base branch has must not arrive as a new file: that is what a change to it turns into when its conflict is left as it is.
  const added = lines((await git(workspace, ["diff", "--name-only", "--diff-filter=A", target, "HEAD"])).stdout);
  const onBase = new Set(lines((await git(workspace, ["ls-tree", "-r", "--name-only", base])).stdout));
  const brought = added.filter((file) => onBase.has(file));
  if (brought.length > 0) return `The result adds ${brought.join(", ")}, which only ${assignment.baseBranch} has.`;
  return undefined;
}

export async function deliver(assignment: Assignment, workspace: string, prepared: Prepared, replayed?: Replay): Promise<Delivered> {
  if (!assignment.baseBranch && prepared.rebasedFrom) {
    // The runner rebased the branch (auto-fix), so the push replaces what the server has: only if it is still the
    // commit the rebase started from, and never while a rebase is unfinished.
    if (midway(workspace)) return { commits: 0, pushed: false, problem: "The rebase onto the target was not finished, so nothing was pushed." };
    const head = (await git(workspace, ["rev-parse", "HEAD"])).stdout.trim();
    if (head === prepared.rebasedFrom) return { commits: 0, pushed: false };
    if (!(await git(workspace, ["merge-base", "--is-ancestor", `origin/${assignment.defaultBranch}`, "HEAD"]).then(() => true, () => false))) {
      return { commits: 0, pushed: false, problem: `After the rebase the branch does not start from ${assignment.defaultBranch}, so nothing was pushed.` };
    }
    const commits = Number((await git(workspace, ["rev-list", "--count", `origin/${assignment.defaultBranch}..HEAD`])).stdout.trim());
    // An agent that pushed the rebased branch itself has done this step already.
    const there = (await git(workspace, ["ls-remote", "origin", `refs/heads/${assignment.branch}`])).stdout.trim().split(/\s+/)[0];
    if (there !== head) await git(workspace, ["push", `--force-with-lease=refs/heads/${assignment.branch}:${prepared.rebasedFrom}`, "origin", `HEAD:refs/heads/${assignment.branch}`]);
    return { commits, pushed: true, ...(replayed && replayed.resolved.length > 0 ? { resolved: replayed.resolved } : {}) };
  }
  if (!assignment.baseBranch) {
    const commits = Number((await git(workspace, ["rev-list", "--count", `${prepared.startHead}..HEAD`])).stdout.trim());
    if (commits === 0) return { commits, pushed: false };
    await git(workspace, ["push", "-u", "origin", assignment.branch]);
    return { commits, pushed: true };
  }

  // Only what the agent did goes to the default branch.
  const state = replayed ?? (await replay(assignment, workspace, prepared));
  if (!state) return { commits: 0, pushed: false };
  const problem = state.state === "done" ? await onlyOwnCommits(assignment, workspace) : state.state === "conflict" ? `Conflicts in ${state.conflicts.join(", ")} were not resolved.` : state.detail;
  if (problem !== undefined) {
    if (midway(workspace)) await git(workspace, ["rebase", "--abort"]).catch(() => {});
    const aside = `${assignment.branch}-on-${assignment.baseBranch.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
    await git(workspace, ["push", "--force", "origin", `${state.original}:refs/heads/${aside}`]);
    return {
      commits: state.commits,
      pushed: false,
      problem: `The changes conflict with ${assignment.defaultBranch} once ${assignment.baseBranch}'s own commits are left out, so no pull request was opened. The work is on the branch ${aside} (on top of ${assignment.baseBranch}). Detail: ${problem}`,
    };
  }
  // The branch is rebuilt from the base branch each session, so it is replaced, not added to.
  await git(workspace, ["push", "--force", "origin", `HEAD:refs/heads/${assignment.branch}`]);
  return { commits: state.commits, pushed: true, ...(state.resolved.length > 0 ? { resolved: state.resolved } : {}) };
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
