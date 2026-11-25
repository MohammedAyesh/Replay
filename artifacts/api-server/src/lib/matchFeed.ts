/**
 * The claim feeds the match.
 *
 * A match (a booking, /m/:code) and a recording (an hour of footage the claim
 * is made on) are different rows that never pointed at each other: a booking
 * is keyed by field and time, a recording by field, date and hour. They are
 * joined here the only way they can be -- same field, overlapping time -- and
 * three things follow from that join:
 *
 *   1. Finishing a claim puts you on the roster of the match you played in,
 *      on the team whose shirt matches yours (joinMatchesFromClaim).
 *   2. The match page's Stats tab reads every claimant's distance, top speed,
 *      touches and passes (matchStats).
 *   3. The match's two teams get possession and passing numbers, with the
 *      team colours taken from the claimants who are on each team -- the
 *      captain's bib colour is only the fallback, because a picked swatch is a
 *      guess and a claimed player's shirt was measured.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import {
  db,
  footageRequestsTable,
  matchPlayersTable,
  matchTeamSpansTable,
  matchGamesTable,
  claimMatchOffPitchSpansTable,
  claimMatchProgressTable,
  matchRoomsTable,
  recordingTrackingBundlesTable,
  recordingsTable,
  usersTable,
  type MatchPlayer,
  type MatchRoom,
  type MatchGame,
  type Recording,
  type TrackingManifest,
} from "@workspace/db";

import { claimIdentityId } from "../routes/claimChain";
import { ammanLocalInstant, loadRoomById, randomToken, rosterFor, type RoomContext } from "./matchRooms";
import { matchStatsCacheIsCurrent, persistMatchStatsCache, type MatchStatsCacheFingerprint, type MatchStatsCacheInput } from "./matchStatsCache";
import { queueMatchStatsCacheForMatch } from "./matchStatsCacheJobs";
import { logger } from "./logger";
import { readOptionalMatchTeamSpans } from "./optionalMatchTeamSpans";
import {
  shotContext,
  detectedShots,
  pitchSizeOf,
  hexToLab,
  kitDistance,
  kitOfParts,
  mineTest,
  observedTeamKits,
  assignObservedKits,
  passEvents,
  PASS,
  playerMoments,
  playerPlay,
  sideOfKit,
  bibPick,
  bibObservedKits,
  isBibKit,
  kitAcrossBib,
  teamDribbles,
  teamStats,
  type ClaimedPart,
  type DetectedGoal,
  type DetectedShot,
  type Dribble,
  type Lab,
  type TeamPick,
  type Touch,
} from "./matchPlay";
import { goalVotesFor, reviewedGoalsOf, type ReviewedGoal } from "./goalReview";
import { loadRecordingPlay, type RecordingPlay } from "./matchPlayLoad";
import { buildPlayerMetrics } from "./playerMetrics";
import {
  matchFlow,
  mergeSpans,
  segmentIndexesContainedInSession,
  sessionForWindow,
  sessionsFromProvenance,
  type MatchFlow,
  type RecordingFlowInput,
} from "./matchFlow";
import { MatchPlayerReportBuilder, REPORT_BLOCK_SECONDS, type MatchPlayerReport } from "./matchPlayerReport";
import { teamAtTime, type TeamSpanAtTime, type TeamSpanTeam } from "./matchTeamSpans";
import { bookingShareOfRecording } from "./matchWindow";

function teamFor(base: string | null, spans: readonly unknown[], offsetSec: number): string | null {
  return teamAtTime(base as TeamSpanTeam, spans as readonly TeamSpanAtTime[], offsetSec);
}

const DEAD_BOOKINGS = ["cancelled", "refunded", "failed", "rejected"];

/** "60:00", "1:59:57", "3600" or "60" -> seconds. Bare small numbers are minutes. */
export function durationSeconds(text: string | null | undefined): number {
  const raw = String(text ?? "").trim();
  if (!raw) return 3600;
  if (raw.includes(":")) {
    const parts = raw.split(":").map(Number);
    if (parts.some((v) => !Number.isFinite(v))) return 3600;
    return parts.reduce((acc, v) => acc * 60 + v, 0);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 3600;
  return n <= 300 ? n * 60 : n;
}

/**
 * When a recording's TRACKED footage ran, as epoch ms. The recording row says
 * when the file starts (date + hour slot, Amman local); the bundle says where
 * tracking starts inside it and how long it runs.
 */
export function recordingWindow(recording: Pick<Recording, "date" | "timeSlot" | "duration">, manifest?: Pick<TrackingManifest, "videoStartSeconds" | "duration"> | null) {
  const slot = /^(\d{1,2}):(\d{2})/.exec(recording.timeSlot ?? "");
  const fileStart = slot ? ammanLocalInstant(`${recording.date} ${slot[1].padStart(2, "0")}:${slot[2]}`) : Number.NaN;
  const trackStart = fileStart + (manifest?.videoStartSeconds ?? 0) * 1000;
  const length = manifest?.duration && manifest.duration > 0 ? manifest.duration : durationSeconds(recording.duration);
  return { fileStartMs: fileStart, startMs: trackStart, endMs: trackStart + length * 1000 };
}

export type LinkedRecording = {
  recordingId: number;
  bundleId: number;
  manifest: TrackingManifest;
  /** the booking's window on this recording's tracking clock, seconds */
  fromSeconds: number;
  toSeconds: number;
  /** tracking clock zero relative to the booking clock */
  recordingOffsetSec: number;
};

/** Recordings with tracking that overlap a booking on its field. */
type FieldRecordingRows = Array<{ recording: Recording; bundleId: number; manifest: TrackingManifest }>;
export type FieldRecordingCache = Map<number, Promise<FieldRecordingRows>>;

/**
 * Recordings with tracking that overlap a booking on its field. `perField`
 * lets a caller listing many matches (My matches) read each field's
 * recordings once instead of once per match.
 */
export async function recordingsForRoom(ctx: RoomContext, perField?: FieldRecordingCache): Promise<LinkedRecording[]> {
  const start = ammanLocalInstant(ctx.request.startLocal);
  const end = ammanLocalInstant(ctx.request.endLocal);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  const load = () => db
    .select({
      recording: recordingsTable,
      bundleId: recordingTrackingBundlesTable.id,
      manifest: recordingTrackingBundlesTable.manifest,
    })
    .from(recordingsTable)
    .innerJoin(recordingTrackingBundlesTable, eq(recordingTrackingBundlesTable.recordingId, recordingsTable.id))
    .where(eq(recordingsTable.fieldId, ctx.room.fieldId));
  let pending = perField?.get(ctx.room.fieldId);
  if (!pending) {
    pending = load();
    perField?.set(ctx.room.fieldId, pending);
  }
  const rows = await pending;
  const out: LinkedRecording[] = [];
  for (const { recording, bundleId, manifest } of rows) {
    const w = recordingWindow(recording, manifest);
    if (!Number.isFinite(w.startMs) || w.endMs <= start || w.startMs >= end) continue;
    // The booking's share of the recording, then only the part of it that is
    // the match (manifest.provenance.matchWindow): a previous group's game
    // running over, or the empty pitch after it, is nobody's stats here.
    const share = bookingShareOfRecording(
      Math.max(0, (start - w.startMs) / 1000),
      Math.min(manifest.duration, (end - w.startMs) / 1000),
      manifest,
    );
    if (!share) continue;
    out.push({
      recordingId: recording.id,
      bundleId,
      manifest,
      fromSeconds: share.fromSeconds,
      toSeconds: share.toSeconds,
      recordingOffsetSec: (w.startMs - start) / 1000,
    });
  }
  return out.sort((a, b) => a.recordingId - b.recordingId);
}

/** Live bookings (with a match room) on a recording's field that overlap its tracked footage. */
export async function roomsForRecording(recordingId: number): Promise<Array<{ room: MatchRoom; fromSeconds: number; toSeconds: number }>> {
  const [row] = await db
    .select({ recording: recordingsTable, manifest: recordingTrackingBundlesTable.manifest })
    .from(recordingsTable)
    .leftJoin(recordingTrackingBundlesTable, eq(recordingTrackingBundlesTable.recordingId, recordingsTable.id))
    .where(eq(recordingsTable.id, recordingId));
  if (!row) return [];
  const w = recordingWindow(row.recording, row.manifest);
  if (!Number.isFinite(w.startMs)) return [];
  const rooms = await db
    .select({ room: matchRoomsTable, request: footageRequestsTable })
    .from(matchRoomsTable)
    .innerJoin(footageRequestsTable, eq(footageRequestsTable.id, matchRoomsTable.footageRequestId))
    .where(and(eq(matchRoomsTable.fieldId, row.recording.fieldId), notInArray(footageRequestsTable.status, DEAD_BOOKINGS)));
  const out: Array<{ room: MatchRoom; fromSeconds: number; toSeconds: number }> = [];
  for (const { room, request } of rooms) {
    const start = ammanLocalInstant(request.startLocal);
    const end = ammanLocalInstant(request.endLocal);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= w.startMs || start >= w.endMs) continue;
    // Clipped to the match window like recordingsForRoom; a booking that
    // only overlaps the footage outside it (the previous group's overrun)
    // is not a match this recording's claimants played in.
    // Clamped to the footage: unclamped, a booking starting as the recording
    // ends (a 0.9 s overrun) measured as the booking's whole length.
    const footageSeconds = row.manifest?.duration && row.manifest.duration > 0 ? row.manifest.duration : (w.endMs - w.startMs) / 1000;
    const share = bookingShareOfRecording(
      Math.max(0, (start - w.startMs) / 1000),
      Math.min(footageSeconds, (end - w.startMs) / 1000),
      row.manifest,
    );
    if (!share) continue;
    out.push({ room, ...share });
  }
  return out;
}

function partsOf(manifest: TrackingManifest, userId: number, recordingId: number): ClaimedPart[] {
  const identity = (manifest.identities ?? []).find((item) => item.id === claimIdentityId(userId, recordingId));
  return (identity?.parts ?? []).map((p) => {
    const segmentIndex = /^s(\d+):/.exec(p.trackId)?.[1];
    return {
      trackId: p.trackId,
      fromFrame: p.fromFrame,
      toFrame: p.toFrame,
      ...(segmentIndex === undefined ? {} : { segmentIndex: Number(segmentIndex) }),
    };
  });
}

/** Claimed parts clipped to a window of the recording (a booking shorter than the hour). */
function clipParts(parts: ClaimedPart[], fromSeconds: number, toSeconds: number, manifest: TrackingManifest): ClaimedPart[] {
  return parts.map((part) => {
    const segment = part.segmentIndex === undefined
      ? undefined
      : manifest.segments?.find((item) => item.index === part.segmentIndex);
    const declaredRate = segment?.frameRate ?? manifest.frameRate;
    const fps = declaredRate > 0 ? declaredRate : 20;
    const startFrame = segment?.startFrame ?? 0;
    const startSeconds = segment?.startSeconds ?? 0;
    const from = Math.floor(startFrame + (fromSeconds - startSeconds) * fps);
    const to = Math.ceil(startFrame + (toSeconds - startSeconds) * fps);
    return {
      ...part,
      fromFrame: Math.max(part.fromFrame, from),
      toFrame: Math.min(part.toFrame, to),
    };
  }).filter((part) => part.toFrame > part.fromFrame);
}

function claimedPartTime(part: ClaimedPart, manifest: TrackingManifest, frame: number): number {
  const segment = part.segmentIndex === undefined
    ? undefined
    : manifest.segments?.find((item) => item.index === part.segmentIndex);
  const declaredRate = segment?.frameRate ?? manifest.frameRate;
  const fps = declaredRate > 0 ? declaredRate : 20;
  return segment
    ? segment.startSeconds + (frame - segment.startFrame) / fps
    : frame / fps;
}

function quantizeRecordingTime(seconds: number, manifest: TrackingManifest): number {
  const segment = manifest.segments?.find((item) =>
    seconds >= item.startSeconds && seconds <= item.endSeconds);
  const declaredRate = segment?.frameRate ?? manifest.frameRate;
  const fps = declaredRate > 0 ? declaredRate : 20;
  return segment
    ? segment.startSeconds + Math.round((seconds - segment.startSeconds) * fps) / fps
    : Math.round(seconds * fps) / fps;
}

/**
 * Everything besides a player's own claimed parts that changes the cached
 * numbers, read for the whole match: a team switch or a shirt change moves the
 * team colours every player's passes and team totals are judged by, so one
 * player's switch makes everyone's row stale.
 *
 *  - the roster's teams and the team spans (claim switches and hand-set ones);
 *  - each claimant's saved switches and shirt changes, and which matches the
 *    claim was saved for (matchStats reads the shirt epochs from them);
 *  - off-pitch spans (bench time);
 *  - goal votes (only confirmed goals count).
 *
 * Read before the stats inputs in matchStats: a write that lands while the
 * stats are computed then leaves a fingerprint that is already out of date,
 * and the next check recomputes instead of keeping old numbers as current.
 */
export type MatchStatsCacheExtraInputs = {
  roster: Array<[number, number | null, string | null]>;
  teamSpans: Array<[number, number, number | null, string | null, string, boolean]>;
  claims: Array<[number, number, string[], Array<[number | null, string | null, boolean, boolean, string | null]>]>;
  offPitch: Array<[number, number, number, number]>;
  goalVotes: Array<[number, number, number, string]>;
};

const byJson = <T>(rows: T[]): T[] => rows
  .map((row) => [JSON.stringify(row), row] as const)
  .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  .map(([, row]) => row);

export async function matchStatsCacheExtraInputs(
  matchId: number,
  roster: MatchPlayer[],
  links: Array<Pick<LinkedRecording, "recordingId">>,
): Promise<MatchStatsCacheExtraInputs> {
  const recordingIds = [...new Set(links.map((link) => link.recordingId))];
  const userIds = [...new Set(roster.flatMap((p) => (p.userId ? [p.userId] : [])))];
  const [spans, progress, offPitch, votes] = await Promise.all([
    readOptionalMatchTeamSpans("matchStatsCacheFingerprint", () => db.select().from(matchTeamSpansTable)
      .where(eq(matchTeamSpansTable.matchId, matchId))),
    recordingIds.length && userIds.length
      ? db.select({ userId: claimMatchProgressTable.userId, recordingId: claimMatchProgressTable.recordingId, gameState: claimMatchProgressTable.gameState })
        .from(claimMatchProgressTable)
        .where(and(inArray(claimMatchProgressTable.recordingId, recordingIds), inArray(claimMatchProgressTable.userId, userIds)))
      : Promise.resolve([]),
    recordingIds.length && userIds.length
      ? db.select({
        userId: claimMatchOffPitchSpansTable.userId,
        recordingId: claimMatchOffPitchSpansTable.recordingId,
        fromSeconds: claimMatchOffPitchSpansTable.fromSeconds,
        toSeconds: claimMatchOffPitchSpansTable.toSeconds,
      }).from(claimMatchOffPitchSpansTable)
        .where(and(inArray(claimMatchOffPitchSpansTable.recordingId, recordingIds), inArray(claimMatchOffPitchSpansTable.userId, userIds)))
      : Promise.resolve([]),
    goalVotesFor(recordingIds),
  ]);
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    roster: byJson(roster.map((p) => [p.id, p.userId ?? null, p.team ?? null] as [number, number | null, string | null])),
    teamSpans: byJson(spans.map((span) => [
      span.matchPlayerId, span.fromOffsetSec, span.toOffsetSec ?? null, span.team ?? null, span.source, span.changedShirt === true,
    ] as [number, number, number | null, string | null, string, boolean])),
    claims: byJson(progress.map((row) => {
      const state = row.gameState as { matchChoices?: unknown; switches?: unknown } | null;
      const choices = Array.isArray(state?.matchChoices)
        ? state.matchChoices.filter((x): x is string => typeof x === "string").sort()
        : [];
      const switches = (Array.isArray(state?.switches) ? state.switches : [])
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
        .map((e) => [
          typeof e.atSeconds === "number" && Number.isFinite(e.atSeconds) ? e.atSeconds : null,
          text(e.team), e.teamChanged === true, e.shirtChanged === true, text(e.matchCode),
        ] as [number | null, string | null, boolean, boolean, string | null]);
      return [row.recordingId, row.userId, choices, switches] as MatchStatsCacheExtraInputs["claims"][number];
    })),
    offPitch: byJson(offPitch.map((span) => [span.recordingId, span.userId, span.fromSeconds, span.toSeconds] as [number, number, number, number])),
    goalVotes: byJson([...votes.entries()].flatMap(([recId, list]) =>
      list.map((vote) => [recId, vote.atTenths, vote.userId, vote.verdict] as [number, number, number, string]))),
  };
}

function cacheFingerprints(
  matchId: number,
  roster: MatchPlayer[],
  links: LinkedRecording[],
  extra: MatchStatsCacheExtraInputs,
): MatchStatsCacheFingerprint[] {
  const fingerprints: MatchStatsCacheFingerprint[] = [];
  const sourceLinks = new Map<number, LinkedRecording>();
  for (const link of links) {
    const previous = sourceLinks.get(link.recordingId);
    sourceLinks.set(link.recordingId, previous ? {
      ...previous,
      fromSeconds: Math.min(previous.fromSeconds, link.fromSeconds),
      toSeconds: Math.max(previous.toSeconds, link.toSeconds),
    } : link);
  }
  for (const player of roster) {
    if (!player.userId) continue;
    const sources: Array<{
      recordingId: number;
      bundleId: number;
      fromSeconds: number;
      toSeconds: number;
      parts: ClaimedPart[];
    }> = [];
    for (const link of sourceLinks.values()) {
      const parts = clipParts(
        partsOf(link.manifest, player.userId, link.recordingId),
        link.fromSeconds,
        link.toSeconds,
        link.manifest,
      );
      if (!parts.length) continue;
      sources.push({
        recordingId: link.recordingId,
        bundleId: link.bundleId,
        fromSeconds: link.fromSeconds,
        toSeconds: link.toSeconds,
        parts,
      });
    }
    if (!sources.length) continue;
    const input = {
      // 2: the cached row also carries the timeline extras the Home tiles use.
      // 3: top speed measured per piece on 0.5 s medians (it read ~0 before).
      // 4: goals timed at the ball's entry into the mouth, one per restart.
      // 5: goals count only once a player confirms them; own goals; dribbles
      //    need the beaten man within 3 m, passes over 30 m/s are tracker jumps.
      // 6: bib games split on the bib's place on the colour plane, the side
      //    across from a measured claimant is the other side of the bib line,
      //    and team totals count the game, not the warm-up (76P7TR).
      // 7: team switches, shirt changes, off-pitch time and goal votes are
      //    inputs too (matchStatsCacheExtraInputs): a switch left the old
      //    numbers marked current.
      version: 7,
      matchId,
      matchPlayerId: player.id,
      userId: player.userId,
      sources,
      extra,
    };
    fingerprints.push({
      matchId,
      matchPlayerId: player.id,
      userId: player.userId,
      recordingIds: sources.map((source) => source.recordingId),
      fingerprint: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    });
  }
  return fingerprints;
}

function cacheStatsValues(stats: MatchPlayerStats, team: MatchTeamStats | null): MatchStatsCacheInput["stats"] {
  const side = stats.team && team ? team.sides.indexOf(stats.team) : -1;
  const report = stats.report;
  return {
    minutes: stats.minutes,
    distanceKm: stats.distanceKm,
    topSpeedKmh: stats.topSpeedKmh,
    touches: stats.touches,
    passesTried: stats.passesTried,
    passesCompleted: stats.passesCompleted,
    passesReceived: stats.passesReceived,
    dribbles: stats.dribbles,
    dribblesWon: stats.dribblesWon,
    dribblesLost: stats.dribblesLost,
    shots: stats.shots,
    goals: stats.goals,
    extras: {
      blocks: (report?.blocks ?? []).map((block) => [block.index, block.metres, block.touches]),
      topSpeedAt: report?.topSpeedAt ?? null,
      shotTimes: report?.shotTimes ?? [],
      goalTimes: report?.goalTimes ?? [],
      team: stats.team,
      teamPassesCompleted: side >= 0 && team ? team.passesCompleted[side] ?? null : null,
    },
  };
}

/** Queue at most `maxFills` stale recent matches without holding up /me/matches. */
/**
 * Queue a stats-cache fill for up to `maxFills` of these matches whose cache is out of date,
 * newest first. Home asks this on every open, so the checks run four at a time rather than one
 * after another (each reads the match's recordings, roster and claims).
 */
export async function queueUncachedRecentMatchStats(
  contexts: RoomContext[],
  maxFills = 3,
  perField?: FieldRecordingCache,
): Promise<number> {
  if (maxFills <= 0 || !contexts.length) return 0;
  const stale: boolean[] = new Array(contexts.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < contexts.length) {
      const i = next++;
      const ctx = contexts[i];
      try {
        const links = await recordingsForRoom(ctx, perField);
        if (!links.length) continue;
        const roster = await rosterFor(ctx.room.id);
        const expected = cacheFingerprints(ctx.room.id, roster, links, await matchStatsCacheExtraInputs(ctx.room.id, roster, links));
        stale[i] = !(await matchStatsCacheIsCurrent(ctx.room.id, expected));
      } catch (error) {
        logger.warn({ matchId: ctx.room.id, err: error }, "Could not inspect recent match stats cache");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, contexts.length) }, worker));
  let queued = 0;
  for (const [i, ctx] of contexts.entries()) {
    if (queued >= maxFills) break;
    if (!stale[i]) continue;
    queueMatchStatsCacheForMatch(ctx.room.id);
    queued++;
  }
  return queued;
}

export async function fillMatchStatsCacheForMatch(matchId: number): Promise<void> {
  const ctx = await loadRoomById(matchId);
  if (!ctx) return;
  const links = await recordingsForRoom(ctx);
  if (!links.length) return;
  const roster = await rosterFor(matchId);
  const expected = cacheFingerprints(matchId, roster, links, await matchStatsCacheExtraInputs(matchId, roster, links));
  if (await matchStatsCacheIsCurrent(matchId, expected)) return;
  await matchStats(ctx, true);
}

export async function fillMatchStatsCacheForRecording(recordingId: number): Promise<void> {
  const rooms = await roomsForRecording(recordingId);
  for (const { room } of rooms) {
    await fillMatchStatsCacheForMatch(room.id);
  }
}

const SIDES = ["A", "B", "C"] as const;

/** A two-side split with fewer than minShare of the touches on one side is not shown. */
export const TEAM_SPLIT = { minTouches: 100, minShare: 0.05 } as const;

/**
 * Whether a moment on the recording timeline is inside the game: the bundle's
 * "game" phases when it has them (the warm-up, breaks and the time after are
 * left out), else every moment.
 */
export function playedOnly(play: Pick<RecordingPlay, "phases">): (t: number) => boolean {
  const games = (play.phases ?? []).filter((phase) => phase.kind === "game");
  if (!games.length) return () => true;
  return (t) => games.some((phase) => t >= phase.start && t < phase.end);
}

function roomColour(room: MatchRoom, side: string): string {
  return side === "A" ? room.teamAColor : side === "B" ? room.teamBColor : room.teamCColor;
}

/**
 * Each side's shirt: the claimed players already on it, weighted by claimed
 * time; the captain's colour only when nobody on that side has claimed.
 */
function sideKits(room: MatchRoom, roster: MatchPlayer[], play: RecordingPlay, recordingId: number, window: { fromSeconds: number; toSeconds: number }, sidesForPlayer?: (p: MatchPlayer, at: number) => string | null, validPlayerAt?: (p: MatchPlayer, at: number) => boolean) {
  const sides = SIDES.slice(0, room.teamCount >= 3 ? 3 : 2);
  const kits: Record<string, { lab: Lab; measured: boolean }> = {};
  for (const side of sides) {
    const parts = roster
      .filter((p) => p.userId)
      .flatMap((p) => clipParts(partsOf(play.manifest, p.userId!, recordingId), window.fromSeconds, window.toSeconds, play.manifest)
        .filter((part) => {
          const at = claimedPartTime(part, play.manifest, (part.fromFrame + part.toFrame) / 2);
          return (sidesForPlayer ? sidesForPlayer(p, at) : p.team) === side && (!validPlayerAt || validPlayerAt(p, at));
        }));
    const measured = kitOfParts(parts, play.sidecars, play.manifest);
    const fallback = hexToLab(roomColour(room, side));
    if (measured) kits[side] = { lab: measured, measured: true };
    else if (fallback) kits[side] = { lab: fallback, measured: false };
  }
  // 2026-10-08: a side nobody on it has claimed used to take the booked swatch,
  // and a wrong swatch put the whole match on one side (PNKLTQ: white v orange
  // booked, white v navy worn, 99% possession). For two sides, the shirts the
  // camera actually saw in this window decide; the swatch only says which is which.
  if (sides.length === 2 && !(kits.A?.measured && kits.B?.measured)) {
    const detectedSessions = sessionsFromProvenance(play.manifest.provenance, play.manifest.duration);
    const sessionScoped = detectedSessions.length >= 2;
    const relevantSession = sessionScoped
      ? sessionForWindow(play.manifest.provenance, play.manifest.duration, window)
      : null;
    const segs = sessionScoped
      ? relevantSession
        ? segmentIndexesContainedInSession(play.manifest.segments, relevantSession, window)
        : new Set<number>()
      : new Set(play.manifest.segments
        .filter((s) => s.endSeconds > window.fromSeconds && s.startSeconds < window.toSeconds)
        .map((s) => s.index));
    // With bibs on one side the two shirts are the bib and everything else;
    // the light/dark 2-means put the bibs with the other side's white shirts.
    const bibKits = play.bib ? bibObservedKits(play.sidecars, play.bib, segs) : null;
    const observed = bibKits ? { kits: bibKits } : observedTeamKits(play.sidecars, segs);
    // 2026-10-30, 76P7TR (recording 403): pink bibs against white, black and red
    // shirts, one claimant in white on side B. "The observed shirt farthest from
    // his" was the non-bib average (dark grey), not the bib, so both sides fell
    // outside the bib line and the match split white against dark: 77% to 23%.
    // In a bib game the unmeasured side is whoever is across the bib line.
    const measuredSide = kits.A?.measured ? "A" : kits.B?.measured ? "B" : null;
    if (bibKits && play.bib && measuredSide) {
      const other = measuredSide === "A" ? "B" : "A";
      kits[other] = { lab: kitAcrossBib(kits[measuredSide].lab, play.bib, bibKits), measured: false };
    } else if (observed) {
      const side = (key: "A" | "B") => ({
        measured: kits[key]?.measured ? kits[key].lab : null,
        swatch: hexToLab(roomColour(room, key)),
      });
      const [a, b] = assignObservedKits(observed.kits, [side("A"), side("B")]);
      if (!kits.A?.measured) kits.A = { lab: a, measured: false };
      if (!kits.B?.measured) kits.B = { lab: b, measured: false };
    }
  }
  return kits;
}

/**
 * Put a claimant on the roster of every match booked over the recording, on
 * the side whose shirt is nearest theirs. Someone already placed on a team
 * keeps it (the captain may know better); someone new or unplaced is placed.
 */
export async function joinMatchesFromClaim(userId: number, recordingId: number, chain: ClaimedPart[], matchCodes?: string[]): Promise<number> {
  const overlappingRooms = await roomsForRecording(recordingId);
  const selectedCodes = matchCodes?.length ? new Set(matchCodes) : null;
  const rooms = selectedCodes
    ? overlappingRooms.filter(({ room }) => selectedCodes.has(room.code))
    : overlappingRooms;
  if (!rooms.length) return 0;
  const play = await loadRecordingPlay(recordingId);
  const [user] = await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, userId));
  let joined = 0;
  for (const { room, fromSeconds, toSeconds } of rooms) {
    const own = play ? kitOfParts(clipParts(chain, fromSeconds, toSeconds, play.manifest), play.sidecars, play.manifest) : null;
    if (play && !clipParts(chain, fromSeconds, toSeconds, play.manifest).length) continue; // claimed, but not during this booking
    const roster = await rosterFor(room.id);
    let team: string | null = null;
    if (own && play) {
      const kits = sideKits(room, roster.filter((p) => p.userId !== userId), play, recordingId, { fromSeconds, toSeconds });
      // With bibs on one side, a claimant joins the side on his side of the bib
      // line (recording 401: a white shirt went to the bibs' side by colour).
      const entries = Object.entries(kits);
      const byBib = play.bib && entries.length === 2 && bibPick(play.bib, entries[0][1].lab, entries[1][1].lab)
        ? entries.find(([, kit]) => isBibKit(kit.lab, play.bib!) === isBibKit(own, play.bib!))
        : undefined;
      if (byBib) team = byBib[0];
      else {
        let best = Number.POSITIVE_INFINITY;
        for (const [side, kit] of entries) {
          const d = kitDistance(own, kit.lab) - (kit.measured ? 5 : 0); // a measured shirt beats a picked swatch at a tie
          if (d < best) { best = d; team = side; }
        }
      }
    }
    const existing = roster.find((p) => p.userId === userId);
    if (existing) {
      const patch: Partial<MatchPlayer> = {};
      if (existing.rsvp !== "in") patch.rsvp = "in";
      if (!existing.team && team) patch.team = team;
      if (Object.keys(patch).length) {
        await db.update(matchPlayersTable).set({ ...patch, rsvpAt: new Date(), updatedAt: new Date() }).where(eq(matchPlayersTable.id, existing.id));
      }
    } else {
      await db.insert(matchPlayersTable).values({
        matchId: room.id,
        userId,
        displayName: user?.name ?? "",
        inviteToken: randomToken(),
        rsvp: "in",
        team,
        rsvpAt: new Date(),
      }).onConflictDoNothing();
    }
    joined++;
  }
  return joined;
}

export type MatchPlayerStats = {
  playerId: number;
  name: string;
  team: string | null;
  claimed: boolean;
  minutes: number | null;
  distanceKm: number | null;
  topSpeedKmh: number | null;
  touches: number | null;
  passesTried: number | null;
  passesCompleted: number | null;
  passesReceived: number | null;
  /** dribbles (runs past an opponent), and of them successful (won) and failed (lost) */
  dribbles: number | null;
  dribblesWon: number | null;
  dribblesLost: number | null;
  shots: number | null;
  goals: number | null;
  /** the whole-match report timeline; only on claimed rows of a whole-match request */
  report?: MatchPlayerReport;
};

export type MatchTeamStats = {
  sides: string[];
  colours: Lab[];
  measured: boolean[];
  touches: number[];
  passesTried: number[];
  passesCompleted: number[];
  passesReceived?: number[];
  possessionSeconds: number[];
  possessionPercent: number[];
  completionPercent: number;
  contested: number;
  ambiguous: number;
  dribbles: number[];
  dribblesWon: number[];
  dribblesLost: number[];
  shots: number[];
  goals: number[];
};

/** One recording's share of a booking: its touches, sides and detected events inside the booking's window. */
type LinkPlay = {
  link: LinkedRecording;
  play: RecordingPlay;
  touches: Touch[];
  pick: TeamPick | null;
  kits: ReturnType<typeof sideKits> | null;
  dribbles: Dribble[];
  /** goals a player in the match confirmed (goalReview) */
  goals: DetectedGoal[];
  /** every goal candidate in the window with the players' verdicts */
  review: ReviewedGoal[];
  shots: DetectedShot[];
};

async function linkPlays(ctx: RoomContext, roster: MatchPlayer[], keepSegments: boolean, game?: MatchGame, spans = new Map<number, Array<{
  id: number; fromOffsetSec: number; toOffsetSec?: number | null; team: string | null; source: string; changedShirt?: boolean; createdAt: Date | string | number;
}>>(), shirtEpochs = new Map<string, number[]>()) : Promise<LinkPlay[]> {
  const linked = await recordingsForRoom(ctx);
  const votes = await goalVotesFor(linked.map((link) => link.recordingId));
  const out: LinkPlay[] = [];
  for (const link of linked) {
    const windowFrom = game ? Math.max(link.fromSeconds, game.startOffsetSec - link.recordingOffsetSec) : link.fromSeconds;
    const windowTo = game ? Math.min(link.toSeconds, game.endOffsetSec - link.recordingOffsetSec) : link.toSeconds;
    if (windowTo <= windowFrom) continue;
    const play = await loadRecordingPlay(link.recordingId, { keepSegments });
    if (!play) continue;
    const reviewed = play.hasBall ? reviewedGoalsOf(play, votes.get(link.recordingId) ?? []) : [];
    const detectedSessions = sessionsFromProvenance(play.manifest.provenance, play.manifest.duration);
    const spansInBookingClock = roster.flatMap((p) => spans.get(p.id) ?? []);
    const points = [windowFrom, windowTo];
    if (detectedSessions.length >= 2) {
      for (const session of detectedSessions) {
        if (session.startSeconds > windowFrom && session.startSeconds < windowTo) points.push(session.startSeconds);
        if (session.endSeconds > windowFrom && session.endSeconds < windowTo) points.push(session.endSeconds);
      }
    }
    for (const span of spansInBookingClock) {
      for (const offset of [span.fromOffsetSec, span.toOffsetSec]) {
        if (typeof offset !== "number") continue;
        const at = offset - link.recordingOffsetSec;
        if (at > windowFrom && at < windowTo) points.push(at);
      }
    }
    for (const p of roster) {
      if (!p.userId) continue;
      for (const epoch of shirtEpochs.get(`${link.recordingId}:${p.userId}`) ?? []) {
        if (epoch > windowFrom && epoch < windowTo) points.push(epoch);
      }
    }
    // All claim parts and tracking touches are frame-based; align split points
    // so adjacent windows neither double-count nor drop a frame.
    const boundaries = [...new Set(points.map((at) => quantizeRecordingTime(at, play.manifest)))].sort((a, b) => a - b);
    for (let i = 0; i < boundaries.length - 1; i++) {
      const from = boundaries[i], to = boundaries[i + 1];
      if (to <= from) continue;
      const window = { fromSeconds: from, toSeconds: to };
      const within = (t: number) => t >= from && t < to;
      const touches = play.touches.filter((t) => within(t.t));
      const sideAt = (p: MatchPlayer, at: number) => {
        const playerSpans = spans.get(p.id);
        return playerSpans?.length ? teamFor(p.team, playerSpans, at + link.recordingOffsetSec) : p.team;
      };
      const shirtEpochsInBookingClock = (p: MatchPlayer) => [
        ...(spans.get(p.id) ?? []).filter((span) => span.changedShirt).map((span) => span.fromOffsetSec),
        ...(p.userId ? shirtEpochs.get(`${link.recordingId}:${p.userId}`) ?? [] : [])
          .map((epoch) => epoch + link.recordingOffsetSec),
      ];
      const shirtEpochAtWindowStart = new Map(roster.map((p) => [
        p.id,
        Math.max(...shirtEpochsInBookingClock(p).filter((epoch) => epoch <= from + link.recordingOffsetSec), -Infinity),
      ]));
      const validAt = (p: MatchPlayer, at: number) =>
        at + link.recordingOffsetSec >= (shirtEpochAtWindowStart.get(p.id) ?? -Infinity);
      let pick: TeamPick | null = null;
      let kits: ReturnType<typeof sideKits> | null = null;
      if (play.hasKits) {
        kits = sideKits(ctx.room, roster, play, link.recordingId, window, sideAt, validAt);
        const x = game?.teamX ?? "A", y = game?.teamY ?? "B";
        if (kits[x] && kits[y]) pick = bibPick(play.bib, kits[x].lab, kits[y].lab) ?? { a: kits[x].lab, b: kits[y].lab };
      }
      out.push({
        link: { ...link, fromSeconds: from, toSeconds: to },
        play,
        touches,
        pick,
        kits,
        dribbles: play.dribbles.filter((d) => within(d.t0)),
        goals: reviewed.filter((g) => g.status === "confirmed" && within(g.t)),
        review: reviewed.filter((g) => within(g.t)),
        shots: detectedShots(play.events.filter((e) => within(e.t)), play.touches.filter((t) => within(t.t)), pitchSizeOf(play.manifest), shotContext(play)),
      });
    }
  }
  return out;
}

export async function matchStats(ctx: RoomContext, includePlayers: boolean, game?: MatchGame): Promise<{
  available: boolean;
  recordings: number[];
  hasBall: boolean;
  hasPitch: boolean;
  players: MatchPlayerStats[] | null;
  team: MatchTeamStats | null;
}> {
  const roster = await rosterFor(ctx.room.id);
  const linked = await recordingsForRoom(ctx);
  // Only a whole-match read with players is cached. Its fingerprint inputs are
  // read first, before the stats' own inputs (see matchStatsCacheExtraInputs).
  const cacheExtra = includePlayers && !game ? await matchStatsCacheExtraInputs(ctx.room.id, roster, linked) : null;
  const spanRows = await readOptionalMatchTeamSpans("matchStats", () => db.select().from(matchTeamSpansTable)
    .where(eq(matchTeamSpansTable.matchId, ctx.room.id)));
  const spans = new Map<number, Array<{
    id: number; fromOffsetSec: number; toOffsetSec?: number | null; team: string | null; source: string; changedShirt?: boolean; createdAt: Date | string | number;
  }>>();
  for (const span of spanRows) {
    const list = spans.get(span.matchPlayerId) ?? [];
    list.push(span);
    spans.set(span.matchPlayerId, list);
  }
  const userIds = roster.flatMap((p) => p.userId ? [p.userId] : []);
  const progressRows = linked.length && userIds.length
    ? await db.select({ userId: claimMatchProgressTable.userId, recordingId: claimMatchProgressTable.recordingId, gameState: claimMatchProgressTable.gameState })
      .from(claimMatchProgressTable)
      .where(and(inArray(claimMatchProgressTable.recordingId, linked.map((x) => x.recordingId)), inArray(claimMatchProgressTable.userId, userIds)))
    : [];
  const shirtEpochs = new Map<string, number[]>();
  for (const row of progressRows) {
    const state = row.gameState as { matchChoices?: unknown; switches?: unknown } | null;
    const choices = Array.isArray(state?.matchChoices) ? state.matchChoices.filter((x): x is string => typeof x === "string") : [];
    if (choices.length && !choices.includes(ctx.room.code)) continue;
    for (const entry of Array.isArray(state?.switches) ? state.switches : []) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (e.shirtChanged !== true || (typeof e.matchCode === "string" && e.matchCode !== ctx.room.code) || typeof e.atSeconds !== "number") continue;
      const key = `${row.recordingId}:${row.userId}`;
      const list = shirtEpochs.get(key) ?? [];
      list.push(e.atSeconds);
      shirtEpochs.set(key, list);
    }
  }
  const plays = await linkPlays(ctx, roster, includePlayers, game, spans, shirtEpochs);
  if (!plays.length) {
    return { available: false, recordings: [], hasBall: false, hasPitch: false, players: null, team: null };
  }
  // One recording is the common case; a booking spanning two hours sums them.
  const perPlayer = new Map<number, MatchPlayerStats>();
  const blank = (p: MatchPlayer): MatchPlayerStats => ({
    playerId: p.id,
    name: p.displayName,
    team: game ? (spans.get(p.id)?.length ? teamFor(p.team, spans.get(p.id)!, game.startOffsetSec) : p.team) : p.team,
    claimed: false,
    minutes: null,
    distanceKm: null,
    topSpeedKmh: null,
    touches: null,
    passesTried: null,
    passesCompleted: null,
    passesReceived: null,
    dribbles: null,
    dribblesWon: null,
    dribblesLost: null,
    shots: null,
    goals: null,
  });
  for (const p of roster) perPlayer.set(p.id, blank(p));
  // The report timeline only makes sense for the whole booking, not one game of it.
  const reports = new Map<number, MatchPlayerReportBuilder>();
  const reportFor = (playerId: number) => {
    let builder = reports.get(playerId);
    if (!builder) {
      builder = new MatchPlayerReportBuilder();
      reports.set(playerId, builder);
    }
    return builder;
  };
  let hasBall = false;
  let hasPitch = false;
  let team: MatchTeamStats | null = null;
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  const sum = (p: number[], q: number[]): number[] => p.map((v, i) => v + (q[i] ?? 0));
  const perSide = <T extends { kit: Lab | null }>(rows: T[], pick: TeamPick): [number, number] => {
    const n: [number, number] = [0, 0];
    for (const r of rows) { const side = sideOfKit(r.kit, pick); if (side !== null) n[side]++; }
    return n;
  };
  /** Three-team classification deliberately uses claimant kits, not roster colours. */
  const multiSideStats = (ts: Touch[], ds: Dribble[], gs: DetectedGoal[], ss: DetectedShot[], trackKits: Map<string, Lab>, sideColours: ReturnType<typeof sideKits>, sideNames: string[]) => {
    const labs = sideNames.map((s) => sideColours[s]?.lab ?? null);
    const classify = (kit: Lab | null) => {
      if (!kit) return { side: null as number | null, margin: Infinity };
      const distances = labs.flatMap((lab, side) => lab ? [{ side, distance: kitDistance(kit, lab) }] : [])
        .sort((a, b) => a.distance - b.distance);
      return {
        side: distances[0]?.side ?? null,
        margin: distances.length > 1 ? distances[1].distance - distances[0].distance : Infinity,
      };
    };
    const sideOf = (kit: Lab | null) => classify(kit).side;
    const n = sideNames.length, touchesN = Array(n).fill(0), tried = Array(n).fill(0), completed = Array(n).fill(0);
    const possession = Array(n).fill(0), dribbleN = Array(n).fill(0), won = Array(n).fill(0), lost = Array(n).fill(0);
    const shotsN = Array(n).fill(0), goalsN = Array(n).fill(0);
    const raw = passEvents(ts, null, (touch) => sideOf(touch.kit));
    let contested = 0, ambiguous = 0;
    for (let i = 0; i < ts.length; i++) {
      const classification = classify(ts[i].kit), a = classification.side;
      if (a === null) continue;
      if (classification.margin < PASS.ambiguousKit) ambiguous++;
      touchesN[a]++;
      const next = ts[i + 1], b = next ? sideOf(next.kit) : null;
      possession[a] += next ? Math.min(Math.max(next.t - ts[i].t, 0), PASS.possessionCapSeconds) : 1.5;
      const e = raw[i]; if (!e || !next) continue;
      if (e.kind === "contest") { contested++; continue; }
      if (e.kind === "pass") { tried[a]++; if (a === b) completed[a]++; }
    }
    for (const d of ds) {
      const a = sideOf(trackKits.get(d.trackId) ?? null);
      if (a !== null) { dribbleN[a]++; if (d.outcome === "won") won[a]++; else if (d.outcome === "lost") lost[a]++; }
    }
    for (const x of ss) { const a = sideOf(x.kit); if (a !== null) shotsN[a]++; }
    for (const x of gs) { const a = sideOf(x.kit); if (a !== null) goalsN[a]++; }
    const attempts = tried.reduce((a, b) => a + b, 0);
    const completions = completed.reduce((a, b) => a + b, 0);
    return {
      touches: touchesN, passesTried: tried, passesCompleted: completed,
      possessionSeconds: possession.map(Math.round), possessionPercent: possession,
      completionPercent: attempts ? Math.round(completions * 1000 / attempts) / 10 : 0,
      contested, ambiguous, total: touchesN.reduce((a, b) => a + b, 0),
      dribbles: dribbleN, dribblesWon: won, dribblesLost: lost,
      shots: shotsN, goals: goalsN,
      totalDribbles: dribbleN, totalWon: won, totalLost: lost,
    };
  };

  for (const { link, play, touches, pick, kits, dribbles, goals, shots } of plays) {
    hasBall ||= play.hasBall;
    hasPitch ||= play.hasPitch;
    const events = passEvents(touches, pick);
    // Team totals count the game itself, not the warm-up or a break: 76P7TR's
    // first 25 minutes were a kickabout (game from 1514 s) and counted in full.
    // Confirmed goals always count. Without detected phases, everything counts.
    const played = playedOnly(play);
    const teamTouches = touches.filter((t) => played(t.t));
    const teamDribbleRows = dribbles.filter((d) => played(d.t0));
    const teamShots = shots.filter((x) => played(x.t));
    const teamEvents = teamTouches.length === touches.length ? events : passEvents(teamTouches, pick);
    if (pick && kits && teamTouches.length) {
      const sideNames = ctx.room.teamCount >= 3 && !game ? ["A", "B", "C"] : [game?.teamX ?? "A", game?.teamY ?? "B"];
      const multi = ctx.room.teamCount >= 3 && !game
        ? multiSideStats(teamTouches, teamDribbleRows, goals, teamShots, play.kits, kits, sideNames)
        : null;
      const metricSides = multi ? sideNames : [game?.teamX ?? "A", game?.teamY ?? "B"];
      const metricColours = metricSides.map((side) => kits[side]?.lab ?? hexToLab(roomColour(ctx.room, side)) ?? pick.a);
      const metricMeasured = metricSides.map((side) => kits[side]?.measured ?? false);
      const s: any = multi ?? teamStats(teamTouches, teamEvents, pick);
      const dr: any = multi ?? teamDribbles(teamDribbleRows, play.kits, pick);
      const sh = multi?.shots ?? perSide(teamShots, pick);
      const gl = multi?.goals ?? perSide(goals, pick);
      const prev = team as MatchTeamStats | null;
      team = prev
        ? {
          ...prev,
          touches: sum(prev.touches, s.touches),
          passesTried: sum(prev.passesTried, s.passesTried),
          passesCompleted: sum(prev.passesCompleted, s.passesCompleted),
          possessionSeconds: sum(prev.possessionSeconds, s.possessionSeconds),
          contested: prev.contested + s.contested,
          ambiguous: prev.ambiguous + s.ambiguous,
           dribbles: sum(prev.dribbles, multi ? multi.dribbles : dr.total),
           dribblesWon: sum(prev.dribblesWon, multi ? multi.dribblesWon : dr.won),
           dribblesLost: sum(prev.dribblesLost, multi ? multi.dribblesLost : dr.lost),
          shots: sum(prev.shots, sh),
          goals: sum(prev.goals, gl),
        }
        : {
          sides: metricSides,
          colours: metricColours,
          measured: metricMeasured,
          touches: s.touches,
          passesTried: s.passesTried,
          passesCompleted: s.passesCompleted,
          possessionSeconds: s.possessionSeconds,
          possessionPercent: s.possessionPercent,
          completionPercent: s.completionPercent,
          contested: s.contested,
          ambiguous: s.ambiguous,
           dribbles: multi ? multi.dribbles : dr.total,
           dribblesWon: multi ? multi.dribblesWon : dr.won,
           dribblesLost: multi ? multi.dribblesLost : dr.lost,
          shots: sh,
          goals: gl,
        };
    }

    if (!includePlayers) continue;
    for (const p of roster) {
      if (!p.userId) continue;
      const parts = clipParts(partsOf(play.manifest, p.userId, link.recordingId), link.fromSeconds, link.toSeconds, play.manifest);
      const eligibleParts = game
        ? parts.filter((part) => {
          const at = claimedPartTime(part, play.manifest, (part.fromFrame + part.toFrame) / 2);
          const matchOffset = at + link.recordingOffsetSec;
          const playerSpans = spans.get(p.id) ?? [];
          const side = playerSpans.length ? teamFor(p.team, playerSpans, matchOffset) : p.team;
          const hasOverride = playerSpans.some((span) =>
            span.fromOffsetSec <= matchOffset
            && (span.toOffsetSec == null || span.toOffsetSec > matchOffset));
          if (hasOverride && side === null) return false;
          return side === null || side === game.teamX || side === game.teamY;
        })
        : parts.filter((part) => {
          const at = claimedPartTime(part, play.manifest, (part.fromFrame + part.toFrame) / 2);
          const matchOffset = at + link.recordingOffsetSec;
          const playerSpans = spans.get(p.id) ?? [];
          if (!playerSpans.length) return true;
          const side = teamFor(p.team, playerSpans, matchOffset);
          const hasOverride = playerSpans.some((span) =>
            span.fromOffsetSec <= matchOffset
            && (span.toOffsetSec == null || span.toOffsetSec > matchOffset));
          return !(hasOverride && side === null);
        });
      if (!eligibleParts.length) continue;
      const row = perPlayer.get(p.id)!;
      row.claimed = true;
      // Time on camera, not the sum of the parts: one person split into two tracks that
      // alternate (recording 392: 135.8 "minutes" in a 120-minute recording) was counted twice.
      const report = game ? null : reportFor(p.id);
      const segmentMetadata = new Map((play.manifest.segments ?? []).map((segment) => [segment.index, segment]));
      const recordingSeconds = (frame: number, segmentIndex?: number) => {
        const segment = segmentIndex === undefined ? undefined : segmentMetadata.get(segmentIndex);
        const declaredRate = segment?.frameRate ?? play.manifest.frameRate;
        const frameRate = declaredRate > 0 ? declaredRate : 20;
        return segment
          ? segment.startSeconds + (frame - segment.startFrame) / frameRate
          : frame / frameRate;
      };
      const bookingSeconds = (frame: number, segmentIndex?: number) =>
        recordingSeconds(frame, segmentIndex) + link.recordingOffsetSec;
      const seconds = mergeSpans(eligibleParts.map((part) => [
        recordingSeconds(part.fromFrame, part.segmentIndex),
        recordingSeconds(part.toFrame, part.segmentIndex),
      ] as [number, number]))
        .reduce((sum, [start, end]) => sum + (end - start), 0);
      row.minutes = Math.round(((row.minutes ?? 0) + seconds / 60) * 10) / 10;
      if (report) {
        report.beginRecording();
        for (const part of eligibleParts) {
          report.addSpan(bookingSeconds(part.fromFrame, part.segmentIndex), bookingSeconds(part.toFrame, part.segmentIndex));
        }
      }
      if (play.segments) {
        const m = buildPlayerMetrics(
          play.manifest, play.segments, eligibleParts, seconds, 0, 0, 0, 0, 0, 0, [],
          report ? {
            bucketOfFrame: (frame, segmentIndex) =>
              Math.floor(Math.max(0, bookingSeconds(frame, segmentIndex)) / REPORT_BLOCK_SECONDS),
          } : undefined,
        );
        if (m.distanceMetres !== null) row.distanceKm = Math.round(((row.distanceKm ?? 0) + m.distanceMetres / 1000) * 100) / 100;
        const top = m.adminPlayerStats.topSpeedMetresPerSecond;
        if (typeof top === "number") row.topSpeedKmh = Math.max(row.topSpeedKmh ?? 0, Math.round(top * 36) / 10);
        if (report) {
          if (m.distanceMetres !== null) {
            report.markDistanceMeasured();
            report.addDistance(m.timing?.distanceByBucket ?? {});
          }
          const topFrame = m.timing?.topSpeedFrame ?? null;
          report.addTopSpeed(
            typeof top === "number" ? top * 3.6 : null,
            topFrame === null ? null : bookingSeconds(topFrame, m.timing?.topSpeedSegmentIndex ?? undefined),
          );
          report.addHeatmap(m.heatmap.coordinateSpace, m.heatmap.cells, seconds);
        }
      }
      if (play.hasBall) {
         const mine = playerPlay(touches, events, eligibleParts, Boolean(pick));
        row.touches = add(row.touches, mine.touches.length);
        row.passesTried = add(row.passesTried, mine.passesTried);
        row.passesCompleted = pick ? add(row.passesCompleted, mine.passesCompleted) : null;
        row.passesReceived = pick ? add(row.passesReceived, mine.passesReceived) : null;
         const own = playerMoments(eligibleParts, dribbles, goals, shots);
        row.dribbles = add(row.dribbles, own.dribbles.length);
        row.dribblesWon = add(row.dribblesWon, own.dribblesWon);
        row.dribblesLost = add(row.dribblesLost, own.dribblesLost);
        row.shots = add(row.shots, own.shots.length);
        row.goals = add(row.goals, own.goals.length);
        if (report) {
          report.addTouches(mine.touches.map((touch) => touch.t + link.recordingOffsetSec));
          report.addGoals(own.goals.map((goal) => goal.t + link.recordingOffsetSec));
          report.addDribblesWon(own.dribbles.filter((d) => d.outcome === "won").map((d) => d.t0 + link.recordingOffsetSec));
          report.addShots(own.shots.map((shot) => shot.t + link.recordingOffsetSec));
          report.addPasses(mine.passes.filter((pass) => pass.give).map((pass) => ({ t: pass.t0 + link.recordingOffsetSec, completed: pick ? pass.completed : null })));
          report.addDribbles(own.dribbles.map((d) => ({ t: d.t0 + link.recordingOffsetSec, outcome: d.outcome })));
        }
      }
    }
  }
  if (team) {
    // Re-derived from the sums rather than averaged across recordings.
    const t = team as MatchTeamStats;
    const totalPossession = t.possessionSeconds.reduce((a, b) => a + b, 0) || 1;
    t.possessionPercent = t.possessionSeconds.map((value) => Math.round((1000 * value) / totalPossession) / 10);
    const attempts = t.passesTried.reduce((a, b) => a + b, 0);
    const completions = t.passesCompleted.reduce((a, b) => a + b, 0);
    t.completionPercent = attempts ? Math.round((1000 * completions) / attempts) / 10 : 0;
    // Two real teams never split a match 99 to 1. When one side has almost none
    // of the touches the shirts were not told apart, and a split like that is
    // worse than none: the section is left out instead of showing it.
    const touchTotal = t.touches.reduce((a, b) => a + b, 0);
    if (t.sides.length === 2 && touchTotal >= TEAM_SPLIT.minTouches
      && Math.min(...t.touches) < TEAM_SPLIT.minShare * touchTotal) {
      logger.warn({ matchId: ctx.room.id, touches: t.touches, colours: t.colours }, "Team split left out: one side has almost no touches");
      team = null;
    }
  }
  for (const [playerId, builder] of reports) {
    const row = perPlayer.get(playerId);
    if (row?.claimed) row.report = builder.build();
  }
  if (cacheExtra) {
    try {
      const byPlayerId = new Map([...perPlayer.values()].map((player) => [player.playerId, player]));
      const cacheRows: MatchStatsCacheInput[] = cacheFingerprints(ctx.room.id, roster, plays.map((item) => item.link), cacheExtra)
        .flatMap((fingerprint) => {
          const player = byPlayerId.get(fingerprint.matchPlayerId);
          return player?.claimed ? [{ ...fingerprint, stats: cacheStatsValues(player, team) }] : [];
        });
      await persistMatchStatsCache(ctx.room.id, cacheRows);
    } catch (error) {
      logger.error({ matchId: ctx.room.id, err: error }, "Could not persist match player stats cache");
    }
  }
  return {
    available: true,
    recordings: [...new Set(plays.map((l) => l.link.recordingId))],
    hasBall,
    hasPitch,
    players: includePlayers ? [...perPlayer.values()] : null,
    team,
  };
}

export type ReplayGoal = {
  /** seconds from the booked kick-off */
  atSeconds: number;
  side: "A" | "B" | "C" | null;
  /**
   * A claimed player on the roster whose touch it was. When two players
   * claimed the same person (both are counted), the viewer if they are one of
   * them, else the first; `scorers` lists them all.
   */
  scorer: { playerId: number; name: string } | null;
  /** every claimed player whose claim covers the scoring touch */
  scorers: Array<{ playerId: number; name: string }>;
  recordingId: number;
  /** configured game index when this goal falls inside a configured game */
  gameIndex: number | null;
  /** tracking seconds on that recording (for the footage player) */
  t: number;
  /**
   * Goal review (2026-10-25): every chance Replay found, and what the players
   * said. Only "confirmed" goals count anywhere; "open" ones wait for anyone
   * in the match to say goal or not.
   */
  status: "confirmed" | "rejected" | "open";
  /** what found it: the goal detector, a shot on target, a goals.py goal event */
  source: "goal" | "shot" | "event";
  /** the key a vote on it is cast with: tracking seconds x 10 */
  key: number;
  /** the touch before it was the defending side's: the attacking side's goal, nobody's */
  ownGoal: boolean;
  /** roster names of the players who said goal / not a goal */
  confirmedBy: string[];
  rejectedBy: string[];
  /** the viewer's own verdict, if any */
  myVote: "goal" | "not_goal" | null;
};

export function replaySideForGoal(
  teamCount: number,
  game: Pick<MatchGame, "teamX" | "teamY"> | undefined,
  kits: ReturnType<typeof sideKits> | null,
  pick: TeamPick | null,
  kit: Lab | null,
): ReplayGoal["side"] {
  if (teamCount < 3) {
    const side = sideOfKit(kit, pick);
    return side === null ? null : side === 0 ? "A" : "B";
  }
  if (!game) return null;
  const x = kits?.[game.teamX]?.lab;
  const y = kits?.[game.teamY]?.lab;
  if (!x || !y) return null;
  const side = sideOfKit(kit, { a: x, b: y });
  return side === null ? null : side === 0 ? game.teamX as "A" | "B" | "C" : game.teamY as "A" | "B" | "C";
}

/**
 * What Replay saw of a booked match, for the scoreboard: the recordings that
 * have tracking (and so can be claimed at /find), and the goals the detector
 * found, each put on a side by the shirt of whoever touched the ball last.
 * The goal count is a suggestion for the captain, never the score itself --
 * goals.py has one externally verified goal behind it (2026-08-28), and on the
 * 19 Sep game its inferred goals had to be merged to stop one kick-off
 * counting two or three times.
 */
/**
 * Two recordings of the same stretch (the same footage analysed twice, e.g.
 * S9L9ZF's 401 and 402) find the same chances. Show each once: the copy
 * players have answered on, else the first recording's.
 */
export function oneChanceEach(goals: ReplayGoal[]): ReplayGoal[] {
  const STATUS_RANK = { confirmed: 3, rejected: 2, open: 1 } as const;
  const better = (a: ReplayGoal, b: ReplayGoal) =>
    STATUS_RANK[a.status] !== STATUS_RANK[b.status] ? STATUS_RANK[a.status] > STATUS_RANK[b.status]
      : a.confirmedBy.length + a.rejectedBy.length !== b.confirmedBy.length + b.rejectedBy.length
        ? a.confirmedBy.length + a.rejectedBy.length > b.confirmedBy.length + b.rejectedBy.length
        : a.recordingId < b.recordingId;
  const kept: ReplayGoal[] = [];
  for (const g of [...goals].sort((a, b) => a.atSeconds - b.atSeconds)) {
    const twin = kept.findIndex((k) => k.recordingId !== g.recordingId && Math.abs(k.atSeconds - g.atSeconds) <= 2);
    if (twin < 0) kept.push(g);
    else if (better(g, kept[twin])) kept[twin] = g;
  }
  return kept.sort((a, b) => a.atSeconds - b.atSeconds);
}

export async function matchReplay(ctx: RoomContext, viewerUserId: number | null = null): Promise<{
  recordings: number[];
  /** The first recording this viewer still needs to find themselves in. */
  findRecordingId: number | null;
  /**
   * The goals: confirmed ones only. Every screen that lists or counts goals
   * reads this, so an unconfirmed chance must never be in it (2026-10-25: with
   * every open shot in it the match report listed ~100 "goals").
   */
  goals: ReplayGoal[];
  /** every chance with its review status, for the scoreboard's "Was it a goal?" */
  review: ReplayGoal[];
  shots: [number, number] | null;
  suggested: { a: number; b: number } | null;
  /** where the game was on, and where the ball was in play, booking seconds */
  flow: MatchFlow;
}> {
  const roster = await rosterFor(ctx.room.id);
  const games = await db.select().from(matchGamesTable).where(eq(matchGamesTable.matchId, ctx.room.id));
  const plays = await linkPlays(ctx, roster, false);
  const goals: ReplayGoal[] = [];
  let shots: [number, number] | null = null;
  const nameOf = (userId: number) => roster.find((p) => p.userId === userId)?.displayName ?? null;
  for (const { link, play, pick, kits, review: found, shots: sh } of plays) {
    const claimed = roster
      .filter((p) => p.userId)
      .map((p) => ({ p, test: mineTest(clipParts(partsOf(play.manifest, p.userId!, link.recordingId), link.fromSeconds, link.toSeconds, play.manifest)) }));
    for (const g of found) {
      const atSeconds = Math.max(0, g.t + link.recordingOffsetSec);
      const game = games.find((candidate) =>
        atSeconds >= candidate.startOffsetSec && atSeconds < candidate.endOffsetSec);
      const side = replaySideForGoal(ctx.room.teamCount, game, kits, pick, g.kit);
      // Two players may have claimed the same person; the goal is in both
      // their stats, so it is not "first claimant wins" here either.
      const owners = g.trackId && g.touchF !== null
        ? claimed.filter((c) => c.test({ trackId: g.trackId!, f: g.touchF! } as Touch)).map((c) => c.p)
        : [];
      const who = owners.find((p) => viewerUserId !== null && p.userId === viewerUserId) ?? owners[0] ?? null;
      goals.push({
        atSeconds,
        side,
        scorer: who ? { playerId: who.id, name: who.displayName } : null,
        scorers: owners.map((p) => ({ playerId: p.id, name: p.displayName })),
        recordingId: link.recordingId,
        gameIndex: game?.idx ?? null,
        t: g.t,
        status: g.status,
        source: g.source,
        key: g.key,
        ownGoal: g.ownGoal === true,
        confirmedBy: g.confirmedBy.map(nameOf).filter((n): n is string => Boolean(n)),
        rejectedBy: g.rejectedBy.map(nameOf).filter((n): n is string => Boolean(n)),
        myVote: viewerUserId === null ? null
          : g.confirmedBy.includes(viewerUserId) ? "goal"
          : g.rejectedBy.includes(viewerUserId) ? "not_goal" : null,
      });
    }
    if (ctx.room.teamCount < 3 && pick) {
      const n: [number, number] = [0, 0];
      for (const x of sh) { const side = sideOfKit(x.kit, pick); if (side !== null) n[side]++; }
      shots = shots ? [shots[0] + n[0], shots[1] + n[1]] : n;
    }
  }
  const review = oneChanceEach(goals);
  // linkPlays splits each recording into windows; the flow wants its whole share.
  const shares = new Map<number, RecordingFlowInput>();
  for (const { link, play } of plays) {
    const share = shares.get(link.recordingId);
    if (share) {
      share.fromSeconds = Math.min(share.fromSeconds, link.fromSeconds);
      share.toSeconds = Math.max(share.toSeconds, link.toSeconds);
    } else {
      shares.set(link.recordingId, {
        fromSeconds: link.fromSeconds,
        toSeconds: link.toSeconds,
        offsetSec: link.recordingOffsetSec,
        phases: play.phases,
        inPlay: play.inPlay,
      });
    }
  }
  // only goals a player confirmed are offered as the score
  const counted = review.filter((g) => g.status === "confirmed");
  const sided = counted.filter((g) => g.side);
  const suggested = ctx.room.teamCount < 3 && counted.length && sided.length === counted.length
    ? { a: sided.filter((g) => g.side === "A").length, b: sided.filter((g) => g.side === "B").length }
    : null;
  const recordings = [...new Set(plays.map((p) => p.link.recordingId))];
  const completedFinds = viewerUserId !== null && recordings.length
    ? await db.select({ recordingId: claimMatchProgressTable.recordingId })
      .from(claimMatchProgressTable)
      .where(and(
        eq(claimMatchProgressTable.userId, viewerUserId),
        eq(claimMatchProgressTable.completed, true),
        inArray(claimMatchProgressTable.recordingId, recordings),
      ))
    : [];
  const completedRecordingIds = new Set(completedFinds.map(({ recordingId }) => recordingId));
  return {
    recordings,
    findRecordingId: recordings.find((recordingId) => !completedRecordingIds.has(recordingId)) ?? null,
    goals: counted,
    review,
    shots: ctx.room.teamCount < 3 ? shots : null,
    suggested,
    flow: matchFlow([...shares.values()]),
  };
}
