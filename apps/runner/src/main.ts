import { mkdirSync } from "node:fs";
import { parseAnswers, requireEnv, type Assignment, type PlanReport, type ReviewReport, type SessionResult } from "@cf/shared";
import { runPlan, type Planner } from "./plan.ts";
import { questions } from "./question.ts";
import { fixPrompt, validateChange, writeChange } from "./openspec.ts";
import { runDotnetFormat } from "./format.ts";
import type { NextTurn } from "./session.ts";
import { Broker } from "./broker.ts";
import { nodeGuard } from "./fence.ts";
import { runReview, type Reviewer } from "./review.ts";
import { runScripted, scriptedPlanner, scriptedReviewer } from "./scripted.ts";
import { trustFactoryAuthority } from "./trust.ts";
import { trustPackageSigning } from "./signingTrust.ts";
import { dockerState, setUpApp, stopApp } from "./app.ts";
import { REPLAY_STOPS, cloneAlongside, commitLeftovers, continueReplay, deliver, prepare, replay, resolvePrompt, type Replay } from "./workspace.ts";

const brokerUrl = requireEnv("BROKER_URL").replace(/\/+$/, "");
const sessionToken = requireEnv("SESSION_TOKEN");
const broker = new Broker(brokerUrl, sessionToken);
const workRoot = process.env.WORK_DIR ?? "/work";

/** Ends the session before anything runs in it when the node guard is not in place (fence.ts). */
async function requireNodeGuard(): Promise<void> {
  const guard = await nodeGuard();
  if (guard.state === "missing") throw new Error(guard.detail);
  if (guard.state === "unknown") broker.event("runner.fence", `Not checked: ${guard.detail}.`);
}

/** Before any work: a mistake in the certificates should stop the session here, not surface as a failed restore later. */
function trustSigning(): void {
  const signing = trustPackageSigning();
  if (!signing) return;
  broker.event("runner.trust", signing.sdks.length > 0
    ? `Trusting for NuGet package signatures, besides the public authorities of .NET SDK ${signing.sdks.join(", ")}: ${signing.added.join("; ")}`
    : "Not using the package-signing certificates from certificates/nuget-signing/: this session image has no .NET SDK");
}

/** A review session: it reads the goal's branch, asks a fresh reviewer for a verdict and reports that. It pushes nothing. */
async function review(assignment: Assignment): Promise<ReviewReport> {
  broker.event("runner.start", `Review session for "${assignment.title}" in ${assignment.repoId}, round ${assignment.review!.round}`);
  await requireNodeGuard();
  trustSigning();
  mkdirSync(workRoot, { recursive: true });
  const workspace = `${workRoot}/${assignment.path}`;
  const auth: Array<[string, string]> = [[`http.${brokerUrl}/.extraHeader`, `Authorization: Bearer ${sessionToken}`]];
  if (assignment.instructionFiles?.length) broker.event("runner.instructions", `Your instructions: ${assignment.instructionFiles.join(", ")}`);
  trustFactoryAuthority();
  let reviewer: Reviewer;
  if (process.env.FACTORY_AGENT === "scripted") {
    reviewer = scriptedReviewer(assignment, workspace, broker);
  } else {
    const { runCopilot } = await import("./session.ts");
    const copilotToken = await broker.copilotToken();
    // Every run is a new session: a second reviewer, or a second try, knows nothing of the one before.
    reviewer = async (prompt, minutes) => {
      const outcome = await runCopilot(assignment, workspace, copilotToken, broker, undefined, { prompt, packet: `${workRoot}/review`, minutes });
      if (outcome.timedOut) throw new Error(`the reviewer did not finish in ${minutes} minutes`);
      if (!outcome.summary && outcome.error) throw new Error(outcome.error);
      return outcome.summary;
    };
  }
  return runReview(assignment, broker, `${brokerUrl}${assignment.gitPath}`, workRoot, workspace, auth, reviewer);
}

/** A plan session: it reads the repository and reports whether the task is clear, and how it would be built. It changes nothing. */
async function plan(assignment: Assignment): Promise<PlanReport> {
  broker.event("runner.start", `Plan session for "${assignment.title}" in ${assignment.repoId}, check ${assignment.plan!.round}`);
  await requireNodeGuard();
  trustSigning();
  mkdirSync(workRoot, { recursive: true });
  const workspace = `${workRoot}/${assignment.path}`;
  const auth: Array<[string, string]> = [[`http.${brokerUrl}/.extraHeader`, `Authorization: Bearer ${sessionToken}`]];
  await prepare(assignment, `${brokerUrl}${assignment.gitPath}`, workRoot, workspace, auth);
  broker.event("runner.clone", `Cloned ${assignment.repoId} to read it`);
  for (const repo of await cloneAlongside(assignment, brokerUrl, workRoot, auth)) {
    broker.event(repo.error ? "runner.error" : "runner.clone", repo.error ? `Could not clone ${repo.name} alongside: ${repo.error}` : `Cloned ${repo.name} alongside, read only, into ${repo.path}`);
  }
  if (assignment.instructionFiles?.length) broker.event("runner.instructions", `Your instructions: ${assignment.instructionFiles.join(", ")}`);
  trustFactoryAuthority();
  let planner: Planner;
  if (process.env.FACTORY_AGENT === "scripted") {
    planner = scriptedPlanner(assignment, workspace, broker);
  } else {
    const { runCopilot } = await import("./session.ts");
    const copilotToken = await broker.copilotToken();
    planner = async (prompt, minutes) => {
      const outcome = await runCopilot(assignment, workspace, copilotToken, broker, undefined, { prompt, packet: `${workRoot}/plan`, minutes, role: "a plan session" });
      if (outcome.timedOut) throw new Error(`the planner did not finish in ${minutes} minutes`);
      if (!outcome.summary && outcome.error) throw new Error(outcome.error);
      return outcome.summary;
    };
  }
  return runPlan(assignment, workRoot, planner);
}

async function run(assignment: Assignment): Promise<SessionResult> {
  broker.event("runner.start", `Session for "${assignment.title}" in ${assignment.repoId} (${assignment.tier})${assignment.followUp ? ", answering your reply" : assignment.fix ? `, answering review round ${assignment.fix.round}` : ""}`);
  await requireNodeGuard();
  trustSigning();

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
    : `Cloned ${assignment.repoId}${assignment.followUp?.branchExists || assignment.fix ? ` and continued ${assignment.branch}` : assignment.existingBranch ? ` and continued on ${assignment.branch}, which was there already` : ` and created ${assignment.branch} from ${assignment.defaultBranch}`}`);
  for (const repo of await cloneAlongside(assignment, brokerUrl, workRoot, auth)) {
    broker.event(repo.error ? "runner.error" : "runner.clone", repo.error ? `Could not clone ${repo.name} alongside: ${repo.error}` : `Cloned ${repo.name} alongside, read only, into ${repo.path}`);
  }
  if (assignment.run) {
    await setUpApp(assignment.run, workRoot);
    if (assignment.run.docker) broker.event(...await dockerState());
  }
  if (assignment.instructionFiles?.length) broker.event("runner.instructions", `Your instructions: ${assignment.instructionFiles.join(", ")}`);
  if (trustFactoryAuthority()) broker.event("runner.trust", "Trusting the factory's own certificate authority (feed proxy) and any extra ones from certificates/");

  // A goal built from an OpenSpec change: the first build session puts the accepted change on the branch, before the agent starts.
  const change = assignment.openspec;
  if (change) {
    const written = await writeChange(workspace, change);
    broker.event("runner.openspec", written.length > 0
      ? `Wrote the OpenSpec change ${change.changeId} (${written.length} files) and committed it`
      : `Building the OpenSpec change ${change.changeId}, which is on the branch`);
  }
  // What the runner does itself once the agent is done, before anything is moved or delivered: formatting.
  let finished = false;
  const finishing = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    if (!assignment.dotnetFormat) return;
    try {
      const formatted = await runDotnetFormat(assignment.dotnetFormat, workRoot, workspace, assignment.existingBranch ? prepared.startHead : `origin/${prepared.base}`);
      if (formatted.problem) broker.event("runner.format", `dotnet format did not run: ${formatted.problem}. The change is delivered as the session left it.`);
      else if (formatted.files > 0) broker.event("runner.format", formatted.changed.length > 0 ? `dotnet format changed ${formatted.changed.length} of the ${formatted.files} files this goal touched (${formatted.changed.slice(0, 8).join(", ")}); committed` : `dotnet format had nothing to change in the ${formatted.files} files this goal touched`);
    } catch (error) {
      broker.event("runner.format", `dotnet format did not run: ${scrub(error).slice(0, 400)}. The change is delivered as the session left it.`);
    }
  };
  // The change is checked by the OpenSpec CLI; the agent gets two turns to make it pass.
  let checks = 0;
  let invalid: string | undefined;
  const checkChange = async (): Promise<string | undefined> => {
    if (!change) return undefined;
    const checked = await validateChange(workspace, change.changeId);
    invalid = checked.state === "invalid" ? checked.output : undefined;
    if (checked.state === "unchecked") broker.event("runner.openspec", `Not checked with openspec validate: ${checked.detail}`);
    if (checked.state === "valid") broker.event("runner.openspec", `openspec validate ${change.changeId} --strict passes`);
    return invalid;
  };

  // With a base branch, the agent's commits are moved onto the default branch
  // while the session is still open: where one does not apply there, the agent
  // is asked to resolve the conflict, knowing why it is there. The runner
  // takes every step of the move itself and checks the result in deliver().
  let moving: Replay | undefined;
  let stops = 0;
  // A turn that ends with a question for the person: the session waits for the answer, within its time.
  const question = questions(assignment, broker);
  const afterTurn = async (said: string): Promise<NextTurn | undefined> => {
    const answered = moving ? undefined : await question(said);
    if (answered) return answered;
    if (!moving && change && checks < 2) {
      checks += 1;
      const output = await checkChange();
      if (output) {
        broker.event("runner.openspec", `openspec validate ${change.changeId} --strict does not pass; asking the agent to fix the change`);
        return fixPrompt(change.changeId, output);
      }
    }
    if (!assignment.baseBranch) return undefined;
    if (!moving) {
      if (await commitLeftovers(workspace, assignment.title)) broker.event("runner.commit", "Committed changes the session left uncommitted");
      await finishing();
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
  if (!moving) await finishing();
  // The last word on the change is the CLI's, after everything the agent did.
  if (change && !moving) await checkChange();
  const notes = [outcome.timedOut ? `The session was stopped at its ${assignment.timeoutMinutes}-minute limit.` : "", outcome.error ? `The session reported an error: ${outcome.error}` : ""].filter(Boolean);
  // A session that answers a review ends its summary with what it says about each finding; that part is for the factory.
  const answered = assignment.fix ? parseAnswers(outcome.summary, assignment.fix.findings, assignment.fix.round) : undefined;
  const answers = answered ? { answers: [...answered.answers].map(([id, answer]) => ({ id, kind: answer.kind, reason: answer.reason })) } : {};
  const summary = [(answered?.summary ?? outcome.summary) || "The session ended without a summary.", ...notes].join("\n\n");
  const delivered = await deliver(assignment, workspace, prepared, moving);
  if (delivered.problem) {
    broker.event("runner.conflict", delivered.problem);
    return { outcome: "failed", summary: `${summary}\n\n${delivered.problem}` };
  }
  if (delivered.pushed) broker.event("runner.push", `Pushed ${assignment.branch} (${delivered.commits} new commit${delivered.commits === 1 ? "" : "s"})`);
  // The work is on the branch either way; a change that does not pass the check gets no pull request.
  if (change && invalid) return { outcome: "failed", summary: `${summary.slice(0, 2500)}\n\nThe OpenSpec change ${change.changeId} does not pass \`openspec validate --strict\`, so no pull request follows. ${delivered.pushed ? `The work is on ${assignment.branch}. ` : ""}Reply to have a session fix it.\n\n${invalid.slice(0, 1000)}` };
  if (!delivered.pushed) return outcome.error ? { outcome: "failed", summary } : { outcome: "no_changes", summary, ...answers };
  if (!delivered.resolved) return { outcome: "pushed", summary, ...answers };
  // A reviewer has to know which files the agent adapted, and that nothing here could build them.
  const resolved = `Moved from ${assignment.baseBranch} to ${assignment.defaultBranch} with conflicts in ${delivered.resolved.join(", ")}. The agent resolved them; the result was not built or tested against ${assignment.defaultBranch}. Review those files.`;
  broker.event("runner.replay", resolved);
  // The note must survive the summary's length limit, so a long summary gives way to it.
  return { outcome: "pushed", summary: `${summary.slice(0, 3400)}\n\n${resolved}`, ...answers };
}

// The session token must not travel into the UI inside an error message.
const scrub = (error: unknown) => (error instanceof Error ? error.message : String(error)).split(sessionToken).join("[session token]");

let result: SessionResult | undefined;
let report: ReviewReport | undefined;
let planned: PlanReport | undefined;
try {
  const assignment = await broker.assignment();
  if (assignment.plan) {
    try {
      planned = await plan(assignment);
    } catch (error) {
      // No plan is not a reason to stop the task: the factory builds it as it was asked.
      planned = { problem: `the plan session failed: ${scrub(error).slice(0, 400)}` };
      broker.event("runner.error", planned.problem!);
    }
  } else if (assignment.review) {
    try {
      report = await review(assignment);
    } catch (error) {
      // No verdict is not a verdict against the change: the review is held for a person.
      report = { facts: { head: "", files: [], lines: 0, guards: [] }, verdicts: [], checks: [], problem: `the review session failed: ${scrub(error).slice(0, 400)}` };
      broker.event("runner.error", report.problem!);
    }
  } else {
    result = await run(assignment);
  }
} catch (error) {
  result = { outcome: "failed", summary: scrub(error) };
  broker.event("runner.error", result.summary);
}
await broker.flush();
try {
  if (planned) {
    const reply = await broker.plan(planned);
    console.log(`Reported a plan: ${reply.state ?? "unknown"}`);
    process.exit(0);
  }
  if (report) {
    const reply = await broker.review(report);
    console.log(`Reported a review: ${reply.state ?? "unknown"}${reply.reason ? ` (${reply.reason})` : ""}`);
    process.exit(0);
  }
  const reply = await broker.result(result!);
  console.log(`Reported ${result!.outcome}${reply.prUrl ? `: ${reply.prUrl}` : ""}`);
  process.exit(0);
} catch (error) {
  console.error(`Could not report the result: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
