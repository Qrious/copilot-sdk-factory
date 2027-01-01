/**
 * The design of a change, looked at after the review: does it fit together,
 * does it do things the way this code already does, and is it what the
 * accepted plan said. All of it is advice for the person who reads the pull
 * request: nothing here passes, holds or sends back a change. All pure.
 */
import type { ComponentDiagram } from "./diagram.ts";
import type { Plan } from "./plan.ts";
import type { ChangedFile } from "./review.ts";
import { planText } from "./plan.ts";
import type { TaskKind } from "./taskKind.ts";

export const DESIGN_SUBJECTS = ["coherence", "existing_flow", "architecture", "plan"] as const;
export type DesignSubject = (typeof DESIGN_SUBJECTS)[number];

export const DESIGN_LABEL: Record<DesignSubject, string> = {
  coherence: "Coherence",
  existing_flow: "Existing flow",
  architecture: "Architecture",
  plan: "Differs from the plan",
};

export interface DesignNote {
  about: DesignSubject;
  /** The file or component it is about. */
  where: string;
  text: string;
}

/** What is kept with the review of a goal. */
export interface DesignReview {
  /** In a sentence or two, how the change is put together. */
  summary?: string;
  notes: DesignNote[];
  /** Where the changed files and the accepted plan do not agree: worked out by the control side, not by a reviewer. */
  checks: string[];
  /** Why no design reviewer's answer is here, when one was to look. */
  problem?: string;
}

/** What a design reviewer is given beside the change: what a person accepted. */
export interface DesignAssignment {
  /** Why a design reviewer looks. */
  why: string;
  /** The plan as it was accepted, with its diagram. */
  plan: string;
}

/** Why the design of a change of this kind is looked at; undefined when it is not. Within one component the ordinary review is enough. */
export function designWanted(kind: TaskKind | undefined): string | undefined {
  if (kind?.scope === "architecture") return "it changes the architecture";
  if (kind?.scope === "multiple") return "it changes more than one component";
  return undefined;
}

export function designAssignment(plan: Plan | undefined): DesignAssignment | undefined {
  const why = designWanted(plan?.kind);
  return why && plan ? { why, plan: planText(plan) } : undefined;
}

const MOST = 8;
const line = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Reads a design reviewer's answer. Notes that cannot be read make it no answer: half of it would look like all of it. */
export function readDesign(value: unknown): { design?: Pick<DesignReview, "summary" | "notes">; problem?: string } {
  if (typeof value !== "object" || value === null) return { problem: "the design reviewer gave no answer" };
  const { summary, notes: raw } = value as Record<string, unknown>;
  if (!Array.isArray(raw)) return { problem: "the design reviewer's notes are not a list" };
  const notes: DesignNote[] = [];
  for (const item of raw.slice(0, MOST) as Array<Record<string, unknown> | null>) {
    const text = line(item?.text, 500);
    if (!DESIGN_SUBJECTS.includes(item?.about as DesignSubject) || !text) return { problem: "a note of the design reviewer does not say what it is about" };
    notes.push({ about: item!.about as DesignSubject, where: line(item!.where, 200), text });
  }
  const said = line(summary, 600);
  if (!said) return { problem: "the design reviewer gave no summary" };
  return { design: { summary: said, notes } };
}

/** Project files: a folder that holds one is a component. */
const PROJECT = /(^|\/)([^/]+\.(csproj|fsproj|vbproj)|package\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?)$/;
const DOC = /\.(md|txt)$/i;
/** What a dependency's version stands in beside a project file. */
const VERSIONS = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|packages\.lock\.json|Directory\.Packages\.props|global\.json|go\.sum|Cargo\.lock|poetry\.lock|[^/]*\.Dockerfile|Dockerfile[^/]*|requirements[^/]*\.txt)$/;

const within = (file: string, folder: string) => file === folder || file.startsWith(`${folder}/`);
const folderOf = (file: string) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");
const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

function againstDiagram(diagram: ComponentDiagram, files: ChangedFile[]): string[] {
  const notes: string[] = [];
  const components = diagram.parts.filter((part) => part.type === "component" && part.path);
  const owner = (file: string) => components.filter((part) => within(file, part.path)).sort((a, b) => b.path.length - a.path.length)[0];
  for (const part of components) {
    const own = files.filter((file) => owner(file.path) === part || (file.from !== undefined && owner(file.from) === part));
    if (part.change === "same" && own.length > 0) notes.push(`${part.name} was to stay as it is, and ${count(own.length)} in ${part.path} changed.`);
    if (part.change !== "same" && own.length === 0) notes.push(`${part.name} was to be ${part.change}, and nothing in ${part.path} changed.`);
    else if (part.change === "new" && !own.some((file) => file.status !== "D" && file.status !== "M")) notes.push(`${part.name} was to be new, and no file was added in ${part.path}.`);
    else if (part.change === "removed" && own.some((file) => file.status !== "D" && within(file.path, part.path))) notes.push(`${part.name} was to be removed, and files in ${part.path} were changed instead.`);
  }
  return notes;
}

/**
 * Where the files a change touches and what the plan said of it do not agree.
 * The files come from the control side's own read of the branch. Only what
 * file names can show: how the components talk to each other is for the design
 * reviewer and for a person.
 */
export function designChecks(plan: Pick<Plan, "kind" | "diagram"> | undefined, files: ChangedFile[]): string[] {
  const kind = plan?.kind;
  if (!kind) return [];
  const notes = plan.diagram ? againstDiagram(plan.diagram, files) : [];
  const code = files.filter((file) => !file.test);
  for (const file of code.filter((f) => PROJECT.test(f.path) && (f.status === "A" || f.status === "D"))) {
    const folder = folderOf(file.path);
    const change = file.status === "A" ? "new" : "removed";
    const drawn = plan.diagram?.parts.some((part) => part.type === "component" && part.path === folder && part.change === change);
    if (kind.scope !== "architecture") notes.push(`The plan did not call this an architecture change, and a component was ${file.status === "A" ? "added" : "removed"}: ${file.path}.`);
    else if (plan.diagram && !drawn) notes.push(`A component was ${file.status === "A" ? "added" : "removed"} that the diagram does not show as ${change}: ${file.path}.`);
  }
  if (kind.dependency === "bump") {
    const followed = code.filter((file) => !PROJECT.test(file.path) && !VERSIONS.test(file.path) && !DOC.test(file.path) && !/\.(props|targets|config|ya?ml|slnx?)$/.test(file.path));
    if (followed.length > 0) notes.push(`The plan called this a bump that leaves the code as it is, and ${count(followed.length)} of code changed: ${followed.slice(0, 3).map((file) => file.path).join(", ")}${followed.length > 3 ? " and more" : ""}.`);
  }
  return notes;
}

/** The design review as text, for the conversation. */
export function designText(design: DesignReview): string {
  const lines = ["The design of the change, for you to judge. It does not change what the review came to."];
  if (design.summary) lines.push("", design.summary);
  if (design.checks.length > 0) lines.push("", "The change and the plan:", ...design.checks.map((check) => `- ${check}`));
  if (design.notes.length > 0) lines.push("", "The design reviewer's notes:", ...design.notes.map((note) => `- ${DESIGN_LABEL[note.about]}${note.where ? ` (${note.where})` : ""}: ${note.text}`));
  if (design.problem) lines.push("", `No design review: ${design.problem}.`);
  else if (design.summary && design.notes.length === 0) lines.push("", "The design reviewer had no notes.");
  return lines.join("\n");
}

/** The shape a design reviewer is asked to answer in. `verdict` marks the block as its answer and is always "notes". */
export const DESIGN_SHAPE = {
  nonce: "",
  verdict: "notes",
  summary: "one or two sentences: how the change is put together",
  notes: [{ about: "coherence, existing_flow, architecture or plan", where: "the file or component", text: "what you saw, what it is at odds with (name that file too), and what would fit better" }],
};
