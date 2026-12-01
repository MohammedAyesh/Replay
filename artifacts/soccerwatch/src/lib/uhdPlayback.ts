export type UhdPlaybackPreference = "8k" | "4k" | "hd";

export const UHD_PLAYBACK_PREFERENCE_KEY = "replay.playback-quality";

function browserStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readUhdPlaybackPreference(
  storage: Pick<Storage, "getItem"> | null = browserStorage(),
): UhdPlaybackPreference {
  try {
    const saved = storage?.getItem(UHD_PLAYBACK_PREFERENCE_KEY);
    return saved === "hd" || saved === "8k" ? saved : "4k";
  } catch {
    return "4k";
  }
}

/** Whether the viewer ever picked a quality. With none picked, the best the phone plays smoothly wins (8K first). */
export function writeUhdPlaybackPreference(
  preference: UhdPlaybackPreference,
  storage: Pick<Storage, "setItem"> | null = browserStorage(),
): void {
  try {
    storage?.setItem(UHD_PLAYBACK_PREFERENCE_KEY, preference);
  } catch {
    // Playback remains usable when browser storage is disabled or full.
  }
}

export function uhdPlaybackUrlForSource(
  source: { kind: "bunny"; videoId: string } | { kind: "ownerShare"; token: string },
  isLive = false,
): string | null {
  return storagePlaybackUrlForSource(source, "4k", isLive);
}

export function storagePlaybackUrlForSource(
  source: { kind: "bunny"; videoId: string } | { kind: "ownerShare"; token: string },
  rendition: "8k" | "4k" | "h264",
  isLive = false,
): string | null {
  if (isLive) return null;
  if (source.kind === "ownerShare") {
    return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|s-[a-f0-9]{32})$/i.test(source.token)
      ? `/w/${source.token}/manifest.m3u8`
      : null;
  }
  return storagePlaybackUrlForGuid(source.videoId, rendition);
}

export function storagePlaybackUrlForGuid(
  videoGuid: string | null | undefined,
  _rendition: "8k" | "4k" | "h264",
): string | null {
  const guid = videoGuid?.trim() ?? "";
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(guid)) {
    return null;
  }
  return uhdPlaybackUrlForGuid(guid);
}

/** Replace a Storage playlist rendition while preserving its CDN host and path prefix. */
export function directStoragePlaylistForSourceUrl(
  sourceUrl: string | null | undefined,
  _rendition: "4k" | "h264",
): string | null {
  if (!sourceUrl) return null;
  try {
    const parsed = new URL(sourceUrl, typeof window === "undefined" ? "https://replayjo.com" : window.location.origin);
    const match = parsed.pathname.match(/^(.*\/vod\/(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/)(?:play|8k|4k|uhd|720|h264)\.m3u8$/i);
    if (!match) return null;
    parsed.pathname = `${match[1]}play.m3u8`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function uhdPlaybackUrlForGuid(videoGuid: string | null | undefined): string | null {
  const guid = videoGuid?.trim() ?? "";
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(guid)) {
    return null;
  }
  return `https://replayjo.b-cdn.net/vod/${encodeURIComponent(guid.toLowerCase())}/play.m3u8`;
}

/** Resolve a 4K playlist for a Bunny Stream URL, including our proxied form. */
export function uhdPlaybackUrlForStreamUrl(streamUrl: string | null | undefined): string | null {
  if (!streamUrl) return null;
  try {
    let parsed = new URL(streamUrl, typeof window === "undefined" ? "https://replayjo.com" : window.location.origin);
    const ownerShareMatch = parsed.pathname.match(/^\/w\/((?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|s-[a-f0-9]{32}))\/manifest\.m3u8$/i);
    if (ownerShareMatch) {
      return `/w/${ownerShareMatch[1]}/manifest.m3u8`;
    }
    const upstream = parsed.searchParams.get("url");
    if (upstream) parsed = new URL(upstream);
    if (!parsed.hostname.endsWith(".b-cdn.net") && parsed.hostname !== "video.bunnycdn.com") return null;
    const storageMatch = parsed.pathname.match(/\/vod\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:play|8k|4k|uhd|720|h264)\.m3u8$/i);
    if (storageMatch?.[1]) return uhdPlaybackUrlForGuid(storageMatch[1]);
    const match = parsed.pathname.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:playlist|video)\.m3u8$/i);
    return uhdPlaybackUrlForGuid(match?.[1]);
  } catch {
    return null;
  }
}

export function isStreamlessStorageUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value, typeof window === "undefined" ? "https://replayjo.com" : window.location.origin);
    const nested = parsed.searchParams.get("url");
    if (nested && nested !== value && isStreamlessStorageUrl(nested)) return true;
    return /\/vod\/(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/(?:play|8k|4k|uhd|720|h264)\.m3u8$/i.test(parsed.pathname)
      || /^\/api\/hls-proxy\/uhd\/(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.m3u8$/i.test(parsed.pathname)
      || /^\/api\/hls-proxy\/storage\/(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/(?:8k|4k|h264)\.m3u8$/i.test(parsed.pathname)
      || /^\/(?:api\/)?w\/(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|s-[a-f0-9]{32})\/manifest\.m3u8$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export type UhdStallGuard = {
  waiting: () => void;
  recovered: () => void;
  dispose: () => void;
};

type UhdTimerHandle = ReturnType<typeof setTimeout> | number;

export function createUhdStallGuard(options: {
  onRepeatedStall: () => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => UhdTimerHandle;
  clearTimer?: (timer: UhdTimerHandle) => void;
  stallThresholdMs?: number;
  windowMs?: number;
}): UhdStallGuard {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const threshold = options.stallThresholdMs ?? 2_000;
  const windowMs = options.windowMs ?? 60_000;
  let timer: UhdTimerHandle | null = null;
  let waiting = false;
  let countedThisWait = false;
  let disposed = false;
  let longStalls: number[] = [];

  const clear = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  return {
    waiting() {
      if (disposed || waiting) return;
      waiting = true;
      countedThisWait = false;
      timer = setTimer(() => {
        timer = null;
        if (disposed || !waiting || countedThisWait) return;
        countedThisWait = true;
        const at = now();
        longStalls = longStalls.filter((time) => at - time <= windowMs);
        longStalls.push(at);
        if (longStalls.length >= 2) {
          disposed = true;
          clear();
          options.onRepeatedStall();
        }
      }, threshold);
    },
    recovered() {
      waiting = false;
      countedThisWait = false;
      clear();
    },
    dispose() {
      disposed = true;
      waiting = false;
      clear();
    },
  };
}

