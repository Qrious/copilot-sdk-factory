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
let off = false;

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
    if (req.url === "/internal/catalog/orders-api") return void res.end(JSON.stringify({ skills: [skill], mcpServers: off ? [] : [server] }));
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

test("mcp: a server's broker path goes to the configured address exactly; an added path or query is refused", () => {
  assert.equal(mcpTarget("/mcp/m1", "", { url: "https://x.example/mcp" }), "https://x.example/mcp");
  assert.equal(mcpTarget("/mcp/m1", "", { url: "https://x.example/mcp/?tenant=a" }), "https://x.example/mcp/?tenant=a", "the configured path and query are the server's own");
  for (const [path, search] of [["/mcp/m1/sse", ""], ["/mcp/m1/", ""], ["/mcp/m1/../admin", ""], ["/mcp/m1/%2e%2e/admin", ""], ["/mcp/m1", "?a=1"], ["/mcp/m1", "?"], ["/mcp/", ""], ["/mcp/m1//", ""]] as const) {
    assert.equal(mcpTarget(path, search, { url: "https://x.example/mcp" }), undefined, `${path}${search}`);
  }
  assert.equal(mcpTarget("/mcp/m1", "", {}), undefined, "a command server has no address");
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

test("mcp: a session cannot choose another path or a query on the server; the stored header goes nowhere else", async () => {
  const headers = { authorization: `Bearer ${token("orders-api")}`, "content-type": "application/json" };
  const before = seen.length;
  for (const path of ["/mcp/m1/admin", "/mcp/m1/", "/mcp/m1?debug=1", "/mcp/m1/sse?x=1", "/mcp/m1/a/../b"]) {
    const reply = await fetch(`${base}${path}`, { method: "POST", headers, body: "{}" });
    assert.equal(reply.status, 400, path);
    assert.match(((await reply.json()) as { error: string }).error, /one address/);
  }
  // Dot segments that climb out of the server's path name another server (there is none), not a path on this one.
  for (const path of ["/mcp/m1/../other", "/mcp/m1/%2e%2e/other"]) assert.equal((await fetch(`${base}${path}`, { method: "POST", headers, body: "{}" })).status, 404, path);
  assert.equal(seen.length, before, "none of them reached the server");
  // A bare question mark adds nothing, and nothing of it is forwarded.
  assert.equal((await fetch(`${base}/mcp/m1?`, { method: "POST", headers, body: "{}" })).status, 200);
  assert.equal(seen.at(-1)!.url, "/mcp");
});

test("mcp: switching a server off, or a new header, counts from the next request", async () => {
  const headers = { authorization: `Bearer ${token("orders-api")}`, "content-type": "application/json" };
  assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST", headers, body: "{}" })).status, 200);
  const kept = server;
  try {
    // The API now answers with another header for the server (a renewed token) ...
    server = { ...kept, headers: { Authorization: "Bearer renewed" } };
    assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST", headers, body: "{}" })).status, 401, "the server refuses the header it does not know");
    assert.equal(seen.at(-1)!.authorization, "Bearer renewed", "the new header went out at once");
    // ... and then without the server at all (switched off on the board).
    off = true;
    const before = seen.length;
    assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST", headers, body: "{}" })).status, 404);
    assert.equal(seen.length, before);
  } finally {
    server = kept;
    off = false;
  }
});

test("mcp: a token whose session has ended reaches no server", async () => {
  const old = signSessionToken({ goalId: "g1", repoId: "orders-api", session: 7, exp: Math.floor(Date.now() / 1000) + 60 }, "key");
  const before = seen.length;
  assert.equal((await fetch(`${base}/mcp/m1`, { method: "POST", headers: { authorization: `Bearer ${old}`, "content-type": "application/json" }, body: "{}" })).status, 403);
  assert.equal(seen.length, before);
});
