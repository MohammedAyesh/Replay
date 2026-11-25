/**
 * Moments that are yours.
 *
 * Until now a claim earned a clip for every bundle event (goal, shot on
 * target, kick-off) that happened while the claimant was on the pitch --
 * "you were there", not "you did it". On a two-hour game that is eighty
 * shots, almost all of them other people's.
 *
 * With ball data the claim can say what the claimant did: the goals and shots
 * whose last touch was theirs, their successful dribbles, the long passes they
 * found a team-mate with. Each becomes a moment, and each carries a follow
 * path -- the claimant's own position through the clip's sixteen seconds --
 * so the exported clip is framed on them instead of the whole panorama.
 */
import type { CropKeyframe, TrackingManifest, TrackingSegmentPayload } from "@workspace/db";
import type { DeepReadonly } from "./claimBundleSegments";

import type { ChainEarnedClip } from "./claimChainState";
import {
  shotContext,
  inSpans,
  detectedShots,
  pitchSizeOf,
  kitOfParts,
  passEvents,
  playerMoments,
  playerPlay,
  seedTeams,
  sideOfKit,
  type ClaimedPart,
} from "./matchPlay";
import { confirmedGoals, type GoalVote } from "./goalReview";
import type { RecordingPlay } from "./matchPlayLoad";
import { trustedBall } from "./ballTrust";
import { clipPartsToMatchWindow } from "./matchWindow";

/** [tracking seconds, centre x, centre y] -- the claimant in the frame, as fractions of it. */
export type FollowPoint = [number, number, number];

export type PersonalMoment = ChainEarnedClip & { follow?: FollowPoint[] };

type PersonalClockManifest = Pick<TrackingManifest, "frameRate" | "width" | "height"> & {
  segments?: TrackingManifest["segments"];
};

export const PERSONAL = {
  maxShots: 5,
  maxDribbles: 6,
  maxPasses: 8,
  /** a dribble moment is a won take-on over a short run, metres */
  dribbleMaxMetres: 12,
  /** a pass has to travel this far to be worth a clip, metres */
  longPassMetres: 12,
  /** half the clip, seconds (ensureClaimMomentUserClip cuts +/- 8 s) */
  halfWindow: 8,
} as const;

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/**
 * Where the claimant is, every second of a clip, as fractions of the frame.
 * Holes (off camera, between parts) keep the last known position so the
 * frame waits instead of jumping to the middle.
 */
export function followPath(
  parts: ClaimedPart[],
  segments: readonly DeepReadonly<TrackingSegmentPayload>[],
  manifest: PersonalClockManifest,
  centreSeconds: number,
): FollowPoint[] | undefined {
  const segmentClock = (trackId: string) => {
    const index = /^s(\d+):/.exec(trackId)?.[1];
    const metadata = index === undefined ? undefined : manifest.segments?.find((entry) => entry.index === Number(index));
    const fps = metadata?.frameRate && metadata.frameRate > 0
      ? metadata.frameRate
      : manifest.frameRate > 0 ? manifest.frameRate : 20;
    return { metadata, fps };
  };
  const frameAt = (trackId: string, time: number) => {
    const { metadata, fps } = segmentClock(trackId);
    return Math.round(metadata
      ? metadata.startFrame + (time - metadata.startSeconds) * fps
      : time * fps);
  };
  const timeAt = (trackId: string, frame: number) => {
    const { metadata, fps } = segmentClock(trackId);
    return metadata
      ? metadata.startSeconds + (frame - metadata.startFrame) / fps
      : frame / fps;
  };
  const tracks = new Map<string, readonly DeepReadonly<TrackingSegmentPayload["tracks"][number]["boxes"][number]>[]>();
  for (const segment of segments) for (const track of segment.tracks) tracks.set(track.id, track.boxes);
  const out: FollowPoint[] = [];
  let last: [number, number] | null = null;
  for (let k = -PERSONAL.halfWindow; k <= PERSONAL.halfWindow; k++) {
    const t = centreSeconds + k;
    const part = parts.find((p) => t >= timeAt(p.trackId, p.fromFrame)
      && t <= timeAt(p.trackId, p.toFrame + 1));
    const f = part ? frameAt(part.trackId, t) : 0;
    const boxes = part ? tracks.get(part.trackId) : undefined;
    const { fps } = part ? segmentClock(part.trackId) : { fps: manifest.frameRate > 0 ? manifest.frameRate : 20 };
    let best: { frame: number; x: number; y: number; w: number; h: number } | null = null;
    if (boxes?.length) {
      let lo = 0;
      let hi = boxes.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (boxes[mid].frame < f) lo = mid + 1; else hi = mid;
      }
      for (const i of [lo - 1, lo]) {
        const b = boxes[i];
        if (b && Math.abs(b.frame - f) <= fps / 2 && (!best || Math.abs(b.frame - f) < Math.abs(best.frame - f))) best = b;
      }
    }
    if (best) last = [(best.x + best.w / 2) / manifest.width, (best.y + best.h / 2) / manifest.height];
    if (last) out.push([t, last[0], last[1]]);
  }
  if (!out.length) return undefined;
  // positions before the first sighting take the first one
  const first = out[0];
  const filled: FollowPoint[] = [];
  for (let k = -PERSONAL.halfWindow; k <= PERSONAL.halfWindow; k++) {
    const t = centreSeconds + k;
    const hit = out.find((p) => p[0] === t) ?? (t < first[0] ? [t, first[1], first[2]] as FollowPoint : null);
    if (hit) filled.push(hit);
  }
  // a 3-point moving average: the tracker's box jitters, a camera should not
  return filled.map((p, i) => {
    const w = filled.slice(Math.max(0, i - 1), i + 2);
    return [p[0], w.reduce((s, q) => s + q[1], 0) / w.length, w.reduce((s, q) => s + q[2], 0) / w.length];
  });
}

/**
 * The follow path as crop keyframes for a clip cut from `startSeconds` to
 * `endSeconds` of the video: a 16:9 frame about a third of the panorama wide,
 * centred on the player, held inside the picture.
 */
export function followCrop(
  follow: FollowPoint[] | undefined,
  videoStartSeconds: number,
  startSeconds: number,
  endSeconds: number,
  sourceAspect: number,
): CropKeyframe[] {
  if (!follow?.length || endSeconds <= startSeconds) return [];
  const w = 0.34;
  const h = Math.min(1, (w * sourceAspect) / (16 / 9));
  const clampOrigin = (v: number, size: number) => Math.max(Math.min(0, 1 - size), Math.min(Math.max(0, 1 - size), v));
  const span = endSeconds - startSeconds;
  const frames: CropKeyframe[] = [];
  for (const [t, cx, cy] of follow) {
    const at = (t + videoStartSeconds - startSeconds) / span;
    if (at < -0.05 || at > 1.05) continue;
    frames.push({
      t: Math.max(0, Math.min(1, at)),
      x: clampOrigin(cx - w / 2, w),
      // players' boxes sit low in the frame; keep a little more above them
      y: clampOrigin(cy - h * 0.55, h),
      w,
      h,
    });
  }
  return frames;
}

export function personalMoments(
  play: RecordingPlay,
  parts: ClaimedPart[],
  segments: readonly DeepReadonly<TrackingSegmentPayload>[],
  manifest: TrackingManifest,
  /** players' verdicts on this recording's goal candidates: only confirmed goals are his goals (goalReview) */
  goalVotes: GoalVote[] = [],
  fallbackStats: { topSpeedAt?: number | null; topSpeedKmh?: number | null } = {},
): PersonalMoment[] {
  // A moment outside the recording's match window is not this match's: the
  // claimant's parts are cut to it before anything is credited to them.
  parts = clipPartsToMatchWindow(parts, manifest);
  if (!play.hasBall || !parts.length) return [];
  const pitch = pitchSizeOf(play.manifest);
  const goals = confirmedGoals(play, goalVotes);
  const shots = detectedShots(play.events, play.touches, pitch, shotContext(play));
  const own = playerMoments(parts, play.dribbles, goals, shots);
  const live = (t: number) => inSpans(play.inPlay, t);
  const pick = seedTeams(kitOfParts(parts, play.sidecars, play.manifest), play.kitOptions, play.bib ?? null);
  const passAnalysis = playerPlay(play.touches, passEvents(play.touches, pick), parts, Boolean(pick));
  const passes = passAnalysis.passes
    .filter((p) => p.give && p.completed && p.metres >= PERSONAL.longPassMetres && live(p.t0))
    .sort((a, b) => b.metres - a.metres)
    .slice(0, PERSONAL.maxPasses);
  const follow = (t: number) => followPath(parts, segments, manifest, t);
  const moments: PersonalMoment[] = [];
  for (const g of own.goals) {
    const path = follow(g.t);
    if (path) moments.push({ id: `me-goal-${Math.round(g.t)}`, title: `Your goal · ${clock(g.t)}`, momentSeconds: g.t, kind: "your-goal", status: "ready", follow: path });
  }
  for (const s of own.shots.slice(0, PERSONAL.maxShots)) {
    if (own.goals.some((g) => Math.abs(g.t - s.t) < 10)) continue;
    const path = follow(s.t);
    if (path) moments.push({ id: `me-shot-${Math.round(s.t)}`, title: `Your shot on target · ${clock(s.t)}`, momentSeconds: s.t, kind: "your-shot", status: "ready", follow: path });
  }
  // Only won take-ons over short runs make moments; favour the most beaten,
  // then the longest run.
  const runs = own.dribbles
    .filter((d) => d.outcome === "won" && d.metres !== null && d.metres <= PERSONAL.dribbleMaxMetres && live(d.t0))
    .sort((a, b) => b.beaten - a.beaten || b.metres! - a.metres!)
    .slice(0, PERSONAL.maxDribbles);
  for (const d of runs) {
    const t = (d.t0 + d.t1) / 2;
    const past = d.beaten === 1 ? "past 1 player" : `past ${d.beaten} players`;
    const path = follow(t);
    if (path) moments.push({ id: `me-dribble-${Math.round(d.t0)}`, title: `Your dribble · ${Math.round(d.metres ?? 0)} m ${past} · ${clock(d.t0)}`, momentSeconds: t, kind: "dribble", status: "ready", follow: path });
  }
  for (const p of passes) {
    const t = (p.t0 + p.t1) / 2;
    const path = follow(t);
    if (path) moments.push({ id: `me-pass-${Math.round(p.t0)}`, title: `Pass found · ${Math.round(p.metres)} m · ${clock(p.t0)}`, momentSeconds: t, kind: "long-pass", status: "ready", follow: path });
  }
  const ownTouches = play.touches
    .filter((touch) => parts.some((part) => part.trackId === touch.trackId && touch.f >= part.fromFrame && touch.f <= part.toFrame) && live(touch.t))
    .sort((a, b) => a.t - b.t);
  const spells: typeof ownTouches[] = [];
  for (const touch of ownTouches) {
    const spell = spells.at(-1);
    if (spell && touch.t - spell.at(-1)!.t <= 5) spell.push(touch);
    else spells.push([touch]);
  }
  const fallback: PersonalMoment[] = [];
  for (const spell of spells) {
    if (spell.length < 3 || spell.at(-1)!.t - spell[0]!.t < 2) continue;
    const t = (spell[0]!.t + spell.at(-1)!.t) / 2;
    const path = follow(t);
    if (path) fallback.push({
      id: `me-touch-spell-${Math.round(spell[0]!.t)}`,
      title: `Your touches · ${spell.length} · ${clock(spell[0]!.t)}`,
      momentSeconds: t, kind: "touch-spell", status: "ready", follow: path,
    });
  }
  const completedPasses = passAnalysis.passes.filter((p) =>
    p.give && p.completed && live(p.t0));
  for (const p of completedPasses) {
    const t = (p.t0 + p.t1) / 2;
    const path = follow(t);
    if (path) fallback.push({
      id: `me-pass-${Math.round(p.t0)}`,
      title: `Completed pass · ${Math.round(p.metres)} m · ${clock(p.t0)}`,
      momentSeconds: t, kind: "completed-pass", status: "ready", follow: path,
    });
  }
  if (Number.isFinite(fallbackStats.topSpeedAt) && Number.isFinite(fallbackStats.topSpeedKmh)
    && (fallbackStats.topSpeedKmh ?? 0) > 0 && live(fallbackStats.topSpeedAt!)) {
    const t = fallbackStats.topSpeedAt!;
    const path = follow(t);
    if (path) fallback.push({
      id: `me-fastest-run-${Math.round(t)}`,
      title: `Fastest run · ${fallbackStats.topSpeedKmh!.toFixed(1)} km/h · ${clock(t)}`,
      momentSeconds: t, kind: "fastest-run", status: "ready", follow: path,
    });
  }
  const selected: PersonalMoment[] = [];
  for (const candidate of [...moments, ...fallback]) {
    if (selected.some((kept) => Math.abs(kept.momentSeconds - candidate.momentSeconds) < PERSONAL.halfWindow * 2)) continue;
    selected.push(candidate);
    if (selected.length >= Math.max(4, moments.length)) break;
  }
  return selected.sort((a, b) => a.momentSeconds - b.momentSeconds);
}

/**
 * The goals the claimant was on the pitch for, from the app's own goal list.
 *
 * goals.py's raw "goal" events are not goals: on recording 392 sixteen of them
 * stood for seven real goals -- a kick-off wait, a stoppage before a penalty,
 * a keeper walking out, each its own event, and the real ones timed when play
 * stopped, up to fifteen seconds after the ball went in (so the clip opened on
 * the kick-off). Since 2026-10-25 only goals a player in the match confirmed
 * count (goalReview); before that, detectedGoals kept only events a restart answers, one per
 * restart, timed at the ball entering the mouth -- the same goals the match
 * stats count. Each clip follows the ball, so it is framed on the goal rather
 * than on the middle of the panorama.
 */
export function teamGoalMoments(
  play: RecordingPlay,
  attributed: ReadonlyArray<{ startSeconds: number; endSeconds: number }>,
  manifest: PersonalClockManifest,
  parts: ClaimedPart[] = [],
  /** only goals a player confirmed are goals (goalReview) */
  goalVotes: GoalVote[] = [],
): PersonalMoment[] {
  if (!play.hasBall) return [];
  // Only his own side's goals. With the claimant's parts, the scorer's shirt is
  // put on a side the same way his passes are (bibs aware); a goal the other
  // side scored is not his moment. Recording 401: Mousa got the 76:04 goal a
  // yellow bib scored. Unknown scorer or shirt keeps the goal, as before.
  const own = parts.length ? kitOfParts(parts, play.sidecars, play.manifest) : null;
  const pick = own ? seedTeams(own, play.kitOptions, play.bib ?? null) : null;
  return confirmedGoals(play, goalVotes)
    .filter((g) => attributed.some((span) => g.t >= span.startSeconds && g.t <= span.endSeconds))
    .filter((g) => !pick || sideOfKit(g.kit, pick) !== 1)
    .map((g) => ({
      id: `goal-${Math.round(g.t)}`,
      title: `Goal · ${clock(g.t)}`,
      momentSeconds: g.t,
      kind: "goal",
      status: "ready",
      follow: ballFollow(play.sidecars, manifest, g.t),
    }));
}

/**
 * Where the ball is, every second of a clip, as fractions of the frame --
 * followPath's shape, for a moment that is about the ball rather than a
 * player. Holes keep the last known position; no ball at all gives undefined.
 */
export function ballFollow(
  sidecars: RecordingPlay["sidecars"],
  manifest: PersonalClockManifest,
  centreSeconds: number,
): FollowPoint[] | undefined {
  if (!(manifest.width > 0 && manifest.height > 0)) return undefined;
  const fallbackFps = manifest.frameRate > 0 ? manifest.frameRate : 20;
  const samples: Array<{ time: number; x: number; y: number }> = [];
  for (const [index, sidecar] of (sidecars ?? []).entries()) {
    if (!sidecar?.ball.length) continue;
    const metadata = manifest.segments?.find((segment) => segment.index === index);
    const fps = sidecar.fps > 0 ? sidecar.fps : metadata?.frameRate && metadata.frameRate > 0 ? metadata.frameRate : fallbackFps;
    const timeAt = (frame: number) => metadata
      ? metadata.startSeconds + (frame - metadata.startFrame) / fps
      : frame / fps;
    const fromSeconds = centreSeconds - PERSONAL.halfWindow - 1;
    const toSeconds = centreSeconds + PERSONAL.halfWindow + 1;
    const fromFrame = metadata
      ? Math.max(metadata.startFrame, Math.floor(metadata.startFrame + (fromSeconds - metadata.startSeconds) * fps))
      : Math.floor(fromSeconds * fps);
    const toFrame = metadata
      ? Math.min(metadata.endFrame, Math.ceil(metadata.startFrame + (toSeconds - metadata.startSeconds) * fps))
      : Math.ceil(toSeconds * fps);
    if (metadata && (toFrame < fromFrame || metadata.endSeconds < fromSeconds || metadata.startSeconds > toSeconds)) continue;
    const anchorFrame = metadata
      ? Math.round(metadata.startFrame + (centreSeconds - metadata.startSeconds) * fps)
      : Math.round(centreSeconds * fps);
    const rows = sidecar.ball.filter((ball) => ball[0] >= fromFrame && ball[0] <= toFrame);
    const near = trustedBall(rows, {
      frameRate: fps,
      width: manifest.width,
      ...(metadata ? { segments: [metadata] } : {}),
    }, fromFrame, toFrame, anchorFrame);
    for (const [frame, x, y] of near) samples.push({ time: timeAt(frame), x, y });
  }
  if (!samples.length) return undefined;
  const out: Array<FollowPoint | null> = [];
  let last: [number, number] | null = null;
  for (let k = -PERSONAL.halfWindow; k <= PERSONAL.halfWindow; k++) {
    const t = centreSeconds + k;
    let best: (typeof samples)[number] | null = null;
    for (const sample of samples) if (Math.abs(sample.time - t) <= 0.75
      && (!best || Math.abs(sample.time - t) < Math.abs(best.time - t))) best = sample;
    if (best) last = [best.x / manifest.width, best.y / manifest.height];
    out.push(last ? [t, last[0], last[1]] : null);
  }
  const first = out.find((p): p is FollowPoint => p !== null);
  if (!first) return undefined;
  const filled = out.map((p, i): FollowPoint => p ?? [centreSeconds - PERSONAL.halfWindow + i, first[1], first[2]]);
  return filled.map((p, i) => {
    const w = filled.slice(Math.max(0, i - 1), i + 2);
    return [p[0], w.reduce((s, q) => s + q[1], 0) / w.length, w.reduce((s, q) => s + q[2], 0) / w.length];
  });
}

/**
 * The claim's moments: its own, plus the bundle's events it was on the pitch
 * for -- but with ball data, only the goals among those (a shot on target by
 * someone else is not your moment), and none that repeat one of yours.
 *
 * When `teamGoals` is given (teamGoalMoments) they replace the bundle's goal
 * events, which are goals.py's unconfirmed guesses.
 */
export function mergeMoments(
  events: ChainEarnedClip[],
  mine: PersonalMoment[],
  teamGoals?: PersonalMoment[],
): PersonalMoment[] {
  // Called only with ball data. Other people's shots go even when the claim has no moments of
  // its own: an early return here handed one player 27 "Shot on target" clips of other
  // players' shots on recording 392 (2026-10-03).
  const near = (t: number) => mine.some((m) => Math.abs(m.momentSeconds - t) < 10);
  const kept = events.filter((e) => {
    const kind = e.kind.toLowerCase();
    if (kind === "shot") return false;
    if (teamGoals && kind === "goal") return false;
    return !near(e.momentSeconds);
  });
  const goals = (teamGoals ?? []).filter((g) => !near(g.momentSeconds));
  return [...kept, ...goals, ...mine].sort((a, b) => a.momentSeconds - b.momentSeconds);
}
