import { describe, expect, it } from "vitest";
import { snapPointToHalfwayGuide } from "./geometry";

describe("snapPointToHalfwayGuide", () => {
  const guide = { x1: 100, y1: 200, x2: 500, y2: 200 };

  it("projects a tap onto the guide while preserving its position along the line", () => {
    expect(snapPointToHalfwayGuide({ x: 280, y: 220 }, guide)).toEqual({ x: 280, y: 200 });
  });

  it("snaps a point exactly 40 snapshot pixels away", () => {
    expect(snapPointToHalfwayGuide({ x: 280, y: 240 }, guide)).toEqual({ x: 280, y: 200 });
  });

  it("leaves points beyond 40 pixels unchanged", () => {
    const point = { x: 280, y: 241 };
    expect(snapPointToHalfwayGuide(point, guide)).toBe(point);
  });

  it("uses the nearest point on the finite guide segment", () => {
    expect(snapPointToHalfwayGuide({ x: 510, y: 205 }, guide)).toEqual({ x: 500, y: 200 });
  });

  it("leaves taps unchanged when no guide is available", () => {
    const point = { x: 280, y: 220 };
    expect(snapPointToHalfwayGuide(point, null)).toBe(point);
  });
});
