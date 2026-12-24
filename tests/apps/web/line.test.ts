import assert from "node:assert/strict";
import { test } from "node:test";
import type { Goal, Plan, Review } from "@cf/shared";
import { lineColumn, lineSegments, lineStatus, stageNotes } from "../../../apps/web/src/line.ts";
import { autonomyTrend } from "../../../apps/web/src/autonomy.ts";
import { readTheme } from "../../../apps/web/src/theme.ts";
import { readRoute } from "../../../apps/web/src/route.ts";

const goal = (over: Partial<Goal> = {}): Goal => ({
  id: "g1", title: "Add export", description: "d", source: "adhoc", repoId: "orders-api", stage: "build", status: "running", branch: "b",
  createdAt: "2026-01-05T10:00:00.000Z", updatedAt: "2026-01-05T10:00:00.000Z", ...over,
});
const plan = (over: Partial<Plan> = {}): Plan => ({ state: "running", round: 0, steps: [], files: [], questions: [], ...over });
const review = (over: Partial<Review> = {}): Review => ({ state: "passed", round: 1, findings: [], ...over });

test("the line: a goal stands under Check, Build, Review, Yours or Done", () => {
  assert.equal(lineColumn(goal({ stage: "design", plan: plan() })), "check");
  assert.equal(lineColumn(goal()), "build");
  assert.equal(lineColumn(goal({ stage: "review", review: review({ state: "running", round: 0 }) })), "review");
  assert.equal(lineColumn(goal({ stage: "build", review: review({ state: "changes_requested" }) })), "review", "the author answering the review is still the review");
  assert.equal(lineColumn(goal({ stage: "review", status: "pr_open" })), "yours");
  assert.equal(lineColumn(goal({ stage: "review", status: "pr_open", review: review() })), "yours");
  assert.equal(lineColumn(goal({ stage: "review", status: "pr_open", review: review({ state: "held" }) })), "yours", "a held review is a person's to decide");
  assert.equal(lineColumn(goal({ status: "merged" })), "done");
  assert.equal(lineColumn(goal({ status: "failed" })), "done");
});

test("the line: a pull request you published stands under With reviewers until a reviewer asks for changes or approves", () => {
  const published = { draft: false, reviewers: 2, approved: 0, changesAsked: 0, requiredOpen: 0 };
  const open = goal({ stage: "review", status: "pr_open", prId: 7 });
  assert.equal(lineColumn({ ...open, pullRequest: { ...published, draft: true } }), "yours");
  assert.equal(lineColumn({ ...open, pullRequest: published }), "others");
  assert.deepEqual(lineSegments({ ...open, pullRequest: published }), ["ok", "ok", "ok", "muted"]);
  assert.deepEqual(lineStatus({ ...open, pullRequest: { ...published, approved: 1, requiredOpen: 1 } }), { text: "With reviewers, 1 of 2 approved", tone: "muted" });
  assert.equal(lineColumn({ ...open, pullRequest: { ...published, changesAsked: 1 } }), "yours");
  assert.deepEqual(lineStatus({ ...open, pullRequest: { ...published, changesAsked: 1 } }), { text: "A reviewer asks for changes", tone: "warn" });
  assert.equal(lineColumn({ ...open, pullRequest: { ...published, approved: 2 } }), "yours");
  assert.equal(lineColumn({ ...open, pullRequest: published, review: review({ state: "held" }) }), "yours", "a held AI review is yours to decide");
  assert.equal(lineColumn({ ...open, pullRequest: published, review: review({ state: "running" }) }), "review");
});

test("the line: the segments show the steps passed, the one it is in, and those not reached", () => {
  assert.deepEqual(lineSegments(goal({ stage: "design", plan: plan() })), ["run", "todo", "todo", "todo"]);
  assert.deepEqual(lineSegments(goal()), ["ok", "run", "todo", "todo"]);
  assert.deepEqual(lineSegments(goal({ stage: "design", status: "waiting", waitingFor: "plan", plan: plan({ state: "unclear" }) })), ["warn", "todo", "todo", "todo"]);
  assert.deepEqual(lineSegments(goal({ stage: "review", status: "pr_open", review: review() })), ["ok", "ok", "ok", "yours"]);
  assert.deepEqual(lineSegments(goal({ status: "merged" })), ["ok", "ok", "ok", "ok"]);
  assert.deepEqual(lineSegments(goal({ stage: "build", status: "failed" })), ["ok", "bad", "todo", "todo"], "a failed goal is drawn where it stopped");
});

test("the line: the card says where the goal stands in a few words", () => {
  assert.deepEqual(lineStatus(goal({ stage: "design", plan: plan() })), { text: "Readiness check running", tone: "run" });
  assert.deepEqual(lineStatus(goal()), { text: "Session running", tone: "run" });
  assert.deepEqual(lineStatus(goal({ status: "queued" })), { text: "Queued", tone: "muted" });
  assert.deepEqual(lineStatus(goal({ status: "waiting", waitingFor: "budget" })), { text: "Its budget is used up", tone: "warn" });
  assert.deepEqual(lineStatus(goal({ status: "pr_open" })), { text: "Draft pull request open", tone: "muted" });
  assert.deepEqual(lineStatus(goal({ status: "merged" })), { text: "Merged", tone: "ok" });
  assert.deepEqual(lineStatus(goal({ openspec: { changeId: "add-export", tasks: { done: 2, total: 5 } } as Goal["openspec"] })), { text: "Building, 2 of 5 tasks done", tone: "run" });
});

test("the line: a goal's page says what each step came to, from what the goal holds", () => {
  const notes = stageNotes(goal({ stage: "review", status: "pr_open", sessions: 2, autoSessions: 1, prUrl: "https://example.invalid/pr/1", plan: plan({ state: "accepted", criteria: ["a", "b", "c"] }), review: review() }));
  assert.equal(notes.check, "Clear · 3 criteria");
  assert.equal(notes.build, "1 session");
  assert.match(notes.review, /passed/i);
  assert.equal(notes.yours, "Draft pull request open");
  assert.equal(stageNotes(goal({ readiness: { level: "thin", notes: ["no acceptance criteria"] } })).check, "Not checked. The work item was thin");
  assert.equal(stageNotes(goal({ noReview: true })).review, "Switched off for this task");
});

test("autonomy in the top bar: the share over the last weeks, and its change on the weeks before in points", () => {
  const week = (merged: number, alone: number) => ({ merged, alone });
  assert.deepEqual(autonomyTrend([week(4, 2), week(4, 2), week(0, 0), week(0, 0), week(5, 4), week(5, 4), week(0, 0), week(0, 0)]), { merged: 10, alone: 8, share: 0.8, change: 30 });
  assert.deepEqual(autonomyTrend([week(2, 1)]), { merged: 2, alone: 1, share: 0.5 }, "nothing to compare with");
  assert.deepEqual(autonomyTrend([week(0, 0)]), { merged: 0, alone: 0 }, "no merges, no share");
});

test("appearance: only light and dark are a pick; anything else follows the system", () => {
  assert.equal(readTheme("light"), "light");
  assert.equal(readTheme("dark"), "dark");
  assert.equal(readTheme("blue"), undefined);
  assert.equal(readTheme(null), undefined);
});

test("the address: a view, or one goal's page on the line", () => {
  assert.deepEqual(readRoute(""), { view: "work" });
  assert.deepEqual(readRoute("#/learning"), { view: "learning" });
  assert.deepEqual(readRoute("#/work/abc123"), { view: "work", goalId: "abc123" });
  assert.deepEqual(readRoute("#/work/<script>"), { view: "work" });
  assert.deepEqual(readRoute("#/metrics/abc123"), { view: "metrics" }, "only the line has goal pages");
  assert.deepEqual(readRoute("#/nowhere"), { view: "work" });
});
