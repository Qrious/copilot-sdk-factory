import assert from "node:assert/strict";
import { test } from "node:test";
import type { Goal, Review } from "@cf/shared";
import { answerText, boardColumn, followUpsUsed, reviewLine, sessionHeading } from "../../../apps/web/src/review.ts";

const goal = (over: Partial<Goal> = {}): Goal => ({
  id: "g1", title: "Add export", description: "d", source: "adhoc", repoId: "orders-api", tier: "routine", stage: "review", status: "pr_open", branch: "b",
  createdAt: "2026-01-05T10:00:00.000Z", updatedAt: "2026-01-05T10:00:00.000Z", ...over,
});
const review = (over: Partial<Review> = {}): Review => ({ state: "passed", round: 1, findings: [], ...over });
const finding = { id: "r1-1", class: "test_gap", text: "no test", round: 1, answers: [] };

test("review on the board: the goal stays in the Review column while the reviewer looks and while the author answers", () => {
  assert.equal(boardColumn(goal({ stage: "build", status: "running" })), "build");
  assert.equal(boardColumn(goal({ stage: "review", status: "running", review: review({ state: "running", round: 0 }) })), "review");
  assert.equal(boardColumn(goal({ stage: "build", status: "queued", review: review({ state: "changes_requested", findings: [finding] }) })), "review");
  assert.equal(boardColumn(goal({ stage: "build", status: "running", review: review({ state: "changes_requested", findings: [finding] }) })), "review");
  // A person's reply is ordinary build work again.
  assert.equal(boardColumn(goal({ stage: "build", status: "queued", followUp: "also this", review: review({ state: "held" }) })), "build");
  assert.equal(boardColumn(goal({ status: "merged", review: review() })), "closed");
});

test("review on the board: the card says where the review stands", () => {
  assert.equal(reviewLine(goal()), undefined, "no review, no line");
  assert.deepEqual(reviewLine(goal({ status: "queued", review: review({ state: "queued", round: 0 }) })), { text: "Waiting for a reviewer, round 1", tone: "muted" });
  assert.deepEqual(reviewLine(goal({ status: "running", review: review({ state: "running", round: 1 }) })), { text: "AI review running, round 2", tone: "run" });
  assert.deepEqual(reviewLine(goal({ stage: "build", status: "running", review: review({ state: "changes_requested", findings: [finding, { ...finding, id: "r1-2" }] }) })), { text: "Author answering 2 findings, round 1", tone: "run" });
  assert.deepEqual(reviewLine(goal({ review: review({ reviewers: 2 }) })), { text: "AI review passed, two reviewers", tone: "ok" });
  assert.deepEqual(reviewLine(goal({ review: review({ state: "held", reason: "round limit" }) })), { text: "AI review held for you", tone: "warn" });
  assert.equal(reviewLine(goal({ status: "merged", review: review() })), undefined, "a closed goal shows how it ended, not its review");
  assert.equal(reviewLine(goal({ status: "queued", stage: "build", followUp: "also this", review: review() })), undefined, "a reply makes the last review about an older commit");
});

test("review on the board: the factory's own sessions are not follow-ups, in the count or in the conversation", () => {
  assert.equal(followUpsUsed({ sessions: 4, autoSessions: 3 }), 0);
  assert.equal(followUpsUsed({ sessions: 5, autoSessions: 3 }), 1);
  assert.equal(followUpsUsed({}), 0);
  assert.deepEqual(sessionHeading("Session pod started", 0), { heading: "Session started", reply: true });
  assert.deepEqual(sessionHeading("Review session pod started", 1), { heading: "Review session started", reply: false });
  assert.deepEqual(sessionHeading("Session pod started, answering the review", 1), { heading: "Session started, answering the review", reply: false });
  assert.deepEqual(sessionHeading("Session pod started", 1), { heading: "Follow-up session 1 started", reply: true });
  assert.deepEqual(sessionHeading("Session pod started, answering the pull request", 1), { heading: "Session started, answering the pull request", reply: false });
});

test("review on the board: what the author answered goes under the finding", () => {
  assert.equal(answerText(finding), undefined);
  assert.equal(answerText({ ...finding, answers: [{ round: 1, kind: "fixed", reason: "" }] }), "The author says it is fixed.");
  assert.equal(answerText({ ...finding, answers: [{ round: 1, kind: "fixed", reason: "" }, { round: 2, kind: "disagree", reason: "covered by the list test" }] }), "The author disagrees: covered by the list test");
});
