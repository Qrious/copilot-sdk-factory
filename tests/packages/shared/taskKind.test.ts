import assert from "node:assert/strict";
import { test } from "node:test";
import { planText, readPlan } from "../../../packages/shared/src/plan.ts";
import { kindSecond, kindText, readKind } from "../../../packages/shared/src/taskKind.ts";

const kind = { scope: "multiple", dependency: "breaking", contract: true, data: true, reason: " Example.Json goes from 12 to 13. " };

test("task kind: a whole answer is read, and half of one or an unknown word is no kind", () => {
  assert.deepEqual(readKind(kind, "planner"), { ...kind, reason: "Example.Json goes from 12 to 13.", by: "planner" });
  assert.equal(readKind({ ...kind, scope: "huge" }, "planner"), undefined);
  assert.equal(readKind({ ...kind, contract: "no" }, "planner"), undefined);
  assert.equal(readKind({ scope: "single" }, "planner"), undefined);
  assert.equal(readKind("single", "planner"), undefined);
});

test("task kind: it is in the plan's text, and a plan whose kind cannot be read is still a plan", () => {
  const plan = readPlan(JSON.stringify({ ready: true, steps: ["One"], kind })).plan!;
  assert.match(planText(plan), /Kind of task: Multiple components, Dependency bump with breaking changes, Contract change, Database change\. Example\.Json/);
  assert.equal(readPlan(JSON.stringify({ ready: true, steps: ["One"], kind: "big" })).plan?.kind, undefined);
  assert.equal(kindText(readKind({ ...kind, scope: "single", dependency: "none", contract: false, data: false }, "person")!), "Single component");
});

test("kind: an architecture change and a breaking bump get a second reviewer; other kinds leave that to size and effect", () => {
  const kind = { scope: "single", dependency: "none", contract: false, data: false, reason: "", by: "planner" } as const;
  assert.equal(kindSecond({ ...kind, scope: "architecture" }), "it changes the architecture");
  assert.equal(kindSecond({ ...kind, dependency: "breaking" }), "it moves a dependency with breaking changes");
  for (const other of [undefined, kind, { ...kind, dependency: "bump" as const }, { ...kind, scope: "multiple" as const, contract: true }]) assert.equal(kindSecond(other), undefined);
});
