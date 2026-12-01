import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import Hls from "hls.js";

const STREAM_RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_PULL_ZONE = "https://replayjo.b-cdn.net";
const POSITIVE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;
const LEGACY_FALLBACK_PREFIX = "replay.storage-fallback:";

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

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearLegacyStorageFallbackKeys(storage?: Storage): void {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.sessionStorage : undefined);
    if (!target) return;
    const keys: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (key?.startsWith(LEGACY_FALLBACK_PREFIX)) keys.push(key);
    }
    for (const key of keys) target.removeItem(key);
  } catch {
    // Browser privacy modes can make sessionStorage unavailable.
  }
}

if (typeof window !== "undefined") clearLegacyStorageFallbackKeys();

function absoluteUrl(value: string, origin: string): URL | null {
  try {
    return new URL(value, origin);
  } catch {
    return null;
  }
}

/** Resolve every stored recording URL to its Bunny Storage playback master. */
export function storageMirrorCandidateForUrl(
  sourceUrl: string | null | undefined,
  origin = typeof window === "undefined" ? "https://replayjo.com" : window.location.origin,
): StorageMirrorCandidate | null {
  if (!sourceUrl) return null;
  const parsed = absoluteUrl(sourceUrl, origin);
  if (!parsed) return null;

  const ownerShare = parsed.pathname.match(/^\/(?:api\/)?w\/([^/]+)\/(?:manifest|play|(?:4k|uhd|720|h264))\.m3u8$/i);
  if (ownerShare && !/^s-[a-f0-9]{32}$/i.test(ownerShare[1])) {
    return {
      key: `owner-share:${ownerShare[1]}`,
      videoId: null,
      url: `/w/${ownerShare[1]}/manifest.m3u8`,
    };
  }

  const rawUpstream = parsed.searchParams.get("url");
  const upstream = rawUpstream ? absoluteUrl(rawUpstream, origin) : parsed;
  if (!upstream) return null;

  const storedPath = upstream.pathname.match(
    /^\/vod\/([0-9a-f-]{36})\/(?:play|4k|uhd|720|h264)\.m3u8$/i,
  );
  if (storedPath && STREAM_RECORDING_ID.test(storedPath[1])) {
    const videoId = storedPath[1].toLowerCase();
    return {
      key: `recording:${videoId}`,
      videoId,
      url: `${STORAGE_PULL_ZONE}/vod/${videoId}/play.m3u8`,
    };
  }

  if (!/^[a-z0-9.-]+\.b-cdn\.net$/i.test(upstream.hostname)) return null;
  const streamPath = upstream.pathname.match(
    /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:playlist|video)\.m3u8$/i,
  );
  const videoId = streamPath?.[1];
  if (!videoId || !STREAM_RECORDING_ID.test(videoId)) return null;
  const normalizedId = videoId.toLowerCase();
  return {
    key: `recording:${normalizedId}`,
    videoId: normalizedId,
      url: `${STORAGE_PULL_ZONE}/vod/${normalizedId}/play.m3u8`,
  };
}

/** Cached HEAD probe for the Storage master; never selects another provider. */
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

export function markStorageMirrorPlaybackFailed(_candidate: StorageMirrorCandidate): void {
  // Retained as a no-op for older callers; playback errors never change source.
}

export function isStorageFallbackRemembered(_candidate: StorageMirrorCandidate): boolean {
  return false;
}

/** Kept for older callers; HLS/native playback selects compatible variants itself. */
export function supportsHevcPlayback(
  _video: Pick<HTMLVideoElement, "canPlayType">,
  _mediaSource?: { isTypeSupported?: (contentType: string) => boolean } | null,
): boolean {
  return true;
}

export type PlaybackSnapshot = {
  currentTime: number;
  paused: boolean;
  playbackRate: number;
};

type RecoveryVideo = Pick<
  HTMLVideoElement,
  | "currentTime" | "paused" | "seeking" | "playbackRate" | "duration" | "src" | "currentSrc"
  | "addEventListener" | "removeEventListener" | "load" | "play" | "pause"
>;

type ReloadStorageSource = (snapshot: PlaybackSnapshot) => void;

export function reloadStorageHlsAt(
  hls: Hls,
  sourceUrl: string,
  video: HTMLVideoElement,
  snapshot: PlaybackSnapshot,
): void {
  let restored = false;
  const restore = () => {
    if (restored || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    restored = true;
    video.currentTime = snapshot.currentTime;
    video.playbackRate = snapshot.playbackRate;
    if (snapshot.paused) video.pause();
    else void video.play().catch(() => undefined);
    video.removeEventListener("loadedmetadata", restore);
  };
  video.addEventListener("loadedmetadata", restore);
  hls.stopLoad();
  hls.loadSource(sourceUrl);
  const onManifest = () => {
    hls.off(Hls.Events.MANIFEST_PARSED, onManifest);
    hls.startLoad(snapshot.currentTime);
    restore();
  };
  hls.on(Hls.Events.MANIFEST_PARSED, onManifest);
}

/** Performs ordered HLS recovery and skips a damaged stretch without changing source. */
export class StorageFallbackRecovery {
  private recoveryStep = 0;
  private disposed = false;
  private stalledSince: number | null = null;
  private lastObservedTime: number;
  private readonly timer: ReturnType<typeof setInterval>;
  private recoverMediaError: (() => void) | undefined;
  private swapAudioCodec: (() => void) | undefined;
  private reloadSource: ReloadStorageSource | undefined;

  private readonly onProgress = () => {
    const current = this.video.currentTime;
    if (Number.isFinite(current) && Math.abs(current - this.lastObservedTime) > 0.15) {
      this.lastObservedTime = current;
      this.stalledSince = null;
      this.recoveryStep = 0;
    }
  };

  constructor(
    private readonly video: RecoveryVideo,
    _candidate: StorageMirrorCandidate,
    _legacyFallbackCallback?: (snapshot: PlaybackSnapshot, reason: string, details: unknown) => void,
  ) {
    this.lastObservedTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    this.stalledSince = video.paused ? null : Date.now();
    video.addEventListener("timeupdate", this.onProgress);
    video.addEventListener("playing", this.onProgress);
    video.addEventListener("seeking", this.onProgress);
    this.timer = setInterval(() => this.checkStall(), 1_000);
  }

  handleFatal(
    details: unknown,
    recoverMediaError?: () => void,
    swapAudioCodec?: () => void,
    reloadSource?: ReloadStorageSource,
  ): void {
    if (recoverMediaError) this.recoverMediaError = recoverMediaError;
    if (swapAudioCodec) this.swapAudioCodec = swapAudioCodec;
    if (reloadSource) this.reloadSource = reloadSource;
    if (this.disposed) return;

    if (this.recoveryStep === 0 && this.recoverMediaError) {
      this.recoveryStep = 1;
      this.recoverMediaError();
      return;
    }
    if (this.recoveryStep === 1 && this.recoverMediaError) {
      this.recoveryStep = 2;
      try { this.swapAudioCodec?.(); } catch { /* retry the media recovery regardless */ }
      this.recoverMediaError();
      return;
    }

    this.recoveryStep = 3;
    this.reloadAtCurrentTime(details);
  }

  setRecoveryCallback(
    recoverMediaError: (() => void) | undefined,
    swapAudioCodec?: (() => void),
    reloadSource?: ReloadStorageSource,
  ): void {
    this.recoverMediaError = recoverMediaError;
    this.swapAudioCodec = swapAudioCodec;
    this.reloadSource = reloadSource;
  }

  private reloadAtCurrentTime(details: unknown): void {
    const snapshot = this.snapshot();
    console.warn("[storage-playback]", {
      time: snapshot.currentTime,
      action: "reload-storage-source",
      error: details,
    });
    if (this.reloadSource) {
      this.reloadSource(snapshot);
      return;
    }

    const url = this.video.currentSrc || this.video.src;
    if (!url) return;
    const restore = () => {
      this.video.currentTime = snapshot.currentTime;
      this.video.playbackRate = snapshot.playbackRate;
      if (snapshot.paused) this.video.pause();
      else void this.video.play().catch(() => undefined);
    };
    this.video.addEventListener("loadedmetadata", restore, { once: true });
    this.video.src = url;
    this.video.load();
  }

  private snapshot(): PlaybackSnapshot {
    return {
      currentTime: Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0,
      paused: this.video.paused,
      playbackRate: Number.isFinite(this.video.playbackRate) && this.video.playbackRate > 0
        ? this.video.playbackRate : 1,
    };
  }

  private checkStall(): void {
    if (this.disposed || this.video.paused || this.video.seeking) {
      this.stalledSince = null;
      return;
    }
    const current = this.video.currentTime;
    if (!Number.isFinite(current)) return;
    if (Math.abs(current - this.lastObservedTime) > 0.15) {
      this.lastObservedTime = current;
      this.stalledSince = null;
      return;
    }
    this.stalledSince ??= Date.now();
    if (Date.now() - this.stalledSince < 6_000) return;
    const next = current + 2;
    if (!Number.isFinite(this.video.duration) || next < this.video.duration - 0.1) {
      console.warn("[storage-playback]", { time: current, action: "skip-forward-2s" });
      this.video.currentTime = next;
      this.lastObservedTime = next;
    }
    this.stalledSince = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    this.video.removeEventListener("timeupdate", this.onProgress);
    this.video.removeEventListener("playing", this.onProgress);
    this.video.removeEventListener("seeking", this.onProgress);
  }
}

export function resetStorageMirrorCachesForTests(): void {
  availabilityCache.clear();
}

export function storagePlaybackMessage(locale: string): string {
  return locale.toLowerCase().startsWith("ar")
    ? "يتم تجهيز هذا الفيديو، يرجى العودة قريباً."
    : "This video is being prepared, check back soon.";
}

export function chooseRecordingPlaybackSource(options: {
  candidate: StorageMirrorCandidate | null;
  playlistAvailable: boolean;
}): { url: string; source: "storage" } | { url: ""; source: "unavailable" } {
  return options.candidate && options.playlistAvailable
    ? { url: options.candidate.url, source: "storage" }
    : { url: "", source: "unavailable" };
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
  unavailable: boolean;
  sourceLabel: "Storage (HLS)" | null;
  fallbackToStream: (reason?: string, details?: unknown) => void;
  handleHlsFatal: (
    details: unknown,
    recoverMediaError?: (() => void) | Hls,
    swapAudioCodec?: () => void,
    reloadSource?: ReloadStorageSource,
  ) => void;
  setRecoveryCallback: (
    recoverMediaError: (() => void) | undefined,
    swapAudioCodec?: (() => void),
    reloadSource?: ReloadStorageSource,
  ) => void;
} {
  const candidate = useMemo(
    () => enabled ? storageMirrorCandidateForUrl(originalUrl) : null,
    [enabled, originalUrl],
  );
  const [selection, setSelection] = useState<{
    originalUrl: string;
    url: string;
    candidate: StorageMirrorCandidate | null;
    checking: boolean;
    usingStorage: boolean;
    unavailable: boolean;
  }>(() => ({
    originalUrl: "",
    url: originalUrl,
    candidate: null,
    checking: Boolean(candidate),
    usingStorage: false,
    unavailable: false,
  }));
  const recoveryRef = useRef<StorageFallbackRecovery | null>(null);
  const current = selection.originalUrl === originalUrl
    ? selection
    : {
      originalUrl,
      url: originalUrl,
      candidate,
      checking: Boolean(candidate),
      usingStorage: false,
      unavailable: false,
    };

  useEffect(() => {
    if (!candidate) {
      setSelection({ originalUrl, url: originalUrl, candidate: null, checking: false, usingStorage: false, unavailable: false });
      return;
    }
    let active = true;
    setSelection({ originalUrl, url: "", candidate, checking: true, usingStorage: false, unavailable: false });
    void isStorageMirrorPlaylistAvailable(candidate).then((available) => {
      if (!active) return;
      const choice = chooseRecordingPlaybackSource({ candidate, playlistAvailable: available });
      setSelection({
        originalUrl,
        url: choice.url,
        candidate,
        checking: false,
        usingStorage: choice.source === "storage",
        unavailable: choice.source === "unavailable",
      });
      if (available) {
        console.info("[RecordingPlayback] Source selected", {
          videoId: candidate.videoId ?? undefined,
          source: "Storage (HLS master)",
        });
      }
    });
    return () => { active = false; };
  }, [candidate, originalUrl]);

  const fallbackToStream = useCallback((_reason = "player-error", _details: unknown = null) => {
    // Kept for existing call sites; an error must never select Bunny Stream.
    const video = videoRef.current;
    if (video && current.url) {
      video.currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    }
  }, [current.url, videoRef]);

  const handleHlsFatal = useCallback((
    details: unknown,
    recoverOrHls?: (() => void) | Hls,
    swapAudioCodec?: () => void,
    reloadSource?: ReloadStorageSource,
  ) => {
    if (recoverOrHls instanceof Hls) {
      recoveryRef.current?.handleFatal(
        details,
        () => recoverOrHls.recoverMediaError(),
        () => recoverOrHls.swapAudioCodec(),
        reloadSource,
      );
    } else {
      recoveryRef.current?.handleFatal(details, recoverOrHls, swapAudioCodec, reloadSource);
    }
  }, []);

  const setRecoveryCallback = useCallback((
    recoverMediaError: (() => void) | undefined,
    swapAudioCodec?: (() => void),
    reloadSource?: ReloadStorageSource,
  ) => {
    recoveryRef.current?.setRecoveryCallback(recoverMediaError, swapAudioCodec, reloadSource);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!selection.usingStorage || !candidate || !video) {
      recoveryRef.current?.dispose();
      recoveryRef.current = null;
      return;
    }
    const recovery = new StorageFallbackRecovery(video, candidate);
    recoveryRef.current = recovery;
    return () => {
      recovery.dispose();
      if (recoveryRef.current === recovery) recoveryRef.current = null;
    };
  }, [candidate, selection.usingStorage, videoRef]);

  return {
    url: current.url,
    candidate: current.candidate,
    checking: current.checking,
    usingStorage: current.usingStorage,
    unavailable: current.unavailable,
    sourceLabel: current.usingStorage ? "Storage (HLS)" : null,
    fallbackToStream,
    handleHlsFatal,
    setRecoveryCallback,
  };
}
