import type { Assignment, ChatTake } from "@cf/shared";
import type { Broker } from "./broker.ts";

// An interactive session: after each turn it stays as it is and waits for the
// person's next message, so that an answer starts in seconds and the agent
// still knows everything it did. It ends when the person says they are done,
// when no message comes for a while, or when it has lasted as long as it may.

type Talking = Pick<Broker, "chat" | "event" | "flush">;

export interface ChatTurn {
  text: string;
  minutes: number;
  /** What the agent says at the end of this turn is the session's summary so far. */
  replaces: true;
}

export interface Chat {
  /** After a turn: the person's next message as the next turn, or nothing when the chat is over. */
  next(): Promise<ChatTurn | undefined>;
  /** During a turn: whether the person asked for it to be stopped. */
  stopped(): Promise<boolean>;
  /** Set once the chat has ended; the session then finishes as any other. */
  over: boolean;
}

/** What a session is told about working with a person who is there. */
export function chatSection(): string[] {
  return [
    "",
    "# You are working with a person, live",
    "",
    "This is a conversation. The person reads what you write as you write it and answers in the same session: after each of your turns you get their next message, and everything you did is still here.",
    "So work in steps they can follow. Do what the message asks, say briefly what you did and what you found, and stop: do not go on to things they did not ask for. When something is unclear or there is a real choice to make, ask and end your turn; the answer comes as the next message.",
    "Keep answers short. No long summary after every turn: the person has seen the turn. Commit your work as you go, so that nothing is lost when the conversation ends.",
    "When the person is done, the session ends by itself and what you committed goes to the pull request. Your last answer is what the pull request's reader sees as the summary.",
  ];
}

export function chat(assignment: Assignment, broker: Talking, startedAt = Date.now(), pollMs = 2000): Chat | undefined {
  const rule = assignment.interactive;
  if (!rule) return undefined;
  const lastsUntil = startedAt + rule.maxMinutes * 60_000;
  const state: Chat = {
    over: false,
    async next() {
      if (state.over) return undefined;
      const end = (why: string) => {
        state.over = true;
        broker.event("runner.chat", why);
        return undefined;
      };
      // What the agent just said should be on the board before the board says it waits.
      await broker.flush();
      const idleUntil = Date.now() + rule.idleMinutes * 60_000;
      let failures = 0;
      for (;;) {
        let said: ChatTake | undefined;
        try {
          said = await broker.chat(true);
          failures = 0;
        } catch {
          // The broker or the API may be restarting; a chat does not end on one failed question.
          if (++failures >= 30) return end("The session could not ask for your next message any more, so it delivers what it has and ends");
        }
        // A turn gets a session's usual time, less when the chat is nearly as long as it may be.
        if (said?.message) return { text: said.message, minutes: Math.max(3, Math.min(assignment.timeoutMinutes, Math.ceil((lastsUntil - Date.now()) / 60_000))), replaces: true as const };
        if (said?.finish) return end("You finished the chat; the session delivers what it has");
        if (Date.now() >= lastsUntil) return end(`The chat has lasted ${rule.maxMinutes} minutes, the longest it may (chat.maxMinutes); the session delivers what it has. Reply to go on in a new session`);
        if (Date.now() >= idleUntil) return end(`No message for ${rule.idleMinutes} minutes (chat.idleMinutes); the session delivers what it has and ends. Reply to go on in a new session`);
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
    async stopped() {
      if (state.over) return false;
      try {
        return (await broker.chat(false)).stop === true;
      } catch {
        return false;
      }
    },
  };
  return state;
}
