/**
 * A budget per goal: the most its sessions may use together. Pure; the
 * factory asks before it starts a session.
 */
import type { FactoryConfig } from "./config.ts";
import type { Goal } from "./types.ts";

const amount = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));

/**
 * Why the goal may not start another session, when it has used its budget:
 * the limit it reached, in words for the board. Each time a person allows
 * more, the goal gets one more budget on top.
 */
export function overBudget(goal: Pick<Goal, "sessions" | "usage" | "budget">, limits: FactoryConfig["goalBudget"]): string | undefined {
  const times = 1 + (goal.budget?.extra ?? 0);
  const sessions = goal.sessions ?? 0;
  if (limits.sessions !== undefined && sessions >= limits.sessions * times) return `it has had ${sessions} session${sessions === 1 ? "" : "s"} (goalBudget.sessions is ${limits.sessions}${times > 1 ? `, allowed ${times} times` : ""})`;
  const tokens = goal.usage?.tokens ?? 0;
  if (limits.tokens !== undefined && tokens >= limits.tokens * times) return `it has used ${amount(tokens)} tokens (goalBudget.tokens is ${amount(limits.tokens)}${times > 1 ? `, allowed ${times} times` : ""})`;
  const cost = goal.usage?.cost;
  if (limits.cost !== undefined && cost !== undefined && cost >= limits.cost * times) return `it has used ${cost} premium request${cost === 1 ? "" : "s"} (goalBudget.cost is ${limits.cost}${times > 1 ? `, allowed ${times} times` : ""})`;
  return undefined;
}
