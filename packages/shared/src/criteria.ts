/**
 * Whether a change does what its task calls done: each acceptance criterion
 * with what the reviewers found about it. All pure. The criteria come from
 * the goal (`acceptanceCriteria`), never from a review session: a reviewer
 * answers by number.
 */
import type { Plan } from "./plan.ts";

/** From best to worst: when two reviewers differ, the worse one counts. */
export const CRITERION_STATUS = ["met", "unsure", "not_met"] as const;
export type CriterionStatus = (typeof CRITERION_STATUS)[number];
export const CRITERION_LABEL: Record<CriterionStatus, string> = { met: "Met", unsure: "Check this yourself", not_met: "Not met" };

/** What a reviewer answers about one criterion, by its number from 1. */
export interface CriterionAnswer {
  number: number;
  status: CriterionStatus;
  evidence: string;
}

/** A criterion and what came out of the last review, as kept on the goal. */
export interface CriterionResult {
  text: string;
  status: CriterionStatus;
  /** What shows it, what could not be checked, or what is missing. */
  note: string;
}

/** The longest a finding may be. The reviewer is told a little less (`FINDING_ASKED`), and what is longer is marked as cut. */
export const FINDING_LIMIT = 1500;
export const FINDING_ASKED = 1000;
/** The text, or its start with a mark that says the rest is gone. */
export const cut = (text: string, limit = FINDING_LIMIT) => (text.length <= limit ? text : `${text.slice(0, limit - 8).trimEnd()} … (cut)`);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const oneLine = (text: unknown) => String(text ?? "").split(/\s+/).join(" ").trim();

/** What done means for a goal: what the readiness check settled on, otherwise what its work item states itself. */
export function acceptanceCriteria(goal: { plan?: Pick<Plan, "criteria">; criteria?: string[] }): string[] {
  return goal.plan?.criteria?.length ? goal.plan.criteria : goal.criteria ?? [];
}

/** What is wrong with a reviewer's answer about `count` criteria. Each one needs exactly one status. */
export function criteriaProblems(value: unknown, count: number): string[] {
  if (count === 0) return [];
  if (!Array.isArray(value) || value.some((item) => !isObject(item) || !Number.isInteger(item.number) || typeof item.evidence !== "string" || !CRITERION_STATUS.includes(item.status as CriterionStatus))) {
    return ["criteria must be a list of { number, status, evidence } with status met, unsure or not_met"];
  }
  const numbers = value.map((item) => (item as CriterionAnswer).number);
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((number) => numbers.filter((n) => n === number).length !== 1);
  return missing.length > 0 ? [`criteria needs one status for criterion ${missing.join(", ")}`] : [];
}

/** Each criterion with the worst status any reviewer gave it, and that reviewer's reason. */
export function criteriaResults(criteria: string[], answers: Array<CriterionAnswer[] | undefined>): CriterionResult[] {
  return criteria.flatMap((text, i) => {
    const given = answers.flatMap((list) => (list ?? []).filter((answer) => answer.number === i + 1));
    const worst = given.toSorted((a, b) => CRITERION_STATUS.indexOf(b.status) - CRITERION_STATUS.indexOf(a.status))[0];
    return worst ? [{ text, status: worst.status, note: cut(oneLine(worst.evidence), FINDING_LIMIT - 200) }] : [];
  });
}

/** How a finding about a criterion starts, which is also how one from an earlier round is known again. */
const opening = (text: string) => `Not met: "${oneLine(text).slice(0, 160)}"`;

/** The findings for the author: one for each criterion that is not met, unless one about it is still open. */
export function criterionFindings(results: CriterionResult[], open: Array<{ class: string; text: string }>): Array<{ class: string; text: string }> {
  return results
    .filter((result) => result.status === "not_met" && !open.some((finding) => finding.class === "criterion" && finding.text.startsWith(opening(result.text))))
    .map((result) => ({ class: "criterion", text: cut(`${opening(result.text)}. ${result.note}`) }));
}

/** What this round says about the criterion an earlier finding is about, when that is still not met. */
export function criterionNote(finding: { class: string; text: string }, results: CriterionResult[]): string | undefined {
  return finding.class === "criterion" ? results.find((result) => result.status === "not_met" && finding.text.startsWith(opening(result.text)))?.note : undefined;
}

/** In a few words: "6 of 8 met, 1 to check yourself, 1 not met". */
export function criteriaSummary(results: CriterionResult[]): string {
  const count = (status: CriterionStatus) => results.filter((result) => result.status === status).length;
  return [`${count("met")} of ${results.length} met`, ...(count("unsure") ? [`${count("unsure")} to check yourself`] : []), ...(count("not_met") ? [`${count("not_met")} not met`] : [])].join(", ");
}
