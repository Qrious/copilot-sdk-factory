import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseNewTests, newTestsOpen, readNewTests, waivedTests } from "../../../packages/shared/src/newTests.ts";
import { planText, readPlan } from "../../../packages/shared/src/plan.ts";

const set = { what: "The agent against a stand-in for the server", size: "10 tests, 400 lines", without: "that hosting still works" };
const answer = (over: object) => JSON.stringify({ ready: true, steps: ["Move the version"], files: [], new_tests: set, kind: { scope: "single", dependency: "breaking", contract: false, data: false, reason: "" }, ...over });

test("new tests: a planner describes the set and never chooses; one that names nothing is none", () => {
  assert.deepEqual(readNewTests({ ...set, wanted: false }), set, "a choice in the answer is dropped");
  assert.equal(readNewTests({ size: "large" }), undefined);
  assert.equal(readNewTests("many"), undefined);
  assert.equal(readNewTests(null), undefined);
});

test("new tests: only a bump asks about them, and the plan is still ready", () => {
  const plan = readPlan(answer({})).plan!;
  assert.deepEqual([plan.ready, plan.newTests, plan.questions], [true, set, []]);
  assert.equal(readPlan(answer({ kind: { scope: "single", dependency: "none", contract: false, data: false, reason: "" } })).plan?.newTests, undefined);
  assert.match(planText(plan), /A large new set of tests, for you to choose \(10 tests, 400 lines\): The agent against a stand-in for the server\n\nNot shown without them: that hosting still works/);
});

test("new tests: chosen, they are the plan's first step; turned down, the sessions after it are told which", () => {
  const plan = { newTests: set, steps: ["Move the version"] };
  assert.deepEqual([newTestsOpen(plan), waivedTests(plan)], [set, undefined]);
  const written = chooseNewTests(plan, true);
  assert.equal(written.steps.length, 2);
  assert.match(written.steps[0]!, /see them pass on the old version: The agent against a stand-in/);
  assert.deepEqual([newTestsOpen(written), waivedTests(written)], [undefined, undefined]);
  const without = chooseNewTests(plan, false);
  assert.deepEqual([without.steps, newTestsOpen(without), waivedTests(without)], [["Move the version"], undefined, set.what]);
  assert.equal(newTestsOpen(undefined), undefined);
});
