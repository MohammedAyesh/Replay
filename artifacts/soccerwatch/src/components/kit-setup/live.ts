/**
 * Live view helpers (pure, so they can be tested in node). The live picture comes through vps1's link relay
 * (MediaMTX HLS fMP4): "Smaller" = the camera's 1536×432 H.264 sub stream, plays everywhere; "Full" = the main
 * stream, H.265, only where the browser can play it (contract P3).
 */

export type LiveStream = "sub" | "main";

/** As MediaMTX advertises them for the Duo 3's streams. */
export const LIVE_CODECS: Record<LiveStream, string[]> = {
  main: ['video/mp4; codecs="hvc1.1.6.L150.0"', 'video/mp4; codecs="hev1.1.6.L150.0"', 'video/mp4; codecs="hvc1.1.6.L153.B0"'],
  sub: ['video/mp4; codecs="avc1.640033"', 'video/mp4; codecs="avc1.64002a"'],
};

/** Data a viewer uses per hour, in GB (sub ≈ 2 Mbit/s with overheads; main ≈ 12 Mbit/s). */
export const GB_PER_HOUR: Record<LiveStream, number> = { sub: 0.9, main: 5 };

type MediaSourceLike = { isTypeSupported?: (type: string) => boolean } | undefined;

/**
 * How this browser can play a stream: "hlsjs" when Media Source Extensions report the codec, else "native" when the
 * browser plays HLS itself (H.265 natively only on Apple devices), else null (it can't).
 */
export function playMode(stream: LiveStream, env: { nativeHls: boolean; apple: boolean; mediaSource: MediaSourceLike; managedMediaSource?: MediaSourceLike }): "native" | "hlsjs" | null {
  for (const ms of [env.mediaSource, env.managedMediaSource]) {
    if (ms?.isTypeSupported && LIVE_CODECS[stream].some((c) => ms.isTypeSupported!(c))) return "hlsjs";
  }
  if (env.nativeHls && (stream === "sub" || env.apple)) return "native";
  return null;
}

/** The browser this runs in. */
export function browserPlayMode(stream: LiveStream): "native" | "hlsjs" | null {
  if (typeof document === "undefined") return null;
  const video = document.createElement("video");
  const w = window as unknown as { MediaSource?: MediaSourceLike; ManagedMediaSource?: MediaSourceLike };
  const ua = navigator.userAgent;
  const apple = /iP(hone|ad|od)|Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|CriOS|Edg|Firefox|FxiOS/.test(ua);
  return playMode(stream, { nativeHls: video.canPlayType("application/vnd.apple.mpegurl") !== "", apple, mediaSource: w.MediaSource, managedMediaSource: w.ManagedMediaSource });
}

/** Seconds from the frame on screen to now; null when unknown or not plausible. */
export function behindLive(frameWallClockMs: number | null | undefined, nowMs: number): number | null {
  if (frameWallClockMs == null || !Number.isFinite(frameWallClockMs) || frameWallClockMs <= 0) return null;
  const s = (nowMs - frameWallClockMs) / 1000;
  return s >= 0 && s < 600 ? Math.round(s) : null;
}

/** The preview path with its stream, e.g. `/api/kits/7/preview/index.m3u8?stream=sub`. */
export function previewPath(apiBase: string, kitId: number, stream: LiveStream, file = "index.m3u8"): string {
  return `${apiBase}/kits/${kitId}/preview/${encodeURIComponent(file)}?stream=${stream}`;
}

/** hls.js asks for each child playlist and segment by its own URL: keep `stream` on it (MediaMTX's `session` is already there). */
export function withStream(url: string, stream: LiveStream): string {
  if (/[?&]stream=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}stream=${stream}`;
}
