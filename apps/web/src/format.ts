import type { GoalStatus } from "@cf/shared/types";

export const STATUS: Record<GoalStatus, string> = {
  queued: "Queued",
  running: "Session running",
  pr_open: "Pull request open",
  merged: "Merged",
  abandoned: "Pull request abandoned",
  no_changes: "No changes",
  stopped: "Stopped",
  failed: "Failed",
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
