import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { eq, inArray, like } from "drizzle-orm";
import { db, fieldsTable, recordingsTable, usersTable } from "@workspace/db";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(),
}));

import { getLocalUserId } from "../lib/clerkUserBridge";

const STORAGE_VIDEO_ID = "d7f36704-5f58-42e1-8a1b-8e452e60c150";
const STREAM_VIDEO_ID = "e7f36704-5f58-42e1-8a1b-8e452e60c150";
const TAG = `contabo-hq-import-${Date.now()}`;

let adminId = 0;
let camera1FieldId = 0;
let camera2FieldId = 0;
let recordingIds: number[] = [];
let app: Express;

const jobs = new Map<string, Record<string, unknown>>([
  ["storage-job", {
    jobId: "storage-job",
    status: "done",
    videoId: STORAGE_VIDEO_ID,
    streamless: true,
    title: "cam1_owner-32_2026-11-21_18:00",
    requested: { start: "2026-11-21 18:00:00", end: "2026-11-21 19:00:00" },
  }],
  ["stream-job", {
    jobId: "stream-job",
    status: "done",
    videoId: STREAM_VIDEO_ID,
    streamless: false,
    requested: { start: "2026-11-22 20:00:00", end: "2026-11-22 21:00:00" },
  }],
]);
const controlPosts: string[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(async () => {
  vi.stubEnv("CONTABO_CONTROL_URL", "https://control.test");
  vi.stubEnv("CONTABO_CONTROL_KEY", "unit-test-control-key");
  vi.stubEnv("BUNNY_CDN_HOSTNAME", "replayjo.b-cdn.net");
  vi.stubEnv("BUNNY_STORAGE_API_KEY", "unit-test-storage-key");
  vi.stubEnv("BUNNY_STORAGE_HOSTNAME", "storage.bunnycdn.com");
  vi.stubEnv("BUNNY_STORAGE_ZONE", "galaxyfield");
  vi.stubEnv("BUNNY_STORAGE_CDN_URL", "https://replayjo.b-cdn.net");
  vi.resetModules();

  const [admin] = await db.insert(usersTable).values({
    name: `${TAG} admin`,
    email: `${TAG}@test.local`,
    isAdmin: true,
  }).returning({ id: usersTable.id });
  adminId = admin.id;
  const [camera1] = await db.insert(fieldsTable).values({
    name: `${TAG} camera 1`,
    location: "test",
    cameraId: "cam1",
  }).returning({ id: fieldsTable.id });
  const [camera2] = await db.insert(fieldsTable).values({
    name: `${TAG} camera 2`,
    location: "test",
    cameraId: "cam2",
  }).returning({ id: fieldsTable.id });
  camera1FieldId = camera1.id;
  camera2FieldId = camera2.id;

  vi.mocked(getLocalUserId).mockResolvedValue(adminId);
  const { default: contaboRouter } = await import("./contabo");
  app = express();
  app.use(express.json());
  app.use("/api", contaboRouter);

  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "control.test") {
      if (init?.method === "POST" && url.pathname.startsWith("/record-hq/")) {
        controlPosts.push(url.toString());
        return json({ jobId: "new-admin-job", status: "scheduled" });
      }
      const jobId = url.pathname.split("/").at(-1) ?? "";
      const job = jobs.get(jobId);
      return job ? json(job) : json({ error: "not found" }, 404);
    }
    if (url.hostname === "storage.bunnycdn.com") {
      if (url.pathname.endsWith(`/vod/${STORAGE_VIDEO_ID}/meta.json`)) {
        return json({
          id: STORAGE_VIDEO_ID,
          camera: "cam1",
          startAmman: "2026-11-21 18:00:00",
          endAmman: "2026-11-21 19:00:00",
          durationSeconds: 3600.052,
          streamless: true,
        });
      }
      return json({ error: "not found" }, 404);
    }
    throw new Error(`Unexpected outbound request: ${url.hostname}${url.pathname}`);
  }));
}, 30_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (recordingIds.length) {
    await db.delete(recordingsTable).where(inArray(recordingsTable.id, recordingIds));
  }
  if (camera1FieldId) await db.delete(fieldsTable).where(eq(fieldsTable.id, camera1FieldId));
  if (camera2FieldId) await db.delete(fieldsTable).where(eq(fieldsTable.id, camera2FieldId));
  if (adminId) await db.delete(usersTable).where(eq(usersTable.id, adminId));
});

describe("completed Admin HQ jobs", () => {
  it("adds a stable admin ref to camera-server dispatches", async () => {
    controlPosts.length = 0;
    const response = await request(app)
      .post("/api/admin/contabo/hq/camera1")
      .query({
        source: "sd",
        start: "2026-11-30 18:00:00",
        end: "2026-11-30 19:00:00",
        title: "Admin test",
        ref: "request-123",
      })
      .expect(200);

    expect(response.body.jobId).toBe("new-admin-job");
    expect(controlPosts).toHaveLength(1);
    expect(new URL(controlPosts[0]!).searchParams.get("ref")).toBe("admin-request-123");
  });

  it("registers a streamless job from its Storage metadata and accepts camera aliases", async () => {
    const first = await request(app)
      .get("/api/admin/contabo/hq/cam1/storage-job")
      .expect(200);
    expect(first.body.recordingImport).toMatchObject({ created: true });
    const [recording] = await db.select().from(recordingsTable)
      .where(like(recordingsTable.videoUrl, `%/${STORAGE_VIDEO_ID}/%`));
    expect(recording).toMatchObject({
      fieldId: camera1FieldId,
      court: "cam1",
      date: "2026-11-21",
      timeSlot: "18:00",
      duration: "60:00",
      videoUrl: `https://replayjo.b-cdn.net/vod/${STORAGE_VIDEO_ID}/8k.m3u8`,
      isVisible: true,
    });
    recordingIds.push(recording.id);

    const repeated = await request(app)
      .get("/api/admin/contabo/hq/camera1/storage-job")
      .expect(200);
    expect(repeated.body.recordingImport).toEqual({ recordingId: recording.id, created: false });
    expect(await db.select().from(recordingsTable)
      .where(like(recordingsTable.videoUrl, `%/${STORAGE_VIDEO_ID}/%`))).toHaveLength(1);
  });

  it("registers a normal Bunny Stream job from the requested window", async () => {
    const response = await request(app)
      .get("/api/admin/contabo/hq/camera2/stream-job")
      .expect(200);
    expect(response.body.recordingImport).toMatchObject({ created: true });
    const [recording] = await db.select().from(recordingsTable)
      .where(like(recordingsTable.videoUrl, `%/${STREAM_VIDEO_ID}/%`));
    expect(recording).toMatchObject({
      fieldId: camera2FieldId,
      court: "cam2",
      date: "2026-11-22",
      timeSlot: "20:00",
      duration: "60:00",
      videoUrl: `https://replayjo.b-cdn.net/${STREAM_VIDEO_ID}/playlist.m3u8`,
      isVisible: true,
    });
    recordingIds.push(recording.id);
  });
});
