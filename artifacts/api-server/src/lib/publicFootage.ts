import type { Request } from "express";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  academiesTable,
  academyMembersTable,
  academyPlayerGuardiansTable,
  academyPlayersTable,
  academyRecordingsTable,
  academySessionsTable,
  db,
  fieldOwnersTable,
  fieldsTable,
  footageRequestsTable,
  recordingSchedulesTable,
  recordingsTable,
  venuePitchesTable,
} from "@workspace/db";
import { getLocalUserRecord } from "./clerkUserBridge";
import { kitRoleForRecording, kitRoleForVideo } from "./cameraKitAccess";
import { matchesRecordingSchedule, type RecordingVisibilitySchedule } from "./recordingVisibility";

export type PublicFootageViewer = NonNullable<Awaited<ReturnType<typeof getLocalUserRecord>>> | null;

export type PublicFootageContext = {
  viewer: PublicFootageViewer;
  isAdmin: boolean;
  schedulesByField: Map<number, RecordingVisibilitySchedule[]>;
};

export function extractBunnyVideoId(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.includes("/") && !value.includes(":")) return value;
  try {
    const parts = new URL(value).pathname.split("/").filter(Boolean);
    const guid = parts.find((part) =>
      /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(part),
    );
    if (guid) return guid;
    if (parts[0]?.toLowerCase() === "vod" && parts[1]) return parts[1];
    return parts[0] ?? null;
  } catch {
    return value;
  }
}

export function parseRecordingTitleTimestamp(title: string): { date: string; timeSlot: string } | null {
  const isoMatch = title.match(/(\d{4}-\d{2}-\d{2})_(\d{1,2}:\d{2})/);
  if (isoMatch) {
    const [hourText, minute] = isoMatch[2].split(":");
    const hour = Number(hourText);
    if (hour >= 0 && hour <= 23) {
      return { date: isoMatch[1], timeSlot: `${String(hour).padStart(2, "0")}:${minute}` };
    }
  }

  const underscoreDateMatch = title.match(/(\d{4})_(\d{2})_(\d{2})_(\d{1,2}:\d{2})/);
  if (underscoreDateMatch) {
    const [, year, month, day, time] = underscoreDateMatch;
    const [hourText, minute] = time.split(":");
    const hour = Number(hourText);
    if (hour >= 0 && hour <= 23 && Number(minute) <= 59) {
      return {
        date: `${year}-${month}-${day}`,
        timeSlot: `${String(hour).padStart(2, "0")}:${minute}`,
      };
    }
  }

  const compactMatch = title.match(/(\d{8})(\d{6})/);
  if (compactMatch) {
    const [, datePart, timePart] = compactMatch;
    const hour = Number(timePart.slice(0, 2));
    const minute = Number(timePart.slice(2, 4));
    if (hour <= 23 && minute <= 59) {
      return {
        date: `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)}`,
        timeSlot: `${timePart.slice(0, 2)}:${timePart.slice(2, 4)}`,
      };
    }
  }

  return null;
}

export async function createPublicFootageContext(
  req: Request,
  fieldIds: number[] = [],
): Promise<PublicFootageContext> {
  const viewer = await getLocalUserRecord(req);
  const schedules = await db
    .select({
      fieldId: recordingSchedulesTable.fieldId,
      allowedDate: recordingSchedulesTable.allowedDate,
      startTime: recordingSchedulesTable.startTime,
      endTime: recordingSchedulesTable.endTime,
    })
    .from(recordingSchedulesTable)
    .where(fieldIds.length > 0 ? inArray(recordingSchedulesTable.fieldId, fieldIds) : undefined);

  const schedulesByField = new Map<number, RecordingVisibilitySchedule[]>();
  for (const schedule of schedules) {
    const existing = schedulesByField.get(schedule.fieldId) ?? [];
    existing.push({
      allowedDate: schedule.allowedDate,
      startTime: schedule.startTime,
      endTime: schedule.endTime,
    });
    schedulesByField.set(schedule.fieldId, existing);
  }

  return {
    viewer,
    isAdmin: viewer?.isAdmin === true,
    schedulesByField,
  };
}

export function isPublicRecordingInContext(
  recording: typeof recordingsTable.$inferSelect,
  field: typeof fieldsTable.$inferSelect,
  context: PublicFootageContext,
): boolean {
  if (context.isAdmin) return true;
  // This is an explicit per-recording admin override. Keep field-level hiding
  // authoritative, but do not require a second schedule match after an admin
  // has marked the imported recording visible.
  return !field.isHidden && recording.isVisible;
}

/** A venue owner can view private recordings from the fields attached to their venue. */
export function canVenueOwnerViewVideo(
  viewer: Pick<NonNullable<PublicFootageViewer>, "id" | "isGuest" | "isDisabled"> | null,
  videoId: string,
  recordings: Array<{ fieldId: number; videoUrl: string | null }>,
  ownedVenueFieldIds: ReadonlySet<number>,
): boolean {
  if (!viewer || viewer.isGuest || viewer.isDisabled) return false;
  return recordings.some((recording) =>
    ownedVenueFieldIds.has(recording.fieldId)
    && extractBunnyVideoId(recording.videoUrl) === videoId,
  );
}

export function canViewPinnedAcademyRecording(
  viewerId: number,
  recording: { academyId: number; sessionSquadId: number | null },
  memberAcademyIds: Set<number>,
  players: Array<{
    id: number;
    academyId: number;
    squadId: number | null;
    userId: number | null;
    isActive: boolean;
  }>,
  guardianPlayerIds: Set<number>,
): boolean {
  if (memberAcademyIds.has(recording.academyId)) return true;
  return players.some((player) => (
    player.isActive
    && player.academyId === recording.academyId
    && (recording.sessionSquadId === null || player.squadId === recording.sessionSquadId)
    && (player.userId === viewerId || guardianPlayerIds.has(player.id))
  ));
}

export function isPublicBunnyVideoInContext(
  field: typeof fieldsTable.$inferSelect,
  context: PublicFootageContext,
  date: string | null,
  timeSlot: string | null,
): boolean {
  if (context.isAdmin) return true;
  if (field.isHidden) return false;
  if (!date || !timeSlot) return false;
  return matchesRecordingSchedule(date, timeSlot, context.schedulesByField.get(field.id) ?? []);
}

/**
 * Apply the same visibility rule to a video returned from a Bunny collection
 * that the media proxy applies when the browser requests its manifest.
 *
 * Imported rows are authoritative: an admin-visible imported recording is
 * public without a schedule, and a hidden imported recording must not become
 * public again just because its Bunny title contains a scheduled timestamp.
 * Unimported videos may still be shown when their title identifies a scheduled
 * public recording.
 */
export function isPublicBunnyCollectionVideo(
  field: typeof fieldsTable.$inferSelect,
  videoId: string,
  title: string,
  context: PublicFootageContext,
  importedRecordings: Array<Pick<typeof recordingsTable.$inferSelect, "videoUrl" | "isVisible">>,
): boolean {
  if (context.isAdmin) return true;
  if (field.isHidden) return false;

  const matchingRecordings = importedRecordings.filter(
    (recording) => extractBunnyVideoId(recording.videoUrl) === videoId,
  );
  if (matchingRecordings.length > 0) {
    return matchingRecordings.some((recording) => recording.isVisible);
  }

  const timestamp = parseRecordingTitleTimestamp(title);
  return Boolean(
    timestamp
    && isPublicBunnyVideoInContext(
      field,
      context,
      timestamp.date,
      timestamp.timeSlot,
    ),
  );
}

export async function isActiveOwnerVideo(videoId: string): Promise<boolean> {
  const [request] = await db
    .select({ id: footageRequestsTable.id })
    .from(footageRequestsTable)
    .where(and(
      eq(footageRequestsTable.videoId, videoId),
      eq(footageRequestsTable.shareRevoked, false),
      inArray(footageRequestsTable.status, ["ready", "partial"]),
    ))
    .limit(1);

  if (!request) return false;

  const [activeShare] = await db
    .select({ shareExpiresAt: footageRequestsTable.shareExpiresAt })
    .from(footageRequestsTable)
    .where(eq(footageRequestsTable.id, request.id));

  return Boolean(activeShare?.shareExpiresAt && activeShare.shareExpiresAt.getTime() > Date.now());
}

export async function canCreateClipFromVideo(req: Request, videoId: string): Promise<boolean> {
  const context = await createPublicFootageContext(req);
  if (context.isAdmin) return true;
  if (await isActiveOwnerVideo(videoId)) return true;

  const recordings = await db
    .select({ recording: recordingsTable, field: fieldsTable })
    .from(recordingsTable)
    .innerJoin(fieldsTable, eq(recordingsTable.fieldId, fieldsTable.id));

  if (recordings.some(({ recording, field }) => (
    extractBunnyVideoId(recording.videoUrl) === videoId
    && isPublicRecordingInContext(recording, field, context)
  ))) return true;

  // Owners and coaches clip their own academy's recordings in the academy
  // console (Recordings), public or not.
  if (await isAcademyMemberVideo(context.viewer, videoId)) return true;
  // A portable camera's game: whoever can use that game clips it.
  return isKitGameVideo(context.viewer, videoId);
}

/** Is `videoId` exactly the footage of a portable-camera game this signed-in viewer can use? */
async function isKitGameVideo(viewer: PublicFootageViewer, videoId: string): Promise<boolean> {
  if (!viewer || viewer.isGuest || viewer.isDisabled) return false;
  return (await kitRoleForVideo(videoId, { id: viewer.id, isAdmin: viewer.isAdmin === true })) != null;
}

/** Is `videoId` a recording attached to an academy this signed-in viewer is a member of? */
async function isAcademyMemberVideo(viewer: PublicFootageViewer, videoId: string): Promise<boolean> {
  if (!viewer || viewer.isGuest || viewer.isDisabled) return false;
  const rows = await db
    .select({ videoUrl: recordingsTable.videoUrl })
    .from(academyRecordingsTable)
    .innerJoin(recordingsTable, eq(recordingsTable.id, academyRecordingsTable.recordingId))
    .innerJoin(academyMembersTable, and(
      eq(academyMembersTable.academyId, academyRecordingsTable.academyId),
      eq(academyMembersTable.userId, viewer.id),
    ));
  return rows.some((row) => extractBunnyVideoId(row.videoUrl) === videoId);
}

export async function canViewBunnyVideo(req: Request, videoId: string): Promise<boolean> {
  const context = await createPublicFootageContext(req);
  if (context.isAdmin) return true;

  const recordings = await db
    .select({ recording: recordingsTable, field: fieldsTable })
    .from(recordingsTable)
    .innerJoin(fieldsTable, eq(recordingsTable.fieldId, fieldsTable.id));

  if (recordings.some(({ recording, field }) => (
    extractBunnyVideoId(recording.videoUrl) === videoId
    && isPublicRecordingInContext(recording, field, context)
  ))) return true;

  const viewer = context.viewer;
  if (!viewer || viewer.isGuest || viewer.isDisabled) return false;

  // A portable camera's game: its owner, and the academy it was recorded for, watch it
  // (exact video id of the game's own footage).
  if (await isKitGameVideo(viewer, videoId)) return true;

  const ownerRequests = await db
    .select({
      fieldId: footageRequestsTable.fieldId,
      shareToken: footageRequestsTable.shareToken,
    })
    .from(footageRequestsTable)
    .where(and(
      eq(footageRequestsTable.videoId, videoId),
      isNull(footageRequestsTable.academyId),
      inArray(footageRequestsTable.status, ["ready", "partial"]),
    ));
  const ownerRequestFieldIds = [...new Set(ownerRequests
    .filter((row) => /^s-[a-f0-9]{32}$/i.test(row.shareToken ?? ""))
    .map((row) => row.fieldId))];
  if (ownerRequestFieldIds.length > 0) {
    const ownedRequests = await db
      .select({ fieldId: fieldOwnersTable.fieldId })
      .from(fieldOwnersTable)
      .where(and(
        eq(fieldOwnersTable.userId, viewer.id),
        inArray(fieldOwnersTable.fieldId, ownerRequestFieldIds),
      ))
      .limit(1);
    if (ownedRequests.length > 0) return true;
  }

  const ownedAcademyVideos = await db.select({ videoUrl: recordingsTable.videoUrl })
    .from(academyRecordingsTable)
    .innerJoin(recordingsTable, eq(recordingsTable.id, academyRecordingsTable.recordingId))
    .innerJoin(academyMembersTable, and(
      eq(academyMembersTable.academyId, academyRecordingsTable.academyId),
      eq(academyMembersTable.userId, viewer.id),
      eq(academyMembersTable.role, "owner"),
    ));
  if (ownedAcademyVideos.some((row) => extractBunnyVideoId(row.videoUrl) === videoId)) return true;

  const venueRows = await db.select({
    fieldId: academiesTable.fieldId,
    pitchFieldId: venuePitchesTable.fieldId,
  }).from(academiesTable)
    .innerJoin(academyMembersTable, and(
      eq(academyMembersTable.academyId, academiesTable.id),
      eq(academyMembersTable.userId, viewer.id),
      eq(academyMembersTable.role, "owner"),
    ))
    .leftJoin(venuePitchesTable, eq(venuePitchesTable.academyId, academiesTable.id))
    .where(eq(academiesTable.kind, "venue"));
  const ownedVenueFieldIds = new Set<number>();
  for (const row of venueRows) {
    ownedVenueFieldIds.add(row.fieldId);
    if (row.pitchFieldId !== null) ownedVenueFieldIds.add(row.pitchFieldId);
  }
  if (canVenueOwnerViewVideo(
    viewer,
    videoId,
    recordings.map(({ recording, field }) => ({ fieldId: field.id, videoUrl: recording.videoUrl })),
    ownedVenueFieldIds,
  )) return true;

  const attachedRecordings = await db
    .select({
      academyId: academyRecordingsTable.academyId,
      sessionSquadId: academySessionsTable.squadId,
      videoUrl: recordingsTable.videoUrl,
    })
    .from(academyRecordingsTable)
    .innerJoin(recordingsTable, eq(recordingsTable.id, academyRecordingsTable.recordingId))
    .innerJoin(academySessionsTable, and(
      eq(academySessionsTable.id, academyRecordingsTable.sessionId),
      eq(academySessionsTable.academyId, academyRecordingsTable.academyId),
    ));

  const matching = attachedRecordings.filter(
    (recording) => extractBunnyVideoId(recording.videoUrl) === videoId,
  );
  if (matching.length === 0) return false;

  const academyIds = [...new Set(matching.map(({ academyId }) => academyId))];
  const memberRows = await db
    .select({ academyId: academyMembersTable.academyId })
    .from(academyMembersTable)
    .where(and(
      eq(academyMembersTable.userId, viewer.id),
      inArray(academyMembersTable.academyId, academyIds),
    ));
  const memberAcademyIds = new Set(memberRows.map(({ academyId }) => academyId));
  if (matching.some(({ academyId }) => memberAcademyIds.has(academyId))) return true;

  const players = await db
    .select({
      id: academyPlayersTable.id,
      academyId: academyPlayersTable.academyId,
      squadId: academyPlayersTable.squadId,
      userId: academyPlayersTable.userId,
      isActive: academyPlayersTable.isActive,
    })
    .from(academyPlayersTable)
    .where(and(
      eq(academyPlayersTable.isActive, true),
      inArray(academyPlayersTable.academyId, academyIds),
    ));
  if (players.length === 0) return false;

  const guardianRows = await db
    .select({ playerId: academyPlayerGuardiansTable.playerId })
    .from(academyPlayerGuardiansTable)
    .where(and(
      eq(academyPlayerGuardiansTable.userId, viewer.id),
      inArray(academyPlayerGuardiansTable.playerId, players.map(({ id }) => id)),
    ));
  const guardianPlayerIds = new Set(guardianRows.map(({ playerId }) => playerId));

  return matching.some((recording) => canViewPinnedAcademyRecording(
    viewer.id,
    recording,
    memberAcademyIds,
    players,
    guardianPlayerIds,
  ));
}

/** Check access to one imported recording so callers can choose a bundle row
 * whose sidecar data belongs to a recording this viewer is allowed to open. */
export async function canViewRecording(req: Request, recordingId: number): Promise<boolean> {
  const context = await createPublicFootageContext(req);
  const [record] = await db
    .select({ recording: recordingsTable, field: fieldsTable })
    .from(recordingsTable)
    .innerJoin(fieldsTable, eq(recordingsTable.fieldId, fieldsTable.id))
    .where(eq(recordingsTable.id, recordingId))
    .limit(1);
  if (!record) return false;
  if (isPublicRecordingInContext(record.recording, record.field, context)) return true;
  const viewer = context.viewer;
  if (!viewer || viewer.isGuest || viewer.isDisabled) return false;
  if ((await kitRoleForRecording(recordingId, { id: viewer.id, isAdmin: viewer.isAdmin === true })) != null) return true;
  const attached = await db
    .select({
      academyId: academyRecordingsTable.academyId,
      sessionSquadId: academySessionsTable.squadId,
    })
    .from(academyRecordingsTable)
    .innerJoin(academySessionsTable, and(
      eq(academySessionsTable.id, academyRecordingsTable.sessionId),
      eq(academySessionsTable.academyId, academyRecordingsTable.academyId),
    ))
    .where(eq(academyRecordingsTable.recordingId, recordingId));
  if (!attached.length) return false;
  const academyIds = [...new Set(attached.map(({ academyId }) => academyId))];
  const memberRows = await db.select({ academyId: academyMembersTable.academyId })
    .from(academyMembersTable)
    .where(and(eq(academyMembersTable.userId, viewer.id), inArray(academyMembersTable.academyId, academyIds)));
  const memberAcademyIds = new Set(memberRows.map(({ academyId }) => academyId));
  if (attached.some(({ academyId }) => memberAcademyIds.has(academyId))) return true;
  const players = await db.select({
    id: academyPlayersTable.id,
    academyId: academyPlayersTable.academyId,
    squadId: academyPlayersTable.squadId,
    userId: academyPlayersTable.userId,
    isActive: academyPlayersTable.isActive,
  }).from(academyPlayersTable)
    .where(and(eq(academyPlayersTable.isActive, true), inArray(academyPlayersTable.academyId, academyIds)));
  if (!players.length) return false;
  const guardians = await db.select({ playerId: academyPlayerGuardiansTable.playerId })
    .from(academyPlayerGuardiansTable)
    .where(and(eq(academyPlayerGuardiansTable.userId, viewer.id), inArray(academyPlayerGuardiansTable.playerId, players.map(({ id }) => id))));
  const guardianPlayerIds = new Set(guardians.map(({ playerId }) => playerId));
  return attached.some((recording) => canViewPinnedAcademyRecording(
    viewer.id, { academyId: recording.academyId, sessionSquadId: recording.sessionSquadId },
    memberAcademyIds, players, guardianPlayerIds,
  ));
}