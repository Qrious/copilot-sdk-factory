import { adoAuthHeader } from "./adoAuth.ts";
import { OWN_COMMENT, type BuildFailure, type DraftItem, type PrBuild, type PrComment, type PrFeedback, type PrStanding, type PullRequestState, type RepoConfig } from "@cf/shared";

/** Every request to Azure DevOps gets its header here: a PAT, or an Entra token (adoAuth.ts). */
const basic = adoAuthHeader;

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
 * The open pull request a branch already has, if any: the oldest one, and the
 * branch it goes into. For a goal that continues on a branch a person named.
 */
export async function findOpenPullRequest(organization: string, repo: RepoConfig, pat: string, sourceBranch: string): Promise<(CreatedPullRequest & { targetBranch: string }) | undefined> {
  const url = `${pullRequestsApi(organization, repo)}?searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${sourceBranch}`)}&searchCriteria.status=active&api-version=7.1`;
  const response = await fetch(url, { headers: { authorization: basic(pat), accept: "application/json" }, signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (!response.ok) throw new Error(`Azure DevOps did not list the pull requests of ${sourceBranch} (${response.status})`);
  const found = ((await response.json()) as { value?: Array<{ pullRequestId?: number; sourceRefName?: string; targetRefName?: string }> }).value ?? [];
  // The answer is checked again here: the search is Azure DevOps's, the branch is ours.
  const own = found.filter((pr) => Number.isInteger(pr.pullRequestId) && pr.sourceRefName === `refs/heads/${sourceBranch}`).sort((a, b) => a.pullRequestId! - b.pullRequestId!)[0];
  if (!own) return undefined;
  return { id: own.pullRequestId!, url: `${repoGitUrl(organization, repo)}/pullrequest/${own.pullRequestId}`, targetBranch: String(own.targetRefName ?? "").replace(/^refs\/heads\//, "") };
}

function refsApi(organization: string, repo: Pick<RepoConfig, "project" | "repository">): string {
  return `${organization}/${encodeURIComponent(repo.project)}/_apis/git/repositories/${encodeURIComponent(repo.repository)}/refs`;
}

const WHOLE_COMMIT = /^[0-9a-f]{40}$/;
/** What Azure DevOps takes as "there is no such branch yet": the update is refused when there is one. */
const NO_COMMIT = "0".repeat(40);

/** The commit a branch is at, or undefined when the repository has no branch of that name. */
export async function branchTip(organization: string, repo: RepoConfig, pat: string, branch: string): Promise<string | undefined> {
  const response = await fetch(`${refsApi(organization, repo)}?filter=${encodeURIComponent(`heads/${branch}`)}&api-version=7.1`, {
    headers: { authorization: basic(pat), accept: "application/json" }, signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (!response.ok) throw new Error(`Azure DevOps did not list the branches of ${repo.repository} (${response.status})`);
  // The filter matches every name that starts like this one: the branch itself is picked out here.
  const found = ((await response.json()) as { value?: Array<{ name?: unknown; objectId?: unknown }> }).value?.find((ref) => ref.name === `refs/heads/${branch}`);
  const commit = String(found?.objectId ?? "").toLowerCase();
  return WHOLE_COMMIT.test(commit) ? commit : undefined;
}

/**
 * Makes a branch at a commit that is already in the repository: the commit a
 * person gave by its whole name, or the tip of the branch they named. Never
 * over a branch that is there: Azure DevOps is told the branch must be new,
 * and refuses the update otherwise. A branch that is already at that very
 * commit counts as made, so that asking twice does no harm.
 *
 * For the API alone, for a task a person started on the board. Nothing is
 * merged and no commit is made.
 */
export async function createBranch(organization: string, repo: RepoConfig, pat: string, branch: string, from: string): Promise<{ commit: string }> {
  const commit = WHOLE_COMMIT.test(from.toLowerCase()) ? from.toLowerCase() : await branchTip(organization, repo, pat, from);
  if (!commit) throw new Error(`${repo.repository} has no branch ${from}. If you meant a commit, give all 40 characters of its name`);
  const there = await branchTip(organization, repo, pat, branch);
  if (there === commit) return { commit };
  if (there) throw new Error(`${repo.repository} already has a branch ${branch}, at commit ${there.slice(0, 10)}. Start from it without creating it, or give another name`);
  const response = await fetch(`${refsApi(organization, repo)}?api-version=7.1`, {
    method: "POST",
    headers: { authorization: basic(pat), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify([{ name: `refs/heads/${branch}`, oldObjectId: NO_COMMIT, newObjectId: commit }]),
    signal: AbortSignal.timeout(30_000),
    // The request carries the PAT: it goes where it was sent and nowhere a redirect points.
    redirect: "error",
  });
  const text = await response.text();
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (!response.ok) throw new Error(`Azure DevOps did not create the branch ${branch} (${response.status}): ${text.slice(0, 200)}`);
  let result: { success?: unknown; updateStatus?: unknown; customMessage?: unknown } | undefined;
  try {
    result = (JSON.parse(text) as { value?: Array<{ success?: unknown; updateStatus?: unknown; customMessage?: unknown }> }).value?.[0];
  } catch {
    result = undefined;
  }
  // Azure DevOps answers 200 for an update it refused, and says so in the answer.
  if (result?.success !== true) {
    const why = [result?.updateStatus, result?.customMessage].filter((part): part is string => typeof part === "string" && part !== "").join(": ").slice(0, 200);
    throw new Error(`Azure DevOps did not create the branch ${branch}${why ? ` (${why})` : ""}. The commit ${commit.slice(0, 10)} may not be in ${repo.repository}, or the access token may not create branches there`);
  }
  return { commit };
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
  /** Azure DevOps tried the merge and found conflicts with the target branch. */
  conflicts?: boolean;
  /** For an open one: whether it is still a draft, and how its reviewers voted. */
  standing?: PrStanding;
}

/** Whether an open pull request is a draft and how its reviewers voted, from what Azure DevOps returned for it. Votes: 10 and 5 approve, -5 waits for the author, -10 rejects. */
export function standingOf(seen: { isDraft?: unknown; reviewers?: unknown }): PrStanding {
  const reviewers = (Array.isArray(seen.reviewers) ? seen.reviewers : []).map((r) => {
    const reviewer = (typeof r === "object" && r !== null ? r : {}) as { vote?: unknown; isRequired?: unknown };
    return { vote: typeof reviewer.vote === "number" ? reviewer.vote : 0, required: reviewer.isRequired === true };
  });
  return {
    draft: seen.isDraft === true,
    reviewers: reviewers.length,
    approved: reviewers.filter((r) => r.vote >= 5).length,
    changesAsked: reviewers.filter((r) => r.vote < 0).length,
    requiredOpen: reviewers.filter((r) => r.required && r.vote < 5).length,
  };
}

/** An existing pull request, as a person would name it when asking for a review of it. */
export interface PullRequestDetails {
  id: number;
  state: PullRequestState;
  title: string;
  description: string;
  /** The branch it comes from and the one it goes into, without refs/heads/. */
  source: string;
  target: string;
  url: string;
  /** It comes from another repository (a fork): its branch is not in this one. */
  fork: boolean;
  draft: boolean;
}

/** Reads one pull request of the repository. Read only. */
export async function getPullRequestDetails(organization: string, repo: RepoConfig, pat: string, id: number): Promise<PullRequestDetails> {
  const response = await fetch(`${pullRequestsApi(organization, repo)}/${id}?api-version=7.1`, {
    headers: { authorization: basic(pat), accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (response.status === 404) throw new Error(`There is no pull request ${id} in ${repo.repository}`);
  const text = await response.text();
  if (!response.ok) throw new Error(`Azure DevOps did not return pull request ${id} (${response.status}): ${text.slice(0, 200)}`);
  const seen = JSON.parse(text) as { status?: string; title?: unknown; description?: unknown; sourceRefName?: unknown; targetRefName?: unknown; isDraft?: unknown; forkSource?: unknown };
  if (seen.status !== "active" && seen.status !== "completed" && seen.status !== "abandoned") throw new Error(`Pull request ${id} has an unknown status "${seen.status}"`);
  const branch = (ref: unknown) => String(ref ?? "").replace(/^refs\/heads\//, "");
  return {
    id, state: seen.status, title: String(seen.title ?? "").slice(0, 400), description: String(seen.description ?? "").slice(0, 4000),
    source: branch(seen.sourceRefName), target: branch(seen.targetRefName), url: `${repoGitUrl(organization, repo)}/pullrequest/${id}`,
    fork: seen.forkSource !== undefined && seen.forkSource !== null, draft: seen.isDraft === true,
  };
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
  const seen = JSON.parse(text) as { status?: string; mergeStatus?: unknown; lastMergeSourceCommit?: { commitId?: unknown }; isDraft?: unknown; reviewers?: unknown };
  const head = seen.lastMergeSourceCommit?.commitId;
  const conflicts = seen.status === "active" && seen.mergeStatus === "conflicts";
  if (seen.status === "active" || seen.status === "completed" || seen.status === "abandoned") {
    return { state: seen.status, ...(typeof head === "string" ? { head } : {}), ...(conflicts ? { conflicts: true } : {}), ...(seen.status === "active" ? { standing: standingOf(seen) } : {}) };
  }
  throw new Error(`Pull request ${id} has an unknown status "${seen.status}"`);
}


const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Who the access token belongs to, as Azure DevOps names them for an assignment. Undefined when it cannot be read. */
async function tokenOwner(organization: string, pat: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${organization}/_apis/connectionData?api-version=7.1-preview`, { headers: { authorization: basic(pat), accept: "application/json" }, signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!response.ok) return undefined;
    const user = ((await response.json()) as { authenticatedUser?: { providerDisplayName?: unknown; properties?: { Account?: { $value?: unknown } } } }).authenticatedUser;
    const account = user?.properties?.Account?.$value;
    if (typeof account === "string" && account.trim()) return account.trim();
    return typeof user?.providerDisplayName === "string" && user.providerDisplayName.trim() ? user.providerDisplayName.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** A draft's text as the HTML a work item's fields hold: every character of it escaped, with paragraphs and lists only. */
export function draftHtml(item: DraftItem): { description: string; acceptance: string } {
  const paragraphs = item.description.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean).map((part) => `<p>${escapeHtml(part).replace(/\n/g, "<br>")}</p>`);
  const items = (entries: string[]) => `<ul>${entries.map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul>`;
  const scope = item.outOfScope.length > 0 ? [`<p><b>Out of scope</b></p>${items(item.outOfScope)}`] : [];
  return { description: [...paragraphs, ...scope].join(""), acceptance: items(item.acceptanceCriteria) };
}

/**
 * Creates a work item from a draft a person approved on the board. It is the
 * only place the factory makes a work item, and it takes the place and the
 * type from factory.yaml, never from the request.
 */
export interface IterationNode {
  name: string;
  path: string;
  attributes?: { startDate?: string; finishDate?: string };
  children?: IterationNode[];
}

/**
 * The sprints that hold a day, as the paths work items carry ("Project\\Sprint 1";
 * the tree itself says "\\Project\\Iteration\\Sprint 1"). With `under`, only those
 * at or below that path. Azure DevOps stores the first and last day as midnight UTC.
 */
export function sprintsOn(root: IterationNode, day: string, under?: string): string[] {
  const found: string[] = [];
  const below = under?.toLowerCase();
  const walk = (node: IterationNode): void => {
    const parts = node.path.replace(/^\\+/, "").split("\\");
    if (parts[1]?.toLowerCase() === "iteration") parts.splice(1, 1);
    const path = parts.join("\\");
    const start = node.attributes?.startDate?.slice(0, 10);
    const finish = node.attributes?.finishDate?.slice(0, 10);
    const inside = below === undefined || path.toLowerCase() === below || path.toLowerCase().startsWith(`${below}\\`);
    if (start && finish && start <= day && day <= finish && inside) found.push(path);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return found;
}

export interface CreateWhere { project: string; type: string; assign: boolean; area?: string; iteration?: string; iterationUnder?: string }

/**
 * The iteration a new work item goes in. A configured path is used as it is.
 * "current" is the sprint that holds `day`, decided by dates like the ticket
 * list does. With none, the item goes to `iterationUnder` when that is set and
 * otherwise where Azure DevOps puts it; with several, a person has to say which.
 */
async function iterationFor(organization: string, pat: string, where: CreateWhere, day: string): Promise<string | undefined> {
  if (where.iteration !== "current") return where.iteration;
  const response = await fetch(`${organization}/${encodeURIComponent(where.project)}/_apis/wit/classificationnodes/Iterations?$depth=10&api-version=7.1`, {
    headers: { authorization: basic(pat), accept: "application/json" }, signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED.replace("Code scope", "Work Items (read and write) scope"));
  if (!response.ok) throw new Error(`Azure DevOps did not list the iterations of ${where.project} (${response.status}), which iteration: current needs`);
  const sprints = sprintsOn((await response.json()) as IterationNode, day, where.iterationUnder);
  if (sprints.length > 1) throw new Error(`${sprints.length} sprints hold today in ${where.project} (${sprints.slice(0, 5).join(", ")}). Say which team's count with azureDevOps.tickets.create.iterationUnder in factory.yaml`);
  return sprints[0] ?? where.iterationUnder;
}

export async function createWorkItem(organization: string, pat: string, where: CreateWhere, item: DraftItem, day = new Date().toISOString().slice(0, 10)): Promise<{ id: number; url: string; assigned: boolean; area?: string; iteration?: string }> {
  const html = draftHtml(item);
  const owner = where.assign ? await tokenOwner(organization, pat) : undefined;
  const iteration = await iterationFor(organization, pat, where, day);
  const patch = [
    { op: "add", path: "/fields/System.Title", value: item.title.slice(0, 255) },
    { op: "add", path: "/fields/System.Description", value: html.description },
    { op: "add", path: "/fields/Microsoft.VSTS.Common.AcceptanceCriteria", value: html.acceptance },
    ...(owner ? [{ op: "add", path: "/fields/System.AssignedTo", value: owner }] : []),
    ...(where.area ? [{ op: "add", path: "/fields/System.AreaPath", value: where.area }] : []),
    ...(iteration ? [{ op: "add", path: "/fields/System.IterationPath", value: iteration }] : []),
  ];
  const address = `${organization}/${encodeURIComponent(where.project)}/_apis/wit/workitems/${"$"}${encodeURIComponent(where.type)}?api-version=7.1`;
  const response = await fetch(address, {
    method: "POST", headers: { authorization: basic(pat), "content-type": "application/json-patch+json", accept: "application/json" }, body: JSON.stringify(patch), signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED.replace("Code scope", "Work Items (read and write) scope"));
  const body = (await response.json().catch(() => ({}))) as { id?: unknown; message?: string };
  // A type or a field the project's process does not have is said by Azure DevOps in its own words.
  if (!response.ok || !Number.isInteger(body.id)) throw new Error(`Azure DevOps did not create the ${where.type} in ${where.project} (${response.status})${body.message ? `: ${body.message.slice(0, 300)}` : ""}`);
  return { id: body.id as number, url: `${organization}/${encodeURIComponent(where.project)}/_workitems/edit/${body.id}`, assigned: owner !== undefined, ...(where.area ? { area: where.area } : {}), ...(iteration ? { iteration } : {}) };
}

/**
 * Write-back: sets a work item's state, adds a comment to its history, or
 * both. The comment is plain text; a work item's history is HTML, so it is
 * escaped.
 */
export async function updateWorkItem(organization: string, pat: string, id: number, change: { state?: string; comment?: string }): Promise<void> {
  const patch = [
    ...(change.state ? [{ op: "add", path: "/fields/System.State", value: change.state }] : []),
    ...(change.comment ? [{ op: "add", path: "/fields/System.History", value: escapeHtml(change.comment).replace(/\n/g, "<br>") }] : []),
  ];
  if (patch.length === 0) return;
  const response = await fetch(`${organization}/_apis/wit/workitems/${id}?api-version=7.1`, {
    method: "PATCH", headers: { authorization: basic(pat), "content-type": "application/json-patch+json" }, body: JSON.stringify(patch), signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    // A state the work item type does not have, or a rule of the process, is said by Azure DevOps in its own words.
    throw new Error(`Azure DevOps did not update work item ${id} (${response.status}): ${(body.message ?? "").slice(0, 200)}`);
  }
}

async function getAdo(url: string, pat: string, what: string): Promise<string> {
  // The request carries the PAT: it goes where it was sent and nowhere a redirect points.
  const response = await fetch(url, { headers: { authorization: basic(pat), accept: "application/json, text/plain" }, signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (response.status === 203 || response.status === 401) throw new Error(REJECTED);
  const text = await response.text();
  if (!response.ok) throw new Error(`Azure DevOps did not return ${what} (${response.status}): ${text.slice(0, 200)}`);
  return text;
}

/** What people wrote on a pull request: open threads, their own words only, without the factory's own comments. */
export async function getPullRequestComments(organization: string, repo: RepoConfig, pat: string, id: number): Promise<PrComment[]> {
  const body = JSON.parse(await getAdo(`${pullRequestsApi(organization, repo)}/${id}/threads?api-version=7.1`, pat, `the comments on pull request ${id}`)) as {
    value?: Array<{
      id?: number; status?: string; isDeleted?: boolean;
      threadContext?: { filePath?: string; rightFileStart?: { line?: number } } | null;
      comments?: Array<{ id?: number; content?: string; commentType?: string; isDeleted?: boolean; publishedDate?: string; author?: { displayName?: string } }>;
    }>;
  };
  const comments: PrComment[] = [];
  for (const thread of body.value ?? []) {
    // A thread somebody closed or resolved asks for nothing any more.
    if (thread.isDeleted || (thread.status !== undefined && thread.status !== "active" && thread.status !== "pending")) continue;
    for (const comment of thread.comments ?? []) {
      const text = (comment.content ?? "").trim();
      // System comments are Azure DevOps's own notes (a vote, a push), not something a person asked.
      if (comment.isDeleted || comment.commentType === "system" || !text || text.startsWith(OWN_COMMENT)) continue;
      const file = thread.threadContext?.filePath?.replace(/^\/+/, "");
      const line = thread.threadContext?.rightFileStart?.line;
      comments.push({
        id: `${thread.id}:${comment.id}`, author: (comment.author?.displayName ?? "").slice(0, 100), text: text.slice(0, 4000),
        ...(file ? { file: file.slice(0, 400) } : {}), ...(Number.isInteger(line) ? { line } : {}), ...(comment.publishedDate ? { at: comment.publishedDate } : {}),
      });
    }
  }
  return comments.slice(0, 100);
}

/** The end of a log, which is where a failed step says why. */
const logTail = (text: string, lines: number, chars: number) => text.split(/\r?\n/).slice(-lines).join("\n").slice(-chars);

/** How much of a pull request's builds is read. */
export interface BuildDetail {
  /** Builds that have not finished are listed too, marked as running. */
  running?: boolean;
  /** Failed steps per build. */
  steps: number;
  /** How many of those come with the end of their log. */
  logs: number;
  logLines: number;
  logChars: number;
}

/** What the factory brings to the author's next session by itself: enough to start on. */
export const FOR_FEEDBACK: BuildDetail = { steps: 3, logs: 1, logLines: 80, logChars: 6000 };
/** What a session gets when it asks itself (`factory-ci`): more steps, more of each log, and what is still running. */
export const FOR_SESSION: BuildDetail = { running: true, steps: 10, logs: 5, logLines: 300, logChars: 30_000 };

/**
 * The builds that ran on a pull request (Azure DevOps builds the pull
 * request's merge ref), newest first, one per pipeline. For a failed one, the
 * steps that failed, their errors and the end of the first one's log.
 *
 * `source` is for a repository on GitHub that pipelines in this project
 * build: pull request numbers are per repository there, so the builds are
 * asked for that repository alone.
 */
export async function getPullRequestBuilds(organization: string, repo: RepoConfig, pat: string, id: number, detail: BuildDetail = FOR_FEEDBACK, source?: { repositoryId: string; repositoryType: "GitHub" | "GitHubEnterprise" }): Promise<PrBuild[]> {
  const api = `${organization}/${encodeURIComponent(repo.project)}/_apis/build`;
  const query = new URLSearchParams({ branchName: `refs/pull/${id}/merge`, queryOrder: "queueTimeDescending", $top: "20", "api-version": "7.1", ...(source ?? {}) });
  const body = JSON.parse(await getAdo(`${api}/builds?${query}`, pat, `the builds of pull request ${id}`)) as {
    value?: Array<{ id?: number; status?: string; result?: string; definition?: { id?: number; name?: string }; triggerInfo?: Record<string, string>; _links?: { web?: { href?: string } } }>;
  };
  const latest = new Map<number, NonNullable<typeof body.value>[number]>();
  for (const build of body.value ?? []) {
    const pipeline = build.definition?.id ?? -1;
    if (build.id !== undefined && !latest.has(pipeline)) latest.set(pipeline, build);
  }
  const builds: PrBuild[] = [];
  for (const build of latest.values()) {
    const commit = build.triggerInfo?.["pr.sourceSha"];
    const common = { id: build.id!, name: (build.definition?.name ?? "build").slice(0, 200), ...(commit ? { commit } : {}), ...(build._links?.web?.href ? { url: build._links.web.href } : {}) };
    // One still running says nothing yet, except that it runs.
    if (build.status !== "completed") {
      if (detail.running) builds.push({ ...common, result: "other", running: true, failures: [] });
      continue;
    }
    const result = build.result === "failed" ? "failed" : build.result === "succeeded" || build.result === "partiallySucceeded" ? "succeeded" : "other";
    const failures: BuildFailure[] = [];
    if (result === "failed") {
      const timeline = JSON.parse(await getAdo(`${api}/builds/${build.id}/timeline?api-version=7.1`, pat, `the steps of build ${build.id}`)) as {
        records?: Array<{ type?: string; name?: string; result?: string; issues?: Array<{ type?: string; message?: string }>; log?: { id?: number } | null }>;
      };
      for (const step of (timeline.records ?? []).filter((record) => record.type === "Task" && record.result === "failed").slice(0, detail.steps)) {
        const failure: BuildFailure = { task: (step.name ?? "a step").slice(0, 200), messages: (step.issues ?? []).filter((issue) => issue.type === "error" && issue.message).map((issue) => issue.message!.slice(0, 500)).slice(0, 10) };
        if (failures.length < detail.logs && step.log?.id !== undefined) {
          try {
            failure.log = logTail(await getAdo(`${api}/builds/${build.id}/logs/${step.log.id}?api-version=7.1`, pat, `the log of build ${build.id}`), detail.logLines, detail.logChars);
          } catch {
            // The errors are enough to go on.
          }
        }
        failures.push(failure);
      }
    }
    builds.push({ ...common, result, failures });
  }
  return builds;
}

/** A pull request's builds and comments, each read on its own: one that cannot be read does not hide the other. */
export async function collectFeedback(want: { builds: boolean; comments: boolean }, readBuilds: () => Promise<PrBuild[]>, readComments: () => Promise<PrComment[]>): Promise<{ feedback: PrFeedback; problems: string[] }> {
  const problems: string[] = [];
  const attempt = async <T>(wanted: boolean, read: () => Promise<T[]>): Promise<T[]> => {
    if (!wanted) return [];
    try {
      return await read();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  };
  const builds = await attempt(want.builds, readBuilds);
  const comments = await attempt(want.comments, readComments);
  return { feedback: { builds, comments }, problems };
}

/** Both, each on its own: one that cannot be read does not hide the other. */
export async function getPullRequestFeedback(organization: string, repo: RepoConfig, pat: string, id: number, want: { builds: boolean; comments: boolean }): Promise<{ feedback: PrFeedback; problems: string[] }> {
  return collectFeedback(want, () => getPullRequestBuilds(organization, repo, pat, id), () => getPullRequestComments(organization, repo, pat, id));
}

export { basic as basicAuthHeader };
