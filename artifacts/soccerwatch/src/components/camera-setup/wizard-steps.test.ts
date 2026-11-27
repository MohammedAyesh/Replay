import { describe, expect, it } from "vitest";
import { buildMarkingPoints, CAMERA_SETUP_STEPS, getCameraSetupStep, getSavedCameraSetupStep, hasUsableQualityProfile } from "./wizard-steps";

describe("camera setup marking steps", () => {
  it("asks for dimensions before marking the field", () => {
    expect(CAMERA_SETUP_STEPS).toEqual([
      "camera", "connection", "dimensions", "field", "fit", "quality", "watch",
    ]);
  });

  it("restores saved semantic steps and maps previous numeric positions", () => {
    expect(getCameraSetupStep("dimensions")).toBe("field");
    expect(getCameraSetupStep("field")).toBe("dimensions");
    expect(getCameraSetupStep("2")).toBe("dimensions");
    expect(getCameraSetupStep("3")).toBe("field");
    expect(getCameraSetupStep("field-v2")).toBe("field");
    expect(getCameraSetupStep("dimensions-v2")).toBe("dimensions");
    expect(getSavedCameraSetupStep("field")).toBe("field-v2");
    expect(getSavedCameraSetupStep("dimensions")).toBe("dimensions-v2");
    expect(getCameraSetupStep("complete")).toBe("watch");
  });

  it("allows continuing with the active or successfully applied profile", () => {
    expect(hasUsableQualityProfile("recommended", null, null)).toBe(true);
    expect(hasUsableQualityProfile(null, "saved", null)).toBe(true);
    expect(hasUsableQualityProfile(null, null, "just-applied")).toBe(true);
    expect(hasUsableQualityProfile(null, null, null)).toBe(false);
  });

  it("drops the legacy near-halfway tap from model points", () => {
    expect(buildMarkingPoints({
      nearLeft: { x: 1, y: 2 },
      nearRight: { x: 3, y: 4 },
      farRight: { x: 5, y: 6 },
      farLeft: { x: 7, y: 8 },
      halfwayNear: { x: 100, y: 110 },
      halfwayFar: { x: 9, y: 10 },
    })).toEqual({
      nearLeft: { x: 1, y: 2 },
      nearRight: { x: 3, y: 4 },
      farRight: { x: 5, y: 6 },
      farLeft: { x: 7, y: 8 },
      halfwayFar: { x: 9, y: 10 },
    });
  });
});
