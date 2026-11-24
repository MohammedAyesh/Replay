import { describe, expect, it } from "vitest";
import {
  DEFAULT_FRAME_RATE,
  frameDurationSeconds,
  PLAYBACK_SPEEDS,
  playbackSpeedForKey,
  playbackStepForKey,
} from "./playbackControls";

describe("VAR playback controls", () => {
  it("uses the supplied source rate, falling back only when unknown", () => {
    expect(DEFAULT_FRAME_RATE).toBe(20);
    expect(frameDurationSeconds(25)).toBe(0.04);
    expect(frameDurationSeconds(30)).toBeCloseTo(1 / 30);
    expect(frameDurationSeconds()).toBe(0.05);
    expect(frameDurationSeconds(0)).toBe(0.05);
  });

  it("exposes slow-motion speeds on the number keys", () => {
    expect(PLAYBACK_SPEEDS).toEqual([0.25, 0.5, 1]);
    expect(playbackSpeedForKey("1")).toBe(0.25);
    expect(playbackSpeedForKey("2")).toBe(0.5);
    expect(playbackSpeedForKey("3")).toBe(1);
    expect(playbackSpeedForKey("4")).toBeNull();
  });

  it("maps frame steps using the source rate", () => {
    expect(playbackStepForKey("ArrowLeft", false, 25)).toBe(-0.04);
    expect(playbackStepForKey("ArrowRight", false, 25)).toBe(0.04);
    expect(playbackStepForKey("ArrowLeft", true)).toBe(-1);
    expect(playbackStepForKey("ArrowRight", true)).toBe(1);
    expect(playbackStepForKey(",", false, 25)).toBe(-0.08);
    expect(playbackStepForKey(".", false, 25)).toBe(0.08);
    expect(playbackStepForKey("j", false)).toBeNull();
    expect(playbackStepForKey("l", false)).toBeNull();
  });
});