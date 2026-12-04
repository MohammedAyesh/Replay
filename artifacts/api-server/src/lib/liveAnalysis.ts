import { and, desc, eq, ilike, like, notInArray, or, sql } from "drizzle-orm";
import { academySessionsTable, analysisJobsTable, cameraSetupsTable, db, recordingsTable, type FootageRequest } from "@workspace/db";
import { BUNNY_CDN_HOSTNAME } from "./bunny";
import { logger } from "./logger";
import { getSettingValue } from "./settings";
import { isKitField } from "./cameraKitModels";
import { normalizeUhdVideoGuid, storageRenditionPlaylistUrl } from "./uhdPlayback";

/**
 * Bookings analysed while they are played.
 *
 * vps1 watches every booking for its real kick-off and analyses it on a rented
 * GPU as the footage comes off the camera (liveanalysis/live_runner.py), so the
 * bundle is ready shortly after the whistle. What it cannot do is attach that
 * bundle to anything: the app only takes bundles through an analysis job on a
 * recording. This queues that job the moment a booking's footage is ready,
 * with params.liveJob naming the VPS job, and the cloud GPU worker then uploads
 * the live bundle instead of analysing the recording again (or analyses it
 * normally if the live run failed or never happened).
 *
 * Off unless the "stats.liveAnalysis" setting is on for the booking's field.
 */
export const LIVE_ANALYSIS_SETTING = "stats.liveAnalysis";

export type RecordingVideoRowInput = {
  fieldId: number;
  court: string;
  date: string;
  timeSlot: string;
  duration: string;
  videoUrl: string;
  isVisible?: boolean;
};

/**
 * A video ID is the durable identity shared by Bunny Stream and Storage URLs.
 * Serialize concurrent completion polls and imports so the same media cannot
 * create two rows before either request sees the other's insert.
 */
export async function ensureRecordingRowForVideo(
  rawVideoId: string,
  values: RecordingVideoRowInput,
): Promise<{ id: number; created: boolean }> {
  const trimmedVideoId = rawVideoId.trim();
  // New Storage imports and Admin camera jobs use Bunny GUIDs. Older owner
  // footage records can carry opaque path-safe IDs, so keep supporting those
  // instead of making the shared recording helper break legacy completions.
  const videoId = normalizeUhdVideoGuid(trimmedVideoId)
    ?? (/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(trimmedVideoId) ? trimmedVideoId : null);
  if (!videoId) throw new Error("Invalid recording video ID");
  const lockId = videoId.toLowerCase();
  const likeVideoId = videoId.replace(/[\\%_]/g, "\\$&");

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockId}))`);
    const [existing] = await tx
      .select({ id: recordingsTable.id })
      .from(recordingsTable)
      .where(ilike(recordingsTable.videoUrl, `%/${likeVideoId}/%`))
      .limit(1);
    if (existing) return { id: existing.id, created: false };

    const [inserted] = await tx
      .insert(recordingsTable)
      .values(values)
      .returning({ id: recordingsTable.id });
    return { id: inserted.id, created: true };
  });
}

export type LiveAnalysisOutcome =
  | { queued: true; jobId: number; recordingId: number }
  | { queued: false; reason: string; recordingId?: number };

/** cam1 / camera1 / anything else -> the court name the pipeline expects ("cam1"). */
export function courtFromCamera(cameraId: string): string {
  const m = /^cam(?:era)?(\d+)$/i.exec(cameraId.trim());
  return m ? `cam${m[1]}` : cameraId.trim();
}

function durationLabel(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Ensures a completed booking has a recordings row for its video. */
export async function ensureRecordingForVideoWithStatus(
  row: FootageRequest,
  videoId: string,
  seconds: number,
  streamlessStorage = false,
  options: { isVisible?: boolean } = {},
): Promise<{ id: number; created: boolean }> {
  const [date, time = ""] = row.startLocal.trim().split(/\s+/);
  return ensureRecordingRowForVideo(videoId, {
    fieldId: row.fieldId,
    court: courtFromCamera(row.cameraId),
    date,
    timeSlot: time.slice(0, 5),
    duration: durationLabel(seconds),
    videoUrl: streamlessStorage
      ? storageRenditionPlaylistUrl(videoId, "8k")
      : `https://${BUNNY_CDN_HOSTNAME}/${videoId}/playlist.m3u8`,
    isVisible: options.isVisible ?? row.academyId === null,
  });
}

export async function ensureRecordingForVideo(
  row: FootageRequest,
  videoId: string,
  seconds: number,
  streamlessStorage = false,
  options: { isVisible?: boolean } = {},
): Promise<number> {
  const result = await ensureRecordingForVideoWithStatus(row, videoId, seconds, streamlessStorage, options);
  // Existing visibility choices remain authoritative; the caller's default
  // applies only when the media has not been added to the library yet.
  return result.id;
}

/** Is "Analyse bookings during the match" on for this field? Never throws: off on error. */
export async function liveAnalysisEnabled(fieldId: number): Promise<boolean> {
  try {
    return (await getSettingValue<boolean>(LIVE_ANALYSIS_SETTING, { fieldId })) === true;
  } catch (error) {
    logger.warn({ fieldId, error }, "Could not read the live analysis setting; treating it as off");
    return false;
  }
}

/** The analyse choice of the portable-camera game a booking was made for; null when it isn't one. */
async function kitGameAnalyse(requestId: number): Promise<boolean | null> {
  try {
    const [setup] = await db.select({ analyse: cameraSetupsTable.analyse })
      .from(cameraSetupsTable)
      .where(eq(cameraSetupsTable.footageRequestId, requestId))
      .orderBy(desc(cameraSetupsTable.id))
      .limit(1);
    return setup ? setup.analyse : null;
  } catch {
    return null; // a database without 0086
  }
}

/**
 * Will a booking be analysed? A portable-camera game follows its own choice (on by default);
 * any other booking is analysed when its field setting is on or it is on a portable kit's field.
 * Given only a field id, the field rule answers.
 */
export async function shouldAnalyseBooking(booking: number | Pick<FootageRequest, "id" | "fieldId">): Promise<boolean> {
  if (typeof booking !== "number") {
    const choice = await kitGameAnalyse(booking.id);
    if (choice !== null) return choice;
  }
  const fieldId = typeof booking === "number" ? booking : booking.fieldId;
  return (await liveAnalysisEnabled(fieldId)) || (await isKitField(fieldId));
}

async function trainingModeForBooking(row: FootageRequest): Promise<boolean> {
  const [setup] = await db.select({ kind: cameraSetupsTable.kind })
    .from(cameraSetupsTable)
    .where(eq(cameraSetupsTable.footageRequestId, row.id))
    .limit(1);
  if (setup) return setup.kind !== "match";
  if (row.academyId === null) return false;
  const [session] = await db.select({ type: academySessionsTable.type })
    .from(academySessionsTable)
    .where(and(
      eq(academySessionsTable.footageRequestId, row.id),
      eq(academySessionsTable.academyId, row.academyId),
    ))
    .limit(1);
  // An explicit match session stays in match mode. Academy footage without a
  // linked session is training footage; non-academy bookings never opt in.
  return session ? session.type === "training" : true;
}

async function recordingsForBooking(row: FootageRequest, videoId: string | null) {
  const conditions = [
    ...(videoId ? [like(recordingsTable.videoUrl, `%/${videoId}/%`)] : []),
    ...(row.vpsJobId ? [like(recordingsTable.videoUrl, `%${row.vpsJobId}%`)] : []),
  ];
  if (!conditions.length) return [];
  return db.select({ id: recordingsTable.id, videoUrl: recordingsTable.videoUrl })
    .from(recordingsTable)
    .where(or(...conditions));
}

async function existingAnalysisForBooking(row: FootageRequest, recordingIds: number[]) {
  const associations = [
    sql`${analysisJobsTable.params} ->> 'footageRequestId' = ${String(row.id)}`,
  ];
  if (row.vpsJobId) {
    associations.push(sql`${analysisJobsTable.params} ->> 'liveJob' = ${row.vpsJobId}`);
  }
  for (const recordingId of recordingIds) {
    associations.push(
      sql`${analysisJobsTable.recordingId} = ${recordingId}`,
      sql`${analysisJobsTable.sourceRecordingIds} @> ${JSON.stringify([recordingId])}::jsonb`,
      sql`${analysisJobsTable.bundleRecordingIds} @> ${JSON.stringify([recordingId])}::jsonb`,
    );
  }
  const [job] = await db.select().from(analysisJobsTable)
    .where(and(
      notInArray(analysisJobsTable.status, ["failed", "cancelled"]),
      or(...associations),
    ))
    .orderBy(
      sql`CASE WHEN ${analysisJobsTable.status} = 'succeeded' THEN 0 ELSE 1 END`,
      desc(analysisJobsTable.createdAt),
    )
    .limit(1);
  return job ?? null;
}

async function linkExistingAnalysisToBooking(
  row: FootageRequest,
  job: typeof analysisJobsTable.$inferSelect,
  recordingId?: number,
): Promise<number> {
  const linkedRecordingId = recordingId ?? job.recordingId;
  await db.update(analysisJobsTable)
    .set({
      recordingId: linkedRecordingId,
      params: { ...job.params, footageRequestId: row.id },
      updatedAt: new Date(),
    })
    .where(eq(analysisJobsTable.id, job.id));
  logger.info({
    analysisJobId: job.id,
    footageRequestId: row.id,
    recordingId: linkedRecordingId,
    status: job.status,
  }, "Linked existing analysis to completed footage booking");
  return linkedRecordingId;
}

export async function queueLiveAnalysisForBooking(
  row: FootageRequest,
  videoId: string | null,
  deliveredSeconds: number | null,
  streamlessStorage = false,
): Promise<LiveAnalysisOutcome> {
  const matchedRecordings = await recordingsForBooking(row, videoId);
  const videoRecording = videoId
    ? matchedRecordings.find((recording) => recording.videoUrl.includes(`/${videoId}/`))
    : undefined;
  const relatedRecordingIds = [...new Set(matchedRecordings.map((recording) => recording.id))];
  let recordingId = videoRecording?.id;

  const existing = await existingAnalysisForBooking(row, relatedRecordingIds);
  if (existing) {
    if (!recordingId && videoId) {
      recordingId = await ensureRecordingForVideo(
        row,
        videoId,
        deliveredSeconds ?? row.requestedSeconds,
        streamlessStorage,
      );
    }
    const linkedRecordingId = await linkExistingAnalysisToBooking(row, existing, recordingId);
    return {
      queued: false,
      reason: `existing analysis job #${existing.id} linked`,
      recordingId: linkedRecordingId,
    };
  }

  if (!videoId || !row.vpsJobId) return { queued: false, reason: "no video or no VPS job" };
  if (!(await shouldAnalyseBooking(row))) return { queued: false, reason: "setting off for this field" };

  recordingId ??= await ensureRecordingForVideo(
    row,
    videoId,
    deliveredSeconds ?? row.requestedSeconds,
    streamlessStorage,
  );
  // Recheck after resolving/creating the canonical video recording, so a job
  // linked through that recording is reused instead of being duplicated.
  const existingAfterRecording = await existingAnalysisForBooking(row, [...new Set([...relatedRecordingIds, recordingId])]);
  if (existingAfterRecording) {
    const linkedRecordingId = await linkExistingAnalysisToBooking(row, existingAfterRecording, recordingId);
    return {
      queued: false,
      reason: `existing analysis job #${existingAfterRecording.id} linked`,
      recordingId: linkedRecordingId,
    };
  }

  const [job] = await db
    .insert(analysisJobsTable)
    .values({
      recordingId,
      sourceRecordingIds: [recordingId],
      matchStartSeconds: 0,
      params: {
        liveJob: row.vpsJobId,
        footageRequestId: row.id,
        ...(await trainingModeForBooking(row) ? { training: true } : {}),
      },
      createdBy: row.requestedBy,
    })
    .returning({ id: analysisJobsTable.id });
  logger.info({ jobId: job.id, recordingId, footageRequestId: row.id, vpsJobId: row.vpsJobId },
    "Booking analysis queued (live bundle)");
  return { queued: true, jobId: job.id, recordingId };
}
