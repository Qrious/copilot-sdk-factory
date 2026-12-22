import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { RepoConfig } from "@cf/shared";
import { getPullRequestBuilds, getPullRequestComments, getPullRequestFeedback, updateWorkItem } from "../../../apps/broker/src/ado.ts";

const repo = { id: "orders-api", project: "Source A", repository: "orders-api" } as RepoConfig;
const org = "https://dev.azure.com/contoso";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers by the first route whose text is in the address, and keeps what was asked. */
function answer(routes: Array<[string, unknown, number?]>): Array<{ url: string; init: RequestInit }> {
  const asked: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    asked.push({ url, init });
    const route = routes.find(([part]) => url.includes(part));
    if (!route) return new Response("not found", { status: 404 });
    return new Response(typeof route[1] === "string" ? route[1] : JSON.stringify(route[1]), { status: route[2] ?? 200 });
  }) as typeof fetch;
  return asked;
}

test("pull request comments: people's words on open threads, with where they were left; not system notes, closed threads or the factory's own", async () => {
  const asked = answer([["/pullrequests/7/threads", { value: [
    { id: 1, status: "active", threadContext: { filePath: "/src/export.ts", rightFileStart: { line: 12 } }, comments: [
      { id: 1, content: "Rename `rows`.", commentType: "text", author: { displayName: "Robin" }, publishedDate: "2026-01-05T10:00:00Z" },
      { id: 2, content: "Agreed.", commentType: "text", author: { displayName: "Kim" } },
    ] },
    { id: 2, status: "active", comments: [{ id: 1, content: "Robin voted 10", commentType: "system" }] },
    { id: 3, status: "fixed", comments: [{ id: 1, content: "Already done.", commentType: "text" }] },
    { id: 4, status: "closed", comments: [{ id: 1, content: "**Factory review, round 1: passed**", commentType: "text" }] },
    { id: 5, comments: [{ id: 1, content: "A general remark.", commentType: "text", author: { displayName: "Kim" } }, { id: 2, content: "gone", isDeleted: true }] },
    { id: 6, status: "active", isDeleted: true, comments: [{ id: 1, content: "deleted thread" }] },
  ] }]]);
  const comments = await getPullRequestComments(org, repo, "pat", 7);
  assert.deepEqual(comments, [
    { id: "1:1", author: "Robin", text: "Rename `rows`.", file: "src/export.ts", line: 12, at: "2026-01-05T10:00:00Z" },
    { id: "1:2", author: "Kim", text: "Agreed.", file: "src/export.ts", line: 12 },
    { id: "5:1", author: "Kim", text: "A general remark." },
  ]);
  assert.match(asked[0]!.url, /^https:\/\/dev\.azure\.com\/contoso\/Source%20A\/_apis\/git\/repositories\/orders-api\/pullrequests\/7\/threads/);
  assert.equal(asked[0]!.init.redirect, "error", "the request carries the PAT and follows no redirect");
});

test("pull request builds: the newest finished build of each pipeline, and for a failed one its failed steps, errors and the end of the log", async () => {
  const asked = answer([
    ["/builds/31/timeline", { records: [
      { type: "Task", name: "Restore", result: "succeeded" },
      { type: "Task", name: "Run tests", result: "failed", log: { id: 9 }, issues: [{ type: "error", message: "ExportTests failed" }, { type: "warning", message: "slow" }] },
      { type: "Job", name: "Build", result: "failed" },
    ] }],
    ["/builds/31/logs/9", Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n")],
    ["/_apis/build/builds?", { value: [
      { id: 33, status: "inProgress", definition: { id: 3, name: "slow-checks" } },
      { id: 31, status: "completed", result: "failed", definition: { id: 1, name: "pr-validation" }, triggerInfo: { "pr.sourceSha": "c1" }, _links: { web: { href: "https://dev.azure.com/contoso/b/31" } } },
      { id: 30, status: "completed", result: "succeeded", definition: { id: 1, name: "pr-validation" } },
      { id: 29, status: "completed", result: "succeeded", definition: { id: 2, name: "lint" } },
    ] }],
  ]);
  const builds = await getPullRequestBuilds(org, repo, "pat", 7);
  assert.deepEqual(builds.map((b) => [b.id, b.result]), [[31, "failed"], [29, "succeeded"]]);
  const failed = builds[0]!;
  assert.equal(failed.commit, "c1");
  assert.equal(failed.name, "pr-validation");
  assert.deepEqual(failed.failures.map((f) => [f.task, f.messages]), [["Run tests", ["ExportTests failed"]]]);
  assert.match(failed.failures[0]!.log!, /^line 121\n/);
  assert.match(failed.failures[0]!.log!, /line 200$/);
  assert.match(asked[0]!.url, /branchName=refs%2Fpull%2F7%2Fmerge/);
});

test("pull request feedback: what cannot be read is said, and does not hide the rest; what was not asked for is not fetched", async () => {
  const asked = answer([["/threads", { value: [{ id: 1, comments: [{ id: 1, content: "Hello" }] }] }], ["/_apis/build/builds?", "no access", 403]]);
  const both = await getPullRequestFeedback(org, repo, "pat", 7, { builds: true, comments: true });
  assert.equal(both.feedback.comments.length, 1);
  assert.deepEqual(both.feedback.builds, []);
  assert.match(both.problems[0]!, /did not return the builds of pull request 7 \(403\)/);
  asked.length = 0;
  await getPullRequestFeedback(org, repo, "pat", 7, { builds: false, comments: true });
  assert.ok(asked.every((a) => !a.url.includes("/build/")));
});

test("write-back: a state and a comment go to the work item as one JSON patch, the comment escaped; a refusal is said in Azure DevOps's words", async () => {
  const asked = answer([["/_apis/wit/workitems/104", { id: 104 }]]);
  await updateWorkItem(org, "not-a-real-pat", 104, { state: "Done", comment: "Merged: <b>https://dev.azure.com/pr/1</b> & more" });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.url, "https://dev.azure.com/contoso/_apis/wit/workitems/104?api-version=7.1");
  assert.equal(asked[0]!.init.method, "PATCH");
  assert.equal(asked[0]!.init.redirect, "error", "the PAT goes to no other host");
  assert.equal((asked[0]!.init.headers as Record<string, string>)["content-type"], "application/json-patch+json");
  assert.deepEqual(JSON.parse(String(asked[0]!.init.body)), [
    { op: "add", path: "/fields/System.State", value: "Done" },
    { op: "add", path: "/fields/System.History", value: "Merged: &lt;b&gt;https://dev.azure.com/pr/1&lt;/b&gt; &amp; more" },
  ]);
  await updateWorkItem(org, "not-a-real-pat", 104, {});
  assert.equal(asked.length, 1, "nothing to write, nothing asked");
  answer([["/_apis/wit/workitems/104", { message: "TF401320: Rule Error for field State." }, 400]]);
  await assert.rejects(updateWorkItem(org, "not-a-real-pat", 104, { state: "Nope" }), /did not update work item 104 \(400\): TF401320/);
  answer([["/_apis/wit/workitems/104", "<html>Sign in</html>", 203]]);
  await assert.rejects(updateWorkItem(org, "not-a-real-pat", 104, { state: "Done" }), /rejected the access token/);
});
