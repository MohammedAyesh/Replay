import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express, type Request } from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import {
  analysisJobsTable,
  db,
  fieldsTable,
  footageRequestsTable,
  fieldOwnersTable,
  recordingsTable,
  settingsRulesTable,
  usersTable,
} from "@workspace/db";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(async (req: Request) => {
    const raw = req.headers["x-test-user"];
    return typeof raw === "string" ? Number(raw) : null;
  }),
  getLocalUserRecord: vi.fn(),
  unauthenticatedResponse: vi.fn(),
}));

import recordingsRouter from "./recordings";
import ownerRouter from "./owner";
import { getLocalUserId, getLocalUserRecord } from "../lib/clerkUserBridge";
import { invalidateSettingsCache } from "../lib/settings";
import { ensureRoomForRequest } from "../lib/matchRooms";

const TAG = `admin_match_${Date.now()}`;
const VIDEO_ID = "00000000-0000-4000-8000-000000000111";
const REPLACEMENT_VIDEO_ID = "00000000-0000-4000-8000-000000000222";
const auth = (userId: number) => ({ "x-test-user": String(userId) });
const body = {
  startLocal: "2026-11-30 23:00",
  endLocal: "2026-12-01 01:00",
  priceJod: 0,
};

let app: Express;
let adminId: number;
let memberId: number;
let fieldId: number;
const recordingIds: number[] = [];
const settingRuleIds: number[] = [];
const mockedUser = vi.mocked(getLocalUserId);
const mockedOwnerUser = vi.mocked(getLocalUserRecord);

async function seedRecording(videoUrl = `https://vz-test.b-cdn.net/${VIDEO_ID}/playlist.m3u8`) {
  const [recording] = await db.insert(recordingsTable).values({
    fieldId,
    court: "cam1",
    date: "2026-11-30",
    timeSlot: "23:00",
    duration: "02:00:00",
    videoUrl,
    isVisible: false,
  }).returning();
  recordingIds.push(recording.id);
  return recording;
}

async function createMatch(recordingId: number, data = body) {
  return request(app)
    .post(`/api/admin/recordings/${recordingId}/make-match`)
    .set(auth(adminId))
    .send(data);
}

async function linkRecording(
  recordingId: number,
  footageRequestId: number,
  confirmReplace = false,
  userId = adminId,
) {
  return request(app)
    .post(`/api/admin/recordings/${recordingId}/link-match`)
    .set(auth(userId))
    .send({ footageRequestId, confirmReplace });
}

beforeAll(async () => {
  app = express();
  app.use(express.json());
  app.use("/api", recordingsRouter);
  app.use("/api", ownerRouter);
  const [admin] = await db.insert(usersTable).values({
    name: `Admin ${TAG}`,
    email: `${TAG}_admin@test.local`,
    isAdmin: true,
  }).returning({ id: usersTable.id });
  const [member] = await db.insert(usersTable).values({
    name: `Member ${TAG}`,
    email: `${TAG}_member@test.local`,
  }).returning({ id: usersTable.id });
  const [field] = await db.insert(fieldsTable).values({
    name: `Field ${TAG}`,
    cameraId: `camera-${TAG}`,
  }).returning({ id: fieldsTable.id });
  adminId = admin.id;
  memberId = member.id;
  fieldId = field.id;
  await db.insert(fieldOwnersTable).values({ userId: memberId, fieldId });
});

beforeEach(() => {
  mockedUser.mockImplementation(async (req: Request) => {
    const raw = req.headers["x-test-user"];
    return typeof raw === "string" ? Number(raw) : null;
  });
  mockedOwnerUser.mockImplementation(async (req: Request) => {
    const raw = req.headers["x-test-user"];
    if (typeof raw !== "string") return null;
    return {
      id: Number(raw),
      isAdmin: Number(raw) === adminId,
      isGuest: false,
    } as Awaited<ReturnType<typeof getLocalUserRecord>>;
  });
  invalidateSettingsCache();
});

afterEach(async () => {
  if (settingRuleIds.length) await db.delete(settingsRulesTable).where(inArray(settingsRulesTable.id, settingRuleIds));
  if (recordingIds.length) {
    await db.delete(analysisJobsTable).where(inArray(analysisJobsTable.recordingId, recordingIds));
  }
  if (fieldId) await db.delete(footageRequestsTable).where(eq(footageRequestsTable.fieldId, fieldId));
  if (recordingIds.length) await db.delete(recordingsTable).where(inArray(recordingsTable.id, recordingIds));
  settingRuleIds.length = 0;
  recordingIds.length = 0;
  invalidateSettingsCache();
});

afterAll(async () => {
  if (fieldId) await db.delete(fieldOwnersTable).where(eq(fieldOwnersTable.fieldId, fieldId));
  if (fieldId) await db.delete(fieldsTable).where(eq(fieldsTable.id, fieldId));
  if (adminId || memberId) await db.delete(usersTable).where(inArray(usersTable.id, [adminId, memberId]));
});

describe("admin make-match from an existing recording", () => {
  it("creates a ready request and room, makes the recording visible, and does not call the VPS", async () => {
    const recording = await seedRecording();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await createMatch(recording.id);
    fetchSpy.mockRestore();

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      recordingId: recording.id,
      matchUrl: `/m/${response.body.matchCode}`,
      startLocal: body.startLocal,
      endLocal: body.endLocal,
      amountFils: 0,
      analysisQueued: false,
      idempotent: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const [saved] = await db.select().from(footageRequestsTable)
      .where(eq(footageRequestsTable.id, response.body.requestId));
    const [visibleRecording] = await db.select().from(recordingsTable)
      .where(eq(recordingsTable.id, recording.id));
    const room = await ensureRoomForRequest(saved);
    expect(saved).toMatchObject({
      fieldId,
      requestedBy: adminId,
      sourceRecordingId: recording.id,
      status: "ready",
      progress: 100,
      videoId: VIDEO_ID,
      vpsJobId: null,
      requestedSeconds: 7200,
      deliveredSeconds: 7200,
      billableHours: 2,
      amountFils: 0,
    });
    expect(saved.readyAt).toBeInstanceOf(Date);
    expect(saved.createdAt).toBeInstanceOf(Date);
    expect(visibleRecording.isVisible).toBe(true);
    expect(room.code).toBe(response.body.matchCode);
    expect(room.footageRequestId).toBe(saved.id);

    const ownerRequests = await request(app)
      .get(`/api/owner/fields/${fieldId}/requests`)
      .set(auth(memberId));
    expect(ownerRequests.status).toBe(200);
    expect(ownerRequests.body).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: saved.id,
        amountFils: 0,
        billableHours: 2,
        status: "ready",
        shareUrl: expect.any(String),
      }),
    ]));
    const ledger = await request(app)
      .get(`/api/owner/fields/${fieldId}/ledger`)
      .set(auth(memberId));
    expect(ledger.status).toBe(200);
    expect(ledger.body).toMatchObject({
      totalChargedFils: 0,
      balanceFils: 0,
    });
  });

  it("returns the same request and match room on an identical retry", async () => {
    const recording = await seedRecording();
    const first = await createMatch(recording.id);
    const second = await createMatch(recording.id);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      requestId: first.body.requestId,
      matchCode: first.body.matchCode,
      idempotent: true,
    });
    const saved = await db.select().from(footageRequestsTable)
      .where(eq(footageRequestsTable.sourceRecordingId, recording.id));
    expect(saved).toHaveLength(1);
  });

  it("converts the admin's JOD price to fils exactly", async () => {
    const recording = await seedRecording();
    const response = await createMatch(recording.id, { ...body, priceJod: 0.125 });
    expect(response.status).toBe(201);
    expect(response.body.amountFils).toBe(125);
  });

  it("returns the overlapping room code and link with the admin recording row", async () => {
    const recording = await seedRecording();
    const created = await createMatch(recording.id);
    expect(created.status).toBe(201);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External media lookup disabled in test"));
    const list = await request(app).get("/api/admin/recordings").set(auth(adminId));
    fetchSpy.mockRestore();
    expect(list.status).toBe(200);
    expect(list.body.find((item: { id: number }) => item.id === recording.id)).toMatchObject({
      matchRoom: {
        code: created.body.matchCode,
        url: `/m/${created.body.matchCode}`,
      },
    });
  });

  it("lists eligible matches, requires replacement confirmation, and links the selected recording", async () => {
    const oldRecording = await seedRecording();
    const created = await createMatch(oldRecording.id);
    expect(created.status).toBe(201);

    const selectedRecording = await seedRecording(
      `https://vz-test.b-cdn.net/${REPLACEMENT_VIDEO_ID}/playlist.m3u8`,
    );
    const options = await request(app)
      .get(`/api/admin/recordings/${selectedRecording.id}/match-options`)
      .set(auth(adminId))
      .expect(200);
    expect(options.body).toEqual(expect.arrayContaining([
      expect.objectContaining({
        footageRequestId: created.body.requestId,
        matchCode: created.body.matchCode,
        status: "ready",
        hasVideo: true,
        currentVideoId: VIDEO_ID,
      }),
    ]));

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const unconfirmed = await linkRecording(selectedRecording.id, created.body.requestId);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.error).toContain("Confirm");
    expect(fetchSpy).not.toHaveBeenCalled();

    const replaced = await linkRecording(selectedRecording.id, created.body.requestId, true);
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({
      recordingId: selectedRecording.id,
      footageRequestId: created.body.requestId,
      matchCode: created.body.matchCode,
      matchUrl: `/m/${created.body.matchCode}`,
      replacedExistingVideo: true,
      idempotent: false,
      analysisQueued: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    const [saved] = await db.select().from(footageRequestsTable)
      .where(eq(footageRequestsTable.id, created.body.requestId));
    expect(saved).toMatchObject({
      videoId: REPLACEMENT_VIDEO_ID,
      status: "ready",
      amountFils: 0,
      billableHours: 2,
    });
    expect(saved.readyAt).toBeInstanceOf(Date);

    const listFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Media lookup disabled in test"));
    const list = await request(app).get("/api/admin/recordings").set(auth(adminId));
    listFetch.mockRestore();
    expect(list.status).toBe(200);
    expect(list.body.find((item: { id: number }) => item.id === selectedRecording.id)).toMatchObject({
      matchRoom: { code: created.body.matchCode },
    });

    const retry = await linkRecording(selectedRecording.id, created.body.requestId);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ idempotent: true, replacedExistingVideo: false });
  });

  it("refuses an overlapping active booking and returns its room code", async () => {
    const recording = await seedRecording();
    const [booking] = await db.insert(footageRequestsTable).values({
      fieldId,
      cameraId: "cam1",
      requestedBy: adminId,
      startLocal: "2026-11-30 23:30",
      endLocal: "2026-12-01 00:30",
      requestedSeconds: 3600,
      status: "queued",
    }).returning();
    const room = await ensureRoomForRequest(booking);

    const response = await createMatch(recording.id);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      matchCode: room.code,
      matchUrl: `/m/${room.code}`,
    });
    expect(response.body.error).toContain(room.code);
  });

  it("rejects missing video, a window outside the recording, and non-admin access", async () => {
    const noVideo = await seedRecording("");
    const missingVideo = await createMatch(noVideo.id);
    expect(missingVideo.status).toBe(409);
    expect(missingVideo.body.error).toContain("no video");

    const recording = await seedRecording();
    const outside = await createMatch(recording.id, {
      ...body,
      startLocal: "2026-11-30 22:55",
    });
    expect(outside.status).toBe(400);

    const forbidden = await request(app)
      .post(`/api/admin/recordings/${recording.id}/make-match`)
      .set(auth(memberId))
      .send(body);
    expect(forbidden.status).toBe(403);
    const forbiddenLink = await linkRecording(recording.id, 1, true, memberId);
    expect(forbiddenLink.status).toBe(403);
  });

  it("queues one normal analysis job only when the field setting is enabled", async () => {
    const [rule] = await db.insert(settingsRulesTable).values({
      key: "stats.liveAnalysis",
      value: true,
      priority: 100,
      scopeType: "field",
      scopeId: fieldId,
    }).returning({ id: settingsRulesTable.id });
    settingRuleIds.push(rule.id);
    invalidateSettingsCache();
    const recording = await seedRecording();

    const first = await createMatch(recording.id);
    const second = await createMatch(recording.id);
    expect(first.status).toBe(201);
    expect(first.body.analysisQueued).toBe(true);
    expect(second.status).toBe(200);
    const jobs = await db.select().from(analysisJobsTable)
      .where(eq(analysisJobsTable.recordingId, recording.id));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      sourceRecordingIds: [recording.id],
      matchStartSeconds: 0,
      createdBy: adminId,
      status: "queued",
    });
  });
});
