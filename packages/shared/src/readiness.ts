/**
 * Whether a work item says enough for the factory to build from, read from
 * the item's own fields before any session looks at it. It is a first look,
 * by rule and not by a model: it tells a person what the item lacks while
 * they can still fix it, and it can send an item to the readiness check
 * (plan.workItems) instead of straight to a build. All pure.
 */
import { htmlToText } from "./html.ts";

/** ready: it states what done is. thin: it says what is wanted, not when it is done. vague: little more than a title. */
export type ReadinessLevel = "ready" | "thin" | "vague";

export interface Readiness {
  level: ReadinessLevel;
  /** The acceptance criteria the item states, one statement each. */
  criteria: string[];
  /** What it has and what it lacks, in a few words, most important first. */
  notes: string[];
}

export interface ReadinessItem {
  type: string;
  descriptionHtml?: string;
  acceptanceCriteriaHtml?: string;
  reproStepsHtml?: string;
}

const words = (text: string) => text.split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;

/** Acceptance criteria as separate statements: the list's items, or the lines when it is not a list. */
export function criteriaOf(html: string | undefined): string[] {
  if (!html) return [];
  return htmlToText(html).split("\n")
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((line) => words(line) >= 2)
    .map((line) => line.slice(0, 300))
    .slice(0, 20);
}

/** A description that says what is wanted takes about two sentences. */
const ENOUGH_WORDS = 20;

/**
 * A task under an item is often a title only, and that is fine when the item it belongs to says what done is:
 * a goal from the task gets the parent's fields as context.
 */
export function readiness(item: ReadinessItem, parent?: ReadinessItem): Readiness {
  const own = itemReadiness(item);
  if (own.level === "ready" || !parent) return own;
  const above = itemReadiness(parent);
  return above.level === "ready" ? { level: "ready", criteria: above.criteria, notes: above.notes.map((note) => `${note} on its ${parent.type}`) } : own;
}

function itemReadiness(item: ReadinessItem): Readiness {
  const criteria = criteriaOf(item.acceptanceCriteriaHtml);
  const described = words(htmlToText(item.descriptionHtml ?? ""));
  const repro = words(htmlToText(item.reproStepsHtml ?? ""));
  const has = criteria.length > 0 ? [`${criteria.length} acceptance ${criteria.length === 1 ? "criterion" : "criteria"}`] : [];
  if (/bug|defect|issue/i.test(item.type)) {
    // A bug is done when what it describes no longer happens: the steps say what that is.
    if (repro >= 6) return { level: "ready", criteria, notes: ["steps to reproduce", ...has] };
    if (criteria.length > 0) return { level: "ready", criteria, notes: [...has, "no steps to reproduce"] };
    return described >= ENOUGH_WORDS
      ? { level: "thin", criteria, notes: ["no steps to reproduce"] }
      : { level: "vague", criteria, notes: [described === 0 ? "no description" : "a short description", "no steps to reproduce"] };
  }
  if (criteria.length > 0) return { level: "ready", criteria, notes: has };
  return described >= ENOUGH_WORDS
    ? { level: "thin", criteria, notes: ["no acceptance criteria"] }
    : { level: "vague", criteria, notes: [described === 0 ? "no description" : "a short description", "no acceptance criteria"] };
}

/** For a badge and for the board's log: "Ready: 5 acceptance criteria", "Thin: no acceptance criteria". */
export function readinessText(result: Readiness): string {
  return `${result.level[0]!.toUpperCase()}${result.level.slice(1)}: ${result.notes.join(", ")}`;
}

/** Whether a goal from this item is checked by a plan session before it is built, for a `plan.workItems` setting. */
export function checkFirst(setting: "off" | "unready" | "always", level: ReadinessLevel): boolean {
  return setting === "always" || (setting === "unready" && level !== "ready");
}
