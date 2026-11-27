import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod/v4";
import {
  cameraKitsTable,
  camerasTable,
  db,
  fieldOwnersTable,
  fieldsTable,
} from "@workspace/db";
import { getLocalUserRecord, unauthenticatedResponse } from "../lib/clerkUserBridge";
import { readCameraSetupOverlay, writeCameraSetupOverlay } from "../lib/claimMatchStorage";
import { liveCameraAlias } from "../lib/liveCameras";
import { parsePitchModel, PITCH_MODEL_COORDINATE_LIMIT } from "../lib/pitchModel";
import { controlFetch } from "./contabo";

const router: IRouter = Router();
type Scope = "admin" | "owner";
type SetupStep = "camera" | "connection" | "field" | "dimensions" | "field-v2" | "dimensions-v2" | "fit" | "quality" | "watch" | "complete" | "online-by-uid";
type LocalUser = NonNullable<Awaited<ReturnType<typeof getLocalUserRecord>>>;

const CAMERA_ID = /^[A-Za-z0-9._-]{1,64}$/;
const VPS_CAMERA_ID = /^(?:camera|cam)([1-9]\d{0,2})$/;
const setupSteps: SetupStep[] = ["camera", "connection", "field", "dimensions", "field-v2", "dimensions-v2", "fit", "quality", "watch", "complete", "online-by-uid"];
const REOLINK_UID = /^9527[0-9A-Z]{12}$/;
const probeUidBody = z.object({ uid: z.string().regex(REOLINK_UID) }).strict();
const createByUidBody = z.object({
  uid: z.string().regex(REOLINK_UID),
  fieldId: z.number().int().positive(),
  model: z.string().trim().max(120).nullable(),
  firmware: z.string().trim().max(120).nullable(),
}).strict();
const uidProbeResponse = z.object({
  online: z.boolean(),
  loggedIn: z.boolean(),
  alreadyManaged: z.boolean().optional().default(false),
  model: z.string().nullable(),
  firmware: z.string().nullable(),
  path: z.string().nullable(),
  error: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
const uidProbeLastRequest = new Map<number, number>();
const imagePoint = z.object({
  x: z.number().finite().nonnegative(),
  y: z.number().finite().nonnegative(),
});
const calibrationPoints = z.object({
  nearLeft: imagePoint,
  nearRight: imagePoint,
  farRight: imagePoint,
  farLeft: imagePoint,
  halfwayFar: imagePoint.optional(),
});
const pitchPoints = z.object({
  nearLeft: imagePoint,
  nearRight: imagePoint,
  farRight: imagePoint,
  farLeft: imagePoint,
  halfwayFar: imagePoint.optional(),
}).strict();
const halfwayGuide = z.object({
  x1: z.number().finite().nonnegative(),
  y1: z.number().finite().nonnegative(),
  x2: z.number().finite().nonnegative(),
  y2: z.number().finite().nonnegative(),
}).strict();
const pitchModelInput = z.object({
  imageWidth: z.number().finite().positive(),
  imageHeight: z.number().finite().positive(),
  points: pitchPoints,
  halfwayGuide: halfwayGuide.optional(),
  lengthM: z.number().finite().min(15).max(120),
  widthM: z.number().finite().min(10).max(90),
  cameraHeightM: z.number().finite().min(1).max(20),
}).strict();
const detectLinesBody = z.object({
  snapshotId: z.string().min(1).max(160).optional(),
});
const createCameraBody = z.object({
  id: z.string().regex(/^camera[1-9]\d{0,2}$/),
  name: z.string().trim().min(1).max(120),
  model: z.string().trim().max(120).nullable().optional(),
  host: z.string().trim().max(253).nullable().optional(),
  fieldId: z.number().int().positive(),
});
const patchCameraBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().max(120).nullable().optional(),
  host: z.string().trim().max(253).nullable().optional(),
  firmware: z.string().trim().max(120).nullable().optional(),
  fieldId: z.number().int().positive().optional(),
  onboardingStep: z.enum(setupSteps).nullable().optional(),
  fieldLengthM: z.number().finite().min(15).max(120).nullable().optional(),
  fieldWidthM: z.number().finite().min(10).max(90).nullable().optional(),
  cameraHeightM: z.number().finite().min(1).max(20).nullable().optional(),
  distanceFromTouchlineM: z.number().finite().min(0).max(100).nullable().optional(),
  calibrationPoints: calibrationPoints.nullable().optional(),
});
const fitBody = pitchModelInput.extend({
  snapshotId: z.string().min(1).max(160),
  distanceFromTouchlineM: z.number().finite().min(0).max(100).optional(),
}).strict();
const saveCalibrationBody = z.object({
  pitchModel: z.unknown(),
  points: calibrationPoints,
  lengthM: z.number().finite().min(15).max(120),
  widthM: z.number().finite().min(10).max(90),
  cameraHeightM: z.number().finite().min(1).max(20),
  distanceFromTouchlineM: z.number().finite().min(0).max(100).nullable().optional(),
  errorPx: z.number().finite().nonnegative(),
  overlayJpegBase64: z.string().min(1).max(8_000_000),
});
function calibrationGridError(pitchModel: unknown): string | undefined {
  if (!pitchModel || typeof pitchModel !== "object" || Array.isArray(pitchModel)) {
    return "Pitch model grid must be 65 rows by 193 columns";
  }
  const grid = (pitchModel as { grid?: unknown }).grid;
  if (
    !Array.isArray(grid)
    || grid.length !== 65
    || grid.some((row) => !Array.isArray(row) || row.length !== 193)
  ) {
    return "Pitch model grid must be 65 rows by 193 columns";
  }
  for (const row of grid) {
    for (const cell of row) {
      if (!cell || typeof cell !== "object" || Array.isArray(cell)) {
        return "Pitch model grid cells must contain finite x and y numbers";
      }
      const { x, y } = cell as { x?: unknown; y?: unknown };
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
        return "Pitch model grid cells must contain finite x and y numbers";
      }
      if (Math.abs(x) > PITCH_MODEL_COORDINATE_LIMIT || Math.abs(y) > PITCH_MODEL_COORDINATE_LIMIT) {
        return "Pitch model grid values must be within [-400, 400]";
      }
    }
  }
  return undefined;
}
const applyProfileBody = z.object({ id: z.string().trim().min(1).max(120) });

function cameraIdFromRequest(req: Request): string | null {
  const id = Array.isArray(req.params.cameraId) ? req.params.cameraId[0] : req.params.cameraId;
  return id && CAMERA_ID.test(id) ? id : null;
}

function vpsCameraName(cameraId: string): string | null {
  const match = VPS_CAMERA_ID.exec(cameraId);
  return match ? `cam${match[1]}` : null;
}

async function authenticatedUser(req: Request, res: Response, scope: Scope): Promise<LocalUser | null> {
  const user = await getLocalUserRecord(req);
  if (!user) {
    unauthenticatedResponse(res, req);
    return null;
  }
  if (scope === "admin" && !user.isAdmin) {
    res.status(403).json({ error: "Admin access required" });
    return null;
  }
  if (scope === "owner" && !user.isAdmin) {
    const [owned] = await db
      .select({ fieldId: fieldOwnersTable.fieldId })
      .from(fieldOwnersTable)
      .where(eq(fieldOwnersTable.userId, user.id))
      .limit(1);
    if (!owned) {
      res.status(403).json({ error: "Owner or admin access required" });
      return null;
    }
  }
  return user;
}

function requestedFieldId(req: Request): number | null {
  const raw = req.query.fieldId;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const fieldId = Number(value);
  return Number.isSafeInteger(fieldId) && fieldId > 0 ? fieldId : null;
}

async function cameraFieldAccess(
  req: Request,
  res: Response,
  user: LocalUser,
  scope: Scope,
  cameraId: string,
): Promise<number | null | undefined> {
  if (scope === "admin" || user.isAdmin) return requestedFieldId(req);

  const chosenFieldId = requestedFieldId(req);
  const owned = await db
    .select({ id: fieldsTable.id })
    .from(fieldsTable)
    .innerJoin(fieldOwnersTable, eq(fieldOwnersTable.fieldId, fieldsTable.id))
    .where(and(
      eq(fieldOwnersTable.userId, user.id),
      eq(fieldsTable.cameraId, cameraId),
      eq(fieldsTable.isHidden, false),
      chosenFieldId ? eq(fieldsTable.id, chosenFieldId) : undefined,
    ))
    .limit(1);
  if (!owned[0]) {
    res.status(403).json({ error: "This camera is not assigned to one of your fields." });
    return undefined;
  }
  return owned[0].id;
}

async function getOrCreateCamera(cameraId: string, fieldId?: number | null) {
  let [camera] = await db.select().from(camerasTable).where(eq(camerasTable.id, cameraId)).limit(1);
  if (!camera) {
    await db.insert(camerasTable).values({
      id: cameraId,
      name: cameraId,
      ...(fieldId ? { fieldId } : {}),
    }).onConflictDoNothing();
    [camera] = await db.select().from(camerasTable).where(eq(camerasTable.id, cameraId)).limit(1);
  } else if (fieldId && !camera.fieldId) {
    await db.update(camerasTable)
      .set({ fieldId, updatedAt: new Date() })
      .where(and(eq(camerasTable.id, cameraId), isNull(camerasTable.fieldId)));
    [camera] = await db.select().from(camerasTable).where(eq(camerasTable.id, cameraId)).limit(1);
  }
  return camera ?? null;
}

function cameraDto(
  camera: NonNullable<Awaited<ReturnType<typeof getOrCreateCamera>>>,
  scope: Scope,
  fieldName: string | null = null,
  fieldIdOverride?: number | null,
) {
  return {
    id: camera.id,
    name: camera.name || camera.id,
    model: camera.model ?? null,
    host: camera.host ?? null,
    firmware: camera.firmware ?? null,
    fieldId: fieldIdOverride === undefined ? camera.fieldId ?? null : fieldIdOverride,
    fieldName,
    fieldLengthM: camera.fieldLengthM ?? null,
    fieldWidthM: camera.fieldWidthM ?? null,
    cameraHeightM: camera.cameraHeightM ?? null,
    distanceFromTouchlineM: camera.distanceFromTouchlineM ?? null,
    calibrationPoints: camera.calibrationPoints ?? null,
    calibrationOverlayUrl: camera.calibrationOverlayUrl
      ? `/api/${scope}/camera-setup/${encodeURIComponent(camera.id)}/overlay`
      : null,
    calibrationErrorPx: camera.calibrationErrorPx ?? null,
    qualityProfile: camera.qualityProfile ?? null,
    onboardingStep: camera.onboardingStep ?? null,
    onboardedAt: camera.onboardedAt?.toISOString() ?? null,
    pitchModel: camera.pitchModel ?? null,
    pitchModelUpdatedAt: camera.pitchModelUpdatedAt?.toISOString() ?? null,
  };
}

async function getKitFieldIds(): Promise<Set<number>> {
  const rows = await db.select({ fieldId: cameraKitsTable.fieldId }).from(cameraKitsTable);
  return new Set(rows.flatMap((row) => row.fieldId == null ? [] : [row.fieldId]));
}

async function adminCameraList() {
  const [rows, fieldRows, kitRows] = await Promise.all([
    db.select().from(camerasTable),
    db.select({
      id: fieldsTable.id,
      name: fieldsTable.name,
      cameraId: fieldsTable.cameraId,
      isHidden: fieldsTable.isHidden,
    }).from(fieldsTable),
    db.select({ cameraId: cameraKitsTable.cameraId, fieldId: cameraKitsTable.fieldId }).from(cameraKitsTable),
  ]);
  const kitFieldIds = new Set(kitRows.flatMap((row) => row.fieldId == null ? [] : [row.fieldId]));
  const visibleFields = fieldRows.filter((field) => !field.isHidden && !kitFieldIds.has(field.id));
  const visibleFieldIds = new Set(visibleFields.map((field) => field.id));
  const kitCameraIds = new Set(kitRows.map((row) => row.cameraId));
  const visibleCameraIds = new Set(visibleFields.flatMap((field) => field.cameraId ? [field.cameraId] : []));
  const camerasById = new Map<string, typeof rows[number]>();
  for (const camera of rows) {
    if (camera.fieldId && !visibleFieldIds.has(camera.fieldId)) continue;
    if (kitCameraIds.has(camera.id) && !visibleCameraIds.has(camera.id)) continue;
    camerasById.set(camera.id, camera);
  }
  for (const field of visibleFields) {
    if (!field.cameraId) continue;
    const camera = await getOrCreateCamera(field.cameraId, field.id);
    if (camera) camerasById.set(field.cameraId, camera);
  }

  const fieldsByCamera = new Map<string, Array<{ id: number; name: string }>>();
  for (const field of visibleFields) {
    if (!field.cameraId) continue;
    const entries = fieldsByCamera.get(field.cameraId) ?? [];
    entries.push({ id: field.id, name: field.name });
    fieldsByCamera.set(field.cameraId, entries);
  }

  return {
    cameras: [...camerasById.values()].sort((a, b) => a.id.localeCompare(b.id)).map((camera) => ({
      ...cameraDto(camera, "admin", camera.fieldId
        ? visibleFields.find((field) => field.id === camera.fieldId)?.name ?? null
        : null),
      fields: fieldsByCamera.get(camera.id) ?? [],
    })),
    fields: visibleFields.map((field) => ({ id: field.id, name: field.name, cameraId: field.cameraId })),
  };
}

async function ownerCameraList(user: LocalUser) {
  const [rows, kitFieldIds] = await Promise.all([
    db.select({
      id: fieldsTable.id,
      name: fieldsTable.name,
      cameraId: fieldsTable.cameraId,
    })
      .from(fieldsTable)
      .innerJoin(fieldOwnersTable, eq(fieldOwnersTable.fieldId, fieldsTable.id))
      .where(and(
        eq(fieldOwnersTable.userId, user.id),
        eq(fieldsTable.isHidden, false),
      )),
    getKitFieldIds(),
  ]);
  const ownedFields = rows.filter((field) => !kitFieldIds.has(field.id));
  const cameras = [];
  for (const field of ownedFields) {
    if (!field.cameraId) continue;
    const camera = await getOrCreateCamera(field.cameraId, field.id);
    if (camera) cameras.push({
      ...cameraDto(camera, "owner", field.name),
      fieldId: field.id,
      fields: [{ id: field.id, name: field.name }],
    });
  }
  return { cameras, fields: ownedFields.map(({ id, name, cameraId }) => ({ id, name, cameraId: cameraId ?? null })) };
}

function safeUpstreamMessage(body: unknown): string {
  if (typeof body === "string") return body.replace(/[\r\n]+/g, " ").slice(0, 240);
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const detail = [record.error, record.message, record.detail].find((value) => typeof value === "string");
    if (typeof detail === "string") return detail.replace(/[\r\n]+/g, " ").slice(0, 240);
  }
  return "The camera service did not respond successfully.";
}

async function controlJson(
  res: Response,
  path: string,
  options: RequestInit = {},
  timeoutMs = 20_000,
): Promise<unknown | undefined> {
  try {
    const result = await controlFetch(path, options, timeoutMs);
    if (!result.ok) {
      res.status(502).json({
        error: `Camera service unavailable (HTTP ${result.status}): ${safeUpstreamMessage(result.body)}`,
      });
      return undefined;
    }
    return result.body;
  } catch {
    res.status(502).json({ error: "Camera service unavailable. Check the control service and try again." });
    return undefined;
  }
}

async function controlJpeg(res: Response, path: string): Promise<void> {
  try {
    const result = await controlFetch(path, {}, 20_000);
    if (!result.ok) {
      res.status(502).json({
        error: `Camera service unavailable (HTTP ${result.status}): ${safeUpstreamMessage(result.body)}`,
      });
      return;
    }
    if (!Buffer.isBuffer(result.body) || !result.body.length) {
      res.status(502).json({ error: "Camera service did not return a JPEG image." });
      return;
    }
    res.set({
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    }).send(result.body);
  } catch {
    res.status(502).json({ error: "Camera service unavailable. Check the control service and try again." });
  }
}

function addScopeRoutes(scope: Scope) {
  const scopedRouter = Router();
  const base = `/${scope}/camera-setup`;

  scopedRouter.get("/cameras", async (req, res): Promise<void> => {
    const user = await authenticatedUser(req, res, scope);
    if (!user) return;
    try {
      res.json(scope === "admin" ? await adminCameraList() : await ownerCameraList(user));
    } catch {
      res.status(500).json({ error: "Could not load camera setup data." });
    }
  });

  scopedRouter.post("/by-uid/probe", async (req, res): Promise<void> => {
    const user = await authenticatedUser(req, res, scope);
    if (!user) return;
    const parsed = probeUidBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Enter a valid Reolink camera ID." });
      return;
    }
    const now = Date.now();
    const lastRequest = uidProbeLastRequest.get(user.id);
    if (lastRequest != null && now - lastRequest < 8_000) {
      res.status(429).json({ error: "Please wait before checking for the camera again." });
      return;
    }
    uidProbeLastRequest.set(user.id, now);

    const upstream = await controlJson(
      res,
      "/onboard/by-uid/probe",
      { method: "POST", body: JSON.stringify({ uid: parsed.data.uid }) },
      60_000,
    );
    if (upstream === undefined) return;
    const result = uidProbeResponse.safeParse(upstream);
    if (!result.success) {
      res.status(502).json({ error: "Camera service returned an invalid discovery response." });
      return;
    }
    res.json({ uid: parsed.data.uid, ...result.data });
  });

  scopedRouter.post("/by-uid", async (req, res): Promise<void> => {
    const user = await authenticatedUser(req, res, scope);
    if (!user) return;
    const parsed = createByUidBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Camera ID, field, model, and firmware are required." });
      return;
    }

    const duplicate = await db.select({ id: camerasTable.id }).from(camerasTable)
      .where(eq(camerasTable.uid, parsed.data.uid)).limit(1);
    if (duplicate[0]) {
      res.status(409).json({
        error: "This camera is already registered.",
        ...(scope === "admin" ? { cameraId: duplicate[0].id } : {}),
      });
      return;
    }

    const kitFieldIds = await getKitFieldIds();
    let fieldQuery = db.select({
      id: fieldsTable.id,
      name: fieldsTable.name,
      cameraId: fieldsTable.cameraId,
    }).from(fieldsTable)
      .where(and(
        eq(fieldsTable.id, parsed.data.fieldId),
        eq(fieldsTable.isHidden, false),
        isNull(fieldsTable.cameraId),
      ));
    const fieldRows = scope === "owner" && !user.isAdmin
      ? await db.select({
          id: fieldsTable.id,
          name: fieldsTable.name,
          cameraId: fieldsTable.cameraId,
        }).from(fieldsTable)
          .innerJoin(fieldOwnersTable, eq(fieldOwnersTable.fieldId, fieldsTable.id))
          .where(and(
            eq(fieldOwnersTable.userId, user.id),
            eq(fieldsTable.id, parsed.data.fieldId),
            eq(fieldsTable.isHidden, false),
            isNull(fieldsTable.cameraId),
          ))
      : await fieldQuery;
    const field = fieldRows[0];
    if (!field) {
      res.status(scope === "admin" ? 404 : 403).json({
        error: scope === "admin" ? "Choose an available field." : "Choose an available field that belongs to you.",
      });
      return;
    }
    if (kitFieldIds.has(field.id)) {
      res.status(409).json({ error: "Portable kit fields use their separate setup flow." });
      return;
    }

    try {
      const created = await db.transaction(async (tx) => {
        const [ownedField] = scope === "owner" && !user.isAdmin
          ? await tx.select({ id: fieldsTable.id, name: fieldsTable.name })
              .from(fieldsTable)
              .innerJoin(fieldOwnersTable, eq(fieldOwnersTable.fieldId, fieldsTable.id))
              .where(and(
                eq(fieldOwnersTable.userId, user.id),
                eq(fieldsTable.id, parsed.data.fieldId),
                eq(fieldsTable.isHidden, false),
                isNull(fieldsTable.cameraId),
              ))
              .limit(1)
          : await tx.select({ id: fieldsTable.id, name: fieldsTable.name })
              .from(fieldsTable)
              .where(and(
                eq(fieldsTable.id, parsed.data.fieldId),
                eq(fieldsTable.isHidden, false),
                isNull(fieldsTable.cameraId),
              ))
              .limit(1);
        if (!ownedField) throw new Error("FIELD_UNAVAILABLE");

        const [cameraRows, fieldCameraRows] = await Promise.all([
          tx.select({ id: camerasTable.id }).from(camerasTable),
          tx.select({ cameraId: fieldsTable.cameraId }).from(fieldsTable).where(isNotNull(fieldsTable.cameraId)),
        ]);
        const usedIds = new Set([
          ...cameraRows.map(({ id }) => id),
          ...fieldCameraRows.flatMap(({ cameraId }) => cameraId ? [cameraId] : []),
        ]);
        let logicalId: string | undefined;
        for (let candidate = 1; candidate <= 999; candidate += 1) {
          const id = `camera${candidate}`;
          if (!usedIds.has(id)) { logicalId = id; break; }
        }
        if (!logicalId) throw new Error("NO_CAMERA_IDS");

        const [claimedField] = await tx.update(fieldsTable)
          .set({ cameraId: logicalId })
          .where(and(
            eq(fieldsTable.id, ownedField.id),
            eq(fieldsTable.isHidden, false),
            isNull(fieldsTable.cameraId),
          ))
          .returning({ id: fieldsTable.id, name: fieldsTable.name });
        if (!claimedField) throw new Error("FIELD_UNAVAILABLE");

        const [camera] = await tx.insert(camerasTable).values({
          id: logicalId,
          name: parsed.data.model ?? "Reolink camera",
          model: parsed.data.model,
          firmware: parsed.data.firmware,
          uid: parsed.data.uid,
          fieldId: claimedField.id,
          onboardingStep: "online-by-uid",
        }).returning();
        return { camera, field: claimedField };
      });
      res.status(201).json({
        ...cameraDto(created.camera, scope, created.field.name),
        fields: [{ id: created.field.id, name: created.field.name }],
      });
    } catch (error) {
      if (error instanceof Error && error.message === "NO_CAMERA_IDS") {
        res.status(409).json({ error: "No camera number is available. Contact an administrator." });
        return;
      }
      if (error instanceof Error && error.message === "FIELD_UNAVAILABLE") {
        res.status(scope === "admin" ? 409 : 403).json({
          error: scope === "admin" ? "That field was just assigned a camera. Refresh and try again." : "Choose an available field that belongs to you.",
        });
        return;
      }
      const [racedDuplicate] = await db.select({ id: camerasTable.id }).from(camerasTable)
        .where(eq(camerasTable.uid, parsed.data.uid)).limit(1);
      if (racedDuplicate) {
        res.status(409).json({
          error: "This camera is already registered.",
          ...(scope === "admin" ? { cameraId: racedDuplicate.id } : {}),
        });
        return;
      }
      res.status(409).json({ error: "The camera could not be added. Refresh and try again." });
    }
  });

  if (scope === "admin") {
    scopedRouter.post("/cameras", async (req, res): Promise<void> => {
      const user = await authenticatedUser(req, res, scope);
      if (!user) return;
      const parsed = createCameraBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid camera details." });
        return;
      }
      const field = await db.select().from(fieldsTable)
        .where(and(eq(fieldsTable.id, parsed.data.fieldId), eq(fieldsTable.isHidden, false)))
        .limit(1);
      if (!field[0]) {
        res.status(404).json({ error: "Choose an available field." });
        return;
      }
      if ((await getKitFieldIds()).has(field[0].id)) {
        res.status(409).json({ error: "Portable kit fields use their separate setup flow." });
        return;
      }
      const existing = await db.select({ id: camerasTable.id }).from(camerasTable)
        .where(eq(camerasTable.id, parsed.data.id)).limit(1);
      if (existing[0]) {
        res.status(409).json({ error: "A camera with that ID already exists." });
        return;
      }
      if (field[0].cameraId && field[0].cameraId !== parsed.data.id) {
        res.status(409).json({ error: "That field already has a different camera assigned." });
        return;
      }

      try {
        const created = await db.transaction(async (tx) => {
          await tx.update(fieldsTable)
            .set({ cameraId: parsed.data.id })
            .where(and(eq(fieldsTable.id, field[0].id), isNull(fieldsTable.cameraId)));
          const [camera] = await tx.insert(camerasTable).values({
            id: parsed.data.id,
            name: parsed.data.name,
            model: parsed.data.model ?? null,
            host: parsed.data.host ?? null,
            fieldId: field[0].id,
            onboardingStep: "connection",
          }).returning();
          return camera;
        });
        res.status(201).json({
          ...cameraDto(created, scope, field[0].name),
          fields: [{ id: field[0].id, name: field[0].name }],
        });
      } catch {
        res.status(409).json({ error: "The camera or field changed while it was being added. Refresh and try again." });
      }
    });
  }

  const getAuthorizedCamera = async (req: Request, res: Response) => {
    const cameraId = cameraIdFromRequest(req);
    if (!cameraId) {
      res.status(400).json({ error: "Invalid camera ID." });
      return null;
    }
    const user = await authenticatedUser(req, res, scope);
    if (!user) return null;
    const fieldId = await cameraFieldAccess(req, res, user, scope, cameraId);
    if (fieldId === undefined) return null;
    const camera = await getOrCreateCamera(cameraId, fieldId);
    if (!camera) {
      res.status(404).json({ error: "Camera not found." });
      return null;
    }
    const resolvedFieldId = fieldId ?? camera.fieldId ?? null;
    if (scope === "owner" && !user.isAdmin) {
      const kitFieldIds = await getKitFieldIds();
      if (resolvedFieldId == null || kitFieldIds.has(resolvedFieldId)) {
        res.status(404).json({ error: "Camera not found for one of your fields." });
        return null;
      }
    }
    const [field] = resolvedFieldId
      ? await db.select({ name: fieldsTable.name }).from(fieldsTable).where(eq(fieldsTable.id, resolvedFieldId)).limit(1)
      : [];
    return { cameraId, camera, user, fieldId: resolvedFieldId, fieldName: field?.name ?? null };
  };

  scopedRouter.get("/:cameraId", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    res.json(cameraDto(found.camera, scope, found.fieldName, found.fieldId));
  });

  scopedRouter.patch("/:cameraId", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = patchCameraBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid camera details." });
      return;
    }
    if (scope === "owner" && !found.user.isAdmin && parsed.data.fieldId !== undefined) {
      res.status(403).json({ error: "Field owners cannot move a camera to another field." });
      return;
    }

    let fieldName = found.fieldName;
    if (parsed.data.fieldId !== undefined && parsed.data.fieldId !== found.camera.fieldId) {
      if (found.camera.fieldId) {
        res.status(409).json({ error: "An assigned camera cannot be moved from this setup screen." });
        return;
      }
      const [field] = await db.select().from(fieldsTable)
        .where(and(eq(fieldsTable.id, parsed.data.fieldId), eq(fieldsTable.isHidden, false)))
        .limit(1);
      if (!field || (await getKitFieldIds()).has(parsed.data.fieldId)) {
        res.status(404).json({ error: "Choose an available field." });
        return;
      }
      if (field.cameraId && field.cameraId !== found.cameraId) {
        res.status(409).json({ error: "That field already has a different camera assigned." });
        return;
      }
      await db.update(fieldsTable).set({ cameraId: found.cameraId })
        .where(and(eq(fieldsTable.id, field.id), isNull(fieldsTable.cameraId)));
      fieldName = field.name;
    }

    const { fieldId, ...changes } = parsed.data;
    const set = Object.fromEntries(
      Object.entries(changes).filter(([, value]) => value !== undefined),
    ) as Partial<typeof found.camera>;
    if (fieldId !== undefined) set.fieldId = fieldId;
    set.updatedAt = new Date();
    const [saved] = await db.update(camerasTable).set(set)
      .where(eq(camerasTable.id, found.cameraId)).returning();
    if (!saved) {
      res.status(404).json({ error: "Camera not found." });
      return;
    }
    res.json(cameraDto(saved, scope, fieldName, fieldId ?? found.fieldId));
  });

  scopedRouter.get("/:cameraId/status", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/kit/${cam}/status`);
    if (body === undefined) return;
    if (body && typeof body === "object") {
      const status = body as Record<string, unknown>;
      const update: Partial<typeof found.camera> = { updatedAt: new Date() };
      if (typeof status.model === "string") update.model = status.model;
      if (typeof status.firmware === "string") update.firmware = status.firmware;
      await db.update(camerasTable).set(update).where(eq(camerasTable.id, found.cameraId));
    }
    res.json(body);
  });

  scopedRouter.get("/:cameraId/snapshot", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    await controlJpeg(res, `/kit/${cam}/snapshot`);
  });

  scopedRouter.post("/:cameraId/snapshot", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/snapshot`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (body !== undefined) res.json(body);
  });

  scopedRouter.post("/:cameraId/detect-lines", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = detectLinesBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid line-detection request." });
      return;
    }
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/detect-lines`, {
      method: "POST",
      body: JSON.stringify(parsed.data),
    });
    if (body !== undefined) res.json(body);
  });

  scopedRouter.get("/:cameraId/snapshot/:snapshotId", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const snapshotId = Array.isArray(req.params.snapshotId) ? req.params.snapshotId[0] : req.params.snapshotId;
    const cam = vpsCameraName(found.cameraId);
    if (!cam || !snapshotId || !/^[A-Za-z0-9._-]{1,160}$/.test(snapshotId)) {
      res.status(400).json({ error: "Invalid snapshot request." });
      return;
    }
    await controlJpeg(res, `/onboard/${cam}/snapshot/${encodeURIComponent(snapshotId)}`);
  });

  scopedRouter.get("/:cameraId/health", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/health`);
    if (body !== undefined) res.json(body);
  });

  scopedRouter.get("/:cameraId/profiles", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/profiles`);
    if (body === undefined) return;
    if (scope === "owner" && !found.user.isAdmin && body && typeof body === "object") {
      const profilesBody = body as Record<string, unknown>;
      if (Array.isArray(profilesBody.profiles)) {
        res.json({
          ...profilesBody,
          profiles: profilesBody.profiles.filter((profile) =>
            profile && typeof profile === "object" && (profile as Record<string, unknown>).status === "tested"),
        });
        return;
      }
    }
    res.json(body);
  });

  scopedRouter.post("/:cameraId/profile", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = applyProfileBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Choose a camera profile." });
      return;
    }
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/profile`, {
      method: "POST",
      body: JSON.stringify(parsed.data),
    }, 120_000);
    if (body === undefined) return;
    if (body && typeof body === "object" && (body as Record<string, unknown>).applied === true) {
      await db.update(camerasTable)
        .set({ qualityProfile: parsed.data.id, updatedAt: new Date() })
        .where(eq(camerasTable.id, found.cameraId));
    }
    res.json(body);
  });

  scopedRouter.post("/:cameraId/fit", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = fitBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Check the marked lines and field dimensions." });
      return;
    }
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/fit`, {
      method: "POST",
      body: JSON.stringify(parsed.data),
    });
    if (body !== undefined) res.json(body);
  });

  scopedRouter.post("/:cameraId/model", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = pitchModelInput.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Check the marked points and field dimensions." });
      return;
    }
    const cam = vpsCameraName(found.cameraId);
    if (!cam) {
      res.status(502).json({ error: "Camera service unavailable: this camera ID is not mapped to a VPS camera." });
      return;
    }
    const body = await controlJson(res, `/onboard/${cam}/model`, {
      method: "POST",
      body: JSON.stringify(parsed.data),
    }, 60_000);
    if (body !== undefined) res.json(body);
  });

  scopedRouter.post("/:cameraId/live/start", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const camera = liveCameraAlias(found.cameraId);
    if (!camera) {
      res.status(409).json({ error: "Live preview is not configured for this camera." });
      return;
    }
    const body = await controlJson(res, `/live/start/${camera}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (body !== undefined) res.json(body);
  });

  scopedRouter.post("/:cameraId/live/stop", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const camera = liveCameraAlias(found.cameraId);
    if (!camera) {
      res.status(409).json({ error: "Live preview is not configured for this camera." });
      return;
    }
    const body = await controlJson(res, `/live/stop/${camera}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (body !== undefined) res.json(body);
  });

  scopedRouter.put("/:cameraId/calibration", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    const parsed = saveCalibrationBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid calibration." });
      return;
    }
    const gridError = calibrationGridError(parsed.data.pitchModel);
    if (gridError) {
      res.status(400).json({ error: gridError });
      return;
    }
    const model = parsePitchModel(parsed.data.pitchModel);
    if (!model.model || model.error) {
      res.status(400).json({ error: model.error ?? "The camera service returned an invalid pitch model." });
      return;
    }
    const normalizedBase64 = parsed.data.overlayJpegBase64.replace(/^data:image\/jpeg;base64,/, "");
    const overlay = Buffer.from(normalizedBase64, "base64");
    const isJpeg = overlay.length >= 4
      && overlay[0] === 0xff && overlay[1] === 0xd8
      && overlay[overlay.length - 2] === 0xff && overlay[overlay.length - 1] === 0xd9;
    if (!isJpeg || overlay.byteLength > 6_000_000) {
      res.status(400).json({ error: "The calibration overlay is invalid or too large." });
      return;
    }
    try {
      await writeCameraSetupOverlay(found.cameraId, overlay);
    } catch {
      res.status(503).json({ error: "Could not securely save the calibration preview. Try again." });
      return;
    }

    const now = new Date();
    const overlayUrl = `/api/camera-setup/${encodeURIComponent(found.cameraId)}/overlay`;
    const [saved] = await db.update(camerasTable).set({
      pitchModel: model.model,
      pitchModelUpdatedAt: now,
      pitchModelUpdatedBy: found.user.id,
      fieldLengthM: parsed.data.lengthM,
      fieldWidthM: parsed.data.widthM,
      cameraHeightM: parsed.data.cameraHeightM,
      distanceFromTouchlineM: parsed.data.distanceFromTouchlineM ?? null,
      calibrationPoints: parsed.data.points,
      calibrationOverlayUrl: overlayUrl,
      calibrationErrorPx: parsed.data.errorPx,
      onboardingStep: "quality",
      updatedAt: now,
    }).where(eq(camerasTable.id, found.cameraId)).returning();
    if (!saved) {
      res.status(404).json({ error: "Camera not found." });
      return;
    }
    res.json(cameraDto(saved, scope, found.fieldName, found.fieldId));
  });

  scopedRouter.get("/:cameraId/overlay", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    if (!found.camera.calibrationOverlayUrl) {
      res.status(404).json({ error: "No calibration preview has been saved." });
      return;
    }
    try {
      const jpeg = await readCameraSetupOverlay(found.cameraId);
      res.set({
        "Content-Type": "image/jpeg",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      }).send(jpeg);
    } catch {
      res.status(404).json({ error: "The saved calibration preview is unavailable." });
    }
  });

  scopedRouter.post("/:cameraId/finish", async (req, res): Promise<void> => {
    const found = await getAuthorizedCamera(req, res);
    if (!found) return;
    if (!found.camera.pitchModel) {
      res.status(409).json({ error: "Save a valid pitch calibration before finishing setup." });
      return;
    }
    const now = new Date();
    const [saved] = await db.update(camerasTable).set({
      onboardingStep: "complete",
      onboardedAt: now,
      updatedAt: now,
    }).where(eq(camerasTable.id, found.cameraId)).returning();
    if (!saved) {
      res.status(404).json({ error: "Camera not found." });
      return;
    }
    res.json(cameraDto(saved, scope, found.fieldName, found.fieldId));
  });

  router.use(base, scopedRouter);
}

addScopeRoutes("admin");
addScopeRoutes("owner");

router.get("/camera-setup/:cameraId/overlay", async (req, res): Promise<void> => {
  const cameraId = cameraIdFromRequest(req);
  if (!cameraId) {
    res.status(400).json({ error: "Invalid camera ID." });
    return;
  }
  const user = await getLocalUserRecord(req);
  if (!user) {
    unauthenticatedResponse(res, req);
    return;
  }
  let fieldId: number | null = null;
  if (!user.isAdmin) {
    const field = await db.select({ id: fieldsTable.id })
      .from(fieldsTable)
      .innerJoin(fieldOwnersTable, eq(fieldOwnersTable.fieldId, fieldsTable.id))
      .where(and(
        eq(fieldOwnersTable.userId, user.id),
        eq(fieldsTable.cameraId, cameraId),
        eq(fieldsTable.isHidden, false),
      ))
      .limit(1);
    if (!field[0] || (await getKitFieldIds()).has(field[0].id)) {
      res.status(404).json({ error: "Camera not found for one of your fields." });
      return;
    }
    fieldId = field[0].id;
  }
  const camera = await getOrCreateCamera(cameraId, fieldId);
  if (!camera?.calibrationOverlayUrl) {
    res.status(404).json({ error: "No calibration preview has been saved." });
    return;
  }
  try {
    const jpeg = await readCameraSetupOverlay(cameraId);
    res.set({
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    }).send(jpeg);
  } catch {
    res.status(404).json({ error: "The saved calibration preview is unavailable." });
  }
});

export default router;
