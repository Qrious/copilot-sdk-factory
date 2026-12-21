import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, verifySessionToken, type Goal } from "@cf/shared";
import { Factory, slug, type PullRequestWatcher } from "../../../apps/api/src/factory.ts";
import { sessionJob, type Launcher, type SessionState } from "../../../apps/api/src/launcher.ts";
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
  async state(goalId: string): Promise<SessionState> {
    return this.states.get(goalId) ?? "missing";
  }
  stopped: string[] = [];
  async stop(goalId: string): Promise<void> {
    this.stopped.push(goalId);
    this.states.delete(goalId);
  }
}

class FakePullRequests implements PullRequestWatcher {
  states = new Map<number, "active" | "completed" | "abandoned">();
  async state(goal: Goal) {
    return this.states.get(goal.prId!) ?? "active";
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
  await assert.rejects(factory.createAdhocGoal({ ...task, tier: "yolo" }), /Tier/);
});

test("the session job is fenced", async () => {
  const goal = await new Factory(config, new MemoryStore(), new FakeLauncher(), "key").createAdhocGoal(task);
  const job = sessionJob(goal, "tok", {
    namespace: "cf-sessions", image: "cf-runner:dev", runtimeClass: "sysbox-runc", egressIp: "10.43.0.53",
    brokerIp: "10.43.0.54", brokerHost: "broker.cf.internal", timeoutMinutes: 45, memory: "4Gi", cpu: "2",
  }) as { spec: { template: { spec: Record<string, unknown> } } };
  const pod = job.spec.template.spec;
  assert.equal(pod.runtimeClassName, "sysbox-runc");
  assert.equal(pod.hostUsers, false);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.dnsPolicy, "None");
  assert.deepEqual(pod.dnsConfig, { nameservers: ["10.43.0.53"] });
  // Only the public part of the factory's certificate authority is mounted.
  assert.deepEqual(pod.volumes, [{ name: "factory-trust", configMap: { name: "cf-session-trust", optional: true } }]);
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
  await assert.rejects(factory.stop(running.id), /only a queued or running goal/);

  const queued = await factory.createAdhocGoal(task);
  assert.equal((await factory.stop(queued.id)).status, "stopped");
  await factory.resume();
  await factory.tick();
  assert.equal(launcher.launched.length, 1, "a stopped goal never starts");
});
