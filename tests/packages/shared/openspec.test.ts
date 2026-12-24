import assert from "node:assert/strict";
import { test } from "node:test";
import { openspecFor, parseConfig } from "../../../packages/shared/src/config.ts";
import { changeFiles, changeId, continueMessage, readProposal, taskProgress } from "../../../packages/shared/src/openspec.ts";
import { readPlan } from "../../../packages/shared/src/plan.ts";

const yaml = (extra: string, repo = "") => `azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: P, repository: a${repo} }]\n${extra}`;
const requirement = { change: "added", name: "CSV download", text: "The system SHALL offer the filtered order list as a CSV file.", scenarios: [{ name: "With a filter", when: "a user downloads the list with a filter on", then: "the file holds one row per order shown" }] };
const proposal = { why: "Sales managers cannot get the orders they see into a spreadsheet.", changes: ["Add a CSV download of the order list"], specs: [{ capability: "Order Export", requirements: [requirement] }] };

test("openspec: off unless switched on, per repository or for all; a list of tiers is refused with what to do", () => {
  const off = parseConfig(yaml(""));
  assert.deepEqual(off.openspec, { enabled: false, approve: false, tasksPerSession: 0, maxSessions: 5 });
  assert.equal(openspecFor(off, off.azureDevOps.repos[0]), false);
  const on = parseConfig(yaml("openspec: { enabled: true, approve: true, tasksPerSession: 3 }\n"));
  assert.equal(openspecFor(on, on.azureDevOps.repos[0]), true);
  assert.equal(on.openspec.approve, true);
  const perRepo = parseConfig(yaml("", ", openspec: true"));
  assert.equal(openspecFor(perRepo, perRepo.azureDevOps.repos[0]), true);
  const notHere = parseConfig(yaml("openspec: { enabled: true }\n", ", openspec: false"));
  assert.equal(openspecFor(notHere, notHere.azureDevOps.repos[0]), false, "a repository's own say wins");
  assert.throws(() => parseConfig(yaml("openspec: { tiers: [routine] }\n")), /openspec.tiers is no longer a setting/);
  assert.throws(() => parseConfig(yaml("openspec: { approve: [critical] }\n")), /openspec.approve is true or false now, not a list of tiers/);
  assert.throws(() => parseConfig(yaml("openspec: { approve: maybe }\n")), /openspec.approve/);
  assert.throws(() => parseConfig(yaml("openspec: { tasksPerSession: -1 }\n")), /openspec.tasksPerSession must be a whole number/);
  assert.throws(() => parseConfig(yaml("openspec: { maxSessions: 99 }\n")), /openspec.maxSessions must be a whole number/);
  assert.throws(() => parseConfig(yaml("", ", openspec: maybe")), /repos\[0\].openspec/);
});

test("openspec: a proposal needs a reason, what changes, and requirements OpenSpec will take, or the statement that behaviour does not change", () => {
  const read = readProposal(proposal);
  assert.equal(read.proposal?.specs[0]?.capability, "order-export", "a capability is a folder name");
  assert.equal(read.proposal?.noSpecChange, false);
  assert.match(readProposal(undefined).problem!, /gave no "proposal"/);
  assert.match(readProposal({ ...proposal, why: "Because." }).problem!, /"why" says too little/);
  assert.match(readProposal({ ...proposal, changes: [] }).problem!, /lists no "changes"/);
  assert.match(readProposal({ ...proposal, specs: [] }).problem!, /no spec deltas and does not say "noSpecChange"/);
  assert.match(readProposal({ ...proposal, specs: [{ capability: "x", requirements: [{ ...requirement, text: "It offers a download." }] }] }).problem!, /does not say SHALL or MUST/);
  assert.match(readProposal({ ...proposal, specs: [{ capability: "x", requirements: [{ ...requirement, scenarios: [{ name: "n", when: "", then: "t" }] }] }] }).problem!, /has no scenario/);
  assert.deepEqual(readProposal({ ...proposal, specs: [], noSpecChange: true }).proposal?.specs, []);
  // A removal gives a reason, not a requirement.
  assert.ok(readProposal({ ...proposal, specs: [{ capability: "x", requirements: [{ change: "removed", name: "Old export", text: "Nobody uses it." }] }] }).proposal);
});

test("openspec: a plan for a goal that is built from a change is ready only with a proposal", () => {
  const answer = (extra: Record<string, unknown>) => `\`\`\`json\n${JSON.stringify({ ready: true, summary: "Small.", steps: ["Add the writer", "Add the endpoint"], files: [], questions: [], ...extra })}\n\`\`\``;
  assert.equal(readPlan(answer({})).plan?.proposal, undefined, "not asked for, not read");
  assert.match(readPlan(answer({}), { proposal: true }).problem!, /gave no "proposal"/);
  assert.equal(readPlan(answer({ proposal }), { proposal: true }).plan?.proposal?.specs.length, 1);
  const asking = `\`\`\`json\n${JSON.stringify({ ready: false, summary: "", steps: [], files: [], questions: ["CSV or Excel?"] })}\n\`\`\``;
  assert.deepEqual(readPlan(asking, { proposal: true }).plan?.questions, ["CSV or Excel?"], "a question needs no proposal yet");
});

test("openspec: the change's files are the ones the CLI reads, with a box per task", () => {
  assert.equal(changeId({ id: "mabc123", title: "Export orders as CSV!", workItemId: 48213 }), "48213-export-orders-as-csv");
  assert.equal(changeId({ id: "mabc123", title: "Tidy up" }), "mabc123-tidy-up");
  const files = changeFiles("48213-export", { id: "g1", workItemId: 48213 }, readProposal(proposal).proposal!, ["Add the CSV writer", "Add the\nendpoint"]);
  assert.deepEqual(Object.keys(files).sort(), ["openspec/changes/48213-export/.openspec.yaml", "openspec/changes/48213-export/proposal.md", "openspec/changes/48213-export/specs/order-export/spec.md", "openspec/changes/48213-export/tasks.md"]);
  assert.match(files["openspec/changes/48213-export/proposal.md"]!, /^## Why\n\nSales managers[\s\S]*## What Changes\n\n- Add a CSV download/);
  assert.equal(files["openspec/changes/48213-export/tasks.md"], "## 1. Tasks\n\n- [ ] 1.1 Add the CSV writer\n- [ ] 1.2 Add the endpoint\n");
  assert.equal(files["openspec/changes/48213-export/specs/order-export/spec.md"], "## ADDED Requirements\n\n### Requirement: CSV download\nThe system SHALL offer the filtered order list as a CSV file.\n\n#### Scenario: With a filter\n- **WHEN** a user downloads the list with a filter on\n- **THEN** the file holds one row per order shown\n");
  assert.equal(files["openspec/changes/48213-export/.openspec.yaml"], "schema: spec-driven\nx-tracker: AB#48213\nx-goal: g1\n");
  const refactor = changeFiles("g1-tidy", { id: "g1" }, readProposal({ ...proposal, specs: [], noSpecChange: true }).proposal!, ["Move the writer"]);
  assert.match(refactor["openspec/changes/g1-tidy/.openspec.yaml"]!, /^schema: spec-driven\nskip_specs: true\n/);
  assert.equal(Object.keys(refactor).length, 3);
  assert.throws(() => changeFiles("../x", { id: "g1" }, readProposal(proposal).proposal!, ["a"]), /not a change name/);
});

test("openspec: the ticks in tasks.md say how far the change is, and what the next session is told", () => {
  const progress = taskProgress("## 1. Tasks\n\n- [x] 1.1 Add the writer\n- [ ] 1.2 Add the endpoint\n  - [X] nested, done\n* [ ] 1.3 Document it\nNot a task: [ ]\n");
  assert.deepEqual(progress, { done: 2, total: 4, open: ["1.2 Add the endpoint", "1.3 Document it"] });
  assert.deepEqual(taskProgress(""), { done: 0, total: 0, open: [] });
  const message = continueMessage(progress.open, progress.total);
  assert.match(message, /^This is the factory, not a person: 2 of the 4 tasks/);
  assert.match(message, /- 1\.2 Add the endpoint\n- 1\.3 Document it$/);
});

test("config: dotnet format takes its .editorconfig from the repository, or from one alongside it", () => {
  const repo = (extra: string) => parseConfig(yaml("", `, alongside: [{ project: P, repository: style, path: Style }]${extra}`)).azureDevOps.repos[0]!;
  assert.equal(repo("").dotnetFormat, undefined);
  assert.deepEqual(repo(", dotnetFormat: true").dotnetFormat, { whitespaceOnly: false });
  assert.deepEqual(repo(", dotnetFormat: { project: src/Orders.sln, editorconfig: { repo: Style, path: dotnet/.editorconfig } }").dotnetFormat, { editorconfig: { repo: "Style", path: "dotnet/.editorconfig" }, project: "src/Orders.sln", whitespaceOnly: false });
  assert.deepEqual(repo(", dotnetFormat: { whitespaceOnly: true, editorconfig: { path: build/shared.editorconfig } }").dotnetFormat, { editorconfig: { path: "build/shared.editorconfig" }, whitespaceOnly: true });
  assert.deepEqual(repo(", dotnetFormat: { editorconfig: { repo: Style } }").dotnetFormat?.editorconfig, { repo: "Style", path: ".editorconfig" }, "the root of the repository alongside by default");
  assert.throws(() => repo(", dotnetFormat: { editorconfig: { repo: Nope } }"), /editorconfig.repo must be the path of a repository alongside this one \(Style\)/);
  assert.throws(() => repo(", dotnetFormat: { editorconfig: { path: ../x } }"), /editorconfig.path must be a path inside the repository/);
  assert.throws(() => repo(", dotnetFormat: { editorconfig: { path: .editorconfig } }"), /is used anyway: leave it out/);
  assert.throws(() => repo(", dotnetFormat: { project: /etc/x.sln }"), /dotnetFormat.project must be a path inside/);
  assert.throws(() => repo(", dotnetFormat: { project: a.sln, whitespaceOnly: true }"), /both project and whitespaceOnly/);
});
