import { describe, expect, it } from "vitest";
import { clipWindowRestartAt } from "./my-clips";

describe("my clips: the clip window only applies to the main clip", () => {
  it("sends the main clip back to its start once it runs past its end", () => {
    expect(clipWindowRestartAt("main", 72, 600, 0.1, 0.12)).toBe(60);
    expect(clipWindowRestartAt("main", 70, 600, 0.1, 0.12)).toBeNull();
  });

  it("leaves the branding intro alone, even past the clip's end on the intro's own clock", () => {
    // A 10 s intro is past 0.12 × 10 s = 1.2 s almost at once; the old loop paused it there.
    expect(clipWindowRestartAt("intro", 2, 10, 0.1, 0.12)).toBeNull();
    expect(clipWindowRestartAt("intro", 9.9, 10, 0, 1)).toBeNull();
  });

  it("waits for the duration", () => {
    expect(clipWindowRestartAt("main", 5, 0, 0.1, 0.12)).toBeNull();
  });
});
