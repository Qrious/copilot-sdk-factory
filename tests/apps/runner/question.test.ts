import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { askPerson, questions } from "../../../apps/runner/src/question.ts";

const assignment = (over: Partial<Assignment> = {}): Assignment => ({
  goalId: "g1", title: "Add CSV export", description: "d", tier: "routine", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g1", gitPath: "/git/orders-api", path: "orders-api", alongside: [], commands: {}, model: "auto", timeoutMinutes: 45,
  commitName: "n", commitEmail: "e@example.invalid", questions: { max: 1, waitMinutes: 1 }, ...over,
});

/** A broker that answers after a number of polls, or never. */
function fakeBroker(answerAfter: number | undefined, failAsk = false) {
  const log: string[] = [];
  let polls = 0;
  return {
    log,
    ask: async (text: string) => {
      if (failAsk) throw new Error("the board refused it");
      log.push(`ask:${text}`);
    },
    answer: async () => (answerAfter !== undefined && ++polls > answerAfter ? "Leave them out." : undefined),
    event: (type: string, text: string) => void log.push(`${type}:${text}`),
    flush: async () => void log.push("flush"),
  };
}

test("asking a person: what was said is sent first, then the question, and the answer is waited for", async () => {
  const broker = fakeBroker(2);
  assert.equal(await askPerson(broker, "Include cancelled orders?", 1, 5), "Leave them out.");
  assert.deepEqual(broker.log, ["flush", "ask:Include cancelled orders?"]);
  assert.equal(await askPerson(fakeBroker(undefined), "Anyone?", 0, 5), undefined, "no waiting: the question is parked at once");
});

test("a turn that ends with a question: the answer is the next message and its reply becomes the summary", async () => {
  const broker = fakeBroker(1);
  const after = questions(assignment(), broker, Date.now(), 5);
  assert.equal(await after("All done, nothing to ask."), undefined);
  const next = await after("Did the list.\n\n```question\nInclude cancelled orders?\n```");
  assert.match(next!.text, /> Leave them out\./);
  assert.equal(next!.replaces, true);
  assert.ok(next!.minutes >= 3 && next!.minutes <= 45);
  // One question is all this session may ask: the next one is not sent.
  const second = await after("```question\nAnd refunded ones?\n```");
  assert.match(second!.text, /Decide this one yourself/);
  assert.equal(broker.log.filter((line) => line.startsWith("ask:")).length, 1);
});

test("a turn that ends with a question: off without the setting, and a question that cannot be sent is not guessed at", async () => {
  assert.equal(await questions(assignment({ questions: undefined }), fakeBroker(0))("```question\nMay I?\n```"), undefined);
  const refused = await questions(assignment(), fakeBroker(0, true), Date.now(), 5)("```question\nMay I?\n```");
  assert.match(refused!.text, /could not be put to the person/);
  // With little time left there is no waiting: the agent is told to finish what is certain.
  const late = await questions(assignment({ timeoutMinutes: 4 }), fakeBroker(undefined), Date.now(), 5)("```question\nMay I?\n```");
  assert.match(late!.text, /No answer came in 0 minutes/);
});
