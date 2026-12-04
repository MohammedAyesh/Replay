/**
 * Mark the pitch: pure geometry for the dots editor (no React, no DOM), shared by MarkPitch.tsx and its tests.
 *
 * Points are kept normalized while marking (x, y in 0..1 of the still, y down) and sent to the API in image pixels,
 * in the contract's order. People mark the far side first (it is always in the picture), the API wants
 * near-left, far-left, far-right, near-right [+ far end of the halfway line].
 */

export type NormPoint = { x: number; y: number };
export type MarkKey = "farLeft" | "farRight" | "nearRight" | "nearLeft" | "halfwayFar";
export type Marks = Partial<Record<MarkKey, NormPoint>>;

/** The order a person taps the dots in. */
export const MARK_ORDER: readonly MarkKey[] = ["farLeft", "farRight", "nearRight", "nearLeft", "halfwayFar"];
export const REQUIRED: readonly MarkKey[] = ["farLeft", "farRight", "nearRight", "nearLeft"];
/** The order the API stores (`PitchMarks.points`). */
export const CONTRACT_ORDER: readonly MarkKey[] = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"];

/** Where each point usually sits across a Duo 3 panorama seen from the halfway line (to move the zoomed view there). */
export const EXPECT_X: Record<MarkKey, number> = { farLeft: 0.26, farRight: 0.74, nearRight: 0.95, nearLeft: 0.05, halfwayFar: 0.5 };
export const EXPECT_Y: Record<MarkKey, number> = { farLeft: 0.3, farRight: 0.3, nearRight: 0.75, nearLeft: 0.75, halfwayFar: 0.28 };

export const ZOOMS = [1, 2, 3, 5] as const;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 5;

export const SIZE_LIMITS = { lengthM: [15, 120], widthM: [10, 90], mastHeightM: [1, 20] } as const;

/** A rough size for each n-a-side, used until the person types the real one. */
export const SIZE_BY_SIDE: Record<string, { lengthM: number; widthM: number }> = {
  "5": { lengthM: 40, widthM: 20 },
  "6": { lengthM: 50, widthM: 30 },
  "7": { lengthM: 60, widthM: 40 },
  "8": { lengthM: 70, widthM: 45 },
  "9": { lengthM: 80, widthM: 50 },
  "11": { lengthM: 105, widthM: 68 },
};

export function defaultSize(opts: { lengthM?: number | null; widthM?: number | null; placeSize?: string | null; mastHeightM?: number | null }) {
  const side = SIZE_BY_SIDE[opts.placeSize ?? ""] ?? SIZE_BY_SIDE["5"];
  return {
    lengthM: opts.lengthM && opts.lengthM > 0 ? opts.lengthM : side.lengthM,
    widthM: opts.widthM && opts.widthM > 0 ? opts.widthM : side.widthM,
    mastHeightM: opts.mastHeightM && opts.mastHeightM > 0 ? opts.mastHeightM : 4,
  };
}

/** The next dot to place: the first missing corner, then the optional halfway point, then null. */
export function nextMissing(marks: Marks): MarkKey | null {
  return REQUIRED.find((k) => !marks[k]) ?? (marks.halfwayFar ? null : "halfwayFar");
}

export function cornersDone(marks: Marks): boolean {
  return REQUIRED.every((k) => !!marks[k]);
}

/** Dots in image pixels, in the contract's order. Throws when a corner is missing. */
export function toPixelPoints(marks: Marks, imageWidth: number, imageHeight: number): { x: number; y: number }[] {
  if (!cornersDone(marks)) throw new Error("need_corners");
  return CONTRACT_ORDER.filter((k) => marks[k]).map((k) => ({
    x: Math.round(marks[k]!.x * imageWidth * 10) / 10,
    y: Math.round(marks[k]!.y * imageHeight * 10) / 10,
  }));
}

/** Back from stored `PitchMarks.points` (pixels, contract order) to normalized marks. */
export function fromPixelPoints(points: { x: number; y: number }[] | null | undefined, imageWidth: number, imageHeight: number): Marks {
  const out: Marks = {};
  if (!points || !imageWidth || !imageHeight) return out;
  points.forEach((p, i) => {
    const k = CONTRACT_ORDER[i];
    if (k && Number.isFinite(p.x) && Number.isFinite(p.y)) out[k] = { x: clamp01(p.x / imageWidth), y: clamp01(p.y / imageHeight) };
  });
  return out;
}

export type SizeInput = { lengthM: string | number; widthM: string | number; mastHeightM: string | number };
export type CleanSize = { lengthM: number; widthM: number; mastHeightM: number };

/** Parse the size boxes (comma or dot decimals). Returns the numbers, or which box is wrong. */
export function cleanSize(input: SizeInput): { ok: true; size: CleanSize } | { ok: false; field: keyof CleanSize } {
  const out = {} as CleanSize;
  for (const key of ["lengthM", "widthM", "mastHeightM"] as const) {
    const n = Number(String(input[key]).trim().replace(",", "."));
    const [lo, hi] = SIZE_LIMITS[key];
    if (String(input[key]).trim() === "" || !Number.isFinite(n) || n < lo || n > hi) return { ok: false, field: key };
    out[key] = Math.round(n * 10) / 10;
  }
  if (out.widthM > out.lengthM) return { ok: false, field: "widthM" };
  return { ok: true, size: out };
}

export type ShapeHint = "cut_farLeft" | "cut_farRight" | "cut_nearRight" | "cut_nearLeft" | "order" | "tilt_down";

/**
 * What the dots alone can tell before vps1 fits the lens: every corner inside the picture with a margin, a
 * pitch shape (far above near, left left of right), room above the far touchline. Null when nothing is wrong.
 */
export function shapeHint(marks: Marks): ShapeHint | null {
  if (!cornersDone(marks)) return null;
  const m = marks as Record<"farLeft" | "farRight" | "nearRight" | "nearLeft", NormPoint>;
  for (const k of ["farLeft", "farRight", "nearRight", "nearLeft"] as const) {
    const p = m[k];
    if (p.x < 0.012 || p.x > 0.988 || p.y < 0.02 || p.y > 0.98) return `cut_${k}`;
  }
  const sane = m.farLeft.x < m.farRight.x && m.nearLeft.x < m.nearRight.x && m.farLeft.y < m.nearLeft.y && m.farRight.y < m.nearRight.y;
  if (!sane) return "order";
  if (Math.min(m.farLeft.y, m.farRight.y) < 0.08) return "tilt_down";
  return null;
}

// ─── The zoomable view ───────────────────────────────────────────────────────
// The stage is W×H screen pixels. At zoom z the image is drawn z·W wide (so z = 1 shows the whole width) and
// z·W/aspect tall. The view is the image point (cx, cy) at the centre of the stage; it is clamped so the image
// never leaves a gap it could fill, and centred on an axis where it is smaller than the stage.

export type View = { zoom: number; cx: number; cy: number };
export type Stage = { width: number; height: number; aspect: number };

export function clampView(v: View, s: Stage): View {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.zoom));
  const dw = zoom * s.width;
  const dh = (zoom * s.width) / s.aspect;
  const cx = dw <= s.width ? 0.5 : clamp(v.cx, s.width / (2 * dw), 1 - s.width / (2 * dw));
  const cy = dh <= s.height ? 0.5 : clamp(v.cy, s.height / (2 * dh), 1 - s.height / (2 * dh));
  return { zoom, cx, cy };
}

/** The image's box on the stage: offset and size in screen pixels. */
export function imageBox(v: View, s: Stage): { left: number; top: number; width: number; height: number } {
  const width = v.zoom * s.width;
  const height = width / s.aspect;
  return { left: s.width / 2 - v.cx * width, top: s.height / 2 - v.cy * height, width, height };
}

/** A point on the stage (pixels from its top-left) → normalized image point, or null when off the picture. */
export function stageToImage(sx: number, sy: number, v: View, s: Stage): NormPoint | null {
  const b = imageBox(v, s);
  const x = (sx - b.left) / b.width;
  const y = (sy - b.top) / b.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

export function imageToStage(p: NormPoint, v: View, s: Stage): { x: number; y: number } {
  const b = imageBox(v, s);
  return { x: b.left + p.x * b.width, y: b.top + p.y * b.height };
}

/** Zoom to `zoom`, keeping the image point under the stage point (fx, fy) where it is (pinch, wheel, buttons). */
export function zoomAbout(v: View, zoom: number, fx: number, fy: number, s: Stage): View {
  const b = imageBox(v, s);
  const u = (fx - b.left) / b.width;
  const w = (fy - b.top) / b.height;
  const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  const width = z * s.width;
  const height = width / s.aspect;
  return clampView({ zoom: z, cx: u - (fx - s.width / 2) / width, cy: w - (fy - s.height / 2) / height }, s);
}

/** Drag the picture by (dx, dy) screen pixels. */
export function panBy(v: View, dx: number, dy: number, s: Stage): View {
  const width = v.zoom * s.width;
  const height = width / s.aspect;
  return clampView({ zoom: v.zoom, cx: v.cx - dx / width, cy: v.cy - dy / height }, s);
}

/** Centre the view on an image point (to show where the next dot goes). */
export function centreOn(v: View, p: NormPoint, s: Stage): View {
  return clampView({ zoom: v.zoom, cx: p.x, cy: p.y }, s);
}

/** A dot's radius in image pixels so it stays the same size on screen at any zoom. */
export function dotRadius(screenPx: number, imageWidth: number, v: View, s: Stage): number {
  return (screenPx * imageWidth) / (v.zoom * s.width);
}

/** Pointer travel under this many pixels is a tap, not a drag. */
export const TAP_SLOP_PX = 8;

export function isTap(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) < TAP_SLOP_PX;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function clamp01(n: number): number {
  return clamp(n, 0, 1);
}

/** The five fitted lines as the panorama lens bends them: per line, segments of [x, y] pixels. */
export type PitchLines = Record<"farTouchline" | "nearTouchline" | "leftGoalLine" | "rightGoalLine" | "halfwayLine", number[][][]>;
const LINE_NAMES = ["farTouchline", "nearTouchline", "leftGoalLine", "rightGoalLine", "halfwayLine"] as const;

/**
 * The fitted lines, measured on a still of `fromW`×`fromH`, redrawn on one of `toW`×`toH` (a new picture from the
 * same camera can differ in size). Lines are never invented: no lines in → null out, a missing line → [].
 */
export function scalePitchLines(lines: Partial<PitchLines> | null | undefined, fromW: number, fromH: number, toW: number, toH: number): PitchLines | null {
  if (!lines || !(fromW > 0) || !(fromH > 0) || !(toW > 0) || !(toH > 0)) return null;
  const sx = toW / fromW, sy = toH / fromH;
  const out = {} as PitchLines;
  let any = false;
  for (const name of LINE_NAMES) {
    out[name] = (lines[name] ?? []).map((seg) => seg.map(([x, y]) => [x * sx, y * sy]));
    if (out[name].length) any = true;
  }
  return any ? out : null;
}
