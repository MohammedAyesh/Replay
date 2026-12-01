import { useEffect, useRef, useState, type RefObject } from "react";
import Hls from "hls.js";
import { configureStorageRecordingHls } from "@/lib/hlsQuality";
import {
  isStorageMirrorPlaylistAvailable,
  reloadStorageHlsAt,
  StorageFallbackRecovery,
  storageMirrorCandidateForUrl,
  storagePlaybackMessage,
} from "@/lib/recordingPlayback";

/**
 * Play the Storage master for a recording and seek to `startAt` once playable.
 */
export function useCoachVideo(videoRef: RefObject<HTMLVideoElement | null>, videoUrl: string | null, startAt: number): { error: string; ready: boolean } {
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const startRef = useRef(startAt);
  startRef.current = startAt;

  useEffect(() => {
    const video = videoRef.current;
    setError("");
    setReady(false);
    if (!video || !videoUrl) return;
    let cancelled = false;
    let hls: Hls | null = null;
    let fallbackRecovery: StorageFallbackRecovery | null = null;
    const mirrorCandidate = storageMirrorCandidateForUrl(videoUrl);
    if (!mirrorCandidate) {
      setError(storagePlaybackMessage(document.documentElement.lang));
      return;
    }

    const onReady = () => {
      if (cancelled) return;
      setReady(true);
      setError("");
    };
    const seekOnce = (at: number) => {
      const go = () => {
        try { video.currentTime = Math.max(0, at); } catch { /* not seekable yet */ }
      };
      if (video.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(video.duration) && video.duration > 0) go();
      else video.addEventListener("loadedmetadata", go, { once: true });
    };

    const start = (url: string, at: number) => {
      if (cancelled) return;
      if (hls) { hls.destroy(); hls = null; }
      fallbackRecovery = new StorageFallbackRecovery(video, mirrorCandidate);
      // An HLS playlist through hls.js; a plain file (an MP4) or Safari's native HLS straight into the element.
      if (Hls.isSupported() && /\.m3u8($|\?)|hls-proxy/.test(url)) {
        hls = new Hls({ maxBufferLength: 20, backBufferLength: 30, startPosition: Math.max(0, at) });
        fallbackRecovery.setRecoveryCallback(
          () => hls?.recoverMediaError(),
          () => hls?.swapAudioCodec(),
          (snapshot) => hls && reloadStorageHlsAt(hls, url, video, snapshot),
        );
        configureStorageRecordingHls(hls, video);
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          fallbackRecovery?.handleFatal(
            data,
            () => hls?.recoverMediaError(),
            () => hls?.swapAudioCodec(),
            (snapshot) => hls && reloadStorageHlsAt(hls, url, video, snapshot),
          );
        });
        hls.loadSource(url);
        hls.attachMedia(video);
      } else {
        video.src = url;
        video.onerror = () => {
          fallbackRecovery?.handleFatal(video.error);
        };
        seekOnce(at);
      }
    };

    video.addEventListener("canplay", onReady);
    void isStorageMirrorPlaylistAvailable(mirrorCandidate).then((available) => {
      if (cancelled) return;
      if (!available) {
        setError(storagePlaybackMessage(document.documentElement.lang));
        return;
      }
      console.info("[RecordingPlayback] Source selected", { videoId: mirrorCandidate.videoId ?? undefined, source: "Storage play.m3u8" });
      start(mirrorCandidate.url, startRef.current);
    });
    return () => {
      cancelled = true;
      video.removeEventListener("canplay", onReady);
      video.onerror = null;
      if (hls) hls.destroy();
      fallbackRecovery?.dispose();
      video.removeAttribute("src");
      video.load();
    };
  }, [videoRef, videoUrl]);

  return { error, ready };
}
