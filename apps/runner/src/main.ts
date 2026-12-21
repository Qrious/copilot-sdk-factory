import { mkdirSync } from "node:fs";
import { requireEnv, type SessionResult } from "@cf/shared";
import { Broker } from "./broker.ts";
import { runScripted } from "./scripted.ts";
import { trustFactoryAuthority } from "./trust.ts";
import { dockerState, setUpApp, stopApp } from "./app.ts";
import { REPLAY_STOPS, cloneAlongside, commitLeftovers, continueReplay, deliver, prepare, replay, resolvePrompt, type Replay } from "./workspace.ts";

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

  // With a base branch, the agent's commits are moved onto the default branch
  // while the session is still open: where one does not apply there, the agent
  // is asked to resolve the conflict, knowing why it is there. The runner
  // takes every step of the move itself and checks the result in deliver().
  let moving: Replay | undefined;
  let stops = 0;
  const afterTurn = async (): Promise<string | undefined> => {
    if (!assignment.baseBranch) return undefined;
    if (!moving) {
      if (await commitLeftovers(workspace, assignment.title)) broker.event("runner.commit", "Committed changes the session left uncommitted");
      moving = await replay(assignment, workspace, prepared);
    } else {
      moving = await continueReplay(workspace, moving);
    }
    if (moving?.state !== "conflict") return undefined;
    if (++stops > REPLAY_STOPS) return undefined;
    broker.event("runner.replay", `Moving the commits onto ${assignment.defaultBranch} stopped on a conflict in ${moving.conflicts.join(", ")}; asking the agent to resolve it`);
    return resolvePrompt(assignment, moving);
  };

  // The scripted agent is the end-to-end test's stand-in for Copilot; see scripted.ts.
  const outcome = process.env.FACTORY_AGENT === "scripted"
    ? await runScripted(assignment, workspace, broker, brokerUrl)
    : await (await import("./session.ts")).runCopilot(assignment, workspace, await broker.copilotToken(), broker, afterTurn);
  if (outcome.timedOut) broker.event("runner.timeout", `Stopped after ${assignment.timeoutMinutes} minutes`);
  if (assignment.run) await stopApp();

  // Not in the middle of a move: what lies uncommitted then is a half-resolved conflict, and deliver() puts it aside.
  if (!moving && (await commitLeftovers(workspace, assignment.title))) broker.event("runner.commit", "Committed changes the session left uncommitted");
  const notes = [outcome.timedOut ? `The session was stopped at its ${assignment.timeoutMinutes}-minute limit.` : "", outcome.error ? `The session reported an error: ${outcome.error}` : ""].filter(Boolean);
  const summary = [outcome.summary || "The session ended without a summary.", ...notes].join("\n\n");
  const delivered = await deliver(assignment, workspace, prepared, moving);
  if (delivered.problem) {
    broker.event("runner.conflict", delivered.problem);
    return { outcome: "failed", summary: `${summary}\n\n${delivered.problem}` };
  }
  if (!delivered.pushed) return outcome.error ? { outcome: "failed", summary } : { outcome: "no_changes", summary };
  broker.event("runner.push", `Pushed ${assignment.branch} (${delivered.commits} new commit${delivered.commits === 1 ? "" : "s"})`);
  if (!delivered.resolved) return { outcome: "pushed", summary };
  // A reviewer has to know which files the agent adapted, and that nothing here could build them.
  const resolved = `Moved from ${assignment.baseBranch} to ${assignment.defaultBranch} with conflicts in ${delivered.resolved.join(", ")}. The agent resolved them; the result was not built or tested against ${assignment.defaultBranch}. Review those files.`;
  broker.event("runner.replay", resolved);
  // The note must survive the summary's length limit, so a long summary gives way to it.
  return { outcome: "pushed", summary: `${summary.slice(0, 3400)}\n\n${resolved}` };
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
