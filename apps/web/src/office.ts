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
  /** The line people walk along in the corridor. */
  lane: number;
  /** The gap in the glass, on the room's front edge: from this x, two tiles wide. The egress hatch is in the back wall above it. */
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
const COFFEE: readonly Point[] = [{ x: 1.3, y: 1.4 }, { x: 0.5, y: 2.3 }, { x: 1.5, y: 3.1 }, { x: 0.6, y: 4.2 }, { x: 1.4, y: 5.2 }, { x: 0.7, y: 6.2 }];

export function officeLayout(desks: number, reviewSpots: number): OfficeLayout {
  const columns = Math.max(2, Math.min(4, Math.ceil(desks / 2)));
  const rows = Math.max(1, Math.ceil(desks / columns));
  // Review has desks too: one column of them, or two when there are many spots.
  const reviewColumns = reviewSpots > 4 ? 2 : 1;
  const reviewRows = Math.ceil(reviewSpots / reviewColumns);
  const depth = Math.ceil(Math.max(8, rows * 3.5 + 1, reviewRows * 2.8 + 0.8));
  const roomWidth = columns * 3 + NOOK;
  const nookX = LOBBY + roomWidth - NOOK;
  const reviewX = LOBBY + roomWidth;
  const doorX = LOBBY + Math.floor((columns * 3) / 2) - 1;
  // A lone row of desks stands in the middle of the room, not against the back wall.
  const firstRow = rows === 1 ? 3 : 1.5;
  return {
    width: reviewX + reviewColumns * 3 + 1,
    depth: depth + CORRIDOR,
    room: { x: LOBBY, y: 0, width: roomWidth, depth },
    reviewX,
    corridorY: depth,
    lane: depth + 1,
    doorX,
    desks: Array.from({ length: desks }, (_, i) => ({ x: LOBBY + 0.6 + (i % columns) * 2.9, y: firstRow + Math.floor(i / columns) * 3.5 })),
    coffee: { x: nookX, spots: COFFEE.filter((spot) => spot.y <= depth - 1).map((spot) => ({ x: nookX + spot.x, y: spot.y })) },
    bench: Array.from({ length: Math.floor((depth - 3.2) / 1.6) + 1 }, (_, i) => ({ x: 1.4, y: 2.6 + i * 1.6 })),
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

/**
 * The way from one point to another on foot: the points to walk to in turn,
 * ending with `to`. Between two floors it goes along the corridor, and in or
 * out of the fenced room only through the gap in the glass.
 */
export function officeRoute(layout: OfficeLayout, from: Point, to: Point): Point[] {
  const start = zoneOf(layout, from), end = zoneOf(layout, to);
  if (start === end) return [to];
  const { lane } = layout, gap = layout.doorX + 1;
  // Out to the corridor, and back in from it.
  const out = (zone: Zone, p: Point): Point[] => (zone === "room" ? [{ x: gap, y: layout.corridorY - 0.6 }, { x: gap, y: lane }] : zone === "corridor" ? [] : [{ x: p.x, y: lane }]);
  const way = [...out(start, from), ...out(end, to).reverse(), to];
  return way.filter((p, i) => (i === 0 ? p.x !== from.x || p.y !== from.y : p.x !== way[i - 1]!.x || p.y !== way[i - 1]!.y));
}

/**
 * One frame of a walk: `speed` tiles along the way, round its corners. Returns
 * where the walker is now and what is left of the way; keep that for the next
 * frame, since a route worked out afresh from the middle of a leg can lead back.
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
  const queued = shown.filter((goal) => goal.status === "queued").sort(oldestFirst);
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
