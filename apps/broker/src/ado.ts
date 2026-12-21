import type { PullRequestState, RepoConfig, VerifiedChange } from "@cf/shared";

function basic(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
}

export function repoGitUrl(organization: string, repo: Pick<RepoConfig, "project" | "repository">): string {
  return `${organization}/${encodeURIComponent(repo.project)}/_git/${encodeURIComponent(repo.repository)}`;
}

export interface PullRequestInput {
  /** Work items to link the pull request to. */
  workItemIds?: number[];
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
}

export interface CreatedPullRequest {
  id: number;
  url: string;
}

function pullRequestsApi(organization: string, repo: RepoConfig): string {
  return `${organization}/${encodeURIComponent(repo.project)}/_apis/git/repositories/${encodeURIComponent(repo.repository)}/pullrequests`;
}

const REJECTED = "Azure DevOps rejected the access token (expired, revoked, or missing the Code scope)";

/** Opens a draft pull request and returns its number and web address. */
export async function createDraftPullRequest(organization: string, repo: RepoConfig, pat: string, input: PullRequestInput): Promise<CreatedPullRequest> {
  const url = `${pullRequestsApi(organization, repo)}?api-version=7.1`;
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
      ...(input.workItemIds?.length ? { workItemRefs: input.workItemIds.map((id) => ({ id: String(id) })) } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
    // The request carries the PAT: it goes where it was sent and nowhere a redirect points.
    redirect: "error",
  });
  const text = await response.text();
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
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
  return { id: created.pullRequestId, url: `${repoGitUrl(organization, repo)}/pullrequest/${created.pullRequestId}` };
}

/**
 * Adds a comment thread to a pull request. `open` leaves the thread active,
 * for something that still needs doing; otherwise it is posted closed, as a note.
 * It is a comment only: the factory never votes on a pull request.
 */
export async function commentOnPullRequest(organization: string, repo: RepoConfig, pat: string, id: number, content: string, open: boolean): Promise<void> {
  const response = await fetch(`${pullRequestsApi(organization, repo)}/${id}/threads?api-version=7.1`, {
    method: "POST",
    headers: { authorization: basic(pat), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ comments: [{ parentCommentId: 0, content: content.slice(0, 4000), commentType: "text" }], status: open ? "active" : "closed" }),
    signal: AbortSignal.timeout(30_000),
    // The request carries the PAT: it goes where it was sent and nowhere a redirect points.
    redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (!response.ok) throw new Error(`Azure DevOps did not add the comment to pull request ${id} (${response.status}): ${(await response.text()).slice(0, 200)}`);
}

export interface PullRequestSeen {
  state: PullRequestState;
  /** The commit the pull request's source branch is at. */
  head?: string;
}

/** Whether a pull request is still open, was merged (`completed`) or was abandoned, and where its source branch is. */
export async function getPullRequestState(organization: string, repo: RepoConfig, pat: string, id: number): Promise<PullRequestSeen> {
  const response = await fetch(`${pullRequestsApi(organization, repo)}/${id}?api-version=7.1`, {
    headers: { authorization: basic(pat), accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  const text = await response.text();
  if (!response.ok) throw new Error(`Azure DevOps did not return pull request ${id} (${response.status}): ${text.slice(0, 200)}`);
  const seen = JSON.parse(text) as { status?: string; lastMergeSourceCommit?: { commitId?: unknown } };
  const head = seen.lastMergeSourceCommit?.commitId;
  if (seen.status === "active" || seen.status === "completed" || seen.status === "abandoned") return { state: seen.status, ...(typeof head === "string" ? { head } : {}) };
  throw new Error(`Pull request ${id} has an unknown status "${seen.status}"`);
}

async function getJson(url: string, pat: string, what: string): Promise<unknown> {
  const response = await fetch(url, { headers: { authorization: basic(pat), accept: "application/json" }, signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  const text = await response.text();
  if (!response.ok) throw new Error(`Azure DevOps did not return ${what} (${response.status}): ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** The most changed files asked for; a change of more is not one a review can vouch for. */
const MOST_FILES = 2000;

/**
 * What a goal's branch changes, as Azure DevOps has it: the commit the branch
 * is at, and the files that differ from where it left the default branch. A
 * review session's own account of the change is checked against this.
 */
export async function getChange(organization: string, repo: RepoConfig, pat: string, branch: string): Promise<VerifiedChange> {
  const repository = `${organization}/${encodeURIComponent(repo.project)}/_apis/git/repositories/${encodeURIComponent(repo.repository)}`;
  const refs = (await getJson(`${repository}/refs?filter=${encodeURIComponent(`heads/${branch}`)}&api-version=7.1`, pat, `the branch ${branch}`)) as { value?: Array<{ name?: string; objectId?: string }> };
  const head = refs.value?.find((ref) => ref.name === `refs/heads/${branch}`)?.objectId;
  if (!head) throw new Error(`Azure DevOps has no branch ${branch}`);
  const query = new URLSearchParams({
    baseVersion: repo.defaultBranch, baseVersionType: "branch", targetVersion: head, targetVersionType: "commit",
    // From the commit the two have in common, as the review's own diff is.
    diffCommonCommit: "true", $top: String(MOST_FILES), "api-version": "7.1",
  });
  const diff = (await getJson(`${repository}/diffs/commits?${query}`, pat, `the changes on ${branch}`)) as {
    allChangesIncluded?: boolean;
    changes?: Array<{ item?: { path?: string; isFolder?: boolean; gitObjectType?: string } }>;
  };
  if (diff.allChangesIncluded === false) throw new Error(`${branch} changes more than ${MOST_FILES} files`);
  const files = (diff.changes ?? [])
    .filter((change) => change.item?.path && change.item.isFolder !== true && change.item.gitObjectType !== "tree")
    .map((change) => change.item!.path!.replace(/^\/+/, ""));
  return { head, files: [...new Set(files)] };
}

export { basic as basicAuthHeader };
