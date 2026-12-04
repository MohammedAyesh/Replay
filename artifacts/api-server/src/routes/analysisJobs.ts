import { Router, type IRouter } from "express";
import multer from "multer";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lte, ne, sql } from "drizzle-orm";
import {
  db,
  analysisJobsTable,
  analysisWorkersTable,
  cameraKitsTable,
  footageRequestsTable,
  recordingsTable,
  recordingTrackingBundlesTable,
  fieldsTable,
  usersTable,
  userClipsTable,
  venueBookingsTable,
  venuePitchesTable,
  type AnalysisJobRow,
  type AnalysisJobStatus,
  isTransientConnectionError,
} from "@workspace/db";
import {
  BUNNY_API_KEY,
  BUNNY_LIBRARY_ID,
  BUNNY_STORAGE_API_KEY,
  BUNNY_STORAGE_HOSTNAME,
  BUNNY_STORAGE_ZONE,
  getPortfolioClipStoragePath,
} from "../lib/bunny";
import { getLocalUserId, unauthenticatedResponse } from "../lib/clerkUserBridge";
import { logger } from "../lib/logger";
import { logHttpServerError } from "../lib/serverErrorLog";
import { invalidateMatchStatsCacheForRecording } from "../lib/matchStatsCache";
import { queueMatchStatsCacheForRecording } from "../lib/matchStatsCacheJobs";
import { buildRosterHintsForJob, type RosterHintCache, type RosterHints } from "../lib/rosterHints";
import { controlFetch } from "./contabo";
import { parseZipBundleDetailed, storeUploadBundle } from "./claimMatch";
import { isStreamlessStorageVideoUrl } from "../lib/uhdPlayback";
import {
  ACTIVE_STATUSES,
  MAX_ATTEMPTS,
  STALE_HEARTBEAT_MS,
  bunnyGuidFromUrl,
  canTransition,
  claimPreparationOutcome,
  describeSource,
  describeSourceForWorker,
  isWorkerOnline,
  normaliseParams,
  PREPARATION_FAILURE_PARAM,
  preparationFailureOf,
  queuePosition,
  reclaimDecision,
  validateMatchStart,
  validateSources,
  workerKeyMatches,
  type SourceDescriptor,
} from "../lib/analysisJobs";

const router: IRouter = Router();

/**
 * The tracking pipeline runs on a GPU workstation that is not this server and
 * is not reachable from it - it is a desktop behind a home connection. So the
 * direction of the relationship is inverted: the workstation calls in, asks
 * whether there is work, and reports back. Nothing here ever dials out.
 *
 * That inversion is also why the worker endpoints authenticate with a shared
 * key rather than a session. There is no browser and no human at the far end.
 */
const WORKER_KEY = () => process.env.ANALYSIS_WORKER_KEY ?? "";

const MAX_ANALYSIS_BUNDLE_BYTES = 75 * 1024 * 1024;
const bundleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ANALYSIS_BUNDLE_BYTES },
});
const bundleUploadSingle: import("express").RequestHandler = (req, res, next) => {
  bundleUpload.single("bundle")(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "The ZIP file exceeds the 75 MB upload limit" });
      return;
    }
    next(error);
  });
};

async function requireAdmin(req: Parameters<typeof getLocalUserId>[0]): Promise<number | null> {
  const userId = await getLocalUserId(req);
  if (!userId) return null;
  const [user] = await db
    .select({ isAdmin: usersTable.isAdmin })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  return user?.isAdmin ? userId : null;
}

function requireWorkerKey(req: import("express").Request, res: import("express").Response): boolean {
  const expected = WORKER_KEY();
  if (!expected) {
    // Distinguished from a wrong key on purpose: this is the server's fault,
    // and a worker that keeps retrying a 401 forever is harder to diagnose
    // than one told the deployment has no key set.
    res.status(503).json({ error: "This deployment has no ANALYSIS_WORKER_KEY set, so it cannot accept workers." });
    return false;
  }
  const header = req.header("x-worker-key");
  if (!workerKeyMatches(expected, header)) {
    res.status(401).json({ error: "Bad worker key" });
    return false;
  }
  return true;
}

function requireWorker(req: import("express").Request, res: import("express").Response): string | null {
  if (!requireWorkerKey(req, res)) return null;
  const workerId = String(req.body?.workerId ?? req.header("x-worker-id") ?? "").trim();
  if (!workerId || workerId.length > 120) {
    res.status(400).json({ error: "workerId is required" });
    return null;
  }
  return workerId;
}

function parseId(raw: unknown): number | null {
  const value = Number.parseInt(Array.isArray(raw) ? String(raw[0]) : String(raw), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

const BUNNY_VIDEO_ID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

function bunnyVideoIdFromSource(value: string | null | undefined): string | null {
  if (!value) return null;
  const seen = new Set<string>();
  const find = (candidate: string): string | null => {
    const raw = candidate.trim();
    if (!raw || seen.has(raw)) return null;
    seen.add(raw);
    if (BUNNY_VIDEO_ID_RE.test(raw)) return raw;
    try {
      const parsed = new URL(raw);
      const nested = parsed.searchParams.get("url");
      if (nested) {
        const nestedId = find(nested);
        if (nestedId) return nestedId;
      }
      return parsed.pathname
        .split("/")
        .find((part) => BUNNY_VIDEO_ID_RE.test(part)) ?? null;
    } catch {
      return null;
    }
  };
  return find(value);
}

/**
 * GET /worker/analysis/retention-holds
 *
 * vps1 calls this before Bunny Stream cleanup. A source stays on hold until
 * every clip has a finished Bunny Storage MP4 and no active analysis job still
 * needs the recording. Clip rows are keyset-read through the existing primary
 * key; active jobs use their status index and recordings are loaded by PK.
 */
router.get("/worker/analysis/retention-holds", async (req, res): Promise<void> => {
  if (!requireWorkerKey(req, res)) return;

  const holdVideoIds = new Set<string>();
  let cursor = 0;
  const pageSize = 500;
  while (true) {
    const clips = await db
      .select({
        id: userClipsTable.id,
        videoId: userClipsTable.videoId,
        exportStatus: userClipsTable.exportStatus,
        exportedUrl: userClipsTable.exportedUrl,
      })
      .from(userClipsTable)
      .where(gt(userClipsTable.id, cursor))
      .orderBy(asc(userClipsTable.id))
      .limit(pageSize);

    for (const clip of clips) {
      const exportIsPermanent = clip.exportStatus === "done"
        && !!clip.exportedUrl
        && !!getPortfolioClipStoragePath(clip.id, clip.exportedUrl);
      if (!exportIsPermanent) {
        const videoId = bunnyVideoIdFromSource(clip.videoId);
        if (videoId) holdVideoIds.add(videoId);
      }
    }

    if (clips.length < pageSize) break;
    cursor = clips[clips.length - 1].id;
  }

  const activeJobs = await db
    .select({
      recordingId: analysisJobsTable.recordingId,
      sourceRecordingIds: analysisJobsTable.sourceRecordingIds,
    })
    .from(analysisJobsTable)
    .where(inArray(analysisJobsTable.status, ACTIVE_STATUSES));
  const recordingIds = new Set<number>();
  for (const job of activeJobs) {
    recordingIds.add(job.recordingId);
    for (const sourceId of job.sourceRecordingIds) {
      if (Number.isInteger(sourceId) && sourceId > 0) recordingIds.add(sourceId);
    }
  }

  if (recordingIds.size > 0) {
    const sourceRows = await db
      .select({ videoUrl: recordingsTable.videoUrl })
      .from(recordingsTable)
      .where(inArray(recordingsTable.id, [...recordingIds]));
    for (const source of sourceRows) {
      const videoId = bunnyVideoIdFromSource(source.videoUrl);
      if (videoId) holdVideoIds.add(videoId);
    }
  }

  res.setHeader("Cache-Control", "no-store");
  res.json({ holdVideoIds: [...holdVideoIds].sort() });
});

function ammanLocalString(date: Date): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Amman",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** GET /worker/bookings/upcoming?hours=24 — read-only camera schedule feed. */
router.get("/worker/bookings/upcoming", async (req, res): Promise<void> => {
  if (!requireWorkerKey(req, res)) return;
  const hours = req.query.hours === undefined ? 24 : Number(req.query.hours);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 168) {
    res.status(400).json({ error: "hours must be an integer from 1 to 168" });
    return;
  }

  const now = new Date();
  const fromLocal = ammanLocalString(new Date(now.getTime() - 60 * 60 * 1000));
  const throughLocal = ammanLocalString(new Date(now.getTime() + hours * 60 * 60 * 1000));
  const [requests, kitFields, bookings] = await Promise.all([
    db.select({
      id: footageRequestsTable.id,
      kindAcademyId: footageRequestsTable.academyId,
      fieldId: footageRequestsTable.fieldId,
      cameraId: footageRequestsTable.cameraId,
      startLocal: footageRequestsTable.startLocal,
      endLocal: footageRequestsTable.endLocal,
      status: footageRequestsTable.status,
      vpsJobId: footageRequestsTable.vpsJobId,
      message: footageRequestsTable.message,
      createdAt: footageRequestsTable.createdAt,
      updatedAt: footageRequestsTable.updatedAt,
    })
      .from(footageRequestsTable)
      .leftJoin(fieldsTable, eq(fieldsTable.id, footageRequestsTable.fieldId))
      .where(and(
        gte(footageRequestsTable.startLocal, fromLocal),
        lte(footageRequestsTable.startLocal, throughLocal),
      )),
    db.selectDistinct({ fieldId: cameraKitsTable.fieldId })
      .from(cameraKitsTable)
      .where(and(eq(cameraKitsTable.archived, false), isNotNull(cameraKitsTable.fieldId))),
    db.select({
      id: venueBookingsTable.id,
      fieldId: venuePitchesTable.fieldId,
      cameraId: fieldsTable.cameraId,
      startLocal: venueBookingsTable.startLocal,
      endLocal: venueBookingsTable.endLocal,
      status: venueBookingsTable.status,
      payWith: venueBookingsTable.payWith,
      paymentStatus: venueBookingsTable.paymentStatus,
      vpsJobId: footageRequestsTable.vpsJobId,
      requestMessage: footageRequestsTable.message,
      footageNote: venueBookingsTable.footageNote,
      createdAt: venueBookingsTable.createdAt,
      updatedAt: venueBookingsTable.updatedAt,
    })
      .from(venueBookingsTable)
      .innerJoin(venuePitchesTable, eq(venuePitchesTable.id, venueBookingsTable.pitchId))
      .innerJoin(fieldsTable, eq(fieldsTable.id, venuePitchesTable.fieldId))
      .leftJoin(footageRequestsTable, eq(footageRequestsTable.id, venueBookingsTable.footageRequestId))
      .where(and(
        eq(venuePitchesTable.recordBookings, true),
        isNotNull(venuePitchesTable.fieldId),
        isNotNull(fieldsTable.cameraId),
        gte(venueBookingsTable.startLocal, fromLocal),
        lte(venueBookingsTable.startLocal, throughLocal),
        ne(venueBookingsTable.status, "cancelled"),
        ne(venueBookingsTable.status, "no_show"),
      )),
  ]);

  const kitFieldIds = new Set(kitFields.flatMap(({ fieldId }) => fieldId === null ? [] : [fieldId]));
  const requestItems = requests.map((row) => ({
    id: row.id,
    kind: kitFieldIds.has(row.fieldId) ? "kit" : row.kindAcademyId !== null ? "academy" : "owner request",
    fieldId: row.fieldId,
    cameraId: row.cameraId,
    startLocal: row.startLocal,
    endLocal: row.endLocal,
    status: row.status,
    payment: { method: null, confirmed: row.status !== "awaiting_payment" },
    vpsJobId: row.vpsJobId,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
  const bookingItems = bookings.map((row) => ({
    id: row.id,
    kind: "player booking",
    fieldId: row.fieldId,
    cameraId: row.cameraId,
    startLocal: row.startLocal,
    endLocal: row.endLocal,
    status: row.status,
    payment: {
      method: row.payWith,
      confirmed: row.paymentStatus === "paid" || row.paymentStatus === "waived",
    },
    vpsJobId: row.vpsJobId,
    message: row.footageNote ?? row.requestMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));

  res.json({
    now: now.toISOString(),
    bookings: [...requestItems, ...bookingItems]
      .sort((a, b) => a.startLocal.localeCompare(b.startLocal) || a.kind.localeCompare(b.kind)),
  });
});

const SCHEMA_MISSING =
  "The analysis queue tables have not been created in this database yet. Open a Shell tab and run: pnpm --filter @workspace/db run push";

function schemaErrorChain(err: unknown): Array<{ code?: string; message: string }> {
  const chain: Array<{ code?: string; message: string }> = [];
  const seen = new Set<object>();
  let current = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; message?: unknown; cause?: unknown };
    chain.push({
      code: typeof value.code === "string" ? value.code : undefined,
      message: typeof value.message === "string" ? value.message : "",
    });
    current = value.cause;
  }
  return chain;
}

/** The schema may be incomplete even when its tables exist. */
export function isMissingAnalysisSchema(err: unknown): boolean {
  return schemaErrorChain(err).some(({ code, message }) =>
    code === "42P01"
    || code === "42703"
    || /relation .+ does not exist|column .+ does not exist/i.test(message),
  );
}

function schemaMissingMessage(err: unknown): string {
  const column = schemaErrorChain(err)
    .map(({ message }) => {
      const relationQualified = message.match(/column\s+(.+?)\s+of relation\s+.+?\s+does not exist/i);
      const plain = message.match(/column\s+(.+?)\s+does not exist/i);
      return (relationQualified?.[1] ?? plain?.[1])?.replace(/"/g, "").trim();
    })
    .find((name): name is string => !!name);
  return column
    ? `The database is missing required column "${column}" for the analysis queue.`
    : SCHEMA_MISSING;
}

async function buildRosterHintsBestEffort(
  recordingId: number,
  sourceRecordingIds: number[],
  cache?: RosterHintCache,
  options: { propagateError?: boolean } = {},
): Promise<RosterHints | undefined> {
  try {
    return await buildRosterHintsForJob(recordingId, sourceRecordingIds, cache);
  } catch (error) {
    logger.warn(
      { err: error, recordingId, sourceRecordingIds },
      "Roster hints unavailable; continuing without them",
    );
    if (options.propagateError) throw error;
    return undefined;
  }
}

async function loadSources(ids: number[]) {
  if (!ids.length) return [];
  return db
    .select({
      id: recordingsTable.id,
      court: recordingsTable.court,
      date: recordingsTable.date,
      timeSlot: recordingsTable.timeSlot,
      duration: recordingsTable.duration,
      videoUrl: recordingsTable.videoUrl,
    })
    .from(recordingsTable)
    .where(inArray(recordingsTable.id, ids));
}

/**
 * Return jobs whose worker has gone quiet to the queue before anything reads
 * the queue. Done on demand rather than on a timer because this process may be
 * one of several and none of them is guaranteed to stay alive; a sweep that
 * runs whenever somebody looks cannot silently stop running.
 */
async function sweepStaleJobs(now = new Date()): Promise<void> {
  const held = await db
    .select({
      id: analysisJobsTable.id,
      status: analysisJobsTable.status,
      attempts: analysisJobsTable.attempts,
      heartbeatAt: analysisJobsTable.heartbeatAt,
      claimedAt: analysisJobsTable.claimedAt,
    })
    .from(analysisJobsTable)
    .where(inArray(analysisJobsTable.status, ["claimed", "running"]));
  // Re-checked in each UPDATE: a worker that reports in between the read above and the write
  // must keep its job.
  const stillSilent = and(
    inArray(analysisJobsTable.status, ["claimed", "running"]),
    sql`COALESCE(${analysisJobsTable.heartbeatAt}, ${analysisJobsTable.claimedAt}) <= ${new Date(now.getTime() - STALE_HEARTBEAT_MS)}`,
  );
  for (const job of held) {
    const decision = reclaimDecision(job, now);
    if (decision.action === "leave") continue;
    if (decision.action === "requeue") {
      const [requeued] = await db
        .update(analysisJobsTable)
        .set({
          status: "queued",
          workerId: null,
          claimedAt: null,
          heartbeatAt: null,
          stage: null,
          error: decision.reason,
          updatedAt: now,
        })
        .where(and(eq(analysisJobsTable.id, job.id), stillSilent))
        .returning({ id: analysisJobsTable.id });
      if (requeued) logger.warn({ jobId: job.id }, "Analysis job returned to the queue after a silent worker");
    } else {
      const [failed] = await db
        .update(analysisJobsTable)
        .set({ status: "failed", error: decision.reason, finishedAt: now, updatedAt: now })
        .where(and(eq(analysisJobsTable.id, job.id), stillSilent))
        .returning({ id: analysisJobsTable.id });
      if (failed) logger.error({ jobId: job.id }, "Analysis job failed after repeated silent workers");
    }
  }
}

type JobView = AnalysisJobRow & {
  sources: SourceDescriptor[];
  queuePosition: number | null;
  recordingLabel: string | null;
  rosterHints: RosterHints | null;
  matchRosterSummary: {
    playerCount: number;
    numberedPlayerCount: number;
    playerMinutes: number;
  } | null;
};

function validateAnalysisGpuList(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const gpus = (params as Record<string, unknown>).gpus;
  if (gpus === undefined) return null;
  if (
    !Array.isArray(gpus)
    || gpus.length < 2
    || gpus.length > 10
    || gpus.some((gpu) => typeof gpu !== "string" || gpu.length > 64)
  ) {
    return "params.gpus must be an array of 2 to 10 strings, each at most 64 characters.";
  }
  return null;
}

async function viewJobs(rows: AnalysisJobRow[]): Promise<JobView[]> {
  const rosterHintCache: RosterHintCache = new Map();
  const allIds = [...new Set(rows.flatMap((row) => [row.recordingId, ...row.sourceRecordingIds]))];
  const sources = await loadSources(allIds);
  const byId = new Map(sources.map((row) => [row.id, row]));
  const queuedOldestFirst = rows
    .filter((row) => row.status === "queued")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((row) => row.id);
  const hints = await Promise.all(rows.map((row) =>
    buildRosterHintsBestEffort(row.recordingId, row.sourceRecordingIds, rosterHintCache),
  ));
  const bundleRecordingIds = [...new Set(rows.flatMap((row) => [
    row.recordingId,
    ...row.bundleRecordingIds,
  ]))];
  const rosterBundles = bundleRecordingIds.length
    ? await db
        .select({
          recordingId: recordingTrackingBundlesTable.recordingId,
          matchRosterSummary: recordingTrackingBundlesTable.manifest,
        })
        .from(recordingTrackingBundlesTable)
        .where(inArray(recordingTrackingBundlesTable.recordingId, bundleRecordingIds))
    : [];
  const rosterSummaryByRecording = new Map(rosterBundles.map((bundle) => [
    bundle.recordingId,
    bundle.matchRosterSummary.matchRosterSummary ?? null,
  ]));
  return rows.map((row, index) => {
    const target = byId.get(row.recordingId);
    // Bundle recording order is the worker's match order; the first uploaded
    // roster is the job-level summary when the match spans several recordings.
    const matchRosterSummary = [row.recordingId, ...row.bundleRecordingIds]
      .map((recordingId) => rosterSummaryByRecording.get(recordingId))
      .find((summary) => summary !== null && summary !== undefined) ?? null;
    return {
      ...row,
      sources: row.sourceRecordingIds
        .map((id) => byId.get(id))
        .filter((found): found is NonNullable<typeof found> => !!found)
        .map(describeSource),
      queuePosition: queuePosition(row, queuedOldestFirst),
      recordingLabel: target ? `${target.court} ${target.date} ${target.timeSlot}`.trim() : null,
      rosterHints: hints[index] ?? null,
      matchRosterSummary,
    };
  });
}

/* ------------------------------------------------------------------ admin -- */

/**
 * GET /admin/analysis-jobs/quote?seconds=<number>
 * Ask the GPU control service for current finish-time, cost, and machine estimates.
 */
router.get("/admin/analysis-jobs/quote", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }

  const rawSeconds = req.query.seconds;
  const seconds = typeof rawSeconds === "string" ? Number(rawSeconds) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    res.status(400).json({ error: "seconds must be a positive number." });
    return;
  }

  const missing: string[] = [];
  if (!process.env.CONTABO_CONTROL_URL) missing.push("CONTABO_CONTROL_URL");
  if (!process.env.CONTABO_CONTROL_KEY) missing.push("CONTABO_CONTROL_KEY");
  if (missing.length) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  try {
    const result = await controlFetch(
      `/analysis/quote?seconds=${encodeURIComponent(String(seconds))}`,
      {},
      100_000,
    );
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (error) {
    logger.error({ err: error }, "Failed to reach analysis quote service");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * POST /admin/analysis-jobs
 * Queue a pipeline run. Body: recordingId, sourceRecordingIds (ordered),
 * matchStartSeconds, params.
 */
router.post("/admin/analysis-jobs", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const gpuListError = validateAnalysisGpuList(body.params);
  if (gpuListError) {
    res.status(400).json({ error: gpuListError });
    return;
  }
  const rawSources = Array.isArray(body.sourceRecordingIds) ? body.sourceRecordingIds : [];
  const sourceIds = rawSources
    .map((value) => Number.parseInt(String(value), 10))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (sourceIds.length !== rawSources.length) {
    res.status(400).json({ error: "sourceRecordingIds must be recording ids." });
    return;
  }
  const recordingId = parseId(body.recordingId ?? sourceIds[0]);
  if (!recordingId) { res.status(400).json({ error: "recordingId is required." }); return; }
  if (!sourceIds.includes(recordingId)) {
    res.status(400).json({ error: "The recording the bundle attaches to must be one of the chosen recordings." });
    return;
  }
  const matchStartSeconds = Number(body.matchStartSeconds ?? 0);

  try {
    const found = await loadSources(sourceIds);
    const validation = validateSources(sourceIds, found);
    if (!validation.ok) { res.status(400).json({ error: validation.error }); return; }
    const startError = validateMatchStart(matchStartSeconds, validation.ordered);
    if (startError) { res.status(400).json({ error: startError }); return; }

    // One active job per target recording. Two runs writing bundles to the same
    // recording would race, and the loser's work is thrown away silently.
    const [existing] = await db
      .select({ id: analysisJobsTable.id, status: analysisJobsTable.status })
      .from(analysisJobsTable)
      .where(and(
        eq(analysisJobsTable.recordingId, recordingId),
        inArray(analysisJobsTable.status, ACTIVE_STATUSES),
      ));
    if (existing) {
      res.status(409).json({
        error: `Analysis job #${existing.id} for this recording is already ${existing.status}. Cancel it first.`,
        jobId: existing.id,
      });
      return;
    }

    const [job] = await db
      .insert(analysisJobsTable)
      .values({
        recordingId,
        sourceRecordingIds: sourceIds,
        matchStartSeconds: Math.max(0, matchStartSeconds),
        params: normaliseParams(body.params),
        createdBy: adminId,
      })
      .returning();
    logger.info({ jobId: job.id, adminId, sourceIds }, "Analysis job queued");
    const [view] = await viewJobs([job]);
    res.status(201).json(view);
  } catch (error) {
    if (isMissingAnalysisSchema(error)) { res.status(503).json({ error: SCHEMA_MISSING }); return; }
    logger.error({ err: error }, "Could not queue the analysis job");
    res.status(500).json({ error: "Could not queue the analysis job." });
  }
});

/** GET /admin/analysis-jobs — the queue plus the workstation's health. */
router.get("/admin/analysis-jobs", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }
  const now = new Date();
  try {
    await sweepStaleJobs(now);
    const rows = await db
      .select()
      .from(analysisJobsTable)
      .orderBy(desc(analysisJobsTable.createdAt))
      .limit(100);
    const workers = await db.select().from(analysisWorkersTable);
    res.json({
      schemaReady: true,
      jobs: await viewJobs(rows),
      workers: workers.map((worker) => ({
        ...worker,
        online: isWorkerOnline(worker.lastSeenAt, now),
      })),
      staleAfterMinutes: Math.round(STALE_HEARTBEAT_MS / 60000),
      maxAttempts: MAX_ATTEMPTS,
    });
  } catch (error) {
    if (isMissingAnalysisSchema(error)) {
      res.json({ schemaReady: false, jobs: [], workers: [], message: schemaMissingMessage(error) });
      return;
    }
    logger.error({ err: error }, "Could not read the analysis queue");
    res.status(500).json({ error: "Could not read the analysis queue." });
  }
});

/** GET /admin/analysis-jobs/:id/roster-hints — a read-only preview for one job. */
router.get("/admin/analysis-jobs/:id/roster-hints", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
  if (!job) { res.status(404).json({ error: "No such analysis job" }); return; }
  const rosterHints = await buildRosterHintsBestEffort(job.recordingId, job.sourceRecordingIds);
  res.json({ rosterHints: rosterHints ?? null });
});

/** GET /admin/analysis-jobs/recordings — what can be analysed, newest first. */
router.get("/admin/analysis-jobs/recordings", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }
  const rows = await db
    .select({
      id: recordingsTable.id,
      fieldId: recordingsTable.fieldId,
      fieldName: fieldsTable.name,
      court: recordingsTable.court,
      date: recordingsTable.date,
      timeSlot: recordingsTable.timeSlot,
      duration: recordingsTable.duration,
      videoUrl: recordingsTable.videoUrl,
    })
    .from(recordingsTable)
    .leftJoin(fieldsTable, eq(fieldsTable.id, recordingsTable.fieldId))
    .orderBy(desc(recordingsTable.date), desc(recordingsTable.timeSlot))
    .limit(400);
  res.json(rows.filter((row) => !!row.videoUrl));
});

/** PATCH /admin/analysis-jobs/recordings/:id/title — rename the Bunny Stream video. */
router.patch("/admin/analysis-jobs/recordings/:id/title", async (req, res): Promise<void> => {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }

  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid recording id" }); return; }

  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title || title.length > 200) {
    res.status(400).json({ error: "Title must contain 1 to 200 characters" });
    return;
  }
  const [recording] = await db.select({
    id: recordingsTable.id,
    videoUrl: recordingsTable.videoUrl,
  }).from(recordingsTable).where(eq(recordingsTable.id, id));
  if (!recording) { res.status(404).json({ error: "Recording not found" }); return; }
  if (isStreamlessStorageVideoUrl(recording.videoUrl)) {
    res.status(409).json({ error: "Storage-only recordings cannot be renamed through Bunny Stream" });
    return;
  }
  if (!BUNNY_API_KEY || !BUNNY_LIBRARY_ID) {
    res.status(503).json({ error: "Bunny Stream is not configured" });
    return;
  }

  const videoGuid = bunnyGuidFromUrl(recording.videoUrl);
  if (!videoGuid) {
    res.status(400).json({ error: "Recording is not linked to a Bunny Stream video" });
    return;
  }

  let bunnyResponse: Response;
  try {
    bunnyResponse = await fetch(
      `https://video.bunnycdn.com/library/${encodeURIComponent(BUNNY_LIBRARY_ID)}/videos/${encodeURIComponent(videoGuid)}`,
      {
        method: "POST",
        headers: { AccessKey: BUNNY_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch (error) {
    req.log?.error({ err: error, recordingId: id, videoGuid }, "Bunny title update request failed");
    res.status(502).json({ error: "Could not reach Bunny Stream to rename the video" });
    return;
  }

  if (!bunnyResponse.ok) {
    req.log?.warn({ status: bunnyResponse.status, recordingId: id, videoGuid }, "Bunny rejected a video title update");
    res.status(bunnyResponse.status === 404 ? 404 : 502).json({
      error: bunnyResponse.status === 404 ? "Bunny video not found" : "Bunny Stream rejected the title update",
    });
    return;
  }

  const bunnyResult = await bunnyResponse.json().catch(() => null) as { success?: unknown } | null;
  if (bunnyResult?.success === false) {
    req.log?.warn({ recordingId: id, videoGuid }, "Bunny returned an unsuccessful video title update");
    res.status(502).json({ error: "Bunny Stream rejected the title update" });
    return;
  }

  res.json({ id, title });
});

async function adminSetStatus(
  req: import("express").Request,
  res: import("express").Response,
  next: AnalysisJobStatus,
  extra: Partial<typeof analysisJobsTable.$inferInsert> = {},
): Promise<void> {
  const adminId = await requireAdmin(req);
  if (!adminId) { unauthenticatedResponse(res, req); return; }
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
  if (!job) { res.status(404).json({ error: "No such analysis job" }); return; }
  if (!canTransition(job.status, next)) {
    res.status(409).json({ error: `An analysis job that is ${job.status} cannot be set to ${next}.` });
    return;
  }
  // A job put back by an operator gets a fresh preparation clock.
  const clearPreparation = next === "queued" && preparationFailureOf(job.params)
    ? { params: Object.fromEntries(Object.entries(job.params).filter(([key]) => key !== PREPARATION_FAILURE_PARAM)) }
    : {};
  // Only from the status checked above: a worker that finished or failed the job in between
  // must not be overwritten.
  const [updated] = await db
    .update(analysisJobsTable)
    .set({ status: next, updatedAt: new Date(), ...extra, ...clearPreparation })
    .where(and(eq(analysisJobsTable.id, id), eq(analysisJobsTable.status, job.status)))
    .returning();
  if (!updated) {
    res.status(409).json({
      error: `The analysis job changed while it was being set to ${next}. Reload and try again.`,
    });
    return;
  }
  const [view] = await viewJobs([updated]);
  res.json(view);
}

router.post("/admin/analysis-jobs/:id/cancel", async (req, res) => {
  // workerId is deliberately left in place. It is the record of which machine
  // was running this when it was cancelled, and clearing it would also make the
  // worker's next heartbeat look like a heartbeat for somebody else's job -
  // which reads as "no such job" rather than "stop".
  await adminSetStatus(req, res, "cancelled", { finishedAt: new Date() });
});

router.post("/admin/analysis-jobs/:id/retry", async (req, res) => {
  await adminSetStatus(req, res, "queued", {
    workerId: null,
    claimedAt: null,
    heartbeatAt: null,
    startedAt: null,
    finishedAt: null,
    stage: null,
    progress: 0,
    error: null,
    attempts: 0,
  });
});

/* ----------------------------------------------------------------- worker -- */

/** POST /worker/analysis/ping — "I am here", whether or not there is work. */
router.post("/worker/analysis/ping", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const version = typeof req.body?.version === "string" ? req.body.version.slice(0, 60) : null;
  const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 400) : null;
  try {
    await db
      .insert(analysisWorkersTable)
      .values({ id: workerId, lastSeenAt: new Date(), status: "idle", version, note })
      .onConflictDoUpdate({
        target: analysisWorkersTable.id,
        set: { lastSeenAt: new Date(), version, note },
      });
    const [waiting] = await db
      .select({ count: sql<number>`count(*)` })
      .from(analysisJobsTable)
      .where(eq(analysisJobsTable.status, "queued"));
    res.json({ ok: true, queued: Number(waiting?.count ?? 0) });
  } catch (error) {
    if (isMissingAnalysisSchema(error)) { res.status(503).json({ error: schemaMissingMessage(error) }); return; }
    throw error;
  }
});

/**
 * POST /worker/analysis/claim
 *
 * Takes the oldest waiting job, or answers that there is nothing to do.
 *
 * One statement, not a SELECT followed by an UPDATE. The inner SELECT takes
 * FOR UPDATE SKIP LOCKED so a second worker skips the row a first is claiming
 * rather than queueing behind it, and the outer UPDATE repeats `status =
 * 'queued'` so that even if the row changed between the two, only one caller
 * can come away with it. Splitting this into two round trips leaves a window
 * in which two machines both believe they own the job, and the cost of that
 * mistake is six GPU-hours run twice.
 */
router.post("/worker/analysis/claim", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const now = new Date();
  let claimed: {
    id: number;
    recordingId: number;
    sourceRecordingIds: number[];
    matchStartSeconds: number;
    params: Record<string, unknown>;
    attempts: number;
    previousNotBefore: Date | null;
    previousError: string | null;
    previousUpdatedAt: Date;
  } | null = null;
  try {
    await sweepStaleJobs(now);
    claimed = await db.transaction(async (tx) => {
      const result = await tx.execute(sql`
        WITH candidate AS MATERIALIZED (
          SELECT id,
                 not_before AS previous_not_before,
                 error AS previous_error,
                 updated_at AS previous_updated_at
            FROM analysis_jobs
           WHERE status = 'queued'
             AND (not_before IS NULL OR not_before <= ${now})
           ORDER BY created_at ASC, id ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        UPDATE analysis_jobs AS job
           SET status = 'claimed',
               worker_id = ${workerId},
               claimed_at = ${now},
               heartbeat_at = ${now},
               started_at = ${now},
               not_before = NULL,
               error = NULL,
               attempts = attempts + 1,
               updated_at = ${now}
          FROM candidate
         WHERE job.id = candidate.id
           AND job.status = 'queued'
        RETURNING job.id, job.recording_id, job.source_recording_ids,
                  job.match_start_seconds, job.params, job.attempts,
                  candidate.previous_not_before, candidate.previous_error,
                  candidate.previous_updated_at
      `);
      const claimedRow = (result.rows as Array<{
        id: number;
        recording_id: number;
        source_recording_ids: number[];
        match_start_seconds: number;
        params: Record<string, unknown>;
        attempts: number;
        previous_not_before: Date | string | null;
        previous_error: string | null;
        previous_updated_at: Date | string;
      }>)[0];
      const resultClaim = claimedRow
        ? {
            id: claimedRow.id,
            recordingId: claimedRow.recording_id,
            sourceRecordingIds: claimedRow.source_recording_ids,
            matchStartSeconds: Number(claimedRow.match_start_seconds),
            params: claimedRow.params,
            attempts: claimedRow.attempts,
            previousNotBefore: claimedRow.previous_not_before === null
              ? null
              : new Date(claimedRow.previous_not_before),
            previousError: claimedRow.previous_error,
            previousUpdatedAt: new Date(claimedRow.previous_updated_at),
          }
        : null;

      await tx
        .insert(analysisWorkersTable)
        .values({
          id: workerId,
          lastSeenAt: now,
          status: resultClaim ? "busy" : "idle",
          currentJobId: resultClaim?.id ?? null,
        })
        .onConflictDoUpdate({
          target: analysisWorkersTable.id,
          set: {
            lastSeenAt: now,
            status: resultClaim ? "busy" : "idle",
            currentJobId: resultClaim?.id ?? null,
          },
        });
      return resultClaim;
    });

    if (!claimed) { res.json({ job: null }); return; }
    const found = await loadSources(claimed.sourceRecordingIds);
    const byId = new Map(found.map((row) => [row.id, row]));
    const workerSources = (await Promise.all(claimed.sourceRecordingIds.map(async (id) => {
      const recording = byId.get(id);
      if (!recording) return null;
      return describeSourceForWorker(recording);
    }))).filter((source): source is SourceDescriptor => source !== null);
    const params = { ...claimed.params };
    delete params[PREPARATION_FAILURE_PARAM];
    const suppliedRosterHints = params.rosterHints;
    if (typeof suppliedRosterHints !== "object" || suppliedRosterHints === null || Array.isArray(suppliedRosterHints)) {
      delete params.rosterHints;
      const rosterHints = await buildRosterHintsBestEffort(
        claimed.recordingId,
        claimed.sourceRecordingIds,
        undefined,
        { propagateError: true },
      );
      if (rosterHints) params.rosterHints = rosterHints;
    }
    if (preparationFailureOf(claimed.params)) {
      // The payload builds again: the next preparation failure starts a fresh 24-hour clock.
      const { [PREPARATION_FAILURE_PARAM]: _cleared, ...kept } = claimed.params;
      await db
        .update(analysisJobsTable)
        .set({ params: kept })
        .where(and(
          eq(analysisJobsTable.id, claimed.id),
          eq(analysisJobsTable.status, "claimed"),
          eq(analysisJobsTable.workerId, workerId),
        ));
    }
    logger.info({ jobId: claimed.id, workerId }, "Analysis job claimed");
    res.json({
      job: {
        id: claimed.id,
        recordingId: claimed.recordingId,
        matchStartSeconds: claimed.matchStartSeconds,
        params,
        attempts: claimed.attempts,
        sources: workerSources,
      },
    });
  } catch (error) {
    if (claimed) {
      // A dropped database connection says nothing about the job: put the claim back exactly.
      // Anything else is about the job itself, and restoring it exactly would hand the same
      // oldest job to every later claim and block the whole queue. It waits behind the others
      // instead, without using up a GPU attempt, and fails after 24 hours of this.
      const preparation = isTransientConnectionError(error)
        ? null
        : claimPreparationOutcome(
          preparationFailureOf(claimed.params),
          error instanceof Error ? error.message : String(error),
          now,
        );
      const restore = preparation === null
        ? {
            status: "queued" as const,
            workerId: null,
            attempts: sql`GREATEST(${analysisJobsTable.attempts} - 1, 0)`,
            claimedAt: null,
            startedAt: null,
            heartbeatAt: null,
            notBefore: claimed.previousNotBefore,
            error: claimed.previousError,
            updatedAt: claimed.previousUpdatedAt,
          }
        : preparation.action === "requeue"
          ? {
              status: "queued" as const,
              workerId: null,
              attempts: sql`GREATEST(${analysisJobsTable.attempts} - 1, 0)`,
              claimedAt: null,
              startedAt: null,
              heartbeatAt: null,
              stage: null,
              notBefore: preparation.notBefore,
              error: preparation.error,
              params: { ...claimed.params, [PREPARATION_FAILURE_PARAM]: preparation.preparationFailure },
              updatedAt: new Date(),
            }
          : {
              status: "failed" as const,
              attempts: sql`GREATEST(${analysisJobsTable.attempts} - 1, 0)`,
              error: preparation.error,
              finishedAt: new Date(),
              updatedAt: new Date(),
            };
      let rollbackError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await db.transaction(async (tx) => {
            await tx
              .update(analysisJobsTable)
              .set(restore)
              .where(and(
                eq(analysisJobsTable.id, claimed!.id),
                eq(analysisJobsTable.status, "claimed"),
                eq(analysisJobsTable.workerId, workerId),
                eq(analysisJobsTable.claimedAt, now),
              ));
            await tx
              .update(analysisWorkersTable)
              .set({ status: "idle", currentJobId: null, lastSeenAt: new Date() })
              .where(and(
                eq(analysisWorkersTable.id, workerId),
                eq(analysisWorkersTable.currentJobId, claimed!.id),
              ));
          });
          rollbackError = undefined;
          break;
        } catch (restoreError) {
          rollbackError = restoreError;
          logger.error(
            { err: restoreError, jobId: claimed.id, workerId, attempt },
            "Could not restore an unacknowledged analysis job claim",
          );
          if (attempt < 3 && isTransientConnectionError(restoreError)) {
            await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
            continue;
          }
          break;
        }
      }
      if (preparation && !rollbackError) {
        logger.warn(
          { jobId: claimed.id, workerId, attempts: claimed.attempts, outcome: preparation.action },
          preparation.action === "fail"
            ? "Analysis job failed: its worker payload could not be built"
            : "Analysis job put back with a delay: its worker payload could not be built",
        );
      }
      const failure = rollbackError
        ? new AggregateError([error, rollbackError], "Claim response failed and job rollback could not be confirmed")
        : error;
      logHttpServerError({ logger, req, res, error: failure, status: 503 });
      res.setHeader("Retry-After", "2");
      res.status(503).json({ error: "Could not prepare a job. Retry this request." });
      return;
    }
    if (isMissingAnalysisSchema(error)) {
      logHttpServerError({ logger, req, res, error, status: 503 });
      res.status(503).json({ error: schemaMissingMessage(error) });
      return;
    }
    if (isTransientConnectionError(error)) {
      logHttpServerError({ logger, req, res, error, status: 503 });
      res.setHeader("Retry-After", "2");
      res.status(503).json({ error: "Database temporarily unavailable. Retry this request." });
      return;
    }
    logHttpServerError({ logger, req, res, error, status: 500 });
    res.status(500).json({ error: "Could not claim a job." });
  }
});

async function jobHeldBy(id: number, workerId: string): Promise<AnalysisJobRow | null> {
  const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
  if (!job) return null;
  return job.workerId === workerId ? job : null;
}

function isAnalysisBundleStoragePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024) return false;
  if (!value.startsWith("analysis-bundles/") || value.includes("\\") || /[%?#\u0000-\u001f]/.test(value)) {
    return false;
  }
  const parts = value.split("/");
  return parts.length >= 2
    && parts.every((part) => part.length > 0 && part !== "." && part !== ".." && /^[A-Za-z0-9._-]+$/.test(part))
    && /\.zip$/i.test(parts[parts.length - 1]);
}

class AnalysisBundleStorageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "AnalysisBundleStorageError";
  }
}

async function downloadAnalysisBundleFromStorage(storagePath: string): Promise<Buffer> {
  if (BUNNY_STORAGE_ZONE !== "galaxyfield" || !BUNNY_STORAGE_API_KEY || !BUNNY_STORAGE_HOSTNAME) {
    throw new AnalysisBundleStorageError(503, "Bunny Storage access for analysis bundles is not configured.");
  }

  const encodedPath = storagePath.split("/").map(encodeURIComponent).join("/");
  let response: Response;
  try {
    response = await fetch(
      `https://${BUNNY_STORAGE_HOSTNAME}/${encodeURIComponent(BUNNY_STORAGE_ZONE)}/${encodedPath}`,
      { headers: { AccessKey: BUNNY_STORAGE_API_KEY }, redirect: "error" },
    );
  } catch {
    throw new AnalysisBundleStorageError(502, "Could not download the analysis bundle from Bunny Storage.");
  }

  if (response.status === 404) {
    throw new AnalysisBundleStorageError(404, "The analysis bundle object was not found in Bunny Storage.");
  }
  if (!response.ok) {
    throw new AnalysisBundleStorageError(502, `Bunny Storage returned HTTP ${response.status} for the analysis bundle.`);
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_ANALYSIS_BUNDLE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new AnalysisBundleStorageError(413, "The ZIP file exceeds the 75 MB upload limit.");
  }
  if (!response.body) {
    throw new AnalysisBundleStorageError(502, "Bunny Storage returned an empty response body.");
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_ANALYSIS_BUNDLE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new AnalysisBundleStorageError(413, "The ZIP file exceeds the 75 MB upload limit.");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof AnalysisBundleStorageError) throw error;
    await reader.cancel().catch(() => undefined);
    throw new AnalysisBundleStorageError(502, "The analysis bundle download from Bunny Storage was interrupted.");
  }
  return Buffer.concat(chunks, totalBytes);
}

type ParsedWorkerBundle = NonNullable<ReturnType<typeof parseZipBundleDetailed>["upload"]>;

/**
 * Below this, a worker's videoStartSeconds is the HLS stream's own start_time,
 * not a kick-off. Bunny renditions start at ~1.48 s; the browser's player (and
 * FFmpeg, which subtracts start_time) already count from the first frame, so
 * storing it put every box 1.48 s off the players (recordings 401, 403-405).
 * A real kick-off is the time the operator typed, minutes into the video.
 *
 * Raised from 2 to 30 s on 2026-11-03: with Early Play on, a worker can read
 * Bunny's interim rendition before the final encode lands. Rec 410's read
 * 5.404 s (the final one reads 1.479 s), was stored as a kick-off, and moved
 * every overlay and moment clip 5.4 s late.
 */
const STREAM_START_TIME_MAX_SECONDS = 30;

function parseWorkerBundle(buffer: Buffer, videoStartSeconds: unknown) {
  const parsed = parseZipBundleDetailed(buffer);
  if (!parsed.upload) return parsed;
  const overrideStart = Number(videoStartSeconds);
  if (Number.isFinite(overrideStart)) {
    parsed.upload.manifest.videoStartSeconds = overrideStart < STREAM_START_TIME_MAX_SECONDS
      ? 0
      : overrideStart;
  }
  return parsed;
}

async function persistWorkerBundle(
  id: number,
  workerId: string,
  job: AnalysisJobRow,
  recordingId: number,
  upload: ParsedWorkerBundle,
) {
  const stored = await storeUploadBundle(recordingId, job.createdBy ?? 0, upload);
  const landed = [...new Set([...job.bundleRecordingIds, recordingId])];
  await db
    .update(analysisJobsTable)
    .set({ bundleRecordingIds: landed, heartbeatAt: new Date(), updatedAt: new Date() })
    .where(eq(analysisJobsTable.id, id));
  await invalidateMatchStatsCacheForRecording(recordingId);
  queueMatchStatsCacheForRecording(recordingId);
  logger.info({ jobId: id, workerId, recordingId }, "Analysis worker stored a tracking bundle");
  return {
    ok: true,
    recordingId,
    remaining: job.sourceRecordingIds.filter((sourceId) => !landed.includes(sourceId)),
    stored,
  };
}

async function acceptWorkerBundle(
  res: import("express").Response,
  id: number,
  workerId: string,
  job: AnalysisJobRow,
  recordingId: number,
  buffer: Buffer,
  videoStartSeconds: unknown,
): Promise<void> {
  const parsed = parseWorkerBundle(buffer, videoStartSeconds);
  if (!parsed.upload) {
    res.status(400).json({ error: parsed.error ?? "Invalid tracking bundle." });
    return;
  }

  try {
    res.json(await persistWorkerBundle(id, workerId, job, recordingId, parsed.upload));
  } catch (error) {
    logger.error({ jobId: id, recordingId, err: error }, "Worker bundle upload failed");
    res.status(400).json({ error: (error as Error)?.message ?? "Could not store the bundle." });
  }
}

/** POST /worker/analysis/:id/heartbeat — stage, progress, still alive. */
router.post("/worker/analysis/:id/heartbeat", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  try {
    const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
    if (!job) { res.status(404).json({ error: "No such analysis job" }); return; }
    // Two ways a heartbeat should mean "put your tools down", and both answer the
    // same way so the worker needs one branch: the job has finished or been
    // cancelled underneath it, or it has been reclaimed and another machine is
    // now doing this work. Carrying on in either case duplicates six GPU-hours.
    if (job.workerId !== workerId || !canTransition(job.status, "running")) {
      res.json({
        job: { id: job.id, status: job.status },
        stop: true,
        reason: job.workerId !== workerId
          ? "Another worker holds this job now."
          : `The job is ${job.status}.`,
      });
      return;
    }
    const progress = Number(req.body?.progress);
    const [updated] = await db
      .update(analysisJobsTable)
      .set({
        status: "running",
        stage: typeof req.body?.stage === "string" ? req.body.stage.slice(0, 200) : job.stage,
        progress: Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : job.progress,
        heartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(
        eq(analysisJobsTable.id, id),
        eq(analysisJobsTable.workerId, workerId),
        inArray(analysisJobsTable.status, ["claimed", "running"]),
      ))
      .returning();
    if (!updated) {
      // Cancelled, finished or reclaimed between the read above and this write: the same
      // "stop" answer, and the job keeps the status it was given.
      const [current] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
      const status = current?.status ?? job.status;
      res.json({
        job: { id, status },
        stop: true,
        reason: current && current.workerId !== workerId
          ? "Another worker holds this job now."
          : `The job is ${status}.`,
      });
      return;
    }
    await db
      .update(analysisWorkersTable)
      .set({ lastSeenAt: new Date(), status: "busy", currentJobId: id })
      .where(eq(analysisWorkersTable.id, workerId));
    res.json({ job: { id: updated.id, status: updated.status }, stop: false });
  } catch (error) {
    if (isMissingAnalysisSchema(error)) {
      logHttpServerError({ logger, req, res, error, status: 503 });
      res.status(503).json({ error: schemaMissingMessage(error) });
      return;
    }
    if (isTransientConnectionError(error)) res.setHeader("Retry-After", "2");
    logHttpServerError({ logger, req, res, error, status: 503 });
    res.status(503).json({
      error: "Could not record the worker heartbeat because the database is unavailable. Please retry.",
    });
  }
});

/**
 * PUT /worker/analysis/:id/bundle
 *
 * The finished zip, for one of the job's source recordings. A match split over
 * several hourly recordings comes back as several bundles - the pipeline sees
 * one continuous match, the claim page plays one video - so this is called once
 * per source, and `recordingId` says which.
 *
 * It goes through exactly the same storeUploadBundle the manual admin upload
 * uses. A second path for machine uploads would be a second place for bundle
 * validation to drift.
 */
router.put("/worker/analysis/:id/bundle", bundleUploadSingle, async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  const job = await jobHeldBy(id, workerId);
  if (!job) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
  if (job.status === "cancelled") { res.status(409).json({ error: "This job was cancelled." }); return; }

  const target = parseId((req.body as Record<string, unknown>)?.recordingId ?? job.recordingId);
  if (!target || !job.sourceRecordingIds.includes(target)) {
    res.status(400).json({ error: "recordingId must be one of the job's source recordings." });
    return;
  }
  if (!req.file?.buffer) { res.status(400).json({ error: "Attach the bundle zip as the 'bundle' field." }); return; }

  await acceptWorkerBundle(
    res,
    id,
    workerId,
    job,
    target,
    req.file.buffer,
    (req.body as Record<string, unknown>)?.videoStartSeconds,
  );
});

/**
 * POST /worker/analysis/:id/bundle-from-storage
 *
 * Large worker bundles travel through Bunny Storage instead of the hosting
 * platform's capped HTTP request body. The worker sends only object metadata;
 * this server fetches and verifies the bytes before using the same parser and
 * persistence path as the multipart endpoint.
 */
router.post("/worker/analysis/:id/bundle-from-storage", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
  const job = await jobHeldBy(id, workerId);
  if (!job) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
  if (job.status === "cancelled") { res.status(409).json({ error: "This job was cancelled." }); return; }

  const recordingId = parseId(body.recordingId);
  if (!recordingId || !job.sourceRecordingIds.includes(recordingId)) {
    res.status(400).json({ error: "recordingId must be one of the job's source recordings." });
    return;
  }
  if (!isAnalysisBundleStoragePath(body.storagePath)) {
    res.status(400).json({ error: "storagePath must name a .zip object inside analysis-bundles/." });
    return;
  }
  if (typeof body.bytes !== "number" || !Number.isSafeInteger(body.bytes) || body.bytes <= 0) {
    res.status(400).json({ error: "bytes must be a positive integer." });
    return;
  }
  if (body.bytes > MAX_ANALYSIS_BUNDLE_BYTES) {
    res.status(413).json({ error: "The ZIP file exceeds the 75 MB upload limit." });
    return;
  }
  if (typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(body.sha256)) {
    res.status(400).json({ error: "sha256 must be a 64-character hexadecimal digest." });
    return;
  }

  try {
    const buffer = await downloadAnalysisBundleFromStorage(body.storagePath);
    if (buffer.byteLength !== body.bytes) {
      res.status(400).json({ error: `Bundle size mismatch: expected ${body.bytes} bytes, received ${buffer.byteLength}.` });
      return;
    }
    const actualSha256 = createHash("sha256").update(buffer).digest("hex");
    if (actualSha256.toLowerCase() !== body.sha256.toLowerCase()) {
      res.status(400).json({ error: "Bundle SHA-256 mismatch." });
      return;
    }

    // A long Storage download can overlap an operator cancelling the job or
    // reclaiming it. Check ownership again before persisting any bundle data.
    const currentJob = await jobHeldBy(id, workerId);
    if (!currentJob) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
    if (currentJob.status === "cancelled") { res.status(409).json({ error: "This job was cancelled." }); return; }
    if (!currentJob.sourceRecordingIds.includes(recordingId)) {
      res.status(400).json({ error: "recordingId must be one of the job's source recordings." });
      return;
    }

    await acceptWorkerBundle(
      res,
      id,
      workerId,
      currentJob,
      recordingId,
      buffer,
      body.videoStartSeconds,
    );
  } catch (error) {
    if (error instanceof AnalysisBundleStorageError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    logger.error({ jobId: id, recordingId, err: error }, "Could not fetch worker bundle from Bunny Storage");
    res.status(502).json({ error: "Could not fetch the analysis bundle from Bunny Storage." });
  }
});

/** POST /worker/analysis/:id/complete */
router.post("/worker/analysis/:id/complete", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  const job = await jobHeldBy(id, workerId);
  if (!job) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
  if (!canTransition(job.status, "succeeded")) {
    res.status(409).json({ error: `A job that is ${job.status} cannot be completed.` });
    return;
  }
  if (job.bundleRecordingIds.length === 0) {
    // Success with no bundle is the failure mode this whole queue exists to
    // make visible: six GPU-hours, a green tick, and nothing to claim.
    res.status(400).json({ error: "No bundle was uploaded for this job, so it cannot be completed." });
    return;
  }
  const now = new Date();
  const [updated] = await db
    .update(analysisJobsTable)
    .set({ status: "succeeded", progress: 100, stage: "done", finishedAt: now, heartbeatAt: now, updatedAt: now, error: null })
    .where(and(
      eq(analysisJobsTable.id, id),
      eq(analysisJobsTable.workerId, workerId),
      inArray(analysisJobsTable.status, ["claimed", "running"]),
    ))
    .returning();
  if (!updated) {
    // Cancelled or reclaimed since the read above.
    const current = await jobHeldBy(id, workerId);
    if (!current) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
    res.status(409).json({ error: `A job that is ${current.status} cannot be completed.` });
    return;
  }
  await db
    .update(analysisWorkersTable)
    .set({ lastSeenAt: now, status: "idle", currentJobId: null })
    .where(eq(analysisWorkersTable.id, workerId));
  logger.info({ jobId: id, workerId, bundles: updated.bundleRecordingIds }, "Analysis job finished");
  res.json({ ok: true, job: { id: updated.id, status: updated.status } });
});

/** POST /worker/analysis/:id/fail */
router.post("/worker/analysis/:id/fail", async (req, res): Promise<void> => {
  const workerId = requireWorker(req, res);
  if (!workerId) return;
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid job id" }); return; }
  const job = await jobHeldBy(id, workerId);
  if (!job) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
  const permanent = req.body?.permanent;
  if (permanent !== undefined && typeof permanent !== "boolean") {
    res.status(400).json({ error: "permanent must be a boolean" });
    return;
  }
  const retryAfterSec = req.body?.retryAfterSec;
  if (retryAfterSec !== undefined && (
    !Number.isSafeInteger(retryAfterSec) || retryAfterSec < 0 || retryAfterSec > 30 * 24 * 60 * 60
  )) {
    res.status(400).json({ error: "retryAfterSec must be an integer from 0 to 2592000" });
    return;
  }
  if (!canTransition(job.status, "failed")) {
    res.json({ ok: true, job: { id: job.id, status: job.status } });
    return;
  }
  const message = String(req.body?.error ?? "The workstation reported a failure.").slice(0, 2000);
  const now = new Date();
  // Under the attempt limit it goes back to the queue, so a transient failure -
  // a dropped download, a busy GPU - is retried without an operator noticing.
  const retry = permanent !== true && job.attempts < MAX_ATTEMPTS;
  const notBefore = retryAfterSec === undefined
    ? undefined
    : new Date(now.getTime() + retryAfterSec * 1000);
  const retryFields = notBefore ? { notBefore } : {};
  const [updated] = await db
    .update(analysisJobsTable)
    .set(retry
      ? { status: "queued", workerId: null, claimedAt: null, heartbeatAt: null, stage: null, error: message, updatedAt: now, ...retryFields }
      : { status: "failed", error: message, finishedAt: now, updatedAt: now, ...retryFields })
    .where(and(
      eq(analysisJobsTable.id, id),
      eq(analysisJobsTable.workerId, workerId),
      inArray(analysisJobsTable.status, ACTIVE_STATUSES),
    ))
    .returning();
  if (!updated) {
    // Cancelled, finished or reclaimed since the read above: report it as it is now.
    const current = await jobHeldBy(id, workerId);
    if (!current) { res.status(404).json({ error: "This worker does not hold that job" }); return; }
    res.json({ ok: true, job: { id: current.id, status: current.status } });
    return;
  }
  await db
    .update(analysisWorkersTable)
    .set({ lastSeenAt: now, status: "idle", currentJobId: null })
    .where(eq(analysisWorkersTable.id, workerId));
  logger.warn({ jobId: id, workerId, retry, message }, "Analysis job reported a failure");
  res.json({ ok: true, job: { id: updated.id, status: updated.status }, willRetry: retry });
});

export default router;
