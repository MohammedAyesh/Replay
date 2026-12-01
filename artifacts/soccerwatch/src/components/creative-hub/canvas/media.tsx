import { useEffect, useMemo, useRef, useState } from "react";
import { Film, ImageIcon } from "lucide-react";
import Hls from "hls.js";
import { framingWindow, type BallTrailSample, type SceneLayer } from "@workspace/api-zod";
import { BallTrailOverlay } from "@/components/clip-player/BallTrailOverlay";
import { framedVideoStyle } from "@/lib/creative-framing";
import { configureStorageRecordingHls } from "@/lib/hlsQuality";
import {
  reloadStorageHlsAt,
  storageMirrorCandidateForUrl,
  storagePlaybackMessage,
  useStorageMirrorPlayback,
} from "@/lib/recordingPlayback";
import { sourceTimeAt, videoParts } from "./layout";
import { roundRectPath } from "./shapes";

type ImageLayer = Extract<SceneLayer, { kind: "image" }>;
type VideoLayer = Extract<SceneLayer, { kind: "video" }>;

/** A neutral slot: nothing to show yet (no URL, still loading elsewhere, or it failed). */
export function MediaPlaceholder({ layer }: { layer: ImageLayer | VideoLayer }) {
  const icon = Math.max(16, Math.min(layer.w, layer.h) * 0.28);
  const Icon = layer.kind === "video" ? Film : ImageIcon;
  return (
    <div className="absolute inset-0 grid place-items-center" data-testid="scene-canvas-placeholder"
      style={{
        background: "repeating-linear-gradient(135deg, rgba(138,147,166,0.16) 0 18px, rgba(138,147,166,0.08) 18px 36px)",
        borderRadius: layer.kind === "image" ? layer.radius ?? 0 : 0,
      }}>
      <Icon aria-hidden style={{ width: icon, height: icon, color: "rgba(242,244,248,0.45)" }} />
    </div>
  );
}

const clipFor = (layer: ImageLayer | VideoLayer) =>
  layer.kind === "image" && layer.radius ? `path('${roundRectPath(0, 0, layer.w, layer.h, layer.radius)}')` : undefined;

/** `quiet`: draw nothing instead of the placeholder (a background plate whose file is missing, as the export skips it). */
export function ImageView({ layer, url, quiet = false }: { layer: ImageLayer | VideoLayer; url: string | null; quiet?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [aspect, setAspect] = useState<number | null>(null);
  // A footage slot showing a still (a frame of the match) keeps its camera: the window at its
  // first moment, as the export draws it (render.ts), not the middle of the panorama.
  const framing = layer.kind === "video" && layer.framing?.keys.length ? layer.framing : null;
  const win = framing && aspect && layer.w > 0 && layer.h > 0
    ? framingWindow(framing, layer.kind === "video" ? layer.trimInMs ?? 0 : 0, aspect, layer.w / layer.h)
    : null;
  if (!url || failed === url) return quiet ? null : <MediaPlaceholder layer={layer} />;
  return (
    <div className="absolute inset-0 overflow-hidden" style={{ clipPath: clipFor(layer) }}>
      <img src={url} alt="" draggable={false} onError={() => setFailed(url)}
        onLoad={(e) => { const i = e.currentTarget; if (i.naturalWidth && i.naturalHeight) setAspect(i.naturalWidth / i.naturalHeight); }}
        className={win ? "pointer-events-none select-none" : "pointer-events-none h-full w-full select-none"}
        style={win ? framedVideoStyle(win) : { objectFit: layer.fit ?? "cover", objectPosition: "center" }} />
    </div>
  );
}

const clampRate = (r: number) => Math.max(0.0625, Math.min(16, r));

/**
 * A footage layer as a <video>, kept on the scene clock: at scene time t it
 * shows source time trimIn + (t − start) × speed, slowed inside the slow-motion
 * window, holding the last frame past the trim. Playing, it runs at the part's
 * speed and is pulled back when it drifts; paused, it seeks.
 */
export function VideoView({ layer, url, timeMs, playing, blurPx = 0, trail = null }: {
  layer: VideoLayer; url: string | null; timeMs: number; playing: boolean; blurPx?: number;
  /** The ball path on the video's own clock, when the layer shows the red ball trail. */
  trail?: ReadonlyArray<BallTrailSample> | null;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [sourceMs, setSourceMs] = useState<number | null>(null);
  const isFullRecording = Boolean(url && storageMirrorCandidateForUrl(url));
  const recordedPlayback = useStorageMirrorPlayback(url ?? "", ref, isFullRecording);
  const playbackUrl = isFullRecording ? recordedPlayback.url : url;
  const windowMs = (layer.endMs ?? Number.POSITIVE_INFINITY) - (layer.startMs ?? 0);
  const parts = useMemo(
    () => videoParts(layer, sourceMs, Number.isFinite(windowMs) ? windowMs : 60_000),
    [layer, sourceMs, windowMs],
  );

  useEffect(() => {
    const video = ref.current;
    if (!video || !playbackUrl || recordedPlayback.checking || recordedPlayback.unavailable) return;
    let hls: Hls | null = null;
    const isHls = /\.m3u8(?:$|[?#])/i.test(playbackUrl);
    if (isHls && Hls.isSupported()) {
      hls = new Hls({ enableWorker: true, startLevel: isFullRecording ? 0 : -1, startPosition: -1 });
      if (recordedPlayback.usingStorage && recordedPlayback.candidate) {
        configureStorageRecordingHls(hls, video);
        recordedPlayback.setRecoveryCallback(
          () => hls?.recoverMediaError(),
          () => hls?.swapAudioCodec(),
          (snapshot) => hls && reloadStorageHlsAt(hls, playbackUrl, video, snapshot),
        );
      }
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        console.error("[CreativeVideoView] Direct CDN playback failed", {
          playlistUrl: playbackUrl,
          requestUrl: data.frag?.url ?? data.url,
          status: data.response?.code ?? null,
          details: data.details,
        });
        if (recordedPlayback.usingStorage) {
          recordedPlayback.handleHlsFatal(
            data,
            () => hls?.recoverMediaError(),
            () => hls?.swapAudioCodec(),
            (snapshot) => hls && reloadStorageHlsAt(hls, playbackUrl, video, snapshot),
          );
          return;
        }
        setFailed(url);
      });
      hls.attachMedia(video);
      hls.on(Hls.Events.MEDIA_ATTACHED, () => hls?.loadSource(playbackUrl));
    } else {
      video.src = playbackUrl;
    }
    return () => {
      hls?.destroy();
      recordedPlayback.setRecoveryCallback(undefined);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [playbackUrl, isFullRecording, recordedPlayback.checking, recordedPlayback.unavailable,
    recordedPlayback.usingStorage, recordedPlayback.candidate, recordedPlayback.handleHlsFatal,
    recordedPlayback.setRecoveryCallback]);

  useEffect(() => {
    const v = ref.current;
    if (!v || !playbackUrl || recordedPlayback.checking || recordedPlayback.unavailable) return;
    const at = sourceTimeAt(parts, timeMs - (layer.startMs ?? 0));
    const expected = at.srcMs / 1000;
    const active = playing && !at.ended && timeMs >= (layer.startMs ?? 0);
    if (active) {
      v.playbackRate = clampRate(at.speed);
      if (Math.abs(v.currentTime - expected) > 0.35) v.currentTime = expected;
      if (v.paused) {
        void v.play().catch(() => {
          // Autoplay with sound refused: play it muted rather than not at all.
          v.muted = true;
          void v.play().catch(() => {});
        });
      }
    } else {
      if (!v.paused) v.pause();
      if (Math.abs(v.currentTime - expected) > 0.04 && v.readyState >= 1) v.currentTime = expected;
    }
  }, [timeMs, playing, parts, playbackUrl, layer.startMs, recordedPlayback.checking, recordedPlayback.unavailable]);

  // A framed layer: a moving window of the panorama fills the box. Set on the
  // element each frame (not through React) so the camera moves smoothly.
  const framing = layer.framing;
  const boxAspect = layer.w > 0 && layer.h > 0 ? layer.w / layer.h : 16 / 9;
  useEffect(() => {
    const v = ref.current;
    if (!v || !framing) return;
    let raf = 0;
    const place = () => {
      raf = requestAnimationFrame(place);
      if (!v.videoWidth || !v.videoHeight) return;
      const win = framingWindow(framing, v.currentTime * 1000, v.videoWidth / v.videoHeight, boxAspect);
      Object.assign(v.style, framedVideoStyle(win));
    };
    raf = requestAnimationFrame(place);
    return () => cancelAnimationFrame(raf);
  }, [framing, boxAspect, playbackUrl]);

  if (!url || failed === url || recordedPlayback.unavailable) {
    if (recordedPlayback.unavailable && isFullRecording) {
      return <div role="status" className="absolute inset-0 grid place-items-center bg-black/80 p-3 text-center text-sm text-white">
        {storagePlaybackMessage(document.documentElement.lang)}
      </div>;
    }
    return <MediaPlaceholder layer={layer} />;
  }
  return (
    <div className="absolute inset-0 overflow-hidden" style={blurPx > 0 ? { filter: `blur(${blurPx}px)` } : undefined}>
      <video ref={ref} muted={layer.muted || !playing} playsInline preload="auto" disablePictureInPicture
        onError={() => setFailed(url)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          setSourceMs(Number.isFinite(d) && d > 0 ? d * 1000 : null);
          const at = sourceTimeAt(parts, timeMs - (layer.startMs ?? 0));
          e.currentTarget.currentTime = at.srcMs / 1000;
        }}
        className={framing ? "pointer-events-none select-none" : "pointer-events-none h-full w-full select-none"}
        style={framing ? { position: "absolute", maxWidth: "none" } : { objectFit: layer.fit ?? "cover", objectPosition: "center" }} />
      {layer.ballTrail && trail?.length ? <BallTrailOverlay videoRef={ref} samples={trail} fit={framing ? undefined : layer.fit ?? "cover"} /> : null}
    </div>
  );
}
