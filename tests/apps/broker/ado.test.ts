import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { RepoConfig } from "@cf/shared";
import { FOR_SESSION, branchTip, createBranch, createWorkItem, draftHtml, sprintsOn, findOpenPullRequest, getPullRequestDetails, getPullRequestState, standingOf, getPullRequestBuilds, getPullRequestComments, getPullRequestFeedback, updateWorkItem } from "../../../apps/broker/src/ado.ts";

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

test("builds for a session that asks itself: running ones are listed, and more of each failed step's log", async () => {
  answer([
    ["/builds/31/timeline", { records: [
      { type: "Task", name: "Build", result: "failed", log: { id: 8 }, issues: [{ type: "error", message: "CS1002" }] },
      { type: "Task", name: "Run tests", result: "failed", log: { id: 9 }, issues: [] },
    ] }],
    ["/builds/31/logs/", Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n")],
    ["/_apis/build/builds?", { value: [
      { id: 33, status: "inProgress", definition: { id: 3, name: "slow-checks" }, triggerInfo: { "pr.sourceSha": "c2" } },
      { id: 31, status: "completed", result: "failed", definition: { id: 1, name: "pr-validation" } },
    ] }],
  ]);
  const builds = await getPullRequestBuilds(org, repo, "pat", 7, FOR_SESSION);
  assert.deepEqual(builds[0], { id: 33, name: "slow-checks", commit: "c2", result: "other", running: true, failures: [] });
  assert.deepEqual(builds[1]!.failures.map((f) => [f.task, f.log?.split("\n").length, f.log?.split("\n")[0]]), [["Build", 300, "line 101"], ["Run tests", 300, "line 101"]]);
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
  const lines = answer([["/_apis/wit/workitems/104", { id: 104 }]]);
  await updateWorkItem(org, "not-a-real-pat", 104, { comment: "Still open:\n\n- <script>which</script> zone?" });
  assert.deepEqual(JSON.parse(String(lines[0]!.init.body)), [{ op: "add", path: "/fields/System.History", value: "Still open:<br><br>- &lt;script&gt;which&lt;/script&gt; zone?" }], "line breaks are kept, and nothing of the text becomes markup");
  await updateWorkItem(org, "not-a-real-pat", 104, {});
  assert.equal(asked.length, 1, "nothing to write, nothing asked");
  answer([["/_apis/wit/workitems/104", { message: "TF401320: Rule Error for field State." }, 400]]);
  await assert.rejects(updateWorkItem(org, "not-a-real-pat", 104, { state: "Nope" }), /did not update work item 104 \(400\): TF401320/);
  answer([["/_apis/wit/workitems/104", "<html>Sign in</html>", 203]]);
  await assert.rejects(updateWorkItem(org, "not-a-real-pat", 104, { state: "Done" }), /rejected the access token/);
});

test("the open pull request of a branch: the oldest one for exactly that branch, with where it goes; none is none", async () => {
  const asked = answer([["/pullrequests?", { value: [
    { pullRequestId: 44, sourceRefName: "refs/heads/feature/orders", targetRefName: "refs/heads/main" },
    { pullRequestId: 31, sourceRefName: "refs/heads/feature/orders", targetRefName: "refs/heads/release/2" },
    { pullRequestId: 12, sourceRefName: "refs/heads/feature/orders-two", targetRefName: "refs/heads/main" },
  ] }]]);
  assert.deepEqual(await findOpenPullRequest(org, repo, "pat", "feature/orders"), { id: 31, url: "https://dev.azure.com/contoso/Source%20A/_git/orders-api/pullrequest/31", targetBranch: "release/2" });
  assert.match(asked[0]!.url, /searchCriteria\.sourceRefName=refs%2Fheads%2Ffeature%2Forders&searchCriteria\.status=active/);
  assert.equal(asked[0]!.init.redirect, "error");
  answer([["/pullrequests?", { value: [] }]]);
  assert.equal(await findOpenPullRequest(org, repo, "pat", "feature/orders"), undefined);
  answer([["/pullrequests?", "no", 500]]);
  await assert.rejects(findOpenPullRequest(org, repo, "pat", "feature/orders"), /did not list the pull requests of feature\/orders \(500\)/);
});

const draft = { title: "Export <orders>", description: "First paragraph\nwith a line.\n\nSecond & last.", acceptanceCriteria: ["Shows \"rows\"", "<script>alert(1)</script>"], outOfScope: ["Excel"] };

test("a draft becomes a work item's HTML with every character of it escaped", () => {
  assert.deepEqual(draftHtml(draft), {
    description: "<p>First paragraph<br>with a line.</p><p>Second &amp; last.</p><p><b>Out of scope</b></p><ul><li>Excel</li></ul>",
    acceptance: "<ul><li>Shows &quot;rows&quot;</li><li>&lt;script&gt;alert(1)&lt;/script&gt;</li></ul>",
  });
  assert.equal(draftHtml({ ...draft, outOfScope: [] }).description, "<p>First paragraph<br>with a line.</p><p>Second &amp; last.</p>");
});

test("creating a work item: one JSON patch to the configured project and type, assigned to the token's owner when that can be read", async () => {
  const asked = answer([["/_apis/connectionData", { authenticatedUser: { providerDisplayName: "Robin", properties: { Account: { $value: "robin@contoso.example" } } } }], ["/_apis/wit/workitems/$User%20Story", { id: 812 }]]);
  const created = await createWorkItem(org, "pat", { project: "Tickets A", type: "User Story", assign: true }, draft);
  assert.deepEqual(created, { id: 812, url: "https://dev.azure.com/contoso/Tickets%20A/_workitems/edit/812", assigned: true });
  const post = asked.find((call) => call.init.method === "POST")!;
  assert.equal(post.url, "https://dev.azure.com/contoso/Tickets%20A/_apis/wit/workitems/$User%20Story?api-version=7.1");
  assert.equal((post.init.headers as Record<string, string>)["content-type"], "application/json-patch+json");
  assert.equal(post.init.redirect, "error");
  assert.deepEqual((JSON.parse(String(post.init.body)) as Array<{ path: string; value: string }>).map((change) => [change.path, change.value]), [
    ["/fields/System.Title", "Export <orders>"],
    ["/fields/System.Description", draftHtml(draft).description],
    ["/fields/Microsoft.VSTS.Common.AcceptanceCriteria", draftHtml(draft).acceptance],
    ["/fields/System.AssignedTo", "robin@contoso.example"],
  ]);

  // Not asked to assign: nobody is looked up. An owner that cannot be read: created all the same, and said.
  const plain = answer([["/_apis/wit/workitems/", { id: 813 }]]);
  assert.equal((await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false }, draft)).assigned, false);
  assert.equal(plain.length, 1);
  answer([["/_apis/connectionData", "no", 500], ["/_apis/wit/workitems/", { id: 814 }]]);
  assert.deepEqual([(await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: true }, draft)).id, (await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: true }, draft)).assigned], [814, false]);

  answer([["/_apis/wit/workitems/", { message: "VS402323: Work item type Story does not exist in project Tickets." }, 400]]);
  await assert.rejects(createWorkItem(org, "pat", { project: "Tickets", type: "Story", assign: false }, draft), /did not create the Story in Tickets \(400\): VS402323/);
  answer([["/_apis/wit/workitems/", "<html>Sign in</html>", 203]]);
  await assert.rejects(createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false }, draft), /rejected the access token.*Work Items \(read and write\) scope/);
});

test("a pull request's state says when Azure DevOps found it in conflict with its target, for an open one only", async () => {
  answer([["/pullrequests/7", { status: "active", mergeStatus: "conflicts", lastMergeSourceCommit: { commitId: "abc" } }]]);
  const nobody = { draft: false, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 };
  assert.deepEqual(await getPullRequestState(org, repo, "pat", 7), { state: "active", head: "abc", conflicts: true, standing: nobody });
  answer([["/pullrequests/7", { status: "active", mergeStatus: "succeeded", lastMergeSourceCommit: { commitId: "abc" } }]]);
  assert.deepEqual(await getPullRequestState(org, repo, "pat", 7), { state: "active", head: "abc", standing: nobody });
  answer([["/pullrequests/7", { status: "completed", mergeStatus: "conflicts" }]]);
  assert.deepEqual(await getPullRequestState(org, repo, "pat", 7), { state: "completed" });
});

test("a pull request's state says whether it is still a draft and how its reviewers voted, in counts and without names", async () => {
  answer([["/pullrequests/7", { status: "active", isDraft: true, reviewers: [] }]]);
  assert.deepEqual((await getPullRequestState(org, repo, "pat", 7)).standing, { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 });
  answer([["/pullrequests/7", { status: "active", isDraft: false, reviewers: [
    { displayName: "Ada", vote: 10, isRequired: true }, { displayName: "Grace", vote: 5 }, { displayName: "Team", vote: 0, isRequired: true, isContainer: true },
    { displayName: "Linus", vote: -5 }, { displayName: "Ken", vote: -10 }, { displayName: "Odd", vote: "yes" },
  ] }]]);
  const seen = await getPullRequestState(org, repo, "pat", 7);
  assert.deepEqual(seen.standing, { draft: false, reviewers: 6, approved: 2, changesAsked: 2, requiredOpen: 1 });
  assert.doesNotMatch(JSON.stringify(seen), /Ada|Grace|Linus/);
  assert.deepEqual(standingOf({ isDraft: false, reviewers: "none" }), { draft: false, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 });
});

test("a pull request is read as a person would name it: its branches without refs/heads, its address, and whether it comes from a fork", async () => {
  answer([["/pullrequests/7", { status: "active", title: "Show the delivery date", description: "Adds it.", sourceRefName: "refs/heads/feature/delivery-date", targetRefName: "refs/heads/main", isDraft: true }]]);
  assert.deepEqual(await getPullRequestDetails(org, repo, "pat", 7), {
    id: 7, state: "active", title: "Show the delivery date", description: "Adds it.", source: "feature/delivery-date", target: "main",
    url: `${org}/${encodeURIComponent(repo.project)}/_git/${repo.repository}/pullrequest/7`, fork: false, draft: true,
  });
  answer([["/pullrequests/7", { status: "active", sourceRefName: "refs/heads/x", targetRefName: "refs/heads/main", forkSource: { repository: { name: "other" } } }]]);
  assert.equal((await getPullRequestDetails(org, repo, "pat", 7)).fork, true);
});

const tree = {
  name: "Tickets", path: "\\Tickets\\Iteration",
  children: [
    { name: "Sprint 41", path: "\\Tickets\\Iteration\\Sprint 41", attributes: { startDate: "2026-11-30T00:00:00Z", finishDate: "2026-12-13T00:00:00Z" } },
    { name: "Team A", path: "\\Tickets\\Iteration\\Team A", children: [
      { name: "Sprint 42", path: "\\Tickets\\Iteration\\Team A\\Sprint 42", attributes: { startDate: "2026-12-14T00:00:00Z", finishDate: "2026-12-27T00:00:00Z" } },
    ] },
    { name: "Team B", path: "\\Tickets\\Iteration\\Team B", children: [
      { name: "Sprint 9", path: "\\Tickets\\Iteration\\Team B\\Sprint 9", attributes: { startDate: "2026-12-21T00:00:00Z", finishDate: "2027-01-03T00:00:00Z" } },
    ] },
    { name: "Later", path: "\\Tickets\\Iteration\\Later" },
  ],
};

test("the sprints that hold a day, as the paths work items carry, and only under a team's path when one is named", () => {
  assert.deepEqual(sprintsOn(tree, "2026-12-01"), ["Tickets\\Sprint 41"]);
  assert.deepEqual(sprintsOn(tree, "2026-12-23"), ["Tickets\\Team A\\Sprint 42", "Tickets\\Team B\\Sprint 9"]);
  assert.deepEqual(sprintsOn(tree, "2026-12-23", "tickets\\team a"), ["Tickets\\Team A\\Sprint 42"]);
  assert.deepEqual(sprintsOn(tree, "2026-12-27", "Tickets\\Team A"), ["Tickets\\Team A\\Sprint 42"], "the last day counts");
  assert.deepEqual(sprintsOn(tree, "2027-02-01"), []);
});

test("creating a work item: the configured area and iteration go in the patch, and \"current\" is the sprint that holds today", async () => {
  const fields = (asked: ReturnType<typeof answer>) => Object.fromEntries((JSON.parse(String(asked.find((call) => call.init.method === "POST")!.init.body)) as Array<{ path: string; value: unknown }>).map((change) => [change.path.replace("/fields/", ""), change.value]));
  const routes = (): Parameters<typeof answer>[0] => [["/_apis/wit/classificationnodes/Iterations", tree], ["/_apis/wit/workitems/$Bug", { id: 900 }]];
  // A fixed path, and no look at the iterations.
  let asked = answer(routes());
  const fixed = await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false, area: "Tickets\\Team A", iteration: "Tickets\\Sprint 41" }, draft, "2026-12-23");
  assert.deepEqual([fixed.area, fixed.iteration], ["Tickets\\Team A", "Tickets\\Sprint 41"]);
  assert.deepEqual([fields(asked)["System.AreaPath"], fields(asked)["System.IterationPath"]], ["Tickets\\Team A", "Tickets\\Sprint 41"]);
  assert.ok(!asked.some((call) => call.url.includes("classificationnodes")));
  // The current sprint of one team.
  asked = answer(routes());
  assert.equal((await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false, iteration: "current", iterationUnder: "Tickets\\Team A" }, draft, "2026-12-23")).iteration, "Tickets\\Team A\\Sprint 42");
  assert.equal(fields(asked)["System.IterationPath"], "Tickets\\Team A\\Sprint 42");
  assert.equal(fields(asked)["System.AreaPath"], undefined, "no area set: Azure DevOps's own default");
  // Two teams' sprints hold today and nobody said whose: nothing is created.
  asked = answer(routes());
  await assert.rejects(createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false, iteration: "current" }, draft, "2026-12-23"), /2 sprints hold today in Tickets \(Tickets\\Team A\\Sprint 42, Tickets\\Team B\\Sprint 9\)\. Say which team's count with azureDevOps\.tickets\.create\.iterationUnder/);
  assert.ok(!asked.some((call) => call.init.method === "POST"));
  // Between sprints: the team's own node when one is named, otherwise where Azure DevOps puts it.
  asked = answer(routes());
  assert.equal((await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false, iteration: "current", iterationUnder: "Tickets\\Team A" }, draft, "2027-02-01")).iteration, "Tickets\\Team A");
  asked = answer(routes());
  assert.equal((await createWorkItem(org, "pat", { project: "Tickets", type: "Bug", assign: false, iteration: "current" }, draft, "2027-02-01")).iteration, undefined);
  assert.equal(fields(asked)["System.IterationPath"], undefined);
});

const tipA = "a".repeat(40);
const tipB = "b".repeat(40);
const refsOf = (...refs: Array<[string, string]>) => ({ value: refs.map(([name, objectId]) => ({ name: `refs/heads/${name}`, objectId })) });

test("a branch's commit is read for that very name: the filter also matches longer names", async () => {
  answer([["/refs?filter=heads%2Frelease", refsOf(["release/2", tipB], ["release", tipA])]]);
  assert.equal(await branchTip(org, repo, "pat", "release"), tipA);
  answer([["/refs?filter=heads%2Frelease", refsOf(["release/2", tipB])]]);
  assert.equal(await branchTip(org, repo, "pat", "release"), undefined);
  answer([["/refs?filter", "", 401]]);
  await assert.rejects(branchTip(org, repo, "pat", "main"), /rejected the access token/);
});

test("creating a branch: at a commit by its whole name or at a branch's tip, as a new branch only, and a refused update is an error", async () => {
  const update = (asked: ReturnType<typeof answer>) => asked.filter((call) => call.init.method === "POST").map((call) => JSON.parse(String(call.init.body)));
  // From a branch: its tip is looked up, and Azure DevOps is told the new branch must not be there.
  let asked = answer([["filter=heads%2Fmain", refsOf(["main", tipA])], ["filter=heads%2Frelease%2F2", refsOf()], ["/refs?api-version", { value: [{ success: true, updateStatus: "succeeded" }] }]]);
  assert.deepEqual(await createBranch(org, repo, "pat", "release/2", "main"), { commit: tipA });
  assert.deepEqual(update(asked), [[{ name: "refs/heads/release/2", oldObjectId: "0".repeat(40), newObjectId: tipA }]]);
  assert.ok(asked.every((call) => call.url.startsWith("https://dev.azure.com/contoso/Source%20A/_apis/git/repositories/orders-api/refs?")));
  // From a commit: no look-up of where it is.
  asked = answer([["filter=heads%2Frelease%2F2", refsOf()], ["/refs?api-version", { value: [{ success: true }] }]]);
  assert.deepEqual(await createBranch(org, repo, "pat", "release/2", tipB.toUpperCase()), { commit: tipB });
  assert.equal(update(asked)[0][0].newObjectId, tipB);
  // Already there at that commit: nothing to do. At another: refused, and nothing is sent.
  asked = answer([["filter=heads%2Frelease%2F2", refsOf(["release/2", tipB])]]);
  assert.deepEqual(await createBranch(org, repo, "pat", "release/2", tipB), { commit: tipB });
  assert.deepEqual(update(asked), []);
  asked = answer([["filter=heads%2Frelease%2F2", refsOf(["release/2", tipA])]]);
  await assert.rejects(createBranch(org, repo, "pat", "release/2", tipB), /already has a branch release\/2, at commit aaaaaaaaaa/);
  assert.deepEqual(update(asked), []);
  // What it is created from is not there.
  answer([["filter=heads%2Fnope", refsOf()]]);
  await assert.rejects(createBranch(org, repo, "pat", "release/2", "nope"), /has no branch nope\. If you meant a commit, give all 40 characters/);
  // Azure DevOps answers 200 and says no.
  answer([["filter=heads%2Frelease%2F2", refsOf()], ["/refs?api-version", { value: [{ success: false, updateStatus: "createBranchPermissionRequired" }] }]]);
  await assert.rejects(createBranch(org, repo, "pat", "release/2", tipB), /did not create the branch release\/2 \(createBranchPermissionRequired\)/);
  answer([["filter=heads%2Frelease%2F2", refsOf()], ["/refs?api-version", "nope", 500]]);
  await assert.rejects(createBranch(org, repo, "pat", "release/2", tipB), /did not create the branch release\/2 \(500\)/);
});
