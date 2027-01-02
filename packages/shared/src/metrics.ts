import type { Goal, SessionEvent } from "./types.ts";

/**
 * The factory's metrics, computed from what it already records: goals and
 * their events. Everything here is a pure function of those, so it can be
 * tested and recomputed; nothing is stored twice.
 *
 * The questions they answer, in the dark-factory sense:
 * - Speed: how long from a goal to a merged pull request, and where the time goes
 *   (waiting in the queue, the agent working, waiting on a person to review).
 * - Quality: how many goals end merged rather than abandoned, failed or stopped.
 * - Autonomy: how often a person had to step in (follow-ups, refusals).
 * - Cost: tokens and cost reported by the model calls.
 */

export interface WeekMetrics {
  /** Monday of the week (UTC), YYYY-MM-DD. */
  week: string;
  merged: number;
  /** Pull requests opened that week (first time per goal). */
  opened: number;
  /** Median hours from goal to its first pull request, for PRs opened that week. */
  medianToPrHours?: number;
  /** Median hours a pull request waited until merged, for merges that week. */
  medianReviewHours?: number;
  /** The merges of that week by how much of a person they took (see `Autonomy`). */
  alone: number;
  assisted: number;
  steppedIn: number;
}

/**
 * How much of a person the merged goals took. `alone`: from start to merged
 * pull request nobody wrote to a session. `assisted`: a person only answered
 * what the factory asked (a question, a plan to accept). `steppedIn`: a person
 * replied, sent a pull request comment on, or talked with a session.
 */
export interface Autonomy {
  alone: number;
  assisted: number;
  steppedIn: number;
  /** `alone` as a share of the merged goals; absent with no merges. */
  share?: number;
}

export type AutonomyLevel = "alone" | "assisted" | "steppedIn";

/** What a goal's events and the goal itself say about how much of a person it took. */
export function autonomyLevel(goal: Pick<Goal, "interactive">, events: Array<Pick<SessionEvent, "type" | "data">>): AutonomyLevel {
  let answered = false;
  for (const e of events) {
    // What the factory asked for: an answer to a question (here or on the work item), a plan accepted, more budget allowed.
    if ((e.type === "person.message" && e.data?.answer === true) || e.type === "plan.accepted" || e.type === "question.accepted" || e.type === "budget.allowed" || e.type === "workitem.asked" || e.type === "workitem.reread") answered = true;
    else if (e.type === "person.message" || e.type === "chat.opened" || e.type === "person.chat" || e.type === "feedback.sent") return "steppedIn";
  }
  // A conversation from the start, even one the person never wrote in: it was not asked to run alone.
  if (goal.interactive) return "steppedIn";
  return answered ? "assisted" : "alone";
}

export interface RepoMetrics {
  repoId: string;
  goals: number;
  merged: number;
  failed: number;
  medianLeadHours?: number;
  followUps: number;
}

export interface Metrics {
  from: string;
  to: string;
  weeks: number;
  /** Goals that ended in the period, by how they ended; plus what is still going. */
  outcomes: { merged: number; abandoned: number; failed: number; noChanges: number; stopped: number; inReview: number; active: number };
  kpis: {
    merged: number;
    /** Median hours from goal to merged pull request. */
    medianLeadHours?: number;
    /** Median hours a pull request waited for its merge. */
    medianReviewHours?: number;
    /** Median minutes of agent work per session. */
    medianSessionMinutes?: number;
    /** Follow-ups per merged pull request: how often a person had to step in. */
    followUpsPerMerged?: number;
    /** Share of merged goals that needed no follow-up. */
    firstPassShare?: number;
    /** Share of sessions that failed. */
    failedSessionShare?: number;
    /** Permission refusals per session. */
    refusalsPerSession?: number;
    /** Total tokens (input + output) and cost reported by the model calls. */
    tokens: number;
    cost?: number;
    /** Tokens per goal that had a session in the period. */
    tokensPerGoal?: number;
  };
  /** The goals merged in the period, by how much of a person they took. */
  autonomy: Autonomy;
  /** Hours, summed over the period: where goal time went. */
  time: { queuedHours: number; agentHours: number; reviewHours: number };
  weekly: WeekMetrics[];
  repos: RepoMetrics[];
  failures: Array<{ cause: string; count: number }>;
  sessions: number;
  followUps: number;
}

const HOUR = 3_600_000;
const OUTCOME = /^factory\.(pr_open|no_changes|failed|stopped)$/;
/** How a review session ended. */
const REVIEWED = /^review\.(passed|held|changes_requested)$/;

export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Monday (UTC) of the week a moment falls in. */
export function weekOf(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

/** Groups a failure summary into a cause a person can act on. */
export function failureCause(summary: string): string {
  const s = summary.toLowerCase();
  if (/conflict with|do not apply to/.test(s)) return "Changes conflict with the target branch";
  if (/disappeared|ended without reporting/.test(s)) return "Session pod ended without a result";
  if (/could not start the session pod/.test(s)) return "Session pod could not start";
  if (/minute limit|timed out|timeout/.test(s)) return "Session ran out of time";
  if (/rejected the access token|bad credentials|authentication failed/.test(s)) return "Credentials rejected";
  if (/no pull request was opened/.test(s)) return "Pull request could not be opened";
  if (/stop trigger|paused/.test(s)) return "Paused";
  return "Other";
}

const round = (value: number | undefined, digits = 1) => (value === undefined ? undefined : Math.round(value * 10 ** digits) / 10 ** digits);

export function computeMetrics(goals: Goal[], events: SessionEvent[], now = new Date(), weeks = 8): Metrics {
  // A request that only became a work item is not a task the factory built: it is counted nowhere.
  goals = goals.filter((goal) => goal.source !== "request" && goal.source !== "review");
  const to = now.getTime();
  const firstWeek = new Date(`${weekOf(new Date(to - (weeks - 1) * 7 * 24 * HOUR).toISOString())}T00:00:00Z`).getTime();
  const inPeriod = (iso: string) => Date.parse(iso) >= firstWeek && Date.parse(iso) <= to;
  const byGoal = new Map<string, SessionEvent[]>();
  for (const event of events) byGoal.set(event.goalId, [...(byGoal.get(event.goalId) ?? []), event]);
  for (const list of byGoal.values()) list.sort((a, b) => a.seq - b.seq);

  const weekly = new Map<string, { merged: number; opened: number; toPr: number[]; review: number[]; alone: number; assisted: number; steppedIn: number }>();
  for (let w = 0; w < weeks; w++) weekly.set(new Date(firstWeek + w * 7 * 24 * HOUR).toISOString().slice(0, 10), { merged: 0, opened: 0, toPr: [], review: [], alone: 0, assisted: 0, steppedIn: 0 });
  const autonomy: Autonomy = { alone: 0, assisted: 0, steppedIn: 0 };
  const bucket = (iso: string) => weekly.get(weekOf(iso));

  const lead: number[] = [];
  const review: number[] = [];
  const sessionMinutes: number[] = [];
  const time = { queuedHours: 0, agentHours: 0, reviewHours: 0 };
  const failures = new Map<string, number>();
  const repos = new Map<string, { goals: number; merged: number; failed: number; lead: number[]; followUps: number }>();
  let sessions = 0;
  let failedSessions = 0;
  let refusals = 0;
  let followUps = 0;
  let followUpsOnMerged = 0;
  let firstPass = 0;
  let merged = 0;
  let tokens = 0;
  let cost = 0;
  let costSeen = false;
  const goalsWithSessions = new Set<string>();
  const outcomes = { merged: 0, abandoned: 0, failed: 0, noChanges: 0, stopped: 0, inReview: 0, active: 0 };

  for (const goal of goals) {
    const list = byGoal.get(goal.id) ?? [];
    const touched = list.some((e) => inPeriod(e.at)) || inPeriod(goal.createdAt);
    if (!touched) continue;
    const repo = repos.get(goal.repoId) ?? { goals: 0, merged: 0, failed: 0, lead: [], followUps: 0 };
    repos.set(goal.repoId, repo);
    repo.goals += 1;

    let waitingSince: number | undefined = Date.parse(goal.createdAt);
    let sessionStart: number | undefined;
    let prOpenedAt: number | undefined;
    let firstPrAt: number | undefined;
    let goalFollowUps = 0;
    for (const e of list) {
      const at = Date.parse(e.at);
      const counts = inPeriod(e.at);
      // An answer to a question the factory or the agent asked is not a follow-up: nothing had gone wrong.
      if (e.type === "person.message" && e.data?.answer === true) continue;
      // A message in a conversation is a turn of it, not a follow-up: the session was open and waiting for it.
      // Opening a conversation on a goal that ran by itself is one, however many messages it then takes.
      if (e.type === "person.message" && e.data?.chat === true) continue;
      if (e.type === "person.message" || e.type === "chat.opened") {
        goalFollowUps += 1;
        if (counts) followUps += 1;
        if (prOpenedAt !== undefined && counts) time.reviewHours += (at - prOpenedAt) / HOUR;
        prOpenedAt = undefined;
        waitingSince = at;
      } else if (e.type === "factory.started") {
        if (waitingSince !== undefined && counts) time.queuedHours += (at - waitingSince) / HOUR;
        waitingSince = undefined;
        sessionStart = at;
        if (counts) {
          sessions += 1;
          goalsWithSessions.add(goal.id);
        }
      } else if (OUTCOME.test(e.type) && sessionStart !== undefined) {
        if (counts) {
          time.agentHours += (at - sessionStart) / HOUR;
          sessionMinutes.push((at - sessionStart) / 60_000);
          if (e.type === "factory.failed") {
            failedSessions += 1;
            failures.set(failureCause(e.text), (failures.get(failureCause(e.text)) ?? 0) + 1);
          }
        }
        sessionStart = undefined;
        if (e.type === "factory.pr_open") {
          prOpenedAt = at;
          if (firstPrAt === undefined) {
            firstPrAt = at;
            if (counts) {
              const w = bucket(e.at);
              if (w) {
                w.opened += 1;
                w.toPr.push((at - Date.parse(goal.createdAt)) / HOUR);
              }
            }
          }
        }
      } else if (e.type === "review.queued") {
        // The change goes to a review session first: nobody is waiting on a person yet.
        prOpenedAt = undefined;
        waitingSince = at;
      } else if (REVIEWED.test(e.type)) {
        // A review session ended. Its time is agent time; what comes next is the author again, or a person.
        if (sessionStart !== undefined && counts) {
          time.agentHours += (at - sessionStart) / HOUR;
          sessionMinutes.push((at - sessionStart) / 60_000);
        }
        sessionStart = undefined;
        if (e.type === "review.changes_requested") waitingSince = at;
        else prOpenedAt = at;
      } else if (e.type === "factory.failed" && counts) {
        // A failure outside a session (the pod could not start).
        failedSessions += 1;
        failures.set(failureCause(e.text), (failures.get(failureCause(e.text)) ?? 0) + 1);
      } else if ((e.type === "factory.merged" || e.type === "factory.abandoned") && prOpenedAt !== undefined) {
        if (counts) {
          time.reviewHours += (at - prOpenedAt) / HOUR;
          if (e.type === "factory.merged") {
            review.push((at - prOpenedAt) / HOUR);
            const w = bucket(e.at);
            if (w) {
              w.merged += 1;
              w.review.push((at - prOpenedAt) / HOUR);
            }
          }
        }
        prOpenedAt = undefined;
      } else if (e.type === "permission.deny" && counts) {
        refusals += 1;
      } else if (e.type === "assistant.usage" && counts && e.data) {
        const n = (key: string) => (typeof e.data?.[key] === "number" ? (e.data[key] as number) : 0);
        tokens += n("inputTokens") + n("outputTokens");
        if (typeof e.data.cost === "number") {
          cost += e.data.cost;
          costSeen = true;
        }
      }
    }
    // Still waiting on review at the end of the period.
    if (prOpenedAt !== undefined && goal.status === "pr_open") time.reviewHours += (to - Math.max(prOpenedAt, firstWeek)) / HOUR;

    const mergedEvent = list.find((e) => e.type === "factory.merged");
    repo.followUps += goalFollowUps;
    if (mergedEvent && inPeriod(mergedEvent.at)) {
      merged += 1;
      repo.merged += 1;
      const hours = (Date.parse(mergedEvent.at) - Date.parse(goal.createdAt)) / HOUR;
      lead.push(hours);
      repo.lead.push(hours);
      followUpsOnMerged += goalFollowUps;
      if (goalFollowUps === 0) firstPass += 1;
      // What it took of a person, up to the merge.
      const level = autonomyLevel(goal, list.filter((e) => e.seq < mergedEvent.seq));
      autonomy[level] += 1;
      const week = bucket(mergedEvent.at);
      if (week) week[level] += 1;
    }
    if (goal.status === "failed") repo.failed += 1;

    const key = { merged: "merged", abandoned: "abandoned", failed: "failed", no_changes: "noChanges", stopped: "stopped", pr_open: "inReview", running: "active", queued: "active", waiting: "active", drafted: "active" } as const;
    outcomes[key[goal.status]] += 1;
  }

  return {
    from: new Date(firstWeek).toISOString(),
    to: now.toISOString(),
    weeks,
    outcomes,
    kpis: {
      merged,
      medianLeadHours: round(median(lead)),
      medianReviewHours: round(median(review)),
      medianSessionMinutes: round(median(sessionMinutes)),
      followUpsPerMerged: merged ? round(followUpsOnMerged / merged, 2) : undefined,
      firstPassShare: merged ? round(firstPass / merged, 3) : undefined,
      failedSessionShare: sessions ? round(failedSessions / sessions, 3) : undefined,
      refusalsPerSession: sessions ? round(refusals / sessions, 2) : undefined,
      tokens,
      ...(costSeen ? { cost: round(cost, 2) } : {}),
      tokensPerGoal: goalsWithSessions.size && tokens ? Math.round(tokens / goalsWithSessions.size) : undefined,
    },
    autonomy: { ...autonomy, ...(merged ? { share: round(autonomy.alone / merged, 3) } : {}) },
    time: { queuedHours: round(time.queuedHours)!, agentHours: round(time.agentHours)!, reviewHours: round(time.reviewHours)! },
    weekly: [...weekly.entries()].map(([week, w]) => ({
      week, merged: w.merged, opened: w.opened, alone: w.alone, assisted: w.assisted, steppedIn: w.steppedIn,
      ...(w.toPr.length ? { medianToPrHours: round(median(w.toPr)) } : {}),
      ...(w.review.length ? { medianReviewHours: round(median(w.review)) } : {}),
    })),
    repos: [...repos.entries()].map(([repoId, r]) => ({ repoId, goals: r.goals, merged: r.merged, failed: r.failed, followUps: r.followUps, ...(r.lead.length ? { medianLeadHours: round(median(r.lead)) } : {}) }))
      .sort((a, b) => b.goals - a.goals || a.repoId.localeCompare(b.repoId)),
    failures: [...failures.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count),
    sessions,
    followUps,
  };
}
