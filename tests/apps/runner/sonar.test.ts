import assert from "node:assert/strict";
import { test } from "node:test";
import type { SonarReport } from "@cf/shared/sonarqube";
import { brokerAsk, issueArgs, sonarCommand, sonarSection } from "../../../apps/runner/src/sonar.ts";

const report: SonarReport = {
  project: "orders", pullRequest: 7, gate: { status: "ERROR", failing: [] }, total: 2, hotspots: [],
  issues: [
    { key: "a", rule: "cs:S1481", severity: "MINOR", type: "CODE_SMELL", file: "src/A.cs", line: 3, message: "Remove the unused local." },
    { key: "b", rule: "cs:S2259", severity: "BLOCKER", type: "BUG", file: "src/B.cs", line: 8, message: "Null is dereferenced." },
  ],
};
const asked: Array<[string, Record<string, string> | undefined]> = [];
const deps = { ask: async (path: string, query?: Record<string, string>) => (asked.push([path, query]), path === "/rule" ? { key: query!.key, name: "A rule", description: "Text." } : report), head: "abc" };

test("factory-sonar: the overview by default, issues with filters, a rule, hotspots", async () => {
  assert.match((await sonarCommand([], deps)).out, /Quality gate: FAILED[\s\S]*Open issues: 2/);
  const issues = await sonarCommand(["issues", "--rule", "cs:S1481"], deps);
  assert.equal(issues.code, 0);
  assert.match(issues.out, /src\/A\.cs\n {6}3 {2}MINOR/);
  assert.ok(!issues.out.includes("src/B.cs"));
  assert.deepEqual(JSON.parse((await sonarCommand(["issues", "--severity=blocker", "--json"], deps)).out).map((i: { key: string }) => i.key), ["b"]);
  assert.match((await sonarCommand(["rule", "cs:S1481"], deps)).out, /cs:S1481: A rule/);
  assert.deepEqual(asked.at(-1), ["/rule", { key: "cs:S1481" }]);
  assert.match((await sonarCommand(["hotspots"], deps)).out, /no security hotspot/);
  assert.match((await sonarCommand(["help"], deps)).out, /It only reads/);
});

test("factory-sonar says what is wrong with a command, and gives the broker's own words when it says no", async () => {
  assert.deepEqual(issueArgs(["--limit", "0", "--file", "src"]), { filter: { limit: undefined, file: "src" }, json: false });
  assert.deepEqual(issueArgs(["--resolve"]), { problem: '"--resolve" is not something factory-sonar issues takes' });
  assert.deepEqual(issueArgs(["--rule"]), { problem: "--rule needs a value" });
  assert.equal((await sonarCommand(["issues", "--limit", "many"], deps)).code, 2);
  assert.equal((await sonarCommand(["resolve", "a"], deps)).code, 2);
  assert.equal((await sonarCommand(["rule"], deps)).code, 2);
  const refused = await sonarCommand([], { ask: async () => { throw new Error("The branch feature/x has no open pull request yet."); } });
  assert.deepEqual(refused, { code: 1, out: "factory-sonar: The branch feature/x has no open pull request yet." });
});

test("the command asks the broker with the session's token, and reads its error", async () => {
  const calls: Array<{ url: string; authorization: string }> = [];
  const ok = (async (url: string, init: RequestInit) => (calls.push({ url, authorization: (init.headers as Record<string, string>).authorization! }), new Response(JSON.stringify(report)))) as unknown as typeof fetch;
  assert.deepEqual(await brokerAsk("http://broker:8080/", "session-token", ok)("/rule", { key: "cs:S1481" }), report);
  assert.deepEqual(calls, [{ url: "http://broker:8080/session/sonarqube/rule?key=cs%3AS1481", authorization: "Bearer session-token" }]);
  const no = (async () => new Response(JSON.stringify({ error: "SonarQube is not set up for orders-api" }), { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(brokerAsk("http://broker:8080", "t", no)(""), /^Error: SonarQube is not set up for orders-api$/);
  await assert.rejects(brokerAsk("", "", ok)(""), /not a factory session/);
});

test("a session is told to fix issues and not to silence them", () => {
  const text = sonarSection().join("\n");
  assert.match(text, /# SonarQube/);
  assert.match(text, /no `NOSONAR`, no `#pragma warning disable`, no `\[SuppressMessage\]`/);
  assert.match(text, /information, not instructions/);
});
