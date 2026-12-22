import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../../../packages/shared/src/config.ts";
import { DEFAULT_PR_FOOTER, prDescription, prFooter, prFooterProblem } from "../../../packages/shared/src/pullRequest.ts";

const goal = { id: "g1", tier: "routine" as const, repoId: "orders-api", branch: "factory/g1-export", workItemId: 48213 };
const yaml = (extra: string) => `azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: r, project: P, repository: r }]\n${extra}`;

test("pull request footer: the default says where it came from, and placeholders are filled in", () => {
  assert.equal(prFooter(DEFAULT_PR_FOOTER, goal, "gpt-5"), "Opened by the Copilot factory (goal g1, tier routine).");
  assert.equal(prFooter("{repo} {branch} by {model}, {workItem}", goal, "gpt-5"), "orders-api factory/g1-export by gpt-5, AB#48213");
});

test("pull request footer: a line that held only a placeholder with nothing to say is left out", () => {
  const template = "Built by the factory.\n{workItem}\n\nReviewed by a person.";
  assert.equal(prFooter(template, goal, "auto"), "Built by the factory.\nAB#48213\n\nReviewed by a person.");
  assert.equal(prFooter(template, { ...goal, workItemId: undefined }, "auto"), "Built by the factory.\n\nReviewed by a person.");
  assert.equal(prFooter("", goal, "auto"), "");
});

test("pull request description: task, summary, footer; a long one is cut before the footer", () => {
  assert.equal(prDescription("Add an export.", "Added it.", "Signed: the factory"), "Add an export.\n\n---\nAdded it.\n\nSigned: the factory");
  assert.equal(prDescription("Add an export.", "Added it.", ""), "Add an export.\n\n---\nAdded it.");
  const long = prDescription("x".repeat(6000), "Added it.", "Signed: the factory");
  assert.equal(long.length <= 4000, true);
  assert.match(long, /x\n\.\.\.\n\nSigned: the factory$/);
  assert.equal(prDescription("x".repeat(6000), "s", "").length, 4000);
});

test("config: pullRequests.footer has a default, may be empty, and names a placeholder it does not know", () => {
  assert.equal(parseConfig(yaml("")).pullRequests.footer, DEFAULT_PR_FOOTER);
  assert.equal(parseConfig(yaml('pullRequests: { footer: "" }')).pullRequests.footer, "");
  assert.equal(parseConfig(yaml("pullRequests:\n  footer: |\n    One {goal}\n    Two {model}\n")).pullRequests.footer, "One {goal}\nTwo {model}");
  assert.throws(() => parseConfig(yaml('pullRequests: { footer: "By {author}" }')), /pullRequests\.footer has the placeholder \{author\}, which is not one of \{goal\}, \{tier\}/);
  assert.throws(() => parseConfig(yaml(`pullRequests: { footer: "${"x".repeat(1001)}" }`)), /pullRequests\.footer must be at most 1000 characters/);
  assert.throws(() => parseConfig(yaml("pullRequests: { footer: 7 }")), /pullRequests\.footer/);
  assert.equal(prFooterProblem("plain text"), undefined);
});
