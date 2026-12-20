import { randomBytes } from "node:crypto";
import {
  HttpError, findRepo, log, signSessionToken, TIERS,
  type FactoryConfig, type FactoryStatus, type Goal, type GoalForSession, type NewSessionEvent,
  type PullRequestState, type SessionEvent, type Tier,
} from "@cf/shared";
import type { Launcher } from "./launcher.ts";
import type { Store } from "./store.ts";

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent } | { kind: "factory"; status: FactoryStatus };

/** Asks Azure DevOps (through the broker) what became of a pull request. */
export interface PullRequestWatcher {
  state(goal: Goal): Promise<PullRequestState>;
}

/** How long a pod may be gone before a goal that never reported is called failed. */
const REPORT_GRACE_MS = 30_000;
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

  async status(): Promise<FactoryStatus> {
    const [state, goals] = await Promise.all([this.store.getState(), this.store.listGoals()]);
    const running = goals.filter((g) => g.status === "running").length;
    const openPullRequests = goals.filter((g) => g.status === "pr_open").length;
    const { maxConcurrent, maxOpenPullRequests } = this.config.sessions;
    let held: string | undefined;
    if (goals.some((g) => g.status === "queued")) {
      if (state.paused) held = "The factory is paused";
      else if (openPullRequests >= maxOpenPullRequests) held = `${openPullRequests} draft pull request${openPullRequests === 1 ? " is" : "s are"} waiting for review (the limit is ${maxOpenPullRequests})`;
      else if (running >= maxConcurrent) held = `${running} session${running === 1 ? " is" : "s are"} running (the limit is ${maxConcurrent})`;
    }
    return { ...state, running, maxConcurrent, openPullRequests, maxOpenPullRequests, held };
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
    if (goal.status === "running") await this.launcher.stop(goalId);
    const summary = goal.status === "running" ? "Stopped by you. Work the session had not pushed is gone." : "Stopped by you before it started.";
    const updated = (await this.update(goalId, { status: "stopped", summary })) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.stopped", text: summary }]);
    void this.tick();
    return updated;
  }

  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(change: Change): void {
    for (const listener of this.listeners) listener(change);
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

    const id = newGoalId();
    const now = new Date().toISOString();
    const goal: Goal = {
      id, title, description, source: "adhoc", repoId, tier,
      // An ad hoc task skips Plan and Design until the OpenSpec flow exists (Phase 2).
      stage: "build", status: "queued", branch: `factory/${id}-${slug(title)}`, createdAt: now, updatedAt: now,
    };
    await this.store.createGoal(goal);
    this.publish({ kind: "goal", goal });
    await this.record(id, [{ at: now, type: "factory.queued", text: "Task queued" }]);
    void this.tick();
    return goal;
  }

  async record(goalId: string, events: NewSessionEvent[]): Promise<void> {
    if (!(await this.store.getGoal(goalId))) throw new HttpError(404, "No such goal");
    for (const event of await this.store.addEvents(goalId, events)) this.publish({ kind: "event", event });
  }

  private async update(goalId: string, patch: Partial<Goal>): Promise<Goal | undefined> {
    const goal = await this.store.updateGoal(goalId, patch);
    if (goal) this.publish({ kind: "goal", goal });
    return goal;
  }

  async goalForSession(goalId: string): Promise<GoalForSession> {
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    return { id: goal.id, title: goal.title, description: goal.description, tier: goal.tier, repoId: goal.repoId, branch: goal.branch };
  }

  /** The session's own report, relayed by the broker. Only a running goal can be finished. */
  async finish(goalId: string, input: unknown): Promise<Goal> {
    const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const goal = await this.store.getGoal(goalId);
    if (!goal) throw new HttpError(404, "No such goal");
    if (goal.status !== "running") throw new HttpError(409, `Goal is ${goal.status}, not running`);
    const summary = typeof body.summary === "string" ? body.summary.slice(0, 4000) : "";
    const prUrl = typeof body.prUrl === "string" ? body.prUrl : undefined;
    const prId = Number.isInteger(body.prId) ? (body.prId as number) : undefined;
    let patch: Partial<Goal>;
    if (body.outcome === "pushed" && prUrl) patch = { status: "pr_open", stage: "review", prUrl, prId, summary };
    else if (body.outcome === "no_changes") patch = { status: "no_changes", summary };
    else patch = { status: "failed", summary: summary || "The session failed without saying why" };
    const updated = (await this.update(goalId, patch)) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: `factory.${updated.status}`, text: updated.summary ?? updated.status }]);
    await this.countOutcome(updated.status === "failed");
    void this.tick();
    return updated;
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
      const state = await this.launcher.state(goal.id);
      const quietFor = Date.now() - Date.parse(goal.updatedAt);
      if (state !== "active" && quietFor > REPORT_GRACE_MS) {
        await this.failGoal(goal.id, `The session pod ${state === "missing" ? "disappeared" : "ended"} without reporting a result`);
      } else {
        running += 1;
      }
    }
    const state = await this.store.getState();
    const open = goals.filter((g) => g.status === "pr_open").length;
    for (const goal of goals.filter((g) => g.status === "queued")) {
      if (state.paused) break;
      if (running >= this.config.sessions.maxConcurrent) break;
      // Backpressure: the person reviewing is the slow end; wait for them.
      if (open >= this.config.sessions.maxOpenPullRequests) break;
      const exp = Math.floor(Date.now() / 1000) + this.config.sessions.timeoutMinutes * 60 + 600;
      const token = signSessionToken({ goalId: goal.id, repoId: goal.repoId, exp }, this.signingKey);
      try {
        await this.launcher.launch(goal, token);
      } catch (error) {
        await this.failGoal(goal.id, `Could not start the session pod: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      await this.update(goal.id, { status: "running" });
      await this.record(goal.id, [{ at: new Date().toISOString(), type: "factory.started", text: "Session pod started" }]);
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
      try {
        state = await this.pullRequests.state(goal);
      } catch (error) {
        log("pull request lookup failed", { goalId: goal.id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (state === "active") continue;
      const status = state === "completed" ? "merged" : "abandoned";
      await this.update(goal.id, { status });
      await this.record(goal.id, [{ at: new Date().toISOString(), type: `factory.${status}`, text: state === "completed" ? "The pull request was merged" : "The pull request was abandoned" }]);
      this.prCheckedAt.delete(goal.id);
    }
  }

  private async failGoal(goalId: string, summary: string): Promise<void> {
    await this.update(goalId, { status: "failed", summary });
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.failed", text: summary }]);
    await this.countOutcome(true);
  }
}
