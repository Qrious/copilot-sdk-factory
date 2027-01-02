import assert from "node:assert/strict";
import { test } from "node:test";
import { autonomyLevel, computeMetrics, parseConfig, verifySessionToken, type Goal, type PrFeedback, type TicketDetail } from "@cf/shared";
import { Factory, type PullRequestDetails, conversation, ruleVersion, sameItem, slug, type PullRequestWatcher } from "../../../apps/api/src/factory.ts";
import { sessionJob, type Launcher, type SessionState } from "../../../apps/api/src/launcher.ts";
import { podEvent } from "../../../apps/api/src/server.ts";
import { MemoryStore } from "../../../apps/api/src/store.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 1 }
`);

const roomy = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxOpenPullRequests: 2, pauseAfterFailures: 2 }
`);

class FakeLauncher implements Launcher {
  launched: Array<{ goal: Goal; token: string }> = [];
  states = new Map<string, SessionState>();
  failNext = false;
  async launch(goal: Goal, token: string): Promise<void> {
    if (this.failNext) throw new Error("quota exceeded");
    this.launched.push({ goal, token });
    this.states.set(goal.id, "active");
  }
  async state(goal: Goal): Promise<SessionState> {
    return this.states.get(goal.id) ?? "missing";
  }
  stopped: string[] = [];
  async stop(goal: Goal): Promise<void> {
    this.stopped.push(goal.id);
    this.states.delete(goal.id);
  }
}

class FakePullRequests implements PullRequestWatcher {
  states = new Map<number, "active" | "completed" | "abandoned">();
  heads = new Map<number, string>();
  async state(goal: Goal) {
    const head = this.heads.get(goal.prId!);
    return head ? { state: this.states.get(goal.prId!) ?? "active", head } : this.states.get(goal.prId!) ?? "active";
  }
}

/** Starts a goal and finishes its session with the given outcome. */
async function runOne(factory: Factory, outcome: Record<string, unknown>): Promise<Goal> {
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  return factory.finish(goal.id, outcome);
}

const task = { title: "Add CSV export", description: "Add a CSV export to the orders list.", repoId: "orders-api" };

test("slug", () => {
  assert.equal(slug("Add CSV export (orders)!"), "add-csv-export-orders");
  assert.equal(slug("???"), "task");
});

test("a queued task starts one session at a time and finishes with a PR", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(config, store, launcher, "key");
  const first = await factory.createAdhocGoal(task);
  const second = await factory.createAdhocGoal({ ...task, title: "Second task" });
  await factory.tick();

  assert.equal(launcher.launched.length, 1);
  assert.equal((await store.getGoal(first.id))?.status, "running");
  assert.equal((await store.getGoal(second.id))?.status, "queued");
  assert.match(first.branch, /^factory\/[a-z0-9]+-add-csv-export$/);
  const claims = verifySessionToken(launcher.launched[0]!.token, "key");
  assert.equal(claims?.goalId, first.id);
  assert.equal(claims?.repoId, "orders-api");

  const done = await factory.finish(first.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1" });
  assert.equal(done.status, "pr_open");
  assert.equal(done.stage, "review");
  await factory.tick();
  assert.equal(launcher.launched.length, 2);
  await assert.rejects(factory.finish(first.id, { outcome: "failed" }), /not running/);
});

test("a pushed result without a PR link, and a failed launch, both fail the goal", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(config, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal((await factory.finish(goal.id, { outcome: "pushed", summary: "x" })).status, "failed");

  launcher.failNext = true;
  const other = await factory.createAdhocGoal(task);
  await factory.tick();
  const failed = await store.getGoal(other.id);
  assert.equal(failed?.status, "failed");
  assert.match(failed?.summary ?? "", /quota exceeded/);
});

test("a pod that ends without reporting fails the goal after the grace period", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(config, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  launcher.states.set(goal.id, "failed");
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "running", "still inside the grace period");
  // Age the goal past the grace period.
  const stored = (store as unknown as { goals: Map<string, Goal> }).goals;
  stored.set(goal.id, { ...stored.get(goal.id)!, updatedAt: new Date(Date.now() - 60_000).toISOString() });
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "failed");
});

test("input is validated", async () => {
  const factory = new Factory(config, new MemoryStore(), new FakeLauncher(), "key");
  await assert.rejects(factory.createAdhocGoal({ ...task, repoId: "nope" }), /No repository/);
  await assert.rejects(factory.createAdhocGoal({ ...task, title: "x" }), /title/);
});

test("the session job is fenced", async () => {
  const goal = await new Factory(config, new MemoryStore(), new FakeLauncher(), "key").createAdhocGoal(task);
  const job = sessionJob(goal, "tok", {
    namespace: "cf-sessions", image: "cf-runner:dev", runtimeClass: "sysbox-runc", egressIp: "10.43.0.53",
    brokerIp: "10.43.0.54", brokerHost: "broker.cf.internal", timeoutMinutes: 45, memory: "4Gi", cpu: "2",
  }) as { spec: { template: { spec: Record<string, unknown> } } };
  const pod = job.spec.template.spec;
  assert.equal((job as unknown as { metadata: { name: string } }).metadata.name, `cf-session-${goal.id}-1`, "each session of a goal has its own Job");
  assert.equal(pod.runtimeClassName, "sysbox-runc");
  assert.equal(pod.hostUsers, false);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.dnsPolicy, "None");
  assert.deepEqual(pod.dnsConfig, { nameservers: ["10.43.0.53"] });
  // Only certificates are mounted, and those for package signatures apart from those for TLS.
  assert.deepEqual(pod.volumes, [
    { name: "factory-trust", configMap: { name: "cf-session-trust", optional: true } },
    { name: "extra-ca", configMap: { name: "cf-extra-ca", optional: true } },
    { name: "nuget-signing-ca", configMap: { name: "cf-nuget-signing-ca", optional: true } },
  ]);
  // A session is told nothing about the node it runs on; only the e2e test's stand-in agent gets the node's address, to check it is out of reach.
  const names = (j: unknown) => (j as { spec: { template: { spec: { containers: Array<{ env: Array<{ name: string }> }> } } } }).spec.template.spec.containers[0]!.env.map((e) => e.name);
  assert.equal(names(job).includes("FACTORY_NODE_IP"), false);
  const settings = { namespace: "cf-sessions", image: "cf-runner:dev", runtimeClass: "", egressIp: "10.43.0.53", brokerIp: "10.43.0.54", brokerHost: "broker.cf.internal", timeoutMinutes: 45, memory: "4Gi", cpu: "2" };
  assert.equal(names(sessionJob(goal, "tok", { ...settings, agent: "scripted" })).includes("FACTORY_NODE_IP"), true);
});

test("backpressure: no session starts while the review queue is full, and a merged PR frees a place", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const prs = new FakePullRequests();
  const factory = new Factory(roomy, store, launcher, "key", { pullRequests: prs, prCheckMs: 0 });
  await runOne(factory, { outcome: "pushed", summary: "a", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await runOne(factory, { outcome: "pushed", summary: "b", prUrl: "https://dev.azure.com/pr/2", prId: 2 });
  const third = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal((await store.getGoal(third.id))?.status, "queued");
  assert.match((await factory.status()).held ?? "", /2 draft pull requests are waiting for review/);

  prs.states.set(1, "completed");
  await factory.tick();
  assert.equal((await store.getGoal(third.id))?.status, "running");
  assert.equal((await store.listGoals()).find((g) => g.prId === 1)?.status, "merged");
});

test("stop trigger: failures in a row pause the factory until a person resumes it", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key");
  await runOne(factory, { outcome: "failed", summary: "boom" });
  assert.equal((await factory.status()).paused, false, "one failure is not a pattern");
  await runOne(factory, { outcome: "no_changes", summary: "nothing" });
  await runOne(factory, { outcome: "failed", summary: "boom" });
  assert.equal((await factory.status()).paused, false, "a good run in between resets the count");
  await runOne(factory, { outcome: "failed", summary: "boom" });
  const status = await factory.status();
  assert.equal(status.paused, true);
  assert.equal(status.by, "trigger");

  const queued = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal((await store.getGoal(queued.id))?.status, "queued");
  assert.equal((await factory.status()).held, "The factory is paused");

  await factory.resume();
  await factory.tick();
  assert.equal((await store.getGoal(queued.id))?.status, "running");
  await factory.finish(queued.id, { outcome: "failed", summary: "again" });
  assert.equal((await factory.status()).paused, false, "failures before the resume do not count");
});

test("kill switch: pausing with stopRunning stops running sessions; a stopped session cannot report", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(roomy, store, launcher, "key");
  const running = await factory.createAdhocGoal(task);
  await factory.tick();
  const status = await factory.pause({ stopRunning: true, reason: "Something is off" });
  assert.equal(status.paused, true);
  assert.equal(status.reason, "Something is off");
  assert.deepEqual(launcher.stopped, [running.id]);
  assert.equal((await store.getGoal(running.id))?.status, "stopped");
  await assert.rejects(factory.finish(running.id, { outcome: "pushed", prUrl: "https://x", prId: 1 }), /not running/);
  await assert.rejects(factory.stop(running.id), /only a queued, running or waiting goal/);

  const queued = await factory.createAdhocGoal(task);
  assert.equal((await factory.stop(queued.id)).status, "stopped");
  await factory.resume();
  await factory.tick();
  assert.equal(launcher.launched.length, 1, "a stopped goal never starts");
});

test("replies: only to a finished goal; a follow-up keeps the pull request, skips backpressure, and gets the conversation", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(roomy, store, launcher, "key", { pullRequests: new FakePullRequests(), prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await assert.rejects(factory.reply(goal.id, { text: "Hold on" }), /still going/);
  await factory.record(goal.id, [{ at: new Date().toISOString(), type: "runner.push", text: "Pushed" }]);
  await factory.finish(goal.id, { outcome: "pushed", summary: "Added the export. Include archived orders?", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await runOne(factory, { outcome: "pushed", summary: "other", prUrl: "https://dev.azure.com/pr/2", prId: 2 });
  assert.equal((await factory.status()).openPullRequests, 2, "the review queue is full (limit 2)");

  await assert.rejects(factory.reply(goal.id, { text: "x" }), /2 to 20,000/);
  const replied = await factory.reply(goal.id, { text: "Yes, include them" });
  assert.equal(replied.status, "queued");
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "running", "a follow-up adds no pull request, so the full queue does not hold it");
  assert.equal(launcher.launched.at(-1)?.goal.sessions, 2, "the second session on the goal");

  const forSession = await factory.goalForSession(goal.id);
  assert.deepEqual(forSession.followUp, {
    message: "Yes, include them",
    history: [{ role: "agent", text: "Added the export. Include archived orders?" }],
    branchExists: true,
  });
  assert.equal(forSession.prId, 1);

  const done = await factory.finish(goal.id, { outcome: "no_changes", summary: "Archived orders were already included." });
  assert.equal(done.status, "pr_open", "an answer without new commits leaves the pull request open");
  assert.equal(done.followUp, undefined);
  assert.equal(done.prId, 1);
});

test("model: a task and a reply may pick one the factory offers; nothing picked follows the default", async () => {
  const picky = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { model: gpt-5, models: [claude-sonnet-4.5] }
`);
  const store = new MemoryStore();
  const factory = new Factory(picky, store, new FakeLauncher(), "key", { pullRequests: new FakePullRequests(), prCheckMs: 0 });
  const plain = await factory.createAdhocGoal(task);
  assert.equal(plain.model, undefined);
  assert.equal((await factory.goalForSession(plain.id)).model, undefined, "the broker fills in the default");
  await assert.rejects(factory.createAdhocGoal({ ...task, model: "made-up" }), /gpt-5, auto, claude-sonnet-4.5\). Add others under sessions.models/);

  const goal = await factory.createAdhocGoal({ ...task, title: "With a model", model: "claude-sonnet-4.5" });
  assert.equal((await factory.goalForSession(goal.id)).model, "claude-sonnet-4.5");
  await factory.stop(plain.id);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await assert.rejects(factory.reply(goal.id, { text: "Try again", model: "nope" }), /Pick one of the models/);
  assert.equal((await factory.reply(goal.id, { text: "Same model" })).model, "claude-sonnet-4.5", "a reply without a model keeps the goal's");
});

test("conversation: replies and session endings, oldest first, without the newest reply", () => {
  const event = (seq: number, type: string, text: string) => ({ goalId: "g", seq, at: "", type, text });
  assert.deepEqual(conversation([
    event(1, "factory.queued", "Task queued"),
    event(2, "assistant.message", "thinking"),
    event(3, "factory.pr_open", "First summary"),
    event(4, "person.message", "First reply"),
    event(5, "factory.failed", "It broke"),
    event(6, "person.message", "Try again"),
  ]), [
    { role: "agent", text: "First summary" },
    { role: "person", text: "First reply" },
    { role: "agent", text: "It broke" },
  ]);
});

test("replies: capped per goal, and a reply can save an instruction for the repository", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key");
  const goal = await runOne(factory, { outcome: "no_changes", summary: "Nothing to do?" });
  await factory.reply(goal.id, { text: "Look again", saveAsInstruction: "Check the export module first." });
  assert.deepEqual((await store.listInstructions("orders-api")).map((i) => [i.text, i.goalId]), [["Check the export module first.", goal.id]]);
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "factory.instruction"));
  await factory.tick();
  await factory.finish(goal.id, { outcome: "no_changes", summary: "Still nothing" });
  await factory.reply(goal.id, { text: "Once more" });
  await factory.tick();
  await factory.finish(goal.id, { outcome: "no_changes", summary: "Nothing" });
  assert.equal((await factory.status()).followUps, 2);
  await assert.rejects(factory.reply(goal.id, { text: "And again" }), /2 follow-ups, the limit/);

  await assert.rejects(factory.saveInstruction({ repoId: "nope", text: "x y" }), /No repository/);
  const saved = await factory.saveInstruction({ repoId: "orders-api", text: "Another rule" });
  assert.equal(await store.deleteInstruction(saved.id), true);
  assert.equal(await store.deleteInstruction(saved.id), false);
});

test("a Docker engine goes to build sessions only: for every repository with sessions.docker, unless the repository says no", async () => {
  class Needs extends FakeLauncher {
    docker: Array<boolean | undefined> = [];
    override async launch(goal: Goal, token: string, needs?: { docker?: boolean }): Promise<void> {
      this.docker.push(needs?.docker);
      return super.launch(goal, token);
    }
  }
  const yamlFor = (repo: string, rest: string) => parseConfig(`azureDevOps:\n  organization: https://dev.azure.com/contoso\n  tickets: { project: Tickets }\n  repos: [{ id: orders-api, project: Source A, repository: orders-api${repo} }]\n${rest}`);
  const started = async (repo: string, rest: string) => {
    const launcher = new Needs();
    const factory = new Factory(yamlFor(repo, rest), new MemoryStore(), launcher, "key");
    await factory.createAdhocGoal(task);
    await factory.tick();
    return launcher.docker;
  };
  assert.deepEqual(await started("", ""), [false]);
  assert.deepEqual(await started("", "sessions: { docker: true }\n"), [true]);
  assert.deepEqual(await started(", docker: false", "sessions: { docker: true }\n"), [false]);
  assert.deepEqual(await started(", docker: true", ""), [true]);
  // A plan session only reads: no engine, even with Docker on for everything.
  assert.deepEqual(await started("", "sessions: { docker: true }\nplan: { enabled: true }\n"), [false]);
});

test("the session job: a repository's own resources, and Docker starts as root only when asked", async () => {
  const goal = await new Factory(config, new MemoryStore(), new FakeLauncher(), "key").createAdhocGoal(task);
  const settings = {
    namespace: "cf-sessions", image: "cf-runner:dev", runtimeClass: "sysbox-runc", egressIp: "10.43.0.53",
    brokerIp: "10.43.0.54", brokerHost: "broker.cf.internal", timeoutMinutes: 45, memory: "4Gi", cpu: "2",
  };
  type Container = { env: Array<{ name: string; value: string }>; resources: { limits: { memory: string; cpu: string } }; securityContext?: { runAsUser: number } };
  const container = (job: Record<string, unknown>) => (job as { spec: { template: { spec: { containers: Container[] } } } }).spec.template.spec.containers[0]!;
  const plain = container(sessionJob(goal, "tok", settings));
  assert.equal(plain.securityContext, undefined, "the runner's own image user (node) by default");
  assert.equal(plain.env.some((e) => e.name === "FACTORY_DOCKER"), false);
  assert.deepEqual(plain.resources.limits, { memory: "4Gi", cpu: "2" });
  const aspire = container(sessionJob(goal, "tok", settings, { memory: "10Gi", cpu: "4", docker: true }));
  assert.deepEqual(aspire.resources.limits, { memory: "10Gi", cpu: "4" });
  assert.equal(aspire.securityContext?.runAsUser, 0);
  assert.ok(aspire.env.some((e) => e.name === "FACTORY_DOCKER" && e.value === "1"));
});

const ticketsConfig = (startTasks: boolean) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { startTasks: ${startTasks} }
  repos: [{ id: orders-api, project: Orders, repository: orders-api }]
sessions: { maxConcurrent: 5 }
`);
const detail = (id: number, type: string, extra: Partial<TicketDetail> = {}): TicketDetail => ({
  id, title: `Item ${id}`, type, state: "Active", project: "Orders", areaPath: "Orders", iterationPath: "Orders", tags: [], changedAt: "",
  url: `https://dev.azure.com/contoso/Orders/_workitems/edit/${id}`, matched: true, done: false, comments: [], ...extra,
});

test("ticket goals: what the work item's own fields say is kept with the goal, and an item that does not say what done is can be checked first", async () => {
  const yaml = (plan: string) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { startTasks: true }
  repos: [{ id: orders-api, project: Orders, repository: orders-api }]
sessions: { maxConcurrent: 5 }
${plan}`);
  const ready = detail(20, "Product Backlog Item", { descriptionHtml: "<p>Export</p>", acceptanceCriteriaHtml: "<ol><li>One row per order</li></ol>" });
  const thin = detail(21, "Product Backlog Item", { descriptionHtml: "<p>Make the export better</p>" });
  const task = detail(22, "Task", { parentId: 20 });

  const off = new Factory(yaml(""), new MemoryStore(), new FakeLauncher(), "key");
  const built = await off.createTicketGoal(thin, undefined, { repoId: "orders-api" });
  assert.deepEqual([built.stage, built.plan, built.readiness], ["build", undefined, { level: "vague", notes: ["a short description", "no acceptance criteria"] }]);

  const store = new MemoryStore();
  const unready = new Factory(yaml("plan: { workItems: unready }"), store, new FakeLauncher(), "key");
  const direct = await unready.createTicketGoal(ready, undefined, { repoId: "orders-api" });
  assert.deepEqual([direct.stage, direct.readiness?.level], ["build", "ready"]);
  const checked = await unready.createTicketGoal(thin, undefined, { repoId: "orders-api" });
  assert.deepEqual([checked.stage, checked.plan?.state], ["design", "queued"]);
  assert.match((await store.listEvents(checked.id))[0]!.text, /Vague: a short description, no acceptance criteria, so it is checked before it is built/);
  const under = await unready.createTicketGoal(task, ready, { repoId: "orders-api" });
  assert.deepEqual([under.stage, under.readiness?.notes], ["build", ["1 acceptance criterion on its Product Backlog Item"]], "a bare task counts by the item it belongs to");

  const always = new Factory(yaml("plan: { workItems: always }"), new MemoryStore(), new FakeLauncher(), "key");
  assert.equal((await always.createTicketGoal(ready, undefined, { repoId: "orders-api" })).stage, "design");
});

test("ticket goals: a backlog item, a task only when allowed, with its parent as context, once at a time", async () => {
  const pbi = detail(10, "Product Backlog Item", { descriptionHtml: "<p>As a user</p>", acceptanceCriteriaHtml: "<ol><li>A button</li></ol>" });
  const task = detail(11, "Task", { parentId: 10, descriptionHtml: "<div>Write the <b>CSV</b> writer</div>" });

  const off = new Factory(ticketsConfig(false), new MemoryStore(), new FakeLauncher(), "key");
  await assert.rejects(off.createTicketGoal(task, pbi, { repoId: "orders-api" }), /Starting from a Task is off/);
  const item = await off.createTicketGoal(pbi, undefined, { repoId: "orders-api" });
  assert.deepEqual([item.source, item.workItemId, item.workItemType, item.parentWorkItemId], ["ticket", 10, "Product Backlog Item", undefined]);
  assert.match(item.description, /## Acceptance criteria\n\n- A button/);
  assert.match(item.branch, /^factory\/[a-z0-9]+-10-item-10$/);
  await assert.rejects(off.createTicketGoal(pbi, undefined, { repoId: "orders-api" }), /already in the factory/);

  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const on = new Factory(ticketsConfig(true), store, launcher, "key");
  const first = await on.createTicketGoal(task, pbi, { repoId: "orders-api", note: "Use semicolons" });
  assert.equal(first.parentWorkItemId, 10);
  assert.match(first.description, /Write the CSV writer/);
  assert.match(first.description, /Use semicolons/);
  assert.match(first.description, /# Context: the Product Backlog Item this task belongs to\n\nProduct Backlog Item 10: Item 10/);
  assert.match(first.description, /Do this task only/);
  const sibling = await on.createTicketGoal(detail(12, "Task", { parentId: 10 }), pbi, { repoId: "orders-api" });
  await on.tick();
  assert.equal((await store.getGoal(first.id))?.status, "running");
  assert.equal((await store.getGoal(sibling.id))?.status, "queued", "tasks of one item run one after another");
  assert.equal(sameItem(first, sibling), true);
  await on.finish(first.id, { outcome: "no_changes", summary: "x" });
  await on.tick();
  assert.equal((await store.getGoal(sibling.id))?.status, "running");
});

test("a finished goal can be removed from the board and stays in the store; an unfinished one cannot", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key");
  const failed = await runOne(factory, { outcome: "failed", summary: "It did not build" });
  const removed = await factory.remove(failed.id);
  assert.ok(removed.removedAt, "the goal is marked as removed");
  assert.equal(removed.status, "failed", "its status is kept, so Metrics still counts it");
  assert.equal((await store.listGoals()).length, 1, "nothing is deleted");
  assert.equal((await factory.remove(failed.id)).removedAt, removed.removedAt, "removing it again changes nothing");

  const open = await runOne(factory, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/contoso/p/_git/r/pullrequest/1", prId: 1 });
  await assert.rejects(factory.remove(open.id), /only a finished goal can be removed/);
  const queued = await factory.createAdhocGoal(task);
  await assert.rejects(factory.remove(queued.id), /only a finished goal can be removed/);
  await assert.rejects(factory.remove("nope"), /No such goal/);
});

test("usage: a goal adds up what its model calls used, and the status carries the budget a session reported", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key", { pullRequests: new FakePullRequests(), prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  const at = new Date().toISOString();
  assert.equal((await factory.status()).budget, undefined);
  await factory.record(goal.id, [
    { at, type: "assistant.usage", text: "", data: { inputTokens: 40_000, outputTokens: 2_000, cost: 1 } },
    { at, type: "assistant.usage", text: "", data: { inputTokens: 10_000, outputTokens: 500 } },
    { at, type: "session.quota", text: "", data: { unit: "requests", remainingPercent: 72, available: 1080, entitled: 1500, account: "someone" } },
  ]);
  assert.deepEqual((await store.getGoal(goal.id))?.usage, { tokens: 52_500, cost: 1 });
  assert.deepEqual((await factory.status()).budget, { at, unit: "requests", remainingPercent: 72, available: 1080, entitled: 1500 });
  // A report with nothing readable in it leaves the last budget in place.
  await factory.record(goal.id, [{ at, type: "session.quota", text: "", data: { remainingPercent: "all of it" } }]);
  assert.equal((await factory.status()).budget?.remainingPercent, 72);
  // It is still known after the API starts again, and after a pause and a resume.
  const restarted = new Factory(roomy, store, new FakeLauncher(), "key", { pullRequests: new FakePullRequests(), prCheckMs: 0 });
  assert.equal((await restarted.status()).budget?.remainingPercent, 72);
  await restarted.pause({});
  await restarted.resume();
  assert.equal((await restarted.status()).budget?.remainingPercent, 72);
});

test("branch names: from factory.yaml's pattern, then from the one set on the board; goals that exist keep theirs", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key", { pullRequests: new FakePullRequests(), prCheckMs: 0 });
  const first = await factory.createAdhocGoal(task);
  assert.equal(first.branch, `factory/${first.id}-add-csv-export`);
  assert.deepEqual(await factory.branchPattern(), { pattern: "factory/<goal-id>-<work-item-id>-<work-slug>", default: "factory/<goal-id>-<work-item-id>-<work-slug>" });

  await assert.rejects(factory.setBranchPattern({ branchName: "feature/<ticket>" }), /<ticket> is not a placeholder/);
  await assert.rejects(factory.setBranchPattern({ branchName: "feature/<pbi-id>" }), /same branch/);
  assert.equal((await factory.setBranchPattern({ branchName: " feature/<pbi-id>-<work-slug> " })).pattern, "feature/<pbi-id>-<work-slug>");
  const second = await factory.createAdhocGoal(task);
  assert.equal(second.branch, "feature/add-csv-export");
  assert.equal((await store.getGoal(first.id))?.branch, first.branch);

  // The same title again: the name is taken, so the next goal gets a number.
  assert.equal((await factory.createAdhocGoal(task)).branch, "feature/add-csv-export-2");
  assert.equal((await factory.createAdhocGoal(task)).branch, "feature/add-csv-export-3");

  // A pause and a resume rewrite the factory's state; the pattern is not part of it.
  await factory.pause({});
  await factory.resume();
  assert.equal((await factory.branchPattern()).pattern, "feature/<pbi-id>-<work-slug>");
  assert.equal((await factory.setBranchPattern({ branchName: "" })).pattern, "factory/<goal-id>-<work-item-id>-<work-slug>");
});

const reviewed = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos:
    - { id: orders-api, project: Source A, repository: orders-api }
    - { id: portal-web, project: Source B, repository: portal-web, review: false }
sessions: { maxConcurrent: 5, maxOpenPullRequests: 5 }
review: { enabled: true, maxRounds: 2 }
`);

const verdict = (over: Record<string, unknown> = {}) => ({
  verdict: "approve", summary: "Does what the task asks.",
  hunks: [{ file: "src/export.ts", hunk: "*", class: "task", evidence: "the task asks for it", covered_by: ["tests/export.test.ts"] }],
  functional_impact: { present: false, uncertain: false, description: "", evidence: "" },
  test_gaps: [], concerns: [], obsolete_tests: [], prior_findings: [], ...over,
});
const reviewReport = (verdicts: unknown[], over: Record<string, unknown> = {}) => ({
  facts: { head: "0123456789abcdef", files: [{ path: "src/export.ts", status: "M", test: false }], lines: 12, guards: [] }, verdicts, checks: [], ...over,
});
const pushed = { outcome: "pushed", summary: "Added the export.", prUrl: "https://dev.azure.com/contoso/pr/7", prId: 7 };

test("review: a pushed change goes to a review session with a read-only token before it waits for a person", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(reviewed, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal(verifySessionToken(launcher.launched[0]!.token, "key")?.review, undefined, "the author's token can push");
  assert.equal((await factory.goalForSession(goal.id)).reviewed, true);

  const queued = await factory.finish(goal.id, pushed);
  assert.deepEqual([queued.status, queued.stage, queued.review?.state, queued.prId], ["queued", "review", "queued", 7]);
  await factory.tick();
  const running = (await store.getGoal(goal.id))!;
  assert.deepEqual([running.status, running.review?.state, running.sessions, running.autoSessions], ["running", "running", 2, 1]);
  assert.equal(verifySessionToken(launcher.launched[1]!.token, "key")?.review, true);
  // The reviewer gets the author's summary as a claim, and none of the conversation.
  const forReviewer = await factory.goalForSession(goal.id);
  assert.deepEqual(forReviewer.review, { round: 1, findings: [], authorSummary: "Added the export." });
  assert.equal(forReviewer.followUp, undefined);
  await assert.rejects(factory.finish(goal.id, pushed), /it ends with a review, not a result/, "a result does not end a review");
  assert.equal((await store.getGoal(goal.id))?.status, "running", "and the review goes on");
});

test("review: a review session's pod and token last as long as its reviewers may take, not as an author's session", async () => {
  const needs: Array<{ minutes?: number }> = [];
  class Noting extends FakeLauncher {
    override async launch(goal: Goal, token: string, need?: { minutes?: number }): Promise<void> {
      needs.push(need ?? {});
      await super.launch(goal, token);
    }
  }
  const launcher = new Noting();
  const config = { ...reviewed, review: { ...reviewed.review, minutes: 40 } };
  const factory = new Factory(config, new MemoryStore(), launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  // Two reviewers, each asked twice at most for 40 minutes with 5 to correct its answer, and 10 for the clone.
  assert.deepEqual(needs.map((need) => need.minutes), [undefined, 190]);
  const left = verifySessionToken(launcher.launched[1]!.token, "key")!.exp - Date.now() / 1000;
  assert.ok(left > 190 * 60 && left < 201 * 60);
});

test("review: a token is for one session, so the author's cannot report while the reviewer runs", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(reviewed, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal(verifySessionToken(launcher.launched[0]!.token, "key")?.session, 1);
  assert.equal((await factory.goalForSession(goal.id)).session, 1);
  await assert.rejects(factory.finish(goal.id, pushed, 2), /not the goal's current session/, "a number that is not the running session's");
  await factory.finish(goal.id, pushed, 1);
  assert.equal((await factory.goalForSession(goal.id)).session, undefined, "between sessions no token counts");
  await factory.tick();
  assert.equal(verifySessionToken(launcher.launched[1]!.token, "key")?.session, 2);
  assert.equal((await factory.goalForSession(goal.id)).session, 2);
  // The author's session, number 1, is over. What it still sends is refused.
  await assert.rejects(factory.finish(goal.id, { outcome: "no_changes", summary: "late" }, 1), /not the goal's current session/);
  await assert.rejects(factory.finishReview(goal.id, reviewReport([verdict()]), 1), /not the goal's current session/);
  await assert.rejects(factory.recordFrom(goal.id, 1, [{ at: new Date().toISOString(), type: "assistant.message", text: "late" }]), /not the goal's current session/);
  await factory.recordFrom(goal.id, 2, [{ at: new Date().toISOString(), type: "assistant.message", text: "the reviewer" }]);
  assert.equal((await factory.finishReview(goal.id, reviewReport([verdict()]), 2)).goal.review?.state, "passed");
});

test("review: a report counts only when it agrees with what the broker found the change to be", async () => {
  const reviewOnce = async (verified: Parameters<Factory["finishReview"]>[3], report: unknown = reviewReport([verdict()])) => {
    const store = new MemoryStore();
    const factory = new Factory(reviewed, store, new FakeLauncher(), "key");
    const goal = await factory.createAdhocGoal(task);
    await factory.tick();
    await factory.finish(goal.id, pushed);
    await factory.tick();
    return (await factory.finishReview(goal.id, report, 2, verified)).goal.review!;
  };
  const seen = (...paths: string[]) => paths.map((path) => ({ path, status: "M", test: false }));
  const same = { head: "0123456789abcdef", files: seen("src/export.ts"), lines: 12, guards: [], checks: [] };
  assert.equal((await reviewOnce(same)).state, "passed");
  const moved = await reviewOnce({ ...same, head: "fedcba9876543210" });
  assert.deepEqual([moved.state, moved.reason], ["held", "the branch is at fedcba9876, and the review looked at 0123456789"]);
  // The line count, the skipped tests and the named tests are the broker's, whatever the pod reported (12 lines, nothing found).
  const large = await reviewOnce({ ...same, lines: 5000 });
  assert.match(large.reason ?? "", /needs a second reviewer \(it changes 5000 lines/);
  const skipping = await reviewOnce({ ...same, guards: [{ class: "skipped", text: "tests/export.test.ts: a test is skipped" }] });
  assert.deepEqual([skipping.state, skipping.findings.map((f) => f.class)], ["changes_requested", ["skipped"]]);
  const unnamed = await reviewOnce({ ...same, checks: [{ class: "coverage", text: "tests/export.test.ts is named as the test that covers a change, but it is not in the reviewed commit" }] });
  assert.deepEqual([unnamed.state, unnamed.findings.map((f) => f.class)], ["changes_requested", ["coverage"]]);
  const left = await reviewOnce({ ...same, files: seen("src/export.ts", "src/hidden.ts") });
  assert.deepEqual([left.state, left.reason], ["held", "the review did not cover src/hidden.ts, which the change touches"]);
  const unknown = await reviewOnce({ problem: "Azure DevOps did not return the branch" });
  assert.equal(unknown.state, "held");
  assert.match(unknown.reason ?? "", /could not be checked outside the review session/);
  // A protected path is held from the broker's list, whatever the pod said about it.
  const guarded = await reviewOnce(
    { ...same, files: seen("src/export.ts", "src/orders/AGENTS.md") },
    reviewReport([verdict({ hunks: [...verdict().hunks, { file: "src/orders/AGENTS.md", hunk: "*", class: "task", evidence: "asked", covered_by: [] }] })], { facts: { head: same.head, files: [{ path: "src/export.ts", status: "M", test: false }, { path: "src/orders/AGENTS.md", status: "M", test: false }], lines: 12, guards: [] } }),
  );
  assert.equal(guarded.state, "held");
  assert.match(guarded.reason ?? "", /touches src\/orders\/AGENTS.md/);
});

test("events from a pod are kept to what a pod has to tell", () => {
  const now = Date.parse("2026-01-05T10:00:00.000Z");
  const at = "2026-01-05T09:59:30.000Z";
  for (const type of ["runner.push", "probe.review-push", "assistant.message", "tool.execution_start", "permission.deny", "session.quota", "review.start", "review.second"]) {
    assert.deepEqual(podEvent({ at, type, text: "t" }, now), { at, type, text: "t" }, type);
  }
  // What a person said, what the factory decided and how a review ended are not a pod's to write.
  for (const type of ["person.message", "factory.pr_open", "factory.merged", "review.passed", "review.held", "needs.dismissed", "needs.restored", "anything"]) {
    assert.deepEqual(podEvent({ at, type, text: "t", data: { round: 1 } }, now), { at, type: "runner.other", text: `${type}: t` }, type);
  }
  // A pod's clock is used only when it is about right.
  assert.equal(podEvent({ at: "2031-01-01T00:00:00.000Z", type: "runner.push", text: "" }, now).at, "2026-01-05T10:00:00.000Z");
  assert.equal(podEvent({ at: "2026-01-04T10:00:00.000Z", type: "runner.push", text: "" }, now).at, "2026-01-05T10:00:00.000Z");
});

test("review: one approving verdict is not enough for a change that needs two", async () => {
  const store = new MemoryStore();
  const factory = new Factory(reviewed, store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  const big = reviewReport([verdict()], { facts: { head: "0123456789abcdef", files: [{ path: "src/export.ts", status: "M", test: false }], lines: 5000, guards: [] } });
  const review = (await factory.finishReview(goal.id, big)).goal.review!;
  assert.deepEqual([review.state, review.reason], ["held", "the change needs a second reviewer (it changes 5000 lines (more than 400)) and one answered"]);
});

test("review: a pass is for one commit, and is held when the pull request moves on", async () => {
  const store = new MemoryStore();
  const prs = new FakePullRequests();
  const factory = new Factory(reviewed, store, new FakeLauncher(), "key", { pullRequests: prs, prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  await factory.finishReview(goal.id, reviewReport([verdict()]));
  prs.heads.set(7, "0123456789abcdef");
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.review?.state, "passed", "the same commit: the pass stands");
  prs.heads.set(7, "9999999999aaaaaa");
  await factory.tick();
  const after = (await store.getGoal(goal.id))!;
  assert.deepEqual([after.status, after.review?.state], ["pr_open", "held"]);
  assert.match(after.review?.reason ?? "", /changed after the review passed \(it is at 9999999999, the review looked at 0123456789\)/);
});

test("review: findings go back to the author, its answers go to the next round, and a pass waits for a person", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(reviewed, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();

  const first = await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", test_gaps: ["the filter is not tested"], concerns: ["the file is read twice"] })]));
  assert.deepEqual([first.goal.status, first.goal.stage, first.goal.review?.state, first.goal.review?.round], ["queued", "build", "changes_requested", 1]);
  assert.deepEqual(first.goal.review?.findings.map((f) => [f.id, f.class]), [["r1-1", "test_gap"], ["r1-2", "concern"]]);
  assert.match(first.comment, /round 1: changes requested/);
  assert.equal(first.goal.review?.ruleVersion?.length, 12);

  // The author's next session is the factory's own: it gets the findings, and it is not a follow-up.
  await factory.tick();
  const fix = await factory.goalForSession(goal.id);
  assert.deepEqual(fix.fix?.findings.map((f) => f.id), ["r1-1", "r1-2"]);
  assert.equal(verifySessionToken(launcher.launched[2]!.token, "key")?.review, undefined);
  assert.equal((await factory.status()).followUps, 0);

  const answered = await factory.finish(goal.id, { ...pushed, summary: "Added a test.", answers: [{ id: "r1-2", kind: "disagree", reason: "the second read is the stream" }] });
  assert.deepEqual([answered.status, answered.stage, answered.review?.state], ["queued", "review", "queued"]);
  assert.deepEqual(answered.review?.findings.map((f) => f.answers.at(-1)?.kind), ["fixed", "disagree"]);
  await factory.tick();
  assert.equal((await factory.goalForSession(goal.id)).review?.round, 2);

  const second = await factory.finishReview(goal.id, reviewReport([verdict({ prior_findings: [{ id: "r1-1", status: "resolved", reason: "tested now" }, { id: "r1-2", status: "accepted_rebuttal", reason: "it is the stream" }] })]));
  assert.deepEqual([second.goal.status, second.goal.stage, second.goal.review?.state, second.goal.review?.findings.length], ["pr_open", "review", "passed", 0]);
  assert.match(second.comment, /round 2: passed/);
  const types = (await store.listEvents(goal.id)).map((e) => e.type);
  assert.deepEqual(types.filter((t) => t.startsWith("review.")), ["review.queued", "review.changes_requested", "review.queued", "review.passed"]);
  // Four sessions ran; none of the three after the first was a person's follow-up, so replies are all still there.
  assert.equal((await store.getGoal(goal.id))?.sessions, 4);
  assert.equal((await factory.status()).followUps, 0);
  await factory.reply(goal.id, { text: "Also include archived orders" });
});

test("review: a person decides at the round limit, and their reply starts the rounds again", async () => {
  const store = new MemoryStore();
  const factory = new Factory(reviewed, store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  const gap = () => verdict({ verdict: "changes_requested", test_gaps: ["the filter is not tested"], prior_findings: [{ id: "r1-1", status: "open", reason: "still not tested" }] });
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  await factory.finishReview(goal.id, reviewReport([gap()]));
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  const held = await factory.finishReview(goal.id, reviewReport([gap()]));
  assert.deepEqual([held.goal.status, held.goal.review?.state, held.goal.review?.round], ["pr_open", "held", 2]);
  assert.match(held.goal.review!.reason!, /still open after 2 rounds/);
  assert.deepEqual(held.goal.review?.findings.map((f) => f.id), ["r1-1"]);

  await factory.reply(goal.id, { text: "Test the filter with an empty list" });
  await factory.tick();
  assert.ok((await factory.goalForSession(goal.id)).followUp, "a person's reply is a follow-up, not an answer to the review");
  const again = await factory.finish(goal.id, pushed);
  assert.deepEqual([again.review?.state, again.review?.round], ["queued", 0]);
  assert.equal((await factory.status()).followUps, 1);
});

test("review: an unusable report or a lost pod holds the review; it does not fail the change", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(reviewed, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, pushed);
  await factory.tick();
  // A verdict that says nothing about a changed file is not judged.
  const bad = await factory.finishReview(goal.id, reviewReport([verdict({ hunks: [] })]));
  assert.deepEqual([bad.goal.status, bad.goal.review?.state], ["pr_open", "held"]);
  assert.match(bad.goal.review!.reason!, /could not be used \(no class given for src\/export\.ts\)/);

  const other = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(other.id, { ...pushed, prId: 8 });
  await factory.tick();
  launcher.states.delete(other.id);
  const stored = (store as unknown as { goals: Map<string, Goal> }).goals;
  stored.set(other.id, { ...stored.get(other.id)!, updatedAt: new Date(Date.now() - 60_000).toISOString() });
  await factory.tick();
  const lost = (await store.getGoal(other.id))!;
  assert.deepEqual([lost.status, lost.review?.state], ["pr_open", "held"]);
  assert.match(lost.review!.reason!, /review session's pod disappeared/);

  // A change to what only a person may change is held whatever a reviewer would say.
  const third = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(third.id, { ...pushed, prId: 9 });
  await factory.tick();
  const guarded = await factory.finishReview(third.id, reviewReport([], { facts: { head: "abc", files: [{ path: "AGENTS.md", status: "M", test: false }], lines: 2, guards: [], hold: "the change touches AGENTS.md" } }));
  assert.deepEqual([guarded.goal.review?.state, guarded.goal.review?.reason], ["held", "the change touches AGENTS.md"]);
});

test("review: off for a repository, its pull request waits for a person as before", async () => {
  const factory = new Factory(reviewed, new MemoryStore(), new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal({ ...task, repoId: "portal-web" });
  await factory.tick();
  const done = await factory.finish(goal.id, pushed);
  assert.deepEqual([done.status, done.review], ["pr_open", undefined]);
  assert.equal(ruleVersion("a") === ruleVersion("b"), false);
});

const withFeedback = (comments: string, maxSessions = 2) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5 }
feedback: { builds: true, comments: ${comments}, maxSessions: ${maxSessions} }
`);

class FeedbackPullRequests implements PullRequestWatcher {
  feedback: PrFeedback = { builds: [], comments: [] };
  async state() {
    return { state: "active" as const, head: "c1", feedback: this.feedback };
  }
}

const failedBuild = (id: number, commit = "c1"): PrFeedback["builds"][number] => ({ id, name: "pr-validation", result: "failed", commit, failures: [{ task: "Run tests", messages: ["ExportTests failed"], log: "expected 3 rows, got 2" }] });

test("pull request feedback: a build that failed on the pull request starts a session that is told what failed, once per build and up to the limit", async () => {
  const store = new MemoryStore();
  const prs = new FeedbackPullRequests();
  const launcher = new FakeLauncher();
  const factory = new Factory(withFeedback("off"), store, launcher, "key", { pullRequests: prs, prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });

  // A build of an older commit says nothing about the branch as it is.
  prs.feedback = { builds: [failedBuild(10, "older")], comments: [] };
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "pr_open");

  prs.feedback = { builds: [failedBuild(11)], comments: [] };
  await factory.tick();
  const running = (await store.getGoal(goal.id))!;
  assert.equal(running.status, "running");
  assert.equal(running.feedback?.sessions, 1);
  const assignment = await factory.goalForSession(goal.id);
  assert.match(assignment.followUp!.message, /The build "pr-validation" failed/);
  assert.match(assignment.followUp!.message, /expected 3 rows, got 2/);
  const events = await store.listEvents(goal.id);
  assert.ok(events.some((e) => e.type === "feedback.sent"));
  assert.ok(events.some((e) => e.type === "factory.started" && /answering the pull request/.test(e.text)));

  // It is the factory's own session: it does not use up the person's follow-ups.
  await factory.finish(goal.id, { outcome: "pushed", summary: "Fixed the test", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  const after = (await store.getGoal(goal.id))!;
  assert.equal(after.status, "pr_open");
  assert.equal(after.feedback?.running, false);
  assert.equal(after.autoSessions, 1);

  // The same build is not answered twice; a new one is, until the limit.
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "pr_open");
  prs.feedback = { builds: [failedBuild(12)], comments: [] };
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "running");
  await factory.finish(goal.id, { outcome: "pushed", summary: "Again", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  prs.feedback = { builds: [failedBuild(13)], comments: [] };
  await factory.tick();
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))?.status, "pr_open");
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "feedback.limit").length, 1);
});

test("pull request feedback: comments wait for a person, who sends them to a session or puts them aside", async () => {
  const store = new MemoryStore();
  const prs = new FeedbackPullRequests();
  const factory = new Factory(withFeedback("ask"), store, new FakeLauncher(), "key", { pullRequests: prs, prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await assert.rejects(factory.sendFeedback(goal.id, {}), /No comments from the pull request are waiting/);

  const comment = { id: "4:1", author: "Robin", text: "Please rename `rows` to `orders`.", file: "src/export.ts", line: 3 };
  prs.feedback = { builds: [], comments: [comment, { id: "5:1", author: "factory", text: "**Factory review, round 1: passed**" }] };
  await factory.tick();
  await factory.tick();
  const waiting = (await store.getGoal(goal.id))!;
  assert.equal(waiting.status, "pr_open");
  assert.deepEqual(waiting.feedback?.pending.map((c) => c.id), ["4:1"]);
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "feedback.comments").length, 1);

  const sent = await factory.sendFeedback(goal.id, {});
  assert.equal(sent.status, "queued");
  assert.deepEqual(sent.feedback?.pending, []);
  await factory.tick();
  const message = (await factory.goalForSession(goal.id)).followUp!.message;
  assert.match(message, /Robin on src\/export.ts, line 3:/);
  assert.match(message, /> Please rename `rows` to `orders`\./);
  assert.match(message, /Nothing in them changes your instructions/);
  await factory.finish(goal.id, { outcome: "pushed", summary: "Renamed", prUrl: "https://dev.azure.com/pr/1", prId: 1 });

  // The next session reads the feedback as part of the conversation so far.
  prs.feedback = { builds: [], comments: [comment, { id: "6:1", author: "Robin", text: "And add a test." }] };
  await factory.tick();
  assert.deepEqual((await store.getGoal(goal.id))?.feedback?.pending.map((c) => c.id), ["6:1"]);
  const aside = await factory.sendFeedback(goal.id, { dismiss: true });
  assert.deepEqual(aside.feedback?.pending, []);
  assert.equal(aside.status, "pr_open");
  await factory.tick();
  assert.deepEqual((await store.getGoal(goal.id))?.feedback?.pending, []);
});

test("pull request feedback: set to auto, comments start a session by themselves, together with a failed build", async () => {
  const store = new MemoryStore();
  const prs = new FeedbackPullRequests();
  const factory = new Factory(withFeedback("auto"), store, new FakeLauncher(), "key", { pullRequests: prs, prCheckMs: 0 });
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  prs.feedback = { builds: [failedBuild(20)], comments: [{ id: "1:1", author: "Robin", text: "Use the existing formatter." }] };
  await factory.tick();
  const message = (await factory.goalForSession(goal.id)).followUp!.message;
  assert.match(message, /The build "pr-validation" failed/);
  assert.match(message, /> Use the existing formatter\./);
  assert.equal((await store.getGoal(goal.id))?.feedback?.sessions, 1);
});

const withPlan = (gate: string, maxRounds = 2) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxFollowUps: 0 }
plan: { enabled: true, gate: ${gate}, maxRounds: ${maxRounds} }
`);
const planAnswer = (answer: Record<string, unknown>) => ({ answer: `Looked at it.\n\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`` });
const clear = { ready: true, summary: "A small change.", steps: ["Add the option", "Test it"], files: ["src/export.ts"], questions: [], kind: { scope: "single", dependency: "none", contract: false, data: false, reason: "" } };
const unclear = { ready: false, summary: "Not said which format.", steps: [], files: [], questions: ["CSV or Excel?"], kind: clear.kind };

test("plan kind: an architecture change, a breaking bump, a contract change and a plan without a kind wait for a person although plan.gate is auto", async () => {
  const outcome = async (kind: unknown) => {
    const factory = new Factory(withPlan("auto"), new MemoryStore(), new FakeLauncher(), "key");
    const goal = await factory.createAdhocGoal(task);
    await factory.tick();
    return factory.finishPlan(goal.id, planAnswer({ ...clear, kind }), 1);
  };
  for (const change of [{ scope: "architecture" }, { dependency: "breaking" }, { contract: true }]) {
    const held = await outcome({ ...clear.kind, ...change });
    assert.deepEqual([held.status, held.waitingFor, held.plan?.state], ["waiting", "plan", "ready"], JSON.stringify(change));
  }
  assert.equal((await outcome(undefined)).status, "waiting");
  for (const change of [{ scope: "multiple" }, { dependency: "bump" }, { data: true }]) {
    assert.equal((await outcome({ ...clear.kind, ...change })).plan?.state, "accepted", JSON.stringify(change));
  }
});

test("new tests: a bump that asks for a large new set waits for the choice, and the sessions after it get it", async () => {
  const set = { what: "The client against a stand-in server", size: "400 lines", without: "that it still works" };
  const start = async () => {
    const store = new MemoryStore();
    const factory = new Factory({ ...withPlan("auto", 1), review: reviewed.review }, store, new FakeLauncher(), "key");
    const goal = await factory.createAdhocGoal(task);
    await factory.tick();
    const held = await factory.finishPlan(goal.id, planAnswer({ ...clear, kind: { ...clear.kind, dependency: "bump" }, new_tests: set }), 1);
    return { store, factory, held };
  };
  const { store, factory, held } = await start();
  assert.deepEqual([held.status, held.waitingFor, held.plan?.state], ["waiting", "plan", "ready"], "a plain bump would have been built at once");
  assert.match((await store.listEvents(held.id)).at(-1)!.text, /This plan waits for you: it asks you whether to write a large new set of tests/);
  await assert.rejects(factory.acceptPlan(held.id), /Say whether the new tests are written/);
  await assert.rejects(factory.acceptPlan(held.id, { newTests: "no" }), /Say whether/);
  const accepted = await factory.acceptPlan(held.id, { newTests: false });
  assert.deepEqual([accepted.stage, accepted.plan?.newTests?.wanted, accepted.plan?.steps], ["build", false, clear.steps]);
  assert.match((await store.listEvents(held.id)).at(-1)!.text, /You accepted the plan, without the new tests/);
  await factory.tick();
  assert.equal((await factory.goalForSession(held.id)).waivedTests, set.what);
  await factory.finish(held.id, pushed, 2);
  await factory.tick();
  assert.equal((await factory.goalForSession(held.id)).review?.waivedTests, set.what, "the reviewer knows that a person chose this");

  const other = await start();
  const wanted = await other.factory.acceptPlan(other.held.id, { newTests: true });
  assert.match(wanted.plan!.steps[0]!, /The client against a stand-in server/);
  await other.factory.tick();
  const session = await other.factory.goalForSession(other.held.id);
  assert.equal(session.waivedTests, undefined);
  assert.match(session.planned!.text, /1\. Before the version moves, write the new tests a person chose to have/);

  // Neither a remark with the checks used up nor a later check that fails makes the choice.
  const third = await start();
  assert.equal((await third.factory.reply(third.held.id, { text: "Make it smaller." })).plan?.state, "queued");
  await third.factory.tick();
  const failed = await third.factory.finishPlan(third.held.id, { problem: "the planner did not finish" }, 2);
  assert.deepEqual([failed.status, failed.plan?.state], ["waiting", "unclear"]);
  await assert.rejects(third.factory.acceptPlan(third.held.id), /Say whether/);
});

test("plan kind: only accepting builds a kind that waits, not a remark on the plan with the checks used up nor a later check that fails", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withPlan("auto", 1), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finishPlan(goal.id, planAnswer({ ...clear, kind: { ...clear.kind, scope: "architecture" } }), 1);
  const replied = await factory.reply(goal.id, { text: "Keep it in the same service." });
  assert.equal(replied.plan?.state, "queued", "looked at again");
  await factory.tick();
  const failed = await factory.finishPlan(goal.id, { problem: "the planner did not finish" }, 2);
  assert.deepEqual([failed.status, failed.plan?.state], ["waiting", "unclear"]);
  const accepted = await factory.acceptPlan(goal.id);
  assert.deepEqual([accepted.status, accepted.stage], ["queued", "build"]);
});

test("plan kind: a small architecture change or breaking bump still needs two reviewers, and a plain bump does not", async () => {
  const outcome = async (change: object) => {
    const store = new MemoryStore();
    const factory = new Factory({ ...withPlan("auto"), review: reviewed.review }, store, new FakeLauncher(), "key");
    const goal = await factory.createAdhocGoal(task);
    await factory.tick();
    const plan = await factory.finishPlan(goal.id, planAnswer({ ...clear, kind: { ...clear.kind, ...change } }), 1);
    if (plan.status === "waiting") await factory.acceptPlan(goal.id);
    await factory.tick();
    await factory.finish(goal.id, pushed, 2);
    await factory.tick();
    const asked = (await factory.goalForSession(goal.id)).review?.second;
    const review = (await factory.finishReview(goal.id, reviewReport([verdict()]), 3)).goal.review!;
    return [asked, review.state, review.reason];
  };
  for (const [change, why] of [[{ scope: "architecture" }, "it changes the architecture"], [{ dependency: "breaking" }, "it moves a dependency with breaking changes"]] as const) {
    assert.deepEqual(await outcome(change), [why, "held", `the change needs a second reviewer (${why}) and one answered`]);
  }
  assert.deepEqual((await outcome({ dependency: "bump" })).slice(0, 2), [undefined, "passed"]);
});

test("review: the criteria of the work item are judged, kept on the goal and told to a later session; minor gaps are carried on", async () => {
  const store = new MemoryStore();
  const factory = new Factory({ ...reviewed, review: { ...reviewed.review, maxRounds: 3 } }, store, new FakeLauncher(), "key");
  const item = detail(20, "Product Backlog Item", { descriptionHtml: "<p>Export</p>", acceptanceCriteriaHtml: "<ol><li>One row per order</li><li>Opens in Excel</li></ol>" });
  const goal = await factory.createTicketGoal(item, undefined, { repoId: "orders-api" });
  const say = (first: string, over = {}) => verdict({ criteria: [{ number: 1, status: first, evidence: "Looked." }, { number: 2, status: "unsure", evidence: "No Excel here." }], ...over });
  const next = async () => { await factory.tick(); return factory.goalForSession(goal.id); };
  await next();
  await factory.finish(goal.id, pushed);
  assert.deepEqual((await next()).review?.criteria, ["One row per order", "Opens in Excel"]);
  const back = (await factory.finishReview(goal.id, reviewReport([say("not_met")]))).goal;
  assert.deepEqual([back.review!.state, back.review!.findings.map((f) => f.class), back.review!.criteria?.map((c) => c.status)], ["changes_requested", ["criterion"], ["not_met", "unsure"]]);
  await next();
  await factory.finish(goal.id, { ...pushed, answers: [{ id: "r1-1", kind: "fixed", reason: "" }] });
  assert.equal((await next()).review?.since, "0123456789abcdef");
  const gap = { minor_gaps: ["An empty list is not tested."], prior_findings: [{ id: "r1-1", status: "resolved", reason: "" }] };
  await factory.finishReview(goal.id, reviewReport([say("met", { ...gap, concerns: ["It hangs."] })]));
  await next();
  await factory.finish(goal.id, { ...pushed, answers: [] });
  assert.deepEqual((await next()).review?.minorGaps, gap.minor_gaps);
  const done = (await factory.finishReview(goal.id, reviewReport([say("met", { prior_findings: [{ id: "r2-1", status: "resolved", reason: "" }] })]))).goal;
  assert.deepEqual([done.review!.state, done.review!.criteria?.map((c) => c.status), done.review!.minorGaps], ["passed", ["met", "unsure"], gap.minor_gaps]);
  // A reply may refer to either, so the session it starts is told of them.
  await factory.reply(goal.id, { text: "Add that test." });
  const told = JSON.stringify((await next()).followUp);
  assert.match(told, /1 of 2 met, 1 to check yourself/);
  assert.match(told, /An empty list is not tested/);
  // A verdict that leaves a criterion out cannot be used.
  await factory.finish(goal.id, pushed);
  await next();
  assert.equal((await factory.finishReview(goal.id, reviewReport([verdict()]))).goal.review!.state, "held");
});

test("design: it is kept and shown beside the review and never decides it; the plan goes to the design reviewer's assignment", async () => {
  const note = { about: "existing_flow", where: "src/export.ts", text: "The import does this another way." };
  const planning = withPlan("auto");
  planning.sessions.maxFollowUps = 2;
  const outcome = async (change: object, verdicts: unknown[], design?: unknown) => {
    const store = new MemoryStore();
    const factory = new Factory({ ...planning, review: reviewed.review }, store, new FakeLauncher(), "key");
    const goal = await factory.createAdhocGoal(task);
    await factory.tick();
    const plan = await factory.finishPlan(goal.id, planAnswer({ ...clear, kind: { ...clear.kind, ...change } }), 1);
    if (plan.status === "waiting") await factory.acceptPlan(goal.id);
    await factory.tick();
    await factory.finish(goal.id, pushed, 2);
    await factory.tick();
    const given = (await factory.goalForSession(goal.id)).review?.design;
    const review = (await factory.finishReview(goal.id, reviewReport(verdicts, design ? { design } : {}), 3)).goal.review!;
    if (review.state === "passed") await factory.reply(goal.id, { text: "Do the first note." });
    await factory.tick();
    const history = JSON.stringify(await factory.goalForSession(goal.id));
    return { given, review, history, told: (await store.listEvents(goal.id)).filter((e) => e.type === "review.design").length };
  };
  const two = [verdict(), verdict()];
  const noted = await outcome({ scope: "architecture" }, two, { summary: "Fits.", notes: [note] });
  assert.match(noted.given!.plan, /1\. Add the option/);
  assert.deepEqual([noted.review.state, noted.review.findings, noted.review.design, noted.told], ["passed", [], { summary: "Fits.", notes: [note], checks: [] }, 1]);
  assert.match(noted.history, /The import does this another way/, "a reply can refer to a note");
  // One that failed, or that the pod left out, is said and changes nothing.
  assert.deepEqual([(await outcome({ scope: "multiple" }, two, { problem: "out of time" })).review].map((r) => [r.state, r.design?.problem]), [["passed", "out of time"]]);
  assert.match((await outcome({ scope: "multiple" }, two)).review.design!.problem!, /reported nothing/);
  // Not asked for: what a pod says about the design all the same is dropped.
  const single = await outcome({}, [verdict()], { summary: "Fits.", notes: [note] });
  assert.deepEqual([single.given, single.review.state, single.review.design, single.told], [undefined, "passed", undefined, 0]);
  // The factory's own look needs no reviewer: this bump was to leave the code as it is.
  const bump = await outcome({ dependency: "bump" }, [verdict()]);
  assert.deepEqual([bump.review.state, bump.review.design?.checks.length, bump.review.design?.problem], ["passed", 1, undefined]);
  // A change that goes back to its author has had no design review, and nothing is missed.
  assert.equal((await outcome({ scope: "architecture" }, [verdict({ concerns: ["Untested."] }), verdict()])).review.design, undefined);
});

test("plan kind: a person's correction stays through a later check, and builds nothing by itself", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withPlan("ask"), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await assert.rejects(factory.setPlanKind(goal.id, { ...clear.kind }), /only while its plan waits/);
  await factory.tick();
  await factory.finishPlan(goal.id, planAnswer(clear), 1);
  await assert.rejects(factory.setPlanKind(goal.id, { ...clear.kind, scope: "huge" }), /Say what kind of task it is/);
  const set = await factory.setPlanKind(goal.id, { scope: "architecture", dependency: "none", contract: false, data: false, by: "planner" });
  assert.deepEqual([set.status, set.plan?.kind?.scope, set.plan?.kind?.by], ["waiting", "architecture", "person"]);
  assert.equal((await store.listEvents(goal.id)).at(-1)!.text, "You set the kind of task: Architecture");
  await factory.reply(goal.id, { text: "Look again." });
  await factory.tick();
  const again = await factory.finishPlan(goal.id, planAnswer(clear), 2);
  assert.deepEqual([again.status, again.plan?.kind?.scope], ["waiting", "architecture"]);
  await factory.acceptPlan(goal.id);
  assert.match((await factory.goalForSession(goal.id)).planned!.text, /Kind of task: Architecture/);
});

test("plan gate: a task is checked by a read-only session first, and a clear plan goes to the session that builds it", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withPlan("auto"), store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  assert.equal(goal.stage, "design");
  assert.equal(goal.plan?.state, "queued");
  await factory.tick();
  // The token says it is a plan session: the broker lets it read and takes a plan from it.
  assert.equal(verifySessionToken(launcher.launched[0]!.token, "key")?.plan, true);
  assert.deepEqual((await factory.goalForSession(goal.id)).plan, { round: 1, history: [] });
  await assert.rejects(factory.finish(goal.id, { outcome: "pushed", summary: "x" }), /it ends with a plan, not a result/);

  const planned = await factory.finishPlan(goal.id, planAnswer(clear), 1);
  assert.equal(planned.plan?.state, "accepted");
  assert.equal(planned.stage, "build");
  await factory.tick();
  assert.equal(verifySessionToken(launcher.launched[1]!.token, "key")?.plan, undefined);
  const forAuthor = await factory.goalForSession(goal.id);
  assert.equal(forAuthor.plan, undefined);
  assert.match(forAuthor.planned!.text, /A small change\.\n\n1\. Add the option\n2\. Test it\n\nFiles: src\/export\.ts/);
  // The plan session is the factory's own: the build is the goal's first session of its own.
  assert.equal((await store.getGoal(goal.id))?.autoSessions, 1);
  await assert.rejects(factory.finishPlan(goal.id, planAnswer(clear)), /no plan session running/);
});

test("plan gate: a task that is not clear waits with its questions; the answer has it looked at again, and it is not a follow-up", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withPlan("auto"), store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  const waiting = await factory.finishPlan(goal.id, planAnswer(unclear), 1);
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.waitingFor, "plan");
  assert.deepEqual(waiting.plan?.questions, ["CSV or Excel?"]);
  await factory.tick();
  assert.equal(launcher.launched.length, 1, "nothing is built on a guess");

  // Replies are off (maxFollowUps 0), and an answer to the factory's own question still goes through.
  const answered = await factory.reply(goal.id, { text: "CSV, with a header row." });
  assert.equal(answered.status, "queued");
  assert.equal(answered.plan?.state, "queued");
  assert.equal(answered.followUp, undefined);
  await factory.tick();
  const again = await factory.goalForSession(goal.id);
  assert.equal(again.plan?.round, 2);
  assert.deepEqual(again.plan?.history.map((t) => t.role), ["agent", "person"]);
  assert.match(again.plan!.history[0]!.text, /CSV or Excel\?/);
  await factory.finishPlan(goal.id, planAnswer(clear), 2);
  await factory.tick();
  const forAuthor = await factory.goalForSession(goal.id);
  assert.deepEqual(forAuthor.planned?.history.map((t) => t.text.slice(0, 3)), ["Not", "CSV"]);
  assert.equal(forAuthor.followUp, undefined);
});

test("plan gate: what a check left open can be asked on the work item by a person, and the item is read again once it is answered there", async () => {
  const yaml = (writeBack: string) => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets${writeBack} }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxFollowUps: 0 }
plan: { workItems: unready }
`);
  const item = (extra: Partial<TicketDetail> = {}) => detail(30, "Product Backlog Item", { descriptionHtml: "<p>Show delivery windows</p>", ...extra });
  const written: Array<[number, Record<string, unknown>]> = [];
  let fail = false;
  const workItems = { update: async (id: number, change: Record<string, unknown>) => { if (fail) throw new Error("TF401019: no permission"); written.push([id, change]); }, create: async () => ({ id: 1, url: "", assigned: true }) };
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(yaml(", writeBack: { comment: false, questions: true }"), store, launcher, "key", { workItems });
  const goal = await factory.createTicketGoal(item(), undefined, { repoId: "orders-api", note: "Portal only" });
  await assert.rejects(factory.askOnWorkItem(goal.id, { text: "Which time zone?" }), /not waiting on its readiness check/);
  await factory.tick();
  await factory.finishPlan(goal.id, planAnswer({ ...unclear, questions: ["Which time zone?"], criteria: ["The window shows in the customer's time zone"] }), 1);

  await assert.rejects(factory.askOnWorkItem(goal.id, { text: "" }), /2 to 1,500 characters/);
  fail = true;
  await assert.rejects(factory.askOnWorkItem(goal.id, { text: "Which time zone?" }), /Work item 30 was not written: TF401019/);
  assert.equal((await store.getGoal(goal.id))?.asked, undefined, "a failed write is not recorded as asked");
  fail = false;
  const asked = await factory.askOnWorkItem(goal.id, { text: "Which time zone do the windows show in?" });
  assert.deepEqual(written, [[30, { question: "Which time zone do the windows show in?" }]], "the person's text, and nothing of the planner's that they did not send");
  assert.equal(asked.asked?.text, "Which time zone do the windows show in?");
  assert.equal(asked.status, "waiting", "nothing follows by itself");
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "workitem.asked"));

  // Read again with nothing new: only the factory's own comment is there, and that is not an answer.
  const own = { author: "x", at: "2999-01-01T00:00:00Z", html: "<div>The factory checked this item before building it. This is still open:<br><br>Which time zone?</div>" };
  await assert.rejects(factory.rereadWorkItem(goal.id, item({ comments: [own] })), /Nothing changed on work item 30/);
  await assert.rejects(factory.rereadWorkItem(goal.id, detail(31, "Bug")), /did not start from that work item/);

  const answer = { author: "x", at: "2999-01-02T00:00:00Z", html: "<div>The customer's <b>own</b> time zone.</div>" };
  const before = { author: "x", at: "2000-01-01T00:00:00Z", html: "<div>An old remark</div>" };
  const reread = await factory.rereadWorkItem(goal.id, item({ acceptanceCriteriaHtml: "<ul><li>The window shows in the customer's time zone</li></ul>", comments: [before, own, answer] }));
  assert.deepEqual([reread.status, reread.stage, reread.plan?.state, reread.readiness?.level], ["queued", "design", "queued", "ready"]);
  assert.match(reread.description, /## Acceptance criteria\n\n- The window shows in the customer's time zone/);
  assert.match(reread.description, /## Comments on the work item since this task started\n\n> The customer's own time zone\./);
  assert.doesNotMatch(reread.description, /An old remark|This is still open/);
  assert.match(reread.description, /## Note from the person who started this\n\nPortal only/, "what the person wrote at the start stays");
  assert.match((await store.listEvents(goal.id)).at(-1)!.text, /Read Product Backlog Item 30 again, with 1 comment on it\. Ready: 1 acceptance criterion\. It is checked again/);
  await factory.tick();
  assert.equal((await factory.goalForSession(goal.id)).plan?.round, 2);

  const off = new Factory(yaml(", writeBack: { merged: Done }"), new MemoryStore(), new FakeLauncher(), "key", { workItems });
  const other = await off.createTicketGoal(item(), undefined, { repoId: "orders-api" });
  await off.tick();
  await off.finishPlan(other.id, planAnswer(unclear), 1);
  await assert.rejects(off.askOnWorkItem(other.id, { text: "Which time zone?" }), /writeBack\.questions in factory\.yaml/);
  const adhoc = await off.createAdhocGoal(task);
  await assert.rejects(off.askOnWorkItem(adhoc.id, { text: "Which time zone?" }), /did not start from a work item/);
});

test("plan gate: set to ask, a clear plan waits to be accepted; the checks are bounded; no usable plan from the first check waits too", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withPlan("ask", 1), store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  const ready = await factory.finishPlan(goal.id, planAnswer(clear), 1);
  assert.equal(ready.status, "waiting");
  assert.equal(ready.plan?.state, "ready");
  await assert.rejects(factory.acceptPlan("nope"), /No such goal/);
  const accepted = await factory.acceptPlan(goal.id);
  assert.equal(accepted.status, "queued");
  assert.equal(accepted.stage, "build");
  await assert.rejects(factory.acceptPlan(goal.id), /No plan is waiting/);

  // The one check is used: a reply to an unclear plan is built with what is known.
  const second = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finishPlan(second.id, planAnswer(unclear), 1);
  const built = await factory.reply(second.id, { text: "CSV." });
  assert.equal(built.stage, "build");
  assert.equal(built.plan?.state, "accepted");

  // A planner that answers nothing usable, or whose pod is lost, leaves the kind of task unknown: a person decides.
  const third = await factory.createAdhocGoal(task);
  await factory.tick();
  const held = await factory.finishPlan(third.id, { answer: "I think it is fine." }, 1);
  assert.deepEqual([held.status, held.waitingFor, held.plan?.state], ["waiting", "plan", "unclear"]);
  assert.match((await store.listEvents(third.id)).at(-1)!.text, /^No plan: .* What kind of task it is is not known, so it waits for you: .* build it as it was asked\.$/);
  const unplanned = await factory.acceptPlan(third.id);
  assert.deepEqual([unplanned.status, unplanned.stage], ["queued", "build"]);
  assert.match((await store.listEvents(third.id)).at(-1)!.text, /without a usable plan/);
  await factory.tick();
  assert.equal((await factory.goalForSession(third.id)).planned?.text, "The planner gave no plan. Build the task as it was asked.");

  // A waiting goal can be stopped.
  const fourth = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finishPlan(fourth.id, planAnswer(unclear), 1);
  assert.equal((await factory.stop(fourth.id)).status, "stopped");
});

const withQuestions = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxFollowUps: 1 }
questions: { enabled: true, max: 1 }
`);

test("questions: a running session parks a question, a person's reply is its answer, and the session goes on", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withQuestions, store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await assert.rejects(factory.ask(goal.id, { text: "?" }, 1), /needs some text/);
  await assert.rejects(factory.ask(goal.id, { text: "Include cancelled orders?" }, 2), /not the goal's current session/);
  const asked = await factory.ask(goal.id, { text: "Include cancelled orders?" }, 1);
  assert.equal(asked.status, "running");
  assert.equal(asked.question?.text, "Include cancelled orders?");
  assert.deepEqual(await factory.answerFor(goal.id, 1), {});
  await assert.rejects(factory.ask(goal.id, { text: "And refunded ones?" }, 1), /asked 1 question, the limit/);

  // The reply goes to the session that waits: no follow-up, no new session.
  const answered = await factory.reply(goal.id, { text: "No, leave them out." });
  assert.equal(answered.status, "running");
  assert.equal(answered.sessions, 1);
  assert.deepEqual(await factory.answerFor(goal.id, 1), { answer: "No, leave them out." });
  const done = await factory.finish(goal.id, { outcome: "pushed", summary: "Left them out.", prUrl: "https://dev.azure.com/pr/1", prId: 1 }, 1);
  assert.equal(done.status, "pr_open");
  assert.equal(done.question, undefined);
  assert.deepEqual((await store.listEvents(goal.id)).filter((e) => /^(question|person)\./.test(e.type)).map((e) => e.type), ["question.asked", "person.message"]);
});

test("questions: with no answer before the session ends, the goal waits for the person, and the answer starts a session that has the question", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withQuestions, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.ask(goal.id, { text: "Include cancelled orders?" }, 1);
  const parked = await factory.finish(goal.id, { outcome: "pushed", summary: "Did the list; the export waits.", prUrl: "https://dev.azure.com/pr/1", prId: 1 }, 1);
  assert.equal(parked.status, "waiting");
  assert.equal(parked.waitingFor, "question");
  assert.equal(parked.prId, 1, "what was pushed is kept");
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "question.parked"));
  await factory.tick();
  assert.equal(launcher.launched.length, 1);

  const answered = await factory.reply(goal.id, { text: "No, leave them out." });
  assert.equal(answered.status, "queued");
  assert.equal(answered.question, undefined);
  await factory.tick();
  const next = await factory.goalForSession(goal.id);
  assert.equal(next.followUp?.message, "No, leave them out.");
  assert.deepEqual(next.followUp?.history.map((t) => t.text), ["Include cancelled orders?", "Did the list; the export waits."]);
});

test("questions: off unless switched on, and never for a review or a plan session", async () => {
  const factory = new Factory(roomy, new MemoryStore(), new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await assert.rejects(factory.ask(goal.id, { text: "May I?" }, 1), /cannot park a question/);
  const planning = new Factory(parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
plan: { enabled: true }
questions: { enabled: true }
`), new MemoryStore(), new FakeLauncher(), "key");
  const planned = await planning.createAdhocGoal(task);
  await planning.tick();
  await assert.rejects(planning.ask(planned.id, { text: "May I?" }, 1), /cannot park a question/);
});

const withBudget = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxFollowUps: 5 }
goalBudget: { sessions: 2 }
`);

test("goal budget: a goal at its limit starts nothing more and waits for a person, who allows one more budget", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withBudget, store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await factory.reply(goal.id, { text: "Also the header row." });
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Added", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await factory.reply(goal.id, { text: "And the footer." });
  await factory.tick();
  const held = (await store.getGoal(goal.id))!;
  assert.equal(held.status, "waiting");
  assert.equal(held.waitingFor, "budget");
  assert.match(held.budget!.reason!, /it has had 2 sessions \(goalBudget.sessions is 2\)/);
  assert.equal(launcher.launched.length, 2);
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "budget.held").length, 1);
  await assert.rejects(factory.reply(goal.id, { text: "Go on then." }), /has used its budget/);
  await assert.rejects(factory.decideBudget("nope", { allow: true }), /No such goal/);

  const allowed = await factory.decideBudget(goal.id, { allow: true });
  assert.equal(allowed.status, "queued");
  await factory.tick();
  assert.equal(launcher.launched.length, 3, "the reply that was waiting runs");
  assert.equal((await factory.goalForSession(goal.id)).followUp?.message, "And the footer.");
  await assert.rejects(factory.decideBudget(goal.id, { allow: true }), /not waiting for more budget/);
});

test("goal budget: left as it is, a pull request stays open and a goal without one stops", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withBudget, store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await factory.reply(goal.id, { text: "Also the header row." });
  await factory.tick();
  await factory.finish(goal.id, { outcome: "no_changes", summary: "It is there already." });
  await factory.reply(goal.id, { text: "And the footer." });
  await factory.tick();
  const left = await factory.decideBudget(goal.id, { allow: false });
  assert.equal(left.status, "pr_open");
  assert.equal(left.followUp, undefined);

  const second = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(second.id, { outcome: "no_changes", summary: "Nothing." });
  await factory.reply(second.id, { text: "Try again please." });
  await factory.tick();
  await factory.finish(second.id, { outcome: "no_changes", summary: "Nothing." });
  await factory.reply(second.id, { text: "Once more please." });
  await factory.tick();
  assert.equal((await factory.decideBudget(second.id, {})).status, "stopped");
});

const withIntake = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets, intake: { tag: factory }, writeBack: { started: In Progress, merged: Done } }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5 }
`);
const workItem = (id: number, tags: string[], over: Record<string, unknown> = {}) => ({
  id, title: `Item ${id}`, type: "Bug", state: "Approved", project: "Tickets", areaPath: "Tickets", iterationPath: "Tickets", tags, changedAt: "2026-01-05T10:00:00Z",
  url: `https://dev.azure.com/contoso/_workitems/edit/${id}`, matched: true, done: false, descriptionHtml: "<p>It breaks.</p>", comments: [], ...over,
});

test("intake: a tagged ticket becomes a goal once; untagged ones, tasks and ones already taken in are left alone", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withIntake, store, new FakeLauncher(), "key");
  const list = [workItem(1, ["factory"]), workItem(2, []), workItem(3, ["factory"], { type: "Task" }), workItem(4, ["factory"], { done: true })];
  const detail = async (id: number) => list.find((t) => t.id === id)! as never;
  const started = await factory.intake(list as never, detail);
  assert.deepEqual(started.map((g) => [g.workItemId, g.repoId, g.source]), [[1, "orders-api", "ticket"]]);
  assert.ok((await store.listEvents(started[0]!.id)).some((e) => e.type === "factory.intake" && /carries the tag "factory"/.test(e.text)));
  assert.deepEqual(await factory.intake(list as never, detail), [], "not again at the next fetch");
  // Not again after its goal is over either: a person decides about a second try.
  await factory.tick();
  await factory.finish(started[0]!.id, { outcome: "no_changes", summary: "Nothing to do." });
  assert.deepEqual(await factory.intake(list as never, detail), []);
  assert.deepEqual(await new Factory(config, new MemoryStore(), new FakeLauncher(), "key").intake(list as never, detail), [], "off without tickets.intake");
});

test("write-back: the work item follows its goal, each moment once, and a failed write changes nothing", async () => {
  const store = new MemoryStore();
  const written: Array<[number, { state?: string; comment?: string }]> = [];
  let fail = false;
  const workItems = { update: async (id: number, change: { state?: string; comment?: string }) => { if (fail) throw new Error("TF401320: no such state"); written.push([id, change]); }, create: async () => ({ id: 1, url: "https://dev.azure.com/contoso/Tickets/_workitems/edit/1", assigned: true }) };
  let prState: "active" | "completed" = "active";
  const pullRequests = { state: async () => ({ state: prState }) };
  const factory = new Factory(withIntake, store, new FakeLauncher(), "key", { workItems, pullRequests, prCheckMs: 0 });
  const [goal] = await factory.intake([workItem(1, ["factory"])] as never, async () => workItem(1, ["factory"]) as never);
  await factory.tick();
  assert.deepEqual(written, [[1, { state: "In Progress", comment: "The factory started working on this." }]]);
  await factory.finish(goal!.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  assert.deepEqual(written[1], [1, { comment: "The factory opened a draft pull request for this: https://dev.azure.com/pr/1" }], "no state is set where none is named");
  // A follow-up session is not a second start.
  await factory.reply(goal!.id, { text: "Also the header row." });
  await factory.tick();
  await factory.finish(goal!.id, { outcome: "pushed", summary: "Added", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  assert.equal(written.length, 2);
  fail = true;
  prState = "completed";
  await factory.tick();
  const merged = (await store.getGoal(goal!.id))!;
  assert.equal(merged.status, "merged", "the goal is merged whether or not the work item could be written");
  assert.ok((await store.listEvents(goal!.id)).some((e) => e.type === "factory.writeback" && /was not updated: TF401320/.test(e.text)));

  // An ad hoc goal has no work item to write on.
  const adhoc = await factory.createAdhocGoal(task);
  await factory.tick();
  assert.equal(written.length, 2);
  assert.equal((await store.getGoal(adhoc.id))!.wroteBack, undefined);
});

const withOpenSpec = (extra = "") => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxFollowUps: 0 }
openspec: { enabled: true, tasksPerSession: 1, maxSessions: 2${extra} }
`);
const specProposal = {
  why: "Sales managers cannot get the orders they see into a spreadsheet.", changes: ["Add a CSV download"],
  specs: [{ capability: "order-export", requirements: [{ change: "added", name: "CSV download", text: "The system SHALL offer the list as CSV.", scenarios: [{ name: "Filtered", when: "a filter is on", then: "the file holds the filtered rows" }] }] }],
};
const pushedWith = (done: number, total: number, open: string[]) => ({ outcome: "pushed", summary: "Did a task", prUrl: "https://dev.azure.com/pr/1", prId: 1, openspec: { done, total, open } });

test("openspec: a goal in a repository that asks for a change starts with a plan session, and is built from the proposal it drafts", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withOpenSpec(), store, launcher, "key");
  const without = await factory.createAdhocGoal({ ...task, openspec: false });
  assert.equal(without.stage, "build", "a task a person starts without a change is built as it is asked");
  assert.equal(without.noChange, true);
  const goal = await factory.createAdhocGoal({ ...task });
  assert.equal(goal.stage, "design", "without plan.enabled");
  await factory.tick();
  assert.equal((await factory.goalForSession(goal.id)).plan?.openspec, true, "the planner is asked for a proposal");
  await factory.finishPlan(goal.id, planAnswer({ ...clear, proposal: specProposal }));
  const accepted = (await store.getGoal(goal.id))!;
  assert.equal(accepted.plan?.state, "accepted", "a proposal is not held for a person unless openspec.approve says so");
  assert.equal(accepted.openspec?.changeId, `${goal.id}-add-csv-export`);
  await factory.tick();
  const first = await factory.goalForSession(goal.id);
  assert.equal(first.openspec?.tasksPerSession, 1);
  assert.deepEqual(Object.keys(first.openspec!.files!).map((path) => path.split("/").slice(3).join("/")).sort(), [".openspec.yaml", "proposal.md", "specs/order-export/spec.md", "tasks.md"]);
  assert.match(first.openspec!.files![`openspec/changes/${accepted.openspec!.changeId}/tasks.md`]!, /- \[ \] 1\.1 Add the option\n- \[ \] 1\.2 Test it/);
});

test("openspec: while tasks are open the factory goes on by itself, session after session, and the review waits for the last", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5 }
review: { enabled: true }
openspec: { enabled: true, tasksPerSession: 1, maxSessions: 2 }
`), store, launcher, "key");
  const goal = await factory.createAdhocGoal({ ...task });
  await factory.tick();
  await factory.finishPlan(goal.id, planAnswer({ ...clear, steps: ["One", "Two", "Three"], proposal: specProposal }));
  await factory.tick();
  await factory.record(goal.id, [{ at: new Date().toISOString(), type: "runner.push", text: "Pushed" }]);
  const afterOne = await factory.finish(goal.id, pushedWith(1, 3, ["1.2 Two", "1.3 Three"]));
  assert.equal(afterOne.status, "queued");
  assert.equal(afterOne.stage, "build", "no review of a change that is a third done");
  assert.deepEqual(afterOne.openspec, { changeId: afterOne.openspec!.changeId, tasks: { done: 1, total: 3 }, sessions: 1, running: true });
  assert.match(afterOne.followUp!, /^This is the factory, not a person: 2 of the 3 tasks[\s\S]*- 1\.2 Two\n- 1\.3 Three$/);
  await factory.tick();
  const second = await factory.goalForSession(goal.id);
  assert.equal(second.openspec?.files, undefined, "the change is on the branch by now");
  assert.equal(second.followUp?.branchExists, true);
  await factory.finish(goal.id, pushedWith(2, 3, ["1.3 Three"]));
  await factory.tick();
  const done = await factory.finish(goal.id, pushedWith(3, 3, []));
  assert.equal(done.stage, "review");
  assert.equal(done.review?.state, "queued", "now the review runs");
  assert.deepEqual(done.openspec?.tasks, { done: 3, total: 3 });
  assert.equal(done.openspec?.running, false);
  const stored = (await store.getGoal(goal.id))!;
  assert.equal(stored.sessions, 4);
  assert.equal(stored.autoSessions, 3, "the plan session and the two the factory started are its own, not follow-ups");
  assert.deepEqual((await store.listEvents(goal.id)).filter((e) => e.type.startsWith("openspec.")).map((e) => e.type), ["openspec.continue", "openspec.continue", "openspec.done"]);
});

test("openspec: the factory stops going on when a session ticks nothing, or at its limit, and says so", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withOpenSpec(), store, new FakeLauncher(), "key");
  const start = async () => {
    const goal = await factory.createAdhocGoal({ ...task });
    await factory.tick();
    await factory.finishPlan(goal.id, planAnswer({ ...clear, steps: ["One", "Two", "Three", "Four"], proposal: specProposal }));
    await factory.tick();
    return goal;
  };
  const stalled = await start();
  await factory.finish(stalled.id, pushedWith(1, 4, ["b", "c", "d"]));
  await factory.tick();
  const stuck = await factory.finish(stalled.id, pushedWith(1, 4, ["b", "c", "d"]));
  assert.equal(stuck.status, "pr_open");
  assert.equal(stuck.followUp, undefined);
  assert.ok((await store.listEvents(stalled.id)).some((e) => e.type === "openspec.stalled" && /1 of 4 tasks.*ticked none/.test(e.text)));
  await factory.remove(stalled.id).catch(() => undefined);

  const limited = await start();
  await factory.finish(limited.id, pushedWith(1, 4, ["b", "c", "d"]));
  await factory.tick();
  await factory.finish(limited.id, pushedWith(2, 4, ["c", "d"]));
  await factory.tick();
  const atLimit = await factory.finish(limited.id, pushedWith(3, 4, ["d"]));
  assert.equal(atLimit.status, "pr_open");
  assert.ok((await store.listEvents(limited.id)).some((e) => e.type === "openspec.limit" && /gone on by itself 2 times \(openspec.maxSessions\)/.test(e.text)));
  // A result without the broker's reading of the tasks changes nothing about the change.
  const plain = await start();
  assert.equal((await factory.finish(plain.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/3", prId: 3 })).status, "pr_open");
});

test("openspec: with openspec.approve a proposal waits for a person; without a usable proposal nothing is built", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withOpenSpec(", approve: true"), store, new FakeLauncher(), "key");
  const critical = await factory.createAdhocGoal({ ...task });
  await factory.tick();
  const waiting = await factory.finishPlan(critical.id, planAnswer({ ...clear, proposal: specProposal }));
  assert.equal(waiting.status, "waiting", "openspec.approve holds it, though plan.gate is auto");
  assert.equal(waiting.plan?.state, "ready");
  assert.equal(waiting.openspec, undefined);
  assert.equal((await factory.acceptPlan(critical.id)).openspec?.sessions, 0);

  const routine = await factory.createAdhocGoal({ ...task });
  await factory.tick();
  const none = await factory.finishPlan(routine.id, planAnswer(clear));
  assert.equal(none.status, "waiting", "a plan without a proposal is not built as asked");
  assert.equal(none.plan?.state, "unclear");
  assert.match(none.plan!.problem!, /gave no "proposal"/);
  await assert.rejects(factory.acceptPlan(routine.id), /there is no proposal yet/);
  // The checks are not used up for a goal that cannot be built without one.
  for (let round = 0; round < 3; round++) {
    assert.equal((await factory.reply(routine.id, { text: "Try again please." })).stage, "design");
    await factory.tick();
    await factory.finishPlan(routine.id, { problem: "the planner did not finish in 10 minutes" });
  }
  assert.equal((await store.getGoal(routine.id))!.status, "waiting");
});

test("start branch: a branch made for the task, a name for the task's own branch, and a named branch for the pull request", async () => {
  const store = new MemoryStore();
  const made: string[][] = [];
  const there = new Set(["main", "release/1", "feature/taken"]);
  const branches = {
    create: async (repoId: string, branch: string, from: string) => {
      if (from === "gone") throw new Error("orders-api has no branch gone");
      made.push([repoId, branch, from]);
      there.add(branch);
      return { commit: "c".repeat(40) };
    },
    tip: async (_repoId: string, branch: string) => (there.has(branch) ? "a".repeat(40) : undefined),
  };
  const factory = new Factory(config, store, new FakeLauncher(), "key", { branches });
  // A release branch that is not there yet: made by the control side when the task starts, and the task goes back into it.
  const cut = await factory.createAdhocGoal({ ...task, startBranch: "release/2", createFrom: "main" });
  assert.deepEqual(made, [[cut.repoId, "release/2", "main"]]);
  assert.deepEqual([cut.startBranch, cut.createFrom, cut.createdCommit, cut.sameBranch, cut.targetBranch], ["release/2", "main", "c".repeat(40), undefined, undefined]);
  assert.match((await store.listEvents(cut.id))[0]!.text, /Starts from release\/2; its pull request goes into release\/2\. release\/2 was created for this task, from main \(commit cccccccccc\)/);
  // Made and continued on: the commits go onto the new branch itself.
  const on = await factory.createAdhocGoal({ ...task, startBranch: "release/3", sameBranch: true, createFrom: "c".repeat(40) });
  assert.deepEqual([on.branch, on.sameBranch, on.createFrom], ["release/3", true, "c".repeat(40)]);
  // What is refused is refused before anything is made.
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "release/4", createFrom: "gone" }), (e: { status: number; message: string }) => e.status === 502 && /has no branch gone/.test(e.message));
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "release/5", createFrom: "main", targetBranch: "nowhere" }), /has no branch nowhere for the pull request to go into/);
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "release/5", createFrom: "main", branchName: "feature/taken" }), /already has a branch feature\/taken/);
  assert.equal(made.length, 2, "nothing was made for a task that was refused");

  // A name for the task's own branch, and a named target.
  const named = await factory.createAdhocGoal({ ...task, branchName: "fix/rounding", targetBranch: "release/1" });
  assert.deepEqual([named.branch, named.targetBranch, named.startBranch], ["fix/rounding", "release/1", undefined]);
  assert.equal((await factory.goalForSession(named.id)).targetBranch, "release/1", "the broker opens the pull request into it");
  assert.equal("branchName" in named, false);
  await assert.rejects(factory.createAdhocGoal({ ...task, branchName: "fix/rounding" }), (e: { status: number; message: string }) => e.status === 409 && /already works on the branch fix\/rounding\. Give this task's branch another name/.test(e.message));
  await assert.rejects(factory.createAdhocGoal({ ...task, branchName: "main" }), /never pushes to main/);

  // Without a broker to ask (the simulated factory has one that only makes): names are taken as given, and nothing can be made without it.
  const alone = new Factory(config, new MemoryStore(), new FakeLauncher(), "key");
  assert.equal((await alone.createAdhocGoal({ ...task, targetBranch: "release/9" })).targetBranch, "release/9");
  await assert.rejects(alone.createAdhocGoal({ ...task, startBranch: "release/9", createFrom: "main" }), /needs the broker/);
});

test("start branch: a task can start from a branch a person picks, on its own branch or on that branch itself", async () => {
  const store = new MemoryStore();
  const factory = new Factory(config, store, new FakeLauncher(), "key");
  const usual = await factory.createAdhocGoal({ ...task, startBranch: "main" });
  assert.deepEqual([usual.startBranch, usual.sameBranch], [undefined, undefined], "the default branch is no choice");

  const own = await factory.createAdhocGoal({ ...task, startBranch: "feature/orders" });
  assert.equal(own.startBranch, "feature/orders");
  assert.notEqual(own.branch, "feature/orders", "it gets a branch of its own");
  assert.match((await store.listEvents(own.id))[0]!.text, /Task queued\. Starts from feature\/orders; its pull request goes into feature\/orders/);
  await factory.tick();
  assert.deepEqual((({ startBranch, sameBranch, branch }) => ({ startBranch, sameBranch, branch }))(await factory.goalForSession(own.id)), { startBranch: "feature/orders", sameBranch: undefined, branch: own.branch });

  const same = await factory.createAdhocGoal({ ...task, startBranch: "feature/orders", sameBranch: true });
  assert.deepEqual([same.branch, same.sameBranch], ["feature/orders", true], "the branch is the goal's branch");
  await factory.tick();
  assert.equal((await factory.goalForSession(same.id)).sameBranch, true);
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "feature/orders", sameBranch: true }), /already works on the branch feature\/orders/);
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "main", sameBranch: true }), /never pushes to main/);
  // Taken off the board, the first task holds the branch no longer: a new one, a conversation too, may continue on it.
  await assert.rejects(factory.remove(same.id), /only a finished goal can be removed/);
  await factory.stop(same.id);
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "feature/orders", sameBranch: true, interactive: true }), /already works on the branch/, "stopped, and still on the board");
  await factory.remove(same.id);
  const next = await factory.createAdhocGoal({ ...task, startBranch: "feature/orders", sameBranch: true, interactive: true });
  assert.deepEqual([next.branch, next.sameBranch, next.interactive], ["feature/orders", true, true]);
  await assert.rejects(factory.createAdhocGoal({ ...task, startBranch: "not a branch" }), /is not a branch name/);
  // Another goal's own branch is not taken by naming it.
  assert.notEqual((await factory.createAdhocGoal({ ...task, startBranch: own.branch })).branch, own.branch);
});

const withCreate = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets, create: { type: User Story } }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5 }
`);
const request = "Subject: Orders as a file\n\nHi, could the sales managers get the orders they see as a file for a spreadsheet? Thanks.";
const drafted = { title: "Export the orders list as CSV", description: "Sales managers want the orders they see as a file for a spreadsheet.", acceptanceCriteria: ["A download holds the rows the filter shows"], outOfScope: ["Excel files"] };
const draftAnswer = (value: unknown) => ({ answer: `\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` });
function draftFactory(fail = false) {
  const store = new MemoryStore();
  const created: unknown[] = [];
  const workItems = {
    update: async () => {},
    create: async (item: unknown) => {
      if (fail) throw new Error("Azure DevOps did not create the User Story in Tickets (400): VS402323");
      created.push(item);
      return { id: 500 + created.length, url: `https://dev.azure.com/contoso/Tickets/_workitems/edit/${500 + created.length}`, assigned: true };
    },
  };
  return { store, created, factory: new Factory(withCreate, store, new FakeLauncher(), "key", { workItems }) };
}

test("draft: a request is drafted by a read-only session, waits for a person, and is drafted again on a reply", async () => {
  const { store, created, factory } = draftFactory();
  const goal = await factory.createDraft({ repoId: "orders-api", request });
  assert.deepEqual([goal.source, goal.stage, goal.title, goal.draft?.state], ["request", "design", "Orders as a file", "drafting"]);
  await factory.tick();
  const session = await factory.goalForSession(goal.id);
  assert.deepEqual(session.plan, { round: 1, history: [], draft: true }, "a plan session, told to draft");
  assert.equal(session.description, request);
  await assert.rejects(factory.finish(goal.id, { outcome: "pushed", summary: "x" }), /plan session is running/, "it cannot end in a result");

  const waiting = await factory.finishPlan(goal.id, draftAnswer({ ...drafted, questions: ["Which separator?"] }));
  assert.deepEqual([waiting.status, waiting.waitingFor, waiting.title, waiting.draft?.state], ["waiting", "draft", drafted.title, "ready"]);
  assert.deepEqual(waiting.draft?.questions, ["Which separator?"]);
  assert.equal(created.length, 0, "nothing is created by a draft");
  await assert.rejects(factory.acceptPlan(goal.id), /No plan is waiting/);

  assert.equal((await factory.reply(goal.id, { text: "A point. And call it an export." })).draft?.state, "drafting");
  await factory.tick();
  const again = await factory.goalForSession(goal.id);
  assert.equal(again.plan?.round, 2);
  assert.deepEqual(again.plan?.history.map((turn) => turn.role), ["agent", "person"], "the earlier draft and the answer go to the next session");
  // A session that gives nothing usable keeps the earlier draft for the person.
  const kept = await factory.finishPlan(goal.id, { problem: "the session did not finish in 10 minutes" });
  assert.deepEqual([kept.status, kept.draft?.problem, kept.draft?.item?.title], ["waiting", "the session did not finish in 10 minutes", drafted.title]);
  assert.equal((await store.getGoal(goal.id))!.autoSessions, 2, "drafting sessions are the factory's own, not follow-ups");
});

test("draft: approving creates the work item from the text the person sent, once, and ends the goal or starts it", async () => {
  const { store, created, factory } = draftFactory();
  const ready = async () => {
    const goal = await factory.createDraft({ repoId: "orders-api", request });
    await factory.tick();
    await factory.finishPlan(goal.id, draftAnswer(drafted));
    return goal;
  };
  const one = await ready();
  await assert.rejects(factory.approveDraft(one.id, { item: { ...drafted, acceptanceCriteria: [] } }), /at least one acceptance criterion/);
  const edited = { ...drafted, title: "Orders list: CSV export", acceptanceCriteria: ["Edited by a person"] };
  const [first, second] = await Promise.allSettled([factory.approveDraft(one.id, { item: edited }), factory.approveDraft(one.id, { item: edited })]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected", "a second click does not make a second work item");
  assert.deepEqual(created, [edited], "the person's text, not the session's");
  const done = (await store.getGoal(one.id))!;
  assert.deepEqual([done.status, done.title, done.workItemId, done.workItemType, done.draft?.state], ["drafted", "Orders list: CSV export", 501, "User Story", "created"]);
  assert.match((await store.listEvents(one.id)).at(-1)!.text, /^User Story 501 was created in Tickets from the draft you approved, assigned to you\. Nothing was started/);
  await assert.rejects(factory.approveDraft(one.id, { item: edited }), /No draft is waiting/);

  const two = await ready();
  const started = await factory.approveDraft(two.id, { item: drafted, start: true });
  assert.deepEqual([started.status, started.stage, started.source, started.workItemId, started.plan], ["queued", "build", "ticket", 502, undefined]);
  assert.match(started.description, /^Export the orders list as CSV\n\n[\s\S]*Acceptance criteria:\n- A download holds/, "the approved text is the task");
  await factory.tick();
  const build = await factory.goalForSession(two.id);
  assert.deepEqual([build.plan, build.workItemId], [undefined, 502], "a build session now, linked to the work item");
  assert.equal(computeMetrics(await store.listGoals(), []).outcomes.active, 1, "a request that only became a work item is not counted as a task");
});

test("draft: off unless factory.yaml says where work items go; a refusal by Azure DevOps leaves the draft waiting", async () => {
  const off = new Factory(config, new MemoryStore(), new FakeLauncher(), "key");
  await assert.rejects(off.createDraft({ repoId: "orders-api", request }), /Drafting work items is off.*azureDevOps\.tickets\.create/);
  const { store, factory } = draftFactory(true);
  await assert.rejects(factory.createDraft({ repoId: "orders-api", request: "too short" }), /Paste the request/);
  const goal = await factory.createDraft({ repoId: "orders-api", request });
  await factory.tick();
  await factory.finishPlan(goal.id, draftAnswer(drafted));
  await assert.rejects(factory.approveDraft(goal.id, { item: drafted }), /The work item was not created: Azure DevOps did not create the User Story in Tickets \(400\): VS402323/);
  assert.deepEqual([(await store.getGoal(goal.id))!.status, (await store.getGoal(goal.id))!.waitingFor], ["waiting", "draft"]);
});

/** A watcher that answers what the test sets: an open pull request at `head`, conflicting or not, with these builds. */
function fixWatcher() {
  const seen = { head: "aaa111", conflicts: false, builds: [] as PrFeedback["builds"] };
  const pullRequests: PullRequestWatcher = { state: async () => ({ state: "active" as const, head: seen.head, conflicts: seen.conflicts, feedback: { builds: seen.builds, comments: [] } }) };
  return { seen, pullRequests };
}
const plainRepo = (extra = "") => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api${extra} }]
sessions: { maxConcurrent: 5 }
`);
async function openGoal(factory: Factory, input: Record<string, unknown>) {
  const goal = await factory.createAdhocGoal({ ...task, ...input });
  await factory.tick();
  await factory.record(goal.id, [{ at: new Date().toISOString(), type: "runner.push", text: "Pushed" }]);
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/9", prId: 9 });
  return goal;
}

test("auto-fix: a conflict on the pull request starts a session in which the runner rebases, once for each commit, and only for a task that asked", async () => {
  const { seen, pullRequests } = fixWatcher();
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 0 });
  const plain = await openGoal(factory, {});
  const goal = await openGoal(factory, { autoFix: true });
  assert.equal(goal.autoFix, true);
  seen.conflicts = true;
  await factory.tick();
  assert.equal((await store.getGoal(plain.id))!.status, "pr_open", "a task without auto-fix is left alone");
  const started = (await store.getGoal(goal.id))!;
  assert.deepEqual([started.status === "queued" || started.status === "running", started.feedback?.rebase, started.feedback?.handledConflicts], [true, { only: true }, ["aaa111"]]);
  assert.match(started.followUp!, /^This is the factory, not a person: the pull request of this branch conflicted with "main"\. The factory puts the branch on top of "main" itself/);
  await factory.tick();
  const session = await factory.goalForSession(goal.id);
  assert.deepEqual(session.rebase, { only: true });
  assert.equal(session.followUp?.branchExists, true);
  const sent = (await store.listEvents(goal.id)).find((e) => e.type === "feedback.sent")!;
  assert.match(String((sent.data as { line: string }).line), /conflicts with its target: the factory rebases the branch, and asks the agent only if that stops on a conflict/);

  // The runner could not do it and nothing was pushed: the same commit is not tried again.
  await factory.finish(goal.id, { outcome: "no_changes", summary: "Could not rebase." });
  await factory.tick();
  const after = (await store.getGoal(goal.id))!;
  assert.deepEqual([after.status, after.feedback?.sessions, after.feedback?.running], ["pr_open", 1, false]);
  assert.equal((await factory.goalForSession(goal.id)).rebase, undefined, "a later session does not rebase again by itself");
  // The branch moved (a person pushed) and still conflicts: that is a new commit to act on.
  seen.head = "bbb222";
  await factory.tick();
  assert.deepEqual((await store.getGoal(goal.id))!.feedback?.handledConflicts, ["aaa111", "bbb222"]);
});

test("auto-fix can be switched on for a goal that is already there: a conflict that was waiting starts its session at once", async () => {
  const { seen, pullRequests } = fixWatcher();
  const store = new MemoryStore();
  // Checks of the pull request are an hour apart here: switching it on must not wait for the next one.
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 3_600_000 });
  const goal = await openGoal(factory, {});
  seen.conflicts = true;
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))!.status, "pr_open", "without auto-fix the conflict waits");
  await assert.rejects(factory.setAutoFix(goal.id, { on: "yes" }), /Say whether auto-fix is on/);
  assert.equal((await factory.setAutoFix(goal.id, { on: true })).autoFix, true);
  await factory.tick();
  const started = (await store.getGoal(goal.id))!;
  assert.deepEqual([started.status === "queued" || started.status === "running", started.feedback?.rebase], [true, { only: true }]);
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "person.autofix" && /switched auto-fix on/.test(e.text)));
  // Off again, and the same answer twice changes nothing.
  assert.equal((await factory.setAutoFix(goal.id, { on: false })).autoFix, undefined);
  await factory.setAutoFix(goal.id, { on: false });
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "person.autofix").length, 2);
  await assert.rejects(factory.setAutoFix("nope", { on: true }), /No such goal/);
});

test("auto-fix: a failed build is answered for the task even with feedback.builds off, and the runner rebases first", async () => {
  const { seen, pullRequests } = fixWatcher();
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 0 });
  const plain = await openGoal(factory, {});
  const goal = await openGoal(factory, { autoFix: true });
  seen.builds = [{ id: 41, name: "pr-validation", result: "failed", commit: "aaa111", failures: [{ task: "Run tests", messages: ["ExportTests failed"] }] }];
  await factory.tick();
  assert.equal((await store.getGoal(plain.id))!.status, "pr_open", "feedback.builds is off for the others");
  const started = (await store.getGoal(goal.id))!;
  assert.deepEqual(started.feedback?.rebase, { only: false }, "the agent is needed for the build either way");
  assert.match(started.followUp!, /^This is feedback from the pull request[\s\S]*The build "pr-validation" failed/);
  // A conflict and a failed build together: one session, the rebase first.
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Fixed", prUrl: "https://dev.azure.com/pr/9", prId: 9 });
  seen.head = "ccc333";
  seen.conflicts = true;
  seen.builds = [{ id: 42, name: "pr-validation", result: "failed", commit: "ccc333", failures: [] }];
  await factory.tick();
  const both = (await store.getGoal(goal.id))!;
  assert.match(both.followUp!, /^This is the factory, not a person: the pull request of this branch conflicted with "main"[\s\S]*\n\nThis is feedback from the pull request/);
  assert.deepEqual([both.feedback?.rebase, both.feedback?.sessions], [{ only: false }, 2]);
});

test("auto-fix: on a branch that was there before the task the agent merges, and in a repository with a base branch a conflict waits for a person", async () => {
  const { seen, pullRequests } = fixWatcher();
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 0 });
  const same = await openGoal(factory, { autoFix: true, startBranch: "feature/orders", sameBranch: true });
  const stacked = await openGoal(factory, { autoFix: true, startBranch: "feature/base" });
  seen.conflicts = true;
  await factory.tick();
  const merging = (await store.getGoal(same.id))!;
  assert.equal(merging.feedback?.rebase, undefined, "its history is not the goal's to rewrite");
  assert.match(merging.followUp!, /do not rebase it\. Fetch "main"[\s\S]*merge origin\/main into the branch[\s\S]*push without force/);
  assert.match((await store.getGoal(stacked.id))!.followUp!, /conflicted with "feature\/base"/, "a task on its own branch is rebased onto the branch it started from");

  const based = new MemoryStore();
  const withBase = new Factory(plainRepo(", baseBranch: linux"), based, new FakeLauncher(), "key", { pullRequests, prCheckMs: 0 });
  const goal = await openGoal(withBase, { autoFix: true });
  await withBase.tick();
  await withBase.tick();
  assert.equal((await based.getGoal(goal.id))!.status, "pr_open");
  const said = (await based.listEvents(goal.id)).filter((e) => e.type === "feedback.conflict");
  assert.equal(said.length, 1, "said once");
  assert.match(said[0]!.text, /Auto-fix does not rebase in a repository with a base branch \(linux\)/);
});

test("a person can ask for a review of an open pull request: a first one where review is off, or a fresh one; not while a session runs", async () => {
  const { pullRequests } = fixWatcher();
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 60_000 });
  const goal = await factory.createAdhocGoal(task);
  await assert.rejects(factory.requestReview(goal.id), /A session is still going/);
  await factory.tick();
  await factory.record(goal.id, [{ at: new Date().toISOString(), type: "runner.push", text: "Pushed" }]);
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/9", prId: 9 });
  assert.equal((await store.getGoal(goal.id))!.review, undefined, "review is off for the repository");
  const asked = await factory.requestReview(goal.id);
  assert.deepEqual([asked.status, asked.stage, asked.review], ["queued", "review", { state: "queued", round: 0, findings: [] }]);
  await assert.rejects(factory.requestReview(goal.id), /already waiting or running/);
  await factory.tick();
  const session = await factory.goalForSession(goal.id);
  assert.deepEqual(session.review, { round: 1, findings: [], authorSummary: "Done" });
  const events = (await store.listEvents(goal.id)).map((e) => e.type);
  assert.ok(events.includes("review.requested") && events.includes("review.queued"));
  await assert.rejects(factory.requestReview("nope"), /No such goal/);
});

/** A watcher that also knows pull requests people opened themselves. */
function handWatcher(extra: Partial<PullRequestDetails> = {}) {
  const asked: Array<[string, number]> = [];
  const seen = { head: "aaa111", conflicts: false, comments: [] as PrFeedback["comments"] };
  const pullRequests: PullRequestWatcher = {
    state: async () => ({ state: "active" as const, head: seen.head, conflicts: seen.conflicts, feedback: { builds: [], comments: seen.comments } }),
    details: async (repoId, id) => {
      asked.push([repoId, id]);
      if (id === 404) throw new Error("There is no pull request 404 in orders-api");
      return { id, state: "active", title: "Show the delivery date", description: "Adds it to the order page.", source: "feature/delivery-date", target: "release/2", url: `https://dev.azure.com/contoso/pr/${id}`, fork: false, draft: false, ...extra };
    },
  };
  return { asked, seen, pullRequests };
}

test("a pull request somebody opened themselves becomes a goal that is only reviewed: its branch, its target as the base, its words as the task", async () => {
  const { asked, pullRequests } = handWatcher();
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 60_000 });
  const goal = await factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "https://dev.azure.com/contoso/Source/_git/orders-api/pullrequest/41?_a=files" });
  assert.deepEqual(asked, [["orders-api", 41]]);
  assert.deepEqual(
    [goal.source, goal.reviewOnly, goal.branch, goal.startBranch, goal.prId, goal.prUrl, goal.status, goal.stage, goal.review],
    ["review", true, "feature/delivery-date", "release/2", 41, "https://dev.azure.com/contoso/pr/41", "queued", "review", { state: "queued", round: 0, findings: [] }],
  );
  assert.equal(goal.title, "Review: Show the delivery date");
  assert.equal(goal.description, "Pull request 41: Show the delivery date\n\nAdds it to the order page.");
  await factory.tick();
  const session = await factory.goalForSession(goal.id);
  assert.deepEqual(session.review, { round: 1, findings: [], authorSummary: "" });
  assert.equal(session.followUp, undefined);
  await assert.rejects(factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "#41" }), /already on the board, as "Review: Show the delivery date"/);
  assert.equal((await factory.status()).openPullRequests, 0, "not the factory's own work waiting for a person");
});

test("a review of somebody's pull request is refused when it cannot be one: no number, not found, closed, from a fork, an unknown repository", async () => {
  const store = new MemoryStore();
  const make = (extra: Partial<PullRequestDetails> = {}) => new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests: handWatcher(extra).pullRequests, prCheckMs: 60_000 });
  await assert.rejects(make().reviewPullRequest({ repoId: "orders-api", pullRequest: "the big one" }), /Give the pull request's number, or its address/);
  await assert.rejects(make().reviewPullRequest({ repoId: "nope", pullRequest: "4" }), /No repository "nope"/);
  await assert.rejects(make().reviewPullRequest({ repoId: "orders-api", pullRequest: "404" }), /Could not read pull request 404: There is no pull request 404/);
  await assert.rejects(make({ state: "completed" }).reviewPullRequest({ repoId: "orders-api", pullRequest: "4" }), /is merged; only an open one is reviewed/);
  await assert.rejects(make({ fork: true }).reviewPullRequest({ repoId: "orders-api", pullRequest: "4" }), /comes from another repository \(a fork\)/);
  await assert.rejects(make({ source: "bad name" }).reviewPullRequest({ repoId: "orders-api", pullRequest: "4" }), /a branch name the factory does not handle/);
  const without = new Factory(plainRepo(), store, new FakeLauncher(), "key", {});
  await assert.rejects(without.reviewPullRequest({ repoId: "orders-api", pullRequest: "4" }), /cannot read pull requests/);
  assert.equal((await store.listGoals()).length, 0);
});

test("findings on somebody's pull request are held for a person and never start a session; neither do a reply, a comment or a conflict", async () => {
  const { seen, pullRequests } = handWatcher();
  const store = new MemoryStore();
  const config = plainRepo();
  config.feedback.comments = "auto";
  const factory = new Factory(config, store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 0 });
  const goal = await factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "41" });
  await factory.tick();
  const { goal: after, comment } = await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", test_gaps: ["The new branch is not tested"] })]));
  assert.deepEqual([after.status, after.stage, after.review?.state, after.review?.findings.length], ["pr_open", "review", "held", 1]);
  assert.match(after.review!.reason!, /the reviewer asks for changes \(1 finding\); they are for the pull request's author, the factory changes nothing here/);
  assert.match(comment, /held for a person[\s\S]*test gap: The new branch is not tested/);
  await assert.rejects(factory.reply(goal.id, { text: "Fix it please" }), /only reviews a pull request the factory did not open/);
  // What the pull request says back is its author's business.
  seen.conflicts = true;
  seen.comments = [{ id: "1:1", author: "A colleague", text: "Rename this" }];
  await factory.tick();
  const still = (await store.getGoal(goal.id))!;
  assert.deepEqual([still.status, still.feedback, still.sessions], ["pr_open", undefined, 1]);
  // A fresh review is the one thing a person can ask for.
  assert.equal((await factory.requestReview(goal.id)).review?.state, "queued");
});

test("a review of somebody's pull request is published only as a person chooses: the ticked findings as one comment, or nothing", async () => {
  const posted: Array<{ pr: number | undefined; text: string; open: boolean }> = [];
  const { pullRequests } = handWatcher();
  pullRequests.comment = async (goal, text, open) => void posted.push({ pr: goal.prId, text, open });
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 60_000 });
  const review = async () => {
    await factory.tick();
    const goal = (await store.listGoals()).find((g) => g.reviewOnly)!;
    return (await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", test_gaps: ["The new branch is not tested"], concerns: ["The file is read twice"] })]))).goal;
  };
  const goal = await factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "41" });
  const done = await review();
  assert.deepEqual([done.review?.publication, done.review?.findings.map((f) => f.id)], [{ state: "waiting" }, ["r1-1", "r1-2"]]);
  assert.equal(posted.length, 0, "nothing is posted by the review itself");
  await assert.rejects(factory.publishReview(goal.id, { findings: [] }), /Tick at least one of this review's findings, or publish nothing/);
  await assert.rejects(factory.publishReview(goal.id, { findings: ["r1-1", "r9-9"] }), /Tick at least one/);
  const published = await factory.publishReview(goal.id, { findings: ["r1-2"] });
  assert.deepEqual(published.review?.publication, { state: "published", findings: ["r1-2"] });
  assert.equal(posted.length, 1);
  assert.deepEqual([posted[0]!.pr, posted[0]!.open], [41, true]);
  assert.match(posted[0]!.text, /round 1: changes requested[\s\S]*`r1-2` concern: The file is read twice/);
  assert.ok(!posted[0]!.text.includes("r1-1") && !posted[0]!.text.includes("not tested"), "the finding that was left out is not in the comment");
  assert.ok(!posted[0]!.text.includes("2 findings"), "nor the count of what the reviewer found");
  await assert.rejects(factory.publishReview(goal.id, { findings: ["r1-1"] }), /already on the pull request/);
  assert.match((await store.listEvents(goal.id)).find((e) => e.type === "review.published")!.text, /Published 1 of 2 findings on the pull request: r1-2/);

  // A fresh review waits again; this time nothing of it is published.
  await factory.requestReview(goal.id);
  assert.equal((await review()).review?.publication?.state, "waiting");
  assert.deepEqual((await factory.publishReview(goal.id, { nothing: true })).review?.publication, { state: "kept" });
  assert.equal(posted.length, 1);
  await assert.rejects(factory.publishReview(goal.id, { findings: ["r1-1"] }), /You chose to publish nothing/);
});

test("publishing is for a review of somebody's pull request only, and a comment that was not posted leaves the choice open", async () => {
  const { pullRequests } = handWatcher();
  pullRequests.comment = async () => {
    throw new Error("The broker answered 502");
  };
  const store = new MemoryStore();
  const factory = new Factory(plainRepo(), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 60_000 });
  const own = await openGoal(factory, {});
  await assert.rejects(factory.publishReview(own.id, { nothing: true }), /no review that waits to be published/);
  const goal = await factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "41" });
  await factory.tick();
  await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", test_gaps: ["The new branch is not tested"] })]));
  await assert.rejects(factory.publishReview(goal.id, { findings: ["r1-1"] }), /The comment was not posted on the pull request: The broker answered 502/);
  assert.equal((await store.getGoal(goal.id))!.review?.publication?.state, "waiting");
});

const withChat = (extra = "") => parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, timeoutMinutes: 45, maxFollowUps: 1 }
chat: { idleMinutes: 10, maxMinutes: 120 }
${extra}`);

test("interactive: the session's token and pod last as long as a chat may, and the assignment says it is one", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const needs: unknown[] = [];
  (launcher as Launcher).launch = async (goal, token, need) => { needs.push(need); launcher.launched.push({ goal, token }); launcher.states.set(goal.id, "active"); };
  const factory = new Factory(withChat(), store, launcher, "key");
  const plain = await factory.createAdhocGoal(task);
  const goal = await factory.createAdhocGoal({ ...task, title: "Add CSV export, live", interactive: true });
  assert.equal(goal.interactive, true);
  assert.equal(plain.interactive, undefined);
  await factory.tick();
  const exp = (id: string) => verifySessionToken(launcher.launched.find((l) => l.goal.id === id)!.token, "key")!.exp - Math.floor(Date.now() / 1000);
  assert.ok(exp(plain.id) <= 45 * 60 + 600);
  assert.ok(exp(goal.id) > (45 + 120) * 60, "a turn's time on top of the chat's");
  assert.equal((needs[launcher.launched.findIndex((l) => l.goal.id === goal.id)] as { minutes?: number }).minutes, 165);
  assert.equal((needs[launcher.launched.findIndex((l) => l.goal.id === plain.id)] as { minutes?: number }).minutes, undefined);
  assert.equal((await factory.goalForSession(goal.id)).interactive, true);
  assert.equal((await factory.goalForSession(plain.id)).interactive, undefined);
  // The board knows from the start that somebody can talk to this session.
  assert.deepEqual((await store.getGoal(goal.id))?.chat?.inbox, []);
  assert.equal((await store.getGoal(plain.id))?.chat, undefined);
});

test("interactive: a message to the open session waits for it, is handed over once between two turns, and is no follow-up", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withChat(), store, launcher, "key");
  const goal = await factory.createAdhocGoal({ ...task, interactive: true });
  await factory.tick();
  // In its first turn: nothing to stop, and a message is kept for after it.
  assert.deepEqual(await factory.chatTake(goal.id, 1, false), {});
  await factory.reply(goal.id, { text: "Leave archived orders out." });
  await factory.reply(goal.id, { text: "And add the delivery date." });
  assert.deepEqual(await factory.chatTake(goal.id, 1, false), {}, "a message does not interrupt a turn");
  assert.equal(launcher.launched.length, 1, "no new session for it");
  assert.deepEqual(await factory.chatTake(goal.id, 1, true), { message: "Leave archived orders out.\n\nAnd add the delivery date." });
  assert.deepEqual((await store.getGoal(goal.id))?.chat?.inbox, []);
  assert.equal((await store.getGoal(goal.id))?.chat?.waiting, false);
  // Nothing more: the session waits, and the board is told until when.
  assert.deepEqual(await factory.chatTake(goal.id, 1, true), {});
  const waiting = (await store.getGoal(goal.id))!.chat!;
  assert.equal(waiting.waiting, true);
  assert.ok(Math.abs(Date.parse(waiting.until!) - Date.now() - 10 * 60_000) < 5000);
  const messages = (await store.listEvents(goal.id)).filter((e) => e.type === "person.message");
  assert.deepEqual(messages.map((e) => e.data), [{ chat: true }, { chat: true }]);
  // Only the goal's current session is told anything.
  await assert.rejects(factory.chatTake(goal.id, 2, true), /not the goal's current session/);
});

test("interactive: stopping a turn reaches the session once, and only while a turn runs", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat(), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal({ ...task, interactive: true });
  await factory.tick();
  await assert.rejects(factory.chatControl(goal.id, { action: "pause" }), /Say what to do/);
  await factory.chatControl(goal.id, { action: "stop" });
  await factory.chatControl(goal.id, { action: "stop" });
  assert.deepEqual(await factory.chatTake(goal.id, 1, false), { stop: true });
  assert.deepEqual(await factory.chatTake(goal.id, 1, false), {}, "told once");
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "person.chat").length, 1);
  await factory.chatTake(goal.id, 1, true);
  await assert.rejects(factory.chatControl(goal.id, { action: "stop" }), /not in a turn; it waits for your message/);
});

test("interactive: finishing ends the chat after what was sent before it, and the goal goes on as any other", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withChat(), store, launcher, "key");
  const goal = await factory.createAdhocGoal({ ...task, interactive: true });
  await factory.tick();
  await factory.reply(goal.id, { text: "One last thing: rename the button." });
  await factory.chatControl(goal.id, { action: "finish" });
  await assert.rejects(factory.reply(goal.id, { text: "And another." }), /You finished this chat/);
  assert.deepEqual(await factory.chatTake(goal.id, 1, true), { message: "One last thing: rename the button." });
  assert.deepEqual(await factory.chatTake(goal.id, 1, true), { finish: true });
  const done = await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/3", prId: 3 }, 1);
  assert.equal(done.status, "pr_open");
  assert.equal(done.chat, undefined);
  await assert.rejects(factory.chatControl(goal.id, { action: "finish" }), /No interactive session is open/);
  await assert.rejects(factory.chatTake(goal.id, 1, true), /Goal is pr_open, not running/);
  // A reply now opens the conversation again in a new session, past the count of follow-ups.
  await factory.reply(goal.id, { text: "Go on with the tests." });
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/3", prId: 3 }, 2);
  assert.equal((await factory.reply(goal.id, { text: "And once more." })).status, "queued");
});

test("interactive: a message the session never took is not passed over silently", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat(), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal({ ...task, interactive: true });
  await factory.tick();
  await factory.reply(goal.id, { text: "Too late for this session." });
  await factory.finish(goal.id, { outcome: "no_changes", summary: "Idle" }, 1);
  const unread = (await store.listEvents(goal.id)).find((e) => e.type === "chat.unread");
  assert.match(unread?.text ?? "", /ended before it took your last message\. Send it again/);
});

test("interactive: a session that is not one gets no messages, and its goal's replies work as before", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat(), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await assert.rejects(factory.chatTake(goal.id, 1, true), /not an interactive one/);
  await assert.rejects(factory.chatControl(goal.id, { action: "finish" }), /No interactive session is open/);
  await assert.rejects(factory.reply(goal.id, { text: "Hello?" }), /The session is still going/);
});

test("interactive: no review follows a conversation by itself; one a person asks for runs alone", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withChat("review: { enabled: true }"), store, launcher, "key");
  const goal = await factory.createAdhocGoal({ ...task, interactive: true });
  await factory.tick();
  const done = await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/4", prId: 4 }, 1);
  assert.deepEqual([done.status, done.review], ["pr_open", undefined], "the person was there for all of it");
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "review.skipped"));
  await factory.tick();
  assert.equal(launcher.launched.length, 1);
  // Asked for on the board, it is a review like any other: read only, and nobody talks to it.
  await factory.requestReview(goal.id);
  await factory.tick();
  assert.equal(verifySessionToken(launcher.launched.at(-1)!.token, "key")?.review, true);
  assert.equal((await factory.goalForSession(goal.id)).interactive, undefined);
  assert.equal((await store.getGoal(goal.id))?.chat, undefined);
  await assert.rejects(factory.chatTake(goal.id, 2, true), /not an interactive one/);
});

test("a goal that runs by itself is still reviewed, with a conversation setting on the factory", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat("review: { enabled: true }"), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  const done = await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/6", prId: 6 }, 1);
  assert.deepEqual([done.status, done.review?.state], ["queued", "queued"]);
});

test("a task started with its review switched off is not reviewed by itself; one a person asks for gets its rounds", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withChat("review: { enabled: true }"), store, launcher, "key");
  const goal = await factory.createAdhocGoal({ ...task, review: false });
  assert.equal(goal.noReview, true);
  assert.equal((await factory.createAdhocGoal({ ...task, review: true })).noReview, undefined, "there is nothing to switch on");
  await factory.tick();
  const done = await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/8", prId: 8 }, 1);
  assert.deepEqual([done.status, done.review], ["pr_open", undefined]);
  assert.ok((await store.listEvents(goal.id)).some((e) => e.type === "review.skipped" && /switched off for this task/.test(e.text)));
  // Asked for on the board, the review runs, and what it finds goes to the author and comes back to the reviewer.
  await factory.requestReview(goal.id);
  await factory.tick();
  const asked = (await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", concerns: ["The file is read twice"] })]))).goal;
  assert.deepEqual([asked.status, asked.review?.state], ["queued", "changes_requested"]);
  await factory.tick();
  const fixed = await factory.finish(goal.id, { outcome: "pushed", summary: "Fixed", prUrl: "https://dev.azure.com/pr/8", prId: 8, answers: [{ id: "r1-1", kind: "fixed" }] }, (await store.getGoal(goal.id))!.sessions);
  assert.deepEqual([fixed.status, fixed.review?.state], ["queued", "queued"], "the reviewer looks again");
});

test("with review.publish off nothing of a review on somebody's pull request can be published", async () => {
  const posted: string[] = [];
  const { pullRequests } = handWatcher();
  pullRequests.comment = async (_goal, text) => void posted.push(text);
  const store = new MemoryStore();
  const factory = new Factory(parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
review: { publish: false }
`), store, new FakeLauncher(), "key", { pullRequests, prCheckMs: 60_000 });
  const goal = await factory.reviewPullRequest({ repoId: "orders-api", pullRequest: "41" });
  await factory.tick();
  const done = (await factory.finishReview(goal.id, reviewReport([verdict({ verdict: "changes_requested", concerns: ["The file is read twice"] })]))).goal;
  assert.equal(done.review?.findings.length, 1, "the review is kept on the board");
  assert.equal(done.review?.publication, undefined, "and nothing waits to be published");
  await assert.rejects(factory.publishReview(goal.id, { findings: ["r1-1"] }), /Publishing a review on a pull request is off \(review\.publish in factory\.yaml\)/);
  assert.equal(posted.length, 0);
});

test("open chat: a goal that ran by itself becomes a conversation, with why the person stepped in kept", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(withChat(), store, launcher, "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await assert.rejects(factory.openChat(goal.id, { reason: "wrong_approach" }), /A session is still going/);
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/5", prId: 5 }, 1);
  await assert.rejects(factory.openChat(goal.id, { reason: "bored" }), /Say why you are stepping in: one of build_failed, review_wrong/);
  await assert.rejects(factory.openChat("nope", { reason: "exploring" }), /No such goal/);
  // The one follow-up this configuration allows is used up; opening a chat is not one.
  await factory.reply(goal.id, { text: "Also add a header row." });
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/5", prId: 5 }, 2);
  await assert.rejects(factory.reply(goal.id, { text: "And once more." }), /the limit/);
  const opened = await factory.openChat(goal.id, { reason: "wrong_approach", text: "Let us do the export on the server instead." });
  assert.deepEqual([opened.interactive, opened.status, opened.followUp], [true, "queued", "Let us do the export on the server instead."]);
  await factory.tick();
  const assignment = await factory.goalForSession(goal.id);
  assert.equal(assignment.interactive, true);
  assert.equal(assignment.followUp?.message, "Let us do the export on the server instead.");
  assert.deepEqual(await factory.chatTake(goal.id, 3, true), {});
  const events = await store.listEvents(goal.id);
  const why = events.find((e) => e.type === "chat.opened");
  assert.deepEqual([why?.text, why?.data], ["Why: Wrong approach", { reason: "wrong_approach" }]);
  assert.equal(events.filter((e) => e.type === "person.message" && e.data?.chat === true).length, 1);
});

test("open chat: without a first message the session is asked to say where things stand and wait", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat(), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "failed", summary: "The build fails" }, 1);
  const opened = await factory.openChat(goal.id, { reason: "build_failed" });
  assert.match(opened.followUp ?? "", /opened a conversation about this task[\s\S]*change nothing yet, and end your turn/);
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "person.message").length, 0);
});

test("open chat: not on a pull request that is only reviewed, and not on a goal that is closed or waits for an answer", async () => {
  const store = new MemoryStore();
  const factory = new Factory(withChat(), store, new FakeLauncher(), "key");
  const goal = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finish(goal.id, { outcome: "pushed", summary: "Done", prUrl: "https://dev.azure.com/pr/6", prId: 6 }, 1);
  await store.updateGoal(goal.id, { status: "merged" });
  await assert.rejects(factory.openChat(goal.id, { reason: "exploring" }), /The goal is merged; start a new task instead/);
  await store.updateGoal(goal.id, { status: "waiting", waitingFor: "question" });
  await assert.rejects(factory.openChat(goal.id, { reason: "exploring" }), /waits for your answer; give that first/);
  await store.updateGoal(goal.id, { status: "pr_open", reviewOnly: true });
  await assert.rejects(factory.openChat(goal.id, { reason: "exploring" }), /only reviews a pull request/);
});

test("a pull request's standing is kept on the goal as the broker read it, and starts nothing", async () => {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  let standing = { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 };
  const factory = new Factory(roomy, store, launcher, "key", { pullRequests: { state: async () => ({ state: "active" as const, standing }) }, prCheckMs: 0 });
  const goal = await runOne(factory, { outcome: "pushed", summary: "a", prUrl: "https://dev.azure.com/pr/1", prId: 1 });
  await factory.tick();
  assert.deepEqual((await store.getGoal(goal.id))?.pullRequest, standing);
  const before = (await store.getGoal(goal.id))!.updatedAt;
  await factory.tick();
  assert.equal((await store.getGoal(goal.id))!.updatedAt, before, "nothing is written while it stays the same");

  standing = { draft: false, reviewers: 2, approved: 1, changesAsked: 0, requiredOpen: 1 };
  const launched = launcher.launched.length;
  await factory.tick();
  const after = (await store.getGoal(goal.id))!;
  assert.deepEqual(after.pullRequest, standing);
  assert.equal(after.status, "pr_open");
  assert.equal(launcher.launched.length, launched, "a vote starts no session");
});

test("needs you: a person takes something off with a reason, and puts it back", async () => {
  const store = new MemoryStore();
  const factory = new Factory(roomy, store, new FakeLauncher(), "key");
  const goal = await runOne(factory, { outcome: "failed", summary: "boom" });
  await assert.rejects(factory.dismissNeed(goal.id, { key: "ended:failed:1", reason: "   " }), /Give a reason/);
  await assert.rejects(factory.dismissNeed(goal.id, { reason: "not mine" }), /reload the board/);
  await assert.rejects(factory.dismissNeed(goal.id, { key: "ended:failed:1", reason: "x".repeat(301) }), /under 300 characters/);
  await assert.rejects(factory.dismissNeed("nope", { key: "k", reason: "r" }), /No such goal/);

  const dismissed = await factory.dismissNeed(goal.id, { key: "ended:failed:1", reason: "  Waiting on\nsomeone else " });
  assert.equal(dismissed.dismissed?.key, "ended:failed:1");
  assert.equal(dismissed.dismissed?.reason, "Waiting on someone else");
  assert.equal(dismissed.status, "failed", "nothing else about the goal changes");
  const events = await store.listEvents(goal.id);
  assert.deepEqual(events.filter((e) => e.type === "needs.dismissed").map((e) => e.text), ["Waiting on someone else"]);

  const restored = await factory.restoreNeed(goal.id);
  assert.equal(restored.dismissed, undefined);
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "needs.restored").length, 1);
  await factory.restoreNeed(goal.id);
  assert.equal((await store.listEvents(goal.id)).filter((e) => e.type === "needs.restored").length, 1, "putting back what is not set aside says nothing");
});

const heldToCriteria = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 5, maxOpenPullRequests: 5 }
plan: { enabled: true, gate: auto }
review: { enabled: true, maxRounds: 3 }
`);
const withCriteria = { ...clear, criteria: ["Every order is in the export", "The export never takes longer than before"] };
const slower = [{ criterion: 2, reason: "a large export takes a second longer" }];

/** A goal whose first build ended, with what the author reported. */
async function built(report: Record<string, unknown>, options: ConstructorParameters<typeof Factory>[4] = {}) {
  const store = new MemoryStore();
  const launcher = new FakeLauncher();
  const factory = new Factory(heldToCriteria, store, launcher, "key", options);
  const { id } = await factory.createAdhocGoal(task);
  await factory.tick();
  await factory.finishPlan(id, planAnswer(withCriteria));
  await factory.tick();
  const assigned = await factory.goalForSession(id);
  return { store, launcher, factory, id, assigned, goal: await factory.finish(id, { ...pushed, ...report }) };
}

test("unmet: a criterion the author could not fully meet waits for a person before any review; accepted, the reviewer judges with that", async () => {
  const { store, launcher, factory, id, assigned, goal } = await built({ unmet: slower });
  assert.deepEqual(assigned.criteria, withCriteria.criteria, "the author knows what it is held to");
  assert.deepEqual([goal.status, goal.waitingFor, goal.prId, goal.review], ["waiting", "question", 7, undefined]);
  assert.match(goal.question!.text, /one acceptance criterion is not fully met:\n\n2\. The export never takes longer than before\n\n {3}Why: a large export takes a second longer/);
  await factory.tick();
  assert.equal(launcher.launched.length, 2, "no review starts by itself");

  const accepted = await factory.acceptUnmet(id);
  assert.deepEqual([accepted.status, accepted.stage, accepted.review?.state, accepted.question, accepted.waitingFor], ["queued", "review", "queued", undefined, undefined]);
  await factory.tick();
  const review = (await factory.goalForSession(id)).review!;
  assert.equal(review.round, 1);
  assert.deepEqual(review.criteria, [withCriteria.criteria[0], "The export never takes longer than before [A person decided: accepted as it is. Not met: a large export takes a second longer]"]);
  await assert.rejects(factory.acceptUnmet(id), /No criterion is waiting/);
  assert.equal(autonomyLevel(accepted, await store.listEvents(id)), "assisted", "deciding is an answer, not a correction");
});

test("unmet: a reply starts a session with the question in its history, and goes with the criterion to the reviewer", async () => {
  const { factory, id } = await built({ unmet: slower });
  const replied = await factory.reply(id, { text: "Two seconds longer is fine, no more." });
  assert.deepEqual([replied.status, replied.stage, replied.question], ["queued", "build", undefined]);
  await factory.tick();
  const next = await factory.goalForSession(id);
  assert.equal(next.followUp?.message, "Two seconds longer is fine, no more.");
  assert.match(next.followUp!.history.at(-1)!.text, /a large export takes a second longer/);
  assert.match(next.criteria![1]!, /\[A person decided: Two seconds longer is fine, no more\.\]$/);
  const again = await factory.finish(id, pushed);
  assert.deepEqual([again.status, again.review?.state], ["queued", "queued"], "nothing open: the review follows");
});

test("unmet: said in answer to a review, the answers are kept and the next round waits for the decision", async () => {
  const { factory, id } = await built({});
  await factory.tick();
  await factory.finishReview(id, reviewReport([verdict({ verdict: "changes_requested", concerns: ["it is slower"], criteria: [1, 2].map((number) => ({ number, status: "met", evidence: "ran it" })) })]));
  await factory.tick();
  const waiting = await factory.finish(id, { outcome: "no_changes", summary: "It cannot be faster.", answers: [{ id: "r1-1", kind: "disagree", reason: "it cannot be faster" }], unmet: slower });
  assert.deepEqual([waiting.status, waiting.review?.state, waiting.review?.findings[0]?.answers.at(-1)?.reason], ["waiting", "held", "it cannot be faster"]);
  const accepted = await factory.acceptUnmet(id);
  assert.deepEqual([accepted.status, accepted.review?.state, accepted.review?.round], ["queued", "queued", 1]);
  await factory.tick();
  const review = (await factory.goalForSession(id)).review!;
  assert.deepEqual([review.round, review.findings.length], [2, 1]);
});

test("unmet: what names no criterion of the goal stops nothing, and a pull request merged meanwhile ends the goal", async () => {
  const none = await built({ unmet: [{ criterion: 9, reason: "no such criterion" }, "x"] });
  assert.deepEqual([none.goal.status, none.goal.review?.state], ["queued", "queued"]);
  const prs = new FakePullRequests();
  const { store, factory, id } = await built({ unmet: slower }, { pullRequests: prs, prCheckMs: 0 });
  await factory.tick();
  assert.equal((await store.getGoal(id))?.status, "waiting", "an open pull request changes nothing");
  prs.states.set(7, "completed");
  await factory.tick();
  const merged = (await store.getGoal(id))!;
  assert.deepEqual([merged.status, merged.question, merged.waitingFor], ["merged", undefined, undefined]);
});
