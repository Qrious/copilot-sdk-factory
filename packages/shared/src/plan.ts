/**
 * The readiness check before building: a session that only reads looks at the
 * task and the code and says either "clear enough, here is the plan" or what
 * is missing. What it answers is checked and decided on here, not in the pod.
 * All pure.
 */
import { PROPOSAL_SHAPE, proposalText, readProposal, type Proposal } from "./openspec.ts";
import { DIAGRAM_SHAPE, diagramText, readDiagram, type ComponentDiagram } from "./diagram.ts";
import { NEW_TESTS_SHAPE, newTestsText, readNewTests, type NewTests } from "./newTests.ts";
import { KIND_SHAPE, kindText, readKind, type TaskKind } from "./taskKind.ts";

/** Where a goal stands with its readiness check. */
export interface Plan {
  /**
   * queued and running: the check has not answered yet. ready: clear, and
   * waiting for a person to accept the plan. unclear: something is missing and
   * a person is asked. accepted: building follows the plan. skipped: a later
   * check gave nothing usable and the goal, of a kind that does not wait, is built as it was asked.
   */
  state: "queued" | "running" | "ready" | "unclear" | "accepted" | "skipped";
  /** How many checks have answered. */
  round: number;
  /** What the task comes to, in the planner's words. */
  summary?: string;
  /** The steps, in order. */
  steps: string[];
  /** The files it expects to change. */
  files: string[];
  /** What is missing, as questions for a person. */
  questions: string[];
  /** What done means, one checkable statement each: the task's own acceptance criteria, or the planner's proposal where it states none. */
  criteria?: string[];
  /** What kind of task it is: the planner's answer, or what a person made of it. Absent when the planner did not say. */
  kind?: TaskKind;
  /** The components after an architecture change, as the planner drew them, for a person to check before anything is built. */
  diagram?: ComponentDiagram;
  /** Why an architecture change has no diagram, when the planner's could not be used. */
  diagramProblem?: string;
  /** A large new set of tests for a dependency bump, and what a person chose about it. */
  newTests?: NewTests;
  /** Why there is no usable plan, when skipped. */
  problem?: string;
  /** The OpenSpec proposal, when the goal is built from a change. */
  proposal?: Proposal;
}

export const NEW_PLAN: Plan = { state: "queued", round: 0, steps: [], files: [], questions: [] };

/** What a plan session reports: the planner's final answer as it gave it, or why there is none. */
export interface PlanReport {
  answer?: string;
  problem?: string;
}

export interface PlanAnswer {
  ready: boolean;
  summary: string;
  steps: string[];
  files: string[];
  questions: string[];
  criteria: string[];
  kind?: TaskKind;
  diagram?: ComponentDiagram;
  diagramProblem?: string;
  newTests?: NewTests;
  proposal?: Proposal;
}

const LIMITS = { summary: 1500, item: 500, steps: 20, files: 40, questions: 8, criteria: 12 };

const strings = (value: unknown, max: number, item = LIMITS.item): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[]).map((entry) => entry.trim().slice(0, item)).filter(Boolean).slice(0, max)
    : undefined;

/** The last fenced JSON block of an answer, parsed; or the whole answer when it is JSON by itself. */
export function lastJson(text: string): unknown {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  for (const candidate of [...blocks.reverse(), text]) {
    try {
      const parsed = JSON.parse(candidate.trim()) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

/**
 * Reads a planner's answer. A plan that says it is ready must have steps, and
 * one that is not must ask something: an answer that does neither is no answer.
 * A criterion that cannot be met as written is asked about, whatever it says of being ready.
 */
export function readPlan(text: string | undefined, want: { proposal?: boolean } = {}): { plan?: PlanAnswer; problem?: string } {
  if (!text?.trim()) return { problem: "the planner gave no answer" };
  const parsed = lastJson(text) as Record<string, unknown> | undefined;
  if (!parsed) return { problem: "the planner's answer has no JSON block" };
  if (typeof parsed.ready !== "boolean") return { problem: 'the planner\'s answer does not say "ready": true or false' };
  const steps = strings(parsed.steps ?? [], LIMITS.steps);
  const files = strings(parsed.files ?? [], LIMITS.files);
  const asked = strings(parsed.questions ?? [], LIMITS.questions);
  // A criterion the planner knows cannot be met as it is written is a question, also when it calls the task ready.
  const unmeetable = strings(parsed.cannot_meet ?? [], LIMITS.questions, 1000) ?? [];
  const questions = asked && [...new Set([...unmeetable, ...asked])].slice(0, LIMITS.questions);
  const ready = parsed.ready && unmeetable.length === 0;
  // Acceptance criteria are asked for but not demanded: a plan without them is still a plan.
  const criteria = strings(parsed.criteria ?? [], LIMITS.criteria) ?? [];
  // Nor does a missing kind make it no plan: the factory then has a person look at it.
  const read = readKind(parsed.kind, "planner");
  // An architecture change is to have a diagram. Without a usable one it is still a plan: it waits for a person anyway, who sees why.
  const drawn = ready && (read?.scope === "architecture" || parsed.diagram) ? readDiagram(parsed.diagram) : {};
  // Only a bump asks a person about its tests: anywhere else new behaviour comes with its tests.
  const newTests = read?.dependency === "none" ? undefined : readNewTests(parsed.new_tests);
  const kind = { ...(newTests ? { newTests } : {}), ...(read ? { kind: read } : {}), ...(drawn.diagram ? { diagram: drawn.diagram } : {}), ...(drawn.problem && read?.scope === "architecture" ? { diagramProblem: drawn.problem } : {}) };
  if (!steps || !files || !questions) return { problem: "the planner's steps, files and questions must be lists of text" };
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, LIMITS.summary) : "";
  if (ready && steps.length === 0) return { problem: "the planner called the task ready but gave no steps" };
  if (!ready && questions.length === 0) return { problem: "the planner called the task unclear but asked nothing" };
  // A goal built from an OpenSpec change is ready only with a proposal OpenSpec will take.
  if (want.proposal && ready) {
    const change = readProposal(parsed.proposal);
    if (!change.proposal) return { problem: change.problem ?? "the planner gave no proposal" };
    return { plan: { ready: true, summary, steps, files, questions, criteria, ...kind, proposal: change.proposal } };
  }
  return { plan: { ready, summary, steps, files, questions, criteria, ...kind } };
}

/** The shape a planner is asked to answer in. */
export const PLAN_SHAPE = {
  ready: true,
  summary: "one or two sentences: what the task comes to in this code",
  steps: ["each step, in order, naming the file or type it touches"],
  files: ["path/of/a/file/you/expect/to/change"],
  criteria: ["each acceptance criterion as one statement a test can check: the task's own where it states them, your proposal where it does not"],
  kind: KIND_SHAPE,
  diagram: DIAGRAM_SHAPE,
  new_tests: NEW_TESTS_SHAPE,
  cannot_meet: [],
  questions: [],
};

/** The shape for a goal that is built from an OpenSpec change: the plan's steps become the change's tasks. */
export const PLAN_SHAPE_OPENSPEC = { ...PLAN_SHAPE, steps: ["each task, in order, small enough to do and check by itself, naming the file or type it touches"], proposal: PROPOSAL_SHAPE };

/** A plan as text: for the board, and for the session that builds it. */
export function planText(plan: Pick<Plan, "summary" | "steps" | "files" | "questions" | "proposal" | "criteria" | "kind" | "diagram" | "newTests">): string {
  const lines: string[] = [];
  if (plan.proposal) lines.push(proposalText(plan.proposal), "", "Tasks:");
  if (plan.summary) lines.push(plan.summary, "");
  plan.steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
  if (plan.files.length > 0) lines.push("", `Files: ${plan.files.join(", ")}`);
  if (plan.criteria && plan.criteria.length > 0) lines.push("", "Acceptance criteria:", ...plan.criteria.map((c) => `- ${c}`));
  if (plan.kind) lines.push("", `Kind of task: ${kindText(plan.kind)}${plan.kind.reason ? `. ${plan.kind.reason}` : ""}`);
  if (plan.diagram) lines.push("", diagramText(plan.diagram));
  if (plan.newTests) lines.push("", newTestsText(plan.newTests));
  if (plan.questions.length > 0) lines.push("", "Open questions:", ...plan.questions.map((q) => `- ${q}`));
  return lines.join("\n").trim();
}
