/**
 * What the factory can learn from what a person did after it: corrections
 * given more than once, AI review findings a person overruled or reviews that
 * missed something, and the corrected goals as cases to test a change of
 * prompt or rule against. A pure function of goals and events; nothing extra
 * is stored.
 */
import type { Goal, SavedInstruction, SessionEvent } from "./types.ts";

/** A correction a person gave more than once in a repository: worth saving as an instruction. */
export interface InstructionSuggestion {
  /** Stable for the same group of corrections, to put a suggestion aside. */
  key: string;
  repoId: string;
  /** The newest wording, offered as the instruction's text. */
  text: string;
  /** Where it was said, newest first. */
  examples: Array<{ goalId: string; title: string; text: string; at: string }>;
}

export interface ReviewLearning {
  /** Goals whose change went through an AI review and whose pull request is closed. */
  reviewed: number;
  /** Merged while the review still had findings open: the person overruled the reviewer. */
  overruled: Array<{ goalId: string; title: string; findings: Array<{ class: string; text: string }> }>;
  /** Passed by the review, and corrected by a person afterwards: the reviewer missed it. */
  missed: Array<{ goalId: string; title: string; correction: string }>;
  /** Overruled findings by class, most first. */
  overruledByClass: Array<{ class: string; count: number }>;
}

/** A goal a person had to correct, as a case to test a prompt or rule change against. */
export interface EvalCase {
  goalId: string;
  repoId: string;
  title: string;
  /** The task as the first session got it. */
  task: string;
  branch: string;
  prUrl?: string;
  outcome: string;
  /** What the person said afterwards, in order: what a better first session would not have needed. */
  corrections: string[];
  /** Review findings the person merged past. */
  overruledFindings: string[];
}

export interface Learning {
  suggestions: InstructionSuggestion[];
  review: ReviewLearning;
  evalCases: number;
}

const STOP = new Set("the and for that this with you your from have has are was not but can will should please also just into when then than them they its it's dont don't use using make made need needs must add new all any one".split(" "));

/** A word without its ending, so that "writing" and "write", "tests" and "test" count as one. Crude on purpose. */
const stem = (word: string) => (word.length > 4 ? word.replace(/(ing|ed|es|s|e)$/, "") : word.length > 3 ? word.replace(/s$/, "") : word);

/** The words of a text that say what it is about. */
export function keywords(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[`*_>#]/g, " ").split(/[^a-z0-9.\-/]+/).map((w) => w.replace(/^[.\-/]+|[.\-/]+$/g, "")).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem));
}

/** How alike two texts are, from 0 to 1: the share of the shorter one's words the other has too. */
export function alike(a: Set<string>, b: Set<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < 3) return 0;
  let shared = 0;
  for (const word of small) if (large.has(word)) shared += 1;
  return shared / small.size;
}

const SAME = 0.6;

/** A person's own corrections: replies that are not an answer to something the factory or the agent asked. */
function corrections(events: SessionEvent[]): SessionEvent[] {
  return events.filter((e) => e.type === "person.message" && e.data?.answer !== true && e.text.trim().length >= 12);
}

function byGoal(events: SessionEvent[]): Map<string, SessionEvent[]> {
  const map = new Map<string, SessionEvent[]>();
  for (const event of events) {
    const list = map.get(event.goalId);
    if (list) list.push(event);
    else map.set(event.goalId, [event]);
  }
  for (const list of map.values()) list.sort((a, b) => a.seq - b.seq);
  return map;
}

/**
 * Corrections said in two or more goals of one repository, which no saved
 * instruction covers yet and which were not put aside.
 */
export function suggestInstructions(goals: Goal[], events: SessionEvent[], saved: SavedInstruction[], dismissed: string[] = []): InstructionSuggestion[] {
  const goalOf = new Map(goals.map((goal) => [goal.id, goal]));
  const said = corrections(events)
    .map((event) => ({ event, goal: goalOf.get(event.goalId), words: keywords(event.text) }))
    .filter((item): item is { event: SessionEvent; goal: Goal; words: Set<string> } => item.goal !== undefined)
    .sort((a, b) => b.event.at.localeCompare(a.event.at));
  const used = new Set<SessionEvent>();
  const suggestions: InstructionSuggestion[] = [];
  for (const first of said) {
    if (used.has(first.event)) continue;
    const group = said.filter((other) => !used.has(other.event) && other.goal.repoId === first.goal.repoId && (other === first || alike(first.words, other.words) >= SAME));
    // The same thing said twice on one goal is one stubborn task, not a pattern.
    if (new Set(group.map((item) => item.goal.id)).size < 2) continue;
    for (const item of group) used.add(item.event);
    const covered = saved.some((instruction) => instruction.repoId === first.goal.repoId && alike(first.words, keywords(instruction.text)) >= SAME);
    const key = `${first.goal.repoId}:${group.map((item) => `${item.goal.id}.${item.event.seq}`).sort()[0]}`;
    if (covered || dismissed.includes(key)) continue;
    suggestions.push({
      key, repoId: first.goal.repoId, text: first.event.text.trim().slice(0, 4000),
      examples: group.slice(0, 5).map((item) => ({ goalId: item.goal.id, title: item.goal.title, text: item.event.text.trim().slice(0, 300), at: item.event.at })),
    });
  }
  return suggestions.slice(0, 20);
}

/** What a person's later actions say about the AI reviews. */
export function reviewLearning(goals: Goal[], events: SessionEvent[]): ReviewLearning {
  const eventsOf = byGoal(events);
  const result: ReviewLearning = { reviewed: 0, overruled: [], missed: [], overruledByClass: [] };
  const classes = new Map<string, number>();
  for (const goal of goals) {
    if (!goal.review || (goal.status !== "merged" && goal.status !== "abandoned")) continue;
    result.reviewed += 1;
    const list = eventsOf.get(goal.id) ?? [];
    const open = goal.review.findings.filter((finding) => finding.answers.at(-1)?.kind !== "fixed" || goal.review!.state !== "passed");
    if (goal.status === "merged" && goal.review.state !== "passed" && open.length > 0) {
      result.overruled.push({ goalId: goal.id, title: goal.title, findings: open.map((f) => ({ class: f.class, text: f.text.slice(0, 300) })) });
      for (const finding of open) classes.set(finding.class, (classes.get(finding.class) ?? 0) + 1);
    }
    // A pass, and then a person (on the board, or in a pull request comment that was sent on) still had something to say.
    const passedAt = list.findLast((e) => e.type === "review.passed")?.seq;
    const after = passedAt === undefined ? undefined : list.find((e) => e.seq > passedAt && ((e.type === "person.message" && e.data?.answer !== true) || (e.type === "feedback.sent" && Number(e.data?.comments) > 0)));
    if (after) result.missed.push({ goalId: goal.id, title: goal.title, correction: after.text.trim().slice(0, 300) });
  }
  result.overruledByClass = [...classes].map(([name, count]) => ({ class: name, count })).sort((a, b) => b.count - a.count || a.class.localeCompare(b.class));
  return result;
}

/** The goals a person corrected, or whose review they overruled: the cases a change of prompt or rule should do better on. */
export function evalCases(goals: Goal[], events: SessionEvent[]): EvalCase[] {
  const eventsOf = byGoal(events);
  const overruled = new Map(reviewLearning(goals, events).overruled.map((item) => [item.goalId, item.findings]));
  const cases: EvalCase[] = [];
  for (const goal of goals) {
    const said = corrections(eventsOf.get(goal.id) ?? []).map((e) => e.text.trim());
    const findings = (overruled.get(goal.id) ?? []).map((f) => `${f.class}: ${f.text}`);
    if (said.length === 0 && findings.length === 0) continue;
    cases.push({
      goalId: goal.id, repoId: goal.repoId, title: goal.title, task: goal.description, branch: goal.branch, ...(goal.prUrl ? { prUrl: goal.prUrl } : {}),
      outcome: goal.status, corrections: said, overruledFindings: findings,
    });
  }
  return cases;
}

export function learning(goals: Goal[], events: SessionEvent[], saved: SavedInstruction[], dismissed: string[] = []): Learning {
  return { suggestions: suggestInstructions(goals, events, saved, dismissed), review: reviewLearning(goals, events), evalCases: evalCases(goals, events).length };
}
