import type { Goal } from "./types.ts";

/**
 * The description of the draft pull request the factory opens: the task, the
 * session's closing summary, and a footer that says where it came from. The
 * footer is a setting (`pullRequests.footer`), with placeholders. All pure.
 */

export const DEFAULT_PR_FOOTER = "Opened by the Copilot factory (goal {goal}, tier {tier}).";

type FooterGoal = Pick<Goal, "id" | "tier" | "repoId" | "branch" | "model" | "workItemId">;

/** What a footer may name, and what each stands for. */
export const PR_FOOTER_PLACEHOLDERS: Record<string, (goal: FooterGoal, model: string) => string> = {
  goal: (goal) => goal.id,
  tier: (goal) => goal.tier,
  repo: (goal) => goal.repoId,
  branch: (goal) => goal.branch,
  model: (_goal, model) => model,
  // Azure DevOps links AB#123 to the work item; nothing when the goal has none.
  workItem: (goal) => (goal.workItemId !== undefined ? `AB#${goal.workItemId}` : ""),
};

/** Why a footer cannot be used, in words for whoever wrote factory.yaml; undefined when it can. */
export function prFooterProblem(template: string): string | undefined {
  if (template.length > 1000) return "must be at most 1000 characters";
  const unknown = [...template.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!).find((name) => !(name in PR_FOOTER_PLACEHOLDERS));
  if (unknown !== undefined) return `has the placeholder {${unknown}}, which is not one of ${Object.keys(PR_FOOTER_PLACEHOLDERS).map((name) => `{${name}}`).join(", ")}`;
  return undefined;
}

/** The footer for one goal. A line that held only a placeholder with nothing to say is left out. */
export function prFooter(template: string, goal: FooterGoal, model: string): string {
  return template
    .split("\n")
    .flatMap((line) => {
      const filled = line.replace(/\{([^{}]*)\}/g, (whole, name: string) => PR_FOOTER_PLACEHOLDERS[name]?.(goal, model) ?? whole);
      return filled.trim() === "" && line.trim() !== "" ? [] : [filled.trimEnd()];
    })
    .join("\n")
    .trim();
}

/** Azure DevOps takes a description of at most 4000 characters. */
const MOST = 4000;

/**
 * The whole description. When it is too long, the task and summary are cut,
 * not the footer: the footer is the part someone configured to be there.
 */
export function prDescription(task: string, summary: string, footer: string): string {
  const body = `${task}\n\n---\n${summary}`.trim();
  if (footer === "") return body.slice(0, MOST);
  const room = MOST - footer.length - 2;
  const cut = body.length > room ? `${body.slice(0, Math.max(0, room - 4)).trimEnd()}\n...` : body;
  return `${cut}\n\n${footer}`;
}
