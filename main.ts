// The Cutest Puppy — a procedural puppy portrait, drawn entirely in code.
//
// main.ts (Node 22, standard library only, no network, no dependencies)
//   * renders one 768x768 puppy portrait into a supersampled framebuffer
//   * downsamples, encodes a PNG with Node's built-in zlib, and writes
//     exactly one file: $MAKEFUN_OUTPUT_DIR/entry.png
//   * fully deterministic: same input -> byte-identical output, every run.
//
// Run:  MAKEFUN_OUTPUT_DIR=./output node main.ts
// The grader runs it as `node /bot/main.ts` as user 65534 on a read-only
// filesystem, so this program only reads its environment and writes the
// single output file. It never touches the current working directory.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Canvas & framebuffer (2x supersampling for smooth anti-aliased edges)
// ---------------------------------------------------------------------------

const W = 768;
const H = 768;
const SS = 2; // supersampling factor
const SW = W * SS;
const SH = H * SS;

// RGBA framebuffer, row-major, 0..255 per channel.
const buf = new Uint8ClampedArray(SW * SH * 4);

type RGBA = [number, number, number, number]; // r, g, b, a (0..255)

function rgba(r: number, g: number, b: number, a: number = 255): RGBA {
  return [r, g, b, a];
}

// Deterministic PRNG (mulberry32) — no Math.random anywhere, so every run
// produces identical pixels.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261206);

// ---------------------------------------------------------------------------
// Pixel blending ("over" compositing, integer math, deterministic)
// ---------------------------------------------------------------------------

function blendPixel(idx: number, c: RGBA): void {
  const a = c[3];
  if (a === 0) return;
  if (a === 255) {
    buf[idx] = c[0];
    buf[idx + 1] = c[1];
    buf[idx + 2] = c[2];
    buf[idx + 3] = 255;
    return;
  }
  const ia = 255 - a;
  buf[idx] = ((c[0] * a + buf[idx] * ia + 127) / 255) | 0;
  buf[idx + 1] = ((c[1] * a + buf[idx + 1] * ia + 127) / 255) | 0;
  buf[idx + 2] = ((c[2] * a + buf[idx + 2] * ia + 127) / 255) | 0;
  buf[idx + 3] = 255;
}

// Fill a horizontal span on supersampled row `y` (x in supersampled px).
function fillSpan(y: number, x0: number, x1: number, c: RGBA): void {
  if (y < 0 || y >= SH) return;
  let a = Math.max(0, Math.floor(x0));
  let b = Math.min(SW - 1, Math.ceil(x1));
  if (b < a) return;
  const row = y * SW * 4;
  for (let x = a; x <= b; x++) blendPixel(row + x * 4, c);
}

// ---------------------------------------------------------------------------
// Shape primitives (all coordinates in canvas pixels, scaled by SS)
// ---------------------------------------------------------------------------

interface Pt {
  x: number;
  y: number;
}

function sx(v: number): number {
  return v * SS;
}

function fillEllipse(cx: number, cy: number, rx: number, ry: number, c: RGBA): void {
  const cxS = sx(cx);
  const cyS = sx(cy);
  const rxS = sx(rx);
  const ryS = sx(ry);
  const y0 = Math.max(0, Math.floor(cyS - ryS));
  const y1 = Math.min(SH - 1, Math.ceil(cyS + ryS));
  for (let y = y0; y <= y1; y++) {
    const dy = (y + 0.5 - cyS) / ryS;
    const d2 = 1 - dy * dy;
    if (d2 < 0) continue;
    const dx = rxS * Math.sqrt(d2);
    fillSpan(y, cxS - dx, cxS + dx, c);
  }
}

function fillCircle(cx: number, cy: number, r: number, c: RGBA): void {
  fillEllipse(cx, cy, r, r, c);
}

// Scanline polygon fill (even-odd), points in canvas pixels.
function fillPolygon(pts: Pt[], c: RGBA): void {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  const y0 = Math.max(0, Math.floor(sx(minY)));
  const y1 = Math.min(SH - 1, Math.ceil(sx(maxY)));
  const sp = pts.map((p) => ({ x: sx(p.x), y: sx(p.y) }));
  for (let y = y0; y <= y1; y++) {
    const yc = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < sp.length; i++) {
      const a = sp[i];
      const b = sp[(i + 1) % sp.length];
      if ((a.y <= yc && b.y > yc) || (b.y <= yc && a.y > yc)) {
        const t = (yc - a.y) / (b.y - a.y);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      fillSpan(y, xs[k], xs[k + 1], c);
    }
  }
}

// Ellipse outline sampled as a polygon, optionally rotated (degrees).
function fillBlob(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rotDeg: number,
  c: RGBA,
  segments: number = 48,
): void {
  const rot = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const pts: Pt[] = [];
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    pts.push({ x: cx + ex * cos - ey * sin, y: cy + ex * sin + ey * cos });
  }
  fillPolygon(pts, c);
}

// Thick line with round caps, drawn as a chain of circles.
function thickLine(x0: number, y0: number, x1: number, y1: number, w: number, c: RGBA): void {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(1, Math.ceil(dist / Math.max(1, w * 0.35)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    fillCircle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, w / 2, c);
  }
}

// Quadratic bezier stroke.
function quadStroke(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  w: number,
  c: RGBA,
): void {
  const N = 28;
  let px = x0;
  let py = y0;
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    const mt = 1 - t;
    const x = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
    const y = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;
    thickLine(px, py, x, y, w, c);
    px = x;
    py = y;
  }
}

// Soft radial glow: concentric blobs fading to transparent (fake gradient).
function softBlob(cx: number, cy: number, r: number, c: RGBA, steps: number = 48): void {
  const base = c[3];
  for (let i = steps; i >= 1; i--) {
    const t = i / steps; // 1 at edge, ~0 at center
    const alpha = Math.round(base * (1 - t) * (1 - t) * 0.16);
    if (alpha <= 0) continue;
    fillCircle(cx, cy, r * t, [c[0], c[1], c[2], alpha]);
  }
}

// A small heart (two circles + a triangle).
function heart(cx: number, cy: number, s: number, c: RGBA): void {
  fillCircle(cx - s * 0.38, cy - s * 0.18, s * 0.42, c);
  fillCircle(cx + s * 0.38, cy - s * 0.18, s * 0.42, c);
  fillPolygon(
    [
      { x: cx - s * 0.78, y: cy - s * 0.05 },
      { x: cx + s * 0.78, y: cy - s * 0.05 },
      { x: cx, y: cy + s * 0.85 },
    ],
    c,
  );
}

// A tiny paw print (one pad + three toes).
function pawPrint(cx: number, cy: number, s: number, rotDeg: number, c: RGBA): void {
  const rot = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const put = (dx: number, dy: number, rx: number, ry: number): void => {
    const x = cx + dx * cos - dy * sin;
    const y = cy + dx * sin + dy * cos;
    fillBlob(x, y, rx, ry, rotDeg, c, 24);
  };
  put(0, s * 0.28, s * 0.52, s * 0.4);
  put(-s * 0.5, -s * 0.3, s * 0.2, s * 0.26);
  put(0, -s * 0.42, s * 0.2, s * 0.26);
  put(s * 0.5, -s * 0.3, s * 0.2, s * 0.26);
}

// ---------------------------------------------------------------------------
// Palette — warm, soft, "aww at first glance"
// ---------------------------------------------------------------------------

const CREAM_BG_TOP: RGBA = rgba(255, 246, 232);
const CREAM_BG_BOT: RGBA = rgba(255, 224, 186);
const BACKDROP: RGBA = rgba(255, 205, 150, 255);
const FUR: RGBA = rgba(233, 168, 94); // golden tan
const FUR_DARK: RGBA = rgba(201, 127, 53); // shading / tuft
const EAR: RGBA = rgba(168, 102, 47); // floppy ears
const EAR_INNER: RGBA = rgba(217, 154, 91);
const CREAM_FUR: RGBA = rgba(255, 241, 214); // muzzle, belly, paws
const NOSE: RGBA = rgba(90, 50, 32);
const EYE: RGBA = rgba(43, 26, 18);
const MOUTH: RGBA = rgba(107, 58, 34);
const BLUSH: RGBA = rgba(255, 158, 158, 140);
const TONGUE: RGBA = rgba(255, 143, 163);
const BANDANA: RGBA = rgba(232, 93, 74); // coral red
const BANDANA_DOT: RGBA = rgba(255, 241, 214);
const HEART: RGBA = rgba(255, 179, 193, 190);
const PAW: RGBA = rgba(232, 180, 138, 130);
const SHADOW: RGBA = rgba(120, 70, 20, 46);
const HIGHLIGHT: RGBA = rgba(255, 255, 255, 235);

// ---------------------------------------------------------------------------
// Scene — a golden puppy sitting front-on, huge eyes, floppy ears,
// coral bandana, on a warm cream backdrop with hearts and paw prints.
// Painter's algorithm: background first, puppy back-to-front.
// ---------------------------------------------------------------------------

function drawBackground(): void {
  // Vertical gradient, row by row (supersampled rows).
  for (let y = 0; y < SH; y++) {
    const t = y / (SH - 1);
    const r = Math.round(CREAM_BG_TOP[0] + (CREAM_BG_BOT[0] - CREAM_BG_TOP[0]) * t);
    const g = Math.round(CREAM_BG_TOP[1] + (CREAM_BG_BOT[1] - CREAM_BG_TOP[1]) * t);
    const b = Math.round(CREAM_BG_TOP[2] + (CREAM_BG_BOT[2] - CREAM_BG_TOP[2]) * t);
    fillSpan(y, 0, SW - 1, [r, g, b, 255]);
  }

  // Big soft peach halo behind the puppy.
  softBlob(384, 360, 330, BACKDROP, 56);

  // Faint pastel confetti dots (deterministic positions).
  const dots: RGBA[] = [rgba(255, 190, 170, 60), rgba(255, 220, 140, 60), rgba(190, 225, 200, 60)];
  for (let i = 0; i < 42; i++) {
    const x = 24 + rand() * (W - 48);
    const y = 24 + rand() * (H - 48);
    const r = 3 + rand() * 7;
    fillCircle(x, y, r, dots[i % dots.length]);
  }

  // Floating hearts and paw prints around the frame.
  heart(112, 168, 20, HEART);
  heart(648, 138, 16, HEART);
  heart(664, 566, 18, HEART);
  heart(96, 596, 13, HEART);
  pawPrint(118, 470, 17, -18, PAW);
  pawPrint(652, 420, 15, 22, PAW);
  pawPrint(596, 668, 14, 10, PAW);
  pawPrint(168, 664, 13, -12, PAW);
}

function drawPuppy(): void {
  // Ground shadow.
  fillBlob(384, 692, 215, 30, 0, SHADOW, 48);

  // ---- Tail (behind body): a curl hugging the right side. ----
  quadStroke(500, 616, 566, 612, 580, 552, 32, FUR);
  fillCircle(580, 552, 16, CREAM_FUR); // cream tail tip

  // ---- Body: sitting, rounded, golden. ----
  fillBlob(384, 566, 168, 132, 0, FUR, 56);
  // Cream belly.
  fillBlob(384, 596, 106, 96, 0, CREAM_FUR, 48);
  // Hind paws at the sides.
  fillBlob(262, 668, 64, 34, -8, FUR, 40);
  fillBlob(506, 668, 64, 34, 8, FUR, 40);
  fillBlob(262, 676, 46, 20, -8, CREAM_FUR, 32);
  fillBlob(506, 676, 46, 20, 8, CREAM_FUR, 32);

  // ---- Front legs + paws (reaching forward). ----
  fillBlob(330, 636, 44, 58, 0, FUR, 40);
  fillBlob(438, 636, 44, 58, 0, FUR, 40);
  fillBlob(330, 668, 40, 30, 0, CREAM_FUR, 32);
  fillBlob(438, 668, 40, 30, 0, CREAM_FUR, 32);
  // Toe lines.
  thickLine(330, 668, 330, 690, 3, rgba(201, 127, 53, 170));
  thickLine(438, 668, 438, 690, 3, rgba(201, 127, 53, 170));

  // ---- Floppy ears (behind the head, sticking out at the sides). ----
  fillBlob(248, 338, 54, 110, 16, EAR, 48);
  fillBlob(520, 338, 54, 110, -16, EAR, 48);
  fillBlob(258, 348, 34, 78, 16, EAR_INNER, 40);
  fillBlob(510, 348, 34, 78, -16, EAR_INNER, 40);

  // ---- Head: one big round golden face. ----
  fillCircle(384, 318, 152, FUR);
  // Soft cheek shading at the bottom of the head.
  fillBlob(384, 420, 120, 52, 0, rgba(201, 127, 53, 60), 40);

  // Forehead cowlick tuft (three soft rounded spikes).
  fillBlob(362, 168, 13, 20, -14, FUR_DARK, 24);
  fillBlob(384, 162, 13, 22, 0, FUR_DARK, 24);
  fillBlob(406, 168, 13, 20, 14, FUR_DARK, 24);

  // ---- Cream muzzle. ----
  fillBlob(384, 402, 96, 62, 0, CREAM_FUR, 48);

  // ---- Blush cheeks (under the eyes, on the muzzle edge). ----
  fillBlob(292, 372, 26, 15, 0, BLUSH, 32);
  fillBlob(476, 372, 26, 15, 0, BLUSH, 32);

  // ---- Nose: soft rounded triangle with a shine. ----
  fillPolygon(
    [
      { x: 356, y: 356 },
      { x: 412, y: 356 },
      { x: 398, y: 384 },
      { x: 384, y: 392 },
      { x: 370, y: 384 },
    ],
    NOSE,
  );
  fillBlob(372, 362, 12, 7, -18, rgba(255, 255, 255, 90), 24);

  // ---- Mouth: philtrum + two little curves, tongue peeking out. ----
  thickLine(384, 392, 384, 410, 5, MOUTH);
  quadStroke(384, 410, 366, 424, 348, 408, 5, MOUTH);
  quadStroke(384, 410, 402, 424, 420, 408, 5, MOUTH);
  // Pink tongue.
  fillBlob(384, 428, 15, 18, 0, TONGUE, 28);
  thickLine(384, 420, 384, 440, 3, rgba(214, 90, 110, 200));

  // ---- Eyes: huge, round, glossy — the "aww" engine. ----
  for (const ex of [316, 452]) {
    fillCircle(ex, 302, 31, EYE);
    // Big catch-light.
    fillCircle(ex - 11, 291, 11, HIGHLIGHT);
    // Tiny second sparkle.
    fillCircle(ex + 12, 314, 4, rgba(255, 255, 255, 200));
    // Warm eyebrow arc above.
    quadStroke(ex - 24, 258, ex, 244, ex + 24, 258, 6, rgba(185, 122, 60, 220));
  }

  // ---- Whisker dots on the muzzle. ----
  for (const [wx, wy] of [
    [312, 396],
    [300, 410],
    [318, 414],
    [456, 396],
    [468, 410],
    [450, 414],
  ] as const) {
    fillCircle(wx, wy, 3, rgba(107, 58, 34, 110));
  }

  // ---- Coral bandana with cream dots, knotted under the chin. ----
  fillPolygon(
    [
      { x: 348, y: 498 },
      { x: 420, y: 498 },
      { x: 384, y: 576 },
    ],
    BANDANA,
  );
  fillCircle(384, 498, 17, BANDANA);
  fillCircle(366, 522, 5, BANDANA_DOT);
  fillCircle(398, 534, 5, BANDANA_DOT);
  fillCircle(384, 552, 5, BANDANA_DOT);
  fillCircle(374, 506, 4, BANDANA_DOT);
  fillCircle(394, 506, 4, BANDANA_DOT);

  // ---- Fur speckle: a few deterministic tufts on the upper head only,
  // kept off the muzzle/face so the face stays clean. ----
  for (let i = 0; i < 60; i++) {
    const a = rand() * Math.PI * 2;
    const rr = 126 + rand() * 20;
    const x = 384 + Math.cos(a) * rr;
    const y = 318 + Math.sin(a) * rr * 0.95;
    if (y > 300) continue; // upper head only, never on the face
    fillCircle(x, y, 2.5 + rand() * 2, rgba(201, 127, 53, 40));
  }
}

// ---------------------------------------------------------------------------
// PNG encoder (color type 2, RGB, 8-bit; zlib level 9; adaptive row filter)
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
  out.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc32(crcData));
  return out;
}

// Downsample the 2x framebuffer to W x H RGB, box average.
function downsampleRGB(): Uint8Array {
  const rgb = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const idx = ((y * SS + dy) * SW + (x * SS + dx)) * 4;
          r += buf[idx];
          g += buf[idx + 1];
          b += buf[idx + 2];
        }
      }
      const o = (y * W + x) * 3;
      const n = SS * SS;
      rgb[o] = (r / n + 0.5) | 0;
      rgb[o + 1] = (g / n + 0.5) | 0;
      rgb[o + 2] = (b / n + 0.5) | 0;
    }
  }
  return rgb;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Encode one scanline with the given PNG filter; returns filtered bytes.
function filterRow(row: Uint8Array, prev: Uint8Array | null, filter: number): Uint8Array {
  const out = new Uint8Array(row.length + 1);
  out[0] = filter;
  const bpp = 3;
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = ((left + up) / 2) | 0;
    else if (filter === 4) pred = paeth(left, up, upLeft);
    out[i + 1] = (row[i] - pred) & 0xff;
  }
  return out;
}

function encodePNG(rgb: Uint8Array): Uint8Array {
  const stride = W * 3;
  const raw = new Uint8Array((stride + 1) * H);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < H; y++) {
    const row = rgb.subarray(y * stride, (y + 1) * stride);
    // Pick the filter with the smallest sum of |signed byte| for this row.
    let best: Uint8Array | null = null;
    let bestScore = Infinity;
    for (let f = 0; f <= 4; f++) {
      const cand = filterRow(row, prev, f);
      let score = 0;
      for (let i = 1; i < cand.length; i++) {
        const s = cand[i] > 127 ? cand[i] - 256 : cand[i];
        score += s < 0 ? -s : s;
      }
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    raw.set(best!, y * (stride + 1));
    prev = row;
  }
  const idat = deflateSync(raw, { level: 9 });

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, W);
  iv.setUint32(4, H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2 = RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function main(): void {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "./output";
  drawBackground();
  drawPuppy();
  const png = encodePNG(downsampleRGB());
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "entry.png");
  writeFileSync(outPath, png, { mode: 0o644 });
  // Guarantee mode 0644 regardless of the caller's umask (the file only —
  // the output directory itself is never chmodded).
  chmodSync(outPath, 0o644);
}

main();
