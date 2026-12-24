/** The board's views, in the order of their tabs. */
export const VIEWS = [
  { id: "work", title: "Line" },
  { id: "inbox", title: "Needs you" },
  { id: "learning", title: "Learning" },
  { id: "metrics", title: "Metrics" },
  { id: "factory", title: "Settings" },
] as const;
export type View = (typeof VIEWS)[number]["id"];

/** Where the address points: a view (#/metrics), or one goal's page on the line (#/work/<goal id>). */
export function readRoute(hash: string): { view: View; goalId?: string } {
  const [id, goalId] = hash.replace(/^#\/?/, "").split("/");
  const view = (VIEWS.find((v) => v.id === id)?.id ?? "work") as View;
  return view === "work" && goalId && /^[A-Za-z0-9_-]+$/.test(goalId) ? { view, goalId } : { view };
}
