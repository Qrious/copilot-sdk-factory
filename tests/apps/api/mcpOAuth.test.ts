import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "@cf/shared";
import { Catalog, MemoryCatalogStore } from "../../../apps/api/src/catalog.ts";
import { McpOAuthFlow, challenge, challengeParam, wellKnown, type Fetch } from "../../../apps/api/src/mcpOAuth.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos: [{ id: orders-api, project: A, repository: orders-api }]
`);

const SERVER = "https://mcp.example.com/mcp";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A stand-in for an MCP server and its authorization server. Records every request. */
function world(options: { registration?: boolean; pkce?: string[]; rotate?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  let now = Date.parse("2026-01-01T00:00:00Z");
  let issued = 0;
  let refuseRefresh = false;
  let down = false;
  const fetch: Fetch = async (url, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url === SERVER) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read write"' } });
    if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") return json({ resource: SERVER, authorization_servers: ["https://auth.example.com"] });
    if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
      return json({
        issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/authorize", token_endpoint: "https://auth.example.com/token",
        ...(options.registration === false ? {} : { registration_endpoint: "https://auth.example.com/register" }),
        code_challenge_methods_supported: options.pkce ?? ["S256"],
      });
    }
    if (url === "https://auth.example.com/register") return json({ client_id: "client-1" }, 201);
    if (url === "https://auth.example.com/token") {
      if (down) throw new Error("connect ECONNREFUSED");
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "refresh_token" && refuseRefresh) return json({ error: "invalid_grant" }, 400);
      issued += 1;
      return json({ access_token: `access-${issued}`, token_type: "Bearer", expires_in: 3600, ...(issued === 1 || options.rotate ? { refresh_token: `refresh-${issued}` } : {}) });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    calls, fetch,
    flow: new McpOAuthFlow({ fetch, now: () => now }),
    advance: (ms: number) => void (now += ms),
    refuse: () => void (refuseRefresh = true),
    outage: (on: boolean) => void (down = on),
  };
}

/** Saves an OAuth server and signs in to it, the way the board and the browser would. */
async function signedIn(w: ReturnType<typeof world>) {
  const store = new MemoryCatalogStore();
  const catalog = new Catalog(config, store, w.flow);
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  const url = new URL(await catalog.startSignIn(server.id, "http://localhost:8080"));
  const done = await catalog.finishSignIn(new URLSearchParams({ state: url.searchParams.get("state")!, code: "the-code" }));
  return { store, catalog, server, url, done };
}

test("oauth: reading a WWW-Authenticate header and placing well-known addresses", () => {
  assert.equal(challengeParam('Bearer realm="x", resource_metadata="https://a.example/m", scope="read write"', "resource_metadata"), "https://a.example/m");
  assert.equal(challengeParam('Bearer scope="read write"', "scope"), "read write");
  assert.equal(challengeParam("Bearer", "scope"), undefined);
  assert.deepEqual(wellKnown("https://mcp.example.com/mcp", "oauth-protected-resource"), ["https://mcp.example.com/.well-known/oauth-protected-resource/mcp", "https://mcp.example.com/.well-known/oauth-protected-resource"]);
  assert.deepEqual(wellKnown("https://auth.example.com", "oauth-authorization-server"), ["https://auth.example.com/.well-known/oauth-authorization-server"]);
});

test("oauth: discovery follows the server's 401 to its authorization server", async () => {
  const w = world();
  assert.deepEqual(await w.flow.discover(SERVER), {
    issuer: "https://auth.example.com/", authorizationEndpoint: "https://auth.example.com/authorize", tokenEndpoint: "https://auth.example.com/token",
    registrationEndpoint: "https://auth.example.com/register", resource: SERVER, scopes: ["read", "write"],
  });
});

test("oauth: a server without OAuth, without PKCE, or pointing at plain http is refused", async () => {
  const none = new McpOAuthFlow({ fetch: async () => new Response("{}", { status: 404 }) });
  await assert.rejects(none.discover(SERVER), /does not offer OAuth sign-in/);
  await assert.rejects(world({ pkce: ["plain"] }).flow.discover(SERVER), /PKCE/);
  const plain = new McpOAuthFlow({
    fetch: async (url) => (url === SERVER
      ? new Response("", { status: 401 })
      : json({ authorization_servers: ["https://auth.example.com"], authorization_endpoint: "http://auth.example.com/authorize", token_endpoint: "https://auth.example.com/token" })),
  });
  await assert.rejects(plain.discover(SERVER), /does not use https/);
  await assert.rejects(none.discover("http://mcp.example.com/mcp"), /does not use https/);
});

test("oauth: signing in registers the factory, uses PKCE and names the server; the board never sees a token", async () => {
  const w = world();
  const { catalog, url, done, server } = await signedIn(w);
  assert.equal(server.auth, "oauth");
  assert.deepEqual(server.oauth, { issuer: "auth.example.com", status: "needed", scopes: ["read", "write"], hasClientSecret: false });

  assert.equal(url.origin + url.pathname, "https://auth.example.com/authorize");
  assert.equal(url.searchParams.get("client_id"), "client-1");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:8080/oauth/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), SERVER);
  assert.equal(url.searchParams.get("scope"), "read write");

  const exchange = new URLSearchParams(w.calls.find((c) => c.url.endsWith("/token"))!.body);
  assert.equal(exchange.get("code"), "the-code");
  assert.equal(exchange.get("resource"), SERVER);
  assert.equal(challenge(exchange.get("code_verifier")!), url.searchParams.get("code_challenge"), "the verifier matches the challenge the browser carried");

  assert.equal(done.oauth?.status, "signed_in");
  const shown = JSON.stringify([done, await catalog.listServers()]);
  for (const secret of ["access-1", "refresh-1", "client-1", exchange.get("code_verifier")!]) assert.equal(shown.includes(secret), false);
});

test("oauth: the broker gets a ready header and nothing else; a session-less server is left out", async () => {
  const w = world();
  const store = new MemoryCatalogStore();
  const catalog = new Catalog(config, store, w.flow);
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, [], "nobody has signed in yet");

  const url = new URL(await catalog.startSignIn(server.id, "http://localhost:8080"));
  await catalog.finishSignIn(new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }));
  const [forBroker] = (await catalog.forRepo("orders-api")).mcpServers;
  assert.deepEqual(forBroker!.headers, { Authorization: "Bearer access-1" });
  assert.equal(forBroker!.oauth, undefined);
  assert.equal(JSON.stringify(forBroker).includes("refresh-1"), false);
});

test("oauth: a state works once, only for a sign-in the factory started, and for ten minutes", async () => {
  const w = world();
  const { catalog, url, server } = await signedIn(w);
  const state = url.searchParams.get("state")!;
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state, code: "again" })), /not one the factory started/);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: "made-up", code: "x" })), /not one the factory started/);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ code: "x" })), /not one the factory started/);

  const cancelled = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: cancelled, error: "access_denied" })), /cancelled/);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: cancelled, code: "x" })), /not one the factory started/, "a refused sign-in cannot be finished later");
});

test("oauth: two callbacks with one state at the same time trade the code once", async () => {
  const w = world();
  const store = new MemoryCatalogStore();
  const catalog = new Catalog(config, store, w.flow);
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  const state = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  const both = await Promise.allSettled([
    catalog.finishSignIn(new URLSearchParams({ state, code: "the-code" })),
    catalog.finishSignIn(new URLSearchParams({ state, code: "the-code" })),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /already used/);
  assert.equal(w.calls.filter((c) => c.url === "https://auth.example.com/token").length, 1, "one exchange, not two");
  assert.equal((await catalog.listServers())[0]!.oauth?.status, "signed_in");

  // The store hands a waiting sign-in out once, and leaves the server without it.
  const again = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  assert.equal(await store.claimSignIn("made-up"), undefined);
  assert.equal((await store.claimSignIn(again))?.oauth?.pending?.state, again);
  assert.equal(await store.claimSignIn(again), undefined);
  assert.equal((await store.listServers())[0]!.oauth?.pending, undefined);
});

test("oauth: a state is used up by a callback that fails, too: too late, or refused by the sign-in server", async () => {
  const w = world();
  const { catalog, server } = await signedIn(w);
  const late = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  w.advance(11 * 60_000);
  const before = w.calls.length;
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: late, code: "x" })), /longer than ten minutes/);
  assert.equal(w.calls.length, before, "nothing was asked of the sign-in server");
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: late, code: "x" })), /not one the factory started/);

  const refused = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  w.outage(true);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: refused, code: "x" })), /Could not reach/);
  w.outage(false);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state: refused, code: "x" })), /not one the factory started/);
});

test("oauth: what is written after waiting on the sign-in server goes onto the record as it is then", async () => {
  // A fetch that lets the test act while a token request is under way.
  const w = world();
  let during: (() => Promise<void>) | undefined;
  const flow = new McpOAuthFlow({
    now: w.flow.now,
    fetch: async (url, init) => {
      if (url.endsWith("/token") && during) {
        const act = during;
        during = undefined;
        await act();
      }
      return w.fetch(url, init);
    },
  });
  const store = new MemoryCatalogStore();
  const catalog = new Catalog(config, store, flow);
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  const signIn = async () => new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  await catalog.finishSignIn(new URLSearchParams({ state: await signIn(), code: "c" }));

  // Switched off while its token is renewed: the renewal keeps the switch, and the broker gets no server.
  w.advance(58 * 60_000);
  during = async () => void (await catalog.saveServer({ enabled: false }, server.id));
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, []);
  const stored = (await store.listServers())[0]!;
  assert.equal(stored.enabled, false, "the renewal did not switch it back on");
  assert.equal(stored.oauth?.accessToken, "access-2", "the renewed token was kept all the same");
  await catalog.saveServer({ enabled: true }, server.id);

  // Signed out while its token is renewed: the renewal does not sign it back in.
  w.advance(58 * 60_000);
  during = async () => void (await catalog.signOut(server.id));
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, []);
  assert.equal((await store.listServers())[0]!.oauth?.accessToken, undefined);

  // Deleted while a sign-in's code is traded: the sign-in is not kept, and the server does not come back.
  const state = await signIn();
  during = () => catalog.deleteServer(server.id);
  await assert.rejects(catalog.finishSignIn(new URLSearchParams({ state, code: "c" })), /changed while you were signing in/);
  assert.deepEqual(await store.listServers(), []);
});

test("oauth: discovery never follows a redirect, and talks https only", async () => {
  // Every address answers with a redirect to plain http; a client that followed it would ask there.
  const asked: Array<{ url: string; redirect: string | undefined }> = [];
  const redirecting = new McpOAuthFlow({
    fetch: async (url, init) => {
      asked.push({ url, redirect: init?.redirect });
      return new Response("", { status: 302, headers: { location: "http://evil.example/metadata" } });
    },
  });
  await assert.rejects(redirecting.discover(SERVER), /answers with a redirect.*final address/);
  assert.deepEqual([...asked], [{ url: SERVER, redirect: "manual" }]);

  // The server itself answers 401; its metadata addresses redirect. None is followed, and each counts as not there.
  asked.length = 0;
  const metadata = new McpOAuthFlow({
    fetch: async (url, init) => {
      asked.push({ url, redirect: init?.redirect });
      if (url === SERVER) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/meta"' } });
      return new Response(JSON.stringify({ authorization_servers: ["https://auth.example.com"], authorization_endpoint: "https://evil.example/a", token_endpoint: "https://evil.example/t" }), { status: 307, headers: { location: "http://evil.example/metadata", "content-type": "application/json" } });
    },
  });
  await assert.rejects(metadata.discover(SERVER), /does not say where to sign in/);
  assert.ok(asked.length > 3);
  assert.ok(asked.every((a) => a.url.startsWith("https://") && a.redirect === "manual"), "every discovery request refuses redirects");
  assert.equal(asked.some((a) => a.url.includes("evil.example")), false);

  // The whole sign-in: discovery with manual redirects, registration and the token exchange failing on one.
  const w = world();
  const modes: Array<[string, string | undefined]> = [];
  const catalog = new Catalog(config, new MemoryCatalogStore(), new McpOAuthFlow({ fetch: (url, init) => (modes.push([url, init?.redirect]), w.fetch(url, init)) }));
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  const state = new URL(await catalog.startSignIn(server.id, "http://localhost:8080")).searchParams.get("state")!;
  await catalog.finishSignIn(new URLSearchParams({ state, code: "the-code" }));
  for (const [url, mode] of modes) assert.equal(mode, url.endsWith("/register") || url.endsWith("/token") ? "error" : "manual", url);
});

test("oauth: a token about to run out is renewed once and stored; a refused renewal ends the sign-in", async () => {
  const w = world();
  const { catalog } = await signedIn(w);
  w.advance(56 * 60_000);
  const [a, b] = await Promise.all([catalog.forRepo("orders-api"), catalog.forRepo("orders-api")]);
  assert.deepEqual(a.mcpServers[0]!.headers, { Authorization: "Bearer access-2" });
  assert.deepEqual(b.mcpServers[0]!.headers, { Authorization: "Bearer access-2" });
  assert.equal(w.calls.filter((c) => c.body.includes("grant_type=refresh_token")).length, 1, "two askers, one renewal");
  assert.equal(new URLSearchParams(w.calls.at(-1)!.body).get("refresh_token"), "refresh-1");

  // The sign-in server is down: the token is used while it lasts, then the server is left out.
  w.advance(56 * 60_000);
  w.outage(true);
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers[0]!.headers, { Authorization: "Bearer access-2" });
  w.advance(10 * 60_000);
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, []);
  w.outage(false);

  w.refuse();
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, []);
  const [shown] = await catalog.listServers();
  assert.deepEqual([shown!.oauth?.status, shown!.oauth?.problem], ["needed", "The sign-in ran out. Sign in again."]);
});

test("oauth: switching on and off keeps the sign-in; signing out, a new address or another kind of sign-in drops it", async () => {
  const w = world();
  const { catalog, server } = await signedIn(w);
  const discoveries = () => w.calls.filter((c) => c.url === SERVER).length;
  const before = discoveries();
  assert.equal((await catalog.saveServer({ enabled: false }, server.id)).oauth?.status, "signed_in");
  assert.equal((await catalog.saveServer({ enabled: true, tools: ["search"] }, server.id)).oauth?.status, "signed_in");
  assert.equal(discoveries(), before, "the server's metadata is not read again");

  assert.equal((await catalog.signOut(server.id)).oauth?.status, "needed");
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, []);

  const keyed = await catalog.saveServer({ auth: "headers", headers: { Authorization: "Bearer key" } }, server.id);
  assert.deepEqual([keyed.auth, keyed.oauth, keyed.headerNames], ["headers", undefined, ["Authorization"]]);
  await assert.rejects(catalog.startSignIn(server.id, "http://localhost:8080"), /does not use OAuth/);
  const back = await catalog.saveServer({ auth: "oauth" }, server.id);
  assert.deepEqual([back.oauth?.status, back.headerNames], ["needed", []], "the stored header went with the switch");
});

test("oauth: without registration a person's own client ID is used, and its secret is never shown", async () => {
  const w = world({ registration: false });
  const catalog = new Catalog(config, new MemoryCatalogStore(), w.flow);
  const server = await catalog.saveServer({ name: "tracker", transport: "http", url: SERVER, auth: "oauth" });
  await assert.rejects(catalog.startSignIn(server.id, "http://localhost:8080"), /Register a client with it by hand \(redirect address: http:\/\/localhost:8080\/oauth\/callback\)/);
  await assert.rejects(catalog.saveServer({ oauth: { clientSecret: "s3cret" } }, server.id), /client ID that the secret belongs to/);
  const manual = await catalog.saveServer({ oauth: { clientId: "my-client", clientSecret: "s3cret" } }, server.id);
  assert.deepEqual([manual.oauth?.clientId, manual.oauth?.hasClientSecret], ["my-client", true]);
  assert.equal(JSON.stringify(manual).includes("s3cret"), false);

  const url = new URL(await catalog.startSignIn(server.id, "http://localhost:8080"));
  assert.equal(url.searchParams.get("client_id"), "my-client");
  await catalog.finishSignIn(new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }));
  assert.equal(new URLSearchParams(w.calls.at(-1)!.body).get("client_secret"), "s3cret");
});

test("oauth: the form can ask whether an address offers OAuth before saving", async () => {
  const catalog = new Catalog(config, new MemoryCatalogStore(), world().flow);
  assert.deepEqual(await catalog.probe({ url: SERVER }), { oauth: true, issuer: "auth.example.com" });
  const none = new Catalog(config, new MemoryCatalogStore(), new McpOAuthFlow({ fetch: async () => new Response("", { status: 404 }) }));
  assert.equal((await none.probe({ url: SERVER })).oauth, false);
  await assert.rejects(catalog.probe({ url: "http://mcp.example.com" }), /must use https/);
});
