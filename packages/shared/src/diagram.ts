/**
 * The component diagram of an architecture change: the parts after the
 * change and how they talk to each other. The planner gives it as data, never
 * as a picture or as markup; it is checked here, and the board draws it. All
 * pure.
 */

export const PART_CHANGES = ["new", "changed", "removed", "same"] as const;
export type PartChange = (typeof PART_CHANGES)[number];

export interface DiagramPart {
  name: string;
  /** A component of this repository, or something outside it: a queue, a database, another system, a person. */
  type: "component" | "outside";
  change: PartChange;
  /** The component's folder in the repository; empty for what is outside it. */
  path: string;
  /** What it is for, in a few words. */
  what: string;
}

export interface DiagramLink {
  from: string;
  to: string;
  /** What goes over it, or what the one uses the other for. */
  what: string;
  change: PartChange;
}

export interface ComponentDiagram {
  parts: DiagramPart[];
  links: DiagramLink[];
}

/** More than this is no longer one picture a person can check. */
const MOST = { parts: 12, links: 20 };
const LIMITS = { name: 60, path: 200, what: 160 };

const line = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const isChange = (value: unknown): value is PartChange => PART_CHANGES.includes(value as PartChange);
const folder = (value: unknown) => line(value, LIMITS.path).replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");

/** Reads a planner's diagram. One that contradicts itself is no diagram: a picture that is wrong is worse than none. */
export function readDiagram(value: unknown): { diagram?: ComponentDiagram; problem?: string } {
  if (typeof value !== "object" || value === null) return { problem: "the planner gave none" };
  const { parts: rawParts, links: rawLinks } = value as Record<string, unknown>;
  if (!Array.isArray(rawParts) || !Array.isArray(rawLinks)) return { problem: "its parts and links must be lists" };
  if (rawParts.length > MOST.parts) return { problem: `it has ${rawParts.length} parts, and ${MOST.parts} is the most one picture can hold` };
  if (rawLinks.length > MOST.links) return { problem: `it has ${rawLinks.length} links, and ${MOST.links} is the most one picture can hold` };
  const parts: DiagramPart[] = [];
  for (const raw of rawParts as Array<Record<string, unknown> | null>) {
    const name = line(raw?.name, LIMITS.name);
    if (!name) return { problem: "a part has no name" };
    if (parts.some((part) => part.name === name)) return { problem: `"${name}" is in it twice` };
    if (raw!.type !== "component" && raw!.type !== "outside") return { problem: `"${name}" is neither a component nor something outside the repository` };
    if (!isChange(raw!.change)) return { problem: `it does not say whether "${name}" is new, changed, removed or the same` };
    parts.push({ name, type: raw!.type, change: raw!.change, path: raw!.type === "component" ? folder(raw!.path) : "", what: line(raw!.what, LIMITS.what) });
  }
  if (parts.length < 2) return { problem: "it needs at least two parts" };
  const links: DiagramLink[] = [];
  for (const raw of rawLinks as Array<Record<string, unknown> | null>) {
    const from = line(raw?.from, LIMITS.name);
    const to = line(raw?.to, LIMITS.name);
    const unknown = [from, to].find((end) => !parts.some((part) => part.name === end));
    if (unknown !== undefined) return { problem: `a link names "${unknown}", which is not one of its parts` };
    if (from === to) return { problem: `"${from}" is linked to itself` };
    if (!isChange(raw!.change)) return { problem: `it does not say whether the link from "${from}" to "${to}" is new, changed, removed or the same` };
    links.push({ from, to, what: line(raw!.what, LIMITS.what), change: raw!.change });
  }
  if ([...parts, ...links].every((item) => item.change === "same")) return { problem: "nothing in it changes" };
  return { diagram: { parts, links } };
}

/**
 * Where a diagram and the plan it came with do not agree, as sentences for the
 * person who checks it. Only what can be told from the two texts: whether the
 * diagram is right about the code is the person's to say.
 */
export function diagramNotes(diagram: ComponentDiagram, files: string[]): string[] {
  const notes: string[] = [];
  const planned = files.map(folder);
  // A file belongs to the component with the longest path that holds it, so that a component within another keeps its own.
  const owner = (file: string) => diagram.parts.filter((part) => part.path && (file === part.path || file.startsWith(`${part.path}/`))).sort((a, b) => b.path.length - a.path.length)[0];
  for (const part of diagram.parts) {
    if (!diagram.links.some((link) => link.from === part.name || link.to === part.name)) notes.push(`${part.name} is linked to nothing.`);
    if (part.type !== "component") continue;
    if (!part.path) notes.push(`${part.name} has no folder, so the plan's files cannot be held against it.`);
    else {
      const own = planned.filter((file) => owner(file) === part).length;
      if (part.change === "same" && own > 0) notes.push(`${part.name} is drawn as unchanged, but the plan changes ${own} file${own === 1 ? "" : "s"} in ${part.path}.`);
      if (part.change !== "same" && own === 0) notes.push(`${part.name} is drawn as ${part.change}, but the plan names no file in ${part.path}.`);
    }
  }
  return notes;
}

/** A diagram as text: for the conversation, and for the session that builds the plan. */
export function diagramText(diagram: ComponentDiagram): string {
  const mark = (change: PartChange) => (change === "same" ? "unchanged" : change);
  return [
    "Components after the change:",
    ...diagram.parts.map((part) => `- ${part.name} (${mark(part.change)}${part.type === "outside" ? ", outside the repository" : part.path ? `, ${part.path}` : ""})${part.what ? `: ${part.what}` : ""}`),
    ...(diagram.links.length > 0 ? ["", "How they are linked:"] : []),
    ...diagram.links.map((link) => `- ${link.from} to ${link.to} (${mark(link.change)})${link.what ? `: ${link.what}` : ""}`),
  ].join("\n");
}

/** The shape a planner is asked to give it in. */
export const DIAGRAM_SHAPE = {
  parts: [{ name: "its name in the code", type: "component or outside", change: "new, changed, removed or same", path: "the component's folder; empty for what is outside", what: "what it is for, in a few words" }],
  links: [{ from: "a part's name", to: "a part's name", what: "what is sent or used", change: "new, changed, removed or same" }],
};
