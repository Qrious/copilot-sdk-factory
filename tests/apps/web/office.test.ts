import assert from "node:assert/strict";
import { test } from "node:test";
import type { Goal, GoalStatus } from "@cf/shared";
import { officeLayout, officePlan, skinOf, stepTowards } from "../../../apps/web/src/office.ts";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const limits = { maxConcurrent: 2, maxOpenPullRequests: 3 };
const g = (id: string, status: GoalStatus, extra: Partial<Goal> = {}): Goal => ({
  id, title: id, description: "", source: "adhoc", repoId: "orders-api", tier: "routine", stage: "build", status, branch: `factory/${id}`,
  createdAt: "2026-03-10T10:00:00Z", updatedAt: "2026-03-10T11:00:00Z", ...extra,
});
const where = (goals: Goal[], before?: Map<string, number>) => officePlan(goals, limits, NOW, before).seats.map((s) => `${s.goal.id}:${s.place}${s.index}`);

test("office: each status has its place", () => {
  const goals = [g("run", "running"), g("wait", "queued"), g("pr", "pr_open"), g("bad", "failed"), g("won", "merged")];
  assert.deepEqual(where(goals), ["run:desk0", "wait:bench0", "pr:review0", "bad:corridor0"]);
  assert.equal(officePlan(goals, limits, NOW).merged, 1);
});

test("office: there are as many desks and review spots as the limits say", () => {
  const plan = officePlan([g("a", "running")], { maxConcurrent: 4, maxOpenPullRequests: 5 }, NOW);
  assert.equal(plan.desks, 4);
  assert.equal(plan.layout.desks.length, 4);
  assert.equal(plan.idle.length, 3, "one at the coffee machine for every free desk");
  assert.equal(plan.reviewSpots, 5);
  assert.equal(plan.layout.review.length, 5);
});

test("office: more sessions or pull requests than the limit still each get a spot", () => {
  const plan = officePlan([g("a", "running"), g("b", "running"), g("c", "running")], { maxConcurrent: 2, maxOpenPullRequests: 1 }, NOW);
  assert.equal(plan.desks, 3);
  assert.equal(plan.seats.length, 3);
  assert.deepEqual(plan.idle, []);
});

test("office: a session keeps its desk when a neighbour finishes", () => {
  const before = new Map([["a", 0], ["b", 1]]);
  assert.deepEqual(where([g("b", "running"), g("c", "running", { createdAt: "2026-03-10T10:30:00Z" })], before), ["b:desk1", "c:desk0"]);
});

test("office: the bench is oldest first, and says how many it has no room for", () => {
  const queued = Array.from({ length: 7 }, (_, i) => g(`q${i}`, "queued", { createdAt: `2026-03-10T10:0${6 - i}:00Z` }));
  const plan = officePlan(queued, limits, NOW);
  const bench = plan.seats.filter((s) => s.place === "bench");
  assert.equal(bench[0]?.goal.id, "q6");
  assert.equal(bench.length, plan.layout.bench.length);
  assert.equal(plan.queuedHidden, 7 - bench.length);
});

test("office: goals removed from the board, and ones closed over a week ago, are not in the room", () => {
  const old = "2026-03-01T10:00:00Z";
  const plan = officePlan([g("gone", "failed", { removedAt: "2026-03-10T11:30:00Z" }), g("old", "stopped", { updatedAt: old }), g("oldwin", "merged", { updatedAt: old })], limits, NOW);
  assert.deepEqual(plan.seats, []);
  assert.equal(plan.merged, 0);
});

test("office: the corridor shows the newest that ended without a merge, and counts the rest", () => {
  const closed = ["failed", "stopped", "no_changes", "abandoned"].map((status, i) => g(`c${i}`, status as GoalStatus, { updatedAt: `2026-03-10T11:0${i}:00Z` }));
  const plan = officePlan(closed, limits, NOW);
  assert.deepEqual(plan.seats.map((s) => s.goal.id), ["c3", "c2"]);
  assert.equal(plan.closedHidden, 2);
});

test("office layout: everything stands inside the room, and nothing shares a spot", () => {
  for (const [desks, spots] of [[1, 1], [2, 5], [4, 3], [7, 10], [12, 2]] as const) {
    const layout = officeLayout(desks, spots);
    const { room } = layout;
    for (const d of layout.desks) assert.ok(d.x - 20 >= room.x && d.x + 20 <= room.x + room.width && d.y - 11 >= room.y && d.y + 44 <= layout.wallY, `desk in the room for ${desks} desks`);
    for (const r of layout.review) assert.ok(r.x >= layout.reviewX && r.y + 16 <= layout.wallY + 12, `review spot on its floor for ${spots} spots`);
    for (const b of layout.bench) assert.ok(b.y + 16 <= layout.wallY);
    for (const k of layout.coffee.spots) assert.ok(k.x - 6 >= layout.coffee.x && k.x + 6 <= room.x + room.width && k.y + 18 <= layout.wallY, "idlers stand in the coffee corner");
    for (const d of layout.desks) assert.ok(d.x + 20 <= layout.coffee.x, "no desk in the coffee corner");
    const all = [...layout.desks, ...layout.coffee.spots, ...layout.bench, ...layout.review, ...layout.corridor].map((p) => `${p.x},${p.y}`);
    assert.equal(new Set(all).size, all.length);
    assert.equal(layout.height, layout.wallY + 52);
  }
});

test("office: a walk arrives exactly, and a goal keeps its colour", () => {
  assert.deepEqual(stepTowards({ x: 0, y: 0 }, { x: 30, y: 40 }, 5), { x: 3, y: 4 });
  assert.deepEqual(stepTowards({ x: 28, y: 38 }, { x: 30, y: 40 }, 5), { x: 30, y: 40 });
  assert.equal(skinOf("goal-1"), skinOf("goal-1"));
  assert.ok(skinOf("goal-2") >= 0 && skinOf("goal-2") < 6);
});
