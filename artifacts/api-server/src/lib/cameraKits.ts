/**
 * Portable cameras (Labs, hidden): kits, set-ups and their calibration.
 *
 * A set-up is one kit at one pitch from mounting to stop. It books the kit's
 * camera through the same footage ledger as every other recording (on the kit's
 * hidden field), and when the footage and its analysis are in, vps1 measures the
 * pitch (autocal) and posts the result here. Whoever set up the mast typed its
 * height; nothing here assumes one.
 *
 * Whether the size can be trusted is decided here, not on vps1: within 3% of the
 * pitch's saved size (and the owner lets us) it is used straight away; otherwise
 * it waits for the owner on the Cameras page and stats show "pitch not confirmed".
 */
import crypto from "node:crypto";
import { and, desc, eq, gte, ilike, inArray, isNotNull, isNull, like, lt, ne, or, sql, type SQL } from "drizzle-orm";
import {
  academyMembersTable,
  analysisJobsTable,
  cameraKitsTable,
  cameraSetupsTable,
  db,
  fieldsTable,
  footageRequestsTable,
  recordingsTable,
  venuePitchesTable,
  type CameraKit,
  type CameraSetup,
  type FootageRequest,
  type KitCalibration,
  type PitchMarks,
  type PitchPolylines,
  PITCH_LINES,
  type TrackingPitchModel,
} from "@workspace/db";
import { sourceVideoGuidFromUrl } from "./analysisJobs";
import { getBunnyProxiedThumbnailUrl } from "./bunny";
import { isStreamlessStorageVideoUrl, normalizeUhdVideoGuid, storageThumbnailProxyUrl } from "./uhdPlayback";

import { kitRole, type KitRole, type KitUser } from "./cameraKitAccess";
import { cancelFootageRequest, createFootageRequest, startCameraJob } from "./footageBooking";
import { ensureRecordingForVideo, queueLiveAnalysisForBooking } from "./liveAnalysis";
import { logger } from "./logger";
import { parsePitchModel } from "./pitchModel";
import { getSettingValue } from "./settings";
import { TRUSTED } from "./cameraKitModels";
import { ammanLocal, wallMinutes } from "./venues/core";

export { kitRole, kitRoleForRecording, kitRoleForVideo, ownsCameras, setupRole, type KitRole, type KitUser } from "./cameraKitAccess";

export const PORTABLE_SETTING = "labs.portableCameras";
/** Agreement with the saved size that is used without asking. */
export const AUTO_APPROVE_TOLERANCE = 0.03;
/** A recording shorter than this after Stop is not worth pulling. */
const MIN_RECORDING_MINUTES = 2;
export const SETUP_MINUTES = [60, 90, 120, 180, 240] as const;
/** A game's share link lives this long, from when it is made or renewed. */
export const KIT_SHARE_LIFETIME_MS = 7 * 24 * 60 * 60_000;
export const GAMES_PAGE_SIZE = 20;

export class KitError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

// ─── Access ──────────────────────────────────────────────────────────────────

/** Hidden for now: admins, plus whoever an admin switched it on for (user, academy or field rule). */
export async function portableEnabled(user: KitUser, academyIds: number[] = []): Promise<boolean> {
  if (user.isAdmin) return true;
  try {
    if (await getSettingValue<boolean>(PORTABLE_SETTING, { userId: user.id }) === true) return true;
    for (const academyId of academyIds) {
      if (await getSettingValue<boolean>(PORTABLE_SETTING, { userId: user.id, academyId }) === true) return true;
    }
  } catch (error) {
    logger.warn({ error: (error as Error).message }, "Could not read the portable cameras setting; treating it as off");
  }
  return false;
}

// kitRole, setupRole, kitRoleForVideo and kitRoleForRecording live in lib/cameraKitAccess.ts.

export function newKitToken(): string {
  return crypto.randomBytes(12).toString("hex");
}

// ─── Wall time ───────────────────────────────────────────────────────────────

function wallFromMinutes(minutes: number): string {
  const d = new Date(minutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** The window a set-up records: from this minute, for `minutes`. */
export function recordingWindow(now: Date, minutes: number): { startLocal: string; endLocal: string; seconds: number } {
  const start = wallMinutes(ammanLocal(now));
  return { startLocal: wallFromMinutes(start), endLocal: wallFromMinutes(start + minutes), seconds: minutes * 60 };
}

// ─── Kits ────────────────────────────────────────────────────────────────────

/**
 * The field the kit's recordings are filed under. A camera that already has a field (a fixed
 * camera taken off its pole) keeps it, so no second field ever shares a camera; a new camera
 * gets a hidden one. Decided once.
 */
export async function ensureKitField(kit: CameraKit): Promise<number> {
  if (kit.fieldId) return kit.fieldId;
  const [existing] = await db.select({ id: fieldsTable.id }).from(fieldsTable).where(eq(fieldsTable.cameraId, kit.cameraId)).orderBy(fieldsTable.id).limit(1);
  if (existing) {
    await db.update(cameraKitsTable).set({ fieldId: existing.id, updatedAt: new Date() }).where(eq(cameraKitsTable.id, kit.id));
    return existing.id;
  }
  const [field] = await db.insert(fieldsTable).values({
    name: `${kit.name} (portable)`,
    location: "",
    isHidden: true,
    cameraId: kit.cameraId,
  }).returning({ id: fieldsTable.id });
  await db.update(cameraKitsTable).set({ fieldId: field.id, updatedAt: new Date() }).where(eq(cameraKitsTable.id, kit.id));
  return field.id;
}

/**
 * Claim a camera with the token on its sticker. Idempotent for its owner; a camera someone
 * else owns, or one that belongs to an academy, can't be claimed. The update is conditional,
 * so two people claiming at once can't both win.
 */
export async function claimKit(user: KitUser, rawToken: unknown, now = new Date()): Promise<CameraKit> {
  const token = typeof rawToken === "string" ? rawToken.trim().toLowerCase() : "";
  const [kit] = /^[0-9a-f]{24}$/.test(token) ? await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.token, token)) : [];
  if (!kit || kit.archived) throw new KitError("We don't know this sticker.", 404, "unknown");
  if (kit.ownerUserId === user.id) return kit;
  if (kit.ownerUserId != null) throw new KitError("claimed", 409, "claimed");
  if (kit.academyId != null) throw new KitError("academy", 409, "academy");
  const [claimed] = await db.update(cameraKitsTable)
    .set({ ownerUserId: user.id, claimedAt: now, updatedAt: now })
    .where(and(eq(cameraKitsTable.id, kit.id), isNull(cameraKitsTable.ownerUserId), isNull(cameraKitsTable.academyId), eq(cameraKitsTable.archived, false)))
    .returning();
  if (claimed) {
    logger.info({ kitId: kit.id, cameraId: kit.cameraId, userId: user.id }, "Camera claimed");
    return claimed;
  }
  const [after] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, kit.id));
  if (after?.ownerUserId === user.id) return after;
  throw new KitError("claimed", 409, "claimed");
}

export async function kitsForUser(user: KitUser): Promise<Array<CameraKit & { role: KitRole }>> {
  const kits = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.archived, false)).orderBy(cameraKitsTable.name);
  const out: Array<CameraKit & { role: KitRole }> = [];
  for (const kit of kits) {
    const role = await kitRole(user, kit);
    if (role) out.push({ ...kit, role });
  }
  return out;
}
export async function latestSetups(kitIds: number[]): Promise<Map<number, CameraSetup>> {
  const map = new Map<number, CameraSetup>();
  if (!kitIds.length) return map;
  const rows = await db.select().from(cameraSetupsTable)
    .where(inArray(cameraSetupsTable.kitId, kitIds))
    .orderBy(desc(cameraSetupsTable.createdAt));
  for (const row of rows) if (!map.has(row.kitId)) map.set(row.kitId, row);
  return map;
}

// ─── Set-up state ────────────────────────────────────────────────────────────

/**
 * Where a game goes once its footage is in: an analysed game waits for the pitch to be
 * measured; a game that isn't analysed has nothing to measure and is ready to watch.
 */
export function statusAfterFootage(setup: Pick<CameraSetup, "analyse">): "measuring" | "approved" {
  return setup.analyse ? "measuring" : "approved";
}

/** Keep a set-up's status in step with its footage: a finished window moves on to measuring. */
export async function syncSetup(setup: CameraSetup, now = new Date()): Promise<CameraSetup> {
  if (setup.status !== "recording") return setup;
  let request: FootageRequest | undefined;
  if (setup.footageRequestId) {
    [request] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId));
  }
  if (
    request?.status === "cancelled" && setup.stoppedAt && setup.startLocal
    && setup.endsAt && setup.stoppedAt.getTime() < setup.endsAt.getTime()
  ) {
    // Stopped early on the original booking (Stop couldn't confirm its cancel and kept it), and
    // the cancel reached vps1 after all: pull the played part, as a successful Stop does.
    const moved = await pullPlayedAfterLateCancel(setup, request, now);
    if (moved) return moved;
  }
  let next: CameraSetup["status"] | null = null;
  if (request?.status === "failed" || request?.status === "cancelled") next = "failed";
  else if (request && (request.status === "ready" || request.status === "partial")) next = statusAfterFootage(setup);
  else if (setup.endsAt && setup.endsAt.getTime() < now.getTime() - 60 * 60_000 && !request) next = "failed";
  if (!next) return setup;
  const [row] = await db.update(cameraSetupsTable)
    .set({ status: next, reviewNote: next === "failed" ? (request?.message ?? "The recording did not come through.") : setup.reviewNote, updatedAt: now })
    .where(and(eq(cameraSetupsTable.id, setup.id), eq(cameraSetupsTable.status, "recording")))
    .returning();
  return row ?? setup;
}

/**
 * Stop couldn't confirm its cancel and kept the booking (stopSetupRecording), but vps1 did cancel
 * it. Book the past-window pull for the played minutes (capped at the booked ones) and relink the
 * game, exactly as a successful Stop does. Exactly once: the relink happens under a row lock and
 * only while the game still points at the cancelled booking, so a second sync tick finds the new
 * pull and does nothing. Returns null when there is nothing to pull from (no kit): the game fails.
 */
async function pullPlayedAfterLateCancel(setup: CameraSetup, cancelled: FootageRequest, now: Date): Promise<CameraSetup | null> {
  const [kit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, setup.kitId));
  if (!kit || !setup.stoppedAt || !setup.startLocal) return null;
  const start = wallMinutes(setup.startLocal);
  const booked = setup.endLocal ? wallMinutes(setup.endLocal) - start : Number.NaN;
  const played = Math.min(
    wallMinutes(ammanLocal(setup.stoppedAt)) - start,
    Number.isFinite(booked) && booked > 0 ? booked : Number.POSITIVE_INFINITY,
  );
  const stillOnCancelled = and(
    eq(cameraSetupsTable.id, setup.id),
    eq(cameraSetupsTable.status, "recording"),
    eq(cameraSetupsTable.footageRequestId, cancelled.id),
  );
  if (!Number.isFinite(played) || played < MIN_RECORDING_MINUTES) {
    // Too short to pull, as on Stop.
    const [row] = await db.update(cameraSetupsTable).set({ status: "cancelled", updatedAt: now }).where(stillOnCancelled).returning();
    return row ?? (await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id)))[0] ?? setup;
  }
  const fieldId = await ensureKitField(kit);
  const endLocal = wallFromMinutes(start + played);
  const pull = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(cameraSetupsTable).where(stillOnCancelled).for("update");
    if (!locked) return null; // another sync tick already moved it
    const [queued] = await tx.insert(footageRequestsTable).values({
      fieldId,
      cameraId: kit.cameraId,
      requestedBy: cancelled.requestedBy,
      startLocal: setup.startLocal!,
      endLocal,
      requestedSeconds: played * 60,
      rateFils: 0,
      academyId: setup.academyId ?? null,
      billableHours: 0,
      amountFils: 0,
      status: "queued",
    }).returning();
    // Link the pull first: the camera job reads the game's analyse choice through it.
    await tx.update(cameraSetupsTable).set({ footageRequestId: queued.id, endLocal, endsAt: setup.stoppedAt, updatedAt: now })
      .where(eq(cameraSetupsTable.id, setup.id));
    return queued;
  });
  if (!pull) return (await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id)))[0] ?? setup;
  logger.info({ setupId: setup.id, cancelledRequestId: cancelled.id, pullRequestId: pull.id, played }, "Stopped game's booking was cancelled late; pulling the played part");
  await startCameraJob(pull, kit.cameraId);
  const [started] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, pull.id));
  const failed = !started || started.status === "failed";
  const [row] = await db.update(cameraSetupsTable).set({
    status: failed ? "failed" : "recording",
    reviewNote: failed ? (started?.message ?? "The camera didn't answer.") : null,
    updatedAt: now,
  }).where(and(eq(cameraSetupsTable.id, setup.id), eq(cameraSetupsTable.footageRequestId, pull.id), eq(cameraSetupsTable.status, "recording")))
    .returning();
  return row ?? (await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id)))[0] ?? setup;
}

/** The game (set-up) a footage request was made for, if any. */
export async function kitSetupForRequest(requestId: number): Promise<CameraSetup | null> {
  try {
    const [setup] = await db.select().from(cameraSetupsTable)
      .where(eq(cameraSetupsTable.footageRequestId, requestId))
      .orderBy(desc(cameraSetupsTable.id)).limit(1);
    return setup ?? null;
  } catch {
    return null; // a database without the kit tables
  }
}

/**
 * Called when a footage request completes (routes/owner.ts), after the booking's analysis was
 * (or wasn't) queued. The game's recording row always exists from here, analysed or not, so it
 * can be played, clipped and shared; it is never public (the kit's field is hidden).
 */
export async function markKitFootageReady(
  row: FootageRequest,
  videoId: string | null,
  deliveredSeconds: number | null,
  streamless = false,
): Promise<void> {
  const setup = await kitSetupForRequest(row.id);
  if (!setup) return;
  if (videoId) {
    try {
      await ensureRecordingForVideo(row, videoId, deliveredSeconds ?? row.requestedSeconds, streamless, { isVisible: false });
    } catch (error) {
      logger.warn({ requestId: row.id, setupId: setup.id, error: (error as Error)?.message }, "Could not file the game's recording");
    }
  }
  await db.update(cameraSetupsTable)
    .set({ status: statusAfterFootage(setup), updatedAt: new Date() })
    .where(and(eq(cameraSetupsTable.id, setup.id), eq(cameraSetupsTable.status, "recording")));
}

/** Start recording now for `minutes`, on the kit's camera and hidden field. */
export async function startSetupRecording(setup: CameraSetup, kit: CameraKit, userId: number, minutes: number, now = new Date()): Promise<CameraSetup> {
  if (setup.status !== "setting_up") throw new KitError("This set-up is already recording.", 409);
  const busy = await db.select({ id: cameraSetupsTable.id }).from(cameraSetupsTable)
    .where(and(eq(cameraSetupsTable.kitId, kit.id), eq(cameraSetupsTable.status, "recording")));
  if (busy.length) throw new KitError("This camera is already recording somewhere. Stop that first.", 409, "kit_busy");
  const fieldId = await ensureKitField(kit);
  const window = recordingWindow(now, minutes);
  const request = await createFootageRequest({
    fieldId,
    cameraId: kit.cameraId,
    requestedBy: userId,
    startLocal: window.startLocal,
    endLocal: window.endLocal,
    requestedSeconds: window.seconds,
    rateFils: 0,
    academyId: setup.academyId,
    status: "scheduled",
  }, { startJob: false });
  // Link the booking first: the camera job reads the game's analyse choice through it.
  await db.update(cameraSetupsTable).set({ footageRequestId: request.id, updatedAt: now }).where(eq(cameraSetupsTable.id, setup.id));
  await startCameraJob(request, kit.cameraId, { pan: false });
  const [started] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, request.id));
  const failed = started?.status === "failed";
  const [row] = await db.update(cameraSetupsTable).set({
    status: failed ? "failed" : "recording",
    startedAt: now,
    endsAt: new Date(now.getTime() + minutes * 60_000),
    startLocal: window.startLocal,
    endLocal: window.endLocal,
    footageRequestId: request.id,
    reviewNote: failed ? (started?.message ?? "The camera didn't answer.") : null,
    updatedAt: now,
  }).where(eq(cameraSetupsTable.id, setup.id)).returning();
  if (failed) throw new KitError(started?.message ?? "The camera didn't answer. Check it's online and try again.", 502, "camera_unreachable");
  return row;
}

/**
 * Stop early: the booked window is cancelled on vps1 and the part that was played
 * is pulled from the SD card as a past window, so nothing recorded is lost.
 */
export async function stopSetupRecording(setup: CameraSetup, kit: CameraKit, userId: number, now = new Date()): Promise<CameraSetup> {
  if (setup.status !== "recording" || !setup.startLocal) throw new KitError("This set-up isn't recording.", 409);
  const [request] = setup.footageRequestId
    ? await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId))
    : [];
  if (request && (request.status === "ready" || request.status === "partial")) {
    const [row] = await db.update(cameraSetupsTable).set({ status: statusAfterFootage(setup), stoppedAt: now, updatedAt: now }).where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  // Past the booked end the booking already holds the whole game and is being pulled: cancelling
  // it now would throw that pull away and book a window longer than the one booked. Just note it.
  if (setup.endsAt && now.getTime() >= setup.endsAt.getTime()) {
    const [row] = await db.update(cameraSetupsTable).set({ stoppedAt: setup.stoppedAt ?? now, updatedAt: now }).where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  if (request) {
    const result = await cancelFootageRequest(request, { message: "Stopped early from the camera set-up" });
    if ("error" in result) {
      // The cancel failed, timed out, or worked on vps1 without our hearing back. The booking
      // stays the game's footage either way: moving the game to a new pull would leave that
      // booking without its game, and it would land as an ordinary (shared) owner request. So
      // note the Stop and let the booking finish as this game's private recording.
      logger.warn({ setupId: setup.id, error: result.error }, "Could not cancel the set-up's booking; keeping it");
      const [row] = await db.update(cameraSetupsTable).set({ stoppedAt: setup.stoppedAt ?? now, updatedAt: now })
        .where(eq(cameraSetupsTable.id, setup.id)).returning();
      return row;
    }
  }
  const booked = setup.endLocal ? wallMinutes(setup.endLocal) - wallMinutes(setup.startLocal) : Number.NaN;
  const played = Math.min(
    wallMinutes(ammanLocal(now)) - wallMinutes(setup.startLocal),
    Number.isFinite(booked) && booked > 0 ? booked : Number.POSITIVE_INFINITY,
  );
  if (!Number.isFinite(played) || played < MIN_RECORDING_MINUTES) {
    const [row] = await db.update(cameraSetupsTable).set({ status: "cancelled", stoppedAt: now, footageRequestId: request?.id ?? null, updatedAt: now })
      .where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  const fieldId = await ensureKitField(kit);
  const endLocal = wallFromMinutes(wallMinutes(setup.startLocal) + played);
  const queued = await createFootageRequest({
    fieldId,
    cameraId: kit.cameraId,
    requestedBy: userId,
    startLocal: setup.startLocal,
    endLocal,
    requestedSeconds: played * 60,
    rateFils: 0,
    academyId: setup.academyId,
    status: "queued",
  }, { startJob: false });
  // Link the pull first: the camera job reads the game's analyse choice through it.
  await db.update(cameraSetupsTable).set({ footageRequestId: queued.id, updatedAt: now }).where(eq(cameraSetupsTable.id, setup.id));
  await startCameraJob(queued, kit.cameraId);
  const pull = (await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, queued.id)))[0] ?? queued;
  const [row] = await db.update(cameraSetupsTable).set({
    footageRequestId: pull.id,
    endLocal,
    endsAt: now,
    stoppedAt: now,
    status: pull.status === "failed" ? "failed" : "recording",
    reviewNote: pull.status === "failed" ? (pull.message ?? "The camera didn't answer.") : null,
    updatedAt: now,
  }).where(eq(cameraSetupsTable.id, setup.id)).returning();
  return row;
}

// ─── Calibration ─────────────────────────────────────────────────────────────

export type CalibrationInput = {
  ok: boolean;
  error?: string | null;
  lengthM?: number | null;
  widthM?: number | null;
  tiltDeg?: number | null;
  rollDeg?: number | null;
  linesPx?: number | null;
  circleAspectPct?: number | null;
  statureM?: number | null;
  warnings?: string[];
  overlayUrl?: string | null;
  pitchModel?: unknown;
  /** "dots" when the worker measured from the hand-marked dots that passed. */
  source?: "autocal" | "dots";
};

export function sizeDisagreement(measured: { lengthM: number; widthM: number }, known: { lengthM: number; widthM: number }): number {
  return Math.max(
    Math.abs(measured.lengthM - known.lengthM) / known.lengthM,
    Math.abs(measured.widthM - known.widthM) / known.widthM,
  );
}

export async function knownSize(setup: CameraSetup): Promise<{ lengthM: number; widthM: number; autoApprove: boolean } | null> {
  if (setup.knownLengthM && setup.knownWidthM) return { lengthM: setup.knownLengthM, widthM: setup.knownWidthM, autoApprove: true };
  if (!setup.pitchId) return null;
  const [pitch] = await db.select().from(venuePitchesTable).where(eq(venuePitchesTable.id, setup.pitchId));
  if (!pitch?.lengthM || !pitch.widthM) return null;
  return { lengthM: pitch.lengthM, widthM: pitch.widthM, autoApprove: pitch.autoApproveSize };
}

/** What a posted measurement means for the set-up: used straight away, or wait for the owner. */
export function decide(
  input: CalibrationInput,
  known: { lengthM: number; widthM: number; autoApprove: boolean } | null,
): { status: "measured" | "needs_look"; reasons: string[] } {
  const reasons: string[] = [];
  if (!input.ok || !input.lengthM || !input.widthM) {
    reasons.push(input.error?.trim() || "We couldn't measure the pitch from this recording.");
    return { status: "needs_look", reasons };
  }
  for (const w of input.warnings ?? []) if (w.trim()) reasons.push(w.trim());
  if (known) {
    const off = sizeDisagreement({ lengthM: input.lengthM, widthM: input.widthM }, known);
    if (off > AUTO_APPROVE_TOLERANCE) {
      reasons.push(`Measured ${input.lengthM.toFixed(1)} × ${input.widthM.toFixed(1)} m, saved ${known.lengthM} × ${known.widthM} m (${Math.round(off * 100)}% off).`);
    } else if (!known.autoApprove) {
      reasons.push("You asked to approve every measurement yourself.");
    }
  }
  return { status: reasons.length ? "needs_look" : "measured", reasons };
}

/** Dots that passed (or need a look) and became the set-up's model. They win over autocal. */
export function hasDotsModel(setup: Pick<CameraSetup, "pitchMarks" | "pitchModel" | "calibration">): boolean {
  return Boolean(
    setup.pitchModel
    && setup.calibration?.source === "dots"
    && (setup.pitchMarks?.verdict === "pass" || setup.pitchMarks?.verdict === "review"),
  );
}

export async function applyCalibration(setup: CameraSetup, input: CalibrationInput, now = new Date()): Promise<CameraSetup> {
  if (!setup.analyse && !input.ok) {
    // The worker can't measure a game that isn't analysed and says so: it goes where an
    // unanalysed game belongs, with whatever it already had (dots included) left alone.
    const [row] = await db.update(cameraSetupsTable).set({ status: statusAfterFootage(setup), updatedAt: now })
      .where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  let model: TrackingPitchModel | null = null;
  if (input.pitchModel != null) {
    const parsed = parsePitchModel(input.pitchModel);
    if (parsed.error || !parsed.model) throw new KitError(parsed.error ?? "Invalid pitch model");
    model = parsed.model;
  }
  if (hasDotsModel(setup) && !(input.source === "dots" && input.ok && model)) {
    // Marked by hand: automatic measuring only wins when the dots are missing or failed.
    // Its numbers are kept for the record; the dots' model and verdict stand. (A worker
    // that measured *from* the dots, source "dots", is stored as its own result below.)
    const [row] = await db.update(cameraSetupsTable).set({
      status: setup.pitchMarks?.verdict === "pass" ? "approved" : "needs_look",
      calibration: {
        ...setup.calibration,
        warnings: [
          ...(setup.calibration?.warnings ?? []),
          ...(input.ok && input.lengthM && input.widthM ? [`Automatic measuring found ${input.lengthM.toFixed(1)} × ${input.widthM.toFixed(1)} m; the marked pitch is used.`] : []),
        ],
      },
      updatedAt: now,
    }).where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  const verdict = decide({ ...input, ok: input.ok && model != null }, await knownSize(setup));
  const calibration: KitCalibration = {
    lengthM: input.lengthM ?? null,
    widthM: input.widthM ?? null,
    mastHeightM: setup.mastHeightM,
    tiltDeg: input.tiltDeg ?? null,
    rollDeg: input.rollDeg ?? null,
    linesPx: input.linesPx ?? null,
    circleAspectPct: input.circleAspectPct ?? null,
    statureM: input.statureM ?? null,
    warnings: verdict.reasons,
    overlayUrl: input.overlayUrl ?? null,
    source: input.source ?? "autocal",
  };
  const [row] = await db.update(cameraSetupsTable).set({
    status: verdict.status,
    calibration,
    pitchModel: model,
    measuredLengthM: input.lengthM ?? null,
    measuredWidthM: input.widthM ?? null,
    updatedAt: now,
  }).where(eq(cameraSetupsTable.id, setup.id)).returning();
  return row;
}

/** The measured model stretched to the saved size: same lines, the owner's metres. */
export function rescaleModel(model: TrackingPitchModel, from: { lengthM: number; widthM: number }, to: { lengthM: number; widthM: number }, now = new Date()): TrackingPitchModel {
  const sx = to.lengthM / from.lengthM;
  const sy = to.widthM / from.widthM;
  return {
    ...model,
    calibrationId: `${model.calibrationId}-saved-size`,
    fittedAt: now.toISOString(),
    pitchWidthMetres: model.pitchWidthMetres * sx,
    pitchHeightMetres: model.pitchHeightMetres * sy,
    grid: model.grid.map((r) => r.map((p) => ({ x: p.x * sx, y: p.y * sy }))),
  };
}

export async function reviewSetup(
  setup: CameraSetup,
  action: "approve" | "use_saved" | "remeasure",
  userId: number,
  now = new Date(),
): Promise<CameraSetup> {
  if (!["measured", "needs_look", "approved"].includes(setup.status)) throw new KitError("There's nothing to review yet.", 409);
  if (action === "remeasure") {
    // Nothing measures a game that isn't analysed: it would sit in "measuring" for good.
    if (!setup.analyse) {
      throw new KitError("This game isn't analysed, so the pitch can't be measured again. Switch analysis on, or mark the pitch with the corner dots.", 409, "not_analysed");
    }
    const [row] = await db.update(cameraSetupsTable).set({ status: "measuring", reviewedBy: userId, reviewedAt: now, updatedAt: now })
      .where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  if (!setup.pitchModel) throw new KitError("There's no measurement to approve. Measure again.", 409);
  let model = setup.pitchModel;
  if (action === "use_saved") {
    const known = await knownSize(setup);
    if (!known || !setup.measuredLengthM || !setup.measuredWidthM) throw new KitError("This pitch has no saved size.", 409);
    model = rescaleModel(model, { lengthM: setup.measuredLengthM, widthM: setup.measuredWidthM }, known, now);
  }
  const [row] = await db.update(cameraSetupsTable).set({
    status: "approved",
    pitchModel: model,
    reviewedBy: userId,
    reviewedAt: now,
    updatedAt: now,
  }).where(eq(cameraSetupsTable.id, setup.id)).returning();
  return row;
}

// ─── Views ───────────────────────────────────────────────────────────────────

export async function pitchMeasurements(pitchIds: number[]): Promise<Map<number, { lengthM: number; widthM: number; setups: number; mastHeightM: number; at: string }>> {
  const out = new Map<number, { lengthM: number; widthM: number; setups: number; mastHeightM: number; at: string }>();
  if (!pitchIds.length) return out;
  let rows: CameraSetup[];
  try {
    rows = await db.select().from(cameraSetupsTable).where(and(
      inArray(cameraSetupsTable.pitchId, pitchIds),
      inArray(cameraSetupsTable.status, [...TRUSTED]),
    )).orderBy(desc(cameraSetupsTable.createdAt));
  } catch {
    return out;
  }
  for (const s of rows) {
    if (!s.pitchId || !s.measuredLengthM || !s.measuredWidthM) continue;
    const seen = out.get(s.pitchId);
    if (seen) { seen.setups += 1; continue; }
    out.set(s.pitchId, { lengthM: s.measuredLengthM, widthM: s.measuredWidthM, setups: 1, mastHeightM: s.mastHeightM, at: s.createdAt.toISOString() });
  }
  return out;
}

/**
 * How Replay reaches the camera. "link": our firmware dials vps1 (records, full live picture).
 * "cloud": only through Reolink's cloud (live picture, nothing else). "none": neither is known.
 */
export function kitConnection(kit: Pick<CameraKit, "linkN" | "uid" | "cameraId">): "link" | "cloud" | "none" {
  if (kit.linkN != null) return "link";
  const n = /^camera(\d+)$/.exec(kit.cameraId)?.[1];
  if (kit.uid || (n && Number(n) >= 10)) return "cloud";
  return "none";
}

export function kitView(kit: CameraKit, latest?: CameraSetup | null, role?: KitRole) {
  return {
    id: kit.id,
    name: kit.name,
    cameraId: kit.cameraId,
    academyId: kit.academyId,
    ownerUserId: kit.ownerUserId ?? null,
    uid: kit.uid ?? null,
    linkN: kit.linkN ?? null,
    connection: kitConnection(kit),
    wifiSsid: kit.wifiSsid,
    wifiPassword: kit.wifiPassword,
    localUrl: kit.localUrl,
    token: role === "manage" ? kit.token : undefined,
    role: role ?? null,
    latest: latest ? { id: latest.id, status: latest.status, placeName: latest.placeName, pitchId: latest.pitchId, createdAt: latest.createdAt.toISOString(), startedAt: latest.startedAt?.toISOString() ?? null, endsAt: latest.endsAt?.toISOString() ?? null } : null,
  };
}

type BatchedSetupViewData = {
  request: FootageRequest | null;
  recordingId: number | null;
  analysisStatus: string | null;
};

export async function setupView(setup: CameraSetup, batched?: BatchedSetupViewData) {
  const [kit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, setup.kitId));
  const [pitch] = setup.pitchId ? await db.select().from(venuePitchesTable).where(eq(venuePitchesTable.id, setup.pitchId)) : [];
  const [loadedRequest] = !batched && setup.footageRequestId
    ? await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId))
    : [];
  const request = batched ? batched.request : loadedRequest ?? null;
  let recordingId = batched?.recordingId ?? null;
  let analysisStatus = batched?.analysisStatus ?? null;
  if (!batched && request?.videoId) {
    const [recording] = await db.select({ id: recordingsTable.id }).from(recordingsTable)
      .where(like(recordingsTable.videoUrl, `%/${request.videoId}/%`))
      .orderBy(desc(recordingsTable.id)).limit(1);
    recordingId = recording?.id ?? null;
    if (recording) {
      const [analysisJob] = await db.select({ status: analysisJobsTable.status }).from(analysisJobsTable)
        .where(eq(analysisJobsTable.recordingId, recording.id))
        .orderBy(desc(analysisJobsTable.id)).limit(1);
      analysisStatus = analysisJob?.status ?? null;
    }
  }
  const known = await knownSize(setup);
  return {
    id: setup.id,
    kitId: setup.kitId,
    kitName: kit?.name ?? null,
    cameraId: kit?.cameraId ?? null,
    academyId: setup.academyId,
    pitchId: setup.pitchId,
    pitchName: pitch?.name ?? setup.placeName,
    pitchNameAr: pitch?.nameAr ?? null,
    placeSize: pitch?.size ?? setup.placeSize,
    knownLengthM: known?.lengthM ?? null,
    knownWidthM: known?.widthM ?? null,
    mastHeightM: setup.mastHeightM,
    kind: setup.kind,
    title: setup.title,
    status: setup.status,
    viewConfirmedAt: setup.viewConfirmedAt?.toISOString() ?? null,
    startedAt: setup.startedAt?.toISOString() ?? null,
    endsAt: setup.endsAt?.toISOString() ?? null,
    stoppedAt: setup.stoppedAt?.toISOString() ?? null,
    startLocal: setup.startLocal,
    endLocal: setup.endLocal,
    footage: request ? { id: request.id, status: request.status, progress: request.progress, message: request.message, videoId: request.videoId } : null,
    recordingId,
    analysisStatus,
    calibration: setup.calibration ?? null,
    measuredLengthM: setup.measuredLengthM,
    measuredWidthM: setup.measuredWidthM,
    hasModel: setup.pitchModel != null,
    reviewNote: setup.reviewNote,
    reviewedAt: setup.reviewedAt?.toISOString() ?? null,
    createdBy: setup.createdBy,
    createdAt: setup.createdAt.toISOString(),
    wifiSsid: kit?.wifiSsid ?? null,
    wifiPassword: kit?.wifiPassword ?? null,
    localUrl: kit?.localUrl ?? null,
    analyse: setup.analyse,
    pitchMarks: setup.pitchMarks ?? null,
    share: activeShare(request),
    videoId: footageVideoId(request),
  };
}

// ─── Games ───────────────────────────────────────────────────────────────────

function footageIsReady(request: Pick<FootageRequest, "status"> | null | undefined): boolean {
  return request?.status === "ready" || request?.status === "partial";
}

/** The game's video once its footage is in; null before. */
export function footageVideoId(request: Pick<FootageRequest, "status" | "videoId"> | null | undefined): string | null {
  return footageIsReady(request) && request?.videoId ? request.videoId : null;
}

/** The game's live share link: `/w/<token>` while it hasn't expired or been revoked. */
export function activeShare(
  request: Pick<FootageRequest, "status" | "shareToken" | "shareRevoked" | "shareExpiresAt"> | null | undefined,
  now = Date.now(),
): { url: string; expiresAt: string } | null {
  if (!request || !footageIsReady(request) || !request.shareToken || request.shareRevoked || !request.shareExpiresAt) return null;
  if (request.shareExpiresAt.getTime() <= now) return null;
  return { url: `/w/${request.shareToken}`, expiresAt: request.shareExpiresAt.toISOString() };
}

export type GameSummary = {
  id: number;
  kitId: number;
  kitName: string;
  title: string | null;
  kind: "match" | "training" | "session";
  status: CameraSetup["status"];
  startedAt: string | null;
  stoppedAt: string | null;
  endsAt: string | null;
  analyse: boolean;
  analysisStatus: string | null;
  recordingId: number | null;
  videoId: string | null;
  posterUrl: string | null;
  pitch: "dots" | "auto" | null;
};

function pitchSource(setup: CameraSetup): "dots" | "auto" | null {
  if (hasDotsModel(setup)) return "dots";
  return setup.pitchModel ? "auto" : null;
}

/**
 * Games (set-ups) this user can see, newest first, a page at a time. `cursor` is the id of
 * the last game on the previous page. Cancelled set-ups never recorded anything and aren't
 * games. Admins see every game.
 */
export async function listGames(user: KitUser, cursor: number | null, limit = GAMES_PAGE_SIZE): Promise<{ games: GameSummary[]; nextCursor: string | null }> {
  const conditions: SQL[] = [ne(cameraSetupsTable.status, "cancelled")];
  if (cursor != null) conditions.push(lt(cameraSetupsTable.id, cursor));
  if (!user.isAdmin) {
    const academyIds = [...new Set((await db.select({ academyId: academyMembersTable.academyId }).from(academyMembersTable)
      .where(eq(academyMembersTable.userId, user.id))).map((r) => r.academyId))];
    const personal = and(
      isNull(cameraSetupsTable.academyId),
      eq(cameraKitsTable.ownerUserId, user.id),
      or(isNull(cameraKitsTable.claimedAt), gte(cameraSetupsTable.createdAt, cameraKitsTable.claimedAt)),
    )!;
    conditions.push(academyIds.length ? or(inArray(cameraSetupsTable.academyId, academyIds), personal)! : personal);
  }
  const rows = await db.select({ setup: cameraSetupsTable, kitName: cameraKitsTable.name })
    .from(cameraSetupsTable)
    .innerJoin(cameraKitsTable, eq(cameraKitsTable.id, cameraSetupsTable.kitId))
    .where(and(...conditions))
    .orderBy(desc(cameraSetupsTable.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const setups = await Promise.all(page.map((r) => syncSetup(r.setup)));
  const footage = await footageForSetups(setups);
  const games = setups.map((setup, i): GameSummary => {
    const f = footage.get(setup.id);
    const videoId = footageVideoId(f?.request);
    const guid = normalizeUhdVideoGuid(videoId);
    return {
      id: setup.id,
      kitId: setup.kitId,
      kitName: page[i].kitName,
      title: setup.title,
      kind: setup.kind as GameSummary["kind"],
      status: setup.status as GameSummary["status"],
      startedAt: setup.startedAt?.toISOString() ?? null,
      stoppedAt: setup.stoppedAt?.toISOString() ?? null,
      endsAt: setup.endsAt?.toISOString() ?? null,
      analyse: setup.analyse,
      analysisStatus: f?.analysisStatus ?? null,
      recordingId: f?.recordingId ?? null,
      videoId,
      posterUrl: guid
        ? (isStreamlessStorageVideoUrl(f?.recordingVideoUrl) ? storageThumbnailProxyUrl(guid) : getBunnyProxiedThumbnailUrl(guid))
        : null,
      pitch: pitchSource(setup),
    };
  });
  return { games, nextCursor: rows.length > limit && page.length ? String(page[page.length - 1].setup.id) : null };
}

/**
 * Share a game for 7 days (`/w/<token>`), or renew the link it has. A revoked link stays
 * dead: sharing again makes a new one. Footage must be in.
 */
export async function shareGame(setup: CameraSetup, now = new Date()): Promise<{ url: string; expiresAt: string }> {
  const [request] = setup.footageRequestId
    ? await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId))
    : [];
  if (!request || !footageIsReady(request) || !request.videoId) throw new KitError("The game isn't ready to share yet.", 409, "not_ready");
  let token = !request.shareRevoked && request.shareToken ? request.shareToken : null;
  if (!token) {
    const guid = normalizeUhdVideoGuid(request.videoId);
    const [recording] = guid
      ? await db.select({ videoUrl: recordingsTable.videoUrl }).from(recordingsTable)
        .where(or(ilike(recordingsTable.videoUrl, `%/${guid}/%`), ilike(recordingsTable.videoUrl, `%/${guid.replace(/-/g, "")}/%`)))
        .orderBy(desc(recordingsTable.id)).limit(1)
      : [];
    // A game kept only in Bunny Storage plays through the streamless share path.
    const hex = crypto.randomBytes(16).toString("hex");
    token = isStreamlessStorageVideoUrl(recording?.videoUrl) ? `s-${hex}` : hex;
  }
  const expiresAt = new Date(now.getTime() + KIT_SHARE_LIFETIME_MS);
  const [row] = await db.update(footageRequestsTable)
    .set({ shareToken: token, shareExpiresAt: expiresAt, shareRevoked: false, updatedAt: now })
    .where(and(eq(footageRequestsTable.id, request.id), inArray(footageRequestsTable.status, ["ready", "partial"])))
    .returning();
  const share = activeShare(row, now.getTime());
  if (!share) throw new KitError("The game isn't ready to share yet.", 409, "not_ready");
  return share;
}

/** Revoke a game's share link. Sharing again makes a new link. */
export async function unshareGame(setup: CameraSetup, now = new Date()): Promise<void> {
  if (!setup.footageRequestId) return;
  await db.update(footageRequestsTable)
    .set({ shareRevoked: true, shareToken: null, shareExpiresAt: null, updatedAt: now })
    .where(eq(footageRequestsTable.id, setup.footageRequestId));
}

/**
 * Change a game's analyse choice. Either way while setting up; afterwards only on. Switched on
 * once the footage is in, the analysis is queued now, and a game nobody marked by hand goes
 * back to measuring so the pitch is measured from the analysis.
 */
export async function setGameAnalyse(setup: CameraSetup, analyse: boolean, now = new Date()): Promise<CameraSetup> {
  if (analyse === setup.analyse) return setup;
  if (setup.status === "setting_up") {
    const [row] = await db.update(cameraSetupsTable).set({ analyse, updatedAt: now }).where(eq(cameraSetupsTable.id, setup.id)).returning();
    return row;
  }
  if (!analyse) throw new KitError("Analysis can only be switched off before the game starts.", 409, "analyse_locked");
  if (setup.status === "failed" || setup.status === "cancelled") throw new KitError("This game has no footage to analyse.", 409, "no_footage");
  const [request] = setup.footageRequestId
    ? await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId))
    : [];
  const ready = footageIsReady(request) && Boolean(request?.videoId);
  const nextStatus = ready && setup.status === "approved" && !hasDotsModel(setup) ? "measuring" : setup.status;
  const [row] = await db.update(cameraSetupsTable).set({ analyse: true, status: nextStatus, updatedAt: now })
    .where(and(eq(cameraSetupsTable.id, setup.id), eq(cameraSetupsTable.analyse, false)))
    .returning();
  if (!row) return (await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id)))[0] ?? setup;
  if (ready && request) {
    // Still recording: the booking's completion queues it (lib/liveAnalysis.ts reads `analyse`).
    const outcome = await queueLiveAnalysisForBooking(request, request.videoId, request.deliveredSeconds);
    logger.info({ setupId: setup.id, requestId: request.id, outcome }, "Game analysis switched on");
  }
  return row;
}

export type PitchFitInput = {
  points: { x: number; y: number }[];
  imageWidth: number;
  imageHeight: number;
  lengthM: number;
  widthM: number;
  mastHeightM: number;
  source: "live" | "game";
  /** The still's geometry: 7680×2160 is "8k", the stitched 4K panorama "4k". */
  mode: "8k" | "4k";
};

export type PitchFitResult = {
  verdict: "pass" | "review" | "fail";
  rmsPx: number | null;
  fix: string | null;
  /** A stable machine code for `fix` (e.g. for the app's own translated wording); optional. */
  fixCode?: string | null;
  lengthM: number | null;
  widthM: number | null;
  pitchModel: unknown;
  /** The fitted lines as the panorama bends them, in the still's pixels (kept with the marks so they redraw). */
  polylines?: PitchPolylines | null;
};

/**
 * vps1's pitch_fit.py `polylines`: {farTouchline, nearTouchline, leftGoalLine, rightGoalLine, halfwayLine},
 * each a list of segments, each a list of [x, y] still pixels. Anything else (or too big) → null; a missing
 * line becomes [] so the drawing code can rely on all five keys.
 */
export function parsePitchPolylines(value: unknown, imageWidth: number, imageHeight: number): PitchPolylines | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const out = {} as PitchPolylines;
  let points = 0;
  for (const name of PITCH_LINES) {
    const segs = v[name] ?? [];
    if (!Array.isArray(segs) || segs.length > 16) return null;
    const clean: number[][][] = [];
    for (const seg of segs) {
      if (!Array.isArray(seg) || seg.length < 2 || seg.length > 400) return null;
      const s: number[][] = [];
      for (const p of seg) {
        if (!Array.isArray(p) || p.length !== 2) return null;
        const [x, y] = p as unknown[];
        if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        if (x < -imageWidth || x > 2 * imageWidth || y < -imageHeight || y > 2 * imageHeight) return null;
        s.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
      }
      points += s.length;
      clean.push(s);
    }
    out[name] = clean;
  }
  return points > 0 && points <= 4000 ? out : null;
}

/**
 * Keep the marked pitch when vps1's fit passes or needs a look: the dots become the game's
 * pitch model. A failed fit changes nothing. A game already past measuring that passes is
 * approved; one waiting for automatic measuring keeps waiting, and the dots win there.
 */
export async function savePitchMarks(setup: CameraSetup, input: PitchFitInput, fit: PitchFitResult, now = new Date()): Promise<{ marks: PitchMarks; setup: CameraSetup }> {
  const lengthM = fit.lengthM && fit.lengthM > 0 ? fit.lengthM : input.lengthM;
  const widthM = fit.widthM && fit.widthM > 0 ? fit.widthM : input.widthM;
  const marks: PitchMarks = {
    points: input.points,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    lengthM,
    widthM,
    mastHeightM: input.mastHeightM,
    verdict: fit.verdict,
    rmsPx: fit.rmsPx,
    fix: fit.verdict === "pass" ? null : fit.fix,
    fixCode: fit.verdict === "pass" ? null : fit.fixCode ?? null,
    at: now.toISOString(),
    source: input.source,
    mode: input.mode,
    ...(fit.verdict !== "fail" && fit.polylines ? { polylines: fit.polylines } : {}),
  };
  if (fit.verdict === "fail") return { marks, setup };
  const parsed = parsePitchModel(fit.pitchModel);
  if (parsed.error || !parsed.model) throw new KitError("The pitch couldn't be read back from the camera server.", 502, "bad_fit");
  const calibration: KitCalibration = {
    lengthM,
    widthM,
    mastHeightM: input.mastHeightM,
    warnings: fit.verdict === "review" && fit.fix ? [fit.fix] : [],
    source: "dots",
  };
  const status = fit.verdict === "pass" && (setup.status === "measured" || setup.status === "needs_look") ? "approved" : setup.status;
  const [row] = await db.update(cameraSetupsTable).set({
    pitchMarks: marks,
    pitchModel: parsed.model,
    calibration,
    measuredLengthM: lengthM,
    measuredWidthM: widthM,
    status,
    updatedAt: now,
  }).where(eq(cameraSetupsTable.id, setup.id)).returning();
  return { marks, setup: row };
}

/** Batch the recording and latest-job lookup used by /kits/manage. */
export async function setupViews(setups: CameraSetup[]) {
  if (setups.length === 0) return [];
  const footage = await footageForSetups(setups);
  return Promise.all(setups.map((setup) => {
    const f = footage.get(setup.id);
    return setupView(setup, {
      request: f?.request ?? null,
      recordingId: f?.recordingId ?? null,
      analysisStatus: f?.analysisStatus ?? null,
    });
  }));
}

type SetupFootage = {
  request: FootageRequest | null;
  recordingId: number | null;
  recordingVideoUrl: string | null;
  analysisStatus: string | null;
};

/** Each set-up's footage request, newest recording of its video, and that recording's latest job, in four queries. */
async function footageForSetups(setups: CameraSetup[]): Promise<Map<number, SetupFootage>> {
  const out = new Map<number, SetupFootage>();
  if (setups.length === 0) return out;
  const requestIds = [...new Set(setups.flatMap((setup) => setup.footageRequestId == null ? [] : [setup.footageRequestId]))];
  const requests = requestIds.length
    ? await db.select().from(footageRequestsTable).where(inArray(footageRequestsTable.id, requestIds))
    : [];
  const requestById = new Map(requests.map((request) => [request.id, request]));
  const requestForSetup = new Map(setups.map((setup) => [
    setup.id,
    setup.footageRequestId == null ? null : requestById.get(setup.footageRequestId) ?? null,
  ]));

  const eligibleRequests = requests.filter((request) =>
    (request.status === "ready" || request.status === "partial") && Boolean(request.videoId),
  );
  const guidByRequestId = new Map<number, string>();
  const searchGuids = new Set<string>();
  for (const request of eligibleRequests) {
    const guid = normalizeUhdVideoGuid(request.videoId);
    if (!guid) continue;
    guidByRequestId.set(request.id, guid);
    searchGuids.add(guid);
    searchGuids.add(guid.replace(/-/g, ""));
  }

  const recordingConditions = [...searchGuids].map((guid) => ilike(recordingsTable.videoUrl, `%/${guid}/%`));
  const recordings = recordingConditions.length
    ? await db.select({ id: recordingsTable.id, videoUrl: recordingsTable.videoUrl }).from(recordingsTable)
      .where(or(...recordingConditions))
      .orderBy(desc(recordingsTable.id))
    : [];
  const newestRecordingByGuid = new Map<string, number>();
  const videoUrlByRecordingId = new Map<number, string>();
  for (const recording of recordings) {
    const guid = normalizeUhdVideoGuid(sourceVideoGuidFromUrl(recording.videoUrl));
    if (guid && !newestRecordingByGuid.has(guid)) {
      newestRecordingByGuid.set(guid, recording.id);
      videoUrlByRecordingId.set(recording.id, recording.videoUrl);
    }
  }

  const recordingIds = [...new Set(newestRecordingByGuid.values())];
  const newestJobs = recordingIds.length
    ? await db.selectDistinctOn([analysisJobsTable.recordingId], {
      recordingId: analysisJobsTable.recordingId,
      status: analysisJobsTable.status,
    }).from(analysisJobsTable)
      .where(inArray(analysisJobsTable.recordingId, recordingIds))
      .orderBy(analysisJobsTable.recordingId, desc(analysisJobsTable.id))
    : [];
  const jobStatusByRecordingId = new Map(newestJobs.map((job) => [job.recordingId, job.status]));

  for (const setup of setups) {
    const request = requestForSetup.get(setup.id) ?? null;
    const guid = request ? guidByRequestId.get(request.id) : undefined;
    const recordingId = guid ? newestRecordingByGuid.get(guid) ?? null : null;
    out.set(setup.id, {
      request,
      recordingId,
      recordingVideoUrl: recordingId == null ? null : videoUrlByRecordingId.get(recordingId) ?? null,
      analysisStatus: recordingId == null ? null : jobStatusByRecordingId.get(recordingId) ?? null,
    });
  }
  return out;
}

// ─── Worker (vps1 autocal) ───────────────────────────────────────────────────

/** Set-ups whose footage is in and whose pitch is still to be measured. */
export async function pendingCalibrations() {
  // A game that isn't analysed has nothing to measure. One left in measuring (an older
  // "measure again") goes where an unanalysed game belongs instead of waiting for good.
  await db.update(cameraSetupsTable).set({ status: "approved", updatedAt: new Date() })
    .where(and(eq(cameraSetupsTable.status, "measuring"), eq(cameraSetupsTable.analyse, false)));
  // Only set-ups the worker can act on (a kit, footage with a video) take one of the 20 places:
  // filtered before the limit, so ones it would skip never hold the queue.
  const rows = await db.select({ setup: cameraSetupsTable, kit: cameraKitsTable, request: footageRequestsTable })
    .from(cameraSetupsTable)
    .innerJoin(cameraKitsTable, eq(cameraKitsTable.id, cameraSetupsTable.kitId))
    .innerJoin(footageRequestsTable, eq(footageRequestsTable.id, cameraSetupsTable.footageRequestId))
    .where(and(
      eq(cameraSetupsTable.status, "measuring"),
      eq(cameraSetupsTable.analyse, true),
      isNotNull(footageRequestsTable.videoId),
      ne(footageRequestsTable.videoId, ""),
    ))
    .orderBy(cameraSetupsTable.updatedAt, cameraSetupsTable.id)
    .limit(20);
  const out = [];
  for (const { setup: s, kit, request } of rows) {
    if (!kit || !request?.videoId) continue;
    const [recording] = await db.select({ id: recordingsTable.id }).from(recordingsTable)
      .where(like(recordingsTable.videoUrl, `%/${request.videoId}/%`))
      .orderBy(desc(recordingsTable.id)).limit(1);
    const jobs = recording ? await db.select({ id: analysisJobsTable.id, status: analysisJobsTable.status })
      .from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recording.id)).orderBy(desc(analysisJobsTable.id)).limit(1) : [];
    const known = await knownSize(s);
    out.push({
      setupId: s.id,
      cameraId: kit.cameraId,
      videoId: request.videoId,
      startLocal: request.startLocal,
      endLocal: request.endLocal,
      mastHeightM: s.mastHeightM,
      knownLengthM: known?.lengthM ?? null,
      knownWidthM: known?.widthM ?? null,
      recordingId: recording?.id ?? null,
      analysisJobId: jobs[0]?.id ?? null,
      analysisStatus: jobs[0]?.status ?? null,
      analyse: s.analyse,
      pitchMarks: s.pitchMarks ?? null,
    });
  }
  return out;
}
