import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceCriteria, criteriaProblems, criteriaResults, criteriaSummary, criterionFindings, type CriterionAnswer } from "../../../packages/shared/src/criteria.ts";

const answer = (number: number, status: CriterionAnswer["status"], evidence = "tests/a.test.ts"): CriterionAnswer => ({ number, status, evidence });

test("criteria: a plan's own take the place of the work item's", () => {
  assert.deepEqual(acceptanceCriteria({ criteria: ["From the item"] }), ["From the item"]);
  assert.deepEqual(acceptanceCriteria({ criteria: ["From the item"], plan: { criteria: ["From the plan"] } }), ["From the plan"]);
  assert.deepEqual(acceptanceCriteria({ criteria: ["From the item"], plan: { criteria: [] } }), ["From the item"]);
  assert.deepEqual(acceptanceCriteria({}), []);
});

test("criteria: every one needs exactly one known status, and nothing is asked when there are none", () => {
  assert.deepEqual(criteriaProblems(undefined, 0), []);
  assert.deepEqual(criteriaProblems([answer(1, "met"), answer(2, "unsure")], 2), []);
  assert.match(criteriaProblems(undefined, 1)[0]!, /must be a list/);
  assert.match(criteriaProblems([{ number: 1, status: "fine", evidence: "" }], 1)[0]!, /met, unsure or not_met/);
  assert.match(criteriaProblems([answer(1, "met"), answer(1, "not_met")], 2)[0]!, /criterion 1, 2/);
});

test("criteria: when reviewers differ the worse status counts, with that reviewer's reason", () => {
  const results = criteriaResults(["A file", "A header", "A queue"], [[answer(1, "met"), answer(2, "unsure", "no Excel here"), answer(3, "met")], [answer(1, "not_met", "No\nfile."), answer(2, "met"), answer(3, "met")]]);
  assert.deepEqual(results.map((r) => [r.status, r.note]), [["not_met", "No file."], ["unsure", "no Excel here"], ["met", "tests/a.test.ts"]]);
  assert.equal(criteriaSummary(results), "1 of 3 met, 1 to check yourself, 1 not met");
  assert.deepEqual(criteriaResults(["A file"], [undefined]), []);
});

test("criteria: one that is not met is a finding, once, and one to check is not", () => {
  const results = criteriaResults(["A file", "A header"], [[answer(1, "not_met", "No file."), answer(2, "unsure")]]);
  const found = criterionFindings(results, []);
  assert.deepEqual(found, [{ class: "criterion", text: 'Not met: "A file". No file.' }]);
  assert.deepEqual(criterionFindings([{ ...results[0]!, note: "Still no file." }], found), [], "the open finding already says it");
});
