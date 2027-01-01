import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken, type Assignment } from "@cf/shared";
import { brokerServer } from "../../../apps/broker/src/server.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
review: { enabled: true, model: gpt-5, comment: true }
`);

let api: Server;
let broker: Server;
let base = "";
const reviews: unknown[] = [];
const comments: Array<{ id: number; content: string; open: boolean }> = [];
let failComment = false;
let failChange = false;
let state = "changes_requested";
const events: unknown[] = [];

before(async () => {
  // A stand-in for the factory API's internal port, with a goal whose review is running.
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.endsWith("/review")) {
        reviews.push(body);
        return void res.end(JSON.stringify({ goal: { id: "g1", prId: 7, review: { state, round: 1, findings: [], reason: "1 finding for the author" } }, comment: "**Factory review, round 1**" }));
      }
      if (req.url?.endsWith("/events")) events.push(body);
      if (req.url?.includes("/instructions/")) return void res.end(JSON.stringify({ instructions: [] }));
      if (req.url?.includes("/catalog/")) return void res.end(JSON.stringify({ skills: [{ id: "s", name: "a-skill", description: "d", body: "b", enabled: true, repos: "all" }], mcpServers: [] }));
      res.end(JSON.stringify({
        id: "g1", title: "Add CSV export", description: "Details", repoId: "orders-api", branch: "factory/g1-add-csv-export", model: "claude-sonnet-4.5",
        reviewed: true, review: { round: 1, findings: [], authorSummary: "Added it." }, session: 1,
      }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    change: async (_org, _repo, _pat, branch) => {
      if (failChange) throw new Error("Azure DevOps did not return the branch");
      return { head: "0123456789abcdef", files: [{ path: `seen-on/${branch}`, status: "M", test: false }], lines: 1, guards: [], checks: [] };
    },
    comment: async (_org, _repo, _pat, id, content, open) => {
      if (failComment) throw new Error("Azure DevOps did not add the comment");
      comments.push({ id, content, open });
    },
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  api.close();
  broker.close();
});

const token = (review: boolean) => signSessionToken({ goalId: "g1", repoId: "orders-api", session: 1, exp: Math.floor(Date.now() / 1000) + 60, ...(review ? { review: true } : {}) }, "key");
const auth = (review = true) => ({ authorization: `Bearer ${token(review)}`, "content-type": "application/json" });

test("a review session cannot push, report a result or reach an MCP server", async () => {
  const push = await fetch(`${base}/git/orders-api/git-receive-pack`, { method: "POST", headers: auth() });
  assert.equal(push.status, 403);
  assert.match(await push.text(), /review session is read only/);
  assert.equal((await fetch(`${base}/git/orders-api/info/refs?service=git-receive-pack`, { headers: auth() })).status, 403);
  const result = await fetch(`${base}/session/result`, { method: "POST", headers: auth(), body: JSON.stringify({ outcome: "pushed", summary: "" }) });
  assert.equal(result.status, 403);
  assert.equal((await fetch(`${base}/mcp/abc/`, { method: "POST", headers: auth(), body: "{}" })).status, 403);
  // And a session that is not a review cannot report one.
  assert.equal((await fetch(`${base}/session/review`, { method: "POST", headers: auth(false), body: "{}" })).status, 403);
});

test("a review session's assignment has the rule and the review's own model, and nothing from the board's catalog", async () => {
  const assignment = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as Assignment;
  assert.equal(assignment.review?.round, 1);
  assert.match(assignment.review!.rule, /# The review rule/);
  assert.deepEqual([assignment.review?.maxRounds, assignment.review?.significantLines, assignment.review?.significantFiles, assignment.review?.minutes], [3, 400, 15, 20]);
  assert.equal(assignment.review?.authorSummary, "Added it.");
  assert.equal(assignment.model, "gpt-5");
  assert.equal(assignment.catalog, undefined);
  // Nor the owner's instructions to the author, the repositories alongside or how to run the product.
  assert.deepEqual([assignment.instructions, assignment.alongside, assignment.run], [undefined, [], undefined]);
  assert.equal((await fetch(`${base}/git/orders-api/alongside/0/info/refs?service=git-upload-pack`, { headers: auth() })).status, 403);
  // A token that is not a review's gets nothing for a goal whose review is running.
  assert.equal((await fetch(`${base}/session`, { headers: auth(false) })).status, 409);
});

test("a review's outcome is posted on the pull request: open while something is left to do, closed when it passed", async () => {
  const sent = await fetch(`${base}/session/review`, { method: "POST", headers: auth(), body: JSON.stringify({ verdicts: [] }) });
  assert.deepEqual(await sent.json(), { ok: true, state: "changes_requested", reason: "1 finding for the author" });
  // The report goes on with the session's number and with what the broker itself found the change to be.
  assert.deepEqual(reviews.at(-1), { verdicts: [], session: 1, verified: { head: "0123456789abcdef", files: [{ path: "seen-on/factory/g1-add-csv-export", status: "M", test: false }], lines: 1, guards: [], checks: [] } });
  failChange = true;
  await fetch(`${base}/session/review`, { method: "POST", headers: auth(), body: JSON.stringify({ verdicts: [], problem: `leaked ${token(true)}` }) });
  assert.deepEqual(reviews.at(-1), { verdicts: [], problem: "leaked [secret]", session: 1, verified: { problem: "Azure DevOps did not return the branch" } }, "a lookup that fails is said, for the API to hold the review");
  failChange = false;
  assert.deepEqual(comments.at(-1), { id: 7, content: "**Factory review, round 1**", open: true });
  state = "passed";
  await fetch(`${base}/session/review`, { method: "POST", headers: auth(), body: "{}" });
  assert.equal(comments.at(-1)?.open, false);
  // A comment that cannot be posted is recorded and changes nothing about the outcome.
  failComment = true;
  const before = comments.length;
  const still = await fetch(`${base}/session/review`, { method: "POST", headers: auth(), body: "{}" });
  assert.equal(still.status, 200);
  assert.equal(comments.length, before);
  assert.match(JSON.stringify(events.at(-1)), /not posted on the pull request/);
});

test("the API can have a chosen comment posted on a pull request; a session token cannot, and neither can a text that is too long", async () => {
  failComment = false;
  const before = comments.length;
  const post = (key: string, body: unknown) => fetch(`${base}/internal/pull-requests/orders-api/41/comment`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post(token(true), { text: "x", open: true })).status, 401);
  assert.equal((await post("internal", { text: "", open: true })).status, 400);
  assert.equal((await post("internal", { text: "y".repeat(4001), open: true })).status, 400);
  assert.equal((await post("internal", { text: "**Factory review, round 1: changes requested**", open: true })).status, 200);
  assert.equal(comments.length, before + 1);
  assert.equal((await fetch(`${base}/internal/pull-requests/nope/41/comment`, { method: "POST", headers: { authorization: "Bearer internal", "content-type": "application/json" }, body: "{}" })).status, 404);
});

test("with review.publish off the broker posts nothing of a review, whoever asks", async () => {
  const quiet = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
review: { enabled: true, publish: false }
`);
  const posted: string[] = [];
  const other = brokerServer({
    config: quiet, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    change: async () => ({ head: "0123456789abcdef", files: [], lines: 0, guards: [], checks: [] }),
    comment: async (_org, _repo, _pat, _id, content) => void posted.push(content),
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  try {
    const at = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const refused = await fetch(`${at}/internal/pull-requests/orders-api/41/comment`, { method: "POST", headers: { authorization: "Bearer internal", "content-type": "application/json" }, body: JSON.stringify({ text: "**Factory review**", open: true }) });
    assert.equal(refused.status, 403);
    assert.match(JSON.stringify(await refused.json()), /review\.publish in factory\.yaml/);
    const sent = await fetch(`${at}/session/review`, { method: "POST", headers: auth(), body: JSON.stringify({ verdicts: [] }) });
    assert.equal(sent.status, 200, "the review itself is taken as always");
    assert.equal(posted.length, 0);
  } finally {
    other.close();
  }
});
