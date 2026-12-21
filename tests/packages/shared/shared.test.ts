import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, alongsideName, findRepo, offeredModels, parseConfig, reviewOn } from "../../../packages/shared/src/config.ts";
import { htmlToText } from "../../../packages/shared/src/html.ts";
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

test("config: the model picker offers the default, auto and the listed models", () => {
  assert.deepEqual(offeredModels(parseConfig(yaml)), ["auto"]);
  const config = parseConfig(yaml + "sessions: { model: gpt-5, models: [claude-sonnet-4.5, gpt-5] }\n");
  assert.deepEqual(offeredModels(config), ["gpt-5", "auto", "claude-sonnet-4.5"]);
  assert.throws(() => parseConfig(yaml + "sessions: { models: gpt-5 }\n"), /sessions.models must be a list/);
  assert.throws(() => parseConfig(yaml + "sessions: { models: ['two words'] }\n"), /sessions.models must be a list/);
  assert.throws(() => parseConfig(yaml + "sessions: { model: 'two words' }\n"), /sessions.model must be a model id/);
});

test("config: sessions.branchName has a default and must be a usable pattern", () => {
  assert.equal(parseConfig(yaml).sessions.branchName, "factory/<goal-id>-<work-item-id>-<work-slug>");
  assert.equal(parseConfig(yaml + "sessions: { branchName: 'feature/<pbi-id>-<work-slug>' }\n").sessions.branchName, "feature/<pbi-id>-<work-slug>");
  assert.throws(() => parseConfig(yaml + "sessions: { branchName: 'feature/<nope>' }\n"), /sessions\.branchName: <nope> is not a placeholder/);
  assert.throws(() => parseConfig(yaml + "sessions: { branchName: 'fixed-name' }\n"), /sessions\.branchName: Use <work-slug> or <goal-id>/);
});

test("config: rejects a duplicate repo id and a bad organization", () => {
  assert.throws(() => parseConfig(yaml + "    - { id: orders-api, project: P, repository: r }\n"), ConfigError);
  assert.throws(() => parseConfig(yaml.replace("https://", "http://")), ConfigError);
});

test("session token: round trip, tampering, expiry, wrong key", () => {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const token = signSessionToken({ goalId: "g1", repoId: "orders-api", session: 1, exp }, "key");
  assert.deepEqual(verifySessionToken(token, "key"), { goalId: "g1", repoId: "orders-api", session: 1, exp });
  assert.equal(verifySessionToken(token, "other"), undefined);
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ goalId: "g1", repoId: "other-repo", exp })).toString("base64url");
  assert.equal(verifySessionToken(`${forged}.${signature}`, "key"), undefined);
  assert.equal(verifySessionToken(`${payload}.${signature}`, "key", (exp + 1) * 1000), undefined);
  assert.equal(verifySessionToken("garbage", "key"), undefined);
  // A token says which of the goal's sessions it is for; one that does not is no token.
  const unbound = signSessionToken({ goalId: "g1", repoId: "orders-api", exp } as Parameters<typeof signSessionToken>[0], "key");
  assert.equal(verifySessionToken(unbound, "key"), undefined);
});

test("config: organization name, packages URL and feeds", () => {
  const base = (org: string, extra = "") => parseConfig(`
azureDevOps:
  organization: ${org}
  tickets: { project: T }
${extra}
  repos: [{ id: a, project: P, repository: a }]
`).azureDevOps;
  const modern = base("https://dev.azure.com/contoso/");
  assert.equal(modern.organizationName, "contoso");
  assert.equal(modern.packagesUrl, "https://pkgs.dev.azure.com/contoso");
  assert.deepEqual(modern.feeds, []);
  assert.equal(base("https://contoso.visualstudio.com").organizationName, "contoso");
  const withFeeds = base("https://dev.azure.com/contoso", "  packagesUrl: https://fake.example/pkgs/contoso/\n  feeds: [{ project: P, name: f }, { name: g }]");
  assert.equal(withFeeds.packagesUrl, "https://fake.example/pkgs/contoso");
  assert.deepEqual(withFeeds.feeds, [{ project: "P", name: "f" }, { name: "g" }]);
  assert.throws(() => base("https://dev.azure.com/contoso", "  feeds: [{ project: P }]"), /feeds\[0\]\.name/);
  assert.throws(() => base("https://dev.azure.com/"), /must name the organization/);
});

test("config: tickets default to everything assigned to me, in UTC; the query is a WHERE clause only", () => {
  const tickets = (extra: string) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
${extra}
  repos: [{ id: a, project: P, repository: a }]
`).azureDevOps.tickets;
  const defaults = tickets("");
  assert.match(defaults.query, /^\[System\.AssignedTo\] = @Me AND/);
  assert.equal(defaults.timeZone, "UTC");
  assert.equal(defaults.project, undefined);
  assert.equal(tickets("  tickets: { project: T, timeZone: Europe/London }").timeZone, "Europe/London");
  assert.throws(() => tickets("  tickets: { timeZone: Mars/Base }"), /not a time zone/);
  assert.throws(() => tickets("  tickets: { query: \"SELECT [System.Id] FROM WorkItems\" }"), /only the WHERE clause/);
  assert.equal(tickets("  tickets: { query: \"[System.Title] CONTAINS 'select from'\" }").query, "[System.Title] CONTAINS 'select from'", "words inside quotes are fine");
});

test("config: baseBranch is kept only when it differs from defaultBranch", () => {
  const repo = (extra: string) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos: [{ id: a, project: P, repository: a${extra} }]
`).azureDevOps.repos[0]!;
  assert.equal(repo("").baseBranch, undefined);
  assert.equal(repo(", baseBranch: linux").baseBranch, "linux");
  assert.equal(repo(", baseBranch: linux").defaultBranch, "main");
  assert.equal(repo(", baseBranch: main").baseBranch, undefined);
});

test("html to text: blocks become lines, lists bullets, links keep their address", () => {
  assert.equal(
    htmlToText(`<div>As a <b>user</b>&nbsp;I want</div><ul><li>One</li><li>Two &amp; three</li></ul><p>See <a href="https://x.example/spec">the spec</a>.</p><script>alert(1)</script>`),
    "As a user I want\n\n- One\n- Two & three\n\nSee the spec (https://x.example/spec).",
  );
  assert.equal(htmlToText(""), "");
});

test("config: a repository alongside comes from Azure DevOps or from a local clone, not both", () => {
  const withAlongside = (entry: string) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos:
    - id: orders-api
      project: Source
      repository: orders-api
      alongside: [${entry}]
`).azureDevOps.repos[0]!.alongside;
  assert.deepEqual(withAlongside("{ project: Platform, repository: orders-aspire, path: Orders.Aspire }"), [{ project: "Platform", repository: "orders-aspire", branch: "main", path: "Orders.Aspire" }]);
  assert.deepEqual(withAlongside("{ local: orders-aspire, branch: my-fixes, path: Orders.Aspire }"), [{ local: "orders-aspire", branch: "my-fixes", path: "Orders.Aspire" }]);
  assert.equal(alongsideName(withAlongside("{ local: orders-aspire, path: A }")[0]!), "local-repos/orders-aspire");
  assert.equal(alongsideName(withAlongside("{ project: Platform, repository: orders-aspire, path: A }")[0]!), "Platform/orders-aspire");
  assert.throws(() => withAlongside("{ local: orders-aspire, project: Platform, path: A }"), /alongside\[0\] has both local and project/);
  assert.throws(() => withAlongside("{ local: ../orders-aspire, path: A }"), /alongside\[0\]\.local must be one folder name/);
  assert.throws(() => withAlongside("{ local: /home/you/src/orders-aspire, path: A }"), /alongside\[0\]\.local must be one folder name/);
  assert.throws(() => withAlongside("{ path: A }"), /alongside\[0\]\.project/);
});

test("config: review is off unless switched on, for all repositories or for one", () => {
  const yaml = (extra: string, repo = "") => `
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos:
    - { id: orders-api, project: Source, repository: orders-api${repo} }
    - { id: portal-web, project: Source, repository: portal-web }
${extra}`;
  const off = parseConfig(yaml(""));
  assert.deepEqual(off.review, { enabled: false, maxRounds: 3, significantLines: 400, significantFiles: 15, comment: true });
  assert.equal(reviewOn(off, findRepo(off, "orders-api")), false);

  const one = parseConfig(yaml("", ", review: true"));
  assert.deepEqual([reviewOn(one, findRepo(one, "orders-api")), reviewOn(one, findRepo(one, "portal-web"))], [true, false]);

  const all = parseConfig(yaml("review: { enabled: true, maxRounds: 2, model: gpt-5, comment: false, significantLines: 200, significantFiles: 8 }", ", review: false"));
  assert.deepEqual(all.review, { enabled: true, maxRounds: 2, significantLines: 200, significantFiles: 8, model: "gpt-5", comment: false });
  assert.deepEqual([reviewOn(all, findRepo(all, "orders-api")), reviewOn(all, findRepo(all, "portal-web"))], [false, true]);

  assert.throws(() => parseConfig(yaml("review: { enabled: yes please }")), /review\.enabled must be true or false/);
  assert.throws(() => parseConfig(yaml("review: { maxRounds: 0 }")), /review\.maxRounds must be a whole number from 1 to 10/);
  assert.throws(() => parseConfig(yaml("review: { significantLines: 0 }")), /review\.significantLines/);
  assert.throws(() => parseConfig(yaml("review: { significantFiles: many }")), /review\.significantFiles/);
  assert.throws(() => parseConfig(yaml("review: { model: 'not a model' }")), /review\.model/);
  assert.throws(() => parseConfig(yaml("review: { comment: 1 }")), /review\.comment must be true or false/);
  assert.throws(() => parseConfig(yaml("", ", review: sometimes")), /azureDevOps\.repos\[0\]\.review must be true or false/);
});
