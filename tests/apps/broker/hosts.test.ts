import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken } from "@cf/shared";
import { brokerServer } from "../../../apps/broker/src/server.ts";

// A factory with a repository on each host: the broker's routes ask the repository's own.
const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos:
    - { id: orders-api, project: Source A, repository: orders-api }
github:
  repos:
    - { id: web, owner: contoso, repository: web, baseBranch: next }
`);

let api: Server;
let broker: Server;
let base = "";
let goal: Record<string, unknown> = {};
const results: Array<Record<string, unknown>> = [];
/** What reached each host, by name. */
const asked: Array<[string, ...unknown[]]> = [];
let openOnGitHub: { id: number; url: string; targetBranch: string } | undefined;

const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server: Server) => (server.address() as AddressInfo).port;

before(async () => {
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url?.endsWith("/result")) results.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "g1", title: "Show the date", description: "Details", repoId: "web", branch: "factory/g1-show-the-date", session: 1, ...goal }));
    });
  });
  await listen(api);
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", githubToken: "not-a-real-github-token", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${port(api)}`,
    // Azure DevOps, as the other broker tests replace it.
    openPullRequest: async (_org, repo) => (asked.push(["ado.open", repo.id]), { id: 7, url: "https://dev.azure.com/contoso/x/pullrequest/7" }),
    findPullRequest: async () => undefined,
    pullRequestState: async (_org, repo, _pat, id) => (asked.push(["ado.state", repo.id, id]), { state: "active" as const, head: "abc123" }),
    change: async (_org, repo) => (asked.push(["ado.change", repo.id]), { head: "0123456789abcdef", files: [], lines: 1, guards: [], checks: [] }),
    tickets: async () => [],
    // And GitHub.
    github: {
      openPullRequest: async (repo, input) => (asked.push(["github.open", repo.id, input.sourceBranch, input.targetBranch, input.workItemIds]), { id: 12, url: "https://github.com/contoso/web/pull/12" }),
      findPullRequest: async (repo, branch) => (asked.push(["github.find", repo.id, branch]), openOnGitHub),
      pullRequestState: async (repo, id) => (asked.push(["github.state", repo.id, id]), { state: "active" as const, head: "def456", standing: { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 } }),
      pullRequestDetails: async (repo, id) => ({ id, state: "active" as const, title: "T", description: "", source: "feature/x", target: "main", url: `https://github.com/contoso/${repo.repository}/pull/${id}`, fork: false, draft: false }),
      comment: async (repo, id, text) => void asked.push(["github.comment", repo.id, id, text]),
      builds: async (repo, id, detail) => (asked.push(["github.builds", repo.id, id, detail.running === true]), [{ id: 501, name: "CI / test", result: "failed" as const, failures: [{ task: "Run npm test", messages: [] }] }]),
      branchTip: async (repo, branch) => (asked.push(["github.tip", repo.id, branch]), branch === "main" ? "a".repeat(40) : undefined),
      createBranch: async (repo, branch, from) => (asked.push(["github.branch", repo.id, branch, from]), { commit: "c".repeat(40) }),
      change: async (repo, branch) => (asked.push(["github.change", repo.id, repo.defaultBranch, branch]), { head: "0123456789abcdef", files: [{ path: "src/date.ts", status: "M", test: false }], lines: 3, guards: [], checks: [] }),
    },
  });
  await listen(broker);
  base = `http://127.0.0.1:${port(broker)}`;
});

after(() => {
  api.close();
  broker.close();
});

const token = (repoId = "web") => signSessionToken({ goalId: "g1", repoId, session: 1, exp: Math.floor(Date.now() / 1000) + 60 }, "key");
const auth = (t = token()) => ({ authorization: `Bearer ${t}` });
const internal = { authorization: "Bearer internal", "content-type": "application/json" };
const hostsAsked = () => asked.map(([what]) => what);

test("hosts: a result on a GitHub repository opens its draft pull request on GitHub, after the broker's own look at the branch there", async () => {
  asked.length = 0;
  results.length = 0;
  goal = { workItemId: 48213 };
  const reply = await fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ outcome: "pushed", summary: "Shows the date." }) });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { ok: true, prUrl: "https://github.com/contoso/web/pull/12" });
  // Compared with the default branch, where only the session's own commits go, and opened into it; Azure DevOps is not asked.
  assert.deepEqual(asked, [["github.change", "web", "main", "factory/g1-show-the-date"], ["github.open", "web", "factory/g1-show-the-date", "main", [48213]]]);
  assert.equal(results[0]!.prId, 12);
  assert.equal(results[0]!.prUrl, "https://github.com/contoso/web/pull/12");
  goal = {};
});

test("hosts: a task that continues on a branch uses the pull request that branch has on GitHub", async () => {
  asked.length = 0;
  results.length = 0;
  goal = { branch: "feature/date", sameBranch: true };
  openOnGitHub = { id: 9, url: "https://github.com/contoso/web/pull/9", targetBranch: "main" };
  const reply = await fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ outcome: "pushed", summary: "More." }) });
  assert.deepEqual(await reply.json(), { ok: true, prUrl: "https://github.com/contoso/web/pull/9" });
  assert.ok(!hostsAsked().includes("github.open"), "no second pull request");
  assert.ok(hostsAsked().includes("github.find"));
  goal = {};
  openOnGitHub = undefined;
});

test("hosts: what became of a pull request is asked of the repository's own host", async () => {
  asked.length = 0;
  assert.deepEqual(await (await fetch(`${base}/internal/pull-requests/web/12`, { headers: internal })).json(), { state: "active", head: "def456", standing: { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 } });
  assert.deepEqual(await (await fetch(`${base}/internal/pull-requests/orders-api/7`, { headers: internal })).json(), { state: "active", head: "abc123" });
  assert.deepEqual(asked, [["github.state", "web", 12], ["ado.state", "orders-api", 7]]);
  const details = (await (await fetch(`${base}/internal/pull-requests/web/12?details=1`, { headers: internal })).json()) as { url: string };
  assert.equal(details.url, "https://github.com/contoso/web/pull/12");
  // A session's token is not the internal key, on either host.
  assert.equal((await fetch(`${base}/internal/pull-requests/web/12`, { headers: auth() })).status, 401);
});

test("hosts: a session reads the builds of its own pull request where its repository's builds run, and names no pull request", async () => {
  asked.length = 0;
  goal = { prId: 12 };
  const reply = await fetch(`${base}/session/builds?pullRequest=99`, { headers: auth() });
  assert.equal(reply.status, 200);
  const text = await reply.text();
  assert.deepEqual(JSON.parse(text), { pullRequest: 12, builds: [{ id: 501, name: "CI / test", result: "failed", failures: [{ task: "Run npm test", messages: [] }] }] });
  assert.deepEqual(asked, [["github.builds", "web", 12, true]]);
  assert.ok(!text.includes("not-a-real-github-token"));
  // Before the pull request is known: the open one of the goal's branch, asked of GitHub.
  goal = {};
  asked.length = 0;
  const none = await fetch(`${base}/session/builds`, { headers: auth() });
  assert.equal(none.status, 409);
  assert.deepEqual(asked, [["github.find", "web", "factory/g1-show-the-date"]]);
});

test("hosts: a branch is made on GitHub for the API alone, and never the repository's own branches", async () => {
  asked.length = 0;
  const send = (body: unknown, headers: Record<string, string> = internal) => fetch(`${base}/internal/branches`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal((await send({ repoId: "web", branch: "release/2", from: "main" }, auth())).status, 401);
  assert.deepEqual(await (await send({ repoId: "web", branch: "release/2", from: "main" })).json(), { commit: "c".repeat(40) });
  assert.deepEqual(await (await send({ repoId: "web", branch: "main" })).json(), { commit: "a".repeat(40) });
  assert.equal((await send({ repoId: "web", branch: "main", from: "c".repeat(40) })).status, 400);
  assert.equal((await send({ repoId: "web", branch: "next", from: "main" })).status, 400);
  assert.deepEqual(asked, [["github.branch", "web", "release/2", "main"], ["github.tip", "web", "main"]]);
});

test("hosts: a session on a GitHub repository pushes only to its goal's branch, and fetches only its own repository", async () => {
  const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
  const push = await fetch(`${base}/git/web/git-receive-pack`, { method: "POST", headers: { ...auth(), "content-type": "application/x-git-receive-pack-request" }, body: `${pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`)}0000PACK` });
  assert.equal(push.status, 403);
  assert.match(((await push.json()) as { error: string }).error, /only to its own branch \(factory\/g1-show-the-date\); this push updates refs\/heads\/main/);
  assert.equal((await fetch(`${base}/git/orders-api/info/refs?service=git-upload-pack`, { headers: auth() })).status, 403);
  assert.equal((await fetch(`${base}/git/web/pulls`, { headers: auth() })).status, 403);
});

test("hosts: a factory on GitHub alone lists no tickets, has no work items, and asks nothing of Azure DevOps", async () => {
  let adoAsked = 0;
  const alone = brokerServer({
    config: parseConfig("github:\n  repos: [{ id: web, owner: contoso, repository: web }]\n"),
    signingKey: "key", internalKey: "internal", adoPat: "", githubToken: "not-a-real-github-token", copilotToken: "not-a-real-token", apiUrl: `http://127.0.0.1:${port(api)}`,
    tickets: async () => (adoAsked++, []),
    ticket: async () => { adoAsked++; throw new Error("asked"); },
    newWorkItem: async () => { adoAsked++; throw new Error("asked"); },
    workItem: async () => { adoAsked++; throw new Error("asked"); },
  });
  await listen(alone);
  const at = `http://127.0.0.1:${port(alone)}`;
  try {
    assert.deepEqual(await (await fetch(`${at}/internal/tickets`, { headers: internal })).json(), { tickets: [] });
    const one = await fetch(`${at}/internal/tickets/48213`, { headers: internal });
    assert.equal(one.status, 404);
    assert.match(((await one.json()) as { error: string }).error, /no azureDevOps section in factory\.yaml, so it has no work items/);
    const create = await fetch(`${at}/internal/work-items`, { method: "POST", headers: internal, body: JSON.stringify({ item: { title: "T" } }) });
    assert.equal(create.status, 403);
    const write = await fetch(`${at}/internal/work-items/48213`, { method: "POST", headers: internal, body: JSON.stringify({ state: "started" }) });
    assert.equal(write.status, 403);
    assert.equal(adoAsked, 0);
  } finally {
    alone.close();
  }
});
