import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../../bootstrap/rollout.sh");

/**
 * Runs the script with a stand-in kubectl: it writes down what it was asked
 * and answers from `answers`, a line of the call to look for and what to print.
 * `status` is how `rollout status` ends.
 */
function run(status: number, answers: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cf-rollout-"));
  const cases = Object.entries(answers).map(([call, out]) => `  *"${call}"*) printf '%s\\n' '${out}' ;;`);
  writeFileSync(join(dir, "kubectl"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> "${dir}/calls"`,
    'case "$*" in',
    `  *"rollout status"*) echo 'Waiting for deployment "cf-broker" rollout to finish: 1 old replicas are pending termination...'; exit ${status} ;;`,
    ...cases,
    "esac",
    "",
  ].join("\n"));
  chmodSync(join(dir, "kubectl"), 0o755);
  const result = spawnSync("bash", [script, "cf-control", "cf-broker", "180s"], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return { ...result, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

test("rollout: a rollout that finishes is the end of it, with nothing more asked of the cluster", () => {
  const { status, stderr, calls } = run(0);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  assert.deepEqual(calls, ["-n cf-control rollout status deploy/cf-broker --timeout=180s"]);
});

test("rollout: one that does not finish fails, and shows the pods and the newest pod's events and log", () => {
  const { status, stderr } = run(1, {
    "-o name": "pod/cf-broker-old\npod/cf-broker-new",
    "get events": "Warning BackOff pod/cf-broker-new Back-off restarting failed container",
    restartCount: "0",
    "logs cf-broker-new": "the broker said why",
  });
  assert.equal(status, 1);
  assert.match(stderr, /error: cf-broker did not come up within 180s\./);
  assert.match(stderr, /The newest pod, cf-broker-new, is the one this deploy started, and it is not ready\./);
  assert.match(stderr, /serves the old code/);
  assert.match(stderr, /Back-off restarting failed container/);
  assert.match(stderr, /The end of its log:\nthe broker said why/);
  assert.match(stderr, /More: kubectl -n cf-control describe pod cf-broker-new/);
});

test("rollout: after a restart the log shown is that of the attempt that failed", () => {
  const { stderr, calls } = run(1, { "-o name": "pod/cf-broker-new", restartCount: "3", "logs cf-broker-new": "factory.yaml is refused" });
  assert.ok(calls.includes("-n cf-control logs cf-broker-new --tail=30 --previous"));
  assert.match(stderr, /The end of its log \(the attempt before this one\):\nfactory\.yaml is refused/);
});

test("rollout: a pod that never started has no log, and that is said", () => {
  const { stderr, calls } = run(1, { "-o name": "pod/cf-broker-new", "get events": "Warning FailedScheduling pod/cf-broker-new 0/1 nodes are available" });
  assert.ok(calls.includes("-n cf-control logs cf-broker-new --tail=30"));
  assert.match(stderr, /0\/1 nodes are available/);
  assert.match(stderr, /The end of its log:\n\(nothing: the pod has not started, or it wrote nothing\)/);
});

test("rollout: with no pod at all it points at the deployment", () => {
  const { status, stderr } = run(1);
  assert.equal(status, 1);
  assert.match(stderr, /There is no pod of cf-broker at all\. See: kubectl -n cf-control describe deploy\/cf-broker/);
});

test("rollout: it wants a namespace, a deployment and a timeout", () => {
  const result = spawnSync("bash", [script, "cf-control"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: .*rollout\.sh <namespace> <deployment> <timeout>/);
});
