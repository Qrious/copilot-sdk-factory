import type { Goal } from "@cf/shared/types";

/**
 * Where an interactive session stands, for the conversation's reply box.
 * `working`: in a turn. `waiting`: it finished one and waits for a message.
 * `finishing`: the person is done and it delivers its work. Absent: no
 * session is open that a person talks with.
 */
export type Live = { state: "working" | "waiting" | "finishing"; stopping: boolean; queued: number; until?: string };

export function liveChat(goal: Pick<Goal, "status" | "chat">): Live | undefined {
  if (goal.status !== "running" || !goal.chat) return undefined;
  const chat = goal.chat;
  const queued = chat.inbox.length;
  if (chat.finish && queued === 0) return { state: "finishing", stopping: false, queued };
  // A message that is waiting to be taken means work is about to start, whatever the session last said.
  if (chat.waiting && queued === 0) return { state: "waiting", stopping: false, queued, ...(chat.until ? { until: chat.until } : {}) };
  return { state: "working", stopping: chat.stop === true, queued };
}
