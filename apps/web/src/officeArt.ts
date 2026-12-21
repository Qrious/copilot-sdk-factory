import type { GoalStatus } from "@cf/shared/types";
import type { OfficeLayout, Point } from "./office.ts";

// The Office view's pixel art, drawn with rectangles on a small canvas that
// the view scales up. The palette is fixed: it does not follow light or dark
// mode, and sits on the card in both.

const P = {
  ink: "#1b1d26", wall: "#3a3f52", wallTop: "#565d76", wallLow: "#2a2e3d",
  tileA: "#8f97a8", tileB: "#868ea0", woodA: "#c9b79a", woodB: "#b8a585", carpetA: "#7d9a90", carpetB: "#73907f",
  desk: "#a56a3c", deskHi: "#c08650", deskLo: "#7b4a2a", paper: "#f4f1e6", grey: "#9aa1ad",
  accent: "#ff7a3d", run: "#6ea8ff", ok: "#56d391", bad: "#e5584f", badLow: "#7a2a26", warn: "#e8b84a", eye: "#cfe8ff",
};
type Skin = readonly [body: string, light: string];
const SKINS: readonly Skin[] = [["#4fa3a0", "#7cc7c2"], ["#8b78d6", "#b1a3ec"], ["#c9a46a", "#e2c796"], ["#c96f8e", "#e39ab3"], ["#7d8aa6", "#a9b4cc"], ["#7fa35a", "#a9c784"]];
const BROKER_SKIN: Skin = ["#4a5068", "#737b99"];
const IDLE_SKIN: Skin = ["#8d93a3", "#bcc2cf"];
const skin = (index: number): Skin => SKINS[index % SKINS.length] ?? BROKER_SKIN;

/** A goal's character as it is drawn this frame. */
export interface Actor extends Point {
  id: string;
  status: GoalStatus;
  skin: number;
  /** Sitting at this desk (it has arrived). */
  desk?: number;
  walking: boolean;
}

export interface OfficeScene {
  layout: OfficeLayout;
  actors: Actor[];
  paused: boolean;
  /** Queued goals are being held back (review is full, or another reason the factory gives). */
  held: boolean;
  inReview: number;
  reviewSpots: number;
  merged: number;
  /** The free desks' characters, at the coffee machine. */
  idle: Point[];
  selectedId?: string;
}

type Ctx = CanvasRenderingContext2D;
const R = (c: Ctx, x: number, y: number, w: number, h: number, colour: string) => {
  c.fillStyle = colour;
  c.fillRect(Math.round(x), Math.round(y), w, h);
};

// Three by five pixels a letter, row by row.
const FONT: Record<string, string> = { A: "010101111101101", B: "110101110101110", C: "011100100100011", D: "110101101101110", E: "111100110100111", G: "011100101101011", H: "101101111101101", I: "111010010010111", K: "101101110101101", L: "100100100100111", O: "111101101101111", P: "110101110100100", Q: "111101101111001", R: "110101110101101", S: "011100010001110", U: "101101101101111", V: "101101101101010", W: "101101111111101", Z: "111001010100111", 0: "111101101101111", 1: "010110010010111", 2: "110001010100111", 3: "110001010001110", 4: "101101111001001", 5: "111100110001110", 6: "011100111101111", 7: "111001010010010", 8: "111101111101111", 9: "111101111001110", "/": "001001010100100" };

function text(c: Ctx, x: number, y: number, words: string, colour: string) {
  for (const letter of words) {
    const glyph = FONT[letter];
    if (glyph) for (let i = 0; i < 15; i++) if (glyph[i] === "1") R(c, x + (i % 3), y + Math.floor(i / 3), 1, 1, colour);
    x += 4;
  }
}

function sign(c: Ctx, x: number, y: number, words: string, background: string, colour: string): number {
  const width = words.length * 4 + 3;
  R(c, x - 1, y - 1, width + 2, 11, P.ink);
  R(c, x, y, width, 9, background);
  text(c, x + 2, y + 2, words, colour);
  return width;
}

function trophy(c: Ctx, x: number, y: number) {
  R(c, x, y, 6, 4, P.warn); R(c, x - 1, y + 1, 1, 2, P.warn); R(c, x + 6, y + 1, 1, 2, P.warn);
  R(c, x + 2, y + 4, 2, 3, P.warn); R(c, x + 1, y + 7, 4, 2, "#b98a2a"); R(c, x + 1, y, 1, 2, "#fff0b0");
}

function room(c: Ctx, scene: OfficeScene, f: number) {
  const L = scene.layout;
  const { room: fenced, wallY, doorX, reviewX } = L;
  R(c, 0, 0, L.width, L.height, P.ink);
  // Floors: tiles in the lobby and the corridor, wood between the desks, carpet in review.
  for (let y = 34; y < L.height; y += 12) for (let x = 0; x < L.width; x += 12) R(c, x, y, 12, 12, ((x + y - 34) / 12) % 2 ? P.tileA : P.tileB);
  R(c, fenced.x, fenced.y, fenced.width, fenced.height, P.woodA);
  for (let y = fenced.y; y < wallY; y += 8) {
    R(c, fenced.x, y + 7, fenced.width, 1, P.woodB);
    for (let x = fenced.x + ((y / 8) % 2 ? 14 : 34); x < fenced.x + fenced.width; x += 40) R(c, x, y, 1, 7, P.woodB);
  }
  R(c, reviewX, 34, L.width - reviewX, fenced.height + 12, P.carpetA);
  for (let y = 36; y < wallY + 12; y += 4) for (let x = reviewX + 2 + (y % 8 ? 2 : 0); x < L.width; x += 4) R(c, x, y, 1, 1, P.carpetB);
  // The back wall.
  R(c, 0, 0, L.width, 34, P.wall); R(c, 0, 0, L.width, 4, P.wallTop); R(c, 0, 31, L.width, 3, P.wallLow);
  // The lobby: the way in, the bench, a plant.
  R(c, 40, 6, 20, 28, P.ink); R(c, 41, 7, 18, 27, P.deskLo); R(c, 43, 9, 14, 10, P.desk); R(c, 43, 21, 14, 11, P.desk); R(c, 55, 20, 2, 2, P.warn);
  sign(c, 66, 12, "QUEUE", P.paper, P.ink);
  R(c, 4, 40, 6, wallY - 32, P.deskLo); R(c, 4, 40, 2, wallY - 32, P.desk);
  const py = wallY - 24;
  R(c, 84, py + 10, 10, 8, P.deskLo); R(c, 83, py + 9, 12, 2, P.desk); R(c, 86, py, 6, 10, "#5f9a5b"); R(c, 84, py + 3, 3, 4, "#7fb86f"); R(c, 91, py + 4, 3, 4, "#7fb86f"); R(c, 88, py - 3, 2, 4, "#7fb86f");
  // The egress hatch: the only way out of the fenced room, in its back wall.
  const hx = doorX - 14;
  R(c, hx, 6, 28, 22, P.ink); R(c, hx + 2, 8, 24, 18, "#22304a");
  R(c, hx + 5, 11, 3, 3, "#fff6c9"); R(c, hx + 18, 14, 2, 2, "#fff6c9"); R(c, hx + 12, 19, 1, 1, "#fff6c9");
  for (let x = hx + 7; x < hx + 26; x += 6) R(c, x, 8, 1, 18, P.grey);
  R(c, hx + 2, 16, 24, 1, P.grey);
  const anyRunning = scene.actors.some((a) => a.status === "running");
  R(c, hx + 29, 8, 3, 3, P.ink); R(c, hx + 30, 9, 1, 1, anyRunning && f % 6 < 4 ? P.ok : P.grey);
  sign(c, hx + 34, 12, "EGRESS", P.wallLow, P.paper);
  // Review: how full it is, and the shelf of merged work.
  const full = scene.inReview >= scene.reviewSpots;
  const width = sign(c, reviewX + 4, 12, `REVIEW ${scene.inReview}/${scene.reviewSpots}`, full ? P.bad : P.paper, full ? P.paper : P.ink);
  const shelf = reviewX + 8 + width;
  R(c, shelf, 23, L.width - shelf - 4, 2, P.deskLo); R(c, shelf, 22, L.width - shelf - 4, 1, P.desk);
  for (let i = 0; i < scene.merged && shelf + 3 + i * 9 + 8 < L.width - 4; i++) trophy(c, shelf + 3 + i * 9, 13);
  for (const spot of L.review) {
    for (let k = 0; k < 20; k += 4) { R(c, spot.x - 10 + k, spot.y + 18, 2, 1, P.paper); R(c, spot.x - 10 + k, spot.y + 25, 2, 1, P.paper); }
    R(c, spot.x - 10, spot.y + 18, 1, 8, P.paper); R(c, spot.x + 9, spot.y + 18, 1, 8, P.paper);
  }
  // The coffee corner: a counter with the machine and a stack of mugs.
  const kx = L.coffee.x;
  R(c, kx + 3, 34, 38, 16, P.ink); R(c, kx + 4, 35, 36, 6, P.desk); R(c, kx + 4, 35, 36, 1, P.deskHi); R(c, kx + 4, 41, 36, 8, P.deskLo);
  R(c, kx + 8, 21, 14, 17, P.ink); R(c, kx + 9, 22, 12, 15, P.wallLow); R(c, kx + 10, 23, 10, 4, P.grey); R(c, kx + 11, 24, 2, 2, f % 10 < 7 ? P.accent : P.warn);
  R(c, kx + 12, 29, 6, 5, P.ink); R(c, kx + 13, 33, 4, 3, P.paper);
  c.fillStyle = "rgba(244,241,230,0.7)";
  c.fillRect(kx + 14 + (f % 4 < 2 ? 0 : 1), 30 - (f % 3), 1, 1);
  for (let i = 0; i < 3; i++) { R(c, kx + 26 + i * 4, 32, 3, 4, P.paper); R(c, kx + 26 + i * 4, 32, 3, 1, P.grey); }
  // The fence around the desks, with its one door.
  const left = fenced.x - 8, right = fenced.x + fenced.width;
  R(c, left, 0, 8, wallY + 12, P.wallTop); R(c, left + 7, 34, 1, fenced.height, P.wallLow);
  R(c, right, 0, 8, wallY + 12, P.wallTop); R(c, right, 34, 1, fenced.height, P.wallLow);
  R(c, left, wallY, right + 8 - left, 4, P.wallTop); R(c, left, wallY + 4, right + 8 - left, 8, P.wall); R(c, left, wallY + 11, right + 8 - left, 1, P.wallLow);
  for (let y = 2; y < wallY; y += 4) { R(c, left + 3, y, 1, 1, P.accent); R(c, right + 3, y, 1, 1, P.accent); }
  for (let x = left + 3; x < right + 6; x += 4) R(c, x, wallY + 1, 1, 1, P.accent);
  R(c, doorX - 18, wallY, 36, 12, P.ink);
  if (scene.paused || scene.held) {
    R(c, doorX - 16, wallY, 32, 11, P.deskLo); R(c, doorX - 15, wallY + 1, 14, 9, P.desk); R(c, doorX + 1, wallY + 1, 14, 9, P.desk);
  } else {
    R(c, doorX - 16, wallY, 32, 12, P.woodB); R(c, doorX - 16, wallY, 2, 12, P.deskLo); R(c, doorX + 14, wallY, 2, 12, P.deskLo);
  }
  // The keys the broker holds.
  R(c, doorX + 60, wallY + 3, 20, 8, P.ink); R(c, doorX + 61, wallY + 4, 18, 6, P.wallLow);
  for (let i = 0; i < 3; i++) { R(c, doorX + 63 + i * 6, wallY + 5, 2, 2, P.warn); R(c, doorX + 64 + i * 6, wallY + 7, 1, 3, P.warn); }
}

function doorSign(c: Ctx, scene: OfficeScene) {
  if (!scene.paused && !scene.held) return;
  const words = scene.paused ? "PAUSED" : "HOLD";
  sign(c, Math.floor(scene.layout.doorX - (words.length * 4 + 3) / 2), scene.layout.wallY + 1, words, scene.paused ? P.warn : P.paper, P.ink);
}

type Eyes = "open" | "blink" | "flat" | "x" | "happy";
function robot(c: Ctx, cx: number, y: number, o: { skin: Skin; led: string; eyes: Eyes; legs?: boolean; cap?: boolean; stride?: number }) {
  const x = Math.round(cx) - 6, [body, light] = o.skin, legs = o.legs !== false;
  y = Math.round(y);
  R(c, x, y + 2, 12, legs ? 15 : 12, P.ink); R(c, x + 4, y - 1, 4, 4, P.ink); R(c, x - 1, y + 9, 14, 5, P.ink);
  R(c, x + 5, y, 2, 2, o.led); R(c, x + 5, y + 2, 2, 1, P.grey);
  R(c, x + 1, y + 3, 10, 7, light); R(c, x + 2, y + 4, 8, 5, P.ink);
  if (o.cap) { R(c, x + 1, y + 2, 10, 2, P.accent); R(c, x, y + 4, 12, 1, P.accent); }
  if (o.eyes === "x") {
    for (const ex of [3, 7]) { R(c, x + ex, y + 5, 1, 1, P.bad); R(c, x + ex + 1, y + 6, 1, 1, P.bad); R(c, x + ex + 1, y + 5, 1, 1, P.badLow); R(c, x + ex, y + 6, 1, 1, P.badLow); }
    R(c, x + 4, y + 8, 4, 1, P.bad);
  } else if (o.eyes === "flat" || o.eyes === "blink") {
    const colour = o.eyes === "flat" ? P.grey : P.eye;
    R(c, x + 3, y + 6, 2, 1, colour); R(c, x + 7, y + 6, 2, 1, colour);
  } else {
    R(c, x + 3, y + 5, 2, 2, P.eye); R(c, x + 7, y + 5, 2, 2, P.eye);
    if (o.eyes === "happy") R(c, x + 5, y + 7, 2, 1, P.eye);
  }
  R(c, x + 2, y + 10, 8, 4, body); R(c, x, y + 10, 2, 3, body); R(c, x + 10, y + 10, 2, 3, body); R(c, x + 5, y + 11, 2, 2, light);
  if (legs) {
    const s = o.stride ?? 0;
    R(c, x + 3, y + 14, 2, 2 - (s === 1 ? 1 : 0), P.wallLow); R(c, x + 7, y + 14, 2, 2 - (s === 2 ? 1 : 0), P.wallLow);
  }
}

function shadow(c: Ctx, cx: number, y: number) {
  c.fillStyle = "rgba(20,22,32,0.28)";
  c.fillRect(Math.round(cx) - 6, Math.round(y) + 16, 12, 2);
  c.fillRect(Math.round(cx) - 4, Math.round(y) + 18, 8, 1);
}

function desk(c: Ctx, at: Point, number: number, sitter: Actor | undefined, f: number) {
  const { x, y } = at;
  if (!sitter) { R(c, x - 6, y + 3, 12, 12, P.ink); R(c, x - 5, y + 4, 10, 10, P.wallTop); R(c, x - 3, y + 6, 6, 6, P.wall); }
  c.fillStyle = "rgba(20,22,32,0.25)";
  c.fillRect(x - 18, y + 30, 36, 2);
  R(c, x - 20, y + 13, 40, 17, P.ink);
  R(c, x - 19, y + 14, 38, 8, P.desk); R(c, x - 19, y + 14, 38, 1, P.deskHi); R(c, x - 19, y + 22, 38, 7, P.deskLo);
  R(c, x - 15, y + 29, 3, 2, P.ink); R(c, x + 12, y + 29, 3, 2, P.ink);
  const label = String(number);
  text(c, x + 1 - label.length * 2, y + 23, label, P.deskHi);
  if (sitter) {
    // An open laptop, hands that type, a mug that steams.
    R(c, x - 7, y + 8, 14, 9, P.ink); R(c, x - 6, y + 9, 12, 7, P.wall); R(c, x - 1, y + 12, 2, 2, P.accent);
    R(c, x - 6, y + 8, 12, 1, f % 4 === 3 ? "#a9cbff" : P.run);
    const light = skin(sitter.skin)[1], up = f % 2;
    R(c, x - 10, y + 15 - up, 2, 2, light); R(c, x + 8, y + 14 + up, 2, 2, light);
    R(c, x + 13, y + 15, 3, 3, P.paper); R(c, x + 16, y + 16, 1, 1, P.paper);
    c.fillStyle = "rgba(244,241,230,0.7)";
    c.fillRect(x + 14, y + 12 - (f % 3), 1, 1);
  } else {
    R(c, x - 6, y + 16, 12, 2, P.wallLow); R(c, x - 6, y + 16, 12, 1, P.wall);
  }
}

type Bubble = "dots" | "wait" | "sleep" | "bad" | "ended";
function bubble(c: Ctx, cx: number, y: number, kind: Bubble, f: number) {
  cx = Math.round(cx); y = Math.round(y);
  const x = cx - 5, by = y - 11, fill = kind === "bad" ? P.bad : kind === "ended" ? P.grey : P.paper;
  R(c, x - 1, by + 1, 13, 6, P.ink); R(c, x, by, 11, 8, P.ink); R(c, cx - 1, by + 8, 3, 2, P.ink);
  R(c, x, by + 1, 11, 6, fill); R(c, x + 1, by, 9, 8, fill); R(c, cx, by + 8, 1, 1, fill);
  if (kind === "dots") for (let i = 0; i < 3; i++) R(c, x + 2 + i * 3, by + 3, 2, 2, f % 3 === i ? P.ink : P.grey);
  if (kind === "sleep") { text(c, x + 2 + (f % 8 < 4 ? 0 : 1), by + 2, "Z", P.grey); R(c, x + 7, by + 2, 2, 1, P.grey); R(c, x + 8, by + 3, 1, 1, P.grey); R(c, x + 7, by + 4, 2, 1, P.grey); }
  if (kind === "wait") {
    // An hourglass.
    R(c, x + 3, by + 2, 5, 1, P.ink); R(c, x + 4, by + 3, 3, 1, P.ink); R(c, x + 5, by + 4, 1, 1, P.ink); R(c, x + 4, by + 5, 3, 1, P.ink); R(c, x + 3, by + 6, 5, 1, P.ink);
    R(c, x + 5, by + (f % 4 < 2 ? 3 : 5), 1, 1, P.warn);
  }
  if (kind === "bad") { R(c, x + 5, by + 1, 1, 4, P.paper); R(c, x + 5, by + 6, 1, 1, P.paper); }
  if (kind === "ended") R(c, x + 4, by + 2, 3, 4, P.paper);
}

function brackets(c: Ctx, cx: number, y: number, f: number) {
  cx = Math.round(cx); y = Math.round(y);
  const a = f % 4 < 2 ? 0 : 1, x0 = cx - 10 - a, y0 = y - 3 - a, x1 = cx + 9 + a, y1 = y + 18 + a;
  for (const [x, yy, dx, dy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]] as const) {
    R(c, Math.min(x, x + dx * 3), yy, 4, 1, P.accent); R(c, x, Math.min(yy, yy + dy * 3), 1, 4, P.accent);
  }
}

/** The lights-off layer for a paused factory: dark, dithered away around each lamp. */
function darkness(layout: OfficeLayout, lamps: Point[]): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = layout.width;
  canvas.height = layout.height;
  const c = canvas.getContext("2d");
  if (!c) return canvas;
  c.fillStyle = "rgba(9,11,24,0.66)";
  for (let y = 0; y < layout.height; y += 2) for (let x = 0; x < layout.width; x += 2) {
    let d = Infinity;
    for (const lamp of lamps) d = Math.min(d, Math.hypot(x - lamp.x, (y - lamp.y) * 1.25));
    if (d < 30) continue;
    if (d < 40 && ((x + y) / 2) % 2) continue;
    if (d < 48 && (x / 2) % 2 && (y / 2) % 2) continue;
    c.fillRect(x, y, 2, 2);
  }
  return canvas;
}

let dark: { key: string; canvas: HTMLCanvasElement } | undefined;

/** Draws one frame. `f` counts frames, and is what moves: typing hands, blinking, bubbles. */
export function drawOffice(c: Ctx, scene: OfficeScene, f: number) {
  const L = scene.layout;
  room(c, scene, f);
  const seated = new Map<number, Actor>();
  for (const actor of scene.actors) if (actor.desk !== undefined) seated.set(actor.desk, actor);
  const asleep = scene.paused || scene.held;
  // Back to front, so what stands lower on the floor is drawn over what stands behind it.
  const things: Array<{ y: number; draw: () => void }> = [];
  L.desks.forEach((at, i) => {
    const sitter = seated.get(i);
    things.push({ y: at.y, draw: () => {
      if (sitter) robot(c, at.x, at.y, { skin: skin(sitter.skin), led: f % 8 < 6 ? P.run : "#cfe0ff", eyes: (f + i * 5) % 23 === 0 ? "blink" : "open", legs: false });
      desk(c, at, i + 1, sitter, f);
      if (sitter) bubble(c, at.x, at.y, "dots", f);
    } });
  });
  for (const actor of scene.actors) {
    if (actor.desk !== undefined) continue;
    const { x, y, status } = actor, colours = skin(actor.skin), stride = actor.walking ? 1 + (f % 2) : 0;
    things.push({ y, draw: () => {
      shadow(c, x, y);
      if (status === "running") {
        robot(c, x, y, { skin: colours, led: P.run, eyes: "open", stride });
      } else if (status === "queued") {
        robot(c, x, y, { skin: colours, led: P.grey, eyes: asleep && !actor.walking ? "flat" : (f + Math.round(y)) % 19 === 0 ? "blink" : "open", stride });
        if (!actor.walking) bubble(c, x, y, asleep ? "sleep" : "wait", f);
      } else if (status === "pr_open") {
        const bob = actor.walking || (f + Math.round(y)) % 10 < 5 ? 0 : 1, px = Math.round(x), py = Math.round(y) + bob;
        robot(c, x, y, { skin: colours, led: P.ok, eyes: "happy", stride });
        R(c, px + 4, py + 8, 8, 9, P.ink); R(c, px + 5, py + 9, 6, 7, P.paper);
        R(c, px + 6, py + 11, 4, 1, P.grey); R(c, px + 6, py + 13, 3, 1, P.grey); R(c, px + 9, py + 14, 1, 1, P.ok);
      } else {
        const failed = status === "failed";
        robot(c, x, y, { skin: colours, led: failed ? (f % 4 < 2 ? P.bad : P.badLow) : P.grey, eyes: failed ? "x" : "flat", stride });
        if (!actor.walking) bubble(c, x, y, failed ? "bad" : "ended", f);
      }
    } });
  }
  scene.idle.forEach((at, i) => {
    things.push({ y: at.y, draw: () => {
      const sip = (f + i * 7) % 24 < 4 ? 1 : 0;
      shadow(c, at.x, at.y);
      robot(c, at.x, at.y, { skin: IDLE_SKIN, led: P.grey, eyes: (f + i * 11) % 17 === 0 ? "blink" : "happy" });
      R(c, at.x + 4, at.y + 9 - sip * 2, 5, 5, P.ink); R(c, at.x + 5, at.y + 10 - sip * 2, 3, 3, P.paper);
      c.fillStyle = "rgba(244,241,230,0.7)";
      if (!sip) c.fillRect(at.x + 6, at.y + 7 - ((f + i) % 3), 1, 1);
    } });
  });
  const b = L.broker;
  things.push({ y: b.y, draw: () => {
    robot(c, b.x, b.y, { skin: BROKER_SKIN, led: P.accent, eyes: f % 29 === 0 ? "blink" : "open", cap: true, legs: false });
    R(c, b.x - 21, b.y + 12, 42, 18, P.ink);
    R(c, b.x - 20, b.y + 13, 40, 5, P.desk); R(c, b.x - 20, b.y + 13, 40, 1, P.deskHi); R(c, b.x - 20, b.y + 18, 40, 11, P.deskLo);
    sign(c, b.x - 13, b.y + 19, "BROKER", P.accent, P.ink);
  } });
  things.sort((one, other) => one.y - other.y).forEach((thing) => thing.draw());
  if (scene.paused) {
    // A session that was already running finishes under its own lamp; the broker keeps a light on.
    const lamps = [...[...seated.keys()].flatMap((i) => (L.desks[i] ? [{ x: L.desks[i].x, y: L.desks[i].y + 10 }] : [])), { x: b.x, y: b.y + 10 }];
    const key = `${L.width}x${L.height}:${lamps.map((lamp) => `${lamp.x},${lamp.y}`).join(";")}`;
    if (dark?.key !== key) dark = { key, canvas: darkness(L, lamps) };
    c.drawImage(dark.canvas, 0, 0);
  }
  doorSign(c, scene);
  const selected = scene.actors.find((actor) => actor.id === scene.selectedId);
  if (selected) {
    const at = selected.desk !== undefined ? L.desks[selected.desk] : undefined;
    brackets(c, at?.x ?? selected.x, at?.y ?? selected.y, f);
  }
}
