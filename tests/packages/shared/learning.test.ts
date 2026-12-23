import assert from "node:assert/strict";
import { test } from "node:test";
import { alike, chatLearning, evalCases, keywords, reviewLearning, suggestInstructions } from "../../../packages/shared/src/learning.ts";
import type { Goal, SavedInstruction, SessionEvent } from "../../../packages/shared/src/types.ts";

const goal = (id: string, over: Partial<Goal> = {}): Goal => ({
  id, title: `Goal ${id}`, description: `Task ${id}`, source: "adhoc", repoId: "orders-api", tier: "routine", stage: "review", status: "merged", branch: `factory/${id}`,
  createdAt: "2026-01-05T10:00:00.000Z", updatedAt: "2026-01-06T10:00:00.000Z", ...over,
});
let seq = 0;
const event = (goalId: string, type: string, text: string, data?: Record<string, unknown>): SessionEvent => ({ goalId, seq: ++seq, at: `2026-01-05T10:${String(seq).padStart(2, "0")}:00.000Z`, type, text, ...(data ? { data } : {}) });
const said = (goalId: string, text: string, data?: Record<string, unknown>) => event(goalId, "person.message", text, data);

test("learning: texts are alike when most of the shorter one's words are in the other", () => {
  const a = keywords("Please use the existing DateFormatter instead of writing a new one.");
  assert.ok(alike(a, keywords("Use the existing DateFormatter, do not write another formatter")) >= 0.6);
  assert.ok(alike(a, keywords("The export must include a header row")) < 0.6);
  assert.equal(alike(keywords("ok thanks"), keywords("ok thanks")), 0, "too few words to say anything");
});

test("learning: a correction said in two goals of a repository is suggested as an instruction, once", () => {
  const goals = [goal("a"), goal("b"), goal("c", { repoId: "portal-web" })];
  const events = [
    said("a", "Use the existing DateFormatter instead of formatting dates by hand."),
    said("b", "Again: use the existing DateFormatter, do not format dates by hand."),
    said("b", "Add a test for the empty list."),
    said("c", "Use the existing DateFormatter instead of formatting dates by hand."),
    said("a", "Twenty-five per page.", { answer: true }),
  ];
  const suggestions = suggestInstructions(goals, events, []);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0]!.repoId, "orders-api");
  assert.match(suggestions[0]!.text, /^Again: use the existing DateFormatter/);
  assert.deepEqual(suggestions[0]!.examples.map((e) => e.goalId), ["b", "a"]);
  // Not offered again once saved, or once put aside.
  const saved: SavedInstruction = { id: "i1", repoId: "orders-api", text: "Use the existing DateFormatter; never format dates by hand.", createdAt: "" };
  assert.deepEqual(suggestInstructions(goals, events, [saved]), []);
  assert.deepEqual(suggestInstructions(goals, events, [], [suggestions[0]!.key]), []);
});

test("learning: the same thing said twice on one goal is not a pattern", () => {
  const events = [said("a", "Use the existing DateFormatter instead of formatting dates by hand."), said("a", "I said: use the existing DateFormatter, not formatting by hand.")];
  assert.deepEqual(suggestInstructions([goal("a")], events, []), []);
});

const finding = (id: string, cls: string, kind?: "fixed" | "disagree") => ({ id, class: cls, text: `${cls} in ${id}`, round: 1, answers: kind ? [{ round: 1, kind, reason: "" }] : [] });

test("learning: a merge with findings open overrules the reviewer; a correction after a pass is something it missed", () => {
  const goals = [
    goal("a", { review: { state: "held", round: 3, findings: [finding("r1-1", "style_churn", "disagree"), finding("r1-2", "test_gap")] } }),
    goal("b", { review: { state: "passed", round: 1, findings: [] } }),
    goal("c", { review: { state: "passed", round: 2, findings: [finding("r1-1", "test_gap", "fixed")] } }),
    goal("d", { status: "pr_open", review: { state: "held", round: 1, findings: [finding("r1-1", "scope")] } }),
    goal("e", { status: "abandoned", review: { state: "held", round: 1, findings: [finding("r1-1", "scope")] } }),
  ];
  const events = [
    event("b", "review.passed", "passed"), said("b", "The export still lacks the header row."),
    event("c", "review.passed", "passed"), said("c", "Fifty.", { answer: true }),
  ];
  const learned = reviewLearning(goals, events);
  assert.equal(learned.reviewed, 4, "an open pull request says nothing yet");
  assert.deepEqual(learned.overruled.map((o) => [o.goalId, o.findings.length]), [["a", 2]]);
  assert.deepEqual(learned.overruledByClass, [{ class: "style_churn", count: 1 }, { class: "test_gap", count: 1 }]);
  assert.deepEqual(learned.missed, [{ goalId: "b", title: "Goal b", correction: "The export still lacks the header row." }]);
});

test("learning: corrected goals and overruled reviews are the cases to test a change against", () => {
  const goals = [goal("a", { review: { state: "held", round: 3, findings: [finding("r1-1", "test_gap")] } }), goal("b"), goal("c")];
  const events = [said("b", "Add a test for the empty list."), said("b", "And for one with a single row."), said("c", "Yes, CSV.", { answer: true })];
  const cases = evalCases(goals, events);
  assert.deepEqual(cases.map((c) => [c.goalId, c.corrections.length, c.overruledFindings.length]), [["a", 0, 1], ["b", 2, 0]]);
  assert.equal(cases[1]!.task, "Task b");
  assert.equal(cases[0]!.overruledFindings[0], "test_gap: test_gap in r1-1");
});

test("learning: why a person stepped in is counted by reason, with what they said first", () => {
  const goals = [goal("a", { interactive: true }), goal("b", { interactive: true, repoId: "portal-web", status: "pr_open" }), goal("c", { interactive: true }), goal("d"), goal("e", { reviewOnly: true })];
  const events = [
    event("a", "factory.started", "Session started"),
    event("a", "chat.opened", "Why: The build fails", { reason: "build_failed" }),
    said("a", "The pipeline fails on the lint step, look at that first.", { chat: true }),
    said("a", "Now run the tests again.", { chat: true }),
    event("a", "chat.opened", "Why: Just exploring", { reason: "exploring" }),
    event("b", "factory.started", "Session started"),
    event("b", "chat.opened", "Why: The build fails", { reason: "build_failed" }),
    event("c", "factory.started", "Session started"),
    said("c", "Start with the export.", { chat: true }),
    event("d", "factory.started", "Session started"),
    event("e", "factory.started", "Session started"),
  ];
  const chat = chatLearning(goals, events);
  assert.equal(chat.conversations, 3);
  assert.equal(chat.startedLive, 1, "c was a conversation from the start: nobody came to its rescue");
  assert.equal(chat.ranAlone, 3, "a, b and d ran by themselves; a review of somebody else's pull request is no task of the factory's");
  assert.equal(chat.steppedInGoals, 2);
  assert.deepEqual(chat.byReason.map((r) => [r.reason, r.count, r.fellShort]), [["build_failed", 2, true], ["exploring", 1, false], ["review_wrong", 0, true], ["wrong_approach", 0, true], ["quicker_together", 0, false]]);
  assert.deepEqual(chat.byRepo, [{ repoId: "orders-api", count: 1 }, { repoId: "portal-web", count: 1 }], "looking around says nothing against the factory");
  assert.deepEqual(chat.stepIns.map((s) => [s.goalId, s.reason, s.messages, s.said ?? null, s.outcome]), [
    ["b", "build_failed", 0, null, "pr_open"],
    ["a", "exploring", 0, null, "merged"],
    ["a", "build_failed", 2, "The pipeline fails on the lint step, look at that first.", "merged"],
  ]);
});

test("learning: a goal stepped in to because the factory fell short is a case, and one only looked at is not", () => {
  const goals = [goal("a"), goal("b")];
  const events = [
    event("a", "chat.opened", "Why: Wrong approach", { reason: "wrong_approach" }),
    event("b", "chat.opened", "Why: Just exploring", { reason: "exploring" }),
    event("b", "chat.opened", "Why: nothing known", { reason: "made_up" }),
  ];
  const cases = evalCases(goals, events);
  assert.deepEqual(cases.map((c) => [c.goalId, c.steppedIn, c.corrections]), [["a", ["Wrong approach"], []]]);
});
