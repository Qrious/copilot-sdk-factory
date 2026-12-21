import type { Goal } from "@cf/shared/types";

// The Office view's logic, without any drawing: how big the room is for the
// factory's limits, and where each goal stands in it. Sizes are in the room's
// own pixels; the view scales them up.

export interface Point {
  x: number;
  y: number;
}

/** The room for a number of desks and review spots. A character's point is its top centre. */
export interface OfficeLayout {
  width: number;
  height: number;
  /** The fenced room's floor: desks stand here. */
  room: { x: number; y: number; width: number; height: number };
  /** Where the review area's floor starts. */
  reviewX: number;
  /** The top of the wall under the fenced room; the corridor is below it. */
  wallY: number;
  /** The middle of the fenced room's one door, and of the egress hatch above it. */
  doorX: number;
  desks: Point[];
  /** The coffee corner inside the fenced room: where its machine stands, and where the free desks' characters idle. */
  coffee: { x: number; spots: Point[] };
  bench: Point[];
  review: Point[];
  corridor: Point[];
  broker: Point;
  /** Where a new task walks in. */
  entry: Point;
}

const WALL = 34;
const LOBBY = 108;
const COLUMN = 84;
const ROW = 58;
const NOOK = 44;

export function officeLayout(desks: number, reviewSpots: number): OfficeLayout {
  const columns = Math.max(2, Math.min(4, Math.ceil(desks / 2)));
  const rows = Math.max(1, Math.ceil(desks / columns));
  const roomHeight = Math.max(130, rows * ROW + 14, reviewSpots * 26 + 14);
  const nookX = LOBBY + columns * COLUMN;
  const roomWidth = columns * COLUMN + NOOK;
  const reviewX = LOBBY + roomWidth + 8;
  const wallY = WALL + roomHeight;
  const doorX = LOBBY + (columns * COLUMN) / 2;
  const pad = Math.floor((roomHeight - rows * ROW - 14) / 2);
  const step = Math.min(40, Math.floor((roomHeight - 14) / Math.max(1, reviewSpots)));
  const corridorY = wallY + 24;
  return {
    width: reviewX + 100,
    height: wallY + 52,
    room: { x: LOBBY, y: WALL, width: roomWidth, height: roomHeight },
    reviewX,
    wallY,
    doorX,
    desks: Array.from({ length: desks }, (_, i) => ({ x: LOBBY + 42 + (i % columns) * COLUMN, y: WALL + 12 + pad + Math.floor(i / columns) * ROW })),
    coffee: { x: nookX, spots: Array.from({ length: Math.floor((roomHeight - 44) / 22) + 1 }, (_, i) => ({ x: nookX + (i % 2 ? 27 : 17), y: WALL + 24 + i * 22 })) },
    bench: Array.from({ length: Math.floor((roomHeight - 30) / 27) + 1 }, (_, i) => ({ x: 14, y: WALL + 14 + i * 27 })),
    review: Array.from({ length: reviewSpots }, (_, i) => ({ x: reviewX + 12, y: WALL + 14 + i * step })),
    corridor: [{ x: 30, y: corridorY }, { x: reviewX + 16, y: corridorY }],
    broker: { x: doorX + 40, y: wallY + 14 },
    entry: { x: 50, y: WALL + 4 },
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
