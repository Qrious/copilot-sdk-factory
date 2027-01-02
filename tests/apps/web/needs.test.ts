import assert from "node:assert/strict";
import { test } from "node:test";
import type { Goal, Plan, Review } from "@cf/shared";
import { dismissKey, isSetAside, needsYou, setAside, waitingLine, withReviewers } from "../../../apps/web/src/needs.ts";

const NOW = Date.parse("2026-01-06T10:00:00.000Z");
const goal = (over: Partial<Goal> = {}): Goal => ({
  id: "g1", title: "Add export", description: "d", source: "adhoc", repoId: "orders-api", stage: "build", status: "running", branch: "b",
  createdAt: "2026-01-05T10:00:00.000Z", updatedAt: "2026-01-06T09:00:00.000Z", ...over,
});
const plan = (over: Partial<Plan> = {}): Plan => ({ state: "unclear", round: 1, steps: [], files: [], questions: [], ...over });
const review = (over: Partial<Review> = {}): Review => ({ state: "passed", round: 1, findings: [], ...over });

test("needs you: a goal that is moving by itself is not in the list", () => {
  assert.deepEqual(needsYou([goal(), goal({ id: "g2", status: "queued" }), goal({ id: "g3", status: "merged" }), goal({ id: "g4", status: "stopped" })], NOW), []);
});

test("needs you: an unclear readiness check says how many questions it left, and shows the first", () => {
  const [need] = needsYou([goal({ stage: "design", status: "waiting", waitingFor: "plan", plan: plan({ questions: ["Are archived orders in the export?", "Which columns?"] }) })], NOW);
  assert.equal(need!.label, "2 questions");
  assert.equal(need!.text, "Are archived orders in the export?");
  assert.equal(need!.action, "Answer");
  assert.equal(need!.tone, "warn");
});

test("needs you: a plan that asks about a large new set of tests says so", () => {
  const newTests = { what: "The client against a stand-in", size: "400 lines", without: "that it works" };
  const waiting = (wanted?: boolean) => needsYou([goal({ stage: "design", status: "waiting", waitingFor: "plan", plan: plan({ state: "ready", summary: "Move it.", newTests: { ...newTests, ...(wanted === undefined ? {} : { wanted }) } }) })], NOW)[0]!;
  assert.deepEqual([waiting().label, waiting().text, waiting().action], ["New tests, or not?", "400 lines: The client against a stand-in", "Decide"]);
  assert.equal(waiting(false).label, "Plan to accept");
});

test("needs you: a plan that is clear waits to be accepted", () => {
  const [need] = needsYou([goal({ stage: "design", status: "waiting", waitingFor: "plan", plan: plan({ state: "ready", summary: "Add a CSV writer.", steps: ["a", "b"], files: ["x.cs"] }) })], NOW);
  assert.equal(need!.label, "Plan to accept");
  assert.equal(need!.text, "Add a CSV writer.");
});

test("needs you: a draft pull request is yours once nobody is at work on it", () => {
  const open = goal({ stage: "review", status: "pr_open", prUrl: "https://dev.azure.com/contoso/p/_git/r/pullrequest/7" });
  const [need] = needsYou([open], NOW);
  assert.equal(need!.kind, "pull_request");
  assert.equal(need!.tone, "ok");
  assert.deepEqual(need!.link, { text: "Open pull request", href: "https://dev.azure.com/contoso/p/_git/r/pullrequest/7" });
  assert.equal(needsYou([{ ...open, review: review() }], NOW)[0]!.label, "Reviewed, ready for you");
  // A reviewer is looking, the author is answering, or a reply of yours is queued: not your turn yet.
  assert.deepEqual(needsYou([{ ...open, review: review({ state: "running" }) }], NOW), []);
  assert.deepEqual(needsYou([{ ...open, review: review({ state: "changes_requested" }) }], NOW), []);
  assert.deepEqual(needsYou([{ ...open, followUp: "also this" }], NOW), []);
});

test("needs you: a link that is not https is left out", () => {
  const [need] = needsYou([goal({ status: "pr_open", prUrl: "javascript:alert(1)" })], NOW);
  assert.equal(need!.link, undefined);
});

test("needs you: a held review and comments on the pull request come before a pull request that only waits", () => {
  const held = goal({ id: "held", status: "pr_open", review: review({ state: "held", reason: "The reviewers disagree." }) });
  const comments = goal({ id: "comments", status: "pr_open", feedback: { handledBuilds: [], seenComments: [], sessions: 0, pending: [{ id: "1.1", author: "Ada", text: "Rename this." }] } });
  const waiting = goal({ id: "waiting", status: "pr_open", updatedAt: "2026-01-01T09:00:00.000Z" });
  const asking = goal({ id: "asking", status: "running", question: { text: "Which feed?", at: "2026-01-06T09:00:00.000Z", session: 1, asked: 1 } });
  const needs = needsYou([waiting, comments, held, asking], NOW);
  assert.deepEqual(needs.map((need) => need.goalId), ["asking", "held", "comments", "waiting"]);
  assert.equal(needs[1]!.text, "The reviewers disagree.");
  assert.equal(needs[2]!.label, "1 comment");
});

test("needs you: a goal that failed stays in the list for two days, and a removed one is never in it", () => {
  const failed = goal({ status: "failed", summary: "The build did not pass." });
  assert.equal(needsYou([failed], NOW)[0]!.label, "Failed");
  assert.deepEqual(needsYou([{ ...failed, updatedAt: "2026-01-03T09:00:00.000Z" }], NOW), []);
  assert.deepEqual(needsYou([{ ...failed, removedAt: "2026-01-06T09:30:00.000Z" }], NOW), []);
});

test("needs you: long text is cut, and a waiting goal says what it waits for", () => {
  const [need] = needsYou([goal({ status: "waiting", waitingFor: "question", question: { text: "word ".repeat(100), at: "2026-01-06T09:00:00.000Z", session: 1, asked: 1 } })], NOW);
  assert.ok(need!.text.length <= 220);
  assert.equal(waitingLine(goal({ status: "waiting", waitingFor: "budget" })), "Its budget is used up");
});

const published = { draft: false, reviewers: 2, approved: 0, changesAsked: 0, requiredOpen: 0 };

test("needs you: a pull request you published waits on its reviewers, not on you", () => {
  const open = goal({ stage: "review", status: "pr_open", prId: 7, prUrl: "https://dev.azure.com/contoso/p/_git/r/pullrequest/7" });
  assert.equal(needsYou([{ ...open, pullRequest: { ...published, draft: true } }], NOW)[0]!.label, "Pull request for you", "a draft is still yours to look at");
  assert.deepEqual(needsYou([{ ...open, pullRequest: published }], NOW), []);
  assert.deepEqual(withReviewers([{ ...open, pullRequest: published }]).map((g) => g.id), ["g1"]);
  assert.deepEqual(withReviewers([open]), [], "nothing read of it yet: it is yours");
});

test("needs you: it comes back when a reviewer asks for changes or approves", () => {
  const open = goal({ stage: "review", status: "pr_open", prId: 7, prUrl: "https://dev.azure.com/contoso/p/_git/r/pullrequest/7" });
  const [changes] = needsYou([{ ...open, pullRequest: { ...published, changesAsked: 1 } }], NOW);
  assert.equal(changes!.label, "A reviewer asks for changes");
  assert.equal(changes!.tone, "warn");
  const [approved] = needsYou([{ ...open, pullRequest: { ...published, approved: 2 } }], NOW);
  assert.equal(approved!.label, "Approved");
  assert.match(approved!.text, /2 of 2 approved.*The factory does not merge it/);
  assert.deepEqual(withReviewers([{ ...open, pullRequest: { ...published, approved: 2 } }]), []);
});

test("needs you: a held review or a comment on a published pull request is still yours", () => {
  const open = goal({ stage: "review", status: "pr_open", prId: 7, pullRequest: published });
  assert.equal(needsYou([{ ...open, review: review({ state: "held", reason: "The reviewers disagree." }) }], NOW)[0]!.kind, "review");
  const commented = { ...open, feedback: { handledBuilds: [], seenComments: [], sessions: 0, pending: [{ id: "1.1", author: "Ada", text: "Rename this." }] } };
  assert.equal(needsYou([commented], NOW)[0]!.kind, "comments");
  assert.deepEqual(withReviewers([commented]), []);
});

test("needs you: what you took off stays off while it is the same thing, and is listed with your reason", () => {
  const failed = goal({ status: "failed", sessions: 1, summary: "The build did not pass." });
  const key = needsYou([failed], NOW)[0]!.key;
  assert.equal(key, dismissKey(failed));
  const off = { ...failed, dismissed: { key, reason: "Not now", at: "2026-01-06T09:30:00.000Z" } };
  assert.deepEqual(needsYou([off], NOW), []);
  assert.equal(isSetAside(off), true);
  assert.deepEqual(setAside([off, failed]).map((g) => g.dismissed?.reason), ["Not now"]);
});

test("needs you: something new on the goal shows again", () => {
  const first = goal({ status: "pr_open", prId: 7, feedback: { handledBuilds: [], seenComments: [], sessions: 0, pending: [{ id: "1.1", author: "Ada", text: "Rename this." }] } });
  const off = { ...first, dismissed: { key: dismissKey(first), reason: "Already handled", at: "2026-01-06T09:30:00.000Z" } };
  assert.deepEqual(needsYou([off], NOW), []);
  const another = { ...off, feedback: { ...off.feedback!, pending: [...off.feedback!.pending, { id: "2.1", author: "Grace", text: "And this." }] } };
  assert.equal(needsYou([another], NOW)[0]!.label, "2 comments");
  assert.deepEqual(setAside([another]), [], "what was set aside is no longer what is there");
  // A vote changes what a pull request asks of you as well.
  const pr = goal({ status: "pr_open", prId: 7, pullRequest: { ...published, approved: 1 } });
  const prOff = { ...pr, dismissed: { key: dismissKey(pr), reason: "Waiting on someone else", at: "2026-01-06T09:30:00.000Z" } };
  assert.deepEqual(needsYou([prOff], NOW), []);
  assert.equal(needsYou([{ ...prOff, pullRequest: { ...published, changesAsked: 1 } }], NOW)[0]!.label, "A reviewer asks for changes");
});

test("needs you: a criterion the author could not fully meet is a decision, with its reason", () => {
  const [need] = needsYou([goal({ status: "waiting", waitingFor: "question", prId: 1, question: { text: "The change is there.", at: "2026-01-06T09:00:00.000Z", session: 1, asked: 0, unmet: [{ criterion: 2, reason: "It takes a second longer." }] } })], NOW);
  assert.deepEqual([need?.kind, need?.label, need?.text, need?.action], ["question", "Criterion not fully met", "It takes a second longer.", "Decide"]);
});
