import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { prompt, testsFirstSection } from "../../../apps/runner/src/session.ts";

const base: Assignment = {
  goalId: "g", title: "Add export", description: "Add a CSV export.", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g-add-export", gitPath: "/git/orders-api", path: "repo", alongside: [], commands: { test: "dotnet test" }, model: "auto", timeoutMinutes: 5,
  commitName: "F", commitEmail: "f@f.invalid",
};

test("prompt: plain, with a base branch, and for a follow-up", () => {
  const plain = prompt(base);
  assert.match(plain, /git push -u origin factory\/g-add-export/);
  assert.doesNotMatch(plain, /Earlier on this task/);

  const onLinux = prompt({ ...base, baseBranch: "linux" });
  assert.match(onLinux, /starts from "linux"/);
  assert.match(onLinux, /do not push/);
  assert.doesNotMatch(onLinux, /git push -u/);

  const follow = prompt({ ...base, followUp: { message: "Include archived orders", history: [{ role: "agent", text: "Added it.\nQuestion?" }], branchExists: true } });
  assert.match(follow, /# Earlier on this task/);
  assert.match(follow, /A session ended with:\n\n> Added it\.\n> Question\?/);
  assert.match(follow, /# The person's reply, which this session answers\n\n> Include archived orders/);
});

test("prompt: with tests first, the session that builds writes a failing test per acceptance criterion and commits it before the change", () => {
  assert.doesNotMatch(prompt(base), /# Tests first/);
  const own = prompt({ ...base, testsFirst: true });
  assert.match(own, /# Tests first/);
  assert.match(own, /Commit them as they are, failing, in a commit of their own/);
  assert.match(own, /Take the acceptance criteria from the task above/);
  const planned = prompt({ ...base, testsFirst: true, planned: { text: "1. One", history: [], criteria: ["One row per order", "An empty list gives only the header"] } });
  assert.match(planned, /as the plan settled them:\n\n1\. One row per order\n2\. An empty list gives only the header/);
  assert.doesNotMatch(planned, /Take the acceptance criteria from the task above/);
  const follow = testsFirstSection({ testsFirst: true, followUp: { message: "Also archived orders", history: [], branchExists: true } }).join("\n");
  assert.match(follow, /Where the reply asks for behaviour that is not there yet, write its test first/);
  assert.doesNotMatch(follow, /In this repository the tests are written before the change/);
  assert.deepEqual(testsFirstSection({ testsFirst: true, interactive: { idleMinutes: 20, maxMinutes: 240 } }), [], "a conversation is led by the person");
  assert.deepEqual(testsFirstSection({ testsFirst: true, fix: { round: 1, findings: [] } as never }), [], "a session that answers a review works on what is there");
});

test("prompt: a new set of tests a person turned down is not written, and tests first does not ask for it either", () => {
  const text = prompt({ ...base, testsFirst: true, waivedTests: "The client against a stand-in server" });
  assert.match(text, /# Tests a person decided against[\s\S]*> The client against a stand-in server/);
  assert.match(text, /Do not write it, nor a smaller version of it/);
  assert.doesNotMatch(text, /# Tests first/);
  assert.doesNotMatch(prompt(base), /# Tests a person decided against/);
  assert.match(prompt(base), /large new set of tests .* neither the plan nor the person asks for it, do not write it/);
});

test("prompt: a session runs its new tests more than once and in another order, and fixes one that fails now and then", () => {
  for (const text of [prompt(base), prompt({ ...base, fix: { round: 1, findings: [] } as never })]) {
    assert.match(text, /run such tests about ten times, and also in another order/);
    assert.match(text, /from a second clone in another folder/);
    assert.match(text, /make it wait for the very thing it checks/);
  }
});

test("prompt: every session that builds is told to test behaviour and not the version of a package", () => {
  assert.match(prompt(base), /Do not write a test that checks how the change is written, such as the version of a package/);
  assert.match(prompt(base), /pin what the code gives today on the old version first, then move the version/);
});

test("prompt: the repositories alongside and how to run the product", () => {
  const text = prompt({
    ...base, path: "Product",
    alongside: [{ name: "Platform/product-aspire", gitPath: "/git/orders-api/alongside/0", branch: "main", path: "Product.Aspire" }],
    run: { command: "dotnet run --project Product.Aspire/AppHost", cwd: ".", ready: "Distributed application started", readyTimeout: 300, docker: true },
  });
  assert.match(text, /folder "Product"/);
  assert.match(text, /- "Product.Aspire": Platform\/product-aspire \(main\)/);
  assert.match(text, /factory-app start/);
  assert.match(text, /Docker engine/);
  assert.doesNotMatch(prompt(base), /Running the product/);
});

test("a session with a Docker engine and no product to start is told its tests can start containers", () => {
  const text = prompt({ ...base, docker: true });
  assert.match(text, /# Docker\n\nThis session has a Docker engine of its own\. Tests that start containers themselves \(Testcontainers and the like\) work as they are/);
  assert.doesNotMatch(text, /Running the product/);
  assert.doesNotMatch(prompt(base), /# Docker/);
});

test("prompt: with review on the author reads the rule; answering a review it gets the findings and how to answer", () => {
  assert.doesNotMatch(prompt(base), /How your change is reviewed/);
  const reviewed = prompt({ ...base, reviewRule: "# The review rule\n\nOnly what the task needs." });
  assert.match(reviewed, /# How your change is reviewed[\s\S]*It has not seen this conversation[\s\S]*# The review rule\n\nOnly what the task needs\./);

  const fix = prompt({ ...base, fix: { round: 2, findings: [
    { id: "r1-1", class: "test_gap", text: "the filter is not tested", round: 1, answers: [{ round: 1, kind: "disagree", reason: "covered elsewhere" }] },
    { id: "r2-1", class: "concern", text: "the file is read twice", round: 2, answers: [] },
  ] } });
  assert.match(fix, /# The review of your change \(round 2\)/);
  assert.match(fix, /- r1-1 \(test gap\): the filter is not tested\n  You disagreed before \("covered elsewhere"\)[^\n]*a finding disputed twice goes to a person/);
  assert.match(fix, /- r2-1 \(concern\): the file is read twice/);
  assert.match(fix, /Do not answer a finding by weakening a test/);
  assert.match(fix, /\{"answers":\[\{"id":"r1-1","kind":"fixed","reason":""\},\{"id":"r2-1","kind":"disagree"/);
});

test("prompt: an accepted plan is given as the planner's words, with what was asked and answered on the way", () => {
  const text = prompt({ ...base, planned: { text: "Small.\n\n1. Add the option", history: [{ role: "agent", text: "Open questions:\n- CSV or Excel?" }, { role: "person", text: "CSV." }] } });
  assert.match(text, /# The plan/);
  assert.match(text, /> 1\. Add the option/);
  assert.match(text, /The planner said:\n\n> Open questions:/);
  assert.match(text, /The person wrote:\n\n> CSV\./);
  assert.match(text, /say in your summary where you left the plan/);
  assert.doesNotMatch(prompt(base), /# The plan/);
});

test("prompt: the agent is told how to ask the person only when questions are on", () => {
  assert.match(prompt({ ...base, questions: { max: 2, waitMinutes: 10 } }), /# Asking the person[\s\S]*```question/);
  assert.doesNotMatch(prompt(base), /Asking the person/);
});

test("a session's file tools may use its work folder, temp space, home and the review packet, besides the repository", async () => {
  const { sessionDirectories } = await import("../../../apps/runner/src/session.ts");
  assert.deepEqual(sessionDirectories("/work/repo", undefined, "/home/node"), ["/work", "/tmp", "/home/node"]);
  assert.deepEqual(sessionDirectories("/work/repo", "/work/review", "/home/node"), ["/work", "/tmp", "/home/node", "/work/review"]);
  assert.deepEqual(sessionDirectories("/work/repo", undefined, ""), ["/work", "/tmp"]);
});

test("the account's budget is read by asking, reported once per change, and never fails a session", async () => {
  const { readBudget } = await import("../../../apps/runner/src/session.ts");
  const sent: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const broker = { event: (type: string, _text: string, data?: Record<string, unknown>) => void sent.push({ type, ...(data ? { data } : {}) }) } as unknown as Parameters<typeof readBudget>[1];
  const logged: string[] = [];
  const snapshot = (left: number) => ({ quotaSnapshots: { premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 300, usedRequests: 300 - left * 3, remainingPercentage: left, login: "someone" } } });
  await readBudget(async () => snapshot(50), broker, (text) => logged.push(text));
  await readBudget(async () => snapshot(50), broker, (text) => logged.push(text));
  await readBudget(async () => snapshot(49), broker, (text) => logged.push(text));
  assert.deepEqual(sent, [
    { type: "session.quota", data: { unit: "requests", remainingPercent: 50, available: 150, entitled: 300 } },
    { type: "session.quota", data: { unit: "requests", remainingPercent: 49, available: 147, entitled: 300 } },
  ]);
  // A read that fails, or holds nothing, is said once in the pod's log and nowhere else.
  await readBudget(async () => { throw new Error("not available for this account"); }, broker, (text) => logged.push(text));
  await readBudget(async () => ({ quotaSnapshots: {} }), broker, (text) => logged.push(text));
  assert.equal(sent.length, 2);
  assert.deepEqual(logged, ["The account's quota could not be read: not available for this account"]);
});

test("a build session is told about factory-ci; a review or plan session is not", () => {
  assert.match(prompt(base), /# The pull request's builds\n\n`factory-ci` shows the builds/);
  assert.ok(!prompt({ ...base, plan: { round: 1, history: [] } }).includes("factory-ci"));
});

test("a session is told about factory-sonar only when its repository has a SonarQube project", () => {
  assert.ok(!prompt(base).includes("factory-sonar"));
  assert.match(prompt({ ...base, sonarqube: true }), /# SonarQube\n\nThis repository is analysed by SonarQube\. `factory-sonar` shows/);
});

test("a session is told it works with a person only when it is an interactive one", () => {
  assert.ok(!prompt(base).includes("working with a person"));
  assert.match(prompt({ ...base, interactive: { idleMinutes: 20, maxMinutes: 240 } }), /# You are working with a person, live\n\nThis is a conversation\./);
});

test("prompt: a finding that is still open comes with why, in the reviewer's words of the last round", () => {
  const fix = prompt({ ...base, fix: { round: 2, findings: [{ id: "r1-1", class: "concern", text: "stays longer", round: 1, answers: [{ round: 1, kind: "fixed", reason: "" }], stillOpen: { round: 2, reason: "one second still waits for the timer" } }] } });
  assert.match(fix, /- r1-1 \(concern\): stays longer\n {2}Still open after round 2, because: one second still waits for the timer/);
});

test("prompt: a session held to acceptance criteria is told to say which one it could not fully meet", () => {
  assert.doesNotMatch(prompt(base), /When a criterion cannot be fully met/);
  const told = prompt({ ...base, criteria: ["Every order is in the export"] });
  assert.match(told, /# When a criterion cannot be fully met[\s\S]*1\. Every order is in the export[\s\S]*at the end of your summary/);
  assert.match(prompt({ ...base, criteria: ["Every order is in the export"], fix: { round: 1, findings: [] } }), /in the same JSON block as your answers/);
});
