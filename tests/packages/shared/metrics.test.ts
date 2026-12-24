import assert from "node:assert/strict";
import { test } from "node:test";
import { autonomyLevel, computeMetrics, failureCause, median, weekOf } from "../../../packages/shared/src/metrics.ts";
import type { Goal, SessionEvent } from "../../../packages/shared/src/types.ts";

const goal = (id: string, status: Goal["status"], createdAt: string, extra: Partial<Goal> = {}): Goal => ({
  id, title: id, description: "d", source: "adhoc", repoId: "orders-api", tier: "routine", stage: "review", status, branch: `b/${id}`, createdAt, updatedAt: createdAt, ...extra,
});
let seq = 0;
const ev = (goalId: string, at: string, type: string, text = "", data?: Record<string, unknown>): SessionEvent => ({ goalId, seq: ++seq, at, type, text, ...(data ? { data } : {}) });

test("metrics: median and weeks", () => {
  assert.equal(median([]), undefined);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(weekOf("2026-12-20T23:00:00Z"), "2026-12-14", "a Sunday belongs to the week that began on Monday");
  assert.equal(weekOf("2026-12-21T08:00:00Z"), "2026-12-21");
  assert.equal(failureCause("The changes conflict with main once linux's own commits are left out"), "Changes conflict with the target branch");
  assert.equal(failureCause("The session pod disappeared without reporting a result"), "Session pod ended without a result");
  assert.equal(failureCause("Something odd"), "Other");
});

test("metrics: speed, where the time went, autonomy, failures and cost", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  // A: merged first time. Queued 1 h, agent 1 h, review 10 h.
  // B: one follow-up, then merged. Queued 0, agent 2 h + 1 h, review 4 h + 2 h.
  // C: failed (conflict). D: still in review since 08:00 on the 21st.
  const goals = [
    goal("a", "merged", "2026-12-14T08:00:00Z"),
    goal("b", "merged", "2026-12-15T08:00:00Z", { repoId: "portal-web", sessions: 2 }),
    goal("c", "failed", "2026-12-16T08:00:00Z"),
    goal("d", "pr_open", "2026-12-21T06:00:00Z"),
    goal("old", "merged", "2026-01-01T08:00:00Z"),
  ];
  const events = [
    ev("a", "2026-12-14T09:00:00Z", "factory.started"),
    ev("a", "2026-12-14T09:30:00Z", "assistant.usage", "", { inputTokens: 1000, outputTokens: 200, cost: 0.5 }),
    ev("a", "2026-12-14T09:40:00Z", "permission.deny", "az"),
    ev("a", "2026-12-14T10:00:00Z", "factory.pr_open", "Done"),
    ev("a", "2026-12-14T20:00:00Z", "factory.merged"),
    ev("b", "2026-12-15T08:00:00Z", "factory.started"),
    ev("b", "2026-12-15T10:00:00Z", "factory.pr_open", "Done?"),
    ev("b", "2026-12-15T14:00:00Z", "person.message", "More"),
    ev("b", "2026-12-15T14:00:00Z", "factory.started"),
    ev("b", "2026-12-15T15:00:00Z", "factory.pr_open", "Done"),
    ev("b", "2026-12-15T17:00:00Z", "factory.merged"),
    ev("c", "2026-12-16T08:00:00Z", "factory.started"),
    ev("c", "2026-12-16T08:30:00Z", "factory.failed", "The changes conflict with main once linux's own commits are left out"),
    ev("d", "2026-12-21T07:00:00Z", "factory.started"),
    ev("d", "2026-12-21T08:00:00Z", "factory.pr_open", "Done"),
    ev("old", "2026-01-01T09:00:00Z", "factory.started"),
  ];
  const m = computeMetrics(goals, events, now, 2);
  assert.equal(m.from, "2026-12-14T00:00:00.000Z", "two weeks: the 14th and the 21st");
  assert.deepEqual(m.outcomes, { merged: 2, abandoned: 0, failed: 1, noChanges: 0, stopped: 0, inReview: 1, active: 0 }, "the old goal is outside the period");
  assert.equal(m.kpis.merged, 2);
  assert.equal(m.kpis.medianLeadHours, 10.5, "a: 12 h, b: 9 h");
  assert.equal(m.kpis.medianReviewHours, 6, "a: 10 h, b: 2 h (from its last pull request)");
  assert.equal(m.kpis.followUpsPerMerged, 0.5);
  assert.equal(m.kpis.firstPassShare, 0.5);
  assert.equal(m.sessions, 5);
  assert.equal(m.kpis.failedSessionShare, 0.2);
  assert.equal(m.kpis.refusalsPerSession, 0.2);
  assert.equal(m.kpis.tokens, 1200);
  assert.equal(m.kpis.cost, 0.5);
  assert.equal(m.kpis.tokensPerGoal, 300, "1200 tokens over 4 goals with sessions");
  assert.deepEqual(m.time, { queuedHours: 1 + 0 + 0 + 0 + 1, agentHours: 1 + 2 + 1 + 0.5 + 1, reviewHours: 10 + 4 + 2 + 4 });
  assert.deepEqual(m.weekly, [
    { week: "2026-12-14", merged: 2, opened: 2, alone: 1, assisted: 0, steppedIn: 1, medianToPrHours: 2, medianReviewHours: 6 },
    { week: "2026-12-21", merged: 0, opened: 1, alone: 0, assisted: 0, steppedIn: 0, medianToPrHours: 2 },
  ]);
  assert.deepEqual(m.autonomy, { alone: 1, assisted: 0, steppedIn: 1, share: 0.5 }, "a merged alone, b after a reply");
  assert.deepEqual(m.repos.map((r) => [r.repoId, r.goals, r.merged, r.failed, r.followUps, r.medianLeadHours ?? null]), [
    ["orders-api", 3, 1, 1, 0, 12],
    ["portal-web", 1, 1, 0, 1, 9],
  ]);
  assert.deepEqual(m.failures, [{ cause: "Changes conflict with the target branch", count: 1 }]);
});

test("metrics: a review session's time is agent time, and a person's review starts when it has passed", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  // Build 1 h, wait 0.5 h, review 0.5 h (changes), wait 0.5 h, answer 1 h, review 0.5 h (passed), then a person takes 3 h.
  const goals = [goal("r", "merged", "2026-12-21T00:00:00Z", { sessions: 4, autoSessions: 3 })];
  const events = [
    ev("r", "2026-12-21T00:00:00Z", "factory.started"),
    ev("r", "2026-12-21T01:00:00Z", "factory.pr_open", "Done"),
    ev("r", "2026-12-21T01:00:00Z", "review.queued"),
    ev("r", "2026-12-21T01:30:00Z", "factory.started"),
    ev("r", "2026-12-21T02:00:00Z", "review.changes_requested"),
    ev("r", "2026-12-21T02:30:00Z", "factory.started"),
    ev("r", "2026-12-21T03:30:00Z", "factory.pr_open", "Fixed"),
    ev("r", "2026-12-21T03:30:00Z", "review.queued"),
    ev("r", "2026-12-21T03:30:00Z", "factory.started"),
    ev("r", "2026-12-21T04:00:00Z", "review.passed"),
    ev("r", "2026-12-21T07:00:00Z", "factory.merged"),
  ];
  const m = computeMetrics(goals, events, now, 1);
  assert.deepEqual(m.time, { queuedHours: 1, agentHours: 3, reviewHours: 3 });
  assert.equal(m.sessions, 4);
  assert.equal(m.followUps, 0, "the factory's own sessions are not follow-ups");
  assert.equal(m.kpis.firstPassShare, 1);
  assert.equal(m.kpis.medianReviewHours, 3);
});

test("metrics: a conversation's messages are turns, not follow-ups; opening one on a goal that ran by itself is one follow-up", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const goals = [goal("live", "pr_open", "2026-12-21T08:00:00Z", { interactive: true }), goal("rescued", "pr_open", "2026-12-21T08:00:00Z", { interactive: true })];
  const events = [
    ev("live", "2026-12-21T08:00:00Z", "factory.started"),
    ev("live", "2026-12-21T08:10:00Z", "person.message", "Start with the export", { chat: true }),
    ev("live", "2026-12-21T08:20:00Z", "person.message", "Now the tests", { chat: true }),
    ev("live", "2026-12-21T09:00:00Z", "factory.pr_open"),
    ev("rescued", "2026-12-21T08:00:00Z", "factory.started"),
    ev("rescued", "2026-12-21T09:00:00Z", "factory.pr_open"),
    ev("rescued", "2026-12-21T10:00:00Z", "chat.opened", "Why: The build fails", { reason: "build_failed" }),
    ev("rescued", "2026-12-21T10:00:00Z", "person.message", "The lint step fails", { chat: true }),
    ev("rescued", "2026-12-21T10:00:00Z", "factory.started"),
    ev("rescued", "2026-12-21T10:05:00Z", "person.message", "And the other file", { chat: true }),
    ev("rescued", "2026-12-21T11:00:00Z", "factory.pr_open"),
  ];
  const m = computeMetrics(goals, events, now, 1);
  assert.equal(m.followUps, 1);
  assert.equal(m.sessions, 3);
  assert.equal(m.time.agentHours, 3, "a message in an open session does not cut its time short");
});

test("metrics: a goal ran alone unless a person wrote to a session; answering what the factory asked is help, anything else is stepping in", () => {
  const e = (type: string, data?: Record<string, unknown>) => ({ type, ...(data ? { data } : {}) });
  assert.equal(autonomyLevel({}, [e("factory.started"), e("review.passed"), e("factory.pr_open")]), "alone");
  assert.equal(autonomyLevel({}, [e("person.message", { answer: true })]), "assisted");
  assert.equal(autonomyLevel({}, [e("workitem.asked"), e("workitem.reread")]), "assisted", "asking on the work item is an answer the factory asked for, not stepping in");
  assert.equal(autonomyLevel({}, [e("person.message", { answer: true }), e("person.message")]), "steppedIn", "a reply");
  assert.equal(autonomyLevel({}, [e("chat.opened", { reason: "exploring" })]), "steppedIn", "a conversation, whatever the reason");
  assert.equal(autonomyLevel({}, [e("feedback.sent")]), "steppedIn", "a pull request comment sent on to a session");
  assert.equal(autonomyLevel({ interactive: true }, [e("factory.started")]), "steppedIn", "a conversation from the start");
});

test("metrics: the autonomy rate is the share of merged goals nobody wrote to, and what happens after the merge does not count", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const goals = [goal("a", "merged", "2026-12-14T08:00:00Z"), goal("b", "merged", "2026-12-14T08:00:00Z"), goal("c", "merged", "2026-12-14T08:00:00Z"), goal("d", "failed", "2026-12-14T08:00:00Z")];
  const events = [
    ev("a", "2026-12-14T09:00:00Z", "factory.started"), ev("a", "2026-12-14T10:00:00Z", "factory.pr_open"), ev("a", "2026-12-15T10:00:00Z", "factory.merged"),
    ev("a", "2026-12-16T10:00:00Z", "person.message", "One more thing"),
    ev("b", "2026-12-14T09:00:00Z", "factory.started"), ev("b", "2026-12-14T09:10:00Z", "person.message", "UTC", { answer: true }), ev("b", "2026-12-14T10:00:00Z", "factory.pr_open"), ev("b", "2026-12-21T10:00:00Z", "factory.merged"),
    ev("c", "2026-12-14T09:00:00Z", "factory.started"), ev("c", "2026-12-14T10:00:00Z", "factory.pr_open"), ev("c", "2026-12-14T11:00:00Z", "chat.opened", "", { reason: "build_failed" }), ev("c", "2026-12-21T10:00:00Z", "factory.merged"),
    ev("d", "2026-12-14T09:00:00Z", "factory.started"), ev("d", "2026-12-14T10:00:00Z", "factory.failed", "x"),
  ];
  const m = computeMetrics(goals, events, now, 2);
  assert.deepEqual(m.autonomy, { alone: 1, assisted: 1, steppedIn: 1, share: 0.333 });
  assert.deepEqual(m.weekly.map((w) => [w.alone, w.assisted, w.steppedIn]), [[1, 0, 0], [0, 1, 1]]);
  assert.equal(computeMetrics([], [], now, 2).autonomy.share, undefined, "no merges, no rate");
});
