import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Link, useLocation, useSearch } from "wouter";
import {
  useListUserClips,
  useDeleteUserClip,
  useUpdateUserClip,
  useListClaimMatchClips,
  getListClaimMatchClipsQueryKey,
  getListUserClipsQueryKey,
  UserClip,
} from "@workspace/api-client-react";
import type { ClaimMatchClipGroup } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth";
import { markSeen, ownerOf } from "@/lib/first-time";
import { motion, AnimatePresence } from "framer-motion";
import { useTranslation } from "@/i18n";
import { useToast } from "@/hooks/use-toast";
import {
  SharedClipPlayerButtons,
  SharedClipTimeline,
  SharedClipVideo,
  useClipPlayerFullscreen,
} from "@/components/clip-player/SharedPlaybackControls";
import Hls from "hls.js";
import { capPlaybackQuality, configureStorageRecordingHls } from "../lib/hlsQuality";
import { exportClip, canExportVideo, triggerDownload } from "@/lib/exportClip";
import { StoryButton } from "@/components/match/StoryButton";
import { saveLocalClip, getLocalClip, listLocalClips, deleteLocalClip, createLocalBlobUrl, revokeLocalBlobUrl, type LocalClipRecord } from "@/lib/localClips";
import { cn } from "@/lib/utils";
import { CLAIM_YOUR_MATCH_ENABLED } from "@/lib/feature-flags";
import { applyFrameToVideo, frameToVideoStyle, interpolateFrame } from "@/lib/cropFrame";
import { LIVE_CLIP_PARTIAL_NOTICE } from "@/lib/liveClipNotice";
import { reloadStorageHlsAt, storagePlaybackMessage, useStorageMirrorPlayback } from "@/lib/recordingPlayback";
import { formatClipTitle } from "@/lib/clip-title";
import { useSafetyCopy, hiddenClipNoticeText } from "@/i18n/safety-strings";
import { useMatchCopy } from "@/i18n/match-strings";
import {
  fetchDownloadQuota,
  formatQuotaLabel,
  exportStepLabel as describeExportStep,
  isQuotaExhausted,
  type ExportStatusResponse,
  type DownloadQuota,
} from "@/lib/downloadQuota";
import {
  cachedExportFallback,
  checkInitialExportStatus,
  resolveInitialExportStatus,
} from "@/lib/exportStatusCheck";
import { AlertTriangle, Bookmark, CalendarDays, ChevronRight, Clock3, CloudCheck, Loader2, Video, Scissors, Sparkles, Trash2, X, Play, Download, Target, Trophy, Zap, Send, Clapperboard, Film } from "lucide-react";
import { EndScreenSheet } from "@/components/end-screen/EndScreenSheet";
import { ReelsTab, ReelBuilder } from "@/components/reels/ReelsTab";
import { MomentPicker } from "@/components/moments/MomentPicker";
import { buildMomentDeck, momentSave, momentTitle, saveSummary, visibleMoments } from "@/lib/moment-deck";
import { useMomentsCopy } from "@/i18n/moments-strings";
import { REEL_MIN_CLIPS } from "@/lib/end-screen";
import { reelMatchFromSearch } from "@/lib/match-reel";
import { useReelCopy } from "@/i18n/reel-strings";
import { endScreenApi } from "@/lib/end-screen";

/** How long to wait for the branding intro to actually start before skipping it. */
const INTRO_START_TIMEOUT_MS = 4000;

function localThumbnailUrl(record: LocalClipRecord): string | null {
  if (record.playbackUrl) {
    return record.playbackUrl.replace("/playlist.m3u8", "/thumbnail.jpg");
  }
  return null;
}

/* ------------------------------------------------------------------ */
/*  Interpolate scroll position from cropPath keyframes               */
/* ------------------------------------------------------------------ */

type KF = { t: number; x: number; y: number; w: number; h: number };

/** Format seconds as m:ss for the clip-relative timeline (never the full recording). */
function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Where to send the video when it has run past the clip's end (the clip's start, in seconds), or
 * null to leave it. Only the main clip has a window: the branding intro is a different video,
 * and the clip's fractions of the recording mean nothing on it.
 */
export function clipWindowRestartAt(phase: "intro" | "main", currentTime: number, duration: number, start: number, end: number): number | null {
  if (phase !== "main" || !duration) return null;
  const sSec = isFinite(start) ? start * duration : 0;
  const eSec = isFinite(end) ? end * duration : duration;
  return currentTime >= eSec ? sSec : null;
}

/* ------------------------------------------------------------------ */
/*  Player overlay for user-created clips                               */
/* ------------------------------------------------------------------ */

type ExportState = "idle" | "checking" | "polling" | "ready" | "error" | "unavailable";

function isLandscape() {
  return window.innerWidth > window.innerHeight;
}

function UserClipPlayer({ clip, onClose, onDownloaded }: { clip: UserClip; onClose: () => void; onDownloaded?: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { isFullscreen, tryEnterFullscreen, toggleFullscreen } = useClipPlayerFullscreen(videoRef);
  const scrollRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const rafRef = useRef<number>(0);
  const localUrlRef = useRef<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [storagePlaybackFailed, setStoragePlaybackFailed] = useState(false);
  const [landscape, setLandscape] = useState(() => isLandscape());
  const [exportState, setExportState] = useState<ExportState>(
    clip.exportedUrl ? "checking" : "idle"
  );
  const [exportedUrl, setExportedUrl] = useState<string | null>(clip.exportedUrl ?? null);
  /** User-friendly step label shown inside the export button while polling. */
  const [exportStepLabel, setExportStepLabel] = useState("Step 1/3");
  /**
   * The rolling download allowance. Fetched when the player opens rather than
   * when Download is tapped: a limit only discovered at the moment of failure is
   * an error message, and one that is visible all along is the thing that
   * actually sells a subscription.
   */
  const [quota, setQuota] = useState<DownloadQuota | null>(null);
  const refreshQuota = useCallback(() => { void fetchDownloadQuota().then(setQuota); }, []);
  useEffect(() => { refreshQuota(); }, [refreshQuota]);

  /** Set to false on unmount to abort the polling loop. */
  const pollingRef = useRef(false);
  const [isLocal, setIsLocal] = useState(false);
  const serverExportPlayback = exportState === "ready" && !!exportedUrl && !isLocal;
  const serverExportPlaybackUrl = serverExportPlayback ? `/api/user-clips/${clip.id}/playback` : null;
  /**
   * Two-phase playback: play the academy's branding intro (if this clip has
   * one) before the real clip. Skipped entirely for local blobs — those are
   * either the server-rendered export (which already has the intro baked in)
   * or a client-exported fallback (a separate, smaller gap not handled here).
   */
  const [phase, setPhase] = useState<"intro" | "main">(clip.introVideoUrl ? "intro" : "main");
  const recordedPlayback = useStorageMirrorPlayback(
    clip.playbackUrl ?? "",
    videoRef,
    Boolean(clip.playbackUrl && !isLocal && !serverExportPlayback && phase === "main"),
  );
  useEffect(() => {
    setPhase(clip.introVideoUrl ? "intro" : "main");
    setStoragePlaybackFailed(false);
  }, [clip.id, clip.introVideoUrl]);
  useEffect(() => {
    if (isLocal || serverExportPlayback) setPhase("main");
  }, [isLocal, serverExportPlayback]);
  /**
   * Local blobs are already trimmed+cropped (they start at t=0 and run to clipDuration).
   * localTimingOverride tracks this: when set, use these fractions instead of clip.startTime/endTime
   * for seek and stop logic so we play from 0 → 1 of the blob, not some fraction of recording duration.
   */
  const [localTimingOverride, setLocalTimingOverride] = useState<{ start: number; end: number } | null>(null);
  /**
   * Clip-relative timeline (seconds since the clip's own start, not the
   * underlying recording's absolute time). progressSec is always in
   * [0, clipDurationSec] regardless of where the clip sits inside the
   * source video or local blob.
   */
  const [progressSec, setProgressSec] = useState(0);
  const [clipDurationSec, setClipDurationSec] = useState(0);
  /** True while the user is dragging the scrub handle — suppresses timeupdate overwrites. */
  const seekDraggingRef = useRef(false);
  const { t, locale } = useTranslation();
  const reelCopy = useReelCopy();
  const queryClient = useQueryClient();
  const quotaLabel = useMemo(() => formatQuotaLabel(quota, locale), [quota, locale]);
  /**
   * The end screen button shows only when the venue adds one to this clip
   * (Admin → Branding); the player then picks the card and its numbers.
   */
  const [endScreenAvailable, setEndScreenAvailable] = useState(false);
  const [endScreenOpen, setEndScreenOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setEndScreenAvailable(false);
    if (clip.id <= 0 || clip.matchCode && !clip.playbackUrl) return;
    endScreenApi.clipOptions(clip.id)
      .then((o) => { if (!cancelled) setEndScreenAvailable(o.enabled); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [clip.id, clip.matchCode, clip.playbackUrl]);
  const { toast } = useToast();
  const { user } = useAuth();
  const keyframes = clip.cropPath ?? [];

  // Effective timing: use override for local blobs, raw clip fractions for HLS
  const lStart = isLocal || (exportState === "ready" && !!exportedUrl) ? (localTimingOverride?.start ?? 0) : clip.startTime;
  const lEnd   = isLocal || (exportState === "ready" && !!exportedUrl) ? (localTimingOverride?.end ?? 1) : clip.endTime;

  /* Check IndexedDB for local copy on mount */
  useEffect(() => {
    let cancelled = false;
    let cleanupListeners: (() => void) | null = null;
    async function checkLocal() {
      const local = await getLocalClip(clip.id);
      if (cancelled || !local) return;
      const url = createLocalBlobUrl(local);
      localUrlRef.current = url;
      // Local blobs are trimmed clips — always play from 0 to end
      setLocalTimingOverride({ start: 0, end: 1 });
      setIsLocal(true);
      const video = videoRef.current;
      if (video) {
        if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
        video.pause();
        video.src = url;
        let didSeek = false;
        const seekLocal = () => {
          const dur = video.duration || 0;
          if (didSeek || !(dur > 0 && isFinite(dur))) return;
          didSeek = true;
          video.currentTime = 0;
          video.play().then(() => setIsPlaying(true)).catch(() => {});
        };
        video.addEventListener("loadedmetadata", seekLocal);
        video.addEventListener("durationchange", seekLocal);
        cleanupListeners = () => {
          video.removeEventListener("loadedmetadata", seekLocal);
          video.removeEventListener("durationchange", seekLocal);
        };
      }
    }
    checkLocal();
    return () => {
      cancelled = true;
      cleanupListeners?.();
      if (localUrlRef.current) {
        revokeLocalBlobUrl(localUrlRef.current);
        localUrlRef.current = null;
      }
    };
  }, [clip.id]);

  /* Intro playback — the academy's branding intro, before the real clip. */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || phase !== "intro" || !clip.introVideoUrl || isLocal || serverExportPlayback) return;

    let cancelled = false;
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.src = clip.introVideoUrl;

    // A broken or unreachable intro must never trap the viewer — fall
    // through to the real clip on any failure, same as a normal finish.
    function advanceToMain() {
      if (cancelled) return;
      setPhase("main");
    }

    video.addEventListener("ended", advanceToMain);
    video.addEventListener("error", advanceToMain);
    video.addEventListener("stalled", advanceToMain);
    video.addEventListener("abort", advanceToMain);

    // Watchdog. The "error" event covers a source the browser rejects outright,
    // but not every way an intro can fail to start — a 401, a hung origin or an
    // autoplay block can leave the element sitting on a black first frame with
    // no event at all, and the real clip is gated behind this phase. If nothing
    // is actually playing shortly after we ask, move on.
    const watchdog = setTimeout(() => {
      if (!cancelled && (video.readyState < 2 || video.paused)) advanceToMain();
    }, INTRO_START_TIMEOUT_MS);

    video.play().then(() => setIsPlaying(true)).catch(() => {
      // Autoplay refused, or the source is unplayable. Either way the clip
      // itself must not be held back by the branding.
      advanceToMain();
    });

    return () => {
      cancelled = true;
      clearTimeout(watchdog);
      video.removeEventListener("ended", advanceToMain);
      video.removeEventListener("error", advanceToMain);
      video.removeEventListener("stalled", advanceToMain);
      video.removeEventListener("abort", advanceToMain);
    };
  }, [phase, clip.id, clip.introVideoUrl, isLocal, serverExportPlayback]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !serverExportPlaybackUrl || phase !== "main") return;
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
    video.pause();
    video.src = serverExportPlaybackUrl;
    video.load();
    const onPlaybackError = () => console.error("[MyClips] Direct CDN export playback failed", {
      url: video.currentSrc || serverExportPlaybackUrl,
      status: video.error?.code ?? null,
    });
    video.addEventListener("error", onPlaybackError);
    let started = false;
    const start = () => {
      if (started || !(video.duration > 0 && Number.isFinite(video.duration))) return;
      started = true;
      video.currentTime = 0;
      video.play().then(() => setIsPlaying(true)).catch(() => {});
    };
    video.addEventListener("loadedmetadata", start);
    video.addEventListener("durationchange", start);
    return () => {
      video.removeEventListener("error", onPlaybackError);
      video.removeEventListener("loadedmetadata", start);
      video.removeEventListener("durationchange", start);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [serverExportPlaybackUrl, phase]);

  /* HLS init — only if no local copy and the intro (if any) has finished */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !clip.playbackUrl || isLocal || serverExportPlayback || phase !== "main" || recordedPlayback.checking || recordedPlayback.unavailable) return;
    if (recordedPlayback.checking) return;

    let didSeek = false;
    function seekToStartAndPlay() {
      if (!video || didSeek) return;
      const dur = video.duration || 0;
      if (!(dur > 0 && isFinite(dur) && isFinite(clip.startTime))) return;
      didSeek = true;
      video.currentTime = clip.startTime * dur;
      video.play().then(() => setIsPlaying(true)).catch(() => {});
    }
    const onVideoError = () => {
      if (!recordedPlayback.usingStorage) return;
      setStoragePlaybackFailed(true);
    };

    video.addEventListener("loadedmetadata", seekToStartAndPlay);
    video.addEventListener("durationchange", seekToStartAndPlay);
    video.addEventListener("error", onVideoError);

    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: false });
      const candidate = recordedPlayback.candidate;
      if (candidate && recordedPlayback.usingStorage) {
        recordedPlayback.setRecoveryCallback(
          () => hls.recoverMediaError(),
          () => hls.swapAudioCodec(),
          (snapshot) => reloadStorageHlsAt(hls, recordedPlayback.url, video, snapshot),
        );
        configureStorageRecordingHls(hls, video);
      } else capPlaybackQuality(hls);
      hlsRef.current = hls;
      hls.loadSource(recordedPlayback.url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, seekToStartAndPlay);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || !recordedPlayback.usingStorage) return;
        recordedPlayback.handleHlsFatal(
          data,
          () => hls.recoverMediaError(),
          () => hls.swapAudioCodec(),
          (snapshot) => reloadStorageHlsAt(hls, recordedPlayback.url, video, snapshot),
        );
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = recordedPlayback.url;
    }

    return () => {
      video.removeEventListener("loadedmetadata", seekToStartAndPlay);
      video.removeEventListener("durationchange", seekToStartAndPlay);
      video.removeEventListener("error", onVideoError);
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      recordedPlayback.setRecoveryCallback(undefined);
    };
  }, [clip.playbackUrl, clip.startTime, phase, isLocal, serverExportPlayback, recordedPlayback.url, recordedPlayback.checking, recordedPlayback.unavailable, recordedPlayback.usingStorage, recordedPlayback.handleHlsFatal, recordedPlayback.setRecoveryCallback]);

  /**
   * Pan loop. Writes the interpolated crop frame straight to the video element's
   * style (no React state), so the container — which has the clip's output aspect
   * ratio and a black background — shows real black bars wherever the frame
   * extends past the source.
   *
   * Local blobs are skipped entirely: they were already trimmed, cropped and
   * letterboxed by the server render, so re-applying the crop would double it.
   */
  useEffect(() => {
    // The branding intro is its own video: never crop it with the clip's path.
    if (phase !== "main") return;
    const tick = () => {
      const video = videoRef.current;
      if (!video || keyframes.length === 0 || isLocal || serverExportPlayback) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const dur = video.duration || 0;
      if (dur === 0) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const sSec = isFinite(lStart) ? lStart * dur : 0;
      const eSec = isFinite(lEnd) ? lEnd * dur : dur;
      const cDur = Math.max(0.1, eSec - sSec);
      const t = Math.max(0, Math.min(1, (video.currentTime - sSec) / cDur));
      applyFrameToVideo(video, interpolateFrame(keyframes, t));

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [keyframes, lStart, lEnd, isLocal, serverExportPlayback, clip.aspectRatio, phase]);

  /* Auto-stop when clip window ends — read duration live from the element */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // Only the main clip has a window; during the intro this would pause it at the clip's end.
    if (phase !== "main") return;
    const onTime = () => {
      const restartAt = clipWindowRestartAt(phase, video.currentTime, video.duration || 0, lStart, lEnd);
      if (restartAt != null) {
        video.pause();
        setIsPlaying(false);
        video.currentTime = restartAt;
      }
    };
    const id = setInterval(onTime, 100);
    return () => clearInterval(id);
  }, [lStart, lEnd, phase]);

  /**
   * Track clip-relative timeline position for the scrub bar.
   * durationSec/progressSec are always scoped to the clip itself
   * (0 → clip length), never the underlying recording's full length —
   * this is what makes the clip feel like its own self-contained video
   * with a normal timeline, rather than a fragment of the source match.
   */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onTimeUpdate = () => {
      const dur = video.duration || 0;
      if (dur === 0) return;
      const sSec = isFinite(lStart) ? lStart * dur : 0;
      const eSec = isFinite(lEnd) ? lEnd * dur : dur;
      const cDur = Math.max(0, eSec - sSec);
      setClipDurationSec(cDur);
      if (!seekDraggingRef.current) {
        setProgressSec(Math.max(0, Math.min(cDur, video.currentTime - sSec)));
      }
    };
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("durationchange", onTimeUpdate);
    return () => {
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("durationchange", onTimeUpdate);
    };
  }, [lStart, lEnd, isLocal]);

  /** Scrub bar handlers — drag position stays purely local (progressSec) until release. */
  const handleScrubStart = useCallback(() => {
    seekDraggingRef.current = true;
  }, []);

  const handleScrubChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setProgressSec(parseFloat(e.target.value));
  }, []);

  const handleScrubEnd = useCallback(
    (e: React.MouseEvent<HTMLInputElement> | React.TouchEvent<HTMLInputElement>) => {
      const video = videoRef.current;
      seekDraggingRef.current = false;
      if (!video) return;
      const dur = video.duration || 0;
      if (dur === 0) return;
      const sSec = isFinite(lStart) ? lStart * dur : 0;
      const eSec = isFinite(lEnd) ? lEnd * dur : dur;
      const val = parseFloat(e.currentTarget.value);
      // Clamp to the clip's own bounds — this is the fix for the player.tsx bug
      // where scrubbing could escape into the rest of the underlying recording.
      const clamped = Math.max(0, Math.min(eSec - sSec, val));
      video.currentTime = sSec + clamped;
      setProgressSec(clamped);
    },
    [lStart, lEnd]
  );

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const dur = video.duration || 0;
    if (dur === 0) return;
    const sSec = isFinite(lStart) ? lStart * dur : 0;
    const eSec = isFinite(lEnd) ? lEnd * dur : dur;
    if (video.paused) {
      if (video.currentTime >= eSec) video.currentTime = sSec;
      // iOS: entering fullscreen requires a user gesture — tap qualifies
      const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
      if (isIOS && isLandscape()) tryEnterFullscreen();
      video.play().then(() => setIsPlaying(true)).catch(() => {});
    } else {
      video.pause();
      setIsPlaying(false);
    }
  }, [lStart, lEnd, tryEnterFullscreen]);

  /* Stop polling when the player closes */
  useEffect(() => () => { pollingRef.current = false; }, []);

  /* Track orientation so controls can reflow */
  useEffect(() => {
    const update = () => setLandscape(isLandscape());
    window.addEventListener("resize", update, { passive: true });
    window.addEventListener("orientationchange", update, { passive: true });
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
  }, []);

  /**
   * Deliver a blob (client-side fallback path) — saves to IDB and triggers
   * share sheet or file download.
   */
  const deliverBlob = useCallback(async (blob: Blob, mimeType: string) => {
    const ext = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
    const filename = `${clip.title || "clip"}.${ext}`;
    const record: Parameters<typeof saveLocalClip>[0] = {
      clipId: clip.id,
      userId: user?.id ?? 0,
      title: clip.title,
      blob,
      mimeType,
      startTime: 0,
      endTime: 1,
      cropPath: (clip.cropPath ?? []).map((k) => ({ t: k.t, x: k.x, y: k.y, w: k.w, h: k.h })),
      aspectRatio: clip.aspectRatio ?? "16:9",
      downloadedAt: new Date().toISOString(),
      playbackUrl: clip.playbackUrl ?? null,
    };
    await saveLocalClip(record);
    const file = new File([blob], filename, { type: mimeType });
    const nav = navigator as Navigator & { canShare?: (data: { files: File[] }) => boolean };
    if (nav.canShare?.({ files: [file] })) {
      try { await (navigator as Navigator & { share: (d: ShareData) => Promise<void> }).share({ files: [file], title: clip.title }); }
      catch { /* dismissed */ }
    } else {
      triggerDownload(blob, filename);
    }
    onDownloaded?.();
    markSeen(ownerOf(user), "home.first-clip.shared.v1");
    setLocalTimingOverride({ start: 0, end: 1 });
    setIsLocal(true);
    const localUrl = createLocalBlobUrl(record);
    localUrlRef.current = localUrl;
    const video = videoRef.current;
    if (video) {
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      video.pause();
      video.src = localUrl;
      video.addEventListener("loadedmetadata", () => {
        video.currentTime = 0;
        video.play().then(() => setIsPlaying(true)).catch(() => {});
      }, { once: true });
    }
  }, [clip, user, onDownloaded]);

  /**
   * Deliver the server-rendered MP4 to the device via a native anchor download.
   *
   * The old approach fetched the entire file as a JS Blob before handing it to
   * the browser. A rendered clip is easily 200–600 MB; buffering that in the JS
   * heap OOM-killed the tab on mobile and silently failed on slower connections.
   *
   * A hidden <a download> lets the browser stream the bytes straight to disk
   * through its own download manager — no JS memory involved, no timeout risk.
   * The server already sets Content-Disposition: attachment so the browser saves
   * rather than plays the file. Cookies are sent automatically by navigation, so
   * session auth still works without credentials: "include".
   */
  const deliverViaProxy = useCallback(() => {
    // The download is an <a download> navigation, so a 402 from the server would
    // land as a blank tab rather than an error the user can act on. Check the
    // allowance first and say what is actually happening.
    if (isQuotaExhausted(quota)) {
      toast({
        title: "Download limit reached",
        description: formatQuotaLabel(quota, locale) ?? undefined,
        variant: "destructive",
      });
      return;
    }
    const filename = `${clip.title || "clip"}.mp4`;
    const a = document.createElement("a");
    a.href = `/api/user-clips/${clip.id}/download`;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast({ title: t.export.done, description: "Your download has started." });
    onDownloaded?.();
    markSeen(ownerOf(user), "home.first-clip.shared.v1");
    // The server has just spent a slot; re-read rather than decrement locally,
    // so a repeat download (which costs nothing) does not show a phantom loss.
    setTimeout(refreshQuota, 1200);
  }, [clip, toast, t, onDownloaded, quota, locale, refreshQuota, user]);

  /**
   * Poll until this clip's export settles.
   *
   * Shared by two callers that differ in exactly one respect: `deliverWhenDone`.
   * A render the user just asked for should hand them the file the moment it is
   * ready. A render they merely came back and found already running must not —
   * otherwise reopening a clip silently downloads it and spends one of their
   * five downloads without them touching anything.
   */
  const pollUntilSettled = useCallback(async (deliverWhenDone: boolean) => {
    // The server has two independent export methods: its own render, and the
    // backup renderer on vps1 that takes over when the first fails. It only
    // answers "error" once BOTH have failed, so this loop must not give up
    // before the server does:
    //   - a single failed poll (mobile network blip, an instance restarting,
    //     a 502 from the platform edge) is retried, not reported — this used
    //     to show "Export failed" while the render was still running;
    //   - the ceiling covers a primary render, the hand-over, and a backup
    //     render (45 minutes).
    const MAX_WAIT_MS = 45 * 60_000;
    const MAX_CONSECUTIVE_POLL_FAILURES = 60; // several minutes of no answer at all
    const startedAt = Date.now();
    let pollFailures = 0;
    while (Date.now() - startedAt < MAX_WAIT_MS) {
      await new Promise<void>((r) => setTimeout(r, 2000 + Math.min(pollFailures, 8) * 1000));
      if (!pollingRef.current) return; // player closed

      let status: ExportStatusResponse;
      try {
        const statusRes = await fetch(`/api/user-clips/${clip.id}/export-status`, { credentials: "include" });
        if (!statusRes.ok) throw new Error(`Status check failed: HTTP ${statusRes.status}`);
        status = await statusRes.json() as ExportStatusResponse;
        pollFailures = 0;
      } catch (err) {
        pollFailures++;
        if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) throw err;
        setExportStepLabel("Reconnecting…");
        continue;
      }

      setExportStepLabel(describeExportStep(status));

      if (status.status === "done" && status.url) {
        if (deliverWhenDone) {
          // Confirm the file can actually be fetched before handing it over.
          // If it cannot, the server re-renders it and this loop keeps going.
          const verified = await fetch(`/api/user-clips/${clip.id}/export-status?verify=1`, { credentials: "include" })
            .then((r) => (r.ok ? r.json() as Promise<ExportStatusResponse> : null))
            .catch(() => null);
          if (verified && verified.status !== "done") {
            setExportStepLabel(describeExportStep(verified));
            continue;
          }
        }
        setExportedUrl(status.url);
        pollingRef.current = false;
        setExportState("ready");
        if (deliverWhenDone) await deliverViaProxy();
        return;
      }
      if (status.status === "expired") {
        pollingRef.current = false;
        setExportState("unavailable");
        return;
      }
      if (status.status === "error") throw new Error("Both export methods failed");
      // still pending — keep polling
    }
    throw new Error("Export timed out");
  }, [clip.id, deliverViaProxy]);

  /**
   * Reconcile with the server when the player opens.
   *
   * The export runs on the server and outlives this component; the polling loop
   * does not. Closing a clip mid-render and coming back mounted a fresh
   * component whose state was seeded from `clip.exportStatus` on the *cached*
   * list row — so a render still in progress showed the idle Download button
   * with no spinner, and tapping it queued a second copy of the same clip. The
   * seed is a guess; this asks what is actually happening and picks the loop
   * back up.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const status = await checkInitialExportStatus((signal) =>
        fetch(`/api/user-clips/${clip.id}/export-status`, { credentials: "include", signal })
      );
      if (cancelled) return;
      if (!status) {
        setExportState(cachedExportFallback(clip.exportStatus, clip.exportedUrl));
        return;
      }

      const resolution = resolveInitialExportStatus(status);
      if (resolution.state === "ready") {
        setExportedUrl(resolution.url);
        setExportState("ready");
        return;
      }
      if (resolution.state === "unavailable") {
        setExportState("unavailable");
        return;
      }
      if (resolution.state === "idle") {
        setExportState("idle");
        return;
      }
      setExportState("polling");
      if (resolution.label) setExportStepLabel(resolution.label);
      pollingRef.current = true;
      void pollUntilSettled(false).catch(() => {
        pollingRef.current = false;
        setExportState("idle");
      });
    })();
    return () => { cancelled = true; };
  }, [clip.id, clip.exportStatus, clip.exportedUrl, pollUntilSettled]);

  const handleExport = useCallback(async () => {
    if (exportState === "polling" || exportState === "checking" || exportState === "unavailable") return;

    // Already exported — re-deliver without re-rendering.
    // This sits before the try/catch below, so an offline tap or an expired
    // Bunny asset used to surface as an unhandled rejection: no toast, no
    // spinner, nothing at all happened.
    if ((exportState === "ready" || exportState === "idle") && exportedUrl) {
      try {
        // A "ready" button can be days old. Check the file is still there; if
        // it is not, the server has started re-rendering it and we wait.
        const verified = await fetch(`/api/user-clips/${clip.id}/export-status?verify=1`, { credentials: "include" })
          .then((r) => (r.ok ? r.json() as Promise<ExportStatusResponse> : null))
          .catch(() => null);
        if (verified?.status === "expired") {
          setExportState("unavailable");
          return;
        }
        if (verified && verified.status === "pending") {
          setExportState("polling");
          setExportStepLabel(describeExportStep(verified));
          pollingRef.current = true;
          await pollUntilSettled(true);
          return;
        }
        await deliverViaProxy();
      } catch {
        pollingRef.current = false;
        setExportState("error");
        toast({ title: t.export.error, description: t.export.errorDesc, variant: "destructive" });
        setTimeout(() => setExportState("idle"), 4000);
      }
      return;
    }

    if (!clip.playbackUrl) {
      toast({ title: t.export.noUrl, variant: "destructive" });
      return;
    }

    setExportState("polling");
    setExportStepLabel("Step 1/3");
    pollingRef.current = true;

    try {
      const startRes = await fetch(`/api/user-clips/${clip.id}/export`, {
        method: "POST",
        credentials: "include",
      });

      if (!startRes.ok) {
        if (startRes.status === 410) {
          setExportState("unavailable");
          return;
        }
        // Bunny storage not configured — fall back to client-side capture
        const result = await exportClip({
          playbackUrl: clip.playbackUrl,
          startTime: clip.startTime,
          endTime: clip.endTime,
          cropPath: clip.cropPath ?? [],
          title: clip.title,
          aspectRatio: clip.aspectRatio,
          returnBlob: true,
        });
        if (result && typeof result === "object" && "blob" in result) {
          await deliverBlob(result.blob, result.mimeType);
          pollingRef.current = false;
          setExportState("ready");
        } else {
          throw new Error("Client-side export produced no output");
        }
        return;
      }

      const startData = await startRes.json() as { status: string; url?: string };

      if (startData.status === "done" && startData.url) {
        // Was already exported before — deliver right away
        setExportedUrl(startData.url);
        pollingRef.current = false;
        setExportState("ready");
        await deliverViaProxy();
        return;
      }

      // status === "pending" — poll until done, and hand them the file when it
      // lands, because they asked for it just now.
      await pollUntilSettled(true);
      return;
    } catch {
      pollingRef.current = false;
      setExportState("error");
      toast({ title: t.export.error, description: t.export.errorDesc, variant: "destructive" });
      setTimeout(() => setExportState("idle"), 4000);
    }
  }, [clip, exportState, exportedUrl, t, toast, deliverBlob, deliverViaProxy, pollUntilSettled]);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 bg-black"
    >
      <div className={`w-full flex ${landscape ? "flex-row" : "flex-col"}`} style={{ height: "100dvh" }}>
        {/* Video area */}
        <div className={`flex items-center bg-black min-h-0 ${landscape ? "flex-1 h-full" : "flex-1 w-full relative"} ${clip.aspectRatio === "9:16" ? "justify-center" : ""}`}>
          {/*
            Container carries the clip's OUTPUT aspect ratio with a black
            background. The video is positioned inside it by the pan loop, so
            any area the frame doesn't cover renders as a real black bar.
          */}
          <div
            ref={scrollRef}
            dir="ltr"
            className={cn(
              "relative overflow-hidden bg-black",
              clip.aspectRatio === "9:16" ? "h-full aspect-[9/16]" : "h-full w-full max-h-full aspect-video"
            )}
          >
            <SharedClipVideo
              ref={videoRef}
              className="pointer-events-none"
              style={isLocal || serverExportPlayback
                ? { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain" }
                : frameToVideoStyle(interpolateFrame(keyframes, 0))}
              playsInline
              loop={false}
              muted={false}
            />
            {exportState === "unavailable" && (
              <div role="status" className="absolute inset-0 z-20 flex items-center justify-center bg-black/75 px-6 text-center text-white">
                This clip is no longer available
              </div>
            )}
            {recordedPlayback.unavailable && (
              <div role="status" className="absolute inset-0 z-20 flex items-center justify-center bg-black/80 px-6 text-center text-white">
                {storagePlaybackMessage(document.documentElement.lang)}
              </div>
            )}
            {storagePlaybackFailed && (
              <div role="status" className="absolute inset-0 z-20 flex items-center justify-center bg-black/80 px-6 text-center text-white">
                This recording could not be played.
              </div>
            )}
            {/* Tap to play/pause */}
            <button
              onClick={togglePlay}
              className="absolute inset-0 z-10"
              aria-label={isPlaying ? "Pause" : "Play"}
            />
          </div>

          {/* Floating close — always top-left of video */}
          <div className={`absolute ${landscape ? "top-3 left-3" : "top-safe pt-3 px-3"} z-30 pointer-events-none`}>
            <button
              onClick={onClose}
              className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md flex items-center justify-center text-white pointer-events-auto active:scale-95 transition-transform"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* End screen — top-right, only when the venue adds one */}
          {endScreenAvailable && (
            <div className={`absolute ${landscape ? "top-3 right-3" : "top-safe right-0 pt-3 px-3"} z-30 pointer-events-none`}>
              <button
                onClick={() => setEndScreenOpen(true)}
                className="flex h-10 items-center gap-1.5 rounded-full bg-black/60 px-3.5 text-sm font-semibold text-white backdrop-blur-md pointer-events-auto active:scale-95 transition-transform"
                data-testid="open-end-screen"
              >
                <Clapperboard className="h-4 w-4" aria-hidden />
                {reelCopy.endScreen}
              </button>
            </div>
          )}
        </div>

        {/* Controls panel — bottom bar in portrait, side rail in landscape */}
        <div
          className={landscape
            ? "w-[220px] h-full flex flex-col justify-end gap-3 px-4 py-4 bg-black/90 backdrop-blur-md z-20 pointer-events-auto shrink-0"
            : "w-full px-4 pt-3 flex flex-col gap-2 pointer-events-auto shrink-0"
          }
          style={landscape ? undefined : { background: "linear-gradient(to top, rgba(0,0,0,0.7) 0%, rgba(0,0,0,0) 100%)", paddingTop: "3rem", paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" }}
        >
          {/* Timeline — scoped to the clip's own duration, not the source recording's */}
          <SharedClipTimeline
            progressSec={progressSec}
            durationSec={clipDurationSec}
            onChange={handleScrubChange}
            onScrubStart={handleScrubStart}
            onScrubEnd={handleScrubEnd}
            labels={{ timeline: "Clip position" }}
            direction="inherit"
          />

          <div className={`flex items-end gap-3 ${landscape ? "flex-col w-full" : ""}`}>
          <div className={`${landscape ? "mb-auto" : "flex-1 min-w-0 pb-1"}`}>
            <p className="text-white/70 text-xs drop-shadow">
              {clip.aspectRatio ?? "16:9"} · {new Date(clip.createdAt).toLocaleDateString()}
            </p>
          </div>

          <div className={`flex items-center gap-3 ${landscape ? "flex-col w-full" : ""}`}>
            {/* Export button */}
            {exportState !== "unavailable" && <button
              onClick={handleExport}
              disabled={exportState === "polling" || exportState === "checking"}
              className={`flex items-center justify-center gap-1.5 px-3 h-10 rounded-full text-sm font-semibold transition-all active:scale-95 shrink-0 pointer-events-auto ${
                exportState === "polling" || exportState === "checking"
                  ? "bg-white/20 text-white/60 cursor-not-allowed"
                  : exportState === "ready"
                  ? "bg-turf text-void"
                  : exportState === "error"
                  ? "bg-violet/80 text-white"
                  : "bg-white/15 text-white hover:bg-white/25"
              } ${landscape ? "w-full" : ""}`}
              aria-label={t.export.button}
            >
                {exportState === "polling" || exportState === "checking"
                ? <span className="w-4 h-4 shrink-0 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                : <Download className="w-4 h-4 shrink-0" />}
              <span>
                {exportState === "checking"
                  ? "Checking export…"
                  : exportState === "polling"
                  ? exportStepLabel
                  : exportState === "ready"
                  ? "Download"
                  : exportState === "error"
                  ? t.export.error
                  : t.export.button}
              </span>
            </button>}

            {/* The allowance, always visible — see lib/downloadQuota.ts */}
            {quotaLabel && (
              <span
                className={`text-[11px] leading-tight drop-shadow pointer-events-none ${
                  isQuotaExhausted(quota) ? "text-floodlight" : "text-white/70"
                } ${landscape ? "w-full text-center" : "max-w-[9rem]"}`}
              >
                {quotaLabel}
              </span>
            )}

            {exportState === "ready" && <StoryButton clipId={clip.id} />}

            <SharedClipPlayerButtons
              isPlaying={isPlaying}
              isFullscreen={isFullscreen}
              onTogglePlayback={togglePlay}
              onToggleFullscreen={toggleFullscreen}
              labels={{
                play: "Play",
                pause: "Pause",
                enterFullscreen: "Enter fullscreen",
                exitFullscreen: "Exit fullscreen",
                timeline: "Clip position",
                mute: "Mute",
                unmute: "Unmute",
              }}
              className="pointer-events-auto"
              direction="inherit"
            />
          </div>
          </div>

          {endScreenOpen && (
            <EndScreenSheet
              open={endScreenOpen}
              onOpenChange={setEndScreenOpen}
              target={{ mode: "clip", clipId: clip.id }}
              onSaved={(result) => {
                const remade = result?.rerender === "rerendering" || result?.rerender === "queued";
                toast({
                  title: reelCopy.saved,
                  description: remade ? reelCopy.remaking : result?.rerender === "expired" ? reelCopy.expiredNote : undefined,
                });
                // The published file stays until the new one lands; the list
                // picks up the new export when it is ready.
                void queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
              }}
            />
          )}

          {/* Quality tip chip — sits below the button row in both orientations */}
          <div className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white/5 border border-white/10 text-[10px] text-white/50 drop-shadow ${landscape ? "w-full" : ""}`}>
            {t.myClips.qualityTip}
          </div>
        </div>
      </div>
    </motion.div>
  );
}

/* ------------------------------------------------------------------ */
/*  Main page                                                           */
/* ------------------------------------------------------------------ */

type Tab = "saved" | "created" | "moments" | "reels";

export default function MyClips() {
  const { isGuest, user } = useAuth();
  const { t } = useTranslation();
  const reelCopy = useReelCopy();
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  // Open on Moments, unless the link asks for a tab: a match report's
  // "Make a reel" opens Reels, and links to his own cuts ask for Created.
  const search = useSearch();
  const reelMatch = reelMatchFromSearch(search);
  const [tab, setTab] = useState<Tab>(() => {
    const asked = new URLSearchParams(search).get("tab");
    // Moments first: the clips Replay made for him, each kept for good.
    return reelMatch || asked === "reels" ? "reels" : asked === "created" || asked === "saved" ? asked : "moments";
  });
  const [activeClip, setActiveClip] = useState<UserClip | null>(null);
  const [localClips, setLocalClips] = useState<LocalClipRecord[]>([]);
  const [localLoading, setLocalLoading] = useState(true);

  const loadLocalClips = useCallback(async () => {
    if (!user?.id) return;
    try {
      const clips = await listLocalClips(user.id);
      setLocalClips(clips.sort((a, b) => new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime()));
    } catch { /* ignore */ }
    setLocalLoading(false);
  }, [user?.id]);

  useEffect(() => {
    if (!isGuest) loadLocalClips();
    else setLocalLoading(false);
  }, [isGuest, loadLocalClips]);

  const { data: userClips, isLoading: userClipsLoading } = useListUserClips({
    query: { enabled: !isGuest, queryKey: getListUserClipsQueryKey() },
  });
  const { data: matchMomentGroups, isLoading: matchMomentsLoading } = useListClaimMatchClips({
    query: {
      enabled: !isGuest,
      queryKey: getListClaimMatchClipsQueryKey(),
    },
  });
  const userClipsById = useMemo(
    () => new Map((userClips ?? []).map((clip) => [clip.id, clip])),
    [userClips],
  );

  // The moments endpoint materializes accepted events into user_clips. Refresh
  // this list after that happens so a moment can open the real clip player
  // immediately instead of waiting for a full page reload.
  useEffect(() => {
    if (matchMomentGroups?.some((group) => group.clips.some((clip) => clip.userClipId))) {
      void queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
    }
  }, [matchMomentGroups, queryClient]);

  if (isGuest) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.4, ease: "easeOut" as const } }}
        className="flex-1 bg-background flex flex-col h-full overflow-hidden items-center justify-center p-6 text-center"
      >
        <motion.div
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1, transition: { type: "spring", stiffness: 280, damping: 18, delay: 0.1 } }}
          className="w-16 h-16 bg-muted rounded-full flex items-center justify-center mb-4"
        >
          <Bookmark className="w-8 h-8 text-muted-foreground" />
        </motion.div>
        <h2 className="text-xl font-bold mb-2">{t.myClips.signInTitle}</h2>
        <p className="text-muted-foreground mb-6">{t.myClips.signInDesc}</p>
        <Link href="/">
          <Button className="w-full max-w-[200px] bg-primary text-white">{t.myClips.signInButton}</Button>
        </Link>
      </motion.div>
    );
  }

  const savedCount = localClips.length;
  // Clips Replay cut from his match moments live only under Moments.
  const createdClips = (userClips ?? []).filter((clip) => !clip.isMatchMoment);
  const createdCount = createdClips.length;
  // Count what the tab shows: a moment whose clip he deleted is not listed.
  const matchMomentCount = saveSummary(matchMomentGroups, userClipsById, !userClipsLoading && !!userClips).total;

  return (
      <div className="my-clips-page flex flex-1 min-h-0 flex-col overflow-hidden bg-background">
      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.3, ease: "easeOut" as const } }}
        className="sticky top-0 z-10 shrink-0 bg-background px-4 pb-3 pt-4"
      >
        <h1 className="mb-4 px-0 font-display text-2xl font-bold text-foreground">{t.myClips.title}</h1>

        {/* Tabs — four fit a 360 px phone: icon + short label, count only when there is room */}
        <div className="-mx-1 flex rounded-full border border-border bg-card p-1" role="tablist">
          {([
            { key: "moments", label: t.myClips.tabMoments, icon: Sparkles, count: matchMomentCount },
            { key: "created", label: t.myClips.tabCreated, icon: Scissors, count: createdCount },
            { key: "reels", label: reelCopy.tabReels, icon: Film, count: 0 },
            { key: "saved", label: t.myClips.tabSaved, icon: Bookmark, count: savedCount },
          ] as const).map(({ key, label, icon: Icon, count }) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              data-testid={`tab-${key}`}
              className={`flex min-w-0 flex-1 items-center justify-center gap-1 rounded-full px-1 py-2.5 text-[13px] font-semibold transition-colors ${
                tab === key
                  ? "bg-primary text-primary-foreground shadow-[0_0_18px_hsl(var(--primary)/0.18)]"
                  : "text-muted-foreground"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="truncate">{label}</span>
              {count > 0 && (
                <span className={`hidden rounded-full px-1.5 py-0.5 text-[10px] min-[400px]:inline ${
                  tab === key ? "bg-black/10 text-primary-foreground" : "bg-muted text-muted-foreground"
                }`}>
                  {count}
                </span>
              )}
            </button>
          ))}
        </div>
      </motion.div>

      <div className="my-clips-scroll min-h-0 flex-1 overflow-y-auto no-scrollbar px-4 py-4 pb-28">
        <AnimatePresence mode="wait">
          {tab === "saved" ? (
            <motion.div
              key="saved"
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -10 }}
              transition={{ duration: 0.2 }}
            >
              <SavedTab
                clips={localClips}
                isLoading={localLoading}
                onPlay={(r) => setActiveClip(localToUserClip(r))}
                onDelete={async (clipId) => {
                  await deleteLocalClip(clipId);
                  loadLocalClips();
                }}
              />
            </motion.div>
          ) : tab === "created" ? (
            <motion.div
              key="created"
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 10 }}
              transition={{ duration: 0.2 }}
            >
              <CreatedTab
                clips={userClips ? createdClips : undefined}
                isLoading={userClipsLoading}
                onPlay={setActiveClip}
              />
            </motion.div>
          ) : tab === "reels" ? (
            <motion.div
              key="reels"
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 10 }}
              transition={{ duration: 0.2 }}
            >
              <ReelsTab clips={userClips} clipsLoading={userClipsLoading} matchCode={reelMatch} />
            </motion.div>
          ) : (
            <motion.div
              key="moments"
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 10 }}
              transition={{ duration: 0.2 }}
            >
              <MatchMomentsTab
                groups={matchMomentGroups}
                isLoading={matchMomentsLoading}
                userClips={userClips}
                userClipsLoaded={!userClipsLoading && !!userClips}
                userClipsById={userClipsById}
                onPlayClip={setActiveClip}
                onOpenMatch={(recordingId) => setLocation(`/find/${recordingId}`)}
                onReelMade={() => setTab("reels")}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Inline player overlay */}
      <AnimatePresence>
        {activeClip && (
          <UserClipPlayer
            clip={activeClip}
            onClose={() => setActiveClip(null)}
            onDownloaded={loadLocalClips}
          />
        )}
      </AnimatePresence>

    </div>
  );
}

export function MatchMomentsTab({
  groups,
  isLoading,
  userClips,
  userClipsLoaded,
  userClipsById,
  onPlayClip,
  onOpenMatch,
  onReelMade,
}: {
  groups: ClaimMatchClipGroup[] | undefined;
  isLoading: boolean;
  userClips: UserClip[] | undefined;
  userClipsLoaded: boolean;
  userClipsById: Map<number, UserClip>;
  onPlayClip: (clip: UserClip) => void;
  onOpenMatch: (recordingId: number) => void;
  onReelMade: () => void;
}) {
  const { t } = useTranslation();
  const copy = useMomentsCopy();
  // The swipe deck: every moment, or one match's. Then the reel builder with what he kept.
  const [picking, setPicking] = useState<{ recordingId: number | null } | null>(null);
  const [building, setBuilding] = useState<number[] | null>(null);
  const summary = useMemo(() => saveSummary(groups, userClipsById, userClipsLoaded), [groups, userClipsById, userClipsLoaded]);
  const deckAll = useMemo(() => buildMomentDeck(groups, userClipsById), [groups, userClipsById]);
  const deck = useMemo(
    () => (picking ? buildMomentDeck(groups, userClipsById, picking.recordingId) : []),
    // The deck is fixed while it is open: a refetch never reshuffles cards under a thumb.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [picking],
  );
  const usableClips = useMemo(() => (userClips ?? []).filter((c) => !c.isHidden), [userClips]);

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3">
        {[1, 2, 3].map((i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { delay: i * 0.08 } }}
            className="h-[132px] animate-pulse rounded-[18px] border border-border bg-card"
          />
        ))}
      </div>
    );
  }

  if (!groups || summary.total === 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.4, ease: "easeOut" as const } }}
        className="py-20 text-center"
      >
        <motion.div
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1, transition: { type: "spring", stiffness: 260, damping: 18, delay: 0.1 } }}
          className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-muted"
        >
          <Sparkles className="w-8 h-8 text-muted-foreground" />
        </motion.div>
        <p className="font-medium text-muted-foreground">{t.myClips.momentsEmpty}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t.myClips.momentsEmptyDesc}</p>
        {CLAIM_YOUR_MATCH_ENABLED && (
          <Link href="/claim/demo">
            <Button variant="outline" className="mt-6">{t.myClips.openMatch}</Button>
          </Link>
        )}
      </motion.div>
    );
  }

  const canPick = deckAll.length >= REEL_MIN_CLIPS;
  return (
    <div className="flex flex-col gap-5" data-testid="moments-tab">
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-turf/10 text-turf">
            <Sparkles className="h-5 w-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg font-bold text-text">{copy.title}</h2>
            <p className="mt-0.5 text-sm leading-5 text-muted-text">{copy.subtitle}</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs font-semibold" data-testid="moments-saved-summary">
          <span className="rounded-full bg-muted px-2.5 py-1 text-muted-text">{copy.count(summary.total)}</span>
          {summary.saving === 0 && summary.lost === 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-turf/10 px-2.5 py-1 text-turf"><CloudCheck className="h-3.5 w-3.5" aria-hidden />{copy.allSaved}</span>
          ) : summary.saving > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-muted-text"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />{copy.savingSome(summary.saving)}</span>
          ) : null}
          {summary.lost > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-muted-text" title={copy.lostHint}><AlertTriangle className="h-3.5 w-3.5" aria-hidden />{copy.lostSome(summary.lost)}</span>
          )}
        </div>
        <Button
          className="mt-4 w-full bg-primary text-primary-foreground hover:bg-primary/90"
          disabled={!canPick}
          onClick={() => setPicking((open) => open ?? { recordingId: null })}
          data-testid="button-pick-moments"
        >
          <Film className="h-4 w-4" aria-hidden />
          {copy.pick}
        </Button>
        <p className="mt-2 text-center text-xs text-muted-text">{canPick ? copy.pickHint : copy.needTwo}</p>
      </div>

      {groups.map((group) => {
        const moments = visibleMoments(group, userClipsById, userClipsLoaded);
        if (!moments.length) return null;
        const matchDeck = deckAll.filter((c) => c.recordingId === group.recordingId).length;
        return (
          <section key={group.recordingId} className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <button type="button" onClick={() => onOpenMatch(group.recordingId)} className="min-w-0 flex-1 text-start">
                <span className="block truncate text-sm font-bold text-foreground">{group.recordingLabel}</span>
                <span className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
                  <CalendarDays className="h-3 w-3" /> {group.date}
                  <span aria-hidden>·</span> {copy.count(moments.length)}
                </span>
              </button>
              {matchDeck >= REEL_MIN_CLIPS && (
                <button
                  type="button"
                  onClick={() => setPicking((open) => open ?? { recordingId: group.recordingId })}
                  className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-turf/50 px-3 text-xs font-bold text-turf"
                  data-testid={`button-pick-match-${group.recordingId}`}
                >
                  <Film className="h-3.5 w-3.5" aria-hidden />{copy.pickMatch}
                </button>
              )}
            </div>
            <div className="flex flex-col gap-2">
              {moments.map((clip) => {
                const userClip = clip.userClipId ? userClipsById.get(clip.userClipId) : undefined;
                const save = momentSave(userClip);
                return (
                  <button
                    type="button"
                    key={`${group.recordingId}-${clip.id}`}
                    onClick={() => {
                      if (userClip) onPlayClip(userClip);
                      else onOpenMatch(group.recordingId);
                    }}
                    className="group flex items-center gap-3 rounded-[18px] border border-border bg-card p-3 text-start transition-colors hover:border-primary/50"
                  >
                    <MomentIcon kind={clip.kind} />
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="block line-clamp-2 text-sm font-bold leading-tight text-foreground">{momentTitle(clip, copy.locale)}</span>
                      <span className="mt-1 flex items-center gap-2 text-[10px] font-medium text-muted-foreground">
                        <span className="uppercase tracking-[0.12em] rtl:tracking-normal">{copy.kinds[clip.kind] ?? copy.kindFallback}</span>
                        <span className="inline-flex items-center gap-1"><Clock3 className="h-3 w-3" /> {formatTime(clip.momentSeconds)}</span>
                      </span>
                    </span>
                    {save === "saved" ? (
                      <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold text-turf" title={copy.saved}>
                        <CloudCheck className="h-4 w-4" aria-hidden /><span className="sr-only min-[400px]:not-sr-only">{copy.saved}</span>
                      </span>
                    ) : save === "saving" ? (
                      <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold text-muted-foreground" title={copy.saving}>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden /><span className="sr-only">{copy.saving}</span>
                      </span>
                    ) : (
                      <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold text-muted-foreground" title={copy.lostHint}>
                        <AlertTriangle className="h-4 w-4" aria-hidden /><span className="sr-only">{copy.lost}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}

      {picking && (
        <MomentPicker
          deck={deck}
          onClose={() => setPicking(null)}
          onDone={(ids) => { setPicking(null); setBuilding(ids); }}
        />
      )}
      {building && (
        <ReelBuilder
          open
          onOpenChange={(next) => { if (!next) setBuilding(null); }}
          clips={usableClips}
          initialPicked={building}
          focusIds={new Set(building)}
          // Moments are all one shape unless he re-cut one; mixed shapes need the pick step to fix.
          initialStep={new Set(building.map((id) => usableClips.find((c) => c.id === id)?.aspectRatio ?? "16:9")).size > 1 ? "pick" : "details"}
          onCreated={onReelMade}
        />
      )}
    </div>
  );
}

/**
 * Moments you made (your goal, your shot, a take-on won, a long pass found)
 * stand out from the ones you were on the pitch for.
 */
const MOMENT_STYLE: Record<string, { icon: typeof Sparkles; tone: string }> = {
  "your-goal": { icon: Trophy, tone: "bg-[#D4FF4F]/20 text-[#D4FF4F]" },
  "your-shot": { icon: Target, tone: "bg-[#FF8A3D]/15 text-[#FF8A3D]" },
  dribble: { icon: Zap, tone: "bg-[#7B5CFF]/20 text-[#B7A6FF]" },
  "long-pass": { icon: Send, tone: "bg-[#2FD8C4]/15 text-[#2FD8C4]" },
  goal: { icon: Trophy, tone: "bg-primary/10 text-primary" },
};

function MomentIcon({ kind }: { kind: string }) {
  const style = MOMENT_STYLE[kind.toLowerCase()] ?? { icon: Sparkles, tone: "bg-primary/10 text-primary" };
  const Icon = style.icon;
  return (
    <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${style.tone}`}>
      <Icon className="h-4 w-4" />
    </span>
  );
}

function localToUserClip(r: LocalClipRecord): UserClip {
  return {
    id: r.clipId,
    title: r.title,
    startTime: r.startTime,
    endTime: r.endTime,
    cropPath: r.cropPath as unknown as UserClip["cropPath"],
    playbackUrl: r.playbackUrl,
    thumbnailUrl: localThumbnailUrl(r),
    createdAt: r.downloadedAt,
    aspectRatio: r.aspectRatio as UserClip["aspectRatio"],
  } as unknown as UserClip;
}

/* ------------------------------------------------------------------ */
/*  Saved tab — local IndexedDB clips (downloaded to device)           */
/* ------------------------------------------------------------------ */

function SavedTab({
  clips,
  isLoading,
  onPlay,
  onDelete,
}: {
  clips: LocalClipRecord[];
  isLoading: boolean;
  onPlay: (r: LocalClipRecord) => void;
  onDelete: (clipId: number) => void;
}) {
  const { t } = useTranslation();

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3">
        {[1, 2, 3, 4].map((i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { delay: i * 0.08 } }}
            className="h-[86px] animate-pulse rounded-[18px] border border-border bg-card"
          />
        ))}
      </div>
    );
  }

  if (clips.length === 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.4, ease: "easeOut" as const } }}
        className="py-20 text-center"
      >
        <motion.div
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1, transition: { type: "spring", stiffness: 260, damping: 18, delay: 0.1 } }}
          className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-muted"
        >
          <Download className="w-8 h-8 text-muted-foreground" />
        </motion.div>
        <p className="text-muted-foreground">{t.myClips.noClipsYet}</p>
        <p className="text-sm text-muted-foreground mt-1">{document.documentElement.lang === "ar" ? "المقاطع اللي بتنزّلها على هالتلفون بتلاقيها هون. المقاطع اللي بتقصّها تحت «قصّيتها»." : "Clips you download to this phone land here. Clips you cut are under Created."}</p>
        <Link href="/matches">
          <Button variant="ghost" className="mt-6 text-primary font-semibold">{t.myClips.goToWatch}</Button>
        </Link>
      </motion.div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {clips.map((record, i) => (
        <LocalClipCard key={record.clipId} record={record} index={i} onPlay={onPlay} onDelete={onDelete} />
      ))}
    </div>
  );
}

function LocalClipCard({
  record,
  index,
  onPlay,
  onDelete,
}: {
  record: LocalClipRecord;
  index: number;
  onPlay: (r: LocalClipRecord) => void;
  onDelete: (clipId: number) => void;
}) {
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [showDelete, setShowDelete] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let thumbnailObjectUrl: string | null = null;
    const sourceObjectUrl = createLocalBlobUrl(record);
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      video.removeEventListener("loadeddata", renderFrame);
      video.removeEventListener("error", handleError);
      video.removeAttribute("src");
      video.load();
      revokeLocalBlobUrl(sourceObjectUrl);
      if (thumbnailObjectUrl) URL.revokeObjectURL(thumbnailObjectUrl);
    };

    const handleError = () => {
      if (!cancelled) setThumbnailUrl(null);
    };

    const renderFrame = () => {
      if (cancelled || video.videoWidth <= 0 || video.videoHeight <= 0) return;
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const nextThumbnailUrl = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(nextThumbnailUrl);
          return;
        }
        thumbnailObjectUrl = nextThumbnailUrl;
        setThumbnailUrl(nextThumbnailUrl);
      }, "image/jpeg", 0.82);
    };

    video.addEventListener("loadeddata", renderFrame);
    video.addEventListener("error", handleError);
    video.src = sourceObjectUrl;
    video.load();

    return cleanup;
  }, [record]);

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.9, y: 16 }}
      animate={{
        opacity: 1, scale: 1, y: 0,
        transition: { delay: index * 0.07, duration: 0.4, ease: "easeOut" as const },
      }}
      whileTap={{ scale: 0.97 }}
      className="relative overflow-hidden rounded-[18px] border border-border bg-card"
    >
      <button
        onClick={() => onPlay(record)}
        className="flex w-full items-center gap-3 p-2 text-start"
      >
        <div className="group relative h-[70px] w-[112px] shrink-0 overflow-hidden rounded-xl">
          <div className="absolute inset-0 field-pattern bg-card" />

          {thumbnailUrl && (
            <img
              src={thumbnailUrl}
              alt={record.title}
              className="absolute inset-0 h-full w-full object-cover"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
            />
          )}

          <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
          <div className="absolute inset-0 group-hover:bg-white/5 transition-colors duration-200" />
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-black/45 text-white">
              <Play className="ms-0.5 h-3.5 w-3.5 fill-current" />
            </span>
          </div>

        </div>
        <div className="min-w-0 flex-1 pe-7">
          <h3 className="line-clamp-2 text-sm font-bold leading-tight text-foreground">{record.title}</h3>
          <p className="mt-1 text-[10px] text-muted-foreground">{new Date(record.downloadedAt).toLocaleDateString()}</p>
          <span className="mt-1 inline-flex rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
            Saved
          </span>
        </div>
      </button>

      {/* Delete button */}
      <button
        onClick={() => setShowDelete(true)}
        className="absolute end-2 top-1/2 z-10 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg bg-muted/80 transition-opacity active:opacity-70"
        title="Remove from saved"
      >
        <Trash2 className="h-3 w-3 text-muted-foreground" />
      </button>

      {/* Delete confirmation */}
      <AnimatePresence>
        {showDelete && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-xl bg-black/80"
          >
            <p className="text-white text-xs font-semibold text-center px-2">Remove from saved?</p>
            <div className="flex gap-2">
              <button
                onClick={() => setShowDelete(false)}
                className="px-3 py-1.5 rounded-lg bg-white/20 text-white text-xs font-medium"
              >Cancel</button>
              <button
                onClick={() => { setShowDelete(false); onDelete(record.clipId); }}
                className="px-3 py-1.5 rounded-lg bg-violet text-text text-xs font-semibold"
              >Remove</button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/* ------------------------------------------------------------------ */
/*  Created tab                                                         */
/* ------------------------------------------------------------------ */

function CreatedTab({
  clips,
  isLoading,
  onPlay,
}: {
  clips: UserClip[] | undefined;
  isLoading: boolean;
  onPlay: (clip: UserClip) => void;
}) {
  const { t } = useTranslation();

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3">
        {[1, 2, 3, 4].map((i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { delay: i * 0.08 } }}
            className="h-[86px] animate-pulse rounded-[18px] border border-border bg-card"
          />
        ))}
      </div>
    );
  }

  if (!clips || clips.length === 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.4, ease: "easeOut" as const } }}
        className="py-20 text-center"
      >
        <motion.div
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1, transition: { type: "spring", stiffness: 260, damping: 18, delay: 0.1 } }}
          className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-muted"
        >
          <Scissors className="w-8 h-8 text-muted-foreground" />
        </motion.div>
        <p className="text-muted-foreground font-medium">{t.myClips.noCreatedYet}</p>
        <p className="text-sm text-muted-foreground mt-1">{t.myClips.noCreatedDesc}</p>
        <Link href="/fields">
          <Button variant="outline" className="mt-6">{t.myClips.goToFields}</Button>
        </Link>
      </motion.div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {clips.map((clip, i) => (
        <UserClipCard key={clip.id} clip={clip} index={i} onPlay={onPlay} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Individual clip card in Created grid                               */
/* ------------------------------------------------------------------ */

function UserClipCard({
  clip,
  index,
  onPlay,
}: {
  clip: UserClip;
  index: number;
  onPlay: (clip: UserClip) => void;
}) {
  const { toast } = useToast();
  const { t } = useTranslation();
  const matchCopy = useMatchCopy();
  const safetyCopy = useSafetyCopy();
  const queryClient = useQueryClient();
  const deleteUserClip = useDeleteUserClip();
  const updateUserClip = useUpdateUserClip();
  const [showDelete, setShowDelete] = useState(false);
  const [portfolioVisible, setPortfolioVisible] = useState(clip.showInPortfolio);
  const [portfolioDialog, setPortfolioDialog] = useState<"share" | "unshare" | null>(null);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const [liveProgress, setLiveProgress] = useState({
    liveClipStatus: clip.liveClipStatus ?? null,
    liveClipError: clip.liveClipError ?? null,
    liveClipPartial: clip.liveClipPartial ?? false,
    exportStatus: clip.exportStatus ?? null,
  });
  const partialReadyInvalidatedRef = useRef(clip.liveClipStatus === "ready" && clip.liveClipPartial);

  const isPrivate = clip.visibility === "private";
  const needsPublicConsent = clip.visibility !== "public";
  const isLiveClip = Boolean(clip.matchCode);
  const canPlay = !isLiveClip || Boolean(clip.playbackUrl);
  const shouldPollLiveStatus = isLiveClip && (
    (liveProgress.liveClipStatus !== "ready" && liveProgress.liveClipStatus !== "failed")
    || (liveProgress.liveClipStatus === "ready" && liveProgress.exportStatus !== "done" && liveProgress.exportStatus !== "error")
  );

  useEffect(() => {
    setPortfolioVisible(clip.showInPortfolio);
  }, [clip.showInPortfolio]);

  useEffect(() => {
    setLiveProgress({
      liveClipStatus: clip.liveClipStatus ?? null,
      liveClipError: clip.liveClipError ?? null,
      liveClipPartial: clip.liveClipPartial ?? false,
      exportStatus: clip.exportStatus ?? null,
    });
    if (clip.liveClipStatus === "ready" && clip.liveClipPartial) {
      partialReadyInvalidatedRef.current = true;
    }
  }, [clip.exportStatus, clip.id, clip.liveClipError, clip.liveClipPartial, clip.liveClipStatus]);

  useEffect(() => {
    if (!clip.matchCode || !shouldPollLiveStatus) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      if (cancelled) return;
      try {
        const response = await fetch(
          `/api/matches/${encodeURIComponent(clip.matchCode!)}/live-clips/${clip.id}/status`,
          { credentials: "include" },
        );
        if (response.ok) {
          const result = await response.json() as {
            liveClipStatus: string | null;
            liveClipError: string | null;
            liveClipPartial: boolean;
            exportStatus: string | null;
          };
          if (cancelled) return;
          setLiveProgress(result);
          if (
            result.liveClipStatus === "ready"
            && result.liveClipPartial
            && !partialReadyInvalidatedRef.current
          ) {
            partialReadyInvalidatedRef.current = true;
            void queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
          }
          const captureFailed = result.liveClipStatus === "failed";
          const processingFinished = result.liveClipStatus === "ready"
            && (result.exportStatus === "done" || result.exportStatus === "error");
          if (captureFailed || processingFinished) {
            void queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
            return;
          }
        }
      } catch {
        // Keep the last known state and retry after a temporary network issue.
      }
      if (!cancelled) timer = window.setTimeout(poll, 5_000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [clip.id, clip.matchCode, queryClient, shouldPollLiveStatus]);

  const liveStatusText = !isLiveClip
    ? null
    : liveProgress.liveClipStatus === "failed"
      ? t.myClips.liveCaptureFailed
      : liveProgress.liveClipStatus !== "ready"
        ? t.myClips.liveCaptureProcessing
        : liveProgress.exportStatus === "pending"
          ? t.myClips.liveExportProcessing
          : liveProgress.exportStatus === "error"
            ? t.myClips.liveExportFailed
            : t.myClips.liveClipReady;
  const clipTitle = formatClipTitle(clip.title, matchCopy.locale, Date.now(), matchCopy);

  const handleDelete = async () => {
    try {
      await deleteUserClip.mutateAsync({ id: clip.id });
      queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
    } catch {
      toast({ title: "Failed to delete clip", variant: "destructive" });
    }
  };

  const handlePortfolioToggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const next = !portfolioVisible;
    setPortfolioDialog(next ? "share" : "unshare");
  };

  const confirmPortfolioChange = async () => {
    const next = portfolioDialog === "share";
    if (portfolioDialog === null) return;
    setPortfolioVisible(next);
    try {
      await updateUserClip.mutateAsync({
        id: clip.id,
        data: next ? { showInPortfolio: true, visibility: "public" } : { showInPortfolio: false },
      });
      queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
      setPortfolioDialog(null);
    } catch {
      setPortfolioVisible(!next);
      toast({ title: t.myClips.portfolioToggleFailed, variant: "destructive" });
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.9, y: 16 }}
      animate={{
        opacity: 1, scale: 1, y: 0,
        transition: { delay: index * 0.07, duration: 0.4, ease: "easeOut" as const },
      }}
      whileTap={{ scale: 0.95 }}
      onClick={() => { if (canPlay) onPlay(clip); }}
      aria-disabled={!canPlay}
      className={cn("group relative overflow-hidden rounded-2xl border border-line bg-surface shadow-sm", canPlay ? "cursor-pointer" : "cursor-default")}
    >
      <div className="flex items-center gap-[14px] p-3">
        <div className="relative h-[84px] w-[132px] shrink-0 overflow-hidden rounded-xl bg-raised">
        {clip.thumbnailUrl && !thumbnailFailed ? (
          <img
            src={clip.thumbnailUrl}
            alt={clip.title}
            className="absolute inset-0 h-full w-full object-cover"
            onError={() => setThumbnailFailed(true)}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center bg-raised">
            <span aria-hidden className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 bg-violet/25" />
            <span aria-hidden className="relative z-[1] h-[54px] w-[54px] shrink-0 rounded-full border-2 border-violet/55 bg-raised" />
          </div>
        )}

        <div className="absolute inset-0 z-[1] transition-colors duration-200 group-hover:bg-white/5" />
        <div className="absolute inset-0 z-10 flex items-center justify-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-violet text-text shadow-[0_4px_14px_rgba(11,15,26,0.45)]">
            <Play className="ms-0.5 h-3.5 w-3.5 fill-current" />
          </span>
        </div>
        {/* Live clip status remains visible until the captured source can play. */}
        {!clip.playbackUrl && (
          <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 bg-black/70">
            <span className="text-[10px] font-bold uppercase tracking-wider text-white/80">
              {isLiveClip ? liveStatusText : "Live recording"}
            </span>
            <span className="px-3 text-center text-[9px] text-white/60">
              {isLiveClip ? liveProgress.liveClipError || t.myClips.livePlaybackPending : "Playback available once the recording uploads"}
            </span>
          </div>
        )}
        </div>

        <div className="min-w-0 flex-1 text-start">
          <h3 className="line-clamp-2 font-display text-[17px] font-extrabold leading-[1.3] text-text">{clipTitle.dayLabel}</h3>
          {(clipTitle.time || clipTitle.pitch) && (
            <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-sm font-medium text-muted-text">
              {clipTitle.time && <span dir="ltr" className="font-display text-base font-semibold text-text">{clipTitle.time}</span>}
              {clipTitle.time && clipTitle.pitch && <span aria-hidden>·</span>}
              {clipTitle.pitch && <span dir="auto" className="font-display text-[15px] font-semibold text-text">{clipTitle.pitch}</span>}
            </p>
          )}
        {clip.isHidden && (
          <p
            role="status"
            data-testid={`status-hidden-clip-${clip.id}`}
            className="mt-2 rounded-lg border border-amber-400/50 bg-amber-500/10 px-2 py-1.5 text-[10px] font-medium text-amber-800 dark:text-amber-200"
          >
            {hiddenClipNoticeText(clip.hiddenReason, safetyCopy.locale)}
          </p>
        )}
        {isLiveClip && (
        <p className={cn("mt-1 text-[10px] font-semibold", liveProgress.liveClipStatus === "failed" || liveProgress.exportStatus === "error" ? "text-live" : "text-muted-text")}>
            {liveStatusText}
            {(liveProgress.liveClipError || (liveProgress.exportStatus === "error" && liveProgress.liveClipStatus === "ready")) && (
              <span className="block truncate font-normal">{liveProgress.liveClipError || t.myClips.liveExportFailed}</span>
            )}
          </p>
        )}
        {isLiveClip && liveProgress.liveClipPartial && liveProgress.liveClipStatus === "ready" && (
          <p
            role="status"
            data-testid={`status-live-clip-partial-${clip.id}`}
            className="mt-2 rounded-lg border border-amber-400/50 bg-amber-500/10 px-2 py-1.5 text-[10px] font-medium text-amber-800 dark:text-amber-200"
          >
            {LIVE_CLIP_PARTIAL_NOTICE}
          </p>
        )}
      </div>
      </div>

      <div className="flex items-center border-t border-line">
        <button
          type="button"
          role="switch"
          onClick={handlePortfolioToggle}
          disabled={updateUserClip.isPending}
          aria-pressed={portfolioVisible}
          aria-checked={portfolioVisible}
          aria-label={t.myClips.onMyPage}
          title={t.myClips.showInPortfolioDesc}
          className="flex min-h-14 min-w-0 flex-1 items-center justify-between gap-3 border-0 bg-transparent px-[14px] text-start disabled:cursor-wait"
        >
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-[15px] font-bold text-text">{t.myClips.onMyPage}</span>
            <span className={cn("text-[13px] font-medium", portfolioVisible ? "text-turf" : "text-muted-text")}>
              {portfolioVisible
                ? t.myClips.shownToEveryoneOnPage
                : isPrivate ? t.myClips.privateOnlyYou : t.myClips.notOnMyPage}
            </span>
          </span>
          <span aria-hidden="true" className={cn("flex h-[30px] w-[50px] flex-none items-center rounded-full p-[3px] transition-colors", portfolioVisible ? "justify-end bg-turf" : "justify-start bg-line")}>
            <span className={cn("h-6 w-6 rounded-full transition-colors", portfolioVisible ? "bg-void" : "bg-muted-text")} />
          </span>
        </button>
        <span aria-hidden="true" className="h-7 w-px bg-line" />
        <button
          type="button"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDelete(true); }}
          className="flex h-14 w-14 flex-none items-center justify-center border-0 bg-transparent text-muted-text transition-colors hover:text-text active:opacity-70"
          aria-label="Delete clip"
        >
          <Trash2 className="h-[19px] w-[19px]" />
        </button>
      </div>

      {/* Delete confirmation overlay */}
      <AnimatePresence>
        {showDelete && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-xl bg-black/80"
          >
            <p className="text-white text-xs font-semibold text-center px-2">Delete clip?</p>
            <div className="flex gap-2">
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDelete(false); }}
                className="px-3 py-1.5 rounded-lg bg-white/20 text-white text-xs font-medium"
              >Cancel</button>
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowDelete(false); handleDelete(); }}
                className="px-3 py-1.5 rounded-lg bg-violet text-text text-xs font-semibold"
              >Delete</button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {portfolioDialog !== null && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-30 flex items-center justify-center bg-black/80 p-4"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={`portfolio-dialog-title-${clip.id}`}
            onClick={(event) => event.stopPropagation()}
          >
            <motion.div
              initial={{ scale: 0.96, y: 8 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.96, y: 8 }}
              className="w-full max-w-sm rounded-2xl border border-border bg-background p-5 shadow-2xl"
            >
              <h2 id={`portfolio-dialog-title-${clip.id}`} className="text-sm font-bold text-foreground">
                {portfolioDialog === "share" ? t.myClips.shareToPortfolioTitle : t.myClips.removeFromPortfolioTitle}
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {portfolioDialog === "share"
                  ? (needsPublicConsent ? t.myClips.sharePrivateToPortfolioDesc : t.myClips.shareToPortfolioDesc)
                  : t.myClips.removeFromPortfolioDesc}
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={updateUserClip.isPending}
                  onClick={() => setPortfolioDialog(null)}
                  className="rounded-lg bg-muted px-3 py-2 text-xs font-medium text-foreground disabled:opacity-50"
                >
                  {portfolioDialog === "unshare" ? t.myClips.keepShared : t.myClips.cancel}
                </button>
                <button
                  type="button"
                  disabled={updateUserClip.isPending}
                  onClick={() => void confirmPortfolioChange()}
                  className={cn(
                    "rounded-lg px-3 py-2 text-xs font-semibold text-white disabled:opacity-50",
                    portfolioDialog === "unshare" ? "bg-destructive" : "bg-primary",
                  )}
                >
                  {portfolioDialog === "share" ? t.myClips.shareToPortfolio : t.myClips.removeFromPortfolio}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

    </motion.div>
  );
}
