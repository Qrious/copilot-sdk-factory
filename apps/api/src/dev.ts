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
    const steps: Array<[string, string]> = goal.followUp
      ? [
          ["runner.clone", `Cloned ${goal.repoId} and continued ${goal.branch} (simulated)`],
          ["assistant.message", `You asked: "${goal.followUp.slice(0, 200)}". Looking at what the last session did first.`],
          ["tool.execution_start", `view {"path":"src/example.ts"}`],
          ["permission.allow", "write src/example.ts"],
          ["tool.execution_start", `edit {"path":"src/example.ts"}`],
          ["assistant.message", "Done: I changed src/example.ts as you asked and committed it. The pull request has the new commit."],
          ["runner.push", `Pushed ${goal.branch} (simulated)`],
        ]
      : [
          ["runner.clone", `Cloned ${goal.repoId} (simulated)`],
          ["assistant.message", "I'll start by reading the code around the change before editing anything."],
          ["tool.execution_start", `view {"path":"src/"}`],
          ["permission.allow", "read src/"],
          ["tool.execution_start", `edit {"path":"src/example.ts"}`],
          ["permission.allow", "write src/example.ts"],
          ["permission.deny", "shell: az account show (cloud, cluster and remote-shell tools are never allowed in a session)"],
          ["assistant.message", "I've made the change in `src/example.ts`:\n\n- a **Download CSV** button on the order list\n- the export uses the filters on screen\n\nThe tests pass. One question: should the export include *archived* orders too?"],
          ["runner.push", `Pushed ${goal.branch} (simulated)`],
        ];
    steps.forEach(([type, text], i) => {
      timers.push(setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text }]).catch(() => {}), (i + 1) * 1200));
    });
    timers.push(setTimeout(() => {
      this.active.delete(goal.id);
      void this.factory
        ?.finish(goal.id, { outcome: "pushed", summary: "Simulated session: no pull request exists.", prUrl: goal.prUrl ?? "https://example.invalid/simulated-pr", prId: goal.prId ?? 1 })
        .catch(() => {});
    }, (steps.length + 1) * 1200));
  }

  async stop(goal: Goal): Promise<void> {
    for (const timer of this.active.get(goal.id) ?? []) clearTimeout(timer);
    this.active.delete(goal.id);
  }

  async state(goal: Goal): Promise<SessionState> {
    return this.active.has(goal.id) ? "active" : "succeeded";
  }
}

/** Calls a simulated pull request merged two minutes after it was opened, so the review queue drains. */
export class SimulatedPullRequests implements PullRequestWatcher {
  async state(goal: Goal): Promise<PullRequestState> {
    return Date.now() - Date.parse(goal.updatedAt) > 120_000 ? "completed" : "active";
  }
}
