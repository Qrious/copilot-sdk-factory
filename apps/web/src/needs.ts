import type { Goal } from "@cf/shared/types";
import { reviewLine } from "./review.ts";

/**
 * What waits for a person, as one list: the strip at the top of the line and
 * the count on the Needs you tab. Everything not in it is moving by itself or
 * is over. A pure function of the goals, so it can be tested.
 */
export interface Need {
  goalId: string;
  kind: "asking" | "plan" | "draft" | "budget" | "question" | "review" | "comments" | "ended" | "pull_request";
  tone: "warn" | "ok" | "bad";
  /** A few words, shown small and in capitals. */
  label: string;
  title: string;
  /** What it is about, in a sentence or two of plain text. */
  text: string;
  /** What the first button says. */
  action: string;
  /** A second way to answer, where there is one. */
  link?: { text: string; href: string };
  since: string;
}

/** What a waiting goal waits for, in a few words. */
export function waitingLine(goal: Goal): string {
  if (goal.status === "running" && goal.question) return "The agent is waiting for your answer now";
  if (goal.waitingFor === "plan" && goal.plan?.proposal) return "An OpenSpec proposal to accept";
  if (goal.waitingFor === "plan") return goal.plan?.state === "unclear" ? "The task is not clear yet" : "A plan to accept";
  if (goal.waitingFor === "draft") return goal.draft?.item ? "A drafted work item to approve" : "No usable draft yet";
  if (goal.waitingFor === "question") return "The agent asked you something";
  if (goal.waitingFor === "budget") return "Its budget is used up";
  return "Waiting for you";
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const cut = (text: string | undefined, fallback: string) => {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line ? (line.length > 220 ? `${line.slice(0, 217)}...` : line) : fallback;
};
const https = (url: string | undefined) => (url && /^https:\/\//.test(url) ? url : undefined);

/** How long a goal that ended without a pull request stays in the list. */
const ENDED_DAYS = 2;

function need(goal: Goal): Omit<Need, "goalId" | "title" | "since"> | undefined {
  const pr = https(goal.prUrl);
  if (goal.status === "running" && goal.question && goal.question.answer === undefined) return { kind: "asking", tone: "warn", label: "The agent asks, and waits", text: cut(goal.question.text, "It asked a question."), action: "Answer" };
  if (goal.status === "waiting") {
    if (goal.waitingFor === "budget") return { kind: "budget", tone: "warn", label: "Budget used up", text: cut(goal.budget?.reason, "This goal has used its budget."), action: "Decide" };
    if (goal.waitingFor === "draft") return { kind: "draft", tone: "warn", label: goal.draft?.item ? "Draft to approve" : "No usable draft", text: cut(goal.draft?.item ? goal.draft.item.description : goal.draft?.problem, "A work item was drafted from your request."), action: goal.draft?.item ? "Read the draft" : "Reply" };
    if (goal.waitingFor === "plan" && goal.plan) {
      const questions = goal.plan.questions.length;
      if (goal.plan.state === "unclear") return { kind: "plan", tone: "warn", label: questions > 0 ? count(questions, "question") : "Not clear yet", text: cut(goal.plan.questions[0] ?? goal.plan.problem ?? goal.plan.summary, "The readiness check could not come to a plan."), action: "Answer" };
      return { kind: "plan", tone: "warn", label: goal.plan.proposal ? "Proposal to accept" : "Plan to accept", text: cut(goal.plan.proposal?.why ?? goal.plan.summary, `${count(goal.plan.steps.length, "step")}, ${count(goal.plan.files.length, "file")}.`), action: "Read it" };
    }
    return { kind: "question", tone: "warn", label: "The agent asked", text: cut(goal.question?.text, waitingLine(goal)), action: "Answer" };
  }
  if (goal.status === "pr_open") {
    const pending = goal.feedback?.pending.length ?? 0;
    if (goal.review?.state === "held" && !goal.followUp) return { kind: "review", tone: "warn", label: "Review held for you", text: cut(goal.review.reason, "The AI review could not settle this change."), action: "Decide", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    if (pending > 0) return { kind: "comments", tone: "warn", label: count(pending, "comment"), text: cut(goal.feedback!.pending[0]!.text, "Somebody commented on the pull request."), action: "Read them", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    // A follow-up, a reviewer or the author is still at work on it: not yet a person's turn.
    if (goal.followUp || goal.review?.state === "queued" || goal.review?.state === "running" || goal.review?.state === "changes_requested") return undefined;
    const passed = goal.review?.state === "passed";
    return { kind: "pull_request", tone: "ok", label: passed ? "Reviewed, ready for you" : "Pull request for you", text: cut(reviewLine(goal)?.text, "A draft pull request is open. The factory does not merge it."), action: "See the goal", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
  }
  if (goal.status === "failed") return { kind: "ended", tone: "bad", label: "Failed", text: cut(goal.summary, "The session failed."), action: "See why" };
  if (goal.status === "no_changes") return { kind: "ended", tone: "warn", label: "No changes", text: cut(goal.summary, "The session ended without a change."), action: "See why" };
  return undefined;
}

const ORDER: Need["kind"][] = ["asking", "question", "plan", "draft", "budget", "review", "comments", "ended", "pull_request"];

/** Everything that waits for a person: the most pressing first, and within a kind the one that has waited longest. */
export function needsYou(goals: Goal[], now: number): Need[] {
  const recent = now - ENDED_DAYS * 86_400_000;
  return goals
    .filter((goal) => !goal.removedAt)
    .flatMap((goal) => {
      const found = need(goal);
      if (!found || (found.kind === "ended" && Date.parse(goal.updatedAt) < recent)) return [];
      return [{ goalId: goal.id, title: goal.title, since: goal.updatedAt, ...found }];
    })
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.since.localeCompare(b.since));
}
