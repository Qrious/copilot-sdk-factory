import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetText, usageText } from "../../../apps/web/src/format.ts";

test("format: a goal's usage in a few words", () => {
  assert.equal(usageText({ tokens: 99_400, cost: 2 }), "99k tokens · cost 2.00");
  assert.equal(usageText({ tokens: 1_250_000 }), "1.3M tokens");
  assert.equal(usageText(undefined), undefined);
  assert.equal(usageText({ tokens: 0 }), undefined);
});

test("format: the subscription's budget in a sentence", () => {
  assert.equal(budgetText({ at: "", unit: "requests", remainingPercent: 72, available: 1080, entitled: 1500, resetAt: Date.UTC(2027, 0, 1) }), "Budget: 72% left (1,080 of 1,500 premium requests), starts again 1 Jan");
  assert.equal(budgetText({ at: "", remainingPercent: 40.4 }), "Budget: 40% left");
  assert.equal(budgetText({ at: "", unit: "tokens", available: 5000 }), "Budget: 5,000 tokens left");
  assert.equal(budgetText({ at: "", unlimited: true }), "Budget: unlimited");
  assert.equal(budgetText(undefined), undefined);
});
