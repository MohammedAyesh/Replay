import { useState, useEffect, useCallback, useRef, useMemo, type FormEvent, type ReactNode } from "react";
import { FieldConsolePaymentsQueue, FieldConsolesTab } from "@/components/admin/field-consoles-tab";
import { ReviewerSignInLinksPanel } from "@/components/admin/ReviewerSignInLinksPanel";
import { useAuth } from "@/lib/auth";
import { useLocation } from "wouter";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import {
  Eye, EyeOff, UserCheck, UserX, Shield, ShieldOff, Trash2, Plus, Save, X,
  ExternalLink, Image, RefreshCw, Search, Pencil, ChevronDown, ChevronUp,
  GraduationCap, Video, Check, Radio, Square, AlertTriangle,
  Play, Clock, CheckCircle2, XCircle, Loader2, ExternalLink as LinkIcon,
  CalendarDays, ChevronLeft, ChevronRight,
  Download, Upload,
} from "lucide-react";
import Hls from "hls.js";
import { useToast } from "@/hooks/use-toast";
import {
  canDecodeUhd,
  canUseH264Playback,
  chooseRecordedPlaybackStage,
  createUhdStallGuard,
  directStoragePlaylistForSourceUrl,
  hasSavedPlaybackPreference,
  isStreamlessStorageUrl,
  isUhdPlaylistAvailable,
  readPlaylistFrameRate,
  readUhdPlaybackPreference,
  writeUhdPlaybackPreference,
  type UhdPlaybackPreference,
} from "@/lib/uhdPlayback";
import {
  isStorageFallbackRemembered,
  isStorageMirrorPlaylistAvailable,
  markStorageMirrorPlaybackFailed,
  StorageFallbackRecovery,
  storageMirrorCandidateForUrl,
  supportsHevcPlayback,
} from "@/lib/recordingPlayback";
import { HlsPlayer as SharedHlsPlayer } from "@/components/HlsPlayer";
import AdminVarTab from "@/components/admin/AdminVarTab";
import CreativePackPanel from "@/components/admin/CreativePackPanel";
import { StreamingPanel } from "@/components/StreamingPanel";
import { CameraHealthCard } from "@/components/camera-setup";
import StatPaymentsTab from "@/components/admin/StatPaymentsTab";
import { ReportsTab } from "@/components/admin/ReportsTab";
import { useAdminReports } from "@/lib/safety-api";
import { useLocale, useTranslation } from "@/i18n";
import { TrackingAlignmentCheck } from "@/components/TrackingAlignmentCheck";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getAdminRecordingMatchWindow } from "@/lib/admin-recording-match-window";
import { parseFormatCVideoTitle } from "@workspace/api-zod";
import SettingsTab from "@/components/admin/SettingsTab";
import DemoLeadsTab from "@/components/admin/DemoLeadsTab";
import WhatsappTab from "@/components/admin/WhatsappTab";
import MetaAdsTab from "@/components/admin/MetaAdsTab";
import AnalysisTab from "@/components/admin/AnalysisTab";
import BrandingTab from "@/components/admin/BrandingTab";
import CreativeMusicTab from "@/components/admin/CreativeMusicTab";
import TemplateLibraryTab from "@/components/admin/TemplateLibraryTab";
import { WeeklyHighlightsTab } from "@/components/admin/WeeklyHighlightsTab";
import { adminNavigationCopy } from "@/components/admin/admin-navigation-copy";
import { ADMIN_DEFAULT_PATH, getLegacyAdminRedirect } from "@/components/admin/admin-routes";
import { AdminWallets } from "@/components/admin/MetaAdsWalletTemplates";
import { AdApprovals } from "@/components/admin/MetaAdsTab";
import { useAdminAdRequests, useAdminWallets } from "@/lib/meta-ads-api";
import { useAdminStatUnlocks } from "@/lib/match-api";
import { useAdminVenuePayments } from "@/lib/venue-api";
import {
  getGetFeedQueryKey,
  getListClipsQueryKey,
  getListUserClipsQueryKey,
  getGetMeQueryKey,
  getGetAccountStatsQueryKey,
  getGetUserProfileQueryKey,
  getListSavedClipsQueryKey,
  getGetBunnyCollectionsQueryKey,
  getGetFieldQueryKey,
  getGetFieldVideosQueryKey,
  getGetFieldRecordingsQueryKey,
  getGetRecordingViewersQueryKey,
  useGetRecordingViewers,
  getGetAdminRecordingMatchOptionsQueryKey,
  useGetAdminRecordingMatchOptions,
  useLinkAdminRecordingToMatch,
  type RecordingViewer,
  getListBannersQueryKey,
  getListAdminCameraSetupCamerasQueryKey,
  getListAdminAcademiesQueryKey,
  getListAcademyMembersQueryKey,
  useListAdminAcademies,
  useListAcademyMembers,
  useAddAcademyMember,
  useRemoveAcademyMemberRole,
  useListAdminCameraSetupCameras,
  type AcademyMemberRole,
  type AdminOwnerRecording,
  type AdminRecordingMatchOption,
  type AdminRecordingMatchResponse,
  type AdminRecordingLinkResponse,
} from "@workspace/api-client-react";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");


// ─── Types ────────────────────────────────────────────────────────────────────

interface AdminClip {
  id: number;
  userId: number;
  videoId: string;
  title: string;
  visibility: string;
  isHidden: boolean;
  hiddenReason: string | null;
  likeCount: number;
  viewCount: number;
  shareCount: number;
  score: number;
  createdAt: string;
  thumbnailUrl: string | null;
  playbackUrl: string | null;
  startTime: number;
  endTime: number;
  aspectRatio: string;
  exportStatus: string | null;
  exportedUrl: string | null;
  renderProgress: string | null;
  queuePosition: number | null;
  queueWaiting: number;
  failureReason: string | null;
  userName: string;
  userEmail: string;
}

type Camera4kBatchView = {
  batchKey: string;
  status: "scheduled" | "running" | "paused" | "completed";
  paused: boolean;
  workerActive: boolean;
  scopeSeeded: boolean;
  scopeCutoff: string;
  totalCount: number;
  completedCount: number;
  failedCount: number;
  skippedCount: number;
  startedAt: string | null;
  completedAt: string | null;
  currentClipId: number | null;
  currentClipStartedAt: string | null;
  sourceProbeSummary: Array<{
    recordingId: number;
    videoId: string;
    recordingDate: string;
    timeSlot: string | null;
    state: "ready" | "unavailable";
    reason: string | null;
  }>;
  failures: Array<{
    clipId: number;
    status: string;
    failureReason: string | null;
    elapsedMs: number | null;
  }>;
};

interface ExportRepairResult {
  clipId: number; userId: number; userName: string; userEmail: string; title: string;
  currentStatus: string; exportedUrl: string; probe: "exists" | "missing" | "unverified";
  bytes: number | null; changed: boolean; newStatus: string; newUrl: string;
}
interface ExportRepairReport {
  action: "dry_run" | "apply";
  results: ExportRepairResult[];
  totals: { exists: number; missing: number; unverified: number; changed: number };
}

interface AdminUser {
  id: number;
  name: string;
  email: string;
  isAdmin: boolean;
  isDisabled: boolean;
  isGuest: boolean;
  profileComplete: boolean;
  phone: string | null;
  position: string | null;
  age: number | null;
  gender: string | null;
  clerkId: string | null;
  createdAt: string;
  academyId: number | null;
}

interface AdminAccessUser {
  id: number;
  name: string;
  email: string;
  isAdmin: boolean;
  isDisabled: boolean;
  isGuest: boolean;
  academyId: number | null;
  fieldIds: number[];
  lastSeenAt: string | null;
}

interface AdminAccessField {
  id: number;
  name: string;
  owners: Array<{ userId: number; name: string; email: string }>;
}

interface AdminField {
  id: number;
  name: string;
  location: string;
  courts: number;
  weight: number;
  thumbnailUrl: string | null;
  isHidden: boolean;
  lastRecordedAt: string | null;
  bunnyGuid: string | null;
  cameraId: string | null;
}

interface FootageOwnerAssignment {
  id: number;
  fieldId: number;
  fieldName: string;
  userId: number;
  name: string;
  email: string;
  createdAt: string;
}

interface FootageBillingField {
  fieldId: number;
  fieldName: string;
  owner: { fieldId: number; userId: number; name: string; email: string } | null;
  chargedFils: number;
  paidFils: number;
  balanceFils: number;
}

interface FootagePayment {
  id: number;
  fieldId: number;
  amountFils: number;
  method: string;
  note: string | null;
  createdAt: string;
  recordedBy: string;
}

interface FootageCancellationRequest {
  id: number;
  footageRequestId: number;
  fieldId: number;
  fieldName: string;
  ownerName: string;
  ownerEmail: string;
  startLocal: string;
  endLocal: string;
  amountFils: number;
  reason: string;
  status: "pending" | "approved" | "declined";
  adminNote: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

interface AdminFailedFootageRequest {
  id: number;
  fieldId: number;
  fieldName: string;
  ownerName: string | null;
  ownerEmail: string | null;
  academyName: string | null;
  cameraId: string;
  startLocal: string;
  endLocal: string;
  message: string | null;
  updatedAt: string;
}

/**
 * The camera-to-pitch calibration, as the server summarises it.
 *
 * It belongs to the camera, not to a recording: a camera on a mast sees the
 * same pitch the same way every night, so one upload covers every recording
 * that camera has ever shot and every one it ever will. It used to be uploaded
 * per recording, which meant re-uploading the same grid nightly and being
 * unable to fix a bad calibration before the 14-day retention window ate it.
 */
interface PitchModelSummary {
  calibrationId: string | null;
  fittedAt: string | null;
  calibratedAspectRatio?: number | null;
  gridRows: number;
  gridColumns: number;
  pitchWidthMetres: number;
  pitchHeightMetres: number;
}

interface AdminCamera {
  id: string;
  name: string;
  pitchModel: PitchModelSummary | null;
  pitchModelUpdatedAt: string | null;
  fields: Array<{ id: number; name: string }>;
  trackedRecordings: number;
}

interface AdminMatch {
  id: number;
  fieldId: number;
  fieldName: string;
  fieldCameraId: string | null;
  title: string;
  scheduledStart: string;
  scheduledEnd: string;
  status: string;
  autoStartLive: boolean;
  liveStartedAt: string | null;
  liveStoppedAt: string | null;
  createdAt: string;
}

interface AdminRecording {
  id: number;
  fieldId: number;
  fieldName: string | null;
  court: string;
  date: string;
  timeSlot: string;
  duration: string;
  score: string | null;
  videoUrl: string;
  bunnyTitle?: string | null;
  ownerBookingTitle?: string | null;
  thumbnailUrl?: string | null;
  uhdPlaybackUrl?: string | null;
  hasUhdPlayback?: boolean;
  has8kPlayback?: boolean;
  isVisible: boolean;
  hasTrackingBundle?: boolean;
  trackingSegmentCount?: number | null;
  trackingFrameCoverage?: string | null;
  trackingVideoStartSeconds?: number | null;
  hasIdentityMap?: boolean;
  identityMapMatchesBundle?: boolean;
  matchRoom?: { code: string; url: string } | null;
}

interface VideoReplacementChange {
  table: string;
  rowId: number;
  field: string;
  oldValue: string;
  newValue: string;
}

interface VideoReplacementResult {
  mode: "dry_run" | "applied";
  recordingId: number;
  oldVideoId: string;
  newVideoId: string;
  changes: VideoReplacementChange[];
  /** Set when the current video is failed or missing and its length could not be compared. */
  lengthCheck?: { note: string | null } | null;
}

interface ClaimDispute {
  id: number;
  recordingId: number;
  recordingLabel: string;
  claimantUserId: number;
  claimantName: string;
  claimantEmail: string;
  personId: string;
  supportCount: number;
  acceptedAnswerCount: number;
  supportPercent: number;
  state: string;
  currentOwnerUserId: number | null;
  currentOwnerName: string | null;
  createdAt: string;
}

interface AdminRecordingPlayerMetric {
  userId: number;
  displayName: string;
  email: string;
  playerStats: {
    minutesPlayed: number;
    distanceMetres: number | null;
    averageSpeedMetresPerSecond: number | null;
  };
  topSpeedMetresPerSecond: number | null;
  topSpeedUsableTimeFraction: number | null;
}

function calibrationDateLabel(value: string | null | undefined): string {
  return value ? value.slice(0, 10) : "unknown date";
}

function calibrationLabel(model: PitchModelSummary | null | undefined): string {
  if (!model) return "No valid pitch model";
  if (!model.calibrationId || !model.fittedAt || typeof model.calibratedAspectRatio !== "number") {
    return "Legacy pitch model · reattach required";
  }
  return `Calibration ${model.calibrationId} · fitted ${calibrationDateLabel(model.fittedAt)}`;
}

function calibrationAspectLabel(model: PitchModelSummary | null | undefined): string {
  return typeof model?.calibratedAspectRatio === "number"
    ? `${model.calibratedAspectRatio.toFixed(4)} aspect`
    : "aspect ratio unavailable";
}

interface AdminBanner {
  id: string;
  title: string;
  upperSubtext: string;
  lowerSubtext: string;
  hyperlink: string | null;
  imageUrl: string;
}

interface AdminAcademy {
  id: number;
  name: string;
  contactPhone: string | null;
  fieldId: number;
  fieldName: string;
  fieldLocation: string;
  daysOfWeek: string[];
  description: string | null;
  logoUrl: string | null;
  introVideoUrl: string | null;
  liveAccess: boolean;
  cameraIds: string[];
  recordingCount: number;
}

interface AdminSchedule {
  id: number;
  fieldId: number;
  dayOfWeek: number | null;
  allowedDate: string | null;
  startTime: string;
  endTime: string;
  label: string | null;
}

interface FieldVideo {
  guid: string;
  title: string;
  collectionName?: string;
  thumbnailUrl: string;
  playbackUrl: string;
  duration: number; // seconds
}

function bunnyGuidFromRecordingUrl(videoUrl: string): string | null {
  return videoUrl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i)?.[0] ?? null;
}

function AdminClipPlayer({
  clip,
  onClose,
  onReclip,
  isReclipping,
}: {
  clip: AdminClip;
  onClose: () => void;
  onReclip: (clip: AdminClip) => void | Promise<void>;
  isReclipping: boolean;
}) {
  const exportReady = clip.exportStatus === "done" && !!clip.exportedUrl;
  const displayStatus = clip.exportedUrl
    ? clip.exportStatus ?? "unknown"
    : "missing";
  const isPortrait = clip.aspectRatio === "9:16" || clip.aspectRatio === "9/16";
  // The authorization endpoint redirects to Bunny; video bytes stay on its CDN.
  const playbackUrl = `${basePath}/api/admin/clips/${clip.id}/playback`;
  const [playbackError, setPlaybackError] = useState(false);

  return (
    <div
      className="fixed inset-0 z-[80] bg-black/80 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Clip preview: ${clip.title}`}
    >
      <div className="w-full max-w-3xl rounded-2xl overflow-hidden border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-zinc-800">
          <div className="min-w-0">
            <p className="text-white font-semibold truncate">{clip.title}</p>
            <p className="text-zinc-500 text-xs truncate">{clip.userName} · {clip.userEmail}</p>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800"
            aria-label="Close preview"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="bg-black flex min-h-[240px] max-h-[78vh] items-center justify-center overflow-y-auto p-3">
          {exportReady ? (
            <div className="flex w-full flex-col items-center gap-2">
              <p className="text-xs font-medium text-zinc-300">Exported clip</p>
              {playbackError ? (
                <p className="px-6 text-center text-sm text-red-400">
                  Could not load the exported clip. Try again or re-clip it.
                </p>
              ) : (
                <video
                  key={`${clip.id}:${clip.exportedUrl}`}
                  src={playbackUrl}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => {
                    setPlaybackError(true);
                  }}
                  className="max-h-[72vh] max-w-full rounded-lg bg-black object-contain"
                  style={{
                    aspectRatio: isPortrait ? "9 / 16" : "16 / 9",
                    width: isPortrait ? "auto" : "100%",
                    height: isPortrait ? "min(72vh, 720px)" : "auto",
                    maxWidth: "100%",
                    maxHeight: "72vh",
                  }}
                  aria-label="Exported clip"
                />
              )}
            </div>
          ) : (
            <div className="max-w-md px-6 py-8 text-center">
              <p className="text-white text-sm font-semibold">Export not ready</p>
              <p className="mt-2 text-zinc-300 text-sm">
                Export status: <span className="font-medium text-amber-300">{displayStatus}</span>
              </p>
              {clip.exportStatus === "pending" && (
                <p className="mt-1 text-zinc-400 text-xs">
                  {clip.renderProgress
                    ? `Re-clip ${clip.renderProgress}`
                    : clip.queuePosition != null && clip.queuePosition > 0
                      ? `Queued · ${clip.queuePosition} ahead`
                      : "Waiting for render"}
                  {clip.queueWaiting > 0 ? ` · ${clip.queueWaiting} waiting` : ""}
                </p>
              )}
              {clip.failureReason && (
                <p className="mt-2 break-words text-left text-xs text-red-400">
                  Last re-clip failure: {clip.failureReason}
                </p>
              )}
              <button
                type="button"
                onClick={() => void onReclip(clip)}
                disabled={isReclipping}
                className="mt-4 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:cursor-wait disabled:opacity-50"
              >
                {isReclipping ? "Queueing…" : "Re-clip"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── SD-pull types ────────────────────────────────────────────────────────────

interface SdHourInfo {
  hour: number;
  segments: number;
  bytes: number;
}

interface SdAvailability {
  cam: string;
  date: string;
  totalSegments: number;
  hours: SdHourInfo[];
}

type JobPhase = "search" | "download" | "assemble" | "upload" | "encode" | "done" | "failed";

/** Unified type covering both the new rich playback-engine shape and older HQ job shapes. */
interface PlaybackJob {
  jobId: string;
  // camera id — may be "cam" (old) or "cameraId" (new); normalise at read time
  cam?: string;
  cameraId?: string;
  source?: string;
  title?: string;
  // status: new engine uses "running"/"done"/"failed"; old engine had more values
  status: "running" | "done" | "failed" | "cancelled" | "queued" | "searching" | "downloading" | "waiting_for_camera" | "assembling" | "uploading";
  phase?: JobPhase;
  percent?: number;
  // requested window — new engine wraps in {start,end}; old engine has top-level start/end
  requested?: { start: string; end: string };
  start?: string;
  end?: string;
  // segments — new engine: {total,done,failed}; old engine: plain number
  segments?: { total: number; done: number; failed: number } | number;
  // bytes — new engine: {downloaded,total}; old engine: bytesExpected/bytesDownloaded
  bytes?: { downloaded: number; total: number };
  bytesExpected?: number;
  bytesDownloaded?: number;
  rate?: number;      // MB/s
  eta?: number | null; // seconds; null during encode
  workers?: number; // active parallel streams
  workerCeiling?: number; // maximum streams this job will use
  message?: string;
  startedAt?: string;
  updatedAt?: string;
  createdAt?: string;
  videoId?: string | null;
  playbackUrl?: string | null; // new field name
  playback?: string | null;    // old field name
  recordingImport?: { recordingId: number; created: boolean } | { error: string };
  error?: string | null;
  note?: string; // old downloading note
  engine?: string; // which pull method actually ran: "playback" | "download"
}

interface LiveJobRef {
  cam: string;
  jobId: string;
  initialJob: PlaybackJob;
  /** Saved so the retry button can re-submit the identical request. */
  savedRequest?: { date: string; startHour: number; endHour: number; title: string; camera: Camera; source: "playback" | "sd" | "ftp" };
}

/** Off-schedule FTP store on vps1 (ops/gapstore): footage the camera pushes in
 *  the hours its SD recording schedule leaves out, kept on a rolling 100 GB basis. */
interface FtpAvailability {
  cam: string;
  clips: Array<{ start: string; end: string; seconds: number; bytes: number | null }>;
  earliest?: string | null; // "YYYY-MM-DD HH:MM:SS" Amman local
  latest?: string | null;
  note?: string;
  date?: string;
  hours?: Array<{ hour: number; seconds: number; segments: number; bytes: number }>;
  usedBytes?: number;
  capBytes?: number;
}

// ─── API helpers ──────────────────────────────────────────────────────────────

class ApiFetchError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiFetchError";
    this.status = status;
  }
}

function errorMessageFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as { error?: unknown; message?: unknown };
  if (typeof record.error === "string" && record.error.trim()) return record.error;
  if (typeof record.message === "string" && record.message.trim()) return record.message;
  return null;
}

async function apiFetch(path: string, opts?: RequestInit) {
  const isMultipart = typeof FormData !== "undefined" && opts?.body instanceof FormData;
  const res = await fetch(`${basePath}/api${path}`, {
    credentials: "include",
    headers: {
      ...(isMultipart ? {} : { "Content-Type": "application/json" }),
      ...(opts?.headers ?? {}),
    },
    ...opts,
  });
  if (!res.ok) {
    let message: string | null = null;
    try {
      message = errorMessageFromBody(await res.clone().json());
    } catch {
      // The status below is the useful fallback for non-JSON responses.
    }
    throw new ApiFetchError(res.status, message ?? String(res.status));
  }
  if (res.status === 204) return null;
  return res.json();
}

function adminRequestErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiFetchError && (error.status === 401 || error.status === 403)) {
    return "Not signed in as an admin — sign in again and retry";
  }
  if (error instanceof ApiFetchError && error.message === "No user found with that email") {
    return "No user with that email — ask them to sign up first";
  }
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

// ─── Clips Tab ────────────────────────────────────────────────────────────────

function ClaimDisputesTab() {
  const [disputes, setDisputes] = useState<ClaimDispute[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDisputes(await apiFetch("/admin/claim-match/disputes"));
    } catch {
      setNotice("Could not load claim disputes.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const resolve = async (dispute: ClaimDispute, winnerUserId: number) => {
    setWorking(dispute.id);
    setNotice(null);
    try {
      await apiFetch(`/admin/claim-match/disputes/${dispute.id}`, {
        method: "PATCH",
        body: JSON.stringify({ winnerUserId }),
      });
      setNotice("Claim transferred and the previous owner was released.");
      await load();
    } catch {
      setNotice("Could not resolve this dispute.");
    } finally {
      setWorking(null);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-white text-sm font-semibold">Claim disputes</h2>
        <p className="text-zinc-500 text-xs mt-1">A disputed claimant is never confirmed or awarded clips until you choose the owner.</p>
      </div>
      {notice && <div className="rounded-xl bg-amber-500/10 px-3 py-2 text-sm text-amber-300">{notice}</div>}
      {loading ? <div className="py-16 text-center text-zinc-500">Loading…</div> : disputes.length === 0 ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-10 text-center text-sm text-zinc-500">No disputes waiting for review.</div>
      ) : disputes.map((dispute) => (
        <div key={dispute.id} className="rounded-xl border border-amber-500/20 bg-zinc-900 p-4 space-y-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-white">{dispute.recordingLabel}</p>
              <p className="mt-1 text-xs text-zinc-400">Person {dispute.personId} · {Math.round(dispute.supportPercent)}% support from {dispute.acceptedAnswerCount} accepted answers</p>
            </div>
          </div>
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            <div className="rounded-lg bg-zinc-800/70 p-3">
              <p className="text-[10px] uppercase tracking-wide text-zinc-500">Current owner</p>
              <p className="mt-1 text-zinc-200">{dispute.currentOwnerName ?? "Unassigned"}</p>
              {dispute.currentOwnerUserId && <button disabled={working === dispute.id} onClick={() => void resolve(dispute, dispute.currentOwnerUserId!)} className="mt-2 text-xs font-semibold text-primary hover:underline">Keep current owner</button>}
            </div>
            <div className="rounded-lg bg-zinc-800/70 p-3">
              <p className="text-[10px] uppercase tracking-wide text-zinc-500">Pending claimant</p>
              <p className="mt-1 text-zinc-200">{dispute.claimantName}</p>
              <p className="text-xs text-zinc-500">{dispute.claimantEmail}</p>
              <button disabled={working === dispute.id} onClick={() => void resolve(dispute, dispute.claimantUserId)} className="mt-2 text-xs font-semibold text-primary hover:underline">Transfer to claimant</button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Camera4kReclipBatchPanel() {
  const [batch, setBatch] = useState<Camera4kBatchView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/admin/clips/4k-reclip-batch") as { batch: Camera4kBatchView | null };
      setBatch(response.batch);
    } catch {
      setBatch(null);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const togglePause = async () => {
    if (!batch || working || batch.status === "completed") return;
    setWorking(true);
    try {
      await apiFetch("/admin/clips/4k-reclip-batch", {
        method: "PATCH",
        body: JSON.stringify({ action: batch.paused ? "resume" : "pause" }),
      });
      await load();
    } finally {
      setWorking(false);
    }
  };

  const startOrResume = async () => {
    if (working || batch?.status === "completed") return;
    setWorking(true);
    try {
      await apiFetch("/admin/clips/4k-reclip-batch/start", { method: "POST" });
      await load();
    } finally {
      setWorking(false);
    }
  };

  const percentage = batch && batch.totalCount > 0
    ? Math.round((batch.completedCount + batch.failedCount + batch.skippedCount) / batch.totalCount * 100)
    : 0;
  const unavailableSources = batch?.sourceProbeSummary.filter((source) => source.state === "unavailable") ?? [];

  return (
    <section
      className="rounded-xl border border-cyan-900/70 bg-cyan-950/20 p-4 space-y-3"
      data-testid="card-camera-4k-reclip-batch"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Camera-original 4K re-clip batch</h3>
          <p className="mt-1 text-xs text-zinc-400">
            Runs only after an admin starts it, one clip at a time from 22:00–06:00 UTC. Clips without a saved presentation snapshot are skipped and keep their existing export.
          </p>
        </div>
        {!batch ? (
          <button
            type="button"
            onClick={() => void startOrResume()}
            disabled={working || !loaded}
            data-testid="button-camera-4k-batch-start"
            className="rounded-lg border border-cyan-700 bg-cyan-950/60 px-3 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-900/70 disabled:opacity-50"
          >
            {working ? "Starting…" : "Start batch"}
          </button>
        ) : batch.status !== "completed" && batch.workerActive && !batch.paused ? (
          <button
            type="button"
            onClick={() => void togglePause()}
            disabled={working}
            data-testid="button-camera-4k-batch-pause"
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-white hover:bg-zinc-800 disabled:opacity-50"
          >
            {working ? "Saving…" : "Pause batch"}
          </button>
        ) : batch.status !== "completed" ? (
          <button
            type="button"
            onClick={() => void startOrResume()}
            disabled={working}
            data-testid="button-camera-4k-batch-resume"
            className="rounded-lg border border-cyan-700 bg-cyan-950/60 px-3 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-900/70 disabled:opacity-50"
          >
            {working ? "Starting…" : batch.paused || batch.status === "paused" ? "Resume batch" : "Start batch"}
          </button>
        ) : null}
      </div>
      {!loaded ? (
        <p className="text-xs text-zinc-500" data-testid="status-camera-4k-batch-loading">Loading batch status…</p>
      ) : !batch ? (
        <p className="text-xs text-zinc-400" data-testid="status-camera-4k-batch-not-created">
          The batch is inactive until an admin starts it. No exports will change before then.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-300">
            <span data-testid="status-camera-4k-batch-state">Status: {batch.status}</span>
            {batch.scopeSeeded
              ? <span>{batch.completedCount + batch.failedCount + batch.skippedCount} / {batch.totalCount} processed</span>
              : <span>Checking recording sources…</span>}
            {batch.currentClipId != null && (
              <span data-testid="text-camera-4k-current-clip">Rendering clip #{batch.currentClipId}</span>
            )}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-zinc-800" aria-label={`Batch progress ${percentage}%`}>
            <div className="h-full bg-cyan-400 transition-all" style={{ width: `${percentage}%` }} />
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            <div className="rounded-lg bg-zinc-900/80 p-2"><span className="text-zinc-500">Replaced</span><p className="mt-1 font-semibold text-emerald-300">{batch.completedCount}</p></div>
            <div className="rounded-lg bg-zinc-900/80 p-2"><span className="text-zinc-500">Failed</span><p className="mt-1 font-semibold text-rose-300">{batch.failedCount}</p></div>
            <div className="rounded-lg bg-zinc-900/80 p-2"><span className="text-zinc-500">Skipped</span><p className="mt-1 font-semibold text-amber-300">{batch.skippedCount}</p></div>
            <div className="rounded-lg bg-zinc-900/80 p-2"><span className="text-zinc-500">Remaining</span><p className="mt-1 font-semibold text-white">{Math.max(0, batch.totalCount - batch.completedCount - batch.failedCount - batch.skippedCount)}</p></div>
          </div>
          {batch.status === "completed" && batch.skippedCount > 0 && (
            <p className="rounded-lg border border-amber-900/70 bg-amber-950/30 p-3 text-xs text-amber-100" data-testid="text-camera-4k-skipped-summary">
              No existing export was replaced for the skipped clips. Their original captions, overlays, and end-card settings were not saved, so an exact re-render could not be verified.
            </p>
          )}
          {unavailableSources.length > 0 && (
            <div className="space-y-1 text-xs text-amber-200" data-testid="list-camera-4k-unavailable-sources">
              <p className="font-semibold">Recordings excluded because 4K was unavailable</p>
              {unavailableSources.map((source) => (
                <p key={source.recordingId} data-testid={`text-camera-4k-source-${source.recordingId}`}>
                  Recording #{source.recordingId} · {source.recordingDate} {source.timeSlot ?? ""} · {source.reason}
                </p>
              ))}
            </div>
          )}
          {batch.failures.length > 0 && (
            <div className="max-h-40 space-y-1 overflow-auto text-xs" data-testid="list-camera-4k-batch-failures">
              <p className="font-semibold text-rose-200">Failed or skipped clips</p>
              {batch.failures.map((failure) => (
                <p key={failure.clipId} data-testid={`text-camera-4k-failure-${failure.clipId}`} className="text-zinc-300">
                  Clip #{failure.clipId} · {failure.status} · {failure.failureReason ?? "No reason recorded"}
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ClipsTab() {
  const [clips, setClips] = useState<AdminClip[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [selectedPlayer, setSelectedPlayer] = useState<number | null>(null);
  const [bulkWorking, setBulkWorking] = useState(false);
  const [clipWorkingId, setClipWorkingId] = useState<number | null>(null);
  const [sourceChecks, setSourceChecks] = useState<Record<number, { status: string; reason: string | null }>>({});
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [playingClip, setPlayingClip] = useState<AdminClip | null>(null);
  const [repairUserId, setRepairUserId] = useState("303");
  const [repairMinId, setRepairMinId] = useState("525");
  const [repairMaxId, setRepairMaxId] = useState("581");
  const [repairReport, setRepairReport] = useState<ExportRepairReport | null>(null);
  const [repairWorking, setRepairWorking] = useState(false);
  const queryClient = useQueryClient();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch("/admin/clips");
      setClips(data ?? []);
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const hasPendingExports = clips.some((clip) => clip.exportStatus === "pending");
  useEffect(() => {
    if (!hasPendingExports) return;
    const timer = window.setInterval(async () => {
      try {
        const data = await apiFetch("/admin/clips");
        setClips(data ?? []);
      } catch { /* keep the latest progress until the next poll */ }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasPendingExports]);

  const invalidateFeeds = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: getGetFeedQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListClipsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
  }, [queryClient]);

  const toggleHidden = async (clip: AdminClip) => {
    const isHidden = !clip.isHidden;
    await apiFetch(`/admin/clips/${clip.id}`, {
      method: "PATCH",
      body: JSON.stringify({ isHidden }),
    });
    setClips((prev) => prev.map((c) => c.id === clip.id
      ? { ...c, isHidden, hiddenReason: isHidden ? (c.hiddenReason === "deleted" ? "deleted" : "admin") : null }
      : c));
    invalidateFeeds();
  };

  const deleteClip = async (clip: AdminClip) => {
    if (!confirm(`Hide "${clip.title}"? The clip and its MP4 will remain stored, and an admin can restore it.`)) return;
    setDeleting(clip.id);
    try {
      await apiFetch(`/admin/clips/${clip.id}`, { method: "DELETE" });
      setClips((prev) => prev.map((c) => c.id === clip.id
        ? { ...c, isHidden: true, hiddenReason: "deleted" }
        : c));
      invalidateFeeds();
    } catch { /* silent */ }
    setDeleting(null);
  };

  const recordSourceResults = (results: { clipId: number; sourceStatus: string; reason: string | null }[]) => {
    setSourceChecks((current) => ({
      ...current,
      ...Object.fromEntries(results.map((result) => [
        result.clipId,
        { status: result.sourceStatus, reason: result.reason },
      ])),
    }));
  };

  const fetchBulkResults = async <T,>(endpoint: string, clipIds: number[]): Promise<T[]> => {
    const results: T[] = [];
    for (let start = 0; start < clipIds.length; start += 200) {
      const batch = await apiFetch(endpoint, {
        method: "POST",
        body: JSON.stringify({ clipIds: clipIds.slice(start, start + 200) }),
      }) as T[];
      results.push(...batch);
    }
    return results;
  };

  const checkOneSource = async (clip: AdminClip) => {
    setClipWorkingId(clip.id);
    setActionNotice(null);
    try {
      const result = await apiFetch(`/admin/clips/${clip.id}/source-check`, { method: "POST" });
      recordSourceResults([result]);
      const fresh = await apiFetch("/admin/clips");
      setClips(fresh ?? []);
    } catch {
      setActionNotice(`Could not check the source for “${clip.title}”.`);
    }
    setClipWorkingId(null);
  };

  const reclipOne = async (clip: AdminClip) => {
    setClipWorkingId(clip.id);
    setActionNotice(null);
    try {
      const result = await apiFetch(`/admin/clips/${clip.id}/reclip`, { method: "POST" });
      recordSourceResults([result]);
      setActionNotice(
        result.state === "queued" ? `Re-clip queued for “${clip.title}”.`
          : result.state === "already_running" ? `A render is already running for “${clip.title}”.`
            : result.reason ?? `Re-clip skipped for “${clip.title}”.`,
      );
      const fresh = await apiFetch("/admin/clips");
      setClips(fresh ?? []);
    } catch {
      setActionNotice(`Could not queue a re-clip for “${clip.title}”.`);
    }
    setClipWorkingId(null);
  };

  const bulkCheckSources = async () => {
    if (!filtered.length) return;
    setBulkWorking(true);
    setActionNotice(null);
    try {
      const results = await fetchBulkResults<{
        clipId: number;
        sourceStatus: string;
        reason: string | null;
      }>("/admin/clips/source-check", filtered.map((clip) => clip.id));
      recordSourceResults(results);
      const expired = results.filter((result: { sourceStatus: string }) => result.sourceStatus === "expired").length;
      setActionNotice(`Checked ${results.length} sources; ${expired} marked expired.`);
      const fresh = await apiFetch("/admin/clips");
      setClips(fresh ?? []);
    } catch {
      setActionNotice("Could not check the selected clip sources.");
    }
    setBulkWorking(false);
  };

  const bulkReclip = async () => {
    if (!filtered.length) return;
    setBulkWorking(true);
    setActionNotice(null);
    try {
      const results = await fetchBulkResults<{
        clipId: number;
        sourceStatus: string;
        reason: string | null;
        state: string;
      }>("/admin/clips/reclip", filtered.map((clip) => clip.id));
      recordSourceResults(results);
      const queued = results.filter((result: { state: string }) => result.state === "queued").length;
      const skipped = results.length - queued;
      setActionNotice(`Queued ${queued} re-clips; ${skipped} skipped or already running.`);
      const fresh = await apiFetch("/admin/clips");
      setClips(fresh ?? []);
    } catch {
      setActionNotice("Could not queue the selected re-clips.");
    }
    setBulkWorking(false);
  };

  const players = Array.from(
    new Map(clips.map((c) => [c.userId, { id: c.userId, name: c.userName }])).values()
  ).sort((a, b) => a.name.localeCompare(b.name));

  const bulkSetHidden = async (hidden: boolean) => {
    const targets = clips.filter((c) => c.userId === selectedPlayer && c.isHidden !== hidden);
    if (!targets.length) return;
    setBulkWorking(true);
    try {
      for (const clip of targets) {
        await apiFetch(`/admin/clips/${clip.id}`, {
          method: "PATCH",
          body: JSON.stringify({ isHidden: hidden }),
        });
      }
      setClips((prev) =>
        prev.map((c) => c.userId === selectedPlayer ? { ...c, isHidden: hidden } : c)
      );
      invalidateFeeds();
    } catch { /* silent */ }
    setBulkWorking(false);
  };

  const filtered = clips.filter((c) => {
    if (selectedPlayer !== null && c.userId !== selectedPlayer) return false;
    if (!search) return true;
    const q = search.toLowerCase();
    return (
      c.title.toLowerCase().includes(q) ||
      c.userName.toLowerCase().includes(q) ||
      c.userEmail.toLowerCase().includes(q)
    );
  });

  const selectedPlayerClips = selectedPlayer !== null ? clips.filter((c) => c.userId === selectedPlayer) : [];
  const allHidden = selectedPlayerClips.length > 0 && selectedPlayerClips.every((c) => c.isHidden);
  const noneHidden = selectedPlayerClips.every((c) => !c.isHidden);
  const deletedClips = selectedPlayerClips.filter((c) => c.isHidden && c.hiddenReason === "deleted");

  const bulkRestoreDeleted = async () => {
    if (deletedClips.length === 0) return;
    const playerName = deletedClips[0]?.userName ?? "this player";
    if (!window.confirm(
      `Restore ${deletedClips.length} deleted clips for ${playerName}? Clips hidden for moderation will remain hidden.`
    )) return;

    setBulkWorking(true);
    setActionNotice(null);
    const restoredIds = new Set<number>();
    const applyRestoredState = () => {
      setClips((prev) => prev.map((clip) => restoredIds.has(clip.id)
        ? { ...clip, isHidden: false, hiddenReason: null }
        : clip));
      if (restoredIds.size > 0) invalidateFeeds();
    };
    try {
      for (const clip of deletedClips) {
        await apiFetch(`/admin/clips/${clip.id}`, {
          method: "PATCH",
          body: JSON.stringify({ isHidden: false }),
        });
        restoredIds.add(clip.id);
      }
      applyRestoredState();
      setActionNotice(`Restored ${restoredIds.size} deleted clips. Other hidden clips were left unchanged.`);
    } catch {
      applyRestoredState();
      setActionNotice(`Restored ${restoredIds.size} of ${deletedClips.length} clips. Some could not be restored; retry after resolving the error.`);
    } finally {
      setBulkWorking(false);
    }
  };

  const repairRequest = () => ({
    userId: repairUserId.trim() ? Number(repairUserId) : undefined,
    clipIdMin: repairMinId.trim() ? Number(repairMinId) : undefined,
    clipIdMax: repairMaxId.trim() ? Number(repairMaxId) : undefined,
  });
  const previewExportRepair = async () => {
    setRepairWorking(true);
    setRepairReport(null);
    setActionNotice(null);
    try {
      const report = await apiFetch("/admin/clips/export-repair", {
        method: "POST", body: JSON.stringify({ ...repairRequest(), action: "dry_run" }),
      }) as ExportRepairReport;
      setRepairReport(report);
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : "Could not preview export repairs.");
    } finally { setRepairWorking(false); }
  };
  const applyExportRepair = async () => {
    if (!repairReport || repairReport.totals.exists === 0) return;
    if (!window.confirm(`Repair ${repairReport.totals.exists} clips whose exports were verified to exist? Missing and unverified exports will remain unchanged.`)) return;
    setRepairWorking(true);
    try {
      const report = await apiFetch("/admin/clips/export-repair", {
        method: "POST", body: JSON.stringify({ ...repairRequest(), action: "apply", confirmed: true }),
      }) as ExportRepairReport;
      setRepairReport(report);
      await load();
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : "Could not apply export repairs.");
    } finally { setRepairWorking(false); }
  };
  const currentPlayingClip = playingClip
    ? clips.find((clip) => clip.id === playingClip.id) ?? playingClip
    : null;

  return (
    <div className="space-y-4">
      <GlobalClipIntroPanel />
      <Camera4kReclipBatchPanel />
      <section className="rounded-xl border border-zinc-700 bg-zinc-900/70 p-4 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Repair expired clip exports</h3>
          <p className="text-xs text-zinc-400 mt-1">Preview first. Only verified files can be repaired; missing and unverified rows are left untouched.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <label className="text-xs text-zinc-400">User ID<input aria-label="Repair user ID" value={repairUserId} onChange={(e) => { setRepairUserId(e.target.value); setRepairReport(null); }} className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white" /></label>
          <label className="text-xs text-zinc-400">Clip ID from<input aria-label="Repair minimum clip ID" value={repairMinId} onChange={(e) => { setRepairMinId(e.target.value); setRepairReport(null); }} className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white" /></label>
          <label className="text-xs text-zinc-400">Clip ID through<input aria-label="Repair maximum clip ID" value={repairMaxId} onChange={(e) => { setRepairMaxId(e.target.value); setRepairReport(null); }} className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white" /></label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={previewExportRepair} disabled={repairWorking} className="rounded-lg bg-zinc-800 px-3 py-2 text-xs text-white disabled:opacity-50">{repairWorking ? "Checking…" : "Dry-run preview"}</button>
          {repairReport?.action === "dry_run" && repairReport.totals.exists > 0 && <button onClick={applyExportRepair} disabled={repairWorking} className="rounded-lg bg-amber-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Confirm and repair {repairReport.totals.exists} verified</button>}
        </div>
        {repairReport && <div className="space-y-2 text-xs text-zinc-300">
          <p>{repairReport.action === "dry_run" ? "Dry run" : `Applied · ${repairReport.totals.changed} updated`} — {repairReport.totals.exists} exist, {repairReport.totals.missing} missing, {repairReport.totals.unverified} unverified.</p>
          <div className="max-h-64 overflow-auto space-y-1">
            {repairReport.results.map((row) => <div key={row.clipId} className="rounded bg-zinc-950 p-2 break-all">
              <strong>#{row.clipId}</strong> · {row.userName} ({row.userEmail}) · {row.title} · {row.currentStatus} → {row.newStatus} · {row.probe}{row.bytes != null ? ` · ${row.bytes.toLocaleString()} bytes` : ""}{row.changed ? " · updated" : ""}
              {row.newUrl !== row.exportedUrl && <div className="mt-1 text-emerald-300">Storage URL: {row.newUrl}</div>}
            </div>)}
            {repairReport.results.length === 0 && <p>No eligible expired/error clips with an export URL matched these filters.</p>}
          </div>
        </div>}
      </section>
      {/* Player filter row */}
      <div className="flex items-center gap-2">
        <select
          value={selectedPlayer ?? ""}
          onChange={(e) => setSelectedPlayer(e.target.value === "" ? null : Number(e.target.value))}
          className="flex-1 bg-zinc-900 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-primary appearance-none"
        >
          <option value="">All players</option>
          {players.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        {selectedPlayer !== null && (
          <>
            <button
              onClick={() => bulkSetHidden(true)}
              disabled={bulkWorking || allHidden}
              className="px-3 py-2 rounded-xl bg-red-900/40 text-red-400 border border-red-800/50 text-xs font-medium hover:bg-red-900/60 disabled:opacity-40 transition-colors"
              title="Hide all clips from this player"
            >
              <EyeOff className="w-4 h-4" />
            </button>
            <button
              onClick={() => bulkSetHidden(false)}
              disabled={bulkWorking || noneHidden}
              className="px-3 py-2 rounded-xl bg-primary/20 text-primary border border-primary/30 text-xs font-medium hover:bg-primary/30 disabled:opacity-40 transition-colors"
              title="Show all clips from this player"
            >
              <Eye className="w-4 h-4" />
            </button>
            <button
              onClick={() => void bulkRestoreDeleted()}
              disabled={bulkWorking || deletedClips.length === 0}
              className="inline-flex items-center gap-1.5 px-2 py-2 rounded-xl bg-emerald-900/30 text-emerald-300 border border-emerald-800/50 text-[10px] font-medium hover:bg-emerald-900/50 disabled:opacity-40 transition-colors whitespace-nowrap"
              title={`Restore only ${deletedClips.length} deleted clips; other hidden clips stay hidden`}
              aria-label={`Restore ${deletedClips.length} deleted clips`}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Restore deleted ({deletedClips.length})
            </button>
          </>
        )}
      </div>
      {/* Search + count row */}
      <div className="flex items-center gap-3">
        <div className="flex-1 relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search clips or players…"
            className="w-full bg-zinc-900 border border-zinc-700 rounded-xl pl-9 pr-4 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
          />
        </div>
        <span className="text-zinc-500 text-xs shrink-0">{filtered.length} clips</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={bulkCheckSources}
          disabled={bulkWorking || filtered.length === 0}
          className="px-3 py-2 rounded-lg bg-zinc-800 text-zinc-200 text-xs font-medium hover:bg-zinc-700 disabled:opacity-40"
        >
          {bulkWorking ? "Working…" : "Check sources"}
        </button>
        <button
          onClick={bulkReclip}
          disabled={bulkWorking || filtered.length === 0}
          className="px-3 py-2 rounded-lg bg-primary/20 text-primary border border-primary/30 text-xs font-medium hover:bg-primary/30 disabled:opacity-40"
        >
          Re-clip visible ({filtered.length})
        </button>
        {actionNotice && <span role="status" className="text-xs text-zinc-400">{actionNotice}</span>}
      </div>

      {loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : (
        <div className="space-y-2">
          {filtered.map((clip) => (
            <div
              key={clip.id}
              className={cn(
                "flex items-center gap-3 p-3 rounded-xl border transition-colors",
                clip.isHidden
                  ? "bg-zinc-900/50 border-zinc-800 opacity-60"
                  : "bg-zinc-900 border-zinc-800"
              )}
            >
              {clip.thumbnailUrl ? (
                <img
                  src={clip.thumbnailUrl}
                  alt={clip.title}
                  className="w-16 h-10 object-cover rounded-lg flex-shrink-0 bg-zinc-800"
                />
              ) : (
                <div className="w-16 h-10 rounded-lg bg-zinc-800 flex-shrink-0 flex items-center justify-center">
                  <Image className="w-4 h-4 text-zinc-600" />
                </div>
              )}

              <div className="flex-1 min-w-0">
                <p className="text-white text-sm font-medium truncate">{clip.title}</p>
                <p className="text-zinc-500 text-xs truncate">{clip.userName} · {clip.viewCount}v · {clip.likeCount}♥</p>
                {clip.exportStatus === "pending" && (
                  <p className="text-primary text-[10px] mt-1">
                    {clip.renderProgress
                      ? `Re-clip ${clip.renderProgress}`
                      : clip.queuePosition != null && clip.queuePosition > 0
                        ? `Queued · ${clip.queuePosition} ahead`
                        : "Preparing render"}
                    {clip.queueWaiting > 0 ? ` · ${clip.queueWaiting} waiting` : ""}
                  </p>
                )}
                {clip.exportStatus === "expired" && (
                  <p className="text-amber-400 text-[10px] mt-1">Source expired</p>
                )}
                {clip.failureReason && (
                  <p className="text-red-400 text-[10px] mt-1 truncate" title={clip.failureReason}>
                    Last re-clip failure: {clip.failureReason}
                  </p>
                )}
                {sourceChecks[clip.id] && (
                  <p className={cn(
                    "text-[10px] mt-1 truncate",
                    sourceChecks[clip.id].status === "ready" ? "text-emerald-400"
                      : sourceChecks[clip.id].status === "expired" ? "text-amber-400" : "text-zinc-400",
                  )}>
                    Source: {sourceChecks[clip.id].status}
                    {sourceChecks[clip.id].reason ? ` · ${sourceChecks[clip.id].reason}` : ""}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  onClick={() => checkOneSource(clip)}
                  disabled={bulkWorking || clipWorkingId === clip.id}
                  className="px-2 py-2 rounded-lg bg-zinc-800 text-zinc-300 text-[10px] font-medium hover:bg-zinc-700 disabled:opacity-40"
                  title="Check Bunny Stream source"
                >
                  {clipWorkingId === clip.id ? "…" : "Check"}
                </button>
                <button
                  onClick={() => reclipOne(clip)}
                  disabled={bulkWorking || clipWorkingId === clip.id}
                  className="px-2 py-2 rounded-lg bg-primary/15 text-primary text-[10px] font-medium hover:bg-primary/25 disabled:opacity-40"
                  title="Re-render this clip"
                >
                  Re-clip
                </button>
                {clip.isHidden && (
                  <span className="text-[10px] bg-red-900/40 text-red-400 px-2 py-0.5 rounded-full border border-red-800/50">
                    {clip.hiddenReason === "deleted" ? "Deleted · restorable" : "Hidden"}
                  </span>
                )}
                <button
                  onClick={() => setPlayingClip(clip)}
                  className="p-2 rounded-lg bg-primary/15 text-primary hover:bg-primary/25 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title={clip.exportStatus === "done" && clip.exportedUrl ? "Watch exported clip" : "View export status"}
                >
                  <Play className="w-4 h-4 fill-current" />
                </button>
                <button
                  onClick={() => toggleHidden(clip)}
                  className={cn(
                    "p-2 rounded-lg transition-colors",
                    clip.isHidden
                      ? "bg-primary/20 text-primary hover:bg-primary/30"
                      : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white"
                  )}
                  title={clip.isHidden
                    ? (clip.hiddenReason === "deleted" ? "Restore deleted clip" : "Show clip")
                    : "Hide clip"}
                >
                  {clip.isHidden ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                </button>
                <button
                  onClick={() => deleteClip(clip)}
                  disabled={deleting === clip.id}
                  className="p-2 rounded-lg bg-zinc-800 text-red-400 hover:bg-red-900/30 transition-colors disabled:opacity-50"
                  title="Hide clip; the MP4 is retained"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {currentPlayingClip && (
        <AdminClipPlayer
          key={`${currentPlayingClip.id}:${currentPlayingClip.exportedUrl ?? "missing"}:${currentPlayingClip.exportStatus ?? ""}`}
          clip={currentPlayingClip}
          onClose={() => setPlayingClip(null)}
          onReclip={reclipOne}
          isReclipping={bulkWorking || clipWorkingId === currentPlayingClip.id}
        />
      )}
    </div>
  );
}

// ─── Accounts Tab ─────────────────────────────────────────────────────────────

function AccountsTab({ showAdminSwitch = true }: { showAdminSwitch?: boolean }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [academies, setAcademies] = useState<{ id: number; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const { user: me } = useAuth();
  const [editing, setEditing] = useState<number | null>(null);
  const [editForm, setEditForm] = useState<Partial<AdminUser>>({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const queryClient = useQueryClient();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [data, acData] = await Promise.all([
        apiFetch("/admin/users"),
        apiFetch("/academies"),
      ]);
      setUsers(data ?? []);
      setAcademies((acData ?? []).map((a: AdminAcademy) => ({ id: a.id, name: a.name })));
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const startEdit = (user: AdminUser) => {
    setEditing(user.id);
    setEditForm({
      name: user.name,
      email: user.email,
      phone: user.phone ?? "",
      position: user.position ?? "",
      age: user.age ?? undefined,
      gender: user.gender ?? "",
      academyId: user.academyId ?? null,
    });
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditForm({});
  };

  const saveUser = async (user: AdminUser) => {
    setSaving(true);
    const body: Record<string, unknown> = {};
    if (editForm.name !== undefined) body.name = editForm.name;
    if (editForm.email !== undefined) body.email = editForm.email;
    if (editForm.phone !== undefined) body.phone = editForm.phone;
    if (editForm.position !== undefined) body.position = editForm.position;
    if (editForm.age !== undefined) body.age = editForm.age == null ? null : Number(editForm.age);
    if (editForm.gender !== undefined) body.gender = editForm.gender;
    if (editForm.academyId !== undefined) body.academyId = editForm.academyId ?? null;

    try {
      const updated = await apiFetch(`/admin/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setUsers((prev) => prev.map((u) => u.id === user.id ? { ...u, ...updated } : u));
      cancelEdit();
      queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
      if (user.clerkId) {
        queryClient.invalidateQueries({ queryKey: getGetUserProfileQueryKey(user.id) });
      }
    } catch { /* silent */ }
    setSaving(false);
  };

  const patchToggle = async (user: AdminUser, updates: Partial<AdminUser>) => {
    try {
      await apiFetch(`/admin/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify(updates),
      });
      setUsers((prev) => prev.map((u) => u.id === user.id ? { ...u, ...updates } : u));
      queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
      if (user.clerkId) {
        queryClient.invalidateQueries({ queryKey: getGetUserProfileQueryKey(user.id) });
      }
    } catch { /* silent */ }
  };

  const deleteUser = async (user: AdminUser) => {
    if (!confirm(`Permanently delete ${user.name} (${user.email})? This cannot be undone.`)) return;
    setDeleting(user.id);
    try {
      await apiFetch(`/admin/users/${user.id}`, { method: "DELETE" });
      setUsers((prev) => prev.filter((u) => u.id !== user.id));
      queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListSavedClipsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetFeedQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListClipsQueryKey() });
    } catch { /* silent */ }
    setDeleting(null);
  };

  const filtered = users.filter((u) =>
    u.name.toLowerCase().includes(search.toLowerCase()) ||
    u.email.toLowerCase().includes(search.toLowerCase()) ||
    (u.phone ?? "").toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-4">
      <ReviewerSignInLinksPanel />
      <div className="flex items-center gap-3">
        <div className="flex-1 relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search accounts…"
            className="w-full bg-zinc-900 border border-zinc-700 rounded-xl pl-9 pr-4 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
          />
        </div>
        <span className="text-zinc-500 text-xs shrink-0">{filtered.length} accounts</span>
      </div>

      {loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : (
        <div className="space-y-2">
          {filtered.map((user) => {
            const isSelf = user.id === me?.id;
            const isEdit = editing === user.id;
            return (
              <div
                key={user.id}
                className={cn(
                  "rounded-xl border overflow-hidden",
                  user.isDisabled ? "bg-zinc-900/50 border-zinc-800 opacity-60" : "bg-zinc-900 border-zinc-800"
                )}
              >
                <div className="flex items-center gap-3 p-3">
                  <div className="w-9 h-9 rounded-full bg-zinc-800 flex items-center justify-center text-sm font-bold text-zinc-300 flex-shrink-0">
                    {user.name[0]?.toUpperCase() ?? "?"}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <p className="text-white text-sm font-medium truncate">{user.name}</p>
                      {user.isAdmin && (
                        <span className="text-[10px] bg-primary/20 text-primary px-1.5 py-0.5 rounded-full border border-primary/30">
                          Admin
                        </span>
                      )}
                      {isSelf && (
                        <span className="text-[10px] bg-zinc-700 text-zinc-400 px-1.5 py-0.5 rounded-full">
                          You
                        </span>
                      )}
                    </div>
                    <p className="text-zinc-500 text-xs truncate">{user.email}</p>
                  </div>

                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => isEdit ? cancelEdit() : startEdit(user)}
                      className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors"
                      title={isEdit ? "Cancel" : "Edit account"}
                    >
                      {isEdit ? <X className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
                    </button>
                    {!isSelf && (
                      <>
                        {showAdminSwitch && (
                          <button
                            onClick={() => patchToggle(user, { isAdmin: !user.isAdmin })}
                            className={cn(
                              "p-2 rounded-lg transition-colors",
                              user.isAdmin
                                ? "bg-primary/20 text-primary hover:bg-primary/30"
                                : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white"
                            )}
                            title={user.isAdmin ? "Remove admin" : "Make admin"}
                          >
                            {user.isAdmin ? <Shield className="w-4 h-4" /> : <ShieldOff className="w-4 h-4" />}
                          </button>
                        )}
                        <button
                          onClick={() => patchToggle(user, { isDisabled: !user.isDisabled })}
                          className={cn(
                            "p-2 rounded-lg transition-colors",
                            user.isDisabled
                              ? "bg-red-900/30 text-red-400 hover:bg-red-900/50"
                              : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white"
                          )}
                          title={user.isDisabled ? "Enable account" : "Disable account"}
                        >
                          {user.isDisabled ? <UserCheck className="w-4 h-4" /> : <UserX className="w-4 h-4" />}
                        </button>
                        <button
                          onClick={() => deleteUser(user)}
                          disabled={deleting === user.id}
                          className="p-2 rounded-lg bg-zinc-800 text-red-400 hover:bg-red-900/30 transition-colors disabled:opacity-50"
                          title="Delete account"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isEdit && (
                  <div className="border-t border-zinc-800 p-3 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Name</label>
                        <input
                          value={editForm.name ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Email</label>
                        <input
                          value={editForm.email ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, email: e.target.value }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Phone</label>
                        <input
                          value={editForm.phone ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, phone: e.target.value }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Position</label>
                        <input
                          value={editForm.position ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, position: e.target.value }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Age</label>
                        <input
                          type="number"
                          value={editForm.age ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, age: e.target.value === "" ? undefined : Number(e.target.value) }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 mb-1 block">Gender</label>
                        <input
                          value={editForm.gender ?? ""}
                          onChange={(e) => setEditForm((f) => ({ ...f, gender: e.target.value }))}
                          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="text-xs text-zinc-400 mb-1 block">Academy (Live Access)</label>
                      <select
                        value={editForm.academyId ?? ""}
                        onChange={(e) => setEditForm((f) => ({ ...f, academyId: e.target.value === "" ? null : Number(e.target.value) }))}
                        className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                      >
                        <option value="">— No academy —</option>
                        {academies.map((a) => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => saveUser(user)}
                        disabled={saving}
                        className="flex-1 flex items-center justify-center gap-2 bg-primary text-black font-bold py-2.5 rounded-xl text-sm disabled:opacity-50"
                      >
                        <Save className="w-4 h-4" />
                        {saving ? "Saving…" : "Save Changes"}
                      </button>
                      <button onClick={cancelEdit} className="px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl text-sm hover:bg-zinc-700">
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Access Tab ───────────────────────────────────────────────────────────────

function AccessTab() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<AdminAccessUser[]>([]);
  const [fields, setFields] = useState<AdminAccessField[]>([]);
  const [academies, setAcademies] = useState<Array<{ id: number; name: string }>>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [access, academyRows] = await Promise.all([
        apiFetch("/admin/access") as Promise<{ users: AdminAccessUser[]; fields: AdminAccessField[] }>,
        apiFetch("/admin/academies") as Promise<AdminAcademy[]>,
      ]);
      setUsers(access.users ?? []);
      setFields(access.fields ?? []);
      setAcademies((academyRows ?? []).map((academy) => ({ id: academy.id, name: academy.name })));
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not load access settings"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const updateUser = async (
    target: AdminAccessUser,
    patch: { isAdmin?: boolean; fieldIds?: number[]; academyId?: number | null },
  ) => {
    setSaving(target.id);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiFetch(`/admin/access/users/${target.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }) as AdminAccessUser;
      setUsers((current) => current.map((item) => item.id === target.id ? { ...item, ...updated } : item));
      setNotice(`Saved access for ${target.name}`);
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not save access"));
    } finally {
      setSaving(null);
    }
  };

  const filteredUsers = users.filter((target) => {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return target.name.toLowerCase().includes(needle) || target.email.toLowerCase().includes(needle);
  });

  return (
    <div className="space-y-4">
      <div>
        <p className="text-white text-sm font-semibold">Access</p>
        <p className="mt-0.5 text-xs text-zinc-500">Assign admin access, field ownership, and academy links. Changes save immediately.</p>
      </div>
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name or email…"
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 py-2.5 pl-9 pr-4 text-sm text-white outline-none placeholder:text-zinc-500 focus:border-primary"
          />
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="rounded-xl bg-zinc-800 p-2.5 text-zinc-300 hover:bg-zinc-700 disabled:opacity-50" aria-label="Refresh access">
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
        </button>
      </div>
      {error && <p className="rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}
      {notice && <p className="rounded-xl bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">{notice}</p>}

      {loading ? (
        <div className="py-16 text-center text-zinc-500">Loading…</div>
      ) : (
        <div className="space-y-3">
          {filteredUsers.map((target) => {
            const isSelf = target.id === me?.id;
            const isSaving = saving === target.id;
            return (
              <section key={target.id} className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm font-semibold text-white">{target.name}</p>
                      {target.isAdmin && <span className="rounded-full border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">Admin</span>}
                      {isSelf && <span className="rounded-full bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">You</span>}
                    </div>
                    <p className="truncate text-xs text-zinc-500">{target.email}</p>
                    {target.lastSeenAt && <p className="mt-1 text-[10px] text-zinc-600">Last seen {new Date(target.lastSeenAt).toLocaleString()}</p>}
                  </div>
                  <button
                    type="button"
                    disabled={isSelf || isSaving}
                    onClick={() => void updateUser(target, { isAdmin: !target.isAdmin })}
                    className={cn(
                      "rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                      target.isAdmin ? "border-primary/40 bg-primary/10 text-primary" : "border-zinc-700 bg-zinc-800 text-zinc-400",
                    )}
                    title={isSelf ? "You cannot remove your own admin access" : undefined}
                  >
                    {target.isAdmin ? "Admin on" : "Admin off"}
                  </button>
                </div>

                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <label className="text-xs text-zinc-400">
                    Academy
                    <select
                      value={target.academyId ?? ""}
                      disabled={isSaving}
                      onChange={(event) => void updateUser(target, { academyId: event.target.value ? Number(event.target.value) : null })}
                      className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                    >
                      <option value="">No academy</option>
                      {academies.map((academy) => <option key={academy.id} value={academy.id}>{academy.name}</option>)}
                    </select>
                  </label>
                  <label className="text-xs text-zinc-400">
                    Fields owned
                    <select
                      multiple
                      value={target.fieldIds.map(String)}
                      disabled={isSaving}
                      onChange={(event) => void updateUser(target, {
                        fieldIds: Array.from(event.target.selectedOptions).map((option) => Number(option.value)),
                      })}
                      className="mt-1 min-h-[86px] w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                    >
                      {fields.map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
                    </select>
                  </label>
                </div>
              </section>
            );
          })}
          {filteredUsers.length === 0 && <p className="py-10 text-center text-sm text-zinc-500">No matching users.</p>}
        </div>
      )}

      {!loading && (
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
          <h2 className="text-sm font-semibold text-white">Owners by field</h2>
          <p className="mt-0.5 text-xs text-zinc-500">Read-only summary of current field ownership.</p>
          <div className="mt-3 space-y-2">
            {fields.map((field) => (
              <div key={field.id} className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
                <p className="text-sm text-white">{field.name}</p>
                <p className="mt-1 text-xs text-zinc-500">
                  {field.owners.length > 0 ? field.owners.map((owner) => `${owner.name} (${owner.email})`).join(", ") : "No owners assigned"}
                </p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function UsersTab() {
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-white">Users</h2>
        <p className="mt-1 text-xs text-zinc-500">Manage accounts, access, academy links, and field ownership.</p>
      </div>
      <AccountsTab showAdminSwitch={false} />
      <AccessTab />
    </div>
  );
}

// ─── Fields Tab ───────────────────────────────────────────────────────────────

/**
 * Camera calibration.
 *
 * Lives in the Fields tab because a camera is only ever reached through the
 * field that names it, and because the blast radius of an edit here is "every
 * recording from this field", which is the thing an admin needs to see while
 * deciding.
 *
 * A camera with no model is not an error state - it is one of three normal
 * ways a recording ends up with no metres (no camera named, no model, model
 * fitted for a different crop) - but it IS the one an admin can fix, so it is
 * spelled out rather than left blank.
 */
function CameraPitchModelsSection() {
  const { locale } = useLocale();
  const [, setLocation] = useLocation();
  const [cameras, setCameras] = useState<AdminCamera[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyCamera, setBusyCamera] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputs = useRef(new Map<string, HTMLInputElement | null>());
  const setupCamerasQuery = useListAdminCameraSetupCameras({
    query: { enabled: true, queryKey: getListAdminCameraSetupCamerasQueryKey(), staleTime: 60_000 },
  });
  const setupCameraIds = new Set((setupCamerasQuery.data?.cameras ?? []).map((camera) => camera.id));

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch("/admin/cameras") as { cameras?: AdminCamera[] } | null;
      setCameras(data?.cameras ?? []);
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not load cameras"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /**
   * The PUT and DELETE replies carry the camera's calibration but not its
   * fields or its tracked-recording count, so they are merged onto the row
   * already on screen rather than replacing it.
   */
  const applyUpdate = (updated: Partial<AdminCamera> & { id: string }) => {
    setCameras((prev) => prev.map((camera) => (
      camera.id === updated.id ? { ...camera, ...updated } : camera
    )));
  };

  const uploadPitchModel = async (camera: AdminCamera, file: File) => {
    setBusyCamera(camera.id);
    setNotice(null);
    setError(null);
    try {
      // Sent as it arrived. The fitting tools emit the model both bare and
      // wrapped in a `pitchModel` / `pitch_model` envelope; the server accepts
      // either, so an admin does not have to know which file they have. It is
      // parsed here only to fail on malformed JSON before the round trip.
      const parsed = JSON.parse(await file.text()) as unknown;
      const updated = await apiFetch(`/admin/cameras/${encodeURIComponent(camera.id)}/pitch-model`, {
        method: "PUT",
        body: JSON.stringify(parsed),
      }) as AdminCamera;
      applyUpdate(updated);
      setNotice(
        `${updated.name || camera.name} · ${calibrationLabel(updated.pitchModel)}`
        + ` · applies to ${camera.trackedRecordings} tracked recording${camera.trackedRecordings === 1 ? "" : "s"}`,
      );
    } catch (err) {
      setError(err instanceof SyntaxError
        ? "That pitch model file is not valid JSON"
        : adminRequestErrorMessage(err, "Could not save the pitch model"));
    } finally {
      setBusyCamera(null);
      const input = fileInputs.current.get(camera.id);
      if (input) input.value = "";
    }
  };

  const removePitchModel = async (camera: AdminCamera) => {
    const scope = camera.trackedRecordings === 1
      ? "1 tracked recording"
      : `${camera.trackedRecordings} tracked recordings`;
    if (!window.confirm(
      `Remove the calibration for ${camera.name}? Distance and speed become unavailable for ${scope}.`,
    )) return;
    setBusyCamera(camera.id);
    setNotice(null);
    setError(null);
    try {
      const updated = await apiFetch(`/admin/cameras/${encodeURIComponent(camera.id)}/pitch-model`, {
        method: "DELETE",
      }) as AdminCamera;
      applyUpdate(updated);
      setNotice(`${updated.name || camera.name} · calibration removed · no distance or speed`);
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not remove the pitch model"));
    } finally {
      setBusyCamera(null);
    }
  };

  return (
    <div className="border border-zinc-800 rounded-xl bg-zinc-900 p-3 space-y-3" data-testid="camera-pitch-models">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-white font-medium text-sm">Camera calibration</p>
          <p className="text-zinc-500 text-xs">
            One pitch model per camera. It covers every recording that camera has shot and every one it will.
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="flex items-center gap-1.5 px-3 py-2 bg-zinc-800 text-zinc-300 rounded-xl text-sm hover:bg-zinc-700 disabled:opacity-50 flex-shrink-0"
          data-testid="button-reload-cameras"
        >
          <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && (
        <p className="text-xs text-red-400" data-testid="camera-pitch-model-error">{error}</p>
      )}
      {notice && (
        <p className="text-xs text-emerald-400" data-testid="camera-pitch-model-notice">{notice}</p>
      )}

      {loading ? (
        <div className="text-center py-8 text-zinc-500 text-sm">Loading cameras…</div>
      ) : cameras.length === 0 ? (
        <p className="text-xs text-zinc-500">
          No cameras yet. A camera appears here as soon as a field names one.
        </p>
      ) : (
        <div className="space-y-2">
          {cameras.map((camera) => {
            const model = camera.pitchModel;
            const usable = Boolean(
              model && model.calibrationId && model.fittedAt
              && typeof model.calibratedAspectRatio === "number",
            );
            const busy = busyCamera === camera.id;
            const hasFixedSetup = setupCameraIds.has(camera.id);
            return (
              <div
                key={camera.id}
                className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3"
                data-testid={`camera-${camera.id}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={cn("h-2 w-2 rounded-full", model ? "bg-emerald-400" : "bg-amber-400")} />
                      <p className="text-sm font-medium text-white truncate">{camera.name}</p>
                      {camera.name !== camera.id && (
                        <span className="text-[10px] text-zinc-500 font-mono truncate">{camera.id}</span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-500 mt-0.5">
                      {camera.fields.length
                        ? `Used by ${camera.fields.map((field) => field.name).join(", ")}`
                        : "Not named by any field"}
                      {" · "}
                      {camera.trackedRecordings} tracked recording{camera.trackedRecordings === 1 ? "" : "s"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {hasFixedSetup && (
                      <button
                        type="button"
                        className="flex items-center gap-1.5 rounded-lg border border-turf/40 px-2.5 py-1.5 text-xs font-semibold text-turf transition-colors hover:bg-turf/10"
                        data-testid={`button-camera-setup-${camera.id}`}
                        onClick={() => setLocation(
                          `/admin/camera-setup?cameraId=${encodeURIComponent(camera.id)}`
                          + (camera.fields[0] ? `&fieldId=${camera.fields[0].id}` : ""),
                        )}
                      >
                        {locale === "ar" ? "إعداد الكاميرا" : "Set up camera"}
                      </button>
                    )}
                    <input
                      ref={(element) => { fileInputs.current.set(camera.id, element); }}
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      data-testid={`input-camera-pitch-model-${camera.id}`}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void uploadPitchModel(camera, file);
                      }}
                    />
                    <button
                      type="button"
                      className="flex items-center gap-1.5 rounded-lg border border-primary/40 px-2.5 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
                      disabled={busy}
                      data-testid={`button-upload-camera-pitch-model-${camera.id}`}
                      onClick={() => fileInputs.current.get(camera.id)?.click()}
                    >
                      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                      {busy ? "Saving…" : model ? "Replace calibration" : "Upload calibration"}
                    </button>
                    {model && (
                      <button
                        type="button"
                        className="rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-400 transition-colors hover:border-red-400 hover:text-red-300 disabled:opacity-50"
                        disabled={busy}
                        data-testid={`button-remove-camera-pitch-model-${camera.id}`}
                        onClick={() => void removePitchModel(camera)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>

                <p
                  className={cn("mt-2 text-[11px]", model ? usable ? "text-emerald-400" : "text-amber-400" : "text-amber-400")}
                  data-testid={`camera-pitch-model-${camera.id}`}
                >
                  {model
                    ? `${calibrationLabel(model)} · ${calibrationAspectLabel(model)}`
                      + ` · ${model.gridRows}×${model.gridColumns} grid`
                      + ` · ${model.pitchWidthMetres}×${model.pitchHeightMetres} m`
                      + (usable ? "" : " · distance and speed unavailable")
                    : "No calibration — no distance or speed for this camera's recordings"}
                </p>
                {hasFixedSetup && (
                  <div className="mt-3">
                    <CameraHealthCard
                      role="admin"
                      cameraId={camera.id}
                      fieldId={camera.fields[0]?.id}
                      onSetup={() => setLocation(
                        `/admin/camera-setup?cameraId=${encodeURIComponent(camera.id)}`
                        + (camera.fields[0] ? `&fieldId=${camera.fields[0].id}` : ""),
                      )}
                    />
                  </div>
                )}
                {model && camera.pitchModelUpdatedAt && (
                  <p className="mt-0.5 text-[10px] text-zinc-500">
                    Uploaded {calibrationDateLabel(camera.pitchModelUpdatedAt)}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function FieldsTab() {
  const [fields, setFields] = useState<AdminField[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<number | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [thumbInput, setThumbInput] = useState("");
  const [weightInput, setWeightInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const queryClient = useQueryClient();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch("/admin/fields");
      setFields(data ?? []);
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const syncFields = async () => {
    setSyncing(true);
    try {
      const data = await apiFetch("/admin/fields/sync", { method: "POST" });
      if (data?.fields) setFields(data.fields);
      queryClient.invalidateQueries({ queryKey: getGetBunnyCollectionsQueryKey() });
    } catch { /* silent */ }
    setSyncing(false);
  };

  const startEdit = (field: AdminField) => {
    setEditing(field.id);
    setNameInput(field.name);
    setThumbInput(field.thumbnailUrl ?? "");
    setWeightInput(String(field.weight));
  };

  const cancelEdit = () => {
    setEditing(null);
    setNameInput("");
    setThumbInput("");
    setWeightInput("");
  };

  const saveField = async (field: AdminField) => {
    setSaving(true);
    try {
      await apiFetch(`/admin/fields/${field.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: nameInput.trim() || field.name,
          thumbnailUrl: thumbInput.trim() || null,
          weight: parseFloat(weightInput) || 1.0,
        }),
      });
      setFields((prev) => prev.map((f) =>
        f.id === field.id
          ? { ...f, name: nameInput.trim() || f.name, thumbnailUrl: thumbInput.trim() || null, weight: parseFloat(weightInput) || 1.0 }
          : f
      ));
      cancelEdit();
      queryClient.invalidateQueries({ queryKey: getGetBunnyCollectionsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(field.id) });
      queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(field.id) });
      queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(field.id) });
    } catch { /* silent */ }
    setSaving(false);
  };

  const toggleHidden = async (field: AdminField) => {
    setToggling(field.id);
    try {
      await apiFetch(`/admin/fields/${field.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isHidden: !field.isHidden }),
      });
      setFields((prev) => prev.map((f) =>
        f.id === field.id ? { ...f, isHidden: !f.isHidden } : f
      ));
      queryClient.invalidateQueries({ queryKey: getGetBunnyCollectionsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(field.id) });
      queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(field.id) });
      queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(field.id) });
    } catch { /* silent */ }
    setToggling(null);
  };

  return (
    <div className="space-y-3">
      <CameraPitchModelsSection />

      <div className="flex items-center justify-between">
        <span className="text-zinc-500 text-xs">{fields.length} field{fields.length !== 1 ? "s" : ""}</span>
        <button
          onClick={syncFields}
          disabled={syncing}
          className="flex items-center gap-1.5 px-3 py-2 bg-zinc-800 text-zinc-300 rounded-xl text-sm hover:bg-zinc-700 disabled:opacity-50"
        >
          <RefreshCw className={cn("w-4 h-4", syncing && "animate-spin")} />
          {syncing ? "Syncing…" : "Sync from Bunny"}
        </button>
      </div>

      {loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : (
        fields.map((field) => (
          <div
            key={field.id}
            className={cn(
              "border rounded-xl overflow-hidden transition-colors",
              field.isHidden ? "bg-zinc-900/50 border-zinc-800/50 opacity-60" : "bg-zinc-900 border-zinc-800"
            )}
          >
            <div className="flex items-center gap-3 p-3">
              <div className="w-14 h-14 rounded-lg overflow-hidden bg-zinc-800 flex-shrink-0">
                {field.thumbnailUrl ? (
                  <img src={field.thumbnailUrl} alt={field.name} className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full field-pattern opacity-50" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-white font-medium text-sm truncate">{field.name}</p>
                  {field.isHidden && (
                    <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-amber-400 bg-amber-400/10 px-1.5 py-0.5 rounded-full">
                      Hidden
                    </span>
                  )}
                </div>
                <p className="text-zinc-500 text-xs truncate">{field.location}</p>
                <p className="text-zinc-600 text-xs">Weight: {field.weight} · {field.courts} court{field.courts !== 1 ? "s" : ""}</p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => toggleHidden(field)}
                  disabled={toggling === field.id}
                  title={field.isHidden ? "Show field" : "Hide field"}
                  className={cn(
                    "p-2 rounded-lg transition-colors disabled:opacity-50",
                    field.isHidden
                      ? "bg-amber-400/10 text-amber-400 hover:bg-amber-400/20"
                      : "bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700"
                  )}
                >
                  {field.isHidden ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                </button>
                <button
                  onClick={() => editing === field.id ? cancelEdit() : startEdit(field)}
                  className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors"
                >
                  {editing === field.id ? <X className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {editing === field.id && (
              <div className="border-t border-zinc-800 p-3 space-y-3">
                <div>
                  <label className="text-xs text-zinc-400 mb-1 block">Field Name</label>
                  <input
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    placeholder="Field name"
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
                  />
                </div>
                <div>
                  <label className="text-xs text-zinc-400 mb-1 block">Thumbnail URL</label>
                  <input
                    value={thumbInput}
                    onChange={(e) => setThumbInput(e.target.value)}
                    placeholder="https://example.com/image.jpg"
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
                  />
                  {thumbInput && (
                    <img
                      src={thumbInput}
                      alt="preview"
                      className="mt-2 h-24 w-full object-cover rounded-lg bg-zinc-800"
                      onError={(e) => { (e.currentTarget as HTMLImageElement).style.opacity = "0.3"; }}
                    />
                  )}
                </div>
                <div>
                  <label className="text-xs text-zinc-400 mb-1 block">Recommendation Weight</label>
                  <input
                    type="number"
                    value={weightInput}
                    onChange={(e) => setWeightInput(e.target.value)}
                    step="0.1"
                    min="0"
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary"
                  />
                </div>
                <button
                  onClick={() => saveField(field)}
                  disabled={saving}
                  className="w-full flex items-center justify-center gap-2 bg-primary text-black font-bold py-2.5 rounded-xl text-sm disabled:opacity-50"
                >
                  <Save className="w-4 h-4" />
                  {saving ? "Saving…" : "Save Changes"}
                </button>
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

// ─── Banners Tab ──────────────────────────────────────────────────────────────

function BannersTab() {
  const [banners, setBanners] = useState<AdminBanner[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ id: "", title: "", upperSubtext: "", lowerSubtext: "", hyperlink: "", imageUrl: "" });
  const [uploadingImage, setUploadingImage] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch("/admin/banners");
      setBanners(data ?? []);
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const startEdit = (banner: AdminBanner) => {
    setEditing(banner.id);
    setShowNew(false);
    setForm({
      id: banner.id,
      title: banner.title,
      upperSubtext: banner.upperSubtext,
      lowerSubtext: banner.lowerSubtext,
      hyperlink: banner.hyperlink ?? "",
      imageUrl: banner.imageUrl ?? "",
    });
  };

  const startNew = () => {
    setEditing(null);
    setShowNew(true);
    setForm({ id: "", title: "", upperSubtext: "", lowerSubtext: "", hyperlink: "", imageUrl: "" });
  };

  const cancel = () => { setEditing(null); setShowNew(false); };

  const saveBanner = async () => {
    setSaving(true);
    try {
      if (showNew) {
        const data = await apiFetch("/admin/banners", {
          method: "POST",
          body: JSON.stringify({
            id: form.id,
            title: form.title,
            upperSubtext: form.upperSubtext,
            lowerSubtext: form.lowerSubtext,
            hyperlink: form.hyperlink || null,
            imageUrl: form.imageUrl.trim() || null,
          }),
        });
        setBanners((prev) => [...prev, data]);
      } else if (editing) {
        const data = await apiFetch(`/admin/banners/${editing}`, {
          method: "PATCH",
          body: JSON.stringify({
            title: form.title,
            upperSubtext: form.upperSubtext,
            lowerSubtext: form.lowerSubtext,
            hyperlink: form.hyperlink || null,
            imageUrl: form.imageUrl.trim() || null,
          }),
        });
        setBanners((prev) => prev.map((b) => b.id === editing ? { ...b, ...data } : b));
      }
      cancel();
      queryClient.invalidateQueries({ queryKey: getListBannersQueryKey() });
    } catch { /* silent */ }
    setSaving(false);
  };

  const deleteBanner = async (id: string) => {
    setDeleting(id);
    try {
      await apiFetch(`/admin/banners/${id}`, { method: "DELETE" });
      setBanners((prev) => prev.filter((b) => b.id !== id));
      queryClient.invalidateQueries({ queryKey: getListBannersQueryKey() });
    } catch { /* silent */ }
    setDeleting(null);
  };

  // A plain render helper, NOT a component.
  //
  // This used to be a `BannerForm` component defined here and rendered as JSX.
  // Defining a component inside the parent's render body gives it a new
  // identity on every render, so each keystroke made React unmount the whole
  // form and mount a fresh one: the input lost focus and every character after
  // the first was dropped. Calling it as a function inlines the elements into
  // this component's tree instead, and the inputs keep their DOM nodes.
  const renderBannerForm = () => {
    const effectiveImageUrl = form.imageUrl.trim() || (showNew ? "" : `/api/banners/${encodeURIComponent(editing ?? form.id)}/image`);

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const bannerId = showNew ? form.id : editing;
      if (!bannerId) return;
      setUploadingImage(true);
      try {
        const fd = new FormData();
        fd.append("image", file);
        const res = await fetch(`${basePath}/api/admin/banners/${bannerId}/image`, {
          method: "POST",
          credentials: "include",
          body: fd,
        });
        if (res.ok) {
          const data = await res.json() as { imageUrl: string };
          setForm((f) => ({ ...f, imageUrl: data.imageUrl }));
        }
      } catch { /* silent */ }
      setUploadingImage(false);
      e.target.value = "";
    };

    return (
      <div className="bg-zinc-900 border border-primary/30 rounded-xl p-4 space-y-3">
        {showNew && (
          <div>
            <label className="text-xs text-zinc-400 mb-1 block">Banner ID (slug, no spaces)</label>
            <input
              value={form.id}
              onChange={(e) => setForm((f) => ({ ...f, id: e.target.value.replace(/[^a-zA-Z0-9_-]/g, "") }))}
              placeholder="my-banner"
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
            />
          </div>
        )}
        {(["title", "upperSubtext", "lowerSubtext"] as const).map((field) => (
          <div key={field}>
            <label className="text-xs text-zinc-400 mb-1 block capitalize">{field.replace(/([A-Z])/g, " $1")}</label>
            <input
              value={form[field]}
              onChange={(e) => setForm((f) => ({ ...f, [field]: e.target.value }))}
              placeholder={field}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
            />
          </div>
        ))}
        <div>
          <label className="text-xs text-zinc-400 mb-1 block">Hyperlink (optional)</label>
          <input
            value={form.hyperlink}
            onChange={(e) => setForm((f) => ({ ...f, hyperlink: e.target.value }))}
            placeholder="https://example.com"
            className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
          />
        </div>
        <div>
          <label className="text-xs text-zinc-400 mb-1 block">Image</label>
          <div className="flex gap-2">
            <input
              value={form.imageUrl}
              onChange={(e) => setForm((f) => ({ ...f, imageUrl: e.target.value }))}
              placeholder="https://example.com/image.jpg or upload below"
              className="flex-1 bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
            />
            <label className="cursor-pointer px-3 py-2 bg-zinc-800 border border-zinc-700 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors text-sm flex items-center gap-1.5 flex-shrink-0">
              <Image className="w-4 h-4" />
              <span>Upload</span>
              <input type="file" accept="image/*" className="hidden" onChange={handleFileChange} />
            </label>
          </div>
          {uploadingImage && <p className="text-xs text-zinc-500 mt-1">Uploading image…</p>}
          {effectiveImageUrl && (
            <img
              src={effectiveImageUrl}
              alt="Banner preview"
              className="mt-2 h-24 w-full object-cover rounded-lg bg-zinc-800"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.opacity = "0.3"; }}
            />
          )}
        </div>
        <div className="flex gap-2 pt-1">
          <button
            onClick={saveBanner}
            disabled={saving || uploadingImage || (showNew && !form.id)}
            className="flex-1 flex items-center justify-center gap-2 bg-primary text-black font-bold py-2.5 rounded-xl text-sm disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            {saving ? "Saving…" : showNew ? "Create Banner" : "Save Changes"}
          </button>
          <button onClick={cancel} className="px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl text-sm hover:bg-zinc-700">
            Cancel
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-zinc-500 text-xs">{banners.length} banner{banners.length !== 1 ? "s" : ""}</span>
        <button
          onClick={startNew}
          className="flex items-center gap-1.5 px-3 py-2 bg-primary text-black font-bold rounded-xl text-sm"
        >
          <Plus className="w-4 h-4" />
          New Banner
        </button>
      </div>

      {showNew && renderBannerForm()}

      {loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : (
        <div className="space-y-2">
          {banners.map((banner) => (
            <div key={banner.id}>
              <div className="bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
                <div className="flex items-center gap-3 p-3">
                  <img
                    src={banner.imageUrl}
                    alt={banner.title}
                    className="w-16 h-10 object-cover rounded-lg bg-zinc-800 flex-shrink-0"
                    onError={(e) => { (e.currentTarget as HTMLImageElement).style.opacity = "0.3"; }}
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-white font-medium text-sm truncate">{banner.title}</p>
                    {banner.hyperlink && (
                      <a href={banner.hyperlink} target="_blank" rel="noopener noreferrer"
                        className="flex items-center gap-1 text-primary text-xs truncate hover:underline">
                        <ExternalLink className="w-3 h-3" />
                        {banner.hyperlink}
                      </a>
                    )}
                    {!banner.hyperlink && (
                      <p className="text-zinc-600 text-xs">{banner.upperSubtext || "—"}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => editing === banner.id ? cancel() : startEdit(banner)}
                      className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors"
                    >
                      {editing === banner.id ? <X className="w-4 h-4" /> : <Save className="w-4 h-4" />}
                    </button>
                    <button
                      onClick={() => deleteBanner(banner.id)}
                      disabled={deleting === banner.id}
                      className="p-2 rounded-lg bg-zinc-800 text-red-400 hover:bg-red-900/30 transition-colors disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                {editing === banner.id && (
                  <div className="border-t border-zinc-800 p-3">
                    {renderBannerForm()}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Academies helpers ────────────────────────────────────────────────────────

function secondsToMinStr(secs: number): string {
  if (!secs) return "";
  const m = Math.round(secs / 60);
  return m > 0 ? `${m}min` : `${secs}s`;
}

/**
 * Parse a Bunny video title into court/date/timeSlot for the recordings table.
 * Mirrors parseVideoFilename in field-detail.tsx — keep the two in sync.
 * Supports:
 *   Format A: cam{N}_..._{DDMMYYYY}_{HHMMSS}     e.g. cam1_Field_01_19072026_150000
 *   Format C: cam{N}_{YYYY-MM-DD}_{HH:MM}        e.g. cam1_2026-07-28_11:00 (on-demand recordings)
 *   Format B: cam{N}_{YYYYMMDD}{HH}              e.g. cam1_2026072714
 * Falls back to today's date only if none of these match, which should only
 * happen for a title that was never machine-generated in the first place.
 */
export function parseVideoTitle(title: string): { court: string; date: string; timeSlot: string; duration: string } {
  const name = title.replace(/\.\w+$/, "");
  const parts = name.split("_");
  const camMatch = parts[0]?.match(/^cam(\d+)$/i);
  const court = camMatch ? `Camera ${camMatch[1]}` : "Court 1";

  if (parts.length >= 3) {
    const datePart = parts[parts.length - 2];
    const timePart = parts[parts.length - 1];

    // Format A: DDMMYYYY + HHMMSS
    if (/^\d{8}$/.test(datePart) && /^\d{6}$/.test(timePart)) {
      const day = datePart.slice(0, 2), month = datePart.slice(2, 4), year = datePart.slice(4, 8);
      return { court, date: `${year}-${month}-${day}`, timeSlot: `${timePart.slice(0, 2)}:${timePart.slice(2, 4)}`, duration: "" };
    }

    // Format C: YYYY-MM-DD + HH:MM
    const formatC = parseFormatCVideoTitle(title);
    if (formatC) {
      return { court, date: formatC.date, timeSlot: formatC.time, duration: "" };
    }
  }

  // Imported Bunny recordings can omit the camera prefix:
  // 2026-09-21_22:00.
  if (
    parts.length === 2
    && /^\d{4}-\d{2}-\d{2}$/.test(parts[0] ?? "")
    && /^\d{1,2}:\d{2}$/.test(parts[1] ?? "")
  ) {
    const [hour, minute] = (parts[1] ?? "").split(":").map(Number);
    if (hour <= 23 && minute <= 59) {
      return {
        court,
        date: parts[0] as string,
        timeSlot: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
        duration: "",
      };
    }
  }

  // Format B: cam{N}_YYYYMMDDHH (10 digits, no separate time segment)
  if (parts.length === 2 && /^\d{10}$/.test(parts[1])) {
    const chunk = parts[1];
    const year = chunk.slice(0, 4), month = chunk.slice(4, 6), day = chunk.slice(6, 8), hh = chunk.slice(8, 10);
    return { court, date: `${year}-${month}-${day}`, timeSlot: `${hh}:00`, duration: "" };
  }

  return { court: "Court 1", date: new Date().toISOString().slice(0, 10), timeSlot: "", duration: "" };
}

// ─── Academies Tab ────────────────────────────────────────────────────────────

const ALL_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY_LABELS: Record<string, string> = {
  monday: "Mon", tuesday: "Tue", wednesday: "Wed", thursday: "Thu",
  friday: "Fri", saturday: "Sat", sunday: "Sun",
};

function GlobalClipIntroPanel() {
  const [introUrl, setIntroUrl] = useState<string | null>(null);
  const [introLoading, setIntroLoading] = useState(true);
  const [introUploading, setIntroUploading] = useState(false);

  useEffect(() => {
    apiFetch("/admin/clip-intro")
      .then((data) => setIntroUrl(data?.introVideoUrl ?? null))
      .catch(() => {})
      .finally(() => setIntroLoading(false));
  }, []);

  const uploadIntro = async (file: File) => {
    setIntroUploading(true);
    try {
      const formData = new FormData();
      formData.append("video", file);
      const response = await fetch(`${basePath}/api/admin/clip-intro`, {
        method: "POST", credentials: "include", body: formData,
      });
      if (!response.ok) throw new Error("Upload failed");
      const data = await response.json();
      setIntroUrl(data.introVideoUrl);
    } catch { /* keep current intro */ }
    setIntroUploading(false);
  };

  const removeIntro = async () => {
    await apiFetch("/admin/clip-intro", { method: "DELETE" });
    setIntroUrl(null);
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="mb-1 flex items-center gap-2">
        <Video className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold text-white">Clip intro video</h3>
      </div>
      <p className="mb-3 text-xs text-zinc-500">This video is prepended to every newly exported player clip.</p>
      {introLoading ? (
        <p className="text-xs text-zinc-500">Loading…</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label className="cursor-pointer rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-black hover:bg-primary/90">
            {introUploading ? "Uploading…" : introUrl ? "Replace intro" : "Choose intro video"}
            <input
              type="file"
              accept="video/mp4,video/webm,video/quicktime"
              className="hidden"
              disabled={introUploading}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void uploadIntro(file);
                event.target.value = "";
              }}
            />
          </label>
          {introUrl && (
            <button type="button" onClick={() => void removeIntro()} className="rounded-lg bg-zinc-800 px-3 py-2 text-xs text-red-400 hover:bg-zinc-700">
              Remove
            </button>
          )}
          <span className="text-xs text-zinc-500">{introUrl ? "✓ Active" : "No intro selected"}</span>
        </div>
      )}
    </div>
  );
}

function AcademiesTab() {
  const [academies, setAcademies] = useState<AdminAcademy[]>([]);
  const [fields, setFields] = useState<AdminField[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [form, setForm] = useState({ name: "", contactPhone: "", fieldId: 0, daysOfWeek: [] as string[], description: "", logoUrl: "", introVideoUrl: null as string | null, cameraIds: [] as string[] });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);

  // Per-academy recording data
  const [recMap, setRecMap] = useState<Record<number, AdminRecording[]>>({});
  const [allRecordings, setAllRecordings] = useState<AdminRecording[]>([]);
  const [recLoading, setRecLoading] = useState<number | null>(null);
  const [addingRec, setAddingRec] = useState<number | null>(null);
  const [removingRec, setRemovingRec] = useState<string | null>(null);

  // Add-recording from field videos
  const [allBunnyVideos, setAllBunnyVideos] = useState<FieldVideo[]>([]);
  const [videosLoading, setVideosLoading] = useState<number | null>(null);
  const [selectedVideoGuid, setSelectedVideoGuid] = useState<string | null>(null);
  const [linkingRec, setLinkingRec] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [acData, fData] = await Promise.all([
        apiFetch("/admin/academies"),
        apiFetch("/admin/fields"),
      ]);
      setAcademies(acData ?? []);
      setFields(fData ?? []);
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const firstFieldId = fields[0]?.id;
    if (editing === "new" && !form.fieldId && firstFieldId) {
      setForm((current) => current.fieldId ? current : { ...current, fieldId: firstFieldId });
    }
  }, [editing, fields, form.fieldId]);

  const linkVideo = async (academy: AdminAcademy) => {
    const video = allBunnyVideos.find((v) => v.guid === selectedVideoGuid);
    if (!video) return;
    setLinkingRec(true);
    try {
      const parsed = parseVideoTitle(video.title);
      const rec: AdminRecording = await apiFetch("/admin/recordings", {
        method: "POST",
        body: JSON.stringify({
          fieldId: academy.fieldId,
          court: parsed.court,
          date: parsed.date,
          timeSlot: parsed.timeSlot,
          duration: parsed.duration || secondsToMinStr(video.duration),
          score: null,
          videoUrl: video.playbackUrl,
        }),
      });
      setAllRecordings((p) => [...p, rec]);
      setSelectedVideoGuid(null);
    } catch { /* silent */ }
    setLinkingRec(false);
  };

  const loadRecordings = useCallback(async (academy: AdminAcademy) => {
    setRecLoading(academy.id);
    setVideosLoading(academy.fieldId);
    try {
      const [acRecs, recordings, videos] = await Promise.all([
        apiFetch(`/academies/${academy.id}/recordings`),
        apiFetch("/admin/recordings"),
        apiFetch("/bunny/all-videos"),
      ]);
      setRecMap((p) => ({ ...p, [academy.id]: acRecs ?? [] }));
      setAllRecordings(recordings ?? []);
      setAllBunnyVideos(videos ?? []);
    } catch { /* silent */ }
    setRecLoading(null);
    setVideosLoading(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleExpand = (academy: AdminAcademy) => {
    if (expandedId === academy.id) {
      setExpandedId(null);
      setSelectedVideoGuid(null);
    } else {
      setExpandedId(academy.id);
      setSelectedVideoGuid(null);
      if (!recMap[academy.id]) loadRecordings(academy);
    }
  };

  const startNew = () => {
    setSaveError(null);
    setEditing("new");
    setForm({ name: "", contactPhone: "", fieldId: fields[0]?.id ?? 0, daysOfWeek: [], description: "", logoUrl: "", introVideoUrl: null, cameraIds: [] });
  };

  const startEdit = (a: AdminAcademy) => {
    setSaveError(null);
    setEditing(a.id);
    setForm({ name: a.name, contactPhone: a.contactPhone ?? "", fieldId: a.fieldId, daysOfWeek: a.daysOfWeek, description: a.description ?? "", logoUrl: a.logoUrl ?? "", introVideoUrl: a.introVideoUrl ?? null, cameraIds: a.cameraIds ?? [] });
  };

  const cancelEdit = () => { setEditing(null); setSaveError(null); };

  const toggleDay = (day: string) => {
    setSaveError(null);
    setForm((f) => ({
      ...f,
      daysOfWeek: f.daysOfWeek.includes(day)
        ? f.daysOfWeek.filter((d) => d !== day)
        : [...f.daysOfWeek, day],
    }));
  };

  const saveAcademy = async () => {
    setSaveError(null);
    const fieldId = form.fieldId || fields[0]?.id || 0;
    if (!form.name.trim()) {
      setSaveError("Enter an academy name before saving.");
      return;
    }
    if (!fieldId) {
      setSaveError("Add a field before saving an academy.");
      return;
    }
    setSaving(true);
    try {
      const body = {
        name: form.name.trim(),
        fieldId,
        daysOfWeek: form.daysOfWeek,
        description: form.description.trim() || null,
        logoUrl: form.logoUrl.trim() || null,
        contactPhone: form.contactPhone.trim() || null,
        cameraIds: form.cameraIds,
      };
      if (editing === "new") {
        const created = await apiFetch("/admin/academies", { method: "POST", body: JSON.stringify(body) });
        setAcademies((p) => [...p, created]);
      } else {
        const updated = await apiFetch(`/admin/academies/${editing}`, { method: "PATCH", body: JSON.stringify(body) });
        setAcademies((p) => p.map((a) => a.id === editing ? updated : a));
      }
      cancelEdit();
    } catch (error) {
      setSaveError(adminRequestErrorMessage(error, "Could not save academy"));
    } finally {
      setSaving(false);
    }
  };

  const deleteAcademy = async (id: number, name: string) => {
    if (!confirm(`Delete "${name}"? This cannot be undone.`)) return;
    setDeleting(id);
    try {
      await apiFetch(`/admin/academies/${id}`, { method: "DELETE" });
      setAcademies((p) => p.filter((a) => a.id !== id));
      if (expandedId === id) setExpandedId(null);
    } catch { /* silent */ }
    setDeleting(null);
  };

  const toggleLiveAccess = async (academy: AdminAcademy) => {
    const next = !academy.liveAccess;
    setAcademies((p) => p.map((a) => a.id === academy.id ? { ...a, liveAccess: next } : a));
    try {
      await apiFetch(`/admin/academies/${academy.id}`, {
        method: "PATCH",
        body: JSON.stringify({ liveAccess: next }),
      });
    } catch {
      // Revert on failure
      setAcademies((p) => p.map((a) => a.id === academy.id ? { ...a, liveAccess: !next } : a));
    }
  };

  const addRecording = async (academy: AdminAcademy, recordingId: number) => {
    setAddingRec(recordingId);
    try {
      await apiFetch(`/admin/academies/${academy.id}/recordings`, {
        method: "POST",
        body: JSON.stringify({ recordingId }),
      });
      await loadRecordings(academy);
      setAcademies((p) => p.map((a) => a.id === academy.id ? { ...a, recordingCount: a.recordingCount + 1 } : a));
    } catch { /* silent */ }
    setAddingRec(null);
  };

  const removeRecording = async (academy: AdminAcademy, recordingId: number) => {
    setRemovingRec(`${academy.id}-${recordingId}`);
    try {
      await apiFetch(`/admin/academies/${academy.id}/recordings/${recordingId}`, { method: "DELETE" });
      setRecMap((p) => ({ ...p, [academy.id]: (p[academy.id] ?? []).filter((r) => r.id !== recordingId) }));
      setAcademies((p) => p.map((a) => a.id === academy.id ? { ...a, recordingCount: Math.max(0, a.recordingCount - 1) } : a));
    } catch { /* silent */ }
    setRemovingRec(null);
  };

  const linkedIds = (academyId: number) => new Set((recMap[academyId] ?? []).map((r) => r.id));

  return (
    <div className="space-y-4">
      {/* Header row */}
      <div className="flex items-center justify-between">
        <span className="text-zinc-500 text-xs">{academies.length} {academies.length === 1 ? "academy" : "academies"}</span>
        <button
          onClick={startNew}
          className="flex items-center gap-1.5 px-3 py-2 bg-primary text-black rounded-xl text-sm font-bold hover:bg-primary/90 transition-colors"
        >
          <Plus className="w-4 h-4" />
          New Academy
        </button>
      </div>

      {/* New academy form */}
      {editing === "new" && (
        <AcademyForm
          form={form}
          fields={fields}
          saving={saving}
          saveError={saveError}
          onToggleDay={toggleDay}
          onChange={(patch) => { setSaveError(null); setForm((f) => ({ ...f, ...patch })); }}
          onSave={saveAcademy}
          onCancel={cancelEdit}
          title="New Academy"
        />
      )}

      {loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : academies.length === 0 && editing !== "new" ? (
        <div className="text-center py-12 text-zinc-500">
          <GraduationCap className="w-10 h-10 mx-auto mb-3 opacity-30" />
          <p>No academies yet. Create one above.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {academies.map((academy) => {
            const isExpanded = expandedId === academy.id;
            const isEditing = editing === academy.id;
            const linked = linkedIds(academy.id);
            const availableToAdd = allRecordings.filter((r) => !linked.has(r.id));

            return (
              <div key={academy.id} className="border border-zinc-800 rounded-xl overflow-hidden bg-zinc-900">
                {/* Academy header row */}
                <div className="flex items-center gap-3 p-3">
                  <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center flex-shrink-0 overflow-hidden">
                    {academy.logoUrl ? (
                      <img src={academy.logoUrl} alt={academy.name} className="w-full h-full object-cover" />
                    ) : (
                      <GraduationCap className="w-4 h-4 text-primary" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-white font-medium text-sm truncate">{academy.name}</p>
                    <p className="text-zinc-500 text-xs truncate">{academy.fieldLocation} · {academy.recordingCount} rec.</p>
                    {academy.daysOfWeek.length > 0 && (
                      <div className="flex gap-1 mt-0.5 flex-wrap">
                        {academy.daysOfWeek.map((d) => (
                          <span key={d} className="text-[9px] font-bold uppercase tracking-wide bg-primary/15 text-primary px-1 py-0.5 rounded">
                            {DAY_LABELS[d] ?? d}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => toggleLiveAccess(academy)}
                      className={cn(
                        "p-2 rounded-lg transition-colors",
                        academy.liveAccess
                          ? "bg-red-500/20 text-red-400 hover:bg-red-500/30"
                          : "bg-zinc-800 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-300"
                      )}
                      title={academy.liveAccess ? "Revoke live access" : "Grant live access"}
                    >
                      <Radio className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => toggleExpand(academy)}
                      className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors"
                      title={isExpanded ? "Collapse" : "Manage recordings"}
                    >
                      {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </button>
                    <button
                      onClick={() => isEditing ? cancelEdit() : startEdit(academy)}
                      className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors"
                      title={isEditing ? "Cancel" : "Edit academy"}
                    >
                      {isEditing ? <X className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
                    </button>
                    <button
                      onClick={() => deleteAcademy(academy.id, academy.name)}
                      disabled={deleting === academy.id}
                      className="p-2 rounded-lg bg-zinc-800 text-red-400 hover:bg-red-900/30 transition-colors disabled:opacity-50"
                      title="Delete academy"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Edit form */}
                {isEditing && (
                  <div className="border-t border-zinc-800 p-3">
                    <AcademyForm
                      form={form}
                      fields={fields}
                      saving={saving}
                      saveError={saveError}
                      academyId={academy.id}
                      onToggleDay={toggleDay}
                      onChange={(patch) => { setSaveError(null); setForm((f) => ({ ...f, ...patch })); }}
                      onSave={saveAcademy}
                      onCancel={cancelEdit}
                      title="Edit Academy"
                    />
                    <CreativePackPanel academyId={academy.id} />
                  </div>
                )}

                {/* Recordings panel */}
                {isExpanded && !isEditing && (
                  <div className="border-t border-zinc-800 p-3 space-y-3">
                    {recLoading === academy.id ? (
                      <div className="text-center py-4 text-zinc-500 text-sm">Loading recordings…</div>
                    ) : (
                      <>
                        {/* All recordings for this field — linked ones highlighted */}
                        <div>
                          <p className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
                            Recordings — {academy.fieldName}
                          </p>
                          {(() => {
                            const fieldRecs = [...allRecordings]
                              .filter((r) => r.fieldId === academy.fieldId)
                              .sort((a, b) => b.date.localeCompare(a.date) || b.timeSlot.localeCompare(a.timeSlot));
                            const linked = new Set((recMap[academy.id] ?? []).map((r) => r.id));

                            if (fieldRecs.length === 0) {
                              return (
                                <p className="text-zinc-600 text-xs py-2">
                                  No recordings for this field yet. Use the Bunny video action below to add one to this academy.
                                </p>
                              );
                            }

                            return (
                              <div className="space-y-1.5 max-h-72 overflow-y-auto no-scrollbar">
                                {fieldRecs.map((rec) => {
                                  const isLinked = linked.has(rec.id);
                                  return (
                                    <div
                                      key={rec.id}
                                      className={cn(
                                        "flex items-center gap-2 p-2 rounded-lg border transition-colors",
                                        isLinked
                                          ? "bg-primary/5 border-primary/20"
                                          : "bg-zinc-800/30 border-zinc-800",
                                      )}
                                    >
                                      <Video className={cn("w-3.5 h-3.5 flex-shrink-0", isLinked ? "text-primary" : "text-zinc-500")} />
                                      <div className="flex-1 min-w-0">
                                        <p className="text-zinc-300 text-xs font-medium truncate">
                                          {rec.date} · {rec.timeSlot}
                                        </p>
                                        <p className="text-zinc-600 text-[11px] truncate">
                                          {rec.court}{rec.duration ? ` · ${rec.duration}` : ""}{rec.score ? ` · ${rec.score}` : ""}
                                        </p>
                                      </div>
                                      {isLinked ? (
                                        <button
                                          onClick={() => removeRecording(academy, rec.id)}
                                          disabled={removingRec === `${academy.id}-${rec.id}`}
                                          className="flex items-center gap-1 px-2 py-1 rounded-lg bg-zinc-700 text-red-400 hover:bg-red-900/30 transition-colors disabled:opacity-50 flex-shrink-0 text-xs font-medium"
                                          title="Remove from academy"
                                        >
                                          {removingRec === `${academy.id}-${rec.id}` ? (
                                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                          ) : (
                                            <X className="w-3 h-3" />
                                          )}
                                        </button>
                                      ) : (
                                        <button
                                          onClick={() => addRecording(academy, rec.id)}
                                          disabled={addingRec === rec.id}
                                          className="flex items-center gap-1 px-2 py-1 rounded-lg bg-primary/20 text-primary hover:bg-primary/30 transition-colors disabled:opacity-50 flex-shrink-0 text-xs font-medium"
                                          title="Link to academy"
                                        >
                                          {addingRec === rec.id ? (
                                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                          ) : (
                                            <><Plus className="w-3 h-3" />Link</>
                                          )}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })()}
                        </div>

                        {/* Bunny videos available to add to this academy */}
                        <div className="pt-1 border-t border-zinc-800/60">
                          <p className="text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-2">
                            Bunny videos
                          </p>
                          {videosLoading === academy.fieldId ? (
                            <p className="text-zinc-600 text-xs py-1">Loading videos…</p>
                          ) : (() => {
                            const unregistered = allBunnyVideos.filter(
                              (v) => !allRecordings.some((r) => r.videoUrl.includes(v.guid))
                            );
                            if (unregistered.length === 0) {
                              return <p className="text-zinc-600 text-xs py-1">No unregistered videos found in Bunny.</p>;
                            }
                            return (
                              <div className="flex gap-2 items-center">
                                <select
                                  value={selectedVideoGuid ?? ""}
                                  onChange={(e) => setSelectedVideoGuid(e.target.value || null)}
                                  className="flex-1 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1.5 text-xs text-white min-w-0"
                                >
                                  <option value="">— choose a video —</option>
                                  {unregistered.map((v) => (
                                    <option key={v.guid} value={v.guid}>
                                      {v.collectionName ? `[${v.collectionName}] ` : ""}{v.title}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  onClick={() => void linkVideo(academy)}
                                  disabled={!selectedVideoGuid || linkingRec}
                                  className="flex min-h-10 max-w-48 items-center justify-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-center text-xs font-bold leading-tight text-black transition-colors hover:bg-primary/90 disabled:opacity-50"
                                >
                                  {linkingRec ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                                  Add a Bunny video to this academy
                                </button>
                              </div>
                            );
                          })()}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <section className="mt-8 border-t border-zinc-800 pt-8" data-testid="academy-members-management">
        <AcademyMembersTab />
      </section>
    </div>
  );
}

function AcademyForm({
  form,
  fields,
  saving,
  saveError,
  academyId,
  onToggleDay,
  onChange,
  onSave,
  onCancel,
  title,
}: {
  form: { name: string; contactPhone: string; fieldId: number; daysOfWeek: string[]; description: string; logoUrl: string; introVideoUrl: string | null; cameraIds: string[] };
  fields: AdminField[];
  saving: boolean;
  saveError: string | null;
  academyId?: number;
  onToggleDay: (day: string) => void;
  onChange: (patch: Partial<typeof form>) => void;
  onSave: () => void;
  onCancel: () => void;
  title: string;
}) {
  const { t } = useTranslation();
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadingIntro, setUploadingIntro] = useState(false);
  const [removingIntro, setRemovingIntro] = useState(false);
  const introFileRef = useRef<HTMLInputElement>(null);

  const handleIntroUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !academyId) return;
    setUploadingIntro(true);
    try {
      const fd = new FormData();
      fd.append("intro", file);
      const res = await fetch(`${basePath}/api/admin/academies/${academyId}/intro`, {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      if (res.ok) {
        const data = await res.json() as { introVideoUrl: string };
        onChange({ introVideoUrl: data.introVideoUrl });
      }
    } catch { /* silent */ }
    setUploadingIntro(false);
    e.target.value = "";
  };

  const handleIntroRemove = async () => {
    if (!academyId) return;
    setRemovingIntro(true);
    try {
      const res = await fetch(`${basePath}/api/admin/academies/${academyId}/intro`, {
        method: "DELETE",
        credentials: "include",
      });
      if (res.ok) onChange({ introVideoUrl: null });
    } catch { /* silent */ }
    setRemovingIntro(false);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !academyId) return;
    setUploadingLogo(true);
    try {
      const fd = new FormData();
      fd.append("logo", file);
      const res = await fetch(`${basePath}/api/admin/academies/${academyId}/logo`, {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      if (res.ok) {
        const data = await res.json() as { logoUrl: string };
        onChange({ logoUrl: data.logoUrl });
      }
    } catch { /* silent */ }
    setUploadingLogo(false);
    e.target.value = "";
  };

  return (
    <div className="space-y-3">
      <p className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">{title}</p>

      {/* Logo preview */}
      <div>
        <label className="text-xs text-zinc-400 mb-1 block">Logo (optional)</label>
        <div className="flex items-center gap-3">
          <div className="w-14 h-14 rounded-xl bg-zinc-800 border border-zinc-700 flex items-center justify-center flex-shrink-0 overflow-hidden">
            {form.logoUrl ? (
              <img src={form.logoUrl} alt="Logo" className="w-full h-full object-cover" />
            ) : (
              <GraduationCap className="w-6 h-6 text-zinc-600" />
            )}
          </div>
          <div className="flex-1 space-y-1.5">
            <input
              value={form.logoUrl}
              onChange={(e) => onChange({ logoUrl: e.target.value })}
              placeholder="https://example.com/logo.png"
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
            />
            {academyId && (
              <>
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploadingLogo}
                  className="text-xs text-primary hover:underline disabled:opacity-50"
                >
                  {uploadingLogo ? "Uploading…" : "or upload file"}
                </button>
                <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleFileUpload} />
              </>
            )}
          </div>
          {form.logoUrl && (
            <button
              type="button"
              onClick={() => onChange({ logoUrl: "" })}
              className="text-zinc-500 hover:text-red-400 transition-colors text-xs"
            >
              Remove
            </button>
          )}
        </div>
      </div>

      {/* Intro video — prepended to this academy's clip exports and playback */}
      <div>
        <label className="text-xs text-zinc-400 mb-1 block">Intro Video (optional)</label>
        <p className="text-[11px] text-zinc-600 mb-1.5">Plays before every clip created under this academy, in both playback and exported files.</p>
        {!academyId ? (
          <p className="text-xs text-zinc-600">Save the academy first, then come back to add an intro video.</p>
        ) : (
          <div className="flex items-center gap-3">
            <div className="w-14 h-14 rounded-xl bg-zinc-800 border border-zinc-700 flex items-center justify-center flex-shrink-0">
              <Video className="w-6 h-6 text-zinc-600" />
            </div>
            <div className="flex-1 space-y-1">
              {form.introVideoUrl ? (
                <p className="text-xs text-zinc-400 truncate">Intro video set</p>
              ) : (
                <p className="text-xs text-zinc-600">No intro video set</p>
              )}
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => introFileRef.current?.click()}
                  disabled={uploadingIntro}
                  className="text-xs text-primary hover:underline disabled:opacity-50"
                >
                  {uploadingIntro ? "Uploading…" : form.introVideoUrl ? "Replace video" : "Upload video"}
                </button>
                {form.introVideoUrl && (
                  <button
                    type="button"
                    onClick={handleIntroRemove}
                    disabled={removingIntro}
                    className="text-xs text-zinc-500 hover:text-red-400 transition-colors disabled:opacity-50"
                  >
                    {removingIntro ? "Removing…" : "Remove"}
                  </button>
                )}
              </div>
              <input ref={introFileRef} type="file" accept="video/*" className="hidden" onChange={handleIntroUpload} />
            </div>
          </div>
        )}
      </div>

      <div>
        <label className="text-xs text-zinc-400 mb-1 block">Academy Name</label>
        <input
          value={form.name}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder="e.g. Elite Youth Academy"
          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
        />
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-1 block" htmlFor="academy-contact-phone">
          {t.academyConsole.academyContactPhone}
        </label>
        <input
          id="academy-contact-phone"
          type="tel"
          autoComplete="tel"
          dir="ltr"
          maxLength={80}
          value={form.contactPhone}
          onChange={(e) => onChange({ contactPhone: e.target.value })}
          placeholder="+962 7X XXX XXXX"
          className="w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary"
        />
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-1 block">Field</label>
        <select
          value={form.fieldId}
          onChange={(e) => onChange({ fieldId: Number(e.target.value) })}
          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-primary appearance-none"
        >
          <option value={0} disabled>Choose a field…</option>
          {fields.map((f) => (
            <option key={f.id} value={f.id}>{f.name} — {f.location}</option>
          ))}
        </select>
        {!form.fieldId && (
          <p className="mt-1 text-xs text-amber-300" role="status">
            {fields.length ? "Choose a field before saving." : "Add a field before saving an academy."}
          </p>
        )}
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-2 block">Days of Week</label>
        <div className="flex flex-wrap gap-1.5">
          {ALL_DAYS.map((day) => {
            const active = form.daysOfWeek.includes(day);
            return (
              <button
                key={day}
                type="button"
                onClick={() => onToggleDay(day)}
                className={cn(
                  "px-2.5 py-1 rounded-lg text-xs font-semibold uppercase tracking-wide transition-colors",
                  active
                    ? "bg-primary text-black"
                    : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white"
                )}
              >
                {DAY_LABELS[day]}
              </button>
            );
          })}
        </div>
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-2 block">Cameras (optional)</label>
        <div className="flex gap-2">
          {(["camera1", "camera2"] as const).map((cam) => {
            const label = cam === "camera1" ? "Camera 1" : "Camera 2";
            const active = form.cameraIds.includes(cam);
            return (
              <button
                key={cam}
                type="button"
                onClick={() =>
                  onChange({
                    cameraIds: active
                      ? form.cameraIds.filter((c) => c !== cam)
                      : [...form.cameraIds, cam],
                  })
                }
                className={cn(
                  "flex-1 py-2 rounded-lg text-xs font-semibold transition-colors border",
                  active
                    ? "bg-primary text-black border-primary"
                    : "bg-zinc-800 text-zinc-400 border-zinc-700 hover:bg-zinc-700 hover:text-white"
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-1 block">Description (optional)</label>
        <textarea
          value={form.description}
          onChange={(e) => onChange({ description: e.target.value })}
          placeholder="Brief description of the academy…"
          rows={2}
          className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white placeholder:text-zinc-600 outline-none focus:border-primary resize-none"
        />
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onSave}
          disabled={saving || !form.name.trim() || !form.fieldId}
          className="flex-1 flex items-center justify-center gap-2 bg-primary text-black font-bold py-2.5 rounded-xl text-sm disabled:opacity-50"
        >
          <Save className="w-4 h-4" />
          {saving ? "Saving…" : "Save Academy"}
        </button>
        <button
          onClick={onCancel}
          className="px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl text-sm hover:bg-zinc-700"
        >
          Cancel
        </button>
      </div>
      {saveError && <p className="text-sm text-red-300" role="alert">{saveError}</p>}
    </div>
  );
}

// ─── Live Schedules ───────────────────────────────────────────────────────────

const SCHEDULE_DAYS = [
  { key: "monday",    label: "Mo" },
  { key: "tuesday",   label: "Tu" },
  { key: "wednesday", label: "We" },
  { key: "thursday",  label: "Th" },
  { key: "friday",    label: "Fr" },
  { key: "saturday",  label: "Sa" },
  { key: "sunday",    label: "Su" },
] as const;

interface LiveSchedule {
  id: number;
  camera: string;
  startTime: string;
  endTime: string;
  daysOfWeek: string[];
  enabled: boolean;
}

function LiveSchedulesSection({ adminPassword }: { adminPassword: string }) {
  const [schedules, setSchedules] = useState<LiveSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({
    camera: "camera1" as "camera1" | "camera2",
    startTime: "",
    endTime: "",
    daysOfWeek: [] as string[],
  });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const apiFetch = useCallback(async (path: string, opts?: RequestInit) => {
    const res = await fetch(`${basePath}/api${path}`, {
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-Admin-Password": adminPassword, ...(opts?.headers ?? {}) },
      ...opts,
    });
    if (!res.ok && res.status !== 204) throw new Error(`${res.status}`);
    return res.status === 204 ? null : res.json();
  }, [adminPassword]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch("/admin/live-schedules");
      setSchedules(Array.isArray(data) ? data : []);
    } catch { /* silent */ }
    setLoading(false);
  }, [apiFetch]);

  useEffect(() => { load(); }, [load]);

  const toggleDay = (day: string) =>
    setForm((f) => ({
      ...f,
      daysOfWeek: f.daysOfWeek.includes(day)
        ? f.daysOfWeek.filter((d) => d !== day)
        : [...f.daysOfWeek, day],
    }));

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!form.startTime || !form.endTime) { setFormError("Start and end times are required"); return; }
    setSaving(true);
    try {
      const row = await apiFetch("/admin/live-schedules", {
        method: "POST",
        body: JSON.stringify(form),
      });
      setSchedules((s) => [...s, row as LiveSchedule]);
      setForm({ camera: "camera1", startTime: "", endTime: "", daysOfWeek: [] });
      setAdding(false);
    } catch {
      setFormError("Failed to save schedule");
    }
    setSaving(false);
  };

  const toggleEnabled = async (s: LiveSchedule) => {
    try {
      const updated = await apiFetch(`/admin/live-schedules/${s.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !s.enabled }),
      });
      setSchedules((prev) => prev.map((x) => x.id === s.id ? updated as LiveSchedule : x));
    } catch { /* silent */ }
  };

  const handleDelete = async (id: number) => {
    if (!confirm("Delete this schedule?")) return;
    try {
      await apiFetch(`/admin/live-schedules/${id}`, { method: "DELETE" });
      setSchedules((s) => s.filter((x) => x.id !== id));
    } catch { /* silent */ }
  };

  const dayLabel = (d: string) => SCHEDULE_DAYS.find((x) => x.key === d)?.label ?? d;
  const cameraLabel = (c: string) => c === "camera1" ? "Cam 1" : "Cam 2";

  return (
    <section>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 text-primary" />
          <h2 className="text-white font-bold text-base">Live Schedules</h2>
        </div>
        {!adding && (
          <button
            onClick={() => setAdding(true)}
            className="flex items-center gap-1 text-xs text-primary hover:opacity-80 transition-opacity"
          >
            <Plus className="w-3.5 h-3.5" /> Add
          </button>
        )}
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-900 px-4 py-3 space-y-3">
        <p className="text-zinc-500 text-xs">
          Schedules fire in <span className="text-zinc-300 font-medium">Asia/Amman</span> time. Empty days = every day.
        </p>

        {/* Add form */}
        {adding && (
          <form onSubmit={handleAdd} className="space-y-3 pb-3 border-b border-zinc-800">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-zinc-400 mb-1 block">Camera</label>
                <select
                  value={form.camera}
                  onChange={(e) => setForm((f) => ({ ...f, camera: e.target.value as "camera1" | "camera2" }))}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-2 py-2 text-sm text-white outline-none focus:border-primary appearance-none"
                >
                  <option value="camera1">Camera 1</option>
                  <option value="camera2">Camera 2</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-1.5 col-span-1">
                <div>
                  <label className="text-xs text-zinc-400 mb-1 block">Start</label>
                  <input
                    type="time"
                    value={form.startTime}
                    onChange={(e) => setForm((f) => ({ ...f, startTime: e.target.value }))}
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-2 py-2 text-sm text-white outline-none focus:border-primary"
                  />
                </div>
                <div>
                  <label className="text-xs text-zinc-400 mb-1 block">End</label>
                  <input
                    type="time"
                    value={form.endTime}
                    onChange={(e) => setForm((f) => ({ ...f, endTime: e.target.value }))}
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-2 py-2 text-sm text-white outline-none focus:border-primary"
                  />
                </div>
              </div>
            </div>
            <div>
              <label className="text-xs text-zinc-400 mb-1.5 block">Days (empty = every day)</label>
              <div className="flex gap-1">
                {SCHEDULE_DAYS.map(({ key, label }) => {
                  const active = form.daysOfWeek.includes(key);
                  return (
                    <button
                      key={key} type="button" onClick={() => toggleDay(key)}
                      className={cn(
                        "flex-1 py-1.5 rounded-lg text-[11px] font-semibold transition-colors",
                        active ? "bg-primary text-black" : "bg-zinc-800 text-zinc-500 hover:bg-zinc-700 hover:text-white"
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            {formError && (
              <p className="text-red-400 text-xs flex items-center gap-1">
                <XCircle className="w-3.5 h-3.5" /> {formError}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="submit" disabled={saving}
                className="flex-1 flex items-center justify-center gap-1.5 bg-primary text-black font-bold py-2.5 rounded-xl text-xs disabled:opacity-50"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                {saving ? "Saving…" : "Save Schedule"}
              </button>
              <button
                type="button" onClick={() => { setAdding(false); setFormError(null); }}
                className="px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl text-xs hover:bg-zinc-700"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* List */}
        {loading ? (
          <div className="text-zinc-600 text-xs text-center py-3">Loading…</div>
        ) : schedules.length === 0 && !adding ? (
          <p className="text-zinc-600 text-xs text-center py-3">No schedules yet. Add one to auto-start and stop streams.</p>
        ) : (
          <div className="space-y-2">
            {schedules.map((s) => (
              <div key={s.id} className={cn(
                "flex items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors",
                s.enabled ? "border-zinc-700 bg-zinc-800/60" : "border-zinc-800 bg-zinc-900/40 opacity-60"
              )}>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold text-white">{cameraLabel(s.camera)}</span>
                    <span className="text-xs text-zinc-300 font-mono">
                      {s.startTime} → {s.endTime}
                    </span>
                    {s.daysOfWeek.length > 0 ? (
                      <span className="text-[10px] text-zinc-500">
                        {s.daysOfWeek.map(dayLabel).join(" · ")}
                      </span>
                    ) : (
                      <span className="text-[10px] text-zinc-600">Every day</span>
                    )}
                  </div>
                </div>
                {/* Enabled toggle */}
                <button
                  onClick={() => toggleEnabled(s)}
                  title={s.enabled ? "Disable" : "Enable"}
                  className={cn(
                    "w-8 h-5 rounded-full transition-colors flex-shrink-0 relative",
                    s.enabled ? "bg-primary" : "bg-zinc-700"
                  )}
                >
                  <span className={cn(
                    "absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform",
                    s.enabled ? "translate-x-3" : "translate-x-0.5"
                  )} />
                </button>
                <button
                  onClick={() => handleDelete(s.id)}
                  className="p-1.5 rounded-lg text-zinc-600 hover:text-red-400 hover:bg-red-900/20 transition-colors flex-shrink-0"
                  title="Delete"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// ─── Live Control Tab ─────────────────────────────────────────────────────────

const CAMERAS = ["camera1", "camera2"] as const;
type Camera = typeof CAMERAS[number];

const LIVE_PLAYBACK_BASE = `${basePath}/api/live`;

interface CameraStatus {
  live: boolean;
  phase?: "off" | "starting" | "live" | "stalled" | "failed" | "refused" | "stopping";
  session?: boolean;
  startedAt?: number | string | null;
  firstFootageAt?: number | string | null;
  feedAgeSec?: number | null;
  note?: string | null;
  viewers?: number;
  [k: string]: unknown;
}

type CameraPhase = NonNullable<CameraStatus["phase"]>;

function liveControlPhase(status: CameraStatus | null): CameraPhase {
  return status?.phase ?? (status?.live ? "live" : "off");
}

function epochMilliseconds(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return Math.abs(numeric) < 100_000_000_000 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatLiveDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

interface LivePanStatus {
  on: boolean;
  state?: string | null;
  gpu?: string | null;
  usdPerHr?: number | null;
  usdSoFar?: number | null;
  behindLiveSec?: number | null;
  segmentsOut?: number | null;
  lastSessionUsd?: number | null;
  note?: string | null;
}

interface RecordingJob {
  id: string;
  camera: string;
  title: string;
  startTime: string;
  duration: number;
  submittedAt: string;
  status: string;
  jobId?: string;
}

function HlsPlayer({
  url,
  className,
  uhdUrl,
  hasUhdPlayback = false,
  storageOnly,
  defaultQuality,
}: {
  url: string;
  className?: string;
  uhdUrl?: string | null;
  hasUhdPlayback?: boolean;
  storageOnly?: boolean;
  defaultQuality?: UhdPlaybackPreference;
}) {
  const videoRef  = useRef<HTMLVideoElement>(null);
  const hlsRef    = useRef<Hls | null>(null);
  const [levels,      setLevels]      = useState<Array<{ height: number; index: number }>>([]);
  const [activeLevel, setActiveLevel] = useState<number>(-1); // -1 = Auto (ABR)
  const storageOnlySource = Boolean(storageOnly || isStreamlessStorageUrl(url));
  const storageMirrorCandidate = useMemo(
    () => storageOnlySource ? null : storageMirrorCandidateForUrl(url),
    [storageOnlySource, url],
  );
  const h264Url = directStoragePlaylistForSourceUrl(url, "h264");
  const directFourKUrl = directStoragePlaylistForSourceUrl(url, "4k");
  const directUhdUrl = storageMirrorCandidate?.url
    ?? (uhdUrl && !uhdUrl.startsWith("/api/hls-proxy/") ? uhdUrl : directFourKUrl);
  const usingStorageMirrorCandidate = Boolean(storageMirrorCandidate && directUhdUrl === storageMirrorCandidate.url);
  const [uhdAvailable, setUhdAvailable] = useState(false);
  const [h264Available, setH264Available] = useState(false);
  const storageAvailabilityRef = useRef({ uhdAvailable: false, h264Available: false });
  storageAvailabilityRef.current = { uhdAvailable, h264Available };
  const [sourceStage, setSourceStage] = useState<"checking" | "uhd" | "h264" | "cdn" | "unavailable">(
    () => storageOnlySource || storageMirrorCandidate || (directUhdUrl && readUhdPlaybackPreference() === "4k") ? "checking" : "cdn",
  );
  const positionRef = useRef<number | null>(null);
  const restorePausedRef = useRef<boolean | null>(null);
  const hasPlayedRef = useRef(false);
  const { toast } = useToast();
  const { locale } = useLocale();
  useEffect(() => { hasPlayedRef.current = false; }, [url]);

  useEffect(() => {
    let active = true;
    const element = videoRef.current;
    if (!element) return () => { active = false; };
    setSourceStage("checking");
    if (usingStorageMirrorCandidate && storageMirrorCandidate && isStorageFallbackRemembered(storageMirrorCandidate)) {
      setUhdAvailable(false);
      setH264Available(false);
      setSourceStage("cdn");
      return () => { active = false; };
    }
    if (usingStorageMirrorCandidate && storageMirrorCandidate && !isStorageFallbackRemembered(storageMirrorCandidate)) {
      void (async () => {
        const supported = supportsHevcPlayback(element);
        const available = supported && await isStorageMirrorPlaylistAvailable(storageMirrorCandidate);
        if (!active) return;
        setUhdAvailable(available);
        setH264Available(false);
        setSourceStage(available ? "uhd" : "cdn");
        console.info("[RecordingPlayback] Source selected", {
          videoId: storageMirrorCandidate.videoId ?? undefined,
          source: available ? "Storage original (HEVC)" : "Bunny Stream",
        });
      })();
      return () => { active = false; };
    }
    if ((!directUhdUrl || !hasUhdPlayback) && !h264Url) {
      setUhdAvailable(false);
      setH264Available(false);
      setSourceStage(storageOnlySource ? "unavailable" : "cdn");
      return () => { active = false; };
    }
    void (async () => {
      const sourceFrameRate = await readPlaylistFrameRate(url);
      const [available4k, availableH264] = await Promise.all([
        directUhdUrl && hasUhdPlayback
          ? Promise.all([canDecodeUhd(element, undefined, sourceFrameRate ?? 20), isUhdPlaylistAvailable(directUhdUrl)]).then(([smooth, available]) => smooth && available)
          : Promise.resolve(false),
        canUseH264Playback(element, h264Url),
      ]);
      if (!active) return;
      setUhdAvailable(available4k);
      setH264Available(availableH264);
      const selected = chooseRecordedPlaybackStage({
        preference: readUhdPlaybackPreference(),
        hasSavedPreference: hasSavedPlaybackPreference(),
        defaultQuality,
        available8k: false,
        available4k,
        availableH264,
        streamless: storageOnlySource,
      });
      const next = selected === "stream" || selected === "8k" ? "cdn" : selected ?? "unavailable";
      setSourceStage(next);
    })();
    return () => { active = false; };
  }, [defaultQuality, directUhdUrl, h264Url, hasUhdPlayback, storageOnlySource, storageMirrorCandidate, usingStorageMirrorCandidate]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;

    setLevels([]);
    setActiveLevel(-1);
    if (sourceStage === "checking" || sourceStage === "unavailable") return undefined;
    if (url.startsWith("/api/hls-proxy/") && !storageMirrorCandidate) {
      console.error("[AdminHlsPlayer] Refusing API-relayed playback source", { url });
      setSourceStage(storageOnlySource ? "unavailable" : "cdn");
      return undefined;
    }
    const directUrl = url;
    const sourceUrl = sourceStage === "uhd" ? directUhdUrl
      : sourceStage === "h264" ? h264Url
      : directUrl;
    if (!sourceUrl) {
      setSourceStage(storageOnlySource ? "unavailable" : "cdn");
      return undefined;
    }
    const initialPosition = positionRef.current;
    const initialPauseState = restorePausedRef.current;
    let disposed = false;
    let hasPlayed = false;
    let storageRecovery: StorageFallbackRecovery | null = null;
    const fallbackFromStorage = (stalled = false) => {
      if (disposed || !["uhd", "h264"].includes(sourceStage)) return;
      if (usingStorageMirrorCandidate && storageMirrorCandidate) {
        markStorageMirrorPlaybackFailed(storageMirrorCandidate);
        console.info("[RecordingPlayback] Source selected", {
          videoId: storageMirrorCandidate.videoId ?? undefined,
          source: "Bunny Stream (fallback)",
        });
      }
      const available = storageAvailabilityRef.current;
      const nextStage = sourceStage === "uhd"
          ? available.h264Available ? "h264" : storageOnlySource ? "unavailable" : "cdn"
          : storageOnlySource ? "unavailable" : "cdn";
      positionRef.current = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      restorePausedRef.current = hasPlayedRef.current && el.paused;
      setSourceStage(nextStage);
      if (stalled && nextStage !== "unavailable") {
        toast({
          title: locale === "ar"
            ? "حوّلنا لجودة أقل عشان يمشي الفيديو أسلس"
            : "Switched to a lower quality for smoother playback",
        });
      }
    };
    const storageStage = sourceStage === "uhd" || sourceStage === "h264";
    if (usingStorageMirrorCandidate && storageMirrorCandidate && sourceStage === "uhd") {
      storageRecovery = new StorageFallbackRecovery(el, storageMirrorCandidate, (snapshot) => {
        positionRef.current = snapshot.currentTime;
        restorePausedRef.current = snapshot.paused;
        el.playbackRate = snapshot.playbackRate;
        fallbackFromStorage();
      });
    }
    const stallGuard = storageStage && !usingStorageMirrorCandidate
      ? createUhdStallGuard({ onRepeatedStall: () => fallbackFromStorage(true) })
      : null;
    let uhdStartupTimer: number | null = storageStage && !usingStorageMirrorCandidate
      ? window.setTimeout(() => fallbackFromStorage(), 8_000)
      : null;
    const clearUhdStartupTimer = () => {
      if (uhdStartupTimer !== null) window.clearTimeout(uhdStartupTimer);
      uhdStartupTimer = null;
    };
    const onLoadedData = () => clearUhdStartupTimer();
    const onWaiting = () => { if (hasPlayed) stallGuard?.waiting(); };
    const onRecovered = () => stallGuard?.recovered();
    const onPlaying = () => {
      hasPlayed = true;
      hasPlayedRef.current = true;
      onRecovered();
    };
    el.addEventListener("loadeddata", onLoadedData);
    el.addEventListener("waiting", onWaiting);
    el.addEventListener("stalled", onWaiting);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onRecovered);

    if (Hls.isSupported()) {
      const hls = new Hls({
        liveSyncDurationCount: 3,
        startPosition: initialPosition ?? -1,
      });
      hlsRef.current = hls;
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) console.error("[AdminHlsPlayer] Direct CDN playback failed", {
          playlistUrl: sourceUrl,
          requestUrl: data.frag?.url ?? data.url,
          status: data.response?.code ?? null,
          details: data.details,
        });
        const mirrorCodecFailure = usingStorageMirrorCandidate
          && sourceStage === "uhd"
          && (data.type === Hls.ErrorTypes.MEDIA_ERROR
            || String(data.details ?? "").includes("Codec")
            || String(data.details ?? "") === "bufferAddCodecError");
        if (usingStorageMirrorCandidate && (data.fatal || mirrorCodecFailure)) {
          storageRecovery?.handleFatal(data, () => hls.recoverMediaError());
          return;
        }
        if (!usingStorageMirrorCandidate && storageStage && (data.fatal
          || String(data.details ?? "") === "bufferAddCodecError"
          || String(data.details ?? "") === "bufferIncompatibleCodecsError")) {
          fallbackFromStorage();
          return;
        }
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        const lvls = hls.levels
          .map((l, i) => ({ height: l.height, index: i }))
          .sort((a, b) => b.height - a.height);
        setLevels(lvls);
        setActiveLevel(-1);
        const target = initialPosition;
        if (target != null) {
          hls.startLoad(target);
          if (Math.abs(el.currentTime - target) > 0.25) el.currentTime = target;
        }
        if (initialPauseState !== true) el.play().catch(() => {});
        else el.pause();
      });
      hls.loadSource(sourceUrl);
      hls.attachMedia(el);
      el.muted = true;
      return () => {
        disposed = true;
        storageRecovery?.dispose();
        clearUhdStartupTimer();
        stallGuard?.dispose();
        el.removeEventListener("loadeddata", onLoadedData);
        el.removeEventListener("waiting", onWaiting);
        el.removeEventListener("stalled", onWaiting);
        el.removeEventListener("playing", onPlaying);
        el.removeEventListener("pause", onRecovered);
        hls.destroy();
        hlsRef.current = null;
      };
    } else if (el.canPlayType("application/vnd.apple.mpegurl")) {
      el.src = sourceUrl;
      el.muted = true;
      const onLoadedMetadata = () => {
        if (initialPosition != null) el.currentTime = initialPosition;
        if (initialPauseState !== true) el.play().catch(() => {});
        else el.pause();
      };
      const onNativeError = () => {
        if (usingStorageMirrorCandidate) {
          storageRecovery?.handleFatal(el.error);
        } else if (storageStage) fallbackFromStorage();
        else console.error("[AdminHlsPlayer] Direct CDN native playback failed", { url: sourceUrl, status: el.error?.code ?? null });
      };
      el.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
      el.addEventListener("error", onNativeError);
      el.load();
      return () => {
        disposed = true;
        storageRecovery?.dispose();
        clearUhdStartupTimer();
        stallGuard?.dispose();
        el.removeEventListener("loadeddata", onLoadedData);
        el.removeEventListener("waiting", onWaiting);
        el.removeEventListener("stalled", onWaiting);
        el.removeEventListener("playing", onPlaying);
        el.removeEventListener("pause", onRecovered);
        el.removeEventListener("loadedmetadata", onLoadedMetadata);
        el.removeEventListener("error", onNativeError);
      };
    }
    return () => {
      disposed = true;
      storageRecovery?.dispose();
      clearUhdStartupTimer();
      stallGuard?.dispose();
      el.removeEventListener("loadeddata", onLoadedData);
      el.removeEventListener("waiting", onWaiting);
      el.removeEventListener("stalled", onWaiting);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("pause", onRecovered);
    };
  }, [directUhdUrl, h264Url, locale, sourceStage, storageOnlySource, storageMirrorCandidate, toast, url, usingStorageMirrorCandidate]);

  const selectPlaybackSource = (preference: "4k" | "hd" | "stream") => {
    if (preference === "4k" && !uhdAvailable) return;
    if (preference === "hd" && !h264Available) return;
    if (preference !== "stream") writeUhdPlaybackPreference(preference);
    const element = videoRef.current;
    if (element) {
      positionRef.current = Number.isFinite(element.currentTime) ? element.currentTime : 0;
      restorePausedRef.current = hasPlayedRef.current && element.paused;
    }
    setSourceStage(preference === "4k" ? "uhd"
      : preference === "hd" ? "h264"
      : "cdn");
  };

  const setQuality = (level: number) => {
    if (hlsRef.current) hlsRef.current.currentLevel = level;
    setActiveLevel(level);
  };

  const labelFor = (h: number) => (h >= 2160 ? "4K" : `${h}p`);

  return (
    <div className="space-y-1.5">
      {storageMirrorCandidate && sourceStage !== "checking" && (
        <p className="text-[10px] font-semibold text-zinc-400" data-testid="recording-source-indicator">
          {sourceStage === "uhd"
            ? "Storage original (HEVC)"
            : storageMirrorCandidate && isStorageFallbackRemembered(storageMirrorCandidate)
              ? "Bunny Stream (fallback)"
              : "Bunny Stream"}
        </p>
      )}
      <video
        ref={videoRef}
        className={cn("w-full rounded-xl bg-black", className)}
        playsInline
        muted
        controls
      />
      {levels.length > 1 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-zinc-500 text-[10px]">Quality:</span>
          <button
            type="button"
            onClick={() => setQuality(-1)}
            className={cn(
              "text-[10px] px-2 py-0.5 rounded-full border transition-colors",
              activeLevel === -1
                ? "border-primary text-primary bg-primary/10"
                : "border-zinc-700 text-zinc-400 hover:border-zinc-500",
            )}
          >
            Auto
          </button>
          {levels.map(({ height, index }) => (
            <button
              key={index}
              type="button"
              onClick={() => setQuality(index)}
              className={cn(
                "text-[10px] px-2 py-0.5 rounded-full border transition-colors",
                activeLevel === index
                  ? "border-primary text-primary bg-primary/10"
                  : "border-zinc-700 text-zinc-400 hover:border-zinc-500",
              )}
            >
              {labelFor(height)}
            </button>
          ))}
        </div>
      )}
      {sourceStage === "unavailable" && (
        <p className="text-[10px] text-amber-300">No compatible Storage rendition is ready for this recording.</p>
      )}
      {!usingStorageMirrorCandidate && sourceStage !== "checking" && [
        ...(uhdAvailable ? ["4k" as const] : []),
        ...(h264Available ? ["hd" as const] : []),
        ...(!storageOnlySource ? ["stream" as const] : []),
      ].length > 1 && (
        <button
          type="button"
          data-testid="button-playback-uhd-toggle"
          aria-label="Change recording quality"
          onClick={() => {
            const options = [
              ...(uhdAvailable ? ["4k" as const] : []),
              ...(h264Available ? ["hd" as const] : []),
              ...(!storageOnlySource ? ["stream" as const] : []),
            ];
            const current = sourceStage === "uhd" ? "4k"
              : sourceStage === "h264" ? "hd" : "stream";
            const next = options[(options.indexOf(current) + 1) % options.length];
            if (next) selectPlaybackSource(next);
          }}
          className={cn(
            "text-[10px] px-2 py-0.5 rounded-full border transition-colors",
            sourceStage === "uhd" || sourceStage === "h264"
              ? "border-primary text-primary bg-primary/10"
              : "border-zinc-700 text-zinc-400 hover:border-zinc-500",
          )}
        >
          {sourceStage === "uhd" ? "4K"
            : sourceStage === "h264" ? "H.264" : "Stream"}
        </button>
      )}
    </div>
  );
}

function CameraCard({
  camera,
  adminPassword,
}: {
  camera: Camera;
  adminPassword: string;
}) {
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const statusRequestIdRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [showPlayer, setShowPlayer] = useState(false);
  const [pendingControl, setPendingControl] = useState<"start" | "stop" | null>(null);
  const [startClickedAtMs, setStartClickedAtMs] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [autoPanStatus, setAutoPanStatus] = useState<LivePanStatus | null>(null);
  const [autoPanWorking, setAutoPanWorking] = useState(false);
  const [autoPanError, setAutoPanError] = useState<string | null>(null);

  const contaboFetch = useCallback(async (path: string, opts?: RequestInit) => {
    const res = await fetch(`${basePath}/api${path}`, {
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": adminPassword,
        ...(opts?.headers ?? {}),
      },
      ...opts,
    });
    if (res.status === 401) throw new Error("bad_password");
    if (res.status === 204) return null;
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const responseBody = body && typeof body === "object"
        ? body as { detail?: unknown; error?: unknown; message?: unknown }
        : null;
      const message = [responseBody?.detail, responseBody?.error, responseBody?.message]
        .find((value): value is string => typeof value === "string" && !!value.trim());
      throw new Error(message ?? `Control request failed (${res.status})`);
    }
    return body;
  }, [adminPassword]);

  const autoPanFetch = useCallback(async (path: string, opts?: RequestInit) => {
    const res = await fetch(`${basePath}/api${path}`, {
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": adminPassword,
        ...(opts?.headers ?? {}),
      },
      ...opts,
    });
    if (res.status === 401) throw new Error("bad_password");
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = body && typeof body === "object"
        ? body as { message?: unknown; error?: unknown }
        : null;
      const message = typeof detail?.message === "string"
        ? detail.message
        : typeof detail?.error === "string"
          ? detail.error
          : `Control request failed (${res.status})`;
      throw new Error(message);
    }
    return body;
  }, [adminPassword]);

  const fetchAutoPanStatus = useCallback(async () => {
    try {
      const data = await autoPanFetch(`/admin/contabo/livepan/status/${camera}`);
      if (!data || typeof data !== "object" || typeof (data as { on?: unknown }).on !== "boolean") {
        throw new Error("Invalid Auto-pan status response");
      }
      setAutoPanStatus(data as LivePanStatus);
      setAutoPanError(null);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not reach the livepan control server";
      setAutoPanError(message === "bad_password" ? "Wrong password" : message);
    }
  }, [autoPanFetch, camera]);

  const autoPanPollIntervalMs = autoPanStatus?.state === "starting" || autoPanStatus?.state === "stopping"
    ? 2_000
    : 10_000;

  useEffect(() => {
    void fetchAutoPanStatus();
  }, [fetchAutoPanStatus]);

  useEffect(() => {
    const timer = window.setInterval(() => { void fetchAutoPanStatus(); }, autoPanPollIntervalMs);
    return () => window.clearInterval(timer);
  }, [autoPanPollIntervalMs, fetchAutoPanStatus]);

  const handleAutoPanToggle = async () => {
    if (!autoPanStatus) return;
    setAutoPanWorking(true);
    setAutoPanError(null);
    const action = autoPanStatus.on ? "stop" : "start";
    try {
      await autoPanFetch(`/admin/contabo/livepan/${action}/${camera}`, { method: "POST" });
      await fetchAutoPanStatus();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Auto-pan request failed";
      setAutoPanError(message === "bad_password" ? "Wrong password" : message);
    } finally {
      setAutoPanWorking(false);
    }
  };

  const fetchStatus = useCallback(async () => {
    const requestId = ++statusRequestIdRef.current;
    try {
      const data = await contaboFetch(`/admin/contabo/status/${camera}`);
      if (requestId !== statusRequestIdRef.current) return;
      setStatus(data as CameraStatus);
      setError(null);
    } catch (e) {
      if (requestId !== statusRequestIdRef.current) return;
      const msg = e instanceof Error ? e.message : "Error";
      setError(msg === "bad_password" ? "Wrong password" : msg || "Could not reach control server");
    } finally {
      if (requestId === statusRequestIdRef.current) setLoading(false);
    }
  }, [camera, contaboFetch]);

  const phase = liveControlPhase(status);
  const isTerminalFailure = phase === "failed" || phase === "refused";
  const isStarting = phase === "starting" || (pendingControl === "start" && phase === "off");
  const isStopping = phase === "stopping" || (
    pendingControl === "stop" && phase !== "off" && !isTerminalFailure
  );
  const isLive = phase === "live" && !isStopping;
  const isStalled = phase === "stalled" && !isStopping;
  const statusPollMs = isStarting || isStopping ? 2_000 : 8_000;
  const canStart = (phase === "off" || isTerminalFailure) && status?.session !== true;
  const canStop = !isStopping && (
    status?.session === true || isStarting || isLive || isStalled
  );
  const startAtMs = phase === "starting"
    ? epochMilliseconds(status?.startedAt) ?? startClickedAtMs
    : startClickedAtMs;
  const startElapsedSeconds = startAtMs == null ? 0 : Math.max(0, (clockNow - startAtMs) / 1000);
  const startProgress = Math.min(100, (startElapsedSeconds / 60) * 100);
  const firstFootageAtMs = epochMilliseconds(status?.firstFootageAt);
  const liveDurationSeconds = firstFootageAtMs == null
    ? null
    : Math.max(0, (clockNow - firstFootageAtMs) / 1000);
  const feedAgeSeconds = typeof status?.feedAgeSec === "number" && Number.isFinite(status.feedAgeSec)
    ? Math.max(0, Math.floor(status.feedAgeSec))
    : null;

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    const id = window.setInterval(() => { void fetchStatus(); }, statusPollMs);
    return () => clearInterval(id);
  }, [fetchStatus, statusPollMs]);

  useEffect(() => {
    if (!isStarting && !isLive) return;
    setClockNow(Date.now());
    const id = window.setInterval(() => setClockNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [isStarting, isLive]);

  useEffect(() => {
    if (!isStarting) setStartClickedAtMs(null);
  }, [isStarting]);

  const handleStart = async () => {
    const previousStatus = status;
    const clickedAt = Date.now();
    setPendingControl("start");
    setStartClickedAtMs(clickedAt);
    setStatus((current) => ({
      ...(current ?? { live: false }),
      live: false,
      phase: "starting",
      session: true,
      startedAt: Math.floor(clickedAt / 1000),
      note: null,
    }));
    setError(null);
    setControlError(null);
    setWorking(true);
    try {
      const response = await contaboFetch(`/admin/contabo/live/start/${camera}`, { method: "POST" });
      statusRequestIdRef.current += 1;
      if (response && typeof response === "object") setStatus(response as CameraStatus);
    } catch (e) {
      statusRequestIdRef.current += 1;
      setStatus(previousStatus);
      setStartClickedAtMs(null);
      await fetchStatus();
      const message = e instanceof Error ? e.message : "Start failed";
      setControlError(message === "bad_password" ? "Wrong password" : message);
    } finally {
      setPendingControl(null);
      setWorking(false);
    }
  };

  const handleStop = async () => {
    if (!confirm(`Stop live stream for ${camera}?`)) return;
    const previousStatus = status;
    setPendingControl("stop");
    setStatus((current) => ({
      ...(current ?? { live: false }),
      live: false,
      phase: "stopping",
      session: true,
    }));
    setError(null);
    setControlError(null);
    setWorking(true);
    try {
      const response = await contaboFetch(`/admin/contabo/live/stop/${camera}`, { method: "POST" });
      statusRequestIdRef.current += 1;
      if (response && typeof response === "object") setStatus(response as CameraStatus);
      setShowPlayer(false);
    } catch (e) {
      statusRequestIdRef.current += 1;
      setStatus(previousStatus);
      await fetchStatus();
      const message = e instanceof Error ? e.message : "Stop failed";
      setControlError(message === "bad_password" ? "Wrong password" : message);
    } finally {
      setPendingControl(null);
      setWorking(false);
    }
  };

  const playbackUrl = `${LIVE_PLAYBACK_BASE}/${camera}/index.m3u8`;
  const label = camera === "camera1" ? "Camera 1" : "Camera 2";
  const visibleError = controlError ?? error;
  const autoPanIsOff = autoPanStatus != null && (
    !autoPanStatus.on || autoPanStatus.state === "off"
  );

  return (
    <div className={cn(
      "rounded-2xl border overflow-hidden transition-colors",
      isLive ? "border-turf/60 bg-surface" :
      isStalled ? "border-amber-500/50 bg-surface" :
      isTerminalFailure ? "border-red-500/50 bg-surface" :
      "border-line bg-surface/60",
    )}>
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-line">
        <div className={cn(
          "w-2.5 h-2.5 rounded-full flex-shrink-0",
          loading ? "bg-muted-text animate-pulse" :
          isLive ? "bg-turf animate-pulse" :
          isStalled ? "bg-amber-400" :
          isTerminalFailure ? "bg-red-500" :
          isStarting || isStopping ? "bg-muted-text animate-pulse" :
          "bg-muted-text",
        )} />
        <span className="text-text font-semibold text-sm">{label}</span>
        {isLive && (
          <span className="text-[10px] bg-turf/10 text-turf border border-turf/40 px-2 py-0.5 rounded-full font-medium tracking-wide ml-auto">
            LIVE
          </span>
        )}
        {isStarting && (
          <span className="text-[10px] text-muted-text ml-auto">STARTING</span>
        )}
        {isStopping && (
          <span className="inline-flex items-center gap-1 text-[10px] text-muted-text ml-auto">
            <Loader2 className="w-3 h-3 animate-spin" />
            STOPPING
          </span>
        )}
        {isStalled && (
          <span className="text-[10px] bg-amber-500/10 text-amber-300 border border-amber-500/40 px-2 py-0.5 rounded-full font-medium tracking-wide ml-auto">
            STALLED
          </span>
        )}
        {isTerminalFailure && (
          <span className="text-[10px] bg-red-500/10 text-red-300 border border-red-500/40 px-2 py-0.5 rounded-full font-medium tracking-wide ml-auto">
            {phase.toUpperCase()}
          </span>
        )}
        {phase === "off" && !loading && (
          <span className="text-[10px] text-muted-text ml-auto">Offline</span>
        )}
      </div>

      {/* Status info */}
      <div className="px-4 py-3 space-y-3">
        {visibleError && (
          <div className="flex items-center gap-2 text-text text-xs bg-surface border border-line rounded-xl px-3 py-2">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            {visibleError}
          </div>
        )}

        {autoPanError && (
          <div role="alert" className="flex items-center gap-2 text-text text-xs bg-surface border border-line rounded-xl px-3 py-2">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 text-amber-400" />
            <span>{autoPanError}</span>
          </div>
        )}

        {loading && (
          <div className="flex items-center gap-2 text-muted-text text-xs">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Checking status…
          </div>
        )}

        {isStarting && (
          <div role="status" className="rounded-xl border border-line bg-raised/50 px-3 py-3 space-y-2">
            <div className="flex items-center gap-2 text-text text-xs font-medium">
              <Loader2 className="w-3.5 h-3.5 flex-shrink-0 animate-spin text-muted-text" />
              <span>Starting live — switching the camera on…</span>
            </div>
            {status?.note && <p className="text-muted-text text-[11px]">{status.note}</p>}
            <div
              role="progressbar"
              aria-label="Waiting for first footage"
              aria-valuemin={0}
              aria-valuemax={60}
              aria-valuenow={Math.min(60, Math.floor(startElapsedSeconds))}
              className="h-1.5 overflow-hidden rounded-full bg-line"
            >
              <div
                className="h-full rounded-full bg-turf transition-[width] duration-500"
                style={{ width: `${startProgress}%` }}
              />
            </div>
            <div className="flex justify-between gap-3 text-[11px]">
              <span className="text-muted-text">Waiting for first footage</span>
              <span className="font-mono text-text">{formatLiveDuration(startElapsedSeconds)}</span>
            </div>
          </div>
        )}

        {isStopping && (
          <div role="status" className="rounded-xl border border-line bg-raised/50 px-3 py-2.5 space-y-1">
            <div className="flex items-center gap-2 text-text text-xs font-medium">
              <Loader2 className="w-3.5 h-3.5 flex-shrink-0 animate-spin text-muted-text" />
              <span>Stopping — switching the camera off…</span>
            </div>
            {status?.note && <p className="pl-5 text-muted-text text-[11px]">{status.note}</p>}
          </div>
        )}

        {isStalled && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 space-y-1">
            <p className="text-amber-200 text-xs font-medium">{status?.note || "The live feed has stalled."}</p>
            <p className="text-amber-200/70 text-[11px]">
              {feedAgeSeconds === null ? "Last footage age unavailable." : `Last footage ${feedAgeSeconds}s ago.`}
            </p>
          </div>
        )}

        {isTerminalFailure && status?.note && status.note !== visibleError && (
          <div className="rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2.5 text-red-200 text-xs">
            {status.note}
          </div>
        )}

        <div className="rounded-xl border border-line bg-surface/70 px-3 py-3 space-y-2">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-text text-xs font-semibold">Auto-pan</p>
              <p className="text-muted-text text-[11px] mt-0.5">
                Rents a GPU while on (~$0.25/h). Turns itself off after 10 min without footage or after 4 h.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={`Auto-pan for ${label}`}
              aria-checked={autoPanStatus?.on === true}
              disabled={autoPanWorking || !autoPanStatus}
              onClick={() => void handleAutoPanToggle()}
              className={cn(
                "relative h-6 w-11 flex-shrink-0 rounded-full transition-colors disabled:opacity-40",
                autoPanStatus?.on ? "bg-turf" : "bg-zinc-700",
              )}
            >
              <span className={cn(
                "absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-transform",
                autoPanStatus?.on ? "translate-x-6" : "translate-x-1",
              )} />
            </button>
          </div>

          {autoPanStatus ? (
            <>
              <p className="text-text text-[11px]">
                State: <span className="font-medium">{autoPanIsOff ? "off" : autoPanStatus.state ?? "on"}</span>
                {autoPanIsOff && typeof autoPanStatus.lastSessionUsd === "number" && (
                  <span className="font-normal text-muted-text"> · Last session: ${autoPanStatus.lastSessionUsd.toFixed(2)}</span>
                )}
              </p>
              {!autoPanIsOff && (
                <p className="text-muted-text text-[11px]">
                  {autoPanStatus.gpu ?? "GPU pending"}
                  {" · "}
                  {typeof autoPanStatus.usdPerHr === "number" ? `$${autoPanStatus.usdPerHr.toFixed(2)}/h` : "Rate unavailable"}
                  {" · "}
                  {typeof autoPanStatus.usdSoFar === "number" ? `$${autoPanStatus.usdSoFar.toFixed(2)} so far` : "Cost unavailable"}
                  {" · "}
                  {typeof autoPanStatus.behindLiveSec === "number" ? `${Math.round(autoPanStatus.behindLiveSec)} s behind live` : "— s behind live"}
                </p>
              )}
              {autoPanStatus.note && <p className="text-muted-text text-[11px]">{autoPanStatus.note}</p>}
            </>
          ) : autoPanError ? null : (
            <p className="text-muted-text text-[11px]">Checking Auto-pan status…</p>
          )}
        </div>

        <StreamingPanel target={{ kind: "admin", camera }} preferenceKey={camera} />

        {!loading && isLive && (
          <div className="flex items-center gap-1.5 text-xs text-muted-text">
            <Clock className="w-3 h-3" />
            {liveDurationSeconds === null
              ? "Live for —"
              : `Live for ${formatLiveDuration(liveDurationSeconds)}`}
          </div>
        )}

        {/* Playback link when live */}
        {isLive && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <a
                href={playbackUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 text-xs text-turf hover:text-text transition-colors truncate"
              >
                <LinkIcon className="w-3 h-3 flex-shrink-0" />
                <span className="truncate">{playbackUrl}</span>
              </a>
            </div>
            <button
              onClick={() => setShowPlayer((p) => !p)}
              className="flex items-center gap-1.5 text-xs text-muted-text hover:text-text transition-colors"
            >
              <Play className="w-3 h-3" />
              {showPlayer ? "Hide preview" : "Preview stream"}
            </button>
            {showPlayer && (
              <HlsPlayer url={playbackUrl} className="max-h-48" />
            )}
          </div>
        )}

        {/* Action buttons */}
        <div className="flex gap-2 pt-1">
          <button
            onClick={handleStart}
            disabled={working || loading || !canStart}
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl text-xs font-semibold bg-floodlight text-void hover:bg-floodlight/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <Radio className="w-3.5 h-3.5" />
            Start Live
          </button>
          <button
            onClick={handleStop}
            disabled={working || loading || !canStop}
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl text-xs font-semibold border border-line bg-transparent text-text hover:bg-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <Square className="w-3.5 h-3.5" />
            Stop Live
          </button>
          <button
            onClick={fetchStatus}
            disabled={loading}
            className="px-3 py-2.5 rounded-xl border border-line bg-transparent text-muted-text hover:text-text hover:bg-raised transition-colors disabled:opacity-40"
            title="Refresh"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>
    </div>
  );
}

function RecordingRequestForm({
  adminPassword,
  onSubmitted,
}: {
  adminPassword: string;
  onSubmitted: () => void;
}) {
  const [camera, setCamera] = useState<Camera>("camera1");
  const [startTime, setStartTime] = useState("");
  const [duration, setDuration] = useState("");
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const contaboPost = async (path: string, body: unknown) => {
    const res = await fetch(`${basePath}/api${path}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": adminPassword,
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401) throw new Error("Wrong password");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error ?? `Error ${res.status}`);
    return data;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const dur = parseFloat(duration);
    if (!startTime.trim()) { setError("Start time is required"); return; }
    if (isNaN(dur) || dur <= 0) { setError("Duration must be a positive number (seconds)"); return; }
    if (!title.trim()) { setError("Title is required"); return; }

    setSubmitting(true);
    setError(null);
    setSuccess(false);
    try {
      await contaboPost(`/admin/contabo/record/${camera}`, {
        startTime: startTime.trim(),
        duration: dur,
        title: title.trim(),
      });
      setSuccess(true);
      setStartTime("");
      setDuration("");
      setTitle("");
      onSubmitted();
      setTimeout(() => setSuccess(false), 3000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Camera</label>
          <select
            value={camera}
            onChange={(e) => setCamera(e.target.value as Camera)}
            className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-primary appearance-none"
          >
            <option value="camera1">Camera 1</option>
            <option value="camera2">Camera 2</option>
          </select>
        </div>
        <div>
          <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Duration (seconds)</label>
          <input
            type="number"
            min="1"
            step="1"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
            placeholder="e.g. 300"
            className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
          />
        </div>
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-1.5 block font-medium">
          Start Time <span className="text-zinc-600 font-normal">(offset in live stream, e.g. "00:02:30" or seconds from start)</span>
        </label>
        <input
          type="text"
          value={startTime}
          onChange={(e) => setStartTime(e.target.value)}
          placeholder="e.g. 00:02:30 or 150"
          className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
        />
      </div>
      <div>
        <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Recording Title</label>
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Galaxy Field – Morning Session"
          className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
        />
      </div>

      {error && (
        <div className="flex items-center gap-2 text-red-400 text-xs bg-red-900/20 border border-red-700/40 rounded-xl px-3 py-2">
          <XCircle className="w-3.5 h-3.5 flex-shrink-0" />
          {error}
        </div>
      )}
      {success && (
        <div className="flex items-center gap-2 text-green-400 text-xs bg-green-900/20 border border-green-700/40 rounded-xl px-3 py-2">
          <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
          Recording request submitted — check the list below for status
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="w-full flex items-center justify-center gap-2 bg-primary text-black font-bold py-3 rounded-xl text-sm disabled:opacity-50 hover:opacity-90 transition-opacity"
      >
        {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Video className="w-4 h-4" />}
        {submitting ? "Submitting…" : "Request Recording"}
      </button>
    </form>
  );
}

function RecordingsList({
  adminPassword,
  refreshKey,
}: {
  adminPassword: string;
  refreshKey: number;
}) {
  const [jobs, setJobs] = useState<RecordingJob[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchJobs = useCallback(async () => {
    try {
      const res = await fetch(`${basePath}/api/admin/contabo/recordings`, {
        credentials: "include",
        headers: { "X-Admin-Password": adminPassword },
      });
      if (res.ok) {
        const data = await res.json();
        setJobs(Array.isArray(data) ? data : []);
      }
    } catch { /* silent */ } finally {
      setLoading(false);
    }
  }, [adminPassword]);

  useEffect(() => { fetchJobs(); }, [fetchJobs, refreshKey]);
  useEffect(() => {
    const id = setInterval(fetchJobs, 10000);
    return () => clearInterval(id);
  }, [fetchJobs]);

  const statusColor = (s: string) => {
    if (s === "done" || s === "completed") return "text-green-400 bg-green-900/20 border-green-700/40";
    if (s === "error" || s === "failed") return "text-red-400 bg-red-900/20 border-red-700/40";
    if (s === "processing") return "text-blue-400 bg-blue-900/20 border-blue-700/40";
    return "text-amber-400 bg-amber-900/20 border-amber-700/40"; // queued / submitted
  };

  const StatusIcon = ({ s }: { s: string }) => {
    if (s === "done" || s === "completed") return <CheckCircle2 className="w-3 h-3" />;
    if (s === "error" || s === "failed") return <XCircle className="w-3 h-3" />;
    if (s === "processing") return <Loader2 className="w-3 h-3 animate-spin" />;
    return <Clock className="w-3 h-3" />;
  };

  if (loading) return <div className="text-center py-8 text-zinc-500 text-sm">Loading…</div>;
  if (!jobs.length) return (
    <div className="text-center py-8 text-zinc-600 text-sm">No recording requests yet</div>
  );

  return (
    <div className="space-y-2">
      {jobs.map((job) => (
        <div key={job.id} className="flex items-start gap-3 p-3 rounded-xl border border-zinc-800 bg-zinc-900">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-white text-sm font-medium truncate">{job.title}</span>
              <span className={cn(
                "text-[10px] px-1.5 py-0.5 rounded-full border flex items-center gap-1 font-medium",
                statusColor(job.status)
              )}>
                <StatusIcon s={job.status} />
                {job.status}
              </span>
            </div>
            <p className="text-zinc-500 text-xs mt-0.5">
              {job.camera} · start: {job.startTime} · {job.duration}s
            </p>
            <p className="text-zinc-600 text-[10px] mt-0.5">
              {new Date(job.submittedAt).toLocaleString()}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Live Job Card helpers ────────────────────────────────────────────────────

function phaseLabel(phase: JobPhase | undefined, status?: PlaybackJob["status"]): string {
  if (status === "queued") return "Queued";
  if (status === "cancelled") return "Cancelled";
  switch (phase) {
    case "search":   return "Searching the SD card";
    case "download": return "Pulling from camera";
    case "assemble": return "Assembling";
    case "upload":   return "Uploading to Bunny";
    case "encode":   return "Bunny is encoding";
    case "done":     return "Ready";
    case "failed":   return "Failed";
    default:         return phase ?? "Working…";
  }
}

function formatEtaSecs(secs: number): string {
  if (secs < 60) return "under a minute left";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `about ${mins} min left`;
  const hrs  = Math.floor(mins / 60);
  const rem  = mins % 60;
  return rem > 0 ? `about ${hrs} hr ${rem} min left` : `about ${hrs} hr left`;
}

// ─── Live Job Card ────────────────────────────────────────────────────────────

function LiveJobCard({
  cam,
  jobId,
  adminPassword,
  initialJob,
  savedRequest,
  onRetry,
  onRemove,
}: {
  cam: string;
  jobId: string;
  adminPassword: string;
  initialJob?: PlaybackJob;
  savedRequest?: LiveJobRef["savedRequest"];
  onRetry?: (req: NonNullable<LiveJobRef["savedRequest"]>) => void;
  onRemove?: () => void;
}) {
  const [showPlayer, setShowPlayer] = useState(false);

  const { data: job } = useQuery<PlaybackJob>({
    queryKey: ["hq-job", cam, jobId],
    queryFn: async () => {
      const res = await fetch(`${basePath}/api/admin/contabo/hq/${cam}/${jobId}`, {
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Admin-Password": adminPassword },
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error((d as { error?: string }).error ?? `Error ${res.status}`);
      }
      return res.json() as Promise<PlaybackJob>;
    },
    initialData: initialJob,
    refetchInterval: (query) => {
      const s = (query.state.data as PlaybackJob | undefined)?.status;
      return s === "done" || s === "failed" || s === "cancelled" ? false : 2_000;
    },
    staleTime: 1_000,
  });

  if (!job) return null;

  const isDone   = job.status === "done";
  const isFailed = job.status === "failed";
  const isCancelled = job.status === "cancelled";
  const isTerminal = isDone || isFailed || isCancelled;
  const isEncode = job.phase === "encode";
  const percent  = job.percent ?? 0;

  // Normalise segments to the new shape (old shape was a plain number)
  const segments = (job.segments && typeof job.segments === "object" && !Array.isArray(job.segments))
    ? (job.segments as { total: number; done: number; failed: number })
    : null;

  // Normalise bytes (old shape had bytesExpected/bytesDownloaded at top level)
  const bytesTotal = job.bytes?.total ?? job.bytesExpected ?? 0;
  const bytesDone  = job.bytes?.downloaded ?? job.bytesDownloaded ?? 0;

  const playbackUrl = job.playbackUrl ?? job.playback ?? null;

  // Requested time window display
  const reqStart = job.requested?.start ?? job.start ?? null;
  const reqEnd   = job.requested?.end   ?? job.end   ?? null;
  const timeWindow = reqStart && reqEnd
    ? `${reqStart.slice(11, 16)} – ${reqEnd.slice(11, 16)}  ·  ${reqStart.slice(0, 10)}`
    : null;

  return (
    <div className={cn(
      "rounded-xl border p-3.5 space-y-3",
       isDone   ? "border-green-700/40 bg-green-900/10"
       : isFailed ? "border-red-700/40 bg-red-900/10"
       : isCancelled ? "border-zinc-700/40 bg-zinc-900/50"
      : "border-blue-700/40 bg-blue-900/10",
    )}>
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
           {isDone
            ? <CheckCircle2 className="w-3.5 h-3.5 text-green-400 flex-shrink-0" />
            : isFailed
              ? <XCircle className="w-3.5 h-3.5 text-red-400 flex-shrink-0" />
               : isCancelled
                 ? <X className="w-3.5 h-3.5 text-zinc-500 flex-shrink-0" />
              : <Loader2 className="w-3.5 h-3.5 text-blue-400 flex-shrink-0 animate-spin" />}
          <div className="min-w-0">
            <p className="text-white text-sm font-medium truncate">{job.title || "Footage request"}</p>
            <div className="flex items-center gap-2 flex-wrap mt-0.5">
              {timeWindow && (
                <p className="text-zinc-500 text-[10px] font-mono">{timeWindow}</p>
              )}
              {job.engine && (
                <span className="text-[9px] px-1.5 py-0.5 rounded-full border border-zinc-700 text-zinc-500 font-medium">
                  {job.engine === "playback" ? "Playback engine"
                    : job.engine === "download" ? "Direct download"
                    : job.engine === "ftp" ? "Server FTP store"
                    : job.engine}
                </span>
              )}
            </div>
          </div>
        </div>
        {onRemove && (
          <button type="button" onClick={onRemove} className="text-zinc-600 hover:text-zinc-400 transition-colors flex-shrink-0">
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* In-progress */}
       {!isTerminal && (
        <div className="space-y-2">
          {/* Phase + percent */}
          <div className="flex items-center justify-between text-xs">
            <span className={cn("font-medium", isEncode ? "text-violet-400" : "text-blue-400")}>
               {phaseLabel(job.phase, job.status)}
            </span>
            <span className="text-zinc-500 tabular-nums">{percent}%</span>
          </div>

          {/* Progress bar — driven by percent, never computed from bytes */}
          <div className="w-full bg-zinc-800 rounded-full h-2 overflow-hidden">
            <div
              className={cn(
                "h-2 rounded-full transition-all duration-700",
                isEncode ? "bg-violet-500" : "bg-primary",
              )}
              style={{ width: `${percent}%` }}
            />
          </div>

          {/* Detail row */}
          <div className="text-[10px] text-zinc-500 flex flex-wrap gap-x-3 gap-y-0.5">
            {segments && (
              <span>
                {segments.done}/{segments.total} segs
                {segments.failed > 0 && <span className="text-red-400"> · {segments.failed} failed</span>}
              </span>
            )}
            {bytesTotal > 0 && (
              <span>{(bytesDone / 1e6).toFixed(0)} / {(bytesTotal / 1e6).toFixed(0)} MB</span>
            )}
            {job.rate != null && job.rate > 0 && (
              <span>{job.rate.toFixed(1)} MB/s</span>
            )}
            {job.workers != null && job.workerCeiling != null && (
              <span>{job.workers} of {job.workerCeiling} streams</span>
            )}
            {job.phase === "download" && job.eta != null && (
              <span className="text-zinc-400">{formatEtaSecs(job.eta)}</span>
            )}
          </div>

          {/* Encode-specific note — eta is null here; Bunny encodes at ~real time */}
          {isEncode && (
            <p className="text-violet-300/80 text-[10px] leading-relaxed">
              Bunny is encoding — this takes about as long as the footage itself.
              An hour of footage takes roughly an hour here.
            </p>
          )}

          {/* Message from engine */}
          {job.message && (
            <p className="text-zinc-400 text-[10px] leading-relaxed">{job.message}</p>
          )}
        </div>
      )}

      {/* Done state */}
      {isDone && (
        <div className="space-y-2">
          <p className="text-green-400 text-xs font-semibold">✓ Footage ready</p>
          {job.recordingImport && "recordingId" in job.recordingImport && (
            <p className="text-turf text-[10px]">
              {job.recordingImport.created ? "Added to recordings" : "Already in recordings"}
              {" · "}#{job.recordingImport.recordingId}
            </p>
          )}
          {job.recordingImport && "error" in job.recordingImport && (
            <p className="text-amber-300 text-[10px]">{job.recordingImport.error}</p>
          )}
          {job.message && <p className="text-zinc-400 text-[10px]">{job.message}</p>}
          {playbackUrl && (
            <div className="space-y-1.5">
              <a
                href={playbackUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-green-400 hover:text-green-300 transition-colors font-medium"
              >
                <Play className="w-3 h-3" /> Watch footage
              </a>
              <button
                type="button"
                onClick={() => setShowPlayer((p) => !p)}
                className="block text-[10px] text-zinc-500 hover:text-zinc-400 transition-colors"
              >
                {showPlayer ? "Hide inline player" : "Play inline"}
              </button>
              {showPlayer && (
                <HlsPlayer
                  url={playbackUrl}
                  storageOnly={isStreamlessStorageUrl(playbackUrl)}
                  className="max-h-64 mt-1"
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* Failed state */}
      {isFailed && (
        <div className="space-y-2">
          <p className="text-red-400 text-xs leading-relaxed font-medium">
            {job.error ?? "Unknown error"}
          </p>
          {savedRequest && onRetry && (
            <button
              type="button"
              onClick={() => onRetry(savedRequest)}
              className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white border border-zinc-700 hover:border-zinc-500 px-3 py-1.5 rounded-lg transition-colors"
            >
              <RefreshCw className="w-3 h-3" /> Retry request
            </button>
          )}
        </div>
      )}

      {isCancelled && (
        <p className="text-zinc-500 text-xs">This request was cancelled.</p>
      )}
    </div>
  );
}

// ─── SD Pull Section ──────────────────────────────────────────────────────────

function SdPullSection({ adminPassword }: { adminPassword: string }) {
  // Today's date in Amman local time (UTC+3) — used to match FTP window
  const todayAmman = () => new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const [camera, setCamera]         = useState<Camera>("camera1");
  const [date,   setDate]           = useState(todayAmman);

  // FTP (instant) availability — fetched on camera change, no date required
  const [ftpAvail,   setFtpAvail]   = useState<FtpAvailability | null>(null);
  const [ftpLoading, setFtpLoading] = useState(false);

  // SD (historical) availability for the selected date
  const [availability, setAvailability] = useState<SdAvailability | null>(null);
  const [availLoading, setAvailLoading] = useState(false);
  const [availError,   setAvailError]   = useState<string | null>(null);

  // Hour-range selection
  const [startHour, setStartHour] = useState<number | null>(null);
  const [endHour,   setEndHour]   = useState<number | null>(null);

  // Pull method — user picks; "playback" is the default
  const [pullMethod, setPullMethod] = useState<"playback" | "sd">("playback");
  // Slow-path confirm (reset whenever method or hour selection changes)
  const [confirmed, setConfirmed] = useState(false);

  // Submission
  const [title,       setTitle]       = useState("");
  const [submitting,  setSubmitting]  = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Live job cards — each renders its own TanStack Query poll
  const [liveJobRefs, setLiveJobRefs] = useState<LiveJobRef[]>([]);

  // ─── auth-bearing fetch helper ─────────────────────────────────────────────
  const contaboFetch = useCallback(async (path: string, opts?: RequestInit) => {
    const res = await fetch(`${basePath}/api${path}`, {
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": adminPassword,
        ...(opts?.headers ?? {}),
      },
      ...opts,
    });
    if (res.status === 401) throw new Error("bad_password");
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error ?? `Error ${res.status}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }, [adminPassword]);

  // ─── effects ───────────────────────────────────────────────────────────────

  // Off-schedule FTP store availability (re-fetches when camera or date changes)
  useEffect(() => {
    setFtpAvail(null);
    setFtpLoading(true);
    contaboFetch(`/admin/contabo/ftp/${camera}/available${date ? `?date=${date}` : ""}`)
      .then((data) => setFtpAvail(data as FtpAvailability))
      .catch(() => setFtpAvail(null))
      .finally(() => setFtpLoading(false));
  }, [camera, date, contaboFetch]);

  // SD availability (re-fetches when camera or date changes)
  useEffect(() => {
    if (!date) { setAvailability(null); return; }
    setAvailability(null);
    setAvailError(null);
    setStartHour(null);
    setEndHour(null);
    setConfirmed(false);
    setAvailLoading(true);
    contaboFetch(`/admin/contabo/sd/${camera}/available?date=${date}`)
      .then((data) => setAvailability(data as SdAvailability))
      .catch((e) => setAvailError(e instanceof Error ? e.message : "Failed to load SD availability"))
      .finally(() => setAvailLoading(false));
  }, [camera, date, contaboFetch]);

  // ─── Job history via TanStack Query (30 s background refresh) ──────────────
  const jobsQuery = useQuery({
    queryKey: ["hq-jobs", adminPassword],
    queryFn: async () => {
      const data = await contaboFetch("/admin/contabo/hq");
      return ((data as { jobs?: PlaybackJob[] }).jobs) ?? ([] as PlaybackJob[]);
    },
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const jobs = jobsQuery.data ?? [];

  // ─── Hydrate live cards from job list on mount / first load ────────────────
  // This lets a page-refresh mid-job re-attach to any in-flight work.
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current || !jobs.length) return;
    hydratedRef.current = true;
    const running = jobs.filter(
      (j) => j.status !== "done" && j.status !== "failed",
    );
    if (!running.length) return;
    setLiveJobRefs((prev) => {
      const existingIds = new Set(prev.map((r) => r.jobId));
      const fresh = running
        .filter((j) => !existingIds.has(j.jobId))
        .map((j) => ({
          cam: j.cam ?? j.cameraId ?? "camera1",
          jobId: j.jobId,
          initialJob: j,
        }));
      return fresh.length ? [...fresh, ...prev] : prev;
    });
  }, [jobs]);

  // ─── derived values ────────────────────────────────────────────────────────

  let ftpDate:      string | null = null;
  let ftpHourStart: number | null = null;
  let ftpHourEnd:   number | null = null;
  let ftpTimeLabel: string | null = null;

  if (ftpAvail?.earliest && ftpAvail?.latest) {
    const [ed, et] = ftpAvail.earliest.split(" ");
    const [,   lt] = ftpAvail.latest.split(" ");
    ftpDate      = ed;
    ftpHourStart = parseInt(et.split(":")[0]);
    ftpHourEnd   = parseInt(lt.split(":")[0]);
    const fmtTime = (ts: string) => ts.split(" ")[1].slice(0, 5);
    const isToday = ed === todayAmman();
    ftpTimeLabel  = `${fmtTime(ftpAvail.earliest)} – ${fmtTime(ftpAvail.latest)} ${isToday ? "today" : ed}`;
  }

  // Per-hour store coverage when the server reports it for this date; otherwise
  // fall back to the earliest-latest span.
  const ftpHourSet = ftpAvail?.hours && ftpAvail.date === date
    ? new Set(ftpAvail.hours.map((h) => h.hour))
    : null;
  const isFtpHour = (h: number) =>
    ftpHourSet
      ? ftpHourSet.has(h)
      : date === ftpDate && ftpHourStart !== null && ftpHourEnd !== null
        && h >= ftpHourStart && h <= ftpHourEnd;

  const sdHourInfoMap  = new Map(availability?.hours.map((h) => [h.hour, h]) ?? []);
  const sdAvailableSet = new Set(availability?.hours.map((h) => h.hour) ?? []);
  const isHourAvailable = (h: number) => isFtpHour(h) || sdAvailableSet.has(h);

  // All selected hours must be FTP-covered for the instant path (informs the hour-grid colour)
  const isFtpPath: boolean =
    startHour !== null && endHour !== null &&
    Array.from({ length: endHour - startHour + 1 }, (_, i) => startHour! + i).every(isFtpHour);
  // A range that mixes store hours with SD-card hours can only be pulled from one
  // of them; the other part would come back missing.
  const isMixedPath: boolean =
    startHour !== null && endHour !== null && !isFtpPath &&
    Array.from({ length: endHour - startHour + 1 }, (_, i) => startHour! + i).some(isFtpHour);
  const submitSource: "playback" | "sd" | "ftp" = isFtpPath ? "ftp" : pullMethod;

  const selectionLabel = startHour !== null && endHour !== null
    ? `${String(startHour).padStart(2, "0")}:00 – ${String(endHour + 1).padStart(2, "0")}:00`
    : null;

  // Selected window duration in hours (whole hour blocks)
  const windowHours = startHour !== null && endHour !== null ? endHour - startHour + 1 : 0;

  // Method-aware live duration estimate
  const methodEstimate = (method: "playback" | "sd"): string | null => {
    if (!windowHours) return null;
    const fmtHrs = (h: number) => {
      if (h < 1) return `~${Math.round(h * 60)} min`;
      const hh = Math.floor(h);
      const mm = Math.round((h - hh) * 60);
      return mm > 0 ? `~${hh} hr ${mm} min` : `~${hh} hr`;
    };
    if (method === "playback") return fmtHrs(windowHours / 4);
    /* sd */ return fmtHrs(windowHours * 1.5);
  };

  const formatBytes = (b: number) => {
    if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
    if (b >= 1e6) return `${(b / 1e6).toFixed(0)} MB`;
    return `${b} B`;
  };

  // Direct-download is painfully slow past ~15 min of footage (~3 hrs pull)
  const showSdWarning = !isFtpPath && pullMethod === "sd" && windowHours * 60 > 15;

  // ─── interaction handlers ──────────────────────────────────────────────────

  const handleHourClick = (h: number) => {
    setConfirmed(false);
    if (startHour === null) {
      setStartHour(h); setEndHour(h);
    } else if (h === startHour && h === endHour) {
      setStartHour(null); setEndHour(null);
    } else if (h < startHour) {
      setStartHour(h); setEndHour(startHour);
    } else {
      setEndHour(h);
    }
  };

  const handleSubmit = async () => {
    if (startHour === null || endHour === null) { setSubmitError("Select at least one hour block"); return; }
    if (!title.trim()) { setSubmitError("Clip title is required"); return; }
    const start = `${date} ${String(startHour).padStart(2, "0")}:00:00`;
    const end   = `${date} ${String(endHour + 1).padStart(2, "0")}:00:00`;
    setSubmitting(true); setSubmitError(null);
    try {
      const qs = `source=${submitSource}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&title=${encodeURIComponent(title.trim())}`;
      const data = await contaboFetch(`/admin/contabo/hq/${camera}?${qs}`, { method: "POST" });
      const newJob = data as PlaybackJob;
      const savedRequest = { date, startHour, endHour, title: title.trim(), camera, source: submitSource };
      setLiveJobRefs((prev) => {
        if (prev.some((r) => r.jobId === newJob.jobId)) return prev;
        return [{ cam: camera, jobId: newJob.jobId, initialJob: newJob, savedRequest }, ...prev];
      });
      setTitle(""); setStartHour(null); setEndHour(null); setConfirmed(false);
      void jobsQuery.refetch();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setSubmitting(false);
    }
  };

  // Retry: re-submits a failed job's saved request using its original source method
  const handleRetry = async (req: NonNullable<LiveJobRef["savedRequest"]>) => {
    const start = `${req.date} ${String(req.startHour).padStart(2, "0")}:00:00`;
    const end   = `${req.date} ${String(req.endHour + 1).padStart(2, "0")}:00:00`;
    try {
      const qs = `source=${req.source}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&title=${encodeURIComponent(req.title)}`;
      const data = await contaboFetch(`/admin/contabo/hq/${req.camera}?${qs}`, { method: "POST" });
      const newJob = data as PlaybackJob;
      setLiveJobRefs((prev) => {
        if (prev.some((r) => r.jobId === newJob.jobId)) return prev;
        return [{ cam: req.camera, jobId: newJob.jobId, initialJob: newJob, savedRequest: req }, ...prev];
      });
      void jobsQuery.refetch();
    } catch { /* surface nothing — the card stays visible */ }
  };

  // ─── render ────────────────────────────────────────────────────────────────

  return (
    <section>
      <div className="flex items-center gap-2 mb-3">
        <Download className="w-4 h-4 text-primary" />
        <h2 className="text-white font-bold text-base">Request Footage</h2>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4 space-y-4">

        {/* ── FTP instant-availability banner ─────────────────────────────── */}
        {ftpLoading && (
          <div className="flex items-center gap-2 text-zinc-500 text-xs">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking instant availability…
          </div>
        )}
        {!ftpLoading && ftpTimeLabel && (
          <div className="flex items-center gap-2 text-xs text-green-300 bg-green-900/20 border border-green-700/40 rounded-xl px-3 py-2.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-green-400 flex-shrink-0" />
            <div>
              <span className="font-semibold">⚡ On the server (off-schedule FTP, with audio): {ftpTimeLabel}</span>
              {typeof ftpAvail?.usedBytes === "number" && typeof ftpAvail?.capBytes === "number" && (
                <span className="text-green-500/80 ml-2">
                  — {formatBytes(ftpAvail.usedBytes)} of {formatBytes(ftpAvail.capBytes)} rolling store
                </span>
              )}
            </div>
          </div>
        )}
        {!ftpLoading && !ftpAvail && (
          <div className="flex items-center gap-2 text-xs text-zinc-500 bg-zinc-800/40 border border-zinc-700/40 rounded-xl px-3 py-2.5">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            No instant footage on server — will pull via playback engine.
          </div>
        )}

        {/* ── Camera + Date ───────────────────────────────────────────────── */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Camera</label>
            <select
              value={camera}
              onChange={(e) => {
                setCamera(e.target.value as Camera);
                setStartHour(null); setEndHour(null); setConfirmed(false);
              }}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-primary appearance-none"
            >
              <option value="camera1">Camera 1</option>
              <option value="camera2">Camera 2</option>
            </select>
          </div>
          <div>
            <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Date (Amman time)</label>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-primary"
            />
          </div>
        </div>

        {/* ── Hour grid ───────────────────────────────────────────────────── */}
        {date && (
          <div>
            <label className="text-xs text-zinc-400 mb-2 block font-medium">
              Select Hours
              {selectionLabel && (
                <span className="ml-2 font-semibold text-zinc-300">
                  {selectionLabel}
                </span>
              )}
            </label>

            {availLoading && (
              <div className="flex items-center gap-2 text-zinc-500 text-xs mb-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking SD card availability…
              </div>
            )}
            {availError && (
              <div className="flex items-center gap-2 text-amber-400 text-xs bg-amber-900/20 border border-amber-700/40 rounded-xl px-3 py-2 mb-1.5">
                <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" /> {availError}
              </div>
            )}

            <div className="flex flex-wrap gap-1.5">
              {Array.from({ length: 24 }, (_, h) => {
                const sdInfo    = sdHourInfoMap.get(h);
                const hasFtp    = isFtpHour(h);
                const available = isHourAvailable(h);
                const inRange   = startHour !== null && endHour !== null && h >= startHour && h <= endHour;
                const inFtpRange = inRange && isFtpPath;

                return (
                  <button
                    key={h}
                    type="button"
                    disabled={!available}
                    onClick={() => handleHourClick(h)}
                    title={
                      hasFtp
                        ? `${String(h).padStart(2, "0")}:00 — on the server (off-schedule FTP, with audio)`
                        : sdInfo
                          ? `${String(h).padStart(2, "0")}:00 — playback engine, ${formatBytes(sdInfo.bytes)}`
                          : `${String(h).padStart(2, "0")}:00 — no footage`
                    }
                    className={cn(
                      "flex flex-col items-center px-2 py-1.5 rounded-lg border transition-all select-none",
                      !available
                        ? "border-zinc-800 bg-zinc-900/40 text-zinc-700 cursor-not-allowed"
                        : inFtpRange
                          ? "border-green-500 bg-green-900/30 text-green-300 font-bold ring-1 ring-green-500/40"
                          : inRange
                            ? "border-blue-500 bg-blue-900/30 text-blue-300 font-bold ring-1 ring-blue-500/40"
                            : hasFtp
                              ? "border-green-700 bg-green-900/20 text-green-400 hover:border-green-500 cursor-pointer"
                              : "border-zinc-700 bg-zinc-800 text-zinc-300 hover:border-zinc-500 cursor-pointer",
                    )}
                  >
                    <span className="text-[11px] font-mono">{String(h).padStart(2, "0")}</span>
                    <span className="text-[8px] mt-0.5 opacity-70">
                      {hasFtp ? "⚡" : sdInfo ? formatBytes(sdInfo.bytes) : ""}
                    </span>
                  </button>
                );
              })}
            </div>

            {!availLoading && !Array.from({ length: 24 }, (_, h) => isHourAvailable(h)).some(Boolean) && (
              <p className="text-zinc-600 text-xs pt-2">No footage available on this date.</p>
            )}
          </div>
        )}

        {/* ── Title ───────────────────────────────────────────────────────── */}
        <div>
          <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Clip Title</label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Galaxy Field – Morning Session"
            className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
          />
        </div>

        {submitError && (
          <div className="flex items-center gap-2 text-red-400 text-xs bg-red-900/20 border border-red-700/40 rounded-xl px-3 py-2">
            <XCircle className="w-3.5 h-3.5 flex-shrink-0" /> {submitError}
          </div>
        )}

        {/* ── Store path: no pull method to pick ──────────────────────────── */}
        {date && isFtpPath && (
          <div className="flex items-center gap-2 text-xs text-green-300 bg-green-900/20 border border-green-700/40 rounded-xl px-3 py-2.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-green-400 flex-shrink-0" />
            Pulled from the server&apos;s off-schedule FTP store, with audio. No camera download needed.
          </div>
        )}
        {date && isMixedPath && (
          <div className="flex items-center gap-2 text-xs text-amber-300 bg-amber-900/20 border border-amber-700/40 rounded-xl px-3 py-2.5">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            This range mixes ⚡ server hours with SD-card hours. Only the SD-card part will be pulled: request the ⚡ hours separately.
          </div>
        )}

        {/* ── Pull method picker ───────────────────────────────────────────── */}
        {date && !isFtpPath && (
          <div>
            <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Pull Method</label>
            <div className="space-y-2">

              {/* Playback (recommended) */}
              {([ 
                {
                  value: "playback" as const,
                  label: "Playback",
                  badge: "recommended",
                  badgeColor: "text-primary border-primary/50",
                  body: "Fastest — starts with 3 parallel streams and can scale to 5 at up to ~4.6 MB/s. Bit-identical picture quality to direct download, verified frame-by-frame.",
                },
                {
                  value: "sd" as const,
                  label: "Direct download",
                  badge: undefined,
                  badgeColor: "",
                  body: "Fallback — uses up to 4 parallel streams at up to ~0.65 MB/s. Same quality. Use only if Playback misbehaves on a particular window.",
                },
              ] as const).map(({ value, label, badge, badgeColor, body }) => {
                const est = methodEstimate(value);
                const isSelected = pullMethod === value;
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => { setPullMethod(value); setConfirmed(false); }}
                    className={cn(
                      "w-full text-left rounded-xl border px-3 py-2.5 transition-all",
                      isSelected
                        ? "border-primary/60 bg-primary/5 ring-1 ring-primary/30"
                        : "border-zinc-700 bg-zinc-800/50 hover:border-zinc-600",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {/* Radio dot */}
                        <span className={cn(
                          "w-3.5 h-3.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center",
                          isSelected ? "border-primary" : "border-zinc-600",
                        )}>
                          {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-primary" />}
                        </span>
                        <span className={cn("text-sm font-semibold", isSelected ? "text-white" : "text-zinc-300")}>
                          {label}
                        </span>
                        {badge && (
                          <span className={cn("text-[10px] px-1.5 py-0.5 rounded-full border font-medium", badgeColor)}>
                            {badge}
                          </span>
                        )}
                      </div>
                      {/* Live estimate — only when hours are selected */}
                      {est && (
                        <span className={cn(
                          "text-[11px] font-semibold tabular-nums flex-shrink-0",
                          value === "sd" ? "text-amber-400"
                            : "text-blue-400",
                        )}>
                          {est}
                          {windowHours > 0 && <span className="font-normal text-zinc-500"> est.</span>}
                        </span>
                      )}
                    </div>
                    <p className={cn("text-[11px] leading-relaxed mt-1 pl-5", isSelected ? "text-zinc-400" : "text-zinc-600")}>
                      {body}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* ── Direct-download slow-path warning ───────────────────────────── */}
        {showSdWarning && startHour !== null && (
          <div className="flex items-start gap-2 text-amber-300 text-xs bg-amber-900/20 border border-amber-700/40 rounded-xl px-3 py-2.5">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-amber-400" />
            <span>
              <strong>Direct download is very slow</strong> — your selection will take roughly{" "}
              {methodEstimate("sd")} to pull, then Bunny encodes on top of that.{" "}
              Consider switching to <button type="button" onClick={() => { setPullMethod("playback"); setConfirmed(false); }} className="underline hover:text-amber-200 transition-colors">Playback</button> instead ({methodEstimate("playback")} for the same window).
            </span>
          </div>
        )}

        {/* ── Submit ──────────────────────────────────────────────────────── */}
        {startHour !== null && (
          <>
            {/* Slow-path confirm step for sd method */}
            {submitSource === "sd" && !confirmed ? (
              <button
                type="button"
                onClick={() => setConfirmed(true)}
                className="w-full flex items-center justify-center gap-1.5 border border-amber-600/70 text-amber-300 font-medium py-2.5 rounded-xl text-sm hover:bg-amber-900/20 transition-colors"
              >
                I understand it will be slow — show me the submit button
              </button>
            ) : (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleSubmit()}
                className={cn(
                  "w-full flex items-center justify-center gap-2 font-bold py-3 rounded-xl text-sm disabled:opacity-50 hover:opacity-90 transition-opacity",
                  submitSource === "ftp" ? "bg-green-600 text-white"
                  : submitSource === "sd" ? "bg-amber-600 text-white"
                  : "bg-blue-600 text-white",
                )}
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                {submitting ? "Requesting…"
                  : submitSource === "ftp" ? "Pull footage (from the server, with audio)"
                  : submitSource === "sd" ? "Pull footage (direct download)"
                  : "Pull footage (playback engine)"}
              </button>
            )}
          </>
        )}

        {/* ── No selection hint ───────────────────────────────────────────── */}
        {startHour === null && date && (
          <p className="text-zinc-600 text-xs text-center">
            Select one or more hour blocks above to request footage
          </p>
        )}

        {/* ── Live job cards ──────────────────────────────────────────────── */}
        {liveJobRefs.length > 0 && (
          <div className="space-y-2.5 pt-1">
            <p className="text-zinc-500 text-[10px] font-semibold uppercase tracking-wider">Active pulls</p>
            {liveJobRefs.map((ref) => (
              <LiveJobCard
                key={ref.jobId}
                cam={ref.cam}
                jobId={ref.jobId}
                adminPassword={adminPassword}
                initialJob={ref.initialJob}
                savedRequest={ref.savedRequest}
                onRetry={handleRetry}
                onRemove={() =>
                  setLiveJobRefs((prev) => prev.filter((r) => r.jobId !== ref.jobId))
                }
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Previous requests list ───────────────────────────────────────────── */}
      <div className="mt-4">
        <h3 className="text-zinc-400 text-xs font-semibold uppercase tracking-wider mb-2">Previous Requests</h3>
        {jobsQuery.isLoading ? (
          <div className="text-zinc-600 text-xs py-4 text-center">Loading…</div>
        ) : jobs.length === 0 ? (
          <div className="text-zinc-700 text-xs py-4 text-center">No requests yet</div>
        ) : (
          <div className="space-y-2">
            {jobs.map((job) => {
              const isDone   = job.status === "done";
              const isFailed = job.status === "failed";
              const isRunning = !isDone && !isFailed;
              const playbackUrl = job.playbackUrl ?? job.playback ?? null;
              const jobCam = job.cam ?? job.cameraId ?? "—";
              const reqStart = job.requested?.start ?? job.start ?? null;
              const reqEnd   = job.requested?.end   ?? job.end   ?? null;
              const createdAt = job.startedAt ?? job.createdAt ?? null;

              return (
                <div key={job.jobId} className="flex items-start gap-3 p-3 rounded-xl border border-zinc-800 bg-zinc-900">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-white text-sm font-medium truncate">{job.title || job.jobId}</span>
                      <span className={cn(
                        "text-[10px] px-1.5 py-0.5 rounded-full border flex items-center gap-1 font-medium flex-shrink-0",
                        isDone    ? "text-green-400 bg-green-900/20 border-green-700/40"
                        : isFailed  ? "text-red-400 bg-red-900/20 border-red-700/40"
                        : "text-blue-400 bg-blue-900/20 border-blue-700/40",
                      )}>
                        {isDone   ? <CheckCircle2 className="w-3 h-3" />
                        : isFailed ? <XCircle className="w-3 h-3" />
                        : <Loader2 className="w-3 h-3 animate-spin" />}
                        {isRunning && job.phase ? phaseLabel(job.phase) : job.status}
                      </span>
                      {isRunning && job.percent != null && (
                        <span className="text-[10px] text-zinc-500 tabular-nums">{job.percent}%</span>
                      )}
                    </div>
                    <p className="text-zinc-500 text-xs mt-0.5">
                      {jobCam} · {reqStart ?? "—"} → {reqEnd ?? "—"}
                      {job.source && <span className="text-zinc-600 ml-1">({job.source})</span>}
                    </p>
                    {createdAt && (
                      <p className="text-zinc-600 text-[10px] mt-0.5">
                        {new Date(createdAt).toLocaleString()}
                      </p>
                    )}
                  </div>
                  {isDone && playbackUrl && (
                    <a
                      href={playbackUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-shrink-0 flex items-center gap-1 text-xs text-green-400 hover:text-green-300 transition-colors py-1"
                    >
                      <Play className="w-3 h-3" /> Watch
                    </a>
                  )}
                  {isRunning && (
                    <button
                      type="button"
                      onClick={() => {
                        setLiveJobRefs((prev) => {
                          if (prev.some((r) => r.jobId === job.jobId)) return prev;
                          return [{ cam: jobCam, jobId: job.jobId, initialJob: job }, ...prev];
                        });
                      }}
                      className="flex-shrink-0 flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 transition-colors py-1"
                    >
                      <Loader2 className="w-3 h-3 animate-spin" /> Track
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

function LiveTab({ view = "live" }: { view?: "live" | "schedule" | "pull" }) {
  const adminPassword = "";
  const [configMissing, setConfigMissing] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    try {
      void fetch(`${basePath}/api/admin/contabo/config`, {
        credentials: "include",
      }).then(async (res) => {
        const data = await res.json() as { missing?: string[] };
        if (!cancelled && data.missing?.length) setConfigMissing(data.missing);
      }).catch(() => {
        // Individual controls surface reachability errors; config discovery is best-effort.
      });
    } catch {
      // fetch can only throw synchronously in unusual browser environments.
    }
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="space-y-6">
      {/* Config warning */}
      {configMissing.length > 0 && (
        <div className="rounded-2xl border border-amber-600/40 bg-amber-900/10 px-4 py-4 space-y-2">
          <div className="flex items-center gap-2 text-amber-400 font-semibold text-sm">
            <AlertTriangle className="w-4 h-4" />
            Missing Replit Secrets
          </div>
          <p className="text-zinc-400 text-xs">
            Add these secrets in the Replit Secrets panel, then restart the API server:
          </p>
          <ul className="space-y-1">
            {configMissing.map((k) => (
              <li key={k} className="text-xs font-mono bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-1.5 text-amber-300">
                {k}
              </li>
            ))}
          </ul>
        </div>
      )}

      {view === "live" && (
        <section>
          <div className="flex items-center gap-2 mb-3">
            <Radio className="w-4 h-4 text-red-500" />
            <h2 className="text-white font-bold text-base">Live Control</h2>
          </div>
          <div className="grid grid-cols-1 gap-3">
            {CAMERAS.map((cam) => (
              <CameraCard key={cam} camera={cam} adminPassword={adminPassword} />
            ))}
          </div>
        </section>
      )}

      {view === "schedule" && (
        <>
          <RecordingsTab view="schedule" />
          <LiveSchedulesSection adminPassword={adminPassword} />
        </>
      )}

      {view === "pull" && <SdPullSection adminPassword={adminPassword} />}

    </div>
  );
}

// ─── Recordings Tab ──────────────────────────────────────────────────────────

function formatMonthLabel(month: Date): string {
  return month.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function CalendarMonth({
  month,
  selectedDate,
  allowedDates,
  recordingDates,
  onSelect,
  onMonthChange,
}: {
  month: Date;
  selectedDate: string;
  allowedDates: Set<string>;
  recordingDates: Set<string>;
  onSelect: (date: string) => void;
  onMonthChange: (delta: number) => void;
}) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const firstDay = new Date(year, monthIndex, 1).getDay();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const cells = Array.from({ length: firstDay + daysInMonth }, (_, index) => {
    if (index < firstDay) return null;
    return index - firstDay + 1;
  });

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3">
      <div className="flex items-center justify-between mb-3">
        <button onClick={() => onMonthChange(-1)} className="p-1.5 text-zinc-500 hover:text-white">
          <ChevronLeft className="w-4 h-4" />
        </button>
        <span className="text-white text-sm font-semibold">{formatMonthLabel(month)}</span>
        <button onClick={() => onMonthChange(1)} className="p-1.5 text-zinc-500 hover:text-white">
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => (
          <span key={day} className="text-[10px] text-zinc-600 font-semibold py-1">{day}</span>
        ))}
        {cells.map((day, index) => {
          if (day == null) return <span key={`empty-${index}`} />;
          const date = formatIsoDate(year, monthIndex, day);
          const isSelected = date === selectedDate;
          const isAllowed = allowedDates.has(date);
          const hasRecording = recordingDates.has(date);
          return (
            <button
              key={date}
              onClick={() => onSelect(date)}
              className={cn(
                "relative h-9 rounded-lg text-xs transition-colors",
                isSelected ? "bg-primary text-black font-bold" :
                isAllowed ? "bg-primary/20 text-primary font-semibold" :
                "text-zinc-400 hover:bg-zinc-800 hover:text-white"
              )}
            >
              {day}
              {(isAllowed || hasRecording) && (
                <span className={cn(
                  "absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full",
                  isSelected ? "bg-black" : isAllowed ? "bg-primary" : "bg-zinc-500"
                )} />
              )}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-3 mt-3 text-[10px] text-zinc-500">
        <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-primary" /> Whitelisted</span>
        <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-zinc-500" /> Has recording</span>
      </div>
    </div>
  );
}

function TrackingBundleUpload({
  recording,
  onVisibilityChange,
}: {
  recording: AdminRecording;
  onVisibilityChange: (recordingId: number, isVisible: boolean) => Promise<void>;
}) {
  const [, setLocation] = useLocation();
  const [hasBundle, setHasBundle] = useState(Boolean(recording.hasTrackingBundle));
  const [hasIdentityMap, setHasIdentityMap] = useState(Boolean(recording.hasIdentityMap));
  const [identityMapMatchesBundle, setIdentityMapMatchesBundle] = useState(Boolean(recording.identityMapMatchesBundle));
  const [busy, setBusy] = useState(false);
  const [savingStart, setSavingStart] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [windowInfo, setWindowInfo] = useState<string | null>(null);
  const [loadingWindowInfo, setLoadingWindowInfo] = useState(false);
  const [videoStart, setVideoStart] = useState(
    recording.hasTrackingBundle ? String(recording.trackingVideoStartSeconds ?? 0) : "",
  );
  const [verifying, setVerifying] = useState(false);
  const [playerMetrics, setPlayerMetrics] = useState<AdminRecordingPlayerMetric[] | null>(null);
  // The calibration that actually applies here, as the metrics endpoint
  // resolved it from this recording's camera. Not uploaded from this panel any
  // more - it lives on the camera, in the Fields tab.
  const [metricsPitchModel, setMetricsPitchModel] = useState<PitchModelSummary | null>(null);
  const [loadingPlayerMetrics, setLoadingPlayerMetrics] = useState(false);
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const [visibilityError, setVisibilityError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const upload = async (file: File) => {
    setBusy(true);
    setMessage(null);
    try {
      let result: {
        trackCount: number;
        crossingCount: number;
        segmentCount: number;
        frameCoverage: string;
        videoStartSeconds?: number;
      };
      // Where the tracked window starts inside THIS recording. It belongs to
      // the pairing, not to the bundle: the same tracking can be attached to a
      // differently-trimmed video. Getting it wrong does not fail - it draws
      // every box against footage from elsewhere in the match, which reads as
      // broken tracking rather than a wrong number, so it is asked for here
      // rather than assumed to be zero.
      const startSeconds = videoStart.trim() === "" ? undefined : Number(videoStart);
      if (startSeconds !== undefined && !Number.isFinite(startSeconds)) {
        throw new Error("Video start must be a number of seconds");
      }
      if (file.name.toLowerCase().endsWith(".zip")) {
        const form = new FormData();
        form.append("bundle", file, file.name);
        if (startSeconds !== undefined) form.append("videoStartSeconds", String(startSeconds));
        result = await apiFetch(`/admin/recordings/${recording.id}/tracking-bundle`, {
          method: "PUT",
          body: form,
        }) as typeof result;
      } else {
        const raw = await file.text();
        const payload = JSON.parse(raw);
        if (startSeconds !== undefined) payload.videoStartSeconds = startSeconds;
        result = await apiFetch(`/admin/recordings/${recording.id}/tracking-bundle`, {
          method: "PUT",
          body: JSON.stringify(payload),
        }) as typeof result;
      }
      setHasBundle(true);
      setHasIdentityMap(false);
      setIdentityMapMatchesBundle(false);
      setPlayerMetrics(null);
      setMetricsPitchModel(null);
      setMessage(
        `Ready · ${result.segmentCount} segments · ${result.trackCount} tracks · `
        + `starts ${result.videoStartSeconds ?? 0}s into the video · ${result.frameCoverage}`,
      );
    } catch (error) {
      const isAdminAuthError = error instanceof ApiFetchError
        && (error.status === 401 || error.status === 403);
      const requestMessage = adminRequestErrorMessage(error, "");
      setMessage(error instanceof SyntaxError
        ? "That file is not valid JSON"
        : error instanceof Error && error.message.startsWith("Video start")
          ? error.message
          : isAdminAuthError
            ? requestMessage
            : requestMessage
              ? `Upload failed — ${requestMessage}`
              : "Upload failed — check manifest, segment ranges, and file names");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const saveVideoStart = async () => {
    const startSeconds = videoStart.trim() === "" ? 0 : Number(videoStart);
    if (!Number.isFinite(startSeconds) || startSeconds < 0) {
      setMessage("Video start must be a non-negative number of seconds");
      return;
    }
    setSavingStart(true);
    setMessage(null);
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/tracking-bundle`, {
        method: "PATCH",
        body: JSON.stringify({ videoStartSeconds: startSeconds }),
      }) as { videoStartSeconds: number };
      setVideoStart(String(result.videoStartSeconds));
      setMessage(
        `Ready · ${recording.trackingSegmentCount ?? "—"} segments · ${recording.trackingFrameCoverage ?? "coverage unavailable"} · `
        + `starts ${result.videoStartSeconds}s into the video`,
      );
    } catch (error) {
      setMessage(adminRequestErrorMessage(error, "Could not save the video start time"));
    } finally {
      setSavingStart(false);
    }
  };

  const loadPlayerMetrics = async () => {
    setLoadingPlayerMetrics(true);
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/player-metrics`) as {
        players: AdminRecordingPlayerMetric[];
        pitchModel?: PitchModelSummary | null;
      };
      setPlayerMetrics(result.players);
      setMetricsPitchModel(result.pitchModel ?? null);
    } catch (error) {
      setMessage(adminRequestErrorMessage(error, "Could not load player metrics"));
    } finally {
      setLoadingPlayerMetrics(false);
    }
  };

  const loadWindowInfo = async () => {
    setLoadingWindowInfo(true);
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/match-window`) as {
        currentWindow: { startSeconds: number; endSeconds: number | null; source: string; why?: string } | null;
        dryRunWindow: { startSeconds: number; endSeconds: number | null; source: string; why?: string } | null;
      };
      const window = result.currentWindow ?? result.dryRunWindow;
      setWindowInfo(window
        ? `${result.currentWindow ? "Current" : "Dry run"} · ${window.startSeconds}s–${window.endSeconds ?? "end"} · ${window.source}${window.why ? ` · ${window.why}` : ""}`
        : "No match window detected; no changes made.");
    } catch (error) {
      setWindowInfo(adminRequestErrorMessage(error, "Could not load match-window reasoning"));
    } finally {
      setLoadingWindowInfo(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className={cn(
          "h-2 w-2 rounded-full",
          hasBundle ? "bg-emerald-400" : "bg-zinc-600",
        )} />
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-zinc-200">
            #{recording.id} · {recording.date} · {recording.timeSlot}
            {recording.hasUhdPlayback && (
              <span className="ms-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-400">4K</span>
            )}
            {recording.has8kPlayback && (
              <span className="ms-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-sky-300">8K</span>
            )}
          </p>
          <p className="text-[10px] text-zinc-500">
            {message || (hasBundle
              ? `${recording.trackingSegmentCount ?? "—"} segments · ${recording.trackingFrameCoverage ?? "coverage unavailable"}`
              : "No tracking bundle")}
          </p>
          {visibilityError && (
            <p className="text-[10px] text-red-400">{visibilityError}</p>
          )}
           {hasBundle && (
             <p className={cn(
               "mt-0.5 text-[10px]",
               !hasIdentityMap ? "text-zinc-500" : identityMapMatchesBundle ? "text-emerald-400" : "text-amber-400",
             )}>
               {!hasIdentityMap ? "No identity map" : identityMapMatchesBundle ? "Identity map saved" : "Identity map needs review"}
             </p>
           )}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.json,application/zip,application/json"
        className="hidden"
        data-testid={`input-tracking-bundle-${recording.id}`}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
        }}
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          className={cn(
            "rounded border px-2 py-1.5 text-[10px] font-semibold transition-colors disabled:opacity-50",
            recording.isVisible
              ? "border-emerald-400/40 text-emerald-300 hover:bg-emerald-400/10"
              : "border-zinc-700 text-zinc-400 hover:border-primary hover:text-primary",
          )}
          disabled={visibilityBusy}
          aria-pressed={recording.isVisible}
          aria-label={recording.isVisible ? "Hide recording from players" : "Show recording to players"}
          title={recording.isVisible ? "Hide from players" : "Show to players"}
          data-testid={`button-toggle-recording-visibility-${recording.id}`}
          onClick={() => {
            setVisibilityBusy(true);
            setVisibilityError(null);
            void onVisibilityChange(recording.id, !recording.isVisible)
              .catch((error) => {
                setVisibilityError(adminRequestErrorMessage(error, "Could not update visibility"));
              })
              .finally(() => setVisibilityBusy(false));
          }}
        >
          {visibilityBusy ? "Saving…" : recording.isVisible ? "Visible" : "Hidden"}
        </button>
        <label className="flex items-center gap-1.5 text-[10px] text-zinc-500">
          starts
          <input
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            placeholder="0"
            value={videoStart}
            onChange={(event) => setVideoStart(event.target.value)}
            className="w-20 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-xs text-zinc-200 focus:border-primary focus:outline-none"
            data-testid={`input-video-start-${recording.id}`}
            title="Seconds into the recording at which the tracked window begins. The 2026-08-24 hour starts 18 minutes in, so 1080."
          />
          s in
          {hasBundle && (
            <button
              type="button"
              className="rounded border border-primary/50 px-2 py-1 text-[10px] font-semibold text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
              disabled={busy || savingStart}
              data-testid={`button-save-video-start-${recording.id}`}
              onClick={() => void saveVideoStart()}
            >
              {savingStart ? "Saving…" : "Save time"}
            </button>
          )}
        </label>
        <button
          type="button"
          className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
          disabled={busy}
          data-testid={`button-upload-tracking-bundle-${recording.id}`}
          onClick={() => inputRef.current?.click()}
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          {busy ? "Saving…" : hasBundle ? "Replace bundle" : "Upload bundle"}
        </button>
        {hasBundle && (
          <button
            type="button"
            className="flex items-center gap-1 rounded-lg border border-primary/40 px-2.5 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary/10"
            data-testid={`button-open-identity-board-${recording.id}`}
            onClick={() => setLocation(`/admin/recordings/${recording.id}/identities`)}
          >
            <LinkIcon className="h-3.5 w-3.5" />
            Identity board
          </button>
        )}
        {hasBundle && (
          <button
            type="button"
            className="rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
            disabled={loadingWindowInfo}
            data-testid={`button-match-window-info-${recording.id}`}
            onClick={() => void loadWindowInfo()}
          >
            {loadingWindowInfo ? "Checking…" : "Match window"}
          </button>
        )}
        {hasBundle && (
          <button
            type="button"
            className="rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:border-primary hover:text-primary"
            data-testid={`button-verify-tracking-bundle-${recording.id}`}
            onClick={() => setVerifying((value) => !value)}
          >
            {verifying ? "Hide check" : "Check alignment"}
          </button>
        )}
         {hasBundle && (
           <button
             type="button"
             className="rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
             disabled={loadingPlayerMetrics}
             data-testid={`button-load-player-metrics-${recording.id}`}
             onClick={() => void loadPlayerMetrics()}
           >
             {loadingPlayerMetrics ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
             {loadingPlayerMetrics ? "Loading metrics…" : playerMetrics ? "Refresh player metrics" : "Player metrics"}
           </button>
         )}
      </div>
      {windowInfo && <p className="mt-2 w-full text-[10px] text-zinc-400" data-testid={`match-window-info-${recording.id}`}>{windowInfo}</p>}
       {playerMetrics && (
         <div className="mt-2 w-full rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" data-testid={`admin-player-metrics-${recording.id}`}>
           <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
             <p className="text-xs font-semibold text-zinc-200">Claimed player metrics</p>
             {/*
               Read-only. The calibration comes from this recording's camera and
               is changed in the Fields tab, under Camera calibration.
             */}
             <p className="text-[10px] text-zinc-500" data-testid={`tracking-pitch-model-${recording.id}`}>
               {metricsPitchModel && metricsPitchModel.calibrationId && metricsPitchModel.fittedAt && typeof metricsPitchModel.calibratedAspectRatio === "number"
                 ? `${calibrationLabel(metricsPitchModel)} · ${calibrationAspectLabel(metricsPitchModel)} · from the camera`
                 : "No valid camera calibration · distance and speed unavailable"}
             </p>
           </div>
           {playerMetrics.length === 0 ? (
             <p className="text-[10px] text-zinc-500">No player claims have been recorded for this bundle.</p>
           ) : (
             <div className="grid gap-2 md:grid-cols-2">
               {playerMetrics.map((metric) => (
                 <div key={metric.userId} className="rounded border border-zinc-800 px-2.5 py-2">
                   <p className="truncate text-xs font-medium text-zinc-200">{metric.displayName}</p>
                   <p className="truncate text-[10px] text-zinc-500">{metric.email}</p>
                   <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
                     <span>Minutes <b className="text-zinc-200">{metric.playerStats.minutesPlayed.toFixed(1)}</b></span>
                     <span>Distance <b className="text-zinc-200">{metric.playerStats.distanceMetres === null ? "Unavailable" : `${metric.playerStats.distanceMetres.toLocaleString()} m`}</b></span>
                     <span>Average speed <b className="text-zinc-200">{metric.playerStats.averageSpeedMetresPerSecond === null ? "Unavailable" : `${metric.playerStats.averageSpeedMetresPerSecond.toFixed(2)} m/s`}</b></span>
                     <span>Top speed <b className="text-amber-300">{metric.topSpeedMetresPerSecond === null ? "Unavailable" : `${metric.topSpeedMetresPerSecond.toFixed(2)} m/s`}</b></span>
                   </div>
                   <p className="mt-1 text-[9px] text-amber-400/80">
                     Top speed unvalidated · usable time {metric.topSpeedUsableTimeFraction === null ? "—" : `${Math.round(metric.topSpeedUsableTimeFraction * 100)}%`}
                   </p>
                 </div>
               ))}
             </div>
           )}
         </div>
       )}
      {verifying && <TrackingAlignmentCheck recordingId={recording.id} />}
    </div>
  );
}

function MakeRecordingMatchAction({
  recording,
  onCreated,
}: {
  recording: AdminRecording;
  onCreated: (recordingId: number, result: AdminRecordingMatchResponse) => Promise<void>;
}) {
  const bounds = useMemo(
    () => getAdminRecordingMatchWindow(recording.date, recording.timeSlot, recording.duration),
    [recording.date, recording.timeSlot, recording.duration],
  );
  const [open, setOpen] = useState(false);
  const [startLocal, setStartLocal] = useState("");
  const [endLocal, setEndLocal] = useState("");
  const [priceJod, setPriceJod] = useState("0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflictCode, setConflictCode] = useState<string | null>(null);

  const priceValue = priceJod.trim() === "" ? Number.NaN : Number(priceJod);
  const priceMilli = priceValue * 1000;
  const validPrice = Number.isFinite(priceValue)
    && priceValue >= 0
    && priceValue <= 100000
    && Math.abs(priceMilli - Math.round(priceMilli)) < 1e-7;
  const validWindow = Boolean(
    bounds
    && startLocal
    && endLocal
    && startLocal.slice(-2) && endLocal.slice(-2)
    && Number(startLocal.slice(-2)) % 5 === 0
    && Number(endLocal.slice(-2)) % 5 === 0
    && startLocal < endLocal
    && startLocal >= bounds.min
    && endLocal <= bounds.max,
  );

  const begin = () => {
    setError("");
    setConflictCode(null);
    setStartLocal(bounds?.start ?? "");
    setEndLocal(bounds?.end ?? "");
    setPriceJod("0");
    setOpen(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!validWindow || !validPrice || busy) return;
    setBusy(true);
    setError("");
    setConflictCode(null);
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/make-match`, {
        method: "POST",
        body: JSON.stringify({
          startLocal: startLocal.replace("T", " "),
          endLocal: endLocal.replace("T", " "),
          priceJod: priceValue,
        }),
      }) as AdminRecordingMatchResponse;
      await onCreated(recording.id, result);
      setOpen(false);
    } catch (cause) {
      const message = adminRequestErrorMessage(cause, "Could not create the match room.");
      const match = /match ([A-Z0-9]+)/i.exec(message);
      setConflictCode(match?.[1] ?? null);
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  if (recording.matchRoom) {
    return (
      <a
        href={recording.matchRoom.url}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-800/60 bg-emerald-950/30 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-950/60"
        data-testid={`recording-match-link-${recording.id}`}
      >
        Match {recording.matchRoom.code} <ExternalLink className="h-3 w-3" />
      </a>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={begin}
        disabled={!bounds}
        title={bounds ? undefined : "The recording start time or duration is unavailable"}
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-xs font-semibold text-primary hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50"
        data-testid={`make-recording-match-${recording.id}`}
      >
        <Plus className="h-3.5 w-3.5" /> Make a match
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto border-zinc-800 bg-zinc-950 text-white sm:max-w-md">
          <DialogHeader className="text-left">
            <DialogTitle>Make a match from this recording</DialogTitle>
            <DialogDescription>
              This creates a match room from the existing video. It will not request another camera pull.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm">
              <span className="text-zinc-500">Field</span>
              <span className="ml-2 font-medium text-zinc-100">
                {recording.fieldName || `Field ${recording.fieldId}`}
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-xs text-zinc-400">
                <span className="block">Start · Amman time</span>
                <input
                  type="datetime-local"
                  step={300}
                  min={bounds?.min}
                  max={bounds?.max}
                  value={startLocal}
                  onChange={(event) => setStartLocal(event.target.value)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                  required
                />
              </label>
              <label className="space-y-1.5 text-xs text-zinc-400">
                <span className="block">End · Amman time</span>
                <input
                  type="datetime-local"
                  step={300}
                  min={bounds?.min}
                  max={bounds?.max}
                  value={endLocal}
                  onChange={(event) => setEndLocal(event.target.value)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs text-white"
                  required
                />
              </label>
            </div>
            <label className="block space-y-1.5 text-xs text-zinc-400">
              <span className="block">Price charged to the field owner · JOD</span>
              <input
                type="number"
                min={0}
                max={100000}
                step={0.001}
                value={priceJod}
                onChange={(event) => setPriceJod(event.target.value)}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-white"
                required
              />
            </label>
            <p className="text-[11px] text-zinc-500">
              The time must stay inside the recording and use five-minute increments. The default price is 0 JOD.
            </p>
            {error && (
              <div role="alert" className="rounded-lg border border-red-900/60 bg-red-950/30 px-3 py-2 text-sm text-red-300">
                <p>{error}</p>
                {conflictCode && (
                  <a className="mt-1 inline-flex items-center gap-1 underline" href={`/m/${conflictCode}`} target="_blank" rel="noreferrer">
                    Open overlapping match {conflictCode} <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}
            <DialogFooter>
              <button
                type="submit"
                disabled={busy || !validWindow || !validPrice}
                className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-black disabled:cursor-not-allowed disabled:opacity-50"
                data-testid={`confirm-recording-match-${recording.id}`}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {busy ? "Creating…" : "Create match"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

function LinkRecordingToMatchAction({
  recording,
  onLinked,
}: {
  recording: AdminRecording;
  onLinked: (recordingId: number, result: AdminRecordingLinkResponse) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [selectedRequestId, setSelectedRequestId] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [error, setError] = useState("");
  const optionsQuery = useGetAdminRecordingMatchOptions(recording.id, {
    query: {
      enabled: open,
      queryKey: getGetAdminRecordingMatchOptionsQueryKey(recording.id),
    },
  });
  const linkMutation = useLinkAdminRecordingToMatch();
  const options = optionsQuery.data ?? [];
  const selected = options.find((option) => String(option.footageRequestId) === selectedRequestId);
  const videoId = bunnyGuidFromRecordingUrl(recording.videoUrl) ?? "";
  const replacing = Boolean(selected?.currentVideoId && selected.currentVideoId !== videoId);

  const begin = () => {
    setSelectedRequestId("");
    setConfirmReplace(false);
    setError("");
    setOpen(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || linkMutation.isPending || (replacing && !confirmReplace)) return;
    setError("");
    try {
      const result = await linkMutation.mutateAsync({
        id: recording.id,
        data: {
          footageRequestId: selected.footageRequestId,
          confirmReplace,
        },
      });
      await onLinked(recording.id, result);
      setOpen(false);
    } catch (cause) {
      setError(adminRequestErrorMessage(cause, "Could not link this recording to the match."));
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={begin}
        className="mt-2 ms-2 inline-flex items-center gap-1.5 rounded-lg border border-sky-800/60 bg-sky-950/30 px-2.5 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-950/60"
        data-testid={`link-recording-to-match-${recording.id}`}
      >
        <LinkIcon className="h-3.5 w-3.5" /> Link recording
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto border-zinc-800 bg-zinc-950 text-white sm:max-w-md">
          <DialogHeader className="text-left">
            <DialogTitle>Link recording to an existing match</DialogTitle>
            <DialogDescription>
              Choose a same-field match whose full booking window fits inside this recording. No camera pull will be started.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <label className="block space-y-1.5 text-xs text-zinc-400">
              <span className="block">Match room</span>
              <select
                value={selectedRequestId}
                onChange={(event) => {
                  setSelectedRequestId(event.target.value);
                  setConfirmReplace(false);
                  setError("");
                }}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2.5 text-sm text-white"
                data-testid={`select-match-room-${recording.id}`}
                disabled={optionsQuery.isLoading || options.length === 0}
              >
                <option value="">Choose a match</option>
                {options.map((option) => (
                  <option key={option.footageRequestId} value={option.footageRequestId}>
                    {`Match ${option.matchCode} · ${option.startLocal}–${option.endLocal} · ${option.status}`}
                    {option.hasVideo ? " · has footage" : ""}
                  </option>
                ))}
              </select>
            </label>
            {optionsQuery.isLoading ? (
              <p className="flex items-center gap-2 text-xs text-zinc-400" data-testid={`match-options-loading-${recording.id}`}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading matches…
              </p>
            ) : optionsQuery.isError ? (
              <p role="alert" className="text-xs text-red-300" data-testid={`match-options-error-${recording.id}`}>
                Could not load eligible matches. Close and try again.
              </p>
            ) : options.length === 0 ? (
              <p className="text-xs text-zinc-400" data-testid={`match-options-empty-${recording.id}`}>
                No completed match window on this field fits fully inside the recording.
              </p>
            ) : null}
            {replacing && selected && (
              <div className="space-y-2 rounded-lg border border-amber-800/70 bg-amber-950/30 p-3 text-xs text-amber-200">
                <p>
                  Match {selected.matchCode} already has footage ({selected.currentVideoId?.slice(-8)}). Linking this recording will replace it.
                </p>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={confirmReplace}
                    onChange={(event) => setConfirmReplace(event.target.checked)}
                    className="mt-0.5 accent-amber-400"
                    data-testid={`confirm-replace-match-video-${recording.id}`}
                  />
                  <span>I understand this replaces the match’s current footage.</span>
                </label>
              </div>
            )}
            {error && (
              <p role="alert" className="rounded-lg border border-red-900/60 bg-red-950/30 px-3 py-2 text-sm text-red-300" data-testid={`link-match-error-${recording.id}`}>
                {error}
              </p>
            )}
            <DialogFooter>
              <button
                type="submit"
                disabled={!selected || linkMutation.isPending || (replacing && !confirmReplace)}
                className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-black disabled:cursor-not-allowed disabled:opacity-50"
                data-testid={`confirm-link-recording-match-${recording.id}`}
              >
                {linkMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {linkMutation.isPending ? "Linking…" : replacing ? "Replace and link" : "Link recording"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ReplaceVideoAction({
  recording,
  onApplied,
}: {
  recording: AdminRecording;
  onApplied: (recordingId: number, videoUrl: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [videoId, setVideoId] = useState("");
  const [preview, setPreview] = useState<VideoReplacementResult | null>(null);
  const [applied, setApplied] = useState<VideoReplacementResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const close = () => {
    if (busy) return;
    setOpen(false);
    setPreview(null);
    setApplied(null);
    setVideoId("");
    setError("");
  };
  const previewChanges = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/replace-video`, {
        method: "POST",
        body: JSON.stringify({ videoId }),
      }) as VideoReplacementResult;
      setPreview(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Preview failed");
    }
    setBusy(false);
  };
  const applyChanges = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch(`/admin/recordings/${recording.id}/replace-video`, {
        method: "POST",
        body: JSON.stringify({ videoId, apply: true }),
      }) as VideoReplacementResult;
      setApplied(result);
      const updatedUrl = result.changes.find((change) => change.table === "recordings" && change.field === "video_url")?.newValue;
      if (updatedUrl) onApplied(recording.id, updatedUrl);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Replacement failed");
    }
    setBusy(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid={`button-replace-video-${recording.id}`}
        className="mt-2 rounded-lg border border-amber-700/60 px-2.5 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-950/30"
      >
        Replace video
      </button>
      {open && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4" onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}>
          <section role="dialog" aria-modal="true" aria-labelledby={`replace-video-title-${recording.id}`}
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-zinc-700 bg-zinc-950 p-5 text-white shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id={`replace-video-title-${recording.id}`} className="text-lg font-bold">Replace video</h2>
                <p className="mt-1 text-xs text-zinc-400">Recording {recording.id} · {recording.date} · {recording.timeSlot}</p>
              </div>
              <button type="button" onClick={close} aria-label="Close" className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800">
                <X className="h-4 w-4" />
              </button>
            </div>
            {!preview && !applied && (
              <div className="mt-4 space-y-3">
                <label className="block text-sm font-medium text-zinc-200">
                  New Bunny video ID
                  <input value={videoId} onChange={(event) => setVideoId(event.target.value.trim())}
                    placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                    className="mt-1.5 w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2.5 font-mono text-sm text-white outline-none focus:border-amber-500" />
                </label>
                <p className="text-xs text-zinc-400">Preview checks the configured Bunny library, readiness, duration, and every database reference. It does not change anything.</p>
                {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
                <button type="button" disabled={!videoId || busy} onClick={() => void previewChanges()}
                  className="rounded-xl bg-amber-400 px-4 py-2.5 text-sm font-bold text-black disabled:opacity-50">
                  {busy ? "Checking…" : "Preview"}
                </button>
              </div>
            )}
            {preview && !applied && (
              <div className="mt-4 space-y-4">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-xs">
                  <p><span className="text-zinc-400">Old video:</span> <code className="break-all">{preview.oldVideoId}</code></p>
                  <p className="mt-1"><span className="text-zinc-400">New video:</span> <code className="break-all">{preview.newVideoId}</code></p>
                </div>
                {preview.lengthCheck?.note && (
                  <p className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-2.5 text-xs text-amber-200">{preview.lengthCheck.note}</p>
                )}
                <p className="text-sm font-semibold">Database changes to apply ({preview.changes.length})</p>
                <div className="max-h-56 space-y-2 overflow-y-auto">
                  {preview.changes.map((change, index) => (
                    <div key={`${change.table}-${change.rowId}-${change.field}-${index}`} className="rounded-lg border border-zinc-800 p-2.5 text-[11px]">
                      <p className="font-semibold text-zinc-200">{change.table} · row {change.rowId} · {change.field}</p>
                      <p className="mt-1 break-all text-zinc-400">Old: {change.oldValue}</p>
                      <p className="mt-0.5 break-all text-emerald-300">New: {change.newValue}</p>
                    </div>
                  ))}
                </div>
                {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => { setPreview(null); setError(""); }}
                    className="rounded-xl border border-zinc-700 px-4 py-2.5 text-sm text-zinc-200">Back</button>
                  <button type="button" disabled={busy} onClick={() => void applyChanges()}
                    className="rounded-xl bg-amber-400 px-4 py-2.5 text-sm font-bold text-black disabled:opacity-50">
                    {busy ? "Replacing…" : "Confirm replacement"}
                  </button>
                </div>
              </div>
            )}
            {applied && (
              <div className="mt-4 space-y-3">
                <p role="status" className="text-sm font-semibold text-emerald-300">Video replaced successfully.</p>
                <p className="text-xs text-zinc-400">Old video ID (use this to reverse the replacement):</p>
                <code className="block break-all rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-sm text-white">{applied.oldVideoId}</code>
                <button type="button" onClick={close} className="rounded-xl bg-zinc-800 px-4 py-2.5 text-sm font-semibold">Done</button>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}

function RenameRecordingAction({
  recording,
  onRenamed,
}: {
  recording: AdminRecording;
  onRenamed: (recordingId: number, title: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const begin = () => {
    setTitle(recording.bunnyTitle || [recording.court, recording.date, recording.timeSlot].filter(Boolean).join("_"));
    setError("");
    setEditing(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const nextTitle = title.trim();
    if (!nextTitle) {
      setError("Enter a video name.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await apiFetch(`/admin/analysis-jobs/recordings/${recording.id}/title`, {
        method: "PATCH",
        body: JSON.stringify({ title: nextTitle }),
      });
      onRenamed(recording.id, nextTitle);
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not rename the Bunny video.");
    } finally {
      setBusy(false);
    }
  };

  return editing ? (
    <form onSubmit={(event) => void save(event)} className="mt-1 flex flex-wrap items-center gap-1.5">
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        maxLength={200}
        autoFocus
        aria-label="New Bunny video title"
        className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-primary"
      />
      <button type="submit" disabled={busy || !title.trim()} aria-label="Save video name" className="rounded-lg p-1.5 text-emerald-300 hover:bg-emerald-950/40 disabled:opacity-50">
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button type="button" disabled={busy} onClick={() => setEditing(false)} aria-label="Cancel rename" className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 disabled:opacity-50">
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {error && <p role="alert" className="w-full text-[11px] text-red-400">{error}</p>}
    </form>
  ) : (
    <button
      type="button"
      onClick={begin}
      aria-label={`Rename ${recording.bunnyTitle || `recording ${recording.id}`}`}
      data-testid={`button-rename-recording-${recording.id}`}
      className="mt-1 inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] font-semibold text-zinc-300 hover:border-primary/50 hover:text-white"
    >
      <Pencil className="h-3 w-3" aria-hidden="true" />
      Rename Bunny video
    </button>
  );
}

function StreamlessRecordingPreview({
  recording,
  isOpen,
  onToggle,
}: {
  recording: AdminRecording;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const videoId = bunnyGuidFromRecordingUrl(recording.videoUrl);
  const h264Url = directStoragePlaylistForSourceUrl(recording.videoUrl, "h264");
  const fourKUrl = directStoragePlaylistForSourceUrl(recording.videoUrl, "4k");
  const playbackUrl = h264Url ?? fourKUrl;
  if (!videoId || !playbackUrl) return null;

  return (
    <div className="mb-1 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/70">
      <div className="flex items-center gap-3 p-2">
        {recording.thumbnailUrl && (
          <img
            src={recording.thumbnailUrl}
            alt=""
            className="h-14 w-24 shrink-0 rounded bg-black object-cover"
            loading="lazy"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-[11px] text-zinc-400">Private Storage recording</p>
          <p className="mt-1 text-[10px] text-zinc-500">
            {recording.hasUhdPlayback ? "4K available" : "4K unavailable"}
          </p>
        </div>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={isOpen}
          data-testid={`button-field-storage-preview-${recording.id}`}
          className="shrink-0 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 hover:border-primary/60 hover:text-white"
        >
          {isOpen ? "Hide player" : "Play recording"}
        </button>
      </div>
      {isOpen && (
        <div className="border-t border-zinc-800 p-2">
          <HlsPlayer
            url={playbackUrl}
            uhdUrl={fourKUrl}
            hasUhdPlayback={recording.hasUhdPlayback ?? false}
            storageOnly
            defaultQuality="4k"
            className="max-h-72"
          />
        </div>
      )}
    </div>
  );
}

function FieldScheduleSection({
  fieldId, fieldName, recordings, schedules, onSchedulesChange, onVisibilityChange, onVideoReplaced, onTitleChanged, onMatchCreated, onMatchLinked,
  showSchedule, showRecordingControls,
}: {
  fieldId: number;
  fieldName: string;
  recordings: AdminRecording[];
  schedules: AdminSchedule[];
  onSchedulesChange: (updated: AdminSchedule[]) => void;
  onVisibilityChange: (recordingId: number, isVisible: boolean) => Promise<void>;
  onVideoReplaced: (recordingId: number, videoUrl: string) => void;
  onTitleChanged: (recordingId: number, title: string) => void;
  onMatchCreated: (recordingId: number, result: AdminRecordingMatchResponse) => Promise<void>;
  onMatchLinked: (recordingId: number, result: AdminRecordingLinkResponse) => Promise<void>;
  showSchedule: boolean;
  showRecordingControls: boolean;
}) {
  const [selectedDate, setSelectedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [newStart, setNewStart] = useState("18:00");
  const [newEnd, setNewEnd] = useState("22:00");
  const [newLabel, setNewLabel] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [previewRecordingId, setPreviewRecordingId] = useState<number | null>(null);

  const matchedCount = recordings.filter((r) => r.isVisible).length;
  const selectedSchedules = schedules.filter((s) => s.allowedDate === selectedDate);
  const allowedDates = new Set(
    schedules.map((s) => s.allowedDate).filter((date): date is string => Boolean(date)),
  );
  const recordingDates = new Set(recordings.map((r) => r.date).filter(Boolean));

  const addSchedule = async () => {
    if (!newStart || !newEnd) return;
    setSaving(true);
    try {
      const created = await apiFetch(`/admin/fields/${fieldId}/schedules`, {
        method: "POST",
        body: JSON.stringify({
          allowedDate: selectedDate,
          startTime: newStart,
          endTime: newEnd,
          label: newLabel || null,
        }),
      }) as AdminSchedule;
      onSchedulesChange([...schedules, created]);
      setNewLabel("");
      setNewStart("18:00");
      setNewEnd("22:00");
    } catch { /* silent */ }
    setSaving(false);
  };

  const deleteSchedule = async (id: number) => {
    setDeleting(id);
    try {
      await apiFetch(`/admin/schedules/${id}`, { method: "DELETE" });
      onSchedulesChange(schedules.filter((s) => s.id !== id));
    } catch { /* silent */ }
    setDeleting(null);
  };

  return (
    <div className="rounded-xl border border-zinc-800 overflow-hidden">
      {/* Field header */}
      <div className="px-3 py-2.5 bg-zinc-900/80 border-b border-zinc-800/60 flex items-center justify-between gap-2">
        <div>
          <span className="text-white text-sm font-semibold">{fieldName}</span>
          <span className="text-zinc-500 text-xs ml-2">
            {recordings.length} recording{recordings.length !== 1 ? "s" : ""}
            {schedules.length > 0 && (
              <> · <span className="text-primary">{matchedCount} visible</span></>
            )}
          </span>
        </div>
        <CalendarDays className="w-4 h-4 text-primary" />
      </div>

      <div className="p-3 space-y-3 bg-zinc-950/40">
        {showRecordingControls && (
        <div className="space-y-2">
          <p className="text-zinc-500 text-[11px] uppercase tracking-wider font-semibold">
            Claim Your Match bundles
          </p>
          {recordings.map((recording) => (
            <div key={recording.id}>
              <div className="mb-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
                <p className="break-all text-xs font-medium text-zinc-200">
                  {recording.bunnyTitle || [recording.court, recording.date, recording.timeSlot].filter(Boolean).join("_")}
                </p>
                {!isStreamlessStorageUrl(recording.videoUrl) && (
                  <RenameRecordingAction recording={recording} onRenamed={onTitleChanged} />
                )}
              </div>
              {isStreamlessStorageUrl(recording.videoUrl) && (
                <StreamlessRecordingPreview
                  recording={recording}
                  isOpen={previewRecordingId === recording.id}
                  onToggle={() => setPreviewRecordingId((current) => current === recording.id ? null : recording.id)}
                />
              )}
              <TrackingBundleUpload recording={recording} onVisibilityChange={onVisibilityChange} />
              <MakeRecordingMatchAction recording={recording} onCreated={onMatchCreated} />
              <LinkRecordingToMatchAction recording={recording} onLinked={onMatchLinked} />
              {!isStreamlessStorageUrl(recording.videoUrl) && (
                <ReplaceVideoAction recording={recording} onApplied={onVideoReplaced} />
              )}
              <RecordingViewers recordingId={recording.id} />
            </div>
          ))}
        </div>
        )}
        {showSchedule && <>
        <p className="text-zinc-500 text-[11px] uppercase tracking-wider font-semibold">
          Whitelisted dates
        </p>
        <CalendarMonth
          month={month}
          selectedDate={selectedDate}
          allowedDates={allowedDates}
          recordingDates={recordingDates}
          onSelect={(date) => {
            setSelectedDate(date);
            const next = new Date(`${date}T12:00:00`);
            setMonth(new Date(next.getFullYear(), next.getMonth(), 1));
          }}
          onMonthChange={(delta) => setMonth((current) =>
            new Date(current.getFullYear(), current.getMonth() + delta, 1)
          )}
        />

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-white text-sm font-semibold">{selectedDate}</p>
              <p className="text-zinc-500 text-xs">Only recordings on this date can be shown</p>
            </div>
            {selectedSchedules.length > 0 && (
              <span className="text-primary text-xs font-semibold">Whitelisted</span>
            )}
          </div>

          {selectedSchedules.map((s) => (
            <div key={s.id} className="flex items-center gap-2 bg-zinc-800/60 rounded-lg px-3 py-2">
              <div className="flex-1 min-w-0">
                <span className="text-white text-sm font-medium">
                  {s.startTime} – {s.endTime}
                </span>
                {s.label && <span className="text-zinc-500 text-xs ml-2">{s.label}</span>}
              </div>
              <button
                onClick={() => deleteSchedule(s.id)}
                disabled={deleting === s.id}
                className="p-1.5 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-red-400/10 transition-colors disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ))}

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-zinc-500 text-xs mb-1 block">Start time</label>
              <input
                type="time"
                value={newStart}
                onChange={(e) => setNewStart(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 text-white text-sm rounded-lg px-3 py-2"
              />
            </div>
            <div>
              <label className="text-zinc-500 text-xs mb-1 block">End time</label>
              <input
                type="time"
                value={newEnd}
                onChange={(e) => setNewEnd(e.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 text-white text-sm rounded-lg px-3 py-2"
              />
            </div>
            <div className="col-span-2">
              <label className="text-zinc-500 text-xs mb-1 block">Label (optional)</label>
              <input
                type="text"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="e.g. Training, Match Day"
                className="w-full bg-zinc-950 border border-zinc-700 text-white text-sm rounded-lg px-3 py-2 placeholder:text-zinc-600"
              />
            </div>
          </div>
          <button
            onClick={addSchedule}
            disabled={saving || !newStart || !newEnd}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-2 bg-primary text-black text-sm font-semibold rounded-lg disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            {saving ? "Saving…" : `Whitelist ${selectedDate}`}
          </button>
        </div>
        </>}
      </div>
    </div>
  );
}

function RecordingViewers({ recordingId }: { recordingId: number }) {
  const [open, setOpen] = useState(false);
  const viewersQuery = useGetRecordingViewers(recordingId, {
    query: { queryKey: getGetRecordingViewersQueryKey(recordingId), enabled: open },
  });

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="rounded border border-zinc-700 px-2 py-1 text-[10px] font-semibold text-zinc-300 hover:border-primary hover:text-primary"
        data-testid={`button-recording-viewers-${recordingId}`}
      >
        {open ? "Hide viewers" : "Viewers"}
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2 text-xs">
          {viewersQuery.isLoading ? <p className="text-zinc-500">Loading viewers…</p>
            : viewersQuery.error ? <p className="text-red-300">{adminRequestErrorMessage(viewersQuery.error, "Could not load recording viewers")}</p>
              : !viewersQuery.data?.length ? <p className="text-zinc-500">No viewers recorded.</p>
                : <ul className="space-y-2">
                  {viewersQuery.data.map((viewer: RecordingViewer) => (
                    <li key={viewer.userId} className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                      <span className="min-w-0">
                        <span className="block truncate text-zinc-200">{viewer.isGuest ? "Guest" : viewer.name}</span>
                        {!viewer.isGuest && viewer.email && <span className="block truncate text-zinc-500">{viewer.email}</span>}
                      </span>
                      <span className="shrink-0 text-end text-zinc-400">
                        {viewer.viewCount} view{viewer.viewCount === 1 ? "" : "s"} · {formatRecordingWatchTime(viewer.watchedSeconds)} watched · {viewer.clipCount} clip{viewer.clipCount === 1 ? "" : "s"} · {new Date(viewer.lastViewedAt).toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>}
        </div>
      )}
    </div>
  );
}

function formatRecordingWatchTime(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function AdminOwnerFootageSection({ recordings }: { recordings: AdminOwnerRecording[] }) {
  const [previewId, setPreviewId] = useState<number | null>(null);
  if (recordings.length === 0) return null;

  return (
    <section className="space-y-3" data-testid="section-admin-owner-footage">
      <div>
        <h2 className="text-sm font-semibold text-white">Private owner recordings</h2>
        <p className="mt-1 text-xs text-zinc-500">
          Ready Storage footage for field owners and admins; excluded from public recording lists.
        </p>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        {recordings.map((recording) => {
          const isOpen = previewId === recording.id;
          const duration = recording.deliveredSeconds ?? recording.requestedSeconds;
          return (
            <article
              key={recording.id}
              className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/60"
              data-testid={`card-admin-owner-footage-${recording.id}`}
            >
              <div className="flex gap-3 p-3">
                {recording.thumbnailUrl && (
                  <img
                    src={`${basePath}${recording.thumbnailUrl}`}
                    alt=""
                    loading="lazy"
                    className="h-20 w-32 shrink-0 rounded-lg bg-black object-contain"
                    data-testid={`thumbnail-admin-owner-footage-${recording.id}`}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-white">{recording.fieldName}</p>
                  <p className="mt-1 font-mono text-xs text-zinc-400">
                    {recording.startLocal}–{recording.endLocal.slice(11)}
                  </p>
                  <p className="mt-1 text-xs text-zinc-500">
                    {formatRecordingWatchTime(duration)} · Private owner footage
                  </p>
                  <button
                    type="button"
                    onClick={() => setPreviewId(isOpen ? null : recording.id)}
                    aria-expanded={isOpen}
                    data-testid={`button-admin-owner-footage-preview-${recording.id}`}
                    className="mt-2 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 hover:border-primary/60 hover:text-white"
                  >
                    {isOpen ? "Hide preview" : "Play recording"}
                  </button>
                </div>
              </div>
              {isOpen && recording.playbackUrl && (
                <div className="border-t border-zinc-800 p-3" data-testid={`preview-admin-owner-footage-${recording.id}`}>
                  <HlsPlayer
                    url={recording.playbackUrl}
                    uhdUrl={directStoragePlaylistForSourceUrl(recording.playbackUrl, "4k")}
                    hasUhdPlayback
                    storageOnly
                    defaultQuality="4k"
                    className="max-h-72"
                  />
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function RecordingsTab({ view = "all" }: { view?: "all" | "owner" | "schedule" }) {
  const queryClient = useQueryClient();
  const [recordings, setRecordings] = useState<AdminRecording[]>([]);
  const [ownerRecordings, setOwnerRecordings] = useState<AdminOwnerRecording[]>([]);
  const [ownerRecordingsError, setOwnerRecordingsError] = useState(false);
  const [schedules, setSchedules] = useState<AdminSchedule[]>([]);
  const [fields, setFields] = useState<AdminField[]>([]);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [recs, scheds, fieldRows] = await Promise.all([
        apiFetch("/admin/recordings") as Promise<AdminRecording[]>,
        apiFetch("/admin/schedules") as Promise<AdminSchedule[]>,
        apiFetch("/admin/fields") as Promise<AdminField[]>,
      ]);
      try {
        setOwnerRecordings(await apiFetch("/admin/owner-recordings") as AdminOwnerRecording[]);
        setOwnerRecordingsError(false);
      } catch {
        setOwnerRecordings([]);
        setOwnerRecordingsError(true);
      }
      let bunnyVideos: FieldVideo[] = [];
      try {
        bunnyVideos = await apiFetch("/bunny/all-videos") as FieldVideo[];
      } catch {
        // Keep filename-based names available if Bunny's title list is down.
      }
      const titlesByGuid = new Map(bunnyVideos.map((video) => [video.guid, video.title]));
      setRecordings(recs.map((recording) => ({
        ...recording,
        bunnyTitle: recording.ownerBookingTitle
          ?? titlesByGuid.get(bunnyGuidFromRecordingUrl(recording.videoUrl) ?? "")
          ?? null,
      })));
      setSchedules(scheds);
      setFields(fieldRows);
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const importFromBunny = async () => {
    setImporting(true);
    setImportResult(null);
    try {
      const data = await apiFetch("/admin/recordings/import", { method: "POST" }) as {
        imported: number;
        ownerBackfilled?: number;
        storageImported?: number;
        storageSkipped?: number;
        warnings?: string[];
      };
      const summary = [
        `Imported ${data.imported} Bunny Stream`,
        `${data.storageImported ?? 0} Storage-only`,
        `backfilled ${data.ownerBackfilled ?? 0} owner recordings`,
        `skipped ${data.storageSkipped ?? 0} existing Storage videos`,
        "existing rows were not changed",
      ].join(" · ");
      setImportResult(data.warnings?.length ? `${summary} · Warnings: ${data.warnings.join(" ")}` : summary);
      await load();
    } catch {
      setImportResult("Import failed");
    }
    setImporting(false);
  };

  const updateRecordingVisibility = async (recordingId: number, isVisible: boolean) => {
    const recording = recordings.find((item) => item.id === recordingId);
    await apiFetch(`/admin/recordings/${recordingId}`, {
      method: "PATCH",
      body: JSON.stringify({ isVisible }),
    });
    setRecordings((current) =>
      current.map((recording) =>
        recording.id === recordingId ? { ...recording, isVisible } : recording,
      ),
    );
    if (recording) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(recording.fieldId) }),
      ]);
    }
  };

  const updateRecordingVideo = (recordingId: number, videoUrl: string) => {
    const recording = recordings.find((item) => item.id === recordingId);
    setRecordings((current) => current.map((item) => item.id === recordingId ? { ...item, videoUrl } : item));
    if (recording) {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(recording.fieldId) }),
      ]);
    }
  };

  const updateRecordingTitle = (recordingId: number, bunnyTitle: string) => {
    setRecordings((current) => current.map((item) =>
      item.id === recordingId ? { ...item, bunnyTitle } : item,
    ));
  };

  const updateRecordingMatch = async (recordingId: number, result: AdminRecordingMatchResponse) => {
    const recording = recordings.find((item) => item.id === recordingId);
    setRecordings((current) => current.map((item) => item.id === recordingId
      ? { ...item, isVisible: true, matchRoom: { code: result.matchCode, url: result.matchUrl } }
      : item));
    if (recording) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(recording.fieldId) }),
      ]);
    }
  };

  const updateRecordingMatchLink = async (recordingId: number, result: AdminRecordingLinkResponse) => {
    const recording = recordings.find((item) => item.id === recordingId);
    setRecordings((current) => current.map((item) => item.id === recordingId
      ? { ...item, isVisible: true, matchRoom: { code: result.matchCode, url: result.matchUrl } }
      : item));
    if (recording) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetFieldQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldVideosQueryKey(recording.fieldId) }),
        queryClient.invalidateQueries({ queryKey: getGetFieldRecordingsQueryKey(recording.fieldId) }),
      ]);
    }
  };

  const fieldGroups = useMemo(() => {
    const map = new Map<number, { fieldId: number; fieldName: string; recordings: AdminRecording[] }>(
      fields.map((field) => [
        field.id,
        { fieldId: field.id, fieldName: field.name || `Field ${field.id}`, recordings: [] },
      ]),
    );
    for (const r of recordings) {
      if (!map.has(r.fieldId)) {
        map.set(r.fieldId, { fieldId: r.fieldId, fieldName: r.fieldName ?? `Field ${r.fieldId}`, recordings: [] });
      }
      map.get(r.fieldId)!.recordings.push(r);
    }
    return Array.from(map.values()).sort((a, b) => a.fieldName.localeCompare(b.fieldName));
  }, [fields, recordings]);

  const schedulesByField = useMemo(() => {
    const map = new Map<number, AdminSchedule[]>();
    for (const s of schedules) {
      const arr = map.get(s.fieldId) ?? [];
      arr.push(s);
      map.set(s.fieldId, arr);
    }
    return map;
  }, [schedules]);

  const visibleCount = useMemo(
    () => recordings.filter((recording) => recording.isVisible).length,
    [recordings],
  );

  return (
    <div className="space-y-5">
      {view === "all" && <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-white text-sm font-semibold">
            {recordings.length} recording{recordings.length !== 1 ? "s" : ""}
            {recordings.length > 0 && (
              <span className="text-zinc-500 font-normal ml-1.5">
                · {visibleCount} currently visible
              </span>
            )}
          </p>
          <p className="text-zinc-500 text-xs mt-0.5">
            Visible recordings bypass time windows; unimported videos still use configured windows
          </p>
        </div>
        <button
          onClick={importFromBunny}
          disabled={importing}
          className="flex items-center gap-1.5 px-3 py-2 bg-zinc-800 text-zinc-300 rounded-xl text-sm hover:bg-zinc-700 disabled:opacity-50 whitespace-nowrap flex-shrink-0"
        >
          <RefreshCw className={cn("w-4 h-4", importing && "animate-spin")} />
          {importing ? "Importing…" : "Import from Bunny"}
        </button>
      </div>}

      {importResult && (
        <div className={cn(
          "px-3 py-2 rounded-xl text-sm",
          importResult.includes("failed") || importResult.includes("Warnings:")
            ? "bg-amber-500/10 text-amber-300"
            : "bg-emerald-500/10 text-emerald-400"
        )}>
          {importResult}
        </div>
      )}
      {view === "owner" && ownerRecordingsError && (
        <div role="alert" className="rounded-xl border border-amber-900/50 bg-amber-950/30 px-3 py-2 text-sm text-amber-300">
          Private owner recordings could not be loaded.
        </div>
      )}

      {view !== "owner" && loading ? (
        <div className="text-center py-16 text-zinc-500">Loading…</div>
      ) : view === "owner" ? (
        <AdminOwnerFootageSection recordings={ownerRecordings} />
      ) : (
        <>
          {view === "schedule" && <h2 className="text-sm font-semibold text-white">Recording schedule</h2>}
          {fieldGroups.length === 0 && (
            <div className="text-center py-16 space-y-2">
              <p className="text-zinc-400 font-medium">No fields yet</p>
              <p className="text-zinc-600 text-sm">{view === "schedule" ? "Sync your fields first to manage recording dates" : "Sync your fields first to manage recordings"}</p>
            </div>
          )}
          {fieldGroups.map(({ fieldId, fieldName, recordings: fieldRecs }) => (
            <FieldScheduleSection
              key={fieldId}
              fieldId={fieldId}
              fieldName={fieldName}
              recordings={fieldRecs}
              schedules={schedulesByField.get(fieldId) ?? []}
              onVisibilityChange={updateRecordingVisibility}
              onVideoReplaced={updateRecordingVideo}
              onTitleChanged={updateRecordingTitle}
              onMatchCreated={updateRecordingMatch}
              onMatchLinked={updateRecordingMatchLink}
              onSchedulesChange={(updated) =>
                setSchedules((prev) => [
                  ...prev.filter((s) => s.fieldId !== fieldId),
                  ...updated,
                ])
              }
              showSchedule={view === "schedule"}
              showRecordingControls={view === "all"}
            />
          ))}
        </>
      )}
    </div>
  );
}

// ─── Matches Tab ──────────────────────────────────────────────────────────────

function MatchesTab() {
  const [matches, setMatches] = useState<AdminMatch[]>([]);
  const [fields, setFields] = useState<AdminField[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Form state
  const [formFieldId, setFormFieldId] = useState<number | "">("");
  const [formTitle, setFormTitle] = useState("");
  const [formStart, setFormStart] = useState("");
  const [formEnd, setFormEnd] = useState("");
  const [formAutoStart, setFormAutoStart] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [matchRows, fieldRows] = await Promise.all([
        apiFetch("/admin/matches") as Promise<AdminMatch[]>,
        apiFetch("/admin/fields") as Promise<AdminField[]>,
      ]);
      setMatches(matchRows);
      // Only camera1 fields can host a match
      setFields(fieldRows.filter((f) => f.cameraId === "camera1"));
    } catch {
      /* silent */
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const cancelMatch = async (match: AdminMatch) => {
    if (!confirm(`Cancel "${match.title}"?`)) return;
    try {
      await apiFetch(`/admin/matches/${match.id}`, {
        method: "PATCH",
        body: JSON.stringify({ action: "cancel" }),
      });
      setMatches((prev) =>
        prev.map((m) => (m.id === match.id ? { ...m, status: "cancelled" } : m)),
      );
    } catch {
      setError("Failed to cancel match.");
    }
  };

  const createMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formFieldId || !formTitle || !formStart || !formEnd) {
      setError("All fields are required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setSuccess(null);
    try {
      const row = await apiFetch("/admin/matches", {
        method: "POST",
        body: JSON.stringify({
          fieldId: Number(formFieldId),
          title: formTitle,
          scheduledStart: new Date(formStart).toISOString(),
          scheduledEnd: new Date(formEnd).toISOString(),
          autoStartLive: formAutoStart,
        }),
      }) as AdminMatch;
      // Reload to get fieldName populated
      await load();
      setSuccess(`Match "${row.title}" created.`);
      setFormFieldId("");
      setFormTitle("");
      setFormStart("");
      setFormEnd("");
      setFormAutoStart(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg === "400" ? "VAR is only available on camera1 fields." : "Failed to create match.");
    }
    setSubmitting(false);
  };

  function statusBadge(status: string) {
    const map: Record<string, string> = {
      scheduled: "bg-zinc-800 text-zinc-300",
      live: "bg-red-900/40 text-red-400 border border-red-800/50",
      ended: "bg-zinc-900 text-zinc-500",
      cancelled: "bg-zinc-900/40 text-zinc-600",
    };
    return (
      <span className={cn("px-2 py-0.5 rounded-full text-[10px] font-semibold", map[status] ?? map["scheduled"])}>
        {status}
      </span>
    );
  }

  function fmtDt(iso: string) {
    return new Date(iso).toLocaleString("en-GB", {
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
    });
  }

  return (
    <div className="space-y-5">
      <div>
        <p className="text-white text-sm font-semibold">Matches</p>
        <p className="text-zinc-500 text-xs mt-0.5">
          Schedule matches for camera1 fields. The live stream auto-starts at kickoff and auto-stops at full time.
        </p>
      </div>

      {/* Create form */}
      <form
        onSubmit={createMatch}
        className="bg-zinc-900 border border-zinc-700 rounded-2xl p-4 space-y-3"
      >
        <p className="text-zinc-300 text-sm font-semibold">New Match</p>

        {error && (
          <div className="px-3 py-2 rounded-xl bg-red-500/10 text-red-400 text-sm">{error}</div>
        )}
        {success && (
          <div className="px-3 py-2 rounded-xl bg-emerald-500/10 text-emerald-400 text-sm">{success}</div>
        )}

        <div className="space-y-2">
          <select
            value={formFieldId}
            onChange={(e) => setFormFieldId(e.target.value === "" ? "" : Number(e.target.value))}
            required
            className="w-full bg-zinc-800 border border-zinc-600 rounded-xl px-3 py-2.5 text-sm text-white outline-none focus:border-primary appearance-none"
          >
            <option value="">Select field (camera1 only)…</option>
            {fields.map((f) => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </select>

          <input
            type="text"
            value={formTitle}
            onChange={(e) => setFormTitle(e.target.value)}
            placeholder="Match title…"
            required
            className="w-full bg-zinc-800 border border-zinc-600 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-primary"
          />

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-zinc-500 uppercase tracking-wide font-semibold block mb-1">Kickoff</label>
              <input
                type="datetime-local"
                value={formStart}
                onChange={(e) => setFormStart(e.target.value)}
                required
                className="w-full bg-zinc-800 border border-zinc-600 rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-primary"
              />
            </div>
            <div>
              <label className="text-[10px] text-zinc-500 uppercase tracking-wide font-semibold block mb-1">Full time</label>
              <input
                type="datetime-local"
                value={formEnd}
                onChange={(e) => setFormEnd(e.target.value)}
                required
                className="w-full bg-zinc-800 border border-zinc-600 rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-primary"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={formAutoStart}
              onChange={(e) => setFormAutoStart(e.target.checked)}
              className="w-4 h-4 accent-primary rounded"
            />
            <span className="text-sm text-zinc-300">Auto-start live stream at kickoff</span>
          </label>
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="w-full py-2.5 rounded-xl bg-primary text-black text-sm font-semibold hover:bg-primary/90 disabled:opacity-50 transition-colors"
        >
          {submitting ? "Creating…" : "Create Match"}
        </button>
      </form>

      {/* Match list */}
      {loading ? (
        <div className="text-center py-8 text-zinc-500">Loading…</div>
      ) : matches.length === 0 ? (
        <div className="text-center py-8 text-zinc-500 text-sm">No matches yet.</div>
      ) : (
        <div className="space-y-2">
          {matches.map((match) => (
            <div
              key={match.id}
              className="bg-zinc-900 border border-zinc-800 rounded-xl p-3 flex items-start gap-3"
            >
              <div className="flex-1 min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-white text-sm font-semibold truncate">{match.title}</p>
                  {statusBadge(match.status)}
                </div>
                <p className="text-zinc-400 text-xs">{match.fieldName}</p>
                <p className="text-zinc-500 text-xs tabular-nums">
                  {fmtDt(match.scheduledStart)} → {fmtDt(match.scheduledEnd)}
                </p>
                {match.autoStartLive && (
                  <p className="text-zinc-600 text-[10px]">Auto-start live ✓</p>
                )}
              </div>
              {match.status !== "cancelled" && match.status !== "ended" && (
                <button
                  onClick={() => cancelMatch(match)}
                  className="p-2 rounded-lg bg-zinc-800 text-zinc-400 hover:bg-red-900/30 hover:text-red-400 transition-colors flex-shrink-0"
                  title="Cancel match"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Footage owners and billing ────────────────────────────────────────────────

function formatJod(fils: number): string {
  return `${(fils / 1000).toFixed(3)} JOD`;
}

function OwnersBillingTab({ view = "billing" }: { view?: "billing" | "refunds" | "failed-footage" }) {
  const [owners, setOwners] = useState<FootageOwnerAssignment[]>([]);
  const [billingFields, setBillingFields] = useState<FootageBillingField[]>([]);
  const [payments, setPayments] = useState<FootagePayment[]>([]);
  const [cancellations, setCancellations] = useState<FootageCancellationRequest[]>([]);
  const [failedFootageRequests, setFailedFootageRequests] = useState<AdminFailedFootageRequest[]>([]);
  const [cancellationError, setCancellationError] = useState<string | null>(null);
  const [failedFootageError, setFailedFootageError] = useState<string | null>(null);
  const [failedFootageNotice, setFailedFootageNotice] = useState<string | null>(null);
  const [recheckingFootageId, setRecheckingFootageId] = useState<number | null>(null);
  const [totals, setTotals] = useState({ totalChargedFils: 0, totalPaidFils: 0, totalBalanceFils: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerFieldId, setOwnerFieldId] = useState<number | "">("");
  const [paymentFieldId, setPaymentFieldId] = useState<number | "">("");
  const [amountJod, setAmountJod] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"CliQ" | "Cash" | "Other">("CliQ");
  const [paymentNote, setPaymentNote] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setCancellationError(null);
    setFailedFootageError(null);

    const ownerRequest = apiFetch("/admin/footage-owners") as Promise<FootageOwnerAssignment[]>;
    const billingRequest = apiFetch("/admin/footage-billing") as Promise<{
      fields: FootageBillingField[];
      payments: FootagePayment[];
      totalChargedFils: number;
      totalPaidFils: number;
      totalBalanceFils: number;
    }>;
    const cancellationRequest = apiFetch("/admin/footage-cancellation-requests") as Promise<FootageCancellationRequest[]>;
    const failedFootageRequest = apiFetch("/admin/footage-requests") as Promise<AdminFailedFootageRequest[]>;
    const [ownerResult, billingResult, cancellationResult, failedFootageResult] = await Promise.allSettled([
      ownerRequest,
      billingRequest,
      cancellationRequest,
      failedFootageRequest,
    ]);

    const sectionErrors: string[] = [];
    if (ownerResult.status === "fulfilled") {
      setOwners(ownerResult.value);
    } else {
      sectionErrors.push(adminRequestErrorMessage(ownerResult.reason, "Could not load footage owners"));
    }

    if (billingResult.status === "fulfilled") {
      const billing = billingResult.value;
      setBillingFields(billing.fields);
      setPayments(billing.payments);
      setTotals({
        totalChargedFils: billing.totalChargedFils,
        totalPaidFils: billing.totalPaidFils,
        totalBalanceFils: billing.totalBalanceFils,
      });
      setOwnerFieldId((current) => current || billing.fields[0]?.fieldId || "");
      setPaymentFieldId((current) => current || billing.fields[0]?.fieldId || "");
    } else {
      sectionErrors.push(adminRequestErrorMessage(billingResult.reason, "Could not load footage billing"));
    }

    if (cancellationResult.status === "fulfilled") {
      setCancellations(cancellationResult.value);
    } else {
      setCancellationError("Refund requests are temporarily unavailable. Owners and billing data are still shown.");
    }

    if (failedFootageResult.status === "fulfilled") {
      setFailedFootageRequests(failedFootageResult.value);
    } else {
      setFailedFootageError("Failed footage requests are temporarily unavailable.");
    }

    setError(sectionErrors.length > 0 ? sectionErrors.join(" · ") : null);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const addOwner = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ownerFieldId || !ownerEmail.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch("/admin/footage-owners", {
        method: "POST",
        body: JSON.stringify({ fieldId: Number(ownerFieldId), email: ownerEmail.trim() }),
      });
      setOwnerEmail("");
      setNotice("Owner added");
      await load();
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not add owner"));
    } finally {
      setSaving(false);
    }
  };

  const removeOwner = async (owner: FootageOwnerAssignment) => {
    if (!window.confirm(`Remove ${owner.email} from ${owner.fieldName}?`)) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch("/admin/footage-owners", {
        method: "DELETE",
        body: JSON.stringify({ fieldId: owner.fieldId, email: owner.email }),
      });
      setNotice("Owner removed");
      await load();
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not remove owner"));
    }
  };

  const addPayment = async (event: React.FormEvent) => {
    event.preventDefault();
    const amount = Number(amountJod);
    if (!paymentFieldId || !Number.isFinite(amount) || amount <= 0) {
      setError("Enter a positive payment amount");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/admin/fields/${paymentFieldId}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amountJod: amount,
          method: paymentMethod,
          note: paymentNote.trim() || null,
        }),
      });
      setAmountJod("");
      setPaymentNote("");
      setNotice("Payment recorded");
      await load();
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not record payment"));
    } finally {
      setSaving(false);
    }
  };

  const reviewCancellation = async (request: FootageCancellationRequest, status: "approved" | "declined") => {
    const note = window.prompt(
      status === "approved"
        ? "Admin note for approval / ملاحظة الموافقة (optional)"
        : "Reason for declining / سبب الرفض (optional)",
      "",
    );
    if (note === null) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/admin/footage-cancellation-requests/${request.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status, note: note.trim() || null }),
      });
      setNotice(status === "approved" ? "Refund approved / تمت الموافقة على الاسترداد" : "Refund declined / تم رفض الاسترداد");
      await load();
    } catch (err) {
      setError(adminRequestErrorMessage(err, "Could not review refund request"));
    }
  };

  const recheckFailedFootage = async (request: AdminFailedFootageRequest) => {
    setRecheckingFootageId(request.id);
    setFailedFootageError(null);
    setFailedFootageNotice(null);
    try {
      const result = await apiFetch(`/admin/footage-requests/${request.id}/recheck`, {
        method: "POST",
      }) as { id: number; status: string; changed: boolean };
      setFailedFootageNotice(result.changed
        ? `Request ${result.id} recovered as ${result.status}.`
        : `Request ${result.id} remains failed; no request data was changed.`);
      await load();
    } catch (err) {
      setFailedFootageError(adminRequestErrorMessage(err, "Could not re-check footage request"));
    } finally {
      setRecheckingFootageId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-white text-sm font-semibold">{view === "billing" ? "Field owners and footage billing" : view === "refunds" ? "Refund requests" : "Failed footage requests"}</p>
          <p className="text-zinc-500 text-xs mt-0.5">{view === "billing" ? "Manage access, record JOD payments, and review the current balance." : view === "refunds" ? "Review delivered-footage cancellation requests." : "Re-check failed camera jobs from the last three days."}</p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="flex items-center gap-1.5 px-3 py-2 bg-zinc-800 text-zinc-300 rounded-xl text-sm hover:bg-zinc-700 disabled:opacity-50"
        >
          <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
          Refresh
        </button>
      </div>

      {error && <p className="rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}
      {notice && <p className="rounded-xl bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">{notice}</p>}

      {loading ? (
        <div className="py-16 text-center text-zinc-500">Loading…</div>
      ) : (
        <>
          {view === "billing" && <>
          <div className="grid grid-cols-3 gap-2">
            {[
              ["Charged", totals.totalChargedFils],
              ["Paid", totals.totalPaidFils],
              ["Balance", totals.totalBalanceFils],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-xl border border-zinc-800 bg-zinc-900 p-3">
                <p className="text-[10px] uppercase tracking-wide text-zinc-500">{label}</p>
                <p className={cn("mt-1 text-sm font-semibold", label === "Balance" && Number(value) > 0 ? "text-amber-300" : "text-white")}>
                  {formatJod(Number(value))}
                </p>
              </div>
            ))}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
              <h2 className="text-sm font-semibold text-white">Add owner</h2>
              <form onSubmit={addOwner} className="mt-3 space-y-2">
                <select
                  value={ownerFieldId}
                  onChange={(event) => setOwnerFieldId(event.target.value ? Number(event.target.value) : "")}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                >
                  <option value="">Choose a field</option>
                  {billingFields.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.fieldName}</option>)}
                </select>
                <input
                  type="email"
                  value={ownerEmail}
                  onChange={(event) => setOwnerEmail(event.target.value)}
                  placeholder="owner@example.com"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <button type="submit" disabled={saving || !ownerFieldId || !ownerEmail.trim()} className="w-full rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-black disabled:opacity-50">
                  Add owner
                </button>
              </form>
              <div className="mt-4 space-y-2">
                {owners.length === 0 ? <p className="text-xs text-zinc-600">No owner assignments yet.</p> : owners.map((owner) => (
                  <div key={owner.id} className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-white">{owner.email}</p>
                      <p className="truncate text-[11px] text-zinc-500">{owner.fieldName}</p>
                    </div>
                    <button type="button" onClick={() => void removeOwner(owner)} className="shrink-0 rounded-md p-1.5 text-zinc-500 hover:bg-red-500/10 hover:text-red-300" aria-label={`Remove ${owner.email}`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
              <h2 className="text-sm font-semibold text-white">Record payment</h2>
              <form onSubmit={addPayment} className="mt-3 space-y-2">
                <select
                  value={paymentFieldId}
                  onChange={(event) => setPaymentFieldId(event.target.value ? Number(event.target.value) : "")}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white"
                >
                  <option value="">Choose a field</option>
                  {billingFields.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.fieldName}</option>)}
                </select>
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  value={amountJod}
                  onChange={(event) => setAmountJod(event.target.value)}
                  placeholder="Amount in JOD"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <div className="grid grid-cols-3 gap-2">
                  {(["CliQ", "Cash", "Other"] as const).map((method) => (
                    <button key={method} type="button" onClick={() => setPaymentMethod(method)} className={cn("rounded-lg border px-2 py-2 text-xs", paymentMethod === method ? "border-primary bg-primary/10 text-primary" : "border-zinc-700 text-zinc-400")}>
                      {method}
                    </button>
                  ))}
                </div>
                <input
                  value={paymentNote}
                  onChange={(event) => setPaymentNote(event.target.value)}
                  placeholder="Note (optional)"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <button type="submit" disabled={saving || !paymentFieldId || !amountJod} className="w-full rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-black disabled:opacity-50">
                  Record payment
                </button>
              </form>
            </section>
          </div>

          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <h2 className="text-sm font-semibold text-white">Field balances</h2>
            <div className="mt-3 space-y-2">
              {billingFields.map((field) => (
                <div key={field.fieldId} className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-white">{field.fieldName}</p>
                    <p className="truncate text-[11px] text-zinc-500">{field.owner ? field.owner.email : "No owner assigned"}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className={cn("text-sm font-semibold", field.balanceFils > 0 ? "text-amber-300" : "text-emerald-300")}>{formatJod(field.balanceFils)}</p>
                    <p className="text-[10px] text-zinc-500">{formatJod(field.chargedFils)} charged · {formatJod(field.paidFils)} paid</p>
                  </div>
                </div>
              ))}
            </div>
          </section>
          </>}

          {(view === "refunds" || view === "failed-footage") && <>
          {view === "refunds" && (
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">Refund requests / طلبات الاسترداد</h2>
               <p className="mt-1 text-xs text-zinc-500">Review delivered-footage cancellation requests. Approval revokes the share link and records one refunded footage line.</p>
              </div>
              <span className="rounded-full bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">{cancellations.filter((item) => item.status === "pending").length} pending</span>
            </div>
            <div className="mt-3 space-y-2">
              {cancellationError ? (
                <p className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">{cancellationError}</p>
              ) : cancellations.length === 0 ? <p className="text-xs text-zinc-600">No refund requests / لا توجد طلبات استرداد.</p> : cancellations.map((item) => (
                <div key={item.id} className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-white">{item.fieldName} · {item.ownerEmail}</p>
                      <p className="mt-1 text-[11px] text-zinc-500">{item.startLocal} → {item.endLocal} · {formatJod(item.amountFils)} JOD</p>
                    </div>
                    <span className={cn("shrink-0 rounded-full px-2 py-1 text-[10px]", item.status === "pending" ? "bg-amber-500/10 text-amber-300" : item.status === "approved" ? "bg-emerald-500/10 text-emerald-300" : "bg-red-500/10 text-red-300")}>{item.status}</span>
                  </div>
                  <p className="mt-2 text-xs leading-5 text-zinc-300">{item.reason}</p>
                  {item.adminNote && <p className="mt-1 text-[11px] text-zinc-500">Note: {item.adminNote}</p>}
                  {item.status === "pending" && (
                    <div className="mt-3 flex gap-2">
                      <button type="button" onClick={() => void reviewCancellation(item, "approved")} className="rounded-lg bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25">Approve / موافقة</button>
                      <button type="button" onClick={() => void reviewCancellation(item, "declined")} className="rounded-lg bg-red-500/15 px-3 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/25">Decline / رفض</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
          )}

          {view === "failed-footage" && (
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4" data-testid="admin-failed-footage-requests">
            <div>
                <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                  Recent failed footage requests
                  <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">{failedFootageRequests.length}</span>
                </h2>
              <p className="mt-1 text-xs text-zinc-500">Re-check failed camera jobs from the last three days.</p>
            </div>
            {failedFootageNotice && <p className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200" role="status">{failedFootageNotice}</p>}
            {failedFootageError && <p className="mt-3 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-200" role="alert">{failedFootageError}</p>}
            <div className="mt-3 space-y-2">
              {failedFootageRequests.length === 0 ? (
                <p className="text-xs text-zinc-600">No recent failed footage requests.</p>
              ) : failedFootageRequests.map((request) => (
                <div key={request.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-white">
                      {request.fieldName} · {request.ownerEmail ?? request.ownerName ?? `Request ${request.id}`}
                      {request.academyName && <span className="ml-2 text-violet-300">· {request.academyName}</span>}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {request.cameraId} · {request.startLocal} → {request.endLocal} · Updated {new Date(request.updatedAt).toLocaleString()}
                    </p>
                    {request.message && <p className="mt-1 text-[11px] text-zinc-400">{request.message}</p>}
                  </div>
                  <button
                    type="button"
                    data-testid={`button-recheck-footage-${request.id}`}
                    onClick={() => void recheckFailedFootage(request)}
                    disabled={recheckingFootageId !== null}
                    className="shrink-0 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-semibold text-primary hover:bg-primary/20 disabled:opacity-50"
                  >
                    {recheckingFootageId === request.id ? "Re-checking…" : "Re-check"}
                  </button>
                </div>
              ))}
            </div>
          </section>
          )}
          </>}

          {view === "billing" && <>
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4">
            <h2 className="text-sm font-semibold text-white">Recent payments</h2>
            <div className="mt-3 space-y-2">
              {payments.length === 0 ? <p className="text-xs text-zinc-600">No payments recorded yet.</p> : payments.map((payment) => (
                <div key={payment.id} className="flex items-center justify-between gap-3 border-b border-zinc-800/70 pb-2 last:border-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-xs text-white">{billingFields.find((field) => field.fieldId === payment.fieldId)?.fieldName ?? `Field ${payment.fieldId}`} · {payment.method}</p>
                    <p className="truncate text-[10px] text-zinc-500">{payment.note || "No note"} · {new Date(payment.createdAt).toLocaleString()}</p>
                  </div>
                   <span className={cn("shrink-0 text-sm font-semibold", payment.amountFils < 0 ? "text-red-300" : "text-emerald-300")}>{formatJod(payment.amountFils)}</span>
                </div>
              ))}
            </div>
          </section>
          </>}
        </>
      )}
    </div>
  );
}

function AcademyMembersTab() {
  const { locale, t } = useTranslation();
  const queryClient = useQueryClient();
  const labels = t.adminAcademyMembers;
  const [selectedAcademyId, setSelectedAcademyId] = useState<number | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AcademyMemberRole>("coach");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const academiesQuery = useListAdminAcademies({
    query: { queryKey: getListAdminAcademiesQueryKey() },
  });
  const academies = academiesQuery.data ?? [];
  const membersQuery = useListAcademyMembers(selectedAcademyId ?? 0, {
    query: {
      enabled: selectedAcademyId !== null,
      queryKey: getListAcademyMembersQueryKey(selectedAcademyId ?? 0),
    },
  });
  const addMember = useAddAcademyMember();
  const removeRole = useRemoveAcademyMemberRole();

  useEffect(() => {
    if (selectedAcademyId === null && academies[0]) setSelectedAcademyId(academies[0].id);
  }, [academies, selectedAcademyId]);

  const assign = (event: React.FormEvent) => {
    event.preventDefault();
    if (selectedAcademyId === null || !email.trim() || addMember.isPending) return;
    const existingMember = membersQuery.data?.find(
      (member) => member.email.toLowerCase() === email.trim().toLowerCase(),
    );
    if (existingMember?.roles.includes(role)) {
      setError(null);
      setNotice(labels.assignmentAlreadyExists);
      return;
    }
    setNotice(null);
    setError(null);
    addMember.mutate(
      { academyId: selectedAcademyId, data: { email: email.trim(), role } },
      {
        onSuccess: () => {
          setEmail("");
          setNotice(labels.assignmentSuccess);
          void queryClient.invalidateQueries({ queryKey: getListAcademyMembersQueryKey(selectedAcademyId) });
        },
        onError: (mutationError) => setError(
          typeof mutationError === "object"
            && mutationError !== null
            && "status" in mutationError
            && (mutationError as { status?: unknown }).status === 404
            ? labels.unknownUser
            : labels.assignmentFailure,
        ),
      },
    );
  };

  const remove = (userId: number, memberName: string, memberRole: AcademyMemberRole) => {
    if (selectedAcademyId === null || removeRole.isPending) return;
    if (!window.confirm(labels.removeConfirm(memberName, memberRole === "owner" ? labels.owner : labels.coach))) return;
    setNotice(null);
    setError(null);
    removeRole.mutate(
      { academyId: selectedAcademyId, userId, role: memberRole },
      {
        onSuccess: () => {
          setNotice(labels.removalSuccess);
          void queryClient.invalidateQueries({ queryKey: getListAcademyMembersQueryKey(selectedAcademyId) });
        },
        onError: () => setError(labels.removalFailure),
      },
    );
  };

  if (academiesQuery.isLoading) {
    return <div className="space-y-3" data-testid="academy-members-loading"><div className="h-12 animate-pulse rounded-xl bg-zinc-900" /><div className="h-40 animate-pulse rounded-2xl bg-zinc-900" /></div>;
  }
  if (academiesQuery.isError) {
    return <p className="rounded-xl border border-red-400/20 bg-red-400/10 px-3 py-4 text-sm text-red-300" role="alert" data-testid="status-academy-list-error">{labels.academiesLoadError}</p>;
  }

  return (
    <div className="space-y-4" dir={locale === "ar" ? "rtl" : "ltr"} data-testid="admin-academy-members">
      <div>
        <p className="text-sm font-semibold text-white">{labels.title}</p>
        <p className="mt-1 text-xs text-zinc-500">{labels.description}</p>
      </div>

      {academies.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900 px-4 py-12 text-center text-sm text-zinc-500" data-testid="academy-members-empty-academies">{labels.noAcademies}</div>
      ) : (
        <>
          <label className="block text-xs font-semibold text-zinc-400" htmlFor="admin-academy-member-academy">
            {labels.academy}
            <select
              id="admin-academy-member-academy"
              value={selectedAcademyId ?? ""}
              onChange={(event) => setSelectedAcademyId(Number(event.target.value))}
              className="mt-2 min-h-11 w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 text-sm text-white outline-none focus:border-primary"
              data-testid="select-admin-academy-members-academy"
            >
              <option value="" disabled>{labels.chooseAcademy}</option>
              {academies.map((academy) => <option key={academy.id} value={academy.id}>{academy.name}</option>)}
            </select>
          </label>

          <form onSubmit={assign} className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4" data-testid="form-academy-member-assignment">
            <h2 className="text-sm font-semibold text-white">{labels.addTitle}</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_150px_auto] sm:items-end">
              <label className="block text-xs font-semibold text-zinc-400">
                {labels.email}
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className="mt-2 min-h-11 w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 text-sm text-white outline-none placeholder:text-zinc-600 focus:border-primary"
                  data-testid="input-academy-member-email"
                />
              </label>
              <label className="block text-xs font-semibold text-zinc-400">
                {labels.role}
                <select
                  value={role}
                  onChange={(event) => setRole(event.target.value as AcademyMemberRole)}
                  className="mt-2 min-h-11 w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 text-sm text-white outline-none focus:border-primary"
                  data-testid="select-academy-member-role"
                >
                  <option value="coach">{labels.coach}</option>
                  <option value="owner">{labels.owner}</option>
                </select>
              </label>
              <button type="submit" disabled={addMember.isPending} className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black disabled:opacity-50" data-testid="button-assign-academy-member">
                {addMember.isPending ? labels.assigning : labels.assign}
              </button>
            </div>
          </form>

          {notice && <p className="rounded-xl border border-turf/20 bg-turf/10 px-3 py-2 text-sm text-turf" role="status" data-testid="status-academy-member-success">{notice}</p>}
          {error && <p className="rounded-xl border border-red-400/20 bg-red-400/10 px-3 py-2 text-sm text-red-300" role="alert" data-testid="status-academy-member-error">{error}</p>}

          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-4" data-testid="academy-member-list">
            <h2 className="text-sm font-semibold text-white">{labels.members}</h2>
            {membersQuery.isLoading ? (
              <div className="mt-3 space-y-2"><div className="h-14 animate-pulse rounded-xl bg-zinc-950" /><div className="h-14 animate-pulse rounded-xl bg-zinc-950" /></div>
            ) : membersQuery.isError ? (
              <p className="mt-4 rounded-xl bg-zinc-950 px-3 py-4 text-sm text-zinc-500" data-testid="status-academy-members-load-error">{labels.loadError}</p>
            ) : membersQuery.data?.length ? (
              <div className="mt-3 space-y-2">
                {membersQuery.data.map((member) => (
                  <div key={member.userId} className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 sm:flex-row sm:items-center" data-testid={`row-academy-member-${member.userId}`}>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-white" data-testid={`text-academy-member-name-${member.userId}`}>{member.name}</p>
                      <p className="truncate text-xs text-zinc-500">{member.email}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {member.roles.map((memberRole) => (
                        <div key={memberRole} className="flex items-center gap-2 rounded-full border border-zinc-700 px-2 py-1">
                          <span className="text-xs text-zinc-300">{memberRole === "owner" ? labels.owner : labels.coach}</span>
                          <button type="button" onClick={() => remove(member.userId, member.name, memberRole)} disabled={removeRole.isPending} className="text-[11px] font-semibold text-zinc-500 hover:text-red-300 disabled:opacity-50" data-testid={`button-remove-academy-role-${member.userId}-${memberRole}`}>
                            {removeRole.isPending ? labels.removing : labels.remove}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-4 rounded-xl bg-zinc-950 px-3 py-6 text-center text-sm text-zinc-500" data-testid="academy-members-empty">{labels.empty}</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
type AdminTodoCounts = {
  payments: number;
  fieldPayments: number;
  refunds: number;
  failedFootage: number;
  reports: number;
  disputes: number;
  adApprovals: number;
  demoLeads: number;
  total: number;
};

function useAdminTodoCounts(enabled: boolean): AdminTodoCounts {
  const payments = useAdminStatUnlocks(enabled);
  const fieldPayments = useAdminVenuePayments(enabled);
  const wallets = useAdminWallets(enabled);
  const adRequests = useAdminAdRequests(enabled);
  const reports = useAdminReports("open", enabled);
  const refunds = useQuery({
    queryKey: ["admin-footage-refund-queue"],
    queryFn: () => apiFetch("/admin/footage-cancellation-requests") as Promise<FootageCancellationRequest[]>,
    enabled,
    refetchInterval: 60_000,
  });
  const failedFootage = useQuery({
    queryKey: ["admin-failed-footage-queue"],
    queryFn: () => apiFetch("/admin/footage-requests") as Promise<AdminFailedFootageRequest[]>,
    enabled,
    refetchInterval: 60_000,
  });
  const disputes = useQuery({
    queryKey: ["admin-claim-disputes-queue"],
    queryFn: () => apiFetch("/admin/claim-match/disputes") as Promise<ClaimDispute[]>,
    enabled,
    refetchInterval: 60_000,
  });
  const demoLeads = useQuery({
    queryKey: ["admin-demo-lead-queue"],
    queryFn: () => apiFetch("/admin/demo-leads") as Promise<{ ready: boolean; leads: Array<{ handled: boolean }> }>,
    enabled,
    refetchInterval: 60_000,
  });

  const counts = {
    payments: (payments.data?.length ?? 0) + (wallets.data?.pending.length ?? 0),
    fieldPayments: fieldPayments.data?.bookings.length ?? 0,
    refunds: refunds.data?.filter((request) => request.status === "pending").length ?? 0,
    failedFootage: failedFootage.data?.length ?? 0,
    reports: reports.data?.length ?? 0,
    disputes: disputes.data?.length ?? 0,
    adApprovals: adRequests.data?.filter((request) => request.status === "pending_approval").length ?? 0,
    demoLeads: demoLeads.data?.leads.filter((lead) => !lead.handled).length ?? 0,
  };
  return { ...counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) };
}

function TodoGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-surface" data-testid="admin-todo-group">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="text-sm font-semibold text-text">{title}</h2>
        <span className="inline-flex min-w-6 items-center justify-center rounded-full bg-floodlight px-2 py-1 text-xs font-bold text-void" aria-label={`${count} waiting`}>
          {count}
        </span>
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

function AdminToDoTab({ counts, locale }: { counts: AdminTodoCounts; locale: "en" | "ar" }) {
  const copy = adminNavigationCopy[locale].todoItems;
  return (
    <div className="space-y-4" dir={locale === "ar" ? "rtl" : "ltr"} data-testid="admin-todo">
      {counts.total === 0 && (
        <p className="rounded-2xl border border-dashed border-line bg-surface p-6 text-center text-sm font-semibold text-muted-text" role="status">
          {copy.nothingWaiting}
        </p>
      )}
      <TodoGroup title={copy.payments} count={counts.payments}>
        <div className="space-y-4">
          <StatPaymentsTab />
          <AdminWallets view="pending" />
        </div>
      </TodoGroup>
      <TodoGroup title={copy.fieldPayments} count={counts.fieldPayments}>
        <FieldConsolePaymentsQueue />
      </TodoGroup>
      <TodoGroup title={copy.refunds} count={counts.refunds}>
        <OwnersBillingTab view="refunds" />
      </TodoGroup>
      <TodoGroup title={copy.failedFootage} count={counts.failedFootage}>
        <OwnersBillingTab view="failed-footage" />
      </TodoGroup>
      <TodoGroup title={copy.reports} count={counts.reports}>
        <ReportsTab />
      </TodoGroup>
      <TodoGroup title={copy.disputes} count={counts.disputes}>
        <ClaimDisputesTab />
      </TodoGroup>
      <TodoGroup title={copy.adApprovals} count={counts.adApprovals}>
        <AdApprovals />
      </TodoGroup>
      <TodoGroup title={copy.demoLeads} count={counts.demoLeads}>
        <DemoLeadsTab mode="open" />
      </TodoGroup>
    </div>
  );
}

type AdminSectionId = "todo" | "cameras" | "recordings" | "content" | "fieldsOwners" | "people" | "marketing";
type AdminTabConfig = {
  id: string;
  path: string;
  labelKey: string;
  render: (counts: AdminTodoCounts, locale: "en" | "ar") => ReactNode;
};
type AdminSectionConfig = {
  id: AdminSectionId;
  labelKey: string;
  tabs: AdminTabConfig[];
  auxiliaryLinks?: Array<{ id: "debug" | "setup"; path: string; labelKey: string }>;
};

const ADMIN_SECTIONS: AdminSectionConfig[] = [
  {
    id: "todo",
    labelKey: "todo",
    tabs: [{ id: "todo", path: "/admin/to-do", labelKey: "todo", render: (counts, locale) => <AdminToDoTab counts={counts} locale={locale} /> }],
  },
  {
    id: "cameras",
    labelKey: "cameras",
    tabs: [
      { id: "live", path: "/admin/cameras/live", labelKey: "live", render: () => <LiveTab view="live" /> },
      { id: "var", path: "/admin/cameras/var", labelKey: "var", render: () => <AdminVarTab /> },
      { id: "schedule", path: "/admin/cameras/schedule", labelKey: "schedule", render: () => <LiveTab view="schedule" /> },
      { id: "matches", path: "/admin/matches", labelKey: "matches", render: () => <MatchesTab /> },
      { id: "pull", path: "/admin/cameras/pull-footage", labelKey: "pullFootage", render: () => <LiveTab view="pull" /> },
    ],
  },
  {
    id: "recordings",
    labelKey: "recordings",
    tabs: [
      { id: "all", path: "/admin/recordings/all", labelKey: "allRecordings", render: () => <RecordingsTab view="all" /> },
      { id: "owner", path: "/admin/recordings/owner-footage", labelKey: "ownerFootage", render: () => <RecordingsTab view="owner" /> },
      { id: "analysis", path: "/admin/recordings/analysis", labelKey: "analysis", render: () => <AnalysisTab /> },
    ],
  },
  {
    id: "content",
    labelKey: "content",
    tabs: [
      { id: "clips", path: "/admin/clips-and-content/clips", labelKey: "clips", render: () => <ClipsTab /> },
      { id: "weekly", path: "/admin/clips-and-content/weekly-highlights", labelKey: "weeklyHighlights", render: () => <WeeklyHighlightsTab /> },
      { id: "banners", path: "/admin/clips-and-content/banners", labelKey: "banners", render: () => <BannersTab /> },
      { id: "branding", path: "/admin/clips-and-content/branding", labelKey: "branding", render: () => <BrandingTab /> },
      { id: "music", path: "/admin/clips-and-content/music", labelKey: "music", render: () => <CreativeMusicTab /> },
      { id: "templates", path: "/admin/clips-and-content/templates", labelKey: "templates", render: () => <TemplateLibraryTab /> },
    ],
  },
  {
    id: "fieldsOwners",
    labelKey: "fieldsOwners",
    tabs: [
      { id: "fields", path: "/admin/fields-and-owners/fields", labelKey: "fields", render: () => <FieldsTab /> },
      { id: "owners", path: "/admin/fields-and-owners/owners-billing", labelKey: "ownersBilling", render: () => <OwnersBillingTab /> },
      { id: "fieldConsoles", path: "/admin/fields-and-owners/field-consoles", labelKey: "fieldConsoles", render: () => <FieldConsolesTab /> },
    ],
  },
  {
    id: "people",
    labelKey: "people",
    tabs: [
      { id: "users", path: "/admin/people/users", labelKey: "users", render: () => <UsersTab /> },
      { id: "academies", path: "/admin/people/academies", labelKey: "academies", render: () => <AcademiesTab /> },
    ],
  },
  {
    id: "marketing",
    labelKey: "marketing",
    auxiliaryLinks: [
      { id: "debug", path: "/admin/debug", labelKey: "debug" },
      { id: "setup", path: "/admin/setup", labelKey: "setup" },
    ],
    tabs: [
      { id: "metaAds", path: "/admin/marketing-and-system/meta-ads", labelKey: "metaAds", render: () => <MetaAdsTab /> },
      { id: "whatsapp", path: "/admin/marketing-and-system/whatsapp", labelKey: "whatsapp", render: () => <WhatsappTab /> },
      { id: "demoLeads", path: "/admin/marketing-and-system/demo-leads", labelKey: "demoLeads", render: () => <DemoLeadsTab mode="history" /> },
      { id: "settings", path: "/admin/marketing-and-system/settings", labelKey: "settings", render: () => <SettingsTab /> },
    ],
  },
];

const ADMIN_TAB_LIST = ADMIN_SECTIONS.flatMap((section) => section.tabs.map((tab) => ({ ...tab, sectionId: section.id })));
export default function Admin() {
  const { user, isLoading, isAdmin } = useAuth();
  const { locale } = useLocale();
  const { t } = useTranslation();
  const [location, setLocation] = useLocation();
  const enabled = Boolean(user) && isAdmin && !isLoading;
  const todoCounts = useAdminTodoCounts(enabled);
  const language = locale === "ar" ? "ar" : "en";
  const copy = adminNavigationCopy[language];
  const pathname = location.split(/[?#]/)[0].replace(/\/+$/, "") || "/";

  useEffect(() => {
    if (!isLoading && (!user || !isAdmin)) {
      setLocation("/home");
    }
  }, [isLoading, user, isAdmin, setLocation]);

  useEffect(() => {
    const destination = getLegacyAdminRedirect(location);
    if (destination && destination !== pathname) {
      setLocation(destination, { replace: true });
    } else if (pathname.startsWith("/admin/") && !ADMIN_TAB_LIST.some((tab) => tab.path === pathname)) {
      setLocation(ADMIN_DEFAULT_PATH, { replace: true });
    }
  }, [location, pathname, setLocation]);

  if (isLoading || !user || !isAdmin) {
    return null;
  }

  const activeTab = ADMIN_TAB_LIST.find((tab) => tab.path === pathname) ?? ADMIN_TAB_LIST[0];
  const activeSection = ADMIN_SECTIONS.find((section) => section.id === activeTab.sectionId) ?? ADMIN_SECTIONS[0];

  return (
    <div className="admin-page flex-1 flex min-h-0 flex-col overflow-hidden bg-background" dir={language === "ar" ? "rtl" : "ltr"}>
      {/* Header */}
      <div className="admin-page-header flex-shrink-0 border-b border-line bg-void px-4 pb-3 pt-safe pt-5">
        <p className="text-muted-text text-xs uppercase tracking-widest font-semibold mb-0.5">Admin Console</p>
        <div className="flex items-end justify-between gap-3">
          <h1 className="font-display text-3xl font-black uppercase tracking-tight text-text">REPLAY</h1>
          <button
            type="button"
            onClick={() => setLocation("/owner")}
            className="min-h-10 rounded-lg bg-floodlight px-3 py-2 text-xs font-semibold text-void"
          >
            {copy.todoItems.ownerConsole}
          </button>
        </div>
      </div>

      <nav aria-label="Admin sections" className="admin-page-tabs flex-shrink-0 border-b border-line bg-void px-2 py-2">
        <label className="sr-only" htmlFor="admin-section-select">Admin section</label>
        <select
          id="admin-section-select"
          value={activeSection.id}
          onChange={(event) => {
            const next = ADMIN_SECTIONS.find((section) => section.id === event.target.value);
            if (next) setLocation(next.tabs[0].path);
          }}
          className="min-h-11 w-full rounded-xl border border-line bg-surface px-3 text-sm font-semibold text-text sm:hidden"
          data-testid="admin-mobile-section-menu"
        >
          {ADMIN_SECTIONS.map((section) => (
            <option key={section.id} value={section.id}>{copy.sections[section.labelKey]}{section.id === "todo" ? ` (${todoCounts.total})` : ""}</option>
          ))}
        </select>
        <div className="hidden items-center gap-1 overflow-x-auto no-scrollbar sm:flex">
          {ADMIN_SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              onClick={() => setLocation(section.tabs[0].path)}
              aria-current={activeSection.id === section.id ? "page" : undefined}
              className={cn(
                "relative flex min-h-10 flex-shrink-0 items-center gap-2 rounded-lg px-3 text-sm font-semibold transition-colors",
                activeSection.id === section.id ? "bg-raised text-turf" : "text-muted-text hover:bg-raised/70 hover:text-text",
              )}
            >
              {copy.sections[section.labelKey]}
              {section.id === "todo" && (
                <span data-testid="badge-admin-todo-total" className="inline-flex min-w-5 items-center justify-center rounded-full bg-floodlight px-1.5 py-0.5 text-[10px] font-bold leading-none text-void">
                  {todoCounts.total}
                </span>
              )}
            </button>
          ))}
        </div>
      </nav>

      {(activeSection.tabs.length > 1 || activeSection.auxiliaryLinks?.length) && (
        <nav aria-label="Admin pages" className="flex flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-void px-2 no-scrollbar">
          {activeSection.tabs.map((tab) => {
            const label = copy.tabs[tab.labelKey] ?? tab.labelKey;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setLocation(tab.path)}
                aria-current={activeTab.id === tab.id ? "page" : undefined}
                className={cn(
                  "relative min-h-11 flex-shrink-0 whitespace-nowrap px-3 text-xs font-semibold transition-colors sm:px-4 sm:text-sm",
                  activeTab.id === tab.id ? "text-turf" : "text-muted-text hover:text-text",
                )}
              >
                {tab.id === "weekly" ? t.weeklyHighlights.adminTab : label}
                {activeTab.id === tab.id && <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-turf" />}
              </button>
            );
          })}
          {activeSection.auxiliaryLinks?.map((link) => (
            <button
              key={link.id}
              type="button"
              onClick={() => setLocation(link.path)}
              data-testid={`link-admin-${link.id}`}
              className="min-h-11 flex-shrink-0 whitespace-nowrap px-3 text-xs font-semibold text-muted-text hover:text-text sm:px-4 sm:text-sm"
            >
              {copy.todoItems[link.labelKey]}
            </button>
          ))}
        </nav>
      )}

      {/* Content */}
      <div className="admin-page-content min-h-0 flex-1 overflow-y-auto px-3 py-4 pb-24 sm:px-4">
        {activeTab.render(todoCounts, language)}
      </div>
    </div>
  );
}
