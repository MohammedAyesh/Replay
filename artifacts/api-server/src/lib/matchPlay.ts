/**
 * Touches, passes and teams: what happened to the ball, and who it happened to.
 *
 * The analysis pipeline finds the ball, and a TOUCH wherever its path is
 * kicked (an acceleration spike beside a player). It ships those raw, per
 * segment, in the bundle's ball sidecar (pack_ball.py): the player box the
 * ball tracker picked, the ball in pixels, and every track's torso colour.
 * Everything that needs judgement happens here, once, so the claim's stats
 * screen and the match page read the same numbers:
 *
 *   1. WHO touched it -- in metres, not pixels. On a 180 degree panorama the
 *      player nearest the ball in the image is the nearest on the pitch only
 *      ~71% of the time, so candidates are gathered loosely in pixels and the
 *      choice is made on the pitch.
 *   2. WHETHER it was a touch at all -- a touch means the ball is at foot
 *      height, so its ground projection lands at the player's feet. If it
 *      lands metres away the ball was in the air, crossing that player's sight
 *      line: not a touch.
 *   3. WHAT the ball did next (passEvents) -- the single definition of carry,
 *      contested ball and pass that the team stats, the player stats and the
 *      passes reel all read. Two definitions is how two numbers on one page
 *      drift apart; the prototype learnt that the hard way.
 *
 * Ported from the prototype (proto/add_touches.py, make_teams.py, and
 * passEvents/teamStats in the game page). Measured there on the 19 Sep match:
 * below 6 m the ball reaches a team-mate 43% of the time -- a coin flip, so
 * those are contested balls, not passes, and are never graded.
 */
import type { TrackingManifest, TrackingSegmentPayload } from "@workspace/db";

import { hasUsablePitchModel, interpolatePitchPosition } from "./pitchModel";

/* ------------------------------------------------------------------ sidecar */

/** [frame, x0, y0, x1, y1, ballX, ballY, speed] -- frame on the whole-recording timeline, pixels. */
export type RawTouch = [number, number, number, number, number, number | null, number | null, number];

export type BallSidecar = {
  v: 1;
  fps: number;
  touches: RawTouch[];
  /** [frame, x, y] at ~4 Hz, source pixels */
  ball: Array<[number, number, number]>;
  /** trackId (segment-namespaced) -> [L, a, b, seconds on camera], OpenCV 8-bit Lab */
  kits: Record<string, [number, number, number, number]>;
};

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Validate and namespace a sidecar from an upload. Anything malformed is
 * dropped row by row: ball data is optional, and one bad row must not cost
 * the whole segment its touches.
 */
export function parseBallSidecar(input: unknown, segmentIndex: number, fallbackFrameRate = 20): BallSidecar | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const prefix = `s${segmentIndex}:`;
  const touches: RawTouch[] = [];
  for (const row of Array.isArray(raw.touches) ? raw.touches : []) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const [f, x0, y0, x1, y1] = row.slice(0, 5).map(num);
    if (f === null || x0 === null || y0 === null || x1 === null || y1 === null || x1 <= x0 || y1 <= y0) continue;
    touches.push([Math.round(f), x0, y0, x1, y1, num(row[5]), num(row[6]), num(row[7]) ?? 0]);
  }
  const ball: Array<[number, number, number]> = [];
  for (const row of Array.isArray(raw.ball) ? raw.ball : []) {
    if (!Array.isArray(row)) continue;
    const [f, x, y] = row.map(num);
    if (f === null || x === null || y === null) continue;
    ball.push([Math.round(f), x, y]);
  }
  const kits: BallSidecar["kits"] = {};
  if (raw.kits && typeof raw.kits === "object") {
    for (const [trackId, value] of Object.entries(raw.kits as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length < 3) continue;
      const [L, a, b] = value.map(num);
      if (L === null || a === null || b === null) continue;
      kits[trackId.startsWith(prefix) ? trackId : `${prefix}${trackId}`] = [L, a, b, num(value[3]) ?? 0];
    }
  }
  if (!touches.length && !ball.length && !Object.keys(kits).length) return null;
  touches.sort((a, b) => a[0] - b[0]);
  ball.sort((a, b) => a[0] - b[0]);
  const rawFrameRate = num(raw.fps) ?? num(raw.frameRate);
  const frameRate = rawFrameRate !== null && rawFrameRate > 0
    ? rawFrameRate
    : Number.isFinite(fallbackFrameRate) && fallbackFrameRate > 0 ? fallbackFrameRate : 20;
  return { v: 1, fps: frameRate, touches, ball, kits };
}

/* ------------------------------------------------------------------ colour */

export type Lab = [number, number, number];

/**
 * Lightness is the axis that separates most kits (black vs white), and the
 * only one a black shirt carries any signal on, so it counts half as much per
 * unit as chroma does not: it spans 0-255 where a and b barely move.
 */
export const kitDistance = (p: Lab, q: Lab) => Math.hypot((p[0] - q[0]) / 2, p[1] - q[1], p[2] - q[2]);

/** OpenCV 8-bit Lab (L 0-255, a/b offset by 128) back to #rrggbb; the inverse of matchPlay.hexToLab. */
export function labToHex(lab: Lab): string {
  const L = (lab[0] * 100) / 255;
  const a = lab[1] - 128;
  const b = lab[2] - 128;
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = inv(fx) * 0.95047;
  const Y = inv(fy);
  const Z = inv(fz) * 1.08883;
  const R = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
  const G = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
  const B = 0.0557 * X - 0.204 * Y + 1.057 * Z;
  const gamma = (c: number) => {
    const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, v)) * 255);
  };
  return `#${[R, G, B].map((c) => gamma(c).toString(16).padStart(2, "0")).join("")}`;
}

export function hexToLab(hex: string): Lab | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [((116 * f(Y) - 16) * 255) / 100, 500 * (f(X) - f(Y)) + 128, 200 * (f(Y) - f(Z)) + 128];
}

const LIGHTNESS_BINS: Array<[number, number]> = [[0, 20], [20, 35], [35, 50], [50, 70], [70, 101]];

/** The kit colours actually on the pitch, bucketed on lightness and weighted by time on camera. */
export function kitOptions(sidecars: Array<BallSidecar | null>): Array<{ lab: Lab; secs: number }> {
  const acc = LIGHTNESS_BINS.map(() => ({ s: 0, L: 0, a: 0, b: 0 }));
  for (const sc of sidecars) {
    for (const [L, a, b, secs] of Object.values(sc?.kits ?? {})) {
      const l = (L * 100) / 255;
      const i = LIGHTNESS_BINS.findIndex(([lo, hi]) => l >= lo && l < hi);
      if (i < 0 || !(secs > 0)) continue;
      acc[i].s += secs; acc[i].L += L * secs; acc[i].a += a * secs; acc[i].b += b * secs;
    }
  }
  return acc
    .filter((c) => c.s > 60)
    .map((c) => ({ lab: [c.L / c.s, c.a / c.s, c.b / c.s].map((v) => Math.round(v * 10) / 10) as Lab, secs: Math.round(c.s) }))
    .sort((p, q) => q.secs - p.secs);
}

/* ------------------------------------------------------------------ touches */

export type Touch = {
  /** frame on the recording timeline, and the same in tracking seconds */
  f: number;
  t: number;
  segmentIndex: number;
  /** the track that touched it (segment-namespaced) */
  trackId: string;
  /** torso colour of that track, when the bundle carried sprites */
  kit: Lab | null;
  /** ball and player on the pitch, metres (null without a pitch model) */
  ball: [number, number] | null;
  foot: [number, number] | null;
  /** metres between them */
  d: number | null;
  /** the metres choice disagreed with the ball tracker's pixel choice */
  reassigned: boolean;
};

export const TOUCH = {
  /** box overlap needed to name the track the ball tracker picked */
  minIou: 0.3,
  /** a player's reach plus the camera model's own error, metres */
  baseMetres: 1.5,
  /** assumed ball height during a touch, metres */
  ballHeight: 0.25,
  /** camera height above the pitch, metres (cam1's fitted model: 2.36 m) */
  cameraHeight: 2.36,
  /** candidate net in pixels: a floor and a multiple of the candidate's height */
  pixelFloor: 60,
  pixelPerHeight: 1.6,
  /** frames either side of the touch a box may come from */
  frameSlack: 2,
} as const;

type Box = { id: string; x: number; y: number; w: number; h: number };

function iou(a: [number, number, number, number], b: Box): number {
  const ix0 = Math.max(a[0], b.x), iy0 = Math.max(a[1], b.y);
  const ix1 = Math.min(a[2], b.x + b.w), iy1 = Math.min(a[3], b.y + b.h);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + b.w * b.h - inter);
}

/**
 * How far away a player is from the camera, from how tall they look. On an
 * equirectangular panorama a 1.75 m person at range r is about
 * (width / pi) * 1.75 / r pixels tall. Good to a metre or two, which is all
 * the touch gate needs: it only scales an allowance.
 */
function rangeFromHeight(heightPx: number, imageWidth: number): number {
  return ((imageWidth / Math.PI) * 1.75) / Math.max(heightPx, 1);
}

/** Every box of every track at the frames asked for (+/- slack), in one pass. */
function boxesAtFrames(segment: TrackingSegmentPayload, frames: number[], slack: number): Map<number, Box[]> {
  const want = new Set<number>();
  for (const f of frames) for (let o = -slack; o <= slack; o++) want.add(f + o);
  const out = new Map<number, Box[]>();
  for (const track of segment.tracks) {
    if (!track.boxes.length) continue;
    for (const box of track.boxes) {
      if (!want.has(box.frame)) continue;
      const list = out.get(box.frame) ?? [];
      list.push({ id: track.id, x: box.x, y: box.y, w: box.w, h: box.h });
      out.set(box.frame, list);
    }
  }
  return out;
}

function near(index: Map<number, Box[]>, f: number, slack: number): Box[] {
  const seen = new Set<string>();
  const out: Box[] = [];
  for (const o of [0, -1, 1, -2, 2].filter((v) => Math.abs(v) <= slack)) {
    for (const box of index.get(f + o) ?? []) {
      if (seen.has(box.id)) continue;
      seen.add(box.id);
      out.push(box);
    }
  }
  return out;
}

/**
 * Resolve every raw touch to the track that made it, and drop the ones that
 * cannot have been touches. Without a pitch model there are no metres: the
 * tracker's pixel pick is kept and nothing is gated, and ball positions are
 * null (so no pass can be measured).
 */
export function resolveTouches(
  manifest: TrackingManifest,
  segments: TrackingSegmentPayload[],
  sidecars: Array<BallSidecar | null>,
): { touches: Touch[]; rejected: { noTrack: number; tooFar: number } } {
  const pitch = hasUsablePitchModel(manifest);
  const kits = new Map<string, Lab>();
  for (const sc of sidecars) for (const [id, v] of Object.entries(sc?.kits ?? {})) kits.set(id, [v[0], v[1], v[2]]);
  const touches: Touch[] = [];
  let noTrack = 0;
  let tooFar = 0;
  const ground = (x: number, y: number): [number, number] | null => {
    const p = pitch ? interpolatePitchPosition(x, y, manifest) : null;
    return p ? [p.x, p.y] : null;
  };
  for (const segment of segments) {
    const sc = sidecars[segment.segmentIndex];
    if (!sc?.touches.length) continue;
    const fps = sc.fps > 0
      ? sc.fps
      : manifest.segments.find((item) => item.index === segment.segmentIndex)?.frameRate
        ?? (manifest.frameRate > 0 ? manifest.frameRate : 20);
    const segmentMeta = manifest.segments.find((item) => item.index === segment.segmentIndex);
    const secondsAt = (frame: number) => segmentMeta
      ? segmentMeta.startSeconds + (frame - segmentMeta.startFrame) / fps
      : frame / fps;
    const index = boxesAtFrames(segment, sc.touches.map((r) => r[0]), TOUCH.frameSlack);
    for (const [f, x0, y0, x1, y1, bx, by] of sc.touches) {
      const boxes = near(index, f, TOUCH.frameSlack);
      // who the ball tracker picked, by overlap with the box it chose
      let bestIou = 0;
      let trackerId: string | null = null;
      for (const box of boxes) {
        const v = iou([x0, y0, x1, y1], box);
        if (v > bestIou) { bestIou = v; trackerId = box.id; }
      }
      if (!trackerId || bestIou < TOUCH.minIou) { noTrack++; continue; }
      const ball = bx !== null && by !== null ? ground(bx, by) : null;
      if (!ball) {
        touches.push({ f, t: secondsAt(f), segmentIndex: segment.segmentIndex, trackId: trackerId, kit: kits.get(trackerId) ?? null, ball: null, foot: null, d: null, reassigned: false });
        continue;
      }
      // choose in metres among everyone loosely near the ball in pixels
      let best: { d: number; id: string; foot: [number, number]; h: number } | null = null;
      for (const box of boxes) {
        const fx = box.x + box.w / 2;
        const fy = box.y + box.h;
        if (Math.hypot(bx! - fx, by! - fy) > Math.max(TOUCH.pixelFloor, TOUCH.pixelPerHeight * box.h)) continue;
        const foot = ground(fx, fy);
        if (!foot) continue;
        const d = Math.hypot(ball[0] - foot[0], ball[1] - foot[1]);
        if (!best || d < best.d) best = { d, id: box.id, foot, h: box.h };
      }
      if (!best) {
        const foot = ground((x0 + x1) / 2, y1);
        if (!foot) { noTrack++; continue; }
        best = { d: Math.hypot(ball[0] - foot[0], ball[1] - foot[1]), id: trackerId, foot, h: y1 - y0 };
      }
      const range = rangeFromHeight(best.h, manifest.width);
      if (best.d > TOUCH.baseMetres + (TOUCH.ballHeight * range) / (TOUCH.cameraHeight - TOUCH.ballHeight)) {
        tooFar++;
        continue;
      }
      touches.push({
        f,
        t: secondsAt(f),
        segmentIndex: segment.segmentIndex,
        trackId: best.id,
        kit: kits.get(best.id) ?? null,
        ball: [round1(ball[0]), round1(ball[1])],
        foot: [round1(best.foot[0]), round1(best.foot[1])],
        d: round1(best.d),
        reassigned: best.id !== trackerId,
      });
    }
  }
  touches.sort((a, b) => a.f - b.f);
  return { touches, rejected: { noTrack, tooFar } };
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/* ------------------------------------------------------------------ passes */

export const PASS = {
  /** ball travel at or above which two touches by different players are a pass, metres */
  passMetres: 6,
  /** below this it is a carry, even by two players (a tackle on the ball) */
  contestMetres: 2,
  /** two touches further apart than this are not linked at all, seconds */
  maxGapSeconds: 6,
  /** a touch this close to the line between two kits is counted as ambiguous */
  ambiguousKit: 5,
  /** possession credited per interval is capped, so a dead ball cannot swamp it */
  possessionCapSeconds: 8,
  /**
   * a "pass" faster than this between the two touches is a ball-tracker jump,
   * not a pass: it counts as a contested ball, metres per second. On four cam1
   * matches (394 and jobs 26, 27, 29, 2026-10-25) every judged long pass over
   * 30 m/s was a glitch (17.8 m, 20.3 m and 17.9 m "in 0.4 s" with the ball
   * moving a metre between two players); the fastest real one was 28.4 m/s.
   * About 5% of long passes are dropped.
   */
  maxBallSpeed: 30,
} as const;

/**
 * The two sides. a is the claimant's side, b the other. When one side wears
 * bibs (a saturated colour the other side does not share), bib says which
 * shirts are bibs: everyone within its radius is the bib side, everyone else is
 * the other side, whatever colour they wear. Without it a white or pink shirt
 * on the no-bib side sits nearer a yellow bib than a dark shirt and is put on
 * the wrong side (recording 401: 4 of 9 long passes to teammates read as lost).
 */
export type TeamPick = { a: Lab; b: Lab; bib?: BibKit | null };
/**
 * `lab` is the bib colour; `radius` the old kit-distance edge (kept for bibs
 * built by hand). `core` is where the bib sits on the colour plane (a and b
 * minus neutral), when the footage gave one: then a shirt is in a bib when it is
 * nearer that than it is to neutral grey, whatever its lightness.
 */
export type BibKit = { lab: Lab; radius: number; core?: [number, number] };

export const BIB = {
  /** a bib colour is saturated: chroma (distance from neutral on a and b) at least this */
  minChroma: 15,
  /** and worn for at least this share of all kit-seconds */
  minShare: 0.2,
  /** shirts within this of a candidate count towards it */
  nearKit: 10,
  /** the side's edge is the first gap of at least minGap in kit distance, between these */
  minRadius: 8,
  maxRadius: 25,
  minGap: 6,
  /** a track needs this many seconds on camera to place the edge */
  minTrackSeconds: 20,
  fallbackRadius: 15,
  /** rounds of averaging that settle the bib's place on the colour plane */
  coreIterations: 10,
  /** a bib's hue is within this many degrees of the core's (a blue or peach bib is another colour) */
  maxHueDegrees: 25,
};

/**
 * The bib colour, if one side wears bibs: the saturated shirt colour that holds
 * the most kit-seconds (at least BIB.minShare of them), and how far from it a
 * shirt can be and still be a bib (the first clear gap in distance from it).
 */
export function bibKit(sidecars: Array<BallSidecar | null>): BibKit | null {
  const kits: Array<[number, number, number, number]> = [];
  for (const sc of sidecars) for (const v of Object.values(sc?.kits ?? {})) if (v[3] > 0) kits.push([v[0], v[1], v[2], v[3]]);
  const total = kits.reduce((sum, k) => sum + k[3], 0);
  if (!(total > 0)) return null;
  let best: { lab: Lab; secs: number } | null = null;
  for (const c of kits) {
    if (Math.hypot(c[1] - 128, c[2] - 128) < BIB.minChroma) continue;
    const near = kits.filter((k) => kitDistance([k[0], k[1], k[2]], [c[0], c[1], c[2]]) <= BIB.nearKit);
    const secs = near.reduce((sum, k) => sum + k[3], 0);
    if (secs < BIB.minShare * total || (best && secs <= best.secs)) continue;
    best = { lab: [0, 1, 2].map((i) => near.reduce((sum, k) => sum + k[i] * k[3], 0) / secs) as Lab, secs };
  }
  if (!best) return null;
  const lab = best.lab.map((v) => Math.round(v * 10) / 10) as Lab;
  const d = kits.filter((k) => k[3] >= BIB.minTrackSeconds).map((k) => kitDistance([k[0], k[1], k[2]], lab)).sort((p, q) => p - q);
  // the edge is the first clear gap going out from the bib colour: the bibs
  // sit tight round it, the nearest other shirt (a white or pink one) a step
  // further out. The widest gap is not it: it can fall beyond the white shirts.
  let radius = BIB.fallbackRadius;
  for (let i = 0; i + 1 < d.length; i++) {
    if (d[i + 1] < BIB.minRadius) continue;
    if (d[i] > BIB.maxRadius) break;
    if (d[i + 1] - d[i] >= BIB.minGap) { radius = (d[i] + d[i + 1]) / 2; break; }
  }
  return { lab, radius: Math.round(radius * 10) / 10, core: bibCore(kits, lab) };
}

/**
 * The bib's place on the colour plane: start at the bib colour, then average
 * every shirt nearer it than to neutral grey, a few times over.
 *
 * 2026-10-30, 76P7TR (recording 403, pink bibs): the kit-distance sphere round
 * one averaged bib colour counted white shirts in a dim corner as bibs (they
 * were within 15 of a pale pink) and missed bibs in shadow (lightness counted
 * half). Against 115 hand-labelled tracks the sphere was wrong for 22% of the
 * seconds on camera, this test for 11%, and nearly all of that is one red
 * shirt the colour of the bibs. On recording 401 (yellow bibs) it fixed 6 of
 * the 9 tracks the two tests disagree on.
 */
export function bibCore(kits: Array<[number, number, number, number]>, lab: Lab): [number, number] {
  let cx = lab[1] - 128;
  let cy = lab[2] - 128;
  for (let i = 0; i < BIB.coreIterations; i++) {
    let sx = 0, sy = 0, w = 0;
    for (const [, a, b, secs] of kits) {
      if (!(secs >= BIB.minTrackSeconds)) continue;
      const x = a - 128, y = b - 128;
      if (coreMargin(x, y, cx, cy) > 0) { sx += x * secs; sy += y * secs; w += secs; }
    }
    if (!(w > 0)) break;
    cx = sx / w; cy = sy / w;
  }
  return [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10];
}

/**
 * A point on the colour plane (a and b less neutral) against a bib core,
 * positive inside: nearer the core than neutral grey, and within
 * BIB.maxHueDegrees of the core's hue (as a distance: chroma times the angle
 * to spare). 15 Oct (recording on job26, magenta bibs): blue bibs and a peach
 * one sat nearer the magenta core than grey, being saturated, but are not it.
 */
function coreMargin(x: number, y: number, cx: number, cy: number): number {
  const nearer = Math.hypot(x, y) - Math.hypot(x - cx, y - cy);
  let turn = Math.abs(Math.atan2(y, x) - Math.atan2(cy, cx));
  if (turn > Math.PI) turn = 2 * Math.PI - turn;
  const hue = Math.hypot(x, y) * (BIB.maxHueDegrees * Math.PI / 180 - turn);
  return Math.min(nearer, hue);
}

/**
 * How far a shirt sits from the bib line, positive inside: with a core, see
 * coreMargin; else the old sphere's edge minus its distance from the bib colour.
 */
export function bibMargin(kit: Lab, bib: BibKit): number {
  if (bib.core) return coreMargin(kit[1] - 128, kit[2] - 128, bib.core[0], bib.core[1]);
  return bib.radius - kitDistance(kit, bib.lab);
}

/** Whether a shirt is inside the bib line. */
export function isBibKit(kit: Lab, bib: BibKit): boolean {
  return bib.core ? bibMargin(kit, bib) > 0 : bibMargin(kit, bib) >= 0;
}

/**
 * Match rooms (2026-10-25, recording 401): with bibs on one side, the room's two
 * sides are "in a bib" and "not in a bib", whatever the shirts under them. Given
 * the room's two side colours, the bib-aware pick when they fall on opposite
 * sides of the bib line, else null (the caller keeps the nearest-colour split).
 */
export function bibPick(bib: BibKit | null | undefined, a: Lab, b: Lab): TeamPick | null {
  if (!bib || isBibKit(a, bib) === isBibKit(b, bib)) return null;
  return { a, b, bib };
}

/**
 * The two shirts a bib game shows: the bib colour, and the kit-seconds-weighted
 * mean of every shirt outside the bib line. Stands in for observedTeamKits'
 * 2-means, which on recording 401 split light from dark and put the yellow bibs
 * with the white shirts of the other side.
 */
export function bibObservedKits(
  sidecars: Array<BallSidecar | null>,
  bib: BibKit,
  segmentIndexes?: ReadonlySet<number>,
): [Lab, Lab] | null {
  let w = 0;
  const sum = [0, 0, 0];
  sidecars.forEach((sc, index) => {
    if (!sc || (segmentIndexes && !segmentIndexes.has(index))) return;
    for (const [L, a, b, secs] of Object.values(sc.kits ?? {})) {
      if (!(secs > 0) || ![L, a, b].every(Number.isFinite) || isBibKit([L, a, b], bib)) continue;
      sum[0] += L * secs; sum[1] += a * secs; sum[2] += b * secs; w += secs;
    }
  });
  if (!(w > 0)) return null;
  return [bib.lab, sum.map((v) => Math.round((v / w) * 10) / 10) as Lab];
}

/**
 * In a bib game, the shirt for a side nobody on it has claimed: whichever of
 * the two observed shirts (bib, everything else) is across the bib line from
 * the side that was measured. 76P7TR (recording 403): the claimant was in
 * white, and "the observed shirt farthest from his" was the non-bib mean, a
 * dark grey, so both sides fell outside the bib line and the match split light
 * against dark, 77% to 23%.
 */
export function kitAcrossBib(measured: Lab, bib: BibKit, observed: [Lab, Lab]): Lab {
  return isBibKit(measured, bib) ? observed[1] : observed[0];
}

/** Which side of a pick a shirt is on: 0 = a (the claimant's), 1 = b. */
export function sideOfPick(kit: Lab, pick: TeamPick): 0 | 1 {
  if (pick.bib) {
    return isBibKit(kit, pick.bib) === isBibKit(pick.a, pick.bib) ? 0 : 1;
  }
  return kitDistance(kit, pick.a) <= kitDistance(kit, pick.b) ? 0 : 1;
}

export type PlayEvent = {
  kind: "carry" | "contest" | "pass";
  from: Touch;
  to: Touch;
  /** the next touch was by the same team */
  sameTeam: boolean;
  /** metres the ball travelled (null without a pitch model) */
  metres: number | null;
};

export function teamOf(touch: Touch, pick: TeamPick | null): { team: 0 | 1; margin: number } | null {
  if (!pick || !touch.kit) return null;
  if (pick.bib) {
    return { team: sideOfPick(touch.kit, pick), margin: Math.abs(bibMargin(touch.kit, pick.bib)) };
  }
  const da = kitDistance(touch.kit, pick.a);
  const db = kitDistance(touch.kit, pick.b);
  return { team: da <= db ? 0 : 1, margin: Math.abs(da - db) };
}

/**
 * ONE definition of what the ball did between two consecutive touches. Two
 * touches within 6 s: the same player again, or under 2 m, is a carry; 2-6 m
 * by different players is a contested ball; 6 m or more is an attempted pass,
 * completed when the same team got it. Without team colours nothing is graded
 * (sameTeam false everywhere) and without a pitch model nothing is a pass.
 */
export function passEvents(
  touches: Touch[],
  pick: TeamPick | null,
  classifyTeam?: (touch: Touch) => number | null,
): Array<PlayEvent | null> {
  const events: Array<PlayEvent | null> = [];
  for (let i = 0; i < touches.length - 1; i++) {
    const u = touches[i];
    const v = touches[i + 1];
    const gap = v.t - u.t;
    if (gap <= 0 || gap > PASS.maxGapSeconds) { events.push(null); continue; }
    const fromTeam = classifyTeam ? classifyTeam(u) : teamOf(u, pick)?.team ?? null;
    const toTeam = classifyTeam ? classifyTeam(v) : teamOf(v, pick)?.team ?? null;
    const sameTeam = fromTeam !== null && toTeam !== null && fromTeam === toTeam;
    const metres = u.ball && v.ball ? Math.hypot(v.ball[0] - u.ball[0], v.ball[1] - u.ball[1]) : null;
    const kind: PlayEvent["kind"] = v.trackId === u.trackId || metres === null || metres < PASS.contestMetres
      ? "carry"
      : metres < PASS.passMetres || metres / gap > PASS.maxBallSpeed ? "contest" : "pass";
    events.push({ kind, from: u, to: v, sameTeam, metres: metres === null ? null : round1(metres) });
  }
  return events;
}

export type TeamStats = {
  touches: [number, number];
  passesTried: [number, number];
  passesCompleted: [number, number];
  possessionSeconds: [number, number];
  possessionPercent: [number, number];
  completionPercent: number;
  contested: number;
  carries: number;
  longestPassRun: number;
  ambiguous: number;
  total: number;
};

export function teamStats(touches: Touch[], events: Array<PlayEvent | null>, pick: TeamPick): TeamStats {
  const tch: [number, number] = [0, 0];
  const att: [number, number] = [0, 0];
  const comp: [number, number] = [0, 0];
  const pos: [number, number] = [0, 0];
  let contested = 0;
  let carries = 0;
  let best = 1;
  let cur = 1;
  let ambiguous = 0;
  for (let i = 0; i < touches.length; i++) {
    const u = touches[i];
    const tu = teamOf(u, pick);
    if (!tu) continue;
    if (tu.margin < PASS.ambiguousKit) ambiguous++;
    tch[tu.team]++;
    const v = touches[i + 1];
    pos[tu.team] += v ? Math.min(Math.max(v.t - u.t, 0), PASS.possessionCapSeconds) : 1.5;
    const e = events[i];
    if (!v || !e) { best = Math.max(best, cur); cur = 1; continue; }
    if (e.kind === "carry") { carries++; if (!e.sameTeam) { best = Math.max(best, cur); cur = 1; } continue; }
    if (e.kind === "contest") { contested++; if (e.sameTeam) cur++; else { best = Math.max(best, cur); cur = 1; } continue; }
    att[tu.team]++;
    if (e.sameTeam) { comp[tu.team]++; cur++; } else { best = Math.max(best, cur); cur = 1; }
  }
  best = Math.max(best, cur);
  const pt = pos[0] + pos[1] || 1;
  const aT = att[0] + att[1];
  const cT = comp[0] + comp[1];
  return {
    touches: tch,
    passesTried: att,
    passesCompleted: comp,
    possessionSeconds: [Math.round(pos[0]), Math.round(pos[1])],
    possessionPercent: [Math.round((1000 * pos[0]) / pt) / 10, Math.round((1000 * pos[1]) / pt) / 10],
    completionPercent: aT ? Math.round((1000 * cT) / aT) / 10 : 0,
    contested,
    carries,
    longestPassRun: best,
    ambiguous,
    total: tch[0] + tch[1],
  };
}

/* ------------------------------------------------------------------ a player */

export type ClaimedPart = { trackId: string; fromFrame: number; toFrame: number; segmentIndex?: number };

/** Frames of slack when deciding a touch falls inside a claimed part. */
const PART_SLACK = 7;

export function mineTest(parts: ClaimedPart[]): (touch: Touch) => boolean {
  const byTrack = new Map<string, Array<[number, number]>>();
  for (const p of parts) byTrack.set(p.trackId, [...(byTrack.get(p.trackId) ?? []), [p.fromFrame, p.toFrame]]);
  return (touch) => (byTrack.get(touch.trackId) ?? []).some(([a, b]) => touch.f >= a - PART_SLACK && touch.f <= b + PART_SLACK);
}

export type PlayerPass = {
  /** you played it (else you received it) */
  give: boolean;
  completed: boolean;
  metres: number;
  f0: number;
  f1: number;
  t0: number;
  t1: number;
  from: [number, number] | null;
  to: [number, number] | null;
  /** the other player's track: the receiver when you gave it, the passer when you got it */
  otherTrackId: string;
  /** your own track at the moment */
  trackId: string;
};

export type PlayerPlay = {
  touches: Touch[];
  passes: PlayerPass[];
  passesTried: number;
  passesCompleted: number;
  passesReceived: number;
};

export function playerPlay(touches: Touch[], events: Array<PlayEvent | null>, parts: ClaimedPart[], graded: boolean): PlayerPlay {
  const mine = mineTest(parts);
  const own = touches.filter(mine);
  const passes: PlayerPass[] = [];
  let tried = 0;
  let completed = 0;
  let received = 0;
  for (const e of events) {
    if (!e || e.kind !== "pass" || e.metres === null) continue;
    const give = mine(e.from);
    const get = mine(e.to);
    if (!give && !get) continue;
    if (give) { tried++; if (graded && e.sameTeam) completed++; }
    if (get && graded && e.sameTeam) received++;
    passes.push({
      give,
      completed: graded && e.sameTeam,
      metres: e.metres,
      f0: e.from.f,
      f1: e.to.f,
      t0: e.from.t,
      t1: e.to.t,
      from: e.from.ball,
      to: e.to.ball,
      otherTrackId: give ? e.to.trackId : e.from.trackId,
      trackId: give ? e.from.trackId : e.to.trackId,
    });
  }
  return { touches: own, passes, passesTried: tried, passesCompleted: completed, passesReceived: received };
}

/** The claimant's own shirt: their claimed tracks' torso colours, weighted by claimed time. */
export function kitOfParts(
  parts: ClaimedPart[],
  sidecars: Array<BallSidecar | null>,
  clock: number | Pick<TrackingManifest, "frameRate" | "segments">,
): Lab | null {
  const kits = new Map<string, [number, number, number, number]>();
  for (const sc of sidecars) for (const [id, v] of Object.entries(sc?.kits ?? {})) kits.set(id, v);
  let w = 0;
  const acc: Lab = [0, 0, 0];
  for (const p of parts) {
    const k = kits.get(p.trackId);
    if (!k) continue;
    const segmentIndex = /^s(\d+):/.exec(p.trackId)?.[1];
    const segment = typeof clock === "number" || segmentIndex === undefined
      ? undefined
      : clock.segments?.find((item) => item.index === Number(segmentIndex));
    const fallbackRate = typeof clock === "number" ? clock : clock.frameRate;
    const fps = segment?.frameRate && segment.frameRate > 0
      ? segment.frameRate
      : fallbackRate > 0 ? fallbackRate : 20;
    const secs = Math.max(0, (p.toFrame - p.fromFrame) / fps);
    acc[0] += k[0] * secs; acc[1] += k[1] * secs; acc[2] += k[2] * secs;
    w += secs;
  }
  return w > 0 ? [acc[0] / w, acc[1] / w, acc[2] / w].map((v) => Math.round(v * 10) / 10) as Lab : null;
}

/**
 * Seed the two team colours: yours, and the kit most unlike yours weighted by
 * how much it was on camera (so a referee's shirt seen for a minute does not
 * win over the other team seen for an hour).
 */
export function seedTeams(own: Lab | null, options: Array<{ lab: Lab; secs: number }>, bib: BibKit | null = null): TeamPick | null {
  if (bib) {
    // bibs against everyone else: the other side's swatch is the bib, or (for a
    // claimant in a bib) the non-bib kit seen longest
    const a = own ?? bib.lab;
    if (!isBibKit(a, bib)) return { a, b: bib.lab, bib };
    const other = options.filter((c) => !isBibKit(c.lab, bib)).sort((p, q) => q.secs - p.secs)[0];
    return { a, b: other?.lab ?? bib.lab, bib };
  }
  if (options.length < 2) return null;
  let mineIndex = 0;
  if (own) options.forEach((c, i) => { if (kitDistance(c.lab, own) < kitDistance(options[mineIndex].lab, own)) mineIndex = i; });
  const a = own ?? options[mineIndex].lab;
  let other = -1;
  let score = -1;
  options.forEach((c, i) => {
    if (i === mineIndex) return;
    const s = kitDistance(c.lab, a) * Math.sqrt(c.secs);
    if (s > score) { score = s; other = i; }
  });
  return other < 0 ? null : { a, b: options[other].lab };
}

export const OBSERVED_KITS = {
  /** below this many kit-seconds on camera the footage says too little to split */
  minSeconds: 120,
  /** each shirt must hold at least this share of the time on camera (a referee, a keeper, a bench do not) */
  minShare: 0.15,
  /** the two shirts must be at least this far apart (kitDistance) to be two teams */
  minSeparation: 15,
  iterations: 25,
} as const;

/**
 * The two shirts actually on the pitch, from every track's torso colour: a
 * 2-means weighted by seconds on camera. Started three ways (split on
 * lightness, on the red-green axis, on the blue-yellow axis) and the tightest
 * result kept, so two teams that differ only in hue split as well as white
 * against navy. Null when the footage does not show two clear shirts.
 *
 * 2026-10-08, PNKLTQ: the booking said white against orange, the teams wore
 * white against navy, nobody had claimed yet, and every player went to the
 * white side (99% possession, 999 passes to 0). The swatch is a guess; this
 * is what the camera saw.
 */
export function observedTeamKits(
  sidecars: Array<BallSidecar | null>,
  segmentIndexes?: ReadonlySet<number>,
): { kits: [Lab, Lab]; share: [number, number]; separation: number } | null {
  const pts: Array<{ lab: Lab; w: number }> = [];
  sidecars.forEach((sc, index) => {
    if (!sc || (segmentIndexes && !segmentIndexes.has(index))) return;
    for (const [L, a, b, secs] of Object.values(sc.kits ?? {})) {
      if (secs > 0 && [L, a, b].every(Number.isFinite)) pts.push({ lab: [L, a, b], w: secs });
    }
  });
  const total = pts.reduce((s, p) => s + p.w, 0);
  if (pts.length < 4 || total < OBSERVED_KITS.minSeconds) return null;
  const mean = (group: typeof pts): Lab | null => {
    const w = group.reduce((s, p) => s + p.w, 0);
    if (!(w > 0)) return null;
    return [0, 1, 2].map((k) => group.reduce((s, p) => s + p.lab[k] * p.w, 0) / w) as Lab;
  };
  const run = (axis: 0 | 1 | 2) => {
    // start: split at the weighted median of one channel
    const sorted = [...pts].sort((p, q) => p.lab[axis] - q.lab[axis]);
    let acc = 0, cut = 0;
    while (cut < sorted.length - 1 && acc + sorted[cut].w < total / 2) acc += sorted[cut++].w;
    let c0 = mean(sorted.slice(0, Math.max(1, cut)));
    let c1 = mean(sorted.slice(Math.max(1, cut)));
    if (!c0 || !c1) return null;
    let assign: number[] = [];
    for (let it = 0; it < OBSERVED_KITS.iterations; it++) {
      const next = pts.map((p) => (kitDistance(p.lab, c0!) <= kitDistance(p.lab, c1!) ? 0 : 1));
      const g0 = pts.filter((_, i) => next[i] === 0), g1 = pts.filter((_, i) => next[i] === 1);
      const m0 = mean(g0), m1 = mean(g1);
      if (!m0 || !m1) return null;
      const settled = next.every((v, i) => v === assign[i]);
      c0 = m0; c1 = m1; assign = next;
      if (settled) break;
    }
    const sse = pts.reduce((s, p, i) => s + p.w * kitDistance(p.lab, assign[i] === 0 ? c0! : c1!) ** 2, 0);
    const w0 = pts.reduce((s, p, i) => s + (assign[i] === 0 ? p.w : 0), 0);
    return { kits: [c0, c1] as [Lab, Lab], share: [w0 / total, 1 - w0 / total] as [number, number], sse };
  };
  const best = ([0, 1, 2] as const).map(run).filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((p, q) => p.sse - q.sse)[0];
  if (!best) return null;
  const separation = kitDistance(best.kits[0], best.kits[1]);
  if (Math.min(...best.share) < OBSERVED_KITS.minShare || separation < OBSERVED_KITS.minSeparation) return null;
  const round = (lab: Lab) => lab.map((v) => Math.round(v * 10) / 10) as Lab;
  return { kits: [round(best.kits[0]), round(best.kits[1])], share: [Math.round(best.share[0] * 1000) / 1000, Math.round(best.share[1] * 1000) / 1000], separation: Math.round(separation * 10) / 10 };
}

/**
 * Which observed shirt goes to which side. A side whose shirt was measured
 * from its claimants keeps it and the other side takes the other shirt; with
 * nothing measured, the pairing nearest the booked colours wins (the swatch
 * still says which team is which, only not what the camera sees).
 */
export function assignObservedKits(
  observed: [Lab, Lab],
  sides: [{ measured: Lab | null; swatch: Lab | null }, { measured: Lab | null; swatch: Lab | null }],
): [Lab, Lab] {
  const [x, y] = sides;
  if (x.measured && y.measured) return [x.measured, y.measured];
  if (x.measured || y.measured) {
    const m = (x.measured ?? y.measured)!;
    const other = kitDistance(observed[0], m) <= kitDistance(observed[1], m) ? observed[1] : observed[0];
    return x.measured ? [x.measured, other] : [other, y.measured!];
  }
  if (x.swatch && y.swatch) {
    const straight = kitDistance(observed[0], x.swatch) + kitDistance(observed[1], y.swatch);
    const crossed = kitDistance(observed[1], x.swatch) + kitDistance(observed[0], y.swatch);
    return crossed < straight ? [observed[1], observed[0]] : observed;
  }
  // only one swatch: that side takes the shirt nearest it
  const s = x.swatch ?? y.swatch;
  if (s) {
    const near = kitDistance(observed[0], s) <= kitDistance(observed[1], s) ? 0 : 1;
    return x.swatch ? [observed[near], observed[1 - near]] : [observed[1 - near], observed[near]];
  }
  return observed;
}

export function parseLab(value: unknown): Lab | null {
  if (typeof value !== "string") return null;
  const parts = value.split(",").map(Number);
  if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v) || v < -1 || v > 256)) return null;
  return parts as Lab;
}

/* ------------------------------------------------------------------ teleports */

export const TELEPORT = {
  /** a jump this far between two ball samples is a candidate, metres */
  jumpMetres: 3,
  /** it has to come back within this many samples (~4 Hz, so about a second) */
  lookSamples: 4,
  /** while "away" a glitch sits still on what it latched onto; a real ball keeps moving, metres per sample */
  parkedMetres: 1,
  /** samples further apart than this are not compared, frames */
  maxGapFrames: 12,
  /** touches this close to a teleport's window are dropped with it, frames */
  padFrames: 3,
} as const;

/**
 * Ball teleports. The ball detector sometimes jumps to something ball-like --
 * a boot, a knee, a hand, a head -- for a sample or two and then comes back
 * to where the real ball was going. A real ball that jumps that far (a shot)
 * does not come back. The jump samples are dropped, and so is any touch made
 * while the ball was "away", because that touch is the glitch touching a
 * player. Checked by eye on 9 random teleports of the 19 Sep game: all 9 were
 * the tracker on a boot, a hand or a head (420 in two hours, 414 touches).
 */
export function dropTeleports(
  sidecar: BallSidecar | null,
  manifest: Pick<TrackingManifest, "width" | "height" | "pitchModel">,
): { sidecar: BallSidecar | null; teleports: number; touchesDropped: number } {
  if (!sidecar || sidecar.ball.length < 3 || !manifest.pitchModel) return { sidecar, teleports: 0, touchesDropped: 0 };
  const P = sidecar.ball.map(([f, x, y]) => {
    const p = interpolatePitchPosition(x, y, manifest as TrackingManifest);
    return p ? { f, x: p.x, y: p.y } : null;
  });
  const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
  const bad = new Set<number>();
  const windows: Array<[number, number]> = [];
  for (let k = 1; k < P.length; k++) {
    const pre = P[k - 1], cur = P[k];
    if (!pre || !cur || cur.f - pre.f > TELEPORT.maxGapFrames) continue;
    const jump = d(pre, cur);
    if (jump < TELEPORT.jumpMetres) continue;
    for (let m = k + 1; m <= Math.min(P.length - 1, k + TELEPORT.lookSamples); m++) {
      const back = P[m];
      if (!back) continue;
      if (d(back, pre) < jump * 0.5 && d(back, cur) >= TELEPORT.jumpMetres) {
        let parked = true;
        for (let q = k + 1; q < m; q++) {
          const a = P[q], z = P[q - 1];
          if (!a || !z || d(a, z) > TELEPORT.parkedMetres) parked = false;
        }
        if (!parked) break;
        for (let q = k; q < m; q++) bad.add(q);
        windows.push([cur.f - TELEPORT.padFrames, P[m - 1]!.f + TELEPORT.padFrames]);
        k = m - 1;
        break;
      }
    }
  }
  if (!windows.length) return { sidecar, teleports: 0, touchesDropped: 0 };
  const touches = sidecar.touches.filter((t) => !windows.some(([lo, hi]) => t[0] >= lo && t[0] <= hi));
  return {
    sidecar: { ...sidecar, touches, ball: sidecar.ball.filter((_, i) => !bad.has(i)) },
    teleports: windows.length,
    touchesDropped: sidecar.touches.length - touches.length,
  };
}

/* ------------------------------------------------------------------ dribbles */

export const DRIBBLE = {
  /** consecutive touches by the carrier this close together are one run, seconds */
  maxTouchGapSeconds: 3,
  /** one stray "touch" by someone else, with the carrier back on it within this long, does not end the run, seconds */
  regainSeconds: 1.5,
  /** the carrier has to travel this far with the ball, metres... */
  minMetres: 5,
  /** ...over at least this long, seconds */
  minSeconds: 1.2,
  /** how often the run is sampled, frames */
  sampleFrames: 4,
  /** an opponent counts as "in front" up to this far ahead of the carrier... */
  aheadMetres: 7,
  /** ...and this far either side of his line, metres */
  lateralMetres: 3.5,
  /** and is "passed" once he is this far behind the carrier (and still within passedRadius) */
  behindMetres: 0.5,
  passedRadiusMetres: 6,
  /**
   * and he has to have come this close to the carrier during the run, metres
   * (feet to feet on the minimap). Without it a man standing still 4-6 m away
   * counted as beaten. On 81 judged dribbles from four cam1 matches (2026-10-25)
   * no real or plausible dribble had its man further than 2.9 m; 11 wrong ones
   * did ("never engaged", "a run into space").
   */
  engageMetres: 3,
  /**
   * with the attacking direction known: a run that goes this far back toward
   * the carrier's own goal...
   */
  backwardMetres: 3,
  /** ...past men who all started at least this far behind him is not a take-on, metres */
  behindStartMetres: 1.5,
  /** the next touch decides it only when it comes within this long, seconds */
  outcomeSeconds: 4,
  /** without team colours: another shirt this far from his is an opponent... */
  opponentKit: 22,
  /** ...and this close is a team-mate (in between is too close to call) */
  sameKit: 12,
} as const;

export type Dribble = {
  trackId: string;
  f0: number;
  f1: number;
  t0: number;
  t1: number;
  /** ball at the first and last touch of the run, metres */
  from: [number, number] | null;
  to: [number, number] | null;
  /** how far the carrier travelled with it, metres */
  metres: number | null;
  touches: number;
  /** opponents he went past, and the first of them */
  beaten: number;
  beatenTrackIds: string[];
  opponentTrackId: string;
  /** won = successful (he or his side still had it after), lost = failed (the other side got it), null = nobody touched it within 4 s */
  outcome: "won" | "lost" | null;
};

/** The side of a shirt: 0/1 against a team pick, or "same"/"other" against another shirt, or null when it cannot be told. */
function sameSide(p: Lab | null, q: Lab | null, pick: TeamPick | null): boolean | null {
  if (!p || !q) return null;
  if (pick) return sideOfPick(p, pick) === sideOfPick(q, pick);
  const d = kitDistance(p, q);
  if (d >= DRIBBLE.opponentKit) return false;
  if (d <= DRIBBLE.sameKit) return true;
  return null;
}

/**
 * Dribbles, successful and failed. A dribble is a RUN with the ball that gets
 * past people -- not a standing 1-v-1, not a pass (Mohammed's definition,
 * checked against his calls on the 19 Sep game):
 *
 *   1. A RUN: one player's touches, each within 3 s of the last, over at least
 *      1.2 s, while he himself travels at least 5 m. A single stray "touch" by
 *      someone else with the carrier back on it within 1.5 s is the touch
 *      detector misreading a tackle attempt, and the run carries on through it.
 *   2. PAST SOMEONE: an opponent who was in front of him (up to 7 m ahead,
 *      within 3.5 m of his line) ends up behind him. Nobody passed: a carry,
 *      not a dribble.
 *   3. The OUTCOME is who touched it next: his side is successful; the other
 *      side is failed -- unless his side has it back within 1.5 s, which again
 *      is a misread. Nobody within 4 s is not graded.
 *
 * Needs the pitch model (metres) and the tracks' boxes. Sides come from the
 * team pick when there is one, else from shirt colour alone. Feed it touches
 * resolved from teleport-free sidecars (dropTeleports).
 */
export function dribbleEvents(
  manifest: TrackingManifest,
  segments: TrackingSegmentPayload[],
  touches: Touch[],
  kits: Map<string, Lab>,
  pick: TeamPick | null,
  direction: PitchDirection | null = null,
): Dribble[] {
  if (!hasUsablePitchModel(manifest) || touches.length < 2) return [];
  const length = manifest.pitchModel?.pitchWidthMetres ?? 0;
  const T = touches;
  const sideOf = (id: string, fallback: Lab | null) => kits.get(id) ?? fallback ?? null;
  type Run = { i: number; j: number };
  const runs: Run[] = [];
  let i = 0;
  while (i < T.length) {
    const c = T[i].trackId;
    let j = i;
    for (;;) {
      const n1 = T[j + 1], n2 = T[j + 2];
      if (n1 && n1.trackId === c && n1.t - T[j].t <= DRIBBLE.maxTouchGapSeconds) { j += 1; continue; }
      if (n1 && n2 && n1.trackId !== c && n2.trackId === c
        && n2.t - T[j].t <= DRIBBLE.maxTouchGapSeconds + 0.5 && n2.t - n1.t <= DRIBBLE.regainSeconds) { j += 2; continue; }
      break;
    }
    if (j > i && T[j].t - T[i].t >= DRIBBLE.minSeconds) runs.push({ i, j });
    i = j + 1;
  }
  if (!runs.length) return [];

  const framesOf = (r: Run) => {
    const out: number[] = [];
    for (let f = T[r.i].f; f <= T[r.j].f; f += DRIBBLE.sampleFrames) out.push(f);
    if (out[out.length - 1] !== T[r.j].f) out.push(T[r.j].f);
    return out;
  };
  const bySegment = new Map<number, number[]>();
  for (const r of runs) {
    const seg = T[r.i].segmentIndex;
    const list = bySegment.get(seg) ?? [];
    list.push(...framesOf(r));
    bySegment.set(seg, list);
  }
  const index = new Map<number, Box[]>();
  for (const segment of segments) {
    const frames = bySegment.get(segment.segmentIndex);
    if (!frames?.length) continue;
    for (const [f, boxes] of boxesAtFrames(segment, frames, 1)) {
      const list = index.get(f) ?? [];
      list.push(...boxes);
      index.set(f, list);
    }
  }
  const footOf = (box: Box) => interpolatePitchPosition(box.x + box.w / 2, box.y + box.h, manifest);

  const out: Dribble[] = [];
  for (const r of runs) {
    const first = T[r.i], last = T[r.j];
    const own = sideOf(first.trackId, first.kit);
    const me: Array<{ x: number; y: number }> = [];
    const opp = new Map<string, Array<{ p: { x: number; y: number }; mp: { x: number; y: number } }>>();
    for (const f of framesOf(r)) {
      const boxes = near(index, f, 2);
      const mb = boxes.find((b) => b.id === first.trackId);
      const mp = mb ? footOf(mb) : null;
      if (!mp) continue;
      me.push(mp);
      for (const b of boxes) {
        if (b.id === first.trackId || sameSide(own, sideOf(b.id, null), pick) !== false) continue;
        const p = footOf(b);
        if (!p) continue;
        const list = opp.get(b.id) ?? [];
        list.push({ p, mp });
        opp.set(b.id, list);
      }
    }
    if (me.length < 2) continue;
    const c0 = me[0], c1 = me[me.length - 1];
    const L = Math.hypot(c1.x - c0.x, c1.y - c0.y);
    if (L < DRIBBLE.minMetres) continue;
    const ux = (c1.x - c0.x) / L, uy = (c1.y - c0.y) / L;
    const beaten: string[] = [];
    for (const [id, seq] of opp) {
      // he has to have been at the carrier at some point of the run
      if (!seq.some(({ p, mp }) => Math.hypot(p.x - mp.x, p.y - mp.y) <= DRIBBLE.engageMetres)) continue;
      let ahead = false;
      for (const { p, mp } of seq) {
        const rx = p.x - mp.x, ry = p.y - mp.y;
        const along = rx * ux + ry * uy, lateral = Math.abs(rx * uy - ry * ux);
        if (along > 0.3 && along <= DRIBBLE.aheadMetres && lateral <= DRIBBLE.lateralMetres) ahead = true;
        else if (ahead && along < -DRIBBLE.behindMetres && Math.hypot(rx, ry) < DRIBBLE.passedRadiusMetres) { beaten.push(id); break; }
      }
    }
    if (!beaten.length) continue;
    // with the direction from the minimap: running back toward his own goal past
    // men who were already behind him is not getting past anyone
    const side = direction?.sideOf(own, first.t) ?? null;
    if (direction && side !== null && length > 0) {
      const goal = direction.attacking(0, first.t) === side ? 0 : direction.attacking(length, first.t) === side ? length : null;
      if (goal !== null) {
        const toGoal = (x: number) => Math.abs(x - goal);
        const progress = toGoal(c0.x) - toGoal(c1.x);
        const allBehind = beaten.every((id) => {
          const start = opp.get(id)?.[0];
          return start ? toGoal(start.p.x) - toGoal(start.mp.x) > DRIBBLE.behindStartMetres : false;
        });
        if (progress < -DRIBBLE.backwardMetres && allBehind) continue;
      }
    }
    const next = T[r.j + 1];
    let outcome: Dribble["outcome"] = null;
    if (next && next.t - last.t <= DRIBBLE.outcomeSeconds) {
      const same = next.trackId === first.trackId ? true : sameSide(own, sideOf(next.trackId, next.kit), pick);
      if (same === true) outcome = "won";
      else if (same === false) {
        const back = T.slice(r.j + 2, r.j + 6).find((x) => x.t - next.t <= DRIBBLE.regainSeconds
          && (x.trackId === first.trackId || sameSide(own, sideOf(x.trackId, x.kit), pick) === true));
        outcome = back ? "won" : "lost";
      }
    }
    out.push({
      trackId: first.trackId,
      f0: first.f,
      f1: last.f,
      t0: first.t,
      t1: last.t,
      from: first.ball,
      to: last.ball,
      metres: round1(L),
      touches: r.j - r.i + 1,
      beaten: beaten.length,
      beatenTrackIds: beaten,
      opponentTrackId: beaten[0],
      outcome,
    });
  }
  return out;
}

/** Dribbles per team: all of them, successful (won) and failed (lost), [side 0, side 1]. */
export function teamDribbles(dribbles: Dribble[], kits: Map<string, Lab>, pick: TeamPick): { total: [number, number]; won: [number, number]; lost: [number, number] } {
  const total: [number, number] = [0, 0];
  const won: [number, number] = [0, 0];
  const lost: [number, number] = [0, 0];
  for (const d of dribbles) {
    const kit = kits.get(d.trackId);
    if (!kit) continue;
    // the bib line when one side wears bibs, as touches, passes, shots and goals are sided
    const side = sideOfPick(kit, pick);
    total[side]++;
    if (d.outcome === "won") won[side]++;
    else if (d.outcome === "lost") lost[side]++;
  }
  return { total, won, lost };
}

/* ------------------------------------------------------------------ goals */

/** A bundle event (goals.py via make_appbundle), on the tracking clock. */
export type BundleEvent = { type: string; t: number };

export const GOAL = {
  /**
   * goals.py infers a goal from a stoppage followed by a kick-off. Several
   * stoppages before one kick-off each become a "goal" (seen on the 19 Sep
   * game: three inferred goals sharing one restart), so goals this close
   * together are one goal, the last of them -- the one the kick-off answers.
   */
  mergeSeconds: 75,
  /** the scorer is the last touch this long before the ball went in, seconds */
  scorerSeconds: 8,
  /** a shot on target is credited to a touch this long before it, seconds */
  shooterSeconds: 3,
  /**
   * goals.py's time for a goal it inferred is when PLAY STOPPED, not when the
   * ball went in: on rec 392 that was 4-15 s late (64:24.9 -> 64:29, 67:31 ->
   * 67:40, 80:09 -> 80:24), and inplay.py marks the kick-off wait itself as a
   * stoppage, so one more "goal" lands seconds before the kick-off (31:10). The
   * 8 s scorer window then found the player fetching the ball from the net or
   * taking the kick-off. So the moment is searched for: the ball's last entry
   * into a goal mouth up to this long before goals.py's time, seconds.
   */
  lookbackSeconds: 20,
  /** "in the mouth": a ball sample this close to a goal line on the pitch side, metres... */
  mouthDepthMetres: 1.5,
  /** ...or up to this far behind it (in the net)... */
  netMetres: 3,
  /** ...and this close to the middle of the goal line, metres (camera error included) */
  mouthHalfWidthMetres: 5,
  /** mouth samples with nothing seen between them are one visit unless this far apart, seconds */
  spellGapSeconds: 5,
  /** a goal is answered by a restart from the halfway line within this long, seconds */
  restartSeconds: 90,
} as const;

/**
 * The restart after a goal: the ball set down on the halfway line. Only the
 * line (x) is tested, not the spot: on cam1's live calibration the centre spot
 * projects 5 m off the pitch's middle (to y = 4.8 of 20), so a fixed spot is
 * missed while a spare ball lying 3.5 m off the line is not.
 */
export const RESTART = {
  /** the ball this close to the halfway line, metres... */
  halfwayMetres: 3,
  /** ...staying within this of where it was set down, metres... */
  stillMetres: 1,
  /** ...for at least this long, seconds */
  seconds: 1.5,
  /** samples further apart than this break the spell, seconds */
  gapSeconds: 3,
} as const;

/** A ball position on the pitch, metres, on the tracking clock. */
export type BallPoint = { t: number; p: [number, number] };

/** What `detectedGoals` needs beyond the touches: the ball's positions and when play ended. */
export type GoalContext = { ball?: BallPoint[]; ends?: number[]; direction?: PitchDirection | null };

/** What `detectedShots` needs beyond events and touches. */
export type ShotContext = { ball?: BallPoint[]; inPlay?: Array<[number, number]> | null };

/** The goal context of a loaded recording: every ball sample, and the end of each stretch of game and of the recording. */
export function goalContext(play: {
  manifest: Pick<TrackingManifest, "width" | "height" | "pitchModel" | "frameRate" | "duration" | "segments">;
  sidecars?: Array<BallSidecar | null> | null;
  phases?: Array<{ kind: string; start: number; end: number }> | null;
  segments?: ReadonlyArray<{ segmentIndex?: number; tracks: ReadonlyArray<{ id: string; boxes: ReadonlyArray<{ frame: number; x: number; y: number; w: number; h: number }> }> }> | null;
  kits?: Map<string, Lab> | null;
  bib?: BibKit | null;
  inPlay?: Array<[number, number]> | null;
  /** already read by the loader (matchPlayLoad) */
  direction?: PitchDirection | null;
}): GoalContext {
  const ends = (play.phases ?? []).filter((p) => p.kind === "game").map((p) => p.end);
  if (play.manifest.duration > 0) ends.push(play.manifest.duration);
  const direction = play.direction !== undefined ? play.direction : pitchDirection(play);
  return { ball: ballOnPitch(play.manifest, play.sidecars), ends, direction };
}

/* ------------------------------------------------------ attacking direction */

/**
 * Which goal each side defends, from the minimap: every player's feet (box
 * bottom centre) through the pitch model every half second, the same positions
 * the app's minimap draws. Measured on recordings 392 and 394 (2026-10-25): in
 * every 5-minute window of play the side defending x = 0 stands 5-9 m nearer it
 * on average, and almost all the time spent in front of a goal is that goal's
 * keeper's side. Both matches' real goals were all scored into the end the
 * scorer's side attacks.
 */
export const DIRECTION = {
  /** one verdict per window, seconds; sides change ends only at breaks */
  windowSeconds: 300,
  /** the two sides' mean distance along the pitch must differ by this, metres */
  minGapMetres: 3,
  /** and each side must have this many half-second positions in the window */
  minDots: 100,
  /**
   * and the window must hold at least this share of a typical (median) window's
   * positions: a warm-up or a half-empty window says little. Recording 394's
   * 10-15 min warm-up window pointed the wrong way on 1,900 positions against
   * ~6,000 in a played window.
   */
  minShareOfMedian: 0.5,
  /** a window without a verdict borrows the nearest one this many windows away */
  maxBorrow: 2,
  stepSeconds: 0.5,
  /**
   * A break this long splits the recording into stretches, each with its own
   * shirts and ends (2026-11-06, N6E3L7 / recording 412: two different groups
   * played 0-62 and 68-120 min, one in orange bibs and one in neon-yellow
   * bibs. Read over the whole two hours no bib reached BIB.minShare, the
   * sides were split light against dark, and game 1's ends flipped at 45 min
   * while both keepers stayed in their goals). Seconds.
   */
  stretchBreakSeconds: 180,
  /** a stretch shorter than this is joined to its neighbour: too little play to read, seconds */
  minStretchSeconds: 300,
  /** the end of the last stretch, seconds (any recording is shorter) */
  openEndSeconds: 1e7,
  /**
   * Inside a stretch of play, a window with no verdict and none near enough to
   * borrow takes the stretch's own verdict when this share of its windows
   * agree (and at least minAgreeing do): sides keep their ends between breaks.
   * Recording 412's game 1: both keepers stayed in their goals for an hour,
   * and windows 4-9 had no verdict because the two keepers wore neither bib
   * and pulled the no-bib side's mean to the middle.
   */
  stretchAgreeShare: 0.75,
  minAgreeing: 2,
} as const;

export type PitchDirection = {
  /** the two sides' shirts: [0] and [1] (with bibs, [0] is the bib side) */
  kits: [Lab, Lab];
  /** which side a shirt is on; with t, by the shirts of the stretch of play at t */
  sideOf: (kit: Lab | null | undefined, t?: number) => 0 | 1 | null;
  /** the two sides' shirts in the stretch of play at t */
  kitsAt?: (t: number) => [Lab, Lab];
  /** which side attacks the goal at goalX at time t; null when the minimap cannot say */
  attacking: (goalX: number, t: number) => 0 | 1 | null;
  /** everything the two functions are built from, as plain data (saved with the play, matchPlayLoad); set on every computed one */
  data?: DirectionData;
};

/** One stretch of play between long breaks, read on its own: its shirts, its bib, its ends. */
export type DirectionStretch = {
  from: number;
  to: number;
  kits: [Lab, Lab];
  bib: BibKit | null;
  defendsZero: Array<[number, 0 | 1]>;
};

/** A PitchDirection as plain data: the sides' shirts, the bib when one side wears bibs, and per window the side defending x = 0. */
export type DirectionData = {
  kits: [Lab, Lab];
  bib: BibKit | null;
  /** [window index (t / DIRECTION.windowSeconds), side defending x = 0] */
  defendsZero: Array<[number, 0 | 1]>;
  /** with long breaks: each stretch read on its own (the fields above are the first stretch's) */
  stretches?: DirectionStretch[];
};

/** Game phases read off ball-in-play spans: a gap of DIRECTION.stretchBreakSeconds or more is a break. */
export function stretchesFromInPlay(inPlay: ReadonlyArray<readonly [number, number]>): Array<{ kind: string; start: number; end: number }> {
  const spans = [...inPlay].filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const out: Array<{ kind: string; start: number; end: number }> = [];
  for (const [a, b] of spans) {
    const last = out.at(-1);
    if (last && a - last.end < DIRECTION.stretchBreakSeconds) last.end = Math.max(last.end, b);
    else out.push({ kind: "game", start: a, end: b });
  }
  return out;
}

/**
 * The stretches of play a recording falls into: its game phases joined across
 * breaks shorter than DIRECTION.stretchBreakSeconds, short stretches joined to
 * the one before (else after). Empty without phases.
 */
export function playStretches(phases: ReadonlyArray<{ kind: string; start: number; end: number }> | null | undefined): Array<[number, number]> {
  const games = (phases ?? []).filter((p) => p.kind === "game" && p.end > p.start).map((p) => [p.start, p.end] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const g of games) {
    const last = out.at(-1);
    if (last && g[0] - last[1] < DIRECTION.stretchBreakSeconds) last[1] = Math.max(last[1], g[1]);
    else out.push([g[0], g[1]]);
  }
  for (let i = 0; i < out.length && out.length > 1;) {
    if (out[i][1] - out[i][0] >= DIRECTION.minStretchSeconds) { i++; continue; }
    if (i > 0) { out[i - 1][1] = out[i][1]; out.splice(i, 1); }
    else { out[1][0] = out[0][0]; out.splice(0, 1); }
  }
  return out;
}

const directionCache = new WeakMap<object, WeakMap<object, PitchDirection | null>>();

export function pitchDirection(play: Parameters<typeof goalContext>[0]): PitchDirection | null {
  const { manifest, sidecars, segments, kits } = play;
  if (!sidecars || !segments || !kits || !manifest.pitchModel) return null;
  const cached = directionCache.get(sidecars)?.get(manifest);
  if (cached !== undefined) return cached;
  const result = computeDirection(play);
  let byManifest = directionCache.get(sidecars);
  if (!byManifest) {
    byManifest = new WeakMap();
    directionCache.set(sidecars, byManifest);
  }
  byManifest.set(manifest, result);
  return result;
}

function computeDirection(play: Parameters<typeof goalContext>[0]): PitchDirection | null {
  const { manifest, sidecars, segments, kits } = play;
  const pitch = pitchSizeOf(manifest);
  if (!pitch || !sidecars || !segments || !kits) return null;
  // Without phases (every bundle uploaded before 2026-11-06 lost them: the
  // upload kept only flat provenance values), the stretches come from the
  // ball-in-play spans, which every bundle carries: a gap in play as long as a
  // break is one.
  let stretches = playStretches(play.phases);
  if (!stretches.length && play.inPlay?.length) stretches = playStretches(stretchesFromInPlay(play.inPlay));
  if (stretches.length < 2) {
    const one = readDirection(play, sidecars, play.bib ?? bibKit(sidecars), null);
    return one ? directionFromData({ kits: one.kits, bib: one.bib, defendsZero: [...one.defendsZero] }) : null;
  }
  // each stretch on its own: its own shirts (a bib only one group wore), its own ends
  const midOf = new Map<string, number>();
  for (const [segmentPosition, segment] of segments.entries()) {
    const segmentIndex = segment.segmentIndex ?? segmentPosition;
    const segmentMeta = manifest.segments.find((entry) => entry.index === segmentIndex);
    const fps = sidecars[segmentIndex]?.fps
      || segmentMeta?.frameRate
      || (manifest.frameRate > 0 ? manifest.frameRate : 20);
    for (const track of segment.tracks) {
      if (track.boxes.length) {
        const frame = track.boxes[track.boxes.length >> 1].frame;
        midOf.set(track.id, segmentMeta
          ? segmentMeta.startSeconds + (frame - segmentMeta.startFrame) / fps
          : frame / fps);
      }
    }
  }
  const read: DirectionStretch[] = [];
  stretches.forEach(([from, to], i) => {
    // the first and last stretch reach the ends of the recording
    const lo = i === 0 ? -Infinity : from;
    const hi = i === stretches.length - 1 ? Infinity : stretches[i + 1][0];
    const own = sidecars.map((sc) => {
      if (!sc) return null;
      const kept: BallSidecar["kits"] = {};
      for (const [id, v] of Object.entries(sc.kits ?? {})) {
        const t = midOf.get(id);
        if (t !== undefined && t >= lo && t < hi) kept[id] = v;
      }
      return { ...sc, kits: kept };
    });
    const one = readDirection(play, own, bibKit(own), [lo, hi]);
    // finite bounds: the data is saved as JSON, where Infinity becomes null
    if (one) read.push({ from: i === 0 ? 0 : from, to: Number.isFinite(hi) ? hi : DIRECTION.openEndSeconds, kits: one.kits, bib: one.bib, defendsZero: [...one.defendsZero] });
  });
  if (!read.length) return null;
  const first = read[0];
  return directionFromData({
    kits: first.kits,
    bib: first.bib,
    defendsZero: read.flatMap((r) => r.defendsZero),
    stretches: read.length > 1 ? read : undefined,
  });
}

/** The two sides' shirts and, per window, the side defending x = 0, over [span] (everything without one). */
function readDirection(
  play: Parameters<typeof goalContext>[0],
  sidecars: Array<BallSidecar | null>,
  bib: BibKit | null,
  span: [number, number] | null,
): { kits: [Lab, Lab]; bib: BibKit | null; defendsZero: Map<number, 0 | 1> } | null {
  const { manifest, segments, kits } = play;
  const pitch = pitchSizeOf(manifest);
  if (!pitch || !segments || !kits) return null;
  let sideKits: [Lab, Lab] | null = null;
  if (bib) {
    const shown = bibObservedKits(sidecars, bib);
    if (!shown) return null;
    sideKits = shown;
  } else {
    const observed = observedTeamKits(sidecars);
    if (!observed) return null;
    sideKits = observed.kits;
  }
  const sideOf = sideOfShirt(sideKits, bib);
  const acc = new Map<number, { n: [number, number]; sx: [number, number] }>();
  for (const [segmentPosition, segment] of segments.entries()) {
    const segmentIndex = segment.segmentIndex ?? segmentPosition;
    const segmentMeta = manifest.segments.find((entry) => entry.index === segmentIndex);
    const fps = sidecars[segmentIndex]?.fps
      || segmentMeta?.frameRate
      || (manifest.frameRate > 0 ? manifest.frameRate : 20);
    const step = Math.max(1, Math.round(fps * DIRECTION.stepSeconds));
    for (const track of segment.tracks) {
      const side = sideOf(kits.get(track.id));
      if (side === null) continue;
      for (const box of track.boxes) {
         if ((box.frame - (segmentMeta?.startFrame ?? 0)) % step) continue;
         const t = segmentMeta
           ? segmentMeta.startSeconds + (box.frame - segmentMeta.startFrame) / fps
           : box.frame / fps;
        if (span && (t < span[0] || t >= span[1])) continue;
        if (play.inPlay?.length && !inSpans(play.inPlay, t)) continue;
        const p = interpolatePitchPosition(box.x + box.w / 2, box.y + box.h, manifest as TrackingManifest);
        if (!p || p.x < 0 || p.x > pitch.length || p.y < 0 || p.y > pitch.width) continue;
        const k = Math.floor(t / DIRECTION.windowSeconds);
        const w = acc.get(k) ?? { n: [0, 0], sx: [0, 0] };
        w.n[side]++; w.sx[side] += p.x;
        acc.set(k, w);
      }
    }
  }
  /** per window: the side that defends x = 0 */
  const defendsZero = new Map<number, 0 | 1>();
  const sizes = [...acc.values()].map((w) => w.n[0] + w.n[1]).sort((a, b) => a - b);
  const typical = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  for (const [k, w] of acc) {
    if (w.n[0] < DIRECTION.minDots || w.n[1] < DIRECTION.minDots) continue;
    if (w.n[0] + w.n[1] < DIRECTION.minShareOfMedian * typical) continue;
    const m0 = w.sx[0] / w.n[0], m1 = w.sx[1] / w.n[1];
    if (Math.abs(m0 - m1) < DIRECTION.minGapMetres) continue;
    defendsZero.set(k, m0 < m1 ? 0 : 1);
  }
  if (!defendsZero.size) return null;
  return { kits: sideKits, bib: bib ?? null, defendsZero };
}

/** Which side a shirt is on: by the bib when one side wears bibs, else the nearer of the two sides' shirts. */
function sideOfShirt(kits: [Lab, Lab], bib: BibKit | null | undefined): PitchDirection["sideOf"] {
  if (bib) return (kit) => (kit ? (isBibKit(kit, bib) ? 0 : 1) : null);
  const [k0, k1] = kits;
  return (kit) => (kit ? (kitDistance(kit, k0) <= kitDistance(kit, k1) ? 0 : 1) : null);
}

/** The PitchDirection its plain data describes; computeDirection builds every one through here. */
export function directionFromData(data: DirectionData): PitchDirection {
  const whole = readStretch({ from: -Infinity, to: Infinity, kits: data.kits, bib: data.bib, defendsZero: data.defendsZero });
  const parts = (data.stretches ?? []).map((st) => ({ st, read: readStretch(st) }));
  /** the stretch t falls in, else the nearest one */
  const at = (t: number) => {
    if (!parts.length) return whole;
    let best = parts[0];
    let bestGap = Infinity;
    for (const p of parts) {
      const gap = t < p.st.from ? p.st.from - t : t >= p.st.to ? t - p.st.to : 0;
      if (gap < bestGap) { best = p; bestGap = gap; }
    }
    return best.read;
  };
  return {
    kits: data.kits,
    sideOf: (kit, t) => (t === undefined ? whole : at(t)).sideOf(kit),
    kitsAt: (t) => at(t).kits,
    attacking: (goalX, t) => at(t).attacking(goalX, t),
    data,
  };
}

/** One stretch's side-of-shirt and attacking-end functions. Borrowing never reaches outside its own windows. */
function readStretch(st: DirectionStretch): { kits: [Lab, Lab]; sideOf: (kit: Lab | null | undefined) => 0 | 1 | null; attacking: (goalX: number, t: number) => 0 | 1 | null } {
  const defendsZero = new Map(st.defendsZero);
  // the stretch's own verdict, when its windows agree
  const votes = [0, 0];
  for (const [, side] of st.defendsZero) votes[side]++;
  const lead: 0 | 1 = votes[0] >= votes[1] ? 0 : 1;
  const whole = st.defendsZero.length >= DIRECTION.minAgreeing && votes[lead] >= DIRECTION.stretchAgreeShare * st.defendsZero.length
    && Number.isFinite(st.from) ? lead : null;
  const attacking = (goalX: number, t: number): 0 | 1 | null => {
    const k = Math.floor(t / DIRECTION.windowSeconds);
    for (let d = 0; d <= DIRECTION.maxBorrow; d++) {
      // the window itself, then earlier before later: an end switch happens at a
      // break, so the play just before a goal is the better neighbour
      for (const kk of d === 0 ? [k] : [k - d, k + d]) {
        const zero = defendsZero.get(kk);
        if (zero === undefined) continue;
        const defending = goalX === 0 ? zero : (1 - zero) as 0 | 1;
        return (1 - defending) as 0 | 1;
      }
    }
    if (whole === null) return null;
    const defending = goalX === 0 ? whole : (1 - whole) as 0 | 1;
    return (1 - defending) as 0 | 1;
  };
  return { kits: st.kits, sideOf: sideOfShirt(st.kits, st.bib), attacking };
}

/** The shot context of a loaded recording: pitch-mapped ball samples and in-play spans. */
export function shotContext(play: {
  manifest: Pick<TrackingManifest, "width" | "height" | "pitchModel" | "frameRate" | "duration" | "segments">;
  sidecars?: Array<BallSidecar | null> | null;
  inPlay?: Array<[number, number]> | null;
}): ShotContext {
  return { ball: ballOnPitch(play.manifest, play.sidecars), inPlay: play.inPlay };
}

/** Old recordings without in-play metadata remain eligible. */
export function inSpans(spans: Array<[number, number]> | null | undefined, t: number): boolean {
  return !spans?.length || spans.some(([start, end]) => t >= start && t <= end);
}

const ballCache = new WeakMap<object, WeakMap<object, BallPoint[]>>();

/** Every ball-tracker sample of the sidecars on the pitch, metres, by time. Empty without a pitch model. */
export function ballOnPitch(
  manifest: Pick<TrackingManifest, "width" | "height" | "pitchModel" | "frameRate" | "segments">,
  sidecars: Array<BallSidecar | null> | null | undefined,
): BallPoint[] {
  if (!sidecars) return [];
  const hit = ballCache.get(sidecars)?.get(manifest);
  if (hit) return hit;
  const out: BallPoint[] = [];
  if (manifest.pitchModel) {
    for (const [segmentIndex, sc] of sidecars.entries()) {
      const segment = manifest.segments.find((item) => item.index === segmentIndex);
      const fps = sc?.fps && sc.fps > 0
        ? sc.fps
        : segment?.frameRate ?? manifest.frameRate;
      for (const [f, x, y] of sc?.ball ?? []) {
        const p = interpolatePitchPosition(x, y, manifest as TrackingManifest);
        const rate = fps > 0 ? fps : 20;
        const t = segment
          ? segment.startSeconds + (f - segment.startFrame) / rate
          : f / rate;
        if (p) out.push({ t, p: [p.x, p.y] });
      }
    }
  }
  out.sort((a, b) => a.t - b.t);
  let byManifest = ballCache.get(sidecars);
  if (!byManifest) {
    byManifest = new WeakMap();
    ballCache.set(sidecars, byManifest);
  }
  byManifest.set(manifest, out);
  return out;
}

export type DetectedGoal = {
  t: number;
  /** the last player to touch it, when a touch was seen */
  trackId: string | null;
  kit: Lab | null;
  /** seconds between that touch and the goal */
  lead: number | null;
  /** frame of that touch */
  touchF: number | null;
  /** which goal the ball went into (0 or the pitch length), when known */
  goalX?: number | null;
  /**
   * The last touch was by the side DEFENDING that goal: an own goal. It has no
   * scorer (trackId and touchF are null) and `kit` is the attacking side's shirt,
   * so every consumer that sides a goal by `kit` credits the right team and none
   * calls it anybody's goal (2026-10-25).
   */
  ownGoal?: boolean;
  /** the defender or keeper whose touch put it in */
  ownGoalTrackId?: string | null;
};

export type DetectedShot = { t: number; trackId: string | null; kit: Lab | null; touchF: number | null };

/** The pitch in metres, for telling a goalkeeper's touch from the shot. */
export type PitchSize = { length: number; width: number };

export function pitchSizeOf(manifest: Pick<TrackingManifest, "pitchModel">): PitchSize | null {
  const m = manifest.pitchModel;
  return m && m.pitchWidthMetres > 0 && m.pitchHeightMetres > 0 ? { length: m.pitchWidthMetres, width: m.pitchHeightMetres } : null;
}

export const KEEPER = {
  /**
   * a touch with the player's feet this close to the goal line... On the
   * 19 Sep game every keeper touch was within 1.2 m of the line and every
   * real shooter at least 1.7 m out (3 m nulled real shots, 2026-09-26).
   */
  lineMetres: 1.4,
  /** ...and this close to the middle of it is the goalkeeper's, metres */
  halfWidthMetres: 4,
  /**
   * A keeper who stands further out is known by where he spends the spell:
   * a track with at least `spellTouches` touches within `spellSeconds` of the
   * shot, `spellShare` of them in the goal area being attacked, spread over at
   * least `spellSpanSeconds` (so three touches in one scramble do not make a
   * keeper). On recording 392 the rush goalie took the ball 3 m out, beyond
   * `lineMetres`, and was credited with the shot he was receiving; 8 of his
   * 10 touches that minute were in his own goal area. The match's real
   * keepers sit at 95-100%.
   */
  spellSeconds: 60,
  spellTouches: 3,
  spellShare: 0.75,
  spellSpanSeconds: 10,
} as const;

export const STRIKE = {
  /**
   * The goal area: this deep from the goal line and this far either side of
   * its middle, metres. A touch in it is a finish, a save, a block or a
   * scramble, and is only credited as the shot when the ball came to it from
   * outside the area.
   */
  areaDepthMetres: 5,
  areaHalfWidthMetres: 7,
  /**
   * A touch this close to the goal line, met by a ball that was already
   * heading into the mouth from further out, is a save or a block: the shot
   * was the earlier touch's. (Rec 392, 56:56: a shot from 9 m was credited to
   * the player it reached 1.6 m off the line.)
   */
  deflectMetres: 2.5,
  /**
   * ...and the ball reached it at least this fast, m/s (about 43 km/h): a
   * shot. A slower ball is a pass, and the touch on it the finish (the 19 Sep
   * game's real close-range shooters, 1.7 m out).
   */
  shotSpeed: 12,
  /** "heading into the mouth": the line through the two touches crosses the goal line this close to its middle, metres */
  mouthHalfWidthMetres: 4,
  /** ...and the later touch is at least this much nearer the goal line, metres */
  approachMetres: 1,
  /** a touch more than this long before the next one is not the ball that reached it, seconds */
  flightSeconds: 3,
  /**
   * No shot flies faster than this, m/s (about 115 km/h). A "striker" whose
   * ball would have had to go faster to reach the goal mouth when it did did
   * not strike it: the ball tracker jumped (rec 392, 68:24: a spare ball
   * lying in the goal) or the real striker was not seen. Credit goes to
   * nobody rather than to him.
   */
  maxBallSpeed: 32,
} as const;

export const KICKOFF = {
  /**
   * A shot "on target" this soon after a goal, with the ball at the centre
   * spot just before it, is the kick-off -- the ball tracker or goals.py saw
   * a ball in a goal mouth (often the one just scored, or a spare) while the
   * game restarted (rec 392, 68:24). It is dropped.
   */
  afterGoalSeconds: 120,
  /** the centre-spot touch is this close to the spot, metres... */
  radiusMetres: 3,
  /** ...and this long before the shot at most, seconds */
  leadSeconds: 4,
} as const;

export const SHOT = {
  /** Search for the ball's arrival from this long before an event, seconds. */
  lookbackSeconds: 1.5,
  /** ...through this long after it, seconds. */
  lookaheadSeconds: 0.2,
  /** A ball step this fast counts as travelling, metres per second. */
  minBallSpeed: 5,
  /** Faster steps are tracker jumps between balls, metres per second. */
  maxBallSpeed: 45,
  /** Samples farther apart than this are not one step, seconds. */
  maxStepSeconds: 0.5,
  /** Shot events closer than this are one shot; keep the first, seconds. */
  mergeSeconds: 4,
} as const;

/** Touches with t in [from, to], by binary search (touches are sorted by frame). */
function touchesBetween(touches: Touch[], from: number, to: number): Touch[] {
  let lo = 0;
  let hi = touches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (touches[mid].t < from) lo = mid + 1; else hi = mid;
  }
  const out: Touch[] = [];
  for (let k = lo; k < touches.length && touches[k].t <= to; k++) out.push(touches[k]);
  return out;
}

/**
 * Which goal the event happened at: the end nearest the ball among the
 * touches within 1.5 s of it (the ball is in, or arriving at, a goal mouth),
 * else nearest the latest touch before it.
 */
function attackedGoalX(touches: Touch[], t: number, fallback: Touch | undefined, pitch: PitchSize): number | null {
  let best: { d: number; x: number } | null = null;
  for (const c of touchesBetween(touches, t - 1.5, t + 1.5)) {
    const p = c.ball ?? c.foot;
    if (!p) continue;
    for (const x of [0, pitch.length]) {
      const d = Math.abs(p[0] - x);
      if (!best || d < best.d) best = { d, x };
    }
  }
  if (best) return best.x;
  const at = fallback?.foot ?? fallback?.ball ?? null;
  return at ? (at[0] < pitch.length / 2 ? 0 : pitch.length) : null;
}

/**
 * Who struck it, walking back from the event through the touches in the
 * window (newest first). The rules, from recording 392 (first real match,
 * 2026-10-04) and the 19 Sep game:
 *
 *   1. Never the goalkeeper. A keeper is a track with a touch in the goal
 *      mouth at the end being attacked (KEEPER.lineMetres), or one who spent
 *      the spell in that goal area (KEEPER.spell*). Every touch of his is
 *      skipped. Shirt colour is not used: a keeper's kit often looks like the
 *      attackers' and it took real shooters' credit away.
 *   2. A touch outside the goal area is the strike.
 *   3. A touch inside the goal area is the strike only if the ball came to it
 *      from outside the area (a pass or cross finished from close in) --
 *      unless it was within STRIKE.deflectMetres of the line and the ball was
 *      already flying into the mouth at shot speed: then it was a save or a
 *      block, that track is skipped and the earlier touch is the strike.
 *   4. If the ball reached it from another touch inside the area, it was a
 *      scramble and nobody can be named.
 *   5. The ball must be able to get from the striker to the goal mouth in
 *      time (STRIKE.maxBallSpeed); otherwise nobody is named.
 *
 * Without a pitch model this falls back to the plain last touch.
 */
function strikerBefore(touches: Touch[], t: number, window: number, pitch: PitchSize | null): Touch | null {
  const candidates = touchesBetween(touches, t - window, t + 0.5).reverse();
  if (!candidates.length) return null;
  if (!pitch) return candidates[0];
  const goalX = attackedGoalX(touches, t, candidates[0], pitch);
  if (goalX === null) return candidates[0];
  const mid = pitch.width / 2;
  const depth = (p: [number, number]) => Math.abs(p[0] - goalX);
  const inArea = (c: Touch) => {
    const p = c.foot ?? c.ball;
    return !!p && depth(p) <= STRIKE.areaDepthMetres && Math.abs(p[1] - mid) <= STRIKE.areaHalfWidthMetres;
  };
  const inMouth = (c: Touch) => !!c.foot
    && depth(c.foot) <= KEEPER.lineMetres
    && Math.abs(c.foot[1] - mid) <= KEEPER.halfWidthMetres;
  const skipped = new Set(candidates.filter(inMouth).map((c) => c.trackId));
  const spellKeeper = (trackId: string): boolean => {
    const spell = touchesBetween(touches, t - KEEPER.spellSeconds, t + KEEPER.spellSeconds).filter((c) => c.trackId === trackId && (c.foot ?? c.ball));
    if (spell.length < KEEPER.spellTouches || spell[spell.length - 1].t - spell[0].t < KEEPER.spellSpanSeconds) return false;
    return spell.filter(inArea).length >= KEEPER.spellShare * spell.length;
  };
  const keeperChecked = new Map<string, boolean>();
  const isKeeper = (trackId: string) => {
    if (skipped.has(trackId)) return true;
    if (!keeperChecked.has(trackId)) keeperChecked.set(trackId, spellKeeper(trackId));
    return keeperChecked.get(trackId)!;
  };
  // the ball reached the goal mouth here: the first save/block touch after the strike, else the event itself
  const reached = (striker: Touch): { t: number; at: [number, number] } | null => {
    const after = touchesBetween(touches, striker.t + 0.01, t + 0.5)
      .find((c) => c.trackId !== striker.trackId && inArea(c) && (c.ball ?? c.foot));
    if (after) return { t: after.t, at: (after.ball ?? after.foot)! };
    const p = striker.ball ?? striker.foot;
    return p ? { t, at: [goalX, Math.min(Math.max(p[1], mid - STRIKE.mouthHalfWidthMetres), mid + STRIKE.mouthHalfWidthMetres)] } : null;
  };
  const plausible = (striker: Touch): Touch | null => {
    const p = striker.ball ?? striker.foot;
    const r = reached(striker);
    // a touch at (or after) the moment the ball was seen there cannot be timed: no verdict
    if (!p || !r || r.t - striker.t < 0.25) return striker;
    const metres = Math.hypot(r.at[0] - p[0], r.at[1] - p[1]);
    return metres <= STRIKE.maxBallSpeed * (r.t - striker.t) ? striker : null;
  };
  /** the ball from p to q was heading into the goal mouth */
  const goalward = (p: [number, number], q: [number, number]) => {
    if (depth(q) > depth(p) - STRIKE.approachMetres) return false;
    const y = q[1] + ((q[1] - p[1]) * depth(q)) / (depth(p) - depth(q));
    return Math.abs(y - mid) <= STRIKE.mouthHalfWidthMetres;
  };
  for (let k = 0; k < candidates.length; k++) {
    const c = candidates[k];
    if (isKeeper(c.trackId)) continue;
    if (!inArea(c)) return plausible(c);
    // the start of this player's run of touches, and the touch the ball came from before it
    let first = k;
    while (first + 1 < candidates.length && candidates[first + 1].trackId === c.trackId) first++;
    const c0 = candidates[first];
    const before = touchesBetween(touches, c0.t - STRIKE.flightSeconds, c0.t - 0.01).reverse().find((x) => x.trackId !== c.trackId) ?? null;
    if (!before) return plausible(c);
    const from = before.ball ?? before.foot;
    const to = c0.ball ?? c0.foot;
    // the ball came from inside the area: off the keeper (a rebound) the touch is the strike, off anyone
    // else it was a scramble and nobody can say who struck it
    if (inArea(before)) return isKeeper(before.trackId) ? plausible(c) : null;
    const near = c0.foot ?? c0.ball;
    const fast = !!from && !!to && Math.hypot(to[0] - from[0], to[1] - from[1]) >= STRIKE.shotSpeed * (c0.t - before.t);
    if (from && to && near && depth(near) <= STRIKE.deflectMetres && fast && goalward(from, to)) {
      skipped.add(c.trackId); // a save or a block: the strike was earlier
      k = first;
      continue;
    }
    return plausible(c);
  }
  return null;
}

/**
 * Goals the detector saw, each at the moment the ball went in and with the
 * player who scored it (never the goalkeeper).
 *
 * With a pitch model and ball positions (the sidecar samples, `ballOnPitch`,
 * plus the touches' own ball positions), a goals.py goal counts only when:
 *   1. a restart from the halfway line (RESTART) follows it within
 *      GOAL.restartSeconds -- what answers a goal and nothing else does
 *      (rec 392: 53:06 and 53:19 were a scramble and a keeper walking out);
 *   2. the ball was seen entering a goal mouth: the latest visit up to
 *      GOAL.lookbackSeconds before goals.py's time, and not followed by the ball
 *      going to the other goal's area before it. Its start is the goal's time,
 *      and the scorer is the strike before it (`strikerBefore`).
 * goals.py events answered by the same restart are one goal; the first of them
 * (in time) that finds the ball's entry sets it -- a later one sees the ball
 * being fetched out of the net. Search never goes back past the previous
 * restart. Goals that no restart answers, or whose ball was never seen in a
 * mouth, are dropped.
 *
 * The end of a stretch of game or of the recording (`context.ends`) answers a
 * goal too: the last goal before full time has no kick-off after it.
 *
 * Without a pitch model or any ball position: the old rule (events within
 * GOAL.mergeSeconds merged to the last, the last touch before it credited).
 */
export function detectedGoals(events: BundleEvent[], touches: Touch[], pitch: PitchSize | null = null, context: GoalContext = {}): DetectedGoal[] {
  const samples = pitch ? ballSamples(context.ball ?? [], touches) : [];
  if (!pitch || !samples.length) {
    return mergedGoalTimes(events).map((t) => credit(t, touches, pitch, null, context.direction ?? null));
  }
  const raw = events.filter((e) => e.type.toLowerCase() === "goal").map((e) => e.t).sort((a, b) => a - b);
  const restarts = halfwayRests(samples, pitch);
  // the end of a stretch of game (or of the recording) answers the last goal before it
  const answers: Array<[number, number]> = [...restarts, ...(context.ends ?? []).map((e): [number, number] => [e, e])]
    .sort((a, b) => a[0] - b[0]);
  const groups = new Map<number, number[]>();
  for (const t of raw) {
    const k = answers.findIndex(([start]) => start >= t - 2 && start <= t + GOAL.restartSeconds);
    if (k < 0) continue;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const out: DetectedGoal[] = [];
  for (const [k, times] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    const [kickoff] = answers[k];
    // never look back past the restart that answered the previous goal
    const floor = restarts.reduce((m, [, end]) => (end < times[0] - 2 && end > m ? end : m), -Infinity);
    let at: { t: number; goalX: number } | null = null;
    for (const t of times) {
      at = entryIntoMouth(samples, Math.max(t - GOAL.lookbackSeconds, floor), Math.min(t + 1, kickoff), pitch);
      if (at !== null) break;
    }
    if (at !== null) out.push(credit(at.t, touches, pitch, at.goalX, context.direction ?? null));
  }
  return out;
}

/**
 * A goal at t credited the way detectedGoals credits one (the strike before
 * it, never the keeper; an own goal when the last touch was the defending
 * side's). For goals a player confirmed at a moment the detector did not keep
 * (goalReview).
 */
export function creditGoalAt(t: number, touches: Touch[], pitch: PitchSize | null, goalX: number | null = null, direction: PitchDirection | null = null): DetectedGoal {
  return credit(t, touches, pitch, goalX, direction);
}

/** The ball's last entry into a goal mouth in the GOAL.lookbackSeconds before t, with that goal's end. */
export function mouthEntryBefore(t: number, touches: Touch[], pitch: PitchSize | null, context: GoalContext = {}): { t: number; goalX: number } | null {
  if (!pitch || !context.ball?.length) return null;
  const samples = ballSamples(context.ball, touches);
  return entryIntoMouth(samples, t - GOAL.lookbackSeconds, t + 1, pitch);
}

function credit(t: number, touches: Touch[], pitch: PitchSize | null, goalX: number | null = null, direction: PitchDirection | null = null): DetectedGoal {
  const touch = strikerBefore(touches, t, GOAL.scorerSeconds, pitch);
  const end = goalX ?? (pitch ? attackedGoalX(touches, t, touch ?? undefined, pitch) : null);
  const goal: DetectedGoal = { t, trackId: touch?.trackId ?? null, kit: touch?.kit ?? null, lead: touch ? round1(t - touch.t) : null, touchF: touch?.f ?? null, goalX: end };
  const attacking = direction && end !== null ? direction.attacking(end, t) : null;
  if (!direction || attacking === null) return goal;
  // the side is the one attacking that end, in its own shirt: every chance at
  // one end of one stretch goes to the same team, whoever touched it last
  // (live N6E3L7 after d19bd65: 9:00 and 20:30, both the orange bibs into
  // x = 0, showed as Home and Away because the toucher's own shirt was matched
  // to the room's colours one by one)
  const sideKit = (direction.kitsAt?.(t) ?? direction.kits)[attacking];
  const strikerSide = touch ? direction.sideOf(touch.kit, touch.t) : null;
  if (touch && strikerSide !== null && strikerSide !== attacking) {
    // The last touch was the defending side's. Nearly always that is a block,
    // a save or a clearance after an attacker's shot, not the ball going in
    // off him: on recording 412 (2026-11-06) 8 of 11 "own goals" had an
    // attacker's touch 1-6 s before, and the other 3 were defenders passing
    // among themselves. So the attacker who last had it is credited, and it
    // is an own goal only when no attacker touched it in GOAL.scorerSeconds.
    const attacker = touchesBetween(touches, t - GOAL.scorerSeconds, touch.t).reverse()
      .find((c) => c.trackId !== touch.trackId && direction.sideOf(c.kit, c.t) === attacking);
    if (attacker) {
      return { t, trackId: attacker.trackId, kit: sideKit, lead: round1(t - attacker.t), touchF: attacker.f, goalX: end };
    }
    return { t, trackId: null, kit: sideKit, lead: null, touchF: null, goalX: end, ownGoal: true, ownGoalTrackId: touch.trackId };
  }
  // credited or not, the goal counts for the side attacking that end
  return { ...goal, kit: sideKit };
}

/** The ball tracker's samples and the touches' ball positions together, by time. */
function ballSamples(ball: BallPoint[], touches: Touch[]): BallPoint[] {
  const out = ball.slice();
  for (const c of touches) if (c.ball) out.push({ t: c.t, p: c.ball });
  return out.sort((a, b) => a.t - b.t);
}

/** [start, end] of every spell of the ball set down on the halfway line (RESTART), seconds. */
function halfwayRests(samples: BallPoint[], pitch: PitchSize): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < samples.length;) {
    const { t, p } = samples[i];
    if (Math.abs(p[0] - pitch.length / 2) > RESTART.halfwayMetres || p[1] < 0 || p[1] > pitch.width) { i++; continue; }
    let j = i;
    while (j + 1 < samples.length
      && samples[j + 1].t - samples[j].t <= RESTART.gapSeconds
      && Math.hypot(samples[j + 1].p[0] - p[0], samples[j + 1].p[1] - p[1]) <= RESTART.stillMetres) j++;
    if (samples[j].t - t >= RESTART.seconds) { out.push([t, samples[j].t]); i = j + 1; } else i++;
  }
  return out;
}

/**
 * When the ball last went into a goal mouth in [from, to]: the start of the
 * latest spell of samples in a mouth. Null when there was none, or when the
 * ball was in the other goal's area after it (that visit was not the goal).
 */
function entryIntoMouth(samples: BallPoint[], from: number, to: number, pitch: PitchSize): { t: number; goalX: number } | null {
  const mid = pitch.width / 2;
  const mouthOf = (p: [number, number]): number | null => {
    for (const x of [0, pitch.length]) {
      const depth = x === 0 ? p[0] : pitch.length - p[0];
      if (depth >= -GOAL.netMetres && depth <= GOAL.mouthDepthMetres && Math.abs(p[1] - mid) <= GOAL.mouthHalfWidthMetres) return x;
    }
    return null;
  };
  let last: { start: number; end: number; goalX: number } | null = null;
  let open = false;
  for (const s of samples) {
    if (s.t < from) continue;
    if (s.t > to) break;
    const g = mouthOf(s.p);
    if (g === null) { open = false; continue; }
    if (open && last && last.goalX === g && s.t - last.end <= GOAL.spellGapSeconds) last.end = s.t;
    else last = { start: s.t, end: s.t, goalX: g };
    open = true;
  }
  if (!last) return null;
  const other = pitch.length - last.goalX;
  const away = samples.some((s) => s.t > last!.end && s.t <= to
    && Math.abs(s.p[0] - other) <= STRIKE.areaDepthMetres && Math.abs(s.p[1] - mid) <= STRIKE.areaHalfWidthMetres);
  return away ? null : { t: last.start, goalX: last.goalX };
}

function mergedGoalTimes(events: BundleEvent[]): number[] {
  const goals = events.filter((e) => e.type.toLowerCase() === "goal").map((e) => e.t).sort((a, b) => a - b);
  const merged: number[] = [];
  for (const t of goals) {
    if (merged.length && t - merged[merged.length - 1] <= GOAL.mergeSeconds) merged[merged.length - 1] = t;
    else merged.push(t);
  }
  return merged;
}

/** The restart after a goal: the ball at the centre spot shortly after one (KICKOFF). */
function isKickoff(t: number, goals: number[], touches: Touch[], pitch: PitchSize | null): boolean {
  if (!pitch || !goals.some((g) => g < t && t - g <= KICKOFF.afterGoalSeconds)) return false;
  return touchesBetween(touches, t - KICKOFF.leadSeconds, t).some((c) => {
    const p = c.ball ?? c.foot;
    return !!p && Math.hypot(p[0] - pitch.length / 2, p[1] - pitch.width / 2) <= KICKOFF.radiusMetres;
  });
}

/**
 * Shots on target (the ball seen inside a goal mouth), each with the player
 * who struck it -- never the goalkeeper, and nobody when no touch can have
 * been the strike. Kick-offs read as shots are dropped.
 */
export function detectedShots(
  events: BundleEvent[],
  touches: Touch[],
  pitch: PitchSize | null = null,
  context: ShotContext = {},
): DetectedShot[] {
  const goals = events.filter((e) => e.type.toLowerCase() === "goal").map((e) => e.t);
  const ball = (context.ball ?? []).slice().sort((a, b) => a.t - b.t);
  const out: DetectedShot[] = [];
  for (const e of events
    .filter((e) => e.type.toLowerCase() === "shot")
    .sort((a, b) => a.t - b.t)) {
    if (isKickoff(e.t, goals, touches, pitch)) continue;
    if (context.inPlay !== undefined && !inSpans(context.inPlay, e.t)) continue;
    if (ball.length) {
      const from = e.t - SHOT.lookbackSeconds;
      const to = e.t + SHOT.lookaheadSeconds;
      const hasShotStep = ball.some((sample, i) => {
        if (i === 0 || sample.t < from || sample.t > to) return false;
        const previous = ball[i - 1];
        if (previous.t < from) return false;
        const dt = sample.t - previous.t;
        if (dt <= 0 || dt > SHOT.maxStepSeconds) return false;
        const speed = Math.hypot(sample.p[0] - previous.p[0], sample.p[1] - previous.p[1]) / dt;
        return speed >= SHOT.minBallSpeed && speed <= SHOT.maxBallSpeed;
      });
      if (!hasShotStep) continue;
    }
    if (out.length && e.t - out[out.length - 1].t < SHOT.mergeSeconds) continue;
    const touch = strikerBefore(touches, e.t, GOAL.shooterSeconds, pitch);
    out.push({ t: e.t, trackId: touch?.trackId ?? null, kit: touch?.kit ?? null, touchF: touch?.f ?? null });
  }
  return out;
}

/** Which side a shirt is on under a pick, or null. */
export function sideOfKit(kit: Lab | null, pick: TeamPick | null): 0 | 1 | null {
  if (!kit || !pick) return null;
  return sideOfPick(kit, pick);
}

/** One player's share of the dribbles, goals and shots, by their claimed parts. */
export function playerMoments(parts: ClaimedPart[], dribbles: Dribble[], goals: DetectedGoal[], shots: DetectedShot[]) {
  const mine = mineTest(parts);
  const is = (trackId: string | null, f: number | null) => trackId !== null && f !== null && mine({ trackId, f } as Touch);
  const own = dribbles.filter((d) => is(d.trackId, d.f0));
  return {
    dribbles: own,
    dribblesWon: own.filter((d) => d.outcome === "won").length,
    dribblesLost: own.filter((d) => d.outcome === "lost").length,
    goals: goals.filter((g) => is(g.trackId, g.touchF)),
    shots: shots.filter((x) => is(x.trackId, x.touchF)),
  };
}
