import assert from "node:assert/strict";
import { test } from "node:test";
import type { Goal, GoalStatus } from "@cf/shared";
import { PERSONAL_SPACE, stepWalkers, type Walker } from "../../../apps/web/src/office.ts";
import { chairOf, standOf, GLASS_MARGIN, glassDistance, headingOf, officeLayout, officeObstacles, officePlan, officeRoute, officeScreen, skinOf, stepTowards, walk, zoneOf } from "../../../apps/web/src/office.ts";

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

test("office layout: everything stands on its own floor, and nothing shares a spot", () => {
  for (const [desks, spots] of [[1, 1], [2, 5], [4, 3], [7, 10], [12, 2]] as const) {
    const layout = officeLayout(desks, spots);
    const { room } = layout;
    const inRoom = (p: { x: number; y: number }, w = 0, d = 0) => p.x >= room.x && p.x + w <= room.x + room.width && p.y >= 0.5 && p.y + d <= room.depth;
    for (const d of layout.desks) assert.ok(inRoom(d, 2, 1) && d.x + 2 <= layout.coffee.x, `desk in the fenced room, clear of the coffee corner, for ${desks} desks`);
    for (const k of layout.coffee.spots) assert.ok(inRoom(k) && k.x >= layout.coffee.x, "idlers stand in the coffee corner");
    assert.ok(layout.coffee.spots.length >= Math.min(desks, 4), "room at the coffee machine for the free desks");
    for (const r of layout.review) assert.ok(r.x - 1 >= layout.reviewX && r.x + 1 <= layout.width && r.y - 1.4 >= 0.5 && r.y + 0.5 <= layout.corridorY, `review desk on its floor for ${spots} spots`);
    for (const b of layout.bench) assert.ok(b.x < room.x && b.y < layout.corridorY);
    for (const c of layout.corridor) assert.ok(c.y > layout.corridorY && c.y < layout.depth);
    assert.ok(layout.doorX >= room.x && layout.doorX + 2 <= layout.coffee.x, "the gap in the glass is in the room's front");
    const all = [...layout.desks.map(chairOf), ...layout.coffee.spots, ...layout.bench, ...layout.review, ...layout.corridor].map((p) => `${p.x},${p.y}`);
    assert.equal(new Set(all).size, all.length);
  }
});

test("office screen: every tile lands inside the picture, and a tile further forward is lower", () => {
  const layout = officeLayout(4, 3);
  const screen = officeScreen(layout);
  for (const [x, y] of [[0, 0], [layout.width, 0], [0, layout.depth], [layout.width, layout.depth]] as const) {
    const [px, py] = screen.at(x, y);
    assert.ok(px >= 0 && px <= screen.width && py >= screen.wall && py <= screen.height);
  }
  assert.ok(screen.at(0, 0, screen.wall)[1] >= 0, "the top of the back wall is in the picture");
  assert.ok(screen.at(3, 4)[1] > screen.at(3, 3)[1]);
  assert.deepEqual(screen.at(2, 1, 10), [screen.at(2, 1)[0], screen.at(2, 1)[1] - 10]);
});

test("office route: nobody walks through the glass, only through its gap", () => {
  for (const [desks, spots] of [[2, 5], [4, 3], [8, 2]] as const) {
    const layout = officeLayout(desks, spots);
    const places = [layout.entry, ...layout.bench.slice(0, 2), ...layout.desks.map(chairOf), ...layout.coffee.spots, ...layout.review, ...layout.corridor];
    for (const from of places) for (const to of places) {
      const route = officeRoute(layout, from, to);
      assert.deepEqual(route.at(-1) ?? from, to);
      let at = from;
      for (const next of route) {
        // Walk the leg in small steps and watch which floor each step is on.
        for (let i = 1; i <= 40; i++) {
          const a = { x: at.x + ((next.x - at.x) * (i - 1)) / 40, y: at.y + ((next.y - at.y) * (i - 1)) / 40 };
          const b = { x: at.x + ((next.x - at.x) * i) / 40, y: at.y + ((next.y - at.y) * i) / 40 };
          const za = zoneOf(layout, a), zb = zoneOf(layout, b);
          if (za === zb) continue;
          const pair = [za, zb].sort().join(">");
          assert.ok(pair !== "lobby>room" && pair !== "review>room" && pair !== "lobby>review", `${za} to ${zb} through a wall`);
          if (pair === "corridor>room") assert.ok(b.x >= layout.doorX && b.x <= layout.doorX + 2, "in or out of the room only through the gap");
        }
        at = next;
      }
    }
  }
});

test("office walk: every walk arrives, never turns back, and keeps to its route", () => {
  const layout = officeLayout(4, 3);
  const places = [layout.entry, ...layout.bench.slice(0, 2), ...layout.desks.map(chairOf), ...layout.review, ...layout.corridor];
  for (const from of places) for (const to of places) {
    const route = officeRoute(layout, from, to);
    const length = route.reduce((sum, p, i) => sum + Math.hypot(p.x - (route[i - 1] ?? from).x, p.y - (route[i - 1] ?? from).y), 0);
    let state = { at: from, way: route }, steps = 0;
    while (state.way.length > 0) {
      const before = state;
      state = walk(state.at, state.way, 0.4);
      assert.ok(state.way.length <= before.way.length);
      assert.ok(++steps <= Math.ceil(length / 0.4) + 1, "a walk takes no longer than its length");
    }
    assert.deepEqual(state.at, to);
  }
  assert.deepEqual(walk({ x: 0, y: 0 }, [{ x: 3, y: 0 }, { x: 3, y: 4 }], 4), { at: { x: 3, y: 1 }, way: [{ x: 3, y: 4 }] });
});

test("office route: nobody walks through a desk, the sofa or the counter, except to their own place", () => {
  for (const [desks, spots] of [[2, 5], [4, 3], [8, 2]] as const) {
    const layout = officeLayout(desks, spots);
    const boxes = officeObstacles(layout);
    const within = (p: { x: number; y: number }, m: number) => boxes.filter((b) => p.x > b.x0 - m && p.x < b.x1 + m && p.y > b.y0 - m && p.y < b.y1 + m);
    const places = [layout.entry, ...layout.bench.slice(0, 2), ...layout.desks.map(chairOf), ...layout.coffee.spots, ...layout.review, ...layout.corridor];
    for (const from of places) for (const to of places) {
      const own = new Set([...within(from, 0.25), ...within(to, 0.25)]);
      let at = from;
      for (const next of officeRoute(layout, from, to)) {
        for (let i = 0; i <= 30; i++) {
          const p = { x: at.x + ((next.x - at.x) * i) / 30, y: at.y + ((next.y - at.y) * i) / 30 };
          assert.ok(within(p, 0).every((box) => own.has(box)), `through furniture at ${p.x.toFixed(1)},${p.y.toFixed(1)}`);
        }
        at = next;
      }
    }
  }
});

test("office route: a walker keeps a body's width from the glass, all the way", () => {
  for (const [desks, spots] of [[2, 5], [4, 3], [8, 2]] as const) {
    const layout = officeLayout(desks, spots);
    const places = [layout.entry, ...layout.bench.slice(0, 2), ...layout.desks.map(chairOf), ...layout.coffee.spots, ...layout.review, ...layout.corridor];
    for (const place of places) assert.ok(glassDistance(layout, place) >= GLASS_MARGIN, "nobody's place is against the glass");
    for (const from of places) for (const to of places) {
      let at = from;
      for (const next of officeRoute(layout, from, to)) {
        for (let i = 0; i <= 30; i++) {
          const p = { x: at.x + ((next.x - at.x) * i) / 30, y: at.y + ((next.y - at.y) * i) / 30 };
          assert.ok(glassDistance(layout, p) >= GLASS_MARGIN - 0.01, `against the glass at ${p.x.toFixed(2)},${p.y.toFixed(2)} from ${from.x},${from.y} to ${to.x},${to.y}`);
        }
        at = next;
      }
    }
  }
});

/** Runs everyone until they have all arrived, and returns how close any two came once they had first been a step apart. */
function crowd(layout: ReturnType<typeof officeLayout>, trips: Array<[from: { x: number; y: number }, to: { x: number; y: number }]>): number {
  let walkers: Walker[] = trips.map(([from, to], i) => ({ id: String(i), at: from, to, way: officeRoute(layout, from, to) }));
  let closest = Infinity;
  const apart = new Set<string>();
  for (let frame = 0; walkers.some((w) => w.way.length > 0); frame++) {
    assert.ok(frame < 400, "everyone arrives");
    walkers = stepWalkers(layout, walkers, 0.4);
    walkers.forEach((a, i) => walkers.slice(i + 1).forEach((b, j) => {
      const key = `${i}:${i + 1 + j}`, d = Math.hypot(a.at.x - b.at.x, a.at.y - b.at.y);
      if (d >= PERSONAL_SPACE) apart.add(key);
      else if (apart.has(key)) closest = Math.min(closest, d);
    }));
  }
  walkers.forEach((w) => assert.deepEqual(w.at, w.to));
  return closest;
}

test("office crowd: people who set out together walk in a line, not on top of each other", () => {
  const layout = officeLayout(4, 3);
  // Three tasks started at once, all from the door: two to desks, one to the sofa.
  assert.ok(crowd(layout, [[layout.entry, chairOf(layout.desks[0]!)], [layout.entry, chairOf(layout.desks[1]!)], [layout.entry, chairOf(layout.desks[2]!)]]) >= PERSONAL_SPACE - 0.01);
});

test("office crowd: people who meet head on pass each other, and both arrive", () => {
  const layout = officeLayout(4, 3);
  // One in through the gap while another comes out of it, and two crossing in the corridor.
  assert.ok(crowd(layout, [[layout.entry, chairOf(layout.desks[0]!)], [chairOf(layout.desks[1]!), layout.review[0]!]]) >= 0.5);
  assert.ok(crowd(layout, [[layout.corridor[0]!, layout.corridor[1]!], [layout.corridor[1]!, layout.corridor[0]!]]) >= PERSONAL_SPACE - 0.01);
});

test("office crowd: someone standing in the way is walked round", () => {
  const layout = officeLayout(4, 3);
  const [left, right] = [layout.corridor[0]!, layout.corridor[1]!];
  const middle = { x: (left.x + right.x) / 2, y: left.y };
  assert.ok(crowd(layout, [[middle, middle], [left, right]]) >= PERSONAL_SPACE - 0.01);
});

test("office route: someone reaches their chair from behind, and never crosses their desk coming or going", () => {
  for (const desks of [2, 4, 8]) {
    const layout = officeLayout(desks, 3);
    layout.desks.forEach((desk) => {
      const onDesk = (p: { x: number; y: number }) => p.x > desk.x && p.x < desk.x + 2 && p.y > desk.y - 0.3 && p.y < desk.y + 1;
      for (const other of [layout.entry, layout.review[0]!, layout.corridor[1]!]) for (const [from, to] of [[other, chairOf(desk)], [chairOf(desk), other]] as const) {
        const route = officeRoute(layout, from, to);
        // Sitting down and getting up is one short step between the chair and the spot behind it.
        assert.ok(route.some((p) => p.x === standOf(desk).x && p.y === standOf(desk).y), "by the spot behind the chair");
        let at = from;
        for (const next of route) {
          for (let i = 0; i <= 30; i++) {
            const p = { x: at.x + ((next.x - at.x) * i) / 30, y: at.y + ((next.y - at.y) * i) / 30 };
            assert.ok(!onDesk(p), `across their own desk at ${p.x.toFixed(1)},${p.y.toFixed(1)}`);
          }
          at = next;
        }
        assert.deepEqual(at, to);
      }
    });
  }
});

test("office heading: a step along a tile axis faces the way it goes on screen", () => {
  const here = { x: 3, y: 3 };
  assert.deepEqual(headingOf(here, { x: 3, y: 4 }), { away: false, right: false });
  assert.deepEqual(headingOf(here, { x: 4, y: 3 }), { away: false, right: true });
  assert.deepEqual(headingOf(here, { x: 3, y: 2 }), { away: true, right: true });
  assert.deepEqual(headingOf(here, { x: 2, y: 3 }), { away: true, right: false });
});

test("office route: on one floor the way is straight, and it never starts where you already are", () => {
  const layout = officeLayout(4, 3);
  assert.deepEqual(officeRoute(layout, layout.entry, layout.bench[0]!), [layout.bench[0]]);
  const lane = { x: layout.doorX + 1, y: layout.corridorY + 1 };
  assert.notDeepEqual(officeRoute(layout, lane, layout.desks[0]!)[0], lane);
});

test("office: a walk arrives exactly, and a goal keeps its colour", () => {
  assert.deepEqual(stepTowards({ x: 0, y: 0 }, { x: 30, y: 40 }, 5), { x: 3, y: 4 });
  assert.deepEqual(stepTowards({ x: 28, y: 38 }, { x: 30, y: 40 }, 5), { x: 30, y: 40 });
  assert.equal(skinOf("goal-1"), skinOf("goal-1"));
  assert.ok(skinOf("goal-2") >= 0 && skinOf("goal-2") < 6);
});
