import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assignment, ChatTake } from "@cf/shared";
import { chat, chatSection } from "../../../apps/runner/src/chat.ts";

const assignment = (over: Partial<Assignment> = {}): Assignment => ({
  goalId: "g1", title: "Add CSV export", description: "d", tier: "routine", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g1", gitPath: "/git/orders-api", path: "orders-api", alongside: [], commands: {}, model: "auto", timeoutMinutes: 45,
  commitName: "n", commitEmail: "e@example.invalid", interactive: { idleMinutes: 20, maxMinutes: 240 }, ...over,
});

/** A broker that answers each question about the chat with the next entry; an Error entry fails that call. */
function fakeBroker(answers: Array<ChatTake | Error>) {
  const log: string[] = [];
  return {
    log,
    chat: async (waiting: boolean) => {
      log.push(waiting ? "wait" : "turn");
      const next = answers.shift() ?? {};
      if (next instanceof Error) throw next;
      return next;
    },
    event: (type: string, text: string) => void log.push(`${type}:${text}`),
    flush: async () => void log.push("flush"),
  };
}

test("a session that is not interactive has no chat", () => {
  assert.equal(chat(assignment({ interactive: undefined }), fakeBroker([])), undefined);
});

test("chat: after a turn the session waits, and the person's message is the next turn", async () => {
  const broker = fakeBroker([{}, {}, { message: "Leave archived orders out." }]);
  const talk = chat(assignment(), broker, Date.now(), 1)!;
  assert.deepEqual(await talk.next(), { text: "Leave archived orders out.", minutes: 45, replaces: true });
  // What the agent said is on the board before the board says the session waits.
  assert.deepEqual(broker.log, ["flush", "wait", "wait", "wait"]);
  assert.equal(talk.over, false);
});

test("chat: when the person finishes, the chat is over and the session goes on to deliver", async () => {
  const broker = fakeBroker([{ finish: true }]);
  const talk = chat(assignment(), broker, Date.now(), 1)!;
  assert.equal(await talk.next(), undefined);
  assert.equal(talk.over, true);
  assert.match(broker.log.at(-1)!, /^runner\.chat:You finished the chat/);
  // Over is over: nothing more is asked.
  assert.equal(await talk.next(), undefined);
  assert.equal(await talk.stopped(), false);
  assert.equal(broker.log.filter((line) => line === "wait").length, 1);
});

test("chat: without a message for the idle time the session ends by itself, and says which setting that is", async () => {
  const broker = fakeBroker([]);
  const talk = chat(assignment({ interactive: { idleMinutes: 0, maxMinutes: 240 } }), broker, Date.now(), 1)!;
  assert.equal(await talk.next(), undefined);
  assert.equal(talk.over, true);
  assert.match(broker.log.at(-1)!, /No message for 0 minutes \(chat\.idleMinutes\)/);
});

test("chat: it ends when it has lasted as long as a chat may, however lively", async () => {
  const broker = fakeBroker([]);
  const talk = chat(assignment(), broker, Date.now() - 241 * 60_000, 1)!;
  assert.equal(await talk.next(), undefined);
  assert.match(broker.log.at(-1)!, /lasted 240 minutes, the longest it may \(chat\.maxMinutes\)/);
});

test("chat: a message that is there is taken even when the time is up", async () => {
  const talk = chat(assignment(), fakeBroker([{ message: "One more thing." }]), Date.now() - 241 * 60_000, 1)!;
  // Taken, with little time: the pod's own deadline is not far off.
  assert.deepEqual(await talk.next(), { text: "One more thing.", minutes: 3, replaces: true });
});

test("chat: one failed question to the broker does not end it", async () => {
  const broker = fakeBroker([new Error("the broker is restarting"), { message: "Still here." }]);
  const talk = chat(assignment(), broker, Date.now(), 1)!;
  assert.equal((await talk.next())?.text, "Still here.");
});

test("chat: in a turn the session learns whether the person stopped it, and a failed question is not a stop", async () => {
  const talk = chat(assignment(), fakeBroker([{}, { stop: true }, new Error("down")]), Date.now(), 1)!;
  assert.equal(await talk.stopped(), false);
  assert.equal(await talk.stopped(), true);
  assert.equal(await talk.stopped(), false);
});

test("what an interactive session is told: work in steps, ask and end the turn, commit as it goes", () => {
  const text = chatSection().join("\n");
  assert.match(text, /# You are working with a person, live/);
  assert.match(text, /ask and end your turn; the answer comes as the next message/);
  assert.match(text, /Commit your work as you go/);
  assert.ok(!text.includes("—"));
});
