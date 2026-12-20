import type { Goal } from "@cf/shared";
import type { Factory } from "./factory.ts";
import type { Launcher, SessionState } from "./launcher.ts";

/**
 * Stands in for the cluster under `npm run dev:api`: no pod, no Copilot, no
 * Azure DevOps. It plays back a made-up session so the web app has something
 * to show. Nothing it reports is real.
 */
export class SimulatedLauncher implements Launcher {
  private active = new Set<string>();
  factory?: Factory;

  async launch(goal: Goal): Promise<void> {
    this.active.add(goal.id);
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
      setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text }]).catch(() => {}), (i + 1) * 1200);
    });
    setTimeout(() => {
      this.active.delete(goal.id);
      void this.factory
        ?.finish(goal.id, { outcome: "pushed", summary: "Simulated session: no pull request exists.", prUrl: "https://example.invalid/simulated-pr" })
        .catch(() => {});
    }, (steps.length + 1) * 1200);
  }

  async state(goalId: string): Promise<SessionState> {
    return this.active.has(goalId) ? "active" : "succeeded";
  }
}
