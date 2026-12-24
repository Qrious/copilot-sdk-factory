import type { Goal, PrStanding } from "./types.ts";

/**
 * Whose turn an open pull request is, from what the broker read of it in
 * Azure DevOps: still a draft (the person who started the task looks first),
 * with reviewers (it waits on somebody else), changes asked (back to the
 * person), or approved (theirs to complete; the factory never merges). All
 * pure, and counts only: no reviewer is named.
 */
export type PrTurn = "draft" | "reviewers" | "changes" | "approved";

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : undefined);

/** A standing as the broker sent it, or nothing when it is not one. */
export function readStanding(value: unknown): PrStanding | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const seen = value as Record<string, unknown>;
  const reviewers = count(seen.reviewers);
  const approved = count(seen.approved);
  const changesAsked = count(seen.changesAsked);
  const requiredOpen = count(seen.requiredOpen);
  if (typeof seen.draft !== "boolean" || reviewers === undefined || approved === undefined || changesAsked === undefined || requiredOpen === undefined) return undefined;
  return { draft: seen.draft, reviewers, approved, changesAsked, requiredOpen };
}

export const sameStanding = (a: PrStanding | undefined, b: PrStanding | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.draft === b.draft && a.reviewers === b.reviewers && a.approved === b.approved && a.changesAsked === b.changesAsked && a.requiredOpen === b.requiredOpen);

/**
 * Whose turn it is. A pull request nothing is known of yet counts as a draft,
 * which is what the factory opens. One the factory only reviews is somebody
 * else's and is not judged here.
 */
export function prTurn(goal: Pick<Goal, "pullRequest" | "reviewOnly">): PrTurn {
  const standing = goal.pullRequest;
  if (!standing || standing.draft || goal.reviewOnly) return "draft";
  if (standing.changesAsked > 0) return "changes";
  // The repository's own policy (how many approvals it wants) is not read: one approval with no required reviewer left counts.
  if (standing.approved > 0 && standing.requiredOpen === 0) return "approved";
  return "reviewers";
}

/** The standing in a few words: "With reviewers, 1 of 2 approved". */
export function standingText(goal: Pick<Goal, "pullRequest" | "reviewOnly">): string {
  const standing = goal.pullRequest;
  const turn = prTurn(goal);
  if (!standing || turn === "draft") return "Draft pull request open";
  const of = standing.reviewers > 0 ? `${standing.approved} of ${standing.reviewers} approved` : "no reviewer on it yet";
  if (turn === "changes") return standing.changesAsked === 1 ? "A reviewer asks for changes" : `${standing.changesAsked} reviewers ask for changes`;
  if (turn === "approved") return `Approved by reviewers, ${of}`;
  return `With reviewers, ${of}`;
}

/** The longest reason kept for taking something off Needs you. */
export const DISMISS_REASON_LIMIT = 300;
