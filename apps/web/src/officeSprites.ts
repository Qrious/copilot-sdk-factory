import { ATLAS } from "./officeAtlas.ts";
import sheet from "./officeSprites.png";

// The Office view's people and furniture: one image (officeSprites.png, drawn
// by an image model and cut up; see docs/design.md) and where each sprite's
// foot is. The image is bundled with the board, like the fonts.

export type SpriteName = keyof typeof ATLAS;

/** The image is twice the size it is drawn at, so it stays sharp when the room is scaled up. */
const DENSITY = 2;

/** Which point of a sprite goes on the floor point it is drawn at, as a share of its width and height. */
const FOOT: Partial<Record<SpriteName, [number, number]>> = {
  desk: [0.52, 0.8],
  sofa: [0.5, 0.82],
  plant: [0.5, 0.9],
  coffee: [0.5, 0.86],
  trophy: [0.5, 0.92],
  door: [0.5, 0.96],
};
/**
 * The furniture was drawn a little flatter along the room and steeper across it than the floor's 2:1.
 * Leaning a sprite down to the right by this much per pixel puts its edges on the floor's lines; uprights stay upright.
 * The sofa stands along the other wall, so it leans the other way, for its long edge.
 */
const LEAN: Partial<Record<SpriteName, number>> = { desk: 0.1, coffee: 0.1, plant: 0.08, sofa: -0.11 };
const PERSON: [number, number] = [0.5, 0.97];
/** A desk with someone typing at it: the foot is the middle of the desk's floor. */
const TYPING: [number, number] = [0.52, 0.86];

export interface Sprites {
  ready: boolean;
  /** Draws a sprite with its foot on a point of the canvas. Nothing until the image has loaded. */
  draw: (context: CanvasRenderingContext2D, name: SpriteName, at: [number, number], scale?: number, mirror?: boolean) => void;
  /** How far above their feet a standing person's head ends, and a seated one's above the floor behind their desk. */
  head: number;
  seatedHead: number;
}

export function loadSprites(onReady: () => void): Sprites {
  const image = new Image();
  const sprites: Sprites = {
    ready: false,
    head: 74,
    seatedHead: 62,
    draw(context, name, [x, y], scale = 1, mirror = false) {
      if (!sprites.ready) return;
      const [sx, sy, sw, sh] = ATLAS[name];
      const [fx, fy] = FOOT[name] ?? (name.startsWith("typing") ? TYPING : PERSON);
      const w = (sw / DENSITY) * scale, h = (sh / DENSITY) * scale;
      const lean = name.startsWith("typing") ? LEAN.desk ?? 0 : LEAN[name] ?? 0;
      // About the foot: mirrored for the walking sprites, which face left, and leaned for furniture drawn at a flatter angle.
      context.save();
      context.transform(mirror ? -1 : 1, lean, 0, 1, x, y);
      context.drawImage(image, sx, sy, sw, sh, -w * fx, -h * fy, w, h);
      context.restore();
    },
  };
  image.onload = () => {
    sprites.ready = true;
    onReady();
  };
  image.src = sheet;
  return sprites;
}
