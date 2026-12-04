import { Router, type IRouter } from "express";
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import {
  db,
  analysisJobsTable,
  clipsTable,
  fieldsTable,
  footageRequestsTable,
  matchRoomsTable,
  recordingsTable,
  recordingViewsTable,
  recordingTrackingBundlesTable,
  userClipsTable,
  usersTable,
} from "@workspace/db";
import {
  CreateAdminRecordingMatchBody,
  CreateAdminRecordingMatchParams,
  CreateAdminRecordingMatchResponse,
  GetAdminRecordingMatchOptionsParams,
  GetAdminRecordingMatchOptionsResponse,
  LinkAdminRecordingToMatchBody,
  LinkAdminRecordingToMatchParams,
  LinkAdminRecordingToMatchResponse,
  ListAdminOwnerRecordingsResponse,
  GetRecordingParams,
  GetRecordingResponse,
  GetRecordingViewersParams,
  GetRecordingViewersResponse,
  RecordRecordingViewBody,
  RecordRecordingWatchTimeBody,
} from "@workspace/api-zod";
import { getLocalUserId } from "../lib/clerkUserBridge";
import {
  createPublicFootageContext,
  extractBunnyVideoId,
  isPublicRecordingInContext,
} from "../lib/publicFootage";
import {
  BUNNY_CDN_HOSTNAME,
  getBunnyProxiedThumbnailUrl,
  isBunnyConfigured,
  isBunnyStorageConfigured,
} from "../lib/bunny";
import { computeBillableHours } from "../lib/footageBilling";
import { courtFromCamera, liveAnalysisEnabled } from "../lib/liveAnalysis";
import { durationToSeconds } from "../lib/analysisJobs";
import { ensureRoomForRequest, randomToken } from "../lib/matchRooms";
import { loadCommerce } from "../lib/commerce";
import { kitRoleForRecording } from "../lib/cameraKits";
import {
  hasStoragePlaylist,
  isStreamlessStorageVideoUrl,
  normalizeUhdVideoGuid,
  storagePlaybackMasterPlaylistUrl,
  storageRenditionPlaylistUrl,
  storagePlaybackProxyUrl,
  storageThumbnailProxyUrl,
} from "../lib/uhdPlayback";

const router: IRouter = Router();
const AMMAN_UTC_OFFSET_MS = 3 * 60 * 60 * 1000;
const BOOKING_LOCK_NAMESPACE = 7742;
const SOURCE_RECORDING_LOCK_NAMESPACE = 7743;
const ANALYSIS_RECORDING_LOCK_NAMESPACE = 7744;
const MATCH_OVERLAP_STATUSES = ["awaiting_payment", "queued", "scheduled", "recording", "running", "ready", "partial"];
const OWNER_SHARE_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

async function requireAdmin(req: Parameters<typeof getLocalUserId>[0]): Promise<number | null> {
  const userId = await getLocalUserId(req);
  if (!userId) return null;
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user?.isAdmin) return null;
  return userId;
}

async function toAdminRecording(
  r: typeof recordingsTable.$inferSelect,
  fieldName: string | null,
  hasTrackingBundle = false,
  trackingManifest: {
    segmentCount?: number;
    frameCount?: number;
    videoStartSeconds?: number;
    pitchModel?: {
      calibrationId?: string;
      fittedAt?: string;
      calibratedAspectRatio?: number;
      pitchWidthMetres: number;
      pitchHeightMetres: number;
      grid: Array<Array<unknown>>;
    };
  } | null = null,
) {
  const videoId = extractBunnyVideoId(r.videoUrl);
  const playbackUrl = await storagePlaybackMasterPlaylistUrl(r.videoUrl);
  const thumbnailUrl = isStreamlessStorageVideoUrl(r.videoUrl)
    ? videoId && isBunnyStorageConfigured() ? storageThumbnailProxyUrl(videoId) : null
    : videoId && isBunnyConfigured() ? getBunnyProxiedThumbnailUrl(videoId) : null;
  return {
    id: r.id,
    fieldId: r.fieldId,
    court: r.court,
    date: r.date,
    timeSlot: r.timeSlot,
    duration: r.duration,
    score: r.score ?? null,
    videoUrl: playbackUrl,
    thumbnailUrl,
    isVisible: r.isVisible,
    fieldName,
    hasTrackingBundle,
    trackingSegmentCount: trackingManifest?.segmentCount ?? null,
    trackingFrameCoverage: trackingManifest
      ? `0-${Math.max(0, (trackingManifest.frameCount ?? 1) - 1)} (${trackingManifest.frameCount ?? 0} frames)`
      : null,
    trackingVideoStartSeconds: trackingManifest?.videoStartSeconds ?? 0,
    // No trackingPitchModel here on purpose: a stored per-recording model is
    // no longer what applies. The camera's model is attached at read time and
    // a stale stored one is stripped, so reporting the manifest's copy would
    // name a calibration that is not in use. Ask /admin/cameras instead.
  };
}

type TimeWindow = { startMs: number; endMs: number };

function storedRecordingDurationSeconds(value: string): number | null {
  const clock = durationToSeconds(value);
  if (clock != null) return clock;
  const minutes = /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)$/i.exec(value.trim());
  if (minutes) return Math.round(Number(minutes[1]) * 60);
  const hours = /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)(?:\s+(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes))?$/i.exec(value.trim());
  if (hours) return Math.round(Number(hours[1]) * 3600 + Number(hours[2] ?? 0) * 60);
  return null;
}

function ammanLocalToEpoch(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return null;
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    local.getUTCFullYear() !== year
    || local.getUTCMonth() !== month - 1
    || local.getUTCDate() !== day
    || local.getUTCHours() !== hour
    || local.getUTCMinutes() !== minute
  ) return null;
  return local.getTime() - AMMAN_UTC_OFFSET_MS;
}

function recordingTimeWindow(recording: Pick<typeof recordingsTable.$inferSelect, "date" | "timeSlot" | "duration">): TimeWindow | null {
  const time = /^(\d{1,2}):(\d{2})/.exec(recording.timeSlot);
  const durationSeconds = storedRecordingDurationSeconds(recording.duration);
  if (!time || durationSeconds == null || durationSeconds <= 0) return null;
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (hour > 23 || minute > 59) return null;
  const startMs = ammanLocalToEpoch(`${recording.date} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
  if (startMs == null) return null;
  return { startMs, endMs: startMs + durationSeconds * 1000 };
}

function windowsOverlap(a: TimeWindow, b: TimeWindow): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

async function queueAnalysisForManualMatch(recordingId: number, fieldId: number, adminId: number): Promise<boolean> {
  if (!(await liveAnalysisEnabled(fieldId))) return false;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${ANALYSIS_RECORDING_LOCK_NAMESPACE}, ${recordingId})`);
    const [existing] = await tx.select({ status: analysisJobsTable.status })
      .from(analysisJobsTable)
      .where(and(
        eq(analysisJobsTable.recordingId, recordingId),
        notInArray(analysisJobsTable.status, ["failed", "cancelled"]),
      ))
      .orderBy(desc(analysisJobsTable.createdAt))
      .limit(1);
    if (existing) return existing.status !== "succeeded";
    await tx.insert(analysisJobsTable).values({
      recordingId,
      sourceRecordingIds: [recordingId],
      matchStartSeconds: 0,
      params: {},
      createdBy: adminId,
    });
    return true;
  });
}

// ─── Admin: recordings ─────────────────────────────────────────────────────────
// Backs the "link a field video" flow in the admin Academies tab: an admin
// picks a Bunny video already surfaced for a field and this turns it into a
// recordingsTable row, which can then be linked to an academy the same way a
// manually-entered recording would be.

router.get("/admin/recordings", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const rows = await db
    .select({
      recording: recordingsTable,
      fieldName: fieldsTable.name,
       hasTrackingBundle: recordingTrackingBundlesTable.id,
       trackingManifest: recordingTrackingBundlesTable.manifest,
    })
    .from(recordingsTable)
    .leftJoin(fieldsTable, eq(recordingsTable.fieldId, fieldsTable.id))
    .leftJoin(
      recordingTrackingBundlesTable,
      eq(recordingTrackingBundlesTable.recordingId, recordingsTable.id),
    )
    .orderBy(desc(recordingsTable.createdAt));

  const ownerRequests = await db.select({
    id: footageRequestsTable.id,
    videoId: footageRequestsTable.videoId,
    cameraId: footageRequestsTable.cameraId,
    startLocal: footageRequestsTable.startLocal,
    shareToken: footageRequestsTable.shareToken,
  }).from(footageRequestsTable)
    .where(and(
      isNull(footageRequestsTable.academyId),
      inArray(footageRequestsTable.status, ["ready", "partial"]),
      isNotNull(footageRequestsTable.videoId),
    ));
  const roomsWithRequests = await db.select({
    fieldId: footageRequestsTable.fieldId,
    startLocal: footageRequestsTable.startLocal,
    endLocal: footageRequestsTable.endLocal,
    code: matchRoomsTable.code,
  }).from(matchRoomsTable)
    .innerJoin(footageRequestsTable, eq(matchRoomsTable.footageRequestId, footageRequestsTable.id))
    .orderBy(asc(footageRequestsTable.startLocal), asc(matchRoomsTable.code));
  const roomsByField = new Map<number, typeof roomsWithRequests>();
  for (const room of roomsWithRequests) {
    const fieldRooms = roomsByField.get(room.fieldId) ?? [];
    fieldRooms.push(room);
    roomsByField.set(room.fieldId, fieldRooms);
  }
  const ownerTitlesByVideoId = new Map<string, string>();
  for (const ownerRequest of ownerRequests) {
    if (!/^s-[a-f0-9]{32}$/i.test(ownerRequest.shareToken ?? "") || !ownerRequest.videoId) continue;
    ownerTitlesByVideoId.set(
      ownerRequest.videoId.toLowerCase(),
      `${courtFromCamera(ownerRequest.cameraId)}_owner-${ownerRequest.id}_${ownerRequest.startLocal.trim().replace(/\s+/g, "_")}`,
    );
  }

  const response: Array<Awaited<ReturnType<typeof toAdminRecording>> & {
    uhdPlaybackUrl: string | null;
    hasUhdPlayback: boolean;
    ownerBookingTitle: string | null;
    matchRoom: { code: string; url: string } | null;
  }> = [];
  for (let offset = 0; offset < rows.length; offset += 8) {
    const batch = await Promise.all(rows.slice(offset, offset + 8).map(async ({
      recording, fieldName, hasTrackingBundle, trackingManifest,
    }) => {
      const videoId = extractBunnyVideoId(recording.videoUrl ?? "");
      const [hasUhdPlayback, playbackUrl] = videoId
        ? await Promise.all([
          hasStoragePlaylist(videoId, "play"),
          storagePlaybackMasterPlaylistUrl(recording.videoUrl),
        ])
        : [false, false];
      const recordingWindow = recordingTimeWindow(recording);
      const fieldRooms = roomsByField.get(recording.fieldId) ?? [];
      const matchRoom = recordingWindow
        ? fieldRooms.find((room) => {
          const startMs = ammanLocalToEpoch(room.startLocal);
          const endMs = ammanLocalToEpoch(room.endLocal);
          return startMs != null && endMs != null && windowsOverlap(recordingWindow, { startMs, endMs });
        })
        : undefined;
      return {
        ...await toAdminRecording(recording, fieldName ?? null, hasTrackingBundle !== null, trackingManifest),
        uhdPlaybackUrl: typeof playbackUrl === "string" ? playbackUrl : null,
        hasUhdPlayback,
        ownerBookingTitle: videoId ? ownerTitlesByVideoId.get(videoId.toLowerCase()) ?? null : null,
        matchRoom: matchRoom ? { code: matchRoom.code, url: `/m/${matchRoom.code}` } : null,
      };
    }));
    response.push(...batch);
  }
  res.json(response);
});

router.get("/admin/recordings/:id/match-options", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const params = GetAdminRecordingMatchOptionsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: "Invalid recording id" }); return; }
  const [recording] = await db.select().from(recordingsTable)
    .where(eq(recordingsTable.id, params.data.id))
    .limit(1);
  if (!recording) { res.status(404).json({ error: "Recording not found" }); return; }
  if (!extractBunnyVideoId(recording.videoUrl ?? "")) {
    res.status(409).json({ error: "This recording has no video to link." });
    return;
  }
  const recordingWindow = recordingTimeWindow(recording);
  if (!recordingWindow) {
    res.status(409).json({ error: "The recording's start time or duration is unavailable." });
    return;
  }

  const matches = await db.select({
    id: footageRequestsTable.id,
    startLocal: footageRequestsTable.startLocal,
    endLocal: footageRequestsTable.endLocal,
    status: footageRequestsTable.status,
    videoId: footageRequestsTable.videoId,
    matchCode: matchRoomsTable.code,
  }).from(matchRoomsTable)
    .innerJoin(footageRequestsTable, eq(matchRoomsTable.footageRequestId, footageRequestsTable.id))
    .where(and(
      eq(matchRoomsTable.fieldId, recording.fieldId),
      isNull(footageRequestsTable.academyId),
      inArray(footageRequestsTable.status, ["ready", "partial", "failed"]),
    ))
    .orderBy(asc(footageRequestsTable.startLocal), asc(matchRoomsTable.code));
  const options = matches.flatMap((match) => {
    const startMs = ammanLocalToEpoch(match.startLocal);
    const endMs = ammanLocalToEpoch(match.endLocal);
    if (
      startMs == null
      || endMs == null
      || startMs < recordingWindow.startMs
      || endMs > recordingWindow.endMs
    ) return [];
    return [{
      footageRequestId: match.id,
      matchCode: match.matchCode,
      startLocal: match.startLocal,
      endLocal: match.endLocal,
      status: match.status,
      hasVideo: Boolean(match.videoId),
      currentVideoId: match.videoId,
    }];
  });
  res.json(GetAdminRecordingMatchOptionsResponse.parse(options));
});

router.post("/admin/recordings/:id/link-match", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const params = LinkAdminRecordingToMatchParams.safeParse(req.params);
  const body = LinkAdminRecordingToMatchBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Invalid recording match selection" });
    return;
  }

  const [recording] = await db.select().from(recordingsTable)
    .where(eq(recordingsTable.id, params.data.id))
    .limit(1);
  if (!recording) { res.status(404).json({ error: "Recording not found" }); return; }
  const videoId = extractBunnyVideoId(recording.videoUrl ?? "");
  if (!videoId) {
    res.status(409).json({ error: "This recording has no video to link." });
    return;
  }
  const recordingWindow = recordingTimeWindow(recording);
  if (!recordingWindow) {
    res.status(409).json({ error: "The recording's start time or duration is unavailable." });
    return;
  }

  const now = new Date();
  const isStorage = isStreamlessStorageVideoUrl(recording.videoUrl);
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BOOKING_LOCK_NAMESPACE}, ${recording.fieldId})`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SOURCE_RECORDING_LOCK_NAMESPACE}, ${recording.id})`);

    const [match] = await tx.select({
      id: footageRequestsTable.id,
      fieldId: footageRequestsTable.fieldId,
      academyId: footageRequestsTable.academyId,
      startLocal: footageRequestsTable.startLocal,
      endLocal: footageRequestsTable.endLocal,
      requestedSeconds: footageRequestsTable.requestedSeconds,
      status: footageRequestsTable.status,
      videoId: footageRequestsTable.videoId,
      shareToken: footageRequestsTable.shareToken,
      shareExpiresAt: footageRequestsTable.shareExpiresAt,
      shareRevoked: footageRequestsTable.shareRevoked,
    }).from(footageRequestsTable)
      .where(eq(footageRequestsTable.id, body.data.footageRequestId))
      .for("update")
      .limit(1);
    if (!match) return { kind: "missing-match" as const };
    const [room] = await tx.select({
      code: matchRoomsTable.code,
      fieldId: matchRoomsTable.fieldId,
    }).from(matchRoomsTable)
      .where(eq(matchRoomsTable.footageRequestId, match.id))
      .limit(1);
    if (!room) return { kind: "missing-match" as const };
    if (match.fieldId !== recording.fieldId || room.fieldId !== recording.fieldId || match.academyId !== null) {
      return { kind: "wrong-field" as const };
    }
    if (!["ready", "partial", "failed"].includes(match.status)) {
      return { kind: "still-processing" as const };
    }

    const matchStart = ammanLocalToEpoch(match.startLocal);
    const matchEnd = ammanLocalToEpoch(match.endLocal);
    if (
      matchStart == null
      || matchEnd == null
      || matchStart < recordingWindow.startMs
      || matchEnd > recordingWindow.endMs
    ) return { kind: "window-mismatch" as const };

    const idempotent = match.videoId === videoId
      && match.status === "ready"
      && !match.shareRevoked;
    const replacedExistingVideo = Boolean(match.videoId && match.videoId !== videoId);
    if (replacedExistingVideo && !body.data.confirmReplace) {
      return { kind: "confirmation-required" as const, matchCode: room.code };
    }

    if (!idempotent) {
      const shareIsCurrent = Boolean(
        match.shareToken
        && !match.shareRevoked
        && match.shareExpiresAt
        && match.shareExpiresAt > now,
      );
      await tx.update(footageRequestsTable)
        .set({
          status: "ready",
          progress: 100,
          message: replacedExistingVideo ? "Match footage replaced by an admin." : "Recording linked by an admin.",
          videoId,
          deliveredSeconds: match.requestedSeconds,
          readyAt: now,
          shareToken: shareIsCurrent ? match.shareToken : `${isStorage ? "s-" : ""}${randomToken(16)}`,
          shareExpiresAt: shareIsCurrent ? match.shareExpiresAt : new Date(now.getTime() + OWNER_SHARE_LIFETIME_MS),
          shareRevoked: false,
          updatedAt: now,
        })
        .where(eq(footageRequestsTable.id, match.id));
    }
    await tx.update(recordingsTable)
      .set({ isVisible: true })
      .where(eq(recordingsTable.id, recording.id));

    return {
      kind: "linked" as const,
      requestId: match.id,
      matchCode: room.code,
      idempotent,
      replacedExistingVideo,
    };
  });

  if (result.kind === "missing-match") {
    res.status(404).json({ error: "Match room not found" });
    return;
  }
  if (result.kind === "wrong-field") {
    res.status(409).json({ error: "Choose a match for this recording's field." });
    return;
  }
  if (result.kind === "still-processing") {
    res.status(409).json({ error: "The match footage is still processing. Wait for it to finish before linking." });
    return;
  }
  if (result.kind === "window-mismatch") {
    res.status(409).json({ error: "The match window must fit fully inside the recording." });
    return;
  }
  if (result.kind === "confirmation-required") {
    res.status(409).json({
      error: `Match ${result.matchCode} already has footage. Confirm that you want to replace it.`,
      matchCode: result.matchCode,
    });
    return;
  }

  const analysisQueued = result.idempotent
    ? false
    : await queueAnalysisForManualMatch(recording.id, recording.fieldId, adminId);
  const response = LinkAdminRecordingToMatchResponse.parse({
    recordingId: recording.id,
    footageRequestId: result.requestId,
    matchCode: result.matchCode,
    matchUrl: `/m/${result.matchCode}`,
    replacedExistingVideo: result.replacedExistingVideo,
    idempotent: result.idempotent,
    analysisQueued,
  });
  res.json(response);
});

router.post("/admin/recordings/:id/make-match", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const params = CreateAdminRecordingMatchParams.safeParse(req.params);
  const body = CreateAdminRecordingMatchBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Invalid recording match details" });
    return;
  }

  const [joined] = await db.select({
    recording: recordingsTable,
    field: fieldsTable,
  }).from(recordingsTable)
    .innerJoin(fieldsTable, eq(recordingsTable.fieldId, fieldsTable.id))
    .where(eq(recordingsTable.id, params.data.id))
    .limit(1);
  if (!joined) { res.status(404).json({ error: "Recording not found" }); return; }

  const videoId = extractBunnyVideoId(joined.recording.videoUrl ?? "");
  if (!videoId) {
    res.status(409).json({ error: "This recording has no video to add to a match." });
    return;
  }
  const recordingWindow = recordingTimeWindow(joined.recording);
  if (!recordingWindow) {
    res.status(400).json({ error: "The recording's start time or duration is unavailable." });
    return;
  }

  const startLocal = body.data.startLocal;
  const endLocal = body.data.endLocal;
  const startMs = ammanLocalToEpoch(startLocal);
  const endMs = ammanLocalToEpoch(endLocal);
  if (
    startMs == null
    || endMs == null
    || startMs >= endMs
    || startMs < recordingWindow.startMs
    || endMs > recordingWindow.endMs
    || Number(startLocal.slice(-2)) % 5 !== 0
    || Number(endLocal.slice(-2)) % 5 !== 0
  ) {
    res.status(400).json({ error: "Choose a five-minute window fully inside the recording." });
    return;
  }

  const requestedSeconds = Math.round((endMs - startMs) / 1000);
  const amountFils = Math.round(body.data.priceJod * 1000);
  if (!Number.isSafeInteger(amountFils) || amountFils < 0) {
    res.status(400).json({ error: "Enter a valid price in JOD." });
    return;
  }

  const startWindow = { startMs, endMs };
  const now = new Date();
  const commerce = await loadCommerce({ fieldId: joined.recording.fieldId });
  const isStorage = isStreamlessStorageVideoUrl(joined.recording.videoUrl);
  const shareToken = `${isStorage ? "s-" : ""}${randomToken(16)}`;
  const shareExpiresAt = new Date(now.getTime() + OWNER_SHARE_LIFETIME_MS);

  const result = await db.transaction(async (tx) => {
    // Share the field lock with existing booking writers, then serialize retries
    // for this recording so the same recording/window always resolves to one row.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BOOKING_LOCK_NAMESPACE}, ${joined.recording.fieldId})`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SOURCE_RECORDING_LOCK_NAMESPACE}, ${joined.recording.id})`);

    const [existing] = await tx.select().from(footageRequestsTable).where(and(
      eq(footageRequestsTable.sourceRecordingId, joined.recording.id),
      eq(footageRequestsTable.startLocal, startLocal),
      eq(footageRequestsTable.endLocal, endLocal),
    )).limit(1);
    if (existing) {
      await tx.update(recordingsTable)
        .set({ isVisible: true })
        .where(eq(recordingsTable.id, joined.recording.id));
      return { kind: "existing" as const, request: existing };
    }

    const activeRequests = await tx.select({
      request: footageRequestsTable,
    }).from(footageRequestsTable)
      .where(and(
        eq(footageRequestsTable.fieldId, joined.recording.fieldId),
        inArray(footageRequestsTable.status, MATCH_OVERLAP_STATUSES),
      ));
    const overlapping = activeRequests.find(({ request }) => {
      const requestStart = ammanLocalToEpoch(request.startLocal);
      const requestEnd = ammanLocalToEpoch(request.endLocal);
      return requestStart != null
        && requestEnd != null
        && windowsOverlap(startWindow, { startMs: requestStart, endMs: requestEnd });
    });
    if (overlapping) {
      return { kind: "overlap" as const, request: overlapping.request };
    }

    const billableHours = computeBillableHours("done", requestedSeconds);
    const [request] = await tx.insert(footageRequestsTable).values({
      fieldId: joined.recording.fieldId,
      academyId: null,
      cameraId: joined.field.cameraId ?? joined.recording.court,
      requestedBy: adminId,
      sourceRecordingId: joined.recording.id,
      startLocal,
      endLocal,
      requestedSeconds,
      status: "ready",
      progress: 100,
      message: "Match created from an existing recording.",
      vpsJobId: null,
      varState: null,
      videoId,
      deliveredSeconds: requestedSeconds,
      rateFils: commerce.ownerFootageFilsPerHour,
      billableHours,
      amountFils,
      shareToken,
      shareExpiresAt,
      shareRevoked: false,
      readyAt: now,
      createdAt: now,
      updatedAt: now,
    }).returning();
    await tx.update(recordingsTable)
      .set({ isVisible: true })
      .where(eq(recordingsTable.id, joined.recording.id));
    return { kind: "created" as const, request };
  });

  if (result.kind === "overlap") {
    const room = await ensureRoomForRequest(result.request);
    res.status(409).json({
      error: `This window overlaps an existing booking (match ${room.code}).`,
      matchCode: room.code,
      matchUrl: `/m/${room.code}`,
    });
    return;
  }

  const room = await ensureRoomForRequest(result.request);
  const analysisQueued = await queueAnalysisForManualMatch(
    joined.recording.id,
    joined.recording.fieldId,
    adminId,
  );
  const response = CreateAdminRecordingMatchResponse.parse({
    recordingId: joined.recording.id,
    requestId: result.request.id,
    matchCode: room.code,
    matchUrl: `/m/${room.code}`,
    startLocal,
    endLocal,
    amountFils: result.request.amountFils,
    analysisQueued,
    idempotent: result.kind === "existing",
  });
  res.status(result.kind === "existing" ? 200 : 201).json(response);
});

router.get("/admin/owner-recordings", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const rows = await db
    .select({
      request: footageRequestsTable,
      fieldName: fieldsTable.name,
    })
    .from(footageRequestsTable)
    .innerJoin(fieldsTable, eq(footageRequestsTable.fieldId, fieldsTable.id))
    .where(and(
      isNull(footageRequestsTable.academyId),
      eq(footageRequestsTable.status, "ready"),
      isNotNull(footageRequestsTable.videoId),
    ))
    .orderBy(desc(footageRequestsTable.readyAt), desc(footageRequestsTable.createdAt));

  const response = (await Promise.all(rows.map(async ({ request, fieldName }) => {
    if (!/^s-[a-f0-9]{32}$/i.test(request.shareToken ?? "")) return [];
    const videoId = normalizeUhdVideoGuid(request.videoId);
    if (!videoId) return [];
    const playbackUrl = storageRenditionPlaylistUrl(videoId, "play");
    return [{
      id: request.id,
      fieldId: request.fieldId,
      fieldName,
      startLocal: request.startLocal,
      endLocal: request.endLocal,
      requestedSeconds: request.requestedSeconds,
      deliveredSeconds: request.deliveredSeconds,
      readyAt: request.readyAt?.toISOString() ?? null,
      videoId,
      thumbnailUrl: storageThumbnailProxyUrl(videoId),
      playbackUrl: playbackUrl ?? "",
    }];
  }))).flat();

  res.json(ListAdminOwnerRecordingsResponse.parse(response));
});

router.get("/admin/recordings/:id/viewers", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }
  const parsedParams = GetRecordingViewersParams.safeParse({ id: req.params.id });
  if (!parsedParams.success) {
    res.status(400).json({ error: "Invalid recording id" });
    return;
  }
  const recordingId = parsedParams.data.id;
  const [recording] = await db.select({ id: recordingsTable.id, videoUrl: recordingsTable.videoUrl }).from(recordingsTable)
    .where(eq(recordingsTable.id, recordingId));
  if (!recording) { res.status(404).json({ error: "Recording not found" }); return; }

  const viewers = await db.select({
    userId: usersTable.id,
    name: usersTable.name,
    email: usersTable.email,
    isGuest: usersTable.isGuest,
    viewCount: recordingViewsTable.viewCount,
    watchedSeconds: recordingViewsTable.watchedSeconds,
    firstViewedAt: recordingViewsTable.firstViewedAt,
    lastViewedAt: recordingViewsTable.lastViewedAt,
  }).from(recordingViewsTable)
    .innerJoin(usersTable, eq(usersTable.id, recordingViewsTable.viewerUserId))
    .where(eq(recordingViewsTable.recordingId, recordingId))
    .orderBy(desc(recordingViewsTable.lastViewedAt));
  const videoId = extractBunnyVideoId(recording.videoUrl ?? "");
  const clips = videoId
    ? await db.select({ userId: userClipsTable.userId, total: sql<number>`count(*)::int` })
      .from(userClipsTable)
      .where(eq(userClipsTable.videoId, videoId))
      .groupBy(userClipsTable.userId)
    : [];
  const clipsByUser = new Map(clips.map((row) => [row.userId, row.total]));
  res.json(GetRecordingViewersResponse.parse(viewers.map((viewer) => ({
    ...viewer,
    name: viewer.isGuest ? "Guest" : viewer.name,
    email: viewer.isGuest ? null : viewer.email,
    clipCount: clipsByUser.get(viewer.userId) ?? 0,
  }))));
});

router.post("/recording-views", async (req, res): Promise<void> => {
  const viewerId = await getLocalUserId(req);
  if (!viewerId) { res.status(401).json({ error: "Sign in required" }); return; }
  const parsedBody = RecordRecordingViewBody.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json({ error: parsedBody.error.message });
    return;
  }
  const { fieldId, videoId } = parsedBody.data;
  const [viewer] = await db.select({ isGuest: usersTable.isGuest }).from(usersTable)
    .where(eq(usersTable.id, viewerId));
  if (!viewer) { res.status(204).end(); return; }

  const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, fieldId));
  if (!field) { res.status(404).json({ error: "Recording not found" }); return; }
  const candidates = await db.select().from(recordingsTable).where(eq(recordingsTable.fieldId, fieldId));
  const recording = candidates.find((candidate) =>
    extractBunnyVideoId(candidate.videoUrl)?.toLowerCase() === videoId.toLowerCase(),
  );
  if (!recording) { res.status(204).end(); return; }
  const context = await createPublicFootageContext(req, [fieldId]);
  if (!isPublicRecordingInContext(recording, field, context)) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }
  await db.insert(recordingViewsTable).values({ recordingId: recording.id, viewerUserId: viewerId })
    .onConflictDoUpdate({
      target: [recordingViewsTable.recordingId, recordingViewsTable.viewerUserId],
      set: {
        viewCount: sql`${recordingViewsTable.viewCount} + 1`,
        lastViewedAt: new Date(),
      },
    });
  res.status(204).end();
});

router.post("/recording-views/watch-time", async (req, res): Promise<void> => {
  const viewerId = await getLocalUserId(req);
  if (!viewerId) { res.status(401).json({ error: "Sign in required" }); return; }
  const parsedBody = RecordRecordingWatchTimeBody.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json({ error: parsedBody.error.message });
    return;
  }
  const { fieldId, videoId, seconds } = parsedBody.data;
  const [viewer] = await db.select({ isGuest: usersTable.isGuest }).from(usersTable)
    .where(eq(usersTable.id, viewerId));
  if (!viewer) { res.status(204).end(); return; }
  const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, fieldId));
  if (!field) { res.status(404).json({ error: "Recording not found" }); return; }
  const candidates = await db.select().from(recordingsTable).where(eq(recordingsTable.fieldId, fieldId));
  const recording = candidates.find((candidate) =>
    extractBunnyVideoId(candidate.videoUrl)?.toLowerCase() === videoId.toLowerCase(),
  );
  if (!recording) { res.status(204).end(); return; }
  const context = await createPublicFootageContext(req, [fieldId]);
  if (!isPublicRecordingInContext(recording, field, context)) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }
  await db.insert(recordingViewsTable).values({
    recordingId: recording.id,
    viewerUserId: viewerId,
    viewCount: 0,
    watchedSeconds: seconds,
  }).onConflictDoUpdate({
    target: [recordingViewsTable.recordingId, recordingViewsTable.viewerUserId],
    set: {
      watchedSeconds: sql`${recordingViewsTable.watchedSeconds} + ${seconds}`,
      lastViewedAt: new Date(),
    },
  });
  res.status(204).end();
});

router.post("/admin/recordings", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { res.status(403).json({ error: "Forbidden" }); return; }

  const { fieldId, court, date, timeSlot, duration, score, videoUrl } = req.body as {
    fieldId?: number; court?: string; date?: string; timeSlot?: string;
    duration?: string; score?: string | null; videoUrl?: string;
  };

  if (!fieldId || !court?.trim() || !date?.trim() || !timeSlot?.trim() || !duration?.trim() || !videoUrl?.trim()) {
    res.status(400).json({ error: "fieldId, court, date, timeSlot, duration, and videoUrl are required" });
    return;
  }

  const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, fieldId));
  if (!field) { res.status(404).json({ error: "Field not found" }); return; }

  const [recording] = await db
    .insert(recordingsTable)
    .values({
      fieldId,
      court: court.trim(),
      date: date.trim(),
      timeSlot: timeSlot.trim(),
      duration: duration.trim(),
      score: score?.trim() || null,
      videoUrl: videoUrl.trim(),
    })
    .returning();

  res.status(201).json(await toAdminRecording(recording, field.name, false));
});

router.get("/recordings/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = GetRecordingParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [recording] = await db.select().from(recordingsTable).where(eq(recordingsTable.id, params.data.id));
  if (!recording) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, recording.fieldId));
  if (!field) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }
  const context = await createPublicFootageContext(req, [field.id]);
  const publicAccess = isPublicRecordingInContext(recording, field, context);
  const userId = await getLocalUserId(req);
  const privateKitAccess = !publicAccess && userId != null
    && (context.isAdmin
      || (await kitRoleForRecording(recording.id, { id: userId, isAdmin: false })) != null);
  if (!publicAccess && !privateKitAccess) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  res.json(
    GetRecordingResponse.parse({
      id: recording.id,
      fieldId: recording.fieldId,
      court: recording.court,
      date: recording.date,
      timeSlot: recording.timeSlot,
      duration: recording.duration,
      score: recording.score ?? null,
      videoUrl: await storagePlaybackMasterPlaylistUrl(recording.videoUrl),
      highlightMoment: recording.highlightMoment ?? null,
      fieldName: field?.name ?? null,
    })
  );
});

/**
 * A deliberately small, anonymous media feed for the guided product demo.
 *
 * Only the explicitly named venue's publicly visible recordings are eligible.
 * Exclude all owner/VAR footage-request dates before returning playback URLs.
 * No player, creator, roster, or identity data is selected or returned.
 */
router.get("/demo/media", async (req, res): Promise<void> => {
  const rows = await db
    .select({
      recording: recordingsTable,
      field: fieldsTable,
    })
    .from(recordingsTable)
    .innerJoin(fieldsTable, eq(fieldsTable.id, recordingsTable.fieldId))
    .where(eq(fieldsTable.name, "Jordan Galaxy"))
    .orderBy(desc(recordingsTable.createdAt))
    .limit(120);

  if (rows.length === 0) {
    res.json({ panorama: null, clips: [] });
    return;
  }

  const fieldIds = [...new Set(rows.map((row) => row.field.id))];
  const requests = await db
    .select({
      fieldId: footageRequestsTable.fieldId,
      startLocal: footageRequestsTable.startLocal,
      videoId: footageRequestsTable.videoId,
    })
    .from(footageRequestsTable)
    .where(inArray(footageRequestsTable.fieldId, fieldIds));

  const context = await createPublicFootageContext(req, fieldIds);
  // This is a public showcase, even when the viewer happens to be an admin.
  // Do not let an admin session bypass the field/date visibility schedule.
  const publicContext = { ...context, isAdmin: false };
  const bookingVideoIds = new Set(
    requests.map((request) => request.videoId).filter((id): id is string => Boolean(id)),
  );
  const safeRows = rows.filter(({ recording, field }) => {
    if (!isPublicRecordingInContext(recording, field, publicContext)) return false;
    if (!recording.videoUrl) return false;

    const recordingVideoId = extractBunnyVideoId(recording.videoUrl);
    if (recordingVideoId && bookingVideoIds.has(recordingVideoId)) return false;

    // Recordings do not carry a request FK. When a request has no stored video
    // id, we cannot reliably distinguish its footage. Exclude every recording
    // on a booked field/date, even if another request has a different video id.
    return !requests.some((request) =>
      request.fieldId === recording.fieldId
      && request.startLocal.slice(0, 10) === recording.date,
    );
  });

  if (safeRows.length === 0) {
    res.json({ panorama: null, clips: [] });
    return;
  }

  const safeRecordingIds = safeRows.map((row) => row.recording.id);
  const safeRecordingById = new Map(safeRows.map((row) => [row.recording.id, row]));
  const clipRows = await db
    .select({
      id: clipsTable.id,
      recordingId: clipsTable.recordingId,
      bunnyVideoId: clipsTable.bunnyVideoId,
      bunnyPlaybackUrl: clipsTable.bunnyPlaybackUrl,
      momentLabel: clipsTable.momentLabel,
      startTime: clipsTable.startTime,
      endTime: clipsTable.endTime,
    })
    .from(clipsTable)
    .where(inArray(clipsTable.recordingId, safeRecordingIds))
    .orderBy(desc(clipsTable.id))
    .limit(8);

  const toDemoMedia = async (source: string, preferredVideoId?: string | null) => {
    let videoId = preferredVideoId ?? null;
    if (isStreamlessStorageVideoUrl(source)) {
      videoId ??= extractBunnyVideoId(source);
      const directUrl = videoId && isBunnyStorageConfigured()
        ? storageRenditionPlaylistUrl(videoId, "play")
        : null;
      return {
        src: directUrl ?? "",
        rawSrc: directUrl ?? "",
        poster: videoId && isBunnyStorageConfigured() ? storageThumbnailProxyUrl(videoId) : null,
      };
    }
    if (!videoId) {
      try {
        const parsed = new URL(source);
        if (parsed.hostname.toLowerCase() === BUNNY_CDN_HOSTNAME.toLowerCase()) {
          videoId = extractBunnyVideoId(source);
        }
      } catch {
        // A relative or malformed URL can still be a directly playable video.
      }
    }
    if (videoId?.startsWith("live:")) videoId = null;
    if (videoId) {
      const storagePlaybackUrl = isBunnyStorageConfigured()
        ? storageRenditionPlaylistUrl(videoId, "play")
        : "";
      return {
        src: storagePlaybackUrl,
        rawSrc: storagePlaybackUrl,
        poster: getBunnyProxiedThumbnailUrl(videoId),
      };
    }
    return { src: source, rawSrc: source, poster: null };
  };

  const first = safeRows[0];
  const panorama = {
    id: first.recording.id,
    ...await toDemoMedia(first.recording.videoUrl),
    date: first.recording.date,
    timeSlot: first.recording.timeSlot,
  };

  const clipResults = await Promise.all(clipRows.map(async (clip) => {
    const sourceRecording = safeRecordingById.get(clip.recordingId);
    if (!sourceRecording) return null;
    const hasDedicatedPlayback = Boolean(clip.bunnyPlaybackUrl || clip.bunnyVideoId);
    const media = await toDemoMedia(
      clip.bunnyPlaybackUrl ?? sourceRecording.recording.videoUrl,
      clip.bunnyVideoId,
    );
    return {
      id: clip.id,
      title: clip.momentLabel,
      ...media,
      date: sourceRecording.recording.date,
      timeSlot: sourceRecording.recording.timeSlot,
      startTime: Number(clip.startTime),
      endTime: Number(clip.endTime),
      playbackStartTime: hasDedicatedPlayback ? undefined : Number(clip.startTime),
      playbackEndTime: hasDedicatedPlayback ? undefined : Number(clip.endTime),
    };
  }));
  const clips = clipResults.filter((clip) => clip !== null);

  res.json({ panorama, clips });
});

export default router;
