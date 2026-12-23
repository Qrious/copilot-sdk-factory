import type { Goal } from "./types.ts";

/**
 * Where a task starts, when a person picks a branch for it.
 *
 * Left out, a task starts from the repository's default branch (or its base
 * branch) and gets a branch of its own, as always. With a start branch there
 * are two ways to go on:
 *
 * - a branch of its own, cut from the start branch, and a draft pull request
 *   into the start branch, so the pull request holds this task's commits only;
 * - the start branch itself (`sameBranch`): the commits are added to it, and
 *   they show in the pull request that branch already has. When it has none,
 *   one is opened into the default branch.
 *
 * Three more things a person can say, each its own choice:
 *
 * - the start branch does not exist yet (`createFrom`): the control side
 *   makes it, at a commit or at another branch's tip, before the first
 *   session. A release branch cut for this task is the case it is for;
 * - the name of the task's own branch (`branchName`), in place of the one the
 *   branch pattern makes;
 * - the branch the pull request goes into (`targetBranch`), when that is not
 *   where the task started.
 *
 * All pure: the API checks what a person asked for, the broker works out
 * where the pull request goes.
 */

export interface StartChoice {
  startBranch?: string;
  sameBranch?: boolean;
  /** `startBranch` is made for this task: at this commit (all 40 characters) or at this branch's tip. */
  createFrom?: string;
  /** The name a person gave the task's own branch. */
  branchName?: string;
  /** Where the pull request goes, when that is not what the start says. */
  targetBranch?: string;
}

/** A commit by its whole name. A shorter one could be a branch, and Azure DevOps makes a branch only at a whole one. */
const COMMIT = /^[0-9a-f]{40}$/i;

export function isCommit(text: string): boolean {
  return COMMIT.test(text);
}

/** A branch name git and the broker both take: no spaces, no "..", nothing a ref cannot hold. */
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function usableBranch(name: string): boolean {
  return BRANCH.test(name) && !name.includes("..") && !name.includes("//") && !name.endsWith("/") && !name.endsWith(".") && !name.endsWith(".lock");
}

type Branches = { defaultBranch: string; baseBranch?: string };

/**
 * Reads the choice off a request. A start branch that is the default branch
 * is no choice at all. `problem` says what is wrong in words for a person.
 */
export function readStart(body: { startBranch?: unknown; sameBranch?: unknown; createFrom?: unknown; branchName?: unknown; targetBranch?: unknown }, repo: Branches): { choice: StartChoice } | { problem: string } {
  const text = (value: unknown): string => (typeof value === "string" ? value.trim().replace(/^refs\/heads\//, "") : "");
  const notAName = (value: string): string => `"${value.slice(0, 80)}" is not a branch name. Give the name as git has it, such as feature/orders-export`;
  for (const [key, what] of [["startBranch", "The branch to start from"], ["createFrom", "What the start branch is created from"], ["branchName", "The task's branch name"], ["targetBranch", "The branch the pull request goes into"]] as const) {
    if (body[key] !== undefined && typeof body[key] !== "string") return { problem: `${what} must be a branch name${key === "createFrom" ? " or a commit" : ""}` };
  }
  const name = text(body.startBranch);
  const same = body.sameBranch === true;
  const from = text(body.createFrom);
  const own = text(body.branchName);
  const target = text(body.targetBranch);
  if (name === "" && same) return { problem: "To continue on a branch, say which branch to start from" };
  if (name !== "" && !usableBranch(name)) return { problem: notAName(name) };
  if (same && name === repo.defaultBranch) return { problem: `A session never pushes to ${repo.defaultBranch}, the default branch. Start from it without continuing on it, and the task gets a branch of its own` };
  if (same && name === repo.baseBranch) return { problem: `A session never pushes to ${name}, the repository's base branch` };
  // A start branch that is made for the task.
  if (from !== "") {
    if (name === "") return { problem: "To create a branch for the task, give the new branch's name under Start from" };
    if (name === repo.defaultBranch || name === repo.baseBranch) return { problem: `${name} is already there: it is the repository's ${name === repo.defaultBranch ? "default" : "base"} branch. Take out what it is to be created from` };
    if (!isCommit(from) && !usableBranch(from)) return { problem: `"${from.slice(0, 80)}" is neither a branch name nor a commit. Give a branch, or a commit by all 40 characters of its name` };
    if (from === name) return { problem: `${name} cannot be created from itself. Give the commit or the branch it starts at` };
  }
  // The task's own branch by a name a person gave.
  if (own !== "") {
    if (same) return { problem: `A task that continues on ${name} works on that branch. Take the branch name out, or give the task a branch of its own` };
    if (!usableBranch(own)) return { problem: notAName(own) };
    if (own === repo.defaultBranch || own === repo.baseBranch) return { problem: `A session never pushes to ${own}, the repository's ${own === repo.defaultBranch ? "default" : "base"} branch. Give the task's branch another name` };
    if (own === name) return { problem: `The task's branch cannot have the name of the branch it starts from. To add the commits to ${name} itself, choose to continue on it` };
  }
  const start = name === "" || name === repo.defaultBranch ? undefined : name;
  // Where the pull request goes without a word about it: into the start branch, or the default branch for a branch that is continued on.
  const usual = same || !start ? repo.defaultBranch : start;
  if (target !== "") {
    if (!usableBranch(target)) return { problem: notAName(target) };
    if (target === own || (same && target === name)) return { problem: `A pull request cannot go from ${target} into ${target}. Give another branch for it to go into` };
  }
  return { choice: {
    ...(start ? { startBranch: start } : {}), ...(same ? { sameBranch: true } : {}), ...(from !== "" ? { createFrom: isCommit(from) ? from.toLowerCase() : from } : {}),
    ...(own !== "" ? { branchName: own } : {}), ...(target !== "" && target !== usual ? { targetBranch: target } : {}),
  } };
}

/** The branch a goal's pull request goes into: the one a person named, otherwise where the task started. */
export function targetFor(repo: Branches, goal: Pick<Goal, "startBranch" | "sameBranch" | "targetBranch">): string {
  return goal.targetBranch ?? branchesFor(repo, goal).defaultBranch;
}

/**
 * The branches a goal's sessions work between: where the clone starts and what
 * the change is compared with (`defaultBranch`), and the base branch whose
 * commits are kept out. A task with a start branch of its own leaves the
 * repository's base branch out: it starts where it was told to.
 */
export function branchesFor<R extends Branches>(repo: R, goal: Pick<Goal, "startBranch" | "sameBranch">): R {
  if (!goal.startBranch) return repo;
  const { baseBranch: _left, ...rest } = repo;
  return { ...(rest as R), defaultBranch: goal.sameBranch ? repo.defaultBranch : goal.startBranch };
}

/** One line for the board and the conversation. */
export function startText(goal: Pick<Goal, "startBranch" | "sameBranch" | "createFrom" | "createdCommit" | "targetBranch">): string | undefined {
  if (!goal.startBranch) return goal.targetBranch ? `Its pull request goes into ${goal.targetBranch}` : undefined;
  const made = goal.createFrom ? `. ${goal.startBranch} was created for this task, from ${isCommit(goal.createFrom) ? `commit ${goal.createFrom.slice(0, 10)}` : `${goal.createFrom}${goal.createdCommit ? ` (commit ${goal.createdCommit.slice(0, 10)})` : ""}`}` : "";
  if (goal.sameBranch) return `Continues on the branch ${goal.startBranch}, and on its pull request when it has one${goal.targetBranch ? `; a new pull request goes into ${goal.targetBranch}` : ""}${made}`;
  return `Starts from ${goal.startBranch}; its pull request goes into ${goal.targetBranch ?? goal.startBranch}${made}`;
}
