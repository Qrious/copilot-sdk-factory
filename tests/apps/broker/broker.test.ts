import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken } from "@cf/shared";
import { gitUpstreamPath, pushCommands, pushProblem } from "../../../apps/broker/src/gitProxy.ts";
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
const events: unknown[] = [];
let failPullRequest = false;
let failChange = false;
let delivered = ["src/export.ts"];
/** What the API says about the goal besides the fixed part, and what the broker's own fetch finds of its OpenSpec change. */
let goalExtra: Record<string, unknown> = {};
let changeSeen: { proposal: boolean; tasks: { done: number; total: number; open: string[] } } | undefined;
const changeAsked: Array<string | undefined> = [];
/** One line of git's push request, as git frames it. */
const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
const OLD = "0".repeat(40);
const NEW = "1".repeat(40);

before(async () => {
  // A stand-in for the factory API's internal port.
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer internal") return void res.writeHead(401).end();
      if (req.url?.endsWith("/result")) results.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (req.url?.endsWith("/events")) events.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { "content-type": "application/json" });
      // The goal's first session is the one that runs.
      res.end(JSON.stringify({ id: "g1", title: "Add CSV export", description: "Details", tier: "exploration", repoId: "orders-api", branch: "factory/g1-add-csv-export", session: 1, ...goalExtra }));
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
    change: async (_org, _repo, _pat, _branch, _verdicts, openspecChange) => {
      if (failChange) throw new Error("git fetch failed: could not reach the repository");
      changeAsked.push(openspecChange);
      return { head: "0123456789abcdef", files: delivered.map((path) => ({ path, status: "M", test: false })), lines: 3, guards: [], checks: [], ...(changeSeen ? { openspec: changeSeen } : {}) };
    },
    pullRequestState: async (_org, repo, _pat, id) => ({ state: repo.id === "orders-api" && id === 7 ? "completed" as const : "active" as const, head: "abc123" }),
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  api.close();
  broker.close();
});

const token = (repoId = "orders-api", ttl = 60) => signSessionToken({ goalId: "g1", repoId, session: 1, exp: Math.floor(Date.now() / 1000) + ttl }, "key");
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
  assert.deepEqual(await reply.json(), { state: "completed", head: "abc123" }, "with the commit the pull request is at");
  assert.equal((await fetch(`${base}/internal/pull-requests/nope/7`, { headers: { authorization: "Bearer internal" } })).status, 404);
});

test("only the API, with the internal key, can list tickets", async () => {
  assert.equal((await fetch(`${base}/internal/tickets`)).status, 401);
  assert.equal((await fetch(`${base}/internal/tickets`, { headers: auth() })).status, 401);
  const reply = await fetch(`${base}/internal/tickets`, { headers: { authorization: "Bearer internal" } });
  assert.equal(reply.status, 200);
  assert.equal(((await reply.json()) as { tickets: unknown[] }).tickets.length, 1);
});

test("a token is for one session: an earlier session's token gets no assignment, no push and no result", async () => {
  // Signed for the goal's session 0, still inside its lifetime; session 1 is the one that runs.
  const old = { authorization: `Bearer ${signSessionToken({ goalId: "g1", repoId: "orders-api", session: 0, exp: Math.floor(Date.now() / 1000) + 60 }, "key")}`, "content-type": "application/json" };
  const before = results.length;
  assert.equal((await fetch(`${base}/session`, { headers: old })).status, 403);
  assert.equal((await fetch(`${base}/session/copilot-token`, { headers: old })).status, 403);
  assert.equal((await fetch(`${base}/git/orders-api/info/refs?service=git-receive-pack`, { headers: old })).status, 403);
  const reply = await fetch(`${base}/session/result`, { method: "POST", headers: old, body: JSON.stringify({ outcome: "pushed", summary: "late" }) });
  assert.equal(reply.status, 403);
  assert.match(((await reply.json()) as { error: string }).error, /session has ended/);
  assert.equal(results.length, before, "nothing reached the API, and no pull request was opened");
});

test("what a session sends is passed on with its session number, and without its tokens", async () => {
  const own = token();
  await fetch(`${base}/session/events`, { method: "POST", headers: auth(), body: JSON.stringify({ events: [{ type: "assistant.message", text: `my token is ${own}`, data: { nested: [`Bearer ${own}`, "not-a-real-token"] } }] }) });
  assert.deepEqual(events.at(-1), { events: [{ type: "assistant.message", text: "my token is [secret]", data: { nested: ["Bearer [secret]", "[secret]"] } }], session: 1 });
  await fetch(`${base}/session/result`, { method: "POST", headers: auth(), body: JSON.stringify({ outcome: "no_changes", summary: `nothing to do (${own})` }) });
  assert.deepEqual(results.at(-1), { outcome: "no_changes", summary: "nothing to do ([secret])", session: 1 });
});

test("a push is read before it is forwarded: its own branch and nothing else", async () => {
  const mine = `${pkt(`shallow ${NEW}\n`)}${pkt(`${OLD} ${NEW} refs/heads/factory/g1-add-csv-export\0report-status side-band-64k\n`)}0000PACK...`;
  const parsed = pushCommands(Buffer.from(mine));
  assert.deepEqual([parsed.done, parsed.commands], [true, [{ old: OLD, new: NEW, ref: "refs/heads/factory/g1-add-csv-export" }]]);
  assert.equal(pushProblem(parsed.commands, "factory/g1-add-csv-export"), undefined);
  assert.equal(pushCommands(Buffer.from(mine.slice(0, 80))).done, false, "not all of the list has arrived yet");
  assert.match(pushCommands(Buffer.from("00zz")).problem ?? "", /not in a form the broker can read/);
  assert.match(pushProblem([{ old: OLD, new: NEW, ref: "refs/heads/main" }], "factory/g1-add-csv-export") ?? "", /only to its own branch \(factory\/g1-add-csv-export\); this push updates refs\/heads\/main/);
  assert.match(pushProblem([{ old: NEW, new: OLD, ref: "refs/heads/factory/g1-add-csv-export" }], "factory/g1-add-csv-export") ?? "", /does not delete its branch/);

  // Through the broker: refused before anything goes to Azure DevOps.
  const push = (body: string, headers: Record<string, string> = {}) => fetch(`${base}/git/orders-api/git-receive-pack`, { method: "POST", headers: { ...auth(), "content-type": "application/x-git-receive-pack-request", ...headers }, body });
  const other = await push(`${pkt(`${OLD} ${NEW} refs/heads/main\0report-status\n`)}0000PACK`);
  assert.equal(other.status, 403);
  assert.match(((await other.json()) as { error: string }).error, /this push updates refs\/heads\/main/);
  const two = await push(`${pkt(`${OLD} ${NEW} refs/heads/factory/g1-add-csv-export\0report-status\n`)}${pkt(`${OLD} ${NEW} refs/tags/v1\n`)}0000PACK`);
  assert.match(((await two.json()) as { error: string }).error, /this push updates refs\/tags\/v1/);
  assert.equal((await push("not a push")).status, 403);
  assert.equal((await push(mine, { "content-encoding": "gzip" })).status, 403);
});

test("a branch that changes what only a person changes gets no pull request", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: auth(), body: JSON.stringify(body) });
  delivered = ["src/export.ts", "src/orders/AGENTS.md"];
  await post({ outcome: "pushed", summary: "Added the export." });
  const refused = results.at(-1) as { outcome: string; summary: string; prUrl?: string };
  assert.deepEqual([refused.outcome, refused.prUrl], ["failed", undefined]);
  assert.match(refused.summary, /changes src\/orders\/AGENTS.md, and the agent's own instructions are changed by a person.*No pull request was opened/);
  delivered = ["src/export.ts"];
  // Not being able to look is said on the board; it is not a finding against the change.
  failChange = true;
  failPullRequest = false;
  const noted = events.length;
  await post({ outcome: "pushed", summary: "Added the export." });
  failChange = false;
  assert.equal((results.at(-1) as { outcome: string }).outcome, "pushed");
  assert.match(JSON.stringify(events.slice(noted)), /factory.unchecked.*could not look at the pushed branch itself: git fetch failed/);
});

test("write-back: only the API writes on a work item, and only when factory.yaml asks for it", async () => {
  const url = `${base}/internal/work-items/104`;
  const send = (target: string, key: string, body: unknown) => fetch(target, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await send(url, auth().authorization.slice(7), { state: "Done" })).status, 401, "a session's token is not the internal key");
  const off = await send(url, "internal", { state: "Done" });
  assert.equal(off.status, 403);
  assert.match(((await off.json()) as { error: string }).error, /Write-back is off/);

  const written: unknown[] = [];
  let fail = false;
  const on = brokerServer({
    config: parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets, writeBack: { merged: Done } }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n"),
    signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: "http://127.0.0.1:9",
    workItem: async (org, _pat, id, change) => {
      if (fail) throw new Error("Azure DevOps did not update work item 104 (400): TF401320");
      written.push([org, id, change]);
    },
  });
  await new Promise<void>((resolve) => on.listen(0, "127.0.0.1", resolve));
  try {
    const onUrl = `http://127.0.0.1:${(on.address() as AddressInfo).port}/internal/work-items/104`;
    assert.equal((await send(onUrl, "internal", { state: "Done", comment: "Merged.", other: "ignored" })).status, 200);
    assert.deepEqual(written, [["https://dev.azure.com/contoso", 104, { state: "Done", comment: "Merged." }]]);
    assert.equal((await fetch(onUrl, { headers: { authorization: "Bearer internal" } })).status, 405);
    fail = true;
    const failed = await send(onUrl, "internal", { state: "Nope" });
    assert.equal(failed.status, 502);
    assert.match(((await failed.json()) as { error: string }).error, /TF401320/);
  } finally {
    on.close();
  }
});

test("openspec: a goal that is built from a change gets a pull request only with the change on its branch, and the tasks are the broker's own reading", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
  goalExtra = { openspec: { changeId: "g1-add-csv-export", tasksPerSession: 1 } };
  try {
    const assignment = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as { openspec?: unknown; dotnetFormat?: unknown };
    assert.deepEqual(assignment.openspec, { changeId: "g1-add-csv-export", tasksPerSession: 1 });
    assert.equal(assignment.dotnetFormat, undefined, "not configured for this repository");

    changeSeen = { proposal: false, tasks: { done: 0, total: 0, open: [] } };
    await post({ outcome: "pushed", summary: "Built it without the change." });
    const refused = results.at(-1) as { outcome: string; summary: string; prUrl?: string };
    assert.equal(changeAsked.at(-1), "g1-add-csv-export", "the broker looks the change up itself");
    assert.equal(refused.outcome, "failed");
    assert.match(refused.summary, /does not hold the goal's OpenSpec change \(openspec\/changes\/g1-add-csv-export\/proposal.md and tasks.md\)[\s\S]*No pull request was opened/);
    assert.equal(refused.prUrl, undefined);

    changeSeen = { proposal: true, tasks: { done: 1, total: 2, open: ["1.2 Add the endpoint"] } };
    // What the pod says about the tasks is not what is reported.
    await post({ outcome: "pushed", summary: "Did one.", openspec: { done: 2, total: 2, open: [] } });
    const reported = results.at(-1) as { outcome: string; prId?: number; openspec?: unknown };
    assert.equal(reported.outcome, "pushed");
    assert.equal(reported.prId, 7);
    assert.deepEqual(reported.openspec, { done: 1, total: 2, open: ["1.2 Add the endpoint"] });
  } finally {
    goalExtra = {};
    changeSeen = undefined;
  }
  await post({ outcome: "pushed", summary: "A goal without a change." });
  assert.equal(changeAsked.at(-1), undefined);
  assert.equal((results.at(-1) as { openspec?: unknown }).openspec, undefined);
});
