import { mkdirSync } from "node:fs";
import { requireEnv, type SessionResult } from "@cf/shared";
import { Broker } from "./broker.ts";
import { git } from "./git.ts";
import { runScripted } from "./scripted.ts";
import { trustFactoryAuthority } from "./trust.ts";

const brokerUrl = requireEnv("BROKER_URL").replace(/\/+$/, "");
const sessionToken = requireEnv("SESSION_TOKEN");
const broker = new Broker(brokerUrl, sessionToken);
const workRoot = process.env.WORK_DIR ?? "/work";
const workspace = `${workRoot}/repo`;

async function run(): Promise<SessionResult> {
  const assignment = await broker.assignment();
  broker.event("runner.start", `Session for "${assignment.title}" in ${assignment.repoId} (${assignment.tier})`);

  // The repository is reached through the broker, which adds the Azure DevOps
  // credential. The header below is this session's own token: it works only
  // at the broker, only for this repository, and only until the session ends.
  mkdirSync(workRoot, { recursive: true });
  const header = `http.${brokerUrl}/.extraHeader=Authorization: Bearer ${sessionToken}`;
  await git(workRoot, ["-c", header, "clone", "--depth", "50", "--branch", assignment.defaultBranch, `${brokerUrl}${assignment.gitPath}`, workspace]);
  await git(workspace, ["config", `http.${brokerUrl}/.extraHeader`, `Authorization: Bearer ${sessionToken}`]);
  await git(workspace, ["config", "user.name", assignment.commitName]);
  await git(workspace, ["config", "user.email", assignment.commitEmail]);
  await git(workspace, ["checkout", "-b", assignment.branch]);
  broker.event("runner.clone", `Cloned ${assignment.repoId} and created ${assignment.branch}`);
  if (trustFactoryAuthority()) broker.event("runner.trust", "Azure Artifacts feeds are reached through the broker's feed proxy");

  // The scripted agent is the end-to-end test's stand-in for Copilot; see scripted.ts.
  const outcome = process.env.FACTORY_AGENT === "scripted"
    ? await runScripted(assignment, workspace, broker, brokerUrl)
    : await (await import("./session.ts")).runCopilot(assignment, workspace, await broker.copilotToken(), broker);
  if (outcome.timedOut) broker.event("runner.timeout", `Stopped after ${assignment.timeoutMinutes} minutes`);

  // Whatever the agent left uncommitted or unpushed still goes onto the branch,
  // so a stopped session's work is not lost with its pod.
  if ((await git(workspace, ["status", "--porcelain"])).stdout.trim() !== "") {
    await git(workspace, ["add", "-A"]);
    await git(workspace, ["commit", "-m", `${assignment.title}\n\nCommitted by the factory runner: the session ended with uncommitted changes.`]);
    broker.event("runner.commit", "Committed changes the session left uncommitted");
  }
  const ahead = Number((await git(workspace, ["rev-list", "--count", `origin/${assignment.defaultBranch}..HEAD`])).stdout.trim());
  const notes = [outcome.timedOut ? `The session was stopped at its ${assignment.timeoutMinutes}-minute limit.` : "", outcome.error ? `The session reported an error: ${outcome.error}` : ""].filter(Boolean);
  const summary = [outcome.summary || "The session ended without a summary.", ...notes].join("\n\n");
  if (ahead === 0) {
    return outcome.error ? { outcome: "failed", summary } : { outcome: "no_changes", summary };
  }
  await git(workspace, ["push", "-u", "origin", assignment.branch]);
  broker.event("runner.push", `Pushed ${assignment.branch} (${ahead} commit${ahead === 1 ? "" : "s"})`);
  return { outcome: "pushed", summary };
}

let result: SessionResult;
try {
  result = await run();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  // The session token must not travel into the UI inside an error message.
  result = { outcome: "failed", summary: message.split(sessionToken).join("[session token]") };
  broker.event("runner.error", result.summary);
}
await broker.flush();
try {
  const reply = await broker.result(result);
  console.log(`Reported ${result.outcome}${reply.prUrl ? `: ${reply.prUrl}` : ""}`);
  process.exit(0);
} catch (error) {
  console.error(`Could not report the result: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
