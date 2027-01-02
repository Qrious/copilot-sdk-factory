/**
 * A question an agent parks for a person in the middle of its work. The agent
 * ends a turn with a fenced `question` block; the runner sends it to the
 * board and waits a bounded time for the answer. All pure.
 */

import type { Unmet } from "./unmet.ts";

/** A goal's question for a person. */
export interface Question {
  text: string;
  at: string;
  /** Which of the goal's sessions asked. */
  session: number;
  /** How many questions that session has asked, this one included. */
  asked: number;
  answer?: string;
  answeredAt?: string;
  /** Set when it is about criteria the author could not fully meet: a person accepts them as they are, or replies. */
  unmet?: Unmet[];
  /** With `unmet`: a review follows when they are accepted. */
  review?: boolean;
}

const BLOCK = /```question[ \t]*\r?\n([\s\S]*?)```\s*$/;

/** The question a turn ended with, when it ended with one: a `question` block as the last thing said. */
export function questionIn(text: string | undefined): string | undefined {
  const found = BLOCK.exec((text ?? "").trimEnd());
  const question = found?.[1]?.trim();
  return question ? question.slice(0, 2000) : undefined;
}

/** What the agent is told about asking, as part of its instructions for the task. */
export function askingRule(max: number, waitMinutes: number): string[] {
  return [
    "# Asking the person",
    "",
    "If you reach a choice that only the person can make, and a wrong guess would waste the work, you may ask. End your turn with the question in a block like this, and nothing after it:",
    "",
    "```question",
    "Should the export include cancelled orders? The list shows them greyed out; the ticket does not say.",
    "```",
    "",
    `The person sees it on the board. An answer comes back as your next message, usually within ${waitMinutes} minute${waitMinutes === 1 ? "" : "s"}; when none comes you are told, and you finish what is certain and say in your summary what is open.`,
    `Ask only what the code and the task cannot answer, say what you would do by default, and commit your work first. You may ask ${max === 1 ? "once" : `${max} times`}; do not ask for permission to proceed or for a review.`,
  ];
}

const quoted = (text: string) => text.split("\n").map((line) => `> ${line}`).join("\n");

/** The next message to the agent: the person's answer, or that none came. */
export function answerPrompt(answer: string | undefined, waitedMinutes: number): string {
  return answer !== undefined
    ? ["The person answered your question:", "", quoted(answer), "", "Go on with the task from where you stopped. End with your summary as before."].join("\n")
    : [`No answer came in ${waitedMinutes} minute${waitedMinutes === 1 ? "" : "s"}. The question stays on the board, and a later session gets the answer.`, "", "Do not guess at it. Finish and commit what does not depend on the answer, leave the rest, and end with a summary that says what is done and what waits for the answer."].join("\n");
}
