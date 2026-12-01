import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";

const STREAM_RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_PULL_ZONE = "https://replayjo.b-cdn.net";
const POSITIVE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_TTL_MS = 3 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;

export type StorageMirrorCandidate = {
  key: string;
  videoId: string | null;
  url: string;
};

type AvailabilityEntry = {
  available?: boolean;
  expiresAt: number;
  pending?: Promise<boolean>;
};

const availabilityCache = new Map<string, AvailabilityEntry>();
const failedPlaybackUntil = new Map<string, number>();

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function absoluteUrl(value: string, origin: string): URL | null {
  try {
    return new URL(value, origin);
  } catch {
    return null;
  }
}

/** Get the 4K Storage mirror for a Bunny Stream recording or an owner-share URL. */
export function storageMirrorCandidateForUrl(
  sourceUrl: string | null | undefined,
  origin = typeof window === "undefined" ? "https://replayjo.com" : window.location.origin,
): StorageMirrorCandidate | null {
  if (!sourceUrl) return null;
  const parsed = absoluteUrl(sourceUrl, origin);
  if (!parsed) return null;

  const ownerShare = parsed.pathname.match(/^\/(?:api\/)?w\/([^/]+)\/manifest\.m3u8$/i);
  if (ownerShare && !/^s-[a-f0-9]{32}$/i.test(ownerShare[1])) {
    return {
      key: `owner-share:${ownerShare[1]}`,
      videoId: null,
      url: `/w/${ownerShare[1]}/4k.m3u8`,
    };
  }

  const rawUpstream = parsed.searchParams.get("url");
  const upstream = rawUpstream ? absoluteUrl(rawUpstream, origin) : parsed;
  if (!upstream || !/^[a-z0-9.-]+\.b-cdn\.net$/i.test(upstream.hostname)) return null;
  const streamPath = upstream.pathname.match(
    /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:playlist|video)\.m3u8$/i,
  );
  const videoId = streamPath?.[1];
  if (!videoId || !STREAM_RECORDING_ID.test(videoId)) return null;
  const normalizedId = videoId.toLowerCase();
  return {
    key: `recording:${normalizedId}`,
    videoId: normalizedId,
    url: `${STORAGE_PULL_ZONE}/vod/${normalizedId}/4k.m3u8`,
  };
}

export type MediaSourceSupport = { isTypeSupported: (contentType: string) => boolean };

/** HEVC support check for Hls.js/MSE browsers and Safari's native HLS player. */
export function supportsHevcPlayback(
  video: Pick<HTMLVideoElement, "canPlayType">,
  mediaSource: MediaSourceSupport | null = defaultMediaSourceSupport(),
): boolean {
  const codecs = ["hvc1.1.6.L153.B0", "hev1.1.6.L153.B0"];
  try {
    const mseSupportsHevc = Boolean(mediaSource?.isTypeSupported && codecs.some((codec) =>
      mediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`)));
    if (mseSupportsHevc) return true;

    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") !== "";
    return nativeHls && codecs.some((codec) =>
      video.canPlayType(`video/mp4; codecs="${codec}"`) !== ""
      || video.canPlayType(`application/vnd.apple.mpegurl; codecs="${codec}"`) !== "");
  } catch {
    return false;
  }
}

function defaultMediaSourceSupport(): MediaSourceSupport | null {
  if (typeof MediaSource !== "undefined") return MediaSource;
  if (typeof window !== "undefined") {
    const managedMediaSource = (window as Window & { ManagedMediaSource?: MediaSourceSupport }).ManagedMediaSource;
    return managedMediaSource ?? null;
  }
  return null;
}

/** One bounded HEAD check per recording, shared by all players in this page session. */
export async function isStorageMirrorPlaylistAvailable(
  candidate: StorageMirrorCandidate,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const now = Date.now();
  const cached = availabilityCache.get(candidate.key);
  if (cached && cached.expiresAt > now) {
    if (cached.pending) return cached.pending;
    if (cached.available !== undefined) return cached.available;
  }
  if (failedPlaybackUntil.get(candidate.key)! > now) return false;

  const request = (async () => {
    let response: Response | null = null;
    try {
      const url = new URL(candidate.url, typeof window === "undefined" ? "https://replayjo.com" : window.location.origin);
      const sameOrigin = url.origin === (typeof window === "undefined" ? "https://replayjo.com" : window.location.origin);
      response = await fetcher(candidate.url, {
        method: "HEAD",
        mode: "cors",
        credentials: sameOrigin ? "include" : "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status === 405 || response.status === 501) {
        try { await response.body?.cancel(); } catch { /* response closed */ }
        response = await fetcher(candidate.url, {
          method: "GET",
          mode: "cors",
          credentials: sameOrigin ? "include" : "omit",
          cache: "no-store",
          headers: { Range: "bytes=0-0" },
          signal: AbortSignal.timeout(8_000),
        });
      }
      const available = response.ok;
      try { await response.body?.cancel(); } catch { /* response closed */ }
      remember(availabilityCache, candidate.key, {
        available,
        expiresAt: Date.now() + (available ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
      });
      return available;
    } catch {
      try { await response?.body?.cancel(); } catch { /* response closed */ }
      remember(availabilityCache, candidate.key, {
        available: false,
        expiresAt: Date.now() + NEGATIVE_TTL_MS,
      });
      return false;
    }
  })();

  remember(availabilityCache, candidate.key, { expiresAt: now + 10_000, pending: request });
  return request;
}

export function markStorageMirrorPlaybackFailed(candidate: StorageMirrorCandidate): void {
  const expiresAt = Date.now() + FAILURE_TTL_MS;
  remember(failedPlaybackUntil, candidate.key, expiresAt);
  remember(availabilityCache, candidate.key, { available: false, expiresAt });
}

export function resetStorageMirrorCachesForTests(): void {
  availabilityCache.clear();
  failedPlaybackUntil.clear();
}

type PlaybackSelection = {
  originalUrl: string;
  url: string;
  candidate: StorageMirrorCandidate | null;
  checking: boolean;
  usingStorage: boolean;
};

export function chooseRecordingPlaybackSource(options: {
  originalUrl: string;
  candidate: StorageMirrorCandidate | null;
  hevcSupported: boolean;
  playlistAvailable: boolean;
}): { url: string; source: "storage" | "stream" } {
  return options.candidate && options.hevcSupported && options.playlistAvailable
    ? { url: options.candidate.url, source: "storage" }
    : { url: options.originalUrl, source: "stream" };
}

export function useStorageMirrorPlayback(
  originalUrl: string,
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled = true,
): {
  url: string;
  candidate: StorageMirrorCandidate | null;
  checking: boolean;
  usingStorage: boolean;
  sourceLabel: "Storage original (HEVC)" | "Bunny Stream" | null;
  fallbackToStream: () => void;
} {
  const candidate = useMemo(
    () => enabled ? storageMirrorCandidateForUrl(originalUrl) : null,
    [enabled, originalUrl],
  );
  const [selection, setSelection] = useState<PlaybackSelection>(() => ({
    originalUrl: "",
    url: originalUrl,
    candidate: null,
    checking: Boolean(candidate),
    usingStorage: false,
  }));
  const current = selection.originalUrl === originalUrl
    ? selection
    : {
      originalUrl,
      url: originalUrl,
      candidate,
      checking: Boolean(candidate),
      usingStorage: false,
    };

  useEffect(() => {
    if (!candidate) {
      setSelection({ originalUrl, url: originalUrl, candidate: null, checking: false, usingStorage: false });
      return;
    }
    let active = true;
    setSelection({ originalUrl, url: originalUrl, candidate, checking: true, usingStorage: false });
    const video = videoRef.current;
    const hevcSupported = Boolean(video && supportsHevcPlayback(video));
    if (!hevcSupported) {
      console.info("[RecordingPlayback] Source selected", {
        videoId: candidate.videoId ?? undefined,
        source: "Bunny Stream",
      });
      setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false });
      return () => { active = false; };
    }
    void isStorageMirrorPlaylistAvailable(candidate).then((playlistAvailable) => {
      if (!active) return;
      const choice = chooseRecordingPlaybackSource({ originalUrl, candidate, hevcSupported, playlistAvailable });
      const usingStorage = choice.source === "storage";
      console.info("[RecordingPlayback] Source selected", {
        videoId: candidate.videoId ?? undefined,
        source: usingStorage ? "Storage original (HEVC)" : "Bunny Stream",
      });
      setSelection({ originalUrl, url: choice.url, candidate, checking: false, usingStorage });
    });
    return () => { active = false; };
  }, [candidate, originalUrl, videoRef]);

  const fallbackToStream = useCallback(() => {
    if (candidate) markStorageMirrorPlaybackFailed(candidate);
    setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false });
    if (candidate) {
      console.info("[RecordingPlayback] Source selected", {
        videoId: candidate.videoId ?? undefined,
        source: "Bunny Stream",
      });
    }
  }, [candidate, originalUrl]);

  return {
    url: current.url,
    candidate: current.candidate,
    checking: current.checking,
    usingStorage: current.usingStorage,
    sourceLabel: current.candidate && !current.checking
      ? current.usingStorage ? "Storage original (HEVC)" : "Bunny Stream"
      : null,
    fallbackToStream,
  };
}
