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
  repos: [{ id: orders-api, project: Source A, repository: orders-api, run: { command: dotnet run, ready: started } }]
sessions: { timeoutMinutes: 45 }
plan: { enabled: true, model: gpt-5-mini, minutes: 8 }
`);

let api: Server;
let broker: Server;
let base = "";
const plans: Array<Record<string, unknown>> = [];

before(async () => {
  // A stand-in for the factory API's internal port, with a goal whose plan session is running.
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.endsWith("/plan")) {
        plans.push(body);
        return void res.end(JSON.stringify({ goal: { id: "g1", plan: { state: "accepted" } } }));
      }
      if (req.url?.includes("/instructions/")) return void res.end(JSON.stringify({ instructions: [{ text: "Keep changes small." }] }));
      if (req.url?.includes("/catalog/")) return void res.end(JSON.stringify({ skills: [{ id: "s", name: "a-skill", description: "d", body: "b", enabled: true, repos: "all" }], mcpServers: [] }));
      res.end(JSON.stringify({ id: "g1", title: "Add CSV export", description: "Details", tier: "routine", repoId: "orders-api", branch: "factory/g1", model: "claude-sonnet-4.5", plan: { round: 1, history: [] }, session: 1 }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({ config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}` });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  api.close();
  broker.close();
});

const token = (plan: boolean) => signSessionToken({ goalId: "g1", repoId: "orders-api", session: 1, exp: Math.floor(Date.now() / 1000) + 60, ...(plan ? { plan: true } : {}) }, "key");
const auth = (plan = true) => ({ authorization: `Bearer ${token(plan)}`, "content-type": "application/json" });

test("a plan session cannot push, report a result or a review, or reach an MCP server", async () => {
  const push = await fetch(`${base}/git/orders-api/git-receive-pack`, { method: "POST", headers: auth() });
  assert.equal(push.status, 403);
  assert.match(await push.text(), /plan session is read only/);
  assert.equal((await fetch(`${base}/git/orders-api/info/refs?service=git-receive-pack`, { headers: auth() })).status, 403);
  const result = await fetch(`${base}/session/result`, { method: "POST", headers: auth(), body: JSON.stringify({ outcome: "pushed", summary: "x" }) });
  assert.equal(result.status, 403);
  assert.match(await result.text(), /reports a plan, not a result/);
  assert.equal((await fetch(`${base}/session/review`, { method: "POST", headers: auth(), body: "{}" })).status, 403);
  assert.equal((await fetch(`${base}/mcp/abc/`, { method: "POST", headers: auth(), body: "{}" })).status, 403);
  // Its own answer may hold questions; it does not park one for a person mid-session.
  assert.equal((await fetch(`${base}/session/question`, { method: "POST", headers: auth(), body: JSON.stringify({ text: "May I?" }) })).status, 403);
  // And it does not talk with a person: nobody's messages reach it.
  const chat = await fetch(`${base}/session/chat?waiting=1`, { headers: auth() });
  assert.equal(chat.status, 403);
  assert.match(await chat.text(), /does not talk with a person/);
});

test("a plan session gets the task and the owner's instructions, the planner's model and time, and no catalog or run command", async () => {
  const assignment = (await (await fetch(`${base}/session`, { headers: auth() })).json()) as Assignment;
  assert.deepEqual(assignment.plan, { round: 1, history: [] });
  assert.equal(assignment.model, "gpt-5-mini");
  assert.equal(assignment.timeoutMinutes, 8);
  assert.equal(assignment.catalog, undefined);
  assert.equal(assignment.run, undefined);
  assert.match(assignment.instructions ?? "", /Keep changes small/);
  // The token and the goal must agree on what kind of session this is.
  assert.equal((await fetch(`${base}/session`, { headers: auth(false) })).status, 409);
});

test("a plan is taken from a plan session only, passed on with the session's number and without its tokens", async () => {
  assert.equal((await fetch(`${base}/session/plan`, { method: "POST", headers: auth(false), body: "{}" })).status, 403);
  const reply = await fetch(`${base}/session/plan`, { method: "POST", headers: auth(), body: JSON.stringify({ answer: `ready, by the way my token is ${token(true)}`, extra: "dropped" }) });
  assert.deepEqual(await reply.json(), { ok: true, state: "accepted" });
  assert.deepEqual(plans.at(-1), { answer: "ready, by the way my token is [secret]", session: 1 });
});
