import type { Budget, GoalStatus, Usage } from "@cf/shared/types";

export const STATUS: Record<GoalStatus, string> = {
  queued: "Queued",
  running: "Session running",
  waiting: "Waiting for you",
  pr_open: "Pull request open",
  merged: "Merged",
  abandoned: "Pull request abandoned",
  no_changes: "No changes",
  stopped: "Stopped",
  failed: "Failed",
  drafted: "Work item created",
};

export function age(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/** Links come from the factory's own services, but only web addresses are ever made clickable. */
export const safeLink = (url: string | undefined) => (url && /^https:\/\//.test(url) ? url : undefined);

const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
const UNIT: Record<NonNullable<Budget["unit"]>, string> = { ai_credits: "credits", requests: "premium requests", tokens: "tokens" };

/** What a goal's sessions used so far: "99k tokens · cost 2.00". The cost is in the subscription's own unit, as the model calls report it. */
export function usageText(usage: Usage | undefined): string | undefined {
  if (!usage || (usage.tokens === 0 && usage.cost === undefined)) return undefined;
  return [`${short(usage.tokens)} tokens`, ...(usage.cost !== undefined ? [`cost ${usage.cost.toFixed(2)}`] : [])].join(" · ");
}

/** What the subscription has left: "Budget: 72% left (1,080 of 1,500 premium requests), starts again 1 Jan". */
export function budgetText(budget: Budget | undefined): string | undefined {
  if (!budget) return undefined;
  if (budget.unlimited) return "Budget: unlimited";
  const unit = budget.unit ? ` ${UNIT[budget.unit]}` : "";
  const amount = budget.available !== undefined ? (budget.entitled !== undefined ? `${budget.available.toLocaleString("en")} of ${budget.entitled.toLocaleString("en")}${unit}` : `${budget.available.toLocaleString("en")}${unit}`) : undefined;
  const left = budget.remainingPercent !== undefined ? `${Math.round(budget.remainingPercent)}% left${amount ? ` (${amount})` : ""}` : amount ? `${amount} left` : undefined;
  if (!left) return undefined;
  const again = budget.resetAt !== undefined ? `, starts again ${new Date(budget.resetAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}` : "";
  return `Budget: ${left}${again}`;
}
