import { describe, expect, it } from "vitest";
import { sourceCoordinateScale } from "./videoGeometry";

describe("analysis-to-video geometry", () => {
  it("scales 3840x1080 analysis coordinates to the 4096x1152 Storage original", () => {
    expect(sourceCoordinateScale(4096, 1152, 3840, 1080)).toEqual({
      x: 4096 / 3840,
      y: 1152 / 1080,
    });
  });

  it("leaves Bunny Stream 3840x1080 coordinates at 1:1 scale", () => {
    expect(sourceCoordinateScale(3840, 1080, 3840, 1080)).toEqual({ x: 1, y: 1 });
  });

  it("rejects invalid decoded or analysis dimensions", () => {
    expect(() => sourceCoordinateScale(0, 1152, 3840, 1080)).toThrow(RangeError);
    expect(() => sourceCoordinateScale(4096, 1152, Number.NaN, 1080)).toThrow(RangeError);
  });
});
