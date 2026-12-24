import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFirst, criteriaOf, readiness, readinessText } from "../../../packages/shared/src/readiness.ts";

const LONG = `<p>${"As a sales manager I want to download the orders I see as a CSV file so I can work on them. ".repeat(2)}</p>`;

test("readiness: a backlog item that states its acceptance criteria is ready, and they are read one statement each", () => {
  const result = readiness({ type: "Product Backlog Item", descriptionHtml: "<p>Export.</p>", acceptanceCriteriaHtml: "<ol><li>A <i>Download CSV</i> button sits above the list.</li><li>One row per order</li><li> </li></ol>" });
  assert.equal(result.level, "ready");
  assert.deepEqual(result.criteria, ["A Download CSV button sits above the list.", "One row per order"]);
  assert.equal(readinessText(result), "Ready: 2 acceptance criteria");
  assert.deepEqual(criteriaOf("<div>1. The file opens in Excel<br>2) It has a header row<br>ok</div>"), ["The file opens in Excel", "It has a header row"], "numbered lines count too, a single word does not");
  assert.deepEqual(criteriaOf(undefined), []);
});

test("readiness: without acceptance criteria an item is thin when it is described and vague when it is not", () => {
  const thin = readiness({ type: "Product Backlog Item", descriptionHtml: LONG });
  assert.deepEqual([thin.level, thin.notes], ["thin", ["no acceptance criteria"]]);
  const vague = readiness({ type: "Product Backlog Item", descriptionHtml: "<p>Make the export better</p>" });
  assert.deepEqual([vague.level, vague.notes], ["vague", ["a short description", "no acceptance criteria"]]);
  assert.equal(readinessText(readiness({ type: "User Story" })), "Vague: no description, no acceptance criteria");
});

test("readiness: a bug is ready with steps to reproduce, since they say what must stop happening", () => {
  assert.equal(readiness({ type: "Bug", reproStepsHtml: "<ol><li>Open the order list</li><li>Filter on status, then save</li><li>The filter is gone</li></ol>" }).level, "ready");
  assert.deepEqual(readiness({ type: "Bug", descriptionHtml: LONG }).notes, ["no steps to reproduce"]);
  assert.equal(readiness({ type: "Bug", descriptionHtml: "<p>Filter broken</p>" }).level, "vague");
  assert.equal(readiness({ type: "Bug", descriptionHtml: "<p>Filter broken</p>", acceptanceCriteriaHtml: "<ul><li>The filter stays after saving</li></ul>" }).level, "ready");
});

test("readiness: a task with only a title is ready when the item it belongs to says what done is", () => {
  const parent = { type: "Product Backlog Item", acceptanceCriteriaHtml: "<ul><li>One row per order</li></ul>" };
  const task = readiness({ type: "Task" }, parent);
  assert.deepEqual([task.level, task.notes, task.criteria], ["ready", ["1 acceptance criterion on its Product Backlog Item"], ["One row per order"]]);
  assert.equal(readiness({ type: "Task" }, { type: "Product Backlog Item", descriptionHtml: "<p>Export</p>" }).level, "vague");
});

test("readiness: which goals from a work item are checked first follows plan.workItems", () => {
  assert.deepEqual((["ready", "thin", "vague"] as const).map((level) => checkFirst("unready", level)), [false, true, true]);
  assert.deepEqual((["ready", "vague"] as const).map((level) => checkFirst("always", level)), [true, true]);
  assert.deepEqual((["ready", "vague"] as const).map((level) => checkFirst("off", level)), [false, false]);
});
