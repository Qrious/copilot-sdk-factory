/**
 * An acceptance criterion the author could not fully meet. The session that
 * built the change says so at the end of its summary, a person decides, and
 * what they decided is kept with the criterion, so that the author and the
 * reviewer hold the change to the same thing. All pure.
 */
import { cut } from "./criteria.ts";
import { parseJsonAnswer } from "./review.ts";

/** One criterion, by its number from 1, and why it is not fully met. */
export interface Unmet {
  criterion: number;
  reason: string;
}

const FENCED = /^```[^\n]*\n([\s\S]*?)\n```[ \t]*$/gm;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const oneLine = (text: unknown) => String(text ?? "").split(/\s+/).join(" ").trim();

/** The entries that name one of the `count` criteria and say why: the first for each criterion. Anything else is left out. */
export function readUnmet(value: unknown, count: number): Unmet[] {
  const found = new Map<number, Unmet>();
  for (const item of Array.isArray(value) ? value : []) {
    if (!isObject(item) || !Number.isInteger(item.criterion)) continue;
    const criterion = item.criterion as number;
    const reason = typeof item.reason === "string" ? cut(oneLine(item.reason), 1000) : "";
    if (criterion < 1 || criterion > count || !reason || found.has(criterion)) continue;
    found.set(criterion, { criterion, reason });
  }
  return [...found.values()].sort((a, b) => a.criterion - b.criterion);
}

/**
 * What the author says it could not meet, from a JSON block in its summary,
 * and the summary without that block. A block that also answers a review's
 * findings is left where it is: `parseAnswers` reads it and takes it out.
 */
export function parseUnmet(summary: string, count: number): { summary: string; unmet: Unmet[] } {
  const unmet: unknown[] = [];
  const text = summary.replace(FENCED, (block) => {
    const parsed = parseJsonAnswer(block);
    if (!isObject(parsed) || !Array.isArray(parsed.unmet)) return block;
    unmet.push(...parsed.unmet);
    return "answers" in parsed ? block : "";
  });
  return { summary: unmet.length > 0 || text !== summary ? text.trim() : summary, unmet: readUnmet(unmet, count) };
}

/** What the session that builds is told: to hold its work against the criteria, and to say so when one is not fully met. */
export function unmetSection(criteria: string[], fix = false): string[] {
  if (criteria.length === 0) return [];
  return [
    "", "# When a criterion cannot be fully met", "",
    "The acceptance criteria this change is held to:", "",
    ...criteria.map((criterion, i) => `${i + 1}. ${criterion}`), "",
    "Before you finish, hold your change against each one. When one is not fully met, or meeting it made something worse that the task did not ask to change, do not leave it for the reviewer to find: a person then decides whether that is good enough, before anything is reviewed.",
    `Say so ${fix ? 'with an "unmet" list in the same JSON block as your answers' : "at the end of your summary, in a JSON block like this one"}:`, "",
    "```json", JSON.stringify({ ...(fix ? { answers: ["..."] } : {}), unmet: [{ criterion: 1, reason: "what is not met and why, what it would take, and what you suggest" }] }), "```", "",
    `Only for a criterion you tried to meet and could not. One you could not check here is not one of these: name it in your summary. Nor is one a person already decided about, as long as the change does what they decided. With nothing to say, leave ${fix ? '"unmet"' : "the block"} out.`,
  ];
}

/** The question a person gets. */
export function unmetQuestion(criteria: string[], unmet: Unmet[]): string {
  return [
    `The change is there, and its author says ${unmet.length === 1 ? "one acceptance criterion is" : `${unmet.length} acceptance criteria are`} not fully met:`, "",
    ...unmet.flatMap(({ criterion, reason }) => [`${criterion}. ${withoutDecision(criteria[criterion - 1] ?? "")}`, "", `   Why: ${reason}`, ""]),
    `Accept ${unmet.length === 1 ? "it" : "them"} as ${unmet.length === 1 ? "it is" : "they are"}, or reply with what should happen instead.`,
  ].join("\n");
}

/** Where a person's decision starts in a criterion's text. */
const DECIDED = " [A person decided: ";
const withoutDecision = (criterion: string) => criterion.split(DECIDED)[0]!;

/**
 * The criteria after a person's decision: each one that was not met carries
 * what they decided, in their words (`reply`), or that it was accepted with
 * what the author said is missing. A later decision replaces an earlier one.
 */
export function decideUnmet(criteria: string[], unmet: Unmet[], reply?: string): string[] {
  return criteria.map((criterion, i) => {
    const open = unmet.find((item) => item.criterion === i + 1);
    if (!open) return criterion;
    return `${withoutDecision(criterion)}${DECIDED}${reply !== undefined ? cut(oneLine(reply), 1000) : `accepted as it is. Not met: ${open.reason}`}]`;
  });
}
