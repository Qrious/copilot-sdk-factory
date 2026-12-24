import { readStanding, type Goal, type PrFeedback, type PullRequestState } from "@cf/shared";
import type { PullRequestDetails, PullRequestSeen, PullRequestWatcher } from "./factory.ts";

/** Asks the broker, which holds the Azure DevOps credential, about a goal's pull request. */
export class BrokerPullRequests implements PullRequestWatcher {
  private url: string;
  private internalKey: string;

  constructor(url: string, internalKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.internalKey = internalKey;
  }

  async details(repoId: string, id: number): Promise<PullRequestDetails> {
    const response = await fetch(`${this.url}/internal/pull-requests/${repoId}/${id}?details=1`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      let said = text.slice(0, 300);
      try {
        said = String((JSON.parse(text) as { error?: unknown }).error ?? said);
      } catch {
        // Not JSON: the text as it came.
      }
      throw new Error(said);
    }
    return JSON.parse(text) as PullRequestDetails;
  }

  async comment(goal: Goal, text: string, open: boolean): Promise<void> {
    const response = await fetch(`${this.url}/internal/pull-requests/${goal.repoId}/${goal.prId}/comment`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.internalKey}`, "content-type": "application/json" },
      body: JSON.stringify({ text, open }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`The broker answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  async state(goal: Goal): Promise<PullRequestSeen> {
    const response = await fetch(`${this.url}/internal/pull-requests/${goal.repoId}/${goal.prId}${goal.autoFix ? "?builds=1" : ""}`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`The broker answered ${response.status}: ${text.slice(0, 200)}`);
    const seen = JSON.parse(text) as { state: PullRequestState; conflicts?: unknown; head?: unknown; feedback?: PrFeedback; feedbackProblem?: unknown; standing?: unknown };
    return {
      state: seen.state, ...(readStanding(seen.standing) ? { standing: readStanding(seen.standing) } : {}), ...(typeof seen.head === "string" ? { head: seen.head } : {}), ...(seen.conflicts === true ? { conflicts: true } : {}),
      ...(seen.feedback ? { feedback: seen.feedback } : {}), ...(typeof seen.feedbackProblem === "string" ? { feedbackProblem: seen.feedbackProblem } : {}),
    };
  }
}
