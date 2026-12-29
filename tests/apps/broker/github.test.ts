import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseConfig, type RepoConfig } from "@cf/shared";
import { FOR_SESSION } from "../../../apps/broker/src/ado.ts";
import {
  branchTip, commentOnPullRequest, createBranch, createDraftPullRequest, failedPart, findOpenPullRequest, getPullRequestBuilds, getPullRequestComments,
  getPullRequestDetails, getPullRequestState, githubGitAuthHeader, githubGitUrl, githubGraphqlUrl, githubStanding, type GitHub,
} from "../../../apps/broker/src/github.ts";
import { githubUpstream } from "../../../apps/broker/src/gitProxy.ts";
import { githubHost } from "../../../apps/broker/src/hosts.ts";

const github: GitHub = { url: "https://github.com", apiUrl: "https://api.github.com", token: "not-a-real-token" };
const repo = { id: "web", host: "github", project: "contoso", repository: "web" } as RepoConfig;
const api = "https://api.github.com/repos/contoso/web";
const HEAD = "a".repeat(40);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Asked { method: string; url: string; headers: Record<string, string>; body?: unknown; redirect?: string }
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

/** Answers by the first route whose "METHOD address-part" fits, and keeps what was asked. */
function answer(routes: Array<[string, Reply | ((asked: Asked) => Reply)]>): Asked[] {
  const asked: Asked[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const one: Asked = {
      method: init.method ?? "GET", url: String(input), headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      ...(typeof init.body === "string" ? { body: JSON.parse(init.body) } : {}), ...(init.redirect ? { redirect: init.redirect } : {}),
    };
    asked.push(one);
    const route = routes.find(([key]) => {
      const [method, part] = key.split(" ");
      return method === one.method && one.url.includes(part!);
    });
    if (!route) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const reply = typeof route[1] === "function" ? route[1](one) : route[1];
    const status = reply.status ?? 200;
    return new Response(status === 204 || (status >= 300 && status < 400) ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}), { status, headers: reply.headers });
  }) as typeof fetch;
  return asked;
}

test("github: git is shown the token as a password, at the repository's own address", () => {
  assert.equal(githubGitUrl(github, repo), "https://github.com/contoso/web.git");
  assert.equal(Buffer.from(githubGitAuthHeader("abc").replace(/^Basic /, ""), "base64").toString(), "x-access-token:abc");
  assert.deepEqual(githubUpstream(github, repo), { url: "https://github.com/contoso/web.git", authorization: githubGitAuthHeader("not-a-real-token"), host: "GitHub" });
  assert.throws(() => githubUpstream({ ...github, token: "" }, repo), /no GitHub token.*deploy\.sh --credentials/);
});

test("github: GraphQL sits beside the REST API, on github.com and on a server of your own", () => {
  assert.equal(githubGraphqlUrl("https://api.github.com"), "https://api.github.com/graphql");
  assert.equal(githubGraphqlUrl("https://github.example.com/api/v3"), "https://github.example.com/api/graphql");
});

test("github: a pull request is opened as a draft, with the token, and never after a redirect", async () => {
  const asked = answer([["POST /pulls", { status: 201, body: { number: 12, html_url: "https://elsewhere.example.com/x" } }]]);
  const created = await createDraftPullRequest(github, repo, { sourceBranch: "factory/g1-export", targetBranch: "main", title: "Add CSV export", description: "The task.", workItemIds: [48213, 48200] });
  // The address is made here, not taken from the answer.
  assert.deepEqual(created, { id: 12, url: "https://github.com/contoso/web/pull/12" });
  assert.equal(asked[0]!.url, `${api}/pulls`);
  assert.deepEqual(asked[0]!.body, { title: "Add CSV export", head: "factory/g1-export", base: "main", body: "The task.\n\nAB#48213 AB#48200", draft: true });
  assert.equal(asked[0]!.headers.authorization, "Bearer not-a-real-token");
  assert.equal(asked[0]!.redirect, "error");
});

test("github: a work item the description names already is not named a second time", async () => {
  const asked = answer([["POST /pulls", { status: 201, body: { number: 3 } }]]);
  await createDraftPullRequest(github, repo, { sourceBranch: "b", targetBranch: "main", title: "t", description: "Task\n\nFor AB#48213.", workItemIds: [48213, 4821] });
  assert.equal((asked[0]!.body as { body: string }).body, "Task\n\nFor AB#48213.\n\nAB#4821");
});

test("github: what GitHub refuses is said in its own words, a rejected token and a used-up limit in ours", async () => {
  answer([["POST /pulls", { status: 422, body: { message: "Validation Failed", errors: [{ message: "Draft pull requests are not supported in this repository." }] } }]]);
  await assert.rejects(createDraftPullRequest(github, repo, { sourceBranch: "b", targetBranch: "main", title: "t", description: "d" }), /GitHub did not create the pull request \(422\): Validation Failed: Draft pull requests are not supported/);
  answer([["GET /pulls/5", { status: 401, body: { message: "Bad credentials" } }]]);
  await assert.rejects(getPullRequestDetails(github, repo, 5), /GitHub rejected the access token/);
  answer([["GET /pulls/5", { status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767268800" } }]]);
  await assert.rejects(getPullRequestDetails(github, repo, 5), /rate limit for the factory's token is used up; it is lifted at 12:00 UTC/);
  await assert.rejects(getPullRequestDetails({ ...github, token: "" }, repo, 5), /The factory has no GitHub token/);
});

test("github: the open pull request of a branch is the oldest one from this repository, not a fork's branch of the same name", async () => {
  const asked = answer([["GET /pulls?", { body: [
    { number: 9, head: { ref: "feature/x", repo: { full_name: "someone/web" } }, base: { ref: "main" } },
    { number: 8, head: { ref: "feature/x", repo: { full_name: "Contoso/Web" } }, base: { ref: "release" } },
    { number: 6, head: { ref: "feature/xy", repo: { full_name: "contoso/web" } }, base: { ref: "main" } },
  ] }]]);
  assert.deepEqual(await findOpenPullRequest(github, repo, "feature/x"), { id: 8, url: "https://github.com/contoso/web/pull/8", targetBranch: "release" });
  assert.match(asked[0]!.url, /head=contoso%3Afeature%2Fx/);
  answer([["GET /pulls?", { body: [] }]]);
  assert.equal(await findOpenPullRequest(github, repo, "feature/x"), undefined);
});

test("github: a branch's commit is looked up by its whole name, and a branch that is not there has none", async () => {
  const asked = answer([["GET /git/ref/heads/feature/x", { body: { ref: "refs/heads/feature/x", object: { sha: HEAD.toUpperCase() } } }]]);
  assert.equal(await branchTip(github, repo, "feature/x"), HEAD);
  assert.equal(asked[0]!.url, `${api}/git/ref/heads/feature/x`);
  assert.equal(await branchTip(github, repo, "nothing"), undefined);
  // An answer that lists every name starting like it: only the branch itself counts.
  answer([["GET /git/ref/heads/rel", { body: [{ ref: "refs/heads/release", object: { sha: HEAD } }] }]]);
  assert.equal(await branchTip(github, repo, "rel"), undefined);
});

test("github: a branch is created only as a new one, at a commit that is there", async () => {
  const asked = answer([["GET /git/ref/heads/main", { body: { ref: "refs/heads/main", object: { sha: HEAD } } }], ["POST /git/refs", { status: 201, body: {} }]]);
  assert.deepEqual(await createBranch(github, repo, "feature/new", "main"), { commit: HEAD });
  assert.deepEqual(asked.at(-1)!.body, { ref: "refs/heads/feature/new", sha: HEAD });
  // Already there at that commit: counts as made, and nothing is written.
  const again = answer([["GET /git/ref/heads/", { body: { ref: "refs/heads/main", object: { sha: HEAD } } }]]);
  assert.deepEqual(await createBranch(github, repo, "main", HEAD), { commit: HEAD });
  assert.ok(again.every((one) => one.method === "GET"));
  // There at another commit: refused here, before GitHub is asked to write.
  const other = answer([["GET /git/ref/heads/taken", { body: { ref: "refs/heads/taken", object: { sha: "b".repeat(40) } } }]]);
  await assert.rejects(createBranch(github, repo, "taken", HEAD), /already has a branch taken, at commit bbbbbbbbbb/);
  assert.ok(other.every((one) => one.method === "GET"));
  answer([]);
  await assert.rejects(createBranch(github, repo, "feature/new", "no-such"), /has no branch no-such/);
  answer([["POST /git/refs", { status: 422, body: { message: "Reference already exists" } }]]);
  await assert.rejects(createBranch(github, repo, "feature/new", HEAD), /GitHub did not create the branch feature\/new \(422\): Reference already exists/);
});

test("github: a comment goes into the pull request's conversation, and is nothing but a comment", async () => {
  const asked = answer([["POST /issues/12/comments", { status: 201, body: {} }]]);
  await commentOnPullRequest(github, repo, 12, "Factory review, round 1: passed");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.body, { body: "Factory review, round 1: passed" });
});

test("github: a pull request's details say whether it is open, merged or closed, and whether it comes from a fork", async () => {
  answer([["GET /pulls/5", { body: { number: 5, state: "open", draft: true, title: "Show the date", body: "Why.", head: { ref: "feature/date", sha: HEAD, repo: { full_name: "contoso/web" } }, base: { ref: "main" } } }]]);
  assert.deepEqual(await getPullRequestDetails(github, repo, 5), { id: 5, state: "active", title: "Show the date", description: "Why.", source: "feature/date", target: "main", url: "https://github.com/contoso/web/pull/5", fork: false, draft: true });
  answer([["GET /pulls/5", { body: { state: "closed", merged: true, head: { ref: "x", repo: { full_name: "someone/web" } }, base: { ref: "main" } } }]]);
  const merged = await getPullRequestDetails(github, repo, 5);
  assert.equal(merged.state, "completed");
  assert.equal(merged.fork, true);
  answer([["GET /pulls/5", { body: { state: "closed", merged: false, head: { ref: "x", repo: null }, base: { ref: "main" } } }]]);
  assert.equal((await getPullRequestDetails(github, repo, 5)).state, "abandoned");
  answer([]);
  await assert.rejects(getPullRequestDetails(github, repo, 5), /There is no pull request 5 in web, or the factory's token cannot see it/);
});

test("github standing: a reviewer's last word counts, a dismissed one does not, and who was asked is still open", () => {
  const reviews = [
    { user: { id: 1 }, state: "CHANGES_REQUESTED" }, { user: { id: 1 }, state: "APPROVED" },
    { user: { id: 2 }, state: "APPROVED" }, { user: { id: 2 }, state: "DISMISSED" },
    { user: { id: 3 }, state: "COMMENTED" }, { user: { id: 4 }, state: "CHANGES_REQUESTED" }, { user: { id: 4 }, state: "COMMENTED" },
    { user: null, state: "APPROVED" },
  ];
  assert.deepEqual(githubStanding({ draft: false, requested_reviewers: [{ id: 5 }, { id: 2 }], requested_teams: [{}] }, reviews), { draft: false, reviewers: 5, approved: 1, changesAsked: 1, requiredOpen: 3 });
  assert.deepEqual(githubStanding({ draft: true }, []), { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 });
});

test("github: an open pull request's state holds its commit, a conflict GitHub found, and its reviewers as counts without names", async () => {
  answer([
    ["GET /pulls/5/reviews", { body: [{ user: { id: 1, login: "robin" }, state: "APPROVED" }] }],
    ["GET /pulls/5", { body: { state: "open", draft: false, mergeable: false, head: { sha: HEAD }, requested_reviewers: [{ id: 2, login: "kim" }] } }],
  ]);
  const seen = await getPullRequestState(github, repo, 5);
  assert.deepEqual(seen, { state: "active", head: HEAD, conflicts: true, standing: { draft: false, reviewers: 2, approved: 1, changesAsked: 0, requiredOpen: 1 } });
  assert.doesNotMatch(JSON.stringify(seen), /robin|kim/);
  // Not tried yet is not a conflict; and a merged one has no standing.
  answer([["GET /pulls/5/reviews", { body: [] }], ["GET /pulls/5", { body: { state: "open", mergeable: null, head: { sha: HEAD } } }]]);
  assert.equal((await getPullRequestState(github, repo, 5)).conflicts, undefined);
  answer([["GET /pulls/5", { body: { state: "closed", merged: true, head: { sha: HEAD } } }]]);
  assert.deepEqual(await getPullRequestState(github, repo, 5), { state: "completed", head: HEAD });
  // The reviews cannot be read: the state still can.
  answer([["GET /pulls/5/reviews", { status: 500, body: {} }], ["GET /pulls/5", { body: { state: "open", draft: true, head: { sha: HEAD } } }]]);
  assert.deepEqual((await getPullRequestState(github, repo, 5)).standing, { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 });
});

test("github comments: people's words from the conversation, reviews and open threads; nothing from a bot, hidden, resolved or the factory's own", async () => {
  const person = (login: string) => ({ __typename: "User", login });
  const asked = answer([["POST /graphql", { body: { data: { repository: { pullRequest: {
    comments: { nodes: [
      { databaseId: 1, body: "Please also cover the empty list.", createdAt: "2026-01-05T10:00:00Z", author: person("robin") },
      { databaseId: 2, body: "Coverage went up.", author: { __typename: "Bot", login: "coverage" } },
      { databaseId: 3, body: "**Factory review, round 1: passed**", author: person("you") },
      { databaseId: 4, body: "old noise", isMinimized: true, author: person("kim") },
      { databaseId: 5, body: "   ", author: person("kim") },
    ] },
    reviews: { nodes: [
      { databaseId: 10, body: "Two things below.", submittedAt: "2026-01-05T11:00:00Z", state: "CHANGES_REQUESTED", author: person("kim") },
      { databaseId: 11, body: "still writing", state: "PENDING", author: person("kim") },
      { databaseId: 12, body: "", state: "APPROVED", author: person("robin") },
    ] },
    reviewThreads: { nodes: [
      { isResolved: false, path: "src/export.ts", line: 12, comments: { nodes: [{ databaseId: 20, body: "Rename `rows`.", author: person("kim") }, { databaseId: 21, body: "Agreed.", author: person("robin") }] } },
      { isResolved: true, path: "src/a.ts", line: 3, comments: { nodes: [{ databaseId: 22, body: "Done already.", author: person("kim") }] } },
      { isResolved: false, path: "README.md", line: null, comments: { nodes: [{ databaseId: 23, body: "On the whole file.", author: person("kim") }] } },
    ] },
  } } } } }]]);
  assert.deepEqual(await getPullRequestComments(github, repo, 7), [
    { id: "comment:1", author: "robin", text: "Please also cover the empty list.", at: "2026-01-05T10:00:00Z" },
    { id: "review:10", author: "kim", text: "Two things below.", at: "2026-01-05T11:00:00Z" },
    { id: "line:20", author: "kim", text: "Rename `rows`.", file: "src/export.ts", line: 12 },
    { id: "line:21", author: "robin", text: "Agreed.", file: "src/export.ts", line: 12 },
    { id: "line:23", author: "kim", text: "On the whole file.", file: "README.md" },
  ]);
  assert.equal(asked[0]!.url, "https://api.github.com/graphql");
  assert.deepEqual((asked[0]!.body as { variables: unknown }).variables, { owner: "contoso", name: "web", number: 7 });
  answer([["POST /graphql", { body: { errors: [{ message: "Could not resolve to a PullRequest" }], data: { repository: { pullRequest: null } } } }]]);
  await assert.rejects(getPullRequestComments(github, repo, 7), /did not return the comments on pull request 7: Could not resolve/);
});

test("github log: the part that says why a job failed ends at the last error it marked, without the times", () => {
  const log = ["2026-01-05T10:00:00.1234567Z ##[group]Run npm test", "2026-01-05T10:00:01.0000000Z not ok 3 exports the empty list", "2026-01-05T10:00:02.0000000Z ##[error]Process completed with exit code 1.", "2026-01-05T10:00:03.0000000Z Post job cleanup.", "2026-01-05T10:00:04.0000000Z Cleaning up orphan processes"].join("\n");
  assert.equal(failedPart(log, 2, 1000), "not ok 3 exports the empty list\n##[error]Process completed with exit code 1.");
  assert.equal(failedPart("one\ntwo\nthree", 2, 1000), "two\nthree");
  assert.equal(failedPart(log, 50, 20).length, 20);
});

/** A pull request at HEAD with one workflow whose run has a passed, a failed and a running job. */
function withActions(extra: Array<[string, Reply | ((asked: Asked) => Reply)]> = []) {
  return answer([
    ...extra,
    ["GET /actions/jobs/502/logs", { status: 302, headers: { location: "https://logs.example.invalid/signed/502?sig=abc" } }],
    ["GET https://logs.example.invalid/signed/502", { body: "2026-01-05T10:00:01.0Z FAIL src/export.test.ts\n2026-01-05T10:00:02.0Z ##[error]Process completed with exit code 1.\n2026-01-05T10:00:03.0Z Post job cleanup." }],
    ["GET /actions/runs/90/jobs", { body: { jobs: [
      { id: 501, name: "lint", status: "completed", conclusion: "success", html_url: "https://github.com/contoso/web/actions/runs/90/job/501" },
      { id: 502, name: "test", status: "completed", conclusion: "failure", html_url: "https://evil.example.com/x", steps: [{ name: "Checkout", conclusion: "success" }, { name: "Run npm test", conclusion: "failure" }, { name: "Upload", conclusion: "skipped" }] },
      { id: 503, name: "e2e", status: "in_progress", conclusion: null },
    ] } }],
    ["GET /actions/runs?head_sha", { body: { workflow_runs: [
      { id: 80, name: "CI", workflow_id: 7, created_at: "2026-01-05T09:00:00Z" },
      { id: 90, name: "CI", workflow_id: 7, created_at: "2026-01-05T10:00:00Z" },
    ] } }],
    ["GET /pulls/12", { body: { state: "open", head: { sha: HEAD } } }],
  ]);
}

test("github builds: the jobs of each workflow's last run, a failed one with its failed steps, what it annotated and the end of its log", async () => {
  const asked = withActions([["GET /check-runs/502/annotations", { body: [{ path: "src/export.ts", start_line: 14, annotation_level: "failure", message: "expected 0 rows" }, { path: ".github", annotation_level: "failure", message: "Process completed with exit code 1." }, { annotation_level: "warning", message: "Node 16 is deprecated" }] }]]);
  const builds = await getPullRequestBuilds(github, repo, 12, FOR_SESSION);
  assert.deepEqual(builds, [
    { id: 501, name: "CI / lint", commit: HEAD, url: "https://github.com/contoso/web/actions/runs/90/job/501", result: "succeeded", failures: [] },
    // A link that does not lead to GitHub itself is not passed on.
    { id: 502, name: "CI / test", commit: HEAD, result: "failed", failures: [{ task: "Run npm test", messages: ["src/export.ts:14: expected 0 rows", "Process completed with exit code 1."], log: "FAIL src/export.test.ts\n##[error]Process completed with exit code 1." }] },
    { id: 503, name: "CI / e2e", commit: HEAD, result: "other", running: true, failures: [] },
  ]);
  // Only the newest run of the workflow was read.
  assert.ok(!asked.some((one) => one.url.includes("/actions/runs/80/")));
  // The log's signed address is on another host: asked without the token, and no redirect from there is followed.
  const first = asked.find((one) => one.url.endsWith("/actions/jobs/502/logs"))!;
  assert.equal(first.redirect, "manual");
  assert.equal(first.headers.authorization, "Bearer not-a-real-token");
  const signed = asked.find((one) => one.url.startsWith("https://logs.example.invalid/"))!;
  assert.equal(signed.headers.authorization, undefined);
  assert.equal(signed.redirect, "error");
});

test("github builds: without what a running build says, and when the token may not read checks, the jobs still show", async () => {
  withActions([["GET /check-runs", { status: 403, body: { message: "Resource not accessible by personal access token" } }]]);
  const builds = await getPullRequestBuilds(github, repo, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 });
  assert.deepEqual(builds.map((b) => [b.name, b.result]), [["CI / lint", "succeeded"], ["CI / test", "failed"]]);
  assert.deepEqual(builds[1]!.failures, [{ task: "Run npm test", messages: [] }]);
});

test("github builds: checks of other apps are added with what they wrote; those of GitHub Actions and of apps to skip are not", async () => {
  withActions([["GET /check-runs?", { body: { check_runs: [
    { id: 502, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
    { id: 700, name: "Platform CI", status: "completed", conclusion: "failure", app: { slug: "azure-pipelines" } },
    { id: 701, name: "code scanning", status: "completed", conclusion: "failure", html_url: "https://github.com/contoso/web/runs/701", app: { slug: "scanner" }, output: { title: "2 new alerts", summary: " One is high. " } },
    { id: 702, name: "deploy preview", status: "completed", conclusion: "neutral", app: { slug: "previews" } },
  ] } }]]);
  const all = await getPullRequestBuilds(github, repo, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 });
  assert.deepEqual(all.slice(2), [
    { id: 700, name: "Platform CI", commit: HEAD, result: "failed", failures: [{ task: "Platform CI", messages: [] }] },
    { id: 701, name: "code scanning", commit: HEAD, url: "https://github.com/contoso/web/runs/701", result: "failed", failures: [{ task: "code scanning", messages: ["2 new alerts", "One is high."] }] },
    { id: 702, name: "deploy preview", commit: HEAD, result: "other", failures: [] },
  ]);
  const skipped = await getPullRequestBuilds(github, repo, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 }, ["azure-pipelines"]);
  assert.deepEqual(skipped.map((b) => b.id), [501, 502, 701, 702]);
});

const withPipelines = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
github:
  repos:
    - { id: web, owner: contoso, repository: web, ci: [github-actions, azure-pipelines], pipelines: Platform }
    - { id: api, owner: contoso, repository: api, ci: azure-pipelines, pipelines: { project: Platform } }
    - { id: docs, owner: contoso, repository: docs, ci: false }
`);

test("github host: builds are read where the repository says they run, and a pipeline's check is not shown a second time", async () => {
  const host = githubHost(withPipelines, "not-a-real-token", "not-a-real-pat");
  const pipelines: [string, Reply] = ["GET /_apis/build/builds?", { body: { value: [{ id: 3001, status: "completed", result: "succeeded", definition: { id: 4, name: "Platform CI" }, triggerInfo: { "pr.sourceSha": HEAD } }] } }];
  const both = withActions([pipelines, ["GET /check-runs?", { body: { check_runs: [{ id: 700, name: "Platform CI", status: "completed", conclusion: "success", app: { slug: "azure-pipelines" } }] } }]]);
  const [web, api2, docs] = withPipelines.github.repos;
  assert.deepEqual((await host.builds(web!, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 })).map((b) => b.id), [501, 502, 3001]);
  // The pipelines are asked in their Azure DevOps project, for this repository alone, with the PAT; GitHub with its own token.
  const asked = both.find((one) => one.url.includes("/_apis/build/builds?"))!;
  assert.match(asked.url, /^https:\/\/dev\.azure\.com\/contoso\/Platform\/_apis\/build\/builds\?/);
  assert.match(asked.url, /branchName=refs%2Fpull%2F12%2Fmerge/);
  assert.match(asked.url, /repositoryId=contoso%2Fweb&repositoryType=GitHub/);
  assert.match(asked.headers.authorization!, /^Basic /);
  assert.notEqual(asked.headers.authorization, both[0]!.headers.authorization);

  const only = answer([pipelines]);
  assert.deepEqual((await host.builds(api2!, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 })).map((b) => b.id), [3001]);
  assert.ok(only.every((one) => one.url.startsWith("https://dev.azure.com/")), "GitHub is not asked for builds it does not run");
  const none = answer([]);
  assert.deepEqual(await host.builds(docs!, 12, { steps: 3, logs: 0, logLines: 80, logChars: 6000 }), []);
  assert.equal(none.length, 0);
});

test("github host: a build that cannot be read does not hide the comments, and the other way round", async () => {
  const host = githubHost(withPipelines, "not-a-real-token", "not-a-real-pat");
  answer([["POST /graphql", { body: { data: { repository: { pullRequest: { comments: { nodes: [{ databaseId: 1, body: "Hello", author: { __typename: "User", login: "robin" } }] } } } } } }]]);
  const read = await host.feedback(withPipelines.github.repos[0]!, 12, { builds: true, comments: true });
  assert.deepEqual(read.feedback, { builds: [], comments: [{ id: "comment:1", author: "robin", text: "Hello" }] });
  assert.equal(read.problems.length, 1);
  assert.match(read.problems[0]!, /no pull request 12/);
});
