// The end-to-end checks, run by e2e/run.sh against a deployed factory: two ad
// hoc tasks go from the API to a session pod, a pushed branch and a draft pull
// request in the fake Azure DevOps, with the review queue and the kill switch
// holding on the way.
import assert from "node:assert/strict";
import type { Metrics } from "../packages/shared/src/metrics.ts";
import type { FactoryStatus, Goal, McpServerView, SessionEvent, TicketDetail, TicketList } from "../packages/shared/src/types.ts";

const API = process.env.E2E_API ?? "http://localhost:18080";
const ADO = process.env.E2E_ADO ?? "https://localhost:18443";

async function call<T>(base: string, path: string, body?: unknown): Promise<T> {
  const ask = () => fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // kubectl port-forward now and then drops a connection. A read is asked again; a write is not, since it may have arrived.
  let response: Response | undefined;
  for (let attempt = 1; !response; attempt++) {
    try {
      response = await ask();
    } catch (error) {
      if (body !== undefined || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

const goal = async (id: string) => call<{ goal: Goal; events: SessionEvent[] }>(API, `/api/goals/${id}`);
const status = async () => (await call<{ status: FactoryStatus }>(API, "/api/factory")).status;

async function waitFor<T>(what: string, check: () => Promise<T | undefined>, seconds = 300): Promise<T> {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`Timed out after ${seconds} s waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function waitForStatus(id: string, wanted: Goal["status"], seconds = 300): Promise<Goal> {
  return waitFor(`goal ${id} to be ${wanted}`, async () => {
    const { goal: g } = await goal(id);
    if (g.status === wanted) return g;
    if (g.status === "failed" && wanted !== "failed") throw new Error(`goal ${id} failed: ${g.summary}`);
    return undefined;
  }, seconds);
}

const step = (text: string) => console.log(`\n== ${text}`);
const task = (title: string) => ({ title, description: `End-to-end test task: ${title}.`, repoId: "orders-api" });

step("Tickets assigned to me, from every project, with the current sprint marked");
const ticketList = await waitFor("the first ticket fetch", async () => {
  const list = await call<TicketList>(API, "/api/tickets");
  if (list.error) throw new Error(`ticket fetch failed: ${list.error}`);
  return list.fetchedAt ? list : undefined;
}, 120);
const wiqlSent = (await call<{ query: string }>(ADO, "/_e2e/wiql")).query;
assert.match(wiqlSent, /\[System\.AssignedTo\] = @Me/, "the default query asks for my tickets");
const byId = new Map(ticketList.tickets.map((t) => [t.id, t]));
assert.deepEqual(ticketList.tickets.filter((t) => t.matched).map((t) => t.id).sort(), [101, 102, 103, 104, 106], "my tickets from both projects, tasks included");
assert.deepEqual(ticketList.tickets.filter((t) => !t.matched).map((t) => t.id).sort(), [105, 107], "context: a colleague's task under my PBI, and the parent of my task");
assert.equal(byId.get(104)?.parentId, 101, "a task knows its parent");
assert.equal(byId.get(105)?.done, true);
assert.equal(byId.get(101)?.sprint?.current, true, "Source\\Sprint 2 is the current sprint");
assert.equal(byId.get(102)?.sprint?.current, false, "Tickets\\Sprint 9 is over");
assert.equal(byId.get(103)?.sprint, undefined, "no sprint");
assert.equal(byId.get(101)?.url, "https://fake-ado.cf-fake-ado.svc.cluster.local/e2e/Source/_workitems/edit/101");
const detail = (await call<{ ticket: TicketDetail }>(API, "/api/tickets/101")).ticket;
assert.match(detail.descriptionHtml ?? "", /Details of work item 101/, "the detail view gets the description");
assert.equal(detail.comments.length, 1, "and the discussion");
assert.equal(detail.sprint?.current, true);
await assert.rejects(call(API, "/api/tickets/999"), /404/, "an unknown work item is a 404");
for (const t of ticketList.tickets) console.log(`${t.matched ? "mine   " : "context"} ${t.parentId ? `  #${t.id} (under #${t.parentId})` : `#${t.id}`} ${t.project} ${t.sprint ? `${t.sprint.name}${t.sprint.current ? " (current)" : ""}` : "no sprint"}: ${t.title}`);

step("Skills and MCP servers, managed through the board's API");
await call(API, "/api/skills", { name: "e2e-skill", description: "Use in the end-to-end test, to check skills reach a session.", body: "# E2E\n\nNothing to do.", repos: ["orders-api"] });
const remoteMcp = (await call<{ server: McpServerView }>(API, "/api/mcp-servers", {
  name: "e2e-remote", transport: "http", url: "https://fake-ado.cf-fake-ado.svc.cluster.local/_e2e/mcp", headers: { Authorization: "Bearer e2e-mcp-secret" }, repos: ["orders-api"],
})).server;
await call(API, "/api/mcp-servers", { name: "e2e-local", transport: "stdio", command: "node", args: ["-e", "setInterval(() => {}, 1000)"], env: { LOG_LEVEL: "warn" } });
const listed = await call<{ servers: McpServerView[] }>(API, "/api/mcp-servers");
assert.equal(JSON.stringify(listed).includes("e2e-mcp-secret"), false, "the board never gets a header value back");
assert.deepEqual(remoteMcp.headerNames, ["Authorization"]);
console.log(`skill e2e-skill; MCP servers ${listed.servers.map((s) => `${s.name} (${s.transport})`).join(", ")}`);

step("Two tasks; one session at a time");
const a = (await call<{ goal: Goal }>(API, "/api/goals", task("First e2e task"))).goal;
const b = (await call<{ goal: Goal }>(API, "/api/goals", task("Second e2e task"))).goal;
await waitForStatus(a.id, "running", 60);
assert.equal((await goal(b.id)).goal.status, "queued");
console.log(`A ${a.id} running, B ${b.id} queued`);

step("A ends in a draft pull request");
const doneA = await waitForStatus(a.id, "pr_open");
console.log(`A: ${doneA.prUrl}`);
assert.ok(doneA.prId, "the goal knows its pull request's number");
const prs = await call<Array<{ pullRequestId: number; sourceRefName: string; isDraft: boolean; status: string }>>(ADO, "/_e2e/prs");
const prA = prs.find((pr) => pr.pullRequestId === doneA.prId);
assert.ok(prA, "the fake Azure DevOps has the pull request");
assert.equal(prA.sourceRefName, `refs/heads/${a.branch}`);
assert.equal(prA.isDraft, true);
const branches = await call<string[]>(ADO, "/_e2e/branches/Source/orders-api");
assert.ok(branches.some((line) => line.startsWith(`refs/heads/${a.branch} First e2e task`)), `the branch was pushed with the agent's commit: ${branches.join(", ")}`);

step("The session started from the base branch; the pull request holds only its own commit, on main");
const tree = (branch: string) => call<{ files: string[]; sinceMain: string[]; onMain: boolean }>(ADO, `/_e2e/tree/Source/orders-api/${branch}`);
const treeA = await tree(a.branch);
assert.equal(treeA.onMain, true, "the branch is built on main");
assert.deepEqual(treeA.sinceMain, ["First e2e task"], "one commit since main: the agent's");
const aspireBranches = await call<string[]>(ADO, "/_e2e/branches/Platform/orders-aspire");
assert.deepEqual(aspireBranches.map((line) => line.split(" ")[0]), ["refs/heads/main"], "nothing was pushed to the repository alongside");
assert.ok(!treeA.files.includes("LINUX_ONLY.md"), "the base branch's own file is not in the pull request");
assert.ok(treeA.files.includes("FACTORY_E2E.md"));
const eventsA = (await goal(a.id)).events;
assert.ok(eventsA.some((e) => e.type === "runner.instructions" && e.text.includes("_all.md, orders-api.md")), "both instruction files were used");
console.log(`branch since main: ${treeA.sinceMain.join(", ")}; files: ${treeA.files.join(", ")}`);

step("A reply starts a follow-up session on the same branch and pull request");
await assert.rejects(call(API, `/api/goals/${b.id}/reply`, { text: "Not yet, please" }), /still going|409/, "no reply to a queued goal");
await call(API, `/api/goals/${a.id}/reply`, { text: "Please also mention the follow-up", saveAsInstruction: "Mention follow-ups in FACTORY_E2E.md." });
assert.deepEqual((await call<{ instructions: Array<{ text: string }> }>(API, "/api/instructions")).instructions.map((i) => i.text), ["Mention follow-ups in FACTORY_E2E.md."]);
// The follow-up can be over within one poll, so wait for its result rather than for "running".
const followed = await waitFor("the follow-up session's result", async () => {
  const { goal: g } = await goal(a.id);
  if (g.status === "failed") throw new Error(`the follow-up failed: ${g.summary}`);
  return g.sessions === 2 && g.status === "pr_open" ? g : undefined;
});
assert.equal(followed.prId, doneA.prId, "the same pull request");
assert.equal(followed.sessions, 2);
const treeA2 = await tree(a.branch);
assert.deepEqual(treeA2.sinceMain, ["Follow-up: Please also mention the follow-up", "First e2e task"], "the follow-up's commit on top, still only the agent's");
assert.ok(!treeA2.files.includes("LINUX_ONLY.md"));
assert.equal((await call<unknown[]>(ADO, "/_e2e/prs")).length, 1, "no second pull request");
const chat = (await goal(a.id)).events;
assert.ok(chat.some((e) => e.type === "person.message" && e.text === "Please also mention the follow-up"));
assert.ok(chat.some((e) => e.type === "runner.instructions" && e.text.includes("saved on the board (1)")), "the follow-up session got the saved instruction");
assert.ok(chat.some((e) => e.type === "assistant.message" && e.text.startsWith("Answering your reply")), "the follow-up session saw the reply");
console.log(`follow-up pushed; branch since main: ${treeA2.sinceMain.join(", ")}`);

step("The fence, seen from inside the session pod");
const events = (await goal(a.id)).events;
const probes = events.filter((e) => e.type.startsWith("probe."));
assert.ok(probes.some((p) => p.type === "probe.base-branch"), "the base-branch probe ran");
for (const name of ["alongside-cloned", "alongside-push", "alongside-local", "push-other-branch", "app-start", "app-reachable", "app-stop", "app-stopped", "nuget-signing-trusted"]) {
  assert.ok(probes.some((p) => p.type === `probe.${name}`), `the ${name} probe ran`);
}
assert.ok(!events.some((e) => e.type === "runner.fence"), "the runner could check the node guard before the session started");
// The node itself: the probes must have had an address to try, or "blocked" would prove nothing.
for (const name of ["node-gateway-kubelet", "node-gateway-api", "node-kubelet", "node-api", "node-port-gateway", "node-port", "node-ipv6-kubelet", "node-ipv6-api", "node-ipv6-port", "pod-ipv6"]) {
  const probe = probes.find((p) => p.type === `probe.${name}`);
  assert.ok(probe, `the ${name} probe ran`);
  assert.ok(!probe.text.includes("PROBE BROKEN"), `the ${name} probe had an address to try: ${probe.text}`);
}
for (const probe of probes) console.log(`${probe.data?.pass ? "ok  " : "FAIL"} ${probe.type}: ${probe.text}`);
assert.ok(probes.length >= 38, "every probe reported");
const shellOutput = events.filter((e) => e.type === "tool.output" && e.data?.toolCallId === "e2e-shell").map((e) => e.text).join("");
assert.match(shellOutput, /First e2e task/, "a command's output reached the board");
assert.match(shellOutput, /token=\[secret\]/, "the session token was taken out of it");
assert.ok(events.some((e) => e.type === "tool.execution_complete" && e.data?.toolCallId === "e2e-shell" && e.data?.exitCode === 0), "the command's end was recorded");
assert.ok(events.some((e) => e.type === "runner.clone" && e.text.includes("local-repos/orders-notes")), "the local repository was cloned alongside");
assert.deepEqual(probes.filter((p) => !p.data?.pass).map((p) => p.type), [], "every probe got the expected answer");
assert.ok(events.some((e) => e.type === "permission.deny" && e.text.includes("az account show")), "the handler refused az");

step("Skills and MCP servers reached the session; the MCP secret stayed in the broker");
for (const name of ["probe.skills-written", "probe.mcp-config", "probe.mcp-through-broker", "probe.mcp-secret-in-pod"]) {
  assert.ok(probes.some((p) => p.type === name), `${name} ran`);
}
assert.match(probes.find((p) => p.type === "probe.mcp-config")!.text, /e2e-local \(stdio\)/);
const mcpCalls = await call<Array<{ method: string; authorization: string; body: string }>>(ADO, "/_e2e/mcp-calls");
assert.ok(mcpCalls.length >= 1, "the fake MCP server was called");
assert.ok(mcpCalls.every((c) => c.authorization === "Bearer e2e-mcp-secret"), "every call carried the server's own header, not the session token");
assert.match(mcpCalls[0]!.body, /"initialize"/);
console.log(`MCP server called ${mcpCalls.length} time(s), always with its own header`);

step("Backpressure: B waits while A's pull request is in review");
await new Promise((resolve) => setTimeout(resolve, 8000));
assert.equal((await goal(b.id)).goal.status, "queued");
const held = await status();
assert.equal(held.held, "1 draft pull request is waiting for review (the limit is 1)");
console.log(`held: ${held.held}`);

step("Merging A's pull request frees the queue, and B runs");
await call(ADO, `/_e2e/prs/${doneA.prId}/complete`, {});
await waitForStatus(a.id, "merged", 60);
const doneB = await waitForStatus(b.id, "pr_open");
console.log(`B: ${doneB.prUrl}`);

step("A failed build on B's pull request starts a session by itself; a colleague's comment waits until it is sent");
const sentCount = async () => (await goal(b.id)).events.filter((e) => e.type === "feedback.sent").length;
await call(ADO, `/_e2e/prs/${doneB.prId}/builds`, { result: "failed", error: "OrdersTests.Lists_orders failed: expected 3, got 2" });
await waitFor("the session that answers the failed build", async () => ((await sentCount()) === 1 ? true : undefined), 120);
const fixedB = await waitFor("its result", async () => {
  const current = (await goal(b.id)).goal;
  return current.status === "pr_open" && current.feedback?.running === false ? current : undefined;
});
const buildEvents = (await goal(b.id)).events;
assert.match(buildEvents.find((e) => e.type === "feedback.sent")!.text, /The build "pr-validation" failed[\s\S]*OrdersTests\.Lists_orders failed: expected 3, got 2/);
assert.ok(buildEvents.some((e) => e.type === "factory.started" && /answering the pull request/.test(e.text)));
// The session read the same build itself, with factory-ci through the broker.
assert.match(buildEvents.find((e) => e.type === "probe.ci-builds")?.text ?? "", /pr-validation \(build \d+\): FAILED[\s\S]*Failed step 1: Run tests\n {4}- OrdersTests\.Lists_orders failed/);
assert.match(buildEvents.find((e) => e.type === "probe.ci-log")?.text ?? "", /failed step 1: Run tests\. The end of its log:[\s\S]*##\[error\]Process completed with exit code 1/);
assert.equal(fixedB.prId, doneB.prId, "the same pull request");
assert.equal((await tree(b.branch)).sinceMain.length, 2, "the fix is a second commit on the same branch");
// The build that failed was of the commit before the fix: it starts nothing again.
await new Promise((resolve) => setTimeout(resolve, 8000));
assert.equal(await sentCount(), 1);
await call(ADO, `/_e2e/prs/${doneB.prId}/comments`, { content: "Please mention the page size in the summary.", author: "Robin", filePath: "/Orders/README.md", line: 2 });
const commented = await waitFor("the comment to reach the board", async () => {
  const current = (await goal(b.id)).goal;
  return current.feedback?.pending.length === 1 ? current : undefined;
}, 60);
assert.deepEqual(commented.feedback!.pending.map((c) => [c.author, c.file, c.line]), [["Robin", "Orders/README.md", 2]]);
assert.equal(commented.status, "pr_open", "nothing starts until a person sends it");
await call(API, `/api/goals/${b.id}/feedback`, {});
await waitFor("the session that answers the comment", async () => {
  const current = (await goal(b.id)).goal;
  return current.status === "pr_open" && current.feedback?.running === false && current.feedback.sessions === 2 ? current : undefined;
});
assert.match((await goal(b.id)).events.filter((e) => e.type === "feedback.sent")[1]!.text, /Robin on Orders\/README\.md, line 2:[\s\S]*> Please mention the page size/);
assert.equal((await tree(b.branch)).sinceMain.length, 3);
console.log(`B answered a failed build and a comment in ${(await goal(b.id)).goal.feedback?.sessions} sessions of its own`);

step("Kill switch: a paused factory starts nothing");
await call(API, "/api/factory/pause", {});
const c = (await call<{ goal: Goal }>(API, "/api/goals", task("Third e2e task"))).goal;
// The review queue is full again (B), so complete B to make the pause the only thing holding C.
await call(ADO, `/_e2e/prs/${doneB.prId}/complete`, {});
await waitForStatus(b.id, "merged", 60);
await new Promise((resolve) => setTimeout(resolve, 8000));
assert.equal((await goal(c.id)).goal.status, "queued");
assert.equal((await status()).held, "The factory is paused");
await call(API, `/api/goals/${c.id}/stop`, {});
assert.equal((await goal(c.id)).goal.status, "stopped");
await call(API, "/api/factory/resume", {});
assert.equal((await status()).paused, false);

step("Metrics count what happened");
const metrics = await call<Metrics>(API, "/api/metrics?weeks=4");
assert.equal(metrics.kpis.merged, 2, "A and B were merged");
assert.equal(metrics.followUps, 1, "one reply");
assert.equal(metrics.kpis.followUpsPerMerged, 0.5);
assert.equal(metrics.kpis.firstPassShare, 0.5, "B needed no follow-up");
assert.ok(metrics.sessions >= 3, `sessions counted (${metrics.sessions})`);
assert.equal(metrics.outcomes.stopped, 1, "the goal stopped by the kill switch");
console.log(`merged ${metrics.kpis.merged}, sessions ${metrics.sessions}, follow-ups per merged ${metrics.kpis.followUpsPerMerged}, agent ${metrics.time.agentHours} h`);

step("A goal from a single task, with its PBI as context and its pull request linked to both");
const fromTask = (await call<{ goal: Goal }>(API, "/api/tickets/104/start", { repoId: "orders-api", note: "Keep it small" })).goal;
assert.deepEqual([fromTask.source, fromTask.workItemId, fromTask.parentWorkItemId, fromTask.workItemType], ["ticket", 104, 101, "Task"]);
assert.match(fromTask.description, /# Context: the Product Backlog Item this task belongs to/);
assert.match(fromTask.description, /Keep it small/);
await assert.rejects(call(API, "/api/tickets/104/start", { repoId: "orders-api" }), /already in the factory/, "one goal per work item at a time");
const doneTask = await waitForStatus(fromTask.id, "pr_open");
const taskPr = (await call<Array<{ pullRequestId: number; workItemRefs?: Array<{ id: string }> }>>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === doneTask.prId);
assert.deepEqual(taskPr?.workItemRefs?.map((ref) => ref.id), ["104", "101"], "linked to the task and its PBI");
console.log(`task #104 -> ${doneTask.prUrl}`);

step("A change is reviewed by a separate, read-only session before it waits for a person");
await call(ADO, `/_e2e/prs/${doneTask.prId}/complete`, {});
await waitForStatus(fromTask.id, "merged", 60);
const r = (await call<{ goal: Goal }>(API, "/api/goals", { ...task("Reviewed e2e task"), repoId: "orders-reviewed" })).goal;
// The scripted reviewer misses a test in round 1; the scripted author adds it and disputes the other finding; round 2 passes.
const passed = await waitFor("the review to pass", async () => {
  const { goal: g } = await goal(r.id);
  if (g.status === "failed") throw new Error(`goal ${r.id} failed: ${g.summary}`);
  if (g.review?.state === "held") throw new Error(`the review was held: ${g.review.reason}`);
  return g.status === "pr_open" && g.review?.state === "passed" ? g : undefined;
}, 900);
assert.deepEqual([passed.review?.round, passed.review?.findings.length, passed.sessions, passed.autoSessions], [2, 0, 4, 3], "two rounds, in four sessions of which three were the factory's own");
const reviewEvents = (await goal(r.id)).events;
assert.deepEqual(reviewEvents.filter((e) => /^review\.(queued|changes_requested|passed|held)$/.test(e.type)).map((e) => e.type), ["review.queued", "review.changes_requested", "review.queued", "review.passed"]);
const asked = reviewEvents.find((e) => e.type === "review.changes_requested")!;
assert.match(asked.text, /r1-1 \(test gap\)[\s\S]*r1-2 \(concern\)/, "both findings went back to the author");
const reviewProbes = reviewEvents.filter((e) => e.type.startsWith("probe.review-"));
for (const probe of reviewProbes) console.log(`${probe.data?.pass ? "ok  " : "FAIL"} ${probe.type}: ${probe.text}`);
assert.equal(reviewProbes.length, 8, "four probes in each of the two review sessions");
assert.deepEqual(reviewProbes.filter((p) => !p.data?.pass).map((p) => p.type), [], "the reviewer got the packet and the rule, and could neither push nor report a result");
assert.ok(!(await call<string[]>(ADO, "/_e2e/branches/Source/orders-api")).some((b) => /factory-(review|other)-should-not-exist/.test(b)), "neither the reviewer's push nor a push to another branch arrived");
assert.match(passed.review?.head ?? "", /^[0-9a-f]{40}$/, "the pass names the commit the broker itself fetched");
const reviewedTree = await tree(r.branch);
assert.ok(reviewedTree.files.includes("tests/factory-e2e.test.md"), "the author's answer to the review is on the branch");
assert.ok(!reviewedTree.files.includes("LINUX_ONLY.md"), "and still nothing of the base branch");
const reviewedPr = (await call<Array<{ pullRequestId: number; isDraft: boolean; threads?: Array<{ status: string; content: string }> }>>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === passed.prId)!;
assert.equal(reviewedPr.isDraft, true, "still a draft: the factory approves nothing");
assert.deepEqual(reviewedPr.threads?.map((t) => t.status), ["active", "closed"], "each round's outcome was posted on the pull request");
assert.match(reviewedPr.threads![0]!.content, /round 1: changes requested[\s\S]*`r1-1` test gap/);
assert.match(reviewedPr.threads![1]!.content, /round 2: passed[\s\S]*not an approval/);
assert.equal((await status()).followUps, 1, "only the reply to the first task counts as a follow-up");
console.log(`reviewed in ${passed.review?.round} rounds -> ${passed.prUrl}`);

step("A vague task is checked by a read-only session first, waits for an answer, and is built from the plan");
// The review queue holds one pull request; make room first.
await call(ADO, `/_e2e/prs/${passed.prId}/complete`, {});
await waitForStatus(r.id, "merged", 60);
const p = (await call<{ goal: Goal }>(API, "/api/goals", { title: "Planned e2e task", description: "End-to-end test task: a vague one, on purpose.", repoId: "orders-planned" })).goal;
assert.equal(p.stage, "design");
const unclearP = await waitForStatus(p.id, "waiting");
assert.equal(unclearP.waitingFor, "plan");
assert.equal(unclearP.plan?.state, "unclear");
assert.deepEqual(unclearP.plan?.questions, ["Which page size should the list use?"]);
const planProbes = (await goal(p.id)).events.filter((e) => e.type.startsWith("probe.plan-"));
for (const probe of planProbes) {
  assert.equal(probe.data?.actual, probe.data?.expected, `${probe.type}: ${probe.text}`);
  console.log(`ok   ${probe.type}: ${probe.text.slice(0, 110)}`);
}
assert.deepEqual(planProbes.map((e) => e.type), ["probe.plan-prompt", "probe.plan-push", "probe.plan-result"]);
assert.ok(!(await call<string[]>(ADO, "/_e2e/branches/Source/orders-api")).some((line) => line.includes("factory-plan-should-not-exist")), "the planner pushed nothing");
await call(API, `/api/goals/${p.id}/reply`, { text: "Twenty-five per page." });
const builtP = await waitForStatus(p.id, "pr_open");
assert.equal(builtP.plan?.state, "accepted");
assert.equal(builtP.plan?.round, 2);
const planEvents = (await goal(p.id)).events;
assert.deepEqual(planEvents.filter((e) => /^plan\./.test(e.type)).map((e) => e.type), ["plan.unclear", "plan.ready"]);
assert.ok(planEvents.some((e) => e.type === "assistant.message" && /Following the plan[\s\S]*Write FACTORY_E2E\.md[\s\S]*Twenty-five per page/.test(e.text)), "the session that builds got the plan and the answer");
assert.equal((await status()).followUps, 1, "an answer to the planner is not a follow-up");
console.log(`planned in ${builtP.plan?.round} checks -> ${builtP.prUrl}`);

step("A session parks a question, gets the answer while it waits, and works it in");
await call(API, `/api/goals/${p.id}/reply`, { text: "One more thing, and ask me about the page size first." });
const asking = await waitFor("the session's question", async () => {
  const current = (await goal(p.id)).goal;
  return current.status === "running" && current.question && current.question.answer === undefined ? current : undefined;
});
assert.equal(asking.question?.text, "Which page size should the list use?");
await call(API, `/api/goals/${p.id}/reply`, { text: "Fifty." });
const answeredP = await waitForStatus(p.id, "pr_open");
assert.equal(answeredP.question, undefined);
assert.match(answeredP.summary ?? "", /asked, and got: > Fifty\./);
const questionEvents = (await goal(p.id)).events.filter((e) => /^(question\.|runner\.question)/.test(e.type)).map((e) => e.type);
assert.deepEqual(questionEvents, ["question.asked", "runner.question"]);
assert.equal((await status()).followUps, 2, "the reply that started it is a follow-up; the answer is not");
console.log(`asked and answered within the session -> ${answeredP.summary}`);

step("Write-back: the task's work item followed its goal; intake: a tagged ticket becomes a goal by itself");
const item104 = await call<{ state: string; history: string[] }>(ADO, "/_e2e/workitems/104");
assert.equal(item104.state, "Done", "the state tickets.writeBack names for a merged pull request");
assert.equal(item104.history.length, 3);
assert.match(item104.history[0]!, /The factory started working on this/);
assert.match(item104.history[1]!, /opened a draft pull request for this: https:\/\//);
assert.match(item104.history[2]!, /The pull request for this was merged/);
assert.equal((await goal(fromTask.id)).events.filter((e) => e.type === "factory.writeback").length, 3);
assert.ok(!(await call<{ goals: Goal[] }>(API, "/api/goals")).goals.some((g) => g.workItemId === 102), "nothing is taken in without the tag");
await call(ADO, "/_e2e/workitems/102/tag", { tag: "factory-go:orders-planned" });
await call(API, "/api/tickets/refresh", {});
const taken = (await call<{ goals: Goal[] }>(API, "/api/goals")).goals.find((g) => g.workItemId === 102);
assert.ok(taken, "the tagged work item became a goal");
assert.equal(taken.repoId, "orders-planned", "in the repository its tag names");
assert.equal(taken.source, "ticket");
assert.ok((await goal(taken.id)).events.some((e) => e.type === "factory.intake"));
// Once is enough: another fetch starts no second goal for it.
await call(API, "/api/tickets/refresh", {});
assert.equal((await call<{ goals: Goal[] }>(API, "/api/goals")).goals.filter((g) => g.workItemId === 102).length, 1);
await call(API, `/api/goals/${taken.id}/stop`, {}).catch(() => undefined);
console.log(`work item 104: ${item104.state}, ${item104.history.length} comments; work item 102 taken in as "${taken.title}"`);

step("A goal built from an OpenSpec change: the planner drafts it, sessions take one task each, and dotnet format runs by the shared .editorconfig");
// The review queue holds one pull request; make room first.
await call(ADO, `/_e2e/prs/${builtP.prId}/complete`, {});
await waitForStatus(p.id, "merged", 60);
const s = (await call<{ goal: Goal }>(API, "/api/goals", { title: "Spec e2e task", description: "End-to-end test task: built from an OpenSpec change.", repoId: "orders-spec" })).goal;
assert.equal(s.stage, "design", "a goal in a repository that asks for a change starts with the session that drafts it, without plan being on");
const builtS = await waitFor("the change's tasks to be done", async () => {
  const current = (await goal(s.id)).goal;
  if (current.status === "failed") throw new Error(`the goal failed: ${current.summary}`);
  return current.status === "pr_open" && current.openspec?.tasks?.done === 2 ? current : undefined;
}, 240);
assert.equal(builtS.plan?.state, "accepted", "a routine proposal is built without waiting for a person");
assert.deepEqual(builtS.openspec, { changeId: `${s.id}-spec-e2e-task`, tasks: { done: 2, total: 2 }, sessions: 1, running: false });
assert.equal(builtS.sessions, 3, "a plan session, and one session per task");
const specEvents = (await goal(s.id)).events;
assert.deepEqual(specEvents.filter((e) => /^openspec\./.test(e.type)).map((e) => e.type), ["openspec.continue", "openspec.done"]);
assert.ok(specEvents.some((e) => e.type === "runner.openspec" && /Wrote the OpenSpec change .* \(4 files\)/.test(e.text)), "the runner wrote the change");
const validated = specEvents.filter((e) => e.type === "runner.openspec" && /openspec validate .* --strict passes/.test(e.text));
assert.equal(validated.length, 2, "the OpenSpec CLI in the session image checked the change in both sessions");
const folder = `openspec/changes/${builtS.openspec!.changeId}`;
const file = async (path: string) => (await call<{ text: string }>(ADO, `/_e2e/file/Source/orders-api/${encodeURIComponent(s.branch)}/${encodeURIComponent(path)}`)).text;
assert.match(await file(`${folder}/proposal.md`), /## Why[\s\S]*## What Changes/);
assert.match(await file(`${folder}/specs/factory-e2e/spec.md`), /## ADDED Requirements[\s\S]*### Requirement: End-to-end note[\s\S]*#### Scenario: After the task/);
assert.match(await file(`${folder}/tasks.md`), /- \[x\] 1\.1 [\s\S]*- \[x\] 1\.2 /, "both tasks are ticked on the branch");
// The shared .editorconfig was above the repository for the whole session.
assert.ok(specEvents.some((e) => e.type === "runner.format" && /The shared \.editorconfig is at \/work\/\.editorconfig for this session/.test(e.text)), specEvents.filter((e) => e.type === "runner.format").map((e) => e.text).join(" | "));
// dotnet format ran on the goal's file by the shared .editorconfig (two spaces), which is not part of the change.
assert.ok(specEvents.some((e) => e.type === "runner.format" && /dotnet format changed 1 of the 1 files/.test(e.text)), specEvents.filter((e) => e.type === "runner.format").map((e) => e.text).join(" | "));
assert.equal(await file("src/FactoryE2e.cs"), "namespace Orders;\n\npublic class FactoryE2e\n{\n  public int Size()\n  {\n    return 1;\n  }\n}\n");
const specFiles = (await call<{ files: string[] }>(ADO, `/_e2e/file/Source/orders-api/${encodeURIComponent(s.branch)}`)).files;
assert.ok(!specFiles.includes(".editorconfig"), "the shared .editorconfig was not committed");
console.log(`OpenSpec change ${builtS.openspec!.changeId}: 2 tasks in 2 sessions, validated, formatted -> ${builtS.prUrl}`);

step("A task starts from a branch a person picks; another continues on that branch and on the pull request it already has");
await call(ADO, `/_e2e/prs/${builtS.prId}/complete`, {});
await waitForStatus(s.id, "merged", 60);
type FakePr = { pullRequestId: number; sourceRefName: string; targetRefName: string; status: string };
const start = { description: "End-to-end test task: starts from a branch a person picked.", repoId: "orders-api" };
// On a branch of its own, cut from linux: the repository's base branch handling is left out, and the pull request goes into linux.
const own = (await call<{ goal: Goal }>(API, "/api/goals", { ...start, title: "Start branch e2e", startBranch: "linux", autoFix: true })).goal;
assert.equal(own.startBranch, "linux");
const builtOwn = await waitForStatus(own.id, "pr_open", 240);
const ownPr = (await call<FakePr[]>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === builtOwn.prId)!;
assert.deepEqual([ownPr.sourceRefName, ownPr.targetRefName], [`refs/heads/${own.branch}`, "refs/heads/linux"], "the pull request goes into the start branch");
const ownTree = await call<{ files: string[]; sinceMain: string[] }>(ADO, `/_e2e/tree/Source/orders-api/${own.branch}`);
assert.ok(ownTree.files.includes("LINUX_ONLY.md") && ownTree.files.includes("FACTORY_E2E.md"), "the branch was cut from linux");
assert.ok((await goal(own.id)).events.some((e) => e.type === "runner.clone" && e.text.includes(`created ${own.branch} from linux`)));
// Auto-fix: a colleague's commit lands on linux and the pull request no longer merges. The runner rebases the
// branch by itself; no agent is asked, and the pull request has the colleague's file under the task's commit.
await call(ADO, "/_e2e/commit", { project: "Source", repository: "orders-api", branch: "linux", path: "COLLEAGUE.md", text: "Someone else's change.\n" });
await call(ADO, `/_e2e/prs/${builtOwn.prId}/conflicts`, {});
const sessionsBefore = builtOwn.sessions ?? 1;
const fixed = await waitFor("the runner to rebase the branch", async () => {
  const current = (await goal(own.id)).goal;
  if (current.status === "failed") throw new Error(`the goal failed: ${current.summary}`);
  return current.status === "pr_open" && (current.sessions ?? 1) > sessionsBefore ? current : undefined;
}, 240);
const fixEvents = (await goal(own.id)).events;
assert.ok(fixEvents.some((e) => e.type === "feedback.sent" && /conflicts with its target: the factory rebases the branch/.test(String((e.data as { line?: string }).line))), "the watcher started it");
assert.ok(fixEvents.some((e) => e.type === "runner.rebase" && /Rebased .* onto linux without conflicts \(1 commit\); no agent was needed/.test(e.text)), fixEvents.filter((e) => e.type.startsWith("runner.")).map((e) => e.text).join(" | "));
assert.match(fixed.summary ?? "", /The factory rebased .* onto linux by itself: 1 commit, no conflicts, no agent session/);
assert.equal(fixed.prId, builtOwn.prId, "the same pull request");
const rebasedTree = await call<{ files: string[]; sinceMain: string[] }>(ADO, `/_e2e/tree/Source/orders-api/${own.branch}`);
assert.ok(rebasedTree.files.includes("COLLEAGUE.md") && rebasedTree.files.includes("FACTORY_E2E.md"), "the branch sits on the new linux");
assert.deepEqual(rebasedTree.sinceMain.slice(0, 2), ["Start branch e2e", "A colleague's change to COLLEAGUE.md"], "the task's commit on top of the colleague's");
assert.equal((await call<FakePr[]>(ADO, "/_e2e/prs")).filter((pr) => pr.sourceRefName === `refs/heads/${own.branch}`).length, 1);
await assert.rejects(call(API, "/api/goals", { ...start, title: "Onto main", startBranch: "main", sameBranch: true }), /never pushes to main/);
await assert.rejects(call(API, "/api/goals", { ...start, title: "Onto a going task", startBranch: own.branch, sameBranch: true }), /already works on the branch/);
// That goal is done with; a person opens their own pull request for its branch, and a new task continues on it.
await call(ADO, `/_e2e/prs/${builtOwn.prId}/complete`, {});
await waitForStatus(own.id, "merged", 60);
const theirs = await call<FakePr>(ADO, "/_e2e/prs/open", { project: "Source", repository: "orders-api", source: own.branch, target: "linux" });
const before = (await call<FakePr[]>(ADO, "/_e2e/prs")).length;
const same = (await call<{ goal: Goal }>(API, "/api/goals", { ...start, title: "Same branch e2e", startBranch: own.branch, sameBranch: true })).goal;
assert.equal(same.branch, own.branch, "the branch is the goal's branch");
const builtSame = await waitForStatus(same.id, "pr_open", 240);
assert.equal(builtSame.prId, theirs.pullRequestId, "the commits show in the pull request the branch already had");
assert.equal((await call<FakePr[]>(ADO, "/_e2e/prs")).length, before, "and no second one was opened");
const sameTree = await call<{ sinceMain: string[] }>(ADO, `/_e2e/tree/Source/orders-api/${own.branch}`);
assert.deepEqual(sameTree.sinceMain.filter((subject) => /e2e$/.test(subject)), ["Same branch e2e", "Start branch e2e"], "added on top of what was there");
assert.ok((await goal(same.id)).events.some((e) => e.type === "runner.clone" && e.text.includes(`continued on ${own.branch}, which was there already`)));
console.log(`started from linux -> ${builtOwn.prUrl}; continued on ${own.branch} -> ${builtSame.prUrl}`);
// The review queue holds one: the pull request that was continued on is merged before the next task starts.
await call(ADO, `/_e2e/prs/${builtSame.prId}/complete`, {});
await waitForStatus(same.id, "merged", 60);
// A release branch that is not there yet: the control side makes it from main when the task starts, the task's
// own branch has the name a person gave it, and the pull request goes into the new branch.
await assert.rejects(call(API, "/api/goals", { ...start, title: "Over a branch", startBranch: own.branch, createFrom: "main" }), /already has a branch/, "never over a branch that is there");
await assert.rejects(call(API, "/api/goals", { ...start, title: "Into nowhere", targetBranch: "release/nowhere" }), /has no branch release\/nowhere for the pull request to go into/);
await assert.rejects(call(API, "/api/goals", { ...start, title: "A taken name", branchName: own.branch }), /already has a branch/);
await assert.rejects(call<unknown>(ADO, "/_e2e/tree/Source/orders-api/release/e2e"), "the release branch is not there before the task");
const cut = (await call<{ goal: Goal }>(API, "/api/goals", { ...start, title: "Release branch e2e", startBranch: "release/e2e", createFrom: "main", branchName: "fix/e2e-named" })).goal;
assert.deepEqual([cut.branch, cut.startBranch, cut.createFrom, cut.createdCommit?.length], ["fix/e2e-named", "release/e2e", "main", 40]);
const releaseTree = await call<{ onMain: boolean; sinceMain: string[] }>(ADO, "/_e2e/tree/Source/orders-api/release/e2e");
assert.deepEqual([releaseTree.onMain, releaseTree.sinceMain], [true, []], "made at main's commit, with no commit of its own, before any session ran");
const builtCut = await waitForStatus(cut.id, "pr_open", 240);
const cutPr = (await call<FakePr[]>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === builtCut.prId)!;
assert.deepEqual([cutPr.sourceRefName, cutPr.targetRefName], ["refs/heads/fix/e2e-named", "refs/heads/release/e2e"], "from the named branch into the new release branch");
assert.deepEqual((await call<{ sinceMain: string[] }>(ADO, "/_e2e/tree/Source/orders-api/release/e2e")).sinceMain, [], "no session pushed to the release branch");
await call(ADO, `/_e2e/prs/${builtCut.prId}/complete`, {});
await waitForStatus(cut.id, "merged", 60);
console.log(`release/e2e created from main; fix/e2e-named -> ${builtCut.prUrl}`);

step("A request is drafted into a work item by a read-only session, and created only when a person approves it");
const waitingDraft = (id: string, questions: number) => waitFor("a draft to approve", async () => {
  const current = (await goal(id)).goal;
  if (current.status === "failed") throw new Error(`the goal failed: ${current.summary}`);
  return current.status === "waiting" && current.waitingFor === "draft" && current.draft?.state === "ready" && current.draft.questions.length === questions ? current : undefined;
}, 240);
const d = (await call<{ goal: Goal }>(API, "/api/drafts", { repoId: "orders-api", request: "Subject: Orders as a file\n\nHi, could the sales managers get the orders they see in the list as a file for their spreadsheet? Thanks!" })).goal;
assert.deepEqual([d.source, d.stage, d.title], ["request", "design", "Orders as a file"]);
const firstDraft = await waitingDraft(d.id, 1);
assert.equal(firstDraft.title, "Export the orders list as CSV", "the goal takes the drafted title");
assert.equal(firstDraft.draft!.item!.acceptanceCriteria.length, 1);
const draftProbes = (await goal(d.id)).events.filter((e) => e.type.startsWith("probe.plan-"));
assert.ok(draftProbes.length >= 3 && draftProbes.every((e) => { const seen = e.data as { expected?: string; actual?: string }; return seen.expected !== undefined && seen.expected === seen.actual; }), "the drafting session could read, and could not push or report a result");
await call(API, `/api/goals/${d.id}/reply`, { text: "A point, please." });
const secondDraft = await waitingDraft(d.id, 0);
assert.equal(secondDraft.draft!.item!.acceptanceCriteria.length, 2, "the answer was worked into the next draft");
assert.equal(secondDraft.workItemId, undefined, "nothing is created before the approval");
// The person edits the title and approves; the work item holds exactly that, as escaped text.
const approved = { ...secondDraft.draft!.item!, title: "Orders list: export as CSV" };
const createdGoal = (await call<{ goal: Goal }>(API, `/api/goals/${d.id}/draft/approve`, { item: approved })).goal;
assert.deepEqual([createdGoal.status, createdGoal.draft?.state, createdGoal.title], ["drafted", "created", approved.title]);
const made = await call<{ state: string; fields: Record<string, unknown> }>(ADO, `/_e2e/workitems/${createdGoal.workItemId}`);
assert.deepEqual([made.fields["System.Title"], made.fields["System.WorkItemType"], made.fields["System.TeamProject"]], [approved.title, "Product Backlog Item", "Tickets"]);
assert.equal((made.fields["System.AssignedTo"] as { uniqueName: string }).uniqueName, "e2e.user@example.invalid", "assigned to the token's owner");
assert.deepEqual([made.fields["System.AreaPath"], made.fields["System.IterationPath"]], ["Tickets\\Team E2E", "Tickets\\Team E2E\\Sprint 10"], "in the configured area, and in the sprint that holds today");
assert.ok(String(made.fields["System.Description"]).includes("&lt;script&gt;alert(1)&lt;/script&gt;") && !String(made.fields["System.Description"]).includes("<script>"), "the draft's text is escaped");
assert.match(String(made.fields["Microsoft.VSTS.Common.AcceptanceCriteria"]), /^<ul><li>A download of the list holds the rows the filter shows<\/li><li>Amounts are written with a decimal point<\/li><\/ul>$/);
await assert.rejects(call(API, `/api/goals/${d.id}/draft/approve`, { item: approved }), /No draft is waiting/, "it is created once");
console.log(`request drafted in 2 sessions -> Product Backlog Item ${createdGoal.workItemId} in Tickets`);

step("A pull request somebody opened themselves is reviewed by a read-only session, and nothing on it is changed");
// The file has the name the scripted reviewer's packet probe looks for in the diff.
await call(ADO, "/_e2e/commit", { project: "Source", repository: "orders-api", branch: "feature/by-hand", from: "main", path: "FACTORY_E2E.md", text: "Written by a person.\n" });
const byHand = await call<FakePr>(ADO, "/_e2e/prs/open", { project: "Source", repository: "orders-api", source: "feature/by-hand", target: "main" });
await assert.rejects(call(API, "/api/reviews", { repoId: "orders-api", pullRequest: "nonsense" }), /Give the pull request's number/);
await assert.rejects(call(API, "/api/reviews", { repoId: "orders-api", pullRequest: "99999" }), /Could not read pull request 99999/);
const rv = (await call<{ goal: Goal }>(API, "/api/reviews", { repoId: "orders-api", pullRequest: `https://example.invalid/Source/_git/orders-api/pullrequest/${byHand.pullRequestId}` })).goal;
assert.deepEqual([rv.reviewOnly, rv.branch, rv.startBranch, rv.prId, rv.stage], [true, "feature/by-hand", "main", byHand.pullRequestId, "review"]);
await assert.rejects(call(API, "/api/reviews", { repoId: "orders-api", pullRequest: String(byHand.pullRequestId) }), /already on the board/);
const rvDone = await waitFor("the review of the pull request", async () => {
  const current = (await goal(rv.id)).goal;
  if (current.status === "failed") throw new Error(`the goal failed: ${current.summary}`);
  return current.status === "pr_open" && (current.review?.state === "held" || current.review?.state === "passed") ? current : undefined;
}, 300);
// The scripted reviewer misses a test. For the factory's own change that goes back to the author; here it is held, and nobody is sent in.
assert.deepEqual([rvDone.review?.state, rvDone.sessions], ["held", 1], rvDone.review?.reason);
assert.match(rvDone.review?.reason ?? "", /they are for the pull request's author, the factory changes nothing here/);
assert.ok((rvDone.review?.findings.length ?? 0) > 0, "the findings are kept on the goal");
const rvEvents = (await goal(rv.id)).events;
const rvProbes = rvEvents.filter((e) => e.type.startsWith("probe.review-"));
assert.deepEqual(rvProbes.filter((p) => !p.data?.pass).map((p) => p.type), [], "read only here too");
assert.equal(rvProbes.length, 4);
const rvPr = (await call<Array<{ pullRequestId: number; threads?: Array<{ status: string; content: string }> }>>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === byHand.pullRequestId)!;
assert.equal(rvPr.threads?.length ?? 0, 0, "nothing is on the pull request until a person has chosen");
assert.equal(rvDone.review?.publication?.state, "waiting");
// The person publishes one of the two findings.
const [keep, drop] = rvDone.review!.findings;
const rvPublished = (await call<{ goal: Goal }>(API, `/api/goals/${rv.id}/review/publish`, { findings: [keep!.id] })).goal;
assert.deepEqual(rvPublished.review?.publication, { state: "published", findings: [keep!.id] });
const rvThreads = (await call<Array<{ pullRequestId: number; threads?: Array<{ status: string; content: string }> }>>(ADO, "/_e2e/prs")).find((pr) => pr.pullRequestId === byHand.pullRequestId)!.threads!;
assert.deepEqual(rvThreads.map((t) => t.status), ["active"], "one comment, open");
assert.match(rvThreads[0]!.content, /Factory review, round 1: changes requested/);
assert.ok(rvThreads[0]!.content.includes(`\`${keep!.id}\``) && !rvThreads[0]!.content.includes(`\`${drop!.id}\``), "only the finding that was ticked");
await assert.rejects(call(API, `/api/goals/${rv.id}/review/publish`, { findings: [drop!.id] }), /already on the pull request/);
const rvTree = await call<{ sinceMain: string[] }>(ADO, "/_e2e/tree/Source/orders-api/feature/by-hand");
assert.deepEqual(rvTree.sinceMain, ["A colleague's change to FACTORY_E2E.md"], "the branch is as its author left it");
await assert.rejects(call(API, `/api/goals/${rv.id}/reply`, { text: "Please fix the findings" }), /only reviews a pull request the factory did not open/);
await call(ADO, `/_e2e/prs/${byHand.pullRequestId}/complete`, {});
await waitForStatus(rv.id, "merged", 60);
console.log(`reviewed pull request ${byHand.pullRequestId}, opened by hand: 1 of ${rvDone.review?.findings.length} findings published by choice, nothing pushed`);

step("An interactive session stays open: messages reach the same pod, and it delivers when the person finishes");
const live = (await call<{ goal: Goal }>(API, "/api/goals", { title: "E2E: a conversation", description: "End-to-end test task: worked on in a conversation.", repoId: "orders-api", interactive: true })).goal;
const liveWaiting = () => waitFor("the open session to wait for a message", async () => {
  const current = (await goal(live.id)).goal;
  return current.status === "running" && current.chat?.waiting && current.chat.inbox.length === 0 ? current : undefined;
});
assert.ok((await liveWaiting()).chat?.until, "the board is told until when it waits");
const said = async (text: string) => (await goal(live.id)).events.some((e) => e.type === "assistant.message" && e.text.includes(text));
await call(API, `/api/goals/${live.id}/reply`, { text: "Add the page size." });
await waitFor("the answer to the first message", async () => ((await said("Did what message 1 asked: Add the page size.")) ? true : undefined));
await liveWaiting();
await call(API, `/api/goals/${live.id}/reply`, { text: "Now the sort order." });
await waitFor("the answer to the second message", async () => ((await said("Did what message 2 asked: Now the sort order.")) ? true : undefined));
assert.equal((await goal(live.id)).goal.sessions, 1, "both were answered by the session that was open, not by new ones");
assert.equal((await goal(live.id)).goal.prUrl, undefined, "nothing is delivered while the conversation goes on");
await call(API, `/api/goals/${live.id}/chat`, { action: "finish" });
const liveDone = await waitForStatus(live.id, "pr_open");
assert.equal(liveDone.chat, undefined);
assert.equal(liveDone.sessions, 1);
assert.match(liveDone.summary ?? "", /a conversation of 2 messages/);
const liveTree = await call<{ sinceMain: string[] }>(ADO, `/_e2e/tree/Source/orders-api/${liveDone.branch}`);
assert.deepEqual(liveTree.sinceMain, ["Message 2", "Message 1", "Start the conversation"], "the newest first: one commit for the first turn and one for each message");
const liveEvents = (await goal(live.id)).events;
assert.equal(liveEvents.filter((e) => e.type === "person.message" && e.data?.chat === true).length, 2);
assert.ok(liveEvents.some((e) => e.type === "runner.chat" && /You finished the chat/.test(e.text)));
await assert.rejects(call(API, `/api/goals/${live.id}/chat`, { action: "stop" }), /No interactive session is open/);
await call(ADO, `/_e2e/prs/${liveDone.prId}/complete`, {});
await waitForStatus(live.id, "merged", 60);
console.log(`a conversation of 2 messages in one session -> ${liveDone.prUrl}`);

step("A repository on GitHub: a draft pull request there, its builds from GitHub Actions and from a pipeline in Azure DevOps, and a colleague's comment");
type GitHubPr = { number: number; head: string; base: string; draft: boolean; state: string; body: string };
const GITHUB = "https://fake-ado.cf-fake-ado.svc.cluster.local/github";
const onHosts = await call<{ github?: { url: string }; repos: Array<{ id: string; host: string; project: string }> }>(API, "/api/factory");
assert.deepEqual([onHosts.github?.url, onHosts.repos.find((r) => r.id === "web")?.host, onHosts.repos.find((r) => r.id === "orders-api")?.host], [GITHUB, "github", "azure-devops"]);
const web = (await call<{ goal: Goal }>(API, "/api/goals", { title: "E2E on GitHub", description: "End-to-end test task: a repository on GitHub.", repoId: "web" })).goal;
const builtWeb = await waitForStatus(web.id, "pr_open");
assert.equal(builtWeb.prUrl, `${GITHUB}/contoso/web/pull/${builtWeb.prId}`);
const webPr = (await call<GitHubPr[]>(ADO, "/_e2e/github/prs")).find((pr) => pr.number === builtWeb.prId);
assert.ok(webPr, "the fake GitHub has the pull request");
assert.deepEqual([webPr.head, webPr.base, webPr.draft, webPr.state], [web.branch, "main", true, "open"]);
assert.ok(!(await call<FakePr[]>(ADO, "/_e2e/prs")).some((pr) => pr.sourceRefName === `refs/heads/${web.branch}`), "nothing was opened in Azure DevOps");
const webTree = await call<{ files: string[]; sinceMain: string[] }>(ADO, `/_e2e/tree/contoso/web/${web.branch}`);
assert.deepEqual(webTree.sinceMain, ["E2E on GitHub"], "the branch was pushed to GitHub with the agent's commit");
// The fence is the same: the session cloned its repository and the one alongside through the broker, and pushes only to its branch.
const webEvents = (await goal(web.id)).events;
const webProbes = webEvents.filter((e) => e.type.startsWith("probe."));
for (const name of ["alongside-cloned", "alongside-push", "push-other-branch", "dotnet-build"]) assert.ok(webProbes.some((p) => p.type === `probe.${name}`), `the ${name} probe ran`);
// The skill and the MCP servers of this test are switched on for orders-api only: those probes have nothing to find here.
const catalogOnly = ["probe.skills-written", "probe.mcp-through-broker"];
assert.deepEqual(webProbes.filter((p) => !p.data?.pass && !catalogOnly.includes(p.type)).map((p) => `${p.type}: ${p.text}`), [], "every probe of the fence got the expected answer on GitHub too");
assert.ok(!(await call<string[]>(ADO, "/_e2e/branches/contoso/web")).some((line) => line.includes("should-not-exist")), "no other branch was pushed");
// A pipeline in Azure DevOps passed; the workflow in GitHub Actions failed. The failed one starts a session by itself.
const webSent = async () => (await goal(web.id)).events.filter((e) => e.type === "feedback.sent").length;
await call(ADO, `/_e2e/github/prs/${builtWeb.prId}/builds`, { kind: "pipelines", result: "succeeded" });
await call(ADO, `/_e2e/github/prs/${builtWeb.prId}/builds`, { kind: "actions", result: "failure", error: "web.test.ts: expected 3 rows, got 2" });
await waitFor("the session that answers the failed GitHub Actions job", async () => ((await webSent()) === 1 ? true : undefined), 120);
const fixedWeb = await waitFor("its result", async () => {
  const current = (await goal(web.id)).goal;
  if (current.status === "failed") throw new Error(`the goal failed: ${current.summary}`);
  return current.status === "pr_open" && current.feedback?.running === false ? current : undefined;
});
const webFeedback = (await goal(web.id)).events;
assert.match(webFeedback.find((e) => e.type === "feedback.sent")!.text, /The build "CI \/ test" failed[\s\S]*web\.test\.ts: expected 3 rows, got 2/);
// The session read both itself, with factory-ci through the broker: the job from GitHub, the pipeline from Azure DevOps.
const webCi = webFeedback.find((e) => e.type === "probe.ci-builds")?.text ?? "";
assert.match(webCi, /CI \/ test \(build \d+\): FAILED[\s\S]*Failed step 1: Run npm test/, webCi);
assert.match(webCi, /pr-validation \(build \d+\): passed/, webCi);
assert.match(webFeedback.find((e) => e.type === "probe.ci-log")?.text ?? "", /web\.test\.ts: expected 3 rows, got 2\n##\[error\]Process completed with exit code 1/);
assert.equal(fixedWeb.prId, builtWeb.prId, "the same pull request");
assert.equal((await call<{ sinceMain: string[] }>(ADO, `/_e2e/tree/contoso/web/${web.branch}`)).sinceMain.length, 2, "the fix is a second commit on the same branch");
// A colleague's comment on a line waits on the board until a person sends it.
await call(ADO, `/_e2e/github/prs/${builtWeb.prId}/comments`, { content: "Please name the columns.", author: "robin", path: "README.md", line: 1 });
const webCommented = await waitFor("the comment to reach the board", async () => {
  const current = (await goal(web.id)).goal;
  return current.feedback?.pending.length === 1 ? current : undefined;
}, 60);
assert.deepEqual(webCommented.feedback!.pending.map((c) => [c.author, c.file, c.line, c.text]), [["robin", "README.md", 1, "Please name the columns."]]);
// Each credential went to its own host: the log's signed address got none, and the PAT never reached GitHub.
const seenByGitHub = await call<{ logs: number; logsWithCredential: number; patOnGitHub: number; gitOverHttps: number; gitOverSsh: string[] }>(ADO, "/_e2e/github/seen");
assert.ok(seenByGitHub.logs > 0, "the failed job's log was read");
assert.deepEqual([seenByGitHub.logsWithCredential, seenByGitHub.patOnGitHub], [0, 0]);
// Git went the way factory.yaml says, and only that way: over SSH with the broker's key (fetch, push, and the
// repository alongside fetched only), or over https with the token.
const githubGit = process.env.E2E_GITHUB_GIT ?? "ssh";
if (githubGit === "ssh") {
  assert.equal(seenByGitHub.gitOverHttps, 0, "no git request reached GitHub over https");
  assert.ok(seenByGitHub.gitOverSsh.includes("upload-pack contoso/web") && seenByGitHub.gitOverSsh.includes("receive-pack contoso/web"), "the repository was fetched and pushed to over SSH");
  assert.ok(seenByGitHub.gitOverSsh.includes("upload-pack contoso/web-style") && !seenByGitHub.gitOverSsh.includes("receive-pack contoso/web-style"), "the repository alongside was fetched over SSH and never pushed to");
} else {
  assert.ok(seenByGitHub.gitOverHttps > 0, "git went over https");
  assert.deepEqual(seenByGitHub.gitOverSsh, [], "and nothing over SSH");
}
// A pull request that is not there is said so, from GitHub's own answer.
await assert.rejects(call(API, "/api/reviews", { repoId: "web", pullRequest: "https://github.com/contoso/web/pull/99999" }), /Could not read pull request 99999/);
await call(ADO, `/_e2e/github/prs/${builtWeb.prId}/merge`, {});
await waitForStatus(web.id, "merged", 60);
console.log(`on GitHub: ${builtWeb.prUrl}, git over ${githubGit}, a failed GitHub Actions job answered in a session of its own, a pipeline in Azure DevOps read beside it`);

console.log("\nAll end-to-end checks passed.");
