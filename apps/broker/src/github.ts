import { OWN_COMMENT, type BuildFailure, type PrBuild, type PrComment, type PrStanding, type RepoConfig } from "@cf/shared";
import type { BuildDetail, CreatedPullRequest, PullRequestDetails, PullRequestInput, PullRequestSeen } from "./ado.ts";

/**
 * GitHub, for the repositories factory.yaml lists under `github`: the same
 * things the broker does in Azure DevOps (ado.ts), through GitHub's REST API.
 * The token is the broker's alone, like the PAT.
 */

/** Where GitHub is and what the broker shows it. */
export interface GitHub {
  /** https://github.com, or a GitHub Enterprise Server. Git and the pages people open are here. */
  url: string;
  /** The REST API. */
  apiUrl: string;
  token: string;
}

/** A repository on GitHub: its owner (kept as `project`) and its name. */
type Repo = Pick<RepoConfig, "project" | "repository">;

const REJECTED = "GitHub rejected the access token (expired, revoked, or without access to this repository)";
const NO_TOKEN = "The factory has no GitHub token. Run bootstrap/deploy.sh --credentials to give it one.";

/** What git shows GitHub: the token as a password, the way GitHub takes one over HTTPS. */
export function githubGitAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

export function githubGitUrl(github: Pick<GitHub, "url">, repo: Repo): string {
  return `${github.url}/${encodeURIComponent(repo.project)}/${encodeURIComponent(repo.repository)}.git`;
}

/** The page of a pull request. Made here, not taken from an answer: it is shown as a link. */
export function githubPullRequestUrl(github: Pick<GitHub, "url">, repo: Repo, id: number): string {
  return `${github.url}/${encodeURIComponent(repo.project)}/${encodeURIComponent(repo.repository)}/pull/${id}`;
}

function repoApi(github: Pick<GitHub, "apiUrl">, repo: Repo): string {
  return `${github.apiUrl}/repos/${encodeURIComponent(repo.project)}/${encodeURIComponent(repo.repository)}`;
}

/** GraphQL sits next to the REST API: /graphql on github.com, /api/graphql beside /api/v3 on a server of your own. */
export function githubGraphqlUrl(apiUrl: string): string {
  return /\/v3$/.test(apiUrl) ? apiUrl.replace(/\/v3$/, "/graphql") : `${apiUrl}/graphql`;
}

function headers(github: GitHub, body: boolean): Record<string, string> {
  if (!github.token) throw new Error(NO_TOKEN);
  return {
    authorization: `Bearer ${github.token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "copilot-factory",
    ...(body ? { "content-type": "application/json" } : {}),
  };
}

/** What GitHub says went wrong, from its answer: the message, and the first of its errors. */
function detail(text: string): string {
  try {
    const answer = JSON.parse(text) as { message?: unknown; errors?: Array<{ message?: unknown } | string> };
    const first = answer.errors?.[0];
    const more = typeof first === "string" ? first : typeof first?.message === "string" ? first.message : "";
    return [typeof answer.message === "string" ? answer.message : "", more].filter(Boolean).join(": ").slice(0, 300) || text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

/** One call to GitHub's API. A rejected token and a used-up rate limit are said in words; any other answer is the caller's to read. */
async function call(github: GitHub, method: string, url: string, body?: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method,
    headers: headers(github, body !== undefined),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
    // The request carries the token: it goes where it was sent and nowhere a redirect points.
    redirect: "error",
  });
  const text = await response.text();
  if (response.status === 401) throw new Error(REJECTED);
  if ((response.status === 403 || response.status === 429) && response.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    throw new Error(`GitHub's rate limit for the factory's token is used up${Number.isFinite(reset) && reset > 0 ? `; it is lifted at ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC` : ""}`);
  }
  return { status: response.status, text };
}

/** A read that must succeed. */
async function get(github: GitHub, url: string, what: string): Promise<string> {
  const { status, text } = await call(github, "GET", url);
  if (status < 200 || status > 299) throw new Error(`GitHub did not return ${what} (${status}): ${detail(text)}`);
  return text;
}

/** Opens a draft pull request and returns its number and web address. Work items are named as AB#<id>, which Azure Boards links when it is connected to the repository. */
export async function createDraftPullRequest(github: GitHub, repo: Repo, input: PullRequestInput): Promise<CreatedPullRequest> {
  // Not a second time where the description names it already (a footer with {workItem}).
  const items = (input.workItemIds ?? []).map((id) => `AB#${id}`).filter((tag) => !new RegExp(`${tag}(?!\\d)`).test(input.description)).join(" ");
  const { status, text } = await call(github, "POST", `${repoApi(github, repo)}/pulls`, {
    title: input.title.slice(0, 256),
    head: input.sourceBranch,
    base: input.targetBranch,
    body: `${input.description.slice(0, 60_000)}${items ? `\n\n${items}` : ""}`,
    draft: true,
  });
  if (status !== 201) throw new Error(`GitHub did not create the pull request (${status}): ${detail(text)}`);
  const created = JSON.parse(text) as { number?: unknown };
  if (!Number.isInteger(created.number)) throw new Error("GitHub created a pull request but did not say its number");
  return { id: created.number as number, url: githubPullRequestUrl(github, repo, created.number as number) };
}

interface PullRequest {
  number?: number; state?: string; merged?: boolean; draft?: boolean; title?: unknown; body?: unknown; mergeable?: boolean | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
  requested_reviewers?: Array<{ id?: number }>; requested_teams?: unknown[];
}

const sameName = (a: string | undefined, repo: Repo) => (a ?? "").toLowerCase() === `${repo.project}/${repo.repository}`.toLowerCase();

/** The open pull request a branch already has, if any: the oldest one, and the branch it goes into. */
export async function findOpenPullRequest(github: GitHub, repo: Repo, sourceBranch: string): Promise<(CreatedPullRequest & { targetBranch: string }) | undefined> {
  const query = new URLSearchParams({ state: "open", head: `${repo.project}:${sourceBranch}`, sort: "created", direction: "asc", per_page: "100" });
  const found = JSON.parse(await get(github, `${repoApi(github, repo)}/pulls?${query}`, `the pull requests of ${sourceBranch}`)) as PullRequest[];
  // Checked again here: the search is GitHub's, the branch is ours, and a fork's branch of the same name is somebody else's.
  const own = (Array.isArray(found) ? found : [])
    .filter((pr) => Number.isInteger(pr.number) && pr.head?.ref === sourceBranch && sameName(pr.head?.repo?.full_name, repo))
    .sort((a, b) => a.number! - b.number!)[0];
  if (!own) return undefined;
  return { id: own.number!, url: githubPullRequestUrl(github, repo, own.number!), targetBranch: String(own.base?.ref ?? "") };
}

const WHOLE_COMMIT = /^[0-9a-f]{40}$/;
/** A branch name in an address: every part encoded, the slashes kept. */
const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/** The commit a branch is at, or undefined when the repository has no branch of that name. */
export async function branchTip(github: GitHub, repo: Repo, branch: string): Promise<string | undefined> {
  const { status, text } = await call(github, "GET", `${repoApi(github, repo)}/git/ref/heads/${refPath(branch)}`);
  if (status === 404) return undefined;
  if (status !== 200) throw new Error(`GitHub did not look up the branch ${branch} of ${repo.repository} (${status}): ${detail(text)}`);
  const answer = JSON.parse(text) as { ref?: unknown; object?: { sha?: unknown } } | Array<{ ref?: unknown; object?: { sha?: unknown } }>;
  // The branch itself, also where an answer lists every name that starts like it.
  const found = (Array.isArray(answer) ? answer : [answer]).find((ref) => ref.ref === `refs/heads/${branch}`);
  const commit = String(found?.object?.sha ?? "").toLowerCase();
  return WHOLE_COMMIT.test(commit) ? commit : undefined;
}

/**
 * Makes a branch at a commit that is already in the repository. Never over a
 * branch that is there: GitHub only creates a reference here, and refuses one
 * that exists. A branch that is already at that very commit counts as made.
 * For the API alone; nothing is merged and no commit is made.
 */
export async function createBranch(github: GitHub, repo: Repo, branch: string, from: string): Promise<{ commit: string }> {
  const commit = WHOLE_COMMIT.test(from.toLowerCase()) ? from.toLowerCase() : await branchTip(github, repo, from);
  if (!commit) throw new Error(`${repo.repository} has no branch ${from}. If you meant a commit, give all 40 characters of its name`);
  const there = await branchTip(github, repo, branch);
  if (there === commit) return { commit };
  if (there) throw new Error(`${repo.repository} already has a branch ${branch}, at commit ${there.slice(0, 10)}. Start from it without creating it, or give another name`);
  const { status, text } = await call(github, "POST", `${repoApi(github, repo)}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit });
  if (status !== 201) throw new Error(`GitHub did not create the branch ${branch} (${status}): ${detail(text)}. The commit ${commit.slice(0, 10)} may not be in ${repo.repository}, or the access token may not create branches there`);
  return { commit };
}

/** Adds a comment to a pull request's conversation. A comment only: the factory never reviews or approves. GitHub has no open or closed state for one. */
export async function commentOnPullRequest(github: GitHub, repo: Repo, id: number, content: string): Promise<void> {
  const { status, text } = await call(github, "POST", `${repoApi(github, repo)}/issues/${id}/comments`, { body: content.slice(0, 60_000) });
  if (status !== 201) throw new Error(`GitHub did not add the comment to pull request ${id} (${status}): ${detail(text)}`);
}

async function pullRequest(github: GitHub, repo: Repo, id: number): Promise<PullRequest> {
  const { status, text } = await call(github, "GET", `${repoApi(github, repo)}/pulls/${id}`);
  if (status === 404) throw new Error(`There is no pull request ${id} in ${repo.repository}, or the factory's token cannot see it`);
  if (status !== 200) throw new Error(`GitHub did not return pull request ${id} (${status}): ${detail(text)}`);
  return JSON.parse(text) as PullRequest;
}

/** Open, merged (`completed`) or closed without a merge (`abandoned`), in the words the factory uses for both hosts. */
function stateOf(pr: PullRequest, id: number): PullRequestSeen["state"] {
  if (pr.merged === true) return "completed";
  if (pr.state === "open") return "active";
  if (pr.state === "closed") return "abandoned";
  throw new Error(`Pull request ${id} has an unknown state "${pr.state}"`);
}

/** Reads one pull request of the repository. Read only. */
export async function getPullRequestDetails(github: GitHub, repo: Repo, id: number): Promise<PullRequestDetails> {
  const pr = await pullRequest(github, repo, id);
  return {
    id, state: stateOf(pr, id), title: String(pr.title ?? "").slice(0, 400), description: String(pr.body ?? "").slice(0, 4000),
    source: String(pr.head?.ref ?? ""), target: String(pr.base?.ref ?? ""), url: githubPullRequestUrl(github, repo, id),
    fork: !sameName(pr.head?.repo?.full_name, repo), draft: pr.draft === true,
  };
}

interface Review { user?: { id?: number } | null; state?: string }

/**
 * Whether an open pull request is a draft and how its reviewers stand, as
 * counts. A reviewer's last approval or request for changes is what counts
 * (a dismissed one counts for nothing); who was asked and has not answered
 * since is still open.
 */
export function githubStanding(pr: Pick<PullRequest, "draft" | "requested_reviewers" | "requested_teams">, reviews: Review[]): PrStanding {
  const last = new Map<number, string>();
  for (const review of reviews) {
    const who = review.user?.id;
    if (typeof who !== "number") continue;
    if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") last.set(who, review.state);
    else if (review.state === "DISMISSED") last.delete(who);
  }
  const asked = (pr.requested_reviewers ?? []).map((reviewer) => reviewer.id).filter((id): id is number => typeof id === "number");
  const teams = Array.isArray(pr.requested_teams) ? pr.requested_teams.length : 0;
  return {
    draft: pr.draft === true,
    reviewers: new Set([...last.keys(), ...asked]).size + teams,
    approved: [...last.values()].filter((state) => state === "APPROVED").length,
    changesAsked: [...last.values()].filter((state) => state === "CHANGES_REQUESTED").length,
    requiredOpen: asked.length + teams,
  };
}

/** Whether a pull request is still open, was merged or was closed, where its branch is, and whether it conflicts with its target. */
export async function getPullRequestState(github: GitHub, repo: Repo, id: number): Promise<PullRequestSeen> {
  const pr = await pullRequest(github, repo, id);
  const state = stateOf(pr, id);
  const head = pr.head?.sha;
  const seen: PullRequestSeen = { state, ...(typeof head === "string" ? { head } : {}) };
  if (state !== "active") return seen;
  // GitHub tried the merge: false is a conflict. While it has not tried yet (null) nothing is said.
  if (pr.mergeable === false) seen.conflicts = true;
  let reviews: Review[] = [];
  try {
    const read = JSON.parse(await get(github, `${repoApi(github, repo)}/pulls/${id}/reviews?per_page=100`, `the reviews of pull request ${id}`)) as unknown;
    if (Array.isArray(read)) reviews = read as Review[];
  } catch {
    // Without the reviews the standing is what the pull request itself says: a draft or not, and who was asked.
  }
  seen.standing = githubStanding(pr, reviews);
  return seen;
}

const COMMENTS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    comments(first: 100) { nodes { databaseId body createdAt isMinimized author { __typename login } } }
    reviews(first: 100) { nodes { databaseId body submittedAt state author { __typename login } } }
    reviewThreads(first: 100) { nodes { isResolved path line comments(first: 50) { nodes { databaseId body createdAt isMinimized author { __typename login } } } } }
  } }
}`;

interface Said { databaseId?: number; body?: string; createdAt?: string; submittedAt?: string; isMinimized?: boolean; state?: string; author?: { __typename?: string; login?: string } | null }

/**
 * What people wrote on a pull request: the conversation, what a review said,
 * and the lines of threads nobody has resolved. Their own words only: nothing
 * from a bot, nothing hidden, none of the factory's own comments.
 */
export async function getPullRequestComments(github: GitHub, repo: Repo, id: number): Promise<PrComment[]> {
  const { status, text } = await call(github, "POST", githubGraphqlUrl(github.apiUrl), { query: COMMENTS, variables: { owner: repo.project, name: repo.repository, number: id } });
  if (status !== 200) throw new Error(`GitHub did not return the comments on pull request ${id} (${status}): ${detail(text)}`);
  const answer = JSON.parse(text) as {
    errors?: Array<{ message?: string }>;
    data?: { repository?: { pullRequest?: { comments?: { nodes?: Said[] }; reviews?: { nodes?: Said[] }; reviewThreads?: { nodes?: Array<{ isResolved?: boolean; path?: string; line?: number | null; comments?: { nodes?: Said[] } }> } } | null } | null };
  };
  const pr = answer.data?.repository?.pullRequest;
  if (!pr) throw new Error(`GitHub did not return the comments on pull request ${id}: ${(answer.errors?.[0]?.message ?? "no pull request in the answer").slice(0, 200)}`);
  const comments: PrComment[] = [];
  const add = (kind: string, said: Said, where: { file?: string; line?: number | null } = {}) => {
    const words = (said.body ?? "").trim();
    if (said.databaseId === undefined || !words || said.isMinimized || said.author?.__typename === "Bot" || words.startsWith(OWN_COMMENT)) return;
    const at = said.createdAt ?? said.submittedAt;
    comments.push({
      id: `${kind}:${said.databaseId}`, author: (said.author?.login ?? "").slice(0, 100), text: words.slice(0, 4000),
      ...(where.file ? { file: where.file.slice(0, 400) } : {}), ...(Number.isInteger(where.line) ? { line: where.line as number } : {}), ...(at ? { at } : {}),
    });
  };
  for (const said of pr.comments?.nodes ?? []) add("comment", said);
  // A review that is still being written is nobody's word yet.
  for (const said of pr.reviews?.nodes ?? []) if (said.state !== "PENDING") add("review", said);
  for (const thread of pr.reviewThreads?.nodes ?? []) {
    // A thread somebody resolved asks for nothing any more.
    if (thread.isResolved) continue;
    for (const said of thread.comments?.nodes ?? []) add("line", said, { file: thread.path, line: thread.line });
  }
  return comments.slice(0, 100);
}

/**
 * The end of a job's log that says why it failed: the lines up to the last
 * error GitHub Actions marked, without the time each line starts with.
 */
export function failedPart(log: string, lines: number, chars: number): string {
  const all = log.split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ""));
  let end = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.includes("##[error]")) {
      end = i + 1;
      break;
    }
  }
  return all.slice(Math.max(0, end - lines), end).join("\n").slice(-chars);
}

/** The most of a log that is read at all. */
const MOST_LOG = 32 * 1024 * 1024;

/**
 * A job's log. GitHub answers with an address that is signed for this one
 * log and lies on another host: it is fetched without the token, and no
 * redirect from there is followed.
 */
async function jobLog(github: GitHub, repo: Repo, job: number): Promise<string | undefined> {
  const first = await fetch(`${repoApi(github, repo)}/actions/jobs/${job}/logs`, { headers: headers(github, false), signal: AbortSignal.timeout(30_000), redirect: "manual" });
  if (first.status === 200) return first.text();
  const location = first.headers.get("location");
  await first.arrayBuffer().catch(() => undefined);
  if (first.status < 300 || first.status > 399 || !location || !/^https:\/\//i.test(location)) return undefined;
  const log = await fetch(location, { signal: AbortSignal.timeout(60_000), redirect: "error" });
  if (!log.ok || Number(log.headers.get("content-length") ?? 0) > MOST_LOG) return undefined;
  return log.text();
}

interface CheckRun {
  id?: number; name?: string; status?: string; conclusion?: string | null; html_url?: string; started_at?: string | null;
  app?: { slug?: string } | null; output?: { title?: string | null; summary?: string | null } | null;
}

interface WorkflowRun { id?: number; name?: string | null; workflow_id?: number; created_at?: string }
interface Job { id?: number; name?: string; status?: string; conclusion?: string | null; html_url?: string | null; steps?: Array<{ name?: string; conclusion?: string | null }> }

/** The checks the factory reads in Azure DevOps itself, with their logs, when a repository says both build it. */
export const AZURE_PIPELINES_APP = "azure-pipelines";
const ACTIONS_APP = "github-actions";

const resultOf = (conclusion: string | null | undefined): PrBuild["result"] =>
  conclusion === "success" ? "succeeded" : conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure" ? "failed" : "other";

/**
 * What ran on a pull request's last commit, newest first.
 *
 * The jobs of GitHub Actions come from the Actions API, one per job of each
 * workflow's last run on that commit: for a failed one the steps that failed,
 * what it annotated, and the end of its log. Checks that other apps reported
 * (a code scanner, a deployment service) are added with what they wrote as
 * their outcome, when the token may read checks; when it may not, they are
 * left out and the jobs still show.
 */
export async function getPullRequestBuilds(github: GitHub, repo: Repo, id: number, level: BuildDetail, skipApps: string[] = []): Promise<PrBuild[]> {
  const head = (await pullRequest(github, repo, id)).head?.sha;
  if (typeof head !== "string" || !WHOLE_COMMIT.test(head)) throw new Error(`GitHub did not say which commit pull request ${id} is at`);
  // A link only to GitHub itself.
  const link = (url: unknown) => (typeof url === "string" && url.startsWith(`${github.url}/`) ? { url } : {});
  const builds: PrBuild[] = [];
  let detailed = 0;

  const runs = (JSON.parse(await get(github, `${repoApi(github, repo)}/actions/runs?head_sha=${head}&per_page=50`, `the workflow runs of pull request ${id}`)) as { workflow_runs?: WorkflowRun[] }).workflow_runs ?? [];
  // One run per workflow, the newest: the same workflow can run for a push and for the pull request, and be run again.
  const latest = new Map<number, WorkflowRun>();
  for (const run of runs) {
    if (!Number.isInteger(run.id) || !Number.isInteger(run.workflow_id)) continue;
    const other = latest.get(run.workflow_id!);
    if (!other || String(run.created_at ?? "") > String(other.created_at ?? "")) latest.set(run.workflow_id!, run);
  }
  for (const run of [...latest.values()].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))).slice(0, 15)) {
    const jobs = (JSON.parse(await get(github, `${repoApi(github, repo)}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, `the jobs of workflow run ${run.id}`)) as { jobs?: Job[] }).jobs ?? [];
    for (const job of jobs.slice(0, 40)) {
      if (!Number.isInteger(job.id)) continue;
      const common = { id: job.id!, name: `${run.name ? `${run.name} / ` : ""}${job.name ?? "job"}`.slice(0, 200), commit: head, ...link(job.html_url) };
      if (job.status !== "completed") {
        if (level.running) builds.push({ ...common, result: "other", running: true, failures: [] });
        continue;
      }
      const result = resultOf(job.conclusion);
      const failures: BuildFailure[] = [];
      // The details of a few failed ones: each costs calls of its own.
      if (result === "failed" && detailed++ < 10) {
        for (const step of (job.steps ?? []).filter((s) => s.conclusion === "failure").slice(0, level.steps)) failures.push({ task: (step.name ?? "a step").slice(0, 200), messages: [] });
        if (failures.length === 0) failures.push({ task: (job.name ?? "job").slice(0, 200), messages: [] });
        // A job of GitHub Actions is a check with the same number. Not every token may read what a check annotated.
        failures[0]!.messages = await annotations(github, repo, job.id!).catch(() => []);
        if (level.logs > 0) {
          try {
            const log = await jobLog(github, repo, job.id!);
            if (log) failures[0]!.log = failedPart(log, level.logLines, level.logChars);
          } catch {
            // The failed steps are enough to go on.
          }
        }
      }
      builds.push({ ...common, result, failures });
    }
  }

  // What other apps reported on the commit. Not every token may read checks: then there are none to add.
  let checks: CheckRun[] = [];
  try {
    checks = (JSON.parse(await get(github, `${repoApi(github, repo)}/commits/${head}/check-runs?per_page=100&filter=latest`, `the checks of pull request ${id}`)) as { check_runs?: CheckRun[] }).check_runs ?? [];
  } catch {
    checks = [];
  }
  for (const check of checks.slice(0, 40)) {
    const app = check.app?.slug ?? "";
    if (!Number.isInteger(check.id) || app === ACTIONS_APP || skipApps.includes(app)) continue;
    const common = { id: check.id!, name: (check.name ?? "check").slice(0, 200), commit: head, ...link(check.html_url) };
    if (check.status !== "completed") {
      if (level.running) builds.push({ ...common, result: "other", running: true, failures: [] });
      continue;
    }
    const result = resultOf(check.conclusion);
    const failures: BuildFailure[] = [];
    if (result === "failed" && detailed++ < 10) {
      const outcome = [check.output?.title, check.output?.summary].filter((part): part is string => typeof part === "string" && part.trim() !== "").map((part) => part.trim().slice(0, 500));
      failures.push({ task: common.name, messages: [...outcome, ...await annotations(github, repo, check.id!).catch(() => [])].slice(0, 10) });
    }
    builds.push({ ...common, result, failures });
  }
  return builds;
}

/** What a failed check marked in the code, as "file:line: message". */
async function annotations(github: GitHub, repo: Repo, check: number): Promise<string[]> {
  const answer = JSON.parse(await get(github, `${repoApi(github, repo)}/check-runs/${check}/annotations?per_page=50`, `what check ${check} annotated`)) as Array<{ path?: string; start_line?: number; annotation_level?: string; message?: string }>;
  return (Array.isArray(answer) ? answer : [])
    .filter((note) => note.annotation_level === "failure" && note.message)
    .map((note) => `${note.path && note.path !== ".github" ? `${note.path}${Number.isInteger(note.start_line) ? `:${note.start_line}` : ""}: ` : ""}${note.message}`.slice(0, 500))
    .slice(0, 10);
}
