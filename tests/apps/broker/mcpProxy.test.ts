import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken, type McpServer, type Skill } from "@cf/shared";
import { mcpTarget, sessionCatalog } from "../../../apps/broker/src/mcpProxy.ts";
import { brokerServer } from "../../../apps/broker/src/server.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos:
    - { id: orders-api, project: A, repository: orders-api }
    - { id: portal-web, project: B, repository: portal-web }
`);

let mcp: Server;
let api: Server;
let broker: Server;
let base = "";
const seen: Array<{ method?: string; url?: string; authorization?: string; session?: string; body: string }> = [];

const skill: Skill = { id: "s1", name: "release-notes", description: "Use when writing release notes.", body: "Three sections.", enabled: true, repos: "all", createdAt: "", updatedAt: "" };
let server: McpServer;

before(async () => {
  // A remote MCP server that wants a secret header and answers with an event stream.
  mcp = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, session: req.headers["mcp-session-id"] as string | undefined, body: Buffer.concat(chunks).toString() });
      if (req.headers.authorization !== "Bearer server-secret") return void res.writeHead(401).end();
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "abc", "set-cookie": "x=y" });
      res.write('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  server = {
    id: "m1", name: "issues", transport: "http", url: `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`,
    headers: { Authorization: "Bearer server-secret" }, tools: ["search"], enabled: true, repos: ["orders-api"], createdAt: "", updatedAt: "",
  };
  api = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/internal/catalog/orders-api") return void res.end(JSON.stringify({ skills: [skill], mcpServers: [server] }));
    if (req.url?.startsWith("/internal/catalog/")) return void res.end(JSON.stringify({ skills: [], mcpServers: [] }));
    if (req.url?.startsWith("/internal/instructions/")) return void res.end(JSON.stringify({ instructions: [] }));
    res.end(JSON.stringify({ id: "g1", title: "T", description: "D", tier: "routine", repoId: "orders-api", branch: "factory/g1", session: 1 }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  broker = brokerServer({
    config, signingKey: "key", internalKey: "internal", adoPat: "pat", copilotToken: "tok",
    apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, instructionsDir: "/nonexistent",
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});

after(() => {
  mcp.close();
  api.close();
  broker.close();
});

const token = (repoId: string) => signSessionToken({ goalId: "g1", repoId, session: 1, exp: Math.floor(Date.now() / 1000) + 60 }, "key");

test("mcp: a session's catalog has broker paths, never a server's address or headers", () => {
  const catalog = sessionCatalog({ skills: [skill], mcpServers: [server, { ...server, id: "m2", name: "local", transport: "stdio", command: "npx", args: ["-y", "x"], env: { A: "b" }, tools: [] }] });
  assert.deepEqual(catalog.mcpServers, [
    { name: "issues", transport: "http", brokerPath: "/mcp/m1", tools: ["search"] },
    { name: "local", transport: "stdio", command: "npx", args: ["-y", "x"], env: { A: "b" } },
  ]);
  assert.equal(JSON.stringify(catalog).includes("server-secret"), false);
  assert.equal(JSON.stringify(catalog).includes("127.0.0.1"), false);
  assert.deepEqual(catalog.skills, [{ name: "release-notes", description: "Use when writing release notes.", body: "Three sections." }]);
});

test("mcp: paths map onto the server's address; dot segments are refused", () => {
  assert.equal(mcpTarget("/mcp/m1", "", { url: "https://x.example/mcp" }), "https://x.example/mcp");
  assert.equal(mcpTarget("/mcp/m1/sse", "?a=1", { url: "https://x.example/mcp/" }), "https://x.example/mcp/sse?a=1");
  assert.equal(mcpTarget("/mcp/m1/../admin", "", { url: "https://x.example/mcp" }), undefined);
});

test("mcp: the assignment carries the catalog for the session's repository", async () => {
  const assignment = (await (await fetch(`${base}/session`, { headers: { authorization: `Bearer ${token("orders-api")}` } })).json()) as { catalog?: unknown };
  assert.deepEqual(assignment.catalog, sessionCatalog({ skills: [skill], mcpServers: [server] }));
  const other = (await (await fetch(`${base}/session`, { headers: { authorization: `Bearer ${token("portal-web")}` } })).json()) as { catalog?: unknown };
  assert.equal(other.catalog, undefined, "nothing configured for portal-web");
});

test("mcp: the broker swaps the session token for the server's header and streams the answer back", async () => {
  assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST" })).status, 401, "no session token");
  assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST", headers: { authorization: `Bearer ${token("portal-web")}` } })).status, 404, "not switched on for that repository");
  assert.equal((await fetch(`${base}/mcp/nope`, { method: "POST", headers: { authorization: `Bearer ${token("orders-api")}` } })).status, 404);

  const reply = await fetch(`${base}/mcp/m1`, {
    method: "POST",
    headers: { authorization: `Bearer ${token("orders-api")}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "abc" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), "text/event-stream");
  assert.equal(reply.headers.get("mcp-session-id"), "abc");
  assert.equal(reply.headers.get("set-cookie"), null, "only MCP's own headers come back");
  assert.match(await reply.text(), /"ok":true/);
  const last = seen.at(-1)!;
  assert.equal(last.authorization, "Bearer server-secret", "the server's own header went on");
  assert.equal(last.url, "/mcp");
  assert.equal(last.session, "abc");
  assert.match(last.body, /"initialize"/);
  assert.equal(seen.some((s) => s.authorization?.includes(".")), false, "the session token never reached the server");
  assert.equal((await fetch(`${base}/mcp/m1`, { method: "PUT", headers: { authorization: `Bearer ${token("orders-api")}` } })).status, 405);
});
