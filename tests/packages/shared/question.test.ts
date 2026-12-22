import assert from "node:assert/strict";
import { test } from "node:test";
import { answerPrompt, askingRule, questionIn } from "../../../packages/shared/src/question.ts";

test("question: a turn asks only when a question block is the last thing it says", () => {
  assert.equal(questionIn("I did the list.\n\n```question\nInclude cancelled orders?\n```"), "Include cancelled orders?");
  assert.equal(questionIn("```question\nA\nB\n```\n\n  "), "A\nB");
  assert.equal(questionIn("```question\nInclude them?\n```\n\nMeanwhile I went on and finished."), undefined, "text after it: the agent did not stop to ask");
  assert.equal(questionIn("Should I include them? I assumed not."), undefined);
  assert.equal(questionIn("```json\n{}\n```"), undefined);
  assert.equal(questionIn("```question\n\n```"), undefined);
  assert.equal(questionIn(undefined), undefined);
  assert.equal(questionIn(`\`\`\`question\n${"x".repeat(5000)}\n\`\`\``)?.length, 2000);
});

test("question: the agent is told how to ask, how often, and what happens without an answer", () => {
  const rule = askingRule(2, 10).join("\n");
  assert.match(rule, /```question/);
  assert.match(rule, /You may ask 2 times/);
  assert.match(rule, /within 10 minutes/);
  assert.match(askingRule(1, 1).join("\n"), /You may ask once/);
  assert.ok(!rule.includes("\u2014"));
});

test("question: the answer comes back quoted; without one the agent is told not to guess", () => {
  assert.match(answerPrompt("No.\nLeave them out.", 3), /The person answered your question:\n\n> No\.\n> Leave them out\./);
  assert.match(answerPrompt(undefined, 10), /No answer came in 10 minutes[\s\S]*Do not guess/);
  assert.match(answerPrompt("", 1), /The person answered/, "an empty answer is still an answer");
});
