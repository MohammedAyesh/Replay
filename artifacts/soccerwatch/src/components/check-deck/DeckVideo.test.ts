import { describe, expect, it } from "vitest";
import { focusAt } from "./DeckVideo";

describe("focusAt", () => {
  const focus = [
    [1, 0.2, 0.4, 0.02, 0.07],
    [1.25, 0.3, 0.5, 0.02, 0.07],
    [4, 0.8, 0.5, 0.02, 0.07],
    [4.25, 0.9, 0.5, 0.02, 0.07],
  ] as [number, number, number, number, number][];

  it("interpolates while tracking is continuous", () => {
    expect(focusAt(focus, 1.125)?.[1]).toBeCloseTo(0.25);
  });

  it("hides the marker during a long tracking gap", () => {
    expect(focusAt(focus, 2)).toBeNull();
  });

  it("does not keep a stale point on screen after the timeline ends", () => {
    expect(focusAt(focus, 5)).toBeNull();
  });
});
