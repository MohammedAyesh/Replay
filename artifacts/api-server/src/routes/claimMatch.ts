import { Router, type IRouter, type Request, type Response } from "express";
import { followCrop, type FollowPoint } from "../lib/personalMoments";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import multer from "multer";
import { unzipSync, strFromU8 } from "fflate";
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync as nodeGunzipSync } from "node:zlib";
import { z } from "zod";
import {
  GetClaimMatchResponse,
  GetClaimMatchParams,
  GetClaimMatchRosterParams,
  GetClaimMatchRosterResponse,
  GetClaimMatchSegmentParams,
  GetClaimMatchSegmentResponse,
  ListClaimMatchClipsResponse,
  ReplaceTrackingBundleBody,
  UpdateTrackingBundleBody,
  UpdateTrackingBundleResponse,
  GetAdminRecordingPlayerMetricsResponse,
} from "@workspace/api-zod";
import {
  camerasTable,
  db,
  usersTable,
  recordingsTable,
  fieldsTable,
  recordingTrackingBundlesTable,
  recordingTrackingSegmentsTable,
  claimMatchProgressTable,
  claimMatchIdentityBindingsTable,
  claimMatchOffPitchSpansTable,
  clipDownloadsTable,
  userClipsTable,
  type TrackingManifest,
  type TrackingPitchModel,
  type TrackingSegmentPayload,
  type TrackingBundleSummary,
  type ClaimEarnedClip,
  type ClaimIdentityBindingRow,
  type ClaimIdentityBindingState,
  type ClaimIdentityResolutionMethod,
  type TrackingIdentity,
  type TrackingIdentityDecision,
} from "@workspace/db";
import { getLocalAccountUserId, getLocalUserId, unauthenticatedResponse } from "../lib/clerkUserBridge";
import { manifestWithPitchModel } from "../lib/cameraPitchModel";
import { chainPlayerMetrics, deriveChainClaimState } from "../lib/claimChainState";
import { asRecord, firstNumber, firstString, type UnknownRecord } from "../lib/jsonCoerce";
import {
  hasUsablePitchModel,
  interpolatePitchPosition,
  manifestForClient,
  parsePitchModel,
  pitchModelFramingError,
  pitchModelSummary,
  validatePitchModelForManifest,
} from "../lib/pitchModel";
import {
  buildPlayerMetrics,
  unavailablePlayerMetric,
  type ClaimedRange,
  type UnavailablePlayerMetric,
} from "../lib/playerMetrics";
import { getBunnyProxiedPlaybackUrl } from "../lib/bunny";
import { logger } from "../lib/logger";
import { extractBunnyVideoId } from "../lib/publicFootage";
import { storagePlaybackMasterPlaylistUrl } from "../lib/uhdPlayback";
import { invalidateMatchStatsCacheForRecording } from "../lib/matchStatsCache";
import { queueMatchStatsCacheForRecording } from "../lib/matchStatsCacheJobs";
import {
  fitMatchWindow,
  framesTouchMatchWindow,
  parseStoredMatchWindow,
  readMatchWindow,
  type StoredMatchWindow,
} from "../lib/matchWindow";
import { detectMatchWindow } from "../lib/matchWindowDetector";
import { parseBallSidecar, type BallSidecar } from "../lib/matchPlay";
import { playCache } from "../lib/matchPlayLoad";
import { parsePeopleSidecar, type PeopleSidecar } from "../lib/peopleSidecar";
import {
  parseMatchRoster,
  summarizeMatchRoster,
  type MatchRoster,
  voteMatchRosterShirtNumber,
} from "../lib/matchRoster";
import { parseJerseySidecar, type JerseySidecar } from "../lib/jerseySidecar";
import { ensureClaimMomentUserClip, isSoftDeletedClip, parseRecordingDuration, queueUserClipExport } from "./userClips";
import {
  deleteClaimSegment,
  readClaimSegment,
  readCompressedClaimSegment,
  writeClaimSegment,
} from "../lib/claimMatchStorage";
import { isRecordingVisible } from "../lib/recordingVisibility";
import { kitRoleForRecording } from "../lib/cameraKits";
import {
  normaliseOffPitchSpans,
  subtractSpans,
  totalSeconds,
  type OffPitchSpan,
} from "./claimOffPitch";

const router: IRouter = Router();

/** Deterministic JSON: keys sorted at every level, so two equal structures
 * hash equal regardless of the order jsonb or a client returned them in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * A digest of the identity map as it stands.
 *
 * The tracking fingerprint deliberately hashes geometry only, so it cannot
 * tell a board that identities changed underneath it -- and identities change
 * every time a player taps themselves on the claim page. The board echoes
 * this on save and a mismatch is refused. It is the guard that does not
 * depend on the bindings write having succeeded.
 */
export function identitiesFingerprint(identities: TrackingIdentity[] | undefined): string {
  return createHash("sha256").update(canonicalJson(identities ?? [])).digest("hex").slice(0, 32);
}

/** identity board result: pieces of tracks that are one person */
const IdentityMapBody = z.object({
  bundleFingerprint: z.string().min(1),
  /** What the board loaded. Optional only for clients that predate it. */
  identitiesFingerprint: z.string().min(1).optional(),
  confirmInvalidations: z.boolean().optional(),
  identities: z.array(z.object({
    id: z.string().min(1),
    name: z.string().nullish(),
    parts: z.array(z.object({
      trackId: z.string().min(1),
      fromFrame: z.number().int().min(0),
      toFrame: z.number().int().min(0),
      // Zod strips what it does not name. Both of these are written by the
      // claim chain and were being silently deleted by every board save --
      // which quietly reverted `dropLastDecision` to dropping one part, and
      // `scanFloor` to scanning from the start of the chain, which is the
      // original "it stops the second after I pick myself" bug coming back.
      tapFrame: z.number().int().min(0).optional(),
      reviewedThrough: z.number().int().min(0).optional(),
    })).min(1),
    reviewedThroughFrame: z.number().int().min(0).optional(),
  })),
  identityDecisions: z.array(z.object({
    trackId: z.string().min(1),
    fromFrame: z.number().int().min(0),
    toFrame: z.number().int().min(0),
    action: z.enum(["parked", "deleted"]),
  })).optional(),
});
const bundleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 75 * 1024 * 1024 },
});
const bundleUploadSingle: import("express").RequestHandler = (req, res, next) => {
  bundleUpload.single("bundle")(req, res, (error) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "The ZIP file exceeds the 75 MB upload limit" });
      return;
    }
    next(error);
  });
};

const MAX_BUNDLE_BYTES = 75 * 1024 * 1024;
const MAX_BUNDLE_UNCOMPRESSED_BYTES = 300 * 1024 * 1024;
const MAX_BUNDLE_ENTRY_BYTES = 40 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_SPRITE_BYTES = 40 * 1024 * 1024;
const MAX_BUNDLE_ENTRIES = 512;
const MAX_BUNDLE_SEGMENTS = 256;
const MAX_TRACKING_DURATION_SECONDS = 3 * 60 * 60;
const MAX_TRACKING_FRAMES = 10_000_000;
const MAX_TRACKS_PER_SEGMENT = 10_000;
const MAX_BOXES_PER_SEGMENT = 2_000_000;
const MAX_CROSSINGS_PER_SEGMENT = 250_000;
const MAX_EVENTS_PER_SEGMENT = 250_000;
const PITCH_ASPECT_RATIO_TOLERANCE = 0.01;

function parseId(value: string | string[]): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = Number.parseInt(raw, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function requireAccountUser(req: Parameters<typeof getLocalAccountUserId>[0]): Promise<number | null> {
  const userId = await getLocalAccountUserId(req);
  if (!userId) return null;
  const [user] = await db
    .select({ id: usersTable.id, isGuest: usersTable.isGuest })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  return user && !user.isGuest ? user.id : null;
}

async function requireAdmin(req: Parameters<typeof getLocalUserId>[0]): Promise<number | null> {
  const userId = await getLocalUserId(req);
  if (!userId) return null;
  const [user] = await db
    .select({ id: usersTable.id, isAdmin: usersTable.isAdmin })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  return user?.isAdmin ? user.id : null;
}


/**
 * Carry the pipeline's own provenance through from an uploaded bundle.
 *
 * relink2.py writes the whole chain into manifest.provenance as one line --
 * detector, conf, tile settings, `linker=relink2.py`, its gates, and the source
 * json -- and the identity board has a display for it. Both bundle parsers
 * built the stored manifest from a fixed key allowlist that provenance was not
 * on, so the relinker wrote it, the board rendered its "no provenance (original
 * linker)" fallback, and there was no way to tell which linker produced any
 * recording. Which is the one thing you need when you are comparing linkers.
 *
 * Sanitised rather than spread. This is attacker-controllable JSON going into a
 * jsonb column that the whole claim path reads, so it is flattened to scalars
 * and bounded on every axis. The server's own keys are NOT taken from here:
 * bundleFingerprint and identityMapBundleFingerprint are written downstream and
 * would let an upload claim its identity map matches a bundle it does not.
 */
const PROVENANCE_MAX_KEYS = 24;
const PROVENANCE_MAX_VALUE_CHARS = 2000;
const SERVER_OWNED_PROVENANCE = new Set(["bundleFingerprint", "identityMapBundleFingerprint"]);

export function sanitizeUploadedProvenance(value: unknown): Record<string, unknown> | undefined {
  // Two shapes are accepted because the pipeline's is not pinned down here:
  // the 08-30 notes describe provenance as "the whole chain in one line", which
  // reads as either a bare string or an object whose values are those lines,
  // and the identity board reads `.linker` off an object. The writer lives on
  // the GPU workstation. Rather than guess, both are carried -- a bare string
  // lands under `chain` and is still readable and still searchable.
  if (typeof value === "string") {
    const chain = value.slice(0, PROVENANCE_MAX_VALUE_CHARS).trim();
    return chain ? { chain } : undefined;
  }
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (Object.keys(out).length >= PROVENANCE_MAX_KEYS) break;
    if (SERVER_OWNED_PROVENANCE.has(key)) continue;
    if (key === "matchWindow") {
      // The one structured value an upload may carry: the pipeline's detected
      // match window (lib/matchWindow.ts). Parsed to its fixed shape, and
      // always recorded as the detector's -- an upload is not an admin's
      // decision, and setBy/setAt belong to the admin endpoint. Checked
      // against the bundle's duration in storeUploadBundle.
      const window = parseStoredMatchWindow(entry, "detector");
      if (window) {
        out.matchWindow = {
          startSeconds: window.startSeconds,
          endSeconds: window.endSeconds ?? null,
          source: "detector",
          ...(window.why ? { why: window.why } : {}),
        } satisfies StoredMatchWindow;
      }
      continue;
    }
    if (key === "phases") {
      // The other structured value: phases.py's game / break phases and the
      // games sessions.py found (make_appbundle.py). Read off it by
      // matchFlow.phasesFromProvenance and the attacking direction's
      // stretches; until 2026-11-06 it was dropped here as a nested object, so
      // no bundle had phases on the server. Parsed to a fixed, bounded shape.
      const phases = sanitizeUploadedPhases(entry);
      if (phases) out.phases = phases;
      continue;
    }
    if (typeof entry === "string") {
      out[key] = entry.slice(0, PROVENANCE_MAX_VALUE_CHARS);
    } else if (typeof entry === "number" && Number.isFinite(entry)) {
      out[key] = entry;
    } else if (typeof entry === "boolean") {
      out[key] = entry;
    }
    // Anything else -- nested objects, arrays, null -- is dropped. Provenance
    // is a record of how the bundle was made, not a place to park structures.
  }
  return Object.keys(out).length ? out : undefined;
}

const PHASES_MAX = 60;
const SESSIONS_MAX = 12;

/** phases.py's block, kept to {version, phases, gameSpans, sessions} with finite numbers and bounded lengths. */
export function sanitizeUploadedPhases(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e7 ? v : null);
  const span = (v: unknown): [number, number] | null => {
    if (!Array.isArray(v) || v.length < 2) return null;
    const a = num(v[0]), b = num(v[1]);
    return a !== null && b !== null && b > a ? [a, b] : null;
  };
  const phases: Array<{ kind: string; start: number; end: number }> = [];
  for (const p of Array.isArray(raw.phases) ? raw.phases.slice(0, PHASES_MAX) : []) {
    if (!p || typeof p !== "object") continue;
    const { kind, start, end } = p as Record<string, unknown>;
    const a = num(start), b = num(end);
    if (typeof kind !== "string" || a === null || b === null || b <= a) continue;
    phases.push({ kind: kind.slice(0, 12), start: a, end: b });
  }
  if (!phases.length) return undefined;
  const gameSpans = (Array.isArray(raw.gameSpans) ? raw.gameSpans.slice(0, PHASES_MAX) : [])
    .map(span).filter((x): x is [number, number] => x !== null);
  const sessions: Array<{ start: number; end: number; spans: Array<[number, number]>; players?: number }> = [];
  for (const g of Array.isArray(raw.sessions) ? raw.sessions.slice(0, SESSIONS_MAX) : []) {
    if (!g || typeof g !== "object") continue;
    const r = g as Record<string, unknown>;
    const a = num(r.start), b = num(r.end);
    if (a === null || b === null || b <= a) continue;
    const spans = (Array.isArray(r.spans) ? r.spans.slice(0, 20) : []).map(span).filter((x): x is [number, number] => x !== null);
    const players = num(r.players);
    sessions.push({ start: a, end: b, spans, ...(players !== null ? { players: Math.round(players) } : {}) });
  }
  const version = num(raw.version);
  return { ...(version !== null ? { version } : {}), phases, gameSpans, ...(sessions.length ? { sessions } : {}) };
}

/**
 * The canonical bundle is intentionally small and regular, while this
 * normalizer accepts the common names emitted by tracking pipelines
 * (fps/video_fps, bbox/boundingBox, track_id, and so on). This means an
 * operator can upload Mohammed's JSON directly without hand-editing it.
 */
function normalizeBundle(
  input: unknown,
  segmentIndex = 0,
  segmentName = "segment-01",
  segmentStartFrame = 0,
  segmentEndFrame?: number,
  segmentStartSeconds = 0,
  segmentEndSeconds?: number,
): unknown {
  const source = asRecord(input);
  const metadata = asRecord(source.metadata ?? source.video);
  const dimensions = asRecord(source.dimensions ?? metadata.dimensions);
  const declaredFrameRate = firstNumber(source.frameRate, source.fps, source.videoFps, metadata.frameRate, metadata.fps);
  const frameRate = declaredFrameRate !== undefined && declaredFrameRate > 0 ? declaredFrameRate : 20;
  const frameCount = firstNumber(source.frameCount, source.frames, metadata.frameCount, metadata.frames);
  const duration = firstNumber(source.duration, source.videoDuration, metadata.duration, metadata.videoDuration);
  const width = firstNumber(source.width, source.videoWidth, dimensions.width, metadata.width);
  const height = firstNumber(source.height, source.videoHeight, dimensions.height, metadata.height);
  const matchOffset = firstNumber(
    source.matchOffset,
    source.match_offset,
    source.offset,
    metadata.matchOffset,
    metadata.offset,
  ) ?? 0;

  const rawTracks = Array.isArray(source.tracks)
    ? source.tracks
    : Array.isArray(source.players)
      ? source.players
      : [];
  const tracks = rawTracks.map((rawTrack, index) => {
    const track = asRecord(rawTrack);
    const id = firstString(track.id, track.trackId, track.track_id, track.playerId) ?? `track-${index + 1}`;
    const rawBoxes = Array.isArray(track.boxes)
      ? track.boxes
      : Array.isArray(track.bboxes)
        ? track.bboxes
        : Array.isArray(track.boundingBoxes)
          ? track.boundingBoxes
          : Array.isArray(track.detections)
            ? track.detections
            : [];
    const boxes = rawBoxes.map((rawBox, boxIndex) => {
      const box = asRecord(rawBox);
      const xywh = Array.isArray(box.bbox) ? box.bbox : Array.isArray(box.xywh) ? box.xywh : null;
      return {
        frame: Math.max(0, Math.round(firstNumber(box.frame, box.frameIndex, box.index, boxIndex) ?? boxIndex)),
        x: firstNumber(box.x, box.left, xywh?.[0]) ?? 0,
        y: firstNumber(box.y, box.top, xywh?.[1]) ?? 0,
        w: Math.max(0, firstNumber(box.w, box.width, xywh?.[2]) ?? 0),
        h: Math.max(0, firstNumber(box.h, box.height, xywh?.[3]) ?? 0),
      };
    });
    return {
      id,
      label: firstString(track.label, track.name, track.playerName) ?? null,
      startFrame: Math.max(0, Math.round(firstNumber(track.startFrame, track.start, boxes[0]?.frame) ?? 0)),
      endFrame: Math.max(
        0,
        Math.round(firstNumber(track.endFrame, track.end, boxes[boxes.length - 1]?.frame, frameCount) ?? 0),
      ),
      boxes,
    };
  });

  const rawCrossings = Array.isArray(source.crossings)
    ? source.crossings
    : Array.isArray(source.trackCrossings)
      ? source.trackCrossings
      : Array.isArray(source.identityCrossings)
        ? source.identityCrossings
        : [];
  const crossings = rawCrossings.map((rawCrossing) => {
    const crossing = asRecord(rawCrossing);
    return {
      frame: Math.max(0, Math.round(firstNumber(crossing.frame, crossing.frameIndex, crossing.atFrame) ?? 0)),
      trackId: firstString(crossing.trackId, crossing.track_id, crossing.fromTrackId, crossing.from) ?? "",
      otherTrackId: firstString(
        crossing.otherTrackId,
        crossing.other_track_id,
        crossing.toTrackId,
        crossing.to,
      ) ?? "",
      ...(firstNumber(crossing.confidence) !== undefined
        ? { confidence: firstNumber(crossing.confidence) }
        : {}),
    };
  });

  const rawSpans = Array.isArray(source.inPlaySpans)
    ? source.inPlaySpans
    : Array.isArray(source.in_play_spans)
      ? source.in_play_spans
      : Array.isArray(source.playSpans)
        ? source.playSpans
        : [];
  const inPlaySpans = rawSpans.map((rawSpan) => {
    const span = asRecord(rawSpan);
    return {
      start: Math.max(0, firstNumber(span.start, span.startSeconds, span.from) ?? 0),
      end: Math.max(0, firstNumber(span.end, span.endSeconds, span.to) ?? 0),
    };
  });

  const rawEvents = Array.isArray(source.events)
    ? source.events
    : [
        ...(Array.isArray(source.goals) ? source.goals : []),
        ...(Array.isArray(source.shots) ? source.shots : []),
        ...(Array.isArray(source.kickoffs) ? source.kickoffs : []),
      ];
  const events = rawEvents.map((rawEvent) => {
    const event = asRecord(rawEvent);
    return {
      type: firstString(event.type, event.eventType, event.kind) ?? "moment",
      time: Math.max(0, firstNumber(event.time, event.timeSeconds, event.timestamp, event.at) ?? 0),
      label: firstString(event.label, event.title, event.name) ?? null,
      clipId: firstString(event.clipId, event.clip_id) ?? null,
    };
  });

  return {
    version: Math.max(1, Math.round(firstNumber(source.version) ?? 1)),
    segmentIndex,
    name: segmentName,
    startFrame: Math.max(0, Math.round(firstNumber(source.startFrame, source.start_frame) ?? segmentStartFrame)),
    endFrame: Math.max(
      0,
      Math.round(firstNumber(source.endFrame, source.end_frame) ?? segmentEndFrame ?? frameCount ?? 1),
    ),
    startSeconds: Math.max(0, firstNumber(source.startSeconds, source.start_seconds) ?? segmentStartSeconds),
    endSeconds: Math.max(0, firstNumber(source.endSeconds, source.end_seconds) ?? segmentEndSeconds ?? duration ?? 1),
    tracks,
    crossings,
    inPlaySpans,
    events,
    // Kept on the normalized intermediate value for manifest construction.
    _metadata: {
      label: firstString(source.label, source.name, metadata.label) ?? "Match tracking",
      width: Math.max(1, Math.round(width ?? 1920)),
      height: Math.max(1, Math.round(height ?? 1080)),
      frameRate,
      frameCount: Math.max(1, Math.round(frameCount ?? Math.max(1, (duration ?? 1) * frameRate))),
      duration: duration ?? 1,
      matchOffset,
    },
  };
}

function parseSegment(
  input: unknown,
  segmentIndex: number,
  segmentName: string,
  startFrame: number,
  endFrame: number,
  startSeconds: number,
  endSeconds: number,
): TrackingSegmentPayload | null {
  const normalized = normalizeBundle(input, segmentIndex, segmentName, startFrame, endFrame, startSeconds, endSeconds) as UnknownRecord;
  const metadata = asRecord(normalized._metadata);
  const result = ReplaceTrackingBundleBody.safeParse({
    ...metadata,
    ...normalized,
  });
  if (!result.success) return null;
  const value = result.data as unknown as TrackingSegmentPayload;
  return {
    ...value,
    segmentIndex,
    name: segmentName,
    startFrame,
    endFrame,
    startSeconds,
    endSeconds,
  };
}

function namespaceSegment(segment: TrackingSegmentPayload): TrackingSegmentPayload {
  const prefix = `s${segment.segmentIndex}:`;
  const namespace = (id: string) => id.startsWith(prefix) ? id : `${prefix}${id}`;
  return {
    ...segment,
    tracks: segment.tracks.map((track) => ({
      ...track,
      id: namespace(track.id),
    })),
    crossings: segment.crossings.map((crossing) => ({
      ...crossing,
      trackId: namespace(crossing.trackId),
      otherTrackId: namespace(crossing.otherTrackId),
    })),
  };
}

/**
 * Sprite strips keyed by segment-namespaced track id, with frames on the
 * recording timeline. sprites.py writes chunk-local frames (it decodes one
 * chunk), and every reader compares them with absolute part frames -- which
 * held only for the first segment, so segment 2 onward showed no pictures.
 * A file with any frame below its segment's start is chunk-local; shift it.
 */
export function namespaceSprites(raw: Record<string, unknown>, index: number, startFrame: number): Record<string, unknown> {
  const prefix = `s${index}:`;
  let local = false;
  if (startFrame > 0) {
    for (const strips of Object.values(raw)) {
      if (Array.isArray(strips) && strips.some((s) => typeof (s as { f?: unknown })?.f === "number" && (s as { f: number }).f < startFrame)) {
        local = true;
        break;
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const [trackId, strips] of Object.entries(raw)) {
    const id = trackId.startsWith(prefix) ? trackId : `${prefix}${trackId}`;
    out[id] = local && Array.isArray(strips)
      ? strips.map((s) => (s && typeof s === "object" && typeof (s as { f?: unknown }).f === "number"
        ? { ...(s as object), f: (s as { f: number }).f + startFrame }
        : s))
      : strips;
  }
  return out;
}

export type UploadBundle = {
  manifest: Omit<TrackingManifest, "segments"> & { segments: Array<TrackingManifest["segments"][number] & { file?: string; path?: string }> };
  segments: TrackingSegmentPayload[];
  /**
   * Optional per-segment crop strips for the identity board:
   * { trackId: [{ f: frame, j: base64 jpeg }, ...] }, read from
   * sprites/<segment name>.json in the zip. Stored as their own object so the
   * claim page never downloads them.
   */
  sprites?: Record<number, unknown>;
  /** Optional per-segment ball data from ball/<segment name>.json (lib/matchPlay.ts). */
  ball?: Record<number, BallSidecar>;
  /** Optional per-segment grouping from people/<segment name>.json (lib/peopleSidecar.ts). */
  people?: Record<number, PeopleSidecar>;
  /** Optional per-segment shirt numbers from jersey/<segment name>.json. */
  jersey?: Record<number, JerseySidecar>;
  /** Optional match-wide roster from people/match.json. */
  matchRoster?: MatchRoster;
};

export function summarizeTrackingSegments(segments: TrackingSegmentPayload[]): TrackingBundleSummary {
  return {
    segments: segments.map((segment) => ({
      segmentIndex: segment.segmentIndex,
      startFrame: segment.startFrame,
      endFrame: segment.endFrame,
      startSeconds: segment.startSeconds,
      endSeconds: segment.endSeconds,
      tracks: segment.tracks.map((track) => ({
        id: track.id,
        startFrame: track.startFrame,
        endFrame: track.endFrame,
      })),
      events: segment.events,
      inPlaySpans: (segment.inPlaySpans ?? []).map((span) => ({ start: span.start, end: span.end })),
    })),
  };
}

/**
 * A bundle fingerprint is the identity-board version anchor. It intentionally
 * excludes object paths and identity edits, but includes every track id and
 * frame range, so replacing the tracking data invalidates an old map.
 */
export function trackingBundleFingerprint(
  manifest: Pick<TrackingManifest, "version" | "width" | "height" | "frameRate" | "frameCount" | "duration">,
  segments: readonly {
    segmentIndex: number;
    startFrame: number;
    endFrame: number;
    tracks: readonly { id: string; startFrame: number; endFrame: number }[];
  }[],
): string {
  const payload = {
    version: manifest.version,
    width: manifest.width,
    height: manifest.height,
    frameRate: manifest.frameRate,
    frameCount: manifest.frameCount,
    duration: manifest.duration,
    segments: segments.map((segment) => ({
      segmentIndex: segment.segmentIndex,
      startFrame: segment.startFrame,
      endFrame: segment.endFrame,
      tracks: segment.tracks.map((track) => ({
        id: track.id,
        startFrame: track.startFrame,
        endFrame: track.endFrame,
      })).sort((a, b) => a.id.localeCompare(b.id)),
    })).sort((a, b) => a.segmentIndex - b.segmentIndex),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function entryNamesForSegment(
  entry: UnknownRecord,
  index: number,
  name: string,
): string[] {
  const declared = firstString(entry.file, entry.path);
  const candidates = [declared, `segments/${name}.json`, `segments/${name}.json.gz`, `segment-${String(index + 1).padStart(2, "0")}.json`, `${name}.json`]
    .filter((value): value is string => Boolean(value));
  return [...new Set(candidates)];
}

class BundleParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleParseError";
  }
}

function isSafeBundleEntryName(name: string): boolean {
  if (!name || name.length > 255 || name.startsWith("/") || name.includes("\\")) return false;
  return name.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

function unzipBundleEntries(buffer: Buffer): Record<string, Uint8Array> {
  if (buffer.byteLength > MAX_BUNDLE_BYTES) {
    throw new BundleParseError("The ZIP file exceeds the 75 MB upload limit");
  }

  let entryCount = 0;
  let totalUncompressedBytes = 0;
  const names = new Set<string>();
  try {
    return unzipSync(buffer, {
      filter: (file) => {
        entryCount++;
        if (entryCount > MAX_BUNDLE_ENTRIES) {
          throw new BundleParseError(`The ZIP contains too many files (maximum ${MAX_BUNDLE_ENTRIES})`);
        }
        if (!isSafeBundleEntryName(file.name)) {
          throw new BundleParseError(`The ZIP contains an unsafe file path: ${file.name}`);
        }
        if (names.has(file.name)) {
          throw new BundleParseError(`The ZIP contains a duplicate file: ${file.name}`);
        }
        names.add(file.name);
        if (file.compression !== 0 && file.compression !== 8) {
          throw new BundleParseError(`The ZIP uses an unsupported compression method for ${file.name}`);
        }
        if (!Number.isSafeInteger(file.originalSize) || file.originalSize > MAX_BUNDLE_ENTRY_BYTES) {
          throw new BundleParseError(`ZIP entry ${file.name} exceeds the ${MAX_BUNDLE_ENTRY_BYTES / (1024 * 1024)} MB decompressed limit`);
        }
        totalUncompressedBytes += file.originalSize;
        if (totalUncompressedBytes > MAX_BUNDLE_UNCOMPRESSED_BYTES) {
          throw new BundleParseError("The ZIP exceeds the 300 MB total decompressed limit");
        }
        return true;
      },
    }) as Record<string, Uint8Array>;
  } catch (error) {
    if (error instanceof BundleParseError) throw error;
    throw new BundleParseError("The ZIP could not be safely decompressed");
  }
}

export function parseUploadedBundleDetailed(input: unknown): { upload: UploadBundle | null; error: string | null } {
  const source = asRecord(input);
  const rawMetadata = asRecord(source.manifest ?? input);
  const nestedMetadata = asRecord(rawMetadata.metadata ?? rawMetadata.video);
  const dimensions = asRecord(rawMetadata.dimensions ?? nestedMetadata.dimensions);
  const rawSegments = Array.isArray(rawMetadata.segments) ? rawMetadata.segments : [];
  const segmentRates = rawSegments
    .map((raw) => firstNumber(asRecord(raw).frameRate, asRecord(raw).fps, asRecord(raw).videoFps))
    .filter((rate): rate is number => rate !== undefined && rate > 0);
  const declaredFrameRate = firstNumber(
    rawMetadata.frameRate,
    rawMetadata.fps,
    rawMetadata.videoFps,
    nestedMetadata.frameRate,
    nestedMetadata.fps,
  );
  const suppliedFrameRate = declaredFrameRate !== undefined && declaredFrameRate > 0
    ? declaredFrameRate
    : segmentRates[0] ?? 20;
  const suppliedWidth = firstNumber(
    rawMetadata.width,
    rawMetadata.videoWidth,
    dimensions.width,
    nestedMetadata.width,
  );
  const suppliedHeight = firstNumber(
    rawMetadata.height,
    rawMetadata.videoHeight,
    dimensions.height,
    nestedMetadata.height,
  );
  if (suppliedWidth === undefined) return { upload: null, error: "Manifest width is required" };
  if (suppliedHeight === undefined) return { upload: null, error: "Manifest height is required" };
  // A pitch model in an uploaded bundle is ignored, not validated.
  //
  // The calibration belongs to the camera now and is attached at read time,
  // so a copy stored here would be overwritten on the way out. Validating one
  // meant a bundle could be refused over a field nothing would ever read --
  // which is what happened: the fitter on vps1 emits a bare grid with no
  // calibrationId, and every upload failed on it.
  if (rawSegments.length > 0) {
    const segments: TrackingSegmentPayload[] = [];
    const segmentFrameRates: number[] = [];
    for (let index = 0; index < rawSegments.length; index++) {
      const entry = asRecord(rawSegments[index]);
      const declaredSegmentRate = firstNumber(entry.frameRate, entry.fps, entry.videoFps);
      const segmentFrameRate = declaredSegmentRate !== undefined && declaredSegmentRate > 0
        ? declaredSegmentRate
        : suppliedFrameRate;
      const startFrame = Math.max(0, Math.round(firstNumber(entry.startFrame, entry.start_frame) ?? 0));
      const endFrame = Math.max(startFrame, Math.round(firstNumber(entry.endFrame, entry.end_frame) ?? startFrame));
      const startSeconds = Math.max(0, firstNumber(entry.startSeconds, entry.start_seconds) ?? startFrame / segmentFrameRate);
      const endSeconds = Math.max(startSeconds, firstNumber(entry.endSeconds, entry.end_seconds) ?? (endFrame + 1) / segmentFrameRate);
      const payload = asRecord(entry.payload).tracks ? entry.payload : entry;
      const segment = parseSegment(payload, index, firstString(entry.name) ?? `segment-${String(index + 1).padStart(2, "0")}`, startFrame, endFrame, startSeconds, endSeconds);
      if (!segment) return {
        upload: null,
        error: `Segment ${index + 1} does not match the tracking schema`,
      };
      segments.push(namespaceSegment(segment));
      segmentFrameRates.push(segmentFrameRate);
    }
    const firstSegment = segments[0];
    return { upload: {
      manifest: {
        version: Math.max(1, Math.round(firstNumber(rawMetadata.version) ?? 1)),
        label: firstString(rawMetadata.label, rawMetadata.name) ?? "Match tracking",
        width: Math.max(1, Math.round(suppliedWidth)),
        height: Math.max(1, Math.round(suppliedHeight)),
        frameRate: suppliedFrameRate,
        frameCount: Math.max(1, Math.round(firstNumber(rawMetadata.frameCount, rawMetadata.frames) ?? (segments.at(-1)?.endFrame ?? 0) + 1)),
        duration: Math.max(firstNumber(rawMetadata.duration) ?? 0, segments.at(-1)?.endSeconds ?? 0) || 1,
        matchOffset: firstNumber(rawMetadata.matchOffset, rawMetadata.match_offset) ?? 0,
        ...(sanitizeUploadedProvenance(rawMetadata.provenance)
          ? { provenance: sanitizeUploadedProvenance(rawMetadata.provenance) }
          : {}),
        videoStartSeconds: Math.max(0, firstNumber(
          rawMetadata.videoStartSeconds,
          rawMetadata.video_start_seconds,
          rawMetadata.videoOffset,
          rawMetadata.offsetSec,
        ) ?? 0),
        segmentCount: segments.length,
        segments: segments.map((segment) => ({
          index: segment.segmentIndex,
          name: segment.name,
          startFrame: segment.startFrame,
          endFrame: segment.endFrame,
          startSeconds: segment.startSeconds,
          endSeconds: segment.endSeconds,
          frameRate: segmentFrameRates[segment.segmentIndex],
          objectPath: "",
        })),
      },
      segments,
    }, error: null };
  }

  const legacy = parseSegment(input, 0, "segment-01", 0, Math.max(0, Math.round(firstNumber(source.frameCount, source.frames) ?? 0) - 1), 0, firstNumber(source.duration) ?? 1);
  if (!legacy) {
    return {
      upload: null,
      error: "The request body does not contain a valid tracking segment",
    };
  }
  const sourceMeta = asRecord((normalizeBundle(input) as UnknownRecord)._metadata);
  const segment = namespaceSegment(legacy);
  return { upload: {
    manifest: {
      version: Math.max(1, Math.round(firstNumber(source.version) ?? 1)),
      label: firstString(source.label, source.name) ?? "Match tracking",
      width: Math.max(1, Math.round(suppliedWidth)),
      height: Math.max(1, Math.round(suppliedHeight)),
      frameRate: suppliedFrameRate,
      frameCount: Math.max(1, Math.round(firstNumber(source.frameCount, source.frames) ?? firstNumber(sourceMeta.frameCount) ?? segment.endFrame + 1)),
      duration: firstNumber(source.duration) ?? firstNumber(sourceMeta.duration) ?? segment.endSeconds,
      matchOffset: firstNumber(source.matchOffset, source.match_offset) ?? 0,
      videoStartSeconds: Math.max(0, firstNumber(
        source.videoStartSeconds, source.video_start_seconds, source.videoOffset,
      ) ?? 0),
      segmentCount: 1,
      segments: [{
        index: 0,
        name: segment.name,
        startFrame: segment.startFrame,
        endFrame: segment.endFrame,
        startSeconds: segment.startSeconds,
        endSeconds: segment.endSeconds,
        frameRate: suppliedFrameRate,
        objectPath: "",
      }],
    },
    segments: [segment],
  }, error: null };
}

export function parseZipBundleDetailed(buffer: Buffer): { upload: UploadBundle | null; error: string | null } {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipBundleEntries(buffer);
  } catch (error) {
    return {
      upload: null,
      error: error instanceof BundleParseError ? error.message : "The ZIP could not be safely decompressed",
    };
  }

  const manifestNames = ["manifest.json", "tracking-manifest.json"].filter((name) => Boolean(entries[name]));
  if (manifestNames.length > 1) {
    return { upload: null, error: "The ZIP contains duplicate manifest files" };
  }
  const manifestName = manifestNames[0];
  if (!manifestName) {
    return { upload: null, error: "The ZIP is missing manifest.json" };
  }
  if (entries[manifestName].byteLength > MAX_MANIFEST_BYTES) {
    return { upload: null, error: "The manifest exceeds the 1 MB decompressed limit" };
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(strFromU8(entries[manifestName]));
  } catch {
    return { upload: null, error: "The manifest is not valid JSON" };
  }
  const rawManifest = asRecord(manifest);
  const rawSegments = Array.isArray(rawManifest.segments) ? rawManifest.segments : [];
  const firstSegmentFrameRate = rawSegments
    .map((raw) => {
      const entry = asRecord(raw);
      return firstNumber(entry.frameRate, entry.fps, entry.videoFps);
    })
    .find((rate): rate is number => rate !== undefined && rate > 0);
  const declaredZipRate = firstNumber(rawManifest.frameRate, rawManifest.fps, rawManifest.videoFps);
  const zipFrameRate = declaredZipRate !== undefined && declaredZipRate > 0
    ? declaredZipRate
    : firstSegmentFrameRate ?? 20;
  const zipWidth = firstNumber(rawManifest.width, rawManifest.videoWidth);
  const zipHeight = firstNumber(rawManifest.height, rawManifest.videoHeight);
  if (zipWidth === undefined) return { upload: null, error: "Manifest width is required" };
  if (zipHeight === undefined) return { upload: null, error: "Manifest height is required" };
  // A pitch model in an uploaded bundle is ignored, not validated.
  //
  // The calibration belongs to the camera now and is attached at read time,
  // so a copy stored here would be overwritten on the way out. Validating one
  // meant a bundle could be refused over a field nothing would ever read --
  // which is what happened: the fitter on vps1 emits a bare grid with no
  // calibrationId, and every upload failed on it.
  if (rawSegments.length === 0) {
    return { upload: null, error: "The manifest must list at least one segment" };
  }
  if (rawSegments.length > MAX_BUNDLE_SEGMENTS) {
    return { upload: null, error: `The bundle contains too many segments (maximum ${MAX_BUNDLE_SEGMENTS})` };
  }
  const declaredSegmentCount = firstNumber(rawManifest.segmentCount);
  if (
    declaredSegmentCount !== undefined
    && (!Number.isInteger(declaredSegmentCount) || declaredSegmentCount !== rawSegments.length)
  ) {
    return { upload: null, error: "Manifest segment count does not match the uploaded files" };
  }

  const selectedEntries = new Set([manifestName]);
  const segments: TrackingSegmentPayload[] = [];
  const segmentFrameRates: number[] = [];
  const sprites: Record<number, unknown> = {};
  const ball: Record<number, BallSidecar> = {};
  const people: Record<number, PeopleSidecar> = {};
  const jersey: Record<number, JerseySidecar> = {};
  const matchRosterEntry = entries["people/match.json"] ? "people/match.json" : null;
  let matchRoster: MatchRoster | undefined;
  if (matchRosterEntry) selectedEntries.add(matchRosterEntry);
  for (let index = 0; index < rawSegments.length; index++) {
    const entry = asRecord(rawSegments[index]);
    const declaredSegmentRate = firstNumber(entry.frameRate, entry.fps, entry.videoFps);
    const segmentFrameRate = declaredSegmentRate !== undefined && declaredSegmentRate > 0
      ? declaredSegmentRate
      : zipFrameRate;
    const startFrame = Math.max(0, Math.round(firstNumber(entry.startFrame, entry.start_frame) ?? 0));
    const endFrame = Math.max(startFrame, Math.round(firstNumber(entry.endFrame, entry.end_frame) ?? startFrame));
    const startSeconds = Math.max(0, firstNumber(entry.startSeconds, entry.start_seconds) ?? startFrame / segmentFrameRate);
    const endSeconds = Math.max(startSeconds, firstNumber(entry.endSeconds, entry.end_seconds) ?? (endFrame + 1) / segmentFrameRate);
    const name = firstString(entry.name) ?? `segment-${String(index + 1).padStart(2, "0")}`;
    if (!isSafeBundleEntryName(name) || name.includes("/")) {
      return { upload: null, error: `Segment ${index + 1} has an unsafe name` };
    }

    const matchingEntries = entryNamesForSegment(entry, index, name)
      .filter((candidate) => Boolean(entries[candidate]));
    if (matchingEntries.length > 1) {
      return { upload: null, error: `Segment ${index + 1} has duplicate data files` };
    }
    const jsonEntry = matchingEntries[0];
    if (!jsonEntry) {
      return { upload: null, error: `Segment ${index + 1} is missing its JSON file` };
    }
    if (selectedEntries.has(jsonEntry)) {
      return { upload: null, error: `Segment ${index + 1} reuses a data file already assigned to another bundle entry` };
    }
    selectedEntries.add(jsonEntry);

    let segmentSource: unknown;
    try {
      const bytes = entries[jsonEntry];
      segmentSource = jsonEntry.endsWith(".gz")
        ? JSON.parse(new TextDecoder().decode(gunzipForZip(bytes)))
        : JSON.parse(strFromU8(bytes));
    } catch (error) {
      if (error instanceof BundleParseError) {
        return { upload: null, error: error.message };
      }
      return { upload: null, error: `Segment ${index + 1} is not valid JSON or gzip` };
    }
    const segment = parseSegment(segmentSource, index, name, startFrame, endFrame, startSeconds, endSeconds);
    if (!segment) {
      return { upload: null, error: `Segment ${index + 1} does not match the tracking schema` };
    }
    segments.push(namespaceSegment(segment));
    segmentFrameRates.push(segmentFrameRate);

    const spriteCandidates = [...new Set([
      `sprites/${name}.json`,
      `sprites/segment-${String(index + 1).padStart(2, "0")}.json`,
    ])];
    const matchingSpriteEntries = spriteCandidates.filter((candidate) => Boolean(entries[candidate]));
    if (matchingSpriteEntries.length > 1) {
      return { upload: null, error: `Segment ${index + 1} has duplicate sprite files` };
    }
    const spriteEntry = matchingSpriteEntries[0];
    if (spriteEntry) {
      if (selectedEntries.has(spriteEntry)) {
        return { upload: null, error: `Segment ${index + 1} reuses a sprite file already assigned to another bundle entry` };
      }
      selectedEntries.add(spriteEntry);
      try {
        const raw = JSON.parse(strFromU8(entries[spriteEntry])) as Record<string, unknown>;
        sprites[index] = namespaceSprites(raw, index, segment.startFrame);
      } catch {
        // A broken optional sprite file does not invalidate tracking data.
      }
    }

    const peopleEntry = `people/${name}.json`;
    if (peopleEntry !== matchRosterEntry && entries[peopleEntry] && !selectedEntries.has(peopleEntry)) {
      selectedEntries.add(peopleEntry);
      try {
        const parsed = parsePeopleSidecar(JSON.parse(strFromU8(entries[peopleEntry])), index);
        if (parsed) people[index] = parsed;
      } catch {
        // Grouping is optional: without it the page groups tracks itself.
      }
    }

    const ballEntry = `ball/${name}.json`;
    if (entries[ballEntry] && !selectedEntries.has(ballEntry)) {
      selectedEntries.add(ballEntry);
      try {
        const parsed = parseBallSidecar(JSON.parse(strFromU8(entries[ballEntry])), index, segmentFrameRate);
        if (parsed) ball[index] = parsed;
      } catch {
        // Ball data is optional too.
      }
    }

    const jerseyCandidates = [...new Set([
      `jersey/${name}.json`,
      `jersey/segment-${String(index + 1).padStart(2, "0")}.json`,
    ])];
    const matchingJerseyEntries = jerseyCandidates.filter((candidate) => Boolean(entries[candidate]));
    if (matchingJerseyEntries.length > 1) {
      return { upload: null, error: `Segment ${index + 1} has duplicate jersey files` };
    }
    const jerseyEntry = matchingJerseyEntries[0];
    if (jerseyEntry) {
      if (selectedEntries.has(jerseyEntry)) {
        return { upload: null, error: `Segment ${index + 1} reuses a jersey file already assigned to another bundle entry` };
      }
      selectedEntries.add(jerseyEntry);
      try {
        const parsed = parseJerseySidecar(
          JSON.parse(strFromU8(entries[jerseyEntry])),
          index,
          segment.startFrame,
        );
        if (parsed) jersey[index] = parsed;
      } catch {
        // Jersey data is optional; a malformed sidecar must not reject tracking.
      }
    }
  }

  if (matchRosterEntry) {
    try {
      matchRoster = parseMatchRoster(
        JSON.parse(strFromU8(entries[matchRosterEntry])),
        segments,
      ) ?? undefined;
    } catch {
      // Match roster is optional; a malformed sidecar does not invalidate tracking.
    }
  }

  const declaredFrameCount = firstNumber(rawManifest.frameCount, rawManifest.frames);
  if (declaredFrameCount !== undefined && (!Number.isInteger(declaredFrameCount) || declaredFrameCount < 1)) {
    return { upload: null, error: "Manifest frame count must be a positive integer" };
  }
  const lastSegment = segments.at(-1)!;
  if (declaredFrameCount !== undefined && declaredFrameCount < lastSegment.endFrame + 1) {
    return { upload: null, error: "Manifest frame count is smaller than the uploaded segment coverage" };
  }
  const declaredDuration = firstNumber(rawManifest.duration);
  if (declaredDuration !== undefined && (!Number.isFinite(declaredDuration) || declaredDuration <= 0)) {
    return { upload: null, error: "Manifest duration must be a positive number" };
  }
  if (declaredDuration !== undefined && declaredDuration < lastSegment.endSeconds) {
    return { upload: null, error: "Manifest duration is shorter than the uploaded segment coverage" };
  }

  return {
    upload: {
      sprites,
      ball,
      people,
      jersey,
      ...(matchRoster ? { matchRoster } : {}),
      manifest: {
        version: Math.max(1, Math.round(firstNumber(rawManifest.version) ?? 1)),
        label: firstString(rawManifest.label, rawManifest.name) ?? "Match tracking",
         width: Math.max(1, Math.round(zipWidth)),
         height: Math.max(1, Math.round(zipHeight)),
         frameRate: zipFrameRate,
        frameCount: Math.max(1, Math.round(firstNumber(rawManifest.frameCount, rawManifest.frames) ?? segments.at(-1)!.endFrame + 1)),
        duration: Math.max(firstNumber(rawManifest.duration) ?? 0, segments.at(-1)!.endSeconds),
        matchOffset: firstNumber(rawManifest.matchOffset, rawManifest.match_offset) ?? 0,
        ...(sanitizeUploadedProvenance(rawManifest.provenance)
          ? { provenance: sanitizeUploadedProvenance(rawManifest.provenance) }
          : {}),
        videoStartSeconds: Math.max(0, firstNumber(
          rawManifest.videoStartSeconds,
          rawManifest.video_start_seconds,
          rawManifest.videoOffset,
          rawManifest.offsetSec,
        ) ?? 0),
        segmentCount: segments.length,
        segments: segments.map((segment) => ({
          index: segment.segmentIndex,
          name: segment.name,
          startFrame: segment.startFrame,
          endFrame: segment.endFrame,
          startSeconds: segment.startSeconds,
          endSeconds: segment.endSeconds,
          frameRate: segmentFrameRates[segment.segmentIndex],
          objectPath: "",
        })),
      },
      segments,
    },
    error: null,
  };
}

export function parseZipBundle(buffer: Buffer): UploadBundle | null {
  return parseZipBundleDetailed(buffer).upload;
}

function gunzipForZip(bytes: Uint8Array): Uint8Array {
  try {
    return nodeGunzipSync(bytes, { maxOutputLength: MAX_BUNDLE_ENTRY_BYTES });
  } catch {
    throw new BundleParseError(`A gzipped segment is invalid or exceeds the ${MAX_BUNDLE_ENTRY_BYTES / (1024 * 1024)} MB decompressed limit`);
  }
}

function recordingIdFromRequest(value: string | string[]): number | null {
  const id = parseId(value);
  return id;
}

async function toRecording(
  recording: typeof recordingsTable.$inferSelect,
  fieldName: string | null,
) {
  const clientVideoUrl = await storagePlaybackMasterPlaylistUrl(recording.videoUrl);
  return {
    id: recording.id,
    fieldId: recording.fieldId,
    court: recording.court,
    date: recording.date,
    timeSlot: recording.timeSlot,
    duration: recording.duration,
    score: recording.score ?? null,
    videoUrl: clientVideoUrl,
    // The direct source is already H.264, or 4K only when H.264 is missing.
    uhdPlaybackUrl: null,
    highlightMoment: recording.highlightMoment ?? null,
    fieldName,
  };
}

function toIdentityBinding(row: ClaimIdentityBindingRow | null) {
  if (!row) return null;
  return {
    id: row.id,
    personId: row.personId,
    trackingBundleId: row.trackingBundleId,
    bundleFingerprint: row.bundleFingerprint,
    resolutionMethod: row.resolutionMethod as ClaimIdentityResolutionMethod,
    supportCount: row.supportCount,
    acceptedAnswerCount: row.acceptedAnswerCount,
    supportPercent: row.supportPercent,
    vouchedFragments: canonicalVouchedFragments(row.vouchedFragments),
    state: row.state as ClaimIdentityBindingState,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The one place a bundle is loaded, and therefore the one place the camera's
 * pitch model is attached to it. Everything downstream reads
 * `manifest.pitchModel` as if it had always been there, which is what keeps
 * the metric functions pure.
 */
export async function getRecordingBundle(recordingId: number) {
  const [row] = await db
    .select({
      recording: recordingsTable,
      fieldName: fieldsTable.name,
      cameraId: fieldsTable.cameraId,
      cameraPitchModel: camerasTable.pitchModel,
      bundle: recordingTrackingBundlesTable,
    })
    .from(recordingsTable)
    .leftJoin(fieldsTable, eq(fieldsTable.id, recordingsTable.fieldId))
    .leftJoin(camerasTable, eq(camerasTable.id, fieldsTable.cameraId))
    .leftJoin(
      recordingTrackingBundlesTable,
      eq(recordingTrackingBundlesTable.recordingId, recordingsTable.id),
    )
    .where(eq(recordingsTable.id, recordingId));
  if (!row) return null;
  if (!row.bundle?.manifest) return row;
  return {
    ...row,
    bundle: {
      ...row.bundle,
      manifest: manifestWithPitchModel(row.bundle.manifest, row.cameraPitchModel, row.cameraId),
    },
  };
}

async function getVisibleRecordingBundle(recordingId: number) {
  const row = await getRecordingBundle(recordingId);
  if (!row || !(await isRecordingVisible(row.recording))) return null;
  return row;
}

async function hasKitRoleForRecording(req: Parameters<typeof getLocalUserId>[0], recordingId: number): Promise<boolean> {
  const userId = await getLocalUserId(req);
  return userId != null && (await kitRoleForRecording(recordingId, { id: userId, isAdmin: false })) != null;
}

/**
 * Write-path access. Deliberately the mirror image of
 * getClaimMatchBundleForRequest below.
 *
 * Until 2026-09-06 the three write handlers -- progress PATCH, corrections
 * POST, correction undo -- used getVisibleRecordingBundle, which has NO admin
 * bypass, while every read handler used getClaimMatchBundleForRequest, which
 * has one. isRecordingVisible() returns false when a field has no
 * recording_schedules rows at all, so that is the DEFAULT state of every
 * recording not yet scheduled for players -- precisely the recordings an admin
 * opens to validate a bundle.
 *
 * The result was silent and total: the page loaded, the anchors rendered, all
 * eight checkpoints could be answered, and every write returned 404. The
 * client reported those 404s to the user as "Saved on this device" and then
 * discarded them (claim-match-queue treats 4xx as permanent), so the only
 * visible symptom was a first-run identity prompt on every single load.
 *
 * A visibility refusal is 403, not 404: "not found" sent the client down its
 * permanent-discard path and told the user something untrue.
 */
export async function getClaimMatchWritableBundle(
  req: Parameters<typeof getLocalUserId>[0],
  recordingId: number,
) {
  const row = await getRecordingBundle(recordingId);
  if (!row?.bundle) {
    return { row: null, status: 404 as const, error: "Recording or tracking bundle not found" };
  }
  if (await requireAdmin(req)) return { row, status: null, error: null };
  if (!(await isRecordingVisible(row.recording)) && !(await hasKitRoleForRecording(req, recordingId))) {
    return { row: null, status: 403 as const, error: "Recording is not visible to players yet" };
  }
  return { row, status: null, error: null };
}

async function getClaimMatchBundleForRequest(
  req: Parameters<typeof getLocalUserId>[0],
  recordingId: number,
) {
  const row = await getRecordingBundle(recordingId);
  if (!row) {
    return { row: null, error: "Recording not found", code: "recording_not_found" as const };
  }
  if (!row.bundle?.manifest) {
    return {
      row,
      error: "No tracking bundle has been uploaded for this recording",
      code: "tracking_bundle_missing" as const,
    };
  }
  // Admins use this read path to validate a bundle before player visibility is
  // enabled. Ordinary account users remain subject to the recording schedule.
  if (await requireAdmin(req)) return { row, error: null, code: null };
  if (!(await isRecordingVisible(row.recording)) && !(await hasKitRoleForRecording(req, recordingId))) {
    return {
      row,
      error: "Recording is not visible to players yet",
      code: "recording_not_visible" as const,
    };
  }
  return { row, error: null, code: null };
}

async function getDemoRecordingId(): Promise<number | null> {
  const bundles = await db
    .select({ recordingId: recordingTrackingBundlesTable.recordingId })
    .from(recordingTrackingBundlesTable)
    .orderBy(asc(recordingTrackingBundlesTable.recordingId));
  for (const candidate of bundles) {
    if (await getVisibleRecordingBundle(candidate.recordingId)) return candidate.recordingId;
  }
  return null;
}

async function getBundleSegments(bundleId: number) {
  return db
    .select()
    .from(recordingTrackingSegmentsTable)
    .where(eq(recordingTrackingSegmentsTable.bundleId, bundleId))
    .orderBy(asc(recordingTrackingSegmentsTable.segmentIndex));
}

/**
 * How many segment objects one bundle read downloads at once. They used to be
 * read one after another, so a 2-hour game (12 objects) cost twelve storage
 * round trips in a row before the first claim request could answer.
 */
const BUNDLE_SEGMENT_READ_CONCURRENCY = 4;

export async function readBundleSegments(bundleId: number): Promise<TrackingSegmentPayload[]> {
  const rows = await getBundleSegments(bundleId);
  const segments: TrackingSegmentPayload[] = new Array(rows.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length) {
      const index = next++;
      const body = await readClaimSegment(rows[index].objectPath);
      segments[index] = JSON.parse(body.toString("utf8")) as TrackingSegmentPayload;
    }
  };
  await Promise.all(Array.from({ length: Math.min(BUNDLE_SEGMENT_READ_CONCURRENCY, rows.length) }, worker));
  return segments;
}

async function manifestWithBundleFingerprint(
  bundle: typeof recordingTrackingBundlesTable.$inferSelect,
): Promise<TrackingManifest> {
  const existing = bundle.manifest.provenance?.bundleFingerprint;
  if (typeof existing === "string" && existing.length > 0) return bundle.manifest;
  const segments = bundle.manifest.summary?.segments?.length
    ? bundle.manifest.summary.segments
    : await readBundleSegments(bundle.id);
  return {
    ...bundle.manifest,
    provenance: {
      ...(bundle.manifest.provenance ?? {}),
      bundleFingerprint: trackingBundleFingerprint(bundle.manifest, segments),
    },
  };
}

// The demo deliberately resolves to the first real uploaded bundle. It never
// manufactures a recording or synthetic player metrics, so Mohammed's sample
// can be opened through one stable URL after an admin uploads it.
/**
 * A match to try claiming on, for someone who has not got one in mind.
 *
 * Answers with an id rather than redirecting into the data, because the claim
 * page is a page: it wants somewhere to navigate to.
 */
router.get("/claim/demo", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const recordingId = await getDemoRecordingId();
  if (!recordingId) {
    res.status(404).json({ error: "No tracking bundle has been uploaded yet" });
    return;
  }
  res.json({ recordingId });
});

router.get("/claim-match/clips", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }

  const rows = await db
    .select({
      progress: claimMatchProgressTable,
      bindingState: claimMatchIdentityBindingsTable.state,
      recording: recordingsTable,
      fieldName: fieldsTable.name,
      bundleManifest: recordingTrackingBundlesTable.manifest,
    })
    .from(claimMatchProgressTable)
    .innerJoin(recordingsTable, eq(recordingsTable.id, claimMatchProgressTable.recordingId))
    .leftJoin(fieldsTable, eq(fieldsTable.id, recordingsTable.fieldId))
    .leftJoin(
      recordingTrackingBundlesTable,
      eq(recordingTrackingBundlesTable.recordingId, claimMatchProgressTable.recordingId),
    )
    .leftJoin(
      claimMatchIdentityBindingsTable,
      and(
        eq(claimMatchIdentityBindingsTable.userId, userId),
        eq(claimMatchIdentityBindingsTable.recordingId, claimMatchProgressTable.recordingId),
      ),
    )
    .where(eq(claimMatchProgressTable.userId, userId))
    .orderBy(desc(claimMatchProgressTable.updatedAt));

  const visibleRows = (await Promise.all(rows.map(async (row) => (
    await isRecordingVisible(row.recording) ? row : null
  )))).filter((row): row is (typeof rows)[number] => row !== null);

  const groups = (await Promise.all(visibleRows.map(async ({ progress, bindingState, recording, fieldName, bundleManifest }) => {
    if (bindingState !== "confirmed" || !progress.completed) return null;
    const clips = bundleManifest
      ? await materializeClaimMoments(userId, recording, bundleManifest, progress.earnedClips ?? [])
      : progress.earnedClips ?? [];
    if (clips.some((clip, index) => clip.userClipId !== (progress.earnedClips?.[index]?.userClipId))) {
      await db
        .update(claimMatchProgressTable)
        .set({ earnedClips: clips, updatedAt: new Date() })
        .where(eq(claimMatchProgressTable.id, progress.id));
    }
    return {
      recordingId: recording.id,
      recordingLabel: `${fieldName ?? "Match"} · ${recording.court}`,
      fieldName: fieldName ?? "Match",
      date: recording.date,
      clips,
    };
  })))
    .filter((group): group is NonNullable<typeof group> => group !== null && group.clips.length > 0);

  res.json(ListClaimMatchClipsResponse.parse(groups));
});

async function claimClipCleanupCandidates(recordingId: number) {
  const [recording, bundle] = await Promise.all([
    db.select().from(recordingsTable).where(eq(recordingsTable.id, recordingId)).then((rows) => rows[0]),
    db.select({ manifest: recordingTrackingBundlesTable.manifest })
      .from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recordingId))
      .then((rows) => rows[0]),
  ]);
  if (!recording || !bundle) return [];
  const progress = await db.select().from(claimMatchProgressTable)
    .where(eq(claimMatchProgressTable.recordingId, recordingId));
  const links = progress.flatMap((row) => (row.earnedClips ?? [])
    .filter((clip) => clip.userClipId)
    .map((clip) => ({ userId: row.userId, clip })));
  const clipIds = [...new Set(links.map(({ clip }) => clip.userClipId!).filter(Number.isInteger))];
  if (!clipIds.length) return [];
  const [clips, downloads] = await Promise.all([
    db.select().from(userClipsTable).where(inArray(userClipsTable.id, clipIds)),
    db.select({ clipId: clipDownloadsTable.clipId }).from(clipDownloadsTable)
      .where(inArray(clipDownloadsTable.clipId, clipIds)),
  ]);
  const clipById = new Map(clips.map((clip) => [clip.id, clip]));
  const downloaded = new Set(downloads.map((row) => row.clipId));
  const manifest = bundle.manifest as TrackingManifest;
  const duration = parseRecordingDuration(recording.duration) || manifest.duration;
  const videoStart = manifest.videoStartSeconds ?? 0;
  return links.flatMap(({ userId, clip: earned }) => {
    const clip = clipById.get(earned.userClipId!);
    if (!clip || downloaded.has(clip.id) || clip.shareCount > 0 || clip.endScreen
      || clip.visibility !== "private" || clip.showInPortfolio || clip.isHidden) return [];
    const start = Math.max(0, earned.momentSeconds - 8 + videoStart);
    const end = Math.min(duration, earned.momentSeconds + 8 + videoStart);
    const expectedStart = start / duration;
    const expectedEnd = end / duration;
    const aspect = manifest.width > 0 && manifest.height > 0 ? manifest.width / manifest.height : 0;
    const expectedCrop = followCrop(earned.follow, videoStart, start, end, aspect);
    const untouched = clip.title === earned.title
      && Math.abs(Number(clip.startTime) - expectedStart) < 0.00001
      && Math.abs(Number(clip.endTime) - expectedEnd) < 0.00001
      && JSON.stringify(clip.cropPath ?? []) === JSON.stringify(expectedCrop);
    return untouched ? [{ id: clip.id, userId, momentId: earned.id }] : [];
  });
}

/** A claim moment's clip window and framing for one videoStartSeconds (the ensureClaimMomentUserClip rule). */
export function claimMomentClipWindow(
  momentSeconds: number,
  follow: FollowPoint[] | undefined,
  videoStart: number,
  duration: number,
  aspect: number,
): { startTime: number; endTime: number; cropPath: ReturnType<typeof followCrop> } | null {
  if (!(duration > 0)) return null;
  const start = Math.max(0, momentSeconds - 8 + videoStart);
  const end = Math.min(duration, momentSeconds + 8 + videoStart);
  if (!(end > start)) return null;
  const startTime = Math.max(0, Math.min(1, start / duration));
  const endTime = Math.max(startTime, Math.min(1, end / duration));
  return { startTime, endTime, cropPath: followCrop(follow, videoStart, start, end, aspect || 3840 / 1080) };
}

/**
 * Which moment clips a videoStartSeconds correction should move (2026-11-03,
 * rec 410: the worker sent Bunny's interim Early Play start of 5.404 s, so every
 * moment clip was cut 5.4 s late). A clip moves only while its window is still
 * exactly the one made under the old start: a clip the player re-cut, or one
 * already made under the new start, is left alone. Soft-deleted clips stay put.
 */
export function planClaimClipRealign(input: {
  links: Array<{ userId: number; clip: { id: string; momentSeconds: number; follow?: FollowPoint[]; userClipId?: number } }>;
  clips: Array<{ id: number; startTime: string; endTime: string; hiddenReason?: string | null }>;
  duration: number;
  aspect: number;
  fromVideoStart: number;
  toVideoStart: number;
}) {
  const byId = new Map(input.clips.map((clip) => [clip.id, clip]));
  const moves: Array<{ clipId: number; userId: number; momentId: string; from: [number, number]; to: [number, number]; cropPath: ReturnType<typeof followCrop> }> = [];
  const skipped: Array<{ clipId: number; momentId: string; reason: string }> = [];
  for (const { userId, clip: earned } of input.links) {
    const clip = earned.userClipId ? byId.get(earned.userClipId) : undefined;
    if (!clip) continue;
    if (isSoftDeletedClip(clip)) { skipped.push({ clipId: clip.id, momentId: earned.id, reason: "deleted" }); continue; }
    const before = claimMomentClipWindow(earned.momentSeconds, earned.follow, input.fromVideoStart, input.duration, input.aspect);
    const after = claimMomentClipWindow(earned.momentSeconds, earned.follow, input.toVideoStart, input.duration, input.aspect);
    if (!before || !after) { skipped.push({ clipId: clip.id, momentId: earned.id, reason: "no window" }); continue; }
    const s = Number(clip.startTime), e = Number(clip.endTime);
    if (Math.abs(s - after.startTime) < 0.00001 && Math.abs(e - after.endTime) < 0.00001) {
      skipped.push({ clipId: clip.id, momentId: earned.id, reason: "already aligned" }); continue;
    }
    if (!(Math.abs(s - before.startTime) < 0.00001 && Math.abs(e - before.endTime) < 0.00001)) {
      skipped.push({ clipId: clip.id, momentId: earned.id, reason: "window changed by hand" }); continue;
    }
    moves.push({ clipId: clip.id, userId, momentId: earned.id, from: [s, e], to: [after.startTime, after.endTime], cropPath: after.cropPath });
  }
  return { moves, skipped };
}

router.post("/admin/recordings/:recordingId/claim-clips/realign", async (req, res): Promise<void> => {
  if (!await requireAdmin(req)) {
    unauthenticatedResponse(res, req, "Administrator account required");
    return;
  }
  const recordingId = parseId(req.params.recordingId);
  const fromVideoStart = Number(req.body?.fromVideoStartSeconds);
  const dryRun = req.body?.dryRun !== false;
  if (!recordingId || !Number.isFinite(fromVideoStart) || fromVideoStart < 0) {
    res.status(400).json({ error: "A valid recording ID and fromVideoStartSeconds (the start the clips were cut with) are required" });
    return;
  }
  const [recording, bundle] = await Promise.all([
    db.select().from(recordingsTable).where(eq(recordingsTable.id, recordingId)).then((rows) => rows[0]),
    db.select({ manifest: recordingTrackingBundlesTable.manifest })
      .from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recordingId))
      .then((rows) => rows[0]),
  ]);
  if (!recording || !bundle) {
    res.status(404).json({ error: "Recording or tracking bundle not found" });
    return;
  }
  const manifest = bundle.manifest as TrackingManifest;
  const toVideoStart = manifest.videoStartSeconds ?? 0;
  const duration = parseRecordingDuration(recording.duration) || manifest.duration;
  const aspect = manifest.width > 0 && manifest.height > 0 ? manifest.width / manifest.height : 3840 / 1080;
  const progress = await db.select().from(claimMatchProgressTable)
    .where(eq(claimMatchProgressTable.recordingId, recordingId));
  const links = progress.flatMap((row) => (row.earnedClips ?? [])
    .filter((clip) => clip.userClipId)
    .map((clip) => ({ userId: row.userId, clip })));
  const clipIds = [...new Set(links.map(({ clip }) => clip.userClipId!).filter(Number.isInteger))];
  const clips = clipIds.length
    ? await db.select().from(userClipsTable).where(inArray(userClipsTable.id, clipIds))
    : [];
  const plan = planClaimClipRealign({ links, clips, duration, aspect, fromVideoStart, toVideoStart });
  const queued: Array<{ clipId: number; exportStatus: string | null }> = [];
  if (!dryRun) {
    for (const move of plan.moves) {
      const [row] = await db.update(userClipsTable)
        .set({
          startTime: String(move.to[0]),
          endTime: String(move.to[1]),
          cropPath: move.cropPath,
          exportStatus: null,
          exportedUrl: null,
          posterPath: null,
          posterAtSec: null,
        })
        .where(eq(userClipsTable.id, move.clipId))
        .returning();
      if (!row) continue;
      try {
        queued.push({ clipId: row.id, exportStatus: await queueUserClipExport(row) });
      } catch (error) {
        logger.warn({ error, clipId: row.id }, "Could not queue the realigned claim clip export");
        queued.push({ clipId: row.id, exportStatus: "error" });
      }
    }
  }
  res.json({ recordingId, dryRun, fromVideoStart, toVideoStart, moves: plan.moves.map(({ cropPath: _c, ...m }) => m), skipped: plan.skipped, queued });
});

router.get("/admin/recordings/:recordingId/claim-clips-cleanup", async (req, res): Promise<void> => {
  if (!await requireAdmin(req)) {
    unauthenticatedResponse(res, req, "Administrator account required");
    return;
  }
  const recordingId = parseId(req.params.recordingId);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording ID" });
    return;
  }
  const candidates = await claimClipCleanupCandidates(recordingId);
  res.json({ recordingId, candidateIds: candidates.map((clip) => clip.id), candidates });
});

router.post("/admin/recordings/:recordingId/claim-clips-cleanup", async (req, res): Promise<void> => {
  if (!await requireAdmin(req)) {
    unauthenticatedResponse(res, req, "Administrator account required");
    return;
  }
  const recordingId = parseId(req.params.recordingId);
  if (!recordingId || req.body?.confirm !== true) {
    res.status(400).json({ error: "A valid recording ID and confirm:true are required" });
    return;
  }
  const candidates = await claimClipCleanupCandidates(recordingId);
  const ids = candidates.map((clip) => clip.id);
  if (ids.length) {
    await db.update(userClipsTable)
      .set({ isHidden: true, hiddenReason: "admin" })
      .where(inArray(userClipsTable.id, ids));
  }
  res.json({ recordingId, hiddenIds: ids });
});

export async function materializeClaimMoments(
  userId: number,
  recording: typeof recordingsTable.$inferSelect,
  manifest: TrackingManifest,
  clips: Array<ClaimEarnedClip & { follow?: FollowPoint[] }>,
): Promise<Array<ClaimEarnedClip & { follow?: FollowPoint[] }>> {
  return Promise.all(clips.map(async (clip) => {
    const { follow } = clip;
    // Bundle events without a saved player/ball path are evidence for the
    // claim, not exportable highlights. This also prevents old raw event
    // records from being re-materialized after a claim sync.
    if (!follow?.length) return clip;
    if (clip.userClipId) return clip;
    try {
      const materialized = await ensureClaimMomentUserClip({
        userId,
        recording,
        moment: clip,
        videoStartSeconds: manifest.videoStartSeconds,
        trackingDuration: manifest.duration,
        follow,
        sourceAspect: manifest.width > 0 && manifest.height > 0 ? manifest.width / manifest.height : undefined,
      });
      return { ...clip, userClipId: materialized.userClipId };
    } catch (error) {
      // A tracking event can still be displayed when its recording is not a
      // Bunny Stream asset. It simply cannot become a playable user clip yet.
      logger.warn(
        { error, userId, recordingId: recording.id, momentId: clip.id },
        "Could not materialize claim moment as a user clip",
      );
      return clip;
    }
  }));
}

export type ClaimVouchedFragment = {
  trackId: string;
  fromFrame: number;
  toFrame: number;
};

function usableIdentityMap(manifest: TrackingManifest): TrackingIdentity[] {
  const identities = manifest.identities;
  const provenance = manifest.provenance;
  if (!identities?.length) return [];
  if (
    typeof provenance?.bundleFingerprint !== "string"
    || typeof provenance.identityMapBundleFingerprint !== "string"
    || provenance.bundleFingerprint !== provenance.identityMapBundleFingerprint
  ) {
    return [];
  }
  return identities;
}

function canonicalIdentityParts(parts: TrackingIdentity["parts"]): string[] {
  return parts
    .map((part) => JSON.stringify([part.trackId, part.fromFrame, part.toFrame]))
    .sort();
}

function canonicalIdentityDecisions(decisions: TrackingIdentityDecision[]): TrackingIdentityDecision[] {
  const unique = new Map<string, TrackingIdentityDecision>();
  for (const decision of decisions) {
    const fromFrame = Math.max(0, Math.round(decision.fromFrame));
    const toFrame = Math.max(fromFrame, Math.round(decision.toFrame));
    unique.set(
      `${decision.trackId}:${fromFrame}-${toFrame}`,
      { trackId: decision.trackId, fromFrame, toFrame, action: decision.action },
    );
  }
  return [...unique.values()].sort((a, b) =>
    a.trackId.localeCompare(b.trackId) || a.fromFrame - b.fromFrame || a.toFrame - b.toFrame);
}

function personPartsForResolution(manifest: TrackingManifest, personId: string): string[] {
  const identity = usableIdentityMap(manifest).find((item) => item.id === personId);
  return identity ? canonicalIdentityParts(identity.parts) : [];
}

function canonicalVouchedFragments(
  fragments: ClaimVouchedFragment[] | null | undefined,
): ClaimVouchedFragment[] {
  const unique = new Map<string, ClaimVouchedFragment>();
  for (const fragment of fragments ?? []) {
    const fromFrame = Math.max(0, Math.round(fragment.fromFrame));
    const toFrame = Math.max(fromFrame, Math.round(fragment.toFrame));
    const normalized = { trackId: fragment.trackId, fromFrame, toFrame };
    unique.set(JSON.stringify([normalized.trackId, normalized.fromFrame, normalized.toFrame]), normalized);
  }
  return [...unique.values()].sort((a, b) =>
    a.trackId.localeCompare(b.trackId) || a.fromFrame - b.fromFrame || a.toFrame - b.toFrame);
}

function fragmentOverlap(a: ClaimVouchedFragment, b: ClaimVouchedFragment): boolean {
  return a.trackId === b.trackId && a.fromFrame <= b.toFrame && b.fromFrame <= a.toFrame;
}

export function vouchedFragmentsOverlap(
  left: ClaimVouchedFragment[] | null | undefined,
  right: ClaimVouchedFragment[] | null | undefined,
): boolean {
  return canonicalVouchedFragments(left).some((a) =>
    canonicalVouchedFragments(right).some((b) => fragmentOverlap(a, b)));
}

/**
 * A map update is safe when every frame that a player directly vouched for
 * still belongs to the same identity row. Unvouched parts are intentionally
 * ignored, so regrouping can continue around the protected fragments.
 *
 * The same frames may also sit in ANOTHER PLAYER's row: two players can pick
 * the same person and both are counted (claimChain persistChain). That is not
 * a move -- the fragment is still in the binding's own row -- so rows that are
 * player claims ("claim:" ids, or rows in `playerRowIds`) are not counted as
 * taking it. A board row holding a vouched frame still is.
 */
export function identityMapMovesVouchedFragment(
  binding: Pick<ClaimIdentityBindingRow, "personId" | "vouchedFragments">,
  incomingIdentities: TrackingIdentity[],
  playerRowIds: ReadonlySet<string> = new Set(),
): boolean {
  const isPlayerRow = (identityId: string) =>
    identityId.startsWith("claim:") || playerRowIds.has(identityId);
  return canonicalVouchedFragments(binding.vouchedFragments).some((fragment) => {
    const overlappingParts = incomingIdentities.flatMap((identity) =>
      identity.parts
        .filter((part) =>
          part.trackId === fragment.trackId
          && part.fromFrame <= fragment.toFrame
          && part.toFrame >= fragment.fromFrame)
        .map((part) => ({ ...part, identityId: identity.id })));
    if (overlappingParts.some((part) =>
      part.identityId !== binding.personId && !isPlayerRow(part.identityId))) return true;
    const ownerParts = overlappingParts
      .filter((part) => part.identityId === binding.personId)
      .sort((a, b) => a.fromFrame - b.fromFrame);
    let coveredThrough = fragment.fromFrame - 1;
    for (const part of ownerParts) {
      if (part.fromFrame > coveredThrough + 1) return true;
      coveredThrough = Math.max(coveredThrough, Math.min(fragment.toFrame, part.toFrame));
      if (coveredThrough >= fragment.toFrame) return false;
    }
    return true;
  });
}

export type ResolvedClaimIdentity = {
  personId: string;
  resolutionMethod: ClaimIdentityResolutionMethod;
  supportCount: number;
  acceptedAnswerCount: number;
  supportPercent: number;
  conflictMoments: number[];
};

async function getClaimOffPitchSpans(userId: number, recordingId: number) {
  return db
    .select()
    .from(claimMatchOffPitchSpansTable)
    .where(and(
      eq(claimMatchOffPitchSpansTable.userId, userId),
      eq(claimMatchOffPitchSpansTable.recordingId, recordingId),
    ))
    .orderBy(asc(claimMatchOffPitchSpansTable.fromSeconds), asc(claimMatchOffPitchSpansTable.createdAt));
}

function toOffPitchSpan(row: typeof claimMatchOffPitchSpansTable.$inferSelect) {
  return {
    id: row.id,
    clientId: row.clientId,
    fromSeconds: row.fromSeconds,
    toSeconds: row.toSeconds,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Two people confirming the same person at the same instant.
 *
 * The unique index catches it and the caller retries as a dispute -- but only
 * if it can recognise the violation. Drizzle wraps pg errors in a
 * DrizzleQueryError that carries no `code` of its own and keeps the real error
 * on `cause`, so checking only the top level silently stopped matching and
 * turned a genuine simultaneous claim into a 500 instead of a dispute. Walk
 * the cause chain rather than trusting either shape.
 */
function isBindingUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth++) {
    if ((current as { code?: string }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function fragmentIdentityId(basePersonId: string, fragments: ClaimVouchedFragment[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(canonicalVouchedFragments(fragments)))
    .digest("hex")
    .slice(0, 16);
  return `claim:${basePersonId}:${digest}`;
}

function subtractVouchedFragments(
  parts: TrackingIdentity["parts"],
  claimed: ClaimVouchedFragment[],
): TrackingIdentity["parts"] {
  const result: TrackingIdentity["parts"] = [];
  for (const part of parts) {
    let ranges: Array<{ fromFrame: number; toFrame: number }> = [{
      fromFrame: part.fromFrame,
      toFrame: part.toFrame,
    }];
    for (const fragment of claimed.filter((item) => item.trackId === part.trackId)) {
      const next: typeof ranges = [];
      for (const range of ranges) {
        if (fragment.toFrame < range.fromFrame || fragment.fromFrame > range.toFrame) {
          next.push(range);
          continue;
        }
        if (range.fromFrame < fragment.fromFrame) {
          next.push({ fromFrame: range.fromFrame, toFrame: fragment.fromFrame - 1 });
        }
        if (fragment.toFrame < range.toFrame) {
          next.push({ fromFrame: fragment.toFrame + 1, toFrame: range.toFrame });
        }
      }
      ranges = next;
    }
    result.push(...ranges.map((range) => ({ trackId: part.trackId, ...range })));
  }
  return result;
}

async function splitDisjointClaimantIdentity(
  bundle: typeof recordingTrackingBundlesTable.$inferSelect,
  owner: ClaimIdentityBindingRow,
  claimantFragments: ClaimVouchedFragment[],
): Promise<{ ownerPersonId: string; claimantPersonId: string }> {
  const ownerFragments = canonicalVouchedFragments(owner.vouchedFragments);
  const currentFragments = canonicalVouchedFragments(claimantFragments);
  const basePersonId = owner.personId;
  const ownerPersonId = fragmentIdentityId(basePersonId, ownerFragments);
  const claimantPersonId = fragmentIdentityId(basePersonId, currentFragments);
  const identities = usableIdentityMap(bundle.manifest);
  const baseIdentity = identities.find((identity) => identity.id === basePersonId);
  const allClaimed = [...ownerFragments, ...currentFragments];
  const inferredParts = subtractVouchedFragments(baseIdentity?.parts ?? [], allClaimed);
  const nextIdentities = identities.filter((identity) => identity.id !== basePersonId);
  nextIdentities.push(
    {
      id: ownerPersonId,
      name: baseIdentity?.name ?? "Claimed fragment",
      parts: ownerFragments.map((fragment) => ({
        trackId: fragment.trackId,
        fromFrame: fragment.fromFrame,
        toFrame: fragment.toFrame,
      })),
    },
    {
      id: claimantPersonId,
      name: baseIdentity?.name ?? "Claimed fragment",
      parts: currentFragments.map((fragment) => ({
        trackId: fragment.trackId,
        fromFrame: fragment.fromFrame,
        toFrame: fragment.toFrame,
      })),
    },
  );
  if (inferredParts.length > 0) {
    nextIdentities.push({
      id: `${basePersonId}:inferred`,
      name: baseIdentity?.name ?? "Inferred remainder",
      parts: inferredParts,
    });
  }
  await db
    .update(recordingTrackingBundlesTable)
    .set({
      manifest: {
        ...bundle.manifest,
        identities: nextIdentities,
      },
    })
    .where(eq(recordingTrackingBundlesTable.id, bundle.id));
  await db
    .update(claimMatchIdentityBindingsTable)
    .set({ personId: ownerPersonId, updatedAt: new Date() })
    .where(eq(claimMatchIdentityBindingsTable.id, owner.id));
  return { ownerPersonId, claimantPersonId };
}

async function identityBindingsTableExists(): Promise<boolean> {
  try {
    const result = await db.execute(sql`select to_regclass('public.claim_match_identity_bindings') as name`);
    return Boolean((result.rows[0] as { name?: string | null } | undefined)?.name);
  } catch {
    return false;
  }
}

/**
 * Turn the current answer set into the user's one recording binding. This is
 * intentionally called on reads as well as writes: an admin transfer and a
 * bundle replacement must be reflected without waiting for another answer.
 */
export async function syncIdentityBinding(
  userId: number,
  recordingId: number,
  bundle: typeof recordingTrackingBundlesTable.$inferSelect,
  // The two fields a binding is actually made of. This used to be a Pick of
  // the old flow's derived state, which is why it reads like a narrowing --
  // there is nothing left to narrow from.
  derived: {
    identityResolution: ResolvedClaimIdentity | null;
    vouchedFragments: ClaimVouchedFragment[];
  },
  allowNeedsResolutionRecovery = false,
): Promise<ClaimIdentityBindingRow | null> {
  const [existing] = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(and(
      eq(claimMatchIdentityBindingsTable.userId, userId),
      eq(claimMatchIdentityBindingsTable.recordingId, recordingId),
    ));
  if (existing?.state === "needs_resolution" && !allowNeedsResolutionRecovery) {
    return existing;
  }
  const resolution = derived.identityResolution;
  if (!resolution) {
    if (!existing || existing.state === "needs_resolution") return existing ?? null;
    const [released] = await db
      .update(claimMatchIdentityBindingsTable)
      .set({ state: "released", updatedAt: new Date() })
      .where(eq(claimMatchIdentityBindingsTable.id, existing.id))
      .returning();
    return released ?? existing;
  }

  const vouchedFragments = canonicalVouchedFragments(
    derived.vouchedFragments.length > 0 ? derived.vouchedFragments : existing?.vouchedFragments,
  );

  const [owner] = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(and(
      eq(claimMatchIdentityBindingsTable.recordingId, recordingId),
      eq(claimMatchIdentityBindingsTable.personId, resolution.personId),
      eq(claimMatchIdentityBindingsTable.state, "confirmed"),
    ));
  let resolvedPersonId = resolution.personId;
  if (
    owner
    && owner.userId !== userId
    && vouchedFragments.length > 0
    && owner.vouchedFragments.length > 0
    && !vouchedFragmentsOverlap(owner.vouchedFragments, vouchedFragments)
  ) {
    // The database keeps one confirmed binding per (recording, person). When
    // two people vouch for disjoint pieces of an inferred row, split that row
    // into fragment identities first. The unvouched remainder is left as a
    // normal inferred row and remains regroupable.
    const split = await splitDisjointClaimantIdentity(bundle, owner, vouchedFragments);
    resolvedPersonId = split.claimantPersonId;
  }
  const state: ClaimIdentityBindingState = resolution.conflictMoments.length > 0
    ? "pending"
    : owner && owner.userId !== userId && resolvedPersonId === resolution.personId
      ? "disputed"
      : "confirmed";
  const values = {
    userId,
    recordingId,
    personId: resolvedPersonId,
    trackingBundleId: bundle.id,
    bundleFingerprint: typeof bundle.manifest.provenance?.bundleFingerprint === "string"
      ? bundle.manifest.provenance.bundleFingerprint
      : "legacy",
    // Kept only for backwards-compatible reads of old rows. It is not used
    // for protection; vouchedFragments is the lock unit.
    personParts: personPartsForResolution(bundle.manifest, resolution.personId),
    vouchedFragments,
    resolutionMethod: resolution.resolutionMethod,
    supportCount: resolution.supportCount,
    acceptedAnswerCount: resolution.acceptedAnswerCount,
    supportPercent: resolution.supportPercent,
    state,
    resolvedAt: new Date(),
    updatedAt: new Date(),
  };
  try {
    const [saved] = await db
      .insert(claimMatchIdentityBindingsTable)
      .values(values)
      .onConflictDoUpdate({
        target: [claimMatchIdentityBindingsTable.userId, claimMatchIdentityBindingsTable.recordingId],
        set: values,
      })
      .returning();
    return saved ?? existing ?? null;
  } catch (error) {
    // Two claimants can resolve the same person at the same time. The
    // confirmed-person partial index makes only one winner possible; the
    // loser is retained as a visible dispute instead of getting a 500.
    if (!isBindingUniqueViolation(error) || state !== "confirmed") throw error;
    const [saved] = await db
      .insert(claimMatchIdentityBindingsTable)
      .values({ ...values, state: "disputed" })
      .onConflictDoUpdate({
        target: [claimMatchIdentityBindingsTable.userId, claimMatchIdentityBindingsTable.recordingId],
        set: { ...values, state: "disputed" },
      })
      .returning();
    return saved ?? existing ?? null;
  }
}

async function markBindingsNeedsResolution(recordingId: number): Promise<void> {
  try {
    await db
      .update(claimMatchIdentityBindingsTable)
      .set({ state: "needs_resolution", updatedAt: new Date() })
      .where(eq(claimMatchIdentityBindingsTable.recordingId, recordingId));
  } catch (error) {
    // Keep bundle replacement usable while an older development database is
    // waiting for migration 0018. New claim reads still fail explicitly if
    // they require the missing binding table.
    if ((error as { code?: string })?.code !== "42P01") throw error;
    logger.warn({ recordingId }, "Claim identity binding table is not migrated yet");
  }
}

/**
 * Every person who has claimed themselves on this recording, with their
 * numbers.
 *
 * The list is built from identity bindings, which is what a claim is. It used
 * to be built from correction rows -- so a claim made on the chain page, which
 * writes no corrections, was not shown as a player with no stats: it was not
 * shown at all.
 */
router.get("/admin/recordings/:id/player-metrics", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const row = await getRecordingBundle(recordingId);
  if (!row?.bundle?.manifest) {
    res.status(404).json({ error: "Recording or tracking bundle not found" });
    return;
  }
  const [bindings, fullSegments, offPitchRows] = await Promise.all([
    db
      .select()
      .from(claimMatchIdentityBindingsTable)
      .where(and(
        eq(claimMatchIdentityBindingsTable.recordingId, recordingId),
        inArray(claimMatchIdentityBindingsTable.state, ["confirmed", "pending", "disputed"]),
      )),
    readBundleSegments(row.bundle.id),
    db
      .select()
      .from(claimMatchOffPitchSpansTable)
      .where(eq(claimMatchOffPitchSpansTable.recordingId, recordingId)),
  ]);

  const userIds = [...new Set(bindings.map((binding) => binding.userId))];
  const users = userIds.length
    ? await db
      .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
      .from(usersTable)
      .where(inArray(usersTable.id, userIds))
    : [];
  const usersById = new Map(users.map((user) => [user.id, user]));
  const manifest = await manifestWithBundleFingerprint(row.bundle);
  const chainSegments = fullSegments.map((segment) => ({
    tracks: segment.tracks,
    events: segment.events,
  }));
  const offPitchByUser = new Map<number, OffPitchSpan[]>();
  for (const span of offPitchRows) {
    const existing = offPitchByUser.get(span.userId) ?? [];
    existing.push(span);
    offPitchByUser.set(span.userId, existing);
  }

  const players = bindings
    .map((binding) => {
      const identity = manifest.identities?.find((item) => item.id === binding.personId);
      const chain = (identity?.parts ?? []).map((part) => ({ ...part }));
      const offPitch = normaliseOffPitchSpans(
        offPitchByUser.get(binding.userId) ?? [],
        manifest.duration,
      );
      const state = deriveChainClaimState(manifest, chainSegments, chain, {
        offPitch,
        hasOpenQuestion: false,
      });
      const metrics = chainPlayerMetrics(
        manifest,
        fullSegments,
        chainSegments,
        chain,
        state,
        { answeredMoments: chain.length, offPitch },
      );
      const { adminPlayerStats, ...playerStats } = metrics;
      const user = usersById.get(binding.userId);
      return {
        userId: binding.userId,
        displayName: identity?.name ?? user?.name ?? `User ${binding.userId}`,
        email: user?.email ?? "unknown",
        playerStats,
        ...adminPlayerStats,
      };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  res.json(GetAdminRecordingPlayerMetricsResponse.parse({
    recordingId,
    pitchModel: pitchModelSummary(manifest.pitchModel),
    players,
  }));
});


function formatMoment(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

async function disputeResponse(binding: ClaimIdentityBindingRow) {
  const [recordingRow] = await db
    .select({
      recording: recordingsTable,
      fieldName: fieldsTable.name,
    })
    .from(recordingsTable)
    .leftJoin(fieldsTable, eq(fieldsTable.id, recordingsTable.fieldId))
    .where(eq(recordingsTable.id, binding.recordingId));
  const [claimant] = await db
    .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
    .from(usersTable)
    .where(eq(usersTable.id, binding.userId));
  const [owner] = await db
    .select({ id: usersTable.id, name: usersTable.name })
    .from(claimMatchIdentityBindingsTable)
    .innerJoin(usersTable, eq(usersTable.id, claimMatchIdentityBindingsTable.userId))
    .where(and(
      eq(claimMatchIdentityBindingsTable.recordingId, binding.recordingId),
      eq(claimMatchIdentityBindingsTable.personId, binding.personId),
      eq(claimMatchIdentityBindingsTable.state, "confirmed"),
    ));
  return {
    id: binding.id,
    recordingId: binding.recordingId,
    recordingLabel: `${recordingRow?.fieldName ?? "Match"} · ${recordingRow?.recording.court ?? ""}`.trim(),
    claimantUserId: binding.userId,
    claimantName: claimant?.name ?? `User ${binding.userId}`,
    claimantEmail: claimant?.email ?? "",
    personId: binding.personId,
    resolutionMethod: binding.resolutionMethod,
    supportCount: binding.supportCount,
    acceptedAnswerCount: binding.acceptedAnswerCount,
    supportPercent: binding.supportPercent,
    state: binding.state,
    currentOwnerUserId: owner?.id ?? null,
    currentOwnerName: owner?.name ?? null,
    createdAt: binding.createdAt.toISOString(),
    updatedAt: binding.updatedAt.toISOString(),
  };
}

router.get("/admin/claim-match/disputes", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const rows = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(inArray(claimMatchIdentityBindingsTable.state, ["disputed", "pending"]))
    .orderBy(desc(claimMatchIdentityBindingsTable.createdAt));
  res.json(await Promise.all(rows.map(disputeResponse)));
});

router.patch("/admin/claim-match/disputes/:id", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const disputeId = parseId(req.params.id);
  const parsed = z.object({ winnerUserId: z.number().int().positive() }).safeParse(req.body);
  if (!disputeId || !parsed.success) {
    res.status(400).json({ error: "A valid winnerUserId is required" });
    return;
  }
  const [dispute] = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(eq(claimMatchIdentityBindingsTable.id, disputeId));
  if (!dispute || dispute.state !== "disputed") {
    res.status(404).json({ error: "Dispute not found" });
    return;
  }
  const [owner] = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(and(
      eq(claimMatchIdentityBindingsTable.recordingId, dispute.recordingId),
      eq(claimMatchIdentityBindingsTable.personId, dispute.personId),
      eq(claimMatchIdentityBindingsTable.state, "confirmed"),
    ));
  if (parsed.data.winnerUserId !== dispute.userId && parsed.data.winnerUserId !== owner?.userId) {
    res.status(400).json({ error: "Winner must be the claimant or current owner" });
    return;
  }
  await db.transaction(async (tx) => {
    await tx
      .update(claimMatchIdentityBindingsTable)
      .set({ state: "rejected", updatedAt: new Date() })
      .where(and(
        eq(claimMatchIdentityBindingsTable.recordingId, dispute.recordingId),
        eq(claimMatchIdentityBindingsTable.personId, dispute.personId),
        eq(claimMatchIdentityBindingsTable.state, "disputed"),
      ));
    if (owner && owner.userId !== parsed.data.winnerUserId) {
      await tx
        .update(claimMatchIdentityBindingsTable)
        .set({ state: "released", updatedAt: new Date() })
        .where(eq(claimMatchIdentityBindingsTable.id, owner.id));
    }
    await tx
      .update(claimMatchIdentityBindingsTable)
      .set({ state: "confirmed", updatedAt: new Date() })
      .where(eq(claimMatchIdentityBindingsTable.id, parsed.data.winnerUserId === dispute.userId ? dispute.id : owner!.id));
  });
  const [updated] = await db
    .select()
    .from(claimMatchIdentityBindingsTable)
    .where(eq(claimMatchIdentityBindingsTable.id, parsed.data.winnerUserId === dispute.userId ? dispute.id : owner!.id));
  res.json(await disputeResponse(updated ?? dispute));
});

router.get("/admin/recordings/:id/claim-match/bindings", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const bindings = await db
    .select({
      binding: claimMatchIdentityBindingsTable,
      claimantName: usersTable.name,
    })
    .from(claimMatchIdentityBindingsTable)
    .innerJoin(usersTable, eq(usersTable.id, claimMatchIdentityBindingsTable.userId))
    .where(eq(claimMatchIdentityBindingsTable.recordingId, recordingId));
  res.json(bindings.map(({ binding, claimantName }) => ({
    ...toIdentityBinding(binding),
    claimantName: claimantName ?? `User ${binding.userId}`,
    claimedAt: binding.createdAt.toISOString(),
  })));
});

/**
 * Explicit escape hatch for an administrator. Releasing a binding clears its
 * fragment locks, allowing the next identity-map save to regroup those source
 * frames normally. It does not delete the claimant's answers or audit row.
 */
router.post("/admin/claim-match/bindings/:id/release", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const bindingId = parseId(req.params.id);
  if (!bindingId) {
    res.status(400).json({ error: "Invalid binding id" });
    return;
  }
  const [released] = await db
    .update(claimMatchIdentityBindingsTable)
    .set({
      state: "released",
      vouchedFragments: [],
      updatedAt: new Date(),
    })
    .where(eq(claimMatchIdentityBindingsTable.id, bindingId))
    .returning();
  if (!released) {
    res.status(404).json({ error: "Identity binding not found" });
    return;
  }
  res.json(toIdentityBinding(released));
});

/**
 * The bundle a claim page or the identity board works from.
 *
 * It used to carry a derived claim state as well -- coverage, vouched
 * fragments, anchor counts, earned clips -- computed on every read from the
 * correction rows. Nothing consumed it: the claim page derives its own state
 * from the chain endpoints and the board reads only the map. So this is now
 * what it says it is, the manifest and the recording.
 */
router.get("/recordings/:id/claim-match", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchParams.safeParse({ id: recordingIdFromRequest(req.params.id) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const row = access.row;
  if (!row?.bundle?.manifest) {
    res.status(404).json({ error: "No tracking bundle has been uploaded for this recording", code: "tracking_bundle_missing" });
    return;
  }
  const storedOffPitchSpans = await getClaimOffPitchSpans(userId, params.data.id);
  const manifest = await manifestWithBundleFingerprint(row.bundle);
  const offPitchSpans = normaliseOffPitchSpans(storedOffPitchSpans, manifest.duration);

  res.json(GetClaimMatchResponse.parse({
    identitiesFingerprint: identitiesFingerprint(manifest.identities),
    recording: await toRecording(row.recording, row.fieldName ?? null),
    // Bundles uploaded before videoStartSeconds existed have no value for it.
    // Default to 0 rather than failing the response, but that default is a
    // guess and it is almost always wrong on a recording longer than the
    // tracked window.
    manifest: { ...manifestForClient(manifest), videoStartSeconds: manifest.videoStartSeconds ?? 0 },
    offPitchSpans: storedOffPitchSpans.map(toOffPitchSpan),
    offPitchSeconds: offPitchSpans.reduce(
      (sum, span) => sum + Math.max(0, span.toSeconds - span.fromSeconds),
      0,
    ),
  }));
});

/**
 * Tracking files are fetched by segment index, so their URL stays the same
 * when a recording is re-analysed. They used to be cached for up to a day,
 * and a browser kept drawing the old tracking over the new analysis. Now
 * every read revalidates: the ETag names the stored object (a re-analysis
 * always writes new object paths), and a match is a 304 that never reads
 * storage, so revalidating costs one small round trip.
 */
const TRACKING_FILE_CACHE_CONTROL = "private, no-cache";

function strongEtag(...parts: Array<string | number>): string {
  return `"${createHash("sha256").update(parts.map(String).join("\u0000")).digest("base64url").slice(0, 43)}"`;
}

function ifNoneMatchHits(req: Request, etag: string): boolean {
  const header = req.headers["if-none-match"];
  if (!header) return false;
  return String(header).split(",").map((tag) => tag.trim())
    .some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag);
}

function notModified(req: Request, res: Response, etag: string): boolean {
  res.setHeader("Cache-Control", TRACKING_FILE_CACHE_CONTROL);
  res.setHeader("ETag", etag);
  if (!ifNoneMatchHits(req, etag)) return false;
  res.status(304).end();
  return true;
}

/** One stored gzip tracking object, revalidated by its object path. */
async function sendTrackingObject(
  req: Request,
  res: Response,
  bundleId: number,
  objectPath: string,
  notFound: string,
): Promise<void> {
  const etag = strongEtag("claim-object", bundleId, objectPath);
  if (ifNoneMatchHits(req, etag)) {
    notModified(req, res, etag);
    return;
  }
  let compressed: Buffer;
  try {
    compressed = await readCompressedClaimSegment(objectPath);
  } catch {
    res.status(404).json({ error: notFound });
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Cache-Control", TRACKING_FILE_CACHE_CONTROL);
  res.setHeader("ETag", etag);
  res.setHeader("Content-Length", String(compressed.byteLength));
  res.status(200).send(compressed);
}

router.get("/recordings/:id/claim-match/segments/:segmentIndex", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchSegmentParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
    segmentIndex: Number.parseInt(Array.isArray(req.params.segmentIndex) ? req.params.segmentIndex[0] : req.params.segmentIndex, 10),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const row = access.row;
  if (!row?.bundle?.manifest) {
    res.status(404).json({ error: "No tracking bundle has been uploaded for this recording", code: "tracking_bundle_missing" });
    return;
  }
  const manifestSegment = row.bundle.manifest.segments.find((segment) => segment.index === params.data.segmentIndex);
  if (!manifestSegment) {
    res.status(404).json({ error: "Tracking segment not found" });
    return;
  }
  await sendTrackingObject(req, res, row.bundle.id, manifestSegment.objectPath, "Tracking segment not found");
});

export function validateUploadBundle(upload: UploadBundle): string | null {
  const { manifest, segments } = upload;
  if (manifest.segmentCount !== segments.length || manifest.segments.length !== segments.length) {
    return "Manifest segment count does not match the uploaded files";
  }
  const ranges = [...manifest.segments].sort((a, b) => a.index - b.index);
  for (let index = 0; index < ranges.length; index++) {
    const range = ranges[index];
    const segment = segments[index];
    if (range.index !== index || segment.segmentIndex !== index) return "Segment indexes must be sequential starting at zero";
    if (range.startFrame !== segment.startFrame || range.endFrame !== segment.endFrame) return `Segment ${index + 1} frame range does not match its file`;
    if (index === 0 && range.startFrame !== 0) return "The first segment must start at frame 0";
    if (index > 0 && range.startFrame !== ranges[index - 1].endFrame + 1) return "Segment frame ranges must be continuous with no gaps";
    if (range.endFrame < range.startFrame || range.endSeconds < range.startSeconds) return "Segment ranges must have a positive length";
    const ids = new Set(segment.tracks.map((track) => track.id));
    if (segment.crossings.some((crossing) => !ids.has(crossing.trackId) || !ids.has(crossing.otherTrackId))) {
      return `Segment ${index + 1} contains a crossing for a track that is not in that segment`;
    }
  }
  if (ranges.at(-1)?.endFrame !== manifest.frameCount - 1) return "Segment frame coverage must end at the manifest frame count";
  return null;
}

async function cleanupClaimObjects(paths: Iterable<string>, context: string): Promise<void> {
  const uniquePaths = [...new Set(paths)].filter(Boolean);
  if (uniquePaths.length === 0) return;
  const results = await Promise.allSettled(uniquePaths.map((path) => deleteClaimSegment(path)));
  const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed.length > 0) {
    logger.warn({ count: failed.length, context }, "Some Claim Match bundle objects could not be cleaned up");
  }
}

/**
 * Which match window a newly uploaded bundle keeps.
 *
 * The new bundle's own (detector) window wins: it was measured on the
 * tracking being stored, and a replacement is treated as new tracking
 * everywhere else too. Only when the new bundle carries none is an ADMIN
 * window from the bundle it replaces carried over -- an admin's "this match
 * starts at 24:20" is a fact about the footage, which a re-run of the tracker
 * does not change, and dropping it silently would put the previous group's
 * game back into everyone's numbers. A detector window from the old bundle is
 * not carried: the new run had the chance to detect one and did not.
 * Either way the window is refitted to the new duration, and dropped when it
 * no longer fits (it starts after the new footage ends).
 */
export function matchWindowForReplacement(
  uploaded: unknown,
  previous: unknown,
  duration: number,
): StoredMatchWindow | null {
  const kept = parseStoredMatchWindow(previous, "detector");
  if (kept?.source === "admin") return fitMatchWindow(kept, duration);
  const fromUpload = fitMatchWindow(parseStoredMatchWindow(uploaded, "detector"), duration);
  return fromUpload ? { ...fromUpload, source: "detector" } : null;
}

export async function storeUploadBundle(recordingId: number, adminId: number, upload: UploadBundle) {
  const validationError = validateUploadBundle(upload);
  if (validationError) throw new Error(validationError);
  const [previousBundle] = await db
    .select({ id: recordingTrackingBundlesTable.id, manifest: recordingTrackingBundlesTable.manifest })
    .from(recordingTrackingBundlesTable)
    .where(eq(recordingTrackingBundlesTable.recordingId, recordingId));
  const previousObjectPaths = previousBundle?.manifest.segments.flatMap((segment) => [
    segment.objectPath,
    ...(segment.spritesPath ? [segment.spritesPath] : []),
    ...(segment.ballPath ? [segment.ballPath] : []),
    ...(segment.peoplePath ? [segment.peoplePath] : []),
    ...(segment.jerseyPath ? [segment.jerseyPath] : []),
  ]) ?? [];
  if (previousBundle?.manifest.matchRosterPath) {
    previousObjectPaths.push(previousBundle.manifest.matchRosterPath);
  }
  const storedSegments: Array<{
    segment: TrackingSegmentPayload;
    objectPath: string;
    compressedBytes: number;
  }> = [];
  const spritePaths: Record<number, string> = {};
  const ballPaths: Record<number, string> = {};
  const peoplePaths: Record<number, string> = {};
  const jerseyPaths: Record<number, string> = {};
  let matchRosterPath: string | undefined;
  try {
    for (const segment of upload.segments) {
      const stored = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.segmentIndex}.json.gz`, segment);
      storedSegments.push({ segment, ...stored });
      const strips = upload.sprites?.[segment.segmentIndex];
      if (strips) {
        const storedSprites = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.segmentIndex}-sprites.json.gz`, strips);
        spritePaths[segment.segmentIndex] = storedSprites.objectPath;
      }
      const ballData = upload.ball?.[segment.segmentIndex];
      if (ballData) {
        const storedBall = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.segmentIndex}-ball.json.gz`, ballData);
        ballPaths[segment.segmentIndex] = storedBall.objectPath;
      }
      const peopleData = upload.people?.[segment.segmentIndex];
      if (peopleData) {
        const storedPeople = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.segmentIndex}-people.json.gz`, peopleData);
        peoplePaths[segment.segmentIndex] = storedPeople.objectPath;
      }
      const jerseyData = upload.jersey?.[segment.segmentIndex];
      if (jerseyData) {
        const storedJersey = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.segmentIndex}-jersey.json.gz`, jerseyData);
        jerseyPaths[segment.segmentIndex] = storedJersey.objectPath;
      }
    }
    if (upload.matchRoster) {
      const storedRoster = await writeClaimSegment(
        `${recordingId}/${randomUUID()}-match-roster.json.gz`,
        upload.matchRoster,
      );
      matchRosterPath = storedRoster.objectPath;
    }
    const bundleFingerprint = trackingBundleFingerprint(upload.manifest, upload.segments);
    let matchWindow = matchWindowForReplacement(
      upload.manifest.provenance?.matchWindow,
      previousBundle?.manifest.provenance?.matchWindow,
      upload.manifest.duration,
    );
    if (!matchWindow) {
      const phasesBlock = upload.manifest.provenance?.phases as { phases?: Array<{ kind: string; start: number; end: number }> } | undefined;
      matchWindow = detectMatchWindow({
        duration: upload.manifest.duration,
        inPlay: upload.segments.flatMap((segment) => (segment.inPlaySpans ?? []).map((span) => [span.start, span.end] as [number, number])),
        phases: phasesBlock?.phases,
      });
    }
    const { matchWindow: _uploadedWindow, ...uploadedProvenance } = upload.manifest.provenance ?? {};
    const manifest: TrackingManifest = {
      ...upload.manifest,
      // A coach's split of the training survives a re-run of the analysis.
      ...(previousBundle?.manifest.trainingEdits ? { trainingEdits: previousBundle.manifest.trainingEdits } : {}),
       provenance: {
         ...uploadedProvenance,
         ...(matchWindow ? { matchWindow } : {}),
         bundleFingerprint,
         identityMapBundleFingerprint: undefined,
       },
      summary: summarizeTrackingSegments(upload.segments),
      ...(upload.matchRoster
        ? {
            matchRosterPath,
            matchRosterSummary: summarizeMatchRoster(upload.matchRoster),
          }
        : {}),
      videoStartSeconds: Math.max(0, upload.manifest.videoStartSeconds ?? 0),
      segmentCount: storedSegments.length,
      segments: storedSegments.map(({ segment, objectPath }) => ({
        index: segment.segmentIndex,
        name: segment.name,
        startFrame: segment.startFrame,
        endFrame: segment.endFrame,
        startSeconds: segment.startSeconds,
        endSeconds: segment.endSeconds,
        objectPath,
        ...(spritePaths[segment.segmentIndex] ? { spritesPath: spritePaths[segment.segmentIndex] } : {}),
        ...(ballPaths[segment.segmentIndex] ? { ballPath: ballPaths[segment.segmentIndex] } : {}),
        ...(peoplePaths[segment.segmentIndex] ? { peoplePath: peoplePaths[segment.segmentIndex] } : {}),
        ...(jerseyPaths[segment.segmentIndex] ? { jerseyPath: jerseyPaths[segment.segmentIndex] } : {}),
      })),
    };
    const bindingsTableExists = await identityBindingsTableExists();
    const [saved] = await db.transaction(async (tx) => {
      const [bundle] = await tx
        .insert(recordingTrackingBundlesTable)
        .values({ recordingId, manifest, uploadedBy: adminId })
        .onConflictDoUpdate({
          target: recordingTrackingBundlesTable.recordingId,
          set: { manifest, uploadedBy: adminId, updatedAt: new Date() },
        })
        .returning();
      await tx.delete(recordingTrackingSegmentsTable).where(eq(recordingTrackingSegmentsTable.bundleId, bundle.id));
      await tx.insert(recordingTrackingSegmentsTable).values(storedSegments.map(({ segment, objectPath, compressedBytes }) => ({
        bundleId: bundle.id,
        segmentIndex: segment.segmentIndex,
        name: segment.name,
        startFrame: segment.startFrame,
        endFrame: segment.endFrame,
        startSeconds: segment.startSeconds,
        endSeconds: segment.endSeconds,
        objectPath,
        compressedBytes,
        trackCount: segment.tracks.length,
        crossingCount: segment.crossings.length,
      })));
      if (bindingsTableExists) {
        await tx
          .update(claimMatchIdentityBindingsTable)
          .set({ state: "needs_resolution", updatedAt: new Date() })
          .where(eq(claimMatchIdentityBindingsTable.recordingId, recordingId));
      } else {
        logger.warn({ recordingId }, "Claim identity binding table is not migrated yet");
      }
      // Track IDs are bundle-relative. A completed progress row from the
      // previous bundle cannot be carried across replacement, otherwise the
      // sticky-completion rule would bypass fresh identity review.
      await tx
        .update(claimMatchProgressTable)
        .set({
          completed: false,
          stage: "picker",
          clipsUnlocked: 0,
          earnedClips: [],
          updatedAt: new Date(),
        })
        .where(eq(claimMatchProgressTable.recordingId, recordingId));
      return [bundle];
    });
    if (previousBundle?.manifest.pitchModel || manifest.pitchModel) {
      const previousModel = previousBundle?.manifest.pitchModel;
      const nextModel = manifest.pitchModel;
      logger.info({
        recordingId,
        adminId,
        previousCalibrationId: previousModel?.calibrationId ?? null,
        nextCalibrationId: nextModel?.calibrationId ?? null,
        previousFittedAt: previousModel?.fittedAt ?? null,
        nextFittedAt: nextModel?.fittedAt ?? null,
        action: previousModel && nextModel ? "replace" : nextModel ? "attach" : "remove",
      }, "Tracking bundle pitch model changed during bundle upload");
    }
    playCache.delete(recordingId);
    await cleanupClaimObjects(previousObjectPaths, "successful replacement");
    return {
      recordingId,
      label: manifest.label,
      duration: manifest.duration,
      trackCount: storedSegments.reduce((sum, item) => sum + item.segment.tracks.length, 0),
      crossingCount: storedSegments.reduce((sum, item) => sum + item.segment.crossings.length, 0),
      segmentCount: storedSegments.length,
      frameCoverage: `0-${manifest.frameCount - 1} (${manifest.frameCount} frames)`,
      videoStartSeconds: manifest.videoStartSeconds,
      segmentRanges: manifest.segments,
      matchRosterSummary: manifest.matchRosterSummary ?? null,
      pitchModel: pitchModelSummary(manifest.pitchModel),
      uploadedAt: saved.updatedAt.toISOString(),
    };
  } catch (error) {
    const newObjectPaths = [
      ...storedSegments.map((segment) => segment.objectPath),
      ...Object.values(spritePaths),
      ...Object.values(ballPaths),
      ...Object.values(peoplePaths),
      ...Object.values(jerseyPaths),
      ...(matchRosterPath ? [matchRosterPath] : []),
    ];
    await cleanupClaimObjects(newObjectPaths, "failed replacement");
    throw error;
  }
}

/**
 * PUT /admin/recordings/:id/tracking-bundle/extras  (multipart "bundle": a zip)
 *
 * Attach sprites/, ball/, people/ and jersey/<segment>.json to a bundle that is
 * already stored, without touching its tracks. Re-uploading the whole bundle
 * would do the same job but also reset every claim on the recording (a
 * replacement is treated as new tracking, deliberately). Extras never change
 * a track, so they never change the fingerprint and never cost a claim.
 * Segments are matched by name; a zip may carry any subset of them.
 */
router.put("/admin/recordings/:id/tracking-bundle/extras", bundleUploadSingle, async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const buffer = req.file?.buffer;
  if (!buffer?.byteLength) {
    res.status(400).json({ error: "Attach a ZIP file as 'bundle'" });
    return;
  }
  const [existing] = await db
    .select({ id: recordingTrackingBundlesTable.id, manifest: recordingTrackingBundlesTable.manifest })
    .from(recordingTrackingBundlesTable)
    .where(eq(recordingTrackingBundlesTable.recordingId, recordingId));
  if (!existing) {
    res.status(404).json({ error: "Tracking bundle not found. Upload the bundle first." });
    return;
  }
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipBundleEntries(buffer);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Not a readable ZIP" });
    return;
  }
  const written: string[] = [];
  const replaced: string[] = [];
  const report: Array<{ name: string; sprites: boolean; ball: boolean; people: boolean; jersey: boolean }> = [];
  try {
    const segments = [];
    for (const segment of existing.manifest.segments) {
      const next = { ...segment };
      const line = { name: segment.name, sprites: false, ball: false, people: false, jersey: false };
      const spriteBytes = entries[`sprites/${segment.name}.json`];
      if (spriteBytes) {
        const raw = JSON.parse(strFromU8(spriteBytes)) as Record<string, unknown>;
        const stored = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.index}-sprites.json.gz`, namespaceSprites(raw, segment.index, segment.startFrame));
        written.push(stored.objectPath);
        if (segment.spritesPath) replaced.push(segment.spritesPath);
        next.spritesPath = stored.objectPath;
        line.sprites = true;
      }
      const ballBytes = entries[`ball/${segment.name}.json`];
      if (ballBytes) {
        const parsed = parseBallSidecar(
          JSON.parse(strFromU8(ballBytes)),
          segment.index,
          segment.frameRate ?? existing.manifest.frameRate,
        );
        if (parsed) {
          const stored = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.index}-ball.json.gz`, parsed);
          written.push(stored.objectPath);
          if (segment.ballPath) replaced.push(segment.ballPath);
          next.ballPath = stored.objectPath;
          line.ball = true;
        }
      }
      const peopleBytes = entries[`people/${segment.name}.json`];
      if (peopleBytes) {
        const parsed = parsePeopleSidecar(JSON.parse(strFromU8(peopleBytes)), segment.index);
        if (parsed) {
          const stored = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.index}-people.json.gz`, parsed);
          written.push(stored.objectPath);
          if (segment.peoplePath) replaced.push(segment.peoplePath);
          next.peoplePath = stored.objectPath;
          line.people = true;
        }
      }
      const jerseyBytes = entries[`jersey/${segment.name}.json`];
      if (jerseyBytes) {
        const parsed = parseJerseySidecar(JSON.parse(strFromU8(jerseyBytes)), segment.index, segment.startFrame);
        if (parsed) {
          const stored = await writeClaimSegment(`${recordingId}/${randomUUID()}-${segment.index}-jersey.json.gz`, parsed);
          written.push(stored.objectPath);
          if (segment.jerseyPath) replaced.push(segment.jerseyPath);
          next.jerseyPath = stored.objectPath;
          line.jersey = true;
        }
      }
      segments.push(next);
      report.push(line);
    }
    if (!report.some((line) => line.sprites || line.ball || line.people || line.jersey)) {
      res.status(400).json({ error: "The ZIP carried no sprites/, ball/, people/ or jersey/<segment>.json for this bundle's segments" });
      return;
    }
    const manifest: TrackingManifest = { ...existing.manifest, segments };
    await db
      .update(recordingTrackingBundlesTable)
      .set({ manifest, updatedAt: new Date(), uploadedBy: adminId })
      .where(eq(recordingTrackingBundlesTable.id, existing.id));
    playCache.delete(recordingId);
  } catch (error) {
    await cleanupClaimObjects(written, "failed extras attach");
    logger.error({ recordingId, err: error }, "Could not attach bundle extras");
    res.status(500).json({ error: "Could not attach the extras. The bundle was kept as it was." });
    return;
  }
  await cleanupClaimObjects(replaced, "extras replaced");
  res.json({ recordingId, segments: report });
});

/**
 * GET /recordings/:id/claim-match/ball/:segmentIndex
 * The segment's ball data (raw touches, 4 Hz ball path, kit colours), for the
 * map from above. The resolved touches and passes come from
 * /claim-match/game/play instead.
 */
router.get("/recordings/:id/claim-match/ball/:segmentIndex", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchSegmentParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
    segmentIndex: Number.parseInt(Array.isArray(req.params.segmentIndex) ? req.params.segmentIndex[0] : req.params.segmentIndex, 10),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const manifestSegment = access.row?.bundle?.manifest?.segments.find((segment) => segment.index === params.data.segmentIndex);
  if (!manifestSegment?.ballPath) {
    res.status(404).json({ error: "No ball data for this segment" });
    return;
  }
  await sendTrackingObject(req, res, access.row!.bundle!.id, manifestSegment.ballPath, "Ball data not found");
});

/** GET /recordings/:id/claim-match/people/:segmentIndex -- the pipeline's grouping of this segment. */
router.get("/recordings/:id/claim-match/people/:segmentIndex", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchSegmentParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
    segmentIndex: Number.parseInt(Array.isArray(req.params.segmentIndex) ? req.params.segmentIndex[0] : req.params.segmentIndex, 10),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const manifestSegment = access.row?.bundle?.manifest?.segments.find((segment) => segment.index === params.data.segmentIndex);
  if (!manifestSegment?.peoplePath) {
    res.status(404).json({ error: "No grouping for this segment" });
    return;
  }
  await sendTrackingObject(req, res, access.row!.bundle!.id, manifestSegment.peoplePath, "Grouping not found");
});

function sampleRosterParts<T>(items: T[], maximum: number): T[] {
  if (items.length <= maximum) return items;
  if (maximum <= 1) return items.length ? [items[0]] : [];
  return Array.from({ length: maximum }, (_, index) => (
    items[Math.round(index * (items.length - 1) / (maximum - 1))]
  ));
}

export async function rosterPlayersWithPhotos(
  manifest: TrackingManifest,
  roster: MatchRoster,
) {
  const samplesByPlayer = roster.players.map((player) => sampleRosterParts(player.parts, 3));
  const candidateSegmentIndexes = [...new Set(samplesByPlayer.flatMap((parts) => parts.map((part) => part.segmentIndex)))]
    .sort((a, b) => a - b);
  const previewSegmentIndexes = new Set(sampleRosterParts(candidateSegmentIndexes, 24));
  const spriteData = new Map<number, Record<string, unknown>>();
  const jerseyTracksBySegment = new Map<number, JerseySidecar["tracks"]>();
  const unavailableJerseySegments = new Set<number>();
  const segmentByIndex = new Map(manifest.segments.map((segment) => [segment.index, segment]));
  const rosterSegmentIndexes = [...new Set(roster.players.flatMap((player) => (
    player.parts.map((part) => part.segmentIndex)
  )))];

  await Promise.all([...previewSegmentIndexes].map(async (index) => {
    const segment = segmentByIndex.get(index);
    if (!segment?.spritesPath) return;
    try {
      const bytes = await readClaimSegment(segment.spritesPath);
      spriteData.set(index, asRecord(JSON.parse(bytes.toString("utf8"))));
    } catch {
      // A missing preview strip should not hide an otherwise valid roster.
    }
  }));

  await Promise.all(rosterSegmentIndexes.map(async (index) => {
    const segment = segmentByIndex.get(index);
    if (!segment?.jerseyPath) {
      unavailableJerseySegments.add(index);
      return;
    }
    try {
      const bytes = await readClaimSegment(segment.jerseyPath);
      const sidecar = parseJerseySidecar(JSON.parse(bytes.toString("utf8")), index, segment.startFrame);
      if (sidecar) jerseyTracksBySegment.set(index, sidecar.tracks);
      else unavailableJerseySegments.add(index);
    } catch {
      // Jersey reads are a hint; missing or malformed data must not hide the roster.
      unavailableJerseySegments.add(index);
    }
  }));

  return roster.players.map((player, playerIndex) => {
    const allJerseyFilesAvailable = player.parts.every((part) => (
      !unavailableJerseySegments.has(part.segmentIndex)
    ));
    const jerseyReads = player.parts.flatMap((part) => {
      const reading = jerseyTracksBySegment.get(part.segmentIndex)?.[part.trackId];
      return reading ? [{ number: reading.number, seenFrames: reading.seenFrames }] : [];
    });
    const photos = samplesByPlayer[playerIndex]
      .filter((part) => previewSegmentIndexes.has(part.segmentIndex))
      .flatMap((part) => {
        const strips = spriteData.get(part.segmentIndex)?.[part.trackId];
        if (!Array.isArray(strips)) return [];
        const candidates = strips
          .map((value) => asRecord(value))
          .filter((value) => (
            typeof value.j === "string"
            && typeof value.f === "number"
            && Number.isFinite(value.f)
            && value.f >= part.fromFrame
            && value.f <= part.toFrame
          ));
        if (!candidates.length) return [];
        const targetFrame = (part.fromFrame + part.toFrame) / 2;
        const photo = candidates.reduce((best, candidate) => (
          Math.abs((candidate.f as number) - targetFrame) < Math.abs((best.f as number) - targetFrame)
            ? candidate
            : best
        ));
        return [{
          trackId: part.trackId,
          segmentIndex: part.segmentIndex,
          frame: photo.f as number,
          jpeg: photo.j as string,
        }];
      });
    return {
      ...player,
      number: player.numberDropped
        ? null
        : allJerseyFilesAvailable
          ? voteMatchRosterShirtNumber(player.number, jerseyReads, player.numberCandidate ?? null)
          : player.number,
      ...(player.numberDropped ? { numberCandidate: null } : {}),
      photos,
    };
  });
}

/**
 * The roster the claim flow offers, without the tracks that lie entirely
 * outside the recording's match window (another group's game running over).
 * A track straddling the window's edge stays: the person in it is playing
 * this match too. A player left with no tracks is not offered at all.
 */
export function rosterInsideMatchWindow(roster: MatchRoster, manifest: TrackingManifest): MatchRoster {
  if (!readMatchWindow(manifest)) return roster;
  return {
    ...roster,
    players: roster.players
      .map((player) => ({
        ...player,
        parts: player.parts.filter((part) => framesTouchMatchWindow(part.fromFrame, part.toFrame, manifest, part.segmentIndex)),
      }))
      .filter((player) => player.parts.length > 0),
  };
}

/** GET /recordings/:id/claim-match/roster -- match-wide roster and a few existing crop samples. */
router.get("/recordings/:id/claim-match/roster", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchRosterParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const manifest = access.row?.bundle?.manifest;
  if (!manifest?.matchRosterPath) {
    res.status(404).json({ error: "No match roster for this recording" });
    return;
  }
  try {
    const bytes = await readClaimSegment(manifest.matchRosterPath);
    const roster = rosterInsideMatchWindow(JSON.parse(bytes.toString("utf8")) as MatchRoster, manifest);
    const response = GetClaimMatchRosterResponse.parse({
      players: await rosterPlayersWithPhotos(manifest, roster),
    });
    // Built from the manifest and several stored files: the ETag is the body's.
    if (notModified(req, res, strongEtag("claim-roster", JSON.stringify(response)))) return;
    res.json(response);
  } catch {
    res.status(404).json({ error: "Match roster not found" });
  }
});

/** GET /recordings/:id/claim-match/jersey/:segmentIndex -- shirt readings for one segment. */
router.get("/recordings/:id/claim-match/jersey/:segmentIndex", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchSegmentParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
    segmentIndex: Number.parseInt(Array.isArray(req.params.segmentIndex) ? req.params.segmentIndex[0] : req.params.segmentIndex, 10),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  const manifestSegment = access.row?.bundle?.manifest?.segments.find((segment) => segment.index === params.data.segmentIndex);
  if (!manifestSegment?.jerseyPath) {
    res.status(404).json({ error: "No jersey data for this segment" });
    return;
  }
  await sendTrackingObject(req, res, access.row!.bundle!.id, manifestSegment.jerseyPath, "Jersey data not found");
});

/**
 * The only thing left to correct on a stored bundle is where its tracking
 * starts in the video.
 *
 * It used to accept a pitch model too. That model now belongs to the camera
 * (routes/cameras.ts) and is attached at read time, so one stored here would
 * be overwritten on the way out -- an edit that looks like it worked and
 * changes nothing.
 */
router.patch("/admin/recordings/:id/tracking-bundle", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const body = UpdateTrackingBundleBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  if (Object.prototype.hasOwnProperty.call(req.body, "pitchModel")) {
    res.status(400).json({
      error: "A pitch model belongs to the camera, not to one recording. Upload it at /admin/cameras/{cameraId}/pitch-model.",
    });
    return;
  }
  if (body.data.videoStartSeconds === undefined) {
    res.status(400).json({ error: "Provide videoStartSeconds" });
    return;
  }
  const [existing] = await db
    .select({ id: recordingTrackingBundlesTable.id, manifest: recordingTrackingBundlesTable.manifest })
    .from(recordingTrackingBundlesTable)
    .where(eq(recordingTrackingBundlesTable.recordingId, recordingId));
  if (!existing) {
    res.status(404).json({ error: "Tracking bundle not found" });
    return;
  }
  const manifest: TrackingManifest = {
    ...existing.manifest,
    videoStartSeconds: body.data.videoStartSeconds,
  };
  const [saved] = await db
    .update(recordingTrackingBundlesTable)
    .set({ manifest, updatedAt: new Date(), uploadedBy: adminId })
    .where(eq(recordingTrackingBundlesTable.id, existing.id))
    .returning({ updatedAt: recordingTrackingBundlesTable.updatedAt });
  res.json(UpdateTrackingBundleResponse.parse({
    recordingId,
    videoStartSeconds: manifest.videoStartSeconds ?? 0,
    pitchModel: null,
    updatedAt: saved?.updatedAt?.toISOString() ?? new Date().toISOString(),
  }));
});

router.put("/admin/recordings/:id/tracking-bundle", bundleUploadSingle, async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const [recording] = await db
    .select({ id: recordingsTable.id })
    .from(recordingsTable)
    .where(eq(recordingsTable.id, recordingId));
  if (!recording) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }
  const parsedZip = req.file?.buffer ? parseZipBundleDetailed(req.file.buffer) : null;
  const parsedBody = parsedZip ? null : parseUploadedBundleDetailed(req.body);
  const upload = parsedZip?.upload ?? parsedBody?.upload ?? null;

  // Where the tracked window starts inside the video is a property of THIS
  // pairing of bundle and recording, not of the bundle - the same tracking can
  // be attached to a differently-trimmed video. So an explicit form field wins
  // over whatever the bundle happened to carry. Getting this wrong does not
  // fail loudly: it draws every box against footage from another part of the
  // match, which looks like broken tracking rather than a wrong number.
  const overrideStart = firstNumber(
    (req.body as UnknownRecord | undefined)?.videoStartSeconds,
  );
  if (upload && overrideStart !== undefined) {
    upload.manifest.videoStartSeconds = Math.max(0, overrideStart);
  }
  if (!upload) {
    res.status(400).json({
      error: parsedZip?.error ?? parsedBody?.error ?? "Invalid tracking bundle. Include manifest metadata and segment tracking data.",
    });
    return;
  }
  const validationError = validateUploadBundle(upload);
  if (validationError) {
    res.status(400).json({ error: validationError });
    return;
  }
  try {
    const stored = await storeUploadBundle(recordingId, adminId, upload);
    await invalidateMatchStatsCacheForRecording(recordingId);
    queueMatchStatsCacheForRecording(recordingId);
    res.json(stored);
  } catch (error) {
    logger.error({ recordingId, err: error }, "Could not persist Claim Match tracking bundle");
    res.status(500).json({ error: "Could not save the tracking bundle. The previous bundle was kept." });
  }
});

/**
 * GET /recordings/:id/claim-match/sprites/:segmentIndex
 * Crop strips for the identity board, one object per segment. Only present
 * when the bundle zip carried sprites/<segment>.json.
 */
router.get("/recordings/:id/claim-match/sprites/:segmentIndex", async (req, res): Promise<void> => {
  const userId = await requireAccountUser(req);
  if (!userId) {
    unauthenticatedResponse(res, req, "Authenticated account required");
    return;
  }
  const params = GetClaimMatchSegmentParams.safeParse({
    id: recordingIdFromRequest(req.params.id),
    segmentIndex: Number.parseInt(Array.isArray(req.params.segmentIndex) ? req.params.segmentIndex[0] : req.params.segmentIndex, 10),
  });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const access = await getClaimMatchBundleForRequest(req, params.data.id);
  if (access.error) {
    res.status(404).json({ error: access.error ?? "Recording not found", code: access.code ?? "recording_not_found" });
    return;
  }
  if (!access.row?.bundle?.manifest) {
    res.status(404).json({ error: "No tracking bundle has been uploaded for this recording", code: "tracking_bundle_missing" });
    return;
  }
  const manifestSegment = access.row.bundle.manifest.segments.find((segment) => segment.index === params.data.segmentIndex);
  const spritesPath = (manifestSegment as { spritesPath?: string } | undefined)?.spritesPath;
  if (!spritesPath) {
    res.status(404).json({ error: "No sprites for this segment" });
    return;
  }
  await sendTrackingObject(req, res, access.row.bundle.id, spritesPath, "Sprites not found");
});

/**
 * PUT /admin/recordings/:id/identities
 * The identity board's result: which track pieces are one person. Stored on
 * the manifest (jsonb, no migration); the claim page merges tracks from it at
 * load time, so identity survives segment boundaries. A re-save may regroup
 * unvouched pieces, but it cannot move a human-vouched source fragment. An
 * administrator must explicitly release that fragment first.
 */
router.put("/admin/recordings/:id/identities", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const recordingId = parseId(req.params.id);
  if (!recordingId) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const body = IdentityMapBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const row = await getRecordingBundle(recordingId);
  if (!row?.bundle?.manifest) {
    res.status(404).json({ error: "Recording or tracking bundle not found" });
    return;
  }
  const currentFingerprint = row.bundle.manifest.summary?.segments?.length
    ? trackingBundleFingerprint(row.bundle.manifest, row.bundle.manifest.summary.segments)
    : trackingBundleFingerprint(row.bundle.manifest, await readBundleSegments(row.bundle.id));
  if (body.data.bundleFingerprint !== currentFingerprint) {
    res.status(409).json({
      error: "This identity map was built from a different tracking bundle. Reload the identity board before saving.",
      currentBundleFingerprint: currentFingerprint,
    });
    return;
  }
  if (body.data.identitiesFingerprint !== undefined
    && body.data.identitiesFingerprint !== identitiesFingerprint(row.bundle.manifest.identities)) {
    res.status(409).json({
      error: "Someone claimed themselves on this recording after you opened the board. Reload the identity board to see their row before saving.",
      code: "identities_changed",
      currentIdentitiesFingerprint: identitiesFingerprint(row.bundle.manifest.identities),
    });
    return;
  }
  const storedFingerprint = row.bundle.manifest.provenance?.bundleFingerprint;
  if (typeof storedFingerprint === "string" && storedFingerprint !== currentFingerprint) {
    res.status(409).json({
      error: "The tracking bundle changed while this identity map was open. Reload the identity board before saving.",
      currentBundleFingerprint: currentFingerprint,
    });
    return;
  }
  const identityDecisions = canonicalIdentityDecisions(
    body.data.identityDecisions ?? row.bundle.manifest.identityDecisions ?? [],
  );
  const activeParts = body.data.identities.flatMap((identity) => identity.parts);
  if (identityDecisions.some((decision) => activeParts.some((part) =>
    part.trackId === decision.trackId
    && part.fromFrame <= decision.toFrame
    && decision.fromFrame <= part.toFrame))) {
    res.status(400).json({
      error: "A parked or deleted fragment cannot also remain in an identity row.",
    });
    return;
  }
  const existingBindings = await db
    .select({
      id: claimMatchIdentityBindingsTable.id,
      personId: claimMatchIdentityBindingsTable.personId,
      vouchedFragments: claimMatchIdentityBindingsTable.vouchedFragments,
      state: claimMatchIdentityBindingsTable.state,
    })
    .from(claimMatchIdentityBindingsTable)
    .where(eq(claimMatchIdentityBindingsTable.recordingId, recordingId));
  // Rows a player is bound to. Two players' rows may share frames (both are
  // counted), so one player's row holding another's vouched frames is not a
  // move of them; see identityMapMovesVouchedFragment.
  const playerRowIds = new Set(existingBindings
    .filter((binding) => binding.state !== "released" && binding.state !== "rejected")
    .map((binding) => binding.personId));
  const lockedBindings = existingBindings.filter((binding) =>
    binding.state !== "released"
    && identityMapMovesVouchedFragment(binding, body.data.identities, playerRowIds),
  );
  const preview = req.query.preview === "true" || req.query.preview === "1";
  const lockSummary = {
    lockedClaims: lockedBindings.length,
    lockedFragments: lockedBindings.reduce(
      (count, binding) => count + (binding.vouchedFragments?.length ?? 0),
      0,
    ),
    requiresRelease: lockedBindings.length > 0,
  };
  if (preview) {
    res.json({
      recordingId,
      identities: body.data.identities.length,
      bundleFingerprint: currentFingerprint,
      ...lockSummary,
    });
    return;
  }
  if (lockedBindings.length > 0) {
    res.status(409).json({
      error: "This edit moves a human-vouched fragment. Release the affected claim fragment before regrouping it.",
      ...lockSummary,
      lockedBindingIds: lockedBindings.map((binding) => binding.id),
    });
    return;
  }
  /*
   * Carry forward what the board does not know about.
   *
   * The claim page stores things on an identity that the board has never
   * loaded, edited or sent back: `reviewedThroughFrame` and `history` on the
   * row, and `tapFrame` and `reviewedThrough` on each part. The board loads a
   * row as {id, name, parts} and saves it as {id, name, parts}, so replacing
   * identities wholesale with its payload deleted all of it on every save --
   * which quietly re-opened every crossing a claimant had already confirmed,
   * and turned "undo the last decision" back into "undo one part". None of it
   * is the board's to change, so a save that omits a field keeps what was
   * there.
   *
   * `history` is the exception with a condition: it is the chain BEFORE the
   * claimant's last decisions, and restoring it over a row the board has
   * since regrouped would undo the board's work. It survives a save only
   * while the row's parts are exactly what they were.
   */
  const priorById = new Map(
    (row.bundle.manifest.identities ?? []).map((identity) => [identity.id, identity] as const),
  );
  const partKeyOf = (part: { trackId: string; fromFrame: number; toFrame: number }) =>
    `${part.trackId}:${part.fromFrame}:${part.toFrame}`;
  const identities: TrackingIdentity[] = body.data.identities.map((incoming) => {
    const prior = priorById.get(incoming.id);
    if (!prior) return incoming;
    const priorParts = new Map(prior.parts.map((part) => [partKeyOf(part), part] as const));
    const parts = incoming.parts.map((part) => {
      const stored = priorParts.get(partKeyOf(part));
      if (!stored) return part;
      const next = { ...part };
      if (typeof next.tapFrame !== "number" && typeof stored.tapFrame === "number") {
        next.tapFrame = stored.tapFrame;
      }
      if (typeof next.reviewedThrough !== "number" && typeof stored.reviewedThrough === "number") {
        next.reviewedThrough = stored.reviewedThrough;
      }
      return next;
    });
    const samePartsAsStored = parts.length === prior.parts.length
      && parts.every((part) => priorParts.has(partKeyOf(part)));
    const reviewedThroughFrame = incoming.reviewedThroughFrame ?? prior.reviewedThroughFrame;
    return {
      ...incoming,
      parts,
      ...(reviewedThroughFrame === undefined ? {} : { reviewedThroughFrame }),
      ...(samePartsAsStored && prior.history?.length ? { history: prior.history } : {}),
    };
  });
  const manifest: TrackingManifest = {
    ...row.bundle.manifest,
    identities,
    identityDecisions,
    provenance: {
      ...(row.bundle.manifest.provenance ?? {}),
      bundleFingerprint: currentFingerprint,
      identityMapBundleFingerprint: currentFingerprint,
    },
  };
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(recordingTrackingBundlesTable)
        .set({ manifest, updatedAt: new Date() })
        .where(eq(recordingTrackingBundlesTable.recordingId, recordingId));
    });
  } catch (error) {
    logger.error({ err: error, recordingId }, "Could not save the identity map");
    res.status(500).json({ error: "Could not save the identity map." });
    return;
  }
  res.json({
    recordingId,
    identities: body.data.identities.length,
    bundleFingerprint: currentFingerprint,
    // The board holds this for its next save. Without it the second save
    // would be refused as stale, because the first one just changed the map.
    identitiesFingerprint: identitiesFingerprint(identities),
    ...lockSummary,
  });
});

export default router;