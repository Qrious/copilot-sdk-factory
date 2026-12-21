import { mkdirSync } from "node:fs";
import { requireEnv, type SessionResult } from "@cf/shared";
import { Broker } from "./broker.ts";
import { runScripted } from "./scripted.ts";
import { trustFactoryAuthority } from "./trust.ts";
import { dockerState, setUpApp, stopApp } from "./app.ts";
import { cloneAlongside, commitLeftovers, deliver, prepare } from "./workspace.ts";

const brokerUrl = requireEnv("BROKER_URL").replace(/\/+$/, "");
const sessionToken = requireEnv("SESSION_TOKEN");
const broker = new Broker(brokerUrl, sessionToken);
const workRoot = process.env.WORK_DIR ?? "/work";

async function run(): Promise<SessionResult> {
  const assignment = await broker.assignment();
  broker.event("runner.start", `Session for "${assignment.title}" in ${assignment.repoId} (${assignment.tier})${assignment.followUp ? ", answering your reply" : ""}`);

  // The repository is reached through the broker, which adds the Azure DevOps
  // credential. The header below is this session's own token: it works only
  // at the broker, only for this repository, and only until the session ends.
  mkdirSync(workRoot, { recursive: true });
  const workspace = `${workRoot}/${assignment.path}`;
  const header = `Authorization: Bearer ${sessionToken}`;
  const auth: Array<[string, string]> = [[`http.${brokerUrl}/.extraHeader`, header]];
  const prepared = await prepare(assignment, `${brokerUrl}${assignment.gitPath}`, workRoot, workspace, auth);
  broker.event("runner.clone", assignment.baseBranch
    ? `Cloned ${assignment.repoId} from ${assignment.baseBranch}; only this goal's commits will go to ${assignment.defaultBranch}`
    : `Cloned ${assignment.repoId}${assignment.followUp?.branchExists ? ` and continued ${assignment.branch}` : ` and created ${assignment.branch}`}`);
  for (const repo of await cloneAlongside(assignment, brokerUrl, workRoot, auth)) {
    broker.event(repo.error ? "runner.error" : "runner.clone", repo.error ? `Could not clone ${repo.name} alongside: ${repo.error}` : `Cloned ${repo.name} alongside, read only, into ${repo.path}`);
  }
  if (assignment.run) {
    await setUpApp(assignment.run, workRoot);
    if (assignment.run.docker) broker.event(...await dockerState());
  }
  if (assignment.instructionFiles?.length) broker.event("runner.instructions", `Your instructions: ${assignment.instructionFiles.join(", ")}`);
  if (trustFactoryAuthority()) broker.event("runner.trust", "Trusting the factory's own certificate authority (feed proxy) and any extra ones from certificates/");

  // The scripted agent is the end-to-end test's stand-in for Copilot; see scripted.ts.
  const outcome = process.env.FACTORY_AGENT === "scripted"
    ? await runScripted(assignment, workspace, broker, brokerUrl)
    : await (await import("./session.ts")).runCopilot(assignment, workspace, await broker.copilotToken(), broker);
  if (outcome.timedOut) broker.event("runner.timeout", `Stopped after ${assignment.timeoutMinutes} minutes`);
  if (assignment.run) await stopApp();

  if (await commitLeftovers(workspace, assignment.title)) broker.event("runner.commit", "Committed changes the session left uncommitted");
  const notes = [outcome.timedOut ? `The session was stopped at its ${assignment.timeoutMinutes}-minute limit.` : "", outcome.error ? `The session reported an error: ${outcome.error}` : ""].filter(Boolean);
  const summary = [outcome.summary || "The session ended without a summary.", ...notes].join("\n\n");
  const delivered = await deliver(assignment, workspace, prepared);
  if (delivered.problem) {
    broker.event("runner.conflict", delivered.problem);
    return { outcome: "failed", summary: `${summary}\n\n${delivered.problem}` };
  }
  if (!delivered.pushed) return outcome.error ? { outcome: "failed", summary } : { outcome: "no_changes", summary };
  broker.event("runner.push", `Pushed ${assignment.branch} (${delivered.commits} new commit${delivered.commits === 1 ? "" : "s"})`);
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
