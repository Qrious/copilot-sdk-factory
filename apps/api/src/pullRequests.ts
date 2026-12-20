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

  async state(goal: Goal): Promise<PullRequestState> {
    const response = await fetch(`${this.url}/internal/pull-requests/${goal.repoId}/${goal.prId}`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`The broker answered ${response.status}: ${text.slice(0, 200)}`);
    return (JSON.parse(text) as { state: PullRequestState }).state;
  }
}
