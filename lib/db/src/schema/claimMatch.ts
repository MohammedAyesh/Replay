import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  doublePrecision,
  boolean,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { recordingsTable } from "./recordings";
import { usersTable } from "./users";

export type TrackingMatchRosterSummary = {
  playerCount: number;
  numberedPlayerCount: number;
  playerMinutes: number;
};

export type ClaimEarnedClip = {
  id: string;
  title: string;
  momentSeconds: number;
  kind: string;
  status: string;
  /** Tracking-clock player-follow points retained for delayed materialisation. */
  follow?: Array<[number, number, number]>;
  /** The real user_clips row created for this accepted match moment. */
  userClipId?: number;
};

export type ClaimMatchComputedPlayerStats = {
  minutesPlayed: number;
  distanceMetres: number | null;
  humanVouchedSeconds: number;
  inferredSeconds: number;
  offPitchSeconds: number;
  heatmap: {
    coordinateSpace: "pitch" | "camera";
    cells: Array<{ x: number; y: number; weight: number }>;
  };
  /** runs with the ball past an opponent (matchPlay.dribbleEvents); absent on stats cached before dribbles, null without ball tracking */
  dribbles?: { total: number; succeeded: number; failed: number } | null;
};

export type TrackingSegmentPayload = {
  version: number;
  segmentIndex: number;
  name: string;
  startFrame: number;
  endFrame: number;
  startSeconds: number;
  endSeconds: number;
  tracks: Array<{
    id: string;
    label?: string | null;
    startFrame: number;
    endFrame: number;
    boxes: Array<{ frame: number; x: number; y: number; w: number; h: number }>;
  }>;
  crossings: Array<{
    frame: number;
    trackId: string;
    otherTrackId: string;
    confidence?: number;
  }>;
  inPlaySpans: Array<{ start: number; end: number }>;
  events: Array<{
    type: string;
    time: number;
    label?: string | null;
    clipId?: string | null;
  }>;
};

export type TrackingManifest = {
  version: number;
  label: string;
  width: number;
  height: number;
  frameRate: number;
  frameCount: number;
  duration: number;
  /**
   * Display only: added to tracking time so the clock reads like the wider
   * match. Never use it to seek - that was the bug that put every box on empty
   * grass, because one field was being asked to be two different things.
   */
  matchOffset: number;
  /**
   * Where tracking frame 0 sits inside the video file, in seconds. The recording
   * is often longer than the tracked window.
   */
  videoStartSeconds: number;
  segmentCount: number;
  segments: Array<{
    index: number;
    name: string;
    startFrame: number;
    endFrame: number;
    startSeconds: number;
    endSeconds: number;
    /** Source rate for this segment, when it differs from the manifest-wide rate. */
    frameRate?: number;
    objectPath: string;
    /** crop strips for the identity board, when the bundle carried them */
    spritesPath?: string;
    /**
     * Ball data (pack_ball.py), when the bundle carried it: raw touches, a
     * 4 Hz ball path and every track's torso colour. Read by lib/matchPlay.ts.
     */
    ballPath?: string;
    /** Probable people (pack_people.py): the pipeline's grouping of this segment's tracks. */
    peoplePath?: string;
    /** Normalized shirt-number readings from jersey/<segment>.json, when present. */
    jerseyPath?: string;
  }>;
  /** Match-wide roster sidecar stored beside the per-segment sidecars. */
  matchRosterPath?: string;
  /**
   * A coach's own split of a training into parts (drills, games, talks), seconds on
   * the video's clock. Shown instead of the analysis's segments, and carried over
   * when a new bundle replaces this one, so a re-run never undoes it.
   */
  trainingEdits?: { segments: Array<{ start: number; end: number; label: string }>; by: number | null; at: string };
  /** Compact index for the admin analysis queue; the full roster remains in object storage. */
  matchRosterSummary?: TrackingMatchRosterSummary;
  /**
   * Optional camera-to-pitch calibration. Grid rows run from the top of the
   * image to the bottom and columns from left to right; each point is a pitch
   * position in metres at that image-grid location.
   */
  pitchModel?: TrackingPitchModel;
  /**
   * The identity board's result: pieces of tracks that are one person.
   * Track ids are segment-namespaced ("s2:t41"); frames are absolute. Optional,
   * set by PUT /admin/recordings/:id/identities. The claim page merges tracks
   * from it at load time.
   */
  identities?: TrackingIdentity[];
  /**
   * Explicit admin decisions for fragments that are not currently assigned to
   * an identity row. These live beside the identity map in the manifest so
   * recompute cannot silently reintroduce them.
   */
  identityDecisions?: TrackingIdentityDecision[];
  /** How the bundle was produced (linker, parameters, measurements). Free-form. */
  provenance?: Record<string, unknown>;
  /** Small server-side index used for coverage and completion calculations. */
  summary?: TrackingBundleSummary;
};

export type TrackingPitchModel = {
  calibrationId: string;
  fittedAt: string;
  calibratedAspectRatio: number;
  pitchWidthMetres: number;
  pitchHeightMetres: number;
  grid: Array<Array<{ x: number; y: number }>>;
};

export type TrackingIdentity = {
  id: string;
  name?: string | null;
  /**
   * `tapFrame` is the frame of the decision that created this part, stamped by
   * the claim chain so an undo can reverse a whole decision rather than one
   * part of it. Optional: parts written by the identity board, and every part
   * written before 2026-09-07, do not carry it.
   */
  parts: Array<{
    trackId: string;
    fromFrame: number;
    toFrame: number;
    tapFrame?: number;
    /**
     * Frames of this part below this one have been answered on the claim
     * page. Per part, because a chain with a filled gap has no single
     * frontier: the fill is behind everything claimed after it. Absent on
     * parts the board wrote; the claim flow fills it in on load.
     */
    reviewedThrough?: number;
  }>;
  /**
   * Everything before this frame has been answered by the claimant.
   *
   * The claim flow used to derive that entirely from `claim_chain_labels`,
   * which fails soft to an empty set when the table is not there -- so on a
   * database where that migration never ran, nothing was ever remembered as
   * answered and a "yes, still me" came straight back on the next refetch.
   * Storing it beside the parts makes the flow work on its own.
   *
   * Superseded by the per-part `reviewedThrough` marks; still written so a
   * build that predates them reads the chain the way it always did.
   */
  reviewedThroughFrame?: number;
  /**
   * The chain as it was before each of the last few claim-page decisions,
   * newest last. "Undo the last decision" restores the newest entry. Kept
   * short: it is rewritten with the manifest on every tap.
   */
  history?: Array<{
    parts: TrackingIdentity["parts"];
    reviewedThroughFrame?: number;
  }>;
};

export type TrackingIdentityDecision = {
  trackId: string;
  fromFrame: number;
  toFrame: number;
  action: "parked" | "deleted";
};

export type TrackingBundleSummary = {
  segments: Array<{
    segmentIndex: number;
    startFrame: number;
    endFrame: number;
    startSeconds: number;
    endSeconds: number;
    tracks: Array<{
      id: string;
      startFrame: number;
      endFrame: number;
    }>;
    events: TrackingSegmentPayload["events"];
    /**
     * Copied from the segment so GET /claim-match/game can answer without
     * reading the segment objects. Absent on bundles summarised before
     * 2026-11-02; the server fills it in the first time it reads them.
     */
    inPlaySpans?: TrackingSegmentPayload["inPlaySpans"];
  }>;
};

export const recordingTrackingBundlesTable = pgTable(
  "recording_tracking_bundles",
  {
    id: serial("id").primaryKey(),
    recordingId: integer("recording_id")
      .notNull()
      .references(() => recordingsTable.id, { onDelete: "cascade" }),
    manifest: jsonb("manifest").notNull().$type<TrackingManifest>(),
    /**
     * The pre-manifest bundle format, kept only so that a schema push cannot
     * delete it.
     *
     * Nothing reads this. It was written before the bundle was split into a
     * manifest plus per-segment objects, and it was dropped from the schema at
     * some point without the column being emptied first - which turned every
     * subsequent `drizzle-kit push` into an offer to delete a tracking bundle.
     * A bundle is roughly six GPU-hours, so the column earns its place in the
     * file purely by making that prompt go away.
     *
     * Safe to delete for real once `select count(*) from
     * recording_tracking_bundles where payload is not null` returns 0 on every
     * database, production included.
     */
    payload: jsonb("payload").$type<unknown>(),
    uploadedBy: integer("uploaded_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    recordingUnique: uniqueIndex("recording_tracking_bundles_recording_unique").on(
      table.recordingId,
    ),
  }),
);

export const recordingTrackingSegmentsTable = pgTable(
  "recording_tracking_segments",
  {
    id: serial("id").primaryKey(),
    bundleId: integer("bundle_id")
      .notNull()
      .references(() => recordingTrackingBundlesTable.id, { onDelete: "cascade" }),
    segmentIndex: integer("segment_index").notNull(),
    name: text("name").notNull(),
    startFrame: integer("start_frame").notNull(),
    endFrame: integer("end_frame").notNull(),
    startSeconds: doublePrecision("start_seconds").notNull(),
    endSeconds: doublePrecision("end_seconds").notNull(),
    objectPath: text("object_path").notNull(),
    compressedBytes: integer("compressed_bytes").notNull().default(0),
    trackCount: integer("track_count").notNull().default(0),
    crossingCount: integer("crossing_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    bundleIndexUnique: uniqueIndex("recording_tracking_segments_bundle_index_unique").on(
      table.bundleId,
      table.segmentIndex,
    ),
  }),
);

export const claimMatchProgressTable = pgTable(
  "claim_match_progress",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    recordingId: integer("recording_id")
      .notNull()
      .references(() => recordingsTable.id, { onDelete: "cascade" }),
    currentTrackId: text("current_track_id"),
    stage: text("stage").notNull().default("find"),
    confirmedFromSeconds: doublePrecision("confirmed_from_seconds").notNull().default(0),
    currentPositionSeconds: doublePrecision("current_position_seconds").notNull().default(0),
    claimedPercent: doublePrecision("claimed_percent").notNull().default(0),
    clipsUnlocked: integer("clips_unlocked").notNull().default(0),
    correctionCount: integer("correction_count").notNull().default(0),
    completed: boolean("completed").notNull().default(false),
    earnedClips: jsonb("earned_clips")
      .notNull()
      .$type<ClaimEarnedClip[]>()
      .default([]),
    /**
     * The whole-game claim's own state (/find/:id): every chunk's answers,
     * out-of-play edits, taps and time, exactly as the page saves it. The
     * identity row, bindings and off-pitch spans are derived from it on every
     * save; this is what lets the claimant resume on any device.
     */
    gameState: jsonb("game_state").$type<Record<string, unknown>>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userRecordingUnique: uniqueIndex("claim_match_progress_user_recording_unique").on(
      table.userId,
      table.recordingId,
    ),
  }),
);


export const claimMatchOffPitchSpansTable = pgTable(
  "claim_match_off_pitch_spans",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    recordingId: integer("recording_id")
      .notNull()
      .references(() => recordingsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    /**
     * Exact tracking-time seconds from the start of the tracking window,
     * not wall-clock time and not the source video's time.
     */
    fromSeconds: doublePrecision("from_seconds")
      .notNull(),
    /**
     * Exact tracking-time seconds from the start of the tracking window,
     * not wall-clock time and not the source video's time.
     */
    toSeconds: doublePrecision("to_seconds")
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    clientUnique: uniqueIndex("claim_match_off_pitch_spans_user_recording_client_unique").on(
      table.userId,
      table.recordingId,
      table.clientId,
    ),
  }),
);

export type ClaimIdentityBindingState =
  | "pending"
  | "confirmed"
  | "disputed"
  | "needs_resolution"
  | "released"
  | "rejected";

/**
 * How a claimant was matched to a person on the identity board.
 *
 *   identity-map     the anchor flow's vote resolved to an existing row
 *   track-fallback   the anchor flow found no row and fell back to a track id
 *   chain            the person identified themselves directly, by tapping
 *                    themselves in the video. No vote, so no ambiguity: the
 *                    chain IS their row.
 */
export type ClaimIdentityResolutionMethod = "identity-map" | "track-fallback" | "chain";

/**
 * One current claim per account and recording. Historical resolution details
 * remain on the row while state controls whether the person is currently
 * owned, awaiting review, or must be resolved again after a bundle change.
 */
export const claimMatchIdentityBindingsTable = pgTable(
  "claim_match_identity_bindings",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    recordingId: integer("recording_id")
      .notNull()
      .references(() => recordingsTable.id, { onDelete: "cascade" }),
    personId: text("person_id").notNull(),
    trackingBundleId: integer("tracking_bundle_id")
      .notNull()
      .references(() => recordingTrackingBundlesTable.id, { onDelete: "cascade" }),
    bundleFingerprint: text("bundle_fingerprint").notNull(),
    /** Canonical snapshot of the identity-map pieces used when this binding was resolved. */
    personParts: jsonb("person_parts")
      .notNull()
      .$type<string[]>()
      .default([]),
    /**
     * Contiguous source-track fragments directly vouched for by accepted
     * answers. Unlike personParts, this is deliberately not a snapshot of the
     * whole inferred identity.
     */
    vouchedFragments: jsonb("vouched_fragments")
      .notNull()
      .$type<Array<{
        trackId: string;
        fromFrame: number;
        toFrame: number;
      }>>()
      .default([]),
    computedStats: jsonb("computed_stats").$type<ClaimMatchComputedPlayerStats>(),
    statsComputedAt: timestamp("stats_computed_at", { withTimezone: true }),
    statsInputFingerprint: text("stats_input_fingerprint"),
    resolutionMethod: text("resolution_method").notNull(),
    supportCount: integer("support_count").notNull().default(0),
    acceptedAnswerCount: integer("accepted_answer_count").notNull().default(0),
    supportPercent: doublePrecision("support_percent").notNull().default(0),
    state: text("state").notNull().default("pending"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userRecordingUnique: uniqueIndex("claim_match_identity_bindings_user_recording_unique").on(
      table.userId,
      table.recordingId,
    ),
    confirmedPersonRecordingUnique: uniqueIndex("claim_match_identity_bindings_confirmed_person_recording_unique")
      .on(table.recordingId, table.personId)
      .where(sql`${table.state} = 'confirmed'`),
  }),
);

export type TrackingBundleRow = typeof recordingTrackingBundlesTable.$inferSelect;
export type TrackingSegmentRow = typeof recordingTrackingSegmentsTable.$inferSelect;
export type ClaimMatchProgressRow = typeof claimMatchProgressTable.$inferSelect;
export type ClaimMatchOffPitchSpanRow = typeof claimMatchOffPitchSpansTable.$inferSelect;
export type ClaimIdentityBindingRow = typeof claimMatchIdentityBindingsTable.$inferSelect;