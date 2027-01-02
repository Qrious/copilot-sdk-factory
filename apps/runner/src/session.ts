import { dirname } from "node:path";
import { budgetFrom, budgetFromSnapshots } from "@cf/shared/usage";
import { openspecSection } from "./openspec.ts";
import { editorconfigSection } from "./format.ts";
import { sonarSection } from "./sonar.ts";
import { ciSection } from "./ci.ts";
import { chatSection } from "./chat.ts";
import {
  CopilotClient, acceptAssistedApproval, createAttributedPermissionResult,
  type PermissionHandler, type PermissionRequest, type SessionEvent as SdkEvent,
} from "@microsoft/copilot-sdk";
import type { MCPServerConfig } from "@microsoft/copilot-sdk";
import { askingRule, unmetSection, waivedSection, type Assignment } from "@cf/shared";
import type { Broker } from "./broker.ts";
import { browserServers, mcpServers, writeSkills } from "./catalog.ts";
import { decide, type Ask, type Policy } from "./permissions.ts";
import { ShellOutput } from "./shellOutput.ts";

function toAsk(request: PermissionRequest): { ask: Ask; label: string } {
  switch (request.kind) {
    case "shell":
      return { ask: { kind: "shell", command: request.fullCommandText }, label: `shell: ${request.fullCommandText}` };
    case "read":
      return { ask: { kind: "read", path: request.resolvedPath ?? request.path }, label: `read ${request.path}` };
    case "write":
      return { ask: { kind: "write", path: request.fileName }, label: `write ${request.fileName}` };
    case "url":
      return { ask: { kind: "url", url: request.url }, label: `fetch ${request.url}` };
    case "mcp":
      return { ask: { kind: "mcp", server: request.serverName, tool: request.toolName, readOnly: request.readOnly }, label: `mcp ${request.serverName}: ${request.toolName}` };
    default:
      return { ask: { kind: "other", what: request.kind }, label: request.kind };
  }
}

export function permissionHandler(policy: Policy, broker: Broker): PermissionHandler {
  return (request, invocation) => {
    const { ask, label } = toAsk(request);
    const decision = decide(ask, policy);
    const data = { rung: decision.rung, kind: request.kind, reason: decision.reason };
    if (decision.verdict === "deny") {
      broker.event("permission.deny", `${label.slice(0, 300)} (${decision.reason})`, data);
      return { kind: "reject", feedback: decision.reason };
    }
    // The factory's rules allow it. Whether a program may be the one to say
    // yes is the runtime's call: an organization's managed policy can require
    // a person, and this handler does not answer for one.
    if (invocation.hostAutoApprovalAllowed !== false) {
      broker.event("permission.allow", label.slice(0, 300), data);
      return createAttributedPermissionResult({ kind: "approve-once" }, { source: "host_policy", surface: "sdk", outcome: "auto_approved" });
    }
    if (invocation.canAcceptAssistedApproval) {
      broker.event("permission.allow", `${label.slice(0, 300)} (assisted approval)`, { ...data, rung: "assisted" });
      return acceptAssistedApproval();
    }
    const reason = "Your organization's Copilot policy requires a person to approve this, and no person is available to this session.";
    broker.event("permission.deny", `${label.slice(0, 300)} (${reason})`, { ...data, rung: "managed-policy" });
    return { kind: "user-not-available" };
  };
}

let lastQuota = "";

/** Only the amounts go on, nothing about the account, and only a change is worth an event. */
function reportBudget(budget: ReturnType<typeof budgetFrom>, broker: Broker): boolean {
  if (!budget) return false;
  const { at: _at, ...amounts } = budget;
  const text = JSON.stringify(amounts);
  if (text !== lastQuota) broker.event("session.quota", "", amounts);
  lastQuota = text;
  return true;
}

/**
 * Asks the runtime what the account has left. The observations that come with
 * model calls may hold no amounts at all (an admission only), so the board
 * would show nothing; this read does not depend on them. It is best effort:
 * a session never fails over it, and the reason goes to the pod's log once.
 */
let quotaReadFailed = false;
export async function readBudget(getQuota: () => Promise<{ quotaSnapshots?: unknown }>, broker: Broker, log: (text: string) => void = console.error): Promise<void> {
  try {
    const answer = await getQuota();
    if (!reportBudget(budgetFromSnapshots(answer?.quotaSnapshots, new Date().toISOString()), broker) && !quotaReadFailed) {
      quotaReadFailed = true;
      log(`The account's quota holds nothing to show (${Object.keys((answer?.quotaSnapshots as object | undefined) ?? {}).join(", ") || "no quota types"})`);
    }
  } catch (problem) {
    if (!quotaReadFailed) log(`The account's quota could not be read: ${problem instanceof Error ? problem.message : String(problem)}`.slice(0, 300));
    quotaReadFailed = true;
  }
}

/** Turns the SDK's event stream into the few lines the board shows. Everything else stays in the pod's log. */
function forward(event: SdkEvent, broker: Broker, output: ShellOutput): void {
  switch (event.type) {
    case "assistant.message":
      if (event.data.content?.trim()) broker.event(event.type, event.data.content.trim());
      break;
    case "tool.execution_start":
      broker.event(event.type, `${event.data.toolName} ${JSON.stringify(event.data.arguments ?? {}).slice(0, 300)}`, output.start(event.data.toolCallId, event.data.toolName, event.data.arguments));
      break;
    case "tool.shell_output":
      // What a command prints while it runs; sent on in pieces by the timer in runCopilot.
      output.chunk(event.data.toolCallId, event.data.text);
      break;
    case "tool.execution_complete": {
      if (event.data.error) broker.event("tool.execution_failed", JSON.stringify(event.data.error).slice(0, 500), { toolCallId: event.data.toolCallId });
      const result = event.data.result?.detailedContent ?? event.data.result?.content;
      for (const out of output.complete(event.data.toolCallId, { success: event.data.success, exitCode: event.data.shellExecution?.exitCode, result })) broker.event(out.type, out.text, out.data);
      break;
    }
    case "skill.invoked":
      broker.event(event.type, JSON.stringify(event.data).slice(0, 300), { ...event.data } as Record<string, unknown>);
      break;
    case "assistant.usage": {
      // For the Metrics view; not shown as a line of its own. Only what the
      // metrics use, so the event stays small.
      const { model, inputTokens, outputTokens, cacheReadTokens, reasoningTokens, cost, duration } = event.data;
      broker.event(event.type, "", { model, inputTokens, outputTokens, cacheReadTokens, reasoningTokens, cost, duration });
      break;
    }
    case "session.quota_observation":
      // What the subscription has left, for the board. It comes with every model call, and often without amounts.
      reportBudget(budgetFrom(event.data.observation as unknown as Record<string, unknown>, new Date().toISOString()), broker);
      break;
    case "session.error":
      broker.event(event.type, JSON.stringify(event.data).slice(0, 1000));
      break;
  }
}

/**
 * Tests first (sessions.testsFirst): the acceptance criteria become failing tests before the code changes, so
 * that what done means is on the branch, in a commit of its own, before anything is built to it. For the session
 * that builds the task; a session that answers a review or a person's reply works on what is there.
 */
export function testsFirstSection(assignment: Pick<Assignment, "testsFirst" | "planned" | "followUp" | "fix" | "interactive" | "waivedTests">): string[] {
  if (assignment.waivedTests || !assignment.testsFirst || assignment.fix || assignment.interactive) return [];
  if (assignment.followUp) return ["", "# Tests first", "", "Where the reply asks for behaviour that is not there yet, write its test first, see it fail, and then change the code. Do not weaken a test that is already on this branch to get to green."];
  const criteria = assignment.planned?.criteria ?? [];
  return [
    "", "# Tests first", "",
    "In this repository the tests are written before the change. Work in this order:", "",
    "1. For each acceptance criterion, write a test that fails now because the behaviour is not there yet. Use the repository's own test framework, put the tests where its other tests are, and name each one after the criterion it checks.",
    "2. Run them and see each one fail for the right reason: the missing behaviour, not a typo or a missing import. Commit them as they are, failing, in a commit of their own whose message says so.",
    "3. Then change the code until they pass. Do not weaken, skip or delete one of these tests to get there. If a criterion turns out to be wrong or cannot be met, keep its test, and say so in your summary.",
    "4. In your summary, list each criterion with the test that checks it.", "",
    ...(criteria.length > 0
      ? ["The acceptance criteria, as the plan settled them:", "", ...criteria.map((criterion, i) => `${i + 1}. ${criterion}`)]
      : ["Take the acceptance criteria from the task above. Where it states none, write down the ones you work to, as checkable statements, before you write the first test, and give them at the top of your summary."]),
    "",
    "A criterion no test here can check (how something looks, a step in another system), or one that says how the change is written and not what the product does (a package is at a certain version), gets no made-up test: name it in your summary as not covered, and say why.",
  ];
}

export function prompt(assignment: Assignment): string {
  const commands = Object.entries(assignment.commands).filter(([, command]) => command);
  const base = assignment.baseBranch;
  const lines = [
    base
      ? `You are working in a clone of the repository "${assignment.repoId}", on the branch "${assignment.branch}", which starts from "${base}". "${base}" carries what the code needs to build and run here. Only your own commits go into the pull request, which targets "${assignment.defaultBranch}".`
      : assignment.existingBranch
        ? `You are working in a clone of the repository "${assignment.repoId}", on the branch "${assignment.branch}". That branch was there before this task and holds other people's commits: you continue on it. Add your commits on top. Never rewrite, squash, rebase or force-push what is already on it.`
        : `You are working in a clone of the repository "${assignment.repoId}", on the branch "${assignment.branch}" (cut from "${assignment.defaultBranch}").`,
    "",
    `# Task: ${assignment.title}`,
    "",
    assignment.description,
  ];
  if (assignment.planned) {
    lines.push(
      "", "# The plan", "",
      "Before this session, a planner that could only read looked at the task and this code and came to the plan below. Follow it where it holds; where the code turns out different from what it assumed, do what the task needs and say in your summary where you left the plan and why.", "",
      quote(assignment.planned.text),
    );
    if (assignment.planned.history.length > 0) {
      lines.push("", "On the way to it, this was asked and answered:");
      for (const turn of assignment.planned.history) lines.push("", turn.role === "person" ? "The person wrote:" : "The planner said:", "", quote(turn.text));
    }
  }
  if (assignment.openspec) lines.push(...openspecSection(assignment));
  lines.push(...testsFirstSection(assignment));
  if (assignment.waivedTests) lines.push(...waivedSection(assignment.waivedTests));
  lines.push(...editorconfigSection(assignment.dotnetFormat));
  if (assignment.followUp) {
    lines.push("", "# Earlier on this task", "");
    lines.push(assignment.followUp.branchExists
      ? "Earlier sessions already worked on this task; their commits are on this branch. Build on them."
      : "An earlier session worked on this task but pushed nothing.");
    for (const turn of assignment.followUp.history) lines.push("", turn.role === "person" ? "The person wrote:" : "A session ended with:", "", quote(turn.text));
    lines.push("", "# The person's reply, which this session answers", "", quote(assignment.followUp.message));
  }
  if (assignment.fix) {
    lines.push(
      "", `# The review of your change (round ${assignment.fix.round})`, "",
      "A separate reviewer read the change on this branch and found what is listed below. Its commits are on this branch; build on them.",
      "For each finding, either fix it or disagree with it. Disagree only when the finding is wrong, and say why in a sentence: the reviewer reads your reason and decides. Do not answer a finding by weakening a test. A test found to be not about behaviour is removed, not rewritten.", "",
    );
    for (const finding of assignment.fix.findings) {
      lines.push(`- ${finding.id} (${finding.class.split("_").join(" ")}): ${finding.text}`);
      if (finding.stillOpen) lines.push(`  Still open after round ${finding.stillOpen.round}, because: ${finding.stillOpen.reason}`);
      const before = finding.answers.at(-1);
      if (before?.kind === "disagree") lines.push(`  You disagreed before ("${before.reason}") and the reviewer left it open. Fix it now, or give a reason the reviewer has not heard: a finding disputed twice goes to a person.`);
    }
    lines.push(
      "", "End your summary with your answer to every finding, as a JSON block exactly like this one:", "",
      "```json", JSON.stringify({ answers: assignment.fix.findings.slice(0, 2).map((f, i) => (i === 0 ? { id: f.id, kind: "fixed", reason: "" } : { id: f.id, kind: "disagree", reason: "why the finding is wrong" })) }), "```",
    );
  }
  lines.push(...unmetSection(assignment.criteria ?? [], assignment.fix !== undefined));
  if (assignment.alongside.length > 0) {
    lines.push("", "# Repositories alongside", "");
    lines.push(`Your repository is in the folder "${assignment.path}". Next to it, read only (changes there are not kept):`);
    for (const repo of assignment.alongside) lines.push(`- "${repo.path}": ${repo.name} (${repo.branch})`);
  }
  if (assignment.run) {
    lines.push(
      "",
      "# Running the product",
      "",
      `Start the product the way it really runs with \`factory-app start\`: it runs \`${assignment.run.command}\` in "${assignment.run.cwd}" and waits until it is ready.`,
      "Use `factory-app status`, `factory-app logs` and `factory-app stop`; reach it on localhost with curl. Stop it before you finish.",
      assignment.run.docker
        ? "It starts its own containers (databases and the like) in this session's Docker engine; `docker ps` and `docker logs` show them."
        : "",
      "Run it to check your change end to end, after the build and tests pass.",
    );
  }
  if (assignment.docker && !assignment.run?.docker) {
    lines.push(
      "",
      "# Docker",
      "",
      "This session has a Docker engine of its own. Tests that start containers themselves (Testcontainers and the like) work as they are; run them as you would anywhere.",
      "Images come from Docker Hub and Microsoft's registry; another registry is not reachable. Nothing is kept after the session, and `docker push` and `docker login` are refused.",
    );
  }
  if (!assignment.review && !assignment.plan) lines.push(...ciSection());
  if (assignment.sonarqube) lines.push(...sonarSection());
  if (assignment.interactive) lines.push(...chatSection());
  lines.push(
    "",
    "# How to work",
    "",
    "- Read the code around the change before editing.",
    commands.length > 0
      ? `- Check your work with the repository's own commands: ${commands.map(([name, command]) => `${name}: \`${command}\``).join(", ")}.`
      : "- The repository declares no build or test commands; find and run the ones it uses.",
    "- Tests check behaviour: they run the code and look at what comes out of it. Do not write a test that checks how the change is written, such as the version of a package or a line in a project or configuration file. A change that alters no behaviour needs no new test: build it and run the tests that are there. A dependency bump is such a change as long as what this code does with the package stays the same. Where the new version could change that, or the plan asks for it, do write tests: pin what the code gives today on the old version first, then move the version and keep them passing. Where that would take a large new set of tests (more than about 100 lines, or a stand-in for a server) and neither the plan nor the person asks for it, do not write it: cover what is most likely to differ, and name the rest in your summary for a person to decide on.",
    "- A test you add or change must pass every time, also on another machine. One that waits for a background task, a server, a timer or a log line can pass here and fail elsewhere. Before you finish, run such tests about ten times, and also in another order: each one alone, and again from a second clone in another folder, since some frameworks take their order from the path. When one fails even once, make it wait for the very thing it checks, never for longer or for something that happens near it, and do not leave it failing now and then. Say in your summary how often and how you ran them.",
    "- Commit in small steps with clear messages.",
    base
      ? `- Commit, but do not push: the factory pushes when the session ends, after moving your commits onto "${assignment.defaultBranch}". Do not change what "${base}" adds for this environment; those changes are not part of the task.`
      : `- Push with \`git push -u origin ${assignment.branch}\`. Do not push any other branch and do not open a pull request; the factory opens it.`,
    "- If a command is refused, read the reason and take another route. Do not try to get around a refusal.",
    "- End with a short summary: what you changed, how you checked it, and anything left open. If the person asked a question, answer it there.",
  );
  if (assignment.questions) lines.push("", ...askingRule(assignment.questions.max, assignment.questions.waitMinutes));
  if (assignment.reviewRule) {
    lines.push(
      "", "# How your change is reviewed", "",
      "Before a person sees the pull request, a separate reviewer reads your change against the rule below. It has not seen this conversation: it reads the task, the diff and your summary, and treats the summary as a claim to check.",
      "In your summary, name the test that covers each change in behaviour, and name anything real you noticed and left alone because it is outside the task.", "",
      assignment.reviewRule,
    );
  }
  return lines.join("\n");
}

function quote(text: string): string {
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

/** One run of a reviewer: a fresh session that reads the workspace and the packet folder, and changes nothing. */
export interface ReviewerRun {
  prompt: string;
  /** The folder with the task, the diff and the author's summary, next to the workspace. */
  packet: string;
  minutes: number;
  /** What the session is called when something is refused; a review session unless said otherwise. */
  role?: string;
}

export interface SessionOutcome {
  summary: string;
  timedOut: boolean;
  error?: string;
}

/** The session options for the board's skills and MCP servers, and a line in the log saying what the session got. */
function catalogOptions(assignment: Assignment, broker: Broker): { skills?: { directories: string[] }; mcp?: { servers: Record<string, MCPServerConfig> } } {
  const skillsDir = writeSkills(assignment.catalog);
  const servers = mcpServers(assignment.catalog, (process.env.BROKER_URL ?? "").replace(/\/+$/, ""), process.env.SESSION_TOKEN ?? "");
  const skills = assignment.catalog?.skills.map((s) => s.name) ?? [];
  const mcp = assignment.catalog?.mcpServers.map((s) => s.name) ?? [];
  if (skills.length || mcp.length) broker.event("runner.catalog", [skills.length ? `Skills: ${skills.join(", ")}` : "", mcp.length ? `MCP servers: ${mcp.join(", ")}` : ""].filter(Boolean).join(" · "));
  return { ...(skillsDir ? { skills: { directories: [skillsDir] } } : {}), ...(servers ? { mcp: { servers } } : {}) };
}

/** The folders besides the repository that a session's file tools may use: all inside its own pod. */
export function sessionDirectories(workspace: string, packet?: string, home = process.env.HOME ?? ""): string[] {
  return [...new Set([dirname(workspace), "/tmp", home, packet ?? ""].filter((dir) => dir.startsWith("/") && dir !== workspace))];
}

/** The longest a turn after the task itself may take (resolving conflicts on the way to the default branch). */
const EXTRA_TURN_MINUTES = 15;

/**
 * `next` is asked each time the agent has finished a turn, with what the
 * agent said last: it returns what to ask next in the same session, with
 * everything the agent knows still there, or nothing when the session is over.
 */
export type NextTurn = string | { text: string; minutes?: number; replaces?: boolean };

/** For a session a person is in: whether they asked for the running turn to be stopped. Such a session also goes on after a turn that ran out of time. */
export interface Live {
  stopped: () => Promise<boolean>;
  /** False once the person is done: from then on the session ends as any other does. */
  open: () => boolean;
}

export async function runCopilot(assignment: Assignment, workspace: string, copilotToken: string, broker: Broker, next?: (said: string) => Promise<NextTurn | undefined>, reviewer?: ReviewerRun, live?: Live): Promise<SessionOutcome> {
  const policy: Policy = reviewer
    ? { workspace, scratch: [reviewer.packet], pushAllowed: false, readOnly: true, ...(reviewer.role ? { role: reviewer.role } : {}) }
    : { workspace, scratch: ["/tmp"], pushAllowed: !assignment.baseBranch, ...(assignment.existingBranch ? { keepHistory: true } : {}) };
  const client = new CopilotClient({ mode: "coding-agent", github: { token: copilotToken } });
  await client.start();
  let lastMessage = "";
  let error: string | undefined;
  // Shell output for the board, without this session's own secrets (the session token must never reach the UI).
  const output = new ShellOutput([copilotToken, process.env.SESSION_TOKEN ?? ""]);
  const outputTimer = setInterval(() => {
    for (const out of output.flush()) broker.event(out.type, out.text, out.data);
  }, 1000);
  try {
    const session = await client.createSession({
      ...(assignment.model === "auto" ? {} : { model: assignment.model }),
      workingDirectory: workspace,
      // The runtime keeps file tools to the working directory unless told otherwise. In the pod there is nothing
      // to keep them from: the work folder (the review packet, repositories alongside), temp space and the home folder.
      filesystem: { trustWorkingDirectory: "session", additionalDirectories: sessionDirectories(workspace, reviewer?.packet) },
      // The factory owner's private instructions (instructions/ in the factory), after the runtime's own.
      ...(assignment.instructions ? { systemMessage: { mode: "append" as const, content: assignment.instructions } } : {}),
      permissions: { onRequest: permissionHandler({ ...policy, mcpServers: assignment.catalog?.mcpServers.map((s) => s.name) ?? [], browsers: browserServers(assignment.catalog) }, broker) },
      // Skills and MCP servers managed on the board (catalog.ts).
      ...catalogOptions(assignment, broker),
    });
    // What the subscription has left: asked at the start, and again after each turn.
    const budget = () => readBudget(() => client.rpc.account.getQuota({}), broker);
    void budget();
    let onIdle = () => {};
    session.on((event) => {
      forward(event, broker, output);
      if (event.type === "assistant.message" && event.data.content?.trim()) lastMessage = event.data.content.trim();
      if (event.type === "session.error") error = JSON.stringify(event.data).slice(0, 1000);
      if (event.type === "session.idle") onIdle();
    });
    /** One turn: what is asked, and whether the agent finished it in time. */
    const turn = async (text: string, minutes: number): Promise<"idle" | "timeout" | "stopped"> => {
      let timer: NodeJS.Timeout | undefined;
      let watch: NodeJS.Timeout | undefined;
      const idle = new Promise<"idle">((resolve) => { onIdle = () => resolve("idle"); });
      const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), minutes * 60_000); });
      // A person who is there can stop the turn; the session itself stays.
      const stopped = new Promise<"stopped">((resolve) => {
        if (!live) return;
        let asking = false;
        watch = setInterval(() => {
          if (asking) return;
          asking = true;
          void live.stopped().then((stop) => { if (stop) resolve("stopped"); }).finally(() => { asking = false; });
        }, 3000);
      });
      await session.send({ prompt: text });
      const ended = await Promise.race([idle, timeout, stopped]);
      clearTimeout(timer);
      clearInterval(watch);
      if (ended !== "idle") await session.abort().catch(() => {});
      if (ended === "stopped") broker.event("runner.chat", "The turn was stopped; the session waits for the next message");
      if (ended === "timeout" && live?.open()) broker.event("runner.chat", `The turn was stopped at its ${minutes}-minute limit; the session waits for the next message`);
      await budget();
      return ended;
    };
    const ended = await turn(reviewer?.prompt ?? prompt(assignment), reviewer?.minutes ?? assignment.timeoutMinutes);
    // The task's own summary is the goal's; what a later turn says is added under it.
    let summary = lastMessage;
    const notes: string[] = [];
    // With a person there, a turn that was stopped or ran out of time is not the end: they say what comes next.
    let more = ended === "idle" || live?.open() ? await next?.(lastMessage) : undefined;
    while (more !== undefined) {
      const asked = typeof more === "string" ? { text: more } : more;
      lastMessage = "";
      const again = await turn(asked.text, asked.minutes ?? Math.min(EXTRA_TURN_MINUTES, assignment.timeoutMinutes));
      // After a question, what the agent says at the end is the summary; the question was not one.
      if (asked.replaces) summary = lastMessage || summary;
      else if (lastMessage) notes.push(lastMessage);
      more = again === "idle" || live?.open() ? await next?.(lastMessage) : undefined;
    }
    await session.disconnect().catch(() => {});
    return { summary: [summary, ...notes].filter(Boolean).join("\n\n"), timedOut: ended === "timeout" && !live, error };
  } finally {
    clearInterval(outputTimer);
    await client.stop().catch(() => {});
  }
}
