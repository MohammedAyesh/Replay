import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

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
const sessionFallbacks = new Map<string, number>();

function sessionFallbackStorageKey(key: string): string {
  return `replay.storage-fallback:${key}`;
}

function rememberStorageFallback(candidate: StorageMirrorCandidate, at = Date.now()): void {
  if (sessionFallbacks.size >= MAX_CACHE_ENTRIES && !sessionFallbacks.has(candidate.key)) {
    const oldest = sessionFallbacks.keys().next().value as string | undefined;
    if (oldest) {
      sessionFallbacks.delete(oldest);
      try { if (typeof window !== "undefined") window.sessionStorage.removeItem(sessionFallbackStorageKey(oldest)); } catch { /* storage unavailable */ }
    }
  }
  remember(sessionFallbacks, candidate.key, at);
  try {
    if (typeof window !== "undefined") window.sessionStorage.setItem(sessionFallbackStorageKey(candidate.key), "1");
  } catch { /* private browsing can disable session storage */ }
}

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

export function isStorageFallbackRemembered(candidate: StorageMirrorCandidate): boolean {
  if (sessionFallbacks.has(candidate.key)) return true;
  try {
    return typeof window !== "undefined"
      && window.sessionStorage.getItem(sessionFallbackStorageKey(candidate.key)) === "1";
  } catch {
    return false;
  }
}

export type PlaybackSnapshot = {
  currentTime: number;
  paused: boolean;
  playbackRate: number;
};

type RecoveryVideo = Pick<
  HTMLVideoElement,
  "currentTime" | "paused" | "playbackRate" | "addEventListener" | "removeEventListener"
>;

/** Recovers one damaged interval, then switches to Bunny Stream if it fails again. */
export class StorageFallbackRecovery {
  private recoveryAt: number | null = null;
  private recoveryStartTime = 0;
  private waitingTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private recoverMediaError: (() => void) | undefined;

  private readonly onWaiting = () => {
    if (this.disposed || this.waitingTimer || this.video.paused) return;
    this.waitingTimer = setTimeout(() => {
      this.waitingTimer = null;
      if (!this.disposed && !this.video.paused) {
        this.fail("stalled-over-8s", { event: "waiting/stalled" }, this.recoverMediaError);
      }
    }, 8_000);
  };
  private readonly onProgress = () => {
    if (this.waitingTimer) clearTimeout(this.waitingTimer);
    this.waitingTimer = null;
  };

  constructor(
    private readonly video: RecoveryVideo,
    private readonly candidate: StorageMirrorCandidate,
    private readonly onFallback: (snapshot: PlaybackSnapshot, reason: string, details: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {
    video.addEventListener("waiting", this.onWaiting);
    video.addEventListener("stalled", this.onWaiting);
    video.addEventListener("playing", this.onProgress);
    video.addEventListener("timeupdate", this.onProgress);
  }

  handleFatal(details: unknown, recoverMediaError?: () => void): void {
    if (recoverMediaError) this.recoverMediaError = recoverMediaError;
    this.fail("fatal-hls", details, this.recoverMediaError);
  }

  setRecoveryCallback(recoverMediaError: (() => void) | undefined): void {
    this.recoverMediaError = recoverMediaError;
  }

  private fail(reason: string, details: unknown, recoverMediaError?: () => void): void {
    if (this.disposed || isStorageFallbackRemembered(this.candidate)) return;
    if (!recoverMediaError) {
      this.switchToStream(reason, details);
      return;
    }
    const at = this.now();
    if (this.recoveryAt != null && at - this.recoveryAt <= 30_000) {
      this.switchToStream(reason, details);
      return;
    }
    this.clearRecoveryTimer();
    this.recoveryAt = at;
    this.recoveryStartTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
    try {
      recoverMediaError();
    } catch (error) {
      this.switchToStream("media-recovery-threw", { error, original: details });
      return;
    }
    this.recoveryTimer = setTimeout(() => {
      if (this.disposed || this.recoveryAt !== at) return;
      const progressed = Number.isFinite(this.video.currentTime)
        && this.video.currentTime > this.recoveryStartTime + 0.25;
      if (progressed) {
        this.recoveryAt = null;
        this.recoveryTimer = null;
        return;
      }
      this.switchToStream("media-recovery-no-progress", details);
    }, 30_000);
  }

  private switchToStream(reason: string, details: unknown): void {
    if (this.disposed || isStorageFallbackRemembered(this.candidate)) return;
    const currentTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
    const snapshot: PlaybackSnapshot = {
      currentTime,
      paused: this.video.paused,
      playbackRate: Number.isFinite(this.video.playbackRate) && this.video.playbackRate > 0
        ? this.video.playbackRate : 1,
    };
    rememberStorageFallback(this.candidate, this.now());
    console.warn("[storage-fallback]", {
      videoId: this.candidate.videoId ?? this.candidate.key,
      time: currentTime,
      reason,
      error: details,
    });
    this.onFallback(snapshot, reason, details);
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.waitingTimer) clearTimeout(this.waitingTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.waitingTimer = null;
    this.recoveryTimer = null;
    this.video.removeEventListener("waiting", this.onWaiting);
    this.video.removeEventListener("stalled", this.onWaiting);
    this.video.removeEventListener("playing", this.onProgress);
    this.video.removeEventListener("timeupdate", this.onProgress);
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.recoveryAt = null;
  }
}

export function resetStorageMirrorCachesForTests(): void {
  for (const key of sessionFallbacks.keys()) {
    try { if (typeof window !== "undefined") window.sessionStorage.removeItem(sessionFallbackStorageKey(key)); } catch { /* storage unavailable */ }
  }
  availabilityCache.clear();
  failedPlaybackUntil.clear();
  sessionFallbacks.clear();
}

type PlaybackSelection = {
  originalUrl: string;
  url: string;
  candidate: StorageMirrorCandidate | null;
  checking: boolean;
  usingStorage: boolean;
  fallback: boolean;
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
  sourceLabel: "Storage original (HEVC)" | "Bunny Stream" | "Bunny Stream (fallback)" | null;
  fallbackToStream: (reason?: string, details?: unknown) => void;
  handleHlsFatal: (details: unknown, recoverMediaError?: () => void) => void;
  setRecoveryCallback: (recoverMediaError: (() => void) | undefined) => void;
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
    fallback: false,
  }));
  const recoveryRef = useRef<StorageFallbackRecovery | null>(null);
  const restoreSnapshotRef = useRef<{ snapshot: PlaybackSnapshot; oldCurrentSrc: string } | null>(null);
  const current = selection.originalUrl === originalUrl
    ? selection
    : {
      originalUrl,
      url: originalUrl,
      candidate,
      checking: Boolean(candidate),
      usingStorage: false,
      fallback: false,
    };

  useEffect(() => {
    if (!candidate) {
      setSelection({ originalUrl, url: originalUrl, candidate: null, checking: false, usingStorage: false, fallback: false });
      return;
    }
    let active = true;
    setSelection({ originalUrl, url: originalUrl, candidate, checking: true, usingStorage: false, fallback: false });
    if (isStorageFallbackRemembered(candidate)) {
      setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false, fallback: true });
      console.info("[RecordingPlayback] Source selected", {
        videoId: candidate.videoId ?? undefined,
        source: "Bunny Stream (fallback)",
      });
      return () => { active = false; };
    }
    const video = videoRef.current;
    const hevcSupported = Boolean(video && supportsHevcPlayback(video));
    if (!hevcSupported) {
      console.info("[RecordingPlayback] Source selected", {
        videoId: candidate.videoId ?? undefined,
        source: "Bunny Stream",
      });
      setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false, fallback: false });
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
      setSelection({ originalUrl, url: choice.url, candidate, checking: false, usingStorage, fallback: false });
    });
    return () => { active = false; };
  }, [candidate, originalUrl, videoRef]);

  const fallbackToStream = useCallback((reason = "player-error", details: unknown = null) => {
    const video = videoRef.current;
    const snapshot: PlaybackSnapshot = {
      currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
      paused: video?.paused ?? true,
      playbackRate: video && Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
    };
    if (candidate) {
      markStorageMirrorPlaybackFailed(candidate);
      rememberStorageFallback(candidate);
      if (video) restoreSnapshotRef.current = { snapshot, oldCurrentSrc: video.currentSrc };
      console.warn("[storage-fallback]", { videoId: candidate.videoId ?? candidate.key, time: snapshot.currentTime, reason, error: details });
      console.info("[RecordingPlayback] Source selected", { videoId: candidate.videoId ?? undefined, source: "Bunny Stream (fallback)" });
    }
    setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false, fallback: Boolean(candidate) });
  }, [candidate, originalUrl, videoRef]);

  const handleHlsFatal = useCallback((details: unknown, recoverMediaError?: () => void) => {
    recoveryRef.current?.handleFatal(details, recoverMediaError);
  }, []);
  const setRecoveryCallback = useCallback((recoverMediaError: (() => void) | undefined) => {
    recoveryRef.current?.setRecoveryCallback(recoverMediaError);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!selection.usingStorage || !candidate || !video) {
      recoveryRef.current?.dispose();
      recoveryRef.current = null;
      return;
    }
    const recovery = new StorageFallbackRecovery(video, candidate, (snapshot, reason, details) => {
      restoreSnapshotRef.current = { snapshot, oldCurrentSrc: video.currentSrc };
      markStorageMirrorPlaybackFailed(candidate);
      rememberStorageFallback(candidate);
      console.info("[RecordingPlayback] Source selected", { videoId: candidate.videoId ?? undefined, source: "Bunny Stream (fallback)" });
      setSelection({ originalUrl, url: originalUrl, candidate, checking: false, usingStorage: false, fallback: true });
    });
    recoveryRef.current = recovery;
    return () => {
      recovery.dispose();
      if (recoveryRef.current === recovery) recoveryRef.current = null;
    };
  }, [candidate, originalUrl, selection.usingStorage, videoRef]);

  useEffect(() => {
    const restore = restoreSnapshotRef.current;
    const video = videoRef.current;
    if (!restore || selection.usingStorage || selection.checking || !video) return;
    let sourceChanged = false;
    let completed = false;
    let seekListener: (() => void) | null = null;
    const cleanup = () => {
      video.removeEventListener("emptied", markSourceChanged);
      video.removeEventListener("loadstart", markSourceChanged);
      video.removeEventListener("loadedmetadata", onMetadata);
      if (seekListener) video.removeEventListener("seeked", seekListener);
    };
    const markSourceChanged = () => { sourceChanged = true; };
    const finish = () => {
      if (completed) return;
      completed = true;
      video.playbackRate = restore.snapshot.playbackRate;
      if (restore.snapshot.paused) video.pause();
      else void video.play().catch(() => undefined);
      restoreSnapshotRef.current = null;
      cleanup();
    };
    const onMetadata = () => {
      if (!sourceChanged && video.currentSrc === restore.oldCurrentSrc) return;
      const target = Math.max(0, restore.snapshot.currentTime);
      video.playbackRate = restore.snapshot.playbackRate;
      video.currentTime = Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(target, Math.max(0, video.duration - 0.05))
        : target;
      if (Math.abs(video.currentTime - target) < 0.2) window.requestAnimationFrame(finish);
      else {
        seekListener = finish;
        video.addEventListener("seeked", seekListener, { once: true });
      }
    };
    video.addEventListener("emptied", markSourceChanged);
    video.addEventListener("loadstart", markSourceChanged);
    video.addEventListener("loadedmetadata", onMetadata);
    return cleanup;
  }, [selection.checking, selection.usingStorage, selection.url, videoRef]);

  return {
    url: current.url,
    candidate: current.candidate,
    checking: current.checking,
    usingStorage: current.usingStorage,
    sourceLabel: current.candidate && !current.checking
      ? current.usingStorage ? "Storage original (HEVC)" : current.fallback ? "Bunny Stream (fallback)" : "Bunny Stream"
      : null,
    fallbackToStream,
    handleHlsFatal,
    setRecoveryCallback,
  };
}
