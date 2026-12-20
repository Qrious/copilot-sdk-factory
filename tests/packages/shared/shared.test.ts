import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, findRepo, parseConfig } from "../../../packages/shared/src/config.ts";
import { signSessionToken, verifySessionToken } from "../../../packages/shared/src/token.ts";

const yaml = `
azureDevOps:
  organization: https://dev.azure.com/contoso/
  tickets: { project: Tickets }
  repos:
    - id: orders-api
      project: Source A
      repository: orders-api
      commands: { build: dotnet build, test: dotnet test }
`;

test("config: defaults and trimming", () => {
  const config = parseConfig(yaml);
  assert.equal(config.azureDevOps.organization, "https://dev.azure.com/contoso");
  assert.equal(config.sessions.maxConcurrent, 2);
  const repo = findRepo(config, "orders-api");
  assert.equal(repo?.defaultBranch, "main");
  assert.equal(repo?.tier.default, "routine");
  assert.equal(repo?.commands.lint, undefined);
});

test("config: rejects a duplicate repo id and a bad organization", () => {
  assert.throws(() => parseConfig(yaml + "    - { id: orders-api, project: P, repository: r }\n"), ConfigError);
  assert.throws(() => parseConfig(yaml.replace("https://", "http://")), ConfigError);
});

test("session token: round trip, tampering, expiry, wrong key", () => {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const token = signSessionToken({ goalId: "g1", repoId: "orders-api", exp }, "key");
  assert.deepEqual(verifySessionToken(token, "key"), { goalId: "g1", repoId: "orders-api", exp });
  assert.equal(verifySessionToken(token, "other"), undefined);
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ goalId: "g1", repoId: "other-repo", exp })).toString("base64url");
  assert.equal(verifySessionToken(`${forged}.${signature}`, "key"), undefined);
  assert.equal(verifySessionToken(`${payload}.${signature}`, "key", (exp + 1) * 1000), undefined);
  assert.equal(verifySessionToken("garbage", "key"), undefined);
});
