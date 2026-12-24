import { CHAT_OPENING, PATCH_CHARS, keptFix, retroPrompt, type Assignment, type ChatTurn, type KeptFix } from "@cf/shared";
import { git } from "./git.ts";

// When a person has worked with a session, the factory wants to know what it
// was missing. The runner keeps what was said and what was changed, and after
// the session a separate one that only reads (a small model will do) says
// what would have let the task run by itself. Both go to the board as events;
// they are read there and decide nothing.

/** One run of the classifier: a fresh session that reads the prompt and answers. */
export type Classifier = (prompt: string, minutes: number) => Promise<string>;

type Telling = { event(type: string, text: string, data?: Record<string, unknown>): void };

/** How much of a diff the classifier reads. The board keeps less (PATCH_CHARS). */
const PROMPT_PATCH_CHARS = 12_000;
const MINUTES = 2;

/**
 * What changed in the workspace since `from`: what is committed since, and
 * what is not committed yet. New files count too, so they are made known to
 * git first (without their content, which changes nothing a later commit does).
 */
export async function changeSince(workspace: string, from: string): Promise<KeptFix | undefined> {
  try {
    await git(workspace, ["add", "--intent-to-add", "--all"]);
    const stat = await git(workspace, ["diff", "--numstat", from]);
    const patch = await git(workspace, ["diff", "--no-color", from]);
    return keptFix(stat.stdout, patch.stdout, PROMPT_PATCH_CHARS);
  } catch {
    // No fix to show is not a reason to stop a session that is about to deliver.
    return undefined;
  }
}

export interface Takeover {
  /** What the agent said at the end of a turn. */
  agent(text: string): void;
  /** What the person wrote next. */
  person(text: string): void;
  /** The conversation is over: what was changed in it is kept, as the workspace stands now. */
  close(workspace: string, from: string): Promise<void>;
  /** Sends the fix and the classifier's answer to the board. A conversation the person said nothing in is not one. */
  report(broker: Telling, ask: Classifier): Promise<void>;
  turns: ChatTurn[];
}

/** The conversation of an interactive session, for the factory to learn from; undefined when it does not ask for that. */
export function takeover(assignment: Assignment, changed: (workspace: string, from: string) => Promise<KeptFix | undefined> = changeSince): Takeover | undefined {
  if (!assignment.retro || !assignment.interactive) return undefined;
  const turns: ChatTurn[] = [];
  // A conversation a person opened starts with what they wrote then; the stock opening is the factory's, not theirs.
  const first = assignment.followUp?.message;
  if (first && first !== CHAT_OPENING) turns.push({ role: "person", text: first });
  let fix: KeptFix | undefined;
  let closed = false;
  return {
    turns,
    agent(text) {
      if (text.trim()) turns.push({ role: "agent", text: text.trim() });
    },
    person(text) {
      if (text.trim()) turns.push({ role: "person", text: text.trim() });
    },
    async close(workspace, from) {
      if (closed) return;
      closed = true;
      fix = await changed(workspace, from);
    },
    async report(broker, ask) {
      if (!turns.some((turn) => turn.role === "person")) return;
      if (fix && fix.files.length > 0) {
        broker.event("runner.fix", fix.patch.slice(0, PATCH_CHARS), {
          files: fix.files.slice(0, 30).map((file) => ({ ...file, path: file.path.slice(0, 160) })), fileCount: fix.files.length,
          added: fix.added, removed: fix.removed, cut: fix.cut || fix.patch.length > PATCH_CHARS,
        });
      }
      try {
        const answer = await ask(retroPrompt(assignment, assignment.followUp?.history ?? [], turns, fix), MINUTES);
        // The answer ends with its JSON block, so the end is what is kept.
        broker.event("runner.retro", answer.slice(-3900));
      } catch (error) {
        broker.event("runner.retro", `Not classified: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
      }
    },
  };
}
