import assert from "node:assert/strict";
import { test } from "node:test";
import { addUsage, budgetFrom, budgetFromSnapshots } from "@cf/shared/usage";

test("usage: tokens and cost add up over a goal's model calls", () => {
  let usage = addUsage(undefined, { inputTokens: 40_000, outputTokens: 2_000, cost: 1 });
  usage = addUsage(usage, { inputTokens: 10_000, outputTokens: 500, cost: 0.33 });
  assert.deepEqual(usage, { tokens: 52_500, cost: 1.33 });
});

test("usage: a call without a cost leaves the cost unknown, not zero", () => {
  assert.deepEqual(addUsage(undefined, { inputTokens: 100, outputTokens: 20 }), { tokens: 120 });
  assert.deepEqual(addUsage({ tokens: 120, cost: 1 }, { inputTokens: 100 }), { tokens: 220, cost: 1 });
});

test("usage: what is not a number, or is negative, counts for nothing", () => {
  assert.deepEqual(addUsage({ tokens: 5 }, { inputTokens: "many", outputTokens: -3, cost: Number.NaN }), { tokens: 5 });
  assert.deepEqual(addUsage(undefined, undefined), { tokens: 0 });
});

test("budget: read from the SDK's quota observation", () => {
  const observation = { unit: "requests", availableQuantity: 1080, entitledQuantity: 1500, provider: { id: "someone" }, quotaId: "premium", budgetMetadata: { remainingPercentage: 72.04, entitlement: 1500, unlimited: false, resetAtEpochMs: 1_800_000_000_000 } };
  assert.deepEqual(budgetFrom(observation, "2026-01-02T03:04:05.000Z"), { at: "2026-01-02T03:04:05.000Z", unit: "requests", remainingPercent: 72, available: 1080, entitled: 1500, resetAt: 1_800_000_000_000 });
});

test("budget: only the amounts come through, nothing about the account", () => {
  const budget = budgetFrom({ unit: "tokens", available: 5, provider: { id: "someone" }, reason: "<b>text</b>", quotaId: "x" }, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(budget, { at: "2026-01-02T03:04:05.000Z", unit: "tokens", available: 5 });
});

test("budget: unlimited, and an observation that says nothing readable", () => {
  assert.deepEqual(budgetFrom({ entitledQuantity: -1, unit: "ai_credits" }, "2026-01-02T03:04:05.000Z"), { at: "2026-01-02T03:04:05.000Z", unit: "ai_credits", unlimited: true });
  assert.equal(budgetFrom({ unit: "unknown", accessState: "allowed" }, "2026-01-02T03:04:05.000Z"), undefined);
  assert.equal(budgetFrom({ remainingPercent: "lots", available: -1 }, "2026-01-02T03:04:05.000Z"), undefined);
  assert.equal(budgetFrom(undefined, "2026-01-02T03:04:05.000Z"), undefined);
});

test("the account's quota snapshots give the budget model requests count against", () => {
  const at = "2026-01-02T03:04:05.000Z";
  const unlimited = { isUnlimitedEntitlement: true, entitlementRequests: -1, usedRequests: 0, remainingPercentage: 100, overage: 0 };
  const premium = { isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 420, remainingPercentage: 72, overage: 0, resetDate: "2026-02-01T00:00:00.000Z" };
  assert.deepEqual(budgetFromSnapshots({ chat: unlimited, completions: unlimited, premium_interactions: premium }, at), {
    at, unit: "requests", remainingPercent: 72, available: 1080, entitled: 1500, resetAt: Date.parse("2026-02-01T00:00:00.000Z"),
  });
  // Without that one, the quota with the least left is the one to watch.
  assert.equal(budgetFromSnapshots({ a: { ...premium, remainingPercentage: 80 }, b: { ...premium, remainingPercentage: 12.34 }, chat: unlimited }, at)?.remainingPercent, 12.3);
  assert.deepEqual(budgetFromSnapshots({ chat: unlimited, completions: unlimited }, at), { at, unlimited: true });
  // Nothing readable is nothing, never zero.
  for (const nothing of [undefined, null, "text", {}, { chat: null }, { chat: { remainingPercentage: "lots" } }]) assert.equal(budgetFromSnapshots(nothing, at), undefined);
  assert.equal(budgetFromSnapshots({ chat: { remainingPercentage: 40, resetDate: "soon", login: "someone" } }, at)?.resetAt, undefined);
  assert.deepEqual(Object.keys(budgetFromSnapshots({ chat: { remainingPercentage: 40, login: "someone" } }, at) ?? {}), ["at", "unit", "remainingPercent"]);
});
