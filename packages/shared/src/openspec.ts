/**
 * The OpenSpec flow: a goal whose tier asks for it is built from an OpenSpec
 * change. A plan session (read only) drafts the proposal, the tasks and the
 * spec deltas; they are checked here, written into the branch by the runner
 * and worked through by build sessions, a few tasks at a time. All pure.
 */
import type { Tier } from "./types.ts";

export interface SpecScenario {
  name: string;
  when: string;
  then: string;
}

export interface SpecRequirement {
  change: "added" | "modified" | "removed";
  name: string;
  /** The requirement as it will read; it says SHALL or MUST. For a removal: why it goes. */
  text: string;
  scenarios: SpecScenario[];
}

/** What a change does to one capability's spec (`openspec/specs/<capability>/spec.md`). */
export interface SpecDelta {
  capability: string;
  requirements: SpecRequirement[];
}

export interface Proposal {
  why: string;
  /** What changes, one line each. */
  changes: string[];
  specs: SpecDelta[];
  /** A change with no change in behaviour (a refactor, tooling): no spec delta is wanted. */
  noSpecChange: boolean;
}

/** Where a goal stands with its OpenSpec change. */
export interface GoalOpenSpec {
  changeId: string;
  /** The tasks ticked in tasks.md on the pushed branch, as the broker read them. */
  tasks?: { done: number; total: number };
  /** Sessions the factory started by itself to go on with the tasks. */
  sessions: number;
  /** Set while such a session runs. */
  running?: boolean;
}

/** What a build session gets of its OpenSpec change. */
export interface SessionOpenSpec {
  changeId: string;
  /** The change's files, for the first build session to write: path in the repository to content. */
  files?: Record<string, string>;
  /** The most tasks one session takes; 0 for all of them. */
  tasksPerSession: number;
}

const slug = (text: string, max: number) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

/** The change's folder name: the work item (or the goal) and what it is about, as OpenSpec wants it (kebab case). */
export function changeId(goal: { id: string; title: string; workItemId?: number }): string {
  return [goal.workItemId !== undefined ? String(goal.workItemId) : slug(goal.id, 20), slug(goal.title, 40) || "change"].join("-");
}

const CHANGE_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const changeFolder = (id: string) => `openspec/changes/${id}`;

const LIMITS = { why: 2000, line: 500, text: 2000, changes: 20, specs: 10, requirements: 15, scenarios: 8 };
const line = (value: unknown, max = LIMITS.line) => (typeof value === "string" ? value.replace(/\s*\n\s*/g, " ").trim().slice(0, max) : "");

/**
 * Reads the proposal out of a planner's answer. It must be something OpenSpec
 * accepts: a reason, what changes, and either spec deltas whose requirements
 * say SHALL or MUST and have a scenario each, or the statement that behaviour
 * does not change.
 */
export function readProposal(value: unknown): { proposal?: Proposal; problem?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: 'the planner gave no "proposal"' };
  const raw = value as Record<string, unknown>;
  const why = typeof raw.why === "string" ? raw.why.trim().slice(0, LIMITS.why) : "";
  if (why.length < 20) return { problem: 'the proposal\'s "why" says too little' };
  const changes = (Array.isArray(raw.changes) ? raw.changes : []).map((c) => line(c)).filter(Boolean).slice(0, LIMITS.changes);
  if (changes.length === 0) return { problem: 'the proposal lists no "changes"' };
  const noSpecChange = raw.noSpecChange === true;
  const specs: SpecDelta[] = [];
  for (const entry of (Array.isArray(raw.specs) ? raw.specs : []).slice(0, LIMITS.specs)) {
    const item = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const capability = slug(line(item.capability, 60), 60);
    if (!capability) return { problem: "a spec delta names no capability" };
    const requirements: SpecRequirement[] = [];
    for (const one of (Array.isArray(item.requirements) ? item.requirements : []).slice(0, LIMITS.requirements)) {
      const req = (typeof one === "object" && one !== null ? one : {}) as Record<string, unknown>;
      const change = req.change === "modified" || req.change === "removed" ? req.change : "added";
      const name = line(req.name, 120).replace(/^#+\s*/, "");
      const text = typeof req.text === "string" ? req.text.trim().slice(0, LIMITS.text) : "";
      if (!name || !text) return { problem: `a requirement of "${capability}" has no name or no text` };
      const scenarios = (Array.isArray(req.scenarios) ? req.scenarios : []).slice(0, LIMITS.scenarios).map((s) => {
        const scenario = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
        return { name: line(scenario.name, 120), when: line(scenario.when), then: line(scenario.then) };
      }).filter((s) => s.name && s.when && s.then);
      if (change !== "removed") {
        if (!/\b(SHALL|MUST)\b/.test(text)) return { problem: `the requirement "${name}" does not say SHALL or MUST` };
        if (scenarios.length === 0) return { problem: `the requirement "${name}" has no scenario with a when and a then` };
      }
      requirements.push({ change, name, text, scenarios });
    }
    if (requirements.length === 0) return { problem: `the spec delta for "${capability}" has no requirements` };
    specs.push({ capability, requirements });
  }
  if (specs.length === 0 && !noSpecChange) return { problem: 'the proposal has no spec deltas and does not say "noSpecChange": true' };
  return { proposal: { why, changes, specs: noSpecChange ? [] : specs, noSpecChange } };
}

/** The proposal part of the shape a planner is asked to answer in. */
export const PROPOSAL_SHAPE = {
  why: "the problem or the need, in a few sentences",
  changes: ["what changes, one line each"],
  noSpecChange: false,
  specs: [{
    capability: "kebab-case-name-of-the-capability",
    requirements: [{
      change: "added",
      name: "Short name of the requirement",
      text: "The system SHALL ... (the whole requirement as it will read)",
      scenarios: [{ name: "Short name", when: "the situation", then: "what is observed" }],
    }],
  }],
};

const HEADERS = { added: "## ADDED Requirements", modified: "## MODIFIED Requirements", removed: "## REMOVED Requirements" } as const;

function deltaFile(delta: SpecDelta): string {
  const out: string[] = [];
  for (const kind of ["added", "modified", "removed"] as const) {
    const list = delta.requirements.filter((r) => r.change === kind);
    if (list.length === 0) continue;
    out.push(HEADERS[kind], "");
    for (const req of list) {
      out.push(`### Requirement: ${req.name}`);
      if (kind === "removed") out.push(`**Reason**: ${req.text}`, "");
      else {
        out.push(req.text, "");
        for (const s of req.scenarios) out.push(`#### Scenario: ${s.name}`, `- **WHEN** ${s.when}`, `- **THEN** ${s.then}`, "");
      }
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/**
 * The files of a change, as OpenSpec reads them: proposal.md, tasks.md with
 * a box per step, a delta per capability, and .openspec.yaml with what the
 * factory knows about it (OpenSpec ignores the x- keys).
 */
export function changeFiles(id: string, goal: { id: string; tier: Tier; workItemId?: number }, proposal: Proposal, steps: string[]): Record<string, string> {
  if (!CHANGE_ID.test(id)) throw new Error(`"${id}" is not a change name OpenSpec takes`);
  const folder = changeFolder(id);
  const files: Record<string, string> = {
    [`${folder}/proposal.md`]: ["## Why", "", proposal.why, "", "## What Changes", "", ...proposal.changes.map((c) => `- ${c}`), ""].join("\n"),
    [`${folder}/tasks.md`]: ["## 1. Tasks", "", ...steps.map((step, i) => `- [ ] 1.${i + 1} ${step.replace(/\s*\n\s*/g, " ")}`), ""].join("\n"),
    [`${folder}/.openspec.yaml`]: [
      // The schema is what makes this change metadata to the CLI; without it skip_specs is not honoured.
      "schema: spec-driven",
      ...(proposal.noSpecChange ? ["skip_specs: true"] : []),
      ...(goal.workItemId !== undefined ? [`x-tracker: AB#${goal.workItemId}`] : []),
      `x-tier: ${goal.tier}`, `x-goal: ${goal.id}`, "",
    ].join("\n"),
  };
  for (const delta of proposal.specs) files[`${folder}/specs/${delta.capability}/spec.md`] = deltaFile(delta);
  return files;
}

/** The boxes of a tasks.md: how many are ticked, and the open ones in order. */
export function taskProgress(tasksMd: string): { done: number; total: number; open: string[] } {
  const open: string[] = [];
  let done = 0;
  for (const match of tasksMd.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/gm)) {
    if (match[1] === " ") open.push(match[2]!.trim());
    else done += 1;
  }
  return { done, total: done + open.length, open };
}

/** A proposal as text, for the board. */
export function proposalText(proposal: Proposal): string {
  const lines = ["Why: " + proposal.why, "", "What changes:", ...proposal.changes.map((c) => `- ${c}`)];
  if (proposal.noSpecChange) lines.push("", "No change in behaviour: no spec delta.");
  for (const delta of proposal.specs) {
    lines.push("", `Spec "${delta.capability}":`);
    for (const req of delta.requirements) lines.push(`- ${req.change}: ${req.name}`);
  }
  return lines.join("\n");
}

/** What the factory tells the next session when tasks of the change are still open. */
export function continueMessage(open: string[], total: number): string {
  return [
    `This is the factory, not a person: ${open.length} of the ${total} tasks of the OpenSpec change are still open. Go on with the next ones, in order:`, "",
    ...open.slice(0, 20).map((task) => `- ${task}`),
  ].join("\n");
}
