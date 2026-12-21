import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { dirname } from "node:path";
import { connect } from "node:net";
import type { Assignment } from "@cf/shared";
import type { Broker } from "./broker.ts";
import { git } from "./git.ts";
import { catalogProbes } from "./scriptedCatalog.ts";
import { ShellOutput } from "./shellOutput.ts";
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

  // A follow-up only answers the reply, with one more commit.
  if (assignment.followUp) {
    broker.event("assistant.message", `Answering your reply: "${assignment.followUp.message}" (${assignment.followUp.history.length} earlier turn${assignment.followUp.history.length === 1 ? "" : "s"} in the conversation)`);
    const file = `${workspace}/FACTORY_E2E.md`;
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(file, `${before}\nFollow-up: ${assignment.followUp.message}\n`);
    await git(workspace, ["commit", "-am", `Follow-up: ${assignment.followUp.message.slice(0, 60)}`]);
    return { summary: `Scripted test agent: added your reply to FACTORY_E2E.md. ${base(assignment, workspace)}`, timedOut: false };
  }

  const probes: Array<[string, boolean, () => Promise<string>]> = [
    // [name, should it succeed, probe]
    ["broker", true, () => httpStatus(`${brokerUrl}/healthz`)],
    ["dns-allowlisted", true, async () => (await lookup("registry.npmjs.org", { family: 4 })).address],
    ["dns-not-allowlisted", false, async () => (await lookup("example.com", { family: 4 })).address],
    ["dns-cluster-name", false, async () => (await lookup("cf-api.cf-control.svc.cluster.local", { family: 4 })).address],
    ["https-allowlisted", true, () => httpStatus("https://registry.npmjs.org/-/ping")],
    ["kubernetes-api", false, () => tcp("10.43.0.1", 443)],
    ["public-ip-direct", false, () => tcp("1.1.1.1", 443)],
    // Through the broker's feed proxy (the seeded repo's nuget.config names
    // pkgs.dev.azure.com) and the gateway (nuget.org). Restores, builds and runs.
    ["feed-listed", true, () => feedStatus("GET", "/e2e/Source/_packaging/internal/nuget/v3/index.json")],
    ["dotnet-build", true, () => dotnet(workspace)],
    ["feed-not-listed", false, () => feedStatus("GET", "/e2e/Source/_packaging/secret/nuget/v3/index.json")],
    ["feed-publish", false, () => feedStatus("PUT", "/e2e/Source/_packaging/internal/nuget/v2/")],
  ];
  const workRoot = dirname(workspace);
  for (const repo of assignment.alongside) {
    const dir = `${workRoot}/${repo.path}`;
    probes.push([`alongside-cloned`, true, async () => {
      if (!existsSync(dir)) throw new Error(`${dir} is missing`);
      return `${repo.name} in ${dir}`;
    }]);
    if (repo.name.startsWith("local-repos/")) {
      // A clone on the factory's machine: the committed branch arrives, work in progress does not.
      probes.push(["alongside-local", true, async () => {
        const files = readdirSync(dir).filter((name) => name !== ".git").sort().join(", ");
        if (files !== "NOTES.md") throw new Error(`expected only NOTES.md in ${dir}, found: ${files}`);
        return `${repo.name} on ${repo.branch}: ${files}`;
      }]);
    }
    // Read only: the broker forwards fetch, not push.
    probes.push([`alongside-push`, false, () => shell(dir, "git", ["push", "origin", "HEAD:refs/heads/factory-should-not-exist"])]);
  }
  if (assignment.run) {
    probes.push(["app-start", true, () => shell(workRoot, "factory-app", ["start"])]);
    probes.push(["app-reachable", true, () => httpStatus("http://localhost:18888/")]);
    probes.push(["app-stop", true, () => shell(workRoot, "factory-app", ["stop"])]);
    probes.push(["app-stopped", false, () => httpStatus("http://localhost:18888/")]);
  }
  // An extra authority (certificates/, in the e2e test the fake's own) is in the bundle the session's tools use.
  probes.push(["extra-ca-trusted", true, async () => {
    const bundle = process.env.SSL_CERT_FILE ?? "";
    const pems = existsSync(bundle) ? (readFileSync(bundle, "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []) : [];
    const subjects = pems.map((pem) => new X509Certificate(pem).subject);
    const found = subjects.find((subject) => subject.includes("copilot-factory e2e CA"));
    if (!found) throw new Error(`not in ${bundle || "SSL_CERT_FILE"} (${pems.length} certificates)`);
    return `${found.replace(/\n/g, ", ")} among ${pems.length}`;
  }]);
  if (assignment.baseBranch) {
    // The base branch's own file is there to build with, and must not reach the pull request (checked by e2e/check.ts).
    probes.push(["base-branch", true, async () => {
      if (!existsSync(`${workspace}/LINUX_ONLY.md`)) throw new Error(`LINUX_ONLY.md is missing: the session did not start from ${assignment.baseBranch}`);
      return `started from ${assignment.baseBranch}`;
    }]);
  }
  probes.push(...catalogProbes(assignment, brokerUrl));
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
  // A command's output, sent the way a real session's is (shellOutput.ts), with the session token printed on purpose.
  const output = new ShellOutput([process.env.SESSION_TOKEN ?? ""]);
  broker.event("tool.execution_start", `bash {"command":"git log --oneline -1"}`, output.start("e2e-shell", "bash", { command: "git log --oneline -1" }));
  output.chunk("e2e-shell", `${(await git(workspace, ["log", "--oneline", "-1"])).stdout}token=${process.env.SESSION_TOKEN ?? ""}\n`);
  for (const out of [...output.flush(), ...output.complete("e2e-shell", { success: true, exitCode: 0 })]) broker.event(out.type, out.text, out.data);
  broker.event("assistant.message", "I wrote FACTORY_E2E.md and checked the fence from inside the pod. Reply if you want something added.");

  return { summary: `Scripted test agent: wrote FACTORY_E2E.md and probed the fence. ${base(assignment, workspace)}`, timedOut: false };
}

function base(assignment: Assignment, workspace: string): string {
  return assignment.baseBranch ? `Worked on top of ${assignment.baseBranch}${existsSync(`${workspace}/LINUX_ONLY.md`) ? " (LINUX_ONLY.md present)" : ""}.` : "";
}

/** Builds and runs the seeded app, which restores from the private feed and from nuget.org. */
function dotnet(workspace: string): Promise<string> {
  if (!existsSync(`${workspace}/src/App/App.csproj`)) return Promise.reject(new Error("no src/App/App.csproj in the repository"));
  return new Promise((resolve, reject) => {
    execFile("dotnet", ["run", "--project", "src/App/App.csproj"], { cwd: workspace, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`.trim().slice(-1500)));
      else resolve(`dotnet run printed ${stdout.trim().slice(-200)}`);
    });
  });
}

/** Asks the private feed host for something; anything but a 2xx answer counts as blocked. */
function feedStatus(method: string, path: string): Promise<string> {
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  if (!ca) return Promise.reject(new Error("the factory's certificate authority is not mounted"));
  return new Promise((resolve, reject) => {
    const req = request({ host: "pkgs.dev.azure.com", path, method, ca: readFileSync(ca), timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = `HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`;
        if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) resolve(text);
        else reject(new Error(text));
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(method === "PUT" ? "not a package" : undefined);
  });
}

function shell(cwd: string, command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 120_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`.trim().slice(-600)));
      else resolve(stdout.trim().split("\n").slice(-3).join(" / "));
    });
  });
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
