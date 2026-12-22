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
 * All pure: the API checks what a person asked for, the broker works out
 * where the pull request goes.
 */

export interface StartChoice {
  startBranch?: string;
  sameBranch?: boolean;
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
export function readStart(body: { startBranch?: unknown; sameBranch?: unknown }, repo: Branches): { choice: StartChoice } | { problem: string } {
  const name = typeof body.startBranch === "string" ? body.startBranch.trim().replace(/^refs\/heads\//, "") : "";
  const same = body.sameBranch === true;
  if (body.startBranch !== undefined && typeof body.startBranch !== "string") return { problem: "The branch to start from must be a branch name" };
  if (name === "") return same ? { problem: "To continue on a branch, say which branch to start from" } : { choice: {} };
  if (!usableBranch(name)) return { problem: `"${name.slice(0, 80)}" is not a branch name. Give the name as git has it, such as feature/orders-export` };
  if (same && name === repo.defaultBranch) return { problem: `A session never pushes to ${repo.defaultBranch}, the default branch. Start from it without continuing on it, and the task gets a branch of its own` };
  if (same && name === repo.baseBranch) return { problem: `A session never pushes to ${name}, the repository's base branch` };
  if (name === repo.defaultBranch) return { choice: {} };
  return { choice: { startBranch: name, ...(same ? { sameBranch: true } : {}) } };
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
export function startText(goal: Pick<Goal, "startBranch" | "sameBranch">): string | undefined {
  if (!goal.startBranch) return undefined;
  return goal.sameBranch ? `Continues on the branch ${goal.startBranch}, and on its pull request when it has one` : `Starts from ${goal.startBranch}; its pull request goes into ${goal.startBranch}`;
}
