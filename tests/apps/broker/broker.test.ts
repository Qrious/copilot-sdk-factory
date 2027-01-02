import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken } from "@cf/shared";
import { gitUpstreamPath, pushCommands, pushProblem } from "../../../apps/broker/src/gitProxy.ts";
import { brokerServer, modelFor, sessionModel } from "../../../apps/broker/src/server.ts";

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
/** What the pull request and the change were aimed at, and the pull request a branch already has. */
const targets: string[] = [];
const comparedWith: string[] = [];
const descriptions: string[] = [];
let openAlready: { id: number; url: string; targetBranch: string } | undefined;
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
      res.end(JSON.stringify({ id: "g1", title: "Add CSV export", description: "Details", repoId: "orders-api", branch: "factory/g1-add-csv-export", session: 1, ...goalExtra }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    openPullRequest: async (_org, repo, _pat, input) => {
      if (failPullRequest) throw new Error("TF401398: the source branch does not exist");
      targets.push(input.targetBranch);
      descriptions.push(input.description);
      return { id: 7, url: `https://dev.azure.com/contoso/${repo.project}/_git/${repo.repository}/pullrequest/7?from=${input.sourceBranch}` };
    },
    tickets: async () => [{ id: 1, title: "T", type: "Bug", state: "New", project: "P", areaPath: "P", iterationPath: "P", tags: [], changedAt: "", url: "https://x", matched: true, done: false }],
    findPullRequest: async () => openAlready,
    change: async (_org, repo, _pat, _branch, _verdicts, openspecChange) => {
      if (failChange) throw new Error("git fetch failed: could not reach the repository");
      comparedWith.push(repo.defaultBranch);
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

test("what an author could not fully meet is passed on with its result", async () => {
  const unmet = [{ criterion: 1, reason: "the archive cannot be read" }];
  await fetch(`${base}/session/result`, { method: "POST", headers: auth(), body: JSON.stringify({ outcome: "no_changes", summary: "As far as it goes.", unmet }) });
  assert.deepEqual(results.at(-1), { outcome: "no_changes", summary: "As far as it goes.", unmet, session: 1 });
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

test("write-back: a person's question goes on the work item between the factory's own lines, for the API alone and only when factory.yaml allows it", async () => {
  const written: Array<{ id: number; comment?: string; state?: string }> = [];
  const on = brokerServer({
    config: parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets, writeBack: { comment: false, questions: true } }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n"),
    signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: "http://127.0.0.1:9",
    workItem: async (_org, _pat, id, change) => { written.push({ id, ...change }); },
  });
  await new Promise<void>((resolve) => on.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(on.address() as AddressInfo).port}/internal/work-items/104`;
    const send = (key: string, body: unknown) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await send(auth().authorization.slice(7), { question: "Which time zone?" })).status, 401, "a session's token is not the internal key");
    assert.equal((await send("internal", { question: "Which time zone?", comment: "something else" })).status, 200);
    assert.equal(written.length, 1);
    assert.equal(written[0]!.id, 104);
    assert.match(written[0]!.comment!, /^The factory checked this item before building it\. This is still open:\n\nWhich time zone\?\n\nAnswer in a comment here/);
    assert.doesNotMatch(written[0]!.comment!, /something else/);
  } finally {
    on.close();
  }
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
    // A person's question from the board is a setting of its own, and off unless it is asked for.
    const refused = await send(onUrl, "internal", { question: "Which time zone?" });
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as { error: string }).error, /writeBack\.questions/);
    assert.equal(written.length, 1);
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

test("start branch: a task on its own branch goes back into the branch it started from, and is compared with it", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
  goalExtra = { startBranch: "feature/orders" };
  try {
    const assignment = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as { defaultBranch: string; baseBranch?: string; rulesBranch?: string; existingBranch?: boolean };
    assert.deepEqual([assignment.defaultBranch, assignment.rulesBranch, assignment.existingBranch], ["feature/orders", "main", undefined]);
    await post({ outcome: "pushed", summary: "Built on the feature." });
    assert.equal(targets.at(-1), "feature/orders");
    assert.equal(comparedWith.at(-1), "feature/orders");
  } finally {
    goalExtra = {};
  }
  const plain = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as { defaultBranch: string; rulesBranch?: string };
  assert.deepEqual([plain.defaultBranch, plain.rulesBranch], ["main", undefined]);
});

test("start branch: a task that continues on a branch uses the pull request that branch has, and opens one into the default branch when it has none", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
  goalExtra = { branch: "feature/orders", startBranch: "feature/orders", sameBranch: true };
  try {
    const assignment = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as { defaultBranch: string; branch: string; rulesBranch?: string; existingBranch?: boolean };
    assert.deepEqual([assignment.branch, assignment.defaultBranch, assignment.rulesBranch, assignment.existingBranch], ["feature/orders", "main", undefined, true]);

    const opened = targets.length;
    openAlready = { id: 31, url: "https://dev.azure.com/contoso/Source%20A/_git/orders-api/pullrequest/31", targetBranch: "release/2" };
    await post({ outcome: "pushed", summary: "Went on with it." });
    assert.equal((results.at(-1) as { prId: number }).prId, 31);
    assert.equal(targets.length, opened, "no second pull request");

    openAlready = undefined;
    await post({ outcome: "pushed", summary: "Went on with it." });
    assert.equal((results.at(-1) as { prId: number }).prId, 7);
    assert.equal(targets.at(-1), "main");
    assert.equal(comparedWith.at(-1), "main");
  } finally {
    goalExtra = {};
    openAlready = undefined;
  }
});

test("start branch: a goal whose branch is the default branch is never pushed for, whatever the API says", async () => {
  goalExtra = { branch: "main", startBranch: "main", sameBranch: true };
  try {
    const refused = await fetch(`${base}/git/orders-api/git-receive-pack`, { method: "POST", headers: { ...auth(), "content-type": "application/x-git-receive-pack-request" }, body: pkt(`${OLD} ${NEW} refs/heads/main\0report-status`) + "0000" });
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as { error: string }).error, /never pushes to main/);
  } finally {
    goalExtra = {};
  }
});

test("start branch: the pull request goes into the branch a person named, whatever the task started from", async () => {
  const post = (body: unknown) => fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
  goalExtra = { startBranch: "feature/orders", targetBranch: "release/2" };
  try {
    await post({ outcome: "pushed", summary: "Built on the feature, for the release." });
    assert.equal(targets.at(-1), "release/2");
    assert.equal(comparedWith.at(-1), "feature/orders", "what the task changed is still what it added to where it started");
  } finally {
    goalExtra = {};
  }
});

test("branches: the broker makes or looks up a branch for the API alone, and never one the repository's tasks start from", async () => {
  const made: unknown[] = [];
  const server = brokerServer({
    config: parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: orders-api, project: Source A, repository: orders-api, baseBranch: linux }]\n"),
    signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: "http://127.0.0.1:9",
    newBranch: async (_org, repo, _pat, branch, from) => {
      made.push([repo.id, branch, from]);
      if (from === "gone") throw new Error("orders-api has no branch gone");
      return { commit: "c".repeat(40) };
    },
    tipOf: async (_org, _repo, _pat, branch) => (branch === "main" ? "a".repeat(40) : undefined),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/branches`;
  const send = (body: unknown, key = "internal") => fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await send({ repoId: "orders-api", branch: "release/2", from: "main" }, token())).status, 401, "a session token is not the internal key");
    assert.deepEqual(await (await send({ repoId: "orders-api", branch: "release/2", from: "main" })).json(), { commit: "c".repeat(40) });
    assert.deepEqual(made, [["orders-api", "release/2", "main"]]);
    assert.deepEqual(await (await send({ repoId: "orders-api", branch: "main" })).json(), { commit: "a".repeat(40) }, "without from: where the branch is");
    assert.deepEqual(await (await send({ repoId: "orders-api", branch: "release/9" })).json(), { commit: null });
    for (const [body, status] of [
      [{ repoId: "elsewhere", branch: "release/2", from: "main" }, 404],
      [{ repoId: "orders-api", branch: "two words", from: "main" }, 400],
      [{ repoId: "orders-api", branch: "release/2", from: "abc def" }, 400],
      [{ repoId: "orders-api", branch: "main", from: "c".repeat(40) }, 400],
      [{ repoId: "orders-api", branch: "linux", from: "main" }, 400],
      [{ repoId: "orders-api", branch: "release/3", from: "gone" }, 502],
    ] as const) assert.equal((await send(body)).status, status, JSON.stringify(body));
    assert.equal(made.length, 2, "only the two that were let through reached Azure DevOps");
  } finally {
    server.close();
  }
});

test("draft: the broker creates a work item for the API alone, only when factory.yaml says where, and checks the item itself", async () => {
  const made: unknown[] = [];
  const item = { title: "Export the orders list", description: "Sales managers want the orders they see as a file.", acceptanceCriteria: ["A download holds the rows shown"], outOfScope: [] };
  const serve = async (yaml: string) => {
    const server = brokerServer({
      config: parseConfig(yaml), signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: "http://127.0.0.1:9",
      newWorkItem: async (_org, _pat, where, given) => {
        made.push([where, given]);
        return { id: 77, url: "https://dev.azure.com/contoso/Tickets/_workitems/edit/77", assigned: true };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/work-items` };
  };
  const send = (url: string, body: unknown, key = "internal") => fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const base = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n";
  const on = await serve(`${base}  tickets: { project: Tickets, create: true }\n`);
  const off = await serve(`${base}  tickets: { project: Tickets }\n`);
  try {
    assert.equal((await send(on.url, { item }, token())).status, 401, "a session token is not the internal key");
    assert.equal((await send(off.url, { item })).status, 403);
    assert.equal((await send(on.url, { item: { ...item, acceptanceCriteria: [] } })).status, 400);
    const ok = await send(on.url, { item: { ...item, project: "Elsewhere", type: "Epic" }, project: "Elsewhere" });
    assert.deepEqual(await ok.json(), { id: 77, url: "https://dev.azure.com/contoso/Tickets/_workitems/edit/77", assigned: true });
    assert.deepEqual(made, [[{ project: "Tickets", type: "Product Backlog Item", assign: true }, item]], "where and what type come from factory.yaml, never from the request");
  } finally {
    on.server.close();
    off.server.close();
  }
});

test("the pull request's description ends with the configured footer, filled in for the goal", async () => {
  await fetch(`${base}/session/result`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ outcome: "pushed", summary: "Added the export." }) });
  assert.equal(descriptions.at(-1), "Details\n\n---\nAdded the export.\n\nOpened by the Copilot factory (goal g1).");
});

test("the session's model: a review or a plan has its own when factory.yaml names one, but a person's pick wins for a pull request that is only reviewed", () => {
  const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source, repository: orders-api }]
sessions: { model: auto, models: [auto, gpt-5, claude-sonnet-4.5] }
review: { model: gpt-5 }
plan: { model: gpt-5 }
`);
  const review = { state: "queued" as const, round: 0, findings: [] };
  assert.equal(modelFor(config, {}), "auto");
  assert.equal(modelFor(config, { model: "claude-sonnet-4.5" }), "claude-sonnet-4.5");
  assert.equal(modelFor(config, { model: "claude-sonnet-4.5", review }), "gpt-5", "the factory's own change is reviewed with the reviewer's model");
  assert.equal(modelFor(config, { model: "claude-sonnet-4.5", review, reviewOnly: true }), "claude-sonnet-4.5");
  assert.equal(modelFor(config, { review, reviewOnly: true }), "gpt-5", "nothing picked: the reviewer's model");
  assert.equal(modelFor(config, { model: "gone", review, reviewOnly: true }), "auto", "a model that is no longer offered falls back to the default");
});
