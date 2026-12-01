import Hls from "hls.js";

/**
 * An explicit width ceiling is useful for controlled deployments, but playback
 * is otherwise allowed to use the complete ladder.  In particular, do not
 * default this to 1920: the current Bunny ladder contains a 3840-wide level.
 */
export const PLAYBACK_MAX_WIDTH: number | undefined = (() => {
  const value = import.meta.env?.VITE_PLAYBACK_MAX_WIDTH;
  if (value == null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
})();

export type HlsQualityLevel = {
  width?: number;
  height?: number;
  bitrate?: number;
  videoCodec?: string;
  frameRate?: number;
};

export type AllowedLevelOptions = {
  maxWidth?: number;
  mediaCapabilities?: MediaCapabilities;
};

/**
 * Return the original hls.js indexes that are suitable for this browser.
 *
 * The lowest level is always retained as a recovery rung, even when its
 * metadata is incomplete or the optional width override would exclude it.
 * A browser without MediaCapabilities is deliberately treated as capable:
 * hls.js/native decoding remains the source of truth in that case.
 */
export async function getAllowedHlsLevelIndexes(
  levels: readonly HlsQualityLevel[],
  options: AllowedLevelOptions = {},
): Promise<number[]> {
  if (levels.length === 0) return [];

  const mediaCapabilities = options.mediaCapabilities
    ?? (typeof navigator !== "undefined" ? navigator.mediaCapabilities : undefined);
  const canCheckDecoding = Boolean(mediaCapabilities?.decodingInfo);
  const maxWidth = options.maxWidth;
  const allowed: number[] = [];

  for (let index = 0; index < levels.length; index += 1) {
    const level = levels[index];
    let supported = true;
    if (maxWidth != null && Number.isFinite(maxWidth) && (level.width ?? 0) > maxWidth) {
      supported = false;
    }
    if (
      supported
      && canCheckDecoding
      && typeof level.width === "number"
      && Number.isFinite(level.width)
      && level.width > 0
      && typeof level.height === "number"
      && Number.isFinite(level.height)
      && level.height > 0
    ) {
      const codec = level.videoCodec || "avc1.4d401f";
      const bitrate = typeof level.bitrate === "number"
        && Number.isFinite(level.bitrate)
        && level.bitrate > 0
        ? level.bitrate
        : 1_000_000;
      const framerate = typeof level.frameRate === "number"
        && Number.isFinite(level.frameRate)
        && level.frameRate > 0
        ? level.frameRate
        : 30;
      try {
        const info = await mediaCapabilities!.decodingInfo({
          type: "media-source",
          video: {
            contentType: `video/mp4; codecs="${codec}"`,
            width: level.width,
            height: level.height,
            bitrate,
            framerate,
          },
        });
        supported = !(
          info.supported === false
          || (info.supported === true && info.smooth === false)
        );
      } catch {
        // An unsupported query is unknown, not proof that the decoder cannot
        // play this level. Let playback handle real decoder failures.
      }
    }
    if (supported) allowed.push(index);
  }

  // A lowest rung is better than an error screen, even if it failed the
  // optional capability/width check.
  if (!allowed.includes(0)) allowed.unshift(0);
  return allowed;
}

/**
 * Cap automatic ABR selection below a level that produced a fatal media
 * error.  Keeping level zero available lets hls.js recover on constrained
 * devices instead of immediately falling through to another source.
 */
export function capBelowFailedLevel(hls: Pick<Hls, "autoLevelCapping">, failedLevel: number): number {
  const belowFailed = Math.max(0, Math.floor(failedLevel) - 1);
  const cap = hls.autoLevelCapping >= 0
    ? Math.min(hls.autoLevelCapping, belowFailed)
    : belowFailed;
  hls.autoLevelCapping = cap;
  return cap;
}

/**
 * Apply the capability/optional deployment cap to an hls.js instance.
 *
 * The work is asynchronous because decodingInfo is asynchronous.  Callers do
 * not need to await this function; the manifest event is the synchronization
 * point.  ABR remains enabled and starts in automatic mode throughout.
 */
export function capPlaybackQuality(hls: Hls, maxWidth = PLAYBACK_MAX_WIDTH): () => void {
  let disposed = false;
  hls.startLevel = -1;

  const apply = () => {
    if (disposed) return;
    const levels = hls.levels;
    if (!levels.length) return;
    void getAllowedHlsLevelIndexes(levels, { maxWidth }).then((allowed) => {
      // Capability checks are async. A player can be removed while one is in
      // flight; never touch hls.js controllers after its DESTROYING event.
      if (disposed) return;
      if (levels !== hls.levels) {
        apply();
        return;
      }
      if (allowed.length === 0 || allowed.length === levels.length) {
        if (hls.autoLevelCapping < 0) hls.autoLevelCapping = -1;
        hls.startLevel = -1;
        return;
      }
      const allowedCap = Math.max(...allowed);
      hls.autoLevelCapping = hls.autoLevelCapping >= 0
        ? Math.min(hls.autoLevelCapping, allowedCap)
        : allowedCap;
      hls.startLevel = -1;
    });
  };

  const cancel = () => {
    disposed = true;
  };
  hls.on(Hls.Events.MANIFEST_PARSED, apply);
  hls.on(Hls.Events.DESTROYING, cancel);
  apply();
  return () => {
    cancel();
    hls.off(Hls.Events.MANIFEST_PARSED, apply);
    hls.off(Hls.Events.DESTROYING, cancel);
  };
}

/**
 * Storage recordings expose a 720p H.264 level first and a 4K HEVC level
 * second. Start at level zero; hls.js may climb only when its measured
 * bandwidth estimate can sustain the higher level. Small screens are capped
 * at 720p regardless of the measured connection.
 */
export function configureStorageRecordingHls(hls: Hls, video: HTMLVideoElement): () => void {
  let disposed = false;
  hls.startLevel = 0;

  const screenAllows4k = () => typeof window !== "undefined"
    && window.innerWidth >= 1280
    && window.innerHeight >= 720;

  const applyCap = () => {
    if (disposed || !hls.levels.length) return;
    const max720Index = Math.max(
      0,
      ...hls.levels.map((level, index) => (level.height ?? 0) <= 720 ? index : -1),
    );
    const highestIndex = hls.levels.length - 1;
    const cap = screenAllows4k() ? highestIndex : max720Index;
    hls.autoLevelCapping = cap;
    if (!screenAllows4k() && (hls.currentLevel < 0 || hls.currentLevel > max720Index)) {
      hls.currentLevel = max720Index;
    }
  };

  const onLevelSwitched = (_event: string, data: { level: number }) => {
    if (disposed) return;
    const level = hls.levels[data.level];
    if (!level || (level.height ?? 0) <= 720) {
      applyCap();
      return;
    }
    const measured = hls.bandwidthEstimate;
    const required = (level.bitrate ?? 0) * 1.25;
    if (!screenAllows4k() || !Number.isFinite(measured) || !Number.isFinite(required) || measured < required) {
      const max720Index = Math.max(
        0,
        ...hls.levels.map((candidate, index) => (candidate.height ?? 0) <= 720 ? index : -1),
      );
      hls.autoLevelCapping = max720Index;
      hls.currentLevel = max720Index;
    }
  };
  const cancel = () => {
    if (disposed) return;
    disposed = true;
    hls.off(Hls.Events.MANIFEST_PARSED, applyCap);
    hls.off(Hls.Events.LEVEL_SWITCHED, onLevelSwitched);
    hls.off(Hls.Events.DESTROYING, cancel);
    window.removeEventListener("resize", applyCap);
  };

  hls.on(Hls.Events.MANIFEST_PARSED, applyCap);
  hls.on(Hls.Events.LEVEL_SWITCHED, onLevelSwitched);
  hls.on(Hls.Events.DESTROYING, cancel);
  window.addEventListener("resize", applyCap);
  applyCap();

  return cancel;
}