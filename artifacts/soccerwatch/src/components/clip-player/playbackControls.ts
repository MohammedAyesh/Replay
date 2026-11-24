export const DEFAULT_FRAME_RATE = 20;
export const PLAYBACK_SPEEDS = [0.25, 0.5, 1] as const;

export function frameDurationSeconds(frameRate?: number | null): number {
  return 1 / (typeof frameRate === "number" && Number.isFinite(frameRate) && frameRate > 0
    ? frameRate
    : DEFAULT_FRAME_RATE);
}

export function playbackSpeedForKey(key: string): number | null {
  if (key === "1") return PLAYBACK_SPEEDS[0];
  if (key === "2") return PLAYBACK_SPEEDS[1];
  if (key === "3") return PLAYBACK_SPEEDS[2];
  return null;
}

export function playbackStepForKey(key: string, shiftKey: boolean, frameRate?: number | null): number | null {
  const frameDuration = frameDurationSeconds(frameRate);
  if (key === "ArrowLeft") return shiftKey ? -1 : -frameDuration;
  if (key === "ArrowRight") return shiftKey ? 1 : frameDuration;
  if (key === ",") return -2 * frameDuration;
  if (key === ".") return 2 * frameDuration;
  return null;
}