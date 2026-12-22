import type { GoalStatus } from "@cf/shared/types";
import type { OfficeLayout, OfficeScreen, Point } from "./office.ts";
import type { SpriteName, Sprites } from "./officeSprites.ts";

// The Office view's drawing: an open-plan office seen from a corner. The
// floor, walls, glass and signs are drawn here; people and furniture are
// sprites (officeSprites.ts). The colours are fixed: they do not follow light
// or dark mode, and the room sits on the card in both.

const C = {
  slab: "#262a3c", slabSide: "#1b1e2c",
  tileA: "#d9dde6", tileB: "#cfd4de", carpetA: "#a8d0bd", carpetB: "#9ec8b4", line: "rgba(70,72,100,0.22)",
  wallBack: "#eef0f5", wallLeft: "#dfe3eb", wallTop: "#ffffff", wallBase: "#b9bfcc", joint: "#cdd2dc",
  frame: "#7d879b", sky: "#9fd3f2", skyLow: "#d4efff", town: "#7fa9c9", townFar: "#a8c8e0",
  glass: "rgba(135,205,235,0.24)", shine: "rgba(255,255,255,0.4)", metal: "#495674", rail: "#ff7a3d", railLow: "#ff6500", railHi: "#ffca65",
  plank: ["#edad70", "#f4bb80", "#e9a868", "#f8c68e"], seam: "rgba(120,70,30,0.28)", sun: "rgba(255,242,176,0.32)", shade: "rgba(30,24,40,0.13)",
  ink: "#19192e", paper: "#fff1d6", accent: "#ff7a3d", warn: "#e8b84a", bad: "#e5584f", grey: "#8f98ab", wood: "#9a6a43", woodDark: "#7a5233",
};
/** The ring someone stands in says what they are, in the board's status colours. */
const RING: Record<string, string> = { queued: "#81879a", waiting: "#f2a33a", running: "#008aff", pr_open: "#00b649", failed: "#ed2939", idle: "#f4e9c8" };
const FONT = '"Space Grotesk Variable", "Inter Variable", system-ui, sans-serif';

/** A goal's character as it is drawn this frame. Its point is in tiles, where its feet are. */
export interface Actor extends Point {
  id: string;
  status: GoalStatus;
  /** Which of the six people it is. */
  skin: number;
  /** Sitting at this desk (it has arrived). */
  desk?: number;
  walking: boolean;
  /** While walking: which way it goes on screen. Away is up the picture, right is to the right. */
  heading?: { away: boolean; right: boolean };
}

export interface OfficeScene {
  layout: OfficeLayout;
  screen: OfficeScreen;
  actors: Actor[];
  /** The free desks' characters, at the coffee machine. */
  idle: Point[];
  paused: boolean;
  /** Queued goals are being held back (review is full, or another reason the factory gives). */
  held: boolean;
  inReview: number;
  reviewSpots: number;
  merged: number;
  selectedId?: string;
}

type Ctx = CanvasRenderingContext2D;
type XY = [number, number];

function quad(c: Ctx, points: XY[], fill: string) {
  c.beginPath();
  points.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
  c.closePath();
  c.fillStyle = fill;
  c.fill();
}

/** Lettering on a wall or a counter front: `slope` 0.5 runs down to the right (the back wall), -0.5 up to the right (the left wall). */
function plate(c: Ctx, [x, y]: XY, words: string, slope: number, o: { fill: string; ink: string; size?: number }) {
  const size = o.size ?? 15;
  c.save();
  c.transform(1, slope, 0, 1, x, y);
  c.font = `700 ${size}px ${FONT}`;
  c.letterSpacing = "1px";
  const width = c.measureText(words).width + size;
  // A board with a border and a thick lower edge, like the furniture's outlines.
  c.fillStyle = C.ink;
  c.fillRect(-3, -3, width + 6, size * 1.5 + 9);
  c.fillStyle = o.fill;
  c.fillRect(0, 0, width, size * 1.5);
  c.fillStyle = o.ink;
  c.textBaseline = "middle";
  c.fillText(words, size / 2, size * 0.8);
  c.restore();
  return width;
}

function windowOn(c: Ctx, corners: XY[], inner: XY[], skyline: Array<[XY, XY, XY, XY]>) {
  quad(c, corners, C.frame);
  const gradient = c.createLinearGradient(0, Math.min(...inner.map((p) => p[1])), 0, Math.max(...inner.map((p) => p[1])));
  gradient.addColorStop(0, C.sky);
  gradient.addColorStop(1, C.skyLow);
  c.save();
  c.beginPath();
  inner.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
  c.closePath();
  c.fillStyle = gradient;
  c.fill();
  c.clip();
  const [cx, cy] = inner[3] ?? [0, 0];
  c.fillStyle = "rgba(255,255,255,0.85)";
  for (const [dx, dy, r] of [[10, 12, 7], [18, 10, 9], [27, 13, 6]] as const) { c.beginPath(); c.ellipse(cx + dx, cy + dy + dx * (corners[1]![1] > corners[0]![1] ? 0.5 : -0.5), r, r * 0.55, 0, 0, Math.PI * 2); c.fill(); }
  skyline.forEach((block, i) => quad(c, block, i % 2 ? C.town : C.townFar));
  c.restore();
}

/** Where the fenced room's windows are in its back wall, from x to x: panes of about two tiles behind the desks, up to the sign. */
function roomWindows(L: OfficeLayout): Array<[number, number]> {
  const from = L.room.x + 0.5, to = L.doorX + 1.3, panes = Math.max(1, Math.round((to - from) / 2));
  const wide = (to - from) / panes;
  return Array.from({ length: panes }, (_, i) => [from + i * wide + (i ? 0.15 : 0), from + (i + 1) * wide - (i < panes - 1 ? 0.15 : 0)]);
}

function room(c: Ctx, scene: OfficeScene, sprites: Sprites) {
  const L = scene.layout, { at, wall } = scene.screen;
  const W = L.width, D = L.depth, R = L.room;
  // The slab the office stands on.
  quad(c, [at(0, D), at(W, D), at(W, D, -10), at(0, D, -10)], C.slab);
  quad(c, [at(W, 0), at(W, D), at(W, D, -10), at(W, 0, -10)], C.slabSide);
  // Floors: tiles in the lobby and the corridor, wood between the desks, carpet in review.
  for (let y = 0; y < D; y++) for (let x = 0; x < W; x++) {
    const odd = (x + y) % 2, corridor = y >= L.corridorY;
    const fill = corridor || x < L.reviewX ? (odd ? C.tileA : C.tileB) : odd ? C.carpetA : C.carpetB;
    quad(c, [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)], fill);
  }
  c.strokeStyle = C.line;
  c.lineWidth = 1;
  c.beginPath();
  for (let x = 1; x < W; x++) { c.moveTo(...at(x, 0)); c.lineTo(...at(x, D)); }
  for (let y = 1; y < D; y++) { c.moveTo(...at(0, y)); c.lineTo(...at(W, y)); }
  c.stroke();
  // Between the desks: wooden planks along the room, with staggered ends.
  const right = R.x + R.width;
  for (let row = 0; row < R.depth * 2; row++) {
    const y = row / 2, shift = (row * 1.7) % 3;
    for (let x = R.x - shift, n = row; x < right; x += 3, n++) {
      const a = Math.max(R.x, x), b = Math.min(right, x + 3);
      if (b > a) quad(c, [at(a, y), at(b, y), at(b, y + 0.5), at(a, y + 0.5)], C.plank[(n * 7 + row * 3) % C.plank.length] ?? C.plank[0]!);
    }
  }
  c.strokeStyle = C.seam;
  c.beginPath();
  for (let row = 0; row <= R.depth * 2; row++) {
    const y = row / 2, shift = (row * 1.7) % 3;
    c.moveTo(...at(R.x, y)); c.lineTo(...at(right, y));
    if (row < R.depth * 2) for (let x = R.x - shift + 3; x < right; x += 3) if (x > R.x) { c.moveTo(...at(x, y)); c.lineTo(...at(x, y + 0.5)); }
  }
  c.stroke();
  quad(c, [at(L.doorX, L.corridorY), at(L.doorX + 2, L.corridorY), at(L.doorX + 2, L.corridorY + 1), at(L.doorX, L.corridorY + 1)], "rgba(255,122,61,0.35)");
  // Sunlight on the floor, only where a window is: the back wall's in the lobby and behind the desks, and the one in the left wall by the corridor.
  for (const [a, b] of [[0.5, 1.8], [2.1, 3.5]] as const) quad(c, [at(a, 0.15), at(b, 0.15), at(b + 0.4, 2.5), at(a + 0.4, 2.5)], C.sun);
  for (const [a, b] of roomWindows(L)) quad(c, [at(a, 0.15), at(b, 0.15), at(b + 0.4, 2.2), at(a + 0.4, 2.2)], C.sun);
  const sy = L.corridorY + 0.35;
  quad(c, [at(0.15, sy), at(0.15, sy + 1.3), at(2.4, sy + 2.1), at(2.4, sy + 0.8)], C.sun);
  // The two back walls.
  quad(c, [at(0, 0), at(0, D), at(0, D, wall), at(0, 0, wall)], C.wallLeft);
  quad(c, [at(0, 0), at(W, 0), at(W, 0, wall), at(0, 0, wall)], C.wallBack);
  quad(c, [at(0, 0, wall), at(0, D, wall), at(-0.25, D, wall), at(-0.25, -0.25, wall), at(0, -0.25, wall)], C.wallTop);
  quad(c, [at(0, 0, wall), at(W, 0, wall), at(W, -0.25, wall), at(-0.25, -0.25, wall)], C.wallTop);
  quad(c, [at(0, 0), at(0, D), at(0, D, 7), at(0, 0, 7)], C.wallBase);
  quad(c, [at(0, 0), at(W, 0), at(W, 0, 7), at(0, 0, 7)], C.wallBase);
  for (const x of [R.x, L.reviewX]) quad(c, [at(x - 0.06, 0), at(x + 0.06, 0), at(x + 0.06, 0, wall), at(x - 0.06, 0, wall)], C.joint);
  // Windows in the lobby's back wall, and in the left wall by the corridor.
  for (const [a, b] of [[0.5, 1.8], [2.1, 3.5]] as const) {
    windowOn(c, [at(a, 0, 26), at(b, 0, 26), at(b, 0, wall - 14), at(a, 0, wall - 14)], [at(a + 0.08, 0, 30), at(b - 0.08, 0, 30), at(b - 0.08, 0, wall - 18), at(a + 0.08, 0, wall - 18)],
      [0.15, 0.45, 0.7, 0.95].map((t, i) => [at(a + t, 0, 26), at(a + t + 0.28, 0, 26), at(a + t + 0.28, 0, 50 + (i % 3) * 12), at(a + t, 0, 50 + (i % 3) * 12)]));
  }
  const wy = L.corridorY + 0.35;
  windowOn(c, [at(0, wy, 26), at(0, wy + 1.3, 26), at(0, wy + 1.3, wall - 14), at(0, wy, wall - 14)], [at(0, wy + 0.08, 30), at(0, wy + 1.22, 30), at(0, wy + 1.22, wall - 18), at(0, wy + 0.08, wall - 18)],
    [0.2, 0.55, 0.9].map((t, i) => [at(0, wy + t, 26), at(0, wy + t + 0.28, 26), at(0, wy + t + 0.28, 48 + (i % 2) * 14), at(0, wy + t, 48 + (i % 2) * 14)]));
  // The way in, and the queue's sign.
  sprites.draw(c, "door", at(0, 1.7));
  plate(c, at(0, 5.4, wall - 34), "QUEUE", -0.5, { fill: C.paper, ink: C.ink });
  // The fenced room's own windows, along the wall behind the desks.
  for (const [a, b] of roomWindows(L)) {
    windowOn(c, [at(a, 0, 26), at(b, 0, 26), at(b, 0, wall - 14), at(a, 0, wall - 14)], [at(a + 0.08, 0, 30), at(b - 0.08, 0, 30), at(b - 0.08, 0, wall - 18), at(a + 0.08, 0, wall - 18)],
      Array.from({ length: Math.floor((b - a - 0.3) / 0.3) }, (_, i) => [at(a + 0.15 + i * 0.3, 0, 26), at(a + 0.43 + i * 0.3, 0, 26), at(a + 0.43 + i * 0.3, 0, 46 + ((i * 5) % 3) * 12), at(a + 0.15 + i * 0.3, 0, 46 + ((i * 5) % 3) * 12)]));
    // A sill, and a bar across the pane.
    quad(c, [at(a, 0, (26 + wall - 14) / 2 - 1), at(b, 0, (26 + wall - 14) / 2 - 1), at(b, 0, (26 + wall - 14) / 2 + 1), at(a, 0, (26 + wall - 14) / 2 + 1)], C.frame);
    quad(c, [at(a - 0.05, 0, 23), at(b + 0.05, 0, 23), at(b + 0.05, 0.14, 23), at(a - 0.05, 0.14, 23)], C.wallTop);
  }
  plate(c, at(L.doorX + 1.6, 0, wall - 8), "EGRESS", 0.5, { fill: "#2a2e3d", ink: C.paper });
  // A whiteboard under the sign: three columns of notes, and a tray with pens.
  const bx = L.doorX + 1.65, bw = 2.6, low = 26, high = 61;
  const on = (t: number, z: number): XY => at(bx + bw * t, 0, z);
  quad(c, [on(-0.02, low - 2), on(1.02, low - 2), on(1.02, high + 2), on(-0.02, high + 2)], C.ink);
  quad(c, [on(0, low), on(1, low), on(1, high), on(0, high)], C.frame);
  quad(c, [on(0.025, low + 2.5), on(0.975, low + 2.5), on(0.975, high - 2.5), on(0.025, high - 2.5)], "#fbfcff");
  for (const t of [0.35, 0.66]) quad(c, [on(t - 0.004, low + 5), on(t + 0.004, low + 5), on(t + 0.004, high - 5), on(t - 0.004, high - 5)], C.joint);
  [0.06, 0.39, 0.7].forEach((t, i) => quad(c, [on(t, high - 8), on(t + 0.2, high - 8), on(t + 0.2, high - 6.5), on(t, high - 6.5)], [C.bad, C.accent, RING.pr_open ?? C.grey][i] ?? C.grey));
  const notes: Array<[number, number, string]> = [[0.06, 42, "#ffd866"], [0.2, 42, "#ff9ec4"], [0.06, 31, "#8fd3ff"], [0.39, 42, "#ffd866"], [0.39, 31, "#b5e48c"], [0.7, 42, "#b5e48c"], [0.84, 42, "#8fd3ff"], [0.7, 31, "#ffd866"]];
  for (const [t, z, colour] of notes) {
    quad(c, [on(t, z), on(t + 0.11, z), on(t + 0.11, z + 8), on(t, z + 8)], colour);
    quad(c, [on(t + 0.02, z + 4.5), on(t + 0.09, z + 4.5), on(t + 0.09, z + 5.5), on(t + 0.02, z + 5.5)], "rgba(25,25,46,0.45)");
  }
  quad(c, [at(bx + bw * 0.2, 0, low - 1), at(bx + bw * 0.8, 0, low - 1), at(bx + bw * 0.8, 0.12, low - 1), at(bx + bw * 0.2, 0.12, low - 1)], C.wallTop);
  [C.bad, RING.running ?? C.grey, C.ink].forEach((colour, i) => quad(c, [at(bx + bw * (0.3 + i * 0.13), 0.04, low), at(bx + bw * (0.39 + i * 0.13), 0.04, low), at(bx + bw * (0.39 + i * 0.13), 0.08, low), at(bx + bw * (0.3 + i * 0.13), 0.08, low)], colour));
  // Review: how full it is, and the shelf of merged work.
  const full = scene.inReview >= scene.reviewSpots;
  plate(c, at(L.reviewX + 0.5, 0, wall - 22), `REVIEW ${scene.inReview}/${scene.reviewSpots}`, 0.5, { fill: full ? C.bad : C.paper, ink: full ? C.paper : C.ink });
  quad(c, [at(L.reviewX + 0.6, 0, 40), at(L.reviewX + 3.6, 0, 40), at(L.reviewX + 3.6, 0, 45), at(L.reviewX + 0.6, 0, 45)], C.woodDark);
  quad(c, [at(L.reviewX + 0.6, 0, 45), at(L.reviewX + 3.6, 0, 45), at(L.reviewX + 3.6, 0.3, 45), at(L.reviewX + 0.6, 0.3, 45)], C.wood);
  for (let i = 0; i < Math.min(scene.merged, 5); i++) sprites.draw(c, "trophy", at(L.reviewX + 0.95 + i * 0.6, 0.15, 45));
}

/** One panel of the glass around the desks. The orange rail on top marks it as the fence. */
function glass(c: Ctx, scene: OfficeScene, a: Point, b: Point) {
  const { at } = scene.screen, H = 52;
  quad(c, [at(a.x, a.y), at(b.x, b.y), at(b.x, b.y, 4), at(a.x, a.y, 4)], C.metal);
  quad(c, [at(a.x, a.y, 4), at(b.x, b.y, 4), at(b.x, b.y, H), at(a.x, a.y, H)], C.glass);
  const mix = (t: number, z: number): XY => at(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, z);
  quad(c, [mix(0.25, 8), mix(0.4, 8), mix(0.75, H - 4), mix(0.6, H - 4)], C.shine);
  quad(c, [at(a.x, a.y, H - 1.5), at(b.x, b.y, H - 1.5), at(b.x, b.y, H), at(a.x, a.y, H)], "rgba(255,255,255,0.8)");
  quad(c, [at(a.x, a.y, H), at(b.x, b.y, H), at(b.x, b.y, H + 2), at(a.x, a.y, H + 2)], C.railLow);
  quad(c, [at(a.x, a.y, H + 2), at(b.x, b.y, H + 2), at(b.x, b.y, H + 5), at(a.x, a.y, H + 5)], C.rail);
  quad(c, [at(a.x, a.y, H + 5), at(b.x, b.y, H + 5), at(b.x, b.y, H + 6.5), at(a.x, a.y, H + 6.5)], C.railHi);
  const [px, py] = at(a.x, a.y, H);
  c.fillStyle = C.metal;
  c.fillRect(px - 1.5, py, 3, H);
  c.fillStyle = "rgba(255,255,255,0.55)";
  c.fillRect(px - 1.5, py, 1, H);
}

function ring(c: Ctx, [x, y]: XY, colour: string, wide = 1) {
  c.beginPath();
  c.ellipse(x, y, 21 * wide, 10.5 * wide, 0, 0, Math.PI * 2);
  c.fillStyle = "rgba(20,22,32,0.18)";
  c.fill();
  c.lineWidth = 4.5;
  c.strokeStyle = colour;
  c.stroke();
  c.beginPath();
  c.ellipse(x, y, 21 * wide - 3.5, 10.5 * wide - 3, 0, 0, Math.PI * 2);
  c.lineWidth = 1.5;
  c.strokeStyle = "rgba(255,255,255,0.9)";
  c.stroke();
}

/** A soft shadow where furniture meets the floor. */
function shadow(c: Ctx, [x, y]: XY, wide: number) {
  c.beginPath();
  c.ellipse(x, y, wide, wide * 0.5, 0, 0, Math.PI * 2);
  c.fillStyle = C.shade;
  c.fill();
}

type Bubble = "dots" | "wait" | "sleep" | "bad" | "ended";
function bubble(c: Ctx, [x, y]: XY, kind: Bubble, f: number) {
  const w = 28, h = 22, left = x - w / 2, top = y - h - 8;
  const fill = kind === "bad" ? C.bad : kind === "ended" ? C.grey : C.paper;
  c.beginPath();
  c.roundRect(left, top, w, h, 8);
  c.moveTo(x - 5, top + h - 1);
  c.lineTo(x, top + h + 7);
  c.lineTo(x + 5, top + h - 1);
  c.fillStyle = fill;
  c.strokeStyle = C.ink;
  c.lineWidth = 3;
  c.stroke();
  c.fill();
  c.fillStyle = kind === "bad" || kind === "ended" ? C.paper : C.ink;
  c.textAlign = "center";
  c.textBaseline = "middle";
  if (kind === "dots") {
    for (let i = 0; i < 3; i++) { c.globalAlpha = f % 3 === i ? 1 : 0.35; c.beginPath(); c.arc(x - 7 + i * 7, top + h / 2, 2.4, 0, Math.PI * 2); c.fill(); }
    c.globalAlpha = 1;
  } else if (kind === "ended") {
    // Ended without a merge: a bar, not a square that reads as a stop button.
    c.fillRect(x - 7, top + h / 2 - 2, 14, 4);
  } else {
    c.font = `700 ${kind === "bad" ? 17 : 13}px ${FONT}`;
    c.fillText(kind === "bad" ? "!" : kind === "sleep" ? (f % 8 < 4 ? "z z" : " zz") : "· · ·", x, top + h / 2 + 1);
  }
  c.textAlign = "start";
}

let dark: { key: string; canvas: HTMLCanvasElement } | undefined;
/** The lights-off layer for a paused factory: dark, with a pool of light at each lamp. */
function darkness(width: number, height: number, lamps: XY[]): HTMLCanvasElement {
  const key = `${width}x${height}:${lamps.join(";")}`;
  if (dark?.key === key) return dark.canvas;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const c = canvas.getContext("2d");
  if (c) {
    c.fillStyle = "rgba(9,11,26,0.5)";
    c.fillRect(0, 0, width, height);
    c.globalCompositeOperation = "destination-out";
    for (const [x, y] of lamps) {
      const glow = c.createRadialGradient(x, y, 20, x, y, 110);
      glow.addColorStop(0, "rgba(0,0,0,1)");
      glow.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = glow;
      c.fillRect(x - 110, y - 110, 220, 220);
    }
  }
  dark = { key, canvas };
  return canvas;
}

const POSE: Record<GoalStatus, "wait" | "paper" | "failed" | "ended"> = { queued: "wait", running: "wait", waiting: "wait", pr_open: "paper", failed: "failed", stopped: "ended", abandoned: "ended", no_changes: "ended", merged: "paper", drafted: "paper" };

/** Draws one frame, in the screen's own pixels (the view scales the canvas). `f` counts frames, and is what moves. */
export function drawOffice(c: Ctx, scene: OfficeScene, sprites: Sprites, f: number) {
  const L = scene.layout, { at, width, height } = scene.screen;
  c.clearRect(0, 0, width, height);
  room(c, scene, sprites);
  const shut = scene.paused || scene.held;
  const seated = new Map<number, Actor>();
  for (const actor of scene.actors) if (actor.desk !== undefined) seated.set(actor.desk, actor);
  // Back to front: what stands further forward is drawn over what stands behind it.
  const things: Array<{ depth: number; draw: () => void }> = [];
  const add = (x: number, y: number, draw: () => void) => things.push({ depth: x + y, draw });
  const R = L.room, front = L.corridorY;
  for (let y = 0; y < R.depth; y++) {
    add(R.x, y + 0.5, () => glass(c, scene, { x: R.x, y }, { x: R.x, y: y + 1 }));
    add(L.reviewX, y + 0.5, () => glass(c, scene, { x: L.reviewX, y }, { x: L.reviewX, y: y + 1 }));
  }
  for (let x = R.x; x < L.reviewX; x++) if (x < L.doorX || x >= L.doorX + 2) add(x + 0.5, front, () => glass(c, scene, { x, y: front }, { x: x + 1, y: front }));
  if (shut) add(L.doorX + 1, front, () => {
    quad(c, [at(L.doorX, front), at(L.doorX + 2, front), at(L.doorX + 2, front, 58), at(L.doorX, front, 58)], "rgba(150,205,232,0.5)");
    quad(c, [at(L.doorX, front, 56), at(L.doorX + 2, front, 56), at(L.doorX + 2, front, 60), at(L.doorX, front, 60)], C.metal);
    quad(c, [at(L.doorX + 0.97, front), at(L.doorX + 1.03, front), at(L.doorX + 1.03, front, 56), at(L.doorX + 0.97, front, 56)], C.metal);
  });
  // The sofa is long and stands against the wall: only what is beyond its far end can be behind it, so it is drawn early.
  add(0.2, 3.3, () => { shadow(c, at(0.85, 5.1), 44); sprites.draw(c, "sofa", at(0.75, 5)); });
  for (const [x, y] of [[3.4, 0.6], [L.width - 0.6, L.corridorY - 0.6], [0.6, L.depth - 0.6]] as const) add(x, y, () => { shadow(c, at(x, y), 16); sprites.draw(c, "plant", at(x, y)); });
  add(L.coffee.x + 1, 0.6, () => { shadow(c, at(L.coffee.x + 1, 0.75), 38); sprites.draw(c, "coffee", at(L.coffee.x + 1, 0.6)); });
  scene.idle.forEach((spot, i) => add(spot.x, spot.y, () => {
    ring(c, at(spot.x, spot.y), RING.idle ?? C.grey);
    sprites.draw(c, `mug${(i * 2 + 1) % 6}` as SpriteName, at(spot.x, spot.y));
  }));
  L.desks.forEach((desk, i) => {
    const sitter = seated.get(i), centre: XY = at(desk.x + 1, desk.y + 0.5);
    add(desk.x + 1, desk.y + 0.5, () => {
      shadow(c, [centre[0], centre[1] + 4], 38);
      if (sitter) ring(c, at(desk.x + 1.9, desk.y + 1.15), RING.running ?? C.grey, 0.8);
      sprites.draw(c, sitter ? (`typing${sitter.skin}` as SpriteName) : "desk", centre);
      // The desk's number, on a plate at its front.
      c.save();
      c.transform(1, 0.5, 0, 1, ...at(desk.x + 0.7, desk.y + 1, 15));
      c.fillStyle = C.ink;
      c.fillRect(-2, -2, 22, 26);
      c.fillStyle = C.paper;
      c.fillRect(0, 0, 18, 20);
      c.fillStyle = C.ink;
      c.font = `700 15px ${FONT}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(String(i + 1), 9, 10.5);
      c.restore();
      c.textAlign = "start";
      if (sitter) bubble(c, at(desk.x + 1, desk.y - 0.35, sprites.seatedHead), "dots", f);
    });
  });
  for (const actor of scene.actors) {
    if (actor.desk !== undefined) continue;
    const { x, y, status, heading } = actor;
    // Someone at their review desk is drawn with it, below.
    if (status === "pr_open" && !actor.walking && L.review.some((spot) => spot.x === x && spot.y === y)) continue;
    add(x, y, () => {
      const feet = at(x, y);
      ring(c, feet, RING[status] ?? C.grey);
      if (actor.walking && heading) {
        // Two frames of a stride, seen from the front or from behind; the sheets face left.
        sprites.draw(c, `walk${heading.away ? "back" : "front"}${f % 4 < 2 ? "A" : "B"}${actor.skin}` as SpriteName, feet, 1, heading.right);
        return;
      }
      sprites.draw(c, `${POSE[status]}${actor.skin}` as SpriteName, feet);
      if (actor.walking) return;
      const head = at(x, y, sprites.head);
      if (status === "queued" || status === "waiting") bubble(c, head, scene.paused && status === "queued" ? "sleep" : "wait", f);
      else if (status === "failed") bubble(c, head, "bad", f);
      else if (status !== "pr_open" && status !== "running") bubble(c, head, "ended", f);
    });
  }
  // Review desks: one per pull request the factory lets wait. Its owner stands in front of it with the pull request; a free one is empty.
  L.review.forEach((spot) => {
    const owner = scene.actors.find((actor) => actor.status === "pr_open" && !actor.walking && actor.x === spot.x && actor.y === spot.y);
    // Smaller than a session's desk, so the row behind does not hide who stands here.
    add(spot.x, spot.y - 0.9, () => { shadow(c, at(spot.x, spot.y - 0.8), 30); sprites.draw(c, "desk", at(spot.x, spot.y - 0.9), 0.8); });
    if (owner) add(spot.x, spot.y, () => {
      ring(c, at(spot.x, spot.y), RING.pr_open ?? C.grey);
      sprites.draw(c, `paper${owner.skin}` as SpriteName, at(spot.x, spot.y));
    });
  });
  things.sort((one, other) => one.depth - other.depth).forEach((thing) => thing.draw());
  if (scene.paused) {
    // A session that was already running finishes under its own lamp; a light stays on at the gap in the glass.
    const lamps: XY[] = [...[...seated.keys()].flatMap((i) => (L.desks[i] ? [at(L.desks[i].x + 1, L.desks[i].y + 0.3, 30)] : [])), at(L.doorX + 1, front + 0.4, 30)];
    c.save();
    c.globalCompositeOperation = "source-atop";
    c.drawImage(darkness(Math.ceil(width), Math.ceil(height), lamps), 0, 0);
    c.restore();
  }
  // Why the gap in the glass is shut, above it and over the dark so it can be read.
  if (shut) plate(c, at(L.doorX + 0.1, front, 92), scene.paused ? "PAUSED" : "HOLD", 0.5, { fill: scene.paused ? C.warn : C.paper, ink: C.ink, size: 13 });
  const selected = scene.actors.find((actor) => actor.id === scene.selectedId);
  if (selected) {
    const desk = selected.desk !== undefined ? L.desks[selected.desk] : undefined;
    const [x, y] = desk ? at(desk.x + 1, desk.y - 0.35, sprites.seatedHead + 44) : at(selected.x, selected.y, sprites.head + (selected.status === "pr_open" ? 14 : 44));
    const drop = f % 4 < 2 ? 0 : 3;
    c.beginPath();
    c.moveTo(x - 9, y - 12 + drop);
    c.lineTo(x + 9, y - 12 + drop);
    c.lineTo(x, y + drop);
    c.closePath();
    c.fillStyle = C.accent;
    c.strokeStyle = C.ink;
    c.lineWidth = 2;
    c.stroke();
    c.fill();
  }
}
