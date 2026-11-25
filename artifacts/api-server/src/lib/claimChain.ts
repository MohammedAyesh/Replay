/**
 * The claim chain.
 *
 * A claim is no longer eight sampled checkpoints and a vote. It is one ordered
 * chain of track pieces — the same shape the Identity Board already stores as
 * `TrackingIdentity.parts` — built by a person watching the recording:
 *
 *     seek anywhere -> tap yourself -> play forward -> we stop when we lose you
 *     -> tap yourself again -> repeat
 *
 * Because the chain IS an identity, everything the board does and everything
 * the claim does are edits to the same object. A merge in the video is a merge
 * on the board because there is only one map.
 *
 * WHY THE OLD MODEL WENT
 *
 * A continuous chain was tried before and deleted on 2026-09-01, for a reason
 * worth keeping in view: it had no principled answer to "when do we interrupt".
 * It guessed, auto-stitched to stay alive, and needed undo for the guesses.
 * The anchor model that replaced it answered "when" with "every 75 seconds",
 * which is not an answer either — it asks where nothing is happening and it
 * never asks where the tracker actually failed.
 *
 * This module is the missing answer. Playback stops at a computed uncertainty
 * and nowhere else:
 *
 *   TRACK END   the chain has no continuation. Definitive, not a judgement.
 *   SWAP        a crossing where the geometry says the tracker probably
 *               exchanged two identities. Judged, and only raised when the
 *               evidence passes a threshold — a crossing on its own is not a
 *               reason to interrupt someone.
 *
 * Everything here is pure. No database, no manifest mutation, no clock. That
 * is deliberate: the interrupt rule is the part that has to be right, so it is
 * the part that is fully unit-testable against constructed geometry.
 */

import type { TrackingManifest, TrackingSegmentPayload } from "@workspace/db";
import type { DeepReadonly } from "./claimBundleSegments";

type Box = TrackingSegmentPayload["tracks"][number]["boxes"][number];
type Track = DeepReadonly<TrackingSegmentPayload["tracks"][number]>;
type Crossing = DeepReadonly<TrackingSegmentPayload["crossings"][number]>;
type SegmentClock = Pick<TrackingManifest["segments"][number], "index" | "startFrame" | "endFrame" | "startSeconds" | "endSeconds" | "frameRate">;

function segmentIndexForTrack(trackId: string): number | null {
  const match = /^s(\d+):/.exec(trackId);
  return match ? Number(match[1]) : null;
}

function frameRateForTrack(trackId: string, fallback = 20, segments?: readonly SegmentClock[]): number {
  const index = segmentIndexForTrack(trackId);
  const rate = index === null ? undefined : segments?.find((segment) => segment.index === index)?.frameRate;
  return rate && rate > 0 ? rate : fallback > 0 ? fallback : 20;
}

function secondsForTrackFrame(
  trackId: string,
  frame: number,
  fallback = 20,
  segments?: readonly SegmentClock[],
): number {
  const index = segmentIndexForTrack(trackId);
  const segment = index === null ? undefined : segments?.find((entry) => entry.index === index);
  const fps = frameRateForTrack(trackId, fallback, segments);
  return segment
    ? segment.startSeconds + (frame - segment.startFrame) / fps
    : frame / fps;
}

/** One link of the chain: this source track, for this stretch of frames. */
export type ChainPart = {
  trackId: string;
  fromFrame: number;
  toFrame: number;
  /**
   * The frame of the decision that put this part in the chain.
   *
   * One tap can add many parts — the board-merged branch of `extendChain`
   * adopts every part of a person from the tap forward — so "remove the last
   * link" cannot mean "remove the last part". It left most of a merged person
   * claimed while `subtractParts` had already taken those frames off whoever
   * held them, which made a mis-tap unrecoverable from the UI.
   *
   * Optional because the identity board writes parts too, and because chains
   * stored before this existed have none. `dropLastDecision` falls back to
   * dropping a single part when it is absent.
   */
  tapFrame?: number;
  /**
   * Frames of THIS part below this one have been answered.
   *
   * A chain used to carry one high-water mark for the whole identity, and it
   * was enough while a chain only ever grew forward. It cannot describe a
   * chain with a filled gap: fill a hole at 2:00 in a claim that already runs
   * to 10:00 and the single mark says everything before 10:00 is settled, so
   * nothing inside the fill is ever asked. Worse, the only way to fill a hole
   * at all was to truncate everything after it -- which is the "when I go back
   * in time and pick myself it erases everything in front" report.
   *
   * So each part remembers its own answered frontier. A part with no mark is
   * unreviewed from its first frame; a mark of `toFrame + 1` means fully
   * reviewed. Parts stored before this existed are upgraded on load from the
   * identity-level mark (`withMarks`), which reproduces the old behaviour for
   * old chains exactly.
   */
  reviewedThrough?: number;
};

/** The frame below which this part's questions are settled. */
export function partFloor(part: ChainPart): number {
  return part.reviewedThrough ?? part.fromFrame;
}

/** Clamp a mark to what the part can express: [fromFrame, toFrame + 1]. */
function clampMark(part: ChainPart, mark: number): number {
  return Math.min(Math.max(mark, part.fromFrame), part.toFrame + 1);
}

/** A copy of the part answered through `throughFrame` (exclusive), never backwards. */
export function markReviewed(part: ChainPart, throughFrame: number): ChainPart {
  return { ...part, reviewedThrough: clampMark(part, Math.max(partFloor(part), throughFrame)) };
}

/**
 * Give every unmarked part a mark derived from the legacy single floor.
 *
 * `legacyFloor` is what `scanFloor` used to compute for the whole chain: a
 * part that ends before it is fully reviewed, a part that spans it is
 * reviewed up to it, a part after it is untouched. Parts that already carry a
 * mark keep it -- this only fills in what older builds never wrote.
 */
export function withMarks(chain: ChainPart[], legacyFloor: number): ChainPart[] {
  return chain.map((part) => (
    typeof part.reviewedThrough === "number"
      ? { ...part }
      : { ...part, reviewedThrough: clampMark(part, legacyFloor) }
  ));
}

export type UncertaintyKind = "track-end" | "swap" | "continuity";

export type Uncertainty = {
  kind: UncertaintyKind;
  /** Frame at which playback should stop and ask. */
  frame: number;
  /** The chain part that runs out or is suspected of having been swapped. */
  trackId: string;
  /** For a swap, the track the identity may have been exchanged with. */
  otherTrackId?: string;
  /** 0..1. Always 1 for a track end — there is nothing to judge. */
  confidence: number;
  /** Plain sentence for the UI and the logs. Never a code. */
  reason: string;
};

type KitReading = { frame: number; value: string | number | boolean };

/**
 * Kit metadata is optional and has existed in a few bundle exporters. Keep
 * this reader tolerant so the claim flow can use published readings without
 * changing the tracking payload contract.
 */
function optionalKitReadings(track: Track): KitReading[] {
  const source = track as Track & Record<string, unknown>;
  const raw = source.kitReadings ?? source.kitClasses ?? source.kitClassReadings
    ?? source.kit_class_readings;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item): KitReading | null => {
      if (Array.isArray(item) && typeof item[0] === "number"
        && (typeof item[1] === "string" || typeof item[1] === "number" || typeof item[1] === "boolean")) {
        return { frame: item[0], value: item[1] };
      }
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const frame = record.frame ?? record.atFrame;
      const value = record.value ?? record.class ?? record.kitClass ?? record.kit_class;
      if (typeof frame !== "number"
        || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")) {
        return null;
      }
      return { frame, value };
    })
    .filter((item): item is KitReading => item !== null)
    .sort((a, b) => a.frame - b.frame);
}

/* ------------------------------------------------------------------ *
 * Tunables. Exported so tests pin them and so a recording with unusual
 * geometry can be tuned without editing logic.
 * ------------------------------------------------------------------ */

export const CHAIN_TUNING = {
  /**
   * Frames either side of a crossing used to measure a trajectory. Too short
   * and one noisy box dominates; too long and a genuine turn looks like a
    * swap. The window is 0.4 seconds at the source frame rate.
   */
  velocityWindowSeconds: 0.4,
  /**
   * How much better the swapped hypothesis must fit before we interrupt.
   * A crossing is common and an interruption is expensive, so this is a
   * margin, not a coin flip: the swap must explain the geometry clearly
   * better than the straight-through reading.
   */
  swapMarginPx: 6,
  /**
   * Apparent height is a depth and build proxy. Weighted below velocity
   * because a box height jitters more than a centre does.
   */
  heightWeight: 0.5,
  /**
   * A crossing the tracker itself reported low confidence in is raised on
   * that basis even when the geometry is inconclusive.
   */
  lowConfidenceBelow: 0.35,
  /** A detection gap longer than this ends the part rather than bridging it. */
  maxBridgeGapSeconds: 0.6,
  /**
   * How far ahead a following part may start and still count as continuing
   * this one.
   *
   * This was 1 frame, hardcoded, and it quietly defeated the identity board.
   * `describe()` tells the person that constant stopping means the map is not
   * joining them — but the board's own `canReach` joins pieces across gaps of
   * up to MAX_GAP_SECONDS = 8, and `extendChain` adopts those parts verbatim.
   * A board merge over a 1.5 s duel therefore left parts [..,100] and [130,..],
   * 130 > 101, no successor, and the claimant was stopped at a join a human had
   * already made. Only an exactly-adjacent join suppressed a stop.
   *
    * Ten seconds at the source frame rate covers the board's whole permitted
    * range. It is deliberately generous: every part in a chain
   * is there because a person tapped it or because a person joined it on the
   * board, and neither is worth re-asking. Coverage is unaffected — the gap
   * between two parts is still not claimed, because `chainIntervals` measures
   * each part separately.
   */
  successorGapSeconds: 10,
  /**
   * Most parts one tap may add.
   *
   * Splitting a track at every detection hole keeps coverage honest, but a
   * badly fragmented track could split into hundreds of parts, and parts live
   * in a jsonb blob that is read, rewritten and row-locked on every single
   * tap. Past this many the split stops being worth its weight: the tap
   * claims one span instead, which over-counts the holes but keeps the
   * manifest bounded. 64 is far above anything a working detector produces
   * over one track and far below anything that would bloat the row.
   */
  maxPartsPerTap: 64,
  /** A long internal detection gap is a possible identity break. */
  continuityGapSeconds: 2,
};

/**
 * A part ending this close to the recording's last tracked frame is treated
 * as running to the end. One second: the detector often drops a player on the
 * final frames as the clip is cut, and there is nothing to tap after them.
 */
export const END_OF_RECORDING_SECONDS = 1;

/* ------------------------------------------------------------------ *
 * Board decisions
 * ------------------------------------------------------------------ */

export type IdentityDecision = {
  trackId: string;
  fromFrame: number;
  toFrame: number;
  action: "parked" | "deleted";
};

/**
 * Whether a frame of a track has been struck off on the Identity Board.
 *
 * `identityDecisions` has been written by the board, stored on the manifest
 * and validated on save since it was introduced — and read by nothing else.
 * Deleting a person on the board therefore left them fully present in the
 * video and in every candidate list. This is the function that makes a board
 * deletion mean something everywhere.
 *
 * "parked" and "deleted" both remove the piece from play. They differ only in
 * intent on the board (parked = set aside, deleted = not a player), and
 * neither should ever be offered as someone to claim.
 */
export function isStruckOff(
  decisions: IdentityDecision[] | undefined,
  trackId: string,
  frame: number,
): boolean {
  if (!decisions?.length) return false;
  return decisions.some((d) =>
    d.trackId === trackId && frame >= d.fromFrame && frame <= d.toFrame);
}

/** Every frame range of a track that survives the board's decisions. */
export function survivingRanges(
  decisions: IdentityDecision[] | undefined,
  track: Pick<Track, "id" | "startFrame" | "endFrame">,
): Array<{ fromFrame: number; toFrame: number }> {
  const cuts = (decisions ?? [])
    .filter((d) => d.trackId === track.id)
    .map((d) => ({ from: Math.max(d.fromFrame, track.startFrame), to: Math.min(d.toFrame, track.endFrame) }))
    .filter((d) => d.to >= d.from)
    .sort((a, b) => a.from - b.from);
  if (!cuts.length) return [{ fromFrame: track.startFrame, toFrame: track.endFrame }];

  const out: Array<{ fromFrame: number; toFrame: number }> = [];
  let cursor = track.startFrame;
  for (const cut of cuts) {
    if (cut.from > cursor) out.push({ fromFrame: cursor, toFrame: cut.from - 1 });
    cursor = Math.max(cursor, cut.to + 1);
  }
  if (cursor <= track.endFrame) out.push({ fromFrame: cursor, toFrame: track.endFrame });
  return out;
}

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

function centre(box: Box): { x: number; y: number } {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

/** Boxes in [from, to], sorted by frame. */
function boxesBetween(track: Track, from: number, to: number): Box[] {
  return track.boxes
    .filter((b) => b.frame >= from && b.frame <= to)
    .sort((a, b) => a.frame - b.frame);
}

/**
 * Mean per-frame velocity and mean apparent height over a window.
 * Returns null when there is not enough of the track inside the window to
 * measure anything — an unmeasurable trajectory is never evidence of a swap.
 */
function trajectory(
  track: Track,
  from: number,
  to: number,
): { vx: number; vy: number; height: number } | null {
  const boxes = boxesBetween(track, from, to);
  if (boxes.length < 2) return null;
  const first = boxes[0];
  const last = boxes[boxes.length - 1];
  const span = last.frame - first.frame;
  if (span <= 0) return null;
  const a = centre(first);
  const b = centre(last);
  return {
    vx: (b.x - a.x) / span,
    vy: (b.y - a.y) / span,
    height: boxes.reduce((sum, box) => sum + box.h, 0) / boxes.length,
  };
}

/**
 * Cost of believing that `after` is the continuation of `before`.
 *
 * Velocity difference in pixels per frame, plus a weighted apparent-height
 * difference. Both are "how surprised are we", so lower is a better fit.
 */
function continuationCost(
  before: { vx: number; vy: number; height: number },
  after: { vx: number; vy: number; height: number },
): number {
  const dv = Math.hypot(after.vx - before.vx, after.vy - before.vy);
  const dh = Math.abs(after.height - before.height);
  return dv + CHAIN_TUNING.heightWeight * dh;
}

/**
 * How strongly the geometry says these two tracks were exchanged at this
 * crossing. Positive means the swapped reading fits better than the
 * straight-through one; the magnitude is in pixels per frame.
 *
 * The test is the useful one: not "did this track wobble", which every track
 * does at a crossing, but "does the OTHER track's approach continue into this
 * track's departure better than its own approach does". A wobble raises both
 * hypotheses equally and cancels; only a genuine exchange separates them.
 *
 * Returns null when either trajectory cannot be measured.
 */
export function swapEvidence(
  mine: Track,
  other: Track,
  crossingFrame: number,
  frameRate = 20,
): number | null {
  const fps = Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 20;
  const window = Math.max(1, Math.round(CHAIN_TUNING.velocityWindowSeconds * fps));
  const myBefore = trajectory(mine, crossingFrame - window, crossingFrame);
  const myAfter = trajectory(mine, crossingFrame, crossingFrame + window);
  const otherBefore = trajectory(other, crossingFrame - window, crossingFrame);
  const otherAfter = trajectory(other, crossingFrame, crossingFrame + window);
  if (!myBefore || !myAfter || !otherBefore || !otherAfter) return null;

  const straight = continuationCost(myBefore, myAfter) + continuationCost(otherBefore, otherAfter);
  const swapped = continuationCost(otherBefore, myAfter) + continuationCost(myBefore, otherAfter);
  return straight - swapped;
}

/* ------------------------------------------------------------------ *
 * The interrupt rule
 * ------------------------------------------------------------------ */

/**
 * The legacy single floor: where an old chain's next question was looked for.
 *
 * NOT the start of the chain, which is what this used to be and which is the
 * whole of the "it stops the second after I pick myself" bug. A tap says "I am
 * this track from here"; everything before it has been settled by the act of
 * tapping. Scanning from the chain start re-raised the track end the person had
 * just answered BY tapping past it, and `reachedStop` is `>=`, so the stale
 * stop fired on the very next frame. Answering again did not help: the answer
 * was recorded at the tap frame, never at the track end, so nothing suppressed
 * it and the stop followed the person for the rest of the claim.
 *
 * `tapFrame` is the honest floor when it is there. Chains written before it
 * existed, and parts the identity board wrote, have none -- those fall back to
 * the chain start, which is exactly the old behaviour and no worse.
 *
 * `afterFrame` is the frame just answered on this request, so a decision can
 * never re-raise itself in its own response.
 *
 * Since parts carry their own `reviewedThrough`, this is only used to UPGRADE
 * a chain stored without marks (see `withMarks`): one number cannot describe
 * a chain with a filled gap, so live scanning is per part now.
 */
export function scanFloor(
  chain: ChainPart[],
  afterFrame: number | null,
  reviewedThroughFrame?: number | null,
): number {
  const stamps = chain
    .map((part) => part.tapFrame)
    .filter((frame): frame is number => typeof frame === "number");
  // +1: a tap ANSWERS its own frame, so the floor sits just past it. Without
  // that the write and the read disagreed -- a write passes `afterFrame` and
  // hides the tapped frame, a GET has no `afterFrame` and exposed it again. A
  // refetch (react-query refetches on window focus, so alt-tabbing is enough)
  // then returned a stop AT the frame just tapped, `reachedStop` is `>=`, and
  // the page wedged into play-pause-play-pause. The unstamped fallback stays
  // inclusive because there is no decision there to have answered anything.
  const lastDecision = stamps.length
    ? Math.max(...stamps) + 1
    : (chain.length ? Math.min(...chain.map((p) => p.fromFrame)) : 0);
  return Math.max(0, lastDecision, (afterFrame ?? -1) + 1, reviewedThroughFrame ?? 0);
}

/**
 * Every question the chain still has open, earliest first.
 *
 * Each part is scanned from its own answered frontier (`partFloor`), never
 * from one chain-wide floor -- a filled gap sits BEHIND everything that was
 * claimed after it, and a single floor would either hide the fill's questions
 * or re-ask everything after it. `fromFrame` is an additional caller floor,
 * for callers that already know everything before a point is settled.
 *
 * Returning the whole list rather than only the first matters once questions
 * can be left behind: the client needs the next one AHEAD of the playhead to
 * stop at, and the ones behind it to list as still open.
 *
 * Order matters: the earliest uncertainty wins, because stopping late means
 * the viewer has already watched footage attributed to the wrong person.
 */
export function openUncertainties(
  chain: ChainPart[],
  tracksById: ReadonlyMap<string, Track>,
  crossings: readonly Crossing[],
  fromFrame: number,
  decisions?: IdentityDecision[],
  /**
   * Frames this claimant has already answered.
   *
   * Without this the flow loops, and it loops in the two most ordinary cases.
   * Say the person confirms "yes, still me" at a crossing: the chain is
   * unchanged, so the same crossing is still the earliest uncertainty and they
   * are asked again the instant playback resumes, forever. Say instead they
   * tap the OTHER player at that crossing: the chain now runs on that track,
   * the crossing involves it just as symmetrically, and the same question
   * comes back about the same moment.
   *
   * An answered frame is answered. The caller passes the frames this claimant
   * has labelled on this bundle, which makes the suppression durable across a
   * reload rather than a piece of component state that a refresh forgets.
   * The per-part marks make the same thing durable without the labels table;
   * this stays as belt and braces.
   */
  answeredFrames?: Set<number>,
  /**
   * The last tracked frame of the recording.
   *
   * A part that runs to the end of the recording did not lose the player --
   * the recording ended. Asking "we lost you here, tap yourself again" on the
   * final frame is a question with no possible answer, and it is what stood
   * where an end-of-match summary should have been. A track end within a
   * second of this frame is not raised.
   */
  endFrame?: number,
  frameRate = 20,
  segments?: readonly SegmentClock[],
): Uncertainty[] {
  const ordered = [...chain].sort((a, b) =>
    secondsForTrackFrame(a.trackId, a.fromFrame, frameRate, segments)
    - secondsForTrackFrame(b.trackId, b.fromFrame, frameRate, segments));
  const candidates: Uncertainty[] = [];
  const recordingEndSeconds = segments?.length
    ? Math.max(...segments.map((segment) => segment.endSeconds))
    : null;

  for (const part of ordered) {
    const fps = frameRateForTrack(part.trackId, frameRate, segments);
    const partEndSeconds = secondsForTrackFrame(part.trackId, part.toFrame, frameRate, segments);
    const floor = Math.max(fromFrame, partFloor(part));
    if (part.toFrame < floor) continue;
    const track = tracksById.get(part.trackId);
    if (!track) continue;

    /*
     * A source track can survive a long detector gap and then resume on a
     * different player. The track id alone is not evidence of continuity.
     * Ask at the first detection after the gap, where the viewer can compare
     * the visible player and use the same tap/confirm flow as a swap.
     */
    const boxes = [...track.boxes].sort((a, b) => a.frame - b.frame);
    const nextPart = ordered.find((other) => other !== part && other.fromFrame > part.toFrame);
    for (let i = 1; i < boxes.length; i++) {
      const before = boxes[i - 1];
      const after = boxes[i];
      const insidePart = after.frame <= part.toFrame;
      const isPartBoundary = nextPart?.trackId === part.trackId
        && nextPart.fromFrame === after.frame;
      if (after.frame < Math.max(part.fromFrame, floor) || (!insidePart && !isPartBoundary)) continue;
      if (before.frame > part.toFrame) continue;
      if ((after.frame - before.frame) / fps <= CHAIN_TUNING.continuityGapSeconds) continue;
      if (answeredFrames?.has(after.frame)) continue;
      candidates.push({
        kind: "continuity",
        frame: after.frame,
        trackId: part.trackId,
        confidence: 0.8,
        reason: "The tracker lost this player for a while. Is this still the same player?",
      });
      break;
    }

    /*
     * Published bundles may carry kit readings on a track even though the
     * tracking payload contract intentionally does not require them. Read the
     * optional metadata defensively; no VPS format or database schema change is
     * needed for bundles that do not have it.
     */
    const kitReadings = optionalKitReadings(track);
    for (let i = 1; i < kitReadings.length; i++) {
      const before = kitReadings[i - 1];
      const after = kitReadings[i];
      if (after.frame < Math.max(part.fromFrame, floor) || after.frame > part.toFrame) continue;
      if (before.value === after.value || answeredFrames?.has(after.frame)) continue;
      candidates.push({
        kind: "continuity",
        frame: after.frame,
        trackId: part.trackId,
        confidence: 0.85,
        reason: "The player's kit reading changed here. Is this still the same player?",
      });
      break;
    }

    // A swap inside the part we are actually watching.
    for (const crossing of crossings) {
      const involvesMe = crossing.trackId === part.trackId || crossing.otherTrackId === part.trackId;
      if (!involvesMe) continue;
      if (crossing.frame < Math.max(part.fromFrame, floor) || crossing.frame > part.toFrame) continue;

      if (answeredFrames?.has(crossing.frame)) continue;

      const otherId = crossing.trackId === part.trackId ? crossing.otherTrackId : crossing.trackId;
      const other = tracksById.get(otherId);
      if (!other) continue;
      if (isStruckOff(decisions, otherId, crossing.frame)) continue;

      const evidence = swapEvidence(track, other, crossing.frame, fps);
      const lowConfidence = typeof crossing.confidence === "number"
        && crossing.confidence < CHAIN_TUNING.lowConfidenceBelow;

      // A crossing alone is not a reason to interrupt. Either the geometry
      // says the exchange fits clearly better, or the tracker itself said it
      // was unsure. Anything else plays straight through.
      if (evidence !== null && evidence > CHAIN_TUNING.swapMarginPx) {
        candidates.push({
          kind: "swap",
          frame: crossing.frame,
          trackId: part.trackId,
          otherTrackId: otherId,
          confidence: Math.min(1, evidence / (CHAIN_TUNING.swapMarginPx * 3)),
          reason: "Another player crossed here and the movement afterwards fits them better than you.",
        });
      } else if (lowConfidence) {
        candidates.push({
          kind: "swap",
          frame: crossing.frame,
          trackId: part.trackId,
          otherTrackId: otherId,
          confidence: 1 - (crossing.confidence ?? 0),
          reason: "The tracker was unsure which player was which here.",
        });
      }
    }

    // The part runs out. Something in the chain may pick up -- but if it does,
    // it is a DIFFERENT source track, and the only reason it is in this chain
    // is that the linker decided the two are one player.
    const successor = ordered.find((other) => {
      if (other === part) return false;
      const otherStart = secondsForTrackFrame(other.trackId, other.fromFrame, frameRate, segments);
      const otherEnd = secondsForTrackFrame(other.trackId, other.toFrame, frameRate, segments);
      return otherStart <= partEndSeconds + CHAIN_TUNING.successorGapSeconds
        && otherEnd > partEndSeconds;
    });
    const continues = successor !== undefined;
    // A track end one frame behind an answered frame is what "not me from
    // here" leaves behind: the chain was truncated at the answered frame, so
    // its new end sits at answered - 1. Raising that would be telling the
    // person we lost them at the exact moment they just told us we had.
    const answeredHere = answeredFrames?.has(part.toFrame) || answeredFrames?.has(part.toFrame + 1);
    // The recording ran out, not the tracker.
    const atRecordingEnd = recordingEndSeconds !== null
      ? partEndSeconds >= recordingEndSeconds - END_OF_RECORDING_SECONDS
      : typeof endFrame === "number" && part.toFrame >= endFrame - Math.round(END_OF_RECORDING_SECONDS * fps);
    if (!continues && part.toFrame >= floor && !answeredHere && !atRecordingEnd) {
      candidates.push({
        kind: "track-end",
        frame: part.toFrame,
        trackId: part.trackId,
        confidence: 1,
        reason: "We lost you here — the tracker stopped following this player.",
      });
    }

    /*
     * A LINKER JOIN IS DELIBERATELY NOT A QUESTION.
     *
     * When the chain runs from one source track straight onto another, nothing
     * observed says they are the same player -- the linker said so. Asking
     * there would produce a human verdict on the tracker's weakest decision,
     * which is tempting, and it was tried.
     *
     * It is not worth it. Joins are the most common thing in a fragmented
     * recording, so asking at each one turns the flow into an interrogation,
     * and a flow nobody finishes produces no labels at all. The decision is
     * Mohammed's and it is explicit: trust the linker.
     *
     * What protects a wrong join is the override, not a prompt. "That is not
     * me from here" is available at every moment without the detector having
     * noticed anything, which is the property that makes the detector's misses
     * recoverable rather than fatal.
     */
  }

  // Earliest wins; at the same frame a swap outranks a link and a link
  // outranks a track end, so the most specific description of what happened
  // is the one the person is shown. One question per frame: the person is
  // asked about a moment, not about each reading of it.
  const rank: Record<UncertaintyKind, number> = { swap: 0, continuity: 1, "track-end": 2 };
  candidates.sort((a, b) =>
    secondsForTrackFrame(a.trackId, a.frame, frameRate, segments)
      - secondsForTrackFrame(b.trackId, b.frame, frameRate, segments)
    || rank[a.kind] - rank[b.kind]);
  const out: Uncertainty[] = [];
  for (const candidate of candidates) {
    if (candidate.frame < fromFrame) continue;
    if (out.length && Math.abs(
      secondsForTrackFrame(out[out.length - 1].trackId, out[out.length - 1].frame, frameRate, segments)
      - secondsForTrackFrame(candidate.trackId, candidate.frame, frameRate, segments),
    ) < 1e-6) continue;
    out.push(candidate);
  }
  return out;
}

/**
 * Where playback should next stop, following `chain` forward from `fromFrame`.
 *
 * Returns null when the chain runs cleanly to its end with nothing to ask —
 * which is the state a finished claim is in.
 */
export function nextUncertainty(
  chain: ChainPart[],
  tracksById: ReadonlyMap<string, Track>,
  crossings: readonly Crossing[],
  fromFrame: number,
  decisions?: IdentityDecision[],
  answeredFrames?: Set<number>,
  endFrame?: number,
  frameRate = 20,
  segments?: readonly SegmentClock[],
): Uncertainty | null {
  return openUncertainties(
    chain, tracksById, crossings, fromFrame, decisions, answeredFrames, endFrame, frameRate, segments,
  )[0] ?? null;
}

/* ------------------------------------------------------------------ *
 * Decision capture — the training set
 * ------------------------------------------------------------------ */

/**
 * Everything a model would later need about one candidate at one instant.
 *
 * `before` and `after` are the same trajectory measurement the swap detector
 * uses, stored rather than recomputed, because the tracking bundle for a
 * recording is deleted after fourteen days and a label whose features cannot
 * be re-derived is a label you cannot learn from.
 */
export type TrackSample = {
  trackId: string;
  box: { x: number; y: number; w: number; h: number } | null;
  before: { vx: number; vy: number; height: number } | null;
  after: { vx: number; vy: number; height: number } | null;
};

/**
 * One labelled human decision, with the geometry that produced it.
 *
 * The point of storing this rather than just the outcome: the existing
 * labels.db on vps1 has 48 real human picks and a `geom` column that is NULL on
 * every one of them, so those labels can only train a model if the source clip
 * and its detections still exist to re-derive from. This is the same mistake
 * made once already; it costs almost nothing to not make it again.
 *
 * `alternatives` matters as much as `chosen`. A model learns an association
 * cost from what was rejected while available, not from the winner alone.
 */
export type DecisionGeometry = {
  frame: number;
  frameRate: number;
  /** Candidates on offer at this instant — the difficulty of the choice. */
  offeredCount: number;
  chosen: TrackSample | null;
  /** The track the human took frames away from, when there was one. */
  rejected: TrackSample | null;
  alternatives: TrackSample[];
  /** What the detector believed at this moment, so it can be scored later. */
  detector: {
    swapEvidence: number | null;
    crossingConfidence: number | null;
    uncertaintyKind: UncertaintyKind | null;
  };
};

/** The candidates visible at a frame: every track with a box within ±2 frames. */
export function candidatesAtFrame(
  tracksById: ReadonlyMap<string, Track>,
  frame: number,
  decisions?: IdentityDecision[],
  tolerance = 2,
): string[] {
  const out: string[] = [];
  for (const [id, track] of tracksById) {
    if (isStruckOff(decisions, id, frame)) continue;
    if (track.boxes.some((b) => Math.abs(b.frame - frame) <= tolerance)) out.push(id);
  }
  return out.sort();
}

function sampleTrack(track: Track | undefined, frame: number, frameRate: number): TrackSample | null {
  if (!track) return null;
  const fps = Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 20;
  const window = Math.max(1, Math.round(CHAIN_TUNING.velocityWindowSeconds * fps));
  const near = track.boxes
    .filter((b) => Math.abs(b.frame - frame) <= 2)
    .sort((a, b) => Math.abs(a.frame - frame) - Math.abs(b.frame - frame))[0];
  return {
    trackId: track.id,
    box: near ? { x: near.x, y: near.y, w: near.w, h: near.h } : null,
    before: trajectory(track, frame - window, frame),
    after: trajectory(track, frame, frame + window),
  };
}

/**
 * Freeze the geometry around a decision so it can be trained on later.
 *
 * Pure and cheap — a handful of array scans — so it can run on every tap
 * without anyone having to decide whether this particular decision is worth
 * recording. The ones worth recording are not knowable in advance.
 */
export function captureDecisionGeometry(
  tracksById: ReadonlyMap<string, Track>,
  frame: number,
  opts: {
    frameRate: number;
    segments?: readonly SegmentClock[];
    chosenTrackId?: string | null;
    rejectedTrackId?: string | null;
    crossings?: readonly Crossing[];
    uncertaintyKind?: UncertaintyKind | null;
    decisions?: IdentityDecision[];
    maxAlternatives?: number;
  },
): DecisionGeometry {
  const offered = candidatesAtFrame(tracksById, frame, opts.decisions);
  const chosen = opts.chosenTrackId ? tracksById.get(opts.chosenTrackId) : undefined;
  const rejected = opts.rejectedTrackId ? tracksById.get(opts.rejectedTrackId) : undefined;

  let swap: number | null = null;
  let crossingConfidence: number | null = null;
  if (chosen && rejected) {
    swap = swapEvidence(rejected, chosen, frame, frameRateForTrack(chosen.id, opts.frameRate, opts.segments));
  }
  const focusTrackId = opts.chosenTrackId ?? opts.rejectedTrackId ?? "";
  const frameRate = frameRateForTrack(focusTrackId, opts.frameRate, opts.segments);
  const window = Math.max(1, Math.round(CHAIN_TUNING.velocityWindowSeconds * frameRate));
  for (const crossing of opts.crossings ?? []) {
    if (Math.abs(crossing.frame - frame) > window) continue;
    const ids = [crossing.trackId, crossing.otherTrackId];
    if (opts.chosenTrackId && !ids.includes(opts.chosenTrackId)
      && opts.rejectedTrackId && !ids.includes(opts.rejectedTrackId)) continue;
    if (typeof crossing.confidence === "number") crossingConfidence = crossing.confidence;
  }

  const skip = new Set([opts.chosenTrackId, opts.rejectedTrackId].filter(Boolean) as string[]);
  const alternatives = offered
    .filter((id) => !skip.has(id))
    .slice(0, opts.maxAlternatives ?? 12)
    .map((id) => sampleTrack(tracksById.get(id), frame, frameRateForTrack(id, frameRate, opts.segments)))
    .filter((sample): sample is TrackSample => sample !== null);

  return {
    frame,
    frameRate: opts.frameRate,
    offeredCount: offered.length,
    chosen: sampleTrack(chosen, frame, frameRate),
    rejected: sampleTrack(rejected, frame, frameRate),
    alternatives,
    detector: {
      swapEvidence: swap,
      crossingConfidence,
      uncertaintyKind: opts.uncertaintyKind ?? null,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Chain algebra
 * ------------------------------------------------------------------ */

/**
 * Normalise a chain: drop empties, clamp to each track's real extent, sort,
 * and merge parts of the same track that touch or overlap.
 *
 * Everything that writes a chain goes through this, so a malformed chain
 * cannot reach storage no matter which endpoint produced it.
 */
export function normaliseChain(
  chain: ChainPart[],
  tracksById: ReadonlyMap<string, Track>,
): ChainPart[] {
  const clamped: ChainPart[] = [];
  for (const part of chain) {
    const track = tracksById.get(part.trackId);
    if (!track) continue;
    const fromFrame = Math.max(part.fromFrame, track.startFrame);
    const toFrame = Math.min(part.toFrame, track.endFrame);
    if (toFrame < fromFrame) continue;
    // `tapFrame` has to survive here or a correction loses the grouping it
    // needs; `reviewedThrough` has to survive or every answer is forgotten.
    const next: ChainPart = { trackId: part.trackId, fromFrame, toFrame };
    if (part.tapFrame !== undefined) next.tapFrame = part.tapFrame;
    if (part.reviewedThrough !== undefined) {
      next.reviewedThrough = Math.min(Math.max(part.reviewedThrough, fromFrame), toFrame + 1);
    }
    clamped.push(next);
  }

  clamped.sort((a, b) => a.fromFrame - b.fromFrame || a.trackId.localeCompare(b.trackId));

  const merged: ChainPart[] = [];
  for (const part of clamped) {
    const last = merged[merged.length - 1];
    // Touching pieces of one track merge only when they are the SAME
    // decision. A fill that runs up to a later tap on the same track must
    // stay a separate part: merged, it would carry the fill's stamp, and a
    // later correction of the fill would take the later tap's frames with it
    // -- the "erases everything in front" bug wearing a different hat.
    if (last && last.trackId === part.trackId && part.fromFrame <= last.toFrame + 1
      && last.tapFrame === part.tapFrame) {
      // Two marks become one. If the earlier piece was fully reviewed the
      // later piece's frontier is the frontier of the whole; otherwise the
      // earlier piece's frontier is -- re-asking a question is recoverable,
      // skipping one is not.
      const fullyReviewed = partFloor(last) >= last.toFrame + 1;
      last.toFrame = Math.max(last.toFrame, part.toFrame);
      if (fullyReviewed) {
        last.reviewedThrough = Math.min(Math.max(partFloor(part), last.fromFrame), last.toFrame + 1);
      } else if (last.reviewedThrough !== undefined) {
        last.reviewedThrough = Math.min(last.reviewedThrough, last.toFrame + 1);
      }
      continue;
    }
    merged.push({ ...part });
  }
  return merged;
}

/**
 * Keep only the frames of a claimed chain that the identity board has not
 * struck off. A parked or deleted piece (a referee, a spectator) is never a
 * player, so a save cannot claim it either. Run on a normalised chain.
 */
export function withoutStruckOff(
  chain: ChainPart[],
  decisions: IdentityDecision[] | undefined,
  tracksById: ReadonlyMap<string, Pick<Track, "id" | "startFrame" | "endFrame">>,
): ChainPart[] {
  if (!decisions?.length) return chain;
  const out: ChainPart[] = [];
  for (const part of chain) {
    const track = tracksById.get(part.trackId);
    if (!track) continue;
    for (const range of survivingRanges(decisions, track)) {
      const fromFrame = Math.max(part.fromFrame, range.fromFrame);
      const toFrame = Math.min(part.toFrame, range.toFrame);
      if (toFrame < fromFrame) continue;
      const next: ChainPart = { ...part, fromFrame, toFrame };
      if (next.reviewedThrough !== undefined) {
        next.reviewedThrough = Math.min(Math.max(next.reviewedThrough, fromFrame), toFrame + 1);
      }
      out.push(next);
    }
  }
  return out;
}

/**
 * One person is on one track at a time.
 *
 * A save may name two tracks for the same frames: the page keeps both halves
 * of a player the tracker followed twice, and nothing stopped a request from
 * naming every track in the match. Credited twice, those frames count twice
 * in distance and hand the claimant everyone's touches and goals. Longer
 * parts win; a shorter part keeps only the frames no longer part covers.
 * Run on a normalised chain; the result is sorted by frame.
 */
export function oneTrackAtATime(chain: ChainPart[]): ChainPart[] {
  const byLength = [...chain].sort((a, b) =>
    (b.toFrame - b.fromFrame) - (a.toFrame - a.fromFrame)
    || a.fromFrame - b.fromFrame
    || a.trackId.localeCompare(b.trackId));
  // Frames already credited, as sorted disjoint [from, to] ranges.
  const taken: Array<[number, number]> = [];
  const out: ChainPart[] = [];
  for (const part of byLength) {
    let cursor = part.fromFrame;
    const pieces: Array<[number, number]> = [];
    for (const [a, b] of taken) {
      if (b < cursor) continue;
      if (a > part.toFrame) break;
      if (a > cursor) pieces.push([cursor, a - 1]);
      cursor = Math.max(cursor, b + 1);
      if (cursor > part.toFrame) break;
    }
    if (cursor <= part.toFrame) pieces.push([cursor, part.toFrame]);
    for (const [fromFrame, toFrame] of pieces) {
      const next: ChainPart = { ...part, fromFrame, toFrame };
      if (next.reviewedThrough !== undefined) {
        next.reviewedThrough = Math.min(Math.max(next.reviewedThrough, fromFrame), toFrame + 1);
      }
      out.push(next);
      taken.push([fromFrame, toFrame]);
    }
    taken.sort((x, y) => x[0] - y[0]);
  }
  return out.sort((a, b) => a.fromFrame - b.fromFrame || a.trackId.localeCompare(b.trackId));
}

export type ChainIdentity = {
  id: string;
  parts: ChainPart[];
};

/**
 * Which identity, if any, owns this track at this frame.
 *
 * This is what makes a tap mean "that person" rather than "that track". The
 * board's whole job is deciding that tracks A and C are one player; a claim
 * that ignored it would interrupt the viewer at the end of A and ask them to
 * re-tap the same person the board already linked.
 */
export function identityOwning(
  identities: ChainIdentity[] | undefined,
  trackId: string,
  frame: number,
): ChainIdentity | null {
  return (identities ?? []).find((identity) => identity.parts.some((part) =>
    part.trackId === trackId && frame >= part.fromFrame && frame <= part.toFrame)) ?? null;
}

/**
 * Everything after `frame` stops being claimed -- the whole chain, every
 * decision. The blunt instrument. Kept because it is the right tool for
 * "wipe from here" and for tests; the flow itself uses `cutChain`, which
 * respects decisions made further on.
 */
export function truncateChain(chain: ChainPart[], frame: number): ChainPart[] {
  return chain
    .map((part) => ({ ...part }))
    .filter((part) => part.fromFrame < frame)
    .map((part) => ({ ...part, toFrame: Math.min(part.toFrame, frame - 1) }))
    .filter((part) => part.toFrame >= part.fromFrame);
}

/**
 * Which decision a part belongs to. Parts of one tap share a stamp; parts the
 * board wrote, or that predate the stamp, are each their own decision.
 */
function decisionKey(part: ChainPart): number | null {
  return typeof part.tapFrame === "number" ? part.tapFrame : null;
}

/**
 * Open the chain at `frame` for a new decision, and say how far it may run.
 *
 * THE RULE THAT REPLACED "TRUNCATE EVERYTHING AFTER THE TAP"
 *
 * Every tap used to discard the whole chain from the tapped frame on. That is
 * right for a correction made while following forward -- the old answer from
 * here was wrong -- and it is catastrophically wrong for the other thing a
 * person does with a tap: scrub back into a hole in their timeline and fill
 * it. Filling a two-minute hole at 2:00 deleted the eight minutes they had
 * claimed after it. Reported as "when I go back in time and pick myself it
 * erases everything in front of it", and it must never happen.
 *
 * So a tap now touches exactly one decision:
 *
 *   - Nothing covers `frame`: it is a FILL. Nothing is removed. The new parts
 *     stop just before the next part that already exists, so a fill can never
 *     overwrite a decision made further on.
 *   - A part covers `frame`: it is a CORRECTION of that part's decision. The
 *     part is cut at `frame` and the later parts OF THAT SAME DECISION go
 *     (the runs of the same track past a detection hole, or the rest of a
 *     board-merged person) -- they are the same wrong answer continued.
 *     Parts of other decisions stay, and the new parts stop before them.
 *
 * Either way `nextStart` is where the new claim must end, and `settled` is
 * what survives with its marks adjusted: a part cut here is fully answered up
 * to the cut, because the person has just said what happens from here.
 */
function openAt(
  chain: ChainPart[],
  frame: number,
): { kept: ChainPart[]; nextStart: number } {
  const covering = chain.filter((part) => frame >= part.fromFrame && frame <= part.toFrame);
  const corrected = new Set(covering.map(decisionKey).filter((key): key is number => key !== null));

  const kept: ChainPart[] = [];
  for (const part of chain) {
    const key = decisionKey(part);
    const sameDecision = key !== null && corrected.has(key) && part.fromFrame >= frame;
    if (sameDecision) continue;
    if (frame >= part.fromFrame && frame <= part.toFrame) {
      if (part.fromFrame > frame - 1) continue;
      const cut = { ...part, toFrame: frame - 1 };
      kept.push({ ...cut, reviewedThrough: frame });
      continue;
    }
    kept.push({ ...part });
  }

  const later = kept.filter((part) => part.fromFrame > frame).map((part) => part.fromFrame);
  return { kept, nextStart: later.length ? Math.min(...later) : Number.POSITIVE_INFINITY };
}

/**
 * A tap at `frame` answers the stretch that led to it.
 *
 * The person was following a part, it ran out (or they were asked about it),
 * and they tapped themselves again further on: that tap IS the answer to the
 * part's open questions, and above all to its track end. Without this the
 * track end stays open, sits behind the playhead, and the summary lists a
 * question the person has just answered by tapping.
 *
 * Only the part(s) that lead straight to the tap: a part with ANOTHER part
 * starting between its end and `frame` was not what the person was following
 * when they tapped, so its questions were never passed and stay open. That is
 * what keeps a fill from silently settling questions on the far side of a
 * later stretch.
 */
function settleBefore(chain: ChainPart[], frame: number): ChainPart[] {
  return chain.map((part) => {
    if (part.toFrame >= frame) return part;
    const interposed = chain.some((other) =>
      other !== part && other.fromFrame > part.toFrame && other.fromFrame < frame);
    return interposed ? part : markReviewed(part, part.toFrame + 1);
  });
}

/**
 * "That is not me, and has not been since here."
 *
 * The human override. However good the swap detector gets, the viewer is the
 * one who can see it is not them, and they must always be able to say so
 * without being asked first — a detector that is the ONLY way out of a wrong
 * chain is a detector whose misses are unrecoverable.
 *
 * Scoped to the decision being followed at `frame`, like a correction: the
 * part is cut here and the rest of that same decision goes. What the person
 * claimed further on by later decisions is theirs and stays.
 */
export function cutChain(chain: ChainPart[], frame: number): ChainPart[] {
  return openAt(chain, frame).kept;
}

/** "Yes, still me" at `frame`: the parts covering it are answered through it. */
export function markAnswered(chain: ChainPart[], frame: number): ChainPart[] {
  return chain.map((part) => (
    frame >= part.fromFrame && frame <= part.toFrame ? markReviewed(part, frame + 1) : part
  ));
}

/** Clamp a new part so it ends before `nextStart`; null if nothing is left. */
function before(part: ChainPart, nextStart: number): ChainPart | null {
  if (part.fromFrame >= nextStart) return null;
  return part.toFrame < nextStart ? part : { ...part, toFrame: nextStart - 1 };
}

/**
 * The person tapped themselves on track `trackId` at `frame`.
 *
 * The new part runs from that frame to wherever the track stops being usable:
 * its own end, the first frame struck off on the board, the far side of a
 * detection gap longer than `maxBridgeGapSeconds` at the source rate (past that gap the tracker
 * has lost continuity and we should not claim through it silently) -- or the
 * start of the next part the person had already claimed, see `openAt`.
 *
 * The chain from `frame` onward is NOT discarded. Only the decision being
 * corrected is; a tap into a gap corrects nothing and removes nothing.
 */
export function extendChain(
  chain: ChainPart[],
  tracksById: ReadonlyMap<string, Track>,
  trackId: string,
  frame: number,
  opts: { decisions?: IdentityDecision[]; identities?: ChainIdentity[]; frameRate?: number; segments?: readonly SegmentClock[] } = {},
): ChainPart[] {
  const { decisions, identities } = opts;
  const track = tracksById.get(trackId);
  if (!track) return normaliseChain(chain, tracksById);
  if (isStruckOff(decisions, trackId, frame)) return normaliseChain(chain, tracksById);

  const { kept, nextStart } = openAt(settleBefore(chain, frame), frame);
  const fps = frameRateForTrack(trackId, opts.frameRate ?? 20, opts.segments);
  const stamp = { tapFrame: frame, reviewedThrough: frame + 1 };

  // If the board has already merged this track into a person, the tap claims
  // that PERSON from here on, not just the piece under the cursor. Otherwise
  // the viewer gets interrupted at the end of a track the board had already
  // joined to the next one, and is asked to identify someone twice.
  const identity = identityOwning(identities, trackId, frame);
  if (identity) {
    const forward = identity.parts
      // Every part starts at the tap, not just the tapped one. Clamping only
      // the track under the cursor claimed the rest of the person from before
      // the moment the viewer actually identified them.
      .map((part) => ({ ...part, fromFrame: Math.max(part.fromFrame, frame) }))
      .filter((part) => part.toFrame >= part.fromFrame && part.toFrame >= frame)
      .filter((part) => !isStruckOff(decisions, part.trackId, part.fromFrame))
      .map((part) => before(part, nextStart))
      .filter((part): part is ChainPart => part !== null);
    if (forward.length) {
      const stamped = forward.map((part) => ({ ...part, ...stamp }));
      return normaliseChain([...kept, ...stamped], tracksById);
    }
  }

  const start = Math.max(frame, track.startFrame);
  const boxes = track.boxes.filter((b) => b.frame >= start).sort((a, b) => a.frame - b.frame);
  if (!boxes.length) return normaliseChain(chain, tracksById);

  /*
   * EVERY run of this track from the tap on, not just the first.
   *
   * This used to stop dead at the first gap wider than maxBridgeGapSeconds and
   * claim only what came before it. On a floodlit pitch the detector loses a
   * player for a second all the time, so a tap could land on a detection with
   * a hole right behind it and claim exactly ONE FRAME -- after which the
   * write said "nothing left to check" while a refetch said "we lost you at
   * the frame you just tapped". That is the reported "it stops the second
   * after I pick myself".
   *
   * The gaps are still not claimed: each run is its own part, so
   * chainIntervals measures them separately and the holes count for nothing.
   * But they are no longer QUESTIONS either -- consecutive runs are within
    * successorGapSeconds at the source rate, so the successor rule sees the
   * continuation. Which is right: a gap inside ONE track is the tracker
   * asserting this is the same person across it, a stronger claim than the
   * two-different-tracks join the successor rule already forgives.
   */
  const runs: ChainPart[] = [];
  let runStart = boxes[0].frame;
  let previous = boxes[0].frame;
  for (let i = 1; i < boxes.length; i++) {
    const at = boxes[i].frame;
    if (isStruckOff(decisions, trackId, at)) break;
    // Past the next existing part there is nothing more to claim.
    if (at >= nextStart) break;
    if (at - previous > Math.round(CHAIN_TUNING.maxBridgeGapSeconds * fps)) {
      runs.push({ trackId, fromFrame: runStart, toFrame: previous, ...stamp });
      runStart = at;
    }
    previous = at;
  }
  runs.push({ trackId, fromFrame: runStart, toFrame: previous, ...stamp });

  const claimed = (runs.length > CHAIN_TUNING.maxPartsPerTap
    ? [{ trackId, fromFrame: start, toFrame: previous, ...stamp }]
    : runs)
    .map((part) => before(part, nextStart))
    .filter((part): part is ChainPart => part !== null);

  return normaliseChain([...kept, ...claimed], tracksById);
}

/** Remove the last part. Kept for chains with no `tapFrame` to go on. */
export function dropLastPart(chain: ChainPart[]): ChainPart[] {
  const ordered = [...chain].sort((a, b) => a.fromFrame - b.fromFrame);
  ordered.pop();
  return ordered;
}

/**
 * Undo the last decision — all of it — for a chain with no stored history.
 *
 * A tap adds every part it claimed, stamped with the frame it was made at, so
 * reversing a decision means dropping every part carrying the newest stamp.
 * Dropping one part instead left the rest of a board-merged person claimed and
 * subtracted from whoever actually held those frames.
 *
 * Parts with no stamp were written by the identity board or by a build that
 * predates the stamp; there is nothing to group them by, so those fall back to
 * removing a single part, which is what undo always did.
 *
 * This is the FALLBACK. Since gaps can be filled the newest stamp is no longer
 * the newest decision -- a fill at 2:00 made after a tap at 9:00 carries the
 * smaller frame -- so the route keeps a short history of the chain before each
 * decision and restores that instead. Chains written before the history
 * existed come through here.
 */
export function dropLastDecision(chain: ChainPart[]): ChainPart[] {
  const stamps = chain
    .map((part) => part.tapFrame)
    .filter((frame): frame is number => typeof frame === "number");
  if (!stamps.length) return dropLastPart(chain);
  const newest = Math.max(...stamps);
  return chain.filter((part) => part.tapFrame !== newest);
}

/* ------------------------------------------------------------------ *
 * Coverage
 * ------------------------------------------------------------------ */

/**
 * Seconds the chain covers, as merged intervals, with off-pitch removed.
 *
 * This replaces the vote-and-union model outright. Coverage is now the span a
 * person actually confirmed by watching it, so it cannot be inflated by one
 * tap on a long track, and there is no tie that can collapse it to zero.
 */
export function chainIntervals(
  chain: ChainPart[],
  manifest: Pick<TrackingManifest, "frameRate" | "duration"> & { segments?: TrackingManifest["segments"] },
  offPitch: Array<{ fromSeconds: number; toSeconds: number }> = [],
): Array<{ startSeconds: number; endSeconds: number }> {
  const raw = chain
    .map((part) => ({
      startSeconds: Math.max(0, secondsForTrackFrame(part.trackId, part.fromFrame, manifest.frameRate, manifest.segments)),
      endSeconds: Math.min(manifest.duration, secondsForTrackFrame(part.trackId, part.toFrame + 1, manifest.frameRate, manifest.segments)),
    }))
    .filter((span) => span.endSeconds > span.startSeconds)
    .sort((a, b) => a.startSeconds - b.startSeconds);

  const merged: Array<{ startSeconds: number; endSeconds: number }> = [];
  for (const span of raw) {
    const last = merged[merged.length - 1];
    if (last && span.startSeconds <= last.endSeconds) {
      last.endSeconds = Math.max(last.endSeconds, span.endSeconds);
      continue;
    }
    merged.push({ ...span });
  }

  if (!offPitch.length) return merged;

  const out: Array<{ startSeconds: number; endSeconds: number }> = [];
  for (const span of merged) {
    let pieces = [span];
    for (const gap of offPitch) {
      const next: typeof pieces = [];
      for (const piece of pieces) {
        if (gap.toSeconds <= piece.startSeconds || gap.fromSeconds >= piece.endSeconds) {
          next.push(piece);
          continue;
        }
        if (gap.fromSeconds > piece.startSeconds) {
          next.push({ startSeconds: piece.startSeconds, endSeconds: gap.fromSeconds });
        }
        if (gap.toSeconds < piece.endSeconds) {
          next.push({ startSeconds: gap.toSeconds, endSeconds: piece.endSeconds });
        }
      }
      pieces = next;
    }
    out.push(...pieces);
  }
  return out.filter((span) => span.endSeconds > span.startSeconds);
}

export function totalSeconds(
  spans: Array<{ startSeconds: number; endSeconds: number }>,
): number {
  return Math.round(spans.reduce((sum, s) => sum + (s.endSeconds - s.startSeconds), 0) * 100) / 100;
}
