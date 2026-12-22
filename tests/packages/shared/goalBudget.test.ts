import assert from "node:assert/strict";
import { test } from "node:test";
import { overBudget } from "../../../packages/shared/src/goalBudget.ts";

test("goal budget: sessions, tokens and premium requests each hold a goal at their limit; a limit left out is not checked", () => {
  assert.equal(overBudget({ sessions: 50, usage: { tokens: 9e9, cost: 900 } }, {}), undefined);
  assert.equal(overBudget({ sessions: 2 }, { sessions: 3 }), undefined);
  assert.match(overBudget({ sessions: 3 }, { sessions: 3 })!, /it has had 3 sessions \(goalBudget.sessions is 3\)/);
  assert.match(overBudget({ sessions: 1, usage: { tokens: 3_200_000 } }, { tokens: 3_000_000 })!, /used 3\.2M tokens \(goalBudget.tokens is 3\.0M\)/);
  assert.match(overBudget({ usage: { tokens: 10, cost: 30 } }, { cost: 30 })!, /used 30 premium requests/);
  assert.equal(overBudget({ usage: { tokens: 10 } }, { cost: 30 }), undefined, "a model that reports no cost cannot reach a cost limit");
});

test("goal budget: each time a person allows more, the goal gets one more budget", () => {
  assert.equal(overBudget({ sessions: 3, budget: { extra: 1 } }, { sessions: 3 }), undefined);
  assert.match(overBudget({ sessions: 6, budget: { extra: 1 } }, { sessions: 3 })!, /allowed 2 times/);
});
