import { FINAL_STATUSES, type Goal, type Stage } from "@cf/shared/types";
import type { ReviewFinding } from "@cf/shared/review";

/**
 * How the board shows the review of a goal's change by a separate session.
 * It all happens in the Review column: a goal stays there while the reviewer
 * looks, while the author answers its findings, and while it waits for a
 * person. No drawing here, so it can be tested.
 */

/** The column a goal stands in. An author answering a review is still in review. */
export function boardColumn(goal: Goal): Stage | "closed" {
  if (FINAL_STATUSES.includes(goal.status)) return "closed";
  if (goal.review?.state === "changes_requested" && !goal.followUp) return "review";
  return goal.stage;
}

export interface ReviewLine {
  text: string;
  /** How it is coloured: something is happening, it went well, a person is needed, or nothing yet. */
  tone: "run" | "ok" | "warn" | "muted";
}

const findings = (n: number) => `${n} finding${n === 1 ? "" : "s"}`;

/** Where a goal's review stands, in a few words. Nothing for a goal without one, or one that is closed. */
export function reviewLine(goal: Goal): ReviewLine | undefined {
  const review = goal.review;
  if (!review || FINAL_STATUSES.includes(goal.status)) return undefined;
  // A person's reply is being worked on: the last review is about an older commit.
  if (goal.followUp) return undefined;
  switch (review.state) {
    case "queued":
      return { text: `Waiting for a reviewer, round ${review.round + 1}`, tone: "muted" };
    case "running":
      return { text: `AI review running, round ${review.round + 1}`, tone: "run" };
    case "changes_requested":
      return { text: `Author answering ${findings(review.findings.length)}, round ${review.round}`, tone: "run" };
    case "passed":
      return { text: `AI review passed${(review.reviewers ?? 1) > 1 ? ", two reviewers" : ""}`, tone: "ok" };
    case "held":
      return { text: "AI review held for you", tone: "warn" };
  }
}

/** Sessions a person caused beyond the first: the replies. Reviews and the author's answers to them do not count. */
export function followUpsUsed(goal: Pick<Goal, "sessions" | "autoSessions">): number {
  return Math.max(0, (goal.sessions ?? 1) - (goal.autoSessions ?? 0) - 1);
}

/** Why the last round left a finding open, for the list under it. */
export function stillOpenText(finding: ReviewFinding): string | undefined {
  return finding.stillOpen ? `Still open after round ${finding.stillOpen.round}: ${finding.stillOpen.reason}` : undefined;
}

/** What the author last said about a finding, for the list under it. */
export function answerText(finding: ReviewFinding): string | undefined {
  const last = finding.answers.at(-1);
  if (!last) return undefined;
  if (last.kind === "disagree") return `The author disagrees${last.reason ? `: ${last.reason}` : "."}`;
  return `The author says it is fixed${last.reason ? `: ${last.reason}` : "."}`;
}

/** The heading over a session in the conversation, from the event that started it. `replies` counts a person's follow-ups so far. */
export function sessionHeading(text: string, replies: number): { heading: string; reply: boolean } {
  if (/^Review session/.test(text)) return { heading: "Review session started", reply: false };
  if (/^Plan session/.test(text)) return { heading: "Plan session started", reply: false };
  if (/answering the review/.test(text)) return { heading: "Session started, answering the review", reply: false };
  if (/answering the pull request/.test(text)) return { heading: "Session started, answering the pull request", reply: false };
  return { heading: replies === 0 ? "Session started" : `Follow-up session ${replies} started`, reply: true };
}
