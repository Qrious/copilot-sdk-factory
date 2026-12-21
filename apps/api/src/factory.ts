import { createHash, randomBytes } from "node:crypto";
import {
  FINAL_STATUSES,
  HttpError, REVIEW_RULE, branchName, branchPatternProblem, findRepo, htmlToText, judge, log, needsSecond, offeredModels, protectedPath, reportMismatch, reviewComment, reviewOn, signSessionToken, TIERS, verdictProblems,
  type BranchSource, type FindingAnswer, type Review, type ReviewFinding, type ReviewReport, type Verdict, type VerifiedChange, type Budget, type FactoryConfig, type FactoryStatus, type Goal, type GoalForSession, type NewSessionEvent,
  type ChatTurn, type PullRequestState, type SavedInstruction, type SessionEvent, type TicketDetail, type Tier,
} from "@cf/shared";
import { addUsage, budgetFrom } from "@cf/shared/usage";
import type { Launcher } from "./launcher.ts";
import type { Store } from "./store.ts";

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent } | { kind: "factory"; status: FactoryStatus };

/** Asks Azure DevOps (through the broker) what became of a pull request. */
export interface PullRequestWatcher {
  /** What became of the goal's pull request and, when known, the commit its source branch is at. */
  state(goal: Goal): Promise<PullRequestState | { state: PullRequestState; head?: string }>;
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
const REPLYABLE: readonly Goal["status"][] = ["pr_open", "no_changes", "failed", "stopped"];
/** How much of the conversation a follow-up session is given. */
const HISTORY_TURNS = 20;
const HISTORY_CHARS = 4000;

/** The conversation on a goal, as the next session reads it: the person's replies and how each session ended. */
export function conversation(events: SessionEvent[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const event of events) {
    if (event.type === "person.message") turns.push({ role: "person", text: event.text });
    else if (/^factory\.(pr_open|no_changes|failed|stopped)$/.test(event.type) && event.text) turns.push({ role: "agent", text: event.text });
  }
  // The newest reply is the follow-up message itself, given separately.
  if (turns.at(-1)?.role === "person") turns.pop();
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
    ...(problem ? { problem } : {}),
  };
}

/** Why a report with one verdict needs a second, when it does. The pod's verdict has been through no check yet, so it is read with care. */
function secondNeeded(report: ReviewReport, policy: FactoryConfig["review"]): string | undefined {
  const first = report.verdicts[0] as Partial<Verdict> | undefined;
  return needsSecond(report.facts, policy, { functional_impact: { present: first?.functional_impact?.present === true } } as Verdict);
}

/** How often one pull request is looked up. */
const PR_CHECK_MS = 60_000;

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

  constructor(config: FactoryConfig, store: Store, launcher: Launcher, signingKey: string, options: { pullRequests?: PullRequestWatcher; prCheckMs?: number } = {}) {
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

  /** The subscription's budget as a session last reported it. Not stored: the next session reports it again. */
  private budget: Budget | undefined;

  async status(): Promise<FactoryStatus> {
    const [state, goals] = await Promise.all([this.store.getState(), this.store.listGoals()]);
    const running = goals.filter((g) => g.status === "running").length;
    const openPullRequests = goals.filter((g) => g.status === "pr_open").length;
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
    await this.store.setState({ paused: false, since: new Date().toISOString(), failuresInRow: 0 });
    await this.publishStatus();
    void this.tick();
    return this.status();
  }

  /** Stops one goal: a queued one does not start, a running one's pod is killed. */
  async stop(goalId: string): Promise<Goal> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "queued" && goal.status !== "running") throw new HttpError(409, `Goal is ${goal.status}; only a queued or running goal can be stopped`);
    if (goal.status === "running") await this.launcher.stop(goal);
    const summary = goal.status === "running" ? "Stopped by you. Work the session had not pushed is gone." : "Stopped by you before it started.";
    const updated = (await this.update(goalId, { status: "stopped", summary })) ?? goal;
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

  async createAdhocGoal(input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const repoId = typeof body.repoId === "string" ? body.repoId : "";
    if (title.length < 3 || title.length > 120) throw new HttpError(400, "Give the task a title of 3 to 120 characters");
    if (description.length < 10 || description.length > 20_000) throw new HttpError(400, "Describe the task in 10 to 20,000 characters");
    const repo = findRepo(this.config, repoId);
    if (!repo) throw new HttpError(400, `No repository "${repoId}" in factory.yaml`);
    const tier = (body.tier ?? "exploration") as Tier;
    if (!TIERS.includes(tier)) throw new HttpError(400, `Tier must be one of ${TIERS.join(", ")}`);
    const model = this.model(body.model);

    const id = newGoalId();
    const now = new Date().toISOString();
    const goal: Goal = {
      id, title, description, source: "adhoc", repoId, tier, ...(model ? { model } : {}),
      // An ad hoc task skips Plan and Design until the OpenSpec flow exists (Phase 2).
      stage: "build", status: "queued", branch: await this.branchFor({ goalId: id, title }), createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: "Task queued" }]);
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
    const tier = (body.tier ?? repo.tier.default) as Tier;
    if (!TIERS.includes(tier)) throw new HttpError(400, `Tier must be one of ${TIERS.join(", ")}`);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 4000) : "";
    const model = this.model(body.model);

    const section = (heading: string, html?: string) => (html ? [`## ${heading}`, "", htmlToText(html), ""] : []);
    const lines = [
      `${ticket.type} ${ticket.id}: ${ticket.title}`,
      `Azure DevOps: ${ticket.url}`,
      "",
      ...section("Description", ticket.descriptionHtml),
      ...section("Steps to reproduce", ticket.reproStepsHtml),
      ...section("Acceptance criteria", ticket.acceptanceCriteriaHtml),
      ...(note ? ["## Note from the person who started this", "", note, ""] : []),
    ];
    if (isTask && parent) {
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
    const description = lines.join("\n").trim().slice(0, 20_000);
    const id = newGoalId();
    const now = new Date().toISOString();
    const goal: Goal = {
      id, title: ticket.title.slice(0, 120), description, source: "ticket", repoId, tier, ...(model ? { model } : {}),
      workItemId: ticket.id, workItemType: ticket.type, workItemUrl: ticket.url,
      ...(isTask && ticket.parentId !== undefined ? { parentWorkItemId: ticket.parentId } : {}),
      stage: "build", status: "queued", branch: await this.branchFor({ goalId: id, title: ticket.title, workItemId: ticket.id, workItemType: ticket.type, ...(isTask && ticket.parentId !== undefined ? { parentWorkItemId: ticket.parentId } : {}) }), createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: `Started from ${ticket.type} ${ticket.id}` }]);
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
      await this.publishStatus();
    }
  }

  private async update(goalId: string, patch: Partial<Goal>): Promise<Goal | undefined> {
    const goal = await this.store.updateGoal(goalId, patch);
    if (goal) this.publish({ kind: "goal", goal });
    return goal;
  }

  async goalForSession(goalId: string): Promise<GoalForSession> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    const base = {
      id: goal.id, title: goal.title, description: goal.description, tier: goal.tier, repoId: goal.repoId, branch: goal.branch, prUrl: goal.prUrl, prId: goal.prId,
      workItemId: goal.workItemId, parentWorkItemId: goal.parentWorkItemId, ...(goal.model ? { model: goal.model } : {}),
      // Only the session that is running now is served by the broker.
      ...(goal.status === "running" && goal.sessions !== undefined ? { session: goal.sessions } : {}),
    };
    const reviewed = reviewOn(this.config, findRepo(this.config, goal.repoId));
    // The reviewer gets the author's last summary as a claim to check, and nothing else of the conversation.
    if (isReview(goal)) return { ...base, reviewed, review: { round: (goal.review?.round ?? 0) + 1, findings: goal.review?.findings ?? [], authorSummary: goal.summary ?? "" } };
    if (isFix(goal)) return { ...base, reviewed, fix: { round: goal.review?.round ?? 1, findings: goal.review?.findings ?? [] } };
    if (!goal.followUp) return { ...base, reviewed };
    const events = await this.store.listEvents(goalId);
    return { ...base, reviewed, followUp: { message: goal.followUp, history: conversation(events), branchExists: events.some((e) => e.type === "runner.push") } };
  }

  /**
   * A person's reply to a goal whose session has ended. It starts a follow-up
   * session on the same goal: same branch, same pull request, with the
   * conversation so far. Sessions do not stay alive waiting for an answer;
   * the next one picks up from the branch and the record.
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
    const max = this.config.sessions.maxFollowUps;
    const used = Math.max(0, ownSessions({ ...goal, sessions: goal.sessions ?? 1 }) - 1);
    if (used >= max) {
      throw new HttpError(409, max === 0
        ? "Replies are turned off (sessions.maxFollowUps is 0). Save what was missing as an instruction, or start a new task."
        : `This goal has had ${used} follow-up${used === 1 ? "" : "s"}, the limit. If the same correction keeps coming back, save it as an instruction; otherwise start a new task.`);
    }
    if (!REPLYABLE.includes(goal.status)) {
      throw new HttpError(409, goal.status === "running" || goal.status === "queued"
        ? "The session is still going; you can reply once it has finished"
        : `The goal is ${goal.status}; start a new task instead`);
    }
    // Saved first, so the follow-up session already gets it.
    if (instruction.length >= 2) await this.saveInstruction({ repoId: goal.repoId, text: instruction, goalId });
    const updated = (await this.update(goalId, { status: "queued", stage: "build", followUp: text, ...(model ? { model } : {}) })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "person.message", text }]);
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
    const next = patch.status === "pr_open" ? this.afterAuthor(goal, body, patch) : undefined;
    const updated = (await this.update(goalId, { ...patch, ...next?.patch, followUp: undefined })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: `factory.${ended}`, text: updated.summary ?? ended }, ...(next?.events ?? [])]);
    await this.countOutcome(ended === "failed");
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
    const second = report.verdicts.length === 1 && !report.facts.hold && !report.problem ? secondNeeded(report, this.config.review) : undefined;
    if (second) report.facts.hold = `the change needs a second reviewer (${second}) and one answered`;
    const prior = goal.review?.findings ?? [];
    const round = (goal.review?.round ?? 0) + 1;
    const unusable = report.verdicts.flatMap((v) => verdictProblems(v, report.facts.files.map((f) => f.path), prior.map((f) => f.id)));
    if (unusable.length > 0) {
      report.problem ??= `the reviewer's answer could not be used (${unusable[0]})`;
      report.verdicts = [];
    }
    const judged = judge(report, prior, round, this.config.review);
    const review: Review = {
      state: judged.state, round, head: report.facts.head, ruleVersion: ruleVersion(), reviewers: report.verdicts.length,
      reason: judged.reason, findings: judged.findings, ...(report.verdicts[0]?.summary ? { summary: report.verdicts[0].summary.slice(0, 1000) } : {}),
    };
    const back = judged.state === "changes_requested";
    const updated = (await this.update(goalId, back ? { status: "queued", stage: "build", review } : { status: "pr_open", stage: "review", review })) ?? goal;
    const list = judged.findings.map((f) => `- ${f.id} (${f.class.split("_").join(" ")}): ${f.text}`).join("\n");
    const line = judged.state === "passed" ? `Review passed: ${judged.reason}` : judged.state === "held" ? `Review held for you: ${judged.reason}` : `Review round ${round} asks for changes; the findings go back to the author`;
    await this.record(goalId, [{ at: new Date().toISOString(), type: `review.${judged.state}`, text: list ? `${line}\n\n${list}` : line, data: { round, reviewers: report.verdicts.length, findings: judged.findings.length } }]);
    void this.tick();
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
      await this.store.setState({ paused: true, reason: `${failuresInRow} sessions in a row failed. Look at why before resuming.`, by: "trigger", since: new Date().toISOString(), failuresInRow });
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
    const open = goals.filter((g) => g.status === "pr_open").length;
    for (const queued of goals.filter((g) => g.status === "queued")) {
      if (state.paused) break;
      if (running >= this.config.sessions.maxConcurrent) break;
      // Backpressure: the person reviewing is the slow end; wait for them.
      // A follow-up on a goal that already has a pull request adds none.
      if (open >= this.config.sessions.maxOpenPullRequests && queued.prId === undefined) continue;
      // Tasks of one item run one after another: they tend to touch the same code.
      if (goals.some((g) => g.status === "running" && sameItem(g, queued))) continue;
      // A review, or the author answering one, is the factory's own session and not a follow-up.
      const reviewing = isReview(queued);
      const auto = reviewing || isFix(queued);
      const goal = (await this.update(queued.id, { sessions: (queued.sessions ?? 0) + 1, ...(auto ? { autoSessions: (queued.autoSessions ?? 0) + 1 } : {}) })) ?? queued;
      const exp = Math.floor(Date.now() / 1000) + this.config.sessions.timeoutMinutes * 60 + 600;
      // The token is for this one session: the number is checked on what it sends.
      const token = signSessionToken({ goalId: goal.id, repoId: goal.repoId, session: goal.sessions ?? 1, exp, ...(reviewing ? { review: true } : {}) }, this.signingKey);
      // Running before the pod exists, so that the previous session's token stops counting now.
      await this.update(goal.id, { status: "running", ...(reviewing && goal.review ? { review: { ...goal.review, state: "running" } } : {}) });
      try {
        const repo = findRepo(this.config, goal.repoId);
        // A reviewer only reads: it starts no product and needs no Docker engine.
        await this.launcher.launch(goal, token, { ...repo?.session, docker: !reviewing && repo?.run?.docker === true });
      } catch (error) {
        await this.failGoal(goal.id, `Could not start the session pod: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      await this.record(goal.id, [{ at: new Date().toISOString(), type: "factory.started", text: reviewing ? "Review session pod started" : isFix(goal) ? "Session pod started, answering the review" : "Session pod started" }]);
      running += 1;
    }
    await this.publishStatus();
  }

  /** Closes the loop on pull requests: a merged or abandoned one frees its place in the review queue. */
  private async followPullRequests(): Promise<void> {
    if (!this.pullRequests) return;
    const now = Date.now();
    for (const goal of await this.store.listGoals()) {
      if (goal.status !== "pr_open" || goal.prId === undefined) continue;
      const last = this.prCheckedAt.get(goal.id);
      if (last !== undefined && now - last < this.prCheckMs) continue;
      this.prCheckedAt.set(goal.id, now);
      let state: PullRequestState;
      let head: string | undefined;
      try {
        const seen = await this.pullRequests.state(goal);
        ({ state, head } = typeof seen === "string" ? { state: seen, head: undefined } : seen);
      } catch (error) {
        log("pull request lookup failed", { goalId: goal.id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (state === "active") {
        // A pass is for one commit. When the pull request has moved on, it no longer says anything.
        if (goal.review?.state === "passed" && goal.review.head && head && head !== goal.review.head) {
          const reason = `the pull request changed after the review passed (it is at ${head.slice(0, 10)}, the review looked at ${goal.review.head.slice(0, 10)})`;
          await this.update(goal.id, { review: { ...goal.review, state: "held", reason } });
          await this.record(goal.id, [{ at: new Date().toISOString(), type: "review.held", text: `Review held for you: ${reason}` }]);
        }
        continue;
      }
      const status = state === "completed" ? "merged" : "abandoned";
      await this.update(goal.id, { status });
      await this.record(goal.id, [{ at: new Date().toISOString(), type: `factory.${status}`, text: state === "completed" ? "The pull request was merged" : "The pull request was abandoned" }]);
      this.prCheckedAt.delete(goal.id);
    }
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
    await this.update(goalId, { status: "failed", summary });
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.failed", text: summary }]);
    await this.countOutcome(true);
  }
}
