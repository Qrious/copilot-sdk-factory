import assert from "node:assert/strict";
import { test } from "node:test";
import { planText, readPlan } from "../../../packages/shared/src/plan.ts";

const block = (value: unknown) => `Some words first.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test("plan: the answer is the last JSON block; ready needs steps and unclear needs a question", () => {
  const ready = readPlan(`${block({ ready: false, questions: ["quoted from the task"] })}\n\n${block({ ready: true, summary: " Small. ", steps: ["One", " ", "Two"], files: ["a.ts"] })}`);
  assert.deepEqual(ready.plan, { ready: true, summary: "Small.", steps: ["One", "Two"], files: ["a.ts"], questions: [], criteria: [] });
  assert.deepEqual(readPlan(block({ ready: false, questions: ["Which format?"] })).plan?.questions, ["Which format?"]);
  assert.match(readPlan(block({ ready: true, steps: [] })).problem!, /ready but gave no steps/);
  assert.match(readPlan(block({ ready: false, steps: ["One"] })).problem!, /unclear but asked nothing/);
  assert.match(readPlan(block({ steps: ["One"] })).problem!, /does not say "ready"/);
  assert.match(readPlan(block({ ready: true, steps: "One" })).problem!, /must be lists of text/);
  assert.match(readPlan("It looks fine to me.").problem!, /no JSON block/);
  assert.match(readPlan(undefined).problem!, /gave no answer/);
  assert.equal(readPlan('{"ready":true,"steps":["One"]}').plan?.steps.length, 1, "a bare JSON answer is read too");
});

test("plan: the acceptance criteria come with the plan when the planner gives them, and a plan without them is still a plan", () => {
  const plan = readPlan(block({ ready: true, steps: ["One"], files: [], criteria: ["One row per order", " ", "An empty list gives only the header"] })).plan!;
  assert.deepEqual(plan.criteria, ["One row per order", "An empty list gives only the header"]);
  assert.deepEqual(readPlan(block({ ready: true, steps: ["One"], criteria: "one row per order" })).plan?.criteria, [], "criteria that are not a list are left out, and the plan stands");
  assert.equal(readPlan(block({ ready: true, steps: ["One"], criteria: Array.from({ length: 30 }, (_, i) => `criterion ${i}`) })).plan?.criteria.length, 12);
  assert.equal(planText({ summary: "", steps: ["One"], files: [], questions: [], criteria: ["One row per order"] }), "1. One\n\nAcceptance criteria:\n- One row per order");
});

test("plan: what a planner sends is cut to size", () => {
  const plan = readPlan(block({ ready: true, summary: "s".repeat(5000), steps: Array.from({ length: 50 }, (_, i) => `step ${i} ${"x".repeat(900)}`), files: [] })).plan!;
  assert.equal(plan.summary.length, 1500);
  assert.equal(plan.steps.length, 20);
  assert.ok(plan.steps.every((step) => step.length <= 500));
});

test("plan: as text, for the board and for the session that builds it", () => {
  assert.equal(planText({ summary: "Small.", steps: ["One", "Two"], files: ["a.ts"], questions: [] }), "Small.\n\n1. One\n2. Two\n\nFiles: a.ts");
  assert.equal(planText({ summary: "", steps: [], files: [], questions: ["Which format?"] }), "Open questions:\n- Which format?");
});

test("plan: a criterion that cannot be met as written is asked about, also when the planner calls the task ready", () => {
  const plan = readPlan(block({ ready: true, steps: ["One"], criteria: ["Never longer than before"], cannot_meet: ["Never longer: one call waits for the timer. Is a second fine?"], questions: [] })).plan!;
  assert.equal(plan.ready, false);
  assert.deepEqual(plan.questions, ["Never longer: one call waits for the timer. Is a second fine?"]);
  assert.deepEqual(plan.steps, ["One"], "what is certain is kept");
  assert.equal(readPlan(block({ ready: true, steps: ["One"], cannot_meet: [] })).plan?.ready, true);
  assert.equal(readPlan(block({ ready: true, steps: ["One"], cannot_meet: ["Which?"] }), { proposal: true }).plan?.ready, false, "no proposal is asked for before the question is answered");
});
