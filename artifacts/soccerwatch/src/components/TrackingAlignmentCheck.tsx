import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import {
  isStorageFallbackRemembered,
  isStorageMirrorPlaylistAvailable,
  markStorageMirrorPlaybackFailed,
  StorageFallbackRecovery,
  storageMirrorCandidateForUrl,
  supportsHevcPlayback,
} from "@/lib/recordingPlayback";
import { sourceCoordinateScale } from "@/lib/videoGeometry";

/**
 * admin.tsx keeps its apiFetch private, and this component is only ever mounted
 * from there, so it carries the same two lines rather than forcing that helper
 * out into a shared module for one caller.
 */
const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${basePath}/api${path}`, { credentials: "include" });
  if (!res.ok) {
    let message: string | null = null;
    try {
      const body = await res.json() as { error?: unknown; message?: unknown };
      if (typeof body.error === "string" && body.error.trim()) message = body.error;
      else if (typeof body.message === "string" && body.message.trim()) message = body.message;
    } catch {
      // Preserve the status fallback when the response is not JSON.
    }
    throw new Error(message ?? `${path} -> ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/**
 * Do the boxes land on people?
 *
 * The upload validator checks that segment frame ranges are contiguous and that
 * every crossing names a track in its own segment. Both are real checks and they
 * caught a genuinely malformed bundle. Neither can check the one thing that
 * decides whether the feature works at all: whether the tracking is aligned to
 * the video it is drawn over.
 *
 * That alignment is a single number - where the tracked window starts inside the
 * recording - and getting it wrong fails silently. It does not error. It draws
 * every box against footage from another part of the match, which reads as
 * broken tracking rather than as a wrong offset. The 2026-08-24 hour starts 18
 * minutes into a two-hour recording; it was uploaded as 0 and every overlay
 * landed on empty grass.
 *
 * So: pull one frame from the middle of each segment, draw the boxes for that
 * frame on top, and show them. A person settles in two seconds what no schema
 * check can express. Cropped in tight, because at full panorama width a player
 * is thirty pixels tall and you cannot tell a hit from a miss.
 */

type Box = { frame: number; x: number; y: number; w: number; h: number };
type Track = { id: string; startFrame: number; endFrame: number; boxes: Box[] };
type Segment = { segmentIndex: number; name: string; startFrame: number; endFrame: number; startSeconds: number; tracks: Track[] };
type Manifest = {
  width: number; height: number; frameRate: number; duration: number;
  videoStartSeconds?: number;
  segments: Array<{ index: number; name: string; startFrame: number; endFrame: number; startSeconds: number; frameRate?: number }>;
};

const SHOT_W = 460;          // css px per thumbnail
const CROP_W = 1280;         // one-third of the 32:9 source width, scaled to natural video pixels
const CROP_H = 720;

function boxAt(track: Track, frame: number, tolerance: number): Box | null {
  let best: Box | null = null;
  for (const box of track.boxes) {
    if (!best || Math.abs(box.frame - frame) < Math.abs(best.frame - frame)) best = box;
  }
  return best && Math.abs(best.frame - frame) <= tolerance ? best : null;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function TrackingAlignmentCheck({ recordingId }: { recordingId: number }) {
  const [status, setStatus] = useState("Loading the recording…");
  const [shots, setShots] = useState<Array<{ name: string; seconds: number; drawn: number }>>([]);
  const canvasRefs = useRef<Record<number, HTMLCanvasElement | null>>({});

  useEffect(() => {
    let cancelled = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.crossOrigin = "anonymous";
    // Only ever drawImage from this element, never getImageData, so a tainted
    // canvas does not matter here and no CORS header is required.
    let hls: Hls | null = null;
    let fallbackRecovery: StorageFallbackRecovery | null = null;

    const waitForPresentedFrame = () => new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        resolve(ok);
      };
      const timeout = window.setTimeout(() => finish(false), 8000);
      if (typeof video.requestVideoFrameCallback === "function") {
        video.requestVideoFrameCallback(() => finish(true));
      } else if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        // Older browsers do not expose requestVideoFrameCallback. Give the
        // decoder one paint turn before drawing from the paused element.
        window.requestAnimationFrame(() => finish(true));
      } else {
        video.addEventListener("loadeddata", () => finish(true), { once: true });
      }
    });

    const seekTo = (seconds: number) => new Promise<boolean>((resolve) => {
      if (!Number.isFinite(video.duration) || seconds < 0 || seconds > video.duration + 0.5) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("error", onError);
        resolve(ok);
      };
      const onError = () => finish(false);
      const onSeeked = () => {
        void waitForPresentedFrame().then(finish);
      };
      const timeout = window.setTimeout(() => finish(false), 8000);
      video.addEventListener("seeked", onSeeked, { once: true });
      video.addEventListener("error", onError, { once: true });
      video.currentTime = seconds;
    });

    const run = async () => {
      try {
        const claim = await get<{
          recording: { videoUrl: string };
          manifest: Manifest;
        }>(`/recordings/${recordingId}/claim-match`);
        if (cancelled) return;
        const { manifest } = claim;
        const videoStart = manifest.videoStartSeconds ?? 0;
        const url = claim.recording.videoUrl;
        const mirror = storageMirrorCandidateForUrl(url);
        const useMirror = Boolean(
          mirror && !isStorageFallbackRemembered(mirror)
            && supportsHevcPlayback(video) && await isStorageMirrorPlaylistAvailable(mirror),
        );

        setStatus(`Loading video · tracking starts ${videoStart}s in`);
        let storageFallbackPromise: Promise<void> | null = null;
        const attachSource = (source: string, resumeAt = 0) => new Promise<void>((resolve, reject) => {
          if (source !== mirror?.url) {
            fallbackRecovery?.dispose();
            fallbackRecovery = null;
          }
          if (hls) { hls.destroy(); hls = null; }
          video.pause();
          video.removeAttribute("src");
          video.load();
          let settled = false;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            video.removeEventListener("loadeddata", loaded);
            video.removeEventListener("error", failed);
            error ? reject(error) : resolve();
          };
          const timeout = window.setTimeout(() => finish(new Error("Video source timed out")), 20_000);
          const loaded = () => {
            if (resumeAt > 0) video.currentTime = resumeAt;
            finish();
          };
          const failed = () => {
            console.error("[TrackingAlignmentCheck] Direct CDN playback failed", { url: source, status: video.error?.code ?? null });
            finish(new Error("Direct CDN playback failed"));
          };
          video.addEventListener("loadeddata", loaded, { once: true });
          video.addEventListener("error", failed);
          if (useMirror && mirror && source === mirror.url) {
            fallbackRecovery?.dispose();
            fallbackRecovery = new StorageFallbackRecovery(video, mirror, (snapshot) => {
              markStorageMirrorPlaybackFailed(mirror);
              console.info("[RecordingPlayback] Source selected", { videoId: mirror.videoId ?? undefined, source: "Bunny Stream (fallback)" });
              finish();
              storageFallbackPromise = attachSource(url, snapshot.currentTime).then(() => {
                video.playbackRate = snapshot.playbackRate;
                if (snapshot.paused) video.pause();
                else void video.play().catch(() => undefined);
              }).catch(() => undefined);
            });
          }
          if (source.includes(".m3u8") && Hls.isSupported()) {
            const instance = new Hls({ enableWorker: false });
            hls = instance;
            if (useMirror && mirror && source === mirror.url) {
              fallbackRecovery?.setRecoveryCallback(() => instance.recoverMediaError());
            }
            instance.loadSource(source);
            instance.attachMedia(video);
            instance.on(Hls.Events.ERROR, (_e, data) => {
              if (hls !== instance) return;
              if (!data.fatal) return;
              console.error("[TrackingAlignmentCheck] Direct CDN playback failed", {
                playlistUrl: source,
                requestUrl: data.frag?.url ?? data.url,
                status: data.response?.code ?? null,
                details: data.details,
              });
              if (useMirror && mirror && source === mirror.url) {
                fallbackRecovery?.handleFatal(data, () => instance.recoverMediaError());
                return;
              }
        if (!settled) finish(new Error("Direct CDN playback failed"));
            });
          } else {
            video.src = source;
          }
        });
        if (/\/api\/hls-proxy\//.test(url)) throw new Error("API-relayed playback is disabled for this preview");
        const selectedUrl = useMirror && mirror ? mirror.url : url;
        console.info("[RecordingPlayback] Source selected", {
          videoId: mirror?.videoId ?? undefined,
          source: useMirror ? "Storage original (HEVC)" : "Bunny Stream",
        });
        try {
          await attachSource(selectedUrl);
          if (storageFallbackPromise) await storageFallbackPromise;
        } catch (error) {
          if (!useMirror || !mirror) throw error;
          markStorageMirrorPlaybackFailed(mirror);
          console.info("[RecordingPlayback] Source selected", { videoId: mirror.videoId ?? undefined, source: "Bunny Stream (fallback)" });
          await attachSource(url);
        }
        if (cancelled) return;

        const results: Array<{ name: string; seconds: number; drawn: number }> = [];
        for (const entry of manifest.segments) {
          if (cancelled) return;
          setStatus(`Checking ${entry.name}…`);
          const segment = await get<Segment>(
            `/recordings/${recordingId}/claim-match/segments/${entry.index}`,
          );

          const midFrame = Math.round((entry.startFrame + entry.endFrame) / 2);
          const frameRate = entry.frameRate && entry.frameRate > 0
            ? entry.frameRate : manifest.frameRate > 0 ? manifest.frameRate : 20;
          const trackingSeconds = entry.startSeconds + (midFrame - entry.startFrame) / frameRate;
          const boxes = segment.tracks
            .map((track) => boxAt(track, midFrame, Math.max(1, frameRate * 0.2)))
            .filter((box): box is Box => Boolean(box));

          const ok = await seekTo(trackingSeconds + videoStart);
          if (cancelled) return;
          const canvas = canvasRefs.current[entry.index];
          if (!canvas || !ok) {
            results.push({ name: entry.name, seconds: trackingSeconds, drawn: -1 });
            setShots([...results]);
            continue;
          }

          // centre the crop on the players, not on the frame - at a 3x zoom an
          // empty corner would prove nothing either way
          const cx = boxes.length ? median(boxes.map((b) => b.x + b.w / 2)) : manifest.width / 2;
          const cy = boxes.length ? median(boxes.map((b) => b.y + b.h / 2)) : manifest.height / 2;
          const { x: scaleX, y: scaleY } = sourceCoordinateScale(
            video.videoWidth,
            video.videoHeight,
            manifest.width,
            manifest.height,
          );
          const cropWidth = Math.round(CROP_W * scaleX);
          const cropHeight = Math.round(CROP_H * scaleY);
          const sx = Math.max(0, Math.min(video.videoWidth - cropWidth, cx * scaleX - cropWidth / 2));
          const sy = Math.max(0, Math.min(video.videoHeight - cropHeight, cy * scaleY - cropHeight / 2));
          const scale = SHOT_W / cropWidth;
          canvas.width = SHOT_W;
          canvas.height = Math.round(cropHeight * scale);

          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          ctx.drawImage(video, sx, sy, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
          ctx.lineWidth = 2;
          ctx.strokeStyle = getComputedStyle(document.documentElement)
            .getPropertyValue("--replay-turf")
            .trim();
          ctx.font = "11px Rajdhani, sans-serif";
          let drawn = 0;
          for (const box of boxes) {
            const bx = (box.x * scaleX - sx) * scale;
            const by = (box.y * scaleY - sy) * scale;
            const bw = box.w * scaleX * scale;
            const bh = box.h * scaleY * scale;
            if (bx + bw < 0 || by + bh < 0 || bx > canvas.width || by > canvas.height) continue;
            ctx.strokeRect(bx, by, bw, bh);
            drawn++;
          }
          results.push({ name: entry.name, seconds: trackingSeconds, drawn });
          setShots([...results]);
        }
        setStatus(results.some((r) => r.drawn === 0)
          ? "Some segments drew no boxes at all — that usually means the offset is wrong."
          : "Every box you see should be sitting on a person. If they are on grass, the offset is wrong.");
      } catch (error) {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "Could not run the check";
          setStatus(`Alignment check unavailable: ${message}`);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
      fallbackRecovery?.dispose();
      if (hls) hls.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [recordingId]);

  return (
    <div className="mt-3 w-full rounded-lg border border-line bg-void/60 p-3">
      <p className="mb-2 text-[11px] text-muted-text" data-testid="text-alignment-status">{status}</p>
      <div className="flex gap-3 overflow-x-auto pb-1">
        {[0, 1, 2, 3, 4, 5].map((index) => {
          const shot = shots.find((_, i) => i === index);
          return (
            <figure key={index} className="m-0 flex-none">
              <canvas
                ref={(node) => { canvasRefs.current[index] = node; }}
                className="block rounded border border-line bg-void"
                style={{ width: SHOT_W / 2, height: (CROP_H * (SHOT_W / CROP_W)) / 2 }}
                data-testid={`canvas-alignment-${index}`}
              />
              <figcaption className="mt-1 font-mono text-[10px] text-muted-text">
                {shot
                  ? `${shot.name} · ${Math.floor(shot.seconds / 60)}:${String(Math.floor(shot.seconds % 60)).padStart(2, "0")} · ${shot.drawn < 0 ? "seek failed" : `${shot.drawn} boxes`}`
                  : "…"}
              </figcaption>
            </figure>
          );
        })}
      </div>
    </div>
  );
}

export default TrackingAlignmentCheck;
