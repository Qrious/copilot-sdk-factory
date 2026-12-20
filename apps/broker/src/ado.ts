import type { RepoConfig } from "@cf/shared";

function basic(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
}

export function repoGitUrl(organization: string, repo: RepoConfig): string {
  return `${organization}/${encodeURIComponent(repo.project)}/_git/${encodeURIComponent(repo.repository)}`;
}

export interface PullRequestInput {
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
}

/** Opens a draft pull request and returns its web address. */
export async function createDraftPullRequest(organization: string, repo: RepoConfig, pat: string, input: PullRequestInput): Promise<string> {
  const url = `${organization}/${encodeURIComponent(repo.project)}/_apis/git/repositories/${encodeURIComponent(repo.repository)}/pullrequests?api-version=7.1`;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: basic(pat), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sourceRefName: `refs/heads/${input.sourceBranch}`,
      targetRefName: `refs/heads/${input.targetBranch}`,
      title: input.title.slice(0, 400),
      // Azure DevOps limits a description to 4000 characters.
      description: input.description.slice(0, 4000),
      isDraft: true,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (response.status === 203 || response.status === 401) throw new Error("Azure DevOps rejected the access token (expired, revoked, or missing the Code scope)");
  if (!response.ok) {
    let detail = text.slice(0, 300);
    try {
      detail = (JSON.parse(text) as { message?: string }).message ?? detail;
    } catch {
      // Not JSON: keep the text.
    }
    throw new Error(`Azure DevOps did not create the pull request (${response.status}): ${detail}`);
  }
  const created = JSON.parse(text) as { pullRequestId: number };
  return `${repoGitUrl(organization, repo)}/pullrequest/${created.pullRequestId}`;
}

export { basic as basicAuthHeader };
