import { FINAL_STATUSES, type Goal } from "@cf/shared/types";
import { prTurn, standingText } from "@cf/shared/prStanding";
import { boardColumn, reviewLine } from "./review.ts";
import { waitingLine } from "./needs.ts";

/**
 * The line: where a goal stands between the backlog and done, in the four
 * steps a person thinks in. Check is the readiness check and any design
 * before building, Build is the session that writes the change and its tests,
 * Review is the AI review and the author's answers to it, and Yours is the
 * pull request waiting for a person. A pull request that person published
 * stands under With reviewers while it waits on somebody else, and comes back
 * to Yours when a reviewer asks for changes or approves. No drawing here, so
 * it can be tested.
 */
export const LINE = [
  { id: "check", title: "Check", hint: "The readiness check: is it clear what done is?" },
  { id: "build", title: "Build", hint: "A session writes the change and its tests" },
  { id: "review", title: "Review", hint: "A separate session reviews the change, and the author answers it" },
  { id: "yours", title: "Yours", hint: "Pull requests waiting for you: a draft to look at, changes a reviewer asked for, or an approval to complete. The factory never merges" },
  { id: "others", title: "With reviewers", hint: "Pull requests you published, waiting for somebody else's review. Nothing here needs you" },
  { id: "done", title: "Done this week", hint: "The last 7 days: merged, abandoned, stopped, failed or no changes" },
] as const;
export type LineColumn = (typeof LINE)[number]["id"];

export function lineColumn(goal: Goal): LineColumn {
  const column = boardColumn(goal);
  if (column === "closed") return "done";
  if (column === "plan" || column === "design") return "check";
  if (column === "build" || column === "test") return "build";
  // In review a reviewer or the author is at work, or it is the person's turn.
  const review = goal.review?.state;
  const atWork = goal.status === "running" || goal.status === "queued" || review === "queued" || review === "running" || review === "changes_requested";
  if (atWork) return "review";
  // A held review is a person's to decide, whoever else is looking at the pull request.
  return goal.status === "pr_open" && review !== "held" && prTurn(goal) === "reviewers" ? "others" : "yours";
}

export type Tone = "run" | "ok" | "warn" | "bad" | "muted";

/** How the goal's own step is coloured: at work, waiting for a person, or failed. */
function tone(goal: Goal): Tone {
  if (goal.status === "failed") return "bad";
  if (goal.status === "waiting" || (goal.status === "running" && goal.question && goal.question.answer === undefined) || goal.review?.state === "held") return "warn";
  return goal.status === "running" ? "run" : "muted";
}

/** The four steps as segments: passed, the one it is in, and not reached. A closed goal shows how far it came. */
export function lineSegments(goal: Goal): Array<Tone | "yours" | "todo"> {
  const steps = ["check", "build", "review", "yours"] as const;
  if (goal.status === "merged") return steps.map(() => "ok");
  // A closed goal is drawn where it stopped.
  const column = FINAL_STATUSES.includes(goal.status) ? lineColumn({ ...goal, status: "queued" }) : lineColumn(goal);
  // With its reviewers it has passed everything here; the last step is drawn as waiting.
  if (column === "others") return ["ok", "ok", "ok", "muted"];
  const at = Math.max(0, steps.indexOf(column as (typeof steps)[number]));
  return steps.map((step, i) => (i < at ? "ok" : i > at ? "todo" : FINAL_STATUSES.includes(goal.status) ? (goal.status === "failed" ? "bad" : "muted") : step === "yours" ? "yours" : tone(goal)));
}

/** Where the goal stands, in a few words, for its card on the line. */
export function lineStatus(goal: Goal): { text: string; tone: Tone } {
  if (goal.status === "merged") return { text: "Merged", tone: "ok" };
  if (goal.status === "failed") return { text: "Failed", tone: "bad" };
  if (goal.status === "abandoned") return { text: "Pull request abandoned", tone: "muted" };
  if (goal.status === "stopped") return { text: "Stopped", tone: "muted" };
  if (goal.status === "no_changes") return { text: "No changes", tone: "warn" };
  if (goal.status === "drafted") return { text: "Work item created", tone: "ok" };
  if (goal.status === "waiting" || (goal.status === "running" && goal.question && goal.question.answer === undefined)) return { text: waitingLine(goal), tone: "warn" };
  // Once a person has published the pull request, what its reviewers say is where it stands.
  const turn = goal.status === "pr_open" && !goal.followUp && goal.review?.state !== "held" ? prTurn(goal) : "draft";
  if (turn !== "draft" && lineColumn(goal) !== "review") return { text: standingText(goal), tone: turn === "changes" ? "warn" : turn === "approved" ? "ok" : "muted" };
  const review = reviewLine(goal);
  if (review) return review;
  if (goal.status === "queued") return { text: "Queued", tone: "muted" };
  if (goal.status === "pr_open") return { text: "Draft pull request open", tone: "muted" };
  const column = lineColumn(goal);
  if (goal.chat) return { text: goal.chat.waiting ? "Conversation open, waiting for you" : "Conversation open", tone: goal.chat.waiting ? "warn" : "run" };
  if (column === "check") return { text: goal.draft ? "Drafting a work item" : goal.plan?.proposal || goal.openspec ? "Drafting the OpenSpec change" : "Readiness check running", tone: "run" };
  if (goal.openspec?.tasks) return { text: `Building, ${goal.openspec.tasks.done} of ${goal.openspec.tasks.total} tasks done`, tone: "run" };
  return { text: goal.followUp ? "Session running, on your reply" : "Session running", tone: "run" };
}

/** What the strip at the top of a goal's page says under each of the four steps. */
export function stageNotes(goal: Goal): Record<"check" | "build" | "review" | "yours", string> {
  const plan = goal.plan;
  const criteria = plan?.criteria?.length ?? 0;
  const check = !plan
    ? goal.readiness ? `Not checked. The work item was ${goal.readiness.level}` : "Not checked before building"
    : plan.state === "queued" || plan.state === "running" ? "A session that only reads is looking"
    : plan.state === "unclear" ? (plan.questions.length > 0 ? `${plan.questions.length} question${plan.questions.length === 1 ? "" : "s"} for you` : "Not clear yet")
    : plan.state === "skipped" ? "No plan came of it. Built as asked"
    : `${plan.state === "ready" ? "A plan to accept" : "Clear"}${criteria > 0 ? ` · ${criteria} criteri${criteria === 1 ? "on" : "a"}` : ""}`;
  const sessions = Math.max(0, (goal.sessions ?? 0) - (goal.autoSessions ?? 0));
  const build = goal.reviewOnly ? "Not built here: somebody else's pull request"
    : goal.openspec?.tasks ? `${goal.openspec.tasks.done} of ${goal.openspec.tasks.total} tasks done`
    : sessions > 0 ? `${sessions} session${sessions === 1 ? "" : "s"}${goal.interactive ? ", as a conversation" : ""}` : "A session writes the change and its tests";
  const review = goal.noReview && !goal.review ? "Switched off for this task" : reviewLine({ ...goal, followUp: undefined })?.text ?? (goal.review?.state === "passed" ? "Passed" : "A separate session, read only");
  const yours = goal.status === "merged" ? "Merged" : goal.status === "abandoned" ? "Pull request abandoned" : goal.prUrl ? standingText(goal) : "A draft pull request. The factory never merges";
  return { check, build, review, yours };
}
