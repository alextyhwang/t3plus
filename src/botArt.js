import { BOT_COLORS, BOT_SHAPES, BOT_SKINS } from "./config.js";
import { bayerThreshold } from "./ditherMath.js";

// Bot avatar art: 24x24 pixel-art faces, built as SVG sprite sheets and cached
// per (color, shape, mood). The body is an ordered-dither gradient: every
// pixel is exactly one of the color's three stops, and a 16x16 Bayer
// threshold decides which (the same technique as the background). Two white
// pixel eyes sit at the shape's visual center and change with the bot's mood.
//
// Animated moods are horizontal sprite sheets. In the browser they also come
// as an animated PNG with the same frames and timing, which Chrome plays off
// the main thread (apng.js); CSS steps through the sheet's frames only
// without one (content.css, @keyframes t3plus-bot-sprite). Static moods are
// one frame.

export const BOT_GRID = 24;

const BASE_LIGHT = [0.3, 0.26];

/** The working face's script: [eyes, dx, dy, frames held], 150ms a frame. */
const WORKING_SCRIPT = [
  ["focus", -1, 0, 3], // start of a line
  ["focus", 0, 0, 3],
  ["focus", 1, 0, 4], // end of the line
  ["focus", -1, 0, 3], // sweep back to the next line
  ["focus", 0, 0, 3],
  ["closed", 0, 0, 1], // blink
  ["focus", 1, -1, 4], // glance up and aside: thinking it over
  ["focus", 0, 0, 3],
];
const WORKING_STEPS = WORKING_SCRIPT.flatMap(([eyes, dx, dy, hold]) => Array.from({ length: hold }, () => ({ eyes, dx, dy })));

function workingFrames() {
  const n = WORKING_STEPS.length;
  // One slow breath per loop: the ramp brightens a touch and settles back.
  return WORKING_STEPS.map((step, f) => ({ ...step, boost: 0.035 * (0.5 - 0.5 * Math.cos((2 * Math.PI * f) / n)) }));
}

/**
 * Frames per mood. light: highlight position (0..1); eyes: glyph; dx/dy: eye
 * offset in cells; phase: shifts the dither threshold (makes the pixels
 * shimmer between frames); boost: brightens the ramp (a pulse).
 */
const MOODS = {
  awake: { duration: 0, frames: [{ eyes: "open" }] },
  idle: { duration: 0, frames: [{ eyes: "open", boost: -0.12 }] },
  waiting: { duration: 0, frames: [{ eyes: "lidded", dx: 1 }] },
  done: { duration: 0, frames: [{ eyes: "happy", boost: 0.08 }] },
  failed: { duration: 0, frames: [{ eyes: "x", boost: -0.22 }] },
  // Busy: the bot reads. The light stays put; the eyes squint a little and
  // scan a line left to right in short hops, sweep back, read on, blink, then
  // glance up as if thinking it over. The body breathes (a slow, faint boost).
  working: { duration: (WORKING_STEPS.length * 150) / 1000, frames: workingFrames() },
  // Needs you: wide eyes that hop, a soft pulse, and a quick blink.
  attention: {
    duration: 1.4,
    frames: [0, 1, 2, 3, 4, 5, 6, 7].map((f) => ({
      eyes: f === 5 ? "closed" : "wide",
      dy: f === 1 || f === 2 ? -1 : 0,
      boost: f < 3 ? 0.14 : 0,
    })),
  },
};

/** Stop index (0 light, 1 mid, 2 dark) for pixel x,y of a frame. Exported for tests. */
export function ditherIndex(x, y, { light = BASE_LIGHT, phase = 0, boost = 0, grid = BOT_GRID, reach = 0.95 } = {}) {
  const cx = (x + 0.5) / grid - light[0];
  const cy = (y + 0.5) / grid - light[1];
  const t = Math.max(0, Math.min(1, Math.hypot(cx, cy) / reach - boost));
  const v = t * 2; // two bands: light->mid, mid->dark
  const band = Math.min(1, Math.floor(v));
  return v - band > bayerThreshold(x + phase, y + phase * 2) ? band + 1 : band;
}

// Eye boxes per shape on the 24-grid: [left x, right x, top y, width, height].
// Triangles and stars carry their visual center lower / tighter.
const EYES = {
  circle: [7, 14, 9, 3, 5],
  square: [7, 14, 9, 3, 5],
  hexagon: [7, 14, 9, 3, 5],
  diamond: [7, 14, 9, 3, 5],
  triangle: [8, 13, 13, 3, 5],
  star: [9, 13, 10, 2, 4],
  football: [11, 16, 12, 3, 5], // on the open lower-right side, clear of the diagonal laces
  basketball: [7, 15, 9, 3, 5], // one pixel wider apart: the vertical seam runs between them
};

/**
 * Fixed markings of the ball shapes (BOT_SKINS), drawn over the dither and
 * under the eyes: "x,y" -> layer (2 = dark stop, 3 = white). Exported for tests.
 */
export function skinMarks(shape) {
  const marks = new Map();
  const put = (x, y, layer) => {
    if (x >= 0 && x < BOT_GRID && y >= 0 && y < BOT_GRID) marks.set(`${x},${y}`, layer);
  };
  if (shape === "football") {
    // Laces on the diagonal ball: one stitch line along the long axis, set off
    // toward the upper-left side, with four cross stitches across it.
    for (let t = -4; t <= 4; t += 1) {
      put(8 + t, 8 - t, 3);
      if (t > -4) put(8 + t, 9 - t, 3); // thicken the diagonal so it reads at 32px
    }
    for (const t of [-3, -1, 1, 3]) {
      put(7 + t, 7 - t, 3);
      put(10 + t, 10 - t, 3);
    }
  } else if (shape === "basketball") {
    // Seams: a vertical seam between the eyes, an equator curved like a
    // smile below them, and the two curved side seams.
    for (let y = 0; y < BOT_GRID; y += 1) put(12, y, 2);
    for (let x = 0; x < BOT_GRID; x += 1) put(x, Math.round(13.5 + 3.5 * (1 - ((x - 12) / 12) ** 2)), 2);
    for (let y = 0; y < BOT_GRID; y += 1) {
      const bow = Math.round(0.5 + 2.5 * Math.sin((Math.PI * (y + 0.5)) / BOT_GRID));
      put(bow, y, 2);
      put(24 - bow, y, 2);
    }
  }
  return marks;
}

/** Cells of one eye, relative to its box, for a glyph. */
function eyeGlyph(glyph, w, h) {
  const cells = [];
  const pill = (top, rows, cutTop = true) => {
    for (let dy = 0; dy < rows; dy += 1) {
      for (let dx = 0; dx < w; dx += 1) {
        const edgeRow = (cutTop && dy === 0) || dy === rows - 1;
        if (w >= 3 && edgeRow && (dx === 0 || dx === w - 1)) continue;
        cells.push([dx, top + dy]);
      }
    }
  };
  switch (glyph) {
    case "closed":
      for (let dx = 0; dx < w; dx += 1) cells.push([dx, h - 2]);
      break;
    case "focus": // a slight squint: the top lid one row lower than open
      pill(1, h - 1, false);
      break;
    case "lidded": // half-closed, looking sideways: flat top lid
      pill(2, h - 2, false);
      break;
    case "wide":
      pill(-1, h + 1);
      break;
    case "happy": // ^ ^
      cells.push([0, 2], [0, 3], [1, 1], [w - 1, 2], [w - 1, 3]);
      break;
    case "x":
      cells.push([0, 1], [2, 1], [1, 2], [0, 3], [2, 3]);
      break;
    default:
      pill(0, h);
  }
  return cells;
}

/** Cells of both eyes as "x,y" strings for a frame. */
export function eyeCells(shape, frame = { eyes: "open" }, box = EYES[shape] ?? EYES.circle) {
  const [lx, rx, top, w, h] = box;
  const dx = frame.dx ?? 0;
  const dy = frame.dy ?? 0;
  const cells = new Set();
  for (const x0 of [lx, rx]) {
    for (const [cx, cy] of eyeGlyph(frame.eyes ?? "open", w, h)) cells.add(`${x0 + cx + dx},${top + cy + dy}`);
  }
  return cells;
}

/** Cells touching an eye (4-neighbourhood) that are not part of it. */
export function eyeOutline(eyes) {
  const out = new Set();
  for (const cell of eyes) {
    const [x, y] = cell.split(",").map(Number);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const next = `${x + dx},${y + dy}`;
      if (!eyes.has(next)) out.add(next);
    }
  }
  return out;
}

/**
 * The SVG fallback for a sprite sheet (no PNG encoder: Node tests, or an
 * encoder failure): one path per palette entry below 4, with each frame's
 * horizontal runs merged ("M x y h n v1 h-n z"). Built from the pixels only
 * when it is used.
 */
function sheetSvgUrl(pixels, width, grid, frameCount, fills) {
  const body = [0, 1, 2, 3]
    .map((index) => {
      let d = "";
      for (let f = 0; f < frameCount; f += 1) {
        const left = f * grid;
        for (let y = 0; y < grid; y += 1) {
          const row = y * width + left;
          for (let x = 0; x < grid; ) {
            if (pixels[row + x] !== index) {
              x += 1;
              continue;
            }
            let end = x;
            while (end + 1 < grid && pixels[row + end + 1] === index) end += 1;
            d += `M${x + left} ${y}h${end - x + 1}v1h-${end - x + 1}z`;
            x = end + 1;
          }
        }
      }
      return d ? `<path fill="${fills[index]}" d="${d}"/>` : "";
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${grid}" shape-rendering="crispEdges">${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const cache = new Map();

// In the browser the sprites are encoded as tiny PNGs (about 1-2 KB, against
// up to ~40 KB of per-pixel SVG paths for an 8-frame animation): the content
// script registers a canvas encoder here. Without one (Node tests) the SVG
// is used. The encoder gets one palette index per pixel, the palette and the
// frame timing, and returns the sheet's data URL, or { sheet, motion } with
// the animated PNG as `motion`.
let pixelEncoder = null;
export function setBotArtEncoder(encode) {
  pixelEncoder = typeof encode === "function" ? encode : null;
  cache.clear();
}

export function botShapeHasOwnColors(shape) {
  return Object.hasOwn(BOT_SKINS, shape ?? "");
}

/**
 * The face for (color, shape, mood). Ball shapes (BOT_SKINS) ignore `color`.
 * @returns {{ url: string, frames: number, duration: number, motion: string | null }} url is a CSS
 *   url("data:...") of the sprite sheet; motion, when the encoder made one, of the animated PNG.
 */
export function botArt(color, shape = "circle", mood = "awake") {
  const s = Object.hasOwn(BOT_SHAPES, shape) ? shape : "circle";
  const skin = Object.hasOwn(BOT_SKINS, s) ? BOT_SKINS[s] : null;
  const c = skin ? "" : Object.hasOwn(BOT_COLORS, color) ? color : "blue";
  const m = Object.hasOwn(MOODS, mood) ? mood : "awake";
  const key = `${c}:${s}:${m}`;
  if (cache.has(key)) return cache.get(key);
  const stops = skin ? skin.stops : BOT_COLORS[c].stops;
  const marks = skin ? skinMarks(s) : new Map();
  const { frames, duration } = MOODS[m];
  const width = BOT_GRID * frames.length;
  const pixels = new Uint8Array(width * BOT_GRID);
  frames.forEach((frame, f) => {
    const eyes = eyeCells(s, frame);
    const lit = skin?.lift ? { ...frame, boost: (frame.boost ?? 0) + skin.lift } : frame;
    const outline = eyeOutline(eyes);
    for (let y = 0; y < BOT_GRID; y += 1) {
      for (let x = 0; x < BOT_GRID; x += 1) {
        const cell = `${x},${y}`;
        // Eyes are white with a 1-pixel outline in the darkest stop, so they read on any part of the gradient.
        const index = eyes.has(cell) ? 3 : outline.has(cell) ? 2 : (marks.get(cell) ?? ditherIndex(x, y, lit));
        pixels[y * width + f * BOT_GRID + x] = index;
      }
    }
  });
  const fills = [...stops, "#ffffff"];
  let encoded = null;
  try {
    encoded = pixelEncoder?.(pixels, width, BOT_GRID, fills, { frames: frames.length, frameMs: (duration * 1000) / frames.length }) ?? null;
  } catch {
    encoded = null;
  }
  const sheet = typeof encoded === "string" ? encoded : encoded?.sheet;
  const motion = frames.length > 1 && typeof encoded?.motion === "string" ? `url("${encoded.motion}")` : null;
  const url = sheet ? `url("${sheet}")` : sheetSvgUrl(pixels, width, BOT_GRID, frames.length, fills);
  const art = { url, frames: frames.length, duration, motion };
  cache.set(key, art);
  return art;
}

/** The neutral (eyes open) face as a CSS url(): Settings swatches. */
export function botFillUrl(color, shape = "circle") {
  return botArt(color, shape, "awake").url;
}

export function botClipPath(shape) {
  return BOT_SHAPES[shape] ?? BOT_SHAPES.circle;
}

/** Ring/edge color for an avatar: the color's mid stop (a ball shape's own mid stop). */
export function botEdgeColor(color, shape) {
  if (botShapeHasOwnColors(shape)) return BOT_SKINS[shape].stops[1];
  return (BOT_COLORS[color] ?? BOT_COLORS.blue).stops[1];
}

/** A stable default color for a bot that has none saved, so new bots differ. */
export function defaultBotColor(key) {
  const names = Object.keys(BOT_COLORS).filter((n) => n !== "gray");
  let hash = 0;
  for (const ch of String(key)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return names[hash % names.length];
}

