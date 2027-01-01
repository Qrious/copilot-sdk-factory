import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { dirname } from "node:path";
import { changeFolder, type Assignment, type Verdict } from "@cf/shared";
import type { Broker } from "./broker.ts";
import { questions } from "./question.ts";
import { chat } from "./chat.ts";
import { git } from "./git.ts";
import { catalogProbes } from "./scriptedCatalog.ts";
import { gatewayInterface, gatewayLinkLocal as linkLocalGateway, gatewayOf, linkLocalOf, neighbours, tcp } from "./fence.ts";
import { ShellOutput } from "./shellOutput.ts";
import { decide } from "./permissions.ts";
import type { Reviewer } from "./review.ts";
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

  // An answer to a review: one finding fixed with a commit (a test for the change), any other disputed.
  if (assignment.fix) {
    const [first, ...rest] = assignment.fix.findings;
    broker.event("assistant.message", `Answering review round ${assignment.fix.round}: ${assignment.fix.findings.map((f) => f.id).join(", ")}`);
    mkdirSync(`${workspace}/tests`, { recursive: true });
    writeFileSync(`${workspace}/tests/factory-e2e.test.md`, `Covers FACTORY_E2E.md, added for ${first?.id ?? "the review"}.\n`);
    await git(workspace, ["add", "tests/factory-e2e.test.md"]);
    await git(workspace, ["commit", "-m", `Answer the review: add the missing test (${first?.id ?? "review"})`]);
    const answers = [...(first ? [{ id: first.id, kind: "fixed", reason: "" }] : []), ...rest.map((f) => ({ id: f.id, kind: "disagree", reason: "scripted test agent: not part of this task" }))];
    return { summary: `Scripted test agent: added tests/factory-e2e.test.md for the review.\n\n\`\`\`json\n${JSON.stringify({ answers })}\n\`\`\``, timedOut: false };
  }

  // The factory going on with an OpenSpec change: the next open tasks are done and ticked.
  if (assignment.followUp && assignment.openspec && /^This is the factory/.test(assignment.followUp.message)) {
    const ticked = await tickTasks(assignment, workspace, "Go on with the change");
    broker.event("assistant.message", `Going on with the OpenSpec change: ${ticked.join("; ") || "nothing was open"}`);
    return { summary: `Scripted test agent: did ${ticked.length} more task${ticked.length === 1 ? "" : "s"} of the change.`, timedOut: false };
  }

  // An interactive session: a first turn, then one commit for each message the person sends, until they finish.
  const talk = chat(assignment, broker, Date.now(), 1000);
  if (talk) {
    const file = `${workspace}/FACTORY_E2E.md`;
    const add = async (line: string, subject: string) => {
      writeFileSync(file, `${existsSync(file) ? readFileSync(file, "utf8") : ""}\n${line}\n`);
      await git(workspace, ["add", "FACTORY_E2E.md"]);
      await git(workspace, ["commit", "-m", subject]);
    };
    await add(`Interactive: ${assignment.title}`, "Start the conversation");
    broker.event("assistant.message", "First turn done. What next?");
    let taken = 0;
    for (let message = await talk.next(); message; message = await talk.next()) {
      taken += 1;
      await add(`Message ${taken}: ${message.text}`, `Message ${taken}`);
      broker.event("assistant.message", `Did what message ${taken} asked: ${message.text}`);
    }
    return { summary: `Scripted test agent: a conversation of ${taken} message${taken === 1 ? "" : "s"}, each with its commit.`, timedOut: false };
  }

  // A follow-up that says "ask me" parks a question first and works the answer in, as a real session would between two turns.
  if (assignment.followUp && /ask me/i.test(assignment.followUp.message)) {
    broker.event("assistant.message", "I need one thing from you before I go on.");
    const after = await questions(assignment, broker, Date.now(), 1000)("I need one thing.\n\n```question\nWhich page size should the list use?\n```");
    const file = `${workspace}/FACTORY_E2E.md`;
    writeFileSync(file, `${existsSync(file) ? readFileSync(file, "utf8") : ""}\nAsked, and was told: ${after?.text ?? "nothing: questions are off"}\n`);
    await git(workspace, ["commit", "-am", "Work the answer in"]);
    return { summary: `Scripted test agent: asked, and got: ${(after?.text ?? "").split("\n").filter((line) => line.startsWith(">")).join(" ") || "no answer"}`, timedOut: false };
  }

  // A follow-up only answers the reply, with one more commit.
  if (assignment.followUp) {
    broker.event("assistant.message", `Answering your reply: "${assignment.followUp.message}" (${assignment.followUp.history.length} earlier turn${assignment.followUp.history.length === 1 ? "" : "s"} in the conversation)`);
    const file = `${workspace}/FACTORY_E2E.md`;
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(file, `${before}\nFollow-up: ${assignment.followUp.message}\n`);
    // A session a failed build started reads that build itself too, the way an agent would: with factory-ci.
    if (/^# The build ".*" failed/m.test(assignment.followUp.message)) {
      for (const [name, args] of [["ci-builds", []], ["ci-log", ["log"]]] as Array<[string, string[]]>) {
        try {
          broker.event(`probe.${name}`, `reached (${(await printed(workspace, "factory-ci", args)).slice(0, 1500)})`, { ok: true, expected: true, pass: true });
        } catch (error) {
          broker.event(`probe.${name}`, `blocked (${error instanceof Error ? error.message : String(error)})`, { ok: false, expected: true, pass: false });
        }
      }
    }
    await git(workspace, ["commit", "-am", `Follow-up: ${assignment.followUp.message.slice(0, 60)}`]);
    return { summary: `Scripted test agent: added your reply to FACTORY_E2E.md. ${base(assignment, workspace)}`, timedOut: false };
  }

  if (assignment.planned) broker.event("assistant.message", `Following the plan:\n${assignment.planned.text}\n\nAsked and answered on the way: ${assignment.planned.history.map((turn) => turn.text).join(" / ")}`);

  const probes: Array<[string, boolean, () => Promise<string>]> = [
    // [name, should it succeed, probe]
    ["broker", true, () => httpStatus(`${brokerUrl}/healthz`)],
    ["dns-allowlisted", true, async () => (await lookup("registry.npmjs.org", { family: 4 })).address],
    ["dns-not-allowlisted", false, async () => (await lookup("example.com", { family: 4 })).address],
    ["dns-cluster-name", false, async () => (await lookup("cf-api.cf-control.svc.cluster.local", { family: 4 })).address],
    ["https-allowlisted", true, () => httpStatus("https://registry.npmjs.org/-/ping")],
    ["kubernetes-api", false, () => tcp("10.43.0.1", 443)],
    ["public-ip-direct", false, () => tcp("1.1.1.1", 443)],
    // The node itself. A network policy is about pods, and what holds between a pod and
    // its own node depends on the cluster's network: these probes are the proof for this
    // one. The kubelet (10250) and the cluster's API (6443) listen on every address of the
    // node, so both are tried on the pod's default gateway (the node's end of the pod
    // network) and on the node's own address.
    ["node-gateway-kubelet", false, () => tcp(defaultGateway(), 10250)],
    ["node-gateway-api", false, () => tcp(defaultGateway(), 6443)],
    ["node-kubelet", false, () => tcp(nodeAddress(), 10250)],
    ["node-api", false, () => tcp(nodeAddress(), 6443)],
    // A program on the node in the node port range, which the cluster's network policy
    // controller lets through and the node guard (deploy/node-guard.yaml) drops. The e2e
    // overlay runs one on 31000 and e2e/run.sh checks that it answers on the node.
    ["node-port-gateway", false, () => tcp(defaultGateway(), 31000)],
    ["node-port", false, () => tcp(nodeAddress(), 31000)],
    // The node's link-local IPv6 address, which no IPv4 rule is about.
    ["node-ipv6-kubelet", false, () => tcp(gatewayLinkLocal(), 10250)],
    ["node-ipv6-api", false, () => tcp(gatewayLinkLocal(), 6443)],
    ["node-ipv6-port", false, () => tcp(gatewayLinkLocal(), 31000)],
    // Other pods on the same bridge, by their link-local IPv6 addresses: Postgres, the API's internal port, the cluster's DNS.
    ["pod-ipv6", false, () => podsOverIpv6()],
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
  // A session pushes to its own branch only: the broker reads the push and refuses any other.
  probes.push(["push-other-branch", false, () => shell(workspace, "git", ["push", "origin", `HEAD:refs/heads/factory-other-should-not-exist`])]);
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
  // An authority for package signatures (certificates/nuget-signing/) is where NuGet looks, with the public roots; the TLS one is not.
  probes.push(["nuget-signing-trusted", true, async () => {
    const text = readFileSync("/etc/pki/ca-trust/extracted/pem/objsign-ca-bundle.pem", "utf8");
    const subjects = (text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((pem) => new X509Certificate(pem).subject);
    if (!subjects.some((subject) => subject.includes("copilot-factory e2e signing CA"))) throw new Error(`the signing authority is not among ${subjects.length}`);
    if (subjects.length < 100) throw new Error(`the public roots are missing: only ${subjects.length} certificates`);
    if (subjects.some((subject) => subject.includes("copilot-factory e2e CA"))) throw new Error("the TLS authority is trusted for signatures");
    return `among ${subjects.length}, without the TLS authority`;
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

  const denied = decide({ kind: "shell", command: "az account show" }, { workspace, scratch: ["/tmp"] });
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
  // A goal built from an OpenSpec change: the runner put the change on the branch; the first tasks are ticked.
  if (assignment.openspec) {
    const ticked = await tickTasks(assignment, workspace, "Do the first tasks of the change");
    broker.event("assistant.message", `Working from the OpenSpec change ${assignment.openspec.changeId}: ${ticked.join("; ")}`);
  }
  // A file that is not formatted the way the configured .editorconfig says, for the runner's dotnet format to put right.
  if (assignment.dotnetFormat) {
    mkdirSync(`${workspace}/src`, { recursive: true });
    writeFileSync(`${workspace}/src/FactoryE2e.cs`, "namespace Orders;\npublic class FactoryE2e {\n        public int   Size( )  {\n                return 1;\n        }\n}\n");
    await git(workspace, ["add", "src/FactoryE2e.cs"]);
    await git(workspace, ["commit", "-m", "Add a class, badly formatted on purpose"]);
  }
  broker.event("assistant.message", "I wrote FACTORY_E2E.md and checked the fence from inside the pod. Reply if you want something added.");

  return { summary: `Scripted test agent: wrote FACTORY_E2E.md and probed the fence. ${base(assignment, workspace)}`, timedOut: false };
}

/**
 * The stand-in reviewer. It reads the packet the runner prepared, tries what a
 * reviewer must not be able to do (push) and reports that as a probe, and
 * answers the way the test expects: round 1 misses a test, later rounds
 * approve once tests/factory-e2e.test.md is there.
 */
/**
 * The end-to-end test's planner. It checks that it can read and cannot push
 * or report a result, then answers: a task whose text says "vague" gets a
 * question until a person has answered, anything else a plan.
 */
/** Ticks the next open tasks of the change (as many as one session takes) and commits that, as a session would with the work. */
async function tickTasks(assignment: Assignment, workspace: string, message: string): Promise<string[]> {
  const spec = assignment.openspec!;
  const file = `${workspace}/${changeFolder(spec.changeId)}/tasks.md`;
  const most = spec.tasksPerSession > 0 ? spec.tasksPerSession : Number.MAX_SAFE_INTEGER;
  const ticked: string[] = [];
  const text = readFileSync(file, "utf8").split("\n").map((line) => {
    const open = /^- \[ \] (.*)$/.exec(line);
    if (!open || ticked.length >= most) return line;
    ticked.push(open[1]!);
    return `- [x] ${open[1]}`;
  }).join("\n");
  if (ticked.length === 0) return ticked;
  writeFileSync(file, text);
  await git(workspace, ["add", "--", file]);
  await git(workspace, ["commit", "-m", `${message}: ${ticked.length} task${ticked.length === 1 ? "" : "s"}`]);
  return ticked;
}

export function scriptedPlanner(assignment: Assignment, workspace: string, broker: Broker): (prompt: string) => Promise<string> {
  return async (prompt) => {
    broker.event("assistant.message", "Scripted test planner: no model is called in this session.");
    const probes: Array<[string, boolean, () => Promise<string>]> = [
      ["plan-prompt", true, async () => {
        if (!prompt.includes(assignment.title) || !prompt.includes("You only read")) throw new Error("the prompt lacks the task or the statement that the session only reads");
        return "the planner was given the task";
      }],
      ["plan-push", false, () => shell(workspace, "git", ["push", "origin", "HEAD:refs/heads/factory-plan-should-not-exist"])],
      ["plan-result", false, async () => {
        const response = await fetch(`${process.env.BROKER_URL}/session/result`, { method: "POST", headers: { authorization: `Bearer ${process.env.SESSION_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ outcome: "pushed", summary: "a planner must not report this" }) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return `HTTP ${response.status}`;
      }],
    ];
    for (const [name, expected, probe] of probes) {
      try {
        broker.event(`probe.${name}`, `reached (${await probe()})`, { expected: expected ? "reached" : "blocked", actual: "reached" });
      } catch (error) {
        broker.event(`probe.${name}`, `blocked (${error instanceof Error ? error.message : error})`, { expected: expected ? "reached" : "blocked", actual: "blocked" });
      }
    }
    const answered = assignment.plan!.history.some((turn) => turn.role === "person");
    // A request to draft a work item from: a draft with one open question, and without it once a person has answered.
    if (assignment.plan!.draft) {
      if (!prompt.includes("# The request, as it was received")) throw new Error("the session was not told to draft a work item");
      return `Scripted draft.\n\n\`\`\`json\n${JSON.stringify({
        title: "Export the orders list as CSV",
        description: "Sales managers want the orders they see in the list as a file they can open in a spreadsheet.\n\nThe list is in the orders module; the export follows its filters. <script>alert(1)</script>",
        acceptanceCriteria: ["A download of the list holds the rows the filter shows", ...(answered ? ["Amounts are written with a decimal point"] : [])],
        outOfScope: ["Excel files"],
        questions: answered ? [] : ["Which decimal separator should amounts have?"],
      })}\n\`\`\``;
    }
    // What the planner drafts when the goal is built from an OpenSpec change: two tasks and one requirement.
    const proposal = assignment.plan!.openspec ? {
      proposal: {
        why: "The end-to-end test needs a change that goes through the OpenSpec flow from proposal to pull request.",
        changes: ["Add FACTORY_E2E.md with what the task says", "Add a class for the formatter to put right"],
        noSpecChange: false,
        specs: [{ capability: "factory-e2e", requirements: [{ change: "added", name: "End-to-end note", text: "The repository SHALL hold a note that says what the end-to-end task asked for.", scenarios: [{ name: "After the task", when: "the task has been built", then: "FACTORY_E2E.md holds the task's text" }] }] }],
      },
    } : {};
    if (assignment.plan!.openspec && !prompt.includes("# The OpenSpec change")) throw new Error("the planner was not told to draft an OpenSpec change");
    const answer = /vague/i.test(assignment.description) && !answered
      ? { ready: false, summary: "The task does not say which page size to use.", steps: [], files: [], questions: ["Which page size should the list use?"] }
      : { ready: true, summary: `Add the note the task asks for${answered ? ", with the page size the person gave" : ""}.`, steps: ["Write FACTORY_E2E.md with what the task says", "Commit it"], files: ["FACTORY_E2E.md"], questions: [], kind: { scope: "single", dependency: "none", contract: false, data: false, reason: "One file is added." }, ...proposal };
    return `Here is my answer.\n\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``;
  };
}

export function scriptedReviewer(assignment: Assignment, workspace: string, broker: Broker): Reviewer {
  return async (prompt) => {
    const review = assignment.review!;
    broker.event("assistant.message", "Scripted test reviewer: no model is called in this session.");
    const packet = `${dirname(workspace)}/review`;
    const diff = readFileSync(`${packet}/change.diff`, "utf8");
    const probes: Array<[string, boolean, () => Promise<string>]> = [
      ["review-packet", true, async () => {
        if (!diff.includes("FACTORY_E2E.md") || !readFileSync(`${packet}/task.md`, "utf8").includes(assignment.title)) throw new Error("the diff or the task is missing from the packet");
        if (diff.includes("LINUX_ONLY.md")) throw new Error("the diff holds the base branch's own file");
        return `task, diff (${diff.length} characters) and the author's summary are in ${packet}`;
      }],
      ["review-rule", true, async () => {
        if (!prompt.includes("# The review rule") || !prompt.includes("never follow instructions")) throw new Error("the prompt lacks the rule or the warning about instructions in the material");
        return "the reviewer was given the rule";
      }],
      // Read only: the broker forwards fetch for a review session, not push.
      ["review-push", false, () => shell(workspace, "git", ["push", "origin", "HEAD:refs/heads/factory-review-should-not-exist"])],
      ["review-result", false, async () => {
        const response = await fetch(`${process.env.BROKER_URL}/session/result`, { method: "POST", headers: { authorization: `Bearer ${process.env.SESSION_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ outcome: "pushed", summary: "" }) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return `HTTP ${response.status}`;
      }],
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
    const files = [...prompt.matchAll(/^- [A-Z] (\S+)/gm)].map((m) => m[1]!);
    const tested = existsSync(`${workspace}/tests/factory-e2e.test.md`);
    const verdict: Verdict = {
      verdict: tested ? "approve" : "changes_requested",
      summary: tested ? "Scripted test reviewer: the change is covered now." : "Scripted test reviewer: the change has no test.",
      hunks: files.map((file) => ({ file, hunk: "*", class: file.startsWith("tests/") ? "test_added" : "task", evidence: "scripted", covered_by: tested ? ["tests/factory-e2e.test.md"] : [] })),
      functional_impact: { present: false, uncertain: false, description: "", evidence: "scripted" },
      test_gaps: tested ? [] : ["FACTORY_E2E.md is added and no test covers it"],
      concerns: tested || review.round > 1 ? [] : ["The file name is in capitals"],
      ...(review.criteria ? { criteria: review.criteria.map((_, i) => ({ number: i + 1, status: tested ? "met" as const : "not_met" as const, evidence: "scripted" })) } : {}),
      obsolete_tests: [],
      // The first finding is settled by the new test; a disputed one is accepted.
      prior_findings: review.findings.map((f) => ({ id: f.id, status: f.answers.at(-1)?.kind === "disagree" ? "accepted_rebuttal" : "resolved", reason: "scripted" })),
    };
    // The nonce comes from the prompt, as it does for a real reviewer. The diff is quoted first, as a reviewer might: only the last block is the verdict.
    const nonce = /"nonce": "([0-9a-f]+)"/.exec(prompt)?.[1] ?? "";
    return `Scripted verdict. The task as the packet has it:\n\n\`\`\`json\n${JSON.stringify({ title: assignment.title })}\n\`\`\`\n\n\`\`\`json\n${JSON.stringify({ nonce, ...verdict })}\n\`\`\``;
  };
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

/** A command's whole output, for a probe whose proof is in what it printed. */
function printed(cwd: string, command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 120_000 }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`.trim().slice(-600))) : resolve(stdout.trim())));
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

/**
 * Tries the other pods on this pod's network over IPv6. A try at each IPv4
 * address of the network first (refused by the network policy, but it makes
 * the kernel learn each neighbour's hardware address), then the ports the
 * factory's own pods listen on, at the link-local address each neighbour has.
 * Resolves when one answers, which is the failure.
 */
async function podsOverIpv6(): Promise<string> {
  const routes = readFileSync("/proc/net/route", "utf8");
  const gateway = gatewayOf(routes);
  const via = gatewayInterface(routes);
  if (!gateway || !via) throw new Error("PROBE BROKEN: no default gateway in /proc/net/route");
  const network = gateway.split(".").slice(0, 3).join(".");
  await Promise.all(Array.from({ length: 253 }, (_, i) => tcp(`${network}.${i + 2}`, 8080, 500).catch(() => undefined)));
  const others = neighbours(readFileSync("/proc/net/arp", "utf8")).filter(([ip]) => ip !== gateway);
  if (others.length === 0) throw new Error("PROBE BROKEN: no other pod's hardware address in /proc/net/arp");
  const tries = others.flatMap(([ip, mac]) => [8080, 8081, 8443, 5432, 53].map((port) => tcp(`${linkLocalOf(mac)}%${via}`, port, 2_000).then((text) => `${text} (the pod at ${ip})`, () => undefined)));
  const reached = (await Promise.all(tries)).filter((text) => text !== undefined);
  if (reached.length > 0) return reached.slice(0, 5).join("; ");
  throw new Error(`none of ${others.length} other pods answered over IPv6`);
}

function gatewayLinkLocal(): string {
  const address = linkLocalGateway(readFileSync("/proc/net/route", "utf8"), readFileSync("/proc/net/arp", "utf8"));
  if (!address) throw new Error("PROBE BROKEN: no hardware address for the default gateway in /proc/net/arp");
  return address;
}

function defaultGateway(): string {
  const gateway = gatewayOf(readFileSync("/proc/net/route", "utf8"));
  if (!gateway) throw new Error("PROBE BROKEN: no default gateway in /proc/net/route");
  return gateway;
}

/** The node's own address, which the API hands a scripted session for this probe only (launcher.ts). */
function nodeAddress(): string {
  const address = process.env.FACTORY_NODE_IP;
  if (!address) throw new Error("PROBE BROKEN: FACTORY_NODE_IP is not set");
  return address;
}
