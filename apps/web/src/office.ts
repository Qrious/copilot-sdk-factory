import type { Goal } from "@cf/shared/types";

// The Office view's logic, without any drawing: how big the room is for the
// factory's limits, and where each goal stands in it. The room is a grid of
// floor tiles seen from a corner (isometric): x runs along the back wall to
// the right, y towards the viewer. The view turns tiles into pixels.

export interface Point {
  x: number;
  y: number;
}

/** The room for a number of desks and review spots, in tiles. A character's point is where its feet are. */
export interface OfficeLayout {
  /** Tiles across: the lobby, the fenced room, the review area. */
  width: number;
  /** Tiles deep: the rooms, then the corridor in front. */
  depth: number;
  /** The fenced room's floor: desks stand here. Glass on its left, right and front. */
  room: { x: number; y: number; width: number; depth: number };
  /** Where the review area's floor starts. */
  reviewX: number;
  /** Where the corridor starts, in front of the rooms. */
  corridorY: number;
  /** The gap in the glass, on the room's front edge: from this x, two tiles wide. The EGRESS sign is on the back wall above it. */
  doorX: number;
  /** A desk covers two tiles to the right of its point and one towards the viewer; its owner sits behind it. */
  desks: Point[];
  /** The coffee corner inside the fenced room: where its counter stands, and where the free desks' characters idle. */
  coffee: { x: number; spots: Point[] };
  bench: Point[];
  /** Where someone with an open pull request stands: in front of their review desk, which is a tile behind them. */
  review: Point[];
  corridor: Point[];
  /** Where a new task walks in: the door in the lobby's wall. */
  entry: Point;
}

const LOBBY = 4;
const CORRIDOR = 3;
const NOOK = 2;
const PITCH = 3.4;
const COFFEE: readonly Point[] = [{ x: 1.3, y: 1.4 }, { x: 0.5, y: 2.3 }, { x: 1.5, y: 3.1 }, { x: 0.6, y: 4.2 }, { x: 1.4, y: 5.2 }, { x: 0.7, y: 6.2 }];

export function officeLayout(desks: number, reviewSpots: number): OfficeLayout {
  const columns = Math.max(2, Math.min(4, Math.ceil(desks / 2)));
  const rows = Math.max(1, Math.ceil(desks / columns));
  // Review has desks too: one column of them, or two when there are many spots.
  const reviewColumns = reviewSpots > 4 ? 2 : 1;
  const reviewRows = Math.ceil(reviewSpots / reviewColumns);
  const depth = Math.ceil(Math.max(8, rows * 3.5 + 1.5, reviewRows * 2.8 + 0.8));
  // Desks stand far enough apart for someone to walk between them.
  const desksWidth = Math.ceil(0.6 + columns * PITCH);
  const roomWidth = desksWidth + NOOK;
  const nookX = LOBBY + roomWidth - NOOK;
  const reviewX = LOBBY + roomWidth;
  const doorX = LOBBY + Math.floor(desksWidth / 2) - 1;
  // A lone row of desks stands in the middle of the room; with more rows there is still room to walk behind the first.
  const firstRow = rows === 1 ? 3 : 2.5;
  return {
    width: reviewX + reviewColumns * 3 + 1,
    depth: depth + CORRIDOR,
    room: { x: LOBBY, y: 0, width: roomWidth, depth },
    reviewX,
    corridorY: depth,
    doorX,
    desks: Array.from({ length: desks }, (_, i) => ({ x: LOBBY + 0.6 + (i % columns) * PITCH, y: firstRow + Math.floor(i / columns) * 3.5 })),
    coffee: { x: nookX, spots: COFFEE.filter((spot) => spot.y <= depth - 1).map((spot) => ({ x: nookX + spot.x, y: spot.y })) },
    // In front of the sofa, a step clear of it.
    bench: Array.from({ length: Math.floor((depth - 4.2) / 1.6) + 1 }, (_, i) => ({ x: 1.9, y: 3.6 + i * 1.6 })),
    review: Array.from({ length: reviewSpots }, (_, i) => ({ x: reviewX + 1.7 + (i % reviewColumns) * 3, y: 2.4 + Math.floor(i / reviewColumns) * 2.8 })),
    corridor: [{ x: 1.6, y: depth + 2 }, { x: reviewX + 1.2, y: depth + 2 }],
    entry: { x: 0.7, y: 1.7 },
  };
}

export type Zone = "lobby" | "room" | "review" | "corridor";

/** Which floor a point is on. The glass stands between the room and the three others; the lobby and review are open to the corridor. */
export function zoneOf(layout: OfficeLayout, p: Point): Zone {
  if (p.y >= layout.corridorY) return "corridor";
  return p.x < layout.room.x ? "lobby" : p.x < layout.reviewX ? "room" : "review";
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Where a desk's owner sits: on the chair behind it. They walk there round the desk, not to the desk itself. */
export const chairOf = (desk: Point): Point => ({ x: desk.x + 1, y: desk.y - 0.55 });
/** Where they stand just before sitting down and just after getting up: behind the chair, clear of the desk. */
export const standOf = (desk: Point): Point => ({ x: desk.x + 1, y: desk.y - 1.35 });
const deskBox = (d: Point): Box => ({ x0: d.x - 0.1, y0: d.y - 0.95, x1: d.x + 2.1, y1: d.y + 1.05 });

/** What stands on the floor and has to be walked round: desks with their chairs, review desks, the sofa, the coffee counter, the plants. */
export function officeObstacles(layout: OfficeLayout): Box[] {
  const plant = (x: number, y: number): Box => ({ x0: x - 0.3, y0: y - 0.3, x1: x + 0.3, y1: y + 0.3 });
  return [
    ...layout.desks.map(deskBox),
    ...layout.review.map((r) => ({ x0: r.x - 0.8, y0: r.y - 1.5, x1: r.x + 0.8, y1: r.y - 0.4 })),
    { x0: 0.2, y0: 3.3, x1: 1.3, y1: 6.7 },
    { x0: layout.coffee.x, y0: 0, x1: layout.coffee.x + 2, y1: 1.1 },
    plant(3.4, 0.6), plant(layout.width - 0.6, layout.corridorY - 0.6), plant(0.6, layout.depth - 0.6),
  ];
}

/**
 * How near a point is to the glass: the room's left and right sides, and its front apart from the gap.
 * A walker is as wide as a tile, so one that only just misses the glass is still drawn through it.
 */
export function glassDistance(layout: OfficeLayout, p: Point): number {
  const { room, reviewX, corridorY, doorX } = layout;
  const toSegment = (x0: number, y0: number, x1: number, y1: number) => Math.hypot(p.x - Math.max(x0, Math.min(x1, p.x)), p.y - Math.max(y0, Math.min(y1, p.y)));
  return Math.min(toSegment(room.x, 0, room.x, corridorY), toSegment(reviewX, 0, reviewX, corridorY), toSegment(room.x, corridorY, doorX, corridorY), toSegment(doorX + 2, corridorY, reviewX, corridorY));
}

/** How far a walker keeps from the glass. */
export const GLASS_MARGIN = 0.45;

const inside = (box: Box, p: Point, margin: number) => p.x > box.x0 - margin && p.x < box.x1 + margin && p.y > box.y0 - margin && p.y < box.y1 + margin;

/** Whether the straight leg from `a` to `b` is free: through no furniture, and through the glass only at its gap. */
function clear(layout: OfficeLayout, boxes: Box[], a: Point, b: Point): boolean {
  const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.1));
  let before = zoneOf(layout, a);
  for (let i = 1; i <= steps; i++) {
    const p = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
    if (boxes.some((box) => inside(box, p, 0.2))) return false;
    if (glassDistance(layout, p) < GLASS_MARGIN) return false;
    const zone = zoneOf(layout, p);
    if (zone !== before) {
      const pair = [before, zone].sort().join(">");
      if (pair === "lobby>room" || pair === "review>room" || pair === "lobby>review") return false;
      if (pair === "corridor>room" && (p.x < layout.doorX + GLASS_MARGIN || p.x > layout.doorX + 2 - GLASS_MARGIN)) return false;
      before = zone;
    }
  }
  return true;
}

/**
 * The way from one point to another on foot: the points to walk to in turn,
 * ending with `to`. It goes round the furniture, and in or out of the fenced
 * room only through the gap in the glass. Furniture that `from` or `to` is
 * inside does not count, so nobody is ever shut in. A desk's chair is reached
 * and left by the spot behind it, so its owner never crosses the desk.
 */
export function officeRoute(layout: OfficeLayout, from: Point, to: Point, avoid: Box[] = []): Point[] {
  const behind = (p: Point) => layout.desks.find((d) => inside(deskBox(d), p, 0));
  const up = behind(from), down = behind(to);
  const start = up ? standOf(up) : from, end = down ? standOf(down) : to;
  if (up && down && up === down) return [to];
  const way = [...(up ? [start] : []), ...(start.x === end.x && start.y === end.y ? [] : search(layout, start, end, avoid)), ...(down ? [to] : [])];
  return way.filter((p, i) => { const last = way[i - 1] ?? from; return p.x !== last.x || p.y !== last.y; });
}

function search(layout: OfficeLayout, from: Point, to: Point, avoid: Box[]): Point[] {
  const boxes = [...officeObstacles(layout), ...avoid].filter((box) => !inside(box, from, 0.25) && !inside(box, to, 0.25));
  const free = (a: Point, b: Point) => clear(layout, boxes, a, b);
  if (free(from, to)) return [to];
  // The shortest way over a grid of half tiles, with the two ends tied to the grid points they can reach.
  const STEP = 0.5, columns = Math.round(layout.width / STEP) - 1, rows = Math.round(layout.depth / STEP) - 1;
  const point = (n: number): Point => (n === START ? from : n === END ? to : { x: ((n % columns) + 1) * STEP, y: (Math.floor(n / columns) + 1) * STEP });
  const START = columns * rows, END = START + 1;
  const near = (p: Point) => Array.from({ length: START }, (_, n) => n).filter((n) => Math.hypot(point(n).x - p.x, point(n).y - p.y) <= 1.2 && free(p, point(n)));
  const first = new Set(near(from)), last = new Set(near(to));
  const cost = new Map<number, number>([[START, 0]]), came = new Map<number, number>(), open = new Set([START]);
  while (open.size > 0) {
    let n = -1;
    for (const candidate of open) if (n < 0 || cost.get(candidate)! < cost.get(n)!) n = candidate;
    open.delete(n);
    if (n === END) break;
    const here = point(n);
    const next: number[] = n === START ? [...first] : last.has(n) ? [END] : [];
    if (n !== START) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const column = (n % columns) + dx, row = Math.floor(n / columns) + dy;
      if ((dx || dy) && column >= 0 && column < columns && row >= 0 && row < rows) next.push(row * columns + column);
    }
    for (const m of next) {
      const there = point(m), total = cost.get(n)! + Math.hypot(there.x - here.x, there.y - here.y);
      if (total >= (cost.get(m) ?? Infinity) || (n !== START && m !== END && !free(here, there))) continue;
      cost.set(m, total);
      came.set(m, n);
      open.add(m);
    }
  }
  // No way round someone standing in the way: the way without them, which exists wherever people stand.
  if (!came.has(END)) return avoid.length > 0 ? search(layout, from, to, []) : [to];
  const path: Point[] = [];
  for (let n = END; n !== START; n = came.get(n)!) path.unshift(point(n));
  // Straighten it: from each point, on to the furthest one that can be walked to directly.
  const way: Point[] = [];
  for (let at = from, i = 0; i < path.length; ) {
    let j = path.length - 1;
    while (j > i && !free(at, path[j]!)) j--;
    way.push(path[j]!);
    at = path[j]!;
    i = j + 1;
  }
  return way;
}

/**
 * One frame of a walk: `speed` tiles along the way, round its corners. Returns
 * where the walker is now and what is left of the way; keep that for the next
 * frame, so the walker keeps to the way it set out on.
 */
export function walk(from: Point, way: Point[], speed: number): { at: Point; way: Point[] } {
  let at = from, left = speed, rest = way;
  while (rest.length > 0 && left > 0) {
    const next = rest[0]!, distance = Math.hypot(next.x - at.x, next.y - at.y);
    if (distance <= left) { at = next; left -= distance; rest = rest.slice(1); }
    else { at = stepTowards(at, next, left); left = 0; }
  }
  return { at, way: rest };
}

/** Someone on their way to a place: where they are, where they are going, and what is left of the way. */
export interface Walker {
  id: string;
  at: Point;
  to: Point;
  way: Point[];
  /** Frames spent standing still for someone else. */
  waited?: number;
}

/** Nobody steps closer to someone else than this, in tiles. */
export const PERSONAL_SPACE = 1.1;
const PATIENCE = 12;
/** Half the size of the box walked round someone; routes keep a little off a box on top of it. */
const AROUND = PERSONAL_SPACE - 0.2;

/**
 * One frame for everyone at once, so that no two people stand in the same
 * spot. Earlier in the list goes first. A walker whose step would bring it
 * too close to someone waits if that someone is walking ahead of it, and
 * walks round them if they stand still or are waiting themselves. Whoever
 * has waited long enough goes on regardless, so everyone arrives.
 */
export function stepWalkers(layout: OfficeLayout, walkers: Walker[], speed: number): Walker[] {
  const now = walkers.map((w) => ({ ...w }));
  const gap = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  now.forEach((me, i) => {
    if (me.way.length === 0) return;
    // Who a step to `next` would crowd. The last step to one's own place always goes: places are far enough apart.
    const crowded = (next: Point) => now.filter((other, j) => j !== i && gap(next, other.at) < PERSONAL_SPACE && gap(next, other.at) < gap(me.at, other.at) && gap(next, me.to) > 0.5);
    let step = walk(me.at, me.way, speed), inWay = crowded(step.at);
    if (inWay.length > 0 && (me.waited ?? 0) < PATIENCE) {
      // Someone walking ahead: fall in behind them. Someone standing, or waiting for us: go round.
      const blocking = inWay.filter((other) => other.way.length === 0 || now.indexOf(other) > i || (other.waited ?? 0) > 0);
      const round = blocking.length > 0 ? walk(me.at, officeRoute(layout, me.at, me.to, blocking.map((o) => ({ x0: o.at.x - AROUND, y0: o.at.y - AROUND, x1: o.at.x + AROUND, y1: o.at.y + AROUND }))), speed) : undefined;
      if (round && crowded(round.at).length === 0) { step = round; inWay = []; }
    }
    if (inWay.length > 0 && (me.waited ?? 0) < PATIENCE) { me.waited = (me.waited ?? 0) + 1; return; }
    me.at = step.at;
    me.way = step.way;
    me.waited = 0;
  });
  return now;
}

/** Which way a step from one tile point to another goes on screen: away from the viewer or towards, and to the right or the left. */
export function headingOf(from: Point, to: Point): { away: boolean; right: boolean } {
  const dx = to.x - from.x, dy = to.y - from.y;
  return { away: dx + dy < 0, right: dx - dy > 0 };
}

/** Tiles to pixels: a tile is 56 wide and 28 high on screen, and `z` lifts a point off the floor. */
export const TILE = 28;
const WALL = 104;

export interface OfficeScreen {
  width: number;
  height: number;
  /** How high the back walls stand, in pixels. */
  wall: number;
  at: (x: number, y: number, z?: number) => [number, number];
}

export function officeScreen(layout: OfficeLayout): OfficeScreen {
  const originX = layout.depth * TILE + 12;
  const originY = WALL + 14;
  return {
    width: (layout.width + layout.depth) * TILE + 24,
    height: originY + ((layout.width + layout.depth) * TILE) / 2 + 30,
    wall: WALL,
    at: (x, y, z = 0) => [originX + (x - y) * TILE, originY + ((x + y) * TILE) / 2 - z],
  };
}

export type Place = "desk" | "bench" | "review" | "corridor";

/** One goal's character: where it is, and its spot there (desk 0 is desk 1 on the board). */
export interface Seat extends Point {
  goal: Goal;
  place: Place;
  index: number;
}

export interface OfficePlan {
  layout: OfficeLayout;
  seats: Seat[];
  desks: number;
  reviewSpots: number;
  /** One for every free desk, as many as the coffee corner holds: session slots with nothing to do. */
  idle: Point[];
  /** Goals merged in the last week: the trophies. */
  merged: number;
  /** Queued goals the bench has no room for. */
  queuedHidden: number;
  /** Goals that ended without a merge in the last week, beyond the ones standing in the corridor. */
  closedHidden: number;
}

const WEEK = 7 * 86_400_000;
const oldestFirst = (a: Goal, b: Goal) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Puts every goal on the board in its place. A running session has a desk,
 * and keeps the desk it had (`desksBefore`, by goal id) so nobody shuffles
 * when a neighbour finishes. Queued goals wait on the bench, oldest first.
 * An open pull request takes a review spot. A goal that ended without a merge
 * stands in the corridor for a week, newest first. Merged goals are counted.
 * A free desk's character stands in the coffee corner.
 * There are as many desks and review spots as the limits say, and more only
 * if the goals themselves show more (a limit lowered while sessions ran).
 */
export function officePlan(goals: Goal[], limits: { maxConcurrent: number; maxOpenPullRequests: number }, now: number, desksBefore: ReadonlyMap<string, number> = new Map()): OfficePlan {
  const shown = goals.filter((goal) => !goal.removedAt);
  const recent = (goal: Goal) => Date.parse(goal.updatedAt) >= now - WEEK;
  const running = shown.filter((goal) => goal.status === "running").sort(oldestFirst);
  // A goal that waits for a person stands in the lobby too: nothing works on it.
  const queued = shown.filter((goal) => goal.status === "queued" || goal.status === "waiting").sort(oldestFirst);
  const inReview = shown.filter((goal) => goal.status === "pr_open").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  const closed = shown
    .filter((goal) => ["failed", "stopped", "no_changes", "abandoned"].includes(goal.status) && recent(goal))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

  const desks = Math.max(limits.maxConcurrent, running.length);
  const reviewSpots = Math.max(limits.maxOpenPullRequests, inReview.length);
  const layout = officeLayout(desks, reviewSpots);

  const deskOf = new Map<string, number>();
  const taken = new Set<number>();
  for (const goal of running) {
    const before = desksBefore.get(goal.id);
    if (before !== undefined && before < desks && !taken.has(before)) {
      deskOf.set(goal.id, before);
      taken.add(before);
    }
  }
  let free = 0;
  for (const goal of running) {
    if (deskOf.has(goal.id)) continue;
    while (taken.has(free)) free++;
    deskOf.set(goal.id, free);
    taken.add(free);
  }

  const seat = (goal: Goal, place: Place, index: number, at: Point | undefined): Seat[] => (at ? [{ goal, place, index, x: at.x, y: at.y }] : []);
  const seats = [
    ...running.flatMap((goal) => seat(goal, "desk", deskOf.get(goal.id)!, layout.desks[deskOf.get(goal.id)!])),
    ...queued.flatMap((goal, i) => seat(goal, "bench", i, layout.bench[i])),
    ...inReview.flatMap((goal, i) => seat(goal, "review", i, layout.review[i])),
    ...closed.flatMap((goal, i) => seat(goal, "corridor", i, layout.corridor[i])),
  ];
  return {
    layout,
    seats,
    desks,
    reviewSpots,
    idle: layout.coffee.spots.slice(0, desks - running.length),
    merged: shown.filter((goal) => goal.status === "merged" && recent(goal)).length,
    queuedHidden: Math.max(0, queued.length - layout.bench.length),
    closedHidden: Math.max(0, closed.length - layout.corridor.length),
  };
}

/** One step of a character's walk towards its place; it arrives exactly. */
export function stepTowards(from: Point, to: Point, speed: number): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance <= speed) return { x: to.x, y: to.y };
  return { x: from.x + (dx / distance) * speed, y: from.y + (dy / distance) * speed };
}

/** Which of the six body colours a goal's character has: the same one every time. */
export function skinOf(goalId: string): number {
  let hash = 0;
  for (const char of goalId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 6;
}
