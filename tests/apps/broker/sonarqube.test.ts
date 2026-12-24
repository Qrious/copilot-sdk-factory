import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseConfig, signSessionToken, type Assignment } from "@cf/shared";
import type { SonarReport } from "@cf/shared/sonarqube";
import { brokerServer } from "../../../apps/broker/src/server.ts";
import { SonarError, sonarReport, sonarRule } from "../../../apps/broker/src/sonarqube.ts";

const SERVER = "https://sonarqube.example.com";

/** A stand-in for SonarQube's web API: what it was asked, and canned answers by path. */
function fake(answers: Record<string, (params: URLSearchParams) => unknown>) {
  const asked: Array<{ path: string; params: Record<string, string>; authorization: string; redirect: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), authorization: String((init?.headers as Record<string, string>).authorization), redirect: init?.redirect });
    const answer = answers[url.pathname];
    if (!answer) return new Response("{}", { status: 404 });
    const body = answer(url.searchParams);
    return typeof body === "number" ? new Response("no", { status: body }) : new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { asked, fetchImpl };
}

const issue = (n: number, extra: Record<string, unknown> = {}) => ({ key: `k${n}`, rule: "csharpsquid:S1481", severity: "MINOR", type: "CODE_SMELL", project: "orders", component: `orders:src/File${n}.cs`, line: n, message: `Remove the unused local variable 'x${n}'.`, effort: "5min", ...extra });

test("a pull request's report: its issues, the gate's failing conditions, hotspots and the analysed commit", async () => {
  const { asked, fetchImpl } = fake({
    "/api/issues/search": () => ({ paging: { pageIndex: 1, pageSize: 500, total: 3 }, issues: [issue(1), issue(2, { component: "orders", line: undefined, assignee: "someone" }), issue(3, { project: "another-project" })] }),
    "/api/qualitygates/project_status": () => ({ projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "41.2" }, { status: "OK", metricKey: "new_bugs" }] } }),
    "/api/hotspots/search": () => ({ hotspots: [{ key: "h1", ruleKey: "csharpsquid:S2068", vulnerabilityProbability: "HIGH", securityCategory: "auth", component: "orders:src/Login.cs", line: 12, message: "Review this hard-coded credential." }] }),
    "/api/project_pull_requests/list": () => ({ pullRequests: [{ key: "8" }, { key: "7", analysisDate: "2026-01-02T03:04:05+0000", commit: { sha: "0123456789abcdef0123456789abcdef01234567" } }] }),
  });
  const report = await sonarReport(SERVER, "not-a-real-token", "orders", 7, fetchImpl);
  assert.deepEqual(report, {
    project: "orders", pullRequest: 7,
    analysis: { at: "2026-01-02T03:04:05+0000", commit: "0123456789abcdef0123456789abcdef01234567" },
    gate: { status: "ERROR", failing: [{ metric: "new_coverage", actual: "41.2", comparator: "LT", threshold: "80" }] },
    total: 3,
    // Only what a session needs: no assignee or author. An issue of another project is not passed on.
    issues: [
      { key: "k1", rule: "csharpsquid:S1481", severity: "MINOR", type: "CODE_SMELL", file: "src/File1.cs", line: 1, message: "Remove the unused local variable 'x1'.", effort: "5min" },
      { key: "k2", rule: "csharpsquid:S1481", severity: "MINOR", type: "CODE_SMELL", file: "", message: "Remove the unused local variable 'x2'.", effort: "5min" },
    ],
    hotspots: [{ key: "h1", rule: "csharpsquid:S2068", probability: "HIGH", category: "auth", file: "src/Login.cs", line: 12, message: "Review this hard-coded credential." }],
  } satisfies SonarReport);
  // Asked for this project and this pull request, open issues only, with the token as basic authentication, and never following a redirect.
  assert.deepEqual(asked[0]!.params, { componentKeys: "orders", pullRequest: "7", resolved: "false", ps: "500", p: "1" });
  assert.deepEqual(asked[1]!.params, { projectKey: "orders", pullRequest: "7" });
  for (const call of asked) {
    assert.equal(call.authorization, `Basic ${Buffer.from("not-a-real-token:").toString("base64")}`);
    assert.equal(call.redirect, "error");
  }
});

test("many issues are read page by page, up to 2000", async () => {
  const { asked, fetchImpl } = fake({
    "/api/issues/search": (params) => ({ paging: { total: 2600 }, issues: Array.from({ length: 500 }, (_, i) => issue((Number(params.get("p")) - 1) * 500 + i + 1)) }),
    "/api/qualitygates/project_status": () => ({ projectStatus: { status: "OK" } }),
  });
  const report = await sonarReport(SERVER, "t", "orders", 7, fetchImpl);
  assert.equal(report.issues.length, 2000);
  assert.equal(report.total, 2600);
  assert.equal(asked.filter((call) => call.path === "/api/issues/search").length, 4);
  // A server without hotspots or the pull request list still gives the issues.
  assert.deepEqual(report.hotspots, []);
  assert.equal(report.analysis, undefined);
  assert.deepEqual(report.gate, { status: "OK", failing: [] });
});

test("what SonarQube refuses or does not know is said in words a person can act on", async () => {
  const refused = fake({ "/api/issues/search": () => 401 });
  await assert.rejects(sonarReport(SERVER, "t", "orders", 7, refused.fetchImpl), (e: SonarError) => e.status === 502 && /refused the factory's token/.test(e.message) && !e.message.includes("t:"));
  const unknown = fake({});
  await assert.rejects(sonarReport(SERVER, "t", "orders", 7, unknown.fetchImpl), (e: SonarError) => e.status === 404 && /only after its pipeline has analysed it/.test(e.message));
  const down = (async () => { throw new Error("connect ECONNREFUSED 10.0.0.1"); }) as unknown as typeof fetch;
  await assert.rejects(sonarReport(SERVER, "t", "orders", 7, down), (e: SonarError) => /could not be reached/.test(e.message) && !e.message.includes("10.0.0.1"));
});

test("a rule's description comes as plain text", async () => {
  const { fetchImpl } = fake({ "/api/rules/show": () => ({ rule: { key: "csharpsquid:S1481", name: "Unused local variables should be removed", severity: "MINOR", type: "CODE_SMELL", descriptionSections: [{ key: "root_cause", content: "<p>An unused variable is <b>dead</b> code.</p><script>alert(1)</script>" }, { key: "how_to_fix", content: "<ul><li>Remove it &amp; rebuild</li></ul>" }] } }) });
  assert.deepEqual(await sonarRule(SERVER, "t", "csharpsquid:S1481", fetchImpl), { key: "csharpsquid:S1481", name: "Unused local variables should be removed", severity: "MINOR", type: "CODE_SMELL", description: "An unused variable is dead code.\n\n- Remove it & rebuild" });
});

// The routes a session reaches.
const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos:
    - { id: orders-api, project: Source A, repository: orders-api, sonarqube: orders }
    - { id: plain, project: Source A, repository: plain }
sonarqube: { url: "${SERVER}/" }
`);

let api: Server;
let broker: Server;
let bare: Server;
let base = "";
let bareBase = "";
let goalPr: number | undefined = 7;
const asked: Array<{ server: string; token: string; project: string; pr: number }> = [];
const builds: Array<{ repo: string; pat: string; pr: number; running: boolean }> = [];

before(async () => {
  api = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.includes("/instructions/")) return void res.end(JSON.stringify({ instructions: [] }));
    if (req.url?.includes("/catalog/")) return void res.end(JSON.stringify({ skills: [], mcpServers: [] }));
    const repoId = req.url?.endsWith("/g2") ? "plain" : "orders-api";
    res.end(JSON.stringify({ id: "g1", title: "Fix the SonarQube issues", description: "", tier: "routine", repoId, branch: repoId === "plain" ? "feature/none" : "feature/export", sameBranch: true, ...(goalPr !== undefined ? { prId: goalPr } : {}), session: 1 }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const options = { config, signingKey: "key", internalKey: "internal", adoPat: "not-a-real-pat", copilotToken: "not-a-real-token", apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}` };
  broker = brokerServer({
    ...options, sonarToken: "sonar-secret",
    findPullRequest: async (_org, _repo, _pat, branch) => (branch === "feature/export" ? { id: 12, url: "https://dev.azure.com/contoso/_git/orders-api/pullrequest/12", targetBranch: "main" } : undefined),
    sonar: async (server, token, project, pr) => {
      asked.push({ server, token, project, pr });
      if (pr === 99) throw new SonarError(404, "SonarQube does not know pull request 99 of project orders.");
      return { project, pullRequest: pr, gate: { status: "OK", failing: [] }, total: 0, issues: [], hotspots: [] };
    },
    sonarRule: async (_server, _token, key) => ({ key, name: "A rule", description: "Text." }),
    builds: async (_org, repo, pat, pr, detail) => {
      builds.push({ repo: repo.id, pat, pr, running: detail?.running === true });
      if (pr === 99) throw new Error("Azure DevOps did not return the builds of pull request 99 (403): no access");
      return [{ id: 31, name: "pr-validation", result: "failed", failures: [{ task: "Run tests", messages: ["ExportTests failed"], log: "the end" }] }];
    },
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
  bare = brokerServer(options);
  await new Promise<void>((resolve) => bare.listen(0, "127.0.0.1", resolve));
  bareBase = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
});

after(() => {
  api.close();
  broker.close();
  bare.close();
});

const auth = (goalId = "g1", repoId = "orders-api", extra: Record<string, unknown> = {}) => ({ authorization: `Bearer ${signSessionToken({ goalId, repoId, session: 1, exp: Math.floor(Date.now() / 1000) + 60, ...extra }, "key")}` });

test("a session gets SonarQube's report for its own repository's project and its own pull request, and never the token", async () => {
  goalPr = 7;
  const response = await fetch(`${base}/session/sonarqube?pullRequest=99&project=another`, { headers: auth() });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal((JSON.parse(text) as SonarReport).pullRequest, 7);
  assert.ok(!text.includes("sonar-secret"));
  // What a session puts in the address changes nothing: the project is the repository's, the pull request the goal's.
  assert.deepEqual(asked.at(-1), { server: SERVER, token: "sonar-secret", project: "orders", pr: 7 });
  // A goal without a pull request of its own: the open one of its branch.
  goalPr = undefined;
  assert.equal(((await (await fetch(`${base}/session/sonarqube`, { headers: auth() })).json()) as SonarReport).pullRequest, 12);
  // A review session may read it too; without a token of the factory's, nobody does.
  assert.equal((await fetch(`${base}/session/sonarqube`, { headers: auth("g1", "orders-api", { review: true }) })).status, 200);
  assert.equal((await fetch(`${base}/session/sonarqube`)).status, 401);
  goalPr = 7;
});

test("the assignment says a session can ask SonarQube only when the repository has a project and the factory a token", async () => {
  const assignment = async (from: string, goalId = "g1", repoId = "orders-api") => (await (await fetch(`${from}/session`, { headers: auth(goalId, repoId) })).json()) as Assignment;
  assert.equal((await assignment(base)).sonarqube, true);
  assert.equal((await assignment(base, "g2", "plain")).sonarqube, undefined);
  assert.equal((await assignment(bareBase)).sonarqube, undefined);
});

test("what is not set up, and what SonarQube says no to, is told to the session in words", async () => {
  const say = async (from: string, path: string, goalId = "g1", repoId = "orders-api") => {
    const response = await fetch(`${from}${path}`, { headers: auth(goalId, repoId) });
    return { status: response.status, error: String(((await response.json()) as { error?: string }).error) };
  };
  assert.match((await say(base, "/session/sonarqube", "g2", "plain")).error, /not set up for plain/);
  const noToken = await say(bareBase, "/session/sonarqube");
  assert.equal(noToken.status, 404);
  assert.match(noToken.error, /no SonarQube token/);
  goalPr = 99;
  const unknown = await say(base, "/session/sonarqube");
  assert.equal(unknown.status, 404);
  assert.match(unknown.error, /does not know pull request 99/);
  goalPr = 7;
  assert.equal((await say(base, "/session/sonarqube/rule?key=csharpsquid:S1481")).status, 200);
  assert.equal((await say(base, "/session/sonarqube/rule?key=../../api/users")).status, 400);
});

test("a session gets the builds of its own pull request, running ones too, and never names the pull request", async () => {
  goalPr = 7;
  builds.length = 0;
  const response = await fetch(`${base}/session/builds?pullRequest=99&repo=plain`, { headers: auth() });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), { pullRequest: 7, builds: [{ id: 31, name: "pr-validation", result: "failed", failures: [{ task: "Run tests", messages: ["ExportTests failed"], log: "the end" }] }] });
  assert.deepEqual(builds, [{ repo: "orders-api", pat: "not-a-real-pat", pr: 7, running: true }]);
  assert.ok(!text.includes("not-a-real-pat"));
  assert.equal((await fetch(`${base}/session/builds`)).status, 401);
  assert.equal((await fetch(`${base}/session/builds`, { method: "POST", headers: auth() })).status, 404);
});

test("builds: the open pull request of the goal's branch when the goal has none yet, and plain words when there is none or Azure DevOps refuses", async () => {
  goalPr = undefined;
  builds.length = 0;
  assert.equal((await fetch(`${base}/session/builds`, { headers: auth() })).status, 200);
  assert.equal(builds[0]!.pr, 12);
  const none = await fetch(`${base}/session/builds`, { headers: auth("g2", "plain") });
  assert.equal(none.status, 409);
  assert.match(((await none.json()) as { error: string }).error, /has no open pull request yet/);
  goalPr = 99;
  const refused = await fetch(`${base}/session/builds`, { headers: auth() });
  assert.equal(refused.status, 502);
  assert.match(((await refused.json()) as { error: string }).error, /did not return the builds of pull request 99 \(403\)/);
  goalPr = 7;
});
