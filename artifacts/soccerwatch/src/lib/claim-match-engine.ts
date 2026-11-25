import type { TrackingPitchModel } from "@workspace/api-client-react";

export interface ClaimBox {
  frame: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ClaimTrack {
  id: string;
  label?: string | null;
  startFrame: number;
  endFrame: number;
  boxes: ClaimBox[];
}

export interface ClaimCrossing {
  frame: number;
  trackId: string;
  otherTrackId: string;
  confidence?: number;
}

export interface ClaimInPlaySpan {
  start: number;
  end: number;
}

export interface ClaimBundle {
  version: number;
  label: string;
  width: number;
  height: number;
  frameRate: number;
  /** Frame and tracking-time origin for a segment-specific bundle view. */
  segmentStartFrame?: number;
  segmentStartSeconds?: number;
  segmentClocks?: Array<{
    index: number;
    startFrame: number;
    endFrame: number;
    startSeconds: number;
    endSeconds: number;
    frameRate?: number;
  }>;
  frameCount: number;
  duration: number;
  /** display only - added to tracking time so the clock reads like the match */
  matchOffset: number;
  /** where tracking frame 0 sits inside the video file, in seconds */
  videoStartSeconds: number;
  pitchModel?: TrackingPitchModel;
  tracks: ClaimTrack[];
  crossings: ClaimCrossing[];
  inPlaySpans: ClaimInPlaySpan[];
  events: Array<{ type: string; time: number; label?: string | null; clipId?: string | null }>;
}

/**
 * THREE CLOCKS, and conflating any two of them puts every box on empty grass.
 *
 *   tracking   0 .. duration. The canonical clock. Frames, crossings, in-play
 *              spans and events are all expressed in it, and so is every piece
 *              of stored progress. Prefer it everywhere.
 *   video      what you assign to video.currentTime. The recording is usually
 *              longer than the tracked window - the 2026-08-24 recording is two
 *              hours and tracking starts 18 minutes in - so this is tracking
 *              time plus videoStartSeconds.
 *   display    what the person reads on screen. Tracking time plus matchOffset,
 *              so an hour that is really minutes 40-100 of a match reads that
 *              way. NEVER seek with this.
 *
 * The original code had one offset doing the jobs of two, which is why the
 * overlays sat on grass while the tracking itself was fine.
 */
function frameClock(bundle: ClaimBundle, trackId?: string) {
  const index = trackId === undefined ? null : /^s(\d+):/.exec(trackId)?.[1];
  const segment = index === null || index === undefined
    ? undefined
    : bundle.segmentClocks?.find((entry) => entry.index === Number(index));
  const frameRate = segment?.frameRate && segment.frameRate > 0 ? segment.frameRate : bundle.frameRate;
  return {
    frameRate: frameRate > 0 ? frameRate : 20,
    startFrame: segment?.startFrame ?? bundle.segmentStartFrame ?? 0,
    startSeconds: segment?.startSeconds ?? bundle.segmentStartSeconds ?? 0,
  };
}

export function frameToTrackingSeconds(frame: number, bundle: ClaimBundle, trackId?: string): number {
  const clock = frameClock(bundle, trackId);
  return Math.max(0, clock.startSeconds + (frame - clock.startFrame) / clock.frameRate);
}

export function trackingSecondsToFrame(seconds: number, bundle: ClaimBundle, trackId?: string): number {
  const clock = frameClock(bundle, trackId);
  return Math.max(0, Math.round(clock.startFrame + (seconds - clock.startSeconds) * clock.frameRate));
}

export function trackingToVideoTime(seconds: number, bundle: ClaimBundle): number {
  return Math.max(0, seconds + (bundle.videoStartSeconds || 0));
}

export function videoTimeToTracking(seconds: number, bundle: ClaimBundle): number {
  return seconds - (bundle.videoStartSeconds || 0);
}

/** clamp a tracking time to the window we actually have tracking for */
export function clampToTracked(seconds: number, bundle: ClaimBundle): number {
  return Math.max(0, Math.min(bundle.duration, seconds));
}

export function trackingToDisplay(seconds: number, bundle: ClaimBundle): number {
  return Math.max(0, seconds + (bundle.matchOffset || 0));
}

export function isInPlay(seconds: number, spans: ClaimInPlaySpan[]): boolean {
  return spans.some((span) => seconds >= span.start && seconds <= span.end);
}

/**
 * Nearest box to a frame. Boxes are exported sorted by frame, so this is a
 * binary search; a track with 300+ boxes is looked up in ~9 steps instead of a
 * full scan, which matters now that the overlay updates every tracking frame.
 */
export function boxAtFrame(track: ClaimTrack, frame: number): ClaimBox | null {
  const boxes = track.boxes;
  if (boxes.length === 0 || frame < track.startFrame || frame > track.endFrame) return null;
  let lo = 0;
  let hi = boxes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boxes[mid].frame < frame) lo = mid + 1;
    else hi = mid;
  }
  const after = boxes[lo];
  const before = lo > 0 ? boxes[lo - 1] : null;
  if (before && Math.abs(before.frame - frame) < Math.abs(after.frame - frame)) return before;
  return after;
}

/**
 * Where the track is at a frame, even inside an internal gap: the linker keeps a
 * track alive through an occlusion (no detection for a few seconds) and the
 * page must not treat that as "tracking ended". Returns the real box when one
 * is within `tolerance` frames, otherwise a box interpolated between the
 * neighbouring detections when the gap is at most `maxGapSeconds`, flagged
 * `interpolated`. Null only outside the track's life or across a longer gap.
 */
export function positionAtFrame(
  track: ClaimTrack,
  frame: number,
  bundle: ClaimBundle,
  tolerance = 2,
  maxGapSeconds = 10,
): (ClaimBox & { interpolated?: boolean }) | null {
  const boxes = track.boxes;
  if (boxes.length === 0 || frame < track.startFrame || frame > track.endFrame) return null;
  let lo = 0;
  let hi = boxes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boxes[mid].frame < frame) lo = mid + 1;
    else hi = mid;
  }
  const after = boxes[lo];
  const before = lo > 0 ? boxes[lo - 1] : after;
  const nearest = Math.abs(before.frame - frame) <= Math.abs(after.frame - frame) ? before : after;
  if (Math.abs(nearest.frame - frame) <= tolerance) return nearest;
  if (after.frame <= before.frame) return null;
  if ((after.frame - before.frame) / bundle.frameRate > maxGapSeconds) return null;
  const t = (frame - before.frame) / (after.frame - before.frame);
  return {
    frame,
    x: before.x + (after.x - before.x) * t,
    y: before.y + (after.y - before.y) * t,
    w: before.w + (after.w - before.w) * t,
    h: before.h + (after.h - before.h) * t,
    interpolated: true,
  };
}

export function boxContainsPoint(box: ClaimBox, x: number, y: number): boolean {
  return x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
}

export function boxesOverlap(a: ClaimBox, b: ClaimBox): boolean {
  const overlapWidth = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const overlapHeight = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const overlapArea = overlapWidth * overlapHeight;
  const smallerArea = Math.min(a.w * a.h, b.w * b.h);
  return smallerArea > 0 && overlapArea / smallerArea >= 0.2;
}

/**
 * The box a tap should hit at this frame.
 *
 * Deliberately the same rule the overlay draws with (detectionAtFrame): the
 * nearest detection within `tolerance` frames, and nothing outside it.
 * boxAtFrame is not that -- it refuses outside [startFrame, endFrame] and
 * otherwise returns the nearest box however far away it is. So at a track edge
 * the overlay drew a box the tap could not hit ("No player detected at that
 * point" on a player you can see), and inside a long gap it hit one that was
 * not drawn. A track edge is exactly where a track-end stop leaves you, and
 * exactly where you are being asked to tap.
 */
function detectionNearFrame(
  track: ClaimTrack,
  frame: number,
  tolerance: number,
): ClaimBox | null {
  return track.boxes.reduce<ClaimBox | null>((nearest, candidate) => {
    if (Math.abs(candidate.frame - frame) > tolerance) return nearest;
    if (!nearest || Math.abs(candidate.frame - frame) < Math.abs(nearest.frame - frame)) {
      return candidate;
    }
    return nearest;
  }, null);
}

export function findHitTracks(
  bundle: ClaimBundle,
  frame: number,
  x: number,
  y: number,
  tolerance = 2,
): Array<{ track: ClaimTrack; box: ClaimBox }> {
  return bundle.tracks
    .map((track) => ({ track, box: detectionNearFrame(track, frame, tolerance) }))
    .filter((candidate): candidate is { track: ClaimTrack; box: ClaimBox } =>
      candidate.box !== null && boxContainsPoint(candidate.box, x, y),
    );
}

export function formatClaimTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}