/**
 * What a chain claim is worth: coverage, clips, and whether it is finished.
 *
 * The anchor model derived all of this from votes on sampled checkpoints. That
 * is why its rules look the way they do -- a clip was awarded to an event
 * within twelve seconds of a checkpoint you happened to be asked about, which
 * is a proximity gate standing in for the thing nobody could measure: whether
 * you were actually on the pitch when it happened. A chain measures that
 * directly and continuously, so the stand-in goes and the real rule is used.
 *
 * Pure. No database, no clock. The award rule is the part people will argue
 * about, so it is the part that must be testable without a video.
 */
import type { TrackingManifest, TrackingSegmentPayload } from "@workspace/db";
import { chainIntervals, totalSeconds, type ChainPart } from "./claimChain";
import { buildPlayerMetrics, type OffPitchWindow } from "./playerMetrics";
import {
  clipPartsToMatchWindow,
  matchWindowSeconds,
  offPitchWithMatchWindow,
  withSelectedMatchWindow,
  type ExplicitMatchWindow,
} from "./matchWindow";

/** Kept identical to the anchor flow's ids so a clip already materialised for
 * a person is recognised rather than duplicated when they re-claim. */
const CLIP_EVENT_TYPES = new Set(["goal", "shot", "kickoff", "second-half", "second_half"]);

export type ChainEarnedClip = {
  id: string;
  title: string;
  momentSeconds: number;
  kind: string;
  status: string;
};

export const CHAIN_COMPLETION = {
  /**
   * Carried over from the anchor model unchanged, deliberately. The evidence
   * behind the number is stronger here -- it is watched, confirmed time rather
   * than an extrapolation from a checkpoint -- so moving the bar at the same
   * time as changing what it measures would make the two impossible to
   * compare.
   */
  requiredCoveragePercent: 60,
  shortMatchSeconds: 120,
  shortMatchCoveragePercent: 55,
};

/** The coverage a claim on a recording of this length needs to count. */
export function requiredCoverageFor(durationSeconds: number): number {
  return durationSeconds < CHAIN_COMPLETION.shortMatchSeconds
    ? CHAIN_COMPLETION.shortMatchCoveragePercent
    : CHAIN_COMPLETION.requiredCoveragePercent;
}

/**
 * Whether a chain counts as a finished claim.
 *
 * One rule, used by both the state that awards clips and the response the
 * claim page reads, so the page can never say "done" about a claim the
 * award rule disagrees with -- or, as it did, say nothing at all.
 *
 * An open question blocks completion on purpose. The person is mid-answer
 * about a stretch we are not sure of, and awarding the match on the strength
 * of a claim we are actively querying would be settling the question by
 * ignoring it.
 */
export function isChainComplete(opts: {
  chainLength: number;
  coveragePercent: number;
  durationSeconds: number;
  hasOpenQuestion: boolean;
}): boolean {
  return opts.chainLength > 0
    && !opts.hasOpenQuestion
    && opts.coveragePercent >= requiredCoverageFor(opts.durationSeconds);
}

export type ChainClaimEvent = {
  type: string;
  time: number;
  label?: string | null;
  clipId?: string | null;
};

export type ChainClaimSegment = {
  tracks: readonly { id: string }[];
  events: readonly ChainClaimEvent[];
};

export type ChainClaimState = {
  attributed: Array<{ startSeconds: number; endSeconds: number }>;
  coverageSeconds: number;
  coveragePercent: number;
  /**
   * Every part of the chain, as a vouched fragment.
   *
   * This is the whole of it, and it is why the chain is stronger evidence than
   * what it replaces: an anchor answer vouched for one instant and the rest of
   * the track was inferred around it, so `inferredSeconds` was usually most of
   * the claim. Here the person watched every second they are claiming, so
   * vouched and attributed are the same set and inferred time is zero.
   */
  vouchedFragments: ChainPart[];
  earnedClips: ChainEarnedClip[];
  matchedEvents: number;
  trackedSegments: number;
  completed: boolean;
  completionReason: string;
};

function formatMoment(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * The clips a chain earns: every scoreable event inside the stretch the person
 * is confirmed to have been on the pitch for.
 *
 * The anchor flow additionally required the event to be within twelve seconds
 * of an answered checkpoint. That was never the rule anyone wanted -- it was
 * the only way to approximate "were you there" from eight samples, and it lost
 * every goal that happened to fall between checkpoints.
 */
export function clipsForIntervals(
  segments: readonly ChainClaimSegment[],
  attributed: Array<{ startSeconds: number; endSeconds: number }>,
): ChainEarnedClip[] {
  const byId = new Map<string, ChainEarnedClip>();
  for (const event of segments.flatMap((segment) => segment.events)) {
    if (!CLIP_EVENT_TYPES.has(event.type.toLowerCase())) continue;
    const inside = attributed.some((interval) =>
      event.time >= interval.startSeconds && event.time < interval.endSeconds);
    if (!inside) continue;
    const clip: ChainEarnedClip = {
      id: event.clipId ?? `claim-${event.type}-${Math.round(event.time)}`,
      title: event.label ?? `${event.type.replace(/[-_]/g, " ")} at ${formatMoment(event.time)}`,
      momentSeconds: event.time,
      kind: event.type,
      status: "ready",
    };
    byId.set(clip.id, clip);
  }
  return [...byId.values()].sort((a, b) => a.momentSeconds - b.momentSeconds);
}

/**
 * The claim's state.
 *
 * The recording's match window (manifest.provenance.matchWindow) is applied
 * here, so every caller gets it: the time outside the window is treated as
 * off-pitch. That one move does three things. Coverage outside it does not
 * count; the denominator becomes the window's length rather than the whole
 * recording, so a player of a 95-minute match in a 120-minute recording can
 * still reach the bar; and an event outside it (another group's goal) is not
 * inside any attributed interval, so it earns no clip.
 */
export function deriveChainClaimState(
  manifest: Pick<TrackingManifest, "frameRate" | "duration"> & {
    provenance?: Record<string, unknown> | null;
    segments?: TrackingManifest["segments"];
  },
  segments: readonly ChainClaimSegment[],
  chain: ChainPart[],
  opts: {
    offPitch?: Array<{ fromSeconds: number; toSeconds: number }>;
    /** Request-scoped detected game; never written back to the bundle manifest. */
    sessionWindow?: ExplicitMatchWindow | null;
    /** True while an uncertainty is still waiting for an answer. */
    hasOpenQuestion: boolean;
  },
): ChainClaimState {
  const scopedManifest = withSelectedMatchWindow(manifest, opts.sessionWindow);
  const scopedChain = clipPartsToMatchWindow(chain, scopedManifest);
  const offPitch = offPitchWithMatchWindow(opts.offPitch ?? [], scopedManifest);
  const attributed = chainIntervals(scopedChain, scopedManifest, offPitch);
  const coverageSeconds = totalSeconds(attributed);
  const offPitchSeconds = totalSeconds(offPitch.map((span) => ({
    startSeconds: span.fromSeconds,
    endSeconds: span.toSeconds,
  })));
  const denominator = Math.max(scopedManifest.duration - offPitchSeconds, 1);
  const coveragePercent = Math.min(
    100,
    Math.round((coverageSeconds / denominator) * 10000) / 100,
  );

  // The short-match rule is about the match, so it reads the window's length.
  const matchSeconds = matchWindowSeconds(scopedManifest);
  const required = requiredCoverageFor(matchSeconds);

  const claimedTrackIds = new Set(scopedChain.map((part) => part.trackId));
  const trackedSegments = segments.filter((segment) =>
    segment.tracks.some((track) => claimedTrackIds.has(track.id))).length;

  const earnedClips = clipsForIntervals(segments, attributed);
  const matchedEvents = segments
    .flatMap((segment) => segment.events)
    .filter((event) => attributed.some((interval) =>
      event.time >= interval.startSeconds && event.time < interval.endSeconds))
    .length;

  const completed = isChainComplete({
    chainLength: scopedChain.length,
    coveragePercent,
    durationSeconds: matchSeconds,
    hasOpenQuestion: opts.hasOpenQuestion,
  });
  const completionReason = completed
    ? `Followed for ${coverageSeconds.toFixed(1)}s (${coveragePercent}% of the match) with nothing left to check.`
    : scopedChain.length === 0
      ? "No part of the match has been claimed yet."
      : opts.hasOpenQuestion
        ? "There is still a moment waiting for an answer."
        : `Coverage is ${coveragePercent}%; ${required}% is needed.`;

  return {
    attributed,
    coverageSeconds,
    coveragePercent,
    vouchedFragments: scopedChain.map((part) => ({ ...part })),
    earnedClips,
    matchedEvents,
    trackedSegments,
    completed,
    completionReason,
  };
}

/**
 * Minutes, distance, speed and heatmap for a chain claim.
 *
 * Kept apart from deriveChainClaimState because that one is pure arithmetic
 * over intervals and this one needs the whole bundle -- every box of every
 * claimed track -- plus the camera's pitch model to turn those boxes into
 * metres.
 *
 * The translation is trivial, and that is the point: a chain part IS a claimed
 * range. The flow this replaced stored which track a person picked at a
 * sampled moment and had to re-derive ranges from that on every read.
 */
export function chainPlayerMetrics(
  manifest: TrackingManifest,
  fullSegments: TrackingSegmentPayload[] | undefined,
  segments: readonly ChainClaimSegment[],
  chain: ChainPart[],
  state: Pick<ChainClaimState, "coverageSeconds" | "coveragePercent" | "trackedSegments" | "matchedEvents">,
  opts: { answeredMoments: number; offPitch?: OffPitchWindow[] },
) {
  return buildPlayerMetrics(
    manifest,
    fullSegments,
    chain.map((part) => ({
      trackId: part.trackId,
      fromFrame: part.fromFrame,
      toFrame: part.toFrame,
    })),
    state.coverageSeconds,
    state.coveragePercent,
    opts.answeredMoments,
    // Every run in a chain is a stretch the person put themselves in. There is
    // no rejected-but-counted case the way a vote had, so accepted == claimed.
    chain.length,
    state.trackedSegments,
    segments.length,
    state.matchedEvents,
    // Outside the match window is off-pitch for minutes, distance, speed and
    // the heatmap too, the same rule deriveChainClaimState applies.
    offPitchWithMatchWindow(opts.offPitch ?? [], manifest),
  );
}
