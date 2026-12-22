/**
 * Drafting a backlog item from a request someone sent you (an email, a chat
 * message): a session that only reads looks at the request and the code and
 * answers with a draft, a person edits and approves it on the board, and only
 * then is a work item made of it, by the control side.
 *
 * The draft is shaped for what the factory needs to build from it: what is
 * wanted and why, acceptance criteria that can each be checked, and what is
 * left out. All pure.
 */
import { lastJson } from "./plan.ts";

/** The work item as it will be created: plain text throughout. */
export interface DraftItem {
  title: string;
  /** What is wanted and why, in a few paragraphs. */
  description: string;
  /** Each one a statement that can be checked when the work is done. */
  acceptanceCriteria: string[];
  /** What this item does not cover. */
  outOfScope: string[];
}

/** Where a goal that drafts a work item stands. */
export interface GoalDraft {
  /** The request as it was pasted. */
  request: string;
  /** drafting: no draft yet or a new one is being made. ready: a draft waits for a person. created: the work item exists. */
  state: "drafting" | "ready" | "created";
  item?: DraftItem;
  /** What the request leaves open, for the person to answer or to pass on to whoever asked. */
  questions: string[];
  /** Why there is no usable draft, when the session gave none. */
  problem?: string;
  workItemId?: number;
  workItemUrl?: string;
}

export const DRAFT_LIMITS = { title: 120, description: 8000, item: 600, criteria: 20, outOfScope: 12, questions: 8 };

const list = (value: unknown, max: number): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[]).map((entry) => entry.replace(/\s+/g, " ").trim().slice(0, DRAFT_LIMITS.item)).filter(Boolean).slice(0, max)
    : undefined;

/** Checks an item's parts, whoever wrote them: the session, or the person who edited its draft. */
function readItem(value: Record<string, unknown>, who: string): { item?: DraftItem; problem?: string } {
  const title = typeof value.title === "string" ? value.title.replace(/\s+/g, " ").trim() : "";
  const description = typeof value.description === "string" ? value.description.trim() : "";
  const acceptanceCriteria = list(value.acceptanceCriteria ?? [], DRAFT_LIMITS.criteria);
  const outOfScope = list(value.outOfScope ?? [], DRAFT_LIMITS.outOfScope);
  if (title.length < 3 || title.length > DRAFT_LIMITS.title) return { problem: `${who} title must be 3 to ${DRAFT_LIMITS.title} characters` };
  if (description.length < 20 || description.length > DRAFT_LIMITS.description) return { problem: `${who} description must be 20 to ${DRAFT_LIMITS.description} characters` };
  if (!acceptanceCriteria || !outOfScope) return { problem: `${who} acceptance criteria and out-of-scope points must be lists of text` };
  if (acceptanceCriteria.length === 0) return { problem: `${who} item needs at least one acceptance criterion: without one nobody can tell when it is done` };
  return { item: { title, description, acceptanceCriteria, outOfScope } };
}

/** Reads a drafting session's answer: the item, and what it could not settle from the request. */
export function readDraft(text: string | undefined): { item?: DraftItem; questions: string[]; problem?: string } {
  if (!text?.trim()) return { questions: [], problem: "the session gave no answer" };
  const parsed = lastJson(text) as Record<string, unknown> | undefined;
  if (!parsed) return { questions: [], problem: "the session's answer has no JSON block" };
  const questions = list(parsed.questions ?? [], DRAFT_LIMITS.questions);
  if (!questions) return { questions: [], problem: "the draft's questions must be a list of text" };
  const read = readItem(parsed, "the draft's");
  return read.item ? { item: read.item, questions } : { questions, problem: read.problem };
}

/** Reads the item a person approved, as they edited it. Nothing else of the request is taken. */
export function readApproved(body: unknown): { item?: DraftItem; problem?: string } {
  if (typeof body !== "object" || body === null) return { problem: "Send the item to create" };
  return readItem(body as Record<string, unknown>, "The");
}

/** The shape a drafting session is asked to answer in. */
export const DRAFT_SHAPE = {
  title: "what is wanted, in a few words, as a backlog item is named",
  description: "what is wanted and why, for whom, in two to four short paragraphs; name the part of the code it concerns",
  acceptanceCriteria: ["one statement per line that can be checked when the work is done, in terms of what a user or caller sees"],
  outOfScope: ["what someone might expect of this item and it does not cover"],
  questions: ["what the request leaves open and the code cannot answer; empty when nothing is"],
};

/** A draft as text, for the conversation, and as the task a session builds once the item is started. */
export function draftText(item: DraftItem, questions: string[] = []): string {
  const lines = [item.title, "", item.description, "", "Acceptance criteria:", ...item.acceptanceCriteria.map((c) => `- ${c}`)];
  if (item.outOfScope.length > 0) lines.push("", "Out of scope:", ...item.outOfScope.map((o) => `- ${o}`));
  if (questions.length > 0) lines.push("", "Open questions:", ...questions.map((q) => `- ${q}`));
  return lines.join("\n");
}

/** A title for the draft's goal until there is a drafted one: the request's first line. */
export function requestTitle(request: string): string {
  const first = request.split("\n").map((line) => line.replace(/^(subject|onderwerp|re|fw|fwd)\s*:\s*/i, "").trim()).find((line) => line.length >= 3) ?? "Request";
  return first.length > 80 ? `${first.slice(0, 77).trimEnd()}...` : first;
}
