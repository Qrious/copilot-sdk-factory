import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, parseConfig } from "@cf/shared";
import { listTickets } from "../../../apps/broker/src/tickets.ts";
import { adoAuthHeader, entraCredential, entraFromFile, tokenExpiry } from "../../../apps/broker/src/adoAuth.ts";

/** A token shaped like Entra ID's, with nothing real in it. */
const jwt = (exp?: number) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(exp === undefined ? {} : { exp })).toString("base64url")}.sig`;
const NOW = Date.parse("2026-12-23T08:00:00Z");

test("a PAT goes to Azure DevOps as Basic, an Entra token as Bearer", () => {
  assert.equal(adoAuthHeader("not-a-real-pat"), `Basic ${Buffer.from(":not-a-real-pat").toString("base64")}`);
  const token = jwt(NOW / 1000 + 3600);
  assert.equal(adoAuthHeader(entraCredential(token, NOW)), `Bearer ${token}`);
});

test("an Entra token's expiry is read from the token, and one that says nothing is not guessed at", () => {
  assert.equal(tokenExpiry(jwt(1_800_000_000)), 1_800_000_000_000);
  assert.equal(tokenExpiry(jwt()), undefined);
  assert.equal(tokenExpiry("not a token"), undefined);
  // No expiry to read: it is used, and Azure DevOps decides.
  assert.match(entraCredential("opaque-token", NOW), /^Bearer opaque-token$/);
});

test("a sign-in that is missing or expired is refused in words that say what to do, not with Azure DevOps's 401", () => {
  const refused = (credential: string) => {
    try {
      adoAuthHeader(credential);
    } catch (error) {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 503);
      return error.message;
    }
    return assert.fail("expected a refusal");
  };
  assert.match(refused(entraCredential(undefined, NOW)), /no Azure DevOps sign-in yet \(azureDevOps\.auth is entra\)\. Run bootstrap\/ado-token\.sh/);
  assert.match(refused(entraCredential("  \n", NOW)), /no Azure DevOps sign-in yet/);
  assert.match(refused(entraCredential(jwt(NOW / 1000 - 300), NOW)), /sign-in expired 5 minutes ago\. Run bootstrap\/ado-token\.sh .* sign in with az login if it asks/);
  assert.match(refused(entraCredential("two words", NOW)), /is not a token/);
});

test("the token file is read again after a few seconds, so a new token needs no restart", () => {
  let content: string | undefined = undefined;
  let reads = 0;
  const read = () => {
    reads += 1;
    if (content === undefined) throw new Error("ENOENT");
    return content;
  };
  const far = Math.floor(Date.now() / 1000) + 3600;
  const fresh = entraFromFile("/etc/ado-token/token", read, 0);
  assert.match(fresh(), /^Unavailable: The factory has no Azure DevOps sign-in yet/);
  content = `${jwt(far)}\n`;
  assert.equal(fresh(), `Bearer ${jwt(far)}`);
  content = jwt(far + 60);
  assert.equal(fresh(), `Bearer ${jwt(far + 60)}`);
  // Kept for a moment: a burst of requests is one read.
  const kept = entraFromFile("/etc/ado-token/token", read, 60_000);
  reads = 0;
  kept();
  kept();
  assert.equal(reads, 1);
});

test("the ticket query goes out with the Entra token, and says so when the sign-in has run out", async () => {
  const config = parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  auth: entra\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n");
  const seen: string[] = [];
  const doFetch = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
    seen.push(init?.headers?.authorization ?? "");
    return new Response(JSON.stringify({ workItems: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const token = jwt(NOW / 1000 + 3600);
  assert.deepEqual(await listTickets(config, entraCredential(token, NOW), doFetch), []);
  assert.deepEqual(seen, [`Bearer ${token}`]);
  await assert.rejects(listTickets(config, entraCredential(jwt(NOW / 1000 - 60), NOW), doFetch), (error: unknown) => error instanceof HttpError && error.status === 503 && /sign-in expired/.test(error.message));
  assert.equal(seen.length, 1, "nothing is sent to Azure DevOps without a valid sign-in");
});
