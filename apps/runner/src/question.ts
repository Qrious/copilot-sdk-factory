import { answerPrompt, questionIn, type Assignment } from "@cf/shared";
import type { Broker } from "./broker.ts";

type Asking = Pick<Broker, "ask" | "answer" | "event" | "flush">;

/**
 * Parks a question on the board and waits for the person's answer, asking the
 * broker every few seconds, for at most `waitMinutes`. The session stays as
 * it is meanwhile: everything the agent knows is still there when the answer
 * comes.
 */
export async function askPerson(broker: Asking, question: string, waitMinutes: number, pollMs = 5000): Promise<string | undefined> {
  // What the agent said before the question should be on the board before the question is.
  await broker.flush();
  await broker.ask(question);
  const until = Date.now() + waitMinutes * 60_000;
  for (;;) {
    const answer = await broker.answer().catch(() => undefined);
    if (answer !== undefined) return answer;
    const left = until - Date.now();
    if (left <= 0) return undefined;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
}

/** What the session is asked next after a turn that ended with a question. */
export interface AfterQuestion {
  text: string;
  /** How long the agent gets for it. */
  minutes: number;
  /** What the agent says at the end of it is the session's summary, in place of the question. */
  replaces: true;
}

/**
 * Looks at what a turn ended with. A question is put to the person, within
 * what the session may ask and the time it has left; the answer, or word
 * that none came, is the agent's next message. Anything else: nothing.
 */
export function questions(assignment: Assignment, broker: Asking, startedAt = Date.now(), pollMs?: number): (said: string) => Promise<AfterQuestion | undefined> {
  let asked = 0;
  return async (said) => {
    const rule = assignment.questions;
    const question = questionIn(said);
    if (!rule || !question) return undefined;
    const left = () => assignment.timeoutMinutes - (Date.now() - startedAt) / 60_000;
    const next = (text: string): AfterQuestion => ({ text, minutes: Math.max(3, Math.floor(left())), replaces: true });
    if (asked >= rule.max) return next(`You have asked ${asked} question${asked === 1 ? "" : "s"}, which is all a session may ask. Decide this one yourself, say in your summary what you chose and why, and finish.`);
    asked += 1;
    // The answer has to leave time to act on it.
    const wait = Math.max(0, Math.min(rule.waitMinutes, Math.floor(left()) - 5));
    try {
      const answer = await askPerson(broker, question, wait, pollMs);
      broker.event("runner.question", answer !== undefined ? "The person answered; the session goes on" : `No answer in ${wait} minute${wait === 1 ? "" : "s"}; the session finishes what is certain and the question waits for the person`);
      return next(answerPrompt(answer, wait));
    } catch (error) {
      broker.event("runner.question", `The question could not be put to the person: ${error instanceof Error ? error.message : String(error)}`);
      return next("Your question could not be put to the person. Do not guess at it: finish and commit what does not depend on the answer, and end with a summary that says what is open.");
    }
  };
}
