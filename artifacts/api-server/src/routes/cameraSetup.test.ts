import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";

const { getLocalUserRecordMock, controlFetchMock, readOverlayMock, writeOverlayMock, liveCameraAliasMock } = vi.hoisted(() => ({
  getLocalUserRecordMock: vi.fn(),
  controlFetchMock: vi.fn(),
  readOverlayMock: vi.fn(),
  writeOverlayMock: vi.fn(),
  liveCameraAliasMock: vi.fn(),
}));

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserRecord: getLocalUserRecordMock,
  unauthenticatedResponse: vi.fn((res: { status: (code: number) => { json: (body: unknown) => void } }) => {
    res.status(401).json({ error: "Unauthenticated" });
  }),
}));
vi.mock("../lib/claimMatchStorage", () => ({
  readCameraSetupOverlay: readOverlayMock,
  writeCameraSetupOverlay: writeOverlayMock,
}));
vi.mock("./contabo", () => ({ controlFetch: controlFetchMock }));
vi.mock("../lib/liveCameras", () => ({ liveCameraAlias: liveCameraAliasMock }));

import {
  camerasTable,
  db,
  fieldOwnersTable,
  fieldsTable,
  usersTable,
} from "@workspace/db";
import { getLocalUserRecord } from "../lib/clerkUserBridge";
import { parsePitchModel } from "../lib/pitchModel";
import cameraSetupRouter from "./cameraSetup";

const mockedUser = vi.mocked(getLocalUserRecord);
const mockedControlFetch = vi.mocked(controlFetchMock);
const TAG = `camera-setup-${Date.now()}`;
const OWNED_CAMERA = `camera${Date.now() % 900 + 100}`;
const OTHER_CAMERA = `camera${(Date.now() + 1) % 900 + 100}`;
const UID = `9527${"A".repeat(12)}`;
const OTHER_OWNER_UID = `9527${"B".repeat(12)}`;
const REGISTERED_CAMERA = `uid-camera-${Date.now()}`;

function calibrationGrid() {
  return Array.from({ length: 65 }, (_, row) => Array.from({ length: 193 }, (_, column) => ({
    x: (column / 192) * 40,
    y: (row / 64) * 20,
  })));
}

let app: Express;
let ownerId: number;
let otherOwnerId: number;
let adminId: number;
let ownedFieldId: number;
let otherFieldId: number;
let availableFieldId: number;
let owner: typeof usersTable.$inferSelect;
let otherOwner: typeof usersTable.$inferSelect;
let admin: typeof usersTable.$inferSelect;

beforeAll(async () => {
  liveCameraAliasMock.mockImplementation((cameraId: string) => cameraId === OWNED_CAMERA ? "camera1" : null);
  app = express();
  app.use(express.json({ limit: "12mb" }));
  app.use("/api", cameraSetupRouter);

  const [ownerRow] = await db.insert(usersTable).values({
    name: `Owner ${TAG}`,
    email: `${TAG}-owner@test.local`,
    profileComplete: true,
  }).returning();
  const [otherOwnerRow] = await db.insert(usersTable).values({
    name: `Other owner ${TAG}`,
    email: `${TAG}-other@test.local`,
    profileComplete: true,
  }).returning();
  const [adminRow] = await db.insert(usersTable).values({
    name: `Admin ${TAG}`,
    email: `${TAG}-admin@test.local`,
    profileComplete: true,
    isAdmin: true,
  }).returning();
  owner = ownerRow;
  otherOwner = otherOwnerRow;
  admin = adminRow;
  ownerId = owner.id;
  otherOwnerId = otherOwner.id;
  adminId = admin.id;

  const [ownedField] = await db.insert(fieldsTable).values({
    name: `Owned field ${TAG}`,
    location: "Test",
    cameraId: OWNED_CAMERA,
  }).returning();
  const [otherField] = await db.insert(fieldsTable).values({
    name: `Other field ${TAG}`,
    location: "Test",
    cameraId: OTHER_CAMERA,
  }).returning();
  const [availableField] = await db.insert(fieldsTable).values({
    name: `Available field ${TAG}`,
    location: "Test",
  }).returning();
  ownedFieldId = ownedField.id;
  otherFieldId = otherField.id;
  availableFieldId = availableField.id;
  await db.insert(fieldOwnersTable).values([
    { userId: ownerId, fieldId: ownedFieldId },
    { userId: otherOwnerId, fieldId: otherFieldId },
    { userId: ownerId, fieldId: availableFieldId },
  ]);
  await db.insert(camerasTable).values([
    { id: OWNED_CAMERA, name: "Owned camera", fieldId: ownedFieldId },
    { id: OTHER_CAMERA, name: "Other camera", fieldId: otherFieldId },
    { id: REGISTERED_CAMERA, name: "Registered elsewhere", fieldId: otherFieldId, uid: OTHER_OWNER_UID },
  ]);
});

beforeEach(() => {
  mockedControlFetch.mockReset();
  mockedUser.mockReset();
  readOverlayMock.mockReset();
  writeOverlayMock.mockReset();
});

afterAll(async () => {
  await db.delete(camerasTable).where(eq(camerasTable.id, OWNED_CAMERA));
  await db.delete(camerasTable).where(eq(camerasTable.id, OTHER_CAMERA));
  await db.delete(camerasTable).where(eq(camerasTable.id, REGISTERED_CAMERA));
  await db.delete(fieldOwnersTable).where(and(
    eq(fieldOwnersTable.userId, ownerId),
    eq(fieldOwnersTable.fieldId, ownedFieldId),
  ));
  await db.delete(fieldOwnersTable).where(and(
    eq(fieldOwnersTable.userId, otherOwnerId),
    eq(fieldOwnersTable.fieldId, otherFieldId),
  ));
  await db.delete(fieldOwnersTable).where(and(
    eq(fieldOwnersTable.userId, ownerId),
    eq(fieldOwnersTable.fieldId, availableFieldId),
  ));
  await db.delete(fieldsTable).where(eq(fieldsTable.id, ownedFieldId));
  await db.delete(fieldsTable).where(eq(fieldsTable.id, otherFieldId));
  await db.delete(fieldsTable).where(eq(fieldsTable.id, availableFieldId));
  await db.delete(usersTable).where(eq(usersTable.id, ownerId));
  await db.delete(usersTable).where(eq(usersTable.id, otherOwnerId));
  await db.delete(usersTable).where(eq(usersTable.id, adminId));
});

describe("fixed camera setup authorization and proxies", () => {
  it("requires authentication for both UID probe routes", async () => {
    mockedUser.mockResolvedValue(null);
    await request(app).post("/api/admin/camera-setup/by-uid/probe").send({ uid: UID }).expect(401);
    await request(app).post("/api/owner/camera-setup/by-uid/probe").send({ uid: UID }).expect(401);
    await request(app).post(`/api/admin/camera-setup/${OWNED_CAMERA}/model`).send({}).expect(401);
    await request(app).post(`/api/owner/camera-setup/${OWNED_CAMERA}/model`).send({}).expect(401);
    expect(mockedControlFetch).not.toHaveBeenCalled();
  });

  it("probes by UID only and uses the 60 second control-service timeout", async () => {
    mockedUser.mockResolvedValue(admin);
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        uid: UID,
        online: true,
        loggedIn: true,
        alreadyManaged: false,
        model: "Reolink Duo 3 WiFi",
        firmware: "v3.1",
        path: "lan",
        error: null,
        checkedAt: "2026-11-27T12:00:00Z",
      },
    });

    const response = await request(app)
      .post("/api/admin/camera-setup/by-uid/probe")
      .send({ uid: UID });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ uid: UID, online: true, loggedIn: true, alreadyManaged: false, model: "Reolink Duo 3 WiFi" });
    expect(mockedControlFetch).toHaveBeenCalledWith(
      "/onboard/by-uid/probe",
      { method: "POST", body: JSON.stringify({ uid: UID }) },
      60_000,
    );
    expect(JSON.parse(String(mockedControlFetch.mock.calls[0]?.[1]?.body))).toEqual({ uid: UID });
  });

  it("preserves the control service's alreadyManaged flag in the probe response", async () => {
    mockedUser.mockResolvedValue({ ...admin, id: adminId + 100 });
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        uid: UID,
        online: true,
        loggedIn: true,
        alreadyManaged: true,
        model: "Reolink Duo 3 WiFi",
        firmware: "v3.1",
        path: "lan",
        error: null,
        checkedAt: "2026-11-27T12:00:00Z",
      },
    });

    const response = await request(app)
      .post("/api/admin/camera-setup/by-uid/probe")
      .send({ uid: UID });

    expect(response.status).toBe(200);
    expect(response.body.alreadyManaged).toBe(true);
  });

  it("rejects invalid UIDs and limits each signed-in user to one probe per eight seconds", async () => {
    mockedUser.mockResolvedValue(owner);
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: { online: false, loggedIn: false, model: null, firmware: null, path: null, error: null, checkedAt: null },
    });
    await request(app).post("/api/owner/camera-setup/by-uid/probe").send({ uid: "9527bad" }).expect(400);
    expect(mockedControlFetch).not.toHaveBeenCalled();

    await request(app).post("/api/owner/camera-setup/by-uid/probe").send({ uid: UID }).expect(200);
    await request(app).post("/api/owner/camera-setup/by-uid/probe").send({ uid: UID }).expect(429);
    expect(mockedControlFetch).toHaveBeenCalledTimes(1);
    expect(mockedControlFetch).toHaveBeenCalledWith(
      "/onboard/by-uid/probe",
      { method: "POST", body: JSON.stringify({ uid: UID }) },
      60_000,
    );
  });

  it("does not reveal another owner's camera when its UID is already registered", async () => {
    mockedUser.mockResolvedValue(owner);
    const response = await request(app)
      .post("/api/owner/camera-setup/by-uid")
      .send({ uid: OTHER_OWNER_UID, fieldId: availableFieldId, model: "Reolink", firmware: "v3.1" });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: "This camera is already registered." });
    expect(response.body.cameraId).toBeUndefined();
    expect(mockedControlFetch).not.toHaveBeenCalled();
  });

  it("shows admins the registered camera for a duplicate UID", async () => {
    mockedUser.mockResolvedValue(admin);
    const response = await request(app)
      .post("/api/admin/camera-setup/by-uid")
      .send({ uid: OTHER_OWNER_UID, fieldId: availableFieldId, model: "Reolink", firmware: "v3.1" });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: "This camera is already registered.",
      cameraId: REGISTERED_CAMERA,
    });
  });

  it("saves the discovered UID and assigns the chosen field without recording claims", async () => {
    mockedUser.mockResolvedValue(admin);
    const response = await request(app)
      .post("/api/admin/camera-setup/by-uid")
      .send({ uid: UID, fieldId: availableFieldId, model: "Reolink Duo 3 WiFi", firmware: "v3.1" });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      model: "Reolink Duo 3 WiFi",
      firmware: "v3.1",
      fieldId: availableFieldId,
      onboardingStep: "online-by-uid",
    });
    const cameraId = response.body.id as string;
    const [camera] = await db.select().from(camerasTable).where(eq(camerasTable.id, cameraId)).limit(1);
    const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, availableFieldId)).limit(1);
    expect(camera?.uid).toBe(UID);
    expect(field?.cameraId).toBe(cameraId);
    expect(camera?.onboardedAt).toBeNull();
    await db.delete(camerasTable).where(eq(camerasTable.id, cameraId));
    await db.update(fieldsTable).set({ cameraId: null }).where(eq(fieldsTable.id, availableFieldId));
  });

  it("does not let an owner access another owner's camera", async () => {
    mockedUser.mockResolvedValue(owner);

    const response = await request(app)
      .get(`/api/owner/camera-setup/${OTHER_CAMERA}/health?fieldId=${otherFieldId}`);

    expect(response.status).toBe(403);
    expect(response.body.error).toContain("not assigned to one of your fields");
    expect(mockedControlFetch).not.toHaveBeenCalled();
  });

  it("lets admins proxy a health check for a camera", async () => {
    mockedUser.mockResolvedValue(admin);
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        online: true,
        firmware: "1.2",
        mainStream: { width: 4096, height: 1152, fps: 25, bitrateKbps: 40000 },
        measured: null,
        recording: { lastFileAgeS: 20, scheduleText: "Always" },
        live: { playing: true, advancing: true, url: null },
        profile: "balanced",
      },
    });

    const response = await request(app).get(`/api/admin/camera-setup/${OWNED_CAMERA}/health`);

    expect(response.status).toBe(200);
    expect(response.body.mainStream.fps).toBe(25);
    expect(mockedControlFetch).toHaveBeenCalledWith(`/onboard/cam${OWNED_CAMERA.slice(6)}/health`, {}, 20_000);
  });

  it("turns VPS1 404 responses into readable camera-service 502s", async () => {
    mockedUser.mockResolvedValue(admin);
    mockedControlFetch.mockResolvedValue({
      ok: false,
      status: 404,
      body: { detail: "Unknown camera" },
    });

    const response = await request(app).get(`/api/admin/camera-setup/${OWNED_CAMERA}/health`);

    expect(response.status).toBe(502);
    expect(response.body.error).toContain("Camera service unavailable (HTTP 404): Unknown camera");
  });

  it("starts and stops only an authorized camera through the existing live endpoints", async () => {
    mockedUser.mockResolvedValue(owner);
    mockedControlFetch.mockResolvedValue({ ok: true, status: 200, body: { ok: true } });

    const start = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/live/start?fieldId=${ownedFieldId}`)
      .send({});
    const stop = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/live/stop?fieldId=${ownedFieldId}`)
      .send({});

    expect(start.status).toBe(200);
    expect(stop.status).toBe(200);
    expect(mockedControlFetch).toHaveBeenNthCalledWith(1, "/live/start/camera1", {
      method: "POST",
      body: "{}",
    }, 20_000);
    expect(mockedControlFetch).toHaveBeenNthCalledWith(2, "/live/stop/camera1", {
      method: "POST",
      body: "{}",
    }, 20_000);
  });

  it("filters owner profiles to tested profiles and preserves the remote refusal message", async () => {
    mockedUser.mockResolvedValue(owner);
    mockedControlFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: {
        current: "balanced",
        recommended: "balanced",
        profiles: [
          { id: "balanced", label: "Balanced", fps: 25, bitrateMbps: 40, shutterMs: 10, status: "tested", result: { fpsOut: 25 } },
          { id: "experimental", label: "Experimental", fps: 30, bitrateMbps: 50, shutterMs: 8, status: "untested", result: null },
        ],
      },
    });
    mockedControlFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { ok: false, applied: false, readback: { fps: 20 }, message: "Profile would reduce frame delivery." },
    });

    const profiles = await request(app)
      .get(`/api/owner/camera-setup/${OWNED_CAMERA}/profiles?fieldId=${ownedFieldId}`);
    const apply = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/profile?fieldId=${ownedFieldId}`)
      .send({ id: "balanced" });

    expect(profiles.status).toBe(200);
    expect(profiles.body.profiles.map((profile: { id: string }) => profile.id)).toEqual(["balanced"]);
    expect(apply.status).toBe(200);
    expect(apply.body.message).toBe("Profile would reduce frame delivery.");
    expect(mockedControlFetch).toHaveBeenNthCalledWith(2, `/onboard/cam${OWNED_CAMERA.slice(6)}/profile`, {
      method: "POST",
      body: JSON.stringify({ id: "balanced" }),
    }, 120_000);
    const [saved] = await db.select().from(camerasTable).where(eq(camerasTable.id, OWNED_CAMERA));
    expect(saved.qualityProfile).toBeNull();
  });

  it("captures one frame and reuses it for line detection, including partial detections", async () => {
    mockedUser.mockResolvedValue(owner);
    mockedControlFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { snapshotId: "setup-frame-1" },
    });
    mockedControlFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: {
        snapshotId: "setup-frame-1",
        imageWidth: 4096,
        imageHeight: 1152,
        segments: [],
        corners: null,
        halfway: { near: null, far: null },
        halfwayGuide: { x1: 150, y1: 500, x2: 3900, y2: 400 },
        confidence: 0.2,
        warnings: ["The near halfway line is below the image."],
      },
    });

    const captured = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/snapshot?fieldId=${ownedFieldId}`)
      .send({});
    const detected = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/detect-lines?fieldId=${ownedFieldId}`)
      .send({ snapshotId: captured.body.snapshotId });

    expect(captured.status).toBe(200);
    expect(captured.body.snapshotId).toBe("setup-frame-1");
    expect(detected.status).toBe(200);
    expect(detected.body.corners).toBeNull();
    expect(detected.body.halfway.near).toBeNull();
    expect(detected.body.halfwayGuide).toEqual({ x1: 150, y1: 500, x2: 3900, y2: 400 });
    expect(detected.body.warnings).toEqual(["The near halfway line is below the image."]);
    expect(mockedControlFetch).toHaveBeenNthCalledWith(1, `/onboard/cam${OWNED_CAMERA.slice(6)}/snapshot`, {
      method: "POST",
      body: "{}",
    }, 20_000);
    expect(mockedControlFetch).toHaveBeenNthCalledWith(2, `/onboard/cam${OWNED_CAMERA.slice(6)}/detect-lines`, {
      method: "POST",
      body: JSON.stringify({ snapshotId: "setup-frame-1" }),
    }, 20_000);
  });

  it("validates and proxies the live pitch model only for authorized owners", async () => {
    mockedUser.mockResolvedValue(owner);
    const body = {
      imageWidth: 4096,
      imageHeight: 1152,
      points: {
        nearLeft: { x: 155, y: 713 },
        nearRight: { x: 3973, y: 700 },
        farRight: { x: 3142, y: 347 },
        farLeft: { x: 1031, y: 347 },
        halfwayFar: { x: 2106, y: 249 },
      },
      halfwayGuide: { x1: 2100.5, y1: 172.8, x2: 2096, y2: 1150 },
      lengthM: 40.8,
      widthM: 18.8,
      cameraHeightM: 2.6,
    };
    const polylines = {
      farTouchline: [[[120, 280], [200, 270], [300, 265]]],
      nearTouchline: [],
      leftGoalLine: [],
      rightGoalLine: [],
      halfwayLine: [[[2100, 170], [2098, 400], [2096, 650]]],
    };
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        ok: true,
        errorPx: 3.2,
        perPointErrorPx: { nearLeft: 3.2 },
        halfwayLineErrorPx: 2.1,
        warnings: [],
        pitch: { lengthM: 40.8, widthM: 18.8 },
        placement: { yawDeg: 0, tiltDeg: 20, rollDeg: 0, cameraXM: 0, distanceBehindNearTouchlineM: 2, heightM: 2.6 },
        polylines,
      },
    });

    await request(app)
      .post(`/api/owner/camera-setup/${OTHER_CAMERA}/model`)
      .send(body)
      .expect(403);
    await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/model`)
      .send({ ...body, widthM: 0 })
      .expect(400);
    await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/model`)
      .send({ ...body, points: { ...body.points, halfwayNear: { x: 2000, y: 1100 } } })
      .expect(400);
    expect(mockedControlFetch).not.toHaveBeenCalled();

    const response = await request(app)
      .post(`/api/owner/camera-setup/${OWNED_CAMERA}/model`)
      .send(body);

    expect(response.status).toBe(200);
    expect(response.body.polylines).toEqual(polylines);
    expect(mockedControlFetch).toHaveBeenCalledWith(
      `/onboard/cam${OWNED_CAMERA.slice(6)}/model`,
      { method: "POST", body: JSON.stringify(body) },
      60_000,
    );
    expect(JSON.parse(String(mockedControlFetch.mock.calls[0]?.[1]?.body))).not.toHaveProperty("points.halfwayNear");

    mockedUser.mockResolvedValue(admin);
    const adminResponse = await request(app)
      .post(`/api/admin/camera-setup/${OWNED_CAMERA}/model`)
      .send(body);
    expect(adminResponse.status).toBe(200);
    expect(mockedControlFetch).toHaveBeenNthCalledWith(
      2,
      `/onboard/cam${OWNED_CAMERA.slice(6)}/model`,
      { method: "POST", body: JSON.stringify(body) },
      60_000,
    );
  });

  it("returns camera snapshots as proxied JPEG bytes", async () => {
    mockedUser.mockResolvedValue(owner);
    mockedControlFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });

    const response = await request(app)
      .get(`/api/owner/camera-setup/${OWNED_CAMERA}/snapshot?fieldId=${ownedFieldId}`);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("image/jpeg");
    expect(response.body).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    expect(mockedControlFetch).toHaveBeenCalledWith(`/kit/cam${OWNED_CAMERA.slice(6)}/snapshot`, {}, 20_000);
  });

  it("stores a valid pitch model and proxies its JPEG overlay privately", async () => {
    mockedUser.mockResolvedValue(owner);
    const overlay = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    writeOverlayMock.mockResolvedValue(`/private/camera-setup/${OWNED_CAMERA}/calibration.jpg`);
    readOverlayMock.mockResolvedValue(overlay);
    const pitchModel = {
      calibrationId: "fit-test",
      fittedAt: "2026-11-27T00:00:00.000Z",
      calibratedAspectRatio: 4096 / 1152,
      pitchWidthMetres: 40,
      pitchHeightMetres: 20,
      grid: calibrationGrid(),
    };
    pitchModel.grid[0][0] = { x: -399, y: 399 };
    pitchModel.grid[0][1] = { x: 399, y: -399 };
    const saved = await request(app)
      .put(`/api/owner/camera-setup/${OWNED_CAMERA}/calibration?fieldId=${ownedFieldId}`)
      .send({
        pitchModel,
        points: {
          nearLeft: { x: 10, y: 20 },
          nearRight: { x: 30, y: 20 },
          farRight: { x: 28, y: 5 },
          farLeft: { x: 12, y: 5 },
          halfwayNear: { x: 20, y: 18 },
          halfwayFar: { x: 20, y: 7 },
        },
        lengthM: 40,
        widthM: 20,
        cameraHeightM: 6,
        errorPx: 2.5,
        overlayJpegBase64: overlay.toString("base64"),
      });
    const preview = await request(app)
      .get(`/api/owner/camera-setup/${OWNED_CAMERA}/overlay?fieldId=${ownedFieldId}`);

    expect(saved.status).toBe(200);
    expect(saved.body.pitchModel.calibrationId).toBe("fit-test");
    expect(saved.body.calibrationOverlayUrl).toContain("/api/owner/camera-setup/");
    expect(writeOverlayMock).toHaveBeenCalledWith(OWNED_CAMERA, overlay);
    expect(preview.status).toBe(200);
    expect(preview.headers["content-type"]).toContain("image/jpeg");
    expect(preview.body).toEqual(overlay);
    const [camera] = await db.select().from(camerasTable).where(eq(camerasTable.id, OWNED_CAMERA));
    expect(camera.pitchModel).toMatchObject({ calibrationId: "fit-test" });

    mockedUser.mockResolvedValue(admin);
    const adminSaved = await request(app)
      .put(`/api/admin/camera-setup/${OWNED_CAMERA}/calibration`)
      .send({
        pitchModel,
        points: { nearLeft: { x: 10, y: 20 }, nearRight: { x: 30, y: 20 }, farRight: { x: 28, y: 5 }, farLeft: { x: 12, y: 5 } },
        lengthM: 40,
        widthM: 20,
        cameraHeightM: 6,
        errorPx: 2.5,
        overlayJpegBase64: overlay.toString("base64"),
      });
    expect(adminSaved.status).toBe(200);
  });

  it("rejects malformed or out-of-range calibration grids", async () => {
    mockedUser.mockResolvedValue(owner);
    const overlay = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const pitchModel = {
      calibrationId: "invalid-grid-test",
      fittedAt: "2026-11-27T00:00:00.000Z",
      calibratedAspectRatio: 4096 / 1152,
      pitchWidthMetres: 40,
      pitchHeightMetres: 20,
      grid: calibrationGrid(),
    };
    const body = {
      pitchModel,
      points: { nearLeft: { x: 10, y: 20 }, nearRight: { x: 30, y: 20 }, farRight: { x: 28, y: 5 }, farLeft: { x: 12, y: 5 } },
      lengthM: 40,
      widthM: 20,
      cameraHeightM: 6,
      errorPx: 2.5,
      overlayJpegBase64: overlay.toString("base64"),
    };
    pitchModel.grid[0][0] = { x: 400.01, y: 0 };
    await request(app)
      .put(`/api/owner/camera-setup/${OWNED_CAMERA}/calibration?fieldId=${ownedFieldId}`)
      .send(body)
      .expect(400);

    pitchModel.grid[0][0] = { x: Number.NaN, y: 0 };
    expect(parsePitchModel(pitchModel).error).toBeDefined();
    await request(app)
      .put(`/api/owner/camera-setup/${OWNED_CAMERA}/calibration?fieldId=${ownedFieldId}`)
      .send(body)
      .expect(400);

    pitchModel.grid = pitchModel.grid.slice(1);
    await request(app)
      .put(`/api/owner/camera-setup/${OWNED_CAMERA}/calibration?fieldId=${ownedFieldId}`)
      .send(body)
      .expect(400);
  });
});
