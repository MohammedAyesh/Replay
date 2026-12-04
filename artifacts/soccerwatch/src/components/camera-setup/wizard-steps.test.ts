import { describe, expect, it } from "vitest";
import { buildMarkingPoints, calibrationInputsKey, CAMERA_SETUP_STEPS, getCameraSetupStep, getSavedCameraSetupStep, hasUsableQualityProfile } from "./wizard-steps";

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

describe("a pitch fit is only saved for the marks it was computed from", () => {
  const points = {
    nearLeft: { x: 10, y: 900 }, nearRight: { x: 3800, y: 900 }, farRight: { x: 3000, y: 300 }, farLeft: { x: 800, y: 300 },
  };
  const dims = { length: 40, width: 20, height: 4, distance: "" };
  const key = calibrationInputsKey(points, dims);

  it("matches for the same marks and dimensions", () => {
    expect(calibrationInputsKey({ ...points }, { ...dims })).toBe(key);
    expect(calibrationInputsKey(points, { ...dims, length: "40" })).toBe(key);
  });
  it("changes when a mark moves, marks are cleared, or a dimension changes", () => {
    expect(calibrationInputsKey({ ...points, farLeft: { x: 801, y: 300 } }, dims)).not.toBe(key);
    expect(calibrationInputsKey({}, dims)).not.toBe(key);
    expect(calibrationInputsKey({ ...points, halfwayFar: { x: 1900, y: 290 } }, dims)).not.toBe(key);
    expect(calibrationInputsKey(points, { ...dims, width: 25 })).not.toBe(key);
    expect(calibrationInputsKey(points, { ...dims, height: 5 })).not.toBe(key);
    expect(calibrationInputsKey(points, { ...dims, distance: "3" })).not.toBe(key);
  });

  it("the wizard clears the fit wherever calibration becomes dirty", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./CameraSetupWizard.tsx", import.meta.url), "utf8");
    const lines = source.split(/\r?\n/);
    const keepingFit = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.includes("setCalibrationDirty(true);"))
      .filter(({ index }) => !lines.slice(index, index + 15).join("\n").includes("setFitResult(null)"))
      .map(({ index }) => lines.slice(Math.max(0, index - 12), index).join("\n"));
    // Only fitPitch marks the calibration dirty without dropping the fit: it is computing the new one.
    expect(keepingFit).toHaveLength(1);
    expect(keepingFit[0]).toContain("const fitPitch = async");
    expect(source).toContain("fitInputsRef.current !== calibrationInputsKey(points, dimensions)");
  });
});
