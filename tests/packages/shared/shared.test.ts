import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, allRepos, alongsideName, dockerFor, findRepo, hostOf, offeredModels, parseConfig, planOn, reviewMinutes, reviewOn, usesAzureDevOps, usesGitHub } from "../../../packages/shared/src/config.ts";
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
  assert.throws(() => parseConfig(yaml.replace("repository: orders-api", "repository: orders-api\n      tier: { default: routine }")), /repos\[0\]\.tier is no longer a setting: the factory has one mode/);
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

test("config: a Docker engine in build sessions is off, on for the factory, or a repository's own choice", () => {
  const repoWith = (extra: string, sessions = "") => {
    const config = parseConfig(`azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos:\n    - { id: orders-api, project: Source A, repository: orders-api${extra} }\n${sessions}`);
    return dockerFor(config, config.azureDevOps.repos[0]);
  };
  assert.equal(parseConfig(yaml).sessions.docker, false);
  assert.equal(repoWith(""), false);
  assert.equal(repoWith("", "sessions: { docker: true }\n"), true, "every repository");
  assert.equal(repoWith(", docker: false", "sessions: { docker: true }\n"), false, "but not this one");
  assert.equal(repoWith(", docker: true"), true, "this one alone");
  assert.equal(repoWith(", run: { command: dotnet run, docker: true }"), true, "a product that starts containers has it as before");
  assert.equal(repoWith(", run: { command: dotnet run }"), false);
  assert.throws(() => repoWith(", docker: false, run: { command: dotnet run, docker: true }"), /repos\[0\]\.docker is false, but .*run\.docker is true/);
  assert.throws(() => repoWith(", docker: maybe"), /repos\[0\]\.docker/);
  assert.throws(() => parseConfig(yaml + "sessions: { docker: 1 }\n"), /sessions\.docker/);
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
  assert.deepEqual(off.review, { enabled: false, maxRounds: 3, significantLines: 400, significantFiles: 15, minutes: 20, comment: false, publish: true });
  assert.equal(reviewOn(off, findRepo(off, "orders-api")), false);

  const one = parseConfig(yaml("", ", review: true"));
  assert.deepEqual([reviewOn(one, findRepo(one, "orders-api")), reviewOn(one, findRepo(one, "portal-web"))], [true, false]);

  const all = parseConfig(yaml("review: { enabled: true, maxRounds: 2, model: gpt-5, comment: false, significantLines: 200, significantFiles: 8 }", ", review: false"));
  assert.deepEqual(all.review, { enabled: true, maxRounds: 2, significantLines: 200, significantFiles: 8, minutes: 20, model: "gpt-5", comment: false, publish: true });
  assert.deepEqual([reviewOn(all, findRepo(all, "orders-api")), reviewOn(all, findRepo(all, "portal-web"))], [false, true]);

  assert.throws(() => parseConfig(yaml("review: { enabled: yes please }")), /review\.enabled must be true or false/);
  assert.throws(() => parseConfig(yaml("review: { maxRounds: 0 }")), /review\.maxRounds must be a whole number from 1 to 10/);
  assert.throws(() => parseConfig(yaml("review: { significantLines: 0 }")), /review\.significantLines/);
  assert.throws(() => parseConfig(yaml("review: { significantFiles: many }")), /review\.significantFiles/);
  assert.throws(() => parseConfig(yaml("review: { minutes: 2 }")), /review\.minutes must be a whole number from 3 to 120/);
  assert.throws(() => parseConfig(yaml("", ", reviewMinutes: long")), /repos\[0\]\.reviewMinutes/);
  const slow = parseConfig(yaml("review: { enabled: true, minutes: 15 }", ", reviewMinutes: 40"));
  assert.equal(reviewMinutes(slow, slow.azureDevOps.repos[0]), 40, "a repository's own time comes first");
  assert.equal(reviewMinutes(slow, undefined), 15);
  assert.throws(() => parseConfig(yaml("review: { model: 'not a model' }")), /review\.model/);
  assert.throws(() => parseConfig(yaml("review: { comment: 1 }")), /review\.comment must be true or false/);
  assert.equal(parseConfig(yaml("review: { publish: false }")).review.publish, false);
  assert.throws(() => parseConfig(yaml("review: { publish: no way }")), /review\.publish must be true or false/);
  assert.throws(() => parseConfig(yaml("review: { comment: true, publish: false }")), /review\.comment is on while review\.publish is off/);
  assert.throws(() => parseConfig(yaml("", ", review: sometimes")), /azureDevOps\.repos\[0\]\.review must be true or false/);
});

test("config: pull request feedback is off unless asked for, and its settings are checked", () => {
  const yaml = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: a, project: P, repository: a }]\n";
  assert.deepEqual(parseConfig(yaml).feedback, { builds: false, comments: "off", maxSessions: 3 });
  assert.deepEqual(parseConfig(yaml + "feedback: { builds: true, comments: ask, maxSessions: 5 }\n").feedback, { builds: true, comments: "ask", maxSessions: 5 });
  assert.equal(parseConfig(yaml + "feedback: { comments: false }\n").feedback.comments, "off");
  assert.throws(() => parseConfig(yaml + "feedback: { comments: always }\n"), /feedback.comments must be "off", "ask" or "auto"/);
  assert.throws(() => parseConfig(yaml + "feedback: { maxSessions: 0 }\n"), /feedback.maxSessions must be a whole number from 1 to 20/);
  assert.throws(() => parseConfig(yaml + "feedback: { builds: perhaps }\n"), /feedback.builds/);
});

test("config: the readiness check is off unless switched on, for all repositories or for one", () => {
  const yaml = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: a, project: P, repository: a }, { id: b, project: P, repository: b, plan: true }]\n";
  const config = parseConfig(yaml);
  assert.deepEqual(config.plan, { enabled: false, gate: "auto", maxRounds: 2, minutes: 10, workItems: "off" });
  assert.equal(planOn(config, findRepo(config, "a")), false);
  assert.equal(planOn(config, findRepo(config, "b")), true);
  assert.deepEqual(parseConfig(yaml + "plan: { enabled: true, gate: ask, maxRounds: 3, minutes: 5, model: gpt-5-mini }\n").plan, { enabled: true, gate: "ask", maxRounds: 3, minutes: 5, model: "gpt-5-mini", workItems: "off" });
  assert.throws(() => parseConfig(yaml + "plan: { gate: never }\n"), /plan.gate must be "auto" or "ask"/);
  assert.throws(() => parseConfig(yaml + "plan: { maxRounds: 9 }\n"), /plan.maxRounds must be a whole number from 1 to 5/);
  assert.throws(() => parseConfig(yaml + "plan: { minutes: 0 }\n"), /plan.minutes must be from 1 to 60/);
  assert.throws(() => parseConfig(yaml + "plan: { model: 'two words' }\n"), /plan.model must be a model id/);
});

test("config: questions for a person are off unless switched on, and bounded", () => {
  const yaml = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: a, project: P, repository: a }]\n";
  assert.deepEqual(parseConfig(yaml).questions, { enabled: false, max: 2, waitMinutes: 10 });
  assert.deepEqual(parseConfig(yaml + "questions: { enabled: true, max: 1, waitMinutes: 0 }\n").questions, { enabled: true, max: 1, waitMinutes: 0 });
  assert.throws(() => parseConfig(yaml + "questions: { max: 9 }\n"), /questions.max must be a whole number from 1 to 5/);
  assert.throws(() => parseConfig(yaml + "questions: { waitMinutes: 500 }\n"), /questions.waitMinutes must be from 0 to 120/);
});

test("config: a goal's budget has no limits unless given, and each must be positive", () => {
  const yaml = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: a, project: P, repository: a }]\n";
  assert.deepEqual(parseConfig(yaml).goalBudget, {});
  assert.deepEqual(parseConfig(yaml + "goalBudget: { sessions: 12, cost: 7.5 }\n").goalBudget, { sessions: 12, cost: 7.5 });
  assert.throws(() => parseConfig(yaml + "goalBudget: { sessions: 0 }\n"), /goalBudget.sessions must be a whole number of at least 1/);
  assert.throws(() => parseConfig(yaml + "goalBudget: { tokens: 1.5 }\n"), /goalBudget.tokens must be a whole number/);
  assert.throws(() => parseConfig(yaml + "goalBudget: { cost: -1 }\n"), /goalBudget.cost must be a positive number/);
});

test("config: tickets.create says where a drafted work item goes, and is off when left out", () => {
  const withTickets = (tickets: string) => parseConfig(`azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: ${tickets}\n  repos: [{ id: r, project: P, repository: r }]\n`).azureDevOps.tickets;
  assert.equal(withTickets("{ project: Tickets }").create, undefined);
  assert.equal(withTickets("{ project: Tickets, create: false }").create, undefined);
  assert.deepEqual(withTickets("{ project: Tickets, create: true }").create, { project: "Tickets", type: "Product Backlog Item", assign: true });
  assert.deepEqual(withTickets("{ create: { project: Backlog, type: User Story, assign: false } }").create, { project: "Backlog", type: "User Story", assign: false });
  assert.throws(() => withTickets("{ create: true }"), /azureDevOps\.tickets\.create needs a project/);
  assert.throws(() => withTickets("{ project: Tickets, create: { type: \"a/b\" } }"), /azureDevOps\.tickets\.create\.type must be a work item type name/);
  assert.throws(() => withTickets("{ project: Tickets, create: { assign: maybe } }"), /azureDevOps\.tickets\.create\.assign/);
  // Where a created item goes: an area, and an iteration by its path or the sprint that holds today.
  assert.deepEqual(withTickets("{ project: Tickets, create: { area: 'Tickets\\Team A', iteration: 'Tickets\\Sprint 42' } }").create, { project: "Tickets", type: "Product Backlog Item", assign: true, area: "Tickets\\Team A", iteration: "Tickets\\Sprint 42" });
  assert.deepEqual(withTickets("{ project: Tickets, create: { iteration: Current, iterationUnder: '\\Tickets\\Team A\\' } }").create, { project: "Tickets", type: "Product Backlog Item", assign: true, iteration: "current", iterationUnder: "Tickets\\Team A" });
  assert.throws(() => withTickets("{ project: Tickets, create: { iteration: 'Tickets\\Sprint 42', iterationUnder: 'Tickets\\Team A' } }"), /iterationUnder goes with iteration: current/);
  assert.throws(() => withTickets("{ project: Tickets, create: { area: 7 } }"), /azureDevOps\.tickets\.create\.area/);
});

test("sonarqube: an https server, and a project key per repository", () => {
  const withSonar = (server: string, repo: string) => `
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api${repo} }]
${server}`;
  assert.equal(parseConfig(withSonar("", "")).sonarqube, undefined);
  const set = parseConfig(withSonar("sonarqube: { url: 'https://sonarqube.example.com/' }", ", sonarqube: orders_api:main"));
  assert.deepEqual(set.sonarqube, { url: "https://sonarqube.example.com" });
  assert.deepEqual(set.azureDevOps.repos[0]!.sonarqube, { project: "orders_api:main" });
  assert.deepEqual(parseConfig(withSonar("sonarqube: { url: 'https://sonarqube.example.com/sonar' }", ", sonarqube: { project: orders }")).azureDevOps.repos[0]!.sonarqube, { project: "orders" });
  // The token goes where this address says, so it is https and nothing else.
  assert.throws(() => parseConfig(withSonar("sonarqube: { url: 'http://sonarqube.example.com' }", "")), /sonarqube\.url must be an https address/);
  assert.throws(() => parseConfig(withSonar("sonarqube: { url: 'https://user:secret@sonarqube.example.com' }", "")), /sonarqube\.url must be an https address/);
  assert.throws(() => parseConfig(withSonar("sonarqube: { url: sonarqube }", "")), /sonarqube\.url must be an address like/);
  assert.throws(() => parseConfig(withSonar("sonarqube: {}", "")), /sonarqube\.url must be a non-empty string/);
  assert.throws(() => parseConfig(withSonar("", ", sonarqube: orders")), /repos\[0\]\.sonarqube is set, but there is no sonarqube\.url/);
  assert.throws(() => parseConfig(withSonar("sonarqube: { url: 'https://sonarqube.example.com' }", ", sonarqube: 'orders api'")), /must be the project's key in SonarQube/);
});

test("chat: an interactive session waits 20 minutes for a message and lasts four hours at most, unless factory.yaml says otherwise", () => {
  const base = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n";
  assert.deepEqual(parseConfig(base).chat, { idleMinutes: 20, maxMinutes: 240, retro: true });
  assert.deepEqual(parseConfig(`${base}chat: { idleMinutes: 5, maxMinutes: 60 }\n`).chat, { idleMinutes: 5, maxMinutes: 60, retro: true });
  assert.throws(() => parseConfig(`${base}chat: { idleMinutes: 0 }\n`), /chat\.idleMinutes must be a whole number from 1 to 240/);
  assert.throws(() => parseConfig(`${base}chat: { idleMinutes: 30, maxMinutes: 10 }\n`), /chat\.maxMinutes must be a whole number from chat\.idleMinutes to 1440/);
});

test("config: sending a question to a work item from the board is off unless tickets.writeBack.questions asks for it", () => {
  const yaml = (writeBack: string) => `azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets${writeBack} }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n`;
  assert.equal(parseConfig(yaml("")).azureDevOps.tickets.writeBack, undefined);
  assert.equal(parseConfig(yaml(", writeBack: { merged: Done }")).azureDevOps.tickets.writeBack?.questions, false);
  assert.deepEqual(parseConfig(yaml(", writeBack: { comment: false, questions: true }")).azureDevOps.tickets.writeBack, { comment: false, questions: true });
  assert.throws(() => parseConfig(yaml(", writeBack: { questions: sometimes }")), /azureDevOps\.tickets\.writeBack\.questions/);
});

test("config: work items can be checked before they are built where checks are off, and tests first is a setting of its own", () => {
  const base = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n";
  assert.equal(parseConfig(base).sessions.testsFirst, false);
  assert.equal(parseConfig(`${base}sessions: { testsFirst: true }\n`).sessions.testsFirst, true);
  assert.throws(() => parseConfig(`${base}sessions: { testsFirst: sometimes }\n`), /sessions\.testsFirst/);
  assert.equal(parseConfig(`${base}plan: { workItems: unready }\n`).plan.workItems, "unready");
  assert.equal(parseConfig(`${base}plan: { workItems: always }\n`).plan.workItems, "always");
  assert.throws(() => parseConfig(`${base}plan: { workItems: maybe }\n`), /plan\.workItems must be "off", "unready" or "always"/);
});

test("chat: a conversation is read afterwards for what the factory was missing, unless factory.yaml says otherwise, and on the model it names", () => {
  const base = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n";
  assert.equal(parseConfig(base).chat.retro, true);
  assert.equal(parseConfig(base).chat.retroModel, undefined);
  assert.deepEqual(parseConfig(`${base}chat: { retro: false, retroModel: gpt-5-mini }\n`).chat, { idleMinutes: 20, maxMinutes: 240, retro: false, retroModel: "gpt-5-mini" });
  assert.throws(() => parseConfig(`${base}chat: { retro: perhaps }\n`), /chat\.retro/);
  assert.throws(() => parseConfig(`${base}chat: { retroModel: "not a model" }\n`), /chat\.retroModel must be a model id/);
});

test("azureDevOps.auth: a PAT unless factory.yaml asks for an Entra ID token", () => {
  const base = (auth: string) => `azureDevOps:\n  organization: https://dev.azure.com/contoso\n${auth}  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n`;
  assert.equal(parseConfig(base("")).azureDevOps.auth, "pat");
  assert.equal(parseConfig(base("  auth: entra\n")).azureDevOps.auth, "entra");
  assert.throws(() => parseConfig(base("  auth: oauth\n")), /azureDevOps\.auth must be pat or entra/);
});

const ADO = "azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: orders-api, project: Source A, repository: orders-api }]\n";

test("github: repositories on GitHub are listed beside those in Azure DevOps, each with its host", () => {
  const config = parseConfig(`${ADO}github:\n  repos:\n    - { id: web, owner: contoso, repository: web, defaultBranch: trunk }\n`);
  assert.deepEqual(allRepos(config).map((repo) => [repo.id, hostOf(repo), repo.project, repo.repository]), [["orders-api", "azure-devops", "Source A", "orders-api"], ["web", "github", "contoso", "web"]]);
  assert.equal(findRepo(config, "web")?.defaultBranch, "trunk");
  assert.deepEqual([config.github.url, config.github.apiUrl], ["https://github.com", "https://api.github.com"]);
  assert.equal(usesAzureDevOps(config), true);
  assert.equal(usesGitHub(config), true);
  // Without a github section nothing is on GitHub, and no token is asked for.
  assert.equal(usesGitHub(parseConfig(ADO)), false);
  assert.deepEqual(parseConfig(ADO).github.repos, []);
  assert.equal(hostOf(parseConfig(ADO).azureDevOps.repos[0]), "azure-devops");
});

test("github: a factory on GitHub alone has no Azure DevOps, so no work items and no feeds", () => {
  const config = parseConfig("github:\n  repos: [{ id: web, owner: contoso, repository: web }]\n");
  assert.equal(usesAzureDevOps(config), false);
  assert.equal(config.azureDevOps.organization, "");
  assert.deepEqual(config.azureDevOps.repos, []);
  assert.deepEqual(config.azureDevOps.feeds, []);
  assert.deepEqual(allRepos(config).map((repo) => repo.id), ["web"]);
});

test("github: a section is needed, and a repository in one of them", () => {
  assert.throws(() => parseConfig("sessions: { maxConcurrent: 1 }\n"), /needs an azureDevOps section, a github section, or both/);
  assert.throws(() => parseConfig("github: { repos: [] }\n"), /must list at least one repository, under github\.repos or azureDevOps\.repos/);
  assert.throws(() => parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: []\n"), /azureDevOps\.repos must list at least one repository/);
  // An id names one repository, whichever host it is on.
  assert.throws(() => parseConfig(`${ADO}github:\n  repos: [{ id: orders-api, owner: contoso, repository: orders-api }]\n`), /orders-api/);
});

test("github: a server of your own has its API under /api/v3 unless factory.yaml says where, and both are https", () => {
  const repos = "  repos: [{ id: web, owner: contoso, repository: web }]\n";
  const own = parseConfig(`github:\n  url: https://github.example.com/\n${repos}`).github;
  assert.deepEqual([own.url, own.apiUrl], ["https://github.example.com", "https://github.example.com/api/v3"]);
  assert.equal(parseConfig(`github:\n  url: https://github.example.com\n  apiUrl: https://api.github.example.com/\n${repos}`).github.apiUrl, "https://api.github.example.com");
  assert.throws(() => parseConfig(`github:\n  url: http://github.example.com\n${repos}`), /github\.url must be an https URL/);
  assert.throws(() => parseConfig(`github:\n  apiUrl: api.github.com\n${repos}`), /github\.apiUrl must be an https URL/);
});

test("github: a repository is named by its owner and its name, and nothing else", () => {
  const one = (repo: string) => () => parseConfig(`${ADO}github:\n  repos: [${repo}]\n`);
  assert.throws(one("{ id: web, project: contoso, repository: web }"), /github\.repos\[0\]\.project is for a repository in Azure DevOps: on GitHub, name its owner with owner/);
  assert.throws(one("{ id: web, owner: contoso/web, repository: web }"), /github\.repos\[0\]\.owner must be a GitHub user or organization name/);
  assert.throws(one("{ id: web, owner: contoso, repository: contoso/web }"), /github\.repos\[0\]\.repository must be the repository's name on GitHub/);
  assert.throws(one("{ id: web, owner: contoso, repository: '..' }"), /github\.repos\[0\]\.repository/);
  assert.throws(() => parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: web, owner: contoso, repository: web }]\n"), /azureDevOps\.repos\[0\]\.owner is for a repository on GitHub: list it under github\.repos/);
});

test("github ci: GitHub Actions unless the repository says its pipelines are in Azure DevOps, both, or none", () => {
  const ci = (rest: string, ado = ADO) => parseConfig(`${ado}github:\n  repos: [{ id: web, owner: contoso, repository: web${rest} }]\n`).github.repos[0]!;
  assert.deepEqual(ci("").ci, ["github-actions"]);
  assert.equal(ci("").pipelines, undefined);
  assert.deepEqual(ci(", ci: false").ci, []);
  assert.deepEqual(ci(", ci: azure-pipelines, pipelines: Platform").ci, ["azure-pipelines"]);
  assert.deepEqual(ci(", ci: azure-pipelines, pipelines: Platform").pipelines, { project: "Platform" });
  const both = ci(", ci: [github-actions, azure-pipelines], pipelines: { project: Platform }");
  assert.deepEqual([both.ci, both.pipelines], [["github-actions", "azure-pipelines"], { project: "Platform" }]);
  assert.throws(() => ci(", ci: jenkins"), /github\.repos\[0\]\.ci must be github-actions, azure-pipelines, a list of both, or false for none/);
  assert.throws(() => ci(", ci: azure-pipelines"), /github\.repos\[0\]\.pipelines must name the Azure DevOps project whose pipelines build this repository/);
  assert.throws(() => ci(", pipelines: Platform"), /github\.repos\[0\]\.pipelines goes with azure-pipelines in github\.repos\[0\]\.ci/);
  // The pipelines run in the organization of the azureDevOps section: without it there is nowhere to read them.
  assert.throws(() => ci(", ci: azure-pipelines, pipelines: Platform", ""), /github\.repos\[0\]\.ci has azure-pipelines, which needs the azureDevOps section/);
});

test("github: a repository alongside is on the host its entry names, and that host must be configured", () => {
  const withAlongside = (alongside: string, sections = ADO) => parseConfig(`${sections}github:\n  repos:\n    - { id: web, owner: contoso, repository: web, alongside: [${alongside}] }\n`).github.repos[0]!.alongside;
  assert.deepEqual(withAlongside("{ owner: contoso, repository: design-system, path: design }"), [{ project: "contoso", repository: "design-system", host: "github", branch: "main", path: "design" }]);
  const ado = withAlongside("{ project: Source A, repository: contracts, path: contracts }")[0]!;
  assert.equal("local" in ado ? "local" : hostOf(ado), "azure-devops");
  assert.throws(() => withAlongside("{ project: Source A, repository: contracts, path: contracts }", ""), /names a repository in Azure DevOps \(project\), which needs the azureDevOps section/);
  assert.throws(() => parseConfig("azureDevOps:\n  organization: https://dev.azure.com/contoso\n  repos: [{ id: a, project: P, repository: a, alongside: [{ owner: contoso, repository: web, path: web }] }]\n"), /names a repository on GitHub \(owner\), which needs the github section/);
});

test("config: git with GitHub goes over https unless github.git says ssh, and SSH goes to the host of github.url on port 22 unless told otherwise", () => {
  const repos = "  repos: [{ id: web, owner: contoso, repository: web }]\n";
  const plain = parseConfig(`github:\n${repos}`).github;
  assert.equal(plain.git, "https");
  assert.deepEqual(plain.ssh, { host: "github.com", port: 22 });
  const ssh = parseConfig(`github:\n  git: ssh\n${repos}`).github;
  assert.equal(ssh.git, "ssh");
  assert.deepEqual(ssh.ssh, { host: "github.com", port: 22 });
  // A server of your own, and GitHub's SSH on the https port.
  assert.deepEqual(parseConfig(`github:\n  url: https://github.example.invalid\n  git: ssh\n${repos}`).github.ssh, { host: "github.example.invalid", port: 22 });
  assert.deepEqual(parseConfig(`github:\n  git: ssh\n  ssh: { host: ssh.github.com, port: 443 }\n${repos}`).github.ssh, { host: "ssh.github.com", port: 443 });
});

test("config: github.git and github.ssh are checked, and name the key that is wrong", () => {
  const repos = "  repos: [{ id: web, owner: contoso, repository: web }]\n";
  assert.throws(() => parseConfig(`github:\n  git: scp\n${repos}`), /github\.git must be https or ssh, not "scp"/);
  assert.throws(() => parseConfig(`github:\n  ssh: { port: 443 }\n${repos}`), /github\.ssh is only read with github\.git: ssh/);
  assert.throws(() => parseConfig(`github:\n  git: ssh\n  ssh: { host: "-oProxyCommand=x" }\n${repos}`), /github\.ssh\.host must be a host name/);
  assert.throws(() => parseConfig(`github:\n  git: ssh\n  ssh: { host: "git@github.com" }\n${repos}`), /github\.ssh\.host must be a host name/);
  assert.throws(() => parseConfig(`github:\n  git: ssh\n  ssh: { port: 0 }\n${repos}`), /github\.ssh\.port must be a port number/);
  assert.throws(() => parseConfig(`github:\n  git: ssh\n  ssh: { port: "22" }\n${repos}`), /github\.ssh\.port must be a port number/);
});
