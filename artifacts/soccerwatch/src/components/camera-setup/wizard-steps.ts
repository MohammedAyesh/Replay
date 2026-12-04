import type { CameraSetupCalibrationPoints, CameraSetupMarkingPoints } from "@workspace/api-client-react";

export const CAMERA_SETUP_STEPS = ["camera", "connection", "dimensions", "field", "fit", "quality", "watch"] as const;
export type WizardStep = typeof CAMERA_SETUP_STEPS[number];

// Saved numeric positions used the old sequence, where Mark field preceded Dimensions.
const LEGACY_NUMERIC_STEPS = ["camera", "connection", "field", "dimensions", "fit", "quality", "watch"] as const;

export function getCameraSetupStep(value?: string | null): WizardStep {
  if (value === "complete") return "watch";
  if (value === "field-v2") return "field";
  if (value === "dimensions-v2") return "dimensions";
  if (value && /^\d+$/.test(value)) {
    return mapLegacyStep(LEGACY_NUMERIC_STEPS[Number(value)]);
  }
  if (value === "field") return "dimensions";
  if (value === "dimensions") return "field";
  return CAMERA_SETUP_STEPS.includes(value as WizardStep) ? value as WizardStep : "camera";
}

export function getSavedCameraSetupStep(step: WizardStep): string {
  if (step === "field") return "field-v2";
  if (step === "dimensions") return "dimensions-v2";
  return step;
}

export function hasUsableQualityProfile(
  currentProfileId?: string | null,
  savedProfileId?: string | null,
  appliedProfileId?: string | null,
): boolean {
  return !!(currentProfileId || savedProfileId || appliedProfileId);
}

function mapLegacyStep(step?: typeof LEGACY_NUMERIC_STEPS[number]): WizardStep {
  if (step === "field") return "dimensions";
  if (step === "dimensions") return "field";
  return step && CAMERA_SETUP_STEPS.includes(step) ? step : "camera";
}

export function buildMarkingPoints(
  points: Partial<CameraSetupCalibrationPoints>,
): CameraSetupMarkingPoints | null {
  const { nearLeft, nearRight, farRight, farLeft, halfwayFar } = points;
  if (!nearLeft || !nearRight || !farRight || !farLeft) return null;
  return {
    nearLeft,
    nearRight,
    farRight,
    farLeft,
    ...(halfwayFar ? { halfwayFar } : {}),
  };
}

/**
 * What a pitch fit was computed from: the marked points and the dimensions. A fit is only saved
 * while these still match, so moving, clearing or re-detecting marks, or changing a dimension,
 * can never store an old fit with new marks.
 */
export function calibrationInputsKey(
  points: Partial<CameraSetupCalibrationPoints>,
  dimensions: { length: string | number; width: string | number; height: string | number; distance: string },
): string {
  return JSON.stringify([
    buildMarkingPoints(points),
    String(dimensions.length),
    String(dimensions.width),
    String(dimensions.height),
    String(dimensions.distance),
  ]);
}
