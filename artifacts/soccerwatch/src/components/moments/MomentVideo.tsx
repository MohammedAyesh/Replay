import { memo, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import type { UserClip } from "@workspace/api-client-react";
import { capPlaybackQuality, configureStorageRecordingHls } from "@/lib/hlsQuality";
import { applyFrameToVideo, frameToVideoStyle, interpolateFrame, type CropKeyframe } from "@/lib/cropFrame";
import { momentPlayback } from "@/lib/moment-deck";
import { reloadStorageHlsAt, storagePlaybackMessage, useStorageMirrorPlayback } from "@/lib/recordingPlayback";

export type MomentVideoState = "loading" | "ready" | "failed";

/**
 * One moment, muted and looping, for the swipe deck.
 *
 * A saved moment plays its own file (already cut and framed on the player),
 * which keeps working after the match video is deleted. A moment still being
 * saved plays its window of the match video, framed with the clip's crop.
 * If the saved file will not play, the match video is tried before giving up.
 *
 * `load` says when it may fetch (the card on top first, the next one after);
 * `active` says when it plays.
 */
export const MomentVideo = memo(function MomentVideo({ clip, active, load, onState }: {
  clip: UserClip;
  active: boolean;
  load: boolean;
  onState?: (state: MomentVideoState) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [state, setState] = useState<MomentVideoState>("loading");
  const report = useRef(onState);
  report.current = onState;
  // Cards are keyed by clip, so the source is chosen once per mount.
  const [source, setSource] = useState(() => momentPlayback(clip));
  const recordedPlayback = useStorageMirrorPlayback(
    source?.kind === "stream" ? source.url : "",
    videoRef,
    source?.kind === "stream" && load,
  );

  const set = (s: MomentVideoState) => { setState(s); report.current?.(s); };

  // Attach the source once this card may load.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !load || !source || recordedPlayback.checking) {
      if (!source) set("failed");
      return;
    }
    if (source.kind === "stream" && recordedPlayback.unavailable) {
      set("failed");
      return;
    }
    set("loading");
    const onReady = () => set("ready");
    const onError = () => {
      if (recordedPlayback.usingStorage) {
        set("failed");
        return;
      }
      console.error("[MomentVideo] Direct video source failed", { url: source.url, status: video.error?.code ?? null });
      if (source.kind === "file" && clip.playbackUrl && !clip.playbackUrl.startsWith("/api/hls-proxy/")) {
        setSource({ kind: "stream", url: clip.playbackUrl });
      }
      else set("failed");
    };
    video.addEventListener("loadeddata", onReady);
    video.addEventListener("error", onError);

    let hls: Hls | null = null;
    let seek: (() => void) | null = null;
    if (source.kind === "file") {
      video.src = source.url;
    } else {
      if (source.url.startsWith("/api/hls-proxy/")) {
        console.error("[MomentVideo] Refusing API-relayed playback source", { url: source.url });
        set("failed");
        return;
      }
      let seeked = false;
      seek = () => {
        const dur = video.duration || 0;
        if (seeked || !(dur > 0 && isFinite(dur))) return;
        seeked = true;
        video.currentTime = clip.startTime * dur;
      };
      video.addEventListener("loadedmetadata", seek);
      video.addEventListener("durationchange", seek);
      if (Hls.isSupported()) {
        hls = new Hls({ enableWorker: false, maxBufferLength: 20 });
        const candidate = recordedPlayback.candidate;
        if (candidate && recordedPlayback.usingStorage) {
          recordedPlayback.setRecoveryCallback(
            () => hls?.recoverMediaError(),
            () => hls?.swapAudioCodec(),
            (snapshot) => hls && reloadStorageHlsAt(hls, recordedPlayback.url, video, snapshot),
          );
          configureStorageRecordingHls(hls, video);
        } else capPlaybackQuality(hls);
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          console.error("[MomentVideo] Direct CDN playback failed", {
            playlistUrl: recordedPlayback.url,
            requestUrl: data.frag?.url ?? data.url,
            status: data.response?.code ?? null,
            details: data.details,
          });
          if (recordedPlayback.usingStorage) {
            recordedPlayback.handleHlsFatal(
              data,
              () => hls?.recoverMediaError(),
              () => hls?.swapAudioCodec(),
              (snapshot) => hls && reloadStorageHlsAt(hls, recordedPlayback.url, video, snapshot),
            );
            return;
          }
          set("failed");
        });
        hls.loadSource(recordedPlayback.url);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = recordedPlayback.url;
      } else {
        set("failed");
      }
    }
    return () => {
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("error", onError);
      if (seek) {
        video.removeEventListener("loadedmetadata", seek);
        video.removeEventListener("durationchange", seek);
      }
      if (hls) hls.destroy();
      recordedPlayback.setRecoveryCallback(undefined);
      video.removeAttribute("src");
      video.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, source, recordedPlayback.url, recordedPlayback.checking, recordedPlayback.unavailable, recordedPlayback.usingStorage, recordedPlayback.handleHlsFatal, recordedPlayback.setRecoveryCallback, clip.id]);

  // Play the card on top, hold the others on their first frame.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (active && state === "ready") void video.play().catch(() => {});
    else if (!active) video.pause();
  }, [active, state]);

  // A match-video window loops by hand and follows the clip's crop.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || source?.kind !== "stream") return;
    const keyframes = (clip.cropPath ?? []) as CropKeyframe[];
    let raf = 0;
    const tick = () => {
      const dur = video.duration || 0;
      if (dur > 0 && isFinite(dur)) {
        const s = clip.startTime * dur;
        const e = clip.endTime * dur;
        if (video.currentTime >= e || video.currentTime < s - 1) video.currentTime = s;
        if (keyframes.length) applyFrameToVideo(video, interpolateFrame(keyframes, Math.max(0, Math.min(1, (video.currentTime - s) / Math.max(0.1, e - s)))));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [source, clip.startTime, clip.endTime, clip.cropPath]);

  const keyframes = (clip.cropPath ?? []) as CropKeyframe[];
  const style = source?.kind === "stream" && keyframes.length
    ? frameToVideoStyle(interpolateFrame(keyframes, 0))
    : { position: "absolute" as const, inset: 0, width: "100%", height: "100%", objectFit: "contain" as const };

  return (
    <div dir="ltr" className="absolute inset-0 overflow-hidden bg-black">
      <video
        ref={videoRef}
        className="pointer-events-none"
        style={style}
        muted
        playsInline
        loop={source?.kind === "file"}
        preload={load ? "auto" : "none"}
        disablePictureInPicture
        aria-hidden="true"
      />
      {recordedPlayback.unavailable && source?.kind === "stream" && (
        <div role="status" className="absolute inset-0 z-10 flex items-center justify-center bg-black/80 px-5 text-center text-sm text-white">
          {storagePlaybackMessage(document.documentElement.lang)}
        </div>
      )}
    </div>
  );
});
