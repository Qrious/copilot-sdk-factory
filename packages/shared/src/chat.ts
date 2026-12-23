// Why a person opened a conversation on a goal that ran by itself. Each time
// somebody steps in says something about where the factory falls short, so
// the reason is asked for with one click and kept with the goal's events.

export const CHAT_REASONS = [
  { id: "build_failed", label: "The build fails" },
  { id: "review_wrong", label: "The review is wrong" },
  { id: "wrong_approach", label: "Wrong approach" },
  { id: "quicker_together", label: "Quicker together" },
  { id: "exploring", label: "Just exploring" },
] as const;

export type ChatReason = (typeof CHAT_REASONS)[number]["id"];

/** The reasons that say the factory fell short. Working together because it is quicker, or looking around, says nothing against it. */
const SHORTFALLS: readonly ChatReason[] = ["build_failed", "review_wrong", "wrong_approach"];

export const fellShort = (reason: ChatReason): boolean => SHORTFALLS.includes(reason);

export function chatReason(value: unknown): ChatReason | undefined {
  return CHAT_REASONS.find((reason) => reason.id === value)?.id;
}

export function chatReasonLabel(id: ChatReason): string {
  return CHAT_REASONS.find((reason) => reason.id === id)!.label;
}

/** What the session is asked first when a person opens a conversation without a message of their own. */
export const CHAT_OPENING = "The person has opened a conversation about this task and is here now. Look at where the branch stands, say in a few lines what was done and what is open, change nothing yet, and end your turn: their message comes next.";
