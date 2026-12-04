import { Router, type IRouter, type Request } from "express";
import { followCrop, type FollowPoint } from "../lib/personalMoments";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { eq, and, asc, desc, gt, inArray, count, isNull, ne, notInArray, or, sql, like } from "drizzle-orm";
import {
  db,
  userClipsTable,
  usersTable,
  likesTable,
  followsTable,
  academiesTable,
  recordingsTable,
  academyRecordingsTable,
  clipDownloadsTable,
  userClipAuditEventsTable,
  brandingAssetsTable,
  footageRequestsTable,
  claimMatchProgressTable,
  weeklyHighlightsTable,
  highlightClipsTable,
  renderSnapshotsTable,
  type RenderSnapshotDocument,
} from "@workspace/db";
import {
  CreateUserClipBody,
  CreateUserClipResponse,
  ListUserClipsResponse,
  DeleteUserClipParams,
  UpdateUserClipBody,
  UpdateUserClipParams,
  UpdateUserClipResponse,
  ToggleUserClipLikeParams,
  ToggleUserClipLikeResponse,
  GetFeedResponse,
  RecordViewParams,
  RecordViewBody,
  RecordShareParams,
  RecordViewResponse,
  RecordShareResponse,
} from "@workspace/api-zod";
import { getLocalUserId, unauthenticatedResponse } from "../lib/clerkUserBridge";
import { blockedUserIdsFor, isBlockedEitherWay } from "../lib/safety";
import {
  getBunnyThumbnailUrl,
  getBunnyProxiedPlaybackUrl,
  getBunnyProxiedThumbnailUrl,
  getBunnyVideoInfo,
  isBunnyConfigured,
  isBunnyStorageConfigured,
  uploadToBunnyStorage,
  deleteBunnyStoragePath,
  getPortfolioClipStoragePath,
  getClipExportCdnUrl,
  BUNNY_STORAGE_API_KEY,
  BUNNY_CDN_HOSTNAME,
} from "../lib/bunny";
import { classifyPortfolioSourceError } from "../lib/portfolioPlayback";
import { clipSettingsTable } from "@workspace/db";
import { renderClip, cleanupTempFile, bufferRemoteClip, bufferCameraHlsClip } from "../lib/ffmpegExport";
import { cleanChoice, endScreenFor, endScreenOptions, planClipBranding } from "../lib/clipBranding/plan";
import { MAX_CARD_STATS } from "../lib/clipBranding/types";
import { PREVIEW_DIMS, renderPreviewPng } from "../lib/clipBranding/preview";
import { backupBrandingFor, prepareBackupBrandingAssets } from "../lib/clipBranding/backup";
import { waitForCamera4kSource } from "../lib/clipExportSource";
import { logger } from "../lib/logger";
import { renderQueue, useLiveRenderSettings } from "../lib/renderQueue";
import { chooseBrandingAsset, type BrandingCandidate } from "../lib/brandingAssets";
import {
  consumeQuota,
  evaluateQuota,
  toQuotaResponse,
  buildLimitReachedEvent,
  type DownloadEvent,
} from "../lib/downloadQuota";
import { shareCardPath } from "../lib/shareCard";
import { getAllSettings, getSettingValue, type SettingsContext } from "../lib/settings";
import {
  clearPortfolioExportQueueAttempt,
  markPortfolioExportQueued,
} from "../lib/portfolioPlayback";
import { ensureClipPoster, resolveOwnerShare } from "./share";
import {
  fetchExportObject,
  forwardExportContentLength,
  isBackupExportConfigured,
  isBackupExportRef,
  isExportReachable,
  probeExportObject,
} from "../lib/backupExport";
import {
  BACKUP_UNREACHABLE_GIVE_UP_MS,
  notePrimaryFinished,
  notePrimaryStarted,
  primaryRunningForMs,
  reconcileBackup,
  replacementRevision,
  startExportFailoverSweep,
  setBackupBrandingProvider,
  startBackupStorageUrlUpgradeSweep,
  type BackupOutcome,
} from "../lib/exportFailover";
import {
  PENDING_LOCAL_FALLBACK,
  PENDING_VPS1_AFTER_PRIMARY,
  PENDING_VPS1_OVERFLOW,
  RENDER_PENDING_STATUSES,
  isInternalPendingStatus,
  isLocalFallbackPendingStatus,
  isRenderPendingStatus,
  isVps1PendingStatus,
  publicExportStatus,
} from "../lib/userClipExportState";
import {
  CLIP_PLAYBACK_RANGE_MAX_BYTES,
  planExportRange,
  sendBoundedExport,
} from "../lib/exportPlayback";
import { fetchBrandingAsset } from "../lib/brandingFetch";
import { introPlaybackPath } from "./clipIntro";
import { canCreateClipFromVideo } from "../lib/publicFootage";
import {
  assertCamera4kUploadedSize,
  validateCamera4kReclip,
  type Camera4kReclipValidation,
} from "../lib/camera4kReclipValidation";
import {
  isStreamlessStorageVideoUrl,
  storageH264Or4kPlaylistUrl,
  storageThumbnailProxyUrl,
} from "../lib/uhdPlayback";
import { contentAddressedHashPrefix, inspectRenderedVideo, saveRenderSnapshotBestEffort, sha256File } from "../lib/renderSnapshots";
import { clipRenderOptionsFromSnapshot } from "../lib/clipRenderSnapshot";

const router: IRouter = Router();

export function readableFromUpstream(
  body: ReadableStream<Uint8Array>,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Readable {
  const reader = body.getReader();
  onReader?.(reader);
  return Readable.from((async function* () {
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) return;
        yield Buffer.from(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  })());
}

/** Clip IDs currently being rendered — prevents duplicate concurrent jobs. */
const inFlight = new Set<number>();
/** Fallback work claimed by this process while a vps1 handoff is settling. */
const localFallbackOwned = new Set<number>();

/**
 * In-memory progress stage for each clip currently being exported.
 * Keys are clip IDs; values are one of "fetching" | "encoding" | "uploading".
 * The key is absent (not set to null) when the clip is idle, queued, or done.
 * Returned as an additive `progress` field in the export-status response so the
 * frontend can show a human-readable stage label instead of a static spinner.
 */
const exportProgress = new Map<number, string>();
/** Recent admin re-clip failures, intentionally process-local (no DB column). */
const adminClipFailureReasons = new Map<number, string>();

type BackgroundExportOptions = {
  exportRevision?: string;
  trackAdminFailure?: boolean;
  /** Strict mode used only by the durable camera-original 4K batch. */
  batchReclip?: boolean;
  /** The immutable original presentation settings required for a batch replay. */
  presentationSnapshot?: RenderSnapshotDocument;
  onValidated?: (validation: Camera4kReclipValidation) => void;
};

function snapshotRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function refererForAsset(locator: string | null | undefined): string | undefined {
  try { return locator ? `${new URL(locator).origin}/` : undefined; } catch { return undefined; }
}

function presentationAsset(snapshot: RenderSnapshotDocument, kind: string) {
  return snapshot.assets.find((asset) => asset.kind === kind) ?? null;
}

/**
 * Renders are CPU-bound and contend with the hourly archive for the same cores,
 * so they run through a shared queue rather than all at once. The queue itself,
 * the concurrency cap and the rule that renders yield to the archive live in
 * lib/renderQueue.ts, which has no database imports and is unit-tested there.
 *
 * Keyed by clip id, which is what lets `positionOf` answer "where am I" for a
 * specific clip rather than only "how many are ahead".
 */
// Point the queue at the admin settings. Done here rather than in renderQueue.ts
// so that module keeps no database import and stays unit-testable.
useLiveRenderSettings(async () => {
  const settings = await getAllSettings();
  return {
    concurrency: Number(settings["render.maxConcurrent"]),
    yieldToArchive: settings["render.yieldToArchive"] !== false,
    yieldCeilingMs: Number(settings["render.yieldCeilingSeconds"]) * 1000,
  };
});

function withRenderSlot<T>(clipId: number, job: () => Promise<T>): Promise<T> {
  return renderQueue.run(String(clipId), job);
}

/**
 * Where a clip sits in the render queue, in the form the client shows.
 *
 * `position` counts jobs ahead of this one: 0 means it is rendering now. Null
 * means this process is not tracking the clip, which after a restart is the
 * truth — hence null rather than a reassuring 0.
 */
export function queueStateFor(clipId: number): {
  position: number | null;
  waiting: number;
  concurrency: number;
} {
  const snap = renderQueue.snapshot();
  return {
    position: renderQueue.positionOf(String(clipId)),
    waiting: snap.waiting,
    concurrency: snap.concurrency,
  };
}

export function rememberAdminClipFailure(clipId: number, reason: string): void {
  adminClipFailureReasons.delete(clipId);
  adminClipFailureReasons.set(clipId, reason.trim().slice(0, 500) || "Unknown export failure");
  while (adminClipFailureReasons.size > 100) {
    const oldestId = adminClipFailureReasons.keys().next().value;
    if (oldestId === undefined) break;
    adminClipFailureReasons.delete(oldestId);
  }
}

export function adminClipExportSnapshot(clipId: number): {
  renderProgress: string | null;
  queuePosition: number | null;
  queueWaiting: number;
  failureReason: string | null;
} {
  const queue = queueStateFor(clipId);
  return {
    renderProgress: exportProgress.get(clipId) ?? null,
    queuePosition: queue.position,
    queueWaiting: queue.waiting,
    failureReason: adminClipFailureReasons.get(clipId) ?? null,
  };
}

/** Admin → Settings "Longest exportable clip" for this context (600 s when unreadable). */
export async function clipMaxDurationSeconds(ctx: SettingsContext): Promise<number> {
  try {
    const value = Number(await getSettingValue<number>("clip.maxDurationSeconds", ctx));
    return Number.isFinite(value) && value > 0 ? value : 600;
  } catch (err) {
    logger.warn({ err }, "Could not read clip.maxDurationSeconds; using 600 s");
    return 600;
  }
}

/**
 * An export that can never succeed as saved (selection longer than the limit,
 * or empty once clamped to the recording). It is not handed to the backup
 * renderer and the missing-export backfill does not retry it.
 */
export class PermanentClipExportError extends Error {}

export function normalizeExportWindow(
  startTime: number,
  endTime: number,
  totalDuration: number,
): { startSec: number; endSec: number; clipDuration: number } {
  const duration = Math.max(0, Number.isFinite(totalDuration) ? totalDuration : 0);
  const rawStartSec = Number.isFinite(startTime) ? startTime * duration : 0;
  const rawEndSec = Number.isFinite(endTime) ? endTime * duration : duration;
  const startSec = Math.min(duration, Math.max(0, rawStartSec));
  const endSec = Math.min(duration, Math.max(startSec, Math.max(0, rawEndSec)));
  const actualDuration = endSec - startSec;
  return {
    startSec,
    endSec,
    clipDuration: actualDuration > 0 ? Math.max(0.1, actualDuration) : 0,
  };
}

/**
 * Clip exports are normally owner-only, but admins need to preview any clip
 * from the admin Clips tab. Keep the ownership check for regular users while
 * allowing an authenticated admin to start/poll an export.
 */
async function getExportAccessibleClip(req: Parameters<typeof getLocalUserId>[0], clipId: number) {
  const userId = await getLocalUserId(req);
  if (!userId) return false as const;

  const [clip] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, clipId));
  if (!clip) return null;
  if (clip.userId === userId) return isSoftDeletedClip(clip) ? null : clip;

  const [user] = await db
    .select({ isAdmin: usersTable.isAdmin })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  return user?.isAdmin ? clip : null;
}

/**
 * Live-stream clips are saved with a synthetic videoId like "live:camera2".
 * These are not real Bunny Stream GUIDs, so URL generation and export must
 * be skipped for them until the recording is uploaded to Bunny Stream.
 */
export function isLiveVideoId(videoId: string): boolean {
  return videoId.startsWith("live:");
}

type StreamlessClipIdentity = Pick<
  typeof userClipsTable.$inferSelect,
  "id" | "sourceRecordingId" | "footageRequestId"
>;

export async function streamlessStorageClipIds(clips: readonly StreamlessClipIdentity[]): Promise<Set<number>> {
  const recordingIds = [...new Set(clips.flatMap((clip) => clip.sourceRecordingId === null ? [] : [clip.sourceRecordingId]))];
  const requestIds = [...new Set(clips.flatMap((clip) => clip.footageRequestId === null ? [] : [clip.footageRequestId]))];
  const recordingQuery = recordingIds.length
    ? db.select({ id: recordingsTable.id, videoUrl: recordingsTable.videoUrl })
      .from(recordingsTable).where(inArray(recordingsTable.id, recordingIds))
    : Promise.resolve([] as Array<{ id: number; videoUrl: string }>);
  const requestQuery = requestIds.length
    ? db.select({ id: footageRequestsTable.id, shareToken: footageRequestsTable.shareToken })
      .from(footageRequestsTable).where(inArray(footageRequestsTable.id, requestIds))
    : Promise.resolve([] as Array<{ id: number; shareToken: string | null }>);
  const [recordings, requests] = await Promise.all([
    recordingQuery,
    requestQuery,
  ]);
  const storageRecordingIds = new Set(
    recordings.filter((recording) => isStreamlessStorageVideoUrl(recording.videoUrl)).map((recording) => recording.id),
  );
  const storageRequestIds = new Set(
    requests.filter((request) => /^s-[a-f0-9]{32}$/i.test(request.shareToken ?? "")).map((request) => request.id),
  );
  return new Set(clips.filter((clip) =>
    (clip.sourceRecordingId !== null && storageRecordingIds.has(clip.sourceRecordingId))
    || (clip.footageRequestId !== null && storageRequestIds.has(clip.footageRequestId)),
  ).map((clip) => clip.id));
}

export async function isStreamlessStorageClip(clip: StreamlessClipIdentity): Promise<boolean> {
  return (await streamlessStorageClipIds([clip])).has(clip.id);
}

async function clipMediaUrls(
  clip: Pick<typeof userClipsTable.$inferSelect, "videoId">,
  thumbnailTime: number | null,
  streamlessStorage: boolean,
): Promise<{ thumbnailUrl: string | null; playbackUrl: string | null }> {
  if (isLiveVideoId(clip.videoId)) return { thumbnailUrl: null, playbackUrl: null };
  if (streamlessStorage) {
    return {
      thumbnailUrl: storageThumbnailProxyUrl(clip.videoId),
      playbackUrl: await storageH264Or4kPlaylistUrl(clip.videoId),
    };
  }
  return isBunnyConfigured()
    ? {
      thumbnailUrl: getBunnyProxiedThumbnailUrl(clip.videoId, thumbnailTime),
      playbackUrl: getBunnyProxiedPlaybackUrl(clip.videoId),
    }
    : { thumbnailUrl: null, playbackUrl: null };
}

const BUNNY_VIDEO_GUID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

/**
 * Limits on the missing-export backfill. user_clips records neither why an
 * export failed nor when it last changed, so: clips older than this are left
 * alone (their source footage is past retention anyway, and a manual export
 * still works); each clip gets a few automatic attempts per server process; and
 * a failure this process knows is permanent is never retried automatically.
 */
export const MISSING_EXPORT_BACKFILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MISSING_EXPORT_BACKFILL_MAX_ATTEMPTS = 3;
const permanentExportFailures = new Set<number>();
const backfillAttempts = new Map<number, number>();

export function shouldRetryMissingClipExport(
  clip: { id?: number; videoId: string; exportStatus: string | null; exportedUrl?: string | null; createdAt?: Date | null },
  sourceExists: boolean,
  alreadyInFlight: boolean,
  now = Date.now(),
): boolean {
  return sourceExists
    && !alreadyInFlight
    && !clip.exportedUrl
    && !isLiveVideoId(clip.videoId)
    && BUNNY_VIDEO_GUID_RE.test(clip.videoId)
    && (clip.exportStatus == null || clip.exportStatus === "error")
    && withinMissingExportBackfillLimits(clip, now);
}

function withinMissingExportBackfillLimits(
  clip: { id?: number; createdAt?: Date | null },
  now = Date.now(),
): boolean {
  if (clip.createdAt && now - clip.createdAt.getTime() > MISSING_EXPORT_BACKFILL_MAX_AGE_MS) return false;
  if (clip.id === undefined) return true;
  return !permanentExportFailures.has(clip.id)
    && (backfillAttempts.get(clip.id) ?? 0) < MISSING_EXPORT_BACKFILL_MAX_ATTEMPTS;
}

export function isSoftDeletedClip(clip: { hiddenReason?: string | null }): boolean {
  return clip.hiddenReason === "deleted";
}

/** "Pass found · 18 m · 26:36" -> "pass found": the kind of moment, without its numbers. */
export function momentTitleKind(title: string): string {
  return title.split(" · ")[0].trim().toLowerCase();
}

/** How far apart, in seconds of the recording, two clips of one moment can start. */
export const SAME_MOMENT_SECONDS = 2;

/**
 * The clip already made for this moment, if any: same kind of moment, and a
 * window starting and ending within SAME_MOMENT_SECONDS of this one. Hidden and
 * deleted clips count, so a moment the player removed is never made again.
 * The closest one wins when several qualify.
 */
export function findSameMomentClip<T extends { title: string; startTime: string; endTime: string }>(
  candidates: readonly T[],
  wanted: { title: string; startTime: number; endTime: number },
  recordingDuration: number,
): T | undefined {
  if (!(recordingDuration > 0)) return undefined;
  const kind = momentTitleKind(wanted.title);
  let best: T | undefined;
  let bestGap = Infinity;
  for (const candidate of candidates) {
    if (momentTitleKind(candidate.title) !== kind) continue;
    const startGap = Math.abs(parseFloat(candidate.startTime) - wanted.startTime) * recordingDuration;
    const endGap = Math.abs(parseFloat(candidate.endTime) - wanted.endTime) * recordingDuration;
    if (!(startGap <= SAME_MOMENT_SECONDS && endGap <= SAME_MOMENT_SECONDS)) continue;
    if (startGap < bestGap) { best = candidate; bestGap = startGap; }
  }
  return best;
}

/**
 * Claim-moment materialization may auto-start a local export for a new or
 * orphaned clip, but must not take work already assigned to another renderer.
 */
export function canAutoQueueClaimMomentExport(
  exportStatus: string | null | undefined,
  alreadyInFlight: boolean,
): boolean {
  return !alreadyInFlight && !isInternalPendingStatus(exportStatus);
}

/**
 * Recording rows store the original Bunny playlist URL, while user_clips
 * stores only the Bunny Stream GUID. Keep this conversion server-side so a
 * claim moment can become a normal user clip without trusting a client-supplied
 * video id.
 */
export function extractBunnyVideoId(videoUrl: string): string | null {
  const value = videoUrl.trim();
  if (!value) return null;

  try {
    const parsed = new URL(value);
    const nestedUrl = parsed.searchParams.get("url");
    if (nestedUrl) return extractBunnyVideoId(nestedUrl);

    const parts = parsed.pathname.split("/").filter(Boolean);
    const mediaIndex = parts.findIndex((part) =>
      part.endsWith(".m3u8") || /^play_\d+p\.mp4$/i.test(part),
    );
    if (mediaIndex > 0) return parts[mediaIndex - 1] ?? null;
    if (parsed.hostname.endsWith(".b-cdn.net") && parts.length > 0) return parts[0] ?? null;
    return null;
  } catch {
    // A bare Bunny GUID is useful in a few older recording rows.
    return /^[a-z0-9-]{16,}$/i.test(value) ? value : null;
  }
}

export function parseRecordingDuration(value: string | null | undefined): number {
  const raw = value?.trim() ?? "";
  if (!raw) return 0;
  const clock = raw.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (clock) {
    const hours = Number(clock[1] ?? 0);
    const minutes = Number(clock[2]);
    const seconds = Number(clock[3]);
    return hours * 3600 + minutes * 60 + seconds;
  }
  const numeric = Number(raw);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

type ClaimMomentForClip = Pick<
  import("@workspace/db").ClaimEarnedClip,
  "id" | "title" | "momentSeconds" | "kind" | "status"
>;

/**
 * Materialize one accepted claim event as a private user clip. The clip uses
 * the same 16-second window and background FFmpeg export as manually-created
 * clips, so it is playable immediately through the source HLS and becomes a
 * downloadable MP4 when the background job finishes.
 */
export async function ensureClaimMomentUserClip(options: {
  userId: number;
  recording: typeof recordingsTable.$inferSelect;
  moment: ClaimMomentForClip;
  videoStartSeconds?: number;
  trackingDuration?: number;
  /** the claimant's position through the moment (personalMoments.followPath): frames the clip on them */
  follow?: FollowPoint[];
  /** source width / height, for the follow frame's shape */
  sourceAspect?: number;
}): Promise<{ userClipId: number; exportStatus: string | null }> {
  const { userId, recording, moment } = options;
  const videoId = extractBunnyVideoId(recording.videoUrl);
  if (!videoId || isLiveVideoId(videoId)) {
    throw new Error(`Recording ${recording.id} does not have a Bunny Stream video`);
  }

  const trackingDuration = Number.isFinite(options.trackingDuration) && (options.trackingDuration ?? 0) > 0
    ? options.trackingDuration!
    : 0;
  const recordingDuration = parseRecordingDuration(recording.duration) || trackingDuration;
  if (recordingDuration <= 0) {
    throw new Error(`Recording ${recording.id} does not have a usable duration`);
  }

  const videoStartSeconds = Number.isFinite(options.videoStartSeconds)
    ? Math.max(0, options.videoStartSeconds ?? 0)
    : 0;
  const startSeconds = Math.max(0, moment.momentSeconds - 8 + videoStartSeconds);
  const endSeconds = Math.min(
    recordingDuration,
    moment.momentSeconds + 8 + videoStartSeconds,
  );
  if (endSeconds <= startSeconds) {
    throw new Error(`Claim moment ${moment.id} has no exportable video window`);
  }

  const startTime = Math.max(0, Math.min(1, startSeconds / recordingDuration));
  const endTime = Math.max(startTime, Math.min(1, endSeconds / recordingDuration));
  const title = moment.title;

  // One clip per moment, ever. Titles carry metres that change when the
  // pitch model or the rules change ("Pass found · 22 m" became "· 16 m"), so
  // matching on the exact title made a second clip of the same moment and
  // brought back clips the player had hidden or deleted (Ehab, rec 394,
  // 2026-10-29). Match on the kind of moment and where it sits instead.
  const candidates = await db
    .select()
    .from(userClipsTable)
    .where(and(
      eq(userClipsTable.userId, userId),
      eq(userClipsTable.videoId, videoId),
    ));
  let clip = findSameMomentClip(candidates, { title, startTime, endTime }, recordingDuration);
  // A moment the player deleted stays deleted: no new clip, no export.
  if (clip && isSoftDeletedClip(clip)) {
    return { userClipId: clip.id, exportStatus: publicExportStatus(clip.exportStatus) };
  }

  if (!clip) {
    const cropPath = followCrop(options.follow, videoStartSeconds, startSeconds, endSeconds, options.sourceAspect ?? 3840 / 1080);
    const [created] = await db
      .insert(userClipsTable)
      .values({
        userId,
        videoId,
        title,
        startTime: String(startTime),
        endTime: String(endTime),
        cropPath,
        visibility: "private",
        aspectRatio: "16:9",
      })
      .returning();
    clip = created;
  }

  let exportStatus = publicExportStatus(clip.exportStatus);
  if (
    canAutoQueueClaimMomentExport(clip.exportStatus, inFlight.has(clip.id))
  ) {
    exportStatus = publicExportStatus(await queueUserClipExport(clip));
  }

  return { userClipId: clip.id, exportStatus: publicExportStatus(exportStatus) };
}

/**
 * The intro FFmpeg prepends to a clip's export.
 *
 * The academy's own intro wins, so each recording carries the branding of the
 * academy it belongs to. The global clip_settings intro is the fallback for
 * clips with no academy, or whose academy has not uploaded one.
 */
export async function resolveIntroVideoUrl(academyId: number | null): Promise<string | null> {
  if (academyId) {
    const [academy] = await db
      .select({ introVideoUrl: academiesTable.introVideoUrl })
      .from(academiesTable)
      .where(eq(academiesTable.id, academyId));
    if (academy?.introVideoUrl) return academy.introVideoUrl;
  }
  const [settings] = await db.select().from(clipSettingsTable).orderBy(desc(clipSettingsTable.id)).limit(1);
  return settings?.introVideoUrl ?? null;
}

/**
 * The overlay and end card this clip gets, as URLs the renderer can fetch.
 *
 * Academy, then field, then global — the same order as the intro above, so
 * there is one rule to learn rather than two. Each kind resolves on its own:
 * an academy with an overlay but no end card gets the global end card, because
 * a clip carrying an academy's logo and no sign-off is worse than one that
 * mixes tiers.
 *
 * Both settings are consulted here rather than inside the renderer, so that
 * turning branding off costs nothing at render time and the reason a clip has
 * no logo is visible in one place.
 */
export async function resolveBrandingForClip(
  academyId: number | null,
  fieldId: number | null,
  ctx: SettingsContext,
): Promise<{ overlayUrl?: string; endCardUrl?: string; brandingReferer?: string }> {
  const [overlayOn, endCardOn] = await Promise.all([
    getSettingValue<boolean>("branding.overlayEnabled", ctx),
    getSettingValue<boolean>("branding.endCardEnabled", ctx),
  ]);
  if (!overlayOn && !endCardOn) return {};

  let rows: BrandingCandidate[] = [];
  try {
    rows = (await db.select().from(brandingAssetsTable)).map((row) => ({
      scopeType: row.scopeType,
      scopeId: row.scopeId,
      kind: row.kind,
      assetUrl: row.assetUrl,
      width: row.width,
      height: row.height,
    }));
  } catch (err) {
    // No branding table yet is not a reason to fail an export.
    logger.warn({ err }, "Could not read branding assets — exporting unbranded");
    return {};
  }

  const scope = { academyId, fieldId };
  const overlay = overlayOn ? chooseBrandingAsset(rows, "overlay", scope) : null;
  const endCard = endCardOn ? chooseBrandingAsset(rows, "endCard", scope) : null;
  if (!overlay && !endCard) return {};

  // The renderer needs a Referer for the pull zone, the same way the intro
  // fetch does; derived from the asset's own host so a future move to another
  // zone does not need a second thing changed.
  const anyUrl = overlay?.assetUrl ?? endCard?.assetUrl ?? "";
  let brandingReferer: string | undefined;
  try {
    brandingReferer = anyUrl ? `https://${new URL(anyUrl).host}/` : undefined;
  } catch {
    brandingReferer = undefined;
  }

  return {
    overlayUrl: overlay?.assetUrl,
    endCardUrl: endCard?.assetUrl,
    brandingReferer,
  };
}

// Engagement scoring: weighted composite of likes, views, and recency
function computeScore(likeCount: number, viewCount: number, shareCount: number, createdAt: Date): number {
  const hoursOld = Math.max(0, (Date.now() - createdAt.getTime()) / 36e5);
  const decayFactor = Math.exp(-hoursOld / 168); // 7-day half-life
  const raw = likeCount * 5 + viewCount * 1 + shareCount * 10;
  return Math.round(raw * decayFactor);
}

// Recalculate and persist a clip's engagement score
async function updateClipScore(clipId: number): Promise<number> {
  const [clip] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
  if (!clip) return 0;
  const newScore = computeScore(clip.likeCount, clip.viewCount, clip.shareCount, clip.createdAt);
  await db.update(userClipsTable).set({ score: newScore }).where(eq(userClipsTable.id, clipId));
  return newScore;
}

/**
 * Kick off a background FFmpeg render → Bunny Storage upload for the given
 * clip row.  Used both by the explicit POST /user-clips/:id/export endpoint
 * and by the clip-creation handler to pre-render immediately so the file is
 * ready (or close to it) by the time the user taps Download.
 *
 * Callers must:
 *   1. Guard on !isLiveVideoId before calling.
 *   2. Add clipId to inFlight and mark exportStatus "pending" in the DB *before*
 *      calling, so polls and duplicate requests see the correct state.
 *   3. Not await this — it is intentionally fire-and-forget via withRenderSlot.
 */
function startBackgroundExport(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  options: BackgroundExportOptions = {},
) {
  const clipId = clip.id;
  // Any replacement gets a distinct immutable object key. Admin re-clips pass
  // their own revision; automatic recovery generates one when an older export
  // is still published.
  const exportOptions = options.exportRevision || !clip.exportedUrl
    ? options
    : { ...options, exportRevision: replacementRevision(clip) };
  void (async () => {
    const admission = await renderQueue.tryRunImmediately(String(clipId), () =>
      runBackgroundExport(clip, exportOptions),
    );
    if (admission.started) {
      void admission.completion.catch((err) => {
        logger.error({ err, clipId }, "Background clip export escaped its error handler");
      });
      return;
    }

    if (isBackupExportConfigured() && !exportOptions.batchReclip) {
      const handoff = await tryOverflowHandoff(clip, admission.snapshot, exportOptions);
      if (handoff !== "local") {
        if (!localFallbackOwned.has(clipId)) inFlight.delete(clipId);
        return;
      }
      localFallbackOwned.add(clipId);
    }

    queueLocalBackgroundExport(clip, exportOptions);
  })().catch((err) => {
    logger.error({ err, clipId }, "Could not choose a clip export renderer — queuing locally");
    queueLocalBackgroundExport(clip, exportOptions);
  });
}

async function tryOverflowHandoff(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  localQueue: ReturnType<typeof renderQueue.snapshot>,
  options: BackgroundExportOptions,
): Promise<"handed-off" | "owned-elsewhere" | "local"> {
  const [claimed] = await db
    .update(userClipsTable)
    .set({ exportStatus: PENDING_VPS1_OVERFLOW })
    .where(and(
      eq(userClipsTable.id, clip.id),
      eq(userClipsTable.exportStatus, "pending"),
    ))
    .returning({ id: userClipsTable.id });

  if (!claimed) {
    const [current] = await db
      .select({ exportStatus: userClipsTable.exportStatus })
      .from(userClipsTable)
      .where(eq(userClipsTable.id, clip.id));
    return current?.exportStatus === "done" || isInternalPendingStatus(current?.exportStatus)
      ? "owned-elsewhere"
      : "local";
  }

  try {
    const outcome = await reconcileBackup(
      { ...clip, exportStatus: PENDING_VPS1_OVERFLOW },
      {
        overlayUrl: await overlayUrlForClip(clip),
        // Immediate admission failed, so this clip has no local primary render.
        primaryActive: false,
        primaryRunningForMs: null,
        cacheMs: 0,
        exportRevision: options.exportRevision,
      },
    );
    if (outcome.state === "running" || outcome.state === "done") {
      logger.info(
        {
          clipId: clip.id,
          localQueue: {
            active: localQueue.active,
            waiting: localQueue.waiting,
            concurrency: localQueue.concurrency,
            yielding: localQueue.yielding,
          },
          backup: outcome.state,
        },
        "Overflowed local clip export to vps1",
      );
      return "handed-off";
    }
    const markedForLocal = await markOverflowForLocalFallback(clip.id);
    if (!markedForLocal) return "owned-elsewhere";
    localFallbackOwned.add(clip.id);
    logger.warn(
      { clipId: clip.id, backup: outcome.state },
      "vps1 did not accept the overflow export — returning it to the local queue",
    );
    return "local";
  } catch (err) {
    const markedForLocal = await markOverflowForLocalFallback(clip.id).catch((markErr) => {
      logger.error({ err: markErr, clipId: clip.id }, "Could not restore local fallback status");
      return false;
    });
    if (!markedForLocal) return "owned-elsewhere";
    localFallbackOwned.add(clip.id);
    logger.warn({ err, clipId: clip.id }, "vps1 overflow handoff failed — returning to the local queue");
    return "local";
  }
}

async function markOverflowForLocalFallback(clipId: number): Promise<boolean> {
  const updated = await db
    .update(userClipsTable)
    .set({ exportStatus: PENDING_LOCAL_FALLBACK })
    .where(and(
      eq(userClipsTable.id, clipId),
      eq(userClipsTable.exportStatus, PENDING_VPS1_OVERFLOW),
    ))
    .returning({ id: userClipsTable.id });
  return updated.length > 0;
}

function queueLocalBackgroundExport(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  options: BackgroundExportOptions = {},
): void {
  void withRenderSlot(clip.id, () => runBackgroundExport(clip, options)).catch((err) => {
    logger.error({ err, clipId: clip.id }, "Queued background clip export escaped its error handler");
  });
}

async function fallbackOverflowToLocal(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
): Promise<void> {
  if (!(await markOverflowForLocalFallback(clip.id))) return;
  localFallbackOwned.add(clip.id);
  inFlight.add(clip.id);
  queueLocalBackgroundExport(
    { ...clip, exportStatus: PENDING_LOCAL_FALLBACK },
    localFallbackOptions(clip),
  );
  logger.warn({ clipId: clip.id }, "vps1 overflow export failed — queued a local render");
}

async function resumeLocalFallback(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
): Promise<void> {
  if (inFlight.has(clip.id) || localFallbackOwned.has(clip.id)) return;
  localFallbackOwned.add(clip.id);
  inFlight.add(clip.id);
  queueLocalBackgroundExport(
    { ...clip, exportStatus: PENDING_LOCAL_FALLBACK },
    localFallbackOptions(clip),
  );
  logger.warn({ clipId: clip.id }, "Resuming a local fallback export after process loss");
}

function localFallbackOptions(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
): { exportRevision?: string } {
  // If this was a re-render of an existing export, keep its object untouched
  // until the fallback render uploads successfully.
  return clip.exportedUrl
    ? { exportRevision: replacementRevision(clip) }
    : {};
}

async function runBackgroundExport(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  options: BackgroundExportOptions = {},
): Promise<void> {
  const clipId = clip.id;
  const savedContent = options.presentationSnapshot?.content;
  const startTime = Number(savedContent?.startTime ?? clip.startTime);
  const endTime = Number(savedContent?.endTime ?? clip.endTime);
  const cropPath = (Array.isArray(savedContent?.cropPath) ? savedContent.cropPath : clip.cropPath ?? []) as Array<{
    t: number; x: number; y: number; w: number; h: number;
  }>;
  const aspectRatio = typeof savedContent?.aspectRatio === "string" ? savedContent.aspectRatio : clip.aspectRatio;
  const title = typeof savedContent?.title === "string" ? savedContent.title : clip.title;
  const videoId = clip.videoId;

    let tmpPath: string | null = null;
    const assetTmpFiles: string[] = [];
    let overlayUrlForBackup: string | null = null;
    notePrimaryStarted(clipId);
    try {
      const [current] = await db.select({ exportStatus: userClipsTable.exportStatus })
        .from(userClipsTable).where(eq(userClipsTable.id, clipId));
      if (current?.exportStatus === "done") {
        logger.info({ clipId }, "Skipping primary render because another renderer already published the clip");
        return;
      }
      logger.info({ clipId, startTime, endTime }, "Starting background clip export");

      const source = await waitForCamera4kSource(videoId, {
        onWaiting: () => exportProgress.set(clipId, "waiting_for_4k"),
      });
      const totalDuration = source.duration;
      const referer = `${new URL(source.url).origin}/`;
      logger.info({ clipId, videoId, totalDuration }, "Got duration from camera 4K playlist");
      logger.info(
        {
          clipId,
          videoId,
          sourceKind: source.kind,
          sourcePath: source.path,
          remoteUrl: source.url,
          // Declared geometry of the chosen variant, and the rendition folder
          // it happened to live in. The geometry is the contract; the label is
          // only there to make a ladder change readable in the logs.
          sourceWidth: null,
          sourceHeight: null,
          renditionLabel: source.renditionLabel,
        },
        `Selected export source: ${source.path}`,
      );

      // Compute a bounded, ordered source window before buffering. Persisted clip
      // fractions can be outside [0, 1], but renderClip has always clamped them
      // to the recording duration; keep the buffer path consistent with that
      // behavior so it does not reject a window the main render would accept.
      const normalizedWindow = normalizeExportWindow(
        startTime,
        endTime,
        totalDuration,
      );
      let { startSec, endSec, clipDuration } = normalizedWindow;
      if (options.presentationSnapshot) {
        const savedSource = options.presentationSnapshot.source;
        const savedWindow = options.presentationSnapshot.timeWindow;
        const savedStart = Number(savedWindow.startSec);
        const savedEnd = Number(savedWindow.endSec);
        const savedDuration = Number(savedWindow.clipDuration);
        const savedSourceDuration = Number(savedSource.durationSec);
        if (
          options.presentationSnapshot.replayable !== true
          || options.presentationSnapshot.renderKind !== "user_clip"
          || savedSource.videoId !== videoId
          || savedSource.kind !== "camera-4k"
          || !Number.isFinite(Number(savedSource.width))
          || !Number.isFinite(Number(savedSource.height))
          || !Number.isFinite(savedStart)
          || !Number.isFinite(savedEnd)
          || !Number.isFinite(savedDuration)
          || !Number.isFinite(savedSourceDuration)
          || Math.abs(savedSourceDuration - totalDuration) > 0.5
          || Math.abs(savedStart - normalizedWindow.startSec) > 0.02
          || Math.abs(savedEnd - normalizedWindow.endSec) > 0.02
        ) {
          throw new Error("The saved presentation snapshot does not match this camera-original source and time window.");
        }
        startSec = savedStart;
        endSec = savedEnd;
        clipDuration = savedDuration;
      }
      if (clipDuration <= 0) {
        throw new PermanentClipExportError(
          `Clip selection has no content after clamping to the ${totalDuration}s recording`,
        );
      }
      // The length limit is checked before anything is buffered or encoded.
      const maxClipSeconds = await clipMaxDurationSeconds({
        userId: clip.userId,
        academyId: clip.academyId,
        fieldId: await fieldIdForClip(clipId),
      });
      if (clipDuration > maxClipSeconds) {
        throw new PermanentClipExportError(
          `Clip is ${Math.round(clipDuration)}s, longer than the ${maxClipSeconds}s export limit`,
        );
      }

      let introUrl: string | undefined;
      let introReferer: string | undefined;
      let branding: Awaited<ReturnType<typeof resolveBrandingForClip>>;
      let drawn: Awaited<ReturnType<typeof planClipBranding>>;
      let preparedBranding: Awaited<ReturnType<typeof prepareBackupBrandingAssets>> | null = null;
      let savedEndScreen: unknown = null;

      if (options.presentationSnapshot) {
        const snapshot = options.presentationSnapshot;
        const replayBranding = snapshotRecord(snapshot.branding);
        const assetUrl = (kind: string) => presentationAsset(snapshot, kind)?.locator ?? undefined;
        if (replayBranding?.applied === true && snapshot.assets.some((asset) => !asset.locator || !asset.sha256)) {
          throw new Error("A required saved branding asset is missing its durable locator or checksum.");
        }
        introUrl = assetUrl("intro");
        introReferer = refererForAsset(introUrl);
        branding = {
          overlayUrl: assetUrl("overlay"),
          endCardUrl: assetUrl("end_card"),
          brandingReferer: refererForAsset(assetUrl("overlay") ?? assetUrl("end_card")),
        };
        drawn = { overlayPath: null, endScreen: null, temps: [] };
        savedEndScreen = snapshot.content.endScreenSettings ?? null;
      } else {
        const resolvedIntro = await resolveIntroVideoUrl(clip.academyId);
        if (resolvedIntro) {
          try {
            introReferer = `${new URL(resolvedIntro).origin}/`;
            introUrl = resolvedIntro;
            logger.info({ clipId, academyId: clip.academyId, introUrl }, "Prepending intro to export");
          } catch {
            logger.warn({ clipId, resolvedIntro }, "Intro URL is not absolute — exporting without it");
          }
        }

        const clipFieldId = await fieldIdForClip(clipId);
        branding = await resolveBrandingForClip(clip.academyId, clipFieldId, { academyId: clip.academyId, fieldId: clipFieldId });
        overlayUrlForBackup = branding.overlayUrl ?? null;
        const [fresh] = await db.select({ endScreen: userClipsTable.endScreen })
          .from(userClipsTable).where(eq(userClipsTable.id, clipId)).catch(() => [] as { endScreen: unknown }[]);
        savedEndScreen = fresh ? fresh.endScreen : clip.endScreen;
        drawn = await planClipBranding(
          {
            id: clip.id,
            userId: clip.userId,
            academyId: clip.academyId,
            matchCode: clip.matchCode,
            footageRequestId: clip.footageRequestId,
            videoId: clip.videoId,
            endScreen: savedEndScreen,
          },
          clipFieldId,
          aspectRatio === "9:16",
          { academyId: clip.academyId, fieldId: clipFieldId, userId: clip.userId },
        );
        assetTmpFiles.push(...drawn.temps);
        preparedBranding = await prepareBackupBrandingAssets(
          clip.id,
          aspectRatio === "9:16",
          branding.overlayUrl ?? null,
          drawn,
        );
        if (drawn.overlayPath) branding.overlayUrl = undefined;
      }

      // Every branding asset is fetched here, with its own timeout and its own
      // HTTP status in the log, before FFmpeg starts. FFmpeg then only reads
      // local files for branding, and an asset that cannot be fetched is left
      // out rather than failing the clip. See lib/brandingFetch.ts.
      const [introPath, overlayPath, endCardPath] = await Promise.all([
        fetchBrandingAsset(introUrl, "intro", { referer: introReferer }),
        fetchBrandingAsset(branding.overlayUrl, "overlay", { referer: branding.brandingReferer }),
        fetchBrandingAsset(branding.endCardUrl, "end card", { referer: branding.brandingReferer }),
      ]);
      for (const [remote, local] of [[introUrl, introPath], [branding.overlayUrl, overlayPath], [branding.endCardUrl, endCardPath]] as const) {
        if (local && local !== remote) assetTmpFiles.push(local);
      }
      if (overlayPath || endCardPath || introPath || drawn.overlayPath || drawn.endScreen) {
        logger.info(
          {
            clipId,
            intro: !!introPath,
            overlay: drawn.overlayPath ? "drawn" : !!overlayPath,
            endCard: drawn.endScreen ? (endCardPath ? "fallback" : false) : !!endCardPath,
            endScreen: drawn.endScreen?.spec.kind ?? null,
          },
          "Branding this export",
        );
      }

      const replayBranding = options.presentationSnapshot
        ? snapshotRecord(options.presentationSnapshot.branding)
        : null;
      const branded = options.presentationSnapshot
        ? replayBranding?.applied === true
        : !!(introPath || overlayPath || endCardPath || drawn.overlayPath || drawn.endScreen);
      if (options.presentationSnapshot) {
        for (const kind of ["intro", "overlay", "end_card"]) {
          const asset = presentationAsset(options.presentationSnapshot, kind);
          if (!asset) continue;
          const local = kind === "intro" ? introPath : kind === "overlay" ? overlayPath : endCardPath;
          if (!local || local === asset.locator || !asset.sha256) {
            throw new Error(`Saved ${kind.replace("_", " ")} asset could not be loaded for an exact replay.`);
          }
          const digest = await sha256File(local);
          if (!digest.startsWith(asset.sha256)) {
            throw new Error(`Saved ${kind.replace("_", " ")} asset checksum changed; the existing export was kept.`);
          }
        }
      }
      let lastRenderBrandingApplied = branded;
      const sourceBufferFacts: { current: {
        width: number;
        height: number;
        bufferedDuration: number;
        adjustedOffsetSec: number;
        sourceTimeOffsetSec: number;
      } | null } = { current: null };
      const renderFromSource = async (renderSource: typeof source): Promise<string> => {
        exportProgress.set(clipId, "fetching");
        logger.info(
          { clipId, videoId, sourceKind: renderSource.kind, remoteUrl: renderSource.url, startSec, clipDuration },
          "Buffering camera 4K byte ranges locally",
        );
        const buffered = await bufferCameraHlsClip({
          remoteUrl: renderSource.url,
          playlist: renderSource.playlist,
          referer,
          startSec,
          clipDuration,
          totalDuration,
        });
        try {
          sourceBufferFacts.current = {
            width: buffered.sourceDimensions.width,
            height: buffered.sourceDimensions.height,
            bufferedDuration: buffered.bufferedDuration,
            adjustedOffsetSec: buffered.adjustedOffsetSec,
            sourceTimeOffsetSec: buffered.sourceTimeOffsetSec,
          };
          logger.info(
            {
              clipId,
              videoId,
              sourceKind: renderSource.kind,
              sourceWidth: buffered.sourceDimensions.width,
              sourceHeight: buffered.sourceDimensions.height,
              sourceTimeOffsetSec: buffered.sourceTimeOffsetSec,
              bufferPath: buffered.bufferPath,
              bufferedDuration: buffered.bufferedDuration,
              adjustedOffsetSec: buffered.adjustedOffsetSec,
            },
            "Buffer complete — starting encode",
          );

          // Trim the assembled fMP4 against its original source timeline.
          const bufStartFraction = Math.max(0, buffered.adjustedOffsetSec / buffered.bufferedDuration);
          const bufEndFraction = Math.min(
            1,
            (buffered.adjustedOffsetSec + clipDuration) / buffered.bufferedDuration,
          );
          const renderOptions = options.presentationSnapshot
            ? clipRenderOptionsFromSnapshot(options.presentationSnapshot, videoId, { ...buffered, sourceDurationSec: totalDuration })
            : {
              videoUrl: buffered.bufferPath,
              totalDuration: buffered.bufferedDuration,
              startTime: bufStartFraction,
              endTime: bufEndFraction,
              cropPath,
              aspectRatio,
              title,
              sourceDimensions: buffered.sourceDimensions,
            };
          exportProgress.set(clipId, "encoding");
          try {
            return await renderClip({
              ...renderOptions,
              introUrl: introPath ?? undefined,
              overlayUrl: drawn.overlayPath ?? overlayPath ?? undefined,
              endCardUrl: endCardPath ?? undefined,
              endScreen: drawn.endScreen ?? undefined,
            });
          } catch (renderErr) {
            if (!branded) throw renderErr;
            // A branded encode that fails gets one more try with no branding
            // before the source-level retry is considered.
            logger.error(
              { err: renderErr, clipId, sourceKind: renderSource.kind },
              "Branded render failed — retrying the clip unbranded",
            );
            lastRenderBrandingApplied = false;
            return renderClip(renderOptions);
          }
        } finally {
          cleanupTempFile(buffered.bufferPath);
        }
      };
      tmpPath = await renderFromSource(source);
      logger.info(
        {
          clipId,
          videoId,
          sourceKind: source.kind,
          sourcePath: source.path,
        },
        "Clip rendered from selected source",
      );

      let batchValidation: Camera4kReclipValidation | null = null;
      if (options.batchReclip) {
        if (!clip.exportedUrl) throw new Error("The existing export is missing; batch replacement is unsafe");
        exportProgress.set(clipId, "validating");
        batchValidation = await validateCamera4kReclip(clipId, clip.exportedUrl, tmpPath);
        options.onValidated?.(batchValidation);
      }

      const [beforeUpload] = await db.select({ exportStatus: userClipsTable.exportStatus })
        .from(userClipsTable).where(eq(userClipsTable.id, clipId));
      if (beforeUpload?.exportStatus === "done") {
        logger.info({ clipId }, "Dropping primary render because another renderer published first");
        return;
      }

      exportProgress.set(clipId, "uploading");
      const exportedUrl = await uploadToBunnyStorage(tmpPath, clipId, options.exportRevision);
      if (options.batchReclip) {
        const uploaded = await probeExportObject(exportedUrl);
        if (uploaded.state !== "exists") {
          throw new Error(`Replacement upload could not be verified (${uploaded.state})`);
        }
        assertCamera4kUploadedSize(batchValidation?.newBytes ?? 0, uploaded.bytes);
      }
      const bufferFacts = sourceBufferFacts.current;
      if (!bufferFacts) throw new Error("The clip render completed without source geometry metadata.");
      if (options.presentationSnapshot
        && (bufferFacts.width !== Number(options.presentationSnapshot.source.width)
          || bufferFacts.height !== Number(options.presentationSnapshot.source.height))) {
        throw new Error("Camera-original source geometry changed; the existing export was kept.");
      }
      const outputFacts = await inspectRenderedVideo(tmpPath);
      const snapshotAssets = options.presentationSnapshot
        ? options.presentationSnapshot.assets
        : [];
      if (!options.presentationSnapshot && lastRenderBrandingApplied) {
        const addAsset = (kind: string, locator: string | null | undefined) => {
          if (!locator) return;
          snapshotAssets.push({ kind, locator, sha256: contentAddressedHashPrefix(locator) });
        };
        addAsset("intro", introPath ? introUrl : null);
        const overlayLocator = drawn.overlayPath
          ? preparedBranding?.overlayUrl
          : overlayPath ? branding.overlayUrl : null;
        addAsset("overlay", overlayLocator);
        const endCardLocator = drawn.endScreen
          ? preparedBranding?.endScreen?.cardUrl
          : endCardPath ? branding.endCardUrl : null;
        addAsset("end_card", endCardLocator);
      }
      const replayable = options.presentationSnapshot
        ? true
        : !!bufferFacts.width && !!bufferFacts.height
          && (lastRenderBrandingApplied
            ? snapshotAssets.length > 0 && snapshotAssets.every((asset) => !!asset.locator && !!asset.sha256)
              && preparedBranding?.complete !== false
            : true);
      const snapshot: RenderSnapshotDocument = options.presentationSnapshot
        ? {
          ...options.presentationSnapshot,
          renderedAt: new Date().toISOString(),
          source: {
            ...options.presentationSnapshot.source,
            width: bufferFacts.width,
            height: bufferFacts.height,
            durationSec: totalDuration,
            path: source.path,
          },
          timeWindow: {
            ...options.presentationSnapshot.timeWindow,
            bufferedDuration: bufferFacts.bufferedDuration,
            adjustedOffsetSec: bufferFacts.adjustedOffsetSec,
            sourceTimeOffsetSec: bufferFacts.sourceTimeOffsetSec,
          },
          output: {
            mimeType: "video/mp4",
            width: outputFacts.width,
            height: outputFacts.height,
            durationMs: outputFacts.durationMs,
          },
        }
        : {
          schemaVersion: 1,
          renderKind: "user_clip",
          renderer: { name: "camera-original-clip-export", version: "camera-clip-v1" },
          renderedAt: new Date().toISOString(),
          source: {
            kind: source.kind,
            selection: source.path,
            videoId,
            width: bufferFacts.width,
            height: bufferFacts.height,
            durationSec: totalDuration,
            renditionLabel: source.renditionLabel,
          },
          timeWindow: {
            startTime,
            endTime,
            startSec,
            endSec,
            clipDuration,
            bufferedDuration: bufferFacts.bufferedDuration,
            adjustedOffsetSec: bufferFacts.adjustedOffsetSec,
            sourceTimeOffsetSec: bufferFacts.sourceTimeOffsetSec,
            bufferStartFraction: Math.max(0, bufferFacts.adjustedOffsetSec / bufferFacts.bufferedDuration),
            bufferEndFraction: Math.min(1, (bufferFacts.adjustedOffsetSec + clipDuration) / bufferFacts.bufferedDuration),
          },
          crop: cropPath,
          output: {
            mimeType: "video/mp4",
            width: outputFacts.width,
            height: outputFacts.height,
            durationMs: outputFacts.durationMs,
          },
          text: { title },
          branding: {
            applied: lastRenderBrandingApplied,
            academyId: clip.academyId,
            overlayType: drawn.overlayPath ? "drawn" : branding.overlayUrl ? "uploaded" : null,
            assets: snapshotAssets,
          },
          endCard: {
            settings: savedEndScreen,
            templateId: snapshotRecord(drawn.endScreen?.spec)?.kind ?? null,
            templateVersion: "clip-end-card-v1",
            asset: snapshotAssets.find((asset) => asset.kind === "end_card") ?? null,
          },
          music: { kind: "source-audio", addedTrackId: null },
          template: {
            id: snapshotRecord(drawn.endScreen?.spec)?.kind as string | null ?? null,
            version: "clip-export-v1",
          },
          content: {
            title,
            aspectRatio,
            cropPath,
            startTime,
            endTime,
            endScreenSettings: savedEndScreen,
          },
          assets: snapshotAssets,
          replayable,
          replayabilityReason: replayable
            ? null
            : "One or more generated branding assets were not durably stored with a verifiable checksum.",
        };
      const [published] = await db
        .update(userClipsTable)
        .set({ exportStatus: "done", exportedUrl })
        .where(and(
          eq(userClipsTable.id, clipId),
          inArray(userClipsTable.exportStatus, [
            "pending",
            PENDING_VPS1_OVERFLOW,
            PENDING_LOCAL_FALLBACK,
            PENDING_VPS1_AFTER_PRIMARY,
          ]),
        ))
        .returning({ id: userClipsTable.id });
      if (!published) {
        logger.info({ clipId, exportedUrl }, "Primary render finished after another renderer settled the clip");
        return;
      }
      saveRenderSnapshotBestEffort(
        () => db.insert(renderSnapshotsTable).values({
          artifactKey: `user_clip:${clipId}`,
          outputLocator: exportedUrl,
          outputSha256: outputFacts.sha256,
          snapshot,
        }).onConflictDoUpdate({
          target: [renderSnapshotsTable.artifactKey, renderSnapshotsTable.outputLocator],
          set: { outputSha256: outputFacts.sha256, snapshot, createdAt: new Date() },
        }),
        (err) => logger.warn({ err, clipId, exportedUrl }, "Could not save the clip render snapshot"),
      );
      // A re-render (new end screen, admin re-clip) supersedes this server's
      // previous file; remove it. vps1's own copies (clips/c<id>-…) are left
      // to vps1, which keeps exports forever.
      const previous = published && clip.exportedUrl && clip.exportedUrl !== exportedUrl
        ? getPortfolioClipStoragePath(clipId, clip.exportedUrl)
        : null;
      if (previous && !previous.startsWith(`clips/c${clipId}`)) {
        void deleteBunnyStoragePath(previous).catch((err) => logger.warn({ err, clipId, previous }, "Could not delete a superseded export"));
      }
      if (options.trackAdminFailure) adminClipFailureReasons.delete(clipId);
      logger.info({ clipId, exportedUrl, method: "primary" }, "Clip export complete");
    } catch (err) {
      logger.error({ err, clipId }, "Background clip export failed");
      if (options.trackAdminFailure) {
        rememberAdminClipFailure(
          clipId,
          err instanceof Error ? err.message : String(err),
        );
      }
      if (err instanceof PermanentClipExportError) {
        // The backup renderer would fail the same way, and so would every retry.
        permanentExportFailures.add(clipId);
        await db.update(userClipsTable)
          .set({ exportStatus: clip.exportedUrl ? "done" : "error" })
          .where(and(
            eq(userClipsTable.id, clipId),
            inArray(userClipsTable.exportStatus, [
              "pending",
              PENDING_VPS1_OVERFLOW,
              PENDING_LOCAL_FALLBACK,
              PENDING_VPS1_AFTER_PRIMARY,
            ]),
          ));
      } else if (classifyPortfolioSourceError(err) === "expired") {
        if (options.batchReclip) {
          await db.update(userClipsTable)
            .set({ exportStatus: clip.exportedUrl ? "done" : "error" })
            .where(and(
              eq(userClipsTable.id, clipId),
              inArray(userClipsTable.exportStatus, [
                "pending",
                PENDING_VPS1_OVERFLOW,
                PENDING_LOCAL_FALLBACK,
                PENDING_VPS1_AFTER_PRIMARY,
              ]),
            ));
        } else {
        const probe = clip.exportedUrl ? await probeExportObject(clip.exportedUrl) : { state: "missing" as const, url: "", bytes: null };
        if (probe.state === "exists") {
          await db.update(userClipsTable).set({ exportStatus: "done", exportedUrl: probe.url })
            .where(and(eq(userClipsTable.id, clipId), inArray(userClipsTable.exportStatus, ["pending", PENDING_LOCAL_FALLBACK])));
        } else if (probe.state === "missing") {
          await db.update(userClipsTable).set({ exportStatus: "expired" })
            .where(and(eq(userClipsTable.id, clipId), inArray(userClipsTable.exportStatus, ["pending", PENDING_LOCAL_FALLBACK])));
        } else {
          await db.update(userClipsTable).set({ exportStatus: "error" })
            .where(and(eq(userClipsTable.id, clipId), inArray(userClipsTable.exportStatus, ["pending", PENDING_LOCAL_FALLBACK])));
        }
        }
      } else if (options.batchReclip) {
        // Batch failures do not fall over to vps1: that renderer must not
        // replace a checked camera-original 4K export with a different source.
        await db.update(userClipsTable)
          .set({ exportStatus: clip.exportedUrl ? "done" : "error" })
          .where(and(
            eq(userClipsTable.id, clipId),
            inArray(userClipsTable.exportStatus, [
              "pending",
              PENDING_VPS1_OVERFLOW,
              PENDING_LOCAL_FALLBACK,
              PENDING_VPS1_AFTER_PRIMARY,
            ]),
          ));
      } else {
        await failOverToBackup(clip, overlayUrlForBackup, err, options.exportRevision);
      }
    } finally {
      inFlight.delete(clipId);
      localFallbackOwned.delete(clipId);
      exportProgress.delete(clipId);
      notePrimaryFinished(clipId);
      if (tmpPath) cleanupTempFile(tmpPath);
      for (const f of assetTmpFiles) cleanupTempFile(f);
      // The player changed his end screen while this was rendering.
      void endScreenSweep([clipId]);
    }
}

/**
 * Queue an admin-triggered re-clip on the standard render queue. The revision
 * path keeps the currently published export object intact until the replacement
 * has uploaded successfully; the clip row and all clip metadata stay the same.
 */
export async function queueAdminClipReclip(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
): Promise<{ accepted: boolean; queuePosition: number | null }> {
  return queueClipRerender(clip, true);
}

/**
 * Start one batch replacement only when the local render queue can admit it
 * immediately. Busy queues are not added to: the batch can retry on its next
 * scheduler tick without moving ahead of player exports.
 */
export async function renderAdminCamera4kBatchClip(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  revision: string,
  presentationSnapshot: RenderSnapshotDocument,
): Promise<
  | { state: "completed"; validation: Camera4kReclipValidation }
  | { state: "failed"; reason: string; validation: Camera4kReclipValidation | null }
  | { state: "busy"; reason: string }
> {
  if (!clip.exportedUrl || clip.exportStatus !== "done" || isLiveVideoId(clip.videoId)) {
    return { state: "failed", reason: "Clip no longer has a settled export to replace.", validation: null };
  }
  if (presentationSnapshot.renderKind !== "user_clip" || !presentationSnapshot.replayable
    || presentationSnapshot.source.videoId !== clip.videoId) {
    return { state: "failed", reason: "The saved presentation snapshot is not replayable for this clip.", validation: null };
  }
  if (inFlight.has(clip.id) || isInternalPendingStatus(clip.exportStatus)) {
    return { state: "busy", reason: "A render for this clip is already running." };
  }

  const [claimed] = await db.update(userClipsTable)
    .set({ exportStatus: "pending" })
    .where(and(
      eq(userClipsTable.id, clip.id),
      eq(userClipsTable.exportStatus, "done"),
      eq(userClipsTable.exportedUrl, clip.exportedUrl),
    ))
    .returning();
  if (!claimed) return { state: "busy", reason: "The clip changed or another renderer claimed it." };

  inFlight.add(clip.id);
  adminClipFailureReasons.delete(clip.id);
  let validation: Camera4kReclipValidation | null = null;
  try {
    const admission = await renderQueue.tryRunImmediately(String(clip.id), () =>
      runBackgroundExport(claimed, {
        exportRevision: revision,
        trackAdminFailure: true,
        batchReclip: true,
        presentationSnapshot,
        onValidated: (result) => { validation = result; },
      }),
    );
    if (!admission.started) {
      await db.update(userClipsTable)
        .set({ exportStatus: "done" })
        .where(and(
          eq(userClipsTable.id, clip.id),
          eq(userClipsTable.exportStatus, "pending"),
          eq(userClipsTable.exportedUrl, clip.exportedUrl),
        ));
      inFlight.delete(clip.id);
      return { state: "busy", reason: "Render queue is occupied; the batch will retry later." };
    }

    await admission.completion;
    const [after] = await db.select({
      exportStatus: userClipsTable.exportStatus,
      exportedUrl: userClipsTable.exportedUrl,
    }).from(userClipsTable).where(eq(userClipsTable.id, clip.id));
    if (after?.exportStatus === "done" && after.exportedUrl !== clip.exportedUrl && validation) {
      return { state: "completed", validation };
    }
    return {
      state: "failed",
      reason: adminClipFailureReasons.get(clip.id) ?? "Replacement did not pass validation or publish.",
      validation,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await db.update(userClipsTable)
      .set({ exportStatus: "done" })
      .where(and(
        eq(userClipsTable.id, clip.id),
        eq(userClipsTable.exportStatus, "pending"),
        eq(userClipsTable.exportedUrl, clip.exportedUrl),
      )).catch(() => {});
    return { state: "failed", reason, validation };
  } finally {
    inFlight.delete(clip.id);
  }
}

/**
 * Re-render a clip under a new revision (an admin re-clip, or a player who
 * changed his end screen). The published export stays until the new one lands.
 */
async function queueClipRerender(
  clip: typeof import("@workspace/db").userClipsTable.$inferSelect,
  trackAdminFailure: boolean,
): Promise<{ accepted: boolean; queuePosition: number | null }> {
  if (inFlight.has(clip.id) || isInternalPendingStatus(clip.exportStatus)) {
    return { accepted: false, queuePosition: queueStateFor(clip.id).position };
  }

  inFlight.add(clip.id);
  if (trackAdminFailure) adminClipFailureReasons.delete(clip.id);
  try {
    // Keep exportedUrl while the replacement renders. It changes only after
    // Bunny Storage confirms the versioned replacement upload.
    await db
      .update(userClipsTable)
      .set({ exportStatus: "pending" })
      .where(eq(userClipsTable.id, clip.id));
  } catch (err) {
    inFlight.delete(clip.id);
    throw err;
  }

  startBackgroundExport(clip, {
    exportRevision: replacementRevision(clip),
    trackAdminFailure,
  });
  return { accepted: true, queuePosition: queueStateFor(clip.id).position };
}

/**
 * Re-render a clip whose end screen choice changed.
 *
 * Only a settled export (done or error) is claimed and re-rendered here, with
 * a conditional update so two instances cannot both start one. A clip that is
 * rendering anywhere — here, on vps1, on another instance — gets the durable
 * `end_screen_pending` flag instead, and `endScreenSweep` re-renders it once
 * that render settles. A clip never exported picks the choice up on its first export.
 */
async function rerenderForEndScreen(clipId: number): Promise<"rerendering" | "queued" | "unchanged" | "expired"> {
  const [clip] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
  if (!clip || isSoftDeletedClip(clip) || isLiveVideoId(clip.videoId) || clip.exportStatus == null) return "unchanged";
  if (clip.exportStatus === "expired") return "expired";
  if (!inFlight.has(clipId) && (await claimEndScreenRerender(clipId))) return "rerendering";
  await db.update(userClipsTable).set({ endScreenPending: true }).where(eq(userClipsTable.id, clipId));
  // It may have settled between the two statements.
  void endScreenSweep([clipId]);
  return "queued";
}

/** Claim a settled clip for an end screen re-render and start it. */
async function claimEndScreenRerender(clipId: number): Promise<boolean> {
  if (inFlight.has(clipId)) return false;
  const [claimed] = await db.update(userClipsTable)
    .set({ exportStatus: "pending", endScreenPending: false })
    .where(and(eq(userClipsTable.id, clipId), inArray(userClipsTable.exportStatus, ["done", "error"])))
    .returning();
  if (!claimed) return false;
  inFlight.add(clipId);
  startBackgroundExport(claimed, { exportRevision: replacementRevision(claimed) });
  logger.info({ clipId }, "Re-rendering a clip for its new end screen");
  return true;
}

/** Re-render flagged clips whose last render has settled (all, or just `ids`). */
async function endScreenSweep(ids?: number[]): Promise<void> {
  try {
    const rows = await db.select({ id: userClipsTable.id }).from(userClipsTable)
      .where(and(
        eq(userClipsTable.endScreenPending, true),
        inArray(userClipsTable.exportStatus, ["done", "error"]),
        ...(ids ? [inArray(userClipsTable.id, ids)] : []),
      ))
      .limit(10);
    for (const { id } of rows) await claimEndScreenRerender(id);
  } catch (err) {
    logger.warn({ err }, "End screen re-render sweep failed");
  }
}

/**
 * Method A has failed for this clip: hand it to Method B (vps1) instead of
 * reporting a failure. The row stays `pending` while Method B works; the
 * export-status poll and the failover sweep move it to `done` when it lands.
 * Only when Method B is not configured does a Method A failure end the export.
 */
async function failOverToBackup(
  clip: typeof userClipsTable.$inferSelect,
  overlayUrl: string | null,
  cause: unknown,
  exportRevision?: string,
): Promise<void> {
  if (!isBackupExportConfigured()) {
    await db
      .update(userClipsTable)
      .set({ exportStatus: "error" })
      .where(and(
        eq(userClipsTable.id, clip.id),
        inArray(userClipsTable.exportStatus, ["pending", PENDING_LOCAL_FALLBACK]),
      ));
    return;
  }
  try {
    const [claimed] = await db
      .update(userClipsTable)
      .set({ exportStatus: PENDING_VPS1_AFTER_PRIMARY })
      .where(and(
        eq(userClipsTable.id, clip.id),
        inArray(userClipsTable.exportStatus, ["pending", PENDING_VPS1_OVERFLOW, PENDING_LOCAL_FALLBACK]),
      ))
      .returning({ id: userClipsTable.id });
    if (!claimed) return;

    const outcome = await reconcileBackup(
      { ...clip, exportStatus: PENDING_VPS1_AFTER_PRIMARY },
      { overlayUrl, primaryActive: false, cacheMs: 0, exportRevision },
    );
    logger.warn(
      { clipId: clip.id, backup: outcome.state, cause: String((cause as Error)?.message ?? cause).slice(0, 300) },
      "Primary export failed — handed to the backup renderer (vps1)",
    );
    // "failed" has already written the row; "done"/"running" keep it pending
    // or done; "unavailable" leaves it pending for the poll and the sweep to
    // retry, and they give up only after vps1 has stayed unreachable.
  } catch (err) {
    logger.error({ err, clipId: clip.id }, "Could not hand the export to the backup renderer");
  }
}

/** The overlay a clip's export would carry — what Method B is asked to burn in too. */
async function overlayUrlForClip(clip: typeof userClipsTable.$inferSelect): Promise<string | null> {
  try {
    const fieldId = await fieldIdForClip(clip.id);
    const branding = await resolveBrandingForClip(clip.academyId, fieldId, { academyId: clip.academyId, fieldId });
    return branding.overlayUrl ?? null;
  } catch {
    return null;
  }
}

// Clips handed to vps1 carry the same drawn branding an export here would:
// this side draws the overlay and the end screen's card, vps1 composites them.
setBackupBrandingProvider(async (clip, uploadedOverlayUrl, exportRevision) => {
  const fieldId = await fieldIdForClip(clip.id).catch(() => null);
  return backupBrandingFor(
    {
      id: clip.id,
      userId: clip.userId,
      academyId: clip.academyId,
      matchCode: clip.matchCode,
      footageRequestId: clip.footageRequestId,
      videoId: clip.videoId,
      endScreen: clip.endScreen,
    },
    clip.aspectRatio === "9:16",
    fieldId,
    uploadedOverlayUrl,
    exportRevision,
  );
});

// Rows orphaned by a restart, by another autoscale instance, or by a hung
// render are picked up here even when nobody is polling.
startExportFailoverSweep({
  isPrimaryInFlight: (clipId) => inFlight.has(clipId),
  resolveOverlayUrl: overlayUrlForClip,
  fallbackOverflowToLocal,
  resumeLocalFallback,
});
startBackupStorageUrlUpgradeSweep();
// Durable re-renders for end screens changed mid-render (any renderer, any instance).
if (process.env.NODE_ENV !== "test") {
  setInterval(() => { void endScreenSweep(); }, 60_000).unref();
}

/**
 * Queue the existing MP4 export pipeline for a live capture after its Bunny
 * Stream source is ready. The persisted fractions must already be normalized
 * against the source duration before this is called. Either renderer can own
 * the job; with neither configured, the row is marked error for later repair.
 */
export async function queueUserClipExport(clip: typeof userClipsTable.$inferSelect): Promise<string | null> {
  if (isLiveVideoId(clip.videoId)) return null;
  if (clip.exportStatus === "done" && clip.exportedUrl) return "done";
  if (isInternalPendingStatus(clip.exportStatus)) return "pending";
  if (inFlight.has(clip.id)) return "pending";

  const streamlessStorage = await isStreamlessStorageClip(clip);
  const primaryAvailable = isBunnyStorageConfigured() && (streamlessStorage || isBunnyConfigured());
  if (!primaryAvailable && !isBackupExportConfigured()) {
    await db.update(userClipsTable)
      .set({ exportStatus: "error" })
      .where(eq(userClipsTable.id, clip.id));
    return "error";
  }

  inFlight.add(clip.id);
  try {
    await db.update(userClipsTable)
      .set({ exportStatus: "pending" })
      .where(eq(userClipsTable.id, clip.id));
    startBackgroundExport({ ...clip, exportStatus: "pending" });
    return "pending";
  } catch (error) {
    inFlight.delete(clip.id);
    throw error;
  }
}

/**
 * Queue one missing export after confirming the matching source still exists.
 * Storage-backed clips use their H.264/4K playlist instead of the Bunny Stream
 * metadata API; their export renderer independently pins H.264, then 4K.
 */
export async function queueMissingClipExportIfEligible(
  clip: typeof userClipsTable.$inferSelect,
): Promise<boolean> {
  if (!withinMissingExportBackfillLimits(clip)) return false;
  const streamlessSource = await isStreamlessStorageClip(clip);
  const primaryAvailable = isBunnyStorageConfigured() && (streamlessSource || isBunnyConfigured());
  const backupAvailable = isBackupExportConfigured();
  if (
    isLiveVideoId(clip.videoId)
    || !BUNNY_VIDEO_GUID_RE.test(clip.videoId)
    || clip.exportedUrl
    || inFlight.has(clip.id)
    || (!primaryAvailable && !backupAvailable)
    || (!streamlessSource && !isBunnyConfigured())
  ) return false;

  let sourceExists = false;
  if (streamlessSource) {
    sourceExists = Boolean(await storageH264Or4kPlaylistUrl(clip.videoId));
    if (!sourceExists) return false;
  } else {
    try {
      await getBunnyVideoInfo(clip.videoId);
      sourceExists = true;
    } catch (err) {
      if (classifyPortfolioSourceError(err) === "expired") {
        await db.update(userClipsTable)
          .set({ exportStatus: "expired" })
          .where(and(
            eq(userClipsTable.id, clip.id),
            isNull(userClipsTable.exportedUrl),
            or(isNull(userClipsTable.exportStatus), eq(userClipsTable.exportStatus, "error")),
          ));
      } else {
        logger.warn({ err, clipId: clip.id }, "Skipping export backfill because the source could not be checked");
      }
      return false;
    }
  }

  if (!shouldRetryMissingClipExport(clip, sourceExists, inFlight.has(clip.id))) return false;

  const [claimed] = await db
    .update(userClipsTable)
    .set({ exportStatus: "pending" })
    .where(and(
      eq(userClipsTable.id, clip.id),
      isNull(userClipsTable.exportedUrl),
      or(isNull(userClipsTable.exportStatus), eq(userClipsTable.exportStatus, "error")),
    ))
    .returning({ id: userClipsTable.id });
  if (!claimed) return false;

  backfillAttempts.set(clip.id, (backfillAttempts.get(clip.id) ?? 0) + 1);
  inFlight.add(clip.id);
  startBackgroundExport({ ...clip, exportStatus: "pending" });
  logger.info({ clipId: clip.id, attempt: backfillAttempts.get(clip.id) }, "Queued an export from the missing-export backfill");
  return true;
}

/**
 * Gently recover clips whose export never started or failed while the source
 * footage is still available. The cursor uses the existing primary-key index;
 * work is claimed with a conditional update before the normal renderer starts.
 */
function startMissingExportBackfill(intervalMs = 10 * 60_000): () => void {
  if (process.env.NODE_ENV === "test") return () => {};

  let cursor = 0;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const candidates = await db
        .select()
        .from(userClipsTable)
        .where(and(
          gt(userClipsTable.id, cursor),
          isNull(userClipsTable.exportedUrl),
          or(isNull(userClipsTable.exportStatus), eq(userClipsTable.exportStatus, "error")),
          gt(userClipsTable.createdAt, new Date(Date.now() - MISSING_EXPORT_BACKFILL_MAX_AGE_MS)),
        ))
        .orderBy(asc(userClipsTable.id))
        .limit(3);

      if (candidates.length === 0) {
        cursor = 0;
        return;
      }
      cursor = candidates[candidates.length - 1].id;
      if (candidates.length < 3) cursor = 0;

      await Promise.all(candidates.map(queueMissingClipExportIfEligible));
    } catch (err) {
      logger.error({ err }, "Missing clip-export backfill failed");
    } finally {
      running = false;
    }
  };

  const interval = setInterval(() => { void tick(); }, intervalMs);
  interval.unref?.();
  const first = setTimeout(() => { void tick(); }, 45_000);
  first.unref?.();
  return () => {
    clearInterval(interval);
    clearTimeout(first);
  };
}

startMissingExportBackfill();

/** Whether this API process is actively rendering a clip export right now. */
export function isUserClipExportInFlight(clipId: number): boolean {
  return inFlight.has(clipId);
}

/**
 * Source-rendition pinning lives in lib/exportSource.ts, which has no database
 * imports so it can be unit-tested on its own. Re-exported here because this
 * module is the historical import site.
 *
 * The behaviour changed: there is no longer a master-playlist fallback. See
 * exportSource.ts for why letting ABR choose the rendition silently corrupts
 * every crop calculation.
 */
export {
  selectExportSource,
  ExportSourceUnavailableError,
  EXPORT_SOURCE_LABEL,
} from "../lib/exportSource";
export type { ExportSource, ExportSourcePath, HlsVariant } from "../lib/exportSource";

router.post("/user-clips", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }

  const body = CreateUserClipBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const hasOwnerShareToken = Boolean(body.data.ownerShareToken);
  const [account] = await db
    .select({ isGuest: usersTable.isGuest })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  if (!account || account.isGuest) {
    res.status(hasOwnerShareToken ? 401 : 403).json({
      error: "Sign in with a real account to create clips",
    });
    return;
  }

  const { title, startTime, endTime, cropPath, visibility, aspectRatio, academyId, recordingId } = body.data;
  const ownerShare = body.data.ownerShareToken
    ? await resolveOwnerShare(body.data.ownerShareToken)
    : null;
  if (body.data.ownerShareToken && !ownerShare) {
    res.status(404).json({ error: "This link is no longer available" });
    return;
  }

  // Owner-share clips must use the request's server-resolved Bunny source.
  // A client-supplied videoId is deliberately ignored in this branch.
  const videoId = ownerShare?.videoId ?? body.data.videoId;
  if (!videoId) {
    res.status(400).json({ error: "videoId is required unless ownerShareToken resolves an active share" });
    return;
  }
  const footageRequestId = ownerShare?.id ?? null;
  if (!(await canCreateClipFromVideo(req, videoId))) {
    res.status(403).json({ error: "You cannot create a clip from this video" });
    return;
  }

  // Prefer the exact recording supplied by the page. Older callers may only
  // know the video ID, in which case link only an unambiguous exact GUID match.
  let sourceRecordingId: number | null = null;
  // The source's length, when known here, so an over-long selection is refused
  // before anything is buffered. 0 = unknown; the export re-checks against the
  // real playlist duration.
  let sourceDurationSec = ownerShare?.status === "ready" ? Number(ownerShare.requestedSeconds) || 0 : 0;
  let sourceFieldId: number | null = ownerShare?.fieldId ?? null;
  if (!ownerShare && !videoId.startsWith("live:")) {
    if (recordingId != null) {
      const [recording] = await db.select({
        id: recordingsTable.id,
        videoUrl: recordingsTable.videoUrl,
        duration: recordingsTable.duration,
        fieldId: recordingsTable.fieldId,
      }).from(recordingsTable).where(eq(recordingsTable.id, recordingId)).limit(1);
      if (!recording || extractBunnyVideoId(recording.videoUrl)?.toLowerCase() !== videoId.toLowerCase()) {
        res.status(400).json({ error: "recordingId does not match videoId" });
        return;
      }
      sourceRecordingId = recording.id;
      sourceDurationSec = parseRecordingDuration(recording.duration);
      sourceFieldId = recording.fieldId;
    } else {
      const possibleRecordings = await db.select({
        id: recordingsTable.id,
        videoUrl: recordingsTable.videoUrl,
        duration: recordingsTable.duration,
        fieldId: recordingsTable.fieldId,
      }).from(recordingsTable).where(like(recordingsTable.videoUrl, `%${videoId}%`));
      const exactMatches = possibleRecordings.filter(
        (recording) => extractBunnyVideoId(recording.videoUrl)?.toLowerCase() === videoId.toLowerCase(),
      );
      if (exactMatches.length === 1) {
        sourceRecordingId = exactMatches[0].id;
        sourceDurationSec = parseRecordingDuration(exactMatches[0].duration);
        sourceFieldId = exactMatches[0].fieldId;
      }
    }
  }

  // Validate rather than trust blindly: a nonexistent id would just silently
  // resolve to no intro later, but storing it anyway would be confusing to
  // debug. Cheap to check up front since we already touch this table below.
  let validAcademyId: number | null = null;
  if (academyId != null) {
    const [academy] = await db.select({ id: academiesTable.id }).from(academiesTable).where(eq(academiesTable.id, academyId));
    validAcademyId = academy?.id ?? null;
  }

  // Auto-detect academy from the recording this video belongs to, so the
  // academy's intro video is prepended on export even when the client doesn't
  // know the academy context (e.g. clips created via field-detail player).
  if (!ownerShare && validAcademyId === null && sourceRecordingId != null) {
    const [recAcademy] = await db
      .select({ academyId: academyRecordingsTable.academyId })
      .from(recordingsTable)
      .innerJoin(academyRecordingsTable, eq(academyRecordingsTable.recordingId, recordingsTable.id))
      .where(eq(recordingsTable.id, sourceRecordingId))
      .limit(1);
    if (recAcademy) validAcademyId = recAcademy.academyId;
  }

  // startTime/endTime are fractions of the recording: the clip is that share of
  // the source's length. Refuse what the export would refuse, before the row exists.
  if (sourceDurationSec > 0) {
    const maxSeconds = await clipMaxDurationSeconds({ userId, academyId: validAcademyId, fieldId: sourceFieldId });
    const { clipDuration } = normalizeExportWindow(startTime, endTime, sourceDurationSec);
    if (clipDuration > maxSeconds) {
      res.status(400).json({
        error: `Clips can be at most ${maxSeconds} seconds long`,
        code: "clip_too_long",
        maxDurationSeconds: maxSeconds,
      });
      return;
    }
  }

  const [row] = await db
    .insert(userClipsTable)
    .values({
      userId,
      videoId,
      title,
      startTime: String(startTime),
      endTime: String(endTime),
      cropPath,
      visibility: visibility ?? "private",
      aspectRatio: aspectRatio ?? "16:9",
      academyId: validAcademyId,
      footageRequestId,
      sourceRecordingId,
    })
    .returning();

  const thumbnailTime = row.thumbnailTime != null ? parseFloat(row.thumbnailTime) : null;
  const isLive = isLiveVideoId(row.videoId);
  const streamlessStorage = await isStreamlessStorageClip(row);
  const media = await clipMediaUrls(row, thumbnailTime, streamlessStorage);
  const { thumbnailUrl, playbackUrl } = media;
  // Intro is intentionally suppressed in playback responses — it appears only
  // in the downloaded export file (see the renderClip call below). The player
  // treats null as "start the clip immediately", so no buffering delay occurs.
  const introVideoUrl = null;

  // Pre-render the clip immediately so it's ready (or nearly ready) by the
  // time the user navigates to My Clips and taps Download.
  let initialExportStatus: string | null = row.exportStatus ?? null;
  if (!isLive && !inFlight.has(row.id)) {
    initialExportStatus = await queueUserClipExport(row);
    if (initialExportStatus === "pending") {
      logger.info({ clipId: row.id }, "Auto-triggered clip export on creation");
    }
  }

  res.status(201).json(
    CreateUserClipResponse.parse({
      id: row.id,
      userId: row.userId,
      videoId: row.videoId,
      title: row.title,
      startTime: parseFloat(row.startTime),
      endTime: parseFloat(row.endTime),
      cropPath: row.cropPath,
      visibility: row.visibility,
      showInPortfolio: row.showInPortfolio,
      isHidden: row.isHidden,
      hiddenReason: row.hiddenReason ?? null,
      aspectRatio: row.aspectRatio,
      likeCount: row.likeCount,
      viewCount: row.viewCount,
      shareCount: row.shareCount,
      score: row.score,
      thumbnailTime,
      thumbnailUrl,
      playbackUrl,
      exportStatus: initialExportStatus,
      exportedUrl: row.exportedUrl ?? null,
      createdAt: row.createdAt.toISOString(),
      academyId: row.academyId ?? null,
      footageRequestId: row.footageRequestId ?? null,
      matchCode: row.matchCode ?? null,
      liveClipStatus: row.liveClipStatus ?? null,
      liveClipError: row.liveClipError ?? null,
      liveClipPartial: row.liveClipPartial,
      introVideoUrl,
    })
  );
});

router.get("/user-clips", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }

  const rows = await db
    .select()
    .from(userClipsTable)
    .where(and(
      eq(userClipsTable.userId, userId),
      or(
        eq(userClipsTable.isHidden, false),
        ne(userClipsTable.hiddenReason, "deleted"),
        isNull(userClipsTable.hiddenReason),
      ),
    ))
    .orderBy(desc(userClipsTable.createdAt));

  // Clips Replay cut from the player's own match moments (after Find yourself)
  // live under My Clips → Moments; mark them so Created shows only his own cuts.
  const momentRows = await db
    .select({ earnedClips: claimMatchProgressTable.earnedClips })
    .from(claimMatchProgressTable)
    .where(eq(claimMatchProgressTable.userId, userId));
  const momentClipIds = new Set<number>();
  for (const row of momentRows) {
    for (const clip of row.earnedClips ?? []) {
      if (typeof clip.userClipId === "number") momentClipIds.add(clip.userClipId);
    }
  }

  // Intro is intentionally suppressed in all playback responses — it appears
  // only in downloaded export files. Skip the intro DB queries entirely.

  const streamlessIds = await streamlessStorageClipIds(rows);
  const result = await Promise.all(rows.map(async (row) => {
    const thumbnailTime = row.thumbnailTime != null ? parseFloat(row.thumbnailTime) : null;
    const media = await clipMediaUrls(row, thumbnailTime, streamlessIds.has(row.id));
    return {
      id: row.id,
      userId: row.userId,
      videoId: row.videoId,
      title: row.title,
      startTime: parseFloat(row.startTime),
      endTime: parseFloat(row.endTime),
      cropPath: row.cropPath,
      visibility: row.visibility,
      showInPortfolio: row.showInPortfolio,
      isHidden: row.isHidden,
      hiddenReason: row.hiddenReason ?? null,
      aspectRatio: row.aspectRatio,
      likeCount: row.likeCount,
      viewCount: row.viewCount,
      shareCount: row.shareCount,
      score: row.score,
      thumbnailTime,
      thumbnailUrl: media.thumbnailUrl,
      playbackUrl: media.playbackUrl,
      exportStatus: publicExportStatus(row.exportStatus),
      exportedUrl: row.exportedUrl ?? null,
      createdAt: row.createdAt.toISOString(),
      academyId: row.academyId ?? null,
      matchCode: row.matchCode ?? null,
      liveClipStatus: row.liveClipStatus ?? null,
      liveClipError: row.liveClipError ?? null,
      liveClipPartial: row.liveClipPartial,
      isMatchMoment: momentClipIds.has(row.id),
      introVideoUrl: null,
    };
  }));

  res.json(ListUserClipsResponse.parse(result));
});

router.delete("/user-clips/:id", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }

  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = DeleteUserClipParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const result = await db.transaction(async (tx) => {
    const [existing] = await tx.select({
      id: userClipsTable.id,
      userId: userClipsTable.userId,
      isHidden: userClipsTable.isHidden,
      hiddenReason: userClipsTable.hiddenReason,
    }).from(userClipsTable).where(eq(userClipsTable.id, params.data.id)).for("update");
    if (!existing) return "missing" as const;
    if (existing.userId !== userId) return "forbidden" as const;

    await tx.update(userClipsTable)
      .set({ isHidden: true, hiddenReason: "deleted" })
      .where(and(eq(userClipsTable.id, params.data.id), eq(userClipsTable.userId, userId)));
    if (!(existing.isHidden && existing.hiddenReason === "deleted")) {
      await tx.insert(userClipAuditEventsTable).values({
        clipId: existing.id,
        clipOwnerId: existing.userId,
        actorUserId: userId,
        actorRole: "owner",
        action: "deleted",
      });
    }
    return "deleted" as const;
  });
  if (result === "missing") { res.status(404).json({ error: "Clip not found" }); return; }
  if (result === "forbidden") { res.status(403).json({ error: "Forbidden" }); return; }

  res.json({ ok: true });
});

router.patch("/user-clips/:id", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }

  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = UpdateUserClipParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = UpdateUserClipBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const [existing] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, params.data.id));

  if (!existing) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  if (existing.userId !== userId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (isSoftDeletedClip(existing)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const updates: Partial<{ title: string; visibility: string; thumbnailTime: string | null; showInPortfolio: boolean }> = {};
  if (body.data.title !== undefined) updates.title = body.data.title;
  if (body.data.visibility !== undefined) updates.visibility = body.data.visibility;
  if (body.data.thumbnailTime !== undefined)
    updates.thumbnailTime = body.data.thumbnailTime != null ? String(body.data.thumbnailTime) : null;
  // A public portfolio can only contain public clips. Sharing promotes a clip
  // to public in the same mutation, while a later privacy change automatically
  // removes it from the portfolio instead of leaving an inconsistent flag.
  if (body.data.showInPortfolio === true) {
    updates.showInPortfolio = true;
    updates.visibility = "public";
  } else if (body.data.showInPortfolio === false) {
    updates.showInPortfolio = false;
  } else if (body.data.visibility !== undefined && body.data.visibility !== "public") {
    updates.showInPortfolio = false;
  }

  const [row] = await db
    .update(userClipsTable)
    .set(updates)
    .where(eq(userClipsTable.id, params.data.id))
    .returning();

  const streamlessStorage = await isStreamlessStorageClip(row);
  let responseExportStatus = publicExportStatus(row.exportStatus);
  if (body.data.showInPortfolio === true
    && row.showInPortfolio
    && row.visibility === "public"
    && !row.isHidden
    && !isLiveVideoId(row.videoId)
  ) {
    clearPortfolioExportQueueAttempt(row.id);
    try {
      responseExportStatus = await queueUserClipExport(row);
      if (responseExportStatus === "pending") {
        markPortfolioExportQueued(row.id);
      }
    } catch (error) {
      clearPortfolioExportQueueAttempt(row.id);
      logger.warn({ err: error, clipId: row.id }, "Could not queue portfolio clip export after sharing");
    }
  }

  const thumbnailTime = row.thumbnailTime != null ? parseFloat(row.thumbnailTime) : null;
  const isLiveUpdate = isLiveVideoId(row.videoId);
  const media = await clipMediaUrls(row, thumbnailTime, streamlessStorage);
  const { thumbnailUrl, playbackUrl } = media;
  // Intro is intentionally suppressed in playback responses — it appears only
  // in the downloaded export file (see the renderClip call below). The player
  // treats null as "start the clip immediately", so no buffering delay occurs.
  const introVideoUrl = null;

  res.json(
    UpdateUserClipResponse.parse({
      id: row.id,
      userId: row.userId,
      videoId: row.videoId,
      title: row.title,
      startTime: parseFloat(row.startTime),
      endTime: parseFloat(row.endTime),
      cropPath: row.cropPath,
      visibility: row.visibility,
      showInPortfolio: row.showInPortfolio,
      isHidden: row.isHidden,
      hiddenReason: row.hiddenReason ?? null,
      aspectRatio: row.aspectRatio,
      likeCount: row.likeCount,
      viewCount: row.viewCount,
      shareCount: row.shareCount,
      score: row.score,
      thumbnailTime,
      thumbnailUrl,
      playbackUrl,
      exportStatus: responseExportStatus,
      exportedUrl: row.exportedUrl ?? null,
      createdAt: row.createdAt.toISOString(),
      academyId: row.academyId ?? null,
      introVideoUrl,
      liveClipPartial: row.liveClipPartial,
    })
  );
});

router.post("/user-clips/:id/like", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }

  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = ToggleUserClipLikeParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const userClipId = params.data.id;
  const [clip] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, userClipId));
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (isSoftDeletedClip(clip)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (await isBlockedEitherWay(userId, clip.userId)
    || (clip.isHidden && clip.userId !== userId)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const [existing] = await db
    .select()
    .from(likesTable)
    .where(and(eq(likesTable.userId, userId), eq(likesTable.userClipId, userClipId)));

  let liked: boolean;

  if (existing) {
    await db
      .delete(likesTable)
      .where(and(eq(likesTable.userId, userId), eq(likesTable.userClipId, userClipId)));
    liked = false;
  } else {
    await db.insert(likesTable).values({ userId, userClipId });
    liked = true;
  }

  // Recount from the likes table rather than adjusting a value read earlier:
  // concurrent likes on the same clip would otherwise overwrite each other.
  const [{ value: newCount }] = await db
    .select({ value: count() })
    .from(likesTable)
    .where(eq(likesTable.userClipId, userClipId));

  await db.update(userClipsTable).set({ likeCount: newCount }).where(eq(userClipsTable.id, userClipId));
  await updateClipScore(userClipId);

  res.json(ToggleUserClipLikeResponse.parse({ liked, likeCount: newCount }));
});

/**
 * Who may count a view or a share on a clip: the viewer must be able to see it.
 * Owner always; otherwise not hidden, not blocked either way, and public, or the
 * viewer is an admin, follows a followers-only creator, or the clip is in a
 * published weekly highlight they can open. Signed-out viewers count only on
 * public clips.
 */
async function viewerCanSeeClip(
  clip: typeof userClipsTable.$inferSelect,
  userId: number | null,
): Promise<boolean> {
  if (userId !== null && clip.userId === userId) return true;
  if (clip.isHidden) return false;
  if (userId === null) return clip.visibility === "public";
  if (await isBlockedEitherWay(userId, clip.userId)) return false;
  if (clip.visibility === "public") return true;
  const [viewer] = await db.select({ isAdmin: usersTable.isAdmin }).from(usersTable)
    .where(eq(usersTable.id, userId)).limit(1);
  if (viewer?.isAdmin) return true;
  if (clip.visibility === "followers") {
    const [follows] = await db.select({ id: followsTable.followeeId }).from(followsTable)
      .where(and(eq(followsTable.followerId, userId), eq(followsTable.followeeId, clip.userId))).limit(1);
    if (follows) return true;
  }
  const highlighted = await db.select({ id: weeklyHighlightsTable.id }).from(highlightClipsTable)
    .innerJoin(weeklyHighlightsTable, eq(weeklyHighlightsTable.id, highlightClipsTable.highlightId))
    .where(and(eq(highlightClipsTable.clipId, clip.id), eq(weeklyHighlightsTable.status, "published"),
      or(isNull(weeklyHighlightsTable.userId), eq(weeklyHighlightsTable.userId, userId)))).limit(1);
  return highlighted.length > 0;
}

/** A view or share counts once per viewer (account, else address) per clip per hour. */
const ENGAGEMENT_WINDOW_MS = 60 * 60_000;
const countedEngagement = new Map<string, number>();

export function resetClipEngagementCounting(): void {
  countedEngagement.clear();
}

function firstEngagementInWindow(kind: "view" | "share", clipId: number, viewer: string, now = Date.now()): boolean {
  if (countedEngagement.size > 50_000) {
    for (const [key, until] of countedEngagement) if (until <= now) countedEngagement.delete(key);
  }
  const key = `${kind}:${clipId}:${viewer}`;
  const until = countedEngagement.get(key);
  if (until !== undefined && until > now) return false;
  countedEngagement.set(key, now + ENGAGEMENT_WINDOW_MS);
  return true;
}

function engagementViewerKey(req: Request, userId: number | null): string {
  if (userId !== null) return `u:${userId}`;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim();
  return `ip:${forwarded || req.ip || "unknown"}`;
}

router.post("/user-clips/:id/view", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = RecordViewParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const userClipId = params.data.id;
  const [clip] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, userClipId));
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (isSoftDeletedClip(clip)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  // Signed-out viewers of public clips may count a view; nobody counts one on a
  // clip they could not open.
  const viewerId = (await getLocalUserId(req)) ?? null;
  if (!(await viewerCanSeeClip(clip, viewerId))) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const body = RecordViewBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const { secondsWatched } = body.data;
  // Only count views with meaningful watch time (>2 seconds), once per viewer per hour.
  if (secondsWatched > 2 && firstEngagementInWindow("view", userClipId, engagementViewerKey(req, viewerId))) {
    // Atomic increment — computing viewCount + 1 in JS from an earlier read
    // loses concurrent views.
    const [updated] = await db
      .update(userClipsTable)
      .set({ viewCount: sql`${userClipsTable.viewCount} + 1` })
      .where(eq(userClipsTable.id, userClipId))
      .returning({ viewCount: userClipsTable.viewCount });
    const newViewCount = updated?.viewCount ?? clip.viewCount + 1;
    const newScore = await updateClipScore(userClipId);
    res.json(
      RecordViewResponse.parse({
        ok: true,
        viewCount: newViewCount,
        shareCount: clip.shareCount,
        likeCount: clip.likeCount,
        score: newScore,
      })
    );
    return;
  }

  res.json(
    RecordViewResponse.parse({
      ok: false,
      viewCount: clip.viewCount,
      shareCount: clip.shareCount,
      likeCount: clip.likeCount,
      score: clip.score,
    })
  );
});

router.post("/user-clips/:id/share", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) {
    unauthenticatedResponse(res, req);
    return;
  }
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = RecordShareParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const userClipId = params.data.id;
  const [clip] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, userClipId));
  if (!clip) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (isSoftDeletedClip(clip)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  if (!(await viewerCanSeeClip(clip, userId))) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  // Atomic increment — see the view handler above. One counted share per
  // person per clip per hour, so the ranking is not a loop of POSTs.
  let newShareCount = clip.shareCount;
  let newScore = clip.score;
  if (firstEngagementInWindow("share", userClipId, engagementViewerKey(req, userId))) {
    const [updatedShare] = await db
      .update(userClipsTable)
      .set({ shareCount: sql`${userClipsTable.shareCount} + 1` })
      .where(eq(userClipsTable.id, userClipId))
      .returning({ shareCount: userClipsTable.shareCount });
    newShareCount = updatedShare?.shareCount ?? clip.shareCount + 1;
    newScore = await updateClipScore(userClipId);
  }

  // Start the poster now, in the background. WhatsApp fetches the card within
  // seconds of the link being pasted, and a card whose og:image 404s is cached
  // as a card with no image — by the platform, not by us, and for a long time.
  // Not awaited: the share must not wait on FFmpeg.
  void ensureClipPoster(clip).catch(() => {});

  res.json(
    RecordShareResponse.parse({
      ok: true,
      viewCount: clip.viewCount,
      shareCount: newShareCount,
      likeCount: clip.likeCount,
      score: newScore,
    })
  );
});

router.get("/feed", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  const blockedIds = userId ? await blockedUserIdsFor(userId) : new Set<number>();

  // Get the set of creator IDs the current user follows
  let followedIds: number[] = [];
  if (userId) {
    const follows = await db
      .select({ followeeId: followsTable.followeeId })
      .from(followsTable)
      .where(eq(followsTable.followerId, userId));
    followedIds = follows.map((f) => f.followeeId);
  }

  // Fetch all clips with their creator info, ordered by engagement score
  const rows = await db
    .select({
      id: userClipsTable.id,
      userId: userClipsTable.userId,
      videoId: userClipsTable.videoId,
      title: userClipsTable.title,
      startTime: userClipsTable.startTime,
      endTime: userClipsTable.endTime,
      cropPath: userClipsTable.cropPath,
      aspectRatio: userClipsTable.aspectRatio,
      likeCount: userClipsTable.likeCount,
      viewCount: userClipsTable.viewCount,
      shareCount: userClipsTable.shareCount,
      score: userClipsTable.score,
      visibility: userClipsTable.visibility,
      isHidden: userClipsTable.isHidden,
      createdAt: userClipsTable.createdAt,
      sourceRecordingId: userClipsTable.sourceRecordingId,
      footageRequestId: userClipsTable.footageRequestId,
      creatorId: usersTable.id,
      creatorName: usersTable.name,
      creatorPosition: usersTable.position,
    })
    .from(userClipsTable)
    .innerJoin(usersTable, eq(userClipsTable.userId, usersTable.id))
    .orderBy(desc(userClipsTable.score), desc(userClipsTable.createdAt));

  // Filter by visibility and admin-hidden status
  const visible = rows.filter((row) => {
    if (blockedIds.has(row.creatorId)) return false;
    if ((row as { isHidden?: boolean }).isHidden) return false;
    if (row.visibility === "public") return true;
    if (row.visibility === "private") return row.creatorId === userId;
    // Match clips are seen by that match's players on the match page, not in the public feed.
    if (row.visibility === "match") return row.creatorId === userId;
    if (!userId) return false;
    if (row.creatorId === userId) return true;
    return followedIds.includes(row.creatorId);
  });

  // Check which clips the current user has liked
  let likedSet = new Set<number>();
  // Map of clipId -> array of { userId, name } (capped at 3) for followers who liked that clip
  let socialLikesMap = new Map<number, { userId: number; name: string }[]>();

  if (userId && visible.length > 0) {
    const visibleIds = visible.map((r) => r.id);
    const liked = await db
      .select({ userClipId: likesTable.userClipId })
      .from(likesTable)
      .where(
        and(
          eq(likesTable.userId, userId),
          inArray(likesTable.userClipId, visibleIds)
        )
      );
    likedSet = new Set(liked.map((l) => l.userClipId).filter((id): id is number => id !== null));

    // Fetch social likes: followers of current user who liked visible clips
    const socialLikerIds = followedIds.filter((id) => !blockedIds.has(id));
    if (socialLikerIds.length > 0) {
      const socialRows = await db
        .select({
          userClipId: likesTable.userClipId,
          likerUserId: usersTable.id,
          likerName: usersTable.name,
        })
        .from(likesTable)
        .innerJoin(usersTable, eq(likesTable.userId, usersTable.id))
        .where(
          and(
            inArray(likesTable.userClipId, visibleIds),
            inArray(likesTable.userId, socialLikerIds)
          )
        );

      for (const row of socialRows) {
        if (row.userClipId === null) continue;
        const clipId = row.userClipId;
        const arr = socialLikesMap.get(clipId) ?? [];
        if (arr.length < 3) {
          arr.push({ userId: row.likerUserId, name: row.likerName });
          socialLikesMap.set(clipId, arr);
        }
      }
    }
  }

  const streamlessIds = await streamlessStorageClipIds(visible);
  const result = await Promise.all(visible.map(async (row) => {
    const media = await clipMediaUrls(row, null, streamlessIds.has(row.id));
    return ({
    id: row.id,
    userId: row.userId,
    videoId: row.videoId,
    title: row.title,
    startTime: parseFloat(row.startTime),
    endTime: parseFloat(row.endTime),
    cropPath: row.cropPath,
    aspectRatio: row.aspectRatio,
    likeCount: row.likeCount,
    viewCount: row.viewCount,
    shareCount: row.shareCount,
    score: row.score,
    isLiked: likedSet.has(row.id),
    visibility: row.visibility,
    thumbnailUrl: media.thumbnailUrl,
    playbackUrl: media.playbackUrl,
    createdAt: row.createdAt.toISOString(),
    creatorId: row.creatorId,
    creatorName: row.creatorName,
    creatorPosition: row.creatorPosition ?? null,
    socialLikes: socialLikesMap.get(row.id) ?? [],
    });
  }));

  res.json(GetFeedResponse.parse(result));
});

/**
 * POST /user-clips/:id/export
 * Kick off a background FFmpeg render + Bunny Storage upload.
 * Returns immediately with { status: "pending" | "done", url? }.
 * If already exported, returns the cached URL without re-rendering.
 */
router.post("/user-clips/:id/export", async (req, res): Promise<void> => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = parseInt(rawId, 10);
  if (isNaN(clipId)) { res.status(400).json({ error: "Invalid clip id" }); return; }

  const accessibleClip = await getExportAccessibleClip(req, clipId);
  if (accessibleClip === false) { unauthenticatedResponse(res, req); return; }
  const clip = accessibleClip;

  if (!clip) { res.status(404).json({ error: "Clip not found" }); return; }
  if (isLiveVideoId(clip.videoId)) {
    res.status(400).json({ error: "Live stream clips cannot be exported. The recording must be uploaded to Bunny Stream first." });
    return;
  }
  if (clip.exportedUrl) {
    const probe = await probeExportObject(clip.exportedUrl);
    if (probe.state === "exists") {
      // The existing file is served either way; the row is only marked done
      // when no re-render is pending (see promoteExistingExport).
      await promoteExistingExport(clip, probe.url);
      res.json({ status: "done", url: probe.url });
      return;
    }
    if (probe.state === "unverified") {
      res.status(503).json({ status: "unverified", reason: "Export availability could not be verified." });
      return;
    }
    if (clip.exportStatus === "expired") {
      res.status(410).json({ status: "expired", error: "This clip is no longer available." });
      return;
    }
  } else if (clip.exportStatus === "expired") {
    res.status(410).json({ status: "expired", error: "This clip is no longer available." });
    return;
  }
  // Already exported — return the cached URL immediately (no re-render)
  if (clip.exportStatus === "done" && clip.exportedUrl) {
    res.json({ status: "done", url: clip.exportedUrl });
    return;
  }
  if (isInternalPendingStatus(clip.exportStatus)) {
    res.json({ status: "pending" });
    return;
  }

  // Method A fetches the public camera-original playlist and only needs Bunny
  // Storage for its completed export. Without Storage, Method B still renders
  // directly from the same 4K original.
  if (!isBunnyStorageConfigured()) {
    if (!isBackupExportConfigured()) {
      res.status(400).json({ error: "Export is not configured on this server" });
      return;
    }
    logger.warn({ clipId, storage: isBunnyStorageConfigured() }, "Primary export Storage is not configured — using the backup renderer");
    await db
      .update(userClipsTable)
      .set({ exportStatus: "pending" })
      .where(eq(userClipsTable.id, clipId));
    const exportRevision = replacementRevision(clip);
    const outcome = await reconcileBackup({ ...clip, exportStatus: "pending" }, {
      overlayUrl: await overlayUrlForClip(clip),
      cacheMs: 0,
      exportRevision,
    });
    res.json(outcome.state === "done" ? { status: "done", url: outcome.url } : { status: "pending" });
    return;
  }

  // Render already in progress *in this process*.
  //
  // Deliberately not `|| clip.exportStatus === "pending"`: that column is
  // persisted but `inFlight` is not, so a process restart mid-render used to
  // strand the row on "pending" forever — /export short-circuited,
  // /export-status kept reporting pending, and there was no reset path even for
  // an admin. A "pending" row this process isn't working on is stale by
  // definition, so fall through and re-render it.
  if (inFlight.has(clipId)) {
    res.json({ status: "pending" });
    return;
  }
  if (clip.exportStatus === "pending") {
    logger.warn({ clipId }, "Re-running export for a clip left pending by a previous process");
  }

  // Mark pending and respond immediately so the client can start polling
  inFlight.add(clipId);
  try {
    await db
      .update(userClipsTable)
      .set({ exportStatus: "pending" })
      .where(eq(userClipsTable.id, clipId));
  } catch (err) {
    // Without this the id stayed in inFlight for the life of the process and
    // every later /export for the clip answered "pending" forever.
    inFlight.delete(clipId);
    throw err;
  }
  res.json({ status: "pending" });

  startBackgroundExport(clip);
});

/**
 * GET /user-clips/:id/export-status
 * Poll this while waiting for a background export to finish.
 * Returns { status: "idle"|"pending"|"done"|"error", url: string|null }.
 */
router.get("/user-clips/:id/export-status", async (req, res): Promise<void> => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = parseInt(rawId, 10);
  if (isNaN(clipId)) { res.status(400).json({ error: "Invalid clip id" }); return; }

  const accessibleClip = await getExportAccessibleClip(req, clipId);
  if (accessibleClip === false) { unauthenticatedResponse(res, req); return; }
  const clip = accessibleClip;

  if (!clip) { res.status(404).json({ error: "Clip not found" }); return; }

  const queue = queueStateFor(clip.id);
  const decided = await exportStatusFor(clip, { verify: req.query.verify === "1" });
  res.json({
    ...decided,
    // Queue position is additive and only meaningful while Method A is
    // pending. A spinner that says "3rd in line" is the difference between
    // waiting and giving up.
    queuePosition: decided.method === "primary" ? queue.position : null,
    queueWaiting: decided.method === "primary" ? queue.waiting : 0,
  });
});

/**
 * Whether a render of this clip is asked for and unsettled — in the row
 * (any pending status) or in this process.
 */
function isExportRenderPending(clip: Pick<typeof userClipsTable.$inferSelect, "id" | "exportStatus">): boolean {
  return isRenderPendingStatus(clip.exportStatus) || inFlight.has(clip.id);
}

/**
 * Record that a clip's existing export object is reachable: mark the row done
 * (and store the probe's canonical URL) — but only from a settled status
 * (`done`, `error`, `expired` or none). Never while a re-render is pending: an
 * admin re-clip keeps the old exportedUrl published until the replacement
 * uploads, and both renderers finish with `UPDATE … WHERE status IN (pending
 * states)`. Promoting here used to make that write match 0 rows, so the new
 * render was uploaded and then silently dropped. The WHERE clause repeats the
 * check so a re-clip queued after this request read the row is not clobbered.
 */
async function promoteExistingExport(
  clip: Pick<typeof userClipsTable.$inferSelect, "id" | "exportStatus" | "exportedUrl">,
  url: string,
): Promise<boolean> {
  if (!clip.exportedUrl || isExportRenderPending(clip)) return false;
  const updated = await db.update(userClipsTable)
    .set({ exportStatus: "done", exportedUrl: url })
    .where(and(
      eq(userClipsTable.id, clip.id),
      eq(userClipsTable.exportedUrl, clip.exportedUrl),
      or(isNull(userClipsTable.exportStatus), notInArray(userClipsTable.exportStatus, RENDER_PENDING_STATUSES)),
    ))
    .returning({ id: userClipsTable.id });
  return updated.length > 0;
}

/**
 * What the client should be told about a clip's export, and — because the
 * client polls this every two seconds — the place where a failed or lost
 * Method A is handed to Method B while someone is waiting for it.
 *
 * "error" is only returned when both methods have failed (or Method B is not
 * configured). `verify` additionally checks, right before the client downloads,
 * that a finished export can still be fetched; one that cannot is re-rendered
 * instead of handed over as a broken download.
 */
async function exportStatusFor(
  clip: typeof userClipsTable.$inferSelect,
  opts: { verify?: boolean } = {},
): Promise<{
  status: "idle" | "pending" | "done" | "error" | "expired" | "unverified";
  url: string | null;
  progress: string | null;
  method: "primary" | "backup" | null;
  backupProgress: number | null;
  backupStage: string | null;
  reason?: string;
}> {
  const primaryActive = inFlight.has(clip.id);
  const primaryElapsedMs = primaryRunningForMs(clip.id);
  const base = {
    url: null,
    progress: null,
    method: null,
    backupProgress: null,
    backupStage: null,
  } as const;

  if (clip.exportedUrl) {
    const probe = await probeExportObject(clip.exportedUrl);
    if (probe.state === "exists") {
      // A reachable older export stays what viewers see while a re-render
      // (admin re-clip, recovery) is pending, but the row is not marked done:
      // that would make the new render's completion update nothing.
      await promoteExistingExport(clip, probe.url);
      return { ...base, status: "done", url: probe.url };
    }
    if (probe.state === "unverified") {
      return { ...base, status: "unverified", reason: "unverified" };
    }
    if (clip.exportStatus === "expired") return { ...base, status: "expired", reason: "expired" };
  } else if (clip.exportStatus === "expired") {
    return { ...base, status: "expired", reason: "expired" };
  }
  if (clip.exportStatus === "done" && clip.exportedUrl) {
    // The file is gone (deleted from storage, vps1 retention) or its host is
    // down. Re-render it rather than hand the user a failed download.
    const wasBackup = isBackupExportRef(clip.exportedUrl);
    logger.warn({ clipId: clip.id, backup: wasBackup }, "Finished export is not reachable — re-rendering");
    await db
      .update(userClipsTable)
      .set({ exportStatus: "pending" })
      .where(eq(userClipsTable.id, clip.id));
    clip = { ...clip, exportStatus: "pending" };
    // A lost Method A file is re-rendered by Method A (Method B takes over if
    // that fails); a lost Method B file goes straight back to Method B.
    if (
      !wasBackup
      && !primaryActive
      && BUNNY_VIDEO_GUID_RE.test(clip.videoId)
      && isBunnyStorageConfigured()
    ) {
      inFlight.add(clip.id);
      startBackgroundExport(clip);
      return { ...base, status: "pending", progress: "fetching", method: "primary" };
    }
  }

  if (clip.exportStatus === "expired") {
    return { ...base, status: "expired", reason: "expired" };
  }

  if (isLocalFallbackPendingStatus(clip.exportStatus)) {
    return {
      ...base,
      status: "pending",
      progress: primaryActive ? exportProgress.get(clip.id) ?? null : null,
      method: "primary",
    };
  }

  if (isVps1PendingStatus(clip.exportStatus)) {
    const isOverflow = clip.exportStatus === PENDING_VPS1_OVERFLOW;
    const outcome = await reconcileBackup(clip, {
      overlayUrl: await overlayUrlForClip(clip),
      primaryActive: isOverflow && primaryActive && primaryElapsedMs != null,
      primaryRunningForMs: primaryElapsedMs,
      cacheMs: 0,
    });
    switch (outcome.state) {
      case "done":
        return { ...base, status: "done", url: outcome.url, method: "backup", backupProgress: 100 };
      case "running":
        return {
          ...base,
          status: "pending",
          progress: "backup",
          method: "backup",
          backupProgress: outcome.progress,
          backupStage: outcome.stage,
        };
      case "failed":
        if (isOverflow) {
          await fallbackOverflowToLocal(clip);
          return { ...base, status: "pending", method: "primary" };
        }
        return { ...base, status: "error", reason: outcome.exportStatus };
      case "unavailable":
        if (isOverflow && (
          !isBackupExportConfigured() ||
          Date.now() - outcome.since > BACKUP_UNREACHABLE_GIVE_UP_MS
        )) {
          await fallbackOverflowToLocal(clip);
          return { ...base, status: "pending", method: "primary" };
        }
        if (!isOverflow && (
          !isBackupExportConfigured() ||
          Date.now() - outcome.since > BACKUP_UNREACHABLE_GIVE_UP_MS
        )) {
          await db
            .update(userClipsTable)
            .set({ exportStatus: "error" })
            .where(and(
              eq(userClipsTable.id, clip.id),
              eq(userClipsTable.exportStatus, PENDING_VPS1_AFTER_PRIMARY),
            ));
          return { ...base, status: "error", reason: "both_unavailable" };
        }
        return {
          ...base,
          status: "pending",
          progress: "backup",
          method: "backup",
          backupProgress: 0,
        };
    }
  }

  // Method A is working on it here and has not been going implausibly long:
  // report its progress.
  if (clip.exportStatus === "pending" && primaryActive) {
    return { ...base, status: "pending", progress: exportProgress.get(clip.id) ?? null, method: "primary" };
  }

  // A plain pending row with no local renderer may be stale (restart or another
  // instance). Keep the existing status-poll handoff for those legacy states.
  if (clip.exportStatus !== "pending" && clip.exportStatus !== "error") {
    return { ...base, status: "idle" };
  }
  if (!isBackupExportConfigured()) {
    return { ...base, status: clip.exportStatus === "error" ? "error" : "pending" };
  }

  const outcome: BackupOutcome = await reconcileBackup(clip, { overlayUrl: await overlayUrlForClip(clip) });
  switch (outcome.state) {
    case "done":
      return { ...base, status: "done", url: outcome.url, method: "backup", backupProgress: 100 };
    case "running":
      if (clip.exportStatus === "error") {
        // Method A had already given up; the row is live again while B works.
        await db
          .update(userClipsTable)
          .set({ exportStatus: "pending" })
          .where(and(eq(userClipsTable.id, clip.id), eq(userClipsTable.exportStatus, "error")));
      }
      return {
        ...base,
        status: "pending",
        progress: "backup",
        method: "backup",
        backupProgress: outcome.progress,
        backupStage: outcome.stage,
      };
    case "failed":
      return { ...base, status: "error", reason: outcome.exportStatus };
    case "unavailable": {
      const stuckFor = Date.now() - outcome.since;
      if (stuckFor > BACKUP_UNREACHABLE_GIVE_UP_MS) {
        // Method A is not rendering this clip and Method B cannot be reached.
        await db
          .update(userClipsTable)
          .set({ exportStatus: "error" })
          .where(and(eq(userClipsTable.id, clip.id), eq(userClipsTable.exportStatus, "pending")));
        return { ...base, status: "error", reason: "both_unavailable" };
      }
      return { ...base, status: "pending", progress: "backup", method: "backup", backupProgress: 0 };
    }
  }
}


/**
 * The rolling-30-day download ledger for one user.
 *
 * Reads a window's worth of rows, not a counter: see lib/downloadQuota.ts for
 * why the allowance is rolling rather than per calendar month.
 */
async function loadQuotaContext(
  userId: number,
  now: Date,
  clipId?: number,
  tx: Pick<typeof db, "select"> = db,
): Promise<{
  events: DownloadEvent[];
  unlimited: boolean;
  limit: number;
  windowDays: number;
  downloadsEnabled: boolean;
}> {
  const [user] = await tx
    .select({ plan: usersTable.plan, academyId: usersTable.academyId })
    .from(usersTable)
    .where(eq(usersTable.id, userId));

  // Resolve the admin-configurable values for THIS user before reading their
  // ledger, because the window length decides which rows count.
  const settings = await getAllSettings({
    userId,
    academyId: user?.academyId ?? null,
    fieldId: await fieldIdForClip(clipId),
    at: now,
  });
  const limit = Number(settings["downloads.limit"]);
  const windowDays = Number(settings["downloads.windowDays"]);
  const downloadsEnabled = settings["downloads.enabled"] !== false;

  const windowStart = new Date(now.getTime() - (windowDays + 1) * 86_400_000);
  const rows = await tx
    .select({ at: clipDownloadsTable.createdAt, clipId: clipDownloadsTable.clipId })
    .from(clipDownloadsTable)
    .where(and(
      eq(clipDownloadsTable.userId, userId),
      sql`${clipDownloadsTable.createdAt} > ${windowStart.toISOString()}`,
    ));

  return {
    events: rows.map((r) => ({ at: r.at, clipId: r.clipId ?? -1 })),
    unlimited: (user?.plan ?? "free") !== "free",
    limit,
    windowDays,
    downloadsEnabled,
  };
}

/**
 * The field a clip was recorded at, for field-scoped settings.
 *
 * Best-effort by design: a clip whose recording cannot be matched simply has no
 * field scope, which means field rules do not apply to it. That is the correct
 * outcome, not an error, so this never throws and never blocks a download.
 */
export async function fieldIdForClip(clipId?: number): Promise<number | null> {
  if (!clipId) return null;
  try {
    const [row] = await db
      .select({ videoId: userClipsTable.videoId, fieldId: recordingsTable.fieldId })
      .from(userClipsTable)
      .innerJoin(recordingsTable, like(recordingsTable.videoUrl, sql`'%' || ${userClipsTable.videoId} || '%'`))
      .where(eq(userClipsTable.id, clipId))
      .limit(1);
    if (row?.fieldId != null) return row.fieldId;

    const [ownerRequest] = await db
      .select({ fieldId: footageRequestsTable.fieldId })
      .from(userClipsTable)
      .innerJoin(footageRequestsTable, eq(footageRequestsTable.videoId, userClipsTable.videoId))
      .where(eq(userClipsTable.id, clipId))
      .limit(1);
    return ownerRequest?.fieldId ?? null;
  } catch {
    return null;
  }
}


/**
 * Decide and record a download as one serialised operation.
 *
 * The previous shape — read the ledger, decide, then insert — has a race that a
 * five-download allowance makes easy to hit: two downloads of different clips
 * arriving together both read four-of-five used, both conclude they have a slot,
 * and both insert. The user gets six. Nothing surfaces it; the counter is simply
 * wrong from then on, and the 5/5 event either fires twice or not at all.
 *
 * A row lock on the user closes it. The lock is on `users` rather than on the
 * ledger because there is no ledger row to lock when the account is at zero —
 * you cannot lock what does not exist yet — and every download for one account
 * has to serialise against the same thing whether or not they have downloaded
 * before.
 *
 * Borrowed from the parallel implementation on claim-identity-binding, which got
 * this right where this one did not.
 */
export async function reserveDownload(
  userId: number,
  clipId: number,
  now: Date,
): Promise<
  | { outcome: "disabled" }
  | { outcome: "refused"; state: ReturnType<typeof evaluateQuota> }
  | { outcome: "allowed"; state: ReturnType<typeof evaluateQuota>; limitReachedNow: boolean }
> {
  return db.transaction(async (tx) => {
    // Serialise every download for this account against this row.
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);

    const ctx = await loadQuotaContext(userId, now, clipId, tx);
    if (!ctx.downloadsEnabled) return { outcome: "disabled" as const };

    const decision = consumeQuota(ctx.events, clipId, now, {
      unlimited: ctx.unlimited,
      limit: ctx.limit,
      windowDays: ctx.windowDays,
    });
    if (!decision.allowed) return { outcome: "refused" as const, state: decision.state };

    if (decision.shouldRecord) {
      await tx.insert(clipDownloadsTable).values({ userId, clipId, createdAt: now });
    }
    return {
      outcome: "allowed" as const,
      state: decision.state,
      limitReachedNow: decision.limitReachedNow,
    };
  });
}

/**
 * A highlight reel's download: every clip in it is a download, as if each
 * had been downloaded on its own — a clip already downloaded inside the
 * window costs nothing again, and the reel is refused (nothing recorded)
 * unless all of its new clips fit. A reel is therefore never a way round the
 * allowance, and downloading the same reel twice costs nothing the second time.
 */
export async function reserveReelDownload(
  userId: number,
  clipIds: number[],
  now: Date,
): Promise<
  | { outcome: "disabled" }
  | { outcome: "refused"; state: ReturnType<typeof evaluateQuota>; needed: number }
  | { outcome: "allowed"; state: ReturnType<typeof evaluateQuota> }
> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    // Field rules from the reel's last clip, whose venue brands it.
    const ctx = await loadQuotaContext(userId, now, clipIds[clipIds.length - 1], tx);
    if (!ctx.downloadsEnabled) return { outcome: "disabled" as const };
    const events = [...ctx.events];
    const record: number[] = [];
    let state = evaluateQuota(events, now, { unlimited: ctx.unlimited, limit: ctx.limit, windowDays: ctx.windowDays });
    for (const clipId of clipIds) {
      const decision = consumeQuota(events, clipId, now, {
        unlimited: ctx.unlimited, limit: ctx.limit, windowDays: ctx.windowDays,
      });
      if (!decision.allowed) {
        const fresh = clipIds.filter((id) => !ctx.events.some((e) => e.clipId === id)).length;
        return { outcome: "refused" as const, state: evaluateQuota(ctx.events, now, { unlimited: ctx.unlimited, limit: ctx.limit, windowDays: ctx.windowDays }), needed: fresh };
      }
      if (decision.shouldRecord) {
        record.push(clipId);
        events.push({ at: now, clipId });
      }
      state = decision.state;
    }
    if (record.length) {
      await tx.insert(clipDownloadsTable).values(record.map((clipId) => ({ userId, clipId, createdAt: now })));
    }
    return { outcome: "allowed" as const, state };
  });
}

/**
 * GET /user-clips/download-quota
 *
 * The counter and reset date the UI shows. Surfaced as its own endpoint and read
 * before the user taps Download, not after: a limit nobody can see is an error
 * message, and a visible one is the conversion trigger.
 */
router.get("/user-clips/download-quota", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) { unauthenticatedResponse(res, req); return; }
  const now = new Date();
  const { events, unlimited, limit, windowDays } = await loadQuotaContext(userId, now);
  res.json(toQuotaResponse(evaluateQuota(events, now, { unlimited, limit, windowDays })));
});

/**
 * GET /user-clips/:id/share-link
 *
 * The public URL for a clip, and its poster. The token in the path is derived
 * server-side and never leaves this endpoint, which is what stops the share
 * space being walkable by counting ids.
 *
 * Kept out of openapi.yaml alongside /export, /export-status and /download,
 * which are also operational rather than data endpoints.
 */
router.get("/user-clips/:id/share-link", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) { unauthenticatedResponse(res, req); return; }

  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = parseInt(rawId, 10);
  if (isNaN(clipId)) { res.status(400).json({ error: "Invalid clip id" }); return; }

  const [clip] = await db
    .select()
    .from(userClipsTable)
    .where(eq(userClipsTable.id, clipId));
  if (!clip) { res.status(404).json({ error: "Clip not found" }); return; }
  if (isSoftDeletedClip(clip)) { res.status(404).json({ error: "Clip not found" }); return; }
  if (await isBlockedEitherWay(userId, clip.userId)
    || (clip.isHidden && clip.userId !== userId)) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }
  const [viewer] = await db.select({ isAdmin: usersTable.isAdmin }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const highlighted = await db.select({ id: weeklyHighlightsTable.id }).from(highlightClipsTable)
    .innerJoin(weeklyHighlightsTable, eq(weeklyHighlightsTable.id, highlightClipsTable.highlightId))
    .where(and(eq(highlightClipsTable.clipId, clipId), eq(weeklyHighlightsTable.status, "published"),
      or(isNull(weeklyHighlightsTable.userId), eq(weeklyHighlightsTable.userId, userId)))).limit(1);
  if (clip.userId !== userId && clip.visibility !== "public" && !viewer?.isAdmin && !highlighted.length) {
    res.status(404).json({ error: "Clip not found" });
    return;
  }

  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0] || req.get("host") || "";
  const base = (process.env.PUBLIC_SHARE_BASE_URL || process.env.PUBLIC_BASE_URL || `${proto}://${host}`).replace(/\/$/, "");
  const cardPath = shareCardPath(clip.id);

  void ensureClipPoster(clip).catch(() => {});

  res.json({
    shareUrl: `${base}${cardPath}`,
    posterUrl: `${base}${cardPath}/poster.jpg`,
    ready: clip.exportStatus === "done" && !!clip.exportedUrl,
  });
});

/** GET /user-clips/:id/playback redirects the authorized viewer to Bunny CDN. */
router.get("/user-clips/:id/playback", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) { unauthenticatedResponse(res, req); return; }
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = parseInt(rawId, 10);
  if (isNaN(clipId)) { res.status(400).json({ error: "Invalid clip id" }); return; }
  // The three lookups are independent: run them together.
  const [[clip], [viewer], highlightAccess] = await Promise.all([
    db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId)),
    db.select({ isAdmin: usersTable.isAdmin }).from(usersTable).where(eq(usersTable.id, userId)).limit(1),
    db.select({ id: weeklyHighlightsTable.id })
      .from(highlightClipsTable).innerJoin(weeklyHighlightsTable, eq(weeklyHighlightsTable.id, highlightClipsTable.highlightId))
      .where(and(eq(highlightClipsTable.clipId, clipId), eq(weeklyHighlightsTable.status, "published"),
        or(isNull(weeklyHighlightsTable.userId), eq(weeklyHighlightsTable.userId, userId)))).limit(1),
  ]);
  if (clip && clip.userId !== userId && !viewer?.isAdmin && !highlightAccess?.length) {
    res.status(404).json({ error: "Export not available" });
    return;
  }
  if (!clip || isSoftDeletedClip(clip) || !clip.exportedUrl) {
    res.status(404).json({ error: "Export not available" });
    return;
  }
  const cdnUrl = clip.exportStatus === "done"
    ? getClipExportCdnUrl(clip.id, clip.exportedUrl)
    : null;
  if (cdnUrl) {
    res.set("Cache-Control", "private, max-age=300");
    res.redirect(302, cdnUrl);
    return;
  }
  const probe = await probeExportObject(clip.exportedUrl);
  if (probe.state === "missing") {
    res.status(clip.exportStatus === "expired" ? 410 : 404).json({
      error: clip.exportStatus === "expired" ? "This clip is no longer available." : "Export not available",
    });
    return;
  }
  if (probe.state === "unverified") {
    res.status(503).json({ error: "Export availability could not be verified." });
    return;
  }
  if (clip.exportStatus !== "done" || probe.url !== clip.exportedUrl) {
    await promoteExistingExport(clip, probe.url);
  }
  const refreshedCdnUrl = getClipExportCdnUrl(clip.id, probe.url);
  if (refreshedCdnUrl) {
    res.set("Cache-Control", "private, max-age=300");
    res.redirect(302, refreshedCdnUrl);
    return;
  }
  res.status(503).json({ error: "This export is not available on the playback CDN.", code: "direct_cdn_unavailable" });
});

router.get("/user-clips/:id/download", async (req, res): Promise<void> => {
  const userId = await getLocalUserId(req);
  if (!userId) { unauthenticatedResponse(res, req); return; }

  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = parseInt(rawId, 10);
  if (isNaN(clipId)) { res.status(400).json({ error: "Invalid clip id" }); return; }

  const [clip] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
  const [viewer] = await db.select({ isAdmin: usersTable.isAdmin }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const featured = await db.select({ id: weeklyHighlightsTable.id }).from(highlightClipsTable)
    .innerJoin(weeklyHighlightsTable, eq(weeklyHighlightsTable.id, highlightClipsTable.highlightId))
    .where(and(eq(highlightClipsTable.clipId, clipId), eq(weeklyHighlightsTable.status, "published"),
      or(isNull(weeklyHighlightsTable.userId), eq(weeklyHighlightsTable.userId, userId)))).limit(1);

  if (!clip || (clip.userId !== userId && !viewer?.isAdmin && !featured.length) || isSoftDeletedClip(clip) || !clip.exportedUrl) {
    res.status(404).json({ error: "Export not ready" });
    return;
  }
  if (clip.exportStatus === "expired" || isBackupExportRef(clip.exportedUrl)) {
    const probe = await probeExportObject(clip.exportedUrl);
    if (probe.state === "exists") {
      if (await promoteExistingExport(clip, probe.url)) clip.exportStatus = "done";
      clip.exportedUrl = probe.url;
    } else if (clip.exportStatus === "expired" && probe.state === "missing") {
      res.status(410).json({ error: "This clip is no longer available.", unavailable: true });
      return;
    } else if (clip.exportStatus === "expired" && probe.state === "unverified") {
      res.status(503).json({ error: "Export availability could not be verified. Please try again later.", retry: false });
      return;
    }
  }

  // ── the free tier's rolling allowance ───────────────────────────────────
  const now = new Date();
  const reservation = await reserveDownload(userId, clipId, now);

  // A global off switch, checked inside the same decision: an admin turning
  // downloads off means off, including for accounts that are not metered.
  if (reservation.outcome === "disabled") {
    res.status(403).json({ error: "Downloads are currently disabled" });
    return;
  }
  if (reservation.outcome === "refused") {
    res.status(402).json({
      error: "Download limit reached",
      quota: toQuotaResponse(reservation.state),
    });
    return;
  }
  if (reservation.limitReachedNow) {
    // The 5/5 event. Emitted exactly once per user per time they hit the wall —
    // the reservation is serialised, so two concurrent downloads cannot both
    // believe they were the one that hit it. The hit-limit-to-conversion rate is
    // the only clean read on whether five is the right number. A structured log
    // line rather than a call into an analytics SDK: this is the one place the
    // event is emitted, so pointing it somewhere else later is a one-line change.
    logger.info(buildLimitReachedEvent(userId, clipId, reservation.state, now), "Download quota limit reached");
  }

  res.setHeader("X-Download-Quota-Used", String(reservation.state.used));
  res.setHeader("X-Download-Quota-Limit", String(reservation.state.limit));
  if (reservation.state.resetAt) res.setHeader("X-Download-Quota-Reset", reservation.state.resetAt.toISOString());

  const safeName = clip.title.replace(/[^a-z0-9_\-]/gi, "_") || "clip";

  // Abort the upstream fetch if the client goes away mid-download. Without this
  // a viewer closing the tab leaves the Bunny response body draining into a
  // detached stream for the length of the file.
  const abort = new AbortController();
  let upstream: Response | null = null;
  let upstreamNodeStream: Readable | null = null;
  let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const abortUpstream = () => {
    if (!abort.signal.aborted) abort.abort();
    upstreamNodeStream?.destroy();
    void upstreamReader?.cancel().catch(() => {});
  };
  // Per-request listeners only, removed when the handler ends. The socket is
  // shared by every request on a keep-alive connection: listeners added to it
  // here used to pile up (MaxListenersExceededWarning after a few downloads)
  // and kept each finished request's closure alive. `res` emits "close" when
  // the client goes away, so the socket itself needs no listener.
  req.once("aborted", abortUpstream);
  res.once("close", abortUpstream);

  try {
    try {
      // Either method's file: Bunny Storage for Method A, vps1 for Method B.
      upstream = await fetchExportObject(clip.exportedUrl, { signal: abort.signal });
    } catch (err) {
      logger.error({ err, clipId, backup: isBackupExportRef(clip.exportedUrl) }, "Could not reach the finished export");
    }
    if (!upstream || !upstream.ok || !upstream.body) {
      await upstream?.body?.cancel().catch(() => {});
      // The finished file cannot be served. Put the clip back into the export
      // pipeline (Method A, with Method B behind it) instead of leaving a "done"
      // row that fails every download; the client sees "pending" and waits.
      if (!abort.signal.aborted) {
        logger.error({ clipId, status: upstream?.status ?? null }, "Finished export unavailable — re-rendering");
        const recovery = await exportStatusFor(clip, { verify: true }).catch(() => null);
        if (clip.exportStatus === "expired" && recovery?.reason === "expired") {
          if (!res.headersSent) res.status(410).json({ error: "This clip is no longer available.", unavailable: true });
          return;
        }
        if (!res.headersSent) res.status(503).json({ error: "Your clip is being prepared again. Try in a minute.", retry: true });
      }
      return;
    }

    if (clip.exportStatus !== "done") {
      await promoteExistingExport(clip, clip.exportedUrl);
    }
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}.mp4"`);
    forwardExportContentLength(res, upstream, false);

    const nodeStream = readableFromUpstream(
      upstream.body as ReadableStream<Uint8Array>,
      (reader) => { upstreamReader = reader; },
    );
    upstreamNodeStream = nodeStream;
    try {
      await pipeline(nodeStream, res);
    } catch (err) {
      // Client disconnects land here too; they are not worth an error log.
      if (!abort.signal.aborted) logger.error({ err, clipId }, "Error proxying clip download");
      if (!res.headersSent) res.status(500).json({ error: "Download failed" });
    }
  } finally {
    req.off("aborted", abortUpstream);
    res.off("close", abortUpstream);
  }
});

// ── The player's end screen (2026-10-25) ──────────────────────────────────
// Which card goes after his clip and which numbers are on it. The venue
// decides whether there is an end screen at all (Admin → Branding); the
// player chooses among the cards it has switched on.

async function ownClipForEndScreen(req: Parameters<typeof getLocalUserId>[0], rawId: unknown) {
  const userId = await getLocalUserId(req);
  if (!userId) return { error: "auth" as const };
  const clipId = parseInt(String(Array.isArray(rawId) ? rawId[0] : rawId), 10);
  if (isNaN(clipId)) return { error: "bad" as const };
  const [clip] = await db.select().from(userClipsTable)
    .where(and(eq(userClipsTable.id, clipId), eq(userClipsTable.userId, userId)));
  if (!clip || isSoftDeletedClip(clip)) return { error: "missing" as const };
  return { clip };
}

function brandingClipOf(clip: typeof userClipsTable.$inferSelect, endScreen?: unknown) {
  return {
    id: clip.id,
    userId: clip.userId,
    academyId: clip.academyId,
    matchCode: clip.matchCode,
    footageRequestId: clip.footageRequestId,
    videoId: clip.videoId,
    endScreen: endScreen === undefined ? clip.endScreen : endScreen,
  };
}

router.get("/user-clips/:id/end-screen", async (req, res): Promise<void> => {
  const found = await ownClipForEndScreen(req, req.params.id);
  if (found.error === "auth") { unauthenticatedResponse(res, req); return; }
  if (found.error === "bad") { res.status(400).json({ error: "Invalid clip id" }); return; }
  if (!found.clip) { res.status(404).json({ error: "Clip not found" }); return; }
  const clip = found.clip;
  const fieldId = await fieldIdForClip(clip.id);
  const options = await endScreenOptions(brandingClipOf(clip), fieldId, {
    academyId: clip.academyId, fieldId, userId: clip.userId,
  });
  res.json({ ...options, aspectRatio: clip.aspectRatio, exportStatus: publicExportStatus(clip.exportStatus) });
});

router.put("/user-clips/:id/end-screen", async (req, res): Promise<void> => {
  const found = await ownClipForEndScreen(req, req.params.id);
  if (found.error === "auth") { unauthenticatedResponse(res, req); return; }
  if (found.error === "bad") { res.status(400).json({ error: "Invalid clip id" }); return; }
  if (!found.clip) { res.status(404).json({ error: "Clip not found" }); return; }
  const clip = found.clip;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const choice = cleanChoice(body);
  if (body.card != null && body.card !== "auto" && choice.card === undefined) { res.status(400).json({ error: "Unknown card" }); return; }
  if (Array.isArray(body.stats) && (choice.stats?.length ?? 0) !== new Set(body.stats).size) {
    res.status(400).json({ error: `Pick up to ${MAX_CARD_STATS} numbers from the list` });
    return;
  }
  const stored = choice.card === undefined && !choice.stats ? null : choice;
  const changed = JSON.stringify(cleanChoice(clip.endScreen)) !== JSON.stringify(cleanChoice(stored));
  await db.update(userClipsTable).set({ endScreen: stored }).where(eq(userClipsTable.id, clip.id));
  const fieldId = await fieldIdForClip(clip.id);
  const options = await endScreenOptions(brandingClipOf(clip, stored), fieldId, {
    academyId: clip.academyId, fieldId, userId: clip.userId,
  });
  // Nothing to re-render when the venue has no end screen: the choice is kept for when it does.
  const rerender = changed && options.enabled ? await rerenderForEndScreen(clip.id) : "unchanged";
  logger.info({ clipId: clip.id, choice: stored, rerender }, "Player changed his clip's end screen");
  res.json({ ...options, rerender });
});

router.get("/user-clips/:id/end-screen/preview.png", async (req, res): Promise<void> => {
  const found = await ownClipForEndScreen(req, req.params.id);
  if (found.error === "auth") { unauthenticatedResponse(res, req); return; }
  if (found.error === "bad") { res.status(400).json({ error: "Invalid clip id" }); return; }
  if (!found.clip) { res.status(404).json({ error: "Clip not found" }); return; }
  const clip = found.clip;
  // The choice being considered, not yet saved: ?card=player&stats=goals,distance
  const q = req.query as Record<string, unknown>;
  const choice = cleanChoice({
    card: typeof q.card === "string" ? q.card : undefined,
    stats: typeof q.stats === "string" && q.stats ? q.stats.split(",") : undefined,
  });
  const fieldId = await fieldIdForClip(clip.id);
  const temps: string[] = [];
  try {
    const card = await endScreenFor(brandingClipOf(clip, choice), fieldId,
      { academyId: clip.academyId, fieldId, userId: clip.userId }, temps);
    if (!card) { res.status(404).json({ error: "This clip has no end screen" }); return; }
    const png = await renderPreviewPng({
      look: card.spec.look,
      what: card.spec.kind,
      dims: PREVIEW_DIMS[clip.aspectRatio === "9:16" ? "9:16" : "16:9"],
      blur: card.blur,
      dim: card.dim,
      spec: card.spec,
    });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(png);
  } catch (err) {
    logger.error({ err, clipId: clip.id }, "Could not draw the end screen preview");
    if (!res.headersSent) res.status(500).json({ error: "Preview failed" });
  } finally {
    for (const t of temps) cleanupTempFile(t);
  }
});

export default router;
