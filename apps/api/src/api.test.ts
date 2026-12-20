import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, verifySessionToken, type Goal } from "@cf/shared";
import { Factory, slug } from "./factory.ts";
import { sessionJob, type Launcher, type SessionState } from "./launcher.ts";
import { MemoryStore } from "./store.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { project: Tickets }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
sessions: { maxConcurrent: 1 }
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
});
