/**
 * The analysis queue's API.
 *
 * What is worth testing here is not that a row can be inserted. It is the
 * handful of places where getting it wrong produces a queue that looks like it
 * is working: two workers holding the same job, a cancelled job that carries on
 * because the worker had not noticed, a job marked succeeded with no bundle
 * behind it, and the order of the chosen recordings surviving the round trip.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express, { type Express } from "express";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import {
  db,
  academiesTable,
  usersTable,
  fieldsTable,
  recordingsTable,
  footageRequestsTable,
  matchRoomsTable,
  matchPlayersTable,
  analysisJobsTable,
  userClipsTable,
  analysisWorkersTable,
  venueBookingsTable,
  venuePitchesTable,
  recordingTrackingBundlesTable,
  recordingTrackingSegmentsTable,
} from "@workspace/db";
import { logger } from "../lib/logger";
import * as analysisJobsModule from "../lib/analysisJobs";

const storedClaimObjects = vi.hoisted(() => new Map<string, string>());

// The bundle store is Replit object storage; there is none here. Everything
// this file cares about happens before and after the bytes are written.
vi.mock("../lib/claimMatchStorage", () => ({
  deleteClaimSegment: vi.fn(),
  readClaimSegment: vi.fn(async (objectPath: string) => Buffer.from(storedClaimObjects.get(objectPath) ?? "{}")),
  readCompressedClaimSegment: vi.fn(),
  writeClaimSegment: vi.fn(async (relativePath: string, value: unknown) => {
    const objectPath = `/objects/claim-match/${relativePath}`;
    storedClaimObjects.set(objectPath, JSON.stringify(value));
    return { objectPath, compressedBytes: 128 };
  }),
}));

vi.mock("../lib/bunny", () => ({
  BUNNY_API_KEY: "test-bunny-stream-key",
  BUNNY_LIBRARY_ID: "test-bunny-library",
  BUNNY_STORAGE_API_KEY: "test-bunny-storage-key",
  BUNNY_STORAGE_HOSTNAME: "storage.bunnycdn.com",
  BUNNY_STORAGE_ZONE: "galaxyfield",
  getPortfolioClipStoragePath: vi.fn((clipId: number, exportedUrl: string) =>
    exportedUrl === `storage:${clipId}` ? `clips/${clipId}.mp4` : null),
}));

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(),
  getLocalUserRecord: vi.fn(),
  unauthenticatedResponse: vi.fn((res: any, _req: any, error = "Unauthenticated") => {
    res.status(401).json({ error, reason: "no_credentials" });
  }),
}));
vi.mock("./contabo", () => ({
  controlFetch: vi.fn(),
}));
import { getLocalUserId } from "../lib/clerkUserBridge";
import { loadMatchRoster } from "../lib/academyMatchStats";
import { readClaimSegment } from "../lib/claimMatchStorage";
import { controlFetch } from "./contabo";
import * as rosterHintsModule from "../lib/rosterHints";
import { buildRosterHintsForRecording } from "../lib/rosterHints";
const mockedGetLocalUserId = vi.mocked(getLocalUserId);

/** The smallest bundle the validator accepts: one segment, frames 0..1. */
function bundleZip(
  videoStartSeconds = 0,
  trainingBundle?: {
    roster: Record<string, unknown>;
    people: Record<string, unknown>;
  },
): Buffer {
  const segment = {
    version: 1,
    segmentIndex: 0,
    name: "one",
    startFrame: 0,
    endFrame: 1,
    startSeconds: 0,
    endSeconds: 0.08,
    tracks: trainingBundle ? [{ id: "t1", startFrame: 0, endFrame: 1, boxes: [] }] : [],
    crossings: [],
    inPlaySpans: [],
    events: [],
  };
  const manifest = {
    version: 1,
    label: "worker upload",
    width: 3840,
    height: 1080,
    frameRate: 25,
    frameCount: 2,
    duration: 0.08,
    matchOffset: 0,
    videoStartSeconds,
    segmentCount: 1,
    segments: [{
      index: 0, name: "one", startFrame: 0, endFrame: 1,
      startSeconds: 0, endSeconds: 0.08, objectPath: "",
    }],
  };
  return Buffer.from(zipSync({
    "manifest.json": strToU8(JSON.stringify(manifest)),
    "segments/one.json": strToU8(JSON.stringify(segment)),
    ...(trainingBundle ? {
      "people/match.json": strToU8(JSON.stringify(trainingBundle.roster)),
      "people/one.json": strToU8(JSON.stringify(trainingBundle.people)),
    } : {}),
  }));
}

const TAG = `an_${Date.now()}`;
const KEY = "test-worker-key-0123456789";
let app: Express;
let adminId: number;
let plainId: number;
let fieldId: number;
let recA: number;
let recB: number;
let recNoVideo: number;
let roomRequestIds: number[] = [];
const holdClipIds: number[] = [];
let roomSequence = 0;

const guid = (n: number) => `0000000${n}-0000-4000-8000-00000000000${n}`;

beforeAll(async () => {
  process.env.ANALYSIS_WORKER_KEY = KEY;
  const { default: analysisRouter } = await import("./analysisJobs");
  app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use("/api", analysisRouter);

  const [admin] = await db.insert(usersTable)
    .values({ name: "Admin", email: `admin_${TAG}@test.local`, isAdmin: true })
    .returning({ id: usersTable.id });
  const [plain] = await db.insert(usersTable)
    .values({ name: "Plain", email: `plain_${TAG}@test.local` })
    .returning({ id: usersTable.id });
  adminId = admin.id;
  plainId = plain.id;

  const [field] = await db.insert(fieldsTable)
    .values({ name: `Analysis field ${TAG}`, location: "Test" })
    .returning({ id: fieldsTable.id });
  fieldId = field.id;

  const rows = await db.insert(recordingsTable).values([
    { fieldId, court: "cam1", date: "2026-09-01", timeSlot: "20:00", duration: "60:00",
      videoUrl: `https://vz-x.b-cdn.net/${guid(1)}/playlist.m3u8`, isVisible: true },
    { fieldId, court: "cam1", date: "2026-09-01", timeSlot: "21:00", duration: "60:00",
      videoUrl: `https://vz-x.b-cdn.net/${guid(2)}/playlist.m3u8`, isVisible: true },
    { fieldId, court: "cam1", date: "2026-09-01", timeSlot: "22:00", duration: "60:00",
      videoUrl: "", isVisible: true },
  ]).returning({ id: recordingsTable.id });
  [recA, recB, recNoVideo] = rows.map((row) => row.id);
});

afterAll(async () => {
  if (roomRequestIds.length) {
    await db.delete(footageRequestsTable).where(inArray(footageRequestsTable.id, roomRequestIds));
  }
  await db.delete(recordingTrackingBundlesTable)
    .where(inArray(recordingTrackingBundlesTable.recordingId, [recA, recB, recNoVideo]));
  await db.delete(analysisJobsTable).where(inArray(analysisJobsTable.recordingId, [recA, recB, recNoVideo]));
  await db.delete(analysisWorkersTable)
    .where(inArray(analysisWorkersTable.id, ["w1", "w2", "w0", "w3", "w4", "w5", "w6", "w7"]));
  if (holdClipIds.length) {
    await db.delete(userClipsTable).where(inArray(userClipsTable.id, holdClipIds));
  }
  await db.delete(recordingsTable).where(inArray(recordingsTable.id, [recA, recB, recNoVideo]));
  await db.delete(usersTable).where(inArray(usersTable.id, [adminId, plainId]));
  await db.delete(fieldsTable).where(eq(fieldsTable.id, fieldId));
  delete process.env.ANALYSIS_WORKER_KEY;
});

beforeEach(async () => {
  await db.delete(recordingTrackingBundlesTable)
    .where(inArray(recordingTrackingBundlesTable.recordingId, [recA, recB, recNoVideo]));
  await db.delete(analysisJobsTable).where(inArray(analysisJobsTable.recordingId, [recA, recB, recNoVideo]));
  // The queue is shared with every test file in the run. Jobs other files left waiting must not
  // be "the oldest waiting job" these tests claim: hold them back (not deleted).
  await db.update(analysisJobsTable).set({ notBefore: new Date("2999-01-01T00:00:00Z") })
    .where(and(eq(analysisJobsTable.status, "queued"), notInArray(analysisJobsTable.recordingId, [recA, recB, recNoVideo])));
  await db.delete(analysisWorkersTable)
    .where(inArray(analysisWorkersTable.id, ["w1", "w2", "w0", "w3", "w4", "w5", "w6", "w7"]));
  if (roomRequestIds.length) {
    await db.delete(footageRequestsTable).where(inArray(footageRequestsTable.id, roomRequestIds));
    roomRequestIds = [];
  }
  mockedGetLocalUserId.mockResolvedValue(adminId);
  process.env.ANALYSIS_WORKER_KEY = KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const asWorker = (path: string, worker = "w1") =>
  request(app).post(path).set("x-worker-key", KEY).send({ workerId: worker });

it("logs structured diagnostics for claim 500 and 503 responses without logging the worker key", async () => {
  const queryFailure = Object.assign(new Error("claim query failed"), { code: "XX000" });
  const connectionFailure = Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
  const transactionSpy = vi.spyOn(db, "transaction")
    .mockRejectedValueOnce(queryFailure)
    .mockRejectedValueOnce(connectionFailure);
  const logSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
  try {
    const failed = await request(app).post("/api/worker/analysis/claim")
      .set("x-worker-key", KEY).send({ workerId: "w1" }).expect(500);
    expect(failed.body).toEqual({ error: "Could not claim a job." });

    const unavailable = await request(app).post("/api/worker/analysis/claim")
      .set("x-worker-key", KEY).send({ workerId: "w1" }).expect(503);
    expect(unavailable.body).toEqual({ error: "Database temporarily unavailable. Retry this request." });
    expect(unavailable.headers["retry-after"]).toBe("2");

    const entries = logSpy.mock.calls.filter(([, message]) => message === "HTTP server error");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.[0]).toMatchObject({
      status: 500,
      method: "POST",
      route: "/api/worker/analysis/claim",
      workerId: "w1",
      requestId: expect.stringMatching(/^[0-9a-f]{8}$/),
      elapsedMs: expect.any(Number),
      postgresCode: "XX000",
      pool: {
        totalCount: expect.any(Number),
        idleCount: expect.any(Number),
        waitingCount: expect.any(Number),
      },
      error: expect.objectContaining({
        message: "claim query failed",
        stack: expect.stringContaining("claim query failed"),
      }),
    });
    expect(entries[1]?.[0]).toMatchObject({
      status: 503,
      route: "/api/worker/analysis/claim",
      workerId: "w1",
      postgresCode: null,
      error: expect.objectContaining({
        message: "Connection terminated unexpectedly",
        code: "ECONNRESET",
      }),
    });
    for (const [fields] of entries) {
      expect(JSON.stringify(fields)).not.toContain(KEY);
      expect(fields).not.toHaveProperty("headers");
      expect(fields).not.toHaveProperty("body");
      expect(fields).toHaveProperty("workerId", "w1");
    }
  } finally {
    transactionSpy.mockRestore();
    logSpy.mockRestore();
  }
});

it("returns clip and active-analysis source videos that must stay on retention hold", async () => {
  const pendingClip = await db.insert(userClipsTable).values({
    userId: plainId,
    videoId: guid(3),
    title: `Pending export ${TAG}`,
    startTime: "0",
    endTime: "1",
    cropPath: [],
    exportStatus: "pending",
  }).returning({ id: userClipsTable.id });
  const legacyClip = await db.insert(userClipsTable).values({
    userId: plainId,
    videoId: guid(4),
    title: `Legacy export ${TAG}`,
    startTime: "0",
    endTime: "1",
    cropPath: [],
    exportStatus: "done",
    exportedUrl: "vps1-export:c123-0123456789abcdef",
  }).returning({ id: userClipsTable.id });
  const permanentClip = await db.insert(userClipsTable).values({
    userId: plainId,
    videoId: guid(5),
    title: `Permanent export ${TAG}`,
    startTime: "0",
    endTime: "1",
    cropPath: [],
    exportStatus: "done",
  }).returning({ id: userClipsTable.id });
  await db.update(userClipsTable)
    .set({ exportedUrl: `storage:${permanentClip[0].id}` })
    .where(eq(userClipsTable.id, permanentClip[0].id));
  holdClipIds.push(pendingClip[0].id, legacyClip[0].id, permanentClip[0].id);

  await queueJob().expect(201);
  await db.update(recordingsTable)
    .set({ videoUrl: `https://api.example.test/api/media-proxy?url=${encodeURIComponent(
      `https://vz-x.b-cdn.net/${guid(2)}/playlist.m3u8`,
    )}` })
    .where(eq(recordingsTable.id, recB));
  const response = await request(app)
    .get("/api/worker/analysis/retention-holds")
    .set("x-worker-key", KEY)
    .expect(200);
  await db.update(recordingsTable)
    .set({ videoUrl: `https://vz-x.b-cdn.net/${guid(2)}/playlist.m3u8` })
    .where(eq(recordingsTable.id, recB));

  expect(response.body.holdVideoIds).toEqual(expect.arrayContaining([
    guid(1),
    guid(2),
    guid(3),
    guid(4),
  ]));
  expect(response.body.holdVideoIds).not.toContain(guid(5));
  expect(response.headers["cache-control"]).toBe("no-store");

  await request(app).get("/api/worker/analysis/retention-holds")
    .set("x-worker-key", "wrong")
    .expect(401);
});

describe("worker upcoming bookings feed", () => {
  it("requires the worker key and includes scheduled footage and unpaid field bookings", async () => {
    const cameraId = `feed-cam-${TAG}`;
    const startAt = new Date(Date.now() + 20 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 60 * 60 * 1000);
    const local = (date: Date) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(date).map(({ type, value }) => [type, value]));
      return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
    };
    const [academy] = await db.insert(academiesTable).values({
      name: `Worker feed ${TAG}`,
      fieldId,
    }).returning({ id: academiesTable.id });
    const [pitch] = await db.insert(venuePitchesTable).values({
      academyId: academy.id,
      name: `Worker feed pitch ${TAG}`,
      fieldId,
      recordBookings: true,
    }).returning({ id: venuePitchesTable.id });
    const [footage] = await db.insert(footageRequestsTable).values({
      fieldId,
      cameraId,
      requestedBy: plainId,
      startLocal: local(startAt),
      endLocal: local(endAt),
      requestedSeconds: 3600,
      status: "scheduled",
      vpsJobId: "feed-job",
    }).returning({ id: footageRequestsTable.id });
    const [booking] = await db.insert(venueBookingsTable).values({
      academyId: academy.id,
      pitchId: pitch.id,
      startsAt: startAt,
      endsAt: endAt,
      startLocal: local(startAt),
      endLocal: local(endAt),
      status: "held",
      paymentStatus: "unpaid",
      payWith: "cliq",
      reference: `feed-${TAG}`,
      footageNote: "Awaiting payment",
    }).returning({ id: venueBookingsTable.id });
    await db.update(fieldsTable).set({ cameraId }).where(eq(fieldsTable.id, fieldId));

    try {
      await request(app).get("/api/worker/bookings/upcoming?hours=24")
        .set("x-worker-key", "wrong")
        .expect(401);
      const response = await request(app).get("/api/worker/bookings/upcoming?hours=24")
        .set("x-worker-key", KEY)
        .expect(200);
      expect(response.body.now).toEqual(expect.any(String));
      expect(response.body.bookings).toContainEqual(expect.objectContaining({
        id: footage.id,
        kind: "owner request",
        fieldId,
        cameraId,
        status: "scheduled",
        vpsJobId: "feed-job",
      }));
      expect(response.body.bookings).toContainEqual(expect.objectContaining({
        id: booking.id,
        kind: "player booking",
        fieldId,
        cameraId,
        status: "held",
        payment: { method: "cliq", confirmed: false },
        message: "Awaiting payment",
      }));
      await request(app).get("/api/worker/bookings/upcoming?hours=0")
        .set("x-worker-key", KEY)
        .expect(400);
    } finally {
      await db.delete(venueBookingsTable).where(eq(venueBookingsTable.id, booking.id));
      await db.delete(footageRequestsTable).where(eq(footageRequestsTable.id, footage.id));
      await db.delete(venuePitchesTable).where(eq(venuePitchesTable.id, pitch.id));
      await db.delete(academiesTable).where(eq(academiesTable.id, academy.id));
      await db.update(fieldsTable).set({ cameraId: null }).where(eq(fieldsTable.id, fieldId));
    }
  });
});

function queueJob(body: Record<string, unknown> = {}) {
  return request(app).post("/api/admin/analysis-jobs").send({
    recordingId: recA,
    sourceRecordingIds: [recA, recB],
    matchStartSeconds: 1080,
    ...body,
  });
}

describe("renaming analysis recordings", () => {
  it("includes hidden Storage-only recordings in the Analysis picker", async () => {
    const storageGuid = guid(8);
    const [storageRecording] = await db.insert(recordingsTable).values({
      fieldId,
      court: "cam1",
      date: "2026-09-02",
      timeSlot: "20:00",
      duration: "60:00",
      videoUrl: `https://replayjo.b-cdn.net/vod/${storageGuid}/8k.m3u8`,
      isVisible: false,
    }).returning({ id: recordingsTable.id });

    try {
      const listed = await request(app).get("/api/admin/analysis-jobs/recordings").expect(200);
      expect(listed.body).toContainEqual(expect.objectContaining({
        id: storageRecording.id,
        videoUrl: `https://replayjo.b-cdn.net/vod/${storageGuid}/8k.m3u8`,
      }));
    } finally {
      await db.delete(recordingsTable).where(eq(recordingsTable.id, storageRecording.id));
    }
  });

  it("renames the Bunny video without requiring a recording schema change", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(app)
      .patch(`/api/admin/analysis-jobs/recordings/${recA}/title`)
      .send({ title: "ArabiGaming vs Al Ahli" })
      .expect(200);

    expect(fetchMock).toHaveBeenCalledWith(
      `https://video.bunnycdn.com/library/test-bunny-library/videos/${guid(1)}`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ AccessKey: "test-bunny-stream-key" }),
        body: JSON.stringify({ title: "ArabiGaming vs Al Ahli" }),
      }),
    );
    expect(response.body).toEqual({ id: recA, title: "ArabiGaming vs Al Ahli" });
    const [recording] = await db.select().from(recordingsTable).where(eq(recordingsTable.id, recA));
    expect(recording).toMatchObject({
      court: "cam1",
      date: "2026-09-01",
      timeSlot: "20:00",
    });
    const listed = await request(app).get("/api/admin/analysis-jobs/recordings").expect(200);
    expect(listed.body.find((item: { id: number }) => item.id === recA)).not.toHaveProperty("displayTitle");
    const queued = await queueJob().expect(201);
    expect(queued.body.sources.find((source: { recordingId: number }) => source.recordingId === recA).title)
      .toBe("cam1_2026-09-01_20:00");
  });

  it("rejects a blank title before contacting Bunny", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await request(app)
      .patch(`/api/admin/analysis-jobs/recordings/${recA}/title`)
      .send({ title: "   " })
      .expect(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to rename a Storage-only recording through Bunny Stream", async () => {
    const [storageRecording] = await db.insert(recordingsTable).values({
      fieldId,
      court: "cam1",
      date: "2026-09-02",
      timeSlot: "20:00",
      duration: "60:00",
      videoUrl: `https://storage.example.test/vod/${guid(7)}/8k.m3u8`,
      isVisible: false,
    }).returning({ id: recordingsTable.id });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    try {
      await request(app)
        .patch(`/api/admin/analysis-jobs/recordings/${storageRecording.id}/title`)
        .send({ title: "Do not send this to Bunny" })
        .expect(409);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await db.delete(recordingsTable).where(eq(recordingsTable.id, storageRecording.id));
    }
  });

  it("keeps the rename endpoint admin-only", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mockedGetLocalUserId.mockResolvedValue(plainId);
    await request(app)
      .patch(`/api/admin/analysis-jobs/recordings/${recA}/title`)
      .send({ title: "Unauthorized rename" })
      .expect(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("analysis quote proxy", () => {
  beforeEach(() => {
    vi.stubEnv("CONTABO_CONTROL_URL", "http://control.test");
    vi.stubEnv("CONTABO_CONTROL_KEY", "test-control-key");
    vi.mocked(controlFetch).mockReset();
  });

  it("passes the quote JSON through and applies the 100-second timeout", async () => {
    const quote = {
      chunks: 12,
      options: [{
        targetMin: 120,
        label: "About 2 hours",
        cards: 4,
        etaMin: 119,
        usd: 0.96,
        blind: 0,
        gpus: ["RTX 4090", "RTX 4090"],
      }],
      note: "Current Salad availability.",
    };
    vi.mocked(controlFetch).mockResolvedValueOnce({ ok: true, status: 200, body: quote });

    const response = await request(app)
      .get("/api/admin/analysis-jobs/quote?seconds=7200")
      .expect(200);

    expect(response.body).toEqual(quote);
    expect(controlFetch).toHaveBeenCalledWith("/analysis/quote?seconds=7200", {}, 100_000);
  });

  it("returns the upstream failure status and message unchanged", async () => {
    vi.mocked(controlFetch).mockResolvedValueOnce({
      ok: false,
      status: 429,
      body: { error: "Quote service is busy" },
    });

    await request(app)
      .get("/api/admin/analysis-jobs/quote?seconds=3600")
      .expect(429, { error: "Quote service is busy" });
  });

  it("keeps the quote endpoint admin-only", async () => {
    mockedGetLocalUserId.mockResolvedValue(plainId);
    await request(app).get("/api/admin/analysis-jobs/quote?seconds=3600").expect(401);
    expect(controlFetch).not.toHaveBeenCalled();
  });
});

type HintPlayerFixture = {
  team: "A" | "B" | "C";
  rsvp: "in" | "maybe" | "out" | "invited";
  shirtNumber?: number | null;
};

async function makeRoomForRecording(
  recordingId: number,
  options: {
    teamCount?: 2 | 3;
    playersPerSide?: number;
    substitutesPerTeam?: number | null;
    shirts?: { A?: "yes" | "no" | "unknown"; B?: "yes" | "no" | "unknown"; C?: "yes" | "no" | "unknown" };
    players?: HintPlayerFixture[];
  } = {},
) {
  const [recording] = await db.select().from(recordingsTable).where(eq(recordingsTable.id, recordingId));
  if (!recording) throw new Error(`Missing recording ${recordingId}`);
  const [hourText, minuteText] = recording.timeSlot.split(":");
  const endTotalMinutes = Number(hourText) * 60 + Number(minuteText) + 60;
  const endHour = String(Math.floor(endTotalMinutes / 60) % 24).padStart(2, "0");
  const endMinute = String(endTotalMinutes % 60).padStart(2, "0");
  const endDate = endTotalMinutes >= 24 * 60
    ? new Date(new Date(`${recording.date}T00:00:00Z`).getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : recording.date;
  const startLocal = `${recording.date} ${recording.timeSlot}`;
  const endLocal = `${endDate} ${endHour}:${endMinute}`;
  const [requestRow] = await db.insert(footageRequestsTable).values({
    fieldId: recording.fieldId,
    cameraId: "cam1",
    requestedBy: adminId,
    startLocal,
    endLocal,
    requestedSeconds: 3600,
    status: "ready",
  }).returning({ id: footageRequestsTable.id });
  roomRequestIds.push(requestRow.id);
  const sequence = ++roomSequence;
  const [room] = await db.insert(matchRoomsTable).values({
    footageRequestId: requestRow.id,
    fieldId: recording.fieldId,
    code: `RH${sequence}_${TAG}`,
    captainToken: `captain_${sequence}_${TAG}`,
    playersPerSide: options.playersPerSide ?? 6,
    teamCount: options.teamCount ?? 2,
    substitutesPerTeam: options.substitutesPerTeam === undefined ? null : options.substitutesPerTeam,
    teamAShirtsHaveNumbers: options.shirts?.A ?? "unknown",
    teamBShirtsHaveNumbers: options.shirts?.B ?? "unknown",
    teamCShirtsHaveNumbers: options.shirts?.C ?? "unknown",
  }).returning({ id: matchRoomsTable.id, code: matchRoomsTable.code });
  if (options.players?.length) {
    await db.insert(matchPlayersTable).values(options.players.map((player, index) => ({
      matchId: room.id,
      displayName: `Hint Player ${sequence}-${index}`,
      inviteToken: `hint_${sequence}_${index}_${TAG}`,
      rsvp: player.rsvp,
      team: player.team,
      shirtNumber: player.shirtNumber ?? null,
    })));
  }
  return room;
}

describe("queueing a job", () => {
  it("stores the chosen recordings in the operator's order", async () => {
    // Asked for the 21:00 hour first. The database would happily return them
    // by id; the order the operator chose is the order the match was played in.
    const res = await request(app).post("/api/admin/analysis-jobs").send({
      recordingId: recB,
      sourceRecordingIds: [recB, recA],
      matchStartSeconds: 0,
    }).expect(201);
    expect(res.body.sourceRecordingIds).toEqual([recB, recA]);
    expect(res.body.sources.map((s: { recordingId: number }) => s.recordingId)).toEqual([recB, recA]);
    expect(res.body.sources[0].videoGuid).toBe(guid(2));
    expect(res.body.sources[0].title).toBe("cam1_2026-09-01_21:00");
  });

  it("stores multi-card GPU values in params without changing their order", async () => {
    const params = {
      gpu: "multi",
      gpus: [
        "salad:RTX 3090@batch",
        "salad:RTX 3090@low",
        "salad:RTX 5090",
      ],
    };
    const res = await queueJob({ params }).expect(201);
    expect(res.body.params).toEqual(params);
  });

  it("keeps the training mode flag in the queued worker parameters", async () => {
    const res = await queueJob({ params: { training: true } }).expect(201);
    expect(res.body.params).toEqual({ training: true });
  });

  it("accepts the maximum GPU count and 64-character values", async () => {
    const gpus = Array.from({ length: 10 }, (_, index) => `GPU-${index + 1}`.padEnd(64, "x"));
    const res = await queueJob({ params: { gpu: "multi", gpus } }).expect(201);
    expect(res.body.params.gpus).toEqual(gpus);
  });

  it("rejects invalid params.gpus shapes and values", async () => {
    const invalidGpuLists: unknown[] = [
      "RTX 5090",
      [],
      ["RTX 5090"],
      Array.from({ length: 11 }, () => "RTX 5090"),
      ["RTX 5090", 4090],
      ["RTX 5090", "x".repeat(65)],
    ];

    for (const gpus of invalidGpuLists) {
      const res = await queueJob({ params: { gpu: "multi", gpus } });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("params.gpus");
    }
  });

  it("refuses a plain user", async () => {
    mockedGetLocalUserId.mockResolvedValue(plainId);
    await queueJob().expect(401);
  });

  it("refuses a recording with no video, and a kick-off past the end", async () => {
    const noVideo = await queueJob({ recordingId: recNoVideo, sourceRecordingIds: [recNoVideo] });
    expect(noVideo.status).toBe(400);
    expect(noVideo.body.error).toContain("no video");

    const late = await queueJob({ matchStartSeconds: 99999 });
    expect(late.status).toBe(400);
    expect(late.body.error).toContain("past the end");
  });

  it("refuses a target that is not one of the chosen recordings", async () => {
    const res = await queueJob({ recordingId: recNoVideo, sourceRecordingIds: [recA, recB] });
    expect(res.status).toBe(400);
  });

  it("refuses a second active job for the same recording", async () => {
    await queueJob().expect(201);
    const second = await queueJob();
    expect(second.status).toBe(409);
    expect(second.body.error).toContain("already");
  });
});

describe("worker authentication", () => {
  it("rejects a missing or wrong key", async () => {
    await request(app).post("/api/worker/analysis/ping").send({ workerId: "w1" }).expect(401);
    await request(app).post("/api/worker/analysis/ping")
      .set("x-worker-key", "nope").send({ workerId: "w1" }).expect(401);
  });

  it("says so plainly when the deployment has no key at all", async () => {
    delete process.env.ANALYSIS_WORKER_KEY;
    const res = await request(app).post("/api/worker/analysis/ping")
      .set("x-worker-key", "").send({ workerId: "w1" });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("ANALYSIS_WORKER_KEY");
  });

  it("requires a worker id", async () => {
    await request(app).post("/api/worker/analysis/ping").set("x-worker-key", KEY).send({}).expect(400);
  });
});

describe("claiming", () => {
  it("gives each waiting job to exactly one worker", async () => {
    // Two jobs, eight workers, all asking at once.
    //
    // Being honest about what this proves: the safety is in the statement, not
    // in this test. A SELECT-then-UPDATE claim can win a race like this by
    // luck, because the first transaction often commits before the others even
    // read. What the test does catch is the cheap mistake - a claim that hands
    // the same row out twice under any interleaving - and the assertion on
    // `attempts` is the sharper half: a row claimed twice has been counted
    // twice, whether or not both callers got a reply.
    await queueJob().expect(201);
    await request(app).post("/api/admin/analysis-jobs")
      .send({ recordingId: recB, sourceRecordingIds: [recB], matchStartSeconds: 0 })
      .expect(201);

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) => asWorker("/api/worker/analysis/claim", `w${i}`)),
    );
    const claimed = responses.map((r) => r.body.job).filter(Boolean);
    expect(claimed).toHaveLength(2);
    expect(new Set(claimed.map((job: { id: number }) => job.id)).size).toBe(2);

    const rows = await db.select().from(analysisJobsTable)
      .where(inArray(analysisJobsTable.recordingId, [recA, recB]));
    expect(rows.map((row) => row.attempts)).toEqual([1, 1]);
    expect(rows.every((row) => row.status === "claimed")).toBe(true);

    const twoHourJob = claimed.find((job: { recordingId: number }) => job.recordingId === recA);
    expect(twoHourJob.sources).toHaveLength(2);
    expect(twoHourJob.matchStartSeconds).toBe(1080);
  });

  it("answers with no job when the queue is empty", async () => {
    const res = await asWorker("/api/worker/analysis/claim").expect(200);
    expect(res.body.job).toBeNull();
  });

  it("returns a retryable JSON 503 when a transient database error blocks claiming", async () => {
    const error = Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
    const transactionSpy = vi.spyOn(db, "transaction").mockRejectedValue(error);
    try {
      const response = await asWorker("/api/worker/analysis/claim").expect(503);
      expect(response.body.error).toContain("temporarily unavailable");
      expect(response.headers["retry-after"]).toBe("2");
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it("restores a job and worker exactly when claim response building hits a dropped connection", async () => {
    await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const [before] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recA));
    const sourceSpy = vi.spyOn(analysisJobsModule, "describeSourceForWorker")
      .mockRejectedValue(Object.assign(new Error("simulated source description failure"), { code: "ECONNRESET" }));
    try {
      const response = await asWorker("/api/worker/analysis/claim", "rollback-worker").expect(503);
      expect(response.body.error).toContain("Could not prepare");
      expect(response.headers["retry-after"]).toBe("2");

      const [after] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, before.id));
      expect(after).toMatchObject({
        status: "queued",
        workerId: null,
        attempts: before.attempts,
        claimedAt: null,
        startedAt: null,
        heartbeatAt: null,
        notBefore: before.notBefore,
        error: before.error,
        updatedAt: before.updatedAt,
      });
      const [worker] = await db.select().from(analysisWorkersTable)
        .where(eq(analysisWorkersTable.id, "rollback-worker"));
      expect(worker).toMatchObject({ status: "idle", currentJobId: null });
    } finally {
      sourceSpy.mockRestore();
    }
  });

  it("backs a job off without using its attempts when its payload can't be built, so a younger job is not blocked", async () => {
    // The oldest job's recording has no usable playlist (or Bunny is down). Restoring that claim
    // exactly would hand the same job to every claim after it and the job behind it would never run.
    await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    await request(app).post("/api/admin/analysis-jobs")
      .send({ recordingId: recB, sourceRecordingIds: [recB], matchStartSeconds: 0 })
      .expect(201);
    const [broken] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recA));
    const realDescribe = analysisJobsModule.describeSourceForWorker;
    let playlistMissing = true;
    const sourceSpy = vi.spyOn(analysisJobsModule, "describeSourceForWorker")
      .mockImplementation(async (recording) => {
        if (recording.id === recA && playlistMissing) {
          throw new Error(`Storage recording ${recA} has no H.264 or 4K playlist for analysis`);
        }
        return realDescribe(recording);
      });
    const minutesUntil = (date: Date | null) => (date!.getTime() - Date.now()) / 60_000;
    try {
      const first = await asWorker("/api/worker/analysis/claim", "w3").expect(503);
      expect(first.body.error).toContain("Could not prepare");
      const [afterFirst] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      expect(afterFirst).toMatchObject({ status: "queued", workerId: null, attempts: 0, claimedAt: null, heartbeatAt: null });
      expect(afterFirst.error).toContain("no H.264 or 4K playlist");
      expect(minutesUntil(afterFirst.notBefore)).toBeGreaterThan(4);
      expect(minutesUntil(afterFirst.notBefore)).toBeLessThanOrEqual(5);
      const [worker] = await db.select().from(analysisWorkersTable).where(eq(analysisWorkersTable.id, "w3"));
      expect(worker).toMatchObject({ status: "idle", currentJobId: null });

      // The next claim gets the younger job.
      const second = await asWorker("/api/worker/analysis/claim", "w3").expect(200);
      expect(second.body.job.recordingId).toBe(recB);

      // Retried with growing gaps (10, 20, 40 minutes, then at most an hour), never using attempts.
      const gaps: number[] = [];
      for (let retry = 0; retry < 5; retry++) {
        await db.update(analysisJobsTable).set({ notBefore: new Date(Date.now() - 1000) })
          .where(eq(analysisJobsTable.id, broken.id));
        await asWorker("/api/worker/analysis/claim", "w4").expect(503);
        const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
        expect(row).toMatchObject({ status: "queued", attempts: 0 });
        gaps.push(Math.round(minutesUntil(row.notBefore)));
      }
      expect(gaps).toEqual([10, 20, 40, 60, 60]);

      // Failing for 24 hours: the job fails, still without having used a GPU attempt.
      const [stuck] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      const since = new Date(Date.now() - 24 * 60 * 60_000 - 60_000).toISOString();
      await db.update(analysisJobsTable).set({
        notBefore: new Date(Date.now() - 1000),
        params: { ...stuck.params, preparationFailure: { since, count: 6 } },
      }).where(eq(analysisJobsTable.id, broken.id));
      await asWorker("/api/worker/analysis/claim", "w4").expect(503);
      const [final] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      expect(final).toMatchObject({ status: "failed", attempts: 0 });
      expect(final.error).toContain("no H.264 or 4K playlist");
      await asWorker("/api/worker/analysis/claim", "w4").expect(200).expect((r) => expect(r.body.job).toBeNull());

      // An operator retry starts a fresh clock; once the payload builds, the worker never sees it.
      await request(app).post(`/api/admin/analysis-jobs/${broken.id}/retry`).send({}).expect(200);
      const [retried] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      expect(retried.params).not.toHaveProperty("preparationFailure");
      await asWorker("/api/worker/analysis/claim", "w4").expect(503);
      const [again] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      expect(again.status).toBe("queued");
      expect(again.params).toHaveProperty("preparationFailure");
      playlistMissing = false;
      await db.update(analysisJobsTable).set({ notBefore: new Date(Date.now() - 1000) })
        .where(eq(analysisJobsTable.id, broken.id));
      const claimed = await asWorker("/api/worker/analysis/claim", "w4").expect(200);
      expect(claimed.body.job.id).toBe(broken.id);
      expect(claimed.body.job.params).not.toHaveProperty("preparationFailure");
      const [recovered] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, broken.id));
      expect(recovered.params).not.toHaveProperty("preparationFailure");
    } finally {
      sourceSpy.mockRestore();
    }
  });

  it("returns a logged retryable 503 when the stale-job sweep hits a DB connection timeout", async () => {
    const error = Object.assign(new Error("timeout acquiring a database connection"), { code: "ETIMEDOUT" });
    const selectSpy = vi.spyOn(db, "select").mockImplementation(() => {
      throw error;
    });
    const logSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const response = await asWorker("/api/worker/analysis/claim", "cloud-gpu").expect(503);
      expect(response.body).toEqual({ error: "Database temporarily unavailable. Retry this request." });
      expect(response.headers["retry-after"]).toBe("2");
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 503,
          route: "/api/worker/analysis/claim",
          workerId: "cloud-gpu",
          error: expect.objectContaining({
            message: "timeout acquiring a database connection",
            code: "ETIMEDOUT",
            stack: expect.stringContaining("timeout acquiring a database connection"),
          }),
        }),
        "HTTP server error",
      );
    } finally {
      selectSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("records the worker as seen even when it takes nothing", async () => {
    await asWorker("/api/worker/analysis/claim", "w2").expect(200);
    const [worker] = await db.select().from(analysisWorkersTable).where(eq(analysisWorkersTable.id, "w2"));
    expect(worker.status).toBe("idle");
  });
});

describe("roster hints for analysis", () => {
  it("returns no hints when the recording has no overlapping match room", async () => {
    await expect(buildRosterHintsForRecording(recNoVideo)).resolves.toBeUndefined();
  });

  it("includes known shirt numbers and infers numbers when at least two are present", async () => {
    await makeRoomForRecording(recA, {
      shirts: { A: "unknown", B: "no" },
      players: [
        { team: "A", rsvp: "in", shirtNumber: 10 },
        { team: "A", rsvp: "in", shirtNumber: 5 },
        { team: "A", rsvp: "maybe", shirtNumber: 7 },
        { team: "B", rsvp: "in" },
      ],
    });
    const hints = await buildRosterHintsForRecording(recA);
    expect(hints?.teams[0]).toMatchObject({
      key: "A",
      shirtsHaveNumbers: "yes, inferred",
      shirtNumbers: [5, 7, 10],
      squadSize: 3,
    });
    expect(hints?.teams[1]).toMatchObject({
      key: "B",
      shirtsHaveNumbers: "no",
      shirtNumbers: [],
      squadSize: 1,
    });
  });

  it("derives substitutes from the largest confirmed team surplus", async () => {
    await makeRoomForRecording(recA, {
      players: [
        ...Array.from({ length: 8 }, () => ({ team: "A" as const, rsvp: "in" as const })),
        { team: "A", rsvp: "maybe" },
        ...Array.from({ length: 6 }, () => ({ team: "B" as const, rsvp: "in" as const })),
      ],
    });
    const hints = await buildRosterHintsForRecording(recA);
    expect(hints?.substitutesPerTeam).toBe(2);
    expect(hints?.teams[0].squadSize).toBe(9);
    expect(hints?.totalPlayersExpected).toBe(14);
  });

  it("uses an explicit substitutes value instead of deriving one", async () => {
    await makeRoomForRecording(recA, {
      substitutesPerTeam: 3,
      players: [
        ...Array.from({ length: 8 }, () => ({ team: "A" as const, rsvp: "in" as const })),
        ...Array.from({ length: 6 }, () => ({ team: "B" as const, rsvp: "in" as const })),
      ],
    });
    const hints = await buildRosterHintsForRecording(recA);
    expect(hints?.substitutesPerTeam).toBe(3);
    expect(hints?.totalPlayersExpected).toBe(15);
  });

  it("includes team C for three-team rooms", async () => {
    await makeRoomForRecording(recA, {
      teamCount: 3,
      shirts: { A: "yes", B: "no", C: "yes" },
      players: [
        { team: "A", rsvp: "in", shirtNumber: 4 },
        { team: "B", rsvp: "in" },
        { team: "C", rsvp: "maybe", shirtNumber: 12 },
      ],
    });
    const hints = await buildRosterHintsForRecording(recA);
    expect(hints?.teamCount).toBe(3);
    expect(hints?.teams.map((team) => team.key)).toEqual(["A", "B", "C"]);
    expect(hints?.teams[2]).toMatchObject({ shirtsHaveNumbers: "yes", shirtNumbers: [12], squadSize: 1 });
    expect(hints?.totalPlayersExpected).toBe(18);
  });

  it("keeps an admin-supplied rosterHints object when the worker claims the job", async () => {
    const override = { source: "admin", chosenNumbers: [4, 9] };
    await queueJob({
      sourceRecordingIds: [recA],
      params: { gpu: "auto", rosterHints: override },
    }).expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    expect(claim.body.job.params.rosterHints).toEqual(override);
  });

  it("puts the job back with a delay, without using an attempt, when roster hint building fails", async () => {
    await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const [before] = await db.select().from(analysisJobsTable)
      .where(eq(analysisJobsTable.recordingId, recA));
    const hintsSpy = vi.spyOn(rosterHintsModule, "buildRosterHintsForJob")
      .mockRejectedValue(new Error("simulated roster lookup failure"));
    try {
      const claim = await asWorker("/api/worker/analysis/claim", "roster-worker").expect(503);
      expect(claim.body.error).toContain("Could not prepare");
      expect(claim.headers["retry-after"]).toBe("2");

      const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, before.id));
      expect(job).toMatchObject({
        status: "queued",
        workerId: null,
        attempts: before.attempts,
        claimedAt: null,
        startedAt: null,
        heartbeatAt: null,
      });
      expect(job.error).toContain("simulated roster lookup failure");
      expect(job.notBefore!.getTime()).toBeGreaterThan(Date.now());
    } finally {
      hintsSpy.mockRestore();
    }
  });

  it("injects computed roster hints into worker params when a room is linked", async () => {
    const room = await makeRoomForRecording(recA, {
      shirts: { A: "yes", B: "no" },
      players: [
        ...Array.from({ length: 7 }, (_, index) => ({
          team: "A" as const,
          rsvp: "in" as const,
          shirtNumber: index === 0 ? 10 : null,
        })),
        ...Array.from({ length: 6 }, () => ({ team: "B" as const, rsvp: "in" as const })),
      ],
    });
    await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    expect(claim.body.job.params.rosterHints).toMatchObject({
      matchCode: room.code,
      playersPerSide: 6,
      teamCount: 2,
      substitutesPerTeam: 1,
      totalPlayersExpected: 13,
      teams: [
        { key: "A", shirtsHaveNumbers: "yes", shirtNumbers: [10], squadSize: 7 },
        { key: "B", shirtsHaveNumbers: "no", shirtNumbers: [], squadSize: 6 },
      ],
    });
  });

  it("returns roster hints from the per-job preview route to admins", async () => {
    const room = await makeRoomForRecording(recA, { teamCount: 3 });
    const queued = await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const preview = await request(app)
      .get(`/api/admin/analysis-jobs/${queued.body.id}/roster-hints`)
      .expect(200);
    expect(preview.body.rosterHints).toMatchObject({
      matchCode: room.code,
      teamCount: 3,
      teams: [{ key: "A" }, { key: "B" }, { key: "C" }],
    });
  });

  it("keeps the admin roster-hints preview available when hint building fails", async () => {
    const queued = await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const hintsSpy = vi.spyOn(rosterHintsModule, "buildRosterHintsForJob")
      .mockRejectedValue(new Error("simulated roster lookup failure"));
    try {
      const preview = await request(app)
        .get(`/api/admin/analysis-jobs/${queued.body.id}/roster-hints`)
        .expect(200);
      expect(preview.body.rosterHints).toBeNull();
    } finally {
      hintsSpy.mockRestore();
    }
  });

  it("refuses the roster-hints preview route for non-admins", async () => {
    const queued = await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    mockedGetLocalUserId.mockResolvedValue(plainId);
    await request(app).get(`/api/admin/analysis-jobs/${queued.body.id}/roster-hints`).expect(401);
  });
});

describe("heartbeat and cancellation", () => {
  it("moves a claimed job to running and records the stage", async () => {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    const id = claim.body.job.id;

    const beat = await request(app).post(`/api/worker/analysis/${id}/heartbeat`)
      .set("x-worker-key", KEY)
      .send({ workerId: "w1", stage: "analysing chunk 2 of 6", progress: 31 })
      .expect(200);
    expect(beat.body.stop).toBe(false);

    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
    expect(row.status).toBe("running");
    expect(row.stage).toBe("analysing chunk 2 of 6");
    expect(row.progress).toBe(31);
  });

  it("returns a clear 503 when the heartbeat database query fails", async () => {
    const error = Object.assign(new Error("connection pool timed out"), { code: "ETIMEDOUT" });
    const selectSpy = vi.spyOn(db, "select").mockImplementation(() => {
      throw error;
    });
    const logSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const response = await request(app).post("/api/worker/analysis/1/heartbeat")
        .set("x-worker-key", KEY)
        .send({ workerId: "cloud-gpu", stage: "analysing" })
        .expect(503);
      expect(response.body.error).toContain("database is unavailable");
      expect(response.body.error).toContain("heartbeat");
      expect(response.headers["retry-after"]).toBe("2");
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 503,
          route: "/api/worker/analysis/:id/heartbeat",
          workerId: "cloud-gpu",
          error: expect.objectContaining({
            message: "connection pool timed out",
            stack: expect.stringContaining("connection pool timed out"),
          }),
        }),
        "HTTP server error",
      );
    } finally {
      selectSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("tells a worker to stop once the job has been cancelled, and does not revive it", async () => {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    const id = claim.body.job.id;
    await request(app).post(`/api/admin/analysis-jobs/${id}/cancel`).send({}).expect(200);

    const beat = await request(app).post(`/api/worker/analysis/${id}/heartbeat`)
      .set("x-worker-key", KEY).send({ workerId: "w1", stage: "still going", progress: 90 })
      .expect(200);
    expect(beat.body.stop).toBe(true);

    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
    expect(row.status).toBe("cancelled");
    expect(row.stage).not.toBe("still going");
  });

  it("tells a worker that no longer holds the job to stop, rather than 404ing at it", async () => {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim", "w1").expect(200);
    const res = await request(app).post(`/api/worker/analysis/${claim.body.job.id}/heartbeat`)
      .set("x-worker-key", KEY).send({ workerId: "w2" }).expect(200);
    expect(res.body.stop).toBe(true);
    expect(res.body.reason).toContain("Another worker");
  });
});

describe("status writes that race another writer", () => {
  /**
   * The next read of an analysis_jobs row returns `stale` instead of the database row: the
   * state a handler saw just before another request changed it underneath.
   */
  function staleJobReadOnce(stale: Record<string, unknown>) {
    const realSelect = db.select.bind(db) as (...args: unknown[]) => ReturnType<typeof db.select>;
    let used = false;
    return vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      const query = realSelect(...args);
      return new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === "from") {
            return (table: unknown) => {
              if (table === analysisJobsTable && !used) {
                used = true;
                return { where: async () => [stale] };
              }
              return (target as { from: (t: unknown) => unknown }).from(table);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }) as unknown as typeof db.select);
  }

  async function claimedJob(worker = "w1") {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim", worker).expect(200);
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, claim.body.job.id));
    return row;
  }

  it("does not let a heartbeat that read the job before an admin cancel bring it back", async () => {
    const job = await claimedJob();
    await request(app).post(`/api/admin/analysis-jobs/${job.id}/cancel`).send({}).expect(200);
    const spy = staleJobReadOnce(job);
    try {
      const beat = await request(app).post(`/api/worker/analysis/${job.id}/heartbeat`)
        .set("x-worker-key", KEY).send({ workerId: "w1", stage: "still going", progress: 90 })
        .expect(200);
      expect(beat.body).toMatchObject({ stop: true, job: { id: job.id, status: "cancelled" } });
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, job.id));
    expect(row.status).toBe("cancelled");
    expect(row.stage).not.toBe("still going");
  });

  it("refuses an admin change computed from a status that has since moved on", async () => {
    const job = await claimedJob();
    await db.update(analysisJobsTable).set({ status: "succeeded" }).where(eq(analysisJobsTable.id, job.id));
    const spy = staleJobReadOnce(job);
    try {
      const res = await request(app).post(`/api/admin/analysis-jobs/${job.id}/cancel`).send({}).expect(409);
      expect(res.body.error).toContain("changed");
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, job.id));
    expect(row.status).toBe("succeeded");
  });

  it("does not complete or requeue a job that was cancelled after the worker's read", async () => {
    const job = await claimedJob();
    await db.update(analysisJobsTable).set({ bundleRecordingIds: [recA] }).where(eq(analysisJobsTable.id, job.id));
    await request(app).post(`/api/admin/analysis-jobs/${job.id}/cancel`).send({}).expect(200);

    let spy = staleJobReadOnce({ ...job, status: "running", bundleRecordingIds: [recA] });
    try {
      const done = await asWorker(`/api/worker/analysis/${job.id}/complete`).expect(409);
      expect(done.body.error).toContain("cancelled");
    } finally {
      spy.mockRestore();
    }
    spy = staleJobReadOnce({ ...job, status: "running" });
    try {
      const failed = await request(app).post(`/api/worker/analysis/${job.id}/fail`)
        .set("x-worker-key", KEY).send({ workerId: "w1", error: "boom" }).expect(200);
      expect(failed.body.job.status).toBe("cancelled");
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, job.id));
    expect(row.status).toBe("cancelled");
    expect(row.error).toBeNull();
  });

  it("does not requeue a job whose worker reported in after the sweep read it as silent", async () => {
    const job = await claimedJob();
    const silent = new Date(Date.now() - 60 * 60_000);
    const spy = staleJobReadOnce({
      id: job.id, status: "claimed", attempts: job.attempts, heartbeatAt: silent, claimedAt: silent,
    });
    try {
      await asWorker("/api/worker/analysis/claim", "w2").expect(200);
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, job.id));
    expect(row).toMatchObject({ status: "claimed", workerId: "w1" });
  });
});

describe("finishing", () => {
  it("refuses to mark a job succeeded when no bundle was uploaded", async () => {
    // The failure this prevents: six hours of GPU time, a green tick in the
    // console, and nothing for anyone to claim.
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    const res = await asWorker(`/api/worker/analysis/${claim.body.job.id}/complete`);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("No bundle");
  });

  it("requeues a failure while attempts remain, and gives up after the limit", async () => {
    await queueJob().expect(201);
    let status = "";
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claim = await asWorker("/api/worker/analysis/claim");
      if (!claim.body.job) break;
      const failed = await request(app).post(`/api/worker/analysis/${claim.body.job.id}/fail`)
        .set("x-worker-key", KEY).send({ workerId: "w1", error: `boom ${attempt}` });
      status = failed.body.job.status;
    }
    expect(status).toBe("failed");
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recA));
    expect(row.error).toContain("boom");
  });

  it("permanently fails a worker-reported job regardless of attempts", async () => {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    const failed = await request(app).post(`/api/worker/analysis/${claim.body.job.id}/fail`)
      .set("x-worker-key", KEY).send({ workerId: "w1", error: "invalid input", permanent: true, retryAfterSec: 3600 })
      .expect(200);
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, claim.body.job.id));

    expect(failed.body).toMatchObject({ job: { status: "failed" }, willRetry: false });
    expect(row.status).toBe("failed");
    expect(row.notBefore?.getTime()).toBeGreaterThan(Date.now());
  });

  it("stores retryAfterSec and keeps the analysis claim query from claiming early", async () => {
    await queueJob().expect(201);
    const firstClaim = await asWorker("/api/worker/analysis/claim").expect(200);
    const failed = await request(app).post(`/api/worker/analysis/${firstClaim.body.job.id}/fail`)
      .set("x-worker-key", KEY).send({ workerId: "w1", error: "wait for the camera", retryAfterSec: 3600 })
      .expect(200);
    expect(failed.body).toMatchObject({ job: { status: "queued" }, willRetry: true });
    expect((await asWorker("/api/worker/analysis/claim", "w2").expect(200)).body.job).toBeNull();

    await db.update(analysisJobsTable).set({ notBefore: new Date(Date.now() - 1000) })
      .where(eq(analysisJobsTable.id, firstClaim.body.job.id));
    const retry = await asWorker("/api/worker/analysis/claim", "w2").expect(200);
    expect(retry.body.job.id).toBe(firstClaim.body.job.id);
  });

  it("lets an operator retry a failed job from the console", async () => {
    await queueJob().expect(201);
    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.recordingId, recA));
    await db.update(analysisJobsTable).set({ status: "failed", attempts: 3, error: "boom" })
      .where(eq(analysisJobsTable.id, row.id));
    const res = await request(app).post(`/api/admin/analysis-jobs/${row.id}/retry`).send({}).expect(200);
    expect(res.body.status).toBe("queued");
    expect(res.body.attempts).toBe(0);
    expect(res.body.error).toBeNull();
  });
});

describe("the bundle the worker sends back", () => {
  async function claimAJob() {
    await queueJob().expect(201);
    const claim = await asWorker("/api/worker/analysis/claim").expect(200);
    return claim.body.job.id as number;
  }

  /**
   * These exercise the exact multipart shape analysis-worker.ps1 builds with
   * curl - field names included - because that is the one part of the worker
   * that cannot be run from here, and a mismatched field name would only show
   * up six GPU-hours into a real job.
   */
  it("stores a bundle against the named source recording", async () => {
    const id = await claimAJob();
    const res = await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recB))
      .field("videoStartSeconds", "0")
      .attach("bundle", bundleZip(), "idbundle.zip");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, recordingId: recB });
    expect(res.body.remaining).toEqual([recA]);

    const [row] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
    expect(row.bundleRecordingIds).toEqual([recB]);
  });

  it("takes the kick-off from the form, not from whatever the bundle carried", async () => {
    // The same tracking can be attached to a differently trimmed video, so the
    // pairing owns this number. Getting it wrong draws every box against the
    // wrong part of the match and looks like broken tracking.
    const id = await claimAJob();
    await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recA))
      .field("videoStartSeconds", "1080")
      .attach("bundle", bundleZip(0), "idbundle.zip")
      .expect(200);

    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recA));
    expect(bundle.manifest.videoStartSeconds).toBe(1080);
  });

  it("does not store the stream's own start time as a kick-off", async () => {
    // The GPU worker began sending each HLS rendition's start_time (~1.48 s)
    // on 26 Oct. The browser's player already counts from the first frame, so
    // that number moved every box 1.48 s off the players (recording 403).
    const id = await claimAJob();
    await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recA))
      .field("videoStartSeconds", "1.479")
      .attach("bundle", bundleZip(0), "idbundle.zip")
      .expect(200);

    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recA));
    expect(bundle.manifest.videoStartSeconds).toBe(0);
  });

  it("does not store an Early Play interim stream start as a kick-off either", async () => {
    // Rec 410 (2026-11-03): read while Bunny still served the interim Early
    // Play rendition, the stream reported 5.404 s; the final encode reads 1.479.
    const id = await claimAJob();
    await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recA))
      .field("videoStartSeconds", "5.404")
      .attach("bundle", bundleZip(0), "idbundle.zip")
      .expect(200);

    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recA));
    expect(bundle.manifest.videoStartSeconds).toBe(0);
  });

  it("refuses a recording that is not part of the job", async () => {
    const id = await claimAJob();
    const res = await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recNoVideo))
      .attach("bundle", bundleZip(), "idbundle.zip");
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("source recordings");
  });

  function storagePayload(id: number, buffer: Buffer, overrides: Record<string, unknown> = {}) {
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    return {
      workerId: "w1",
      recordingId: recB,
      storagePath: `analysis-bundles/job${id}/${recB}-${sha256}.zip`,
      bytes: buffer.byteLength,
      sha256,
      ...overrides,
    };
  }

  function stubBunnyStorageResponse(buffer: Buffer | null, status = 200) {
    const response = new Response(buffer ? new Uint8Array(buffer) : null, { status });
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("downloads, verifies, and stores a Bunny bundle through the same path as multipart uploads", async () => {
    const id = await claimAJob();
    const buffer = bundleZip();
    const payload = storagePayload(id, buffer, { videoStartSeconds: 1080 });
    const fetchMock = stubBunnyStorageResponse(buffer);

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send({ ...payload, sha256: String(payload.sha256).toUpperCase() })
      .expect(200);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      `https://storage.bunnycdn.com/galaxyfield/${payload.storagePath}`,
      expect.objectContaining({ headers: { AccessKey: "test-bunny-storage-key" }, redirect: "error" }),
    );
    expect(response.body).toMatchObject({
      ok: true,
      recordingId: recB,
      remaining: [recA],
    });
    expect(response.body.stored).toBeTruthy();

    const [job] = await db.select().from(analysisJobsTable).where(eq(analysisJobsTable.id, id));
    expect(job.bundleRecordingIds).toEqual([recB]);
    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recB));
    expect(bundle.manifest.videoStartSeconds).toBe(1080);
  });

  it("rejects a Bunny object whose SHA-256 does not match the request", async () => {
    const id = await claimAJob();
    const buffer = bundleZip();
    stubBunnyStorageResponse(buffer);
    const payload = storagePayload(id, buffer, { sha256: "0".repeat(64) });

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(payload)
      .expect(400);
    expect(response.body.error).toContain("SHA-256 mismatch");
    expect(await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recB))).toHaveLength(0);
  });

  it("rejects a Bunny object whose byte length does not match the request", async () => {
    const id = await claimAJob();
    const buffer = bundleZip();
    stubBunnyStorageResponse(buffer);
    const payload = storagePayload(id, buffer, { bytes: buffer.byteLength + 1 });

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(payload)
      .expect(400);
    expect(response.body.error).toContain("size mismatch");
  });

  it("reports a missing Bunny object without attempting to parse it", async () => {
    const id = await claimAJob();
    const buffer = bundleZip();
    stubBunnyStorageResponse(null, 404);

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(storagePayload(id, buffer))
      .expect(404);
    expect(response.body.error).toContain("not found");
  });

  it.each([
    "clips/not-a-bundle.zip",
    "analysis-bundles/../clips/escape.zip",
    "https://storage.bunnycdn.com/galaxyfield/analysis-bundles/object.zip",
    "/analysis-bundles/absolute.zip",
  ])("rejects an unsafe Bunny storage path: %s", async (storagePath) => {
    const id = await claimAJob();
    const buffer = bundleZip();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(storagePayload(id, buffer, { storagePath }))
      .expect(400);
    expect(response.body.error).toContain("analysis-bundles");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a storage upload when another worker holds the job", async () => {
    const id = await claimAJob();
    const buffer = bundleZip();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(storagePayload(id, buffer, { workerId: "w2" }))
      .expect(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a storage upload after the job has been cancelled", async () => {
    const id = await claimAJob();
    await request(app).post(`/api/admin/analysis-jobs/${id}/cancel`).send({}).expect(200);
    const buffer = bundleZip();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(app)
      .post(`/api/worker/analysis/${id}/bundle-from-storage`)
      .set("x-worker-key", KEY)
      .send(storagePayload(id, buffer))
      .expect(409);
    expect(response.body.error).toContain("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("completes once a bundle has landed, and the segments are there to claim", async () => {
    const id = await claimAJob();
    await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recA))
      .field("videoStartSeconds", "60")
      .attach("bundle", bundleZip(), "idbundle.zip")
      .expect(200);

    const done = await asWorker(`/api/worker/analysis/${id}/complete`).expect(200);
    expect(done.body.job.status).toBe("succeeded");

    // The point of the whole exercise: a stored segment row, which is what
    // makes the recording claimable rather than merely bundled.
    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recA));
    const segments = await db.select().from(recordingTrackingSegmentsTable)
      .where(eq(recordingTrackingSegmentsTable.bundleId, bundle.id));
    expect(segments).toHaveLength(1);
  });

  it("round-trips training metadata through bundle upload and the roster loader", async () => {
    const id = await claimAJob();
    const training = {
      mode: "training",
      groups: [{ id: "red", name: "Red group", torso: [54, 28, 19], trackMinutes: 8 }],
      adultRule: { threshold: 1.78 },
      adultStature: 1.82,
      adultShare: 0.3,
      logoGroups: ["red"],
      numbersDropped: 1,
      timeline: [{ t: 0, groups: { red: 4 }, adults: 1 }],
    };
    const zip = bundleZip(0, {
      roster: {
        players: [{
          id: "p1",
          number: "7",
          number_cand: "17",
          number_dropped: { number: "7", why: "low confidence" },
          adult: false,
          group: "red",
          minutes: 5,
          parts: [["one", "t1"]],
        }],
        training,
      },
      people: {
        training: true,
        pieces: {
          t1: {
            to: [54, 28, 19],
            sh: [0, 0, 0],
            hi: new Array(32).fill(1 / 32),
            hr: 1,
            nr: 40,
            kit: 1,
            stature: 1.72,
            adult: false,
            group: "red",
          },
        },
        groups: [],
      },
    });

    await request(app).put(`/api/worker/analysis/${id}/bundle`)
      .set("x-worker-key", KEY)
      .field("workerId", "w1")
      .field("recordingId", String(recA))
      .field("videoStartSeconds", "0")
      .attach("bundle", zip, "training.zip")
      .expect(200);

    const [bundle] = await db.select().from(recordingTrackingBundlesTable)
      .where(eq(recordingTrackingBundlesTable.recordingId, recA));
    const roster = await loadMatchRoster(bundle.manifest as never);
    expect(roster?.training).toEqual(training);
    expect(roster?.players[0]).toMatchObject({
      numberDropped: { number: "7", why: "low confidence" },
      adult: false,
      group: "red",
    });

    const peoplePath = bundle.manifest.segments[0].peoplePath;
    expect(peoplePath).toBeTruthy();
    const people = JSON.parse((await readClaimSegment(peoplePath!)).toString("utf8"));
    expect(people).toMatchObject({
      training: true,
      pieces: { "s0:t1": { stature: 1.72, adult: false, group: "red" } },
    });
  });
});

describe("the queue as the console sees it", () => {
  it("numbers the waiting jobs and reports whether the workstation is online", async () => {
    const first = await queueJob().expect(201);
    const second = await request(app).post("/api/admin/analysis-jobs").send({
      recordingId: recB, sourceRecordingIds: [recB], matchStartSeconds: 0,
    }).expect(201);
    await asWorker("/api/worker/analysis/ping").expect(200);

    const res = await request(app).get("/api/admin/analysis-jobs").expect(200);
    const jobs = res.body.jobs as Array<{ id: number; recordingId: number; status: string; queuePosition: number | null }>;
    const targetJobs = jobs.filter((job) => job.recordingId === recA || job.recordingId === recB);
    const firstJob = targetJobs.find((job) => job.id === first.body.id);
    const secondJob = targetJobs.find((job) => job.id === second.body.id);

    // The endpoint also returns recent job history. Only queued jobs have a
    // queue position; claimed, running, and terminal jobs intentionally have null.
    expect(firstJob).toMatchObject({ status: "queued" });
    expect(secondJob).toMatchObject({ status: "queued" });
    expect(firstJob?.queuePosition).toBeGreaterThan(0);
    expect(secondJob?.queuePosition).toBeGreaterThan(firstJob?.queuePosition ?? 0);
    expect(jobs.filter((job) => job.status !== "queued").every((job) => job.queuePosition === null)).toBe(true);
    expect(res.body.workers.find((w: { id: string }) => w.id === "w1").online).toBe(true);
  });

  it("tells the ping how much is waiting, so an idle worker can back off", async () => {
    await queueJob().expect(201);
    const res = await asWorker("/api/worker/analysis/ping").expect(200);
    expect(res.body.queued).toBe(1);
  });

  it("keeps the queue listing available when roster-hint building fails", async () => {
    const queued = await queueJob({ sourceRecordingIds: [recA] }).expect(201);
    const hintsSpy = vi.spyOn(rosterHintsModule, "buildRosterHintsForJob")
      .mockRejectedValue(new Error("simulated roster lookup failure"));
    try {
      const response = await request(app).get("/api/admin/analysis-jobs").expect(200);
      const listed = response.body.jobs.find((job: { id: number }) => job.id === queued.body.id);
      expect(response.body.schemaReady).toBe(true);
      expect(listed).toBeDefined();
      expect(listed.rosterHints).toBeNull();
    } finally {
      hintsSpy.mockRestore();
    }
  });

  it("reports a missing analysis column as schema-not-ready and names it", async () => {
    const missingColumn = Object.assign(
      new Error("column analysis_jobs.future_column does not exist"),
      { code: "42703" },
    );
    const originalSelect = db.select.bind(db);
    let selectCalls = 0;
    const selectSpy = vi.spyOn(db, "select").mockImplementation((fields: Parameters<typeof db.select>[0]) => {
      selectCalls += 1;
      if (selectCalls === 2) throw missingColumn;
      return originalSelect(fields);
    });
    try {
      const response = await request(app).get("/api/admin/analysis-jobs").expect(200);
      expect(response.body).toMatchObject({
        schemaReady: false,
        jobs: [],
        workers: [],
      });
      expect(response.body.message).toContain("analysis_jobs.future_column");
    } finally {
      selectSpy.mockRestore();
    }
  });
});
