import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../../../packages/shared/src/config.ts";
import { intakeTarget, writeBackComment } from "../../../packages/shared/src/intake.ts";

const yaml = (tickets: string, repos = "[{ id: orders-api, project: P, repository: a }, { id: portal-web, project: P, repository: b }]") =>
  `azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets${tickets} }\n  repos: ${repos}\n`;
const ticket = (tags: string[], over: { done?: boolean; matched?: boolean } = {}) => ({ tags, done: false, matched: true, ...over });

test("intake: off unless a tag is set, and only for open tickets of your own that carry it", () => {
  assert.equal(intakeTarget(ticket(["factory"]), parseConfig(yaml(""))), undefined);
  const config = parseConfig(yaml(", intake: { tag: factory, repo: portal-web }"));
  assert.equal(intakeTarget(ticket(["urgent"]), config), undefined);
  assert.equal(intakeTarget(ticket(["factory-later"]), config), undefined, "another tag that starts the same is not the tag");
  assert.equal(intakeTarget(ticket(["factory"], { done: true }), config), undefined);
  assert.equal(intakeTarget(ticket(["factory"], { matched: false }), config), undefined, "a colleague's item shown for context is not yours to start");
  assert.deepEqual(intakeTarget(ticket(["Urgent", " Factory "]), config), { repoId: "portal-web" });
});

test("intake: the repository comes from the tag, else from the setting, else it is the only one", () => {
  const config = parseConfig(yaml(", intake: { tag: factory }"));
  assert.deepEqual(intakeTarget(ticket(["factory:Orders-API"]), config), { repoId: "orders-api" });
  assert.match((intakeTarget(ticket(["factory:nope"]), config) as { skip: string }).skip, /names the repository "nope"/);
  assert.match((intakeTarget(ticket(["factory"]), config) as { skip: string }).skip, /does not say which repository/);
  assert.deepEqual(intakeTarget(ticket(["factory"]), parseConfig(yaml(", intake: { tag: factory }", "[{ id: only, project: P, repository: a }]"))), { repoId: "only" });
});

test("intake: a tag can name a repository on GitHub, and one repository in each section is not \"the only one\"", () => {
  const github = "github:\n  repos: [{ id: web, owner: contoso, repository: web }]\n";
  const config = parseConfig(`${yaml(", intake: { tag: factory }", "[{ id: only, project: P, repository: a }]")}${github}`);
  assert.deepEqual(intakeTarget(ticket(["factory:web"]), config), { repoId: "web" });
  assert.match((intakeTarget(ticket(["factory"]), config) as { skip: string }).skip, /does not say which repository/);
  // The setting may name one too.
  assert.deepEqual(intakeTarget(ticket(["factory"]), parseConfig(`${yaml(", intake: { tag: factory, repo: web }")}${github}`)), { repoId: "web" });
});

test("config: intake and write-back are checked, and absent unless given", () => {
  const plain = parseConfig(yaml("")).azureDevOps.tickets;
  assert.equal(plain.intake, undefined);
  assert.equal(plain.writeBack, undefined);
  assert.deepEqual(parseConfig(yaml(", intake: { tag: factory, repo: orders-api }, writeBack: { started: In Progress, merged: Done }")).azureDevOps.tickets.writeBack, { started: "In Progress", merged: "Done", comment: true, questions: false });
  assert.throws(() => parseConfig(yaml(", intake: { tag: 'a;b' }")), /tickets.intake.tag must be a tag name/);
  assert.throws(() => parseConfig(yaml(", intake: { tag: factory, repo: nope }")), /tickets.intake.repo names "nope"/);
  assert.throws(() => parseConfig(yaml(", intake: { tag: factory, tier: routine }")), /tickets.intake.tier is no longer a setting: the factory has one mode/);
  assert.throws(() => parseConfig(yaml(", writeBack: { comment: maybe }")), /tickets.writeBack.comment/);
});

test("write-back: the comment says what happened, with the pull request when there is one", () => {
  assert.equal(writeBackComment("started"), "The factory started working on this.");
  assert.equal(writeBackComment("prOpen", "https://dev.azure.com/pr/1"), "The factory opened a draft pull request for this: https://dev.azure.com/pr/1");
  assert.equal(writeBackComment("merged"), "The pull request for this was merged.");
});
