import type { Goal, PullRequestState } from "@cf/shared";
import type { Factory, PullRequestWatcher } from "./factory.ts";
import type { Launcher, SessionState } from "./launcher.ts";

/**
 * Stands in for the cluster under `npm run dev:api`: no pod, no Copilot, no
 * Azure DevOps. It plays back a made-up session so the web app has something
 * to show. Nothing it reports is real.
 */
export class SimulatedLauncher implements Launcher {
  private active = new Map<string, NodeJS.Timeout[]>();
  factory?: Factory;

  async launch(goal: Goal): Promise<void> {
    const timers: NodeJS.Timeout[] = [];
    this.active.set(goal.id, timers);
    const steps: Array<[string, string]> = [
      ["runner.clone", `Cloned ${goal.repoId} (simulated)`],
      ["assistant.message", "Reading the code around the change before editing anything."],
      ["permission.allow", "read src/"],
      ["tool.execution_start", "edit src/example.ts"],
      ["permission.allow", "write src/example.ts"],
      ["permission.deny", "shell: az account show (never allowed)"],
      ["runner.push", `Pushed ${goal.branch} (simulated)`],
    ];
    steps.forEach(([type, text], i) => {
      timers.push(setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text }]).catch(() => {}), (i + 1) * 1200));
    });
    timers.push(setTimeout(() => {
      this.active.delete(goal.id);
      void this.factory
        ?.finish(goal.id, { outcome: "pushed", summary: "Simulated session: no pull request exists.", prUrl: "https://example.invalid/simulated-pr", prId: 1 })
        .catch(() => {});
    }, (steps.length + 1) * 1200));
  }

  async stop(goalId: string): Promise<void> {
    for (const timer of this.active.get(goalId) ?? []) clearTimeout(timer);
    this.active.delete(goalId);
  }

  async state(goalId: string): Promise<SessionState> {
    return this.active.has(goalId) ? "active" : "succeeded";
  }
}

/** Calls a simulated pull request merged two minutes after it was opened, so the review queue drains. */
export class SimulatedPullRequests implements PullRequestWatcher {
  async state(goal: Goal): Promise<PullRequestState> {
    return Date.now() - Date.parse(goal.updatedAt) > 120_000 ? "completed" : "active";
  }
}
