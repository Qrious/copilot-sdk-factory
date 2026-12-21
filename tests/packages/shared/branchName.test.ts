import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BRANCH_NAME, branchName, branchPatternProblem, workSlug } from "@cf/shared/branchName";

const task = { goalId: "mabc123", title: "Add the Download button!", workItemId: 4824, parentWorkItemId: 4821, workItemType: "Task" };

test("branch name: the placeholders are filled from the goal", () => {
  assert.equal(branchName("feature/<pbi-id>-<work-slug>", task), "feature/4821-add-the-download-button");
  assert.equal(branchName("<type>/<work-item-id>/<work-slug>", task), "task/4824/add-the-download-button");
  assert.equal(branchName("<type>/<pbi-id>-<work-slug>", { goalId: "g", title: "Filter is lost", workItemId: 4830, workItemType: "Bug" }), "bug/4830-filter-is-lost");
  assert.equal(branchName(DEFAULT_BRANCH_NAME, task), "factory/mabc123-4824-add-the-download-button");
});

test("branch name: a placeholder with nothing to say falls away with its dashes", () => {
  const adhoc = { goalId: "mabc123", title: "Tidy the invoice export" };
  assert.equal(branchName("feature/<pbi-id>-<work-slug>", adhoc), "feature/tidy-the-invoice-export");
  assert.equal(branchName("feature/<pbi-id>/<work-slug>", adhoc), "feature/tidy-the-invoice-export");
  assert.equal(branchName(DEFAULT_BRANCH_NAME, adhoc), "factory/mabc123-tidy-the-invoice-export");
  assert.equal(branchName("<type>/<work-slug>", adhoc), "feature/tidy-the-invoice-export");
});

test("branch name: whatever the title holds, git accepts the result", () => {
  for (const title of ["..//~^:?*[\\ @{ x", "Ünïcödé & spaces", "a".repeat(300), "release.lock", "-x-", "   "]) {
    const name = branchName("feature/<pbi-id>-<work-slug>", { goalId: "g1", title, workItemId: 7 });
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9]$/, name);
    assert.ok(!/\.\.|\/\/|\.lock(\/|$)|\/[.-]|[.-]\//.test(name), name);
    assert.ok(name.length <= 120, name);
  }
  assert.equal(branchName("<pbi-id>", { goalId: "g1", title: "x" }), "factory/g1", "a pattern that leaves nothing still gives a branch");
});

test("branch name: the work slug is short and ends at a word", () => {
  assert.equal(workSlug("Export orders as CSV"), "export-orders-as-csv");
  assert.equal(workSlug("Show the delivery windows of every carrier in the customer portal"), "show-the-delivery-windows-of-every");
  assert.equal(workSlug("!!!"), "task");
  assert.ok(workSlug("x".repeat(90)).length <= 40);
});

test("branch name: a pattern is refused with a reason a person can act on", () => {
  assert.equal(branchPatternProblem("feature/<pbi-id>-<work-slug>"), undefined);
  assert.equal(branchPatternProblem(DEFAULT_BRANCH_NAME), undefined);
  assert.match(branchPatternProblem("feature/<ticket>-<work-slug>") ?? "", /<ticket> is not a placeholder/);
  assert.match(branchPatternProblem("feature/<work-slug") ?? "", /is not a placeholder/);
  assert.match(branchPatternProblem("feature/<pbi-id>") ?? "", /two goals do not get the same branch/);
  assert.match(branchPatternProblem("my branch/<work-slug>") ?? "", /" " cannot be in a branch name/);
  assert.match(branchPatternProblem("") ?? "", /Give a pattern/);
  assert.match(branchPatternProblem(7) ?? "", /Give a pattern/);
});
