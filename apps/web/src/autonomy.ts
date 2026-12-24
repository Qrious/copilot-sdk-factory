import type { WeekMetrics } from "@cf/shared/metrics";

/**
 * The number in the top bar: the share of merged goals that took nothing of a
 * person, over the last few weeks, and how that compares with the weeks before.
 */
export function autonomyTrend(weeks: Array<Pick<WeekMetrics, "merged" | "alone">>, span = 4): { merged: number; alone: number; share?: number; change?: number } {
  const sum = (rows: typeof weeks) => rows.reduce((total, week) => ({ merged: total.merged + week.merged, alone: total.alone + week.alone }), { merged: 0, alone: 0 });
  const recent = sum(weeks.slice(-span));
  const before = sum(weeks.slice(-2 * span, -span));
  if (recent.merged === 0) return recent;
  const share = recent.alone / recent.merged;
  // In points, and only when the weeks before had merges to compare with.
  return { ...recent, share, ...(before.merged > 0 ? { change: Math.round((share - before.alone / before.merged) * 100) } : {}) };
}
