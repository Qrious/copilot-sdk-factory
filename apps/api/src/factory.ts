import { randomBytes } from "node:crypto";
import {
  HttpError, findRepo, signSessionToken, TIERS,
  type FactoryConfig, type Goal, type GoalForSession, type NewSessionEvent, type SessionEvent, type Tier,
} from "@cf/shared";
import type { Launcher } from "./launcher.ts";
import type { Store } from "./store.ts";

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent };

/** How long a pod may be gone before a goal that never reported is called failed. */
const REPORT_GRACE_MS = 30_000;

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

  constructor(config: FactoryConfig, store: Store, launcher: Launcher, signingKey: string) {
    this.config = config;
    this.store = store;
    this.launcher = launcher;
    this.signingKey = signingKey;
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
    let patch: Partial<Goal>;
    if (body.outcome === "pushed" && prUrl) patch = { status: "pr_open", stage: "review", prUrl, summary };
    else if (body.outcome === "no_changes") patch = { status: "no_changes", summary };
    else patch = { status: "failed", summary: summary || "The session failed without saying why" };
    const updated = (await this.update(goalId, patch)) ?? goal;
    await this.record(goalId, [{ at: new Date().toISOString(), type: `factory.${updated.status}`, text: updated.summary ?? updated.status }]);
    void this.tick();
    return updated;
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
    for (const goal of goals.filter((g) => g.status === "queued")) {
      if (running >= this.config.sessions.maxConcurrent) break;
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
  }

  private async failGoal(goalId: string, summary: string): Promise<void> {
    await this.update(goalId, { status: "failed", summary });
    await this.record(goalId, [{ at: new Date().toISOString(), type: "factory.failed", text: summary }]);
  }
}
