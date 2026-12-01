import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { usePinchZoom } from "@/hooks/use-pinch-zoom";
import { useLocation, useRoute } from "wouter";
import Hls from "hls.js";
import { capPlaybackQuality } from "../lib/hlsQuality";
import {
  isStorageFallbackRemembered,
  isStorageMirrorPlaylistAvailable,
  StorageFallbackRecovery,
  storageMirrorCandidateForUrl,
  supportsHevcPlayback,
} from "@/lib/recordingPlayback";
import { useGetClip, useToggleLike, useSaveClip, useUnsaveClip, getGetClipQueryKey, getListSavedClipsQueryKey, getListClipsQueryKey, getGetFeedQueryKey, getGetAccountStatsQueryKey, Clip, FeedClip } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Heart, Share, Bookmark, ChevronLeft, ChevronRight, Volume2, VolumeX } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { useTranslation } from "@/i18n";
import {
  DEFAULT_SRC_ASPECT,
  OUT_ASPECT,
  applyFrameToVideo,
  frameToVideoStyle,
  interpolateFrame,
  normalizePath,
} from "@/lib/cropFrame";

/** How long to wait for the branding intro to actually start before skipping it. */
const INTRO_START_TIMEOUT_MS = 4000;

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function Player() {
  const [, params] = useRoute("/player/:id");
  const clipId = parseInt(params?.id || "0", 10);

  const { data: clip, isLoading } = useGetClip(clipId, { query: { enabled: !!clipId, queryKey: getGetClipQueryKey(clipId) } });

  const { t } = useTranslation();

  if (isLoading) {
    return <div className="flex-1 bg-black flex items-center justify-center text-white h-[100dvh]">{t.player.loading}</div>;
  }

  if (!clip) {
    return <div className="flex-1 bg-black flex items-center justify-center text-white h-[100dvh]">{t.player.notFound}</div>;
  }

  return <PlayerScreen clip={clip} />;
}

function PlayerScreen({ clip }: { clip: Clip }) {
  const queryClient = useQueryClient();
  const { isGuest } = useAuth();
  const { toast } = useToast();
  const [, setLocation] = useLocation();

  const [isMuted, setIsMuted] = useState(true);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  /**
   * Auto-detected highlight clips are always 16:9. Legacy keyframes are
   * rewritten to zoom-1 frames so they centre-crop rather than stretch.
   */
  const framePath = useMemo(
    () => normalizePath(clip.cropPath ?? [], DEFAULT_SRC_ASPECT, OUT_ASPECT["16:9"]),
    [clip.cropPath]
  );
  const hlsRef = useRef<Hls | null>(null);
  const seekDraggingRef = useRef(false);
  const zoomRef = useRef<HTMLDivElement>(null);
  const { isZoomed } = usePinchZoom(zoomRef);

  const clipStartSec = useRef<number>(0);
  const clipEndSec = useRef<number>(Infinity);
  /**
   * The clip's window inside the source recording, mirrored into state so the
   * seek bar can render against it.
   *
   * The bar used to be scaled to the whole source: a 12-second highlight cut
   * from a one-hour archive showed "33:07 / 59:58" with a thumb that barely
   * moved, and dragging left of the clip start played unrelated footage with no
   * way back, because handleTimeUpdate only clamped the upper bound.
   */
  const [clipWindow, setClipWindow] = useState({ start: 0, end: 0 });
  const durationRef = useRef<number>(0);

  const toggleLikeMutation = useToggleLike();
  const saveClipMutation = useSaveClip();
  const unsaveClipMutation = useUnsaveClip();

  /**
   * Two-phase playback: play the academy's branding intro (if this clip has
   * one) to completion, then fall through to the clip itself. Reset whenever
   * the clip identity changes — PlayerScreen isn't remounted on navigation
   * between clips, so a plain useState initializer would only apply once.
   */
  const [phase, setPhase] = useState<"intro" | "main">(clip.introVideoUrl ? "intro" : "main");
  useEffect(() => {
    setPhase(clip.introVideoUrl ? "intro" : "main");
  }, [clip.id, clip.introVideoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || phase !== "intro" || !clip.introVideoUrl) return;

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
  }, [phase, clip.id, clip.introVideoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || phase !== "main") return;

    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
    video.pause();
    video.removeAttribute("src");
    video.load();

    // No stock-footage fallback: playing an unrelated demo stream under this
    // clip's trim and crop misrepresents it as the user's own recording.
    const src = clip.bunnyPlaybackUrl ?? clip.videoUrl;
    if (!src) return;

    let didSeek = false;
    let disposed = false;
    let activeUsesStorage = false;
    let resumePosition: number | null = null;
    let fallbackRecovery: StorageFallbackRecovery | null = null;
    let pendingFallbackSnapshot: { currentTime: number; paused: boolean; playbackRate: number } | null = null;
    function seekToStartAndPlay() {
      if (!video || didSeek) return;
      const dur = video.duration || 0;
      if (!(dur > 0 && isFinite(dur))) return;
      didSeek = true;
      durationRef.current = dur;
      setDuration(dur);
      clipStartSec.current = isFinite(clip.startTime) ? clip.startTime * dur : 0;
      clipEndSec.current = isFinite(clip.endTime) ? clip.endTime * dur : dur;
      setClipWindow({ start: clipStartSec.current, end: clipEndSec.current });
      video.currentTime = resumePosition ?? clipStartSec.current;
      resumePosition = null;
      if (pendingFallbackSnapshot) {
        video.playbackRate = pendingFallbackSnapshot.playbackRate;
        if (pendingFallbackSnapshot.paused) {
          video.pause();
          setIsPlaying(false);
        } else {
          video.play().then(() => setIsPlaying(true)).catch(() => {});
        }
        pendingFallbackSnapshot = null;
      } else {
        video.play().then(() => setIsPlaying(true)).catch(() => {});
      }
    }
    function loadActualSource(sourceUrl: string, usingStorage: boolean) {
      if (disposed) return;
      activeUsesStorage = usingStorage;
      fallbackRecovery?.dispose();
      fallbackRecovery = null;
      if (usingStorage) {
        const candidate = storageMirrorCandidateForUrl(src);
        if (candidate) {
          fallbackRecovery = new StorageFallbackRecovery(video!, candidate, (snapshot) => {
            pendingFallbackSnapshot = snapshot;
            resumePosition = snapshot.currentTime;
            didSeek = false;
            console.info("[RecordingPlayback] Source selected", { videoId: candidate.videoId ?? undefined, source: "Bunny Stream (fallback)" });
            loadActualSource(src!, false);
          });
        }
      }
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      video!.pause();
      video!.removeAttribute("src");
      video!.load();
      if (sourceUrl.includes(".m3u8")) {
        if (Hls.isSupported()) {
          const hls = new Hls({ enableWorker: false });
          if (usingStorage) fallbackRecovery?.setRecoveryCallback(() => hls.recoverMediaError());
          capPlaybackQuality(hls);
          hlsRef.current = hls;
          hls.loadSource(sourceUrl);
          hls.attachMedia(video!);
          hls.on(Hls.Events.MANIFEST_PARSED, seekToStartAndPlay);
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return;
            if (activeUsesStorage) {
              fallbackRecovery?.handleFatal(data, () => hls.recoverMediaError());
              return;
            }
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                hls.startLoad();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                hls.recoverMediaError();
                break;
              default:
                hls.destroy();
                if (hlsRef.current === hls) hlsRef.current = null;
                video!.dispatchEvent(new Event("error"));
            }
          });
        } else if (video!.canPlayType("application/vnd.apple.mpegurl")) {
          video!.src = sourceUrl;
        }
      } else {
        video!.src = sourceUrl;
      }
    }
    const onVideoError = () => {
      if (!activeUsesStorage) return;
      fallbackRecovery?.handleFatal(video!.error);
    };

    function handleLoadedMetadata() {
      if (!video) return;
      durationRef.current = video.duration || 0;
      setDuration(durationRef.current);
      clipStartSec.current = isFinite(clip.startTime) ? clip.startTime * durationRef.current : 0;
      clipEndSec.current = isFinite(clip.endTime) ? clip.endTime * durationRef.current : durationRef.current;
      setClipWindow({ start: clipStartSec.current, end: clipEndSec.current });
      if (framePath.length > 0) applyFrameToVideo(video, interpolateFrame(framePath, 0));
      seekToStartAndPlay();
    }

    function handleTimeUpdate() {
      if (!video || !durationRef.current) return;
      // Clamp BOTH ends: without the lower bound a drag before the clip start
      // left the viewer watching earlier, unrelated footage indefinitely.
      if (video.currentTime >= clipEndSec.current || video.currentTime < clipStartSec.current - 0.25) {
        video.currentTime = clipStartSec.current;
      }
      if (!seekDraggingRef.current) {
        setCurrentTime(video.currentTime);
      }
      if (framePath.length > 0) {
        const clipDuration = clipEndSec.current - clipStartSec.current;
        const t = clipDuration > 0
          ? (video.currentTime - clipStartSec.current) / clipDuration
          : 0;
        applyFrameToVideo(video, interpolateFrame(framePath, Math.max(0, Math.min(1, t))));
      }
    }

    video.addEventListener("loadedmetadata", handleLoadedMetadata);
    video.addEventListener("durationchange", seekToStartAndPlay);
    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("error", onVideoError);
    const candidate = storageMirrorCandidateForUrl(src);
    if (candidate && !isStorageFallbackRemembered(candidate) && supportsHevcPlayback(video)) {
      void isStorageMirrorPlaylistAvailable(candidate).then((available) => {
        if (disposed) return;
        console.info("[RecordingPlayback] Source selected", {
          videoId: candidate.videoId ?? undefined,
          source: available ? "Storage original (HEVC)" : "Bunny Stream",
        });
        loadActualSource(available ? candidate.url : src, available);
      });
    } else {
      if (candidate) console.info("[RecordingPlayback] Source selected", { source: "Bunny Stream" });
      loadActualSource(src, false);
    }

    return () => {
      disposed = true;
      fallbackRecovery?.dispose();
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      video.removeEventListener("loadedmetadata", handleLoadedMetadata);
      video.removeEventListener("durationchange", seekToStartAndPlay);
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("error", onVideoError);
      video.style.transform = "";
    };
  }, [phase, clip.id, clip.bunnyPlaybackUrl, clip.videoUrl, clip.startTime, clip.endTime, framePath]);

  const { t } = useTranslation();

  const handleToggleLike = () => {
    if (isGuest) {
      toast({ title: t.player.signInToLike, description: t.player.signInToLikeDesc });
      return;
    }
    toggleLikeMutation.mutate(
      { id: clip.id },
      {
        onSuccess: (data) => {
          queryClient.setQueryData(getGetClipQueryKey(clip.id), (old: Clip | undefined) =>
            old ? { ...old, isLiked: data.liked, likeCount: data.likeCount } : old
          );
          queryClient.setQueryData(getGetFeedQueryKey(), (old: FeedClip[] | undefined) =>
            old?.map((c) => c.id === clip.id ? { ...c, isLiked: data.liked, likeCount: data.likeCount } : c)
          );
          queryClient.invalidateQueries({ queryKey: getListClipsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
        }
      }
    );
  };

  const handleToggleSave = () => {
    if (isGuest) {
      toast({ title: t.player.signInToSave, description: t.player.signInToSaveDesc });
      return;
    }

    if (clip.isSaved) {
      unsaveClipMutation.mutate(
        { clipId: clip.id },
        {
          onSuccess: () => {
            queryClient.setQueryData(getGetClipQueryKey(clip.id), (old: Clip | undefined) =>
              old ? { ...old, isSaved: false } : old
            );
            queryClient.invalidateQueries({ queryKey: getListSavedClipsQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
          }
        }
      );
    } else {
      saveClipMutation.mutate(
        { clipId: clip.id },
        {
          onSuccess: () => {
            queryClient.setQueryData(getGetClipQueryKey(clip.id), (old: Clip | undefined) =>
              old ? { ...old, isSaved: true } : old
            );
            queryClient.invalidateQueries({ queryKey: getListSavedClipsQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetAccountStatsQueryKey() });
            toast({ title: t.player.savedToMyClips, className: "bg-primary text-white border-none" });
          }
        }
      );
    }
  };

  const toggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (videoRef.current) {
      videoRef.current.muted = !isMuted;
      setIsMuted(!isMuted);
    }
  };

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (isPlaying) {
      videoRef.current.pause();
      setIsPlaying(false);
    } else {
      videoRef.current.play().then(() => setIsPlaying(true)).catch(() => {});
    }
  };

  const handleSeekStart = useCallback(() => {
    seekDraggingRef.current = true;
  }, []);

  const handleSeekMove = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setCurrentTime(val);
  }, []);

  const handleSeekEnd = useCallback((e: React.MouseEvent<HTMLInputElement> | React.TouchEvent<HTMLInputElement>) => {
    const target = e.currentTarget;
    const val = parseFloat(target.value);
    if (videoRef.current) {
      videoRef.current.currentTime = val;
    }
    seekDraggingRef.current = false;
  }, []);

  // Everything the seek bar shows is relative to the clip, not the source.
  const clipLength = Math.max(0, clipWindow.end - clipWindow.start);
  const clipElapsed = Math.max(0, Math.min(clipLength, currentTime - clipWindow.start));
  const progress = clipLength > 0 ? (clipElapsed / clipLength) * 100 : 0;

  return (
    <div className="relative w-full h-[100dvh] bg-black overflow-hidden" onClick={isZoomed ? undefined : togglePlay}>
      <div className="absolute inset-0 field-pattern opacity-30" />

      <div ref={zoomRef} className="absolute inset-0">
        {/* 16:9 container with a black backdrop so uncovered frame area
            renders as a real black bar, matching the export. */}
        <div className="absolute inset-0 flex items-center justify-center bg-black">
          <div className="relative w-full aspect-video overflow-hidden bg-black">
            <video
              ref={videoRef}
              className="pointer-events-none"
              style={frameToVideoStyle(interpolateFrame(framePath, 0))}
              playsInline
              loop
              muted={isMuted}
            />
          </div>
        </div>
      </div>

      <div className="absolute inset-0 bg-gradient-to-b from-black/50 via-transparent to-black/90 pointer-events-none" />

      {/* Top Nav */}
      <div className="absolute top-safe pt-4 px-4 w-full flex justify-between items-start pointer-events-auto z-10">
        {/*
          Was <Link href="~">: wouter resolves "~" to the empty string and
          history.pushState(..., "") keeps the current URL, so the chevron did
          nothing. The tab bar is hidden on /player/*, which strands installed
          PWA users on the clip. Go back in history, falling back to the feed.
        */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (window.history.length > 1) window.history.back();
            else setLocation("/home");
          }}
          aria-label="Back"
          className="w-10 h-10 bg-black/40 rounded-full flex items-center justify-center text-white backdrop-blur-md"
        >
          <ChevronLeft className="w-6 h-6 ms-[-2px] rtl:hidden" />
          <ChevronRight className="w-6 h-6 me-[-2px] ltr:hidden" />
        </button>
        <button
          onClick={toggleMute}
          className="w-10 h-10 bg-black/40 rounded-full flex items-center justify-center text-white backdrop-blur-md"
        >
          {isMuted ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
        </button>
      </div>

      {/* Bottom Info & Action Bar */}
      <div className="absolute bottom-safe w-full px-6 pb-6 pointer-events-auto z-10">
        <div className="mb-2">
          <div className="bg-primary text-white text-[10px] font-bold px-2 py-0.5 rounded uppercase inline-block mb-2 shadow-sm">
            {clip.momentLabel}
          </div>
          <h2 className="text-2xl font-bold text-white mb-1 shadow-black drop-shadow-md">{clip.fieldName || t.player.localPitch}</h2>
          <p className="text-white/80 text-sm shadow-black drop-shadow-md">{clip.court || t.player.court1} • {clip.date || t.player.recent}</p>
        </div>

        {/* Seek Bar */}
        <div className="mb-4 select-none" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-3">
            <span className="text-xs text-white/80 font-semibold tabular-nums min-w-[38px]">
              {formatTime(clipElapsed)}
            </span>
            <div className="flex-1 relative h-8 flex items-center">
              {/* Track background */}
              <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-2 bg-white/25 rounded-full" />
              {/* Filled progress */}
              <div
                className="absolute left-0 top-1/2 -translate-y-1/2 h-2 bg-primary rounded-full pointer-events-none"
                style={{ width: `${progress}%` }}
              />
              {/* Thumb at progress end */}
              <div
                className="absolute top-1/2 -translate-y-1/2 w-5 h-5 bg-white rounded-full shadow-lg ring-2 ring-white/30 pointer-events-none transition-transform"
                style={{ left: `${progress}%`, transform: `translate(-50%, -50%)` }}
              />
              <input
                type="range"
                min={clipWindow.start}
                max={clipWindow.end || clipWindow.start + 1}
                step={0.05}
                value={Math.min(Math.max(currentTime, clipWindow.start), clipWindow.end || clipWindow.start + 1)}
                onMouseDown={handleSeekStart}
                onTouchStart={handleSeekStart}
                onChange={handleSeekMove}
                onMouseUp={handleSeekEnd}
                onTouchEnd={handleSeekEnd}
                className="w-full h-full appearance-none cursor-pointer relative z-10 opacity-0"
              />
            </div>
            <span className="text-xs text-white/80 font-semibold tabular-nums min-w-[38px] text-right">
              {formatTime(clipLength)}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={handleToggleLike}
            className="flex-1 bg-white/10 hover:bg-white/20 border border-white/20 backdrop-blur-md rounded-xl py-3.5 flex items-center justify-center gap-2 transition-colors active:scale-95"
          >
            <Heart className={cn("w-5 h-5", clip.isLiked ? "fill-destructive text-destructive" : "text-white")} />
            <span className="text-white font-semibold text-sm">{clip.likeCount}</span>
          </button>

          <button
            onClick={handleToggleSave}
            className={cn(
              "flex-[2] rounded-xl py-3.5 flex items-center justify-center gap-2 transition-colors font-semibold text-sm active:scale-95",
              clip.isSaved
                ? "bg-primary text-white border-primary"
                : "bg-white/10 text-white border border-white/20 backdrop-blur-md hover:bg-white/20"
            )}
          >
            <Bookmark className={cn("w-5 h-5", clip.isSaved ? "fill-white" : "")} />
            {clip.isSaved ? t.player.saved : t.player.saveToMyClips}
          </button>

          <button
            type="button"
            aria-label="Share"
            onClick={() => {
              const url = window.location.href;
              const title = "Replay";
              if (typeof navigator.share === "function") {
                void navigator.share({ title, url }).catch(() => undefined);
              } else {
                void navigator.clipboard.writeText(url).catch(() => undefined);
                window.open(`https://wa.me/?text=${encodeURIComponent(`${title} ${url}`)}`, "_blank", "noopener");
              }
            }}
            className="flex-1 bg-white/10 hover:bg-white/20 border border-white/20 backdrop-blur-md rounded-xl py-3.5 flex items-center justify-center gap-2 transition-colors active:scale-95"
          >
            <Share className="w-5 h-5 text-white" />
          </button>
        </div>
      </div>
    </div>
  );
}
