import type { Goal } from "@cf/shared/types";
import { newTestsOpen } from "@cf/shared/newTests";
import { prTurn, standingText } from "@cf/shared/prStanding";
import { reviewLine } from "./review.ts";

/**
 * What waits for a person, as one list: the strip at the top of the line and
 * the count on the Needs you tab. Everything not in it is moving by itself,
 * waits on somebody else (a pull request that is with its reviewers), is over,
 * or was taken off by you with a reason. A pure function of the goals, so it
 * can be tested.
 */
export interface Need {
  goalId: string;
  /** Names this one thing, so that taking it off does not hide what comes after it on the same goal. */
  key: string;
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
  if (goal.waitingFor === "question" && goal.question?.unmet) return "A criterion is not fully met";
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

type Found = Omit<Need, "goalId" | "title" | "since" | "key">;

/** What names the thing a need is about: a new question, round, comment or vote makes a new one. */
function keyOf(goal: Goal, kind: Need["kind"]): string {
  if (kind === "asking" || kind === "question") return `question:${goal.question?.at ?? ""}`;
  if (kind === "plan") return `plan:${goal.plan?.round ?? 0}:${goal.plan?.state ?? ""}`;
  if (kind === "draft") return `draft:${goal.draft?.state ?? ""}:${goal.draft?.questions.length ?? 0}`;
  if (kind === "budget") return `budget:${goal.budget?.extra ?? 0}`;
  if (kind === "review") return `review:${goal.review?.round ?? 0}:${goal.review?.head ?? ""}`;
  if (kind === "comments") return `comments:${(goal.feedback?.pending ?? []).map((comment) => comment.id).join(",")}`.slice(0, 200);
  if (kind === "ended") return `ended:${goal.status}:${goal.sessions ?? 0}`;
  const standing = goal.pullRequest;
  return `pr:${goal.prId ?? ""}:${prTurn(goal)}:${standing ? `${standing.approved}:${standing.changesAsked}` : ""}`;
}

function need(goal: Goal): Found | undefined {
  const pr = https(goal.prUrl);
  if (goal.status === "running" && goal.question && goal.question.answer === undefined) return { kind: "asking", tone: "warn", label: "The agent asks, and waits", text: cut(goal.question.text, "It asked a question."), action: "Answer" };
  if (goal.status === "waiting") {
    if (goal.waitingFor === "budget") return { kind: "budget", tone: "warn", label: "Budget used up", text: cut(goal.budget?.reason, "This goal has used its budget."), action: "Decide" };
    if (goal.waitingFor === "draft") return { kind: "draft", tone: "warn", label: goal.draft?.item ? "Draft to approve" : "No usable draft", text: cut(goal.draft?.item ? goal.draft.item.description : goal.draft?.problem, "A work item was drafted from your request."), action: goal.draft?.item ? "Read the draft" : "Reply" };
    if (goal.waitingFor === "plan" && goal.plan) {
      const questions = goal.plan.questions.length;
      if (goal.plan.state === "unclear") return { kind: "plan", tone: "warn", label: questions > 0 ? count(questions, "question") : "Not clear yet", text: cut(goal.plan.questions[0] ?? goal.plan.problem ?? goal.plan.summary, "The readiness check could not come to a plan."), action: "Answer" };
      const tests = newTestsOpen(goal.plan);
      if (tests) return { kind: "plan", tone: "warn", label: "New tests, or not?", text: cut([tests.size, tests.what].filter(Boolean).join(": "), "The plan asks about a large new set of tests."), action: "Decide" };
      return { kind: "plan", tone: "warn", label: goal.plan.proposal ? "Proposal to accept" : "Plan to accept", text: cut(goal.plan.proposal?.why ?? goal.plan.summary, `${count(goal.plan.steps.length, "step")}, ${count(goal.plan.files.length, "file")}.`), action: "Read it" };
    }
    const unmet = goal.question?.unmet;
    if (unmet?.length) return { kind: "question", tone: "warn", label: unmet.length === 1 ? "Criterion not fully met" : `${unmet.length} criteria not fully met`, text: cut(unmet[0]!.reason, waitingLine(goal)), action: "Decide" };
    return { kind: "question", tone: "warn", label: "The agent asked", text: cut(goal.question?.text, waitingLine(goal)), action: "Answer" };
  }
  if (goal.status === "pr_open") {
    const pending = goal.feedback?.pending.length ?? 0;
    if (goal.review?.state === "held" && !goal.followUp) return { kind: "review", tone: "warn", label: "Review held for you", text: cut(goal.review.reason, "The AI review could not settle this change."), action: "Decide", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    if (pending > 0) return { kind: "comments", tone: "warn", label: count(pending, "comment"), text: cut(goal.feedback!.pending[0]!.text, "Somebody commented on the pull request."), action: "Read them", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    // A follow-up, a reviewer or the author is still at work on it: not yet a person's turn.
    if (goal.followUp || goal.review?.state === "queued" || goal.review?.state === "running" || goal.review?.state === "changes_requested") return undefined;
    // Published, and nobody has asked for anything: it waits on its reviewers, not on you.
    const turn = prTurn(goal);
    if (turn === "reviewers") return undefined;
    if (turn === "changes") return { kind: "pull_request", tone: "warn", label: "A reviewer asks for changes", text: `${standingText(goal)}. Their comments are on the pull request.`, action: "See the goal", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    if (turn === "approved") return { kind: "pull_request", tone: "ok", label: "Approved", text: `${standingText(goal)}, and nobody asks for changes. The factory does not merge it.`, action: "See the goal", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
    const passed = goal.review?.state === "passed";
    return { kind: "pull_request", tone: "ok", label: passed ? "Reviewed, ready for you" : "Pull request for you", text: cut(reviewLine(goal)?.text, "A draft pull request is open. The factory does not merge it."), action: "See the goal", ...(pr ? { link: { text: "Open pull request", href: pr } } : {}) };
  }
  if (goal.status === "failed") return { kind: "ended", tone: "bad", label: "Failed", text: cut(goal.summary, "The session failed."), action: "See why" };
  if (goal.status === "no_changes") return { kind: "ended", tone: "warn", label: "No changes", text: cut(goal.summary, "The session ended without a change."), action: "See why" };
  return undefined;
}

const ORDER: Need["kind"][] = ["asking", "question", "plan", "draft", "budget", "review", "comments", "ended", "pull_request"];

/** What taking this goal off Needs you would be about: its need as it is now, or the way it ended. */
export function dismissKey(goal: Goal): string {
  const what = need(goal);
  return keyOf(goal, what ? what.kind : "ended");
}

/** Whether a person took off what the goal now shows. Something new on the goal has another key, and shows again. */
export const isSetAside = (goal: Goal): boolean => goal.dismissed !== undefined && goal.dismissed.key === dismissKey(goal);

/** Everything that waits for a person: the most pressing first, and within a kind the one that has waited longest. What they took off is left out. */
export function needsYou(goals: Goal[], now: number): Need[] {
  const recent = now - ENDED_DAYS * 86_400_000;
  return goals
    .filter((goal) => !goal.removedAt && !isSetAside(goal))
    .flatMap((goal) => {
      const what = need(goal);
      if (!what || (what.kind === "ended" && Date.parse(goal.updatedAt) < recent)) return [];
      return [{ goalId: goal.id, key: keyOf(goal, what.kind), title: goal.title, since: goal.updatedAt, ...what }];
    })
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.since.localeCompare(b.since));
}

/** The goals with something a person took off Needs you that is still the same thing, the latest first. The reason is on the goal. */
export function setAside(goals: Goal[]): Goal[] {
  return goals.filter((goal) => !goal.removedAt && isSetAside(goal)).sort((a, b) => b.dismissed!.at.localeCompare(a.dismissed!.at));
}

/** The pull requests that wait on their reviewers: open, published, and nobody at work on them here. Not counted as needing you. */
export function withReviewers(goals: Goal[]): Goal[] {
  return goals.filter((goal) => !goal.removedAt && goal.status === "pr_open" && !goal.followUp && prTurn(goal) === "reviewers" && need(goal) === undefined && !["queued", "running", "changes_requested"].includes(goal.review?.state ?? ""));
}
