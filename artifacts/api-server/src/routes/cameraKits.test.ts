/**
 * Portable cameras (Labs): hidden unless switched on, a set-up never assumes a mast
 * height, Stop keeps what was played, and a measurement only reaches the stats when
 * it agrees with the saved size or the owner approves it.
 */
import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express, { type Express, type Request } from "express";
import { and, eq, gt, inArray, like, sql } from "drizzle-orm";
import {
  academiesTable,
  academyMembersTable,
  analysisJobsTable,
  cameraKitsTable,
  cameraSetupsTable,
  db,
  fieldsTable,
  footageRequestsTable,
  recordingsTable,
  settingsRulesTable,
  usersTable,
  venuePitchesTable,
} from "@workspace/db";

// bunny.ts reads its CDN host when it loads, before the assignments below run.
vi.hoisted(() => { process.env.BUNNY_CDN_HOSTNAME ??= "vz-kit-test.b-cdn.net"; });
process.env.CONTABO_CONTROL_KEY = "test-control-key";
process.env.CONTABO_CONTROL_URL = "http://127.0.0.1:9";
process.env.ANALYSIS_WORKER_KEY = "kit-worker-key";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(async (req: { headers: Record<string, string | undefined> }) => {
    const id = Number(req.headers["x-test-user"]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }),
  getLocalUserRecord: vi.fn(async (req: { headers: Record<string, string | undefined> }) => {
    const id = Number(req.headers["x-test-user"]);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, id));
    return user ?? null;
  }),
  unauthenticatedResponse: vi.fn((res: { status: (n: number) => { json: (b: unknown) => void } }) => {
    res.status(401).json({ error: "Unauthenticated" });
  }),
}));

type ControlReply = { ok: boolean; status: number; body: unknown };
const control = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body?: string }>,
  registered: [] as Array<{ path: string; uid: string; password: string }>,
  /** A test's own vps1 answer for controlFetch; undefined falls through to the defaults. */
  respond: null as null | ((path: string, opts: RequestInit) => ControlReply | undefined),
  /** A test's own vps1 answer for controlResponse (relay files and JPEGs). */
  raw: null as null | ((path: string) => Response | undefined),
  rawCalls: [] as string[],
}));
vi.mock("./contabo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./contabo")>();
  return {
    ...actual,
    controlFetch: vi.fn(async (path: string, opts: RequestInit = {}) => {
      control.calls.push({ path, method: String(opts.method ?? "GET"), body: typeof opts.body === "string" ? opts.body : undefined });
      const own = control.respond?.(path, opts);
      if (own) return own;
      if (path.startsWith("/record-hq/") && opts.method === "POST") return { ok: true, status: 200, body: { jobId: `job-${control.calls.length}`, status: "scheduled" } };
      if (opts.method === "DELETE") return { ok: true, status: 200, body: { status: "cancelled" } };
      if (path.endsWith("/register")) {
        const sent = JSON.parse(String(opts.body ?? "{}")) as { uid: string; password: string };
        control.registered.push({ path, uid: sent.uid, password: sent.password });
        if (sent.uid === "9527000IO6BZ1XD9") return { ok: false, status: 409, body: { detail: "uid in use" } };
        return { ok: true, status: 200, body: { ok: true } };
      }
      if (path.startsWith("/kit/")) return { ok: false, status: 404, body: null };
      return { ok: true, status: 200, body: {} };
    }),
    controlResponse: vi.fn(async (path: string) => {
      control.rawCalls.push(path);
      return control.raw?.(path) ?? new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
    }),
  };
});

import kitsRouter, { resetKitClaimLimits } from "./cameraKits";
import recordingsRouter from "./recordings";
import ballPathRouter from "./ballPath";
import { refreshOwnerRequest } from "./owner";
import { resolveOwnerShare } from "./share";
import { invalidateSettingsCache } from "../lib/settings";
import { canViewBunnyVideo, canViewRecording } from "../lib/publicFootage";
import { decide, kitRoleForRecording, rescaleModel, sizeDisagreement } from "../lib/cameraKits";
import { cameraForRecording } from "../lib/cameraPitchModel";

const tag = Date.now();
let app: Express;
let adminId: number;
let ownerId: number;
let coachId: number;
let strangerId: number;
let academyId: number;
let pitchId: number;
let kitId: number;

const auth = (id: number) => ({ "x-test-user": String(id) });

function model(length: number, width: number) {
  return {
    calibrationId: `autocal-test-${tag}`,
    fittedAt: new Date().toISOString(),
    calibratedAspectRatio: 3840 / 1080,
    pitchWidthMetres: length,
    pitchHeightMetres: width,
    grid: [
      [{ x: 0, y: 0 }, { x: length, y: 0 }],
      [{ x: 0, y: width }, { x: length, y: width }],
    ],
  };
}

/** Where this file's rows start, so afterAll removes only the analysis jobs it made. */
let firstKitId = 0;
let firstRecordingId = 0;
let firstAnalysisJobId = 0;
const maxId = async (table: typeof cameraKitsTable | typeof recordingsTable | typeof analysisJobsTable) =>
  Number((await db.execute(sql`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`)).rows[0]?.m ?? 0);

beforeAll(async () => {
  firstKitId = await maxId(cameraKitsTable);
  firstRecordingId = await maxId(recordingsTable);
  firstAnalysisJobId = await maxId(analysisJobsTable);
  app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", kitsRouter);
  app.use("/api", recordingsRouter);
  app.use("/api", ballPathRouter);
  const users = await db.insert(usersTable).values([
    { email: `kit-admin-${tag}@t.test`, name: "Admin", isAdmin: true },
    { email: `kit-owner-${tag}@t.test`, name: "Owner" },
    { email: `kit-coach-${tag}@t.test`, name: "Coach" },
    { email: `kit-stranger-${tag}@t.test`, name: "Stranger" },
  ]).returning({ id: usersTable.id });
  [adminId, ownerId, coachId, strangerId] = users.map((u) => u.id);
  const [home] = await db.insert(fieldsTable).values({ name: `Kit home ${tag}`, cameraId: "camera1" }).returning({ id: fieldsTable.id });
  const [academy] = await db.insert(academiesTable).values({ name: `Kit Academy ${tag}`, fieldId: home.id }).returning({ id: academiesTable.id });
  academyId = academy.id;
  await db.insert(academyMembersTable).values([
    { userId: ownerId, academyId, role: "owner" },
    { userId: coachId, academyId, role: "coach" },
  ]);
  const [pitch] = await db.insert(venuePitchesTable).values({ academyId, name: "Pitch 1", size: "5", lengthM: 40, widthM: 20 }).returning({ id: venuePitchesTable.id });
  pitchId = pitch.id;
});

afterAll(async () => {
  // Games here queue analysis jobs; the queue is shared by the whole run (analysisJobs.test.ts
  // claims "the oldest waiting job"), so remove every job made on this file's kit recordings.
  const kitFieldIds = (await db.select({ fieldId: cameraKitsTable.fieldId }).from(cameraKitsTable).where(gt(cameraKitsTable.id, firstKitId)))
    .flatMap((kit) => kit.fieldId == null ? [] : [kit.fieldId]);
  if (kitFieldIds.length) {
    const recordingIds = (await db.select({ id: recordingsTable.id }).from(recordingsTable)
      .where(and(gt(recordingsTable.id, firstRecordingId), inArray(recordingsTable.fieldId, kitFieldIds)))).map((row) => row.id);
    if (recordingIds.length) {
      await db.delete(analysisJobsTable).where(and(gt(analysisJobsTable.id, firstAnalysisJobId), inArray(analysisJobsTable.recordingId, recordingIds)));
    }
  }
  // The settings table is shared by the whole run; leave no rule behind.
  await db.delete(settingsRulesTable).where(and(eq(settingsRulesTable.key, "labs.portableCameras"), eq(settingsRulesTable.scopeId, academyId)));
  invalidateSettingsCache();
});

describe("decide", () => {
  it("uses a size within 3% straight away and holds anything further off", () => {
    expect(sizeDisagreement({ lengthM: 40.8, widthM: 20.4 }, { lengthM: 40, widthM: 20 })).toBeCloseTo(0.02);
    expect(decide({ ok: true, lengthM: 40.8, widthM: 20.4 }, { lengthM: 40, widthM: 20, autoApprove: true }).status).toBe("measured");
    expect(decide({ ok: true, lengthM: 40.8, widthM: 18.8 }, { lengthM: 40, widthM: 20, autoApprove: true }).status).toBe("needs_look");
    expect(decide({ ok: true, lengthM: 40.2, widthM: 20 }, { lengthM: 40, widthM: 20, autoApprove: false }).status).toBe("needs_look");
    expect(decide({ ok: true, lengthM: 38, widthM: 19 }, null).status).toBe("measured");
    expect(decide({ ok: false, error: "Not enough players in view" }, null)).toEqual({ status: "needs_look", reasons: ["Not enough players in view"] });
  });

  it("stretches a measured model to the saved size", () => {
    const out = rescaleModel(model(40.8, 18.8), { lengthM: 40.8, widthM: 18.8 }, { lengthM: 40, widthM: 20 });
    expect(out.grid[1][1].x).toBeCloseTo(40);
    expect(out.grid[1][1].y).toBeCloseTo(20);
    expect(out.calibrationId).toMatch(/saved-size$/);
  });
});

describe("portable cameras", () => {
  it("is hidden until switched on, and only admins add kits", async () => {
    await request(app).get("/api/kits/access").set(auth(ownerId)).expect(200).expect((r) => expect(r.body.enabled).toBe(false));
    await request(app).get("/api/kits").set(auth(ownerId)).expect(404);
    await request(app).get("/api/kits/access").set(auth(adminId)).expect(200).expect((r) => expect(r.body.enabled).toBe(true));
    await request(app).post("/api/kits/manage").set(auth(adminId)).send({ name: "Kit 1", cameraId: "bad camera" }).expect(400);
    const created = await request(app).post("/api/kits/manage").set(auth(adminId))
      .send({ academyId, name: "Kit 1", cameraId: "camera9", wifiSsid: "ReplayKit1", wifiPassword: "goal-goal-goal" }).expect(201);
    kitId = created.body.kit.id;
    expect(created.body.kit.token).toMatch(/^[0-9a-f]{24}$/);

    // Switched on for the academy: its owner and coach see it, a stranger still doesn't.
    await db.insert(settingsRulesTable).values({ key: "labs.portableCameras", scopeType: "academy", scopeId: academyId, value: true, priority: 0 });
    invalidateSettingsCache();
    await request(app).get("/api/kits/access").set(auth(ownerId)).expect(200).expect((r) => {
      expect(r.body.manageableAcademies).toEqual([{ id: academyId, name: `Kit Academy ${tag}` }]);
    });
    await request(app).get("/api/kits/access").set(auth(coachId)).expect(200).expect((r) => {
      expect(r.body.manageableAcademies).toEqual([]);
    });
    await request(app).get("/api/kits").set(auth(coachId)).expect(200).expect((r) => {
      expect(r.body.kits.map((k: { id: number }) => k.id)).toEqual([kitId]);
      expect(r.body.kits[0].token).toBeUndefined();
      expect(r.body.kits[0].wifiSsid).toBe("ReplayKit1");
    });
    await request(app).get("/api/kits").set(auth(strangerId)).expect(404);
    await request(app).post("/api/kits/manage").set(auth(ownerId)).send({ academyId, name: "Kit 2", cameraId: "camera8" }).expect(403);
  });

  it("starts the live preview through vps1 and only serves its own files", async () => {
    await request(app).post(`/api/kits/${kitId}/preview`).set(auth(coachId)).expect(200)
      .expect((r) => expect(r.body).toEqual({ state: "unsupported", via: null, message: null, reason: null, stream: "sub" }));
    expect(control.calls.some((c) => c.path === "/kit/camera9/preview?stream=sub" && c.method === "POST")).toBe(true);
    await request(app).post(`/api/kits/${kitId}/preview`).set(auth(strangerId)).expect(404);
    await request(app).get(`/api/kits/${kitId}/preview/..%2Fstate.json`).set(auth(coachId)).expect(404);
    await request(app).get(`/api/kits/${kitId}/preview/index.m3u8`).set(auth(strangerId)).expect(404);
    await request(app).get(`/api/kits/${kitId}/preview/index.m3u8`).set(auth(coachId)).expect(404);
  });

  it("lets an owner connect a new camera by its Reolink ID, keeping the password off this database", async () => {
    await request(app).get(`/api/kits/manage?academyId=${academyId}`).set(auth(ownerId)).expect(200)
      .expect((r) => { expect(r.body.canAdd).toBe(true); expect(r.body.canAddReplayCamera).toBe(false); });
    const send = { academyId, name: "Away kit", uid: "9527-000i-o6bz-1xd0", password: "pa ss\"word" };
    await request(app).post("/api/kits/manage/connect").set(auth(coachId)).send(send).expect(403);
    await request(app).post("/api/kits/manage/connect").set(auth(ownerId)).send({ ...send, uid: "hello" }).expect(400)
      .expect((r) => expect(r.body.error).toMatch(/sticker/));
    await request(app).post("/api/kits/manage/connect").set(auth(ownerId)).send({ ...send, uid: "9527000IO6BZ1XD9" }).expect(409)
      .expect((r) => expect(r.body.error).toMatch(/already connected/));
    const made = await request(app).post("/api/kits/manage/connect").set(auth(ownerId)).send(send).expect(201);
    const n = Number(/^camera(\d+)$/.exec(made.body.kit.cameraId)?.[1]);
    expect(n).toBeGreaterThanOrEqual(10);
    expect(control.registered.at(-1)).toEqual({ path: `/kit/camera${n}/register`, uid: "9527000IO6BZ1XD0", password: 'pa ss"word' });
    const [row] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, made.body.kit.id));
    expect(JSON.stringify(row)).not.toContain("pa ss");
    // Wrong password: type it again. Replay's own cameras can't be changed this way.
    await request(app).post(`/api/kits/manage/${made.body.kit.id}/connection`).set(auth(ownerId)).send({ uid: "9527000IO6BZ1XD0", password: "new" }).expect(200);
    await request(app).post(`/api/kits/manage/${kitId}/connection`).set(auth(adminId)).send({ uid: "9527000IO6BZ1XD0", password: "new" }).expect(409);
    await db.update(cameraKitsTable).set({ archived: true }).where(eq(cameraKitsTable.id, made.body.kit.id));
  });

  it("needs the mast height typed, records, and keeps what was played on Stop", async () => {
    await request(app).post(`/api/kits/${kitId}/setups`).set(auth(coachId)).send({ pitchId }).expect(400);
    await request(app).post(`/api/kits/${kitId}/setups`).set(auth(coachId)).send({ pitchId, mastHeightM: 0.5 }).expect(400);
    const created = await request(app).post(`/api/kits/${kitId}/setups`).set(auth(coachId)).send({ pitchId, mastHeightM: 4.5 }).expect(201);
    const setupId = created.body.setup.id;
    expect(created.body.setup).toMatchObject({ status: "setting_up", mastHeightM: 4.5, knownLengthM: 40, knownWidthM: 20, wifiSsid: "ReplayKit1" });

    // The preview needs vps1's kit endpoints; without them it says so instead of failing silently.
    await request(app).get(`/api/kits/setups/${setupId}/snapshot`).set(auth(coachId)).expect(501);
    await request(app).get(`/api/kits/${kitId}/status`).set(auth(coachId)).expect(200).expect((r) => expect(r.body).toEqual({ online: false, reason: "unsupported" }));

    const started = await request(app).post(`/api/kits/setups/${setupId}/start`).set(auth(coachId)).send({ minutes: 90, kind: "match", title: "Thursday 5s" }).expect(200);
    expect(started.body.setup.status).toBe("recording");
    expect(started.body.setup.footage.status).toBe("scheduled");
    const [kit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, kitId));
    const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, kit.fieldId!));
    expect(field).toMatchObject({ isHidden: true, cameraId: "camera9" });
    // A camera that already has a field keeps it: no second field shares a camera.
    const reuse = await request(app).post("/api/kits/manage").set(auth(adminId)).send({ academyId, name: "Kit fixed", cameraId: "camera1" }).expect(201);
    const { ensureKitField } = await import("../lib/cameraKits");
    const [reuseKit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, reuse.body.kit.id));
    const homeFields = await db.select({ id: fieldsTable.id }).from(fieldsTable).where(eq(fieldsTable.cameraId, "camera1")).orderBy(fieldsTable.id);
    expect(await ensureKitField(reuseKit)).toBe(homeFields[0].id);
    expect((await db.select({ id: fieldsTable.id }).from(fieldsTable).where(eq(fieldsTable.cameraId, "camera1"))).length).toBe(homeFields.length);
    await db.update(cameraKitsTable).set({ archived: true }).where(eq(cameraKitsTable.id, reuseKit.id));
    expect(control.calls.some((c) => c.path.startsWith("/record-hq/camera9") && c.method === "POST")).toBe(true);

    // A second set-up on the same kit can't record at the same time.
    const other = await request(app).post(`/api/kits/${kitId}/setups`).set(auth(coachId)).send({ placeName: "Away pitch", placeSize: "7", mastHeightM: 6 }).expect(201);
    await request(app).post(`/api/kits/setups/${other.body.setup.id}/start`).set(auth(coachId)).send({ minutes: 60 }).expect(409);

    // Stop after 10 minutes: the booking is cancelled and the 10 minutes are pulled from the SD card.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    const { ammanLocal } = await import("../lib/venues/core");
    await db.update(cameraSetupsTable).set({ startLocal: ammanLocal(tenMinutesAgo), startedAt: tenMinutesAgo }).where(eq(cameraSetupsTable.id, setupId));
    const stopped = await request(app).post(`/api/kits/setups/${setupId}/stop`).set(auth(coachId)).expect(200);
    expect(stopped.body.setup.status).toBe("recording");
    expect(stopped.body.setup.footage.id).not.toBe(started.body.setup.footage.id);
    const [pull] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, stopped.body.setup.footage.id));
    expect(pull.requestedSeconds).toBe(600);
    expect(control.calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("uses a measurement within 3% for the stats, and holds one that isn't for the owner", async () => {
    const videoId = "eeeeeeee-1111-4111-8111-111111111111";
    const [setup] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.pitchId, pitchId)).limit(1);
    const [req] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId!));
    await db.update(footageRequestsTable).set({ status: "ready", videoId }).where(eq(footageRequestsTable.id, req.id));
    await request(app).get(`/api/kits/setups/${setup.id}`).set(auth(coachId)).expect(200).expect((r) => expect(r.body.setup.status).toBe("measuring"));

    await request(app).get("/api/worker/kit-setups/pending").expect(401);
    const pending = await request(app).get("/api/worker/kit-setups/pending").set("x-worker-key", "kit-worker-key").expect(200);
    expect(pending.body.setups.find((s: { setupId: number }) => s.setupId === setup.id)).toMatchObject({ cameraId: "camera9", mastHeightM: 4.5, knownLengthM: 40, knownWidthM: 20 });

    const posted = await request(app).post(`/api/worker/kit-setups/${setup.id}/calibration`).set("x-worker-key", "kit-worker-key")
      .send({ ok: true, lengthM: 40.8, widthM: 18.8, tiltDeg: 14.2, warnings: [], pitchModel: model(40.8, 18.8) }).expect(200);
    expect(posted.body.status).toBe("needs_look");

    // A recording made in the set-up's window doesn't read a model nobody has approved.
    const [recording] = await db.insert(recordingsTable).values({
      fieldId: req.fieldId, court: "cam9", date: req.startLocal.slice(0, 10), timeSlot: req.startLocal.slice(11, 16),
      duration: "10:00", videoUrl: `https://cdn.test/${videoId}/playlist.m3u8`, isVisible: false,
    } as typeof recordingsTable.$inferInsert).returning({ id: recordingsTable.id });
    await db.insert(analysisJobsTable).values({
      recordingId: recording.id,
      status: "running",
    });
    await db.insert(analysisJobsTable).values({
      recordingId: recording.id,
      status: "queued",
    });
    expect(await kitRoleForRecording(recording.id, { id: coachId, isAdmin: false })).toBe("use");
    expect(await kitRoleForRecording(recording.id, { id: ownerId, isAdmin: false })).toBe("manage");
    expect(await kitRoleForRecording(recording.id, { id: strangerId, isAdmin: false })).toBeNull();
    const storageFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("#EXTM3U\n", { status: 200 }));
    await request(app).get(`/api/recordings/${recording.id}`).set(auth(coachId)).expect(200)
      .expect((r) => expect(r.body.videoUrl).toBe(`https://replayjo.b-cdn.net/vod/${videoId}/play.m3u8`));
    expect(storageFetch).toHaveBeenCalledOnce();
    storageFetch.mockRestore();
    await request(app).get(`/api/recordings/${recording.id}`).set(auth(strangerId)).expect(404);
    await request(app).get(`/api/kits/setups/${setup.id}`).set(auth(coachId)).expect(200).expect((r) => {
      expect(r.body.setup).toMatchObject({ recordingId: recording.id, analysisStatus: "queued" });
    });
    expect((await cameraForRecording(recording.id)).pitchModel).toBeNull();

    // Coaches can't approve; the owner uses the saved size, and the recording reads it.
    await request(app).post(`/api/kits/setups/${setup.id}/review`).set(auth(coachId)).send({ action: "approve" }).expect(403);
    const reviewed = await request(app).post(`/api/kits/setups/${setup.id}/review`).set(auth(ownerId)).send({ action: "use_saved" }).expect(200);
    expect(reviewed.body.setup.status).toBe("approved");
    const camera = await cameraForRecording(recording.id);
    expect(camera.pitchModel?.pitchWidthMetres).toBeCloseTo(40);
    expect(camera.pitchModel?.pitchHeightMetres).toBeCloseTo(20);

    const manage = await request(app).get(`/api/kits/manage?academyId=${academyId}`).set(auth(ownerId)).expect(200);
    expect(manage.body.canAdd).toBe(true);
    expect(manage.body.canAddReplayCamera).toBe(false);
    expect(manage.body.setups.length).toBeGreaterThanOrEqual(2);
    expect(manage.body.setups.find((item: { id: number }) => item.id === setup.id)).toMatchObject({
      recordingId: recording.id,
      analysisStatus: "queued",
    });
    await request(app).get(`/api/kits/manage?academyId=${academyId}`).set(auth(coachId)).expect(403);

    const [newAcademy] = await db.insert(academiesTable).values({
      name: `Moved kit academy ${tag}`,
      fieldId: req.fieldId,
    }).returning({ id: academiesTable.id });
    await db.insert(academyMembersTable).values({ userId: strangerId, academyId: newAcademy.id, role: "owner" });
    const videoIdB = "f1234567-1234-4234-8234-123456789abc";
    const [kitB] = await db.insert(cameraKitsTable).values({
      academyId: newAcademy.id,
      fieldId: req.fieldId,
      name: `Kit B ${tag}`,
      cameraId: "camera8",
      token: `kit-b-${tag}`,
    }).returning({ id: cameraKitsTable.id });
    const [requestB] = await db.insert(footageRequestsTable).values({
      fieldId: req.fieldId,
      academyId: newAcademy.id,
      cameraId: "camera8",
      requestedBy: strangerId,
      startLocal: req.startLocal,
      endLocal: req.endLocal,
      requestedSeconds: 600,
      status: "ready",
      videoId: videoIdB.replace(/-/g, "").toUpperCase(),
    }).returning({ id: footageRequestsTable.id });
    await db.insert(cameraSetupsTable).values({
      kitId: kitB.id,
      academyId: newAcademy.id,
      mastHeightM: 4,
      kind: "match",
      footageRequestId: requestB.id,
    });
    const [recordingB] = await db.insert(recordingsTable).values({
      fieldId: req.fieldId,
      court: "camera8",
      date: req.startLocal.slice(0, 10),
      timeSlot: req.startLocal.slice(11, 16),
      duration: "10:00",
      videoUrl: `https://cdn.test/${videoIdB}/playlist.m3u8`,
      isVisible: false,
    }).returning({ id: recordingsTable.id });

    // A member of kit A's academy cannot access kit B's hidden recording.
    expect(await kitRoleForRecording(recordingB.id, { id: ownerId, isAdmin: false })).toBeNull();
    await request(app).get(`/api/recordings/${recordingB.id}`).set(auth(ownerId)).expect(404);
    expect(await kitRoleForRecording(recordingB.id, { id: strangerId, isAdmin: false })).toBe("manage");
    const fetchNewAcademyRecording = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("#EXTM3U\n", { status: 200 }));
    await request(app).get(`/api/recordings/${recordingB.id}`).set(auth(strangerId)).expect(200);
    expect(fetchNewAcademyRecording).toHaveBeenCalledOnce();
    fetchNewAcademyRecording.mockRestore();

    // Moving kit A does not move the access boundary for its existing setup.
    await db.update(cameraKitsTable).set({ academyId: newAcademy.id }).where(eq(cameraKitsTable.id, kitId));
    expect(await kitRoleForRecording(recording.id, { id: ownerId, isAdmin: false })).toBe("manage");
    expect(await kitRoleForRecording(recording.id, { id: strangerId, isAdmin: false })).toBeNull();
    await request(app).get(`/api/recordings/${recording.id}`).set(auth(ownerId)).expect(200);
    await request(app).get(`/api/recordings/${recording.id}`).set(auth(strangerId)).expect(404);

    // A blank footage videoId must never grant access to another recording.
    const [emptyRequest] = await db.insert(footageRequestsTable).values({
      fieldId: req.fieldId,
      academyId: newAcademy.id,
      cameraId: "camera9",
      requestedBy: strangerId,
      startLocal: req.startLocal,
      endLocal: req.endLocal,
      requestedSeconds: 600,
      status: "ready",
      videoId: "",
    }).returning({ id: footageRequestsTable.id });
    await db.insert(cameraSetupsTable).values({
      kitId,
      academyId: newAcademy.id,
      mastHeightM: 4,
      kind: "match",
      footageRequestId: emptyRequest.id,
    });
    const unrelatedVideoId = "c1234567-1234-4234-8234-123456789abc";
    const [unrelatedRecording] = await db.insert(recordingsTable).values({
      fieldId: req.fieldId,
      court: "camera9",
      date: req.startLocal.slice(0, 10),
      timeSlot: req.startLocal.slice(11, 16),
      duration: "10:00",
      videoUrl: `https://cdn.test/${unrelatedVideoId}/playlist.m3u8`,
      isVisible: false,
    }).returning({ id: recordingsTable.id });
    expect(await kitRoleForRecording(unrelatedRecording.id, { id: strangerId, isAdmin: false })).toBeNull();
    await request(app).get(`/api/recordings/${unrelatedRecording.id}`).set(auth(strangerId)).expect(404);
  });
});

describe("Replay Cameras v2: a camera someone owns", () => {
  let buyerId: number;
  let rivalId: number;
  let plainId: number;
  let buyerKit: { id: number; token: string };
  let rivalKit: { id: number; token: string };
  let gameId: number;
  let pitchGameId: number;
  const VIDEO = "abcdef01-2345-4678-9abc-def012345678";
  const uidFor = (n: number) => `K${n}${String(tag).slice(-13)}`;
  const asReq = (id: number) => ({ headers: { "x-test-user": String(id) } }) as unknown as Request;
  const jpeg = () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg" } });
  const k = (path = "") => `/api/kits/${buyerKit.id}${path}`;
  // MediaMTX fMP4 HLS, as the link relay serves it.
  const MULTIVARIANT = [
    "#EXTM3U",
    "#EXT-X-VERSION:9",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    "",
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.640028",RESOLUTION=1536x432,FRAME-RATE=20.000',
    "main_stream.m3u8",
    "",
  ].join("\n");
  const MEDIA = [
    "#EXTM3U",
    "#EXT-X-VERSION:9",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:17",
    '#EXT-X-MAP:URI="7a1f_main_init.mp4"',
    "#EXTINF:2.00000,",
    "7a1f_main_seg17.mp4",
    "#EXTINF:2.00000,",
    "7a1f_main_seg18.mp4?session=relay-own",
    "#EXTINF:2.00000,",
    "https://cdn.example/abs_seg19.mp4",
    "",
  ].join("\n");
  const asText = (res: unknown, done: (err: Error | null, body: string) => void) => {
    const stream = res as NodeJS.ReadableStream;
    let text = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { text += chunk; });
    stream.on("end", () => done(null, text));
  };
  const g = (id: number, path = "") => `/api/kits/setups/${id}${path}`;

  beforeAll(async () => {
    resetKitClaimLimits();
    const users = await db.insert(usersTable).values([
      { email: `kit-buyer-${tag}@t.test`, name: "Buyer" },
      { email: `kit-rival-${tag}@t.test`, name: "Rival" },
      { email: `kit-plain-${tag}@t.test`, name: "Plain" },
    ]).returning({ id: usersTable.id });
    [buyerId, rivalId, plainId] = users.map((u) => u.id);
    const a = await request(app).post("/api/kits/manage").set(auth(adminId))
      .send({ name: "Buyer cam", cameraId: "camera21", uid: uidFor(21).toLowerCase(), linkN: 21 }).expect(201);
    expect(a.body.kit).toMatchObject({ uid: uidFor(21), linkN: 21, connection: "link", ownerUserId: null, academyId: null });
    buyerKit = { id: a.body.kit.id, token: a.body.kit.token };
    const b = await request(app).post("/api/kits/manage").set(auth(adminId))
      .send({ name: "Rival cam", cameraId: "camera22", uid: uidFor(22), linkN: 22 }).expect(201);
    rivalKit = { id: b.body.kit.id, token: b.body.kit.token };
    // A UID belongs to one camera.
    await request(app).post("/api/kits/manage").set(auth(adminId)).send({ name: "Copy", cameraId: "camera23", uid: uidFor(21) }).expect(409);
  });

  afterEach(() => {
    control.respond = null;
    control.raw = null;
  });

  afterAll(() => resetKitClaimLimits());

  it("claims with the sticker token: once, by one person, with no Labs switch", async () => {
    await request(app).get("/api/kits/access").set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.body).toMatchObject({ enabled: false, ownsCameras: false }));
    await request(app).get("/api/kits").set(auth(buyerId)).expect(404);
    await request(app).post("/api/kits/claim").send({ token: buyerKit.token }).expect(401);
    await request(app).post("/api/kits/claim").set(auth(buyerId)).send({ token: "nope" }).expect(404);
    await request(app).post("/api/kits/claim").set(auth(buyerId)).send({ token: "0".repeat(24) }).expect(404);

    const claimed = await request(app).post("/api/kits/claim").set(auth(buyerId)).send({ token: buyerKit.token.toUpperCase() }).expect(200);
    expect(claimed.body.kit).toMatchObject({ id: buyerKit.id, ownerUserId: buyerId, role: "manage", connection: "link", linkN: 21, uid: uidFor(21), academyId: null });
    const [first] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, buyerKit.id));
    expect(first.claimedAt).toBeInstanceOf(Date);

    // Idempotent for the owner; nobody else can take it.
    await request(app).post("/api/kits/claim").set(auth(buyerId)).send({ token: buyerKit.token }).expect(200)
      .expect((r) => expect(r.body.kit.ownerUserId).toBe(buyerId));
    const [again] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, buyerKit.id));
    expect(again.claimedAt?.getTime()).toBe(first.claimedAt?.getTime());
    await request(app).post("/api/kits/claim").set(auth(rivalId)).send({ token: buyerKit.token }).expect(409)
      .expect((r) => expect(r.body.error).toBe("claimed"));

    // An academy's camera, or an archived one, can't be claimed.
    const [academyKit] = await db.select({ token: cameraKitsTable.token }).from(cameraKitsTable).where(eq(cameraKitsTable.id, kitId));
    await request(app).post("/api/kits/claim").set(auth(rivalId)).send({ token: academyKit.token }).expect(409)
      .expect((r) => expect(r.body.error).toBe("academy"));
    const archivedToken = crypto.randomBytes(12).toString("hex");
    await db.insert(cameraKitsTable).values({ name: "Retired", cameraId: "camera29", token: archivedToken, archived: true });
    await request(app).post("/api/kits/claim").set(auth(rivalId)).send({ token: archivedToken }).expect(404);
    const [academyKitRow] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, kitId));
    expect(academyKitRow.ownerUserId).toBeNull();

    await request(app).get("/api/kits/access").set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.body).toMatchObject({ enabled: true, ownsCameras: true, manageableAcademies: [] }));
    await request(app).get("/api/kits").set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.body.kits.map((kit: { id: number }) => kit.id)).toEqual([buyerKit.id]));
    await request(app).get(`/api/kits/by-token/${buyerKit.token}`).set(auth(buyerId)).expect(200);
    await request(app).post("/api/kits/claim").set(auth(rivalId)).send({ token: rivalKit.token }).expect(200);
  });

  it("limits claims to 10 an hour per person", async () => {
    resetKitClaimLimits();
    for (let i = 0; i < 10; i += 1) {
      await request(app).post("/api/kits/claim").set(auth(plainId)).send({ token: "1".repeat(24) }).expect(404);
    }
    await request(app).post("/api/kits/claim").set(auth(plainId)).send({ token: buyerKit.token }).expect(429);
    await request(app).post("/api/kits/claim").set(auth(buyerId)).send({ token: buyerKit.token }).expect(200);
    resetKitClaimLimits();
  });

  it("never lets one owner reach another's camera", async () => {
    const routes: Array<["get" | "post" | "patch", string]> = [
      ["get", k("/status")], ["get", k("/still")], ["post", k("/preview")], ["get", k("/preview")],
      ["get", k("/preview/index.m3u8")], ["get", k("/places")], ["post", k("/setups")],
      ["patch", `/api/kits/manage/${buyerKit.id}`], ["post", `/api/kits/manage/${buyerKit.id}/wifi`],
    ];
    for (const [method, path] of routes) {
      await request(app)[method](path).set(auth(rivalId)).send({}).expect(403);
      await request(app)[method](path).set(auth(plainId)).send({}).expect(404);
    }
    await request(app).get(`/api/kits/by-token/${buyerKit.token}`).set(auth(rivalId)).expect(403)
      .expect((r) => expect(r.body.code).toBe("not_yours"));
    // An owner can't move a camera into an academy or hand it on; admins can release it.
    await request(app).patch(`/api/kits/manage/${buyerKit.id}`).set(auth(buyerId)).send({ name: "My cam", academyId, ownerUserId: rivalId, linkN: 5 }).expect(200)
      .expect((r) => expect(r.body.kit).toMatchObject({ name: "My cam", academyId: null, ownerUserId: buyerId, linkN: 21 }));
  });

  it("reports status and serves the still and the live relay files to the owner", async () => {
    control.respond = (path) => path === "/kit/camera21/status"
      ? { ok: true, status: 200, body: { online: true, link: true, recording: false, sd: { totalGB: 128, freeGB: 100.5 }, firmware: "v3.0.0.4518-r1", ssid: "ReplayKit", signal: -51 } }
      : undefined;
    await request(app).get(k("/status")).set(auth(buyerId)).expect(200).expect((r) => expect(r.body).toEqual({
      online: true, ssid: "ReplayKit", signal: -51, battery: null, link: true, recording: false, sd: { totalGB: 128, freeGB: 100.5 }, firmware: "v3.0.0.4518-r1",
    }));

    control.raw = (path) => {
      if (path.startsWith("/kit/camera21/snapshot")) return jpeg();
      if (path.startsWith("/kit/camera21/preview/index.m3u8")) return new Response(MULTIVARIANT, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      if (path.startsWith("/kit/camera21/preview/main_stream.m3u8")) return new Response(MEDIA, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      if (path.startsWith("/kit/camera21/preview/")) return new Response("<b>not video</b>", { status: 200, headers: { "content-type": "text/html" } });
      return undefined;
    };
    const still = await request(app).get(k("/still")).set(auth(buyerId)).expect(200);
    expect(still.headers["content-type"]).toBe("image/jpeg");
    expect(control.rawCalls.at(-1)).toBe("/kit/camera21/snapshot?q=main");
    await request(app).get(k("/still?q=sub")).set(auth(buyerId)).expect(200);
    expect(control.rawCalls.at(-1)).toBe("/kit/camera21/snapshot?q=sub");
    await request(app).get(k("/still?q=huge")).set(auth(buyerId)).expect(400);

    await request(app).post(k("/preview?stream=main")).set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.body).toEqual({ state: "unsupported", via: null, message: null, reason: null, stream: "main" }));
    expect(control.calls.at(-1)?.path).toBe("/kit/camera21/preview?stream=main");
    control.respond = (path) => path.startsWith("/kit/camera21/preview?") ? { ok: true, status: 200, body: { state: "ready", via: "link", message: null } } : undefined;
    await request(app).get(k("/preview")).set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.body).toEqual({ state: "ready", via: "link", message: null, reason: null, stream: "sub" }));
    await request(app).post(k("/preview?stream=4k")).set(auth(buyerId)).expect(400);

    const playlist = await request(app).get(k("/preview/index.m3u8?stream=main&session=ab-12_cd")).set(auth(buyerId)).buffer(true).parse(asText).expect(200);
    expect(playlist.headers["content-type"]).toMatch(/^application\/vnd\.apple\.mpegurl/);
    expect(playlist.headers["cache-control"]).toBe("no-store");
    expect(control.rawCalls.at(-1)).toBe("/kit/camera21/preview/index.m3u8?stream=main&session=ab-12_cd");
    // Safari drops the query on child playlists: every relative URI carries stream and session.
    expect(playlist.body).toBe([
      "#EXTM3U",
      "#EXT-X-VERSION:9",
      "#EXT-X-INDEPENDENT-SEGMENTS",
      "",
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.640028",RESOLUTION=1536x432,FRAME-RATE=20.000',
      "main_stream.m3u8?stream=main&session=ab-12_cd",
      "",
    ].join("\n"));
    const media = await request(app).get(k("/preview/main_stream.m3u8?stream=main&session=ab-12_cd")).set(auth(buyerId)).buffer(true).parse(asText).expect(200);
    expect(media.body).toBe([
      "#EXTM3U",
      "#EXT-X-VERSION:9",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:17",
      '#EXT-X-MAP:URI="7a1f_main_init.mp4?stream=main&session=ab-12_cd"',
      "#EXTINF:2.00000,",
      "7a1f_main_seg17.mp4?stream=main&session=ab-12_cd",
      "#EXTINF:2.00000,",
      // A parameter the relay already set is kept.
      "7a1f_main_seg18.mp4?session=relay-own&stream=main",
      "#EXTINF:2.00000,",
      "https://cdn.example/abs_seg19.mp4",
      "",
    ].join("\n"));
    // No query on the request: the playlist goes out as the relay wrote it.
    await request(app).get(k("/preview/main_stream.m3u8")).set(auth(buyerId)).buffer(true).parse(asText).expect(200)
      .expect((r) => expect(r.body).toBe(MEDIA));
    const segment = await request(app).get(k("/preview/a1_seg12.mp4")).set(auth(buyerId)).expect(200);
    expect(segment.headers["content-type"]).toMatch(/^video\/mp4/);
    expect(segment.headers["x-content-type-options"]).toBe("nosniff");
    await request(app).get(k("/preview/seg_000123.ts")).set(auth(buyerId)).expect(200)
      .expect((r) => expect(r.headers["content-type"]).toMatch(/^video\/mp2t/));

    const before = control.rawCalls.length;
    for (const bad of ["..", ".hidden", "a".repeat(81), "seg%20one.mp4", "x%2F..%2Fy", "index.m3u8?session=a%20b", "index.m3u8?stream=4k", "index.m3u8?session=a&session=b"]) {
      await request(app).get(k(`/preview/${bad}`)).set(auth(buyerId)).expect(404);
    }
    expect(control.rawCalls.length).toBe(before);

    // Reached only through Reolink's cloud: no still, and the app is told why.
    control.raw = (path) => path.startsWith("/kit/camera21/snapshot") ? new Response("", { status: 409 }) : undefined;
    await request(app).get(k("/still")).set(auth(buyerId)).expect(409).expect((r) => expect(r.body.reason).toBe("cloud"));
  });

  it("records a personal game without analysis, keeps it private, and analyses it when switched on later", async () => {
    const made = await request(app).post(k("/setups")).set(auth(buyerId)).send({ placeName: "Park", placeSize: "7", mastHeightM: 5, analyse: false }).expect(201);
    gameId = made.body.setup.id;
    expect(made.body.setup).toMatchObject({ academyId: null, analyse: false, pitchMarks: null, share: null, videoId: null, status: "setting_up" });

    const gameRoutes: Array<["get" | "post" | "patch" | "delete", string]> = [
      ["get", g(gameId)], ["patch", g(gameId)], ["post", g(gameId, "/start")], ["post", g(gameId, "/pitch")],
      ["get", g(gameId, "/still")], ["get", g(gameId, "/snapshot")], ["post", g(gameId, "/share")], ["delete", g(gameId, "/share")],
      ["post", g(gameId, "/cancel")], ["post", g(gameId, "/review")],
    ];
    for (const [method, path] of gameRoutes) {
      await request(app)[method](path).set(auth(rivalId)).send({}).expect(403);
      await request(app)[method](path).set(auth(plainId)).send({}).expect(404);
    }

    // Either way before kick-off.
    await request(app).patch(g(gameId)).set(auth(buyerId)).send({ analyse: true }).expect(200).expect((r) => expect(r.body.setup.analyse).toBe(true));
    await request(app).patch(g(gameId)).set(auth(buyerId)).send({ analyse: false, title: "Sunday" }).expect(200)
      .expect((r) => expect(r.body.setup).toMatchObject({ analyse: false, title: "Sunday" }));

    const before = control.calls.length;
    const started = await request(app).post(g(gameId, "/start")).set(auth(buyerId)).send({ minutes: 60, kind: "match" }).expect(200);
    expect(started.body.setup.status).toBe("recording");
    const post = control.calls.slice(before).find((c) => c.path.startsWith("/record-hq/camera21?") && c.method === "POST");
    expect(post?.path).toContain("ref=fr-");
    expect(post?.path).not.toContain("analyse=1");

    const [kitRow] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, buyerKit.id));
    const [field] = await db.select().from(fieldsTable).where(eq(fieldsTable.id, kitRow.fieldId!));
    expect(field).toMatchObject({ isHidden: true, cameraId: "camera21" });

    // The footage comes in through the owner completion path.
    const [booking] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, started.body.setup.footage.id));
    expect(booking.academyId).toBeNull();
    expect(booking.vpsJobId).toBeTruthy();
    control.respond = (path, opts) => path === `/record-hq/camera21/${booking.vpsJobId}` && !opts.method
      ? { ok: true, status: 200, body: { status: "done", videoId: VIDEO } }
      : undefined;
    await refreshOwnerRequest(booking, "camera21");
    control.respond = null;
    const [done] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id));
    // Private until the owner shares it: no automatic link.
    expect(done).toMatchObject({ status: "ready", videoId: VIDEO, shareToken: null, shareRevoked: true });
    const [recording] = await db.select().from(recordingsTable).where(like(recordingsTable.videoUrl, `%/${VIDEO}/%`));
    expect(recording.isVisible).toBe(false);
    expect(await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recording.id))).toHaveLength(0);
    await request(app).get(g(gameId)).set(auth(buyerId)).expect(200).expect((r) => expect(r.body.setup).toMatchObject({
      status: "approved", analyse: false, videoId: VIDEO, recordingId: recording.id, analysisStatus: null, share: null,
    }));

    // The game's own recording: its owner watches it, nobody else does.
    expect(await kitRoleForRecording(recording.id, { id: buyerId, isAdmin: false })).toBe("manage");
    expect(await kitRoleForRecording(recording.id, { id: rivalId, isAdmin: false })).toBeNull();
    expect(await canViewBunnyVideo(asReq(buyerId), VIDEO)).toBe(true);
    expect(await canViewBunnyVideo(asReq(buyerId), VIDEO.replace(/-/g, ""))).toBe(true);
    expect(await canViewBunnyVideo(asReq(rivalId), VIDEO)).toBe(false);
    expect(await canViewBunnyVideo(asReq(plainId), VIDEO)).toBe(false);
    expect(await canViewRecording(asReq(buyerId), recording.id)).toBe(true);
    expect(await canViewRecording(asReq(rivalId), recording.id)).toBe(false);
    await request(app).get(`/api/videos/${VIDEO}/ball-path`).set(auth(buyerId)).expect(404).expect((r) => expect(r.body.error).toBe("No analysed ball path"));
    await request(app).get(`/api/videos/${VIDEO}/ball-path`).set(auth(rivalId)).expect(404).expect((r) => expect(r.body.error).toBe("Not found"));

    // Switched on afterwards: the analysis is queued now and the pitch is measured from it.
    const on = await request(app).patch(g(gameId)).set(auth(buyerId)).send({ analyse: true }).expect(200);
    expect(on.body.setup).toMatchObject({ analyse: true, status: "measuring" });
    const jobs = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recording.id));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].params).toMatchObject({ footageRequestId: booking.id, liveJob: booking.vpsJobId });
    await request(app).get(g(gameId)).set(auth(buyerId)).expect(200).expect((r) => expect(r.body.setup.analysisStatus).toBe("queued"));
    await request(app).patch(g(gameId)).set(auth(buyerId)).send({ analyse: true }).expect(200);
    expect(await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recording.id))).toHaveLength(1);
    // Off only before kick-off.
    await request(app).patch(g(gameId)).set(auth(buyerId)).send({ analyse: false }).expect(409);
  });

  it("asks vps1 to analyse an analysed game as it records", async () => {
    const made = await request(app).post(`/api/kits/${rivalKit.id}/setups`).set(auth(rivalId)).send({ placeName: "School", mastHeightM: 4 }).expect(201);
    expect(made.body.setup.analyse).toBe(true);
    const before = control.calls.length;
    await request(app).post(g(made.body.setup.id, "/start")).set(auth(rivalId)).send({ minutes: 60 }).expect(200);
    const post = control.calls.slice(before).find((c) => c.path.startsWith("/record-hq/camera22?") && c.method === "POST");
    expect(post?.path).toContain("analyse=1");
  });

  it("shares a game for 7 days, renews it and revokes it; academy games share too", async () => {
    await request(app).post(g(gameId, "/share")).set(auth(rivalId)).expect(403);
    const first = await request(app).post(g(gameId, "/share")).set(auth(buyerId)).expect(200);
    expect(first.body.url).toMatch(/^\/w\/[0-9a-f]{32}$/);
    const expires = Date.parse(first.body.expiresAt);
    expect(Math.abs(expires - (Date.now() + 7 * 24 * 3600_000))).toBeLessThan(60_000);
    const token = first.body.url.slice(3);
    expect(await resolveOwnerShare(token)).toMatchObject({ videoId: VIDEO });
    await request(app).get(g(gameId)).set(auth(buyerId)).expect(200).expect((r) => expect(r.body.setup.share).toEqual(first.body));

    const renewed = await request(app).post(g(gameId, "/share")).set(auth(buyerId)).expect(200);
    expect(renewed.body.url).toBe(first.body.url);
    expect(Date.parse(renewed.body.expiresAt)).toBeGreaterThanOrEqual(expires);

    await request(app).delete(g(gameId, "/share")).set(auth(buyerId)).expect(200);
    expect(await resolveOwnerShare(token)).toBeNull();
    await request(app).get(g(gameId)).set(auth(buyerId)).expect(200).expect((r) => expect(r.body.setup.share).toBeNull());
    const fresh = await request(app).post(g(gameId, "/share")).set(auth(buyerId)).expect(200);
    expect(fresh.body.url).not.toBe(first.body.url);

    // An academy's game: managers share it, coaches don't; /w/<token> resolves although it has an academy.
    const [academyGame] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.pitchId, pitchId)).limit(1);
    await request(app).post(g(academyGame.id, "/share")).set(auth(coachId)).expect(403);
    const shared = await request(app).post(g(academyGame.id, "/share")).set(auth(ownerId)).expect(200);
    expect(await resolveOwnerShare(shared.body.url.slice(3))).toMatchObject({ academyId });
    await request(app).delete(g(academyGame.id, "/share")).set(auth(ownerId)).expect(200);

    // Nothing to share before the footage is in.
    const early = await request(app).post(k("/setups")).set(auth(buyerId)).send({ placeName: "Later", mastHeightM: 5 }).expect(201);
    await request(app).post(g(early.body.setup.id, "/share")).set(auth(buyerId)).expect(409);
    await request(app).get(g(early.body.setup.id, "/still")).set(auth(buyerId)).expect(409);
  });

  it("marks the pitch by hand: pass keeps the dots, fail changes nothing, and the dots beat automatic measuring", async () => {
    const made = await request(app).post(k("/setups")).set(auth(buyerId)).send({ placeName: "Club", mastHeightM: 6 }).expect(201);
    pitchGameId = made.body.setup.id;
    const body = {
      points: [{ x: 100, y: 900 }, { x: 900, y: 300 }, { x: 3100, y: 300 }, { x: 3900, y: 900 }],
      imageWidth: 4096, imageHeight: 1152, lengthM: 60, widthM: 35, mastHeightM: 6, source: "live",
    };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send(body).expect(501);
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...body, points: body.points.slice(0, 3) }).expect(400);
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...body, points: [...body.points.slice(0, 3), { x: 5000, y: 900 }] }).expect(400);
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...body, source: "game" }).expect(409);

    let sent: Record<string, unknown> = {};
    let reply: Record<string, unknown> = { verdict: "pass", rmsPx: 2.4, fix: null, lengthM: 58.5, widthM: 34, pitchModel: model(58.5, 34) };
    control.respond = (path, opts) => {
      if (path !== "/kit/camera21/pitch-fit" || opts.method !== "POST") return undefined;
      sent = JSON.parse(String(opts.body));
      return { ok: true, status: 200, body: reply };
    };
    const pass = await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send(body).expect(200);
    expect(pass.body).toMatchObject({ verdict: "pass", rmsPx: 2.4, fix: null, lengthM: 58.5, widthM: 34, mastHeightM: 6, source: "live", imageWidth: 4096, imageHeight: 1152, points: body.points });
    expect(sent).toMatchObject({ mode: "4k", lengthM: 60, widthM: 35, source: "live" });
    let [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchMarks?.verdict).toBe("pass");
    expect(row.calibration?.source).toBe("dots");
    expect(row.pitchModel?.pitchWidthMetres).toBeCloseTo(58.5);
    expect(row.status).toBe("setting_up");

    const wide = { ...body, imageWidth: 7680, imageHeight: 2160 };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send(wide).expect(200)
      .expect((r) => expect(r.body.mode).toBe("8k"));
    expect(sent.mode).toBe("8k");
    // The app may say which geometry the still has; it is sent on and stored.
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...wide, mode: "4k" }).expect(200);
    expect(sent.mode).toBe("4k");
    [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchMarks).toMatchObject({ mode: "4k", imageWidth: 7680 });
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...wide, mode: "16k" }).expect(400);

    // A pass keeps the fitted lines as the panorama bends them (pitch_fit.py's named segments), so the
    // saved picture redraws curved, never as straight lines between the dots.
    const polylines = {
      farTouchline: [[[900, 300], [2000, 280], [3100, 300]]],
      nearTouchline: [[[100, 900], [3900, 900]]],
      leftGoalLine: [[[100, 900], [900, 300]]],
      rightGoalLine: [[[3100, 300], [3900, 900]]],
      halfwayLine: [],
    };
    reply = { verdict: "pass", rmsPx: 2.4, fix: null, lengthM: 58.5, widthM: 34, pitchModel: model(58.5, 34), polylines };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...wide, mode: "8k" }).expect(200)
      .expect((r) => expect(r.body.polylines).toEqual(polylines));
    [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchMarks?.polylines).toEqual(polylines);

    // A failed fit says what to fix (the dot's index and the lens's lines) and keeps the dots that passed.
    reply = {
      verdict: "fail", rmsPx: 40, fix: "Move the far-right dot onto the corner flag.", fixCode: "dot_off:2",
      fixPoint: 2, polylines, perPointPx: [1, 2, 3, 40], lengthM: null, widthM: null, pitchModel: null,
    };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...wide, mode: "8k" }).expect(200)
      .expect((r) => expect(r.body).toMatchObject({
        verdict: "fail", fix: "Move the far-right dot onto the corner flag.", fixCode: "dot_off:2", fixPoint: 2, polylines,
      }));
    reply = { ...reply, fixCode: "<script>", fixPoint: "here", polylines: { farTouchline: [[["1", 2]]] } };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send({ ...wide, mode: "8k" }).expect(200)
      .expect((r) => expect(r.body).toMatchObject({ fixCode: null, fixPoint: null, polylines: null }));
    [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchMarks).toMatchObject({ verdict: "pass", imageWidth: 7680, polylines });
    reply = { verdict: "maybe" };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send(body).expect(502);
    reply = { verdict: "pass", rmsPx: 1, fix: null, lengthM: 50, widthM: 30, pitchModel: { nonsense: true } };
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(buyerId)).send(body).expect(502);
    await request(app).post(g(pitchGameId, "/pitch")).set(auth(rivalId)).send(body).expect(403);
    control.respond = null;

    // Automatic measuring after the analysis doesn't replace dots that passed.
    await db.update(cameraSetupsTable).set({ status: "measuring" }).where(eq(cameraSetupsTable.id, pitchGameId));
    const posted = await request(app).post(`/api/worker/kit-setups/${pitchGameId}/calibration`).set("x-worker-key", "kit-worker-key")
      .send({ ok: true, lengthM: 40, widthM: 20, warnings: [], pitchModel: model(40, 20) }).expect(200);
    expect(posted.body.status).toBe("approved");
    [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchModel?.pitchWidthMetres).toBeCloseTo(58.5);
    expect(row.calibration?.source).toBe("dots");

    // A worker that measured from the passed dots says so; its result is stored as dots.
    await db.update(cameraSetupsTable).set({ status: "measuring" }).where(eq(cameraSetupsTable.id, pitchGameId));
    await request(app).post(`/api/worker/kit-setups/${pitchGameId}/calibration`).set("x-worker-key", "kit-worker-key")
      .send({ ok: true, lengthM: 57, widthM: 33, warnings: [], pitchModel: model(57, 33), source: "dots" }).expect(200);
    [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, pitchGameId));
    expect(row.pitchModel?.pitchWidthMetres).toBeCloseTo(57);
    expect(row.calibration?.source).toBe("dots");
    await db.update(cameraSetupsTable).set({ status: "measuring" }).where(eq(cameraSetupsTable.id, pitchGameId));
    await request(app).post(`/api/worker/kit-setups/${pitchGameId}/calibration`).set("x-worker-key", "kit-worker-key")
      .send({ ok: true, source: "guess" }).expect(400);
    await db.update(cameraSetupsTable).set({ status: "measured" }).where(eq(cameraSetupsTable.id, pitchGameId));

    // The worker sees each game's analyse choice and its marks.
    const pending = await request(app).get("/api/worker/kit-setups/pending").set("x-worker-key", "kit-worker-key").expect(200);
    expect(pending.body.setups.find((s: { setupId: number }) => s.setupId === gameId)).toMatchObject({ analyse: true, pitchMarks: null, videoId: VIDEO });
  });

  it("serves a frame of the game once its footage is in, and takes dots on it", async () => {
    control.raw = (path) => path.startsWith("/kit/camera21/frame?")
      ? new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg", "x-recording-mode": "8K" } })
      : undefined;
    const frame = await request(app).get(g(gameId, "/still?t=12.5")).set(auth(buyerId)).expect(200);
    expect(frame.headers["content-type"]).toBe("image/jpeg");
    // What the camera recorded travels with the frame, for the dots placed on it.
    expect(frame.headers["x-recording-mode"]).toBe("8k");
    expect(control.rawCalls.at(-1)).toBe(`/kit/camera21/frame?video=${VIDEO}&t=12.5`);
    await request(app).get(g(gameId, "/still?t=-1")).set(auth(buyerId)).expect(400);
    await request(app).get(g(gameId, "/still")).set(auth(rivalId)).expect(403);
    let sent: Record<string, unknown> = {};
    control.respond = (path, opts) => {
      if (path !== "/kit/camera21/pitch-fit") return undefined;
      sent = JSON.parse(String(opts.body));
      return { ok: true, status: 200, body: { verdict: "review", rmsPx: 9, fix: "The far-left dot looks off.", lengthM: 61, widthM: 36, pitchModel: model(61, 36) } };
    };
    const gameDots = {
      points: [{ x: 100, y: 900 }, { x: 900, y: 300 }, { x: 3100, y: 300 }, { x: 3700, y: 900 }, { x: 2000, y: 280 }],
      imageWidth: 3840, imageHeight: 1080, lengthM: 60, widthM: 35, mastHeightM: 5, source: "game",
    };
    // A 3840-wide game frame doesn't say what was recorded: the app must.
    await request(app).post(g(gameId, "/pitch")).set(auth(buyerId)).send(gameDots).expect(400)
      .expect((r) => expect(r.body.code).toBe("mode_required"));
    const dots = await request(app).post(g(gameId, "/pitch")).set(auth(buyerId)).send({ ...gameDots, mode: "8k" }).expect(200);
    expect(dots.body).toMatchObject({ verdict: "review", fix: "The far-left dot looks off.", source: "game", mode: "8k" });
    expect(sent.mode).toBe("8k");
    const [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, gameId));
    expect(row.pitchMarks).toMatchObject({ mode: "8k", source: "game", verdict: "review" });
  });

  it("lists a person's games newest first, 20 a page, and nobody else's", async () => {
    const [kit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, buyerKit.id));
    // Made before the camera was claimed (Replay testing it): never the new owner's.
    const [old] = await db.insert(cameraSetupsTable).values({ kitId: kit.id, mastHeightM: 5, placeName: "Factory", createdAt: new Date(kit.claimedAt!.getTime() - 3600_000) }).returning();
    await db.insert(cameraSetupsTable).values(Array.from({ length: 22 }, (_, i) => ({ kitId: kit.id, mastHeightM: 5, placeName: `Pitch ${i}` })));
    const [cancelled] = await db.insert(cameraSetupsTable).values({ kitId: kit.id, mastHeightM: 5, placeName: "Rain", status: "cancelled" }).returning();

    const first = await request(app).get("/api/kits/games").set(auth(buyerId)).expect(200);
    expect(first.body.games).toHaveLength(20);
    expect(typeof first.body.nextCursor).toBe("string");
    const second = await request(app).get(`/api/kits/games?cursor=${first.body.nextCursor}`).set(auth(buyerId)).expect(200);
    expect(second.body.nextCursor).toBeNull();
    const all = [...first.body.games, ...second.body.games] as Array<{ id: number }>;
    const ids = all.map((game) => game.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(old.id);
    expect(ids).not.toContain(cancelled.id);
    expect(ids).toEqual(expect.arrayContaining([gameId, pitchGameId]));
    expect(all.find((game) => game.id === gameId)).toMatchObject({
      kitId: kit.id, kitName: "My cam", title: "Sunday", kind: "match", analyse: true, analysisStatus: "queued",
      videoId: VIDEO, pitch: "dots", posterUrl: expect.stringMatching(/^\/api\/hls-proxy\//),
    });
    expect(all.find((game) => game.id === pitchGameId)).toMatchObject({ status: "measured", videoId: null, posterUrl: null, recordingId: null, pitch: "dots" });
    await request(app).get(g(old.id)).set(auth(buyerId)).expect(403);

    const rival = await request(app).get("/api/kits/games").set(auth(rivalId)).expect(200);
    expect((rival.body.games as Array<{ id: number }>).some((game) => ids.includes(game.id))).toBe(false);
    await request(app).get("/api/kits/games").set(auth(plainId)).expect(200).expect((r) => expect(r.body).toEqual({ games: [], nextCursor: null }));
    const coach = await request(app).get("/api/kits/games").set(auth(coachId)).expect(200);
    expect((coach.body.games as Array<{ id: number }>).some((game) => ids.includes(game.id))).toBe(false);
    expect((coach.body.games as Array<{ kitId: number }>).length).toBeGreaterThan(0);
    await request(app).get("/api/kits/games?cursor=abc").set(auth(buyerId)).expect(400);
    await request(app).get("/api/kits/games").expect(401);
  });
});

describe("Stop, measure again and the measuring queue", () => {
  let kit: typeof cameraKitsTable.$inferSelect;
  const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000);

  beforeAll(async () => {
    [kit] = await db.insert(cameraKitsTable).values({
      academyId, name: `Stop kit ${tag}`, cameraId: "camera31", token: `stop-kit-${tag}`,
    }).returning();
    // Switched on for the academy (the first test does this too; these also run on their own).
    const rules = await db.select().from(settingsRulesTable)
      .where(and(eq(settingsRulesTable.key, "labs.portableCameras"), eq(settingsRulesTable.scopeId, academyId)));
    if (!rules.length) {
      await db.insert(settingsRulesTable).values({ key: "labs.portableCameras", scopeType: "academy", scopeId: academyId, value: true, priority: 0 });
      invalidateSettingsCache();
    }
  });

  afterEach(() => { control.respond = null; });

  /** A game recording since `startedMinutesAgo`, booked for `bookedMinutes`, on a live pull. */
  async function recordingGame(startedMinutesAgo: number, bookedMinutes: number, extra: Partial<typeof cameraSetupsTable.$inferInsert> = {}) {
    const { ammanLocal, wallMinutes, wallString } = await import("../lib/venues/core");
    const started = at(-startedMinutesAgo);
    const startLocal = ammanLocal(started);
    const endLocal = wallString(wallMinutes(startLocal) + bookedMinutes);
    const [field] = await db.select({ id: fieldsTable.id }).from(fieldsTable).limit(1);
    const [booking] = await db.insert(footageRequestsTable).values({
      fieldId: field.id, cameraId: kit.cameraId, requestedBy: coachId, startLocal, endLocal,
      requestedSeconds: bookedMinutes * 60, status: "recording", vpsJobId: `stop-job-${tag}-${startedMinutesAgo}-${bookedMinutes}`,
    }).returning();
    const [setup] = await db.insert(cameraSetupsTable).values({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: "Stop pitch", status: "recording",
      startedAt: started, endsAt: new Date(started.getTime() + bookedMinutes * 60_000), startLocal, endLocal,
      footageRequestId: booking.id, ...extra,
    }).returning();
    return { setup, booking };
  }

  it("only notes the time when Stop is pressed after the booked end, and never books a longer window", async () => {
    const { stopSetupRecording } = await import("../lib/cameraKits");
    const { setup, booking } = await recordingGame(95, 90);
    const before = control.calls.length;
    const row = await stopSetupRecording(setup, kit, coachId);
    expect(control.calls.slice(before)).toEqual([]);
    expect(row).toMatchObject({ status: "recording", footageRequestId: booking.id, endLocal: setup.endLocal });
    expect(row.stoppedAt).toBeInstanceOf(Date);
    const [still] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id));
    expect(still.status).toBe("recording");
  });

  it("caps what is pulled on Stop at the booked minutes", async () => {
    const { stopSetupRecording } = await import("../lib/cameraKits");
    // The wall clock says 95 minutes were played on a 90-minute booking whose end hasn't passed yet.
    const { setup } = await recordingGame(95, 90, { endsAt: at(5) });
    const row = await stopSetupRecording(setup, kit, coachId);
    const [pull] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, row.footageRequestId!));
    expect(pull.requestedSeconds).toBe(90 * 60);
    expect(row.endLocal).toBe(setup.endLocal);
  });

  it("keeps the game on its booking and stops normally when the booking can't be cancelled", async () => {
    const { setup, booking } = await recordingGame(20, 60);
    control.respond = (_path, opts) => opts.method === "DELETE"
      ? { ok: false, status: 500, body: { detail: "vps1 is busy" } }
      : undefined;
    const requestsBefore = await db.select({ id: footageRequestsTable.id }).from(footageRequestsTable);
    const res = await request(app).post(`/api/kits/setups/${setup.id}/stop`).set(auth(coachId)).expect(200);
    expect(res.body.setup).toMatchObject({ status: "recording", footage: { id: booking.id } });
    expect(res.body.setup.stoppedAt).toEqual(expect.any(String));
    const [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id));
    expect(row).toMatchObject({ status: "recording", footageRequestId: booking.id });
    expect(row.stoppedAt).toBeInstanceOf(Date);
    const requestsAfter = await db.select({ id: footageRequestsTable.id }).from(footageRequestsTable);
    expect(requestsAfter.length).toBe(requestsBefore.length);
  });

  it("lands the kept booking as the game's private footage, never a shared owner request", async () => {
    const { ensureKitField, stopSetupRecording } = await import("../lib/cameraKits");
    const { ammanLocal, wallMinutes, wallString } = await import("../lib/venues/core");
    const VIDEO = "cdcdcdcd-2222-4222-8222-222222222222";
    // A personal camera: its booking has no academy, which is exactly when an owner request is
    // shared automatically - unless it is a kit game.
    const [personal] = await db.insert(cameraKitsTable).values({
      name: `Personal stop kit ${tag}`, cameraId: "camera32", token: `stop-kit-p-${tag}`, ownerUserId: strangerId, claimedAt: at(-600),
    }).returning();
    const fieldId = await ensureKitField(personal);
    const started = at(-20);
    const startLocal = ammanLocal(started);
    const endLocal = wallString(wallMinutes(startLocal) + 60);
    const [booking] = await db.insert(footageRequestsTable).values({
      fieldId, cameraId: personal.cameraId, requestedBy: strangerId, startLocal, endLocal,
      requestedSeconds: 3600, status: "recording", vpsJobId: `stop-job-p-${tag}`,
    }).returning();
    const [setup] = await db.insert(cameraSetupsTable).values({
      kitId: personal.id, mastHeightM: 5, placeName: "Park", status: "recording",
      startedAt: started, endsAt: new Date(started.getTime() + 60 * 60_000), startLocal, endLocal, footageRequestId: booking.id,
    }).returning();

    control.respond = (_path, opts) => opts.method === "DELETE"
      ? { ok: false, status: 502, body: { detail: "timed out" } }
      : undefined;
    const stopped = await stopSetupRecording(setup, personal, strangerId);
    expect(stopped).toMatchObject({ status: "recording", footageRequestId: booking.id });

    // vps1 finishes the full booked window anyway.
    control.respond = (path, opts) => path === `/record-hq/camera32/${booking.vpsJobId}` && !opts.method
      ? { ok: true, status: 200, body: { status: "done", videoId: VIDEO } }
      : undefined;
    const [current] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id));
    await refreshOwnerRequest(current, "camera32");
    const [done] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id));
    expect(done).toMatchObject({ status: "ready", videoId: VIDEO, requestedSeconds: 3600, shareToken: null, shareRevoked: true });
    const [recording] = await db.select().from(recordingsTable).where(like(recordingsTable.videoUrl, `%/${VIDEO}/%`));
    expect(recording.isVisible).toBe(false);
    const asReq = (id: number) => ({ headers: { "x-test-user": String(id) } }) as unknown as Request;
    expect(await canViewRecording(asReq(strangerId), recording.id)).toBe(true);
    expect(await canViewRecording(asReq(coachId), recording.id)).toBe(false);
    const [game] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id));
    expect(game).toMatchObject({ status: "measuring", footageRequestId: booking.id });
    expect(game.stoppedAt).toBeInstanceOf(Date);
  });

  it("pulls the played part once when a Stop's timed-out cancel turns out to have worked, and keeps it private", async () => {
    const { ensureKitField } = await import("../lib/cameraKits");
    const { ammanLocal, wallMinutes, wallString } = await import("../lib/venues/core");
    const VIDEO = "efefefef-3333-4333-8333-333333333333";
    const [personal] = await db.insert(cameraKitsTable).values({
      name: `Late cancel kit ${tag}`, cameraId: "camera33", token: `stop-kit-l-${tag}`, ownerUserId: strangerId, claimedAt: at(-600),
    }).returning();
    const fieldId = await ensureKitField(personal);
    const started = at(-20);
    const startLocal = ammanLocal(started);
    const endLocal = wallString(wallMinutes(startLocal) + 60);
    const [booking] = await db.insert(footageRequestsTable).values({
      fieldId, cameraId: personal.cameraId, requestedBy: strangerId, startLocal, endLocal,
      requestedSeconds: 3600, status: "recording", vpsJobId: `stop-job-l-${tag}`,
    }).returning();
    const [setup] = await db.insert(cameraSetupsTable).values({
      kitId: personal.id, mastHeightM: 5, placeName: "Late park", status: "recording",
      startedAt: started, endsAt: new Date(started.getTime() + 60 * 60_000), startLocal, endLocal, footageRequestId: booking.id,
    }).returning();
    const fieldRequests = async () => db.select().from(footageRequestsTable).where(eq(footageRequestsTable.fieldId, fieldId));

    // The cancel times out: Stop answers normally and keeps the booking.
    control.respond = (_path, opts) => {
      if (opts.method === "DELETE") throw new Error("The operation was aborted due to timeout");
      return undefined;
    };
    const stopped = await request(app).post(`/api/kits/setups/${setup.id}/stop`).set(auth(strangerId)).expect(200);
    expect(stopped.body.setup).toMatchObject({ status: "recording", footage: { id: booking.id } });

    // vps1 did cancel it: the next refresh of the booking says so.
    control.respond = (path, opts) => path === `/record-hq/camera33/${booking.vpsJobId}` && !opts.method
      ? { ok: true, status: 200, body: { status: "cancelled", message: "Cancelled" } }
      : undefined;
    await refreshOwnerRequest((await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id)))[0], "camera33");
    expect((await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, booking.id)))[0].status).toBe("cancelled");
    control.respond = null;

    // Several sync ticks, two at once: exactly one played-part pull is booked and started.
    const before = control.calls.length;
    await Promise.all([
      request(app).get(`/api/kits/setups/${setup.id}`).set(auth(strangerId)).expect(200),
      request(app).get(`/api/kits/setups/${setup.id}`).set(auth(strangerId)).expect(200),
    ]);
    const third = await request(app).get(`/api/kits/setups/${setup.id}`).set(auth(strangerId)).expect(200);
    const pulls = (await fieldRequests()).filter((row) => row.id !== booking.id);
    expect(pulls).toHaveLength(1);
    const [pull] = pulls;
    expect(pull).toMatchObject({ startLocal, requestedSeconds: 20 * 60, academyId: null });
    expect(control.calls.slice(before).filter((c) => c.method === "POST" && c.path.startsWith("/record-hq/camera33"))).toHaveLength(1);
    expect(third.body.setup).toMatchObject({ status: "recording", footage: { id: pull.id } });
    const [game] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id));
    expect(game.endsAt?.getTime()).toBe(game.stoppedAt?.getTime());

    // The pull lands as the game's private footage.
    const [pullRow] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, pull.id));
    expect(pullRow.vpsJobId).toBeTruthy();
    control.respond = (path, opts) => path === `/record-hq/camera33/${pullRow.vpsJobId}` && !opts.method
      ? { ok: true, status: 200, body: { status: "done", videoId: VIDEO } }
      : undefined;
    await refreshOwnerRequest(pullRow, "camera33");
    const [done] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, pull.id));
    expect(done).toMatchObject({ status: "ready", videoId: VIDEO, shareToken: null, shareRevoked: true });
    const [recording] = await db.select().from(recordingsTable).where(like(recordingsTable.videoUrl, `%/${VIDEO}/%`));
    expect(recording.isVisible).toBe(false);
    const asReq = (id: number) => ({ headers: { "x-test-user": String(id) } }) as unknown as Request;
    expect(await canViewRecording(asReq(strangerId), recording.id)).toBe(true);
    expect(await canViewRecording(asReq(coachId), recording.id)).toBe(false);
    const [finished] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, setup.id));
    expect(finished).toMatchObject({ status: "measuring", footageRequestId: pull.id });
  });

  it("won't measure again a game that isn't analysed", async () => {
    const [game] = await db.insert(cameraSetupsTable).values({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: "No analysis", status: "approved", analyse: false,
    }).returning();
    const res = await request(app).post(`/api/kits/setups/${game.id}/review`).set(auth(ownerId)).send({ action: "remeasure" }).expect(409);
    expect(res.body.error).toContain("isn't analysed");
    const [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, game.id));
    expect(row.status).toBe("approved");
  });

  it("lists only set-ups the worker can measure, so ones it can't never hold the queue", async () => {
    const old = new Date("2000-01-01T00:00:00Z");
    // 20 old set-ups the worker can do nothing with: no footage yet.
    await db.insert(cameraSetupsTable).values(Array.from({ length: 20 }, (_, i) => ({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: `Stuck ${i}`, status: "measuring" as const,
      updatedAt: new Date(old.getTime() + i * 1000),
    })));
    const [field] = await db.select({ id: fieldsTable.id }).from(fieldsTable).limit(1);
    const [booking] = await db.insert(footageRequestsTable).values({
      fieldId: field.id, cameraId: kit.cameraId, requestedBy: coachId, startLocal: "2026-12-01 18:00", endLocal: "2026-12-01 19:00",
      requestedSeconds: 3600, status: "ready", videoId: "abababab-1111-4111-8111-111111111111",
    }).returning();
    const [ready] = await db.insert(cameraSetupsTable).values({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: "Ready", status: "measuring",
      footageRequestId: booking.id, updatedAt: new Date(old.getTime() + 60_000),
    }).returning();
    // Left in measuring by an older "measure again" on a game that isn't analysed.
    const [unanalysed] = await db.insert(cameraSetupsTable).values({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: "Unanalysed", status: "measuring", analyse: false,
      footageRequestId: booking.id, updatedAt: old,
    }).returning();

    const pending = await request(app).get("/api/worker/kit-setups/pending").set("x-worker-key", "kit-worker-key").expect(200);
    const ids = (pending.body.setups as Array<{ setupId: number }>).map((s) => s.setupId);
    expect(ids).toContain(ready.id);
    expect(ids).not.toContain(unanalysed.id);
    const [moved] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, unanalysed.id));
    expect(moved.status).toBe("approved");
  });

  it("moves an unanalysed game on when the worker answers it", async () => {
    const [game] = await db.insert(cameraSetupsTable).values({
      kitId: kit.id, academyId, mastHeightM: 5, placeName: "Answered", status: "measuring", analyse: false,
    }).returning();
    const posted = await request(app).post(`/api/worker/kit-setups/${game.id}/calibration`).set("x-worker-key", "kit-worker-key")
      .send({ ok: false, error: "Analysis is off for this game, so the pitch isn't measured automatically." }).expect(200);
    expect(posted.body.status).toBe("approved");
    const [row] = await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, game.id));
    expect(row).toMatchObject({ status: "approved", calibration: null, pitchModel: null });
  });
});
