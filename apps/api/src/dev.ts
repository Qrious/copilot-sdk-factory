import { acceptanceCriteria, chatReasonLabel } from "@cf/shared";
import type { Goal, PullRequestState } from "@cf/shared";
import type { Factory, PullRequestDetails, PullRequestSeen, PullRequestWatcher } from "./factory.ts";
import type { Launcher, SessionState } from "./launcher.ts";

/**
 * Stands in for the cluster under `npm run dev:api`: no pod, no Copilot, no
 * Azure DevOps. It plays back a made-up session so the web app has something
 * to show. Nothing it reports is real.
 */
export class SimulatedLauncher implements Launcher {
  private active = new Map<string, NodeJS.Timeout[]>();
  factory?: Factory;

  /** The made-up share of the subscription's budget that is left. */
  private left = 74;

  /** A made-up review: the first round misses a test, the next one passes. */
  private review(goal: Goal, timers: NodeJS.Timeout[]): void {
    const round = (goal.review?.round ?? 0) + 1;
    const open = goal.review?.findings ?? [];
    const steps: Array<[string, string]> = [
      ["runner.clone", `Cloned ${goal.repoId} at ${goal.branch} to review it, read only (simulated)`],
      ["review.start", `Review round ${round}: 2 files, 64 lines${open.length ? `, ${open.length} finding${open.length === 1 ? "" : "s"} open from before` : ""}`],
      ["tool.execution_start", `view {"path":"/work/review/change.diff"}`],
      ["permission.deny", "write src/example.ts (a review session changes nothing; put what you found in your verdict)"],
      ["assistant.message", round === 1 ? "The export does what the task asks, but nothing tests the filtered case, and the import order in `src/example.ts` changed for no reason." : "The filtered case is tested now, and the author is right about the imports: the linter orders them."],
    ];
    steps.forEach(([type, text], i) => timers.push(setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text }]).catch(() => {}), (i + 1) * 1200)));
    const verdict = {
      verdict: round === 1 ? "changes_requested" : "approve",
      summary: round === 1 ? "Does what the task asks; one behaviour is untested." : "Does what the task asks, and the filtered export is covered.",
      hunks: [
        { file: "src/example.ts", hunk: "*", class: round === 1 ? "style_churn" : "task", evidence: round === 1 ? "the imports were reordered; the task does not need that" : "the task asks for the export", covered_by: ["tests/example.test.ts"] },
        { file: "tests/example.test.ts", hunk: "*", class: "test_added", evidence: "new tests for the export", covered_by: [] },
      ],
      functional_impact: { present: false, uncertain: false, description: "", evidence: "simulated" },
      test_gaps: round === 1 ? ["The export with a filter set is not tested"] : [], concerns: [], obsolete_tests: [],
      ...(round > 1 ? { minor_gaps: ["An export of an empty list is not tested (simulated)"] } : {}),
      criteria: acceptanceCriteria(goal).map((_, i) => i === 1
        ? { number: 2, status: round === 1 ? "not_met" : "met", evidence: round === 1 ? "With the option on, the export still holds every row (simulated)." : "tests/example.test.ts exports with the option on (simulated)." }
        : i === 2 ? { number: 3, status: "unsure", evidence: "The tests do not run here. Run them once yourself (simulated)." }
        : { number: i + 1, status: "met", evidence: "tests/example.test.ts covers it (simulated)." }),
      prior_findings: open.map((f) => ({ id: f.id, status: f.answers.at(-1)?.kind === "disagree" ? "accepted_rebuttal" : "resolved", reason: "simulated" })),
    };
    timers.push(setTimeout(() => {
      this.active.delete(goal.id);
      void this.factory?.finishReview(goal.id, {
        facts: { head: "5f3c2a9e41d07b6c8a12", files: [{ path: "src/example.ts", status: "M", test: false }, { path: "tests/example.test.ts", status: "A", test: true }], lines: 64, guards: [] },
        verdicts: goal.plan?.kind?.scope === "architecture" ? [verdict, verdict] : [verdict], checks: [],
        design: { summary: "The export moved behind a queue, and the rest of the module stayed as it was (simulated).", notes: [{ about: "existing_flow", where: "src/example.ts", text: "The import job in `src/import.ts` retries through the shared helper, and this one has a loop of its own. Using the helper would keep the two alike (simulated)." }] },
      }).catch(() => {});
    }, (steps.length + 1) * 1200));
  }

  /** A made-up readiness check: a task that calls itself vague gets a question first, anything else a plan. */
  private plan(goal: Goal, timers: NodeJS.Timeout[]): void {
    const steps: Array<[string, string]> = [
      ["runner.start", `Plan session for "${goal.title}" in ${goal.repoId} (simulated)`],
      ["runner.clone", `Cloned ${goal.repoId} to read it (simulated)`],
      ["tool.execution_start", 'grep {"pattern":"export","path":"src"}'],
    ];
    steps.forEach(([type, text], i) => timers.push(setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text }]).catch(() => {}), (i + 1) * 1000)));
    const asked = (goal.plan?.round ?? 0) > 0;
    if (goal.draft && goal.draft.state !== "created") {
      const draft = {
        title: goal.title.slice(0, 100),
        description: "Whoever sent the request wants this in the orders list, so that they no longer do it by hand (simulated draft).\n\nIt concerns the export module, src/export.ts, and the list's filters.",
        acceptanceCriteria: ["The list offers the new option to everyone who can open the list", "What comes out holds exactly the rows the filter shows", ...(asked ? ["Amounts are written with a decimal point"] : []), "Existing exports are unchanged"],
        outOfScope: ["Other lists than orders"],
        questions: asked ? [] : ["Which decimal separator should amounts have? The draft assumes a point."],
      };
      timers.push(setTimeout(() => {
        this.active.delete(goal.id);
        void this.factory?.finishPlan(goal.id, { answer: `\`\`\`json\n${JSON.stringify(draft)}\n\`\`\`` }).catch(() => {});
      }, (steps.length + 1) * 1000));
      return;
    }
    const words = `${goal.title} ${goal.description}`;
    // The made-up kind follows the task's words, so that each way a plan waits can be looked at.
    const kind = {
      scope: /architect/i.test(words) ? "architecture" : "single",
      dependency: /breaking/i.test(words) ? "breaking" : /bump|upgrade/i.test(words) ? "bump" : "none",
      contract: false, data: false, reason: "Only the export module changes (simulated).",
    };
    const answer = /vague|somehow|better/i.test(`${goal.title} ${goal.description}`) && !asked
      ? { ready: false, summary: "The task says what should improve, not what the result should be.", steps: [], files: [], questions: ["Which screen is this about, and what should a user see there afterwards?", "Is there a limit it has to stay within (response time, page size)?"], kind }
      : { ready: true, summary: "A small change in the export module and its tests (simulated plan).", criteria: ["The option is off unless it is asked for, and the export is then what it was", "With the option on, the rows it names are in the export", "Both cases are covered by a test"], steps: ["Add the option to `ExportOptions` in src/export.ts", "Use it where the rows are selected", "Cover both cases in tests/export.test.ts"], files: ["src/export.ts", "tests/export.test.ts"], questions: [], kind,
        // "untested" in a bump's words shows the choice about a large new set of tests.
        ...(kind.dependency !== "none" && /untested/i.test(words) ? { new_tests: { what: "Every call the export makes to the package, against a stand-in for its server (simulated)", size: "about 10 tests, 400 lines", without: "that the export still works with the new version; only that it builds" } } : {}),
        ...(kind.scope === "architecture" ? { diagram: {
          parts: [{ name: "Export", type: "component", change: "changed", path: "src", what: "Builds the file (simulated)" }, { name: "Queue", type: "outside", change: "new", path: "", what: "Holds the exports that wait" }, { name: "Storage", type: "outside", change: "same", path: "", what: "Keeps the files" }],
          links: [{ from: "Export", to: "Queue", what: "asks for an export", change: "new" }, { from: "Export", to: "Storage", what: "writes the file", change: "same" }],
        } } : {}) };
    timers.push(setTimeout(() => {
      this.active.delete(goal.id);
      // Harmless where no change is wanted: the factory reads the proposal only for a goal that is built from one.
      const proposal = { why: "People cannot get the list they see into a spreadsheet (simulated proposal).", changes: ["Add the option to the export", "Cover both cases in tests"], noSpecChange: false, specs: [{ capability: "order-export", requirements: [{ change: "added", name: "Export option", text: "The export SHALL honour the option the task asks for.", scenarios: [{ name: "Option on", when: "the list is exported with the option on", then: "the file reflects it" }] }] }] };
      void this.factory?.finishPlan(goal.id, { answer: `\`\`\`json\n${JSON.stringify(answer.ready ? { ...answer, proposal } : answer)}\n\`\`\`` }).catch(() => {});
    }, (steps.length + 1) * 1000));
  }

  async launch(goal: Goal): Promise<void> {
    const timers: NodeJS.Timeout[] = [];
    this.active.set(goal.id, timers);
    if (goal.plan?.state === "queued") return this.plan(goal, timers);
    if (goal.stage === "review" && goal.review?.state === "queued") return this.review(goal, timers);
    // The author answering a review: it fixes the first finding and disputes the rest.
    // Auto-fix: the runner's own rebase, with no agent in the session.
    const rebaseOnly = goal.feedback?.running === true && goal.feedback.rebase?.only === true;
    const fixing = goal.review?.state === "changes_requested" && !goal.followUp ? goal.review.findings : undefined;
    // A shell command whose output arrives while it runs, as a real session reports it.
    const call = { toolCallId: `sim-${goal.id}` };
    const steps: Array<[string, string, Record<string, unknown>?]> = fixing
      ? [
          ["runner.clone", `Cloned ${goal.repoId} and continued ${goal.branch} (simulated)`],
          ["assistant.message", `The reviewer found ${fixing.length} thing${fixing.length === 1 ? "" : "s"}. Adding the missing test first.`],
          ["tool.execution_start", `edit {"path":"tests/example.test.ts"}`],
          ["permission.allow", "write tests/example.test.ts"],
          ["assistant.message", "Added a test for the filtered export. I left the import order as it is: the linter puts it that way."],
          ["runner.push", `Pushed ${goal.branch} (simulated)`],
        ]
      : rebaseOnly
      ? [
          ["runner.clone", `Cloned ${goal.repoId} and continued ${goal.branch} (simulated)`],
          ["runner.rebase", `Rebased ${goal.branch} onto main without conflicts (1 commit); no agent was needed for it (simulated)`],
          ["runner.push", `Pushed ${goal.branch}, rebased onto main (simulated)`],
        ]
      : goal.followUp
      ? [
          ["runner.clone", `Cloned ${goal.repoId} and continued ${goal.branch} (simulated)`],
          ["assistant.message", `You asked: "${goal.followUp.slice(0, 200)}". Looking at what the last session did first.`],
          ["tool.execution_start", `view {"path":"src/example.ts"}`],
          ["permission.allow", "write src/example.ts"],
          ["tool.execution_start", `edit {"path":"src/example.ts"}`],
          ["assistant.message", "Done: I changed src/example.ts as you asked and committed it. The pull request has the new commit."],
          ["runner.push", `Pushed ${goal.branch} (simulated)`],
        ]
      : [
          ["runner.clone", `Cloned ${goal.repoId} (simulated)`],
          ["assistant.message", "I'll start by reading the code around the change before editing anything."],
          ["tool.execution_start", `view {"path":"src/"}`],
          ["permission.allow", "read src/"],
          ["tool.execution_start", `edit {"path":"src/example.ts"}`],
          ["permission.allow", "write src/example.ts"],
          ["permission.deny", "shell: az account show (cloud, cluster and remote-shell tools are never allowed in a session)"],
          ["tool.execution_start", `bash {"command":"npm test"}`, { ...call, toolName: "bash", shell: true }],
          ["tool.output", "\n> orders@1.0.0 test\n> node --test\n\n", call],
          ["tool.output", "\u001b[32m✔\u001b[0m export: the header row names every column (1.2ms)\n\u001b[32m✔\u001b[0m export: the filters on screen are applied (0.8ms)\n", call],
          ["tool.output", "\u001b[32m✔\u001b[0m export: an empty list gives only the header (0.3ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0\n", call],
          ["tool.execution_complete", "", { ...call, success: true, exitCode: 0 }],
          ["assistant.message", "I've made the change in `src/example.ts`:\n\n- a **Download CSV** button on the order list\n- the export uses the filters on screen\n\nThe tests pass. One question: should the export include *archived* orders too?"],
          ["runner.push", `Pushed ${goal.branch} (simulated)`],
        ];
    // What a real session reports about its model calls and the subscription, made up here.
    this.left = Math.max(3, this.left - (rebaseOnly ? 0 : 1.3));
    if (!rebaseOnly) steps.splice(2, 0, ["assistant.usage", "", { inputTokens: 38_000, outputTokens: 2_400, cost: 1 }], ["session.quota", "", { unit: "requests", remainingPercent: this.left, available: Math.round(this.left * 15), entitled: 1500, resetAt: Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) }]);
    if (!rebaseOnly) steps.splice(-1, 0, ["assistant.usage", "", { inputTokens: 61_000, outputTokens: 5_100, cost: 1 }]);
    // A task that says "ask" has the simulated agent park a question; with no answer in 25 seconds the session ends and the goal waits.
    if (/\bask\b/i.test(goal.title) && !goal.followUp && !fixing) {
      timers.push(setTimeout(() => void this.factory?.ask(goal.id, { text: "Should the export include cancelled orders? The list shows them greyed out and the task does not say. By default I would leave them out." }).catch(() => {}), 2500));
    }
    // An interactive task: after its first turn the simulated session stays and answers what you send.
    if (goal.interactive && !fixing && !rebaseOnly && goal.feedback?.running !== true && goal.openspec?.running !== true) {
      steps.pop();
      steps[steps.findLastIndex((step) => step[0] === "assistant.message")] = ["assistant.message", goal.followUp
        ? "I'm back on the branch with what was done before. What would you like next?"
        : "I've read the code around the change and made a first version in `src/example.ts`; the tests pass.\n\nBefore I go on: should the export include *archived* orders too?"];
      return this.talk(goal, timers, steps);
    }
    const hold = /\bask\b/i.test(goal.title) && !goal.followUp && !fixing ? 25_000 : 0;
    steps.forEach(([type, text, data], i) => {
      timers.push(setTimeout(() => void this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text, ...(data ? { data } : {}) }]).catch(() => {}), (i + 1) * 1200 + (i >= 3 ? hold : 0)));
    });
    timers.push(setTimeout(() => {
      this.active.delete(goal.id);
      void this.factory
        ?.finish(goal.id, { outcome: "pushed", summary: "Simulated session: no pull request exists.",
          // A task that says "partly" has the simulated author say that it could not fully meet the second criterion.
          ...(/\bpartly\b/i.test(goal.title) && !goal.followUp && !fixing ? { unmet: [{ criterion: 2, reason: "Rows older than a year are not in the export: they live in the archive, which this service cannot read. Meeting it takes an endpoint on the archive first. I suggest leaving them out and saying so on the screen." }] } : {}), ...(fixing ? { answers: fixing.map((f) => (f.class === "style_churn" ? { id: f.id, kind: "disagree", reason: "the linter orders the imports this way" } : { id: f.id, kind: "fixed", reason: "" })) } : {}), prUrl: goal.prUrl ?? "https://example.invalid/simulated-pr", prId: goal.prId ?? 1 })
        .catch(() => {});
    }, (steps.length + 1) * 1200 + hold));
  }

  /** A simulated interactive session: a first turn, then one short turn for each message, until the person finishes. */
  private talk(goal: Goal, timers: NodeJS.Timeout[], first: Array<[string, string, Record<string, unknown>?]>): void {
    const say = (type: string, text: string, data?: Record<string, unknown>) =>
      this.factory?.record(goal.id, [{ at: new Date().toISOString(), type, text, ...(data ? { data } : {}) }]).catch(() => {});
    const later = (ms: number, what: () => void) => { timers.push(setTimeout(what, ms)); };
    let turns = 0;
    const end = (why: string) => {
      void (async () => {
        await say("runner.chat", why);
        if (turns > 0) await say("runner.push", `Pushed ${goal.branch} (simulated)`);
        // What a real session sends when a conversation ends: what was changed in it, and what a session that only read it made of it.
        if (turns > 0) {
          const made = madeUpTakeover(turns % 2 === 0 ? "build_failed" : "wrong_approach");
          await say("runner.chat", "Reading this conversation for what the factory was missing, before the result is reported");
          await say("runner.fix", made.patch, made.fix);
          await say("runner.retro", made.answer);
        }
        this.active.delete(goal.id);
        await this.factory?.finish(goal.id, { outcome: "pushed", summary: `Simulated interactive session: ${turns} message${turns === 1 ? "" : "s"} answered, no pull request exists.`, prUrl: goal.prUrl ?? "https://dev.azure.com/example/_git/example/pullrequest/0" }).catch(() => {});
      })();
    };
    // One turn: its steps one by one, stopping when the person asks for that.
    const turn = (steps: Array<[string, string, Record<string, unknown>?]>, i = 0) => {
      void (async () => {
        const told = await this.factory?.chatTake(goal.id, undefined, false).catch(() => undefined);
        if (told?.stop) {
          await say("runner.chat", "The turn was stopped; the session waits for the next message");
          return later(300, wait);
        }
        const step = steps[i];
        if (!step) return later(300, wait);
        await say(step[0], step[1], step[2]);
        later(1200, () => turn(steps, i + 1));
      })();
    };
    const idleMs = 10 * 60_000;
    let waitingSince = 0;
    const wait = () => {
      void (async () => {
        if (!waitingSince) waitingSince = Date.now();
        const told = await this.factory?.chatTake(goal.id, undefined, true).catch(() => undefined);
        if (told?.finish) return end("You finished the chat; the session delivers what it has");
        if (told?.message) {
          waitingSince = 0;
          turns += 1;
          const asked = told.message.replace(/\s+/g, " ").slice(0, 160);
          const call = { toolCallId: `sim-${goal.id}-${turns}` };
          return turn([
            ["assistant.usage", "", { inputTokens: 12_000, outputTokens: 900, cost: 1 }],
            ["assistant.message", `Looking at that now: "${asked}"`],
            ["tool.execution_start", `view {"path":"src/example.ts"}`],
            ["tool.execution_start", `edit {"path":"src/example.ts"}`],
            ["permission.allow", "write src/example.ts"],
            ["tool.execution_start", `bash {"command":"npm test"}`, { ...call, toolName: "bash", shell: true }],
            ["tool.output", "ℹ tests 4\nℹ pass 4\nℹ fail 0\n", call],
            ["tool.execution_complete", "", { ...call, success: true, exitCode: 0 }],
            ["assistant.message", `Done, and committed. I changed \`src/example.ts\` for it and added a test; all ${3 + turns} tests pass (simulated):\n\n\`\`\`ts\nexport function toCsv(rows: Order[], options: ExportOptions = {}): string {\n  const shown = options.archived ? rows : rows.filter((row) => !row.archived);\n  return [HEADER, ...shown.map(line)].join("\\n");\n}\n\`\`\`\n\nAnything else?`],
          ]);
        }
        if (Date.now() - waitingSince > idleMs) return end("No message for 10 minutes; the session delivers what it has and ends. Reply to go on in a new session");
        later(700, wait);
      })();
    };
    turn(first);
  }

  async stop(goal: Goal): Promise<void> {
    for (const timer of this.active.get(goal.id) ?? []) clearTimeout(timer);
    this.active.delete(goal.id);
  }

  async state(goal: Goal): Promise<SessionState> {
    return this.active.has(goal.id) ? "active" : "succeeded";
  }
}

/** Calls a simulated pull request merged two minutes after it was opened, so the review queue drains. */
export class SimulatedPullRequests implements PullRequestWatcher {
  /** There is no pull request to comment on: publishing is accepted and goes nowhere. */
  async comment(): Promise<void> {}

  /** A made-up pull request for any number, so that a review of an existing one can be tried without Azure DevOps. */
  async details(repoId: string, id: number): Promise<PullRequestDetails> {
    return {
      id, state: "active", title: `Show the order's delivery date (simulated pull request ${id})`,
      description: "Adds the delivery date to the order page. Made up by the dev board; no Azure DevOps was asked.",
      source: `feature/delivery-date-${id}`, target: "main", url: `https://dev.azure.com/your-org/Source/_git/${repoId}/pullrequest/${id}`, fork: false, draft: false,
    };
  }

  async state(goal: Goal): Promise<PullRequestSeen> {
    const quiet = Date.now() - Date.parse(goal.updatedAt);
    const state: PullRequestState = quiet > 120_000 ? "completed" : "active";
    // Made up, a step at a time: a draft, then published with two reviewers, then one of them approves. Each step is a change to the goal, so the clock starts again.
    const before = goal.pullRequest ?? { draft: true, reviewers: 0, approved: 0, changesAsked: 0, requiredOpen: 0 };
    const standing = quiet < 25_000 ? before : before.draft ? { ...before, draft: false, reviewers: 2, requiredOpen: 1 } : before.approved === 0 ? { ...before, approved: 1 } : before;
    // A made-up colleague's comment on every pull request, and a failed build on one whose title asks for it.
    return {
      state, ...(state === "active" ? { standing } : {}),
      // A task with auto-fix meets one conflict with main, a little after its pull request opened.
      ...(goal.autoFix && !goal.feedback?.handledConflicts?.length && Date.now() - Date.parse(goal.updatedAt) > 8_000 ? { head: "5e1f0a2b9c", conflicts: true } : {}),
      feedback: {
        comments: [{ id: "1:1", author: "A colleague (simulated)", text: "Can the export take a date range as well? Right now it always returns everything.", file: "src/export.ts", line: 12 }],
        builds: /build/i.test(goal.title) ? [{ id: 1, name: "pr-validation (simulated)", result: "failed", failures: [{ task: "Run tests", messages: ["ExportTests.Returns_rows_in_order failed: expected 3 rows, got 2"], log: "Failed ExportTests.Returns_rows_in_order\n  expected 3 rows, got 2" }] }] : [],
      },
    };
  }
}

/**
 * Made-up history for `npm run dev:api`, so the Metrics view has something to
 * show: eight weeks of goals in two repositories, with follow-ups falling
 * over time the way a factory that is getting darker would. Never used
 * outside dev mode.
 */
export async function seedHistory(store: import("./store.ts").Store, now = Date.now()): Promise<void> {
  const hour = 3_600_000;
  let n = 0;
  let inReview = 0;
  // A small deterministic generator, so the picture is the same on every start.
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let week = 7; week >= 0; week--) {
    const perWeek = 3 + Math.round(rand() * 3) + (7 - week) / 2;
    for (let i = 0; i < perWeek; i++) {
      n += 1;
      const created = now - week * 7 * 24 * hour - rand() * 5 * 24 * hour - 2 * hour;
      const repoId = rand() < 0.6 ? "orders-api" : "portal-web";
      const id = `seed${n.toString().padStart(3, "0")}`;
      const roll = rand();
      const followUps = rand() < 0.6 - (7 - week) * 0.07 ? 1 + Math.round(rand()) : 0;
      const events: Array<[number, string, string, Record<string, unknown>?]> = [];
      let t = created;
      events.push([t, "factory.queued", "Task queued"]);
      let status: Goal["status"] = "merged";
      for (let s = 0; s <= followUps; s++) {
        t += (0.1 + rand() * 1.5) * hour;
        events.push([t, "factory.started", "Session pod started"]);
        events.push([t + 0.2 * hour, "assistant.usage", "", { inputTokens: 40_000 + Math.round(rand() * 60_000), outputTokens: 3_000 + Math.round(rand() * 6_000) }]);
        if (rand() < 0.15) events.push([t + 0.3 * hour, "permission.deny", "shell: curl https://example.invalid (not covered by a rule)"]);
        t += (0.3 + rand() * 1.2) * hour;
        if (s === 0 && roll < 0.1) {
          events.push([t, "factory.failed", rand() < 0.5 ? "The changes conflict with main once linux's own commits are left out" : "The session pod disappeared without reporting a result"]);
          status = "failed";
          break;
        }
        events.push([t, "factory.pr_open", "Done"]);
        if (s < followUps) {
          t += (2 + rand() * 20) * hour;
          // A few corrections that keep coming back, so that the Learning view has something to suggest.
          // Now and then the person opened a conversation instead of writing a reply, so that the Learning view has reasons to show.
          const why = n % 3 === 0 ? (["build_failed", "wrong_approach", "build_failed", "quicker_together", "review_wrong"] as const)[(n / 3) % 5]! : undefined;
          const opening = { build_failed: "The pipeline fails on the lint step; look at that before anything else.", wrong_approach: "Not a new service for this: extend the one the order list already uses.", quicker_together: "Let us go through the columns one by one.", review_wrong: "The reviewer asks for a test that is already there; leave that and look at the naming." };
          if (why) {
            const made = madeUpTakeover(why);
            events.push([t, "chat.opened", `Why: ${chatReasonLabel(why)}`, { reason: why }], [t, "person.message", opening[why], { chat: true }], [t + hour / 2, "runner.fix", made.patch, made.fix], [t + hour / 2, "runner.retro", made.answer]);
          }
          else events.push([t, "person.message", ["Please also cover the edge case of an empty list in the tests.", "Use the existing DateFormatter instead of formatting dates by hand.", "The tests miss the empty list again: cover that edge case too.", "Again: use the existing DateFormatter, do not format dates by hand."][n % 4]!]);
        }
      }
      if (status !== "failed") {
        t += (3 + rand() * 40) * hour;
        if (t > now && inReview < 2) {
          // Still waiting on review; at most two, so the dev board's review queue is not full.
          status = "pr_open";
          inReview += 1;
        } else {
          t = Math.min(t, now - hour);
          if (roll > 0.92) {
            events.push([t, "factory.abandoned", "The pull request was abandoned"]);
            status = "abandoned";
          } else {
            events.push([t, "factory.merged", "The pull request was merged"]);
          }
        }
      }
      const iso = (ms: number) => new Date(Math.min(ms, now)).toISOString();
      await store.createGoal({
        id, title: `Example goal ${n}`, description: "Made-up history for the dev board.", source: "adhoc", repoId,
        stage: status === "failed" ? "build" : "review", status, branch: `factory/${id}`, sessions: followUps + 1,
        ...(status === "failed" ? {} : { prUrl: `https://example.invalid/pr/${n}`, prId: 1000 + n }),
        createdAt: iso(created), updatedAt: iso(t),
      });
      await store.addEvents(id, events.filter(([at]) => at <= now).map(([at, type, text, data]) => ({ at: iso(at), type, text, ...(data ? { data } : {}) })));
    }
  }
}

/** A conversation as a real session leaves it for the Learning view: a made-up fix, and a made-up answer in the shape a classifier gives. */
function madeUpTakeover(why: "build_failed" | "wrong_approach" | "quicker_together" | "review_wrong"): { patch: string; fix: Record<string, unknown>; answer: string } {
  const made = {
    build_failed: {
      files: [{ path: "src/export/toCsv.ts", added: 6, removed: 9 }, { path: "eslint.config.js", added: 0, removed: 0 }],
      patch: "diff --git a/src/export/toCsv.ts b/src/export/toCsv.ts\n--- a/src/export/toCsv.ts\n+++ b/src/export/toCsv.ts\n@@ -1,6 +1,5 @@\n-import { format } from \"date-fns\";\n import type { Order } from \"../orders.ts\";\n+import { DateFormatter } from \"../format/DateFormatter.ts\";\n \n-const stamp = (d: Date) => format(d, \"yyyy-MM-dd\");\n+const stamp = (d: Date) => DateFormatter.iso(d);\n",
      retro: { category: "checks", wentWrong: "The session ran the unit tests but not the lint step, and the pipeline's lint refused an unused import and a date formatted by hand.", fix: "Removed the unused import and used the existing DateFormatter.", improve: { kind: "check", text: "Add the lint command to this repository's commands in factory.yaml (commands.lint: npm run lint), so that a session runs it before it delivers." } },
    },
    wrong_approach: {
      files: [{ path: "src/orders/OrderService.ts", added: 31, removed: 4 }, { path: "src/export/ExportService.ts", added: 0, removed: 58 }, { path: "tests/orders/OrderService.test.ts", added: 22, removed: 0 }],
      patch: "diff --git a/src/orders/OrderService.ts b/src/orders/OrderService.ts\n--- a/src/orders/OrderService.ts\n+++ b/src/orders/OrderService.ts\n@@ -40,6 +40,14 @@ export class OrderService {\n+  /** The orders of a list as CSV, in the list's own order and with its filters. */\n+  toCsv(filter: OrderFilter): string {\n+    return toCsv(this.list(filter));\n+  }\ndiff --git a/src/export/ExportService.ts b/src/export/ExportService.ts\ndeleted file mode 100644\n",
      retro: { category: "missing_context", wentWrong: "The session added a new ExportService. This code keeps everything about orders in OrderService, and nothing the session was given says so.", fix: "Moved the export into OrderService and deleted the new service.", improve: { kind: "instruction", text: "Do not add a new service class for something that reads or shows orders: extend OrderService, which the order list already uses." } },
    },
    review_wrong: {
      files: [{ path: "src/export/columns.ts", added: 4, removed: 4 }],
      patch: "diff --git a/src/export/columns.ts b/src/export/columns.ts\n--- a/src/export/columns.ts\n+++ b/src/export/columns.ts\n@@ -3,4 +3,4 @@\n-export const cols = [\"id\", \"cust\", \"total\"];\n+export const columns = [\"id\", \"customer\", \"total\"];\n",
      retro: { category: "review", wentWrong: "The reviewer asked for a test that was already there, and two sessions went back and forth on it while the naming the person cared about was left alone.", fix: "Renamed the columns; no test was added.", improve: { kind: "settings", text: "Fewer review rounds for this repository (review.maxRounds), so that a finding the author disputes comes to you sooner." } },
    },
    quicker_together: {
      files: [{ path: "src/export/columns.ts", added: 12, removed: 3 }],
      patch: "diff --git a/src/export/columns.ts b/src/export/columns.ts\n--- a/src/export/columns.ts\n+++ b/src/export/columns.ts\n@@ -1,3 +1,12 @@\n+// The columns of the export, in the order the customer asked for.\n",
      retro: { category: "choice", wentWrong: "Nothing went wrong: the person chose the columns one by one, which the work item left to them.", fix: "Set the columns and their order.", improve: { kind: "none", text: "" } },
    },
  }[why];
  const added = made.files.reduce((n, f) => n + f.added, 0);
  const removed = made.files.reduce((n, f) => n + f.removed, 0);
  return { patch: made.patch, fix: { files: made.files, fileCount: made.files.length, added, removed, cut: false }, answer: `(Simulated.)\n\n\`\`\`json\n${JSON.stringify(made.retro)}\n\`\`\`` };
}
