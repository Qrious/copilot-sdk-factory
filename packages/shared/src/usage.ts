import type { Budget, Usage } from "./types.ts";

// What a session's model calls used, and what the subscription has left, as
// the runner reports them. Both arrive from a session pod, so nothing here is
// trusted: only finite numbers and known words get through.

const amount = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const UNITS = ["ai_credits", "requests", "tokens"] as const;

/** A goal's usage with one more model call (an `assistant.usage` event's data) added. */
export function addUsage(usage: Usage | undefined, data: Record<string, unknown> | undefined): Usage {
  const tokens = (usage?.tokens ?? 0) + (amount(data?.inputTokens) ?? 0) + (amount(data?.outputTokens) ?? 0);
  const cost = amount(data?.cost);
  // A call without a reported cost is unknown, not free: the cost stays absent until one is reported.
  return { tokens, ...(cost !== undefined || usage?.cost !== undefined ? { cost: Math.round(((usage?.cost ?? 0) + (cost ?? 0)) * 100) / 100 } : {}) };
}

/**
 * The subscription's budget from the Copilot SDK's quota observation: what
 * the runner picks out of it, and what the API accepts of that. Undefined
 * when it says nothing a person could read (no share left, no amount, and
 * not unlimited).
 */
export function budgetFrom(data: Record<string, unknown> | undefined, at: string): Budget | undefined {
  if (!data) return undefined;
  const meta = (typeof data.budgetMetadata === "object" && data.budgetMetadata !== null ? data.budgetMetadata : {}) as Record<string, unknown>;
  const unit = UNITS.find((u) => u === data.unit);
  const entitled = amount(data.entitled) ?? amount(meta.entitlement) ?? amount(data.entitledQuantity);
  const available = amount(data.available) ?? amount(data.availableQuantity);
  const percent = amount(data.remainingPercent) ?? amount(meta.remainingPercentage);
  const unlimited = data.unlimited === true || meta.unlimited === true || data.entitledQuantity === -1;
  const reset = amount(data.resetAt) ?? amount(meta.resetAtEpochMs);
  if (!unlimited && percent === undefined && available === undefined) return undefined;
  return {
    at,
    ...(unit ? { unit } : {}),
    ...(unlimited ? { unlimited } : {}),
    ...(percent !== undefined ? { remainingPercent: Math.min(100, Math.round(percent * 10) / 10) } : {}),
    ...(available !== undefined ? { available } : {}),
    ...(entitled !== undefined ? { entitled } : {}),
    ...(reset !== undefined && reset > 0 && reset < 8.64e15 ? { resetAt: reset } : {}),
  };
}
