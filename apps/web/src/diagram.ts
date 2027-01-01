import type { ComponentDiagram, DiagramLink, DiagramPart } from "@cf/shared/diagram";

/**
 * Where a component diagram's boxes and arrows go. One column, so that it
 * reads on a phone without zooming: who calls stands above who is called, an
 * arrow to the next box goes straight down, and any other runs beside the
 * boxes in a lane of its own, so that none crosses a box. Each arrow has a
 * number, and the list under the picture says what it is. No drawing here.
 */
export const BOX = 74;
export const GAP = 40;
export const LANE = 24;

export interface PlacedLink extends DiagramLink {
  number: number;
  /** The heights it leaves and arrives at. */
  y1: number;
  y2: number;
  /** Its lane beside the boxes, from 0; undefined when it goes straight down between two boxes. */
  lane?: number;
}

export interface Layout {
  parts: Array<DiagramPart & { y: number }>;
  links: PlacedLink[];
  lanes: number;
  height: number;
}

/** Who calls before who is called; where the links go round in a circle, the order the planner gave. */
function inOrder(diagram: ComponentDiagram): DiagramPart[] {
  const left = [...diagram.parts];
  const placed: DiagramPart[] = [];
  while (left.length > 0) {
    const free = left.filter((part) => !diagram.links.some((link) => link.to === part.name && left.some((other) => other.name === link.from)));
    // Of those nothing calls any more, one the last box calls comes next: more arrows are then straight.
    const last = placed.at(-1)?.name;
    const next = free.find((part) => diagram.links.some((link) => link.from === last && link.to === part.name)) ?? free[0] ?? left[0]!;
    placed.push(next);
    left.splice(left.indexOf(next), 1);
  }
  return placed;
}

export function layout(diagram: ComponentDiagram): Layout {
  const parts = inOrder(diagram).map((part, i) => ({ ...part, y: i * (BOX + GAP) }));
  const at = new Map(parts.map((part, i) => [part.name, i]));
  const sorted = diagram.links.map((link) => ({ link, from: at.get(link.from)!, to: at.get(link.to)! })).sort((a, b) => a.from - b.from || a.to - b.to);
  // One arrow fits straight between two boxes; a second one between the same two goes beside them.
  const beside = sorted.filter((item, i) => item.to !== item.from + 1 || sorted.findIndex((other) => other.from === item.from && other.to === item.to) !== i);
  // Every end beside the boxes gets a height of its own on its box, so that two arrows never share one.
  const ends = parts.map((_, i) => beside.flatMap((item) => [...(item.from === i ? [{ item, end: "from", other: item.to }] : []), ...(item.to === i ? [{ item, end: "to", other: item.from }] : [])]).sort((a, b) => a.other - b.other));
  const height = (item: (typeof beside)[number], end: "from" | "to") => {
    const i = item[end];
    const own = ends[i]!;
    return parts[i]!.y + (BOX * (own.findIndex((e) => e.item === item && e.end === end) + 1)) / (own.length + 1);
  };
  const lanes: Array<Array<[number, number]>> = [];
  const lane = new Map<(typeof beside)[number], number>();
  // The shortest first, so that they run closest to the boxes.
  for (const item of [...beside].sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to))) {
    const [top, bottom] = [height(item, "from"), height(item, "to")].sort((a, b) => a - b) as [number, number];
    let n = lanes.findIndex((taken) => taken.every(([a, b]) => bottom < a || top > b));
    if (n < 0) n = lanes.push([]) - 1;
    lanes[n]!.push([top, bottom]);
    lane.set(item, n);
  }
  const links = sorted.map((item, i) => {
    const n = lane.get(item);
    return n === undefined
      ? { ...item.link, number: i + 1, y1: parts[item.from]!.y + BOX, y2: parts[item.to]!.y }
      : { ...item.link, number: i + 1, y1: height(item, "from"), y2: height(item, "to"), lane: n };
  });
  return { parts, links, lanes: lanes.length, height: parts.length * (BOX + GAP) - GAP };
}
