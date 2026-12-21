import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken } from "@cf/shared";
import { gitUpstreamPath } from "../../../apps/broker/src/gitProxy.ts";
import { brokerServer, sessionModel } from "../../../apps/broker/src/server.ts";

test("only git's own three requests are forwarded", () => {
  const q = (s: string) => new URLSearchParams(s);
  assert.equal(gitUpstreamPath("GET", "info/refs", q("service=git-upload-pack")), "/info/refs?service=git-upload-pack");
  assert.equal(gitUpstreamPath("GET", "info/refs", q("service=git-receive-pack")), "/info/refs?service=git-receive-pack");
  assert.equal(gitUpstreamPath("POST", "git-receive-pack", q("")), "/git-receive-pack");
  assert.equal(gitUpstreamPath("GET", "info/refs", q("service=git-upload-archive")), undefined);
  assert.equal(gitUpstreamPath("GET", "info/refs", q("service=git-upload-pack&x=1")), undefined);
  assert.equal(gitUpstreamPath("GET", "pullrequests", q("")), undefined);
  assert.equal(gitUpstreamPath("POST", "../other/git-upload-pack", q("")), undefined);
  assert.equal(gitUpstreamPath("DELETE", "git-receive-pack", q("")), undefined);
});

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos:
    - { id: orders-api, project: Source A, repository: orders-api }
    - { id: portal-web, project: Source B, repository: portal-web }
`);

let api: Server;
let broker: Server;
let base = "";
const results: unknown[] = [];
let failPullRequest = false;

before(async () => {
  // A stand-in for the factory API's internal port.
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer internal") return void res.writeHead(401).end();
      if (req.url?.endsWith("/result")) results.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "g1", title: "Add CSV export", description: "Details", tier: "exploration", repoId: "orders-api", branch: "factory/g1-add-csv-export" }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    openPullRequest: async (_org, repo, _pat, input) => {
      if (failPullRequest) throw new Error("TF401398: the source branch does not exist");
      return { id: 7, url: `https://dev.azure.com/contoso/${repo.project}/_git/${repo.repository}/pullrequest/7?from=${input.sourceBranch}` };
    },
    tickets: async () => [{ id: 1, title: "T", type: "Bug", state: "New", project: "P", areaPath: "P", iterationPath: "P", tags: [], changedAt: "", url: "https://x", matched: true, done: false }],
    pullRequestState: async (_org, repo, _pat, id) => (repo.id === "orders-api" && id === 7 ? "completed" : "active"),
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  api.close();
  broker.close();
});

const token = (repoId = "orders-api", ttl = 60) => signSessionToken({ goalId: "g1", repoId, exp: Math.floor(Date.now() / 1000) + ttl }, "key");
const auth = (t = token()) => ({ authorization: `Bearer ${t}` });

test("a session needs a valid, unexpired token", async () => {
  assert.equal((await fetch(`${base}/session`)).status, 401);
  assert.equal((await fetch(`${base}/session`, { headers: auth(token("orders-api", -5)) })).status, 401);
  assert.equal((await fetch(`${base}/session`, { headers: { authorization: "Bearer nope.nope" } })).status, 401);
});

test("the assignment names the session's own repository", async () => {
  const response = await fetch(`${base}/session`, { headers: auth() });
  assert.equal(response.status, 200);
  const assignment = (await response.json()) as { gitPath: string; branch: string; defaultBranch: string };
  assert.equal(assignment.gitPath, "/git/orders-api");
  assert.equal(assignment.branch, "factory/g1-add-csv-export");
  assert.equal(assignment.defaultBranch, "main");
});

test("a session runs with its goal's model while factory.yaml offers it, otherwise with the default", () => {
  const offering = parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: r, project: P, repository: r }]\nsessions: { model: gpt-5, models: [claude-sonnet-4.5] }\n");
  assert.equal(sessionModel(offering, undefined), "gpt-5");
  assert.equal(sessionModel(offering, "claude-sonnet-4.5"), "claude-sonnet-4.5");
  assert.equal(sessionModel(offering, "auto"), "auto");
  assert.equal(sessionModel(offering, "no-longer-listed"), "gpt-5");
});

test("git is refused for another repository and for anything but fetch and push", async () => {
  assert.equal((await fetch(`${base}/git/portal-web/info/refs?service=git-upload-pack`, { headers: auth() })).status, 403);
  assert.equal((await fetch(`${base}/git/orders-api/pullrequests`, { headers: auth() })).status, 403);
  assert.equal((await fetch(`${base}/git/orders-api/info/refs?service=git-upload-archive`, { headers: auth() })).status, 403);
});

test("a pushed result opens a draft pull request; a failed one is reported as failed", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
  const ok = (await (await post({ outcome: "pushed", summary: "Added the export." })).json()) as { prUrl: string };
  assert.match(ok.prUrl, /pullrequest\/7\?from=factory\/g1-add-csv-export$/);
  assert.equal((results.at(-1) as { outcome: string }).outcome, "pushed");
  assert.equal((results.at(-1) as { prId: number }).prId, 7);

  failPullRequest = true;
  await post({ outcome: "pushed", summary: "Added the export." });
  const failed = results.at(-1) as { outcome: string; summary: string; prUrl?: string };
  assert.equal(failed.outcome, "failed");
  assert.match(failed.summary, /was pushed, but no pull request was opened: TF401398/);
  assert.equal(failed.prUrl, undefined);
});

test("only the API, with the internal key, can ask what became of a pull request", async () => {
  const url = `${base}/internal/pull-requests/orders-api/7`;
  assert.equal((await fetch(url)).status, 401);
  // A session's own token is not the internal key.
  assert.equal((await fetch(url, { headers: auth() })).status, 401);
  const reply = await fetch(url, { headers: { authorization: "Bearer internal" } });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { state: "completed" });
  assert.equal((await fetch(`${base}/internal/pull-requests/nope/7`, { headers: { authorization: "Bearer internal" } })).status, 404);
});

test("only the API, with the internal key, can list tickets", async () => {
  assert.equal((await fetch(`${base}/internal/tickets`)).status, 401);
  assert.equal((await fetch(`${base}/internal/tickets`, { headers: auth() })).status, 401);
  const reply = await fetch(`${base}/internal/tickets`, { headers: { authorization: "Bearer internal" } });
  assert.equal(reply.status, 200);
  assert.equal(((await reply.json()) as { tickets: unknown[] }).tickets.length, 1);
});
