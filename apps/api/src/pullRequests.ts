import type { Goal, PullRequestState } from "@cf/shared";
import type { PullRequestWatcher } from "./factory.ts";

/** Asks the broker, which holds the Azure DevOps credential, about a goal's pull request. */
export class BrokerPullRequests implements PullRequestWatcher {
  private url: string;
  private internalKey: string;

  constructor(url: string, internalKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.internalKey = internalKey;
  }

  async state(goal: Goal): Promise<{ state: PullRequestState; head?: string }> {
    const response = await fetch(`${this.url}/internal/pull-requests/${goal.repoId}/${goal.prId}`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`The broker answered ${response.status}: ${text.slice(0, 200)}`);
    const seen = JSON.parse(text) as { state: PullRequestState; head?: unknown };
    return { state: seen.state, ...(typeof seen.head === "string" ? { head: seen.head } : {}) };
  }
}
