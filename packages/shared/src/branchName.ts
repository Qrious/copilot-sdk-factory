// How a goal's branch is named: a pattern with placeholders, set in
// factory.yaml (sessions.branchName) or on the board. The result is always a
// name git accepts, whatever the title or the pattern holds.

/** What a pattern may hold, and what each stands for. */
export const BRANCH_PLACEHOLDERS: ReadonlyArray<{ name: string; meaning: string }> = [
  { name: "<goal-id>", meaning: "the goal's own id, different for every goal" },
  { name: "<work-slug>", meaning: "the title as a short, branch-safe name, such as export-orders-as-csv" },
  { name: "<pbi-id>", meaning: "the work item the work belongs to: a task's parent, or the item itself. Empty for an ad hoc task" },
  { name: "<work-item-id>", meaning: "the work item the goal was started from, which can be a task. Empty for an ad hoc task" },
  { name: "<type>", meaning: "bug for a Bug, task for a Task, otherwise feature" },
];

export const DEFAULT_BRANCH_NAME = "factory/<goal-id>-<work-item-id>-<work-slug>";

/** What a goal brings to its branch's name. */
export interface BranchSource {
  goalId: string;
  title: string;
  workItemId?: number;
  parentWorkItemId?: number;
  workItemType?: string;
}

/** The title as a short name that is safe in a branch: lower case, letters, digits and dashes, cut at a word. */
export function workSlug(text: string, max = 40): string {
  const cleaned = text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (cleaned.length <= max) return cleaned || "task";
  const cut = cleaned.slice(0, max + 1);
  const atWord = cut.lastIndexOf("-");
  return (atWord >= max / 2 ? cut.slice(0, atWord) : cleaned.slice(0, max)).replace(/-+$/, "") || "task";
}

/** Why a pattern cannot be used, in words for a person; undefined when it can. */
export function branchPatternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern.trim() === "") return "Give a pattern, such as feature/<pbi-id>-<work-slug>";
  if (pattern.length > 100) return "Keep the pattern under 100 characters";
  const unknown = (pattern.match(/<[^>]*>?/g) ?? []).filter((found) => !BRANCH_PLACEHOLDERS.some((p) => p.name === found));
  if (unknown.length > 0) return `${unknown[0]} is not a placeholder. Use ${BRANCH_PLACEHOLDERS.map((p) => p.name).join(", ")}`;
  const literal = pattern.replace(/<[^>]+>/g, "");
  const bad = literal.match(/[^A-Za-z0-9._/-]/);
  if (bad) return `"${bad[0]}" cannot be in a branch name. Use letters, digits, dots, dashes, underscores and slashes`;
  if (!/<goal-id>|<work-slug>/.test(pattern)) return "Use <work-slug> or <goal-id>, so that two goals do not get the same branch";
  if (/^(main|master|HEAD)$/.test(literal)) return "That would name a branch people work on";
  return undefined;
}

/** The branch for a goal. Placeholders with nothing to say fall away, with the dashes around them. */
export function branchName(pattern: string, source: BranchSource): string {
  const type = /bug/i.test(source.workItemType ?? "") ? "bug" : /task/i.test(source.workItemType ?? "") ? "task" : "feature";
  const values: Record<string, string> = {
    "<goal-id>": source.goalId,
    "<work-slug>": workSlug(source.title),
    "<pbi-id>": String(source.parentWorkItemId ?? source.workItemId ?? ""),
    "<work-item-id>": String(source.workItemId ?? ""),
    "<type>": type,
  };
  const filled = pattern.replace(/<[^>]+>/g, (found) => values[found] ?? "");
  const name = filled
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/[-_.]*-[-_.]*/g, "-")
    .split("/")
    .map((part) => part.replace(/^[-.]+|[-.]+$/g, "").replace(/\.lock$/i, ""))
    .filter(Boolean)
    .join("/")
    .slice(0, 120)
    .replace(/[-./]+$/, "");
  // A pattern that left nothing usable still gives every goal a branch of its own.
  return name || `factory/${source.goalId}`;
}
