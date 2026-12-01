import { and, ilike, inArray, isNull } from "drizzle-orm";
import { db, fieldsTable, footageRequestsTable } from "@workspace/db";
import {
  BUNNY_CDN_HOSTNAME,
  getBunnyPlaybackUrl,
} from "./bunny";
import {
  courtFromCamera,
  ensureRecordingForVideoWithStatus,
  ensureRecordingRowForVideo,
} from "./liveAnalysis";
import {
  fetchStreamlessRecordingMetadata,
  parseAmmanLocalDateTime,
} from "./streamlessRecordingMetadata";
import {
  normalizeUhdVideoGuid,
  storageRenditionPlaylistUrl,
} from "./uhdPlayback";

type JsonObject = Record<string, unknown>;

export type AdminJobRecordingResult = {
  recordingId: number;
  created: boolean;
};

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function secondsLabel(seconds: number): string {
  const rounded = Math.max(1, Math.round(seconds));
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

function cameraCourt(value: string): string | null {
  const court = courtFromCamera(value);
  return /^cam\d+$/i.test(court) ? court.toLowerCase() : null;
}

export async function fieldIdForCamera(camera: string): Promise<number> {
  const court = cameraCourt(camera);
  if (!court) throw new Error("The completed job has an invalid camera name");
  const cameraNumber = court.slice(3);
  const cameraNames = [court, `camera${cameraNumber}`];
  const fields = await db.select({ id: fieldsTable.id })
    .from(fieldsTable)
    .where(inArray(fieldsTable.cameraId, cameraNames));
  const uniqueIds = [...new Set(fields.map((field) => field.id))];
  if (uniqueIds.length !== 1) {
    throw new Error(uniqueIds.length === 0
      ? `No field is mapped to ${court}`
      : `More than one field is mapped to ${court}`);
  }
  return uniqueIds[0];
}

function requestedWindow(job: JsonObject): { start: string | null; end: string | null } {
  const requested = asObject(job.requested);
  return {
    start: stringValue(requested?.start) ?? stringValue(job.start),
    end: stringValue(requested?.end) ?? stringValue(job.end),
  };
}

/**
 * Register a completed Admin → Live job once the control server returns a
 * videoId. Streamless jobs prefer their Storage metadata; regular Bunny jobs
 * use the requested Amman window carried on the job response.
 */
export async function registerCompletedAdminCameraJob(
  cameraAlias: string,
  rawJob: unknown,
): Promise<AdminJobRecordingResult | null> {
  const job = asObject(rawJob);
  if (!job) return null;
  const status = stringValue(job.status)?.toLowerCase();
  if (status !== "done" && status !== "completed") return null;

  const videoId = normalizeUhdVideoGuid(stringValue(job.videoId));
  if (!videoId) return null;

  const routeCamera = cameraCourt(cameraAlias);
  if (!routeCamera) throw new Error("The completed job has an invalid camera alias");

  const streamless = job.streamless === true
    || (stringValue(job.playbackUrl) ?? stringValue(job.playback))?.includes("/vod/") === true;
  const metadata = streamless ? await fetchStreamlessRecordingMetadata(videoId) : null;
  const camera = metadata?.camera ?? routeCamera;
  if (cameraCourt(camera) !== routeCamera) {
    throw new Error("Storage metadata camera does not match the completed job");
  }

  const window = requestedWindow(job);
  const startValue = metadata?.startAmman ?? window.start;
  const endValue = metadata?.endAmman ?? window.end;
  const start = parseAmmanLocalDateTime(startValue);
  const end = parseAmmanLocalDateTime(endValue);
  if (!start || !end || end.wallClockMs <= start.wallClockMs) {
    throw new Error("The completed job has no valid Amman recording window");
  }

  const bodyDuration = typeof job.durationSeconds === "number" ? job.durationSeconds : null;
  const durationSeconds = metadata?.durationSeconds
    ?? (bodyDuration !== null && Number.isFinite(bodyDuration) && bodyDuration > 0
      ? bodyDuration
      : (end.wallClockMs - start.wallClockMs) / 1000);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("The completed job has no valid recording duration");
  }

  // If this video already belongs to a completed owner booking, let that row's
  // field, date, and visibility remain authoritative instead of creating a
  // separate hidden Admin row for the same video.
  const [ownerRequest] = await db.select().from(footageRequestsTable)
    .where(and(
      isNull(footageRequestsTable.academyId),
      inArray(footageRequestsTable.status, ["ready", "partial"]),
      ilike(footageRequestsTable.videoId, videoId),
    ))
    .limit(1);
  if (ownerRequest) {
    const ownerResult = await ensureRecordingForVideoWithStatus(
      ownerRequest,
      videoId,
      ownerRequest.deliveredSeconds ?? ownerRequest.requestedSeconds,
      /^s-[a-f0-9]{32}$/i.test(ownerRequest.shareToken ?? ""),
    );
    return { recordingId: ownerResult.id, created: ownerResult.created };
  }

  const fieldId = await fieldIdForCamera(camera);
  const videoUrl = streamless
    ? storageRenditionPlaylistUrl(videoId, "8k")
    : isBunnyStorageConfigured()
      ? storageRenditionPlaylistUrl(videoId, "play")
      : "";
  if (!videoUrl) throw new Error("Bunny Storage playback is not configured");

  const result = await ensureRecordingRowForVideo(videoId, {
    fieldId,
    court: routeCamera,
    date: start.date,
    timeSlot: start.time,
    duration: secondsLabel(durationSeconds),
    videoUrl,
    isVisible: true,
  });
  return { recordingId: result.id, created: result.created };
}
