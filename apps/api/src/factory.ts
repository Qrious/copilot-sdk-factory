import { createHash, randomBytes } from "node:crypto";
import {
  FINAL_STATUSES,
  HttpError, chooseNewTests, newTestsOpen, waivedTests, decideUnmet, readUnmet, unmetQuestion, kindText, kindSecond, acceptanceCriteria, criteriaOf, criteriaResults, criteriaSummary, CRITERION_LABEL, minorGaps, designAssignment, designChecks, designText, designWanted, readDesign, kindWaits, readKind, readiness, readinessText, checkFirst, sameStanding, DISMISS_REASON_LIMIT, type PrStanding, type ReadinessLevel, QUESTION_LIMIT, ownComment, CHAT_REASONS, CHAT_OPENING, chatReason, chatReasonLabel, NEW_PLAN, readStart, startText, conflictMessage, branchesFor, targetFor, dockerFor, usableBranch, readDraft, readApproved, draftText, requestTitle, overBudget, openspecFor, changeId, changeFiles, continueMessage, intakeTarget, writeBackComment, NO_FEEDBACK, REVIEW_RULE, planOn, planText, readPlan, branchName, buildToFix, feedbackLine, feedbackMessage, newComments, branchPatternProblem, findRepo, htmlToText, judge, log, needsSecond, offeredModels, protectedPath, reportMismatch, reviewComment, chosenComment, reviewOn, reviewMinutes, reviewSessionMinutes, signSessionToken, verdictProblems,
  type DesignReview, type BranchSource, type StartChoice, type DraftItem, type FindingAnswer, type Review, type ReviewFinding, type ReviewPolicy, type ReviewReport, type Verdict, type VerifiedChange, type GoalFeedback, type ChatTake, type Plan, type PrBuild, type PrComment, type PrFeedback, type Budget, type FactoryConfig, type FactoryStatus, type Goal, type GoalForSession, type NewSessionEvent,
  type ChatTurn, type Ticket, type GoalOpenSpec, type PullRequestState, type RepoConfig, type SavedInstruction, type SessionEvent, type TicketDetail,
} from "@cf/shared";
import { addUsage, budgetFrom } from "@cf/shared/usage";
import type { Launcher } from "./launcher.ts";
import type { Store } from "./store.ts";

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent } | { kind: "factory"; status: FactoryStatus };

/** Asks Azure DevOps (through the broker) what became of a pull request. */
/** What a look at a goal's pull request found. */
/** An existing pull request, as the broker read it from Azure DevOps. */
export interface PullRequestDetails {
  id: number;
  state: PullRequestState;
  title: string;
  description: string;
  source: string;
  target: string;
  url: string;
  fork: boolean;
  draft: boolean;
}

export interface PullRequestSeen {
  /** Azure DevOps says the pull request cannot be merged as it is: it conflicts with its target. */
  conflicts?: boolean;
  state: PullRequestState;
  /** The commit its source branch is at. */
  head?: string;
  /** Its builds and people's comments, when the factory brings those to the author. */
  feedback?: PrFeedback;
  /** Why some of that could not be read. */
  feedbackProblem?: string;
  /** For an open one: whether it is still a draft, and how its reviewers voted. */
  standing?: PrStanding;
}

/** Writes on a work item in Azure DevOps, through the broker, which holds the credential. */
/**
 * Branches in a goal's repository, through the broker: making one a person
 * asked for when they started a task, and looking one up. `tip` is left out
 * where there is no repository to ask (the simulated factory).
 */
export interface BranchMaker {
  create(repoId: string, branch: string, from: string): Promise<{ commit: string }>;
  tip?(repoId: string, branch: string): Promise<string | undefined>;
}

export interface WorkItemWriter {
  /** `question`: a person's text for the work item, which the broker puts between the factory's own fixed lines (tickets.writeBack.questions). */
  update(id: number, change: { state?: string; comment?: string; question?: string }): Promise<void>;
  /** Makes a work item of an item a person approved. Where and of which type is the broker's to say, from factory.yaml. */
  create(item: DraftItem): Promise<{ id: number; url: string; assigned: boolean; area?: string; iteration?: string }>;
}

export interface PullRequestWatcher {
  /** What became of the goal's pull request and, when known, the commit its source branch is at. */
  state(goal: Goal): Promise<PullRequestState | PullRequestSeen>;
  /** Posts a review's comment a person chose to publish. */
  comment?(goal: Goal, text: string, open: boolean): Promise<void>;
  /** One pull request of a repository, for a review of one the factory did not open. */
  details?(repoId: string, id: number): Promise<PullRequestDetails>;
}

/** How long a pod may be gone before a goal that never reported is called failed. */
const REPORT_GRACE_MS = 30_000;
/** Whether two goals work on the same backlog item (the item itself, or tasks of it). */
export function sameItem(a: Goal, b: Goal): boolean {
  const ids = (g: Goal) => [g.workItemId, g.parentWorkItemId].filter((id): id is number => id !== undefined);
  const theirs = new Set(ids(b));
  return a.id !== b.id && ids(a).some((id) => theirs.has(id));
}

/** Goals a person can reply to: the session has ended and the work is not closed. */
const REPLYABLE: readonly Goal["status"][] = ["pr_open", "no_changes", "failed", "stopped", "waiting"];
/** The states in which a person can open a conversation on a goal that ran by itself. */
const OPENABLE: readonly Goal["status"][] = ["pr_open", "no_changes", "failed", "stopped"];
/** How much of the conversation a follow-up session is given. */
const HISTORY_TURNS = 20;
const HISTORY_CHARS = 4000;

/** The conversation on a goal, as the next session reads it: the person's replies and how each session ended. */
export function conversation(events: SessionEvent[], whole = false): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const event of events) {
    // What the pull request said back reads to the next session like a reply: it is what the last session was asked.
    if (event.type === "person.message" || event.type === "feedback.sent") turns.push({ role: "person", text: event.text });
    // What a review left for the person is here because a reply may refer to it ("do the second").
    else if (/^(factory\.(pr_open|no_changes|failed|stopped)|plan\.(ready|unclear)|draft\.ready|question\.(asked|unmet)|review\.(design|passed|held))$/.test(event.type) && event.text) turns.push({ role: "agent", text: event.text });
  }
  // The newest reply is the follow-up message itself, given separately (unless the whole of it is asked for).
  if (!whole && turns.at(-1)?.role === "person") turns.pop();
  return turns.slice(-HISTORY_TURNS).map((turn) => ({ ...turn, text: turn.text.slice(0, HISTORY_CHARS) }));
}

/** The version of the review rule: a change to its text is a change to the review, and every review records which text it used. */
export function ruleVersion(text = REVIEW_RULE): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** Whether the goal's next (or running) session is the reviewer. */
const isReview = (goal: Goal) => goal.stage === "review" && (goal.review?.state === "queued" || goal.review?.state === "running");
/** Whether the goal's next (or running) session is the author answering a review, not a person's reply. */
const isFix = (goal: Goal) => goal.stage === "build" && goal.review?.state === "changes_requested" && !goal.followUp;
/** Whether the goal's next (or running) session is the readiness check. */
const isPlan = (goal: Goal) => goal.plan?.state === "queued" || goal.plan?.state === "running";
/** Why a plan that asks about a large new set of tests waits, whatever plan.gate says. */
const TESTS_WAIT = "it asks you whether to write a large new set of tests";

/** The questions and answers that led to a plan, without the plan itself at the end (that is given as the plan). */
const beforePlan = (turns: ChatTurn[]) => {
  const kept = [...turns];
  while (kept.at(-1)?.role === "agent") kept.pop();
  return kept;
};
/** Sessions a person caused: the first one and the replies. Reviews and answers to them are the factory's own. */
const ownSessions = (goal: Goal) => Math.max(0, (goal.sessions ?? 0) - (goal.autoSessions ?? 0));

const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");
/** A review session's report, cut to size. It comes from inside a pod: its shape is checked again before it is judged. */
function cleanReport(input: unknown): ReviewReport {
  const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const facts = (typeof body.facts === "object" && body.facts !== null ? body.facts : {}) as Record<string, unknown>;
  const pairs = (value: unknown) => (Array.isArray(value) ? value : []).slice(0, 50)
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({ class: text(item.class, 40), text: text(item.text, 500) }));
  const files = (Array.isArray(facts.files) ? facts.files : []).slice(0, 2000)
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({ path: text(item.path, 400), status: text(item.status, 2), test: item.test === true, ...(text(item.from, 400) ? { from: text(item.from, 400) } : {}) }));
  const hold = text(facts.hold, 300);
  const problem = text(body.problem, 500);
  return {
    facts: { head: text(facts.head, 64), files, lines: Number.isFinite(facts.lines) ? Number(facts.lines) : 0, guards: pairs(facts.guards), ...(hold ? { hold } : {}) },
    verdicts: (Array.isArray(body.verdicts) ? body.verdicts : []).slice(0, 2) as Verdict[],
    checks: pairs(body.checks),
    ...(typeof body.design === "object" && body.design !== null ? { design: cleanDesign(body.design as Record<string, unknown>) } : {}),
    ...(problem ? { problem } : {}),
  };
}

/** A design reviewer's answer as a pod reports it, read again here. */
function cleanDesign(input: Record<string, unknown>): NonNullable<ReviewReport["design"]> {
  const problem = text(input.problem, 300);
  if (problem) return { problem };
  const read = readDesign(input);
  return read.design ?? { problem: read.problem ?? "the design reviewer gave no usable answer" };
}

/**
 * What is kept about the design of a change. Advice for the person who reads
 * the pull request: it has no part in what the review comes to.
 */
function designOf(goal: Goal, report: ReviewReport, passed: boolean): DesignReview | undefined {
  const checks = designChecks(goal.plan, report.facts.files);
  // A reviewer's answer counts only where one was asked for, and one is asked only about a change that is otherwise good.
  const asked = designWanted(goal.plan?.kind) !== undefined;
  const said = asked ? report.design ?? (passed ? { problem: "the review session reported nothing about the design" } : undefined) : undefined;
  if (!said && checks.length === 0) return undefined;
  return { notes: said?.notes ?? [], checks, ...(said?.summary ? { summary: said.summary } : {}), ...(said?.problem ? { problem: said.problem } : {}) };
}

/** Why a report with one verdict needs a second, when it does. The pod's verdict has been through no check yet, so it is read with care. */
function secondNeeded(report: ReviewReport, policy: ReviewPolicy): string | undefined {
  const first = report.verdicts[0] as Partial<Verdict> | undefined;
  return needsSecond(report.facts, policy, { functional_impact: { present: first?.functional_impact?.present === true } } as Verdict);
}

/** How often one pull request is looked up. */
const PR_CHECK_MS = 60_000;

/**
 * A goal's task as its work item states it. `comments` are what people wrote on the item, as plain text: they
 * are part of the task the way the description is, and are quoted so that it shows where each one ends.
 */
export function ticketDescription(ticket: TicketDetail, parent: TicketDetail | undefined, note: string, comments: string[] = []): string {
  const section = (heading: string, html?: string) => (html ? [`## ${heading}`, "", htmlToText(html), ""] : []);
  const lines = [
    `${ticket.type} ${ticket.id}: ${ticket.title}`,
    `Azure DevOps: ${ticket.url}`,
    "",
    ...section("Description", ticket.descriptionHtml),
    ...section("Steps to reproduce", ticket.reproStepsHtml),
    ...section("Acceptance criteria", ticket.acceptanceCriteriaHtml),
    ...(comments.length > 0 ? ["## Comments on the work item since this task started", "", ...comments.slice(-10).flatMap((text) => [...text.slice(0, 1500).split("\n").map((line) => `> ${line}`), ""])] : []),
    ...(note ? ["## Note from the person who started this", "", note, ""] : []),
  ];
  if (parent) {
    lines.push(
      `# Context: the ${parent.type} this task belongs to`,
      "",
      `${parent.type} ${parent.id}: ${parent.title}`,
      "",
      ...section("Its description", parent.descriptionHtml),
      ...section("Its acceptance criteria", parent.acceptanceCriteriaHtml),
      `Do this task only. The ${parent.type}'s other tasks are done separately; do not start on them.`,
    );
  }
  return lines.join("\n").trim().slice(0, 20_000);
}

export function slug(text: string): string {
  const cleaned = text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 40).replace(/-+$/, "") || "task";
}

export function newGoalId(now = Date.now()): string {
  // Sorts by creation time and is a valid Kubernetes name part.
  return `${now.toString(36)}${randomBytes(3).toString("hex")}`;
}

/** The goals, their state changes, and the loop that starts session pods. */
export class Factory {
  private listeners = new Set<(change: Change) => void>();
  private current: Promise<void> | undefined;
  private again = false;
  private config: FactoryConfig;
  private store: Store;
  private launcher: Launcher;
  private signingKey: string;
  private pullRequests: PullRequestWatcher | undefined;
  private prCheckedAt = new Map<string, number>();
  private lastStatus = "";

  private prCheckMs: number;
  private workItems: WorkItemWriter | undefined;
  private branches: BranchMaker | undefined;
  /** Tickets that could not be taken in, said once each. */
  private intakeSkipped = new Set<number>();

  constructor(config: FactoryConfig, store: Store, launcher: Launcher, signingKey: string, options: { pullRequests?: PullRequestWatcher; prCheckMs?: number; workItems?: WorkItemWriter; branches?: BranchMaker } = {}) {
    this.workItems = options.workItems;
    this.branches = options.branches;
    this.config = config;
    this.store = store;
    this.launcher = launcher;
    this.signingKey = signingKey;
    this.pullRequests = options.pullRequests;
    this.prCheckMs = options.prCheckMs ?? PR_CHECK_MS;
  }

  /** How branches are named now: what a person set on the board, or factory.yaml's pattern. */
  async branchPattern(): Promise<{ pattern: string; default: string }> {
    const set = (await this.store.getSettings()).branchName;
    return { pattern: set && !branchPatternProblem(set) ? set : this.config.sessions.branchName, default: this.config.sessions.branchName };
  }

  /** Sets the pattern from the board. Empty goes back to factory.yaml's. Goals that exist keep their branch. */
  async setBranchPattern(input: unknown): Promise<{ pattern: string; default: string }> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const pattern = typeof body.branchName === "string" ? body.branchName.trim() : "";
    const problem = pattern === "" ? undefined : branchPatternProblem(pattern);
    if (problem) throw new HttpError(400, problem);
    const { branchName: _old, ...rest } = await this.store.getSettings();
    await this.store.setSettings(pattern === "" ? rest : { ...rest, branchName: pattern });
    return this.branchPattern();
  }

  /** A goal's branch from the pattern, with a number added when another goal already has that name. */
  private async branchFor(source: BranchSource): Promise<string> {
    const name = branchName((await this.branchPattern()).pattern, source);
    const taken = new Set((await this.store.listGoals()).map((goal) => goal.branch));
    for (let n = 2; ; n++) {
      const candidate = n === 2 && !taken.has(name) ? name : `${name}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /**
   * Where a task starts, as a person asked: nothing, a start branch, or a
   * start branch to continue on. Continuing makes that branch the goal's own,
   * so no other goal that is still going may have it. A goal taken off the
   * board is finished and gets no session any more, so it holds no branch.
   *
   * A person may also give the task's own branch a name, name the branch the
   * pull request goes into, and have a start branch that is not there yet
   * made for the task. That last one is the only thing here that changes the
   * repository, so it comes last, when nothing else can still be refused.
   */
  private async startFor(body: Record<string, unknown>, repo: RepoConfig): Promise<Omit<StartChoice, "branchName"> & { branch?: string; createdCommit?: string }> {
    const read = readStart(body, repo);
    if ("problem" in read) throw new HttpError(400, read.problem);
    const { branchName: named, ...choice } = read.choice;
    // The branch this task gets by name: one it continues on, or its own under a name a person gave.
    const picked = choice.sameBranch ? choice.startBranch : named;
    if (picked) {
      const other = (await this.store.listGoals()).find((goal) => goal.repoId === repo.id && goal.branch === picked && !goal.removedAt && !["merged", "abandoned"].includes(goal.status));
      if (other) throw new HttpError(409, `The task "${other.title}" already works on the branch ${picked}. ${choice.sameBranch ? "Reply to that task to go on with it, or take it off the board first (stop it if a session is running, then Remove)" : "Give this task's branch another name"}`);
    }
    const asked = async <T>(what: Promise<T>): Promise<T> => what.catch((error: unknown) => {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    });
    // Asked of the repository itself where that can be done, so that a mistyped name is said now and not after a session's work.
    const tip = this.branches?.tip?.bind(this.branches);
    if (tip && named && (await asked(tip(repo.id, named)))) throw new HttpError(409, `${repo.repository} already has a branch ${named}. To add this task's commits to it, start from it and choose to continue on it; otherwise give the task's branch another name`);
    if (tip && choice.targetBranch && !(await asked(tip(repo.id, choice.targetBranch)))) throw new HttpError(400, `${repo.repository} has no branch ${choice.targetBranch} for the pull request to go into. To have it made for this task, start from it and say what it is created from`);
    let createdCommit: string | undefined;
    if (choice.createFrom) {
      if (!this.branches) throw new HttpError(501, "Creating a branch for a task needs the broker, which this factory runs without");
      createdCommit = (await asked(this.branches.create(repo.id, choice.startBranch!, choice.createFrom))).commit;
    }
    return { ...choice, ...(picked ? { branch: picked } : {}), ...(createdCommit ? { createdCommit } : {}) };
  }

  /** The subscription's budget as a session last reported it. Not stored: the next session reports it again. */
  private budget: Budget | undefined;

  async status(): Promise<FactoryStatus> {
    const [state, goals] = await Promise.all([this.store.getState(), this.store.listGoals()]);
    const running = goals.filter((g) => g.status === "running").length;
    const openPullRequests = goals.filter((g) => g.status === "pr_open" && !g.reviewOnly).length;
    const { maxConcurrent, maxOpenPullRequests } = this.config.sessions;
    let held: string | undefined;
    const queued = goals.filter((g) => g.status === "queued");
    if (queued.length > 0) {
      if (state.paused) held = "The factory is paused";
      else if (queued.every((g) => g.prId === undefined) && openPullRequests >= maxOpenPullRequests) held = `${openPullRequests} draft pull request${openPullRequests === 1 ? " is" : "s are"} waiting for review (the limit is ${maxOpenPullRequests})`;
      else if (running >= maxConcurrent) held = `${running} session${running === 1 ? " is" : "s are"} running (the limit is ${maxConcurrent})`;
    }
    const followUps = goals.reduce((sum, g) => sum + Math.max(0, ownSessions(g) - 1), 0);
    return { ...state, running, maxConcurrent, openPullRequests, maxOpenPullRequests, held, followUps, maxFollowUps: this.config.sessions.maxFollowUps, ...(this.budget ? { budget: this.budget } : {}) };
  }

  /** Publishes the factory's status when it has changed since it was last published. */
  private async publishStatus(): Promise<void> {
    const status = await this.status();
    const text = JSON.stringify(status);
    if (text === this.lastStatus) return;
    this.lastStatus = text;
    this.publish({ kind: "factory", status });
  }

  /**
   * The kill switch. A paused factory starts no session; with `stopRunning`,
   * the sessions that are running are stopped as well.
   */
  async pause(input: unknown): Promise<FactoryStatus> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 300) : "No new session starts. Running sessions finish unless you stop them.";
    await this.store.setState({ ...(await this.store.getState()), paused: true, reason, by: "person", since: new Date().toISOString() });
    if (body.stopRunning === true) {
      for (const goal of (await this.store.listGoals()).filter((g) => g.status === "running")) await this.stop(goal.id);
    }
    await this.publishStatus();
    return this.status();
  }

  async resume(): Promise<FactoryStatus> {
    // Failures before the resume have been looked at; the count starts again.
    const { budget } = await this.store.getState();
    await this.store.setState({ paused: false, since: new Date().toISOString(), failuresInRow: 0, ...(budget ? { budget } : {}) });
    await this.publishStatus();
    void this.tick();
    return this.status();
  }

  /** Stops one goal: a queued one does not start, a running one's pod is killed. */
  async stop(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "queued" && goal.status !== "running" && goal.status !== "waiting") throw new HttpError(409, `Goal is ${goal.status}; only a queued, running or waiting goal can be stopped`);
    if (goal.status === "running") await this.launcher.stop(goal);
    const summary = goal.status === "running" ? "Stopped by you. Work the session had not pushed is gone." : goal.status === "waiting" ? "Stopped by you while it waited for you." : "Stopped by you before it started.";
    const updated = (await this.update(goalId, { status: "stopped", summary, waitingFor: undefined })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.stopped", text: summary }]);
    void this.tick();
    return updated;
  }

  /**
   * Takes a finished goal off the board and out of the inbox. Nothing is
   * deleted: Metrics still counts it, and its pull request is left alone.
   */
  async remove(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (!FINAL_STATUSES.includes(goal.status)) throw new HttpError(409, `Goal is ${goal.status}; only a finished goal can be removed from the board. Stop it first, or close its pull request.`);
    if (goal.removedAt) return goal;
    return (await this.update(goalId, { removedAt: new Date().toISOString() })) ?? goal;
  }

  /**
   * A person takes something off Needs you, with their reason. It hides that
   * one thing on the board (`key` names it; the board made it up) and changes
   * nothing else about the goal: something new on it shows again.
   */
  async dismissNeed(goalId: string, input: unknown): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const key = typeof body.key === "string" ? body.key.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.replace(/\s+/g, " ").trim() : "";
    if (!key || key.length > 200) throw new HttpError(400, "Say what to take off Needs you: reload the board and try again.");
    if (!reason) throw new HttpError(400, "Give a reason for taking this off Needs you.");
    if (reason.length > DISMISS_REASON_LIMIT) throw new HttpError(400, `Keep the reason under ${DISMISS_REASON_LIMIT} characters.`);
    const at = new Date().toISOString();
    const updated = (await this.update(goalId, { dismissed: { key, reason, at } })) ?? goal;
    await this.record(goalId, [{ at, type: "needs.dismissed", text: reason }]);
    return updated;
  }

  /** Puts back what a person took off Needs you. */
  async restoreNeed(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (!goal.dismissed) return goal;
    const updated = (await this.update(goalId, { dismissed: undefined })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "needs.restored", text: "It shows under Needs you again." }]);
    return updated;
  }

  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(change: Change): void {
    for (const listener of this.listeners) listener(change);
  }

  /**
   * The model a person picked, checked against what factory.yaml offers.
   * Nothing picked gives undefined: the goal then follows sessions.model.
   */
  private model(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    const offered = offeredModels(this.config);
    if (typeof value !== "string" || !offered.includes(value)) {
      throw new HttpError(400, `Pick one of the models the factory offers (${offered.join(", ")}). Add others under sessions.models in factory.yaml.`);
    }
    return value;
  }

  /**
   * Automatic intake: tickets that carry the intake tag become goals without
   * a person starting them. Each work item is taken in once: one that already
   * has a goal, whatever became of it, is left to a person.
   */
  async intake(tickets: Ticket[], detail: (id: number) => Promise<TicketDetail>): Promise<Goal[]> {
    const settings = this.config.azureDevOps.tickets;
    if (!settings.intake) return [];
    const known = new Set((await this.store.listGoals()).map((g) => g.workItemId).filter((id) => id !== undefined));
    const started: Goal[] = [];
    for (const ticket of tickets) {
      // A few at a time: a tag put on a whole backlog should not start it all at once.
      if (started.length >= 5) break;
      const target = intakeTarget(ticket, this.config);
      if (!target || known.has(ticket.id)) continue;
      const isTask = settings.taskTypes.some((t) => t.toLowerCase() === ticket.type.toLowerCase());
      const skip = "skip" in target ? target.skip : isTask && !settings.startTasks ? `it is a ${ticket.type}, and starting from tasks is off (tickets.startTasks)` : undefined;
      if (skip) {
        if (!this.intakeSkipped.has(ticket.id)) log("ticket not taken in", { workItem: ticket.id, reason: skip });
        this.intakeSkipped.add(ticket.id);
        continue;
      }
      try {
        const full = await detail(ticket.id);
        const parent = full.parentId !== undefined ? await detail(full.parentId).catch(() => undefined) : undefined;
        const goal = await this.createTicketGoal(full, parent, { repoId: (target as { repoId: string }).repoId,  });
        await this.record(goal.id, [{ at: new Date().toISOString(), type: "factory.intake", text: `Started by itself: work item ${ticket.id} carries the tag "${settings.intake.tag}"` }]);
        known.add(ticket.id);
        started.push(goal);
      } catch (error) {
        log("ticket intake failed", { workItem: ticket.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return started;
  }

  /**
   * Write-back: the goal's work item follows the goal. Each moment is written
   * once per goal, and a failure to write changes nothing about the goal.
   */
  private async writeBack(goalId: string, moment: "started" | "prOpen" | "merged"): Promise<void> {
    const settings = this.config.azureDevOps.tickets.writeBack;
    const goal = await this.store.getGoal(goalId);
    if (!settings || !this.workItems || !goal || goal.workItemId === undefined || goal.wroteBack?.includes(moment)) return;
    const state = settings[moment];
    if (!state && !settings.comment) return;
    await this.update(goalId, { wroteBack: [...(goal.wroteBack ?? []), moment] });
    const at = new Date().toISOString();
    try {
      await this.workItems.update(goal.workItemId, { ...(state ? { state } : {}), ...(settings.comment ? { comment: writeBackComment(moment, goal.prUrl) } : {}) });
      await this.record(goalId, [{ at, type: "factory.writeback", text: `Work item ${goal.workItemId}: ${[state ? `state set to ${state}` : "", settings.comment ? "a comment added" : ""].filter(Boolean).join(", ")}` }]);
    } catch (error) {
      await this.record(goalId, [{ at, type: "factory.writeback", text: `Work item ${goal.workItemId} was not updated: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}` }]);
    }
  }

  /** Where a new goal starts: with the readiness check when it is on for the repository, otherwise with building. */
  private firstStage(repo: RepoConfig | undefined, change: boolean, item?: ReadinessLevel): Pick<Goal, "stage" | "plan"> {
    // A goal built from an OpenSpec change always starts with the session that drafts the proposal.
    // A goal from a work item can be checked first even where checks are off (plan.workItems).
    const check = planOn(this.config, repo) || (change && openspecFor(this.config, repo)) || (item !== undefined && checkFirst(this.config.plan.workItems, item));
    return check ? { stage: "design", plan: NEW_PLAN } : { stage: "build" };
  }

  /** Whether this goal is built from an OpenSpec change: its repository asks for one, and the task was not started without. */
  private needsChange(goal: Pick<Goal, "repoId" | "noChange">): boolean {
    return !goal.noChange && openspecFor(this.config, findRepo(this.config, goal.repoId));
  }

  async createAdhocGoal(input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    if (title.length < 3 || title.length > 120) throw new HttpError(400, "Give the task a title of 3 to 120 characters");
    if (description.length < 10 || description.length > 20_000) throw new HttpError(400, "Describe the task in 10 to 20,000 characters");
    const repo = findRepo(this.config, repoId);
    if (!repo) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    const model = this.model(body.model);
    const { branch: picked, ...start } = await this.startFor(body, repo);

    const id = newGoalId();
    const now = new Date().toISOString();
    const goal: Goal = {
      id, title, description, source: "adhoc", repoId, ...(model ? { model } : {}), ...start, ...(body.openspec === false ? { noChange: true } : {}), ...(body.autoFix === true ? { autoFix: true } : {}), ...(body.review === false ? { noReview: true } : {}), ...(body.interactive === true ? { interactive: true } : {}),
      // With the readiness check on, a session that only reads looks at the task first (Design); otherwise it is built at once.
      ...this.firstStage(repo, body.openspec !== false), status: "queued", branch: picked ?? (await this.branchFor({ goalId: id, title })), createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: ["Task queued", startText(goal)].filter(Boolean).join(". ") }]);
    void this.tick();
    return goal;
  }

  /**
   * A goal from a work item: a backlog item (PBI, Bug), or a single task when
   * `tickets.startTasks` allows it. A task's goal carries its parent item as
   * context and is scoped to the task. A work item has at most one active goal.
   */
  async createTicketGoal(ticket: TicketDetail, parent: TicketDetail | undefined, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const settings = this.config.azureDevOps.tickets;
    const isTask = settings.taskTypes.some((t) => t.toLowerCase() === ticket.type.toLowerCase());
    if (isTask && !settings.startTasks) {
      throw new HttpError(403, `Starting from a ${ticket.type} is off (tickets.startTasks in factory.yaml). Start its ${parent ? parent.type : "parent item"} instead.`);
    }
    const active = (await this.store.listGoals()).find((g) => g.workItemId === ticket.id && ["queued", "running", "pr_open"].includes(g.status));
    if (active) throw new HttpError(409, `Work item ${ticket.id} is already in the factory: "${active.title}" is ${active.status.replace("_", " ")}`);
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    const repo = findRepo(this.config, repoId);
    if (!repo) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 4000) : "";
    const model = this.model(body.model);
    const { branch: picked, ...start } = await this.startFor(body, repo);

    const description = ticketDescription(ticket, isTask ? parent : undefined, note);
    const ready = readiness(ticket, isTask ? parent : undefined);
    const id = newGoalId();
    const now = new Date().toISOString();
    const goal: Goal = {
      id, title: ticket.title.slice(0, 120), description, source: "ticket", repoId, ...(model ? { model } : {}), ...start, ...(body.openspec === false ? { noChange: true } : {}), ...(body.autoFix === true ? { autoFix: true } : {}), ...(body.review === false ? { noReview: true } : {}), ...(body.interactive === true ? { interactive: true } : {}),
      workItemId: ticket.id, workItemType: ticket.type, workItemUrl: ticket.url, ...(note ? { startNote: note } : {}), readiness: { level: ready.level, notes: ready.notes }, criteria: criteriaOf(ticket.acceptanceCriteriaHtml),
      ...(isTask && ticket.parentId !== undefined ? { parentWorkItemId: ticket.parentId } : {}),
      ...this.firstStage(repo, body.openspec !== false, ready.level), status: "queued", branch: picked ?? await this.branchFor({ goalId: id, title: ticket.title, workItemId: ticket.id, workItemType: ticket.type, ...(isTask && ticket.parentId !== undefined ? { parentWorkItemId: ticket.parentId } : {}) }), createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: [`Started from ${ticket.type} ${ticket.id}`, `${readinessText(ready)}${goal.stage === "design" && ready.level !== "ready" ? ", so it is checked before it is built" : ""}`, startText(goal)].filter(Boolean).join(". ") }]);
    void this.tick();
    return goal;
  }

  async record(goalId: string, events: NewSessionEvent[]): Promise<void> {
    if (!(await this.store.getGoal(goalId))) throw new HttpError(404, "No such goal");
    for (const event of await this.store.addEvents(goalId, events)) this.publish({ kind: "event", event });
    // What the model calls used goes on the goal, for the board. The subscription's budget is kept in memory only.
    const calls = events.filter((event) => event.type === "assistant.usage");
    if (calls.length > 0) {
      const goal = await this.store.getGoal(goalId);
      if (goal) await this.update(goalId, { usage: calls.reduce((usage, event) => addUsage(usage, event.data), goal.usage) });
    }
    const budget = events.filter((event) => event.type === "session.quota").map((event) => budgetFrom(event.data, event.at)).findLast((b) => b !== undefined);
    if (budget) {
      this.budget = budget;
      // Kept with the factory's state too, so the board still shows it after the API starts again.
      await this.store.setState({ ...(await this.store.getState()), budget });
      await this.publishStatus();
    }
  }

  private async update(goalId: string, patch: Partial<Goal>): Promise<Goal | undefined> {
    const goal = await this.store.updateGoal(goalId, patch);
    if (goal) this.publish({ kind: "goal", goal });
    return goal;
  }

  /** Whether a goal is still on its way to a work item: its sessions draft, they build nothing. */
  private drafting(goal: Goal): boolean {
    return goal.draft !== undefined && goal.draft.state !== "created";
  }

  /**
   * A request someone sent, to make a backlog item of. A session that only
   * reads drafts the item; nothing is written anywhere until a person approves
   * the draft (`approveDraft`).
   */
  async createDraft(input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    if (!this.config.azureDevOps.tickets.create) throw new HttpError(403, "Drafting work items is off. Set azureDevOps.tickets.create in factory.yaml to switch it on");
    const request = typeof body.request === "string" ? body.request.trim() : "";
    if (request.length < 20 || request.length > 20_000) throw new HttpError(400, "Paste the request: 20 to 20,000 characters");
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    const repo = findRepo(this.config, repoId);
    if (!repo) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    const model = this.model(body.model);
    const id = newGoalId();
    const now = new Date().toISOString();
    const title = requestTitle(request);
    const goal: Goal = {
      id, title, description: request, source: "request", repoId, ...(model ? { model } : {}),
      stage: "design", plan: { ...NEW_PLAN }, draft: { request, state: "drafting", questions: [] },
      status: "queued", branch: await this.branchFor({ goalId: id, title }), createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: "A request, to draft a work item from. Nothing is created until you approve the draft" }]);
    void this.tick();
    return goal;
  }

  /** Goals whose work item is being created right now, so that two clicks do not make two. */
  private creating = new Set<string>();

  /**
   * A person approved a draft, as they edited it: the work item is created
   * from exactly that text, and the goal either ends there or goes on as a
   * goal started from that work item.
   */
  async approveDraft(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const settings = this.config.azureDevOps.tickets.create;
    if (!settings || !this.workItems) throw new HttpError(403, "Drafting work items is off. Set azureDevOps.tickets.create in factory.yaml to switch it on");
    if (!goal.draft || goal.status !== "waiting" || goal.waitingFor !== "draft") throw new HttpError(409, "No draft is waiting for you on this goal");
    const read = readApproved(body.item);
    if (!read.item) throw new HttpError(400, read.problem ?? "The item cannot be created as it is");
    const item = read.item;
    const start = body.start === true;
    const repo = findRepo(this.config, goal.repoId);
    if (!repo) throw new HttpError(400, `No repository "${goal.repoId}" in factory.yaml`);
    if (this.creating.has(goalId)) throw new HttpError(409, "The work item is being created");
    this.creating.add(goalId);
    try {
      let created: { id: number; url: string; assigned: boolean; area?: string; iteration?: string };
      try {
        created = await this.workItems.create(item);
      } catch (error) {
        throw new HttpError(502, `The work item was not created: ${error instanceof Error ? error.message : String(error)}`);
      }
      const at = new Date().toISOString();
      const draft = { ...goal.draft, state: "created" as const, item, questions: [], problem: undefined, workItemId: created.id, workItemUrl: created.url };
      const made: Partial<Goal> = { draft, title: item.title, workItemId: created.id, workItemUrl: created.url, workItemType: settings.type, waitingFor: undefined };
      const patch: Partial<Goal> = start
        // From here it is a goal from a work item like any other: the approved text is the task.
        ? { ...made, source: "ticket", description: draftText(item), criteria: item.acceptanceCriteria, plan: undefined, ...this.firstStage(repo, true), status: "queued", branch: await this.branchFor({ goalId, title: item.title, workItemId: created.id, workItemType: settings.type }) }
        : { ...made, status: "drafted", stage: "design", plan: { ...(goal.plan ?? NEW_PLAN), state: "accepted" } };
      const updated = (await this.update(goalId, patch)) ?? goal;
      await this.record(goalId, [{
        at, type: "draft.created",
        text: `${settings.type} ${created.id} was created in ${settings.project} from the draft you approved${created.assigned ? ", assigned to you" : settings.assign ? ", not assigned: who the access token belongs to could not be read" : ""}${created.area ? `, in the area ${created.area}` : ""}${created.iteration ? `, in the iteration ${created.iteration}` : settings.iteration === "current" ? ", in no sprint: none holds today" : ""}. ${start ? "The task starts from it." : "Nothing was started; start it from the ticket list when you want it built."}`,
        data: { workItemId: created.id, url: created.url },
      }]);
      void this.tick();
      return updated;
    } finally {
      this.creating.delete(goalId);
    }
  }

  async goalForSession(goalId: string): Promise<GoalForSession> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const base = {
      id: goal.id, title: goal.title, description: goal.description, repoId: goal.repoId, branch: goal.branch, ...(goal.startBranch ? { startBranch: goal.startBranch } : {}), ...(goal.sameBranch ? { sameBranch: true } : {}), ...(goal.targetBranch ? { targetBranch: goal.targetBranch } : {}), prUrl: goal.prUrl, prId: goal.prId,
      workItemId: goal.workItemId, parentWorkItemId: goal.parentWorkItemId, ...(goal.model ? { model: goal.model } : {}), ...(this.chatting(goal) ? { interactive: true } : {}),
      // Only the session that is running now is served by the broker.
      ...(goal.status === "running" && goal.sessions !== undefined ? { session: goal.sessions } : {}),
    };
    const reviewed = reviewOn(this.config, findRepo(this.config, goal.repoId));
    // The reviewer gets the author's last summary as a claim to check, and nothing else of the conversation.
    if (isPlan(goal) && this.drafting(goal)) return { ...base, plan: { round: (goal.plan?.round ?? 0) + 1, history: conversation(await this.store.listEvents(goalId), true), draft: true } };
    if (isPlan(goal)) return { ...base, plan: { round: (goal.plan?.round ?? 0) + 1, history: conversation(await this.store.listEvents(goalId), true), ...(this.needsChange(goal) ? { openspec: true } : {}) } };
    const second = kindSecond(goal.plan?.kind);
    const design = designAssignment(goal.plan);
    const criteria = acceptanceCriteria(goal);
    const waived = waivedTests(goal.plan);
    const later = (goal.review?.round ?? 0) > 0;
    if (isReview(goal)) return { ...base, reviewed, review: { round: (goal.review?.round ?? 0) + 1, findings: goal.review?.findings ?? [], authorSummary: goal.summary ?? "", ...(second ? { second } : {}), ...(design ? { design } : {}), ...(criteria.length > 0 ? { criteria } : {}), ...(waived ? { waivedTests: waived } : {}), ...(later && goal.review?.head ? { since: goal.review.head } : {}), ...(later && goal.review?.minorGaps ? { minorGaps: goal.review.minorGaps } : {}) } };
    // Not in a conversation: the person is there and sees for themselves.
    const held = { ...(criteria.length > 0 && !this.chatting(goal) ? { criteria } : {}), ...(waived ? { waivedTests: waived } : {}) };
    if (isFix(goal)) return { ...base, reviewed, ...held, fix: { round: goal.review?.round ?? 1, findings: goal.review?.findings ?? [] } };
    const events = await this.store.listEvents(goalId);
    // The first build after an accepted plan gets the plan, and what a person answered on the way to it.
    const planned = goal.plan?.state === "accepted" && !events.some((e) => e.type === "runner.push")
      ? { planned: { text: planText(goal.plan) || "The planner gave no plan. Build the task as it was asked.", history: goal.followUp ? [] : beforePlan(conversation(events, true)), ...(goal.plan.criteria && goal.plan.criteria.length > 0 ? { criteria: goal.plan.criteria } : {}) } } : {};
    // The change's files go with the first build session, which writes them; later ones find them on the branch.
    const pushed = events.some((e) => e.type === "runner.push");
    const openspec = goal.openspec && goal.plan?.proposal ? { openspec: {
      changeId: goal.openspec.changeId, tasksPerSession: this.config.openspec.tasksPerSession,
      ...(pushed ? {} : { files: changeFiles(goal.openspec.changeId, goal, goal.plan.proposal, goal.plan.steps) }),
    } } : {};
    if (!goal.followUp) return { ...base, reviewed, ...held, ...planned, ...openspec };
    const rebase = goal.feedback?.running && goal.feedback.rebase ? { rebase: goal.feedback.rebase } : {};
    return { ...base, reviewed, ...held, ...planned, ...openspec, ...rebase, followUp: { message: goal.followUp, history: conversation(events), branchExists: events.some((e) => e.type === "runner.push") || goal.sameBranch === true } };
  }

  /**
   * A person's reply to a goal whose session has ended. It starts a follow-up
   * session on the same goal: same branch, same pull request, with the
   * conversation so far: the next one picks up from the branch and the
   * record. Two cases go to the session that is still there instead: a
   * message to an open interactive session, and the answer to a question a
   * session parked and waits for.
   */
  async reply(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length < 2 || text.length > 20_000) throw new HttpError(400, "Write a reply of 2 to 20,000 characters");
    const instruction = typeof body.saveAsInstruction === "string" ? body.saveAsInstruction.trim() : "";
    if (instruction.length > 4000) throw new HttpError(400, "Keep an instruction under 4,000 characters");
    // A reply may switch the model; the follow-up session and any after it use it.
    const model = this.model(body.model);
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.reviewOnly) throw new HttpError(409, "This goal only reviews a pull request the factory did not open, so no session changes its branch. Ask for the review again instead, or start a task that continues on that branch");
    // An interactive session is open: the message goes to it, at once if it waits, else after the turn it is in.
    if (goal.status === "running" && this.chatting(goal)) {
      const at = new Date().toISOString();
      const chat = goal.chat ?? { waiting: false, since: at, inbox: [] };
      if (chat.finish) throw new HttpError(409, "You finished this chat; the session is delivering its work. Reply once it has ended to start a new one");
      if (chat.inbox.length >= 20) throw new HttpError(409, "20 messages are waiting for the session already; let it take them first");
      const updated = (await this.update(goalId, { chat: { ...chat, inbox: [...chat.inbox, text] }, ...(model ? { model } : {}) })) ?? goal;
      await this.record(goalId, [{ at, type: "person.message", text, data: { chat: true } }]);
      return updated;
    }
    // The session is still there and waits for this: it is the answer, not a follow-up.
    if (goal.status === "running" && goal.question && goal.question.answer === undefined) {
      const at = new Date().toISOString();
      const updated = (await this.update(goalId, { question: { ...goal.question, answer: text, answeredAt: at } })) ?? goal;
      await this.record(goalId, [{ at, type: "person.message", text, data: { answer: true } }]);
      return updated;
    }
    const max = this.config.sessions.maxFollowUps;
    const used = Math.max(0, ownSessions({ ...goal, sessions: goal.sessions ?? 1 }) - 1);
    // An answer to a question the factory asked is not a follow-up: it does not count against the limit.
    if (used >= max && goal.status !== "waiting" && !goal.interactive) {
      throw new HttpError(409, max === 0
        ? "Replies are turned off (sessions.maxFollowUps is 0). Save what was missing as an instruction, or start a new task."
        : `This goal has had ${used} follow-up${used === 1 ? "" : "s"}, the limit. If the same correction keeps coming back, save it as an instruction; otherwise start a new task.`);
    }
    if (goal.status === "waiting" && goal.waitingFor === "budget") throw new HttpError(409, "This goal has used its budget. Allow it more first (under Needs you), then reply.");
    if (!REPLYABLE.includes(goal.status)) {
      throw new HttpError(409, goal.status === "running" || goal.status === "queued"
        ? "The session is still going; you can reply once it has finished"
        : `The goal is ${goal.status}; start a new task instead`);
    }
    // Saved first, so the follow-up session already gets it.
    if (instruction.length >= 2) await this.saveInstruction({ repoId: goal.repoId, text: instruction, goalId });
    let next: Partial<Goal> = { status: "queued", stage: "build", followUp: text, waitingFor: undefined, question: undefined, ...this.decided(goal, text) };
    if (goal.status === "waiting" && goal.waitingFor === "draft" && goal.draft) {
      // An answer to the draft's questions, or a remark on it: the request is looked at again with it.
      next = { status: "queued", stage: "design", waitingFor: undefined, plan: { ...(goal.plan ?? NEW_PLAN), state: "queued" }, draft: { ...goal.draft, state: "drafting" } };
    } else if (goal.status === "waiting" && goal.waitingFor === "plan" && goal.plan) {
      // An answer to the planner's questions, or a remark on its plan: the task is looked at again with it,
      // until the checks are used up; then it is built with what is known.
      // A goal built from an OpenSpec change cannot be built without a proposal, so it is always looked at again. Nor is a kind that
      // only a person lets through (kindWaits): a remark on its plan is not an acceptance.
      next = goal.plan.round < this.config.plan.maxRounds || this.needsChange(goal) || kindWaits(goal.plan.kind) !== undefined || newTestsOpen(goal.plan) !== undefined
        ? { status: "queued", stage: "design", waitingFor: undefined, plan: { ...goal.plan, state: "queued" } }
        : { status: "queued", stage: "build", waitingFor: undefined, plan: { ...goal.plan, state: "accepted" } };
    }
    const updated = (await this.update(goalId, { ...next, ...(model ? { model } : {}) })) ?? goal;
    // An answer to what the factory or the agent asked is marked, so that it is not counted as a correction.
    await this.record(goalId, [{ at: new Date().toISOString(), type: "person.message", text, ...(goal.status === "waiting" ? { data: { answer: true } } : {}) }]);
    if (instruction.length >= 2) await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.instruction", text: `Saved as an instruction for ${goal.repoId}: ${instruction}` }]);
    void this.tick();
    return updated;
  }

  /** An instruction a person saved; every later session in the repository gets it. */
  async saveInstruction(input: unknown): Promise<SavedInstruction> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    if (text.length < 2 || text.length > 4000) throw new HttpError(400, "Write an instruction of 2 to 4,000 characters");
    if (!findRepo(this.config, repoId)) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    const instruction: SavedInstruction = {
      id: newGoalId(), repoId, text, createdAt: new Date().toISOString(),
      ...(typeof body.goalId === "string" ? { goalId: body.goalId } : {}),
    };
    await this.store.addInstruction(instruction);
    return instruction;
  }

  /**
   * Whether `session` is the goal's session that runs now. A token is for one
   * session: an earlier session's token, still inside its lifetime, must not
   * report for a later one.
   */
  /**
   * Whether the goal's session, as it is now, is one a person talks with: an
   * interactive goal's own build session. Reviews, plans and the sessions the
   * factory starts by itself (a review's fix, feedback, open tasks) run alone.
   */
  private chatting(goal: Goal): boolean {
    return goal.interactive === true && !goal.reviewOnly && !isReview(goal) && !isPlan(goal) && !isFix(goal) && goal.feedback?.running !== true && goal.openspec?.running !== true;
  }

  /**
   * A person opens a conversation on a goal that ran by itself: from here on
   * it is an interactive goal, and a session starts on its branch that waits
   * for their messages. Why they stepped in is kept with the goal's events.
   */
  async openChat(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const reason = chatReason(body.reason);
    if (!reason) throw new HttpError(400, `Say why you are stepping in: one of ${CHAT_REASONS.map((r) => r.id).join(", ")}`);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length > 20_000) throw new HttpError(400, "Keep the first message under 20,000 characters");
    const model = this.model(body.model);
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.reviewOnly) throw new HttpError(409, "This goal only reviews a pull request the factory did not open, so no session changes its branch");
    if (goal.status === "running" || goal.status === "queued") throw new HttpError(409, "A session is still going for this goal. Open the chat once it has finished, or stop it first");
    if (!OPENABLE.includes(goal.status)) throw new HttpError(409, goal.status === "waiting" ? "This goal waits for your answer; give that first" : `The goal is ${goal.status}; start a new task instead`);
    const at = new Date().toISOString();
    const updated = (await this.update(goalId, { interactive: true, status: "queued", stage: "build", followUp: text.length >= 2 ? text : CHAT_OPENING, ...(model ? { model } : {}) })) ?? goal;
    await this.record(goalId, [
      { at, type: "chat.opened", text: `Why: ${chatReasonLabel(reason)}`, data: { reason } },
      ...(text.length >= 2 ? [{ at, type: "person.message", text, data: { chat: true } }] : []),
    ]);
    void this.tick();
    return updated;
  }

  /** A person stops the turn an interactive session is in, or finishes the chat: the session then delivers and ends. */
  async chatControl(goalId: string, input: unknown): Promise<Goal> {
    const action = typeof input === "object" && input !== null ? (input as Record<string, unknown>).action : undefined;
    if (action !== "stop" && action !== "finish") throw new HttpError(400, 'Say what to do: { action: "stop" } for the turn that is running, or { action: "finish" } to end the chat');
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running" || !this.chatting(goal)) throw new HttpError(409, "No interactive session is open for this goal");
    const at = new Date().toISOString();
    const chat = goal.chat ?? { waiting: false, since: at, inbox: [] };
    if (action === "stop") {
      if (chat.waiting) throw new HttpError(409, "The session is not in a turn; it waits for your message");
      if (chat.stop) return goal;
      const updated = (await this.update(goalId, { chat: { ...chat, stop: true } })) ?? goal;
      await this.record(goalId, [{ at, type: "person.chat", text: "You stopped this turn" }]);
      return updated;
    }
    if (chat.finish) return goal;
    const updated = (await this.update(goalId, { chat: { ...chat, finish: true } })) ?? goal;
    await this.record(goalId, [{ at, type: "person.chat", text: chat.waiting ? "You finished the chat: the session delivers its work and ends" : "You finished the chat: the session delivers its work and ends after the turn it is in" }]);
    return updated;
  }

  /**
   * An interactive session asks, through the broker. Between two turns
   * (`waiting`) it gets the messages that are there, as one, or word that
   * the person is done. In a turn it only learns whether to stop it.
   */
  async chatTake(goalId: string, session: number | undefined, waiting: boolean): Promise<ChatTake> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running") throw new HttpError(409, `Goal is ${goal.status}, not running`);
    this.sameSession(goal, session);
    if (!this.chatting(goal)) throw new HttpError(403, "This session is not an interactive one");
    const at = new Date().toISOString();
    const chat = goal.chat ?? { waiting: false, since: at, inbox: [] };
    if (!waiting) {
      // Working, and that is all the board needs to know of it.
      if (chat.stop || chat.waiting || !goal.chat) await this.update(goalId, { chat: { ...chat, waiting: false, until: undefined, stop: undefined, ...(chat.waiting || !goal.chat ? { since: at } : {}) } });
      return chat.stop ? { stop: true } : {};
    }
    if (chat.inbox.length > 0) {
      await this.update(goalId, { chat: { ...chat, waiting: false, until: undefined, since: at, inbox: [], stop: undefined } });
      return { message: chat.inbox.join("\n\n") };
    }
    if (chat.finish) return { finish: true };
    if (!chat.waiting || chat.stop || !goal.chat) await this.update(goalId, { chat: { ...chat, waiting: true, since: at, until: new Date(Date.now() + this.config.chat.idleMinutes * 60_000).toISOString(), stop: undefined } });
    return {};
  }

  private sameSession(goal: Goal, session: number | undefined): void {
    if (session !== undefined && session !== goal.sessions) throw new HttpError(409, "This is not the goal's current session; its report is not taken");
  }

  /** Events from a session pod, relayed by the broker: taken from the goal's latest session only. */
  async recordFrom(goalId: string, session: number, events: NewSessionEvent[]): Promise<void> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    this.sameSession(goal, session);
    await this.record(goalId, events);
  }

  /**
   * The session's own report, relayed by the broker. Only a running goal can
   * be finished, and only by the session that runs (the broker passes its
   * number; a simulated session has none).
   */
  async finish(goalId: string, input: unknown, session?: number): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running") throw new HttpError(409, `Goal is ${goal.status}, not running`);
    this.sameSession(goal, session);
    if (isReview(goal)) throw new HttpError(409, "A review is running for this goal; it ends with a review, not a result");
    if (isPlan(goal)) throw new HttpError(409, "A plan session is running for this goal; it ends with a plan, not a result");
    const summary = typeof body.summary === "string" ? body.summary.slice(0, 4000) : "";
    const prUrl = typeof body.prUrl === "string" ? body.prUrl : undefined;
    const prId = Number.isInteger(body.prId) ? (body.prId as number) : undefined;
    let patch: Partial<Goal>;
    if (body.outcome === "pushed" && prUrl) patch = { status: "pr_open", stage: "review", prUrl, prId, summary };
    // A follow-up that only answered (no new commits) leaves an open pull request open.
    else if (body.outcome === "no_changes" && goal.prId !== undefined) patch = { status: "pr_open", stage: "review", summary };
    else if (body.outcome === "no_changes") patch = { status: "no_changes", summary };
    else patch = { status: "failed", summary: summary || "The session failed without saying why" };
    const ended = patch.status!;
    // A question nobody answered while the session ran: the goal waits for the person, and what was pushed is not reviewed yet.
    const parked = goal.question !== undefined && goal.question.answer === undefined && ended !== "failed";
    if (parked) patch = { ...patch, status: "waiting", waitingFor: "question" };
    else patch = { ...patch, question: undefined };
    // Tasks of the OpenSpec change that are still open: the factory goes on with them by itself, before any review.
    const more = patch.status === "pr_open" ? this.afterTasks(goal, body) : undefined;
    if (goal.openspec) patch = { ...patch, openspec: more?.openspec ?? { ...goal.openspec, running: false } };
    if (more?.followUp) patch = { ...patch, status: "queued", stage: "build" };
    const follows = patch.status === "pr_open" ? this.afterAuthor(goal, body, patch) : undefined;
    const next = this.unmetCriteria(goal, body, patch, follows) ?? follows;
    const updated = (await this.update(goalId, { ...patch, ...next?.patch, chat: undefined, followUp: more?.followUp, ...(goal.feedback?.running ? { feedback: { ...goal.feedback, running: false } } : {}) })) ?? goal;
    // Sent while the session was ending: it never saw them, and they are not passed on silently.
    const unread = goal.chat?.inbox.length ?? 0;
    await this.record(goalId, [
      { at: new Date().toISOString(), type: `factory.${ended}`, text: updated.summary ?? ended }, ...(more?.events ?? []), ...(next?.events ?? []),
      ...(unread > 0 ? [{ at: new Date().toISOString(), type: "chat.unread", text: `The session ended before it took your last ${unread === 1 ? "message" : `${unread} messages`}. Send ${unread === 1 ? "it" : "them"} again to start a new session.` }] : []),
      ...(parked ? [{ at: new Date().toISOString(), type: "question.parked", text: `The session ended without an answer to its question. It waits for you:\n\n${goal.question!.text}` }] : []),
    ]);
    await this.countOutcome(ended === "failed");
    if (ended === "pr_open") await this.writeBack(goalId, "prOpen");
    void this.tick();
    return updated;
  }

  /**
   * What follows a build session of a goal with an OpenSpec change: the
   * broker read the change's tasks from the pushed branch, and while some are
   * open and the last session got somewhere, the next session takes them.
   */
  private afterTasks(goal: Goal, body: Record<string, unknown>): { openspec: GoalOpenSpec; followUp?: string; events: NewSessionEvent[] } | undefined {
    const seen = body.openspec as { done?: unknown; total?: unknown; open?: unknown } | undefined;
    if (!goal.openspec || typeof seen !== "object" || seen === null || !Number.isInteger(seen.done) || !Number.isInteger(seen.total)) return undefined;
    const at = new Date().toISOString();
    const tasks = { done: seen.done as number, total: seen.total as number };
    const open = (Array.isArray(seen.open) ? seen.open : []).filter((t): t is string => typeof t === "string").map((t) => t.slice(0, 500));
    const state: GoalOpenSpec = { ...goal.openspec, tasks, running: false };
    const progress = `${tasks.done} of ${tasks.total} tasks of the change are done`;
    if (tasks.done >= tasks.total) return { openspec: state, events: [{ at, type: "openspec.done", text: `All ${tasks.total} tasks of the change are done`, data: tasks }] };
    // No new commit, or no task more than before: another session would do the same again.
    if (body.outcome !== "pushed" || tasks.done <= (goal.openspec.tasks?.done ?? -1)) {
      return { openspec: state, events: [{ at, type: "openspec.stalled", text: `${progress}, and the last session ticked none. It waits for you: reply to say what is in the way.`, data: tasks }] };
    }
    const max = this.config.openspec.maxSessions;
    if (goal.openspec.sessions >= max) {
      return { openspec: state, events: [{ at, type: "openspec.limit", text: `${progress}, and the factory has gone on by itself ${max} time${max === 1 ? "" : "s"} (openspec.maxSessions). It waits for you: reply to have it go on.`, data: tasks }] };
    }
    return {
      openspec: { ...state, sessions: goal.openspec.sessions + 1, running: true }, followUp: continueMessage(open, tasks.total),
      events: [{ at, type: "openspec.continue", text: `${progress}. The next session goes on with the open ones.`, data: tasks }],
    };
  }

  /**
   * The author says it could not fully meet a criterion: a person decides
   * before a reviewer looks, since a review would only find the same and no
   * round with the author can settle it. `follows` is what would have come next.
   */
  private unmetCriteria(goal: Goal, body: Record<string, unknown>, patch: Partial<Goal>, follows: { patch: Partial<Goal> } | undefined): { patch: Partial<Goal>; events: NewSessionEvent[] } | undefined {
    if ((patch.status !== "pr_open" && patch.status !== "no_changes") || this.chatting(goal)) return undefined;
    const criteria = acceptanceCriteria(goal);
    const unmet = readUnmet(body.unmet, criteria.length);
    if (unmet.length === 0) return undefined;
    const at = new Date().toISOString();
    const text = unmetQuestion(criteria, unmet);
    const review = follows?.patch.review;
    return {
      patch: {
        status: "waiting", waitingFor: "question", question: { text, at, session: goal.sessions ?? 1, asked: 0, unmet, ...(review ? { review: true } : {}) },
        // What the author answered to the findings is kept; the review itself waits.
        ...(review && goal.review ? { review: { ...review, state: "held", reason: "the author says a criterion cannot be fully met, and that is yours to decide" } } : {}),
      },
      events: [{ at, type: "question.unmet", text, data: { criteria: unmet.map((item) => item.criterion) } }],
    };
  }

  /** The criteria with a person's decision on what was not met, where the goal keeps them. */
  private decided(goal: Goal, reply?: string): Partial<Goal> {
    const unmet = goal.question?.unmet;
    if (!unmet) return {};
    const criteria = decideUnmet(acceptanceCriteria(goal), unmet, reply);
    return goal.plan?.criteria?.length ? { plan: { ...goal.plan, criteria } } : { criteria };
  }

  /** A person accepts the criteria the author could not fully meet, as the change has them. The review, when there is one, judges with that. */
  async acceptUnmet(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "waiting" || goal.waitingFor !== "question" || !goal.question?.unmet) throw new HttpError(409, "No criterion is waiting for your decision on this goal");
    const at = new Date().toISOString();
    const review = goal.question.review && goal.prId !== undefined;
    const round = goal.review?.round ?? 0;
    const next: Partial<Goal> = review
      ? { status: "queued", stage: "review", review: { ...goal.review, state: "queued", reason: undefined, round, findings: goal.review?.findings ?? [] } }
      : { status: goal.prId !== undefined ? "pr_open" : "no_changes" };
    const updated = (await this.update(goalId, { ...next, ...this.decided(goal), waitingFor: undefined, question: undefined })) ?? goal;
    await this.record(goalId, [
      { at, type: "question.accepted", text: `You accepted ${goal.question.unmet.length === 1 ? "the criterion" : "the criteria"} as the change has ${goal.question.unmet.length === 1 ? "it" : "them"}` },
      ...(review ? [{ at, type: "review.queued", text: `Waiting for a review session (round ${round + 1})` }] : []),
    ]);
    void this.tick();
    return updated;
  }

  /**
   * What follows a session that left the goal with a pull request, when
   * review is on: a review session, unless nothing changed and nothing is
   * disputed. A person's own reply starts the rounds again.
   */
  private afterAuthor(goal: Goal, body: Record<string, unknown>, patch: Partial<Goal>): { patch: Partial<Goal>; events: NewSessionEvent[] } | undefined {
    if (!reviewOn(this.config, findRepo(this.config, goal.repoId))) return undefined;
    const at = new Date().toISOString();
    // A conversation was worked on with a person watching: no review follows by itself. They ask for one on the board when they want it.
    // Switched off for this task when it was started. A review a person asked for still gets its rounds with the author.
    if (goal.noReview && !isFix(goal)) return body.outcome === "pushed" ? { patch: {}, events: [{ at, type: "review.skipped", text: "No AI review: it was switched off for this task. Ask for one on the board when you want it" }] } : undefined;
    if (this.chatting(goal)) return body.outcome === "pushed" ? { patch: {}, events: [{ at, type: "review.skipped", text: "No AI review after a conversation. Ask for one on the board when you want it" }] } : undefined;
    const answering = isFix(goal);
    let findings = goal.review?.findings ?? [];
    const round = goal.followUp ? 0 : goal.review?.round ?? 0;
    if (answering) {
      const given = new Map((Array.isArray(body.answers) ? body.answers : [])
        .filter((a): a is Record<string, unknown> => typeof a === "object" && a !== null && typeof (a as Record<string, unknown>).id === "string")
        .map((a) => [a.id as string, { round, kind: a.kind === "disagree" ? "disagree" : "fixed", reason: text(a.reason, 500) } satisfies FindingAnswer]));
      findings = findings.map((f) => ({ ...f, answers: [...f.answers, given.get(f.id) ?? { round, kind: "fixed", reason: "" }] }));
    }
    const disputes = answering && findings.some((f) => f.answers.at(-1)?.kind === "disagree");
    if (body.outcome !== "pushed" && !disputes) {
      // A person's reply that only got an answer changes nothing about the review.
      if (!answering) return undefined;
      const reason = "the author pushed no change and disputed no finding";
      return { patch: { review: { ...goal.review!, state: "held", reason, findings } }, events: [{ at, type: "review.held", text: `Review held for you: ${reason}` }] };
    }
    const review: Review = { ...goal.review, state: "queued", round, findings };
    return { patch: { status: "queued", stage: "review", review, summary: patch.summary }, events: [{ at, type: "review.queued", text: `Waiting for a review session (round ${round + 1})` }] };
  }

  /**
   * A person asks for a review of a pull request the factory did not open.
   * It becomes a goal whose only sessions are review sessions: the same
   * independent, read-only reviewer as for the factory's own changes, with
   * the pull request's title and description as the task. Nothing is built
   * and nothing is pushed to that branch; the outcome is a comment.
   */
  async reviewPullRequest(input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    const repo = findRepo(this.config, repoId);
    if (!repo) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    // The number, or the pull request's address, which ends in it.
    const named = String(body.pullRequest ?? "").trim();
    // Azure DevOps ends a pull request's address in /pullrequest/<number>, GitHub in /pull/<number>.
    const number = /^#?(\d{1,9})$/.exec(named)?.[1] ?? /\/pull(?:request)?\/(\d{1,9})(?:[/?#].*)?$/i.exec(named)?.[1];
    if (!number || Number(number) < 1) throw new HttpError(400, "Give the pull request's number, or its address ending in /pullrequest/<number> (Azure DevOps) or /pull/<number> (GitHub)");
    const id = Number(number);
    const model = this.model(body.model);
    if (!this.pullRequests?.details) throw new HttpError(409, "This factory cannot read pull requests, so it cannot review one it did not open");
    const going = (await this.store.listGoals()).find((g) => g.repoId === repoId && g.prId === id && !FINAL_STATUSES.includes(g.status));
    if (going) throw new HttpError(409, `Pull request ${id} is already on the board, as "${going.title}". Open that goal and ask for a review there`);
    let pr: PullRequestDetails;
    try {
      pr = await this.pullRequests.details(repoId, id);
    } catch (error) {
      throw new HttpError(502, `Could not read pull request ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (pr.state !== "active") throw new HttpError(409, `Pull request ${id} is ${pr.state === "completed" ? "merged" : "abandoned"}; only an open one is reviewed`);
    if (pr.fork) throw new HttpError(409, `Pull request ${id} comes from another repository (a fork). The factory reviews branches of ${repo.repository} only`);
    if (!usableBranch(pr.source) || !usableBranch(pr.target)) throw new HttpError(409, `Pull request ${id} has a branch name the factory does not handle (${pr.source} into ${pr.target})`);

    const goalId = newGoalId();
    const now = new Date().toISOString();
    const title = `Review: ${pr.title || `pull request ${id}`}`.slice(0, 120);
    // What the reviewer is told the change is for: the pull request's own words.
    const description = [`Pull request ${id}: ${pr.title}`, pr.description || "(The pull request has no description.)"].join("\n\n");
    const goal: Goal = {
      id: goalId, title, description, source: "review", reviewOnly: true, repoId, ...(model ? { model } : {}),
      // The diff is against the branch the pull request goes into, whichever that is.
      startBranch: pr.target, branch: pr.source, prId: id, prUrl: pr.url,
      status: "queued", stage: "review", review: { state: "queued", round: 0, findings: [] }, createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(goalId, [
      { at: now, type: "review.requested", text: `You asked for a review of pull request ${id} (${pr.source} into ${pr.target}), which the factory did not open. It is only reviewed: nothing is built or pushed` },
      { at: now, type: "review.queued", text: "Waiting for a review session (round 1)" },
    ]);
    void this.tick();
    return goal;
  }

  /**
   * A person's choice of what a review says on a pull request the factory did
   * not open: the findings they ticked, or nothing. The comment is made here
   * from the stored review, and the broker posts it.
   */
  async publishReview(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const review = goal.review;
    if (!this.config.review.publish) throw new HttpError(403, "Publishing a review on a pull request is off (review.publish in factory.yaml)");
    if (!goal.reviewOnly || !review?.publication) throw new HttpError(409, "This goal has no review that waits to be published");
    if (review.publication.state !== "waiting") throw new HttpError(409, review.publication.state === "published" ? "This review is already on the pull request" : "You chose to publish nothing of this review. Ask for the review again to get a new one");
    if (this.publishing.has(goalId)) throw new HttpError(409, "This review is being published");
    const at = new Date().toISOString();
    if (body.nothing === true) {
      await this.record(goalId, [{ at, type: "review.kept", text: "You published nothing of this review; the pull request has no comment from it" }]);
      return (await this.update(goalId, { review: { ...review, publication: { state: "kept" } } })) ?? goal;
    }
    const ids = Array.isArray(body.findings) ? body.findings.filter((id): id is string => typeof id === "string").slice(0, 100) : [];
    const chosen = chosenComment(review, ids);
    if (!chosen) throw new HttpError(400, review.findings.length > 0 ? "Tick at least one of this review's findings, or publish nothing" : "This review has no such finding");
    if (goal.prId === undefined || !this.pullRequests?.comment) throw new HttpError(409, "This factory cannot comment on pull requests");
    this.publishing.add(goalId);
    try {
      await this.pullRequests.comment(goal, chosen.text, chosen.open);
    } catch (error) {
      throw new HttpError(502, `The comment was not posted on the pull request: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.publishing.delete(goalId);
    }
    const count = chosen.findings.length;
    await this.record(goalId, [{ at, type: "review.published", text: count > 0 ? `Published ${count} of ${review.findings.length} finding${review.findings.length === 1 ? "" : "s"} on the pull request: ${chosen.findings.join(", ")}` : "Published the review's outcome on the pull request", data: { findings: chosen.findings } }]);
    return (await this.update(goalId, { review: { ...review, publication: { state: "published", findings: chosen.findings } } })) ?? goal;
  }

  /** Reviews whose comment is on its way to the broker, against a double click. */
  private publishing = new Set<string>();

  /**
   * A person asks for a review of the pull request as it is now: the first
   * one where review is off for the repository, or a fresh one after a pass,
   * a hold or a push of their own. It is the same independent, read-only
   * session as any review, counted from round one, and what follows it is
   * the same too.
   */
  /**
   * Auto-fix switched on or off for a goal that is already there. It counts
   * from the next look at the pull request: a conflict or a failed build that
   * is there then is handled, whenever it came about.
   */
  async setAutoFix(goalId: string, input: unknown): Promise<Goal> {
    const on = (typeof input === "object" && input !== null ? (input as Record<string, unknown>).on : undefined);
    if (typeof on !== "boolean") throw new HttpError(400, "Say whether auto-fix is on: { on: true } or { on: false }");
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.reviewOnly) throw new HttpError(409, "The factory did not open this pull request and changes nothing on it, so there is nothing for auto-fix to do");
    if (goal.status === "merged" || goal.status === "abandoned") throw new HttpError(409, `The goal is ${goal.status}; its pull request is closed`);
    if ((goal.autoFix === true) === on) return goal;
    const updated = (await this.update(goalId, { autoFix: on ? true : undefined })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "person.autofix", text: on ? "You switched auto-fix on: a conflict with the target branch is rebased away, and a failed build starts a session" : "You switched auto-fix off: a conflict or a failed build waits for you" }]);
    // Looked at now, not at the next round: a conflict or a failed build that is already there starts its session at once.
    if (on) {
      this.prCheckedAt.delete(goalId);
      void this.tick();
    }
    return updated;
  }

  async requestReview(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status === "running" || goal.status === "queued") throw new HttpError(409, isReview(goal) ? "A review of this goal is already waiting or running" : "A session is still going; ask for a review once it has finished");
    if (goal.status !== "pr_open" || goal.prId === undefined) throw new HttpError(409, `The goal is ${goal.status}; a review needs an open pull request`);
    const at = new Date().toISOString();
    const again = goal.review !== undefined;
    const review: Review = { state: "queued", round: 0, findings: [] };
    const updated = (await this.update(goalId, { status: "queued", stage: "review", review })) ?? goal;
    await this.record(goalId, [{ at, type: "review.requested", text: again ? "You asked for the pull request to be reviewed again, as it is now" : "You asked for a review of the pull request" }, { at, type: "review.queued", text: "Waiting for a review session (round 1)" }]);
    void this.tick();
    return updated;
  }

  /**
   * A review session's report, relayed by the broker. The verdicts are checked
   * and judged here, on the control side. The answer is the comment for the
   * pull request, which the broker posts.
   */
  async finishReview(goalId: string, input: unknown, session?: number, verified?: VerifiedChange): Promise<{ goal: Goal; comment: string }> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running" || !isReview(goal)) throw new HttpError(409, `Goal is ${goal.status}${goal.stage === "review" ? "" : `, in ${goal.stage}`}; no review is running for it`);
    this.sameSession(goal, session);
    const report = cleanReport(input);
    // What the pod says about the change is checked against what the broker
    // found in Azure DevOps. A report that disagrees is held, whatever it says.
    if (verified) {
      const mismatch = reportMismatch(report.facts, verified);
      if (mismatch) report.facts.hold = mismatch;
      else {
        // The same commit: from here on the broker's own account of the change is the one that counts.
        const files = verified.files ?? [];
        const guarded = files.flatMap((file) => (file.from ? [file.path, file.from] : [file.path])).map((path) => ({ path, why: protectedPath(path) })).find((item) => item.why);
        report.facts = { head: verified.head!, files, lines: verified.lines ?? 0, guards: verified.guards ?? [], ...(guarded ? { hold: `the change touches ${guarded.path}: ${guarded.why}` } : {}) };
        report.checks = verified.checks ?? [];
      }
    }
    // Whether one reviewer is enough is decided here too, not only in the pod.
    const second = report.verdicts.length === 1 && !report.facts.hold && !report.problem ? secondNeeded(report, { ...this.config.review, second: kindSecond(goal.plan?.kind) }) : undefined;
    if (second) report.facts.hold = `the change needs a second reviewer (${second}) and one answered`;
    const prior = goal.review?.findings ?? [];
    const round = (goal.review?.round ?? 0) + 1;
    const criteria = acceptanceCriteria(goal);
    const unusable = report.verdicts.flatMap((v) => verdictProblems(v, report.facts.files.map((f) => f.path), prior.map((f) => f.id), criteria.length));
    if (unusable.length > 0) {
      report.problem ??= `the reviewer's answer could not be used (${unusable[0]})`;
      report.verdicts = [];
    }
    const judged = judge(report, prior, round, { ...this.config.review, criteria });
    const results = criteriaResults(criteria, report.verdicts.map((v) => v.criteria));
    const gaps = minorGaps(report.verdicts, round > 1 ? goal.review?.minorGaps ?? [] : [], round);
    // A pull request the factory did not open has no author session to go back to: the findings are for its author, as a comment.
    if (goal.reviewOnly && judged.state === "changes_requested") {
      judged.state = "held";
      judged.reason = `the reviewer asks for changes (${judged.findings.length} finding${judged.findings.length === 1 ? "" : "s"}); they are for the pull request's author, the factory changes nothing here`;
    }
    const design = designOf(goal, report, judged.state === "passed");
    const review: Review = {
      ...(design ? { design } : {}), ...(results.length > 0 ? { criteria: results } : {}), ...(gaps.length > 0 ? { minorGaps: gaps } : {}),
      state: judged.state, round, head: report.facts.head, ruleVersion: ruleVersion(), reviewers: report.verdicts.length,
      reason: judged.reason, findings: judged.findings, ...(report.verdicts[0]?.summary ? { summary: report.verdicts[0].summary.slice(0, 1000) } : {}),
      // Somebody else's pull request: the person picks what is published there, if anything.
      ...(goal.reviewOnly && this.config.review.publish ? { publication: { state: "waiting" as const } } : {}),
    };
    const back = judged.state === "changes_requested";
    const updated = (await this.update(goalId, back ? { status: "queued", stage: "build", review } : { status: "pr_open", stage: "review", review })) ?? goal;
    const list = judged.findings.map((f) => `- ${f.id} (${f.class.split("_").join(" ")}): ${f.text}`).join("\n");
    const line = judged.state === "passed" ? `Review passed: ${judged.reason}` : judged.state === "held" ? `Review held for you: ${judged.reason}` : `Review round ${round} asks for changes; the findings go back to the author`;
    const met = results.length > 0 ? `Acceptance criteria: ${criteriaSummary(results)}${results.filter((r) => r.status === "unsure").map((r) => `\n- ${CRITERION_LABEL.unsure}: ${r.text} (${r.note})`).join("")}` : "";
    const advice = gaps.length > 0 ? `Missing tests, for you to judge. Nothing was sent back for them:\n${gaps.map((gap) => `- ${gap}`).join("\n")}` : "";
    await this.record(goalId, [{ at: new Date().toISOString(), type: `review.${judged.state}`, text: [line, list, met, advice].filter(Boolean).join("\n\n"), data: { round, reviewers: report.verdicts.length, findings: judged.findings.length } }]);
    if (design) await this.record(goalId, [{ at: new Date().toISOString(), type: "review.design", text: designText(design), data: { round, notes: design.notes.length, checks: design.checks.length } }]);
    void this.tick();
    if (goal.reviewOnly) await this.record(goalId, [{ at: new Date().toISOString(), type: "review.unpublished", text: "Nothing is on the pull request yet. Choose in the review above which findings to publish there, or publish nothing" }]);
    return { goal: updated, comment: reviewComment(review) };
  }

  /**
   * Stop trigger: after `pauseAfterFailures` failed sessions in a row, the
   * factory pauses itself so a person looks at the tooling before more runs
   * fail the same way. A good run resets the count; a stopped one does not count.
   */
  private async countOutcome(failed: boolean): Promise<void> {
    const state = await this.store.getState();
    const failuresInRow = failed ? (state.failuresInRow ?? 0) + 1 : 0;
    const limit = this.config.sessions.pauseAfterFailures;
    if (failed && failuresInRow >= limit && !state.paused) {
      log("factory paused by stop trigger", { failuresInRow });
      await this.store.setState({ paused: true, reason: `${failuresInRow} sessions in a row failed. Look at why before resuming.`, by: "trigger", since: new Date().toISOString(), failuresInRow, ...(state.budget ? { budget: state.budget } : {}) });
    } else {
      await this.store.setState({ ...state, failuresInRow });
    }
    await this.publishStatus();
  }

  /**
   * Starts queued goals while there is room, and fails goals whose pod ended
   * without a report. A call that arrives during a pass makes the pass run
   * once more, so no change is missed, and resolves when that is done.
   */
  tick(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } finally {
        this.current = undefined;
      }
    })();
    return this.current;
  }

  private async pass(): Promise<void> {
    await this.followPullRequests();
    const goals = await this.store.listGoals();
    let running = 0;
    for (const goal of goals.filter((g) => g.status === "running")) {
      const state = await this.launcher.state(goal);
      const quietFor = Date.now() - Date.parse(goal.updatedAt);
      if (state !== "active" && quietFor > REPORT_GRACE_MS) {
        await this.failGoal(goal.id, `The session pod ${state === "missing" ? "disappeared" : "ended"} without reporting a result`);
      } else {
        running += 1;
      }
    }
    const state = await this.store.getState();
    // A pull request that is only reviewed is not the factory's work waiting for a person.
    const open = goals.filter((g) => g.status === "pr_open" && !g.reviewOnly).length;
    for (const queued of goals.filter((g) => g.status === "queued")) {
      if (state.paused) break;
      if (running >= this.config.sessions.maxConcurrent) break;
      // Backpressure: the person reviewing is the slow end; wait for them.
      // A follow-up on a goal that already has a pull request adds none.
      if (open >= this.config.sessions.maxOpenPullRequests && queued.prId === undefined) continue;
      // Tasks of one item run one after another: they tend to touch the same code.
      if (goals.some((g) => g.status === "running" && sameItem(g, queued))) continue;
      // A goal that has used its budget starts nothing more by itself: a person decides.
      const spent = overBudget(queued, this.config.goalBudget);
      if (spent) {
        await this.update(queued.id, { status: "waiting", waitingFor: "budget", budget: { extra: queued.budget?.extra ?? 0, reason: spent } });
        await this.record(queued.id, [{ at: new Date().toISOString(), type: "budget.held", text: `Held for you: ${spent}. Nothing more starts for this goal until you allow it.` }]);
        continue;
      }
      // A review, or the author answering one, is the factory's own session and not a follow-up.
      const reviewing = isReview(queued);
      const planning = isPlan(queued);
      const auto = reviewing || planning || isFix(queued) || queued.feedback?.running === true || queued.openspec?.running === true;
      const goal = (await this.update(queued.id, { sessions: (queued.sessions ?? 0) + 1, ...(auto ? { autoSessions: (queued.autoSessions ?? 0) + 1 } : {}) })) ?? queued;
      // A session that waits for a person lasts as long as the chat may, on top of a turn.
      const live = !auto && goal.interactive === true;
      // A review has its own time: two reviewers, each with room for a second try.
      const minutes = reviewing
        ? reviewSessionMinutes(reviewMinutes(this.config, findRepo(this.config, goal.repoId)), designWanted(goal.plan?.kind) !== undefined)
        : this.config.sessions.timeoutMinutes + (live ? this.config.chat.maxMinutes : 0);
      const exp = Math.floor(Date.now() / 1000) + minutes * 60 + 600;
      // The token is for this one session: the number is checked on what it sends.
      const token = signSessionToken({ goalId: goal.id, repoId: goal.repoId, session: goal.sessions ?? 1, exp, ...(reviewing ? { review: true } : {}), ...(planning ? { plan: true } : {}) }, this.signingKey);
      // Running before the pod exists, so that the previous session's token stops counting now.
      await this.update(goal.id, { status: "running", chat: live ? { waiting: false, since: new Date().toISOString(), inbox: [] } : undefined, ...(reviewing && goal.review ? { review: { ...goal.review, state: "running" } } : {}), ...(planning && goal.plan ? { plan: { ...goal.plan, state: "running" } } : {}) });
      try {
        const repo = findRepo(this.config, goal.repoId);
        // A reviewer only reads: it starts no product and needs no Docker engine.
        await this.launcher.launch(goal, token, { ...repo?.session, docker: !reviewing && !planning && dockerFor(this.config, repo), ...(live || reviewing ? { minutes } : {}) });
      } catch (error) {
        await this.failGoal(goal.id, `Could not start the session pod: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      await this.record(goal.id, [{ at: new Date().toISOString(), type: "factory.started", text: reviewing ? "Review session pod started" : planning ? "Plan session pod started" : isFix(goal) ? "Session pod started, answering the review" : goal.feedback?.running ? "Session pod started, answering the pull request" : "Session pod started" }]);
      if (!reviewing && !planning) await this.writeBack(goal.id, "started");
      running += 1;
    }
    await this.publishStatus();
  }

  /** Closes the loop on pull requests: a merged or abandoned one frees its place in the review queue. */
  private async followPullRequests(): Promise<void> {
    if (!this.pullRequests) return;
    const now = Date.now();
    for (const goal of await this.store.listGoals()) {
      // Merged or closed by a person while the goal asked them about a criterion: that is an answer too.
      const deciding = goal.status === "waiting" && goal.question?.unmet !== undefined;
      if ((goal.status !== "pr_open" && !deciding) || goal.prId === undefined) continue;
      const last = this.prCheckedAt.get(goal.id);
      if (last !== undefined && now - last < this.prCheckMs) continue;
      this.prCheckedAt.set(goal.id, now);
      let state: PullRequestState;
      let head: string | undefined;
      let feedback: PrFeedback | undefined;
      let conflicts = false;
      let standing: PrStanding | undefined;
      try {
        const seen = await this.pullRequests.state(goal);
        ({ state, head, feedback } = typeof seen === "string" ? { state: seen, head: undefined, feedback: undefined } : seen);
        conflicts = typeof seen !== "string" && seen.conflicts === true;
        standing = typeof seen !== "string" ? seen.standing : undefined;
      } catch (error) {
        log("pull request lookup failed", { goalId: goal.id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (state === "active") {
        if (deciding) continue;
        // Whose turn the pull request is (a draft, with reviewers, changes asked, approved) is kept for the board. It starts nothing.
        if (standing && !sameStanding(goal.pullRequest, standing)) await this.update(goal.id, { pullRequest: standing });
        // A pass is for one commit. When the pull request has moved on, it no longer says anything.
        if (goal.review?.state === "passed" && goal.review.head && head && head !== goal.review.head) {
          const reason = `the pull request changed after the review passed (it is at ${head.slice(0, 10)}, the review looked at ${goal.review.head.slice(0, 10)})`;
          await this.update(goal.id, { review: { ...goal.review, state: "held", reason } });
          await this.record(goal.id, [{ at: new Date().toISOString(), type: "review.held", text: `Review held for you: ${reason}` }]);
        }
        // Only what the factory built is answered by a session; a pull request it only reviews is left to its author.
        if ((feedback || conflicts) && !goal.reviewOnly) await this.takeFeedback(goal.id, head, feedback ?? { builds: [], comments: [] }, conflicts);
        continue;
      }
      const status = state === "completed" ? "merged" : "abandoned";
      await this.update(goal.id, { status, ...(deciding ? { waitingFor: undefined, question: undefined } : {}) });
      await this.record(goal.id, [{ at: new Date().toISOString(), type: `factory.${status}`, text: state === "completed" ? "The pull request was merged" : "The pull request was abandoned" }]);
      this.prCheckedAt.delete(goal.id);
      if (status === "merged") await this.writeBack(goal.id, "merged");
    }
  }

  /**
   * What an open pull request says back. New comments are kept for a person
   * to send (or sent at once, when set so); a build that failed on the
   * current commit starts a session that fixes it.
   */
  private async takeFeedback(goalId: string, head: string | undefined, seen: PrFeedback, conflicts = false): Promise<void> {
    const goal = await this.store.getGoal(goalId);
    if (!goal || goal.status !== "pr_open") return;
    let state = goal.feedback ?? NO_FEEDBACK;
    const fresh = this.config.feedback.comments === "off" ? [] : newComments(seen, state);
    if (fresh.length > 0) {
      state = { ...state, seenComments: [...state.seenComments, ...fresh.map((c) => c.id)].slice(-500), pending: [...state.pending, ...fresh].slice(-50) };
      await this.update(goalId, { feedback: state });
      const list = fresh.map((c) => `- ${c.author || "A reviewer"}${c.file ? ` on ${c.file}` : ""}: ${c.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
      await this.record(goalId, [{ at: new Date().toISOString(), type: "feedback.comments", text: `${fresh.length} new comment${fresh.length === 1 ? "" : "s"} on the pull request\n\n${list}`, data: { comments: fresh.length } }]);
    }
    // Auto-fix is the task's own switch: its failed builds are answered whatever the factory-wide setting says.
    const build = this.config.feedback.builds || goal.autoFix ? buildToFix(seen, state, head) : undefined;
    const comments = this.config.feedback.comments === "auto" ? state.pending : [];
    // A conflict is acted on once for each commit the branch is at.
    let conflict: string | undefined;
    if (goal.autoFix && conflicts && head && !(state.handledConflicts ?? []).includes(head)) {
      const repo = findRepo(this.config, goal.repoId);
      if (repo?.baseBranch && !goal.startBranch) {
        // There the branch is rebuilt from the base branch every session; a rebase by the runner is not built for it.
        state = { ...state, handledConflicts: [...(state.handledConflicts ?? []), head].slice(-20) };
        await this.update(goalId, { feedback: state });
        await this.record(goalId, [{ at: new Date().toISOString(), type: "feedback.conflict", text: `The pull request conflicts with ${repo.defaultBranch}. Auto-fix does not rebase in a repository with a base branch (${repo.baseBranch}); reply to the goal and the session's move onto ${repo.defaultBranch} is made again.` }]);
      } else {
        conflict = head;
      }
    }
    if (build || comments.length > 0 || conflict) await this.startFeedback(goal, state, build, comments, conflict);
  }

  /** Starts the author's next session on what the pull request said back, unless the goal has had its share of those. */
  private async startFeedback(goal: Goal, state: GoalFeedback, build: PrBuild | undefined, comments: PrComment[], conflict?: string): Promise<Goal> {
    const at = new Date().toISOString();
    const handledBuilds = build ? [...state.handledBuilds, build.id].slice(-50) : state.handledBuilds;
    if (conflict) state = { ...state, handledConflicts: [...(state.handledConflicts ?? []), conflict].slice(-20) };
    const max = this.config.feedback.maxSessions;
    if (state.sessions >= max) {
      // Said once, and the build is not looked at again: a person takes it from here.
      const updated = (await this.update(goal.id, { feedback: { ...state, handledBuilds, limitNoted: true } })) ?? goal;
      if (!state.limitNoted) await this.record(goal.id, [{ at, type: "feedback.limit", text: `The pull request has more feedback, and ${max} session${max === 1 ? " has" : "s have"} already answered feedback for this goal (feedback.maxSessions). It waits for you.` }]);
      return updated;
    }
    const sent = new Set(comments.map((c) => c.id));
    const repo = findRepo(this.config, goal.repoId);
    const target = repo ? targetFor(repo, goal) : "the default branch";
    // On a branch the goal made, the runner rebases before anything else: for a conflict, and with auto-fix also before
    // a failed build is looked at, since a build can fail on what the target has since changed.
    // Not where a person named another branch for the pull request to go into: the runner rebases onto where the task started.
    const rebases = (conflict !== undefined || (goal.autoFix === true && build !== undefined)) && !goal.sameBranch && !goal.targetBranch && !(repo?.baseBranch && !goal.startBranch);
    const rest = build || comments.length > 0 ? feedbackMessage(build, comments) : "";
    const message = [conflict ? conflictMessage(target, goal.sameBranch === true || goal.targetBranch !== undefined) : "", rest].filter(Boolean).join("\n\n");
    const feedback: GoalFeedback = { ...state, handledBuilds, pending: state.pending.filter((c) => !sent.has(c.id)), sessions: state.sessions + 1, running: true, limitNoted: false, rebase: rebases ? { only: rest === "" } : undefined };
    const updated = (await this.update(goal.id, { status: "queued", stage: "build", followUp: message, feedback })) ?? goal;
    await this.record(goal.id, [{ at, type: "feedback.sent", text: message, data: { ...(build ? { build: build.id } : {}), comments: comments.length, ...(conflict ? { conflict } : {}), line: feedbackLine(build, comments, conflict !== undefined) } }]);
    void this.tick();
    return updated;
  }

  /**
   * A person's click on the comments waiting for a goal: send them to the
   * author's next session, or put them aside.
   */
  async sendFeedback(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const state = goal.feedback ?? NO_FEEDBACK;
    if (state.pending.length === 0) throw new HttpError(409, "No comments from the pull request are waiting for this goal");
    if (body.dismiss === true) {
      await this.record(goalId, [{ at: new Date().toISOString(), type: "feedback.dismissed", text: `${state.pending.length} comment${state.pending.length === 1 ? "" : "s"} from the pull request put aside; the agent is not told` }]);
      return (await this.update(goalId, { feedback: { ...state, pending: [] } })) ?? goal;
    }
    if (goal.status !== "pr_open") throw new HttpError(409, goal.status === "running" || goal.status === "queued" ? "A session is still going; send the comments once it has finished" : `The goal is ${goal.status}; its pull request is no longer open`);
    if (state.sessions >= this.config.feedback.maxSessions) throw new HttpError(409, `${state.sessions} sessions have already answered feedback for this goal, the limit (feedback.maxSessions). Reply to the goal yourself, or start a new task.`);
    return this.startFeedback(goal, state, undefined, state.pending);
  }

  private async failGoal(goalId: string, summary: string): Promise<void> {
    const goal = await this.store.getGoal(goalId);
    if (goal && isReview(goal) && goal.prId !== undefined) {
      // The change and its pull request are as they were; only the review did not happen. A person decides.
      const reason = summary.replace("The session pod", "the review session's pod").replace("Could not start the session pod", "the review session's pod could not start");
      await this.update(goalId, { status: "pr_open", review: { ...goal.review!, state: "held", reason } });
      await this.record(goalId, [{ at: new Date().toISOString(), type: "review.held", text: `Review held for you: ${reason}` }]);
      await this.countOutcome(true);
      return;
    }
    if (goal && isPlan(goal)) {
      // No plan is not a reason to stop: the task is built as it was asked.
      await this.finishPlan(goalId, { problem: summary.replace("The session pod", "the plan session's pod").replace("Could not start the session pod", "the plan session's pod could not start") });
      return;
    }
    await this.update(goalId, { status: "failed", summary, ...(goal?.openspec ? { openspec: { ...goal.openspec, running: false } } : {}) });
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.failed", text: summary }]);
    await this.countOutcome(true);
  }

  /**
   * What a plan session reported. The answer is read here, not in the pod. A
   * clear plan is built at once or waits to be accepted (plan.gate); a task
   * that is not clear waits with its questions; no usable answer means the
   * task is built as it was asked.
   */
  async finishPlan(goalId: string, input: unknown, session?: number): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (!isPlan(goal) || !goal.plan) throw new HttpError(409, "This goal has no plan session running");
    this.sameSession(goal, session);
    const at = new Date().toISOString();
    const round = goal.plan.round + 1;
    if (this.drafting(goal) && goal.draft) {
      // A drafting session answers with a draft, never with a plan, and nothing follows by itself: it waits for a person.
      const drafted = typeof body.problem === "string" && body.problem ? { questions: [], problem: body.problem.slice(0, 400) } : readDraft(typeof body.answer === "string" ? body.answer.slice(0, 60_000) : undefined);
      const draft = { ...goal.draft, state: "ready" as const, questions: drafted.questions, problem: drafted.problem, ...(drafted.item ? { item: drafted.item } : {}) };
      const updated = (await this.update(goalId, { status: "waiting", waitingFor: "draft", stage: "design", draft, plan: { ...goal.plan, state: drafted.item ? "ready" : "unclear", round }, ...(drafted.item ? { title: drafted.item.title } : {}) })) ?? goal;
      await this.record(goalId, [drafted.item
        ? { at, type: "draft.ready", text: draftText(drafted.item, drafted.questions), data: { round, criteria: drafted.item.acceptanceCriteria.length, questions: drafted.questions.length } }
        : { at, type: "draft.problem", text: `No usable draft: ${drafted.problem}. Reply to have the request looked at again${goal.draft.item ? "; the earlier draft is still there" : ""}.` }]);
      return updated;
    }
    const needs = this.needsChange(goal);
    const read = typeof body.problem === "string" && body.problem ? { problem: body.problem.slice(0, 400) } : readPlan(typeof body.answer === "string" ? body.answer.slice(0, 60_000) : undefined, { proposal: needs });
    let plan: Plan;
    let patch: Partial<Goal>;
    let event: NewSessionEvent;
    if (!read.plan && needs) {
      // Without a proposal there is nothing to build from: unlike a plain plan, this one cannot be skipped.
      plan = { ...goal.plan, state: "unclear", round, problem: read.problem ?? "no usable proposal", questions: [] };
      patch = { status: "waiting", waitingFor: "plan", stage: "design" };
      event = { at, type: "plan.unclear", text: `No OpenSpec proposal: ${plan.problem}. This goal is built from a change, so it waits for you: reply to have the task looked at again.`, data: { round, steps: 0, questions: 0 } };
    } else if (!read.plan && (kindWaits(goal.plan.kind) || newTestsOpen(goal.plan))) {
      // Nobody knows yet what kind of task it is, or an earlier check came to one that waits: a check that failed
      // is no reason to build it unseen.
      plan = { ...goal.plan, state: "unclear", round, problem: read.problem ?? "no usable plan", questions: [] };
      patch = { status: "waiting", waitingFor: "plan", stage: "design" };
      event = { at, type: "plan.unclear", text: `No plan: ${plan.problem}. ${goal.plan.kind ? `This task waits for you because ${kindWaits(goal.plan.kind) ?? TESTS_WAIT}` : "What kind of task it is is not known, so it waits for you"}: reply to have it looked at again, or build it ${goal.plan.steps.length > 0 ? "with the earlier plan" : "as it was asked"}.`, data: { round, steps: 0, questions: 0 } };
    } else if (!read.plan) {
      plan = { ...goal.plan, state: "skipped", round, problem: read.problem ?? "no usable plan" };
      patch = { status: "queued", stage: "build" };
      event = { at, type: "plan.skipped", text: `No plan: ${plan.problem}. The task is built as it was asked.` };
    } else {
      const { ready, ...answer } = read.plan;
      // What a person said about the kind stands, whatever this check made of it.
      const kind = goal.plan.kind?.by === "person" ? goal.plan.kind : answer.kind ?? goal.plan.kind;
      // Some kinds always wait for a person, and so does a plan that does not say its kind. With openspec.approve
      // a proposal waits as well. None of it depends on plan.gate.
      const because = [kindWaits(kind), newTestsOpen(answer) ? TESTS_WAIT : undefined].filter(Boolean).join(", and ") || undefined;
      const waits = !ready || because !== undefined || this.config.plan.gate === "ask" || (needs && this.config.openspec.approve);
      plan = { ...answer, ...(kind ? { kind } : {}), state: !ready ? "unclear" : waits ? "ready" : "accepted", round };
      patch = waits ? { status: "waiting", waitingFor: "plan", stage: "design" } : { status: "queued", stage: "build", ...(needs ? { openspec: { changeId: changeId(goal), sessions: 0 } } : {}) };
      event = { at, type: ready ? "plan.ready" : "plan.unclear", text: `${planText(plan)}${ready && because ? `\n\nThis plan waits for you: ${because}.` : ""}`, data: { round, steps: plan.steps.length, questions: plan.questions.length } };
    }
    const updated = (await this.update(goalId, { ...patch, plan })) ?? goal;
    await this.record(goalId, [event]);
    void this.tick();
    return updated;
  }

  /**
   * A question from the running session, relayed by the broker. It goes on
   * the goal for a person to answer; the session keeps running and asks for
   * the answer until its wait is over.
   */
  async ask(goalId: string, input: unknown, session?: number): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 2000) : "";
    if (text.length < 2) throw new HttpError(400, "A question needs some text");
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running") throw new HttpError(409, `Goal is ${goal.status}, not running`);
    this.sameSession(goal, session);
    if (!this.config.questions.enabled || isReview(goal) || isPlan(goal)) throw new HttpError(403, "This session cannot park a question for a person");
    const asked = goal.question?.session === (goal.sessions ?? 1) ? goal.question.asked : 0;
    if (asked >= this.config.questions.max) throw new HttpError(409, `This session has asked ${asked} question${asked === 1 ? "" : "s"}, the limit`);
    const at = new Date().toISOString();
    const updated = (await this.update(goalId, { question: { text, at, session: goal.sessions ?? 1, asked: asked + 1 } })) ?? goal;
    await this.record(goalId, [{ at, type: "question.asked", text }]);
    return updated;
  }

  /** The answer to the running session's question, when a person has given one. */
  async answerFor(goalId: string, session?: number): Promise<{ answer?: string }> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    this.sameSession(goal, session);
    return goal.question?.answer !== undefined ? { answer: goal.question.answer } : {};
  }

  /**
   * A person's decision on a goal that reached its budget: one more budget on
   * top, and it goes on where it was; or leave it, and it stays as it is (a
   * pull request stays open, a review that had not run is held).
   */
  async decideBudget(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "waiting" || goal.waitingFor !== "budget") throw new HttpError(409, "This goal is not waiting for more budget");
    const at = new Date().toISOString();
    if (body.allow === true) {
      const updated = (await this.update(goalId, { status: "queued", waitingFor: undefined, budget: { extra: (goal.budget?.extra ?? 0) + 1 } })) ?? goal;
      await this.record(goalId, [{ at, type: "budget.allowed", text: "You allowed this goal one more budget" }]);
      void this.tick();
      return updated;
    }
    const review = goal.review && (goal.review.state === "queued" || goal.review.state === "changes_requested") ? { review: { ...goal.review, state: "held" as const, reason: "the goal's budget was used up before the review was settled" } } : {};
    const patch: Partial<Goal> = goal.prId !== undefined
      ? { status: "pr_open", stage: "review", ...review }
      : { status: "stopped", summary: "Left where it was when its budget was used up." };
    const updated = (await this.update(goalId, { ...patch, waitingFor: undefined, followUp: undefined, ...(goal.feedback?.running ? { feedback: { ...goal.feedback, running: false } } : {}) })) ?? goal;
    await this.record(goalId, [{ at, type: goal.prId !== undefined ? "budget.left" : "factory.stopped", text: goal.prId !== undefined ? "You left it as it is; the pull request stays open" : "Left where it was when its budget was used up." }]);
    void this.tick();
    return updated;
  }

  /**
   * A person asks on the goal's work item what the readiness check left open. What is written is the text they
   * sent, between the factory's own fixed lines, and only when factory.yaml allows it. Nothing follows by itself:
   * the goal goes on waiting until they have the item read again, answer here, or say to build it.
   */
  async askOnWorkItem(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length < 2 || text.length > QUESTION_LIMIT) throw new HttpError(400, `Write what to ask in 2 to ${QUESTION_LIMIT.toLocaleString("en-US")} characters`);
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.workItemId === undefined) throw new HttpError(409, "This goal did not start from a work item, so there is none to ask on. Answer here instead");
    if (!this.config.azureDevOps.tickets.writeBack?.questions || !this.workItems) throw new HttpError(403, "Asking on a work item is off (azureDevOps.tickets.writeBack.questions in factory.yaml)");
    if (goal.status !== "waiting" || goal.waitingFor !== "plan" || !goal.plan) throw new HttpError(409, "Nothing is open on this goal to ask about: it is not waiting on its readiness check");
    try {
      await this.workItems.update(goal.workItemId, { question: text });
    } catch (error) {
      throw new HttpError(502, `Work item ${goal.workItemId} was not written: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
    const at = new Date().toISOString();
    const updated = (await this.update(goalId, { asked: { at, text } })) ?? goal;
    await this.record(goalId, [{ at, type: "workitem.asked", text }]);
    return updated;
  }

  /**
   * The goal's work item as it reads now, after somebody answered on it: the task's text is made again from the
   * item, with what people wrote on it since the goal started, and the readiness check looks at it again.
   * `ticket` and `parent` are the control side's own fresh read.
   */
  async rereadWorkItem(goalId: string, ticket: TicketDetail, parent?: TicketDetail): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.workItemId === undefined || goal.workItemId !== ticket.id) throw new HttpError(409, "This goal did not start from that work item");
    if (goal.status !== "waiting" || goal.waitingFor !== "plan" || !goal.plan) throw new HttpError(409, "The work item is read again only while the goal waits on its readiness check");
    const under = goal.parentWorkItemId !== undefined ? parent : undefined;
    // People's own words only: what the factory wrote there itself is not an answer.
    const comments = ticket.comments.filter((comment) => comment.at > goal.createdAt).map((comment) => htmlToText(comment.html)).filter((text) => text && !ownComment(text));
    const description = ticketDescription(ticket, under, goal.startNote ?? "", comments);
    if (description === goal.description) throw new HttpError(409, `Nothing changed on work item ${ticket.id} since it was read: its text is as it was and there is no new comment. Answer here instead, or say to build it`);
    const ready = readiness(ticket, under);
    // As with an answer given here: looked at again until the checks are used up, then built with what is known.
    const next: Partial<Goal> = goal.plan.round < this.config.plan.maxRounds || this.needsChange(goal) || kindWaits(goal.plan.kind) !== undefined || newTestsOpen(goal.plan) !== undefined
      ? { status: "queued", stage: "design", waitingFor: undefined, plan: { ...goal.plan, state: "queued" } }
      : { status: "queued", stage: "build", waitingFor: undefined, plan: { ...goal.plan, state: "accepted" } };
    const updated = (await this.update(goalId, { ...next, description, title: ticket.title.slice(0, 120), readiness: { level: ready.level, notes: ready.notes }, criteria: criteriaOf(ticket.acceptanceCriteriaHtml) })) ?? goal;
    await this.record(goalId, [{
      at: new Date().toISOString(), type: "workitem.reread",
      text: `Read ${ticket.type} ${ticket.id} again${comments.length > 0 ? `, with ${comments.length} comment${comments.length === 1 ? "" : "s"} on it` : ""}. ${readinessText(ready)}. ${next.stage === "design" ? "It is checked again" : "The checks are used up, so it is built with what is known"}.`,
      data: { comments: comments.length, level: ready.level },
    }]);
    void this.tick();
    return updated;
  }

  /** A person's correction of what kind of task a waiting plan is for. It stays through later checks, and builds nothing by itself. */
  async setPlanKind(goalId: string, input: unknown): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "waiting" || goal.waitingFor !== "plan" || !goal.plan) throw new HttpError(409, "The kind of task can be corrected only while its plan waits for you");
    const kind = readKind(input, "person");
    if (!kind) throw new HttpError(400, 'Say what kind of task it is: "scope" (single, multiple or architecture), "dependency" (none, bump or breaking), and "contract" and "data" as true or false');
    const updated = (await this.update(goalId, { plan: { ...goal.plan, kind } })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "plan.kind", text: `You set the kind of task: ${kindText(kind)}` }]);
    return updated;
  }

  /**
   * A person's decision on a waiting plan: build it as it stands. (A reply instead has the task looked at again.)
   * Where the plan asks about a large new set of tests, the decision says whether they are written.
   */
  async acceptPlan(goalId: string, input: unknown = {}): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "waiting" || goal.waitingFor !== "plan" || !goal.plan) throw new HttpError(409, "No plan is waiting for you on this goal");
    if (this.drafting(goal)) throw new HttpError(409, "This goal drafts a work item; approve the draft instead");
    const chosen = (input as { newTests?: unknown } | null)?.newTests;
    const open = newTestsOpen(goal.plan);
    if (open && typeof chosen !== "boolean") throw new HttpError(400, "Say whether the new tests are written: build it with them, or without them");
    const plan = open ? chooseNewTests(goal.plan, chosen as boolean) : goal.plan;
    const unclear = goal.plan.state === "unclear";
    const needs = this.needsChange(goal);
    if (needs && !goal.plan.proposal) throw new HttpError(409, "This goal is built from an OpenSpec change, and there is no proposal yet. Answer the questions, so that the task is looked at again.");
    const updated = (await this.update(goalId, { status: "queued", stage: "build", waitingFor: undefined, plan: { ...plan, state: "accepted" }, ...(needs ? { openspec: { changeId: changeId(goal), sessions: 0 } } : {}) })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "plan.accepted", text: `${unclear ? (goal.plan.questions.length > 0 ? "You said to build it with the questions left open" : "You said to build it without a usable plan") : "You accepted the plan"}${open ? (chosen ? ", with the new tests" : ", without the new tests") : ""}` }]);
    void this.tick();
    return updated;
  }
}
