/**
 * What the factory can learn from what a person did after it: corrections
 * given more than once, AI review findings a person overruled or reviews that
 * missed something, why a person stepped in to a goal that ran by itself, and
 * the corrected goals as cases to test a change of prompt or rule against. A
 * pure function of goals and events; nothing extra is stored.
 */
import { CHAT_REASONS, chatReason, chatReasonLabel, fellShort, type ChatReason } from "./chat.ts";
import { RETRO_CATEGORIES, readRetro, retroShortfall, type Retro, type RetroCategory, type RetroKind } from "./retro.ts";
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
  /** Why the person opened a conversation on it, when the reason says the factory fell short. */
  steppedIn: string[];
  /** What each conversation on it was found to say about the factory, with the change the person made or had made: what a better first session would have delivered. */
  takeovers: Array<{ category: RetroCategory; wentWrong: string; fix: string; improve: string; files: string[]; patch: string }>;
}

/** One time a person opened a conversation on a goal that had run by itself. */
export interface StepIn {
  goalId: string;
  repoId: string;
  title: string;
  reason: ChatReason;
  at: string;
  /** The first thing the person said in it, when they said anything. */
  said?: string;
  /** How many messages the conversation took. */
  messages: number;
  /** Where the goal stands now. */
  outcome: string;
}

/** What the conversations say: how often a person had to step in, and why. */
export interface ChatLearning {
  /** Goals a person talked with a session on. */
  conversations: number;
  /** Of those, the goals that were a conversation from the start: a choice, not a rescue. */
  startedLive: number;
  /** Goals that ran by themselves and had at least one session: what stepping in is a share of. */
  ranAlone: number;
  /** Of those, the goals a person stepped in to. */
  steppedInGoals: number;
  /** Every reason, most given first; the ones never given too, with 0. */
  byReason: Array<{ reason: ChatReason; label: string; fellShort: boolean; count: number }>;
  /** Stepping in where the reason says the factory fell short, by repository, most first. */
  byRepo: Array<{ repoId: string; count: number }>;
  /** Newest first. */
  stepIns: StepIn[];
}

/** One conversation with a session, as it was read afterwards: what the factory was missing, and what was changed in it. */
export interface Takeover {
  goalId: string;
  repoId: string;
  title: string;
  at: string;
  /** Why the person said they stepped in, when they opened the conversation on a goal that ran by itself. */
  reason?: ChatReason;
  /** What a session that only read the conversation made of it. Absent when it gave no answer that could be read. */
  retro?: Retro;
  /** What was changed in the conversation. Absent when nothing was. */
  fix?: { files: Array<{ path: string; added: number; removed: number }>; fileCount: number; added: number; removed: number; patch: string; cut: boolean };
}

/** What the conversations were found to say, over all of them. */
export interface TakeoverLearning {
  /** Conversations that were read. */
  read: number;
  /** Every category, most found first; the ones never found too, with 0. */
  byCategory: Array<{ category: RetroCategory; label: string; hint: string; shortfall: boolean; count: number }>;
  /** What would have made a conversation unnecessary, newest first: one per conversation where the factory fell short. */
  improvements: Array<{ key: string; kind: RetroKind; text: string; category: RetroCategory; repoId: string; goalId: string; title: string }>;
  /** Newest first. */
  takeovers: Takeover[];
}

export interface Learning {
  suggestions: InstructionSuggestion[];
  review: ReviewLearning;
  chat: ChatLearning;
  takeovers: TakeoverLearning;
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

const isChatMessage = (e: SessionEvent) => e.type === "person.message" && e.data?.chat === true;

/**
 * Why people stepped in, from the `chat.opened` events and the messages that
 * followed each. A goal that was a conversation from the start is counted
 * apart: nobody had to come to its rescue.
 */
export function chatLearning(goals: Goal[], events: SessionEvent[]): ChatLearning {
  const eventsOf = byGoal(events);
  const stepIns: StepIn[] = [];
  let conversations = 0;
  let startedLive = 0;
  let ranAlone = 0;
  let steppedInGoals = 0;
  for (const goal of goals) {
    if (goal.reviewOnly) continue;
    const list = eventsOf.get(goal.id) ?? [];
    const openings = list.filter((e) => e.type === "chat.opened");
    const talked = openings.length > 0 || goal.interactive === true || list.some(isChatMessage);
    if (talked) conversations += 1;
    if (talked && openings.length === 0) startedLive += 1;
    if (openings.length > 0) steppedInGoals += 1;
    if ((!talked || openings.length > 0) && list.some((e) => e.type === "factory.started")) ranAlone += 1;
    openings.forEach((opening, index) => {
      const reason = chatReason(opening.data?.reason);
      if (!reason) return;
      const until = openings[index + 1]?.seq ?? Infinity;
      const said = list.filter((e) => isChatMessage(e) && e.seq > opening.seq && e.seq < until);
      const first = said[0]?.text.trim();
      stepIns.push({ goalId: goal.id, repoId: goal.repoId, title: goal.title, reason, at: opening.at, ...(first ? { said: first.slice(0, 300) } : {}), messages: said.length, outcome: goal.status });
    });
  }
  stepIns.sort((a, b) => b.at.localeCompare(a.at));
  const repos = new Map<string, number>();
  for (const step of stepIns) if (fellShort(step.reason)) repos.set(step.repoId, (repos.get(step.repoId) ?? 0) + 1);
  return {
    conversations, startedLive, ranAlone, steppedInGoals,
    byReason: CHAT_REASONS.map(({ id }, order) => ({ reason: id, label: chatReasonLabel(id), fellShort: fellShort(id), count: stepIns.filter((s) => s.reason === id).length, order }))
      .sort((a, b) => b.count - a.count || a.order - b.order)
      .map(({ order: _order, ...rest }) => rest),
    byRepo: [...repos].map(([repoId, count]) => ({ repoId, count })).sort((a, b) => b.count - a.count || a.repoId.localeCompare(b.repoId)),
    stepIns: stepIns.slice(0, 50),
  };
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** What a `runner.fix` event holds. It comes from a pod, so every field is read, none trusted. */
function readFix(event: SessionEvent): Takeover["fix"] {
  const listed = Array.isArray(event.data?.files) ? (event.data.files as unknown[]) : [];
  const files = listed.flatMap((file) => {
    const f = (typeof file === "object" && file !== null ? file : {}) as Record<string, unknown>;
    return typeof f.path === "string" && f.path ? [{ path: f.path.slice(0, 200), added: count(f.added), removed: count(f.removed) }] : [];
  }).slice(0, 30);
  if (files.length === 0) return undefined;
  return { files, fileCount: Math.max(files.length, count(event.data?.fileCount)), added: count(event.data?.added), removed: count(event.data?.removed), patch: event.text, cut: event.data?.cut === true };
}

/**
 * The conversations as they were read afterwards, from the `runner.fix` and
 * `runner.retro` events a session sends when a conversation ends. Both come
 * from a pod: they are shown, and nothing is decided from them.
 */
export function takeoverLearning(goals: Goal[], events: SessionEvent[]): TakeoverLearning {
  const eventsOf = byGoal(events);
  const takeovers: Takeover[] = [];
  for (const goal of goals) {
    if (goal.reviewOnly) continue;
    let reason: ChatReason | undefined;
    let fix: Takeover["fix"];
    let fixAt = "";
    const close = (at: string, retro?: Retro) => {
      if (retro || fix) takeovers.push({ goalId: goal.id, repoId: goal.repoId, title: goal.title, at, ...(reason ? { reason } : {}), ...(retro ? { retro } : {}), ...(fix ? { fix } : {}) });
      reason = undefined;
      fix = undefined;
    };
    for (const event of eventsOf.get(goal.id) ?? []) {
      if (event.type === "chat.opened") reason = chatReason(event.data?.reason);
      // A new session on the goal: a fix an earlier one kept and never classified stands by itself.
      if (event.type === "factory.started" && fix) close(fixAt);
      if (event.type === "runner.fix") {
        fix = readFix(event);
        fixAt = event.at;
      }
      if (event.type === "runner.retro") close(event.at, readRetro(event.text));
    }
    if (fix) close(fixAt);
  }
  takeovers.sort((a, b) => b.at.localeCompare(a.at));
  const read = takeovers.filter((t) => t.retro);
  return {
    read: read.length,
    byCategory: RETRO_CATEGORIES.map((c, order) => ({ category: c.id, label: c.label, hint: c.hint, shortfall: retroShortfall(c.id), count: read.filter((t) => t.retro!.category === c.id).length, order }))
      .sort((a, b) => b.count - a.count || a.order - b.order)
      .map(({ order: _order, ...rest }) => rest),
    improvements: read.filter((t) => retroShortfall(t.retro!.category) && t.retro!.improve.kind !== "none" && t.retro!.improve.text)
      .map((t) => ({ key: `${t.goalId}.${t.at}`, kind: t.retro!.improve.kind, text: t.retro!.improve.text, category: t.retro!.category, repoId: t.repoId, goalId: t.goalId, title: t.title })).slice(0, 30),
    takeovers: takeovers.slice(0, 50),
  };
}

/** The goals a person corrected, stepped in to because the factory fell short, or whose review they overruled: the cases a change of prompt or rule should do better on. */
export function evalCases(goals: Goal[], events: SessionEvent[]): EvalCase[] {
  const eventsOf = byGoal(events);
  const overruled = new Map(reviewLearning(goals, events).overruled.map((item) => [item.goalId, item.findings]));
  const steppedIn = new Map<string, string[]>();
  for (const step of chatLearning(goals, events).stepIns.toReversed()) if (fellShort(step.reason)) steppedIn.set(step.goalId, [...(steppedIn.get(step.goalId) ?? []), chatReasonLabel(step.reason)]);
  // A conversation that was read counts when it says the factory fell short; a person's own choice is no case.
  const taken = new Map<string, EvalCase["takeovers"]>();
  for (const t of takeoverLearning(goals, events).takeovers.toReversed()) {
    if (!t.retro || !retroShortfall(t.retro.category)) continue;
    taken.set(t.goalId, [...(taken.get(t.goalId) ?? []), { category: t.retro.category, wentWrong: t.retro.wentWrong, fix: t.retro.fix, improve: t.retro.improve.text, files: t.fix?.files.map((f) => f.path) ?? [], patch: t.fix?.patch ?? "" }]);
  }
  const cases: EvalCase[] = [];
  for (const goal of goals) {
    const said = corrections(eventsOf.get(goal.id) ?? []).map((e) => e.text.trim());
    const findings = (overruled.get(goal.id) ?? []).map((f) => `${f.class}: ${f.text}`);
    const reasons = steppedIn.get(goal.id) ?? [];
    const takeovers = taken.get(goal.id) ?? [];
    if (said.length === 0 && findings.length === 0 && reasons.length === 0 && takeovers.length === 0) continue;
    cases.push({
      goalId: goal.id, repoId: goal.repoId, title: goal.title, task: goal.description, branch: goal.branch, ...(goal.prUrl ? { prUrl: goal.prUrl } : {}),
      outcome: goal.status, corrections: said, overruledFindings: findings, steppedIn: reasons, takeovers,
    });
  }
  return cases;
}

export function learning(goals: Goal[], events: SessionEvent[], saved: SavedInstruction[], dismissed: string[] = []): Learning {
  return { suggestions: suggestInstructions(goals, events, saved, dismissed), review: reviewLearning(goals, events), chat: chatLearning(goals, events), takeovers: takeoverLearning(goals, events), evalCases: evalCases(goals, events).length };
}
