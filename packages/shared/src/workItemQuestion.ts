/**
 * Asking on a work item what the readiness check left open. A person sends it from the board, as the text they
 * leave in the box; the factory adds two fixed lines of its own around it. All pure.
 */
import type { Plan } from "./plan.ts";

/** The longest text a person sends to a work item from the board. */
export const QUESTION_LIMIT = 1500;

/** The line the factory's own question on a work item starts with. */
export const QUESTION_OPENS = "The factory checked this item before building it. This is still open:";

/**
 * What is written on a work item when a person asks on it from the board: their text, between two fixed lines of
 * the factory's own. Plain text; the broker escapes it.
 */
export function questionComment(text: string): string {
  return [QUESTION_OPENS, "", text.trim().slice(0, QUESTION_LIMIT), "", "Answer in a comment here, or change the description or the acceptance criteria. The item is read again from the factory's board."].join("\n");
}

/** What the readiness check left open, as the text a person starts from when they ask on the work item. Theirs to change before it is sent. */
export function questionDraft(plan: Pick<Plan, "questions" | "criteria">): string {
  const lines = plan.questions.map((question) => `- ${question}`);
  if (plan.criteria && plan.criteria.length > 0) lines.push(...(lines.length > 0 ? [""] : []), "Are these the acceptance criteria?", ...plan.criteria.map((criterion) => `- ${criterion}`));
  return lines.join("\n").slice(0, QUESTION_LIMIT);
}
