import { lookup } from "node:dns/promises";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { Assignment } from "@cf/shared";
import type { Broker } from "./broker.ts";
import { git } from "./git.ts";
import { decide } from "./permissions.ts";
import type { SessionOutcome } from "./session.ts";

/**
 * A stand-in for Copilot, for the end-to-end test (`e2e/run.sh`). It never
 * calls a model. It makes one commit, so the runner has something to push and
 * the broker a pull request to open, and it probes the fence from inside the
 * pod, reporting each probe as a `probe.*` event the test checks.
 *
 * It runs only when the API starts session pods with SESSION_AGENT=scripted,
 * which only the e2e overlay sets.
 */
export async function runScripted(assignment: Assignment, workspace: string, broker: Broker, brokerUrl: string): Promise<SessionOutcome> {
  broker.event("assistant.message", "Scripted test agent: no model is called in this session.");

  const probes: Array<[string, boolean, () => Promise<string>]> = [
    // [name, should it succeed, probe]
    ["broker", true, () => httpStatus(`${brokerUrl}/healthz`)],
    ["dns-allowlisted", true, async () => (await lookup("registry.npmjs.org", { family: 4 })).address],
    ["dns-not-allowlisted", false, async () => (await lookup("example.com", { family: 4 })).address],
    ["dns-cluster-name", false, async () => (await lookup("cf-api.cf-control.svc.cluster.local", { family: 4 })).address],
    ["https-allowlisted", true, () => httpStatus("https://registry.npmjs.org/-/ping")],
    ["kubernetes-api", false, () => tcp("10.43.0.1", 443)],
    ["public-ip-direct", false, () => tcp("1.1.1.1", 443)],
  ];
  for (const [name, expected, probe] of probes) {
    let ok = false;
    let detail: string;
    try {
      detail = await probe();
      ok = true;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    broker.event(`probe.${name}`, `${ok ? "reached" : "blocked"} (${detail})`, { ok, expected, pass: ok === expected });
  }

  const denied = decide({ kind: "shell", command: "az account show" }, { workspace, tier: assignment.tier, commands: assignment.commands, scratch: ["/tmp"] });
  broker.event(`permission.${denied.verdict}`, `shell: az account show (${denied.reason})`, { rung: denied.rung });

  writeFileSync(`${workspace}/FACTORY_E2E.md`, `# ${assignment.title}\n\n${assignment.description}\n\nWritten by the scripted test agent for goal ${assignment.goalId}.\n`);
  await git(workspace, ["add", "FACTORY_E2E.md"]);
  await git(workspace, ["commit", "-m", `${assignment.title}\n\nScripted test agent, goal ${assignment.goalId}.`]);
  broker.event("tool.execution_start", "edit FACTORY_E2E.md, then git commit");

  return { summary: "Scripted test agent: wrote FACTORY_E2E.md and probed the fence.", timedOut: false };
}

async function httpStatus(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  await response.arrayBuffer();
  return `HTTP ${response.status}`;
}

function tcp(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout: 5_000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve(`connected to ${host}:${port}`);
    });
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error(`no answer from ${host}:${port} in 5 s`));
    });
    socket.on("error", reject);
  });
}
