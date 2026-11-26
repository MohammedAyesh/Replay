export * from "./generated/api";
export * from "./generated/types";
// Orval gives mixed path/query operations the same Params name for the
// generated path schema and query type. Prefer the runtime Zod schema and
// retain the query-shape type under a distinct name.
export { ListAcademyConsoleRegistrationsParams } from "./generated/api";
export type {
  ListAcademyConsoleRegistrationsParams as ListAcademyConsoleRegistrationsQuery,
} from "./generated/types";
export {
  ApplyOwnerCameraSetupProfileParams,
  CaptureOwnerCameraSetupSnapshotParams,
  DetectAdminCameraSetupLinesBody,
  DetectOwnerCameraSetupLinesBody,
  DetectOwnerCameraSetupLinesParams,
  FinishOwnerCameraSetupParams,
  FitOwnerCameraSetupPitchParams,
  GetOwnerCameraSetupCameraParams,
  GetOwnerCameraSetupDetectedSnapshotParams,
  GetOwnerCameraSetupHealthParams,
  GetOwnerCameraSetupOverlayParams,
  GetOwnerCameraSetupProfilesParams,
  GetOwnerCameraSetupSnapshotParams,
  GetOwnerCameraSetupStatusParams,
  SaveOwnerCameraSetupCalibrationParams,
  StartOwnerCameraSetupLiveParams,
  StopOwnerCameraSetupLiveParams,
  UpdateOwnerCameraSetupCameraParams,
} from "./generated/api";
export type {
  ApplyOwnerCameraSetupProfileParams as ApplyOwnerCameraSetupProfileQuery,
  CaptureOwnerCameraSetupSnapshotParams as CaptureOwnerCameraSetupSnapshotQuery,
  DetectOwnerCameraSetupLinesParams as DetectOwnerCameraSetupLinesQuery,
  FinishOwnerCameraSetupParams as FinishOwnerCameraSetupQuery,
  FitOwnerCameraSetupPitchParams as FitOwnerCameraSetupPitchQuery,
  GetOwnerCameraSetupCameraParams as GetOwnerCameraSetupCameraQuery,
  GetOwnerCameraSetupDetectedSnapshotParams as GetOwnerCameraSetupDetectedSnapshotQuery,
  GetOwnerCameraSetupHealthParams as GetOwnerCameraSetupHealthQuery,
  GetOwnerCameraSetupOverlayParams as GetOwnerCameraSetupOverlayQuery,
  GetOwnerCameraSetupProfilesParams as GetOwnerCameraSetupProfilesQuery,
  GetOwnerCameraSetupSnapshotParams as GetOwnerCameraSetupSnapshotQuery,
  GetOwnerCameraSetupStatusParams as GetOwnerCameraSetupStatusQuery,
  SaveOwnerCameraSetupCalibrationParams as SaveOwnerCameraSetupCalibrationQuery,
  StartOwnerCameraSetupLiveParams as StartOwnerCameraSetupLiveQuery,
  StopOwnerCameraSetupLiveParams as StopOwnerCameraSetupLiveQuery,
  UpdateOwnerCameraSetupCameraParams as UpdateOwnerCameraSetupCameraQuery,
} from "./generated/types";
export * from "./recordingSchedule";
export * from "./videoTitle";
export * from "./statsRanking";

import * as z from "zod";
import { updateProfileBodyOneAgeMin, updateProfileBodyOneAgeMax } from "./generated/api";

// Override: enforce integer age (Orval generates zod.number() for OpenAPI integer,
// which accepts floats; this shadow export adds .int() to match the spec intent)
export const UpdateProfileBody = z.object({
  profileType: z.literal("guardian"),
  name: z.string(),
  phone: z.string(),
}).or(z.object({
  name: z.string(),
  phone: z.string(),
  position: z.enum(["goalkeeper", "defender", "midfielder", "forward"]),
  age: z
    .number()
    .int()
    .min(updateProfileBodyOneAgeMin)
    .max(updateProfileBodyOneAgeMax),
  gender: z.enum(["male", "female", "prefer_not_to_say"]),
}));
export * from "./creativeScene";
export * from "./creativeMotion";
export * from "./creativeTemplates";
export * from "./templateFiles";
export * from "./creativePacks";
export * from "./creativeFonts";
export * from "./playerPhotos";
export * from "./creativeMusic";
export * from "./phoneCapture";
export * from "./ballTrail";
export * from "./coachBoard";
export * from "./coachPitch";
export * from "./playerReel";
