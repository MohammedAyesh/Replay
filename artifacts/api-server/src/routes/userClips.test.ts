import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import request from "supertest";
import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import {
  db,
  usersTable,
  userClipsTable,
  userClipAuditEventsTable,
  fieldsTable,
  recordingsTable,
  recordingSchedulesTable,
  footageRequestsTable,
} from "@workspace/db";
import { eq, inArray } from "drizzle-orm";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(),
  getLocalUserRecord: vi.fn(),
  unauthenticatedResponse: vi.fn((res: any, _req: any, error = "Unauthenticated") => {
    res.status(401).json({ error, reason: "no_credentials" });
  }),
}));

import { getLocalUserId } from "../lib/clerkUserBridge";
import { getBufferedWindow } from "../lib/ffmpegExport";
import {
  canAutoQueueClaimMomentExport,
  findSameMomentClip,
  momentTitleKind,
  normalizeExportWindow,
  selectExportSource,
  ExportSourceUnavailableError,
  shouldRetryMissingClipExport,
  resetClipEngagementCounting,
  MISSING_EXPORT_BACKFILL_MAX_AGE_MS,
} from "./userClips";

const mockedGetLocalUserId = vi.mocked(getLocalUserId);

async function buildApp(): Promise<Express> {
  const { default: userClipsRouter } = await import("./userClips");
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use("/api", userClipsRouter);
  return app;
}

const TEST_TAG = `test_${Date.now()}`;
let userAId: number;
let userBId: number;
let fieldId: number;
let recordingId: number;
let storageRecordingId: number | null = null;
let mismatchRecordingId: number | null = null;
let duplicateRecordingId: number | null = null;
let ownerRequestIds: number[] = [];
const OWNER_SHARE_TOKEN = "1234567890abcdef1234567890abcdef";
const REVOKED_SHARE_TOKEN = "abcdef0123456789abcdef0123456789";
const EXPIRED_SHARE_TOKEN = "fedcba9876543210fedcba9876543210";
let app: Express;

beforeAll(async () => {
  app = await buildApp();

  const [userA] = await db
    .insert(usersTable)
    .values({
      name: "Test User A",
      email: `userA_${TEST_TAG}@test.local`,
      isGuest: false,
      profileComplete: false,
    })
    .returning({ id: usersTable.id });

  const [userB] = await db
    .insert(usersTable)
    .values({
      name: "Test User B",
      email: `userB_${TEST_TAG}@test.local`,
      isGuest: false,
      profileComplete: false,
    })
    .returning({ id: usersTable.id });

  userAId = userA.id;
  userBId = userB.id;

  const [field] = await db
    .insert(fieldsTable)
    .values({ name: `Clip source ${TEST_TAG}`, location: "Test" })
    .returning({ id: fieldsTable.id });
  fieldId = field.id;
  const [recording] = await db
    .insert(recordingsTable)
    .values({
      fieldId,
      court: "1",
      date: "2026-09-21",
      timeSlot: "12:00",
      duration: "00:30:00",
      videoUrl: "https://cdn.test/test-video-abc123/playlist.m3u8",
      isVisible: true,
    })
    .returning({ id: recordingsTable.id });
  recordingId = recording.id;
  const [storageRecording] = await db.insert(recordingsTable).values({
    fieldId,
    court: "cam1",
    date: "2026-09-22",
    timeSlot: "12:00",
    duration: "00:30:00",
    videoUrl: "https://storage.example.test/vod/123e4567-e89b-12d3-a456-426614174000/4k.m3u8",
    isVisible: true,
  }).returning({ id: recordingsTable.id });
  storageRecordingId = storageRecording.id;
  await db.insert(recordingSchedulesTable).values({
    fieldId,
    allowedDate: "2026-09-21",
    startTime: "00:00",
    endTime: "23:59",
  });

  const ownerRows = await db.insert(footageRequestsTable).values([
    {
      fieldId,
      cameraId: `owner-camera-${TEST_TAG}`,
      requestedBy: userAId,
      startLocal: "2026-09-21 10:00",
      endLocal: "2026-09-21 10:15",
      requestedSeconds: 900,
      status: "ready",
      videoId: `owner-video-${TEST_TAG}`,
      shareToken: OWNER_SHARE_TOKEN,
      shareExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    {
      fieldId,
      cameraId: `owner-camera-revoked-${TEST_TAG}`,
      requestedBy: userAId,
      startLocal: "2026-09-21 11:00",
      endLocal: "2026-09-21 11:15",
      requestedSeconds: 900,
      status: "ready",
      videoId: `revoked-video-${TEST_TAG}`,
      shareToken: REVOKED_SHARE_TOKEN,
      shareExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      shareRevoked: true,
    },
    {
      fieldId,
      cameraId: `owner-camera-expired-${TEST_TAG}`,
      requestedBy: userAId,
      startLocal: "2026-09-21 12:00",
      endLocal: "2026-09-21 12:15",
      requestedSeconds: 900,
      status: "ready",
      videoId: `expired-video-${TEST_TAG}`,
      shareToken: EXPIRED_SHARE_TOKEN,
      shareExpiresAt: new Date(Date.now() - 60 * 1000),
    },
  ]).returning({ id: footageRequestsTable.id });
  ownerRequestIds = ownerRows.map(({ id }) => id);
});

afterAll(async () => {
  await db
    .delete(userClipsTable)
    .where(inArray(userClipsTable.userId, [userAId, userBId]));

  if (ownerRequestIds.length) {
    await db.delete(footageRequestsTable).where(inArray(footageRequestsTable.id, ownerRequestIds));
  }
  await db
    .delete(usersTable)
    .where(inArray(usersTable.id, [userAId, userBId]));
  await db.delete(recordingSchedulesTable).where(eq(recordingSchedulesTable.fieldId, fieldId));
  if (mismatchRecordingId != null) {
    await db.delete(recordingsTable).where(eq(recordingsTable.id, mismatchRecordingId));
  }
  if (duplicateRecordingId != null) {
    await db.delete(recordingsTable).where(eq(recordingsTable.id, duplicateRecordingId));
  }
  if (storageRecordingId != null) {
    await db.delete(recordingsTable).where(eq(recordingsTable.id, storageRecordingId));
  }
  await db.delete(recordingsTable).where(eq(recordingsTable.id, recordingId));
  await db.delete(fieldsTable).where(eq(fieldsTable.id, fieldId));
});

const SAMPLE_CLIP_BODY = {
  videoId: "test-video-abc123",
  title: "My highlight",
  startTime: 12.345678,
  endTime: 45.678901,
  cropPath: [{ t: 0, x: 0.1, y: 0.1, w: 0.8, h: 0.8 }],
};

describe("claim-moment export auto-queue ownership", () => {
  it("does not re-queue a clip carrying any internal renderer ownership state", () => {
    for (const exportStatus of [
      "pending_vps1_overflow",
      "pending_local_fallback",
      "pending_vps1_after_primary",
    ]) {
      expect(canAutoQueueClaimMomentExport(exportStatus, false)).toBe(false);
    }
    // A plain pending row may be an orphan from an older process and is still
    // eligible for the existing recovery path.
    expect(canAutoQueueClaimMomentExport("pending", false)).toBe(true);
    expect(canAutoQueueClaimMomentExport(null, true)).toBe(false);
  });
});

describe("one clip per moment", () => {
  // Ehab, rec 394 (7200.7 s): clips made on 22 Oct before the metres changed.
  const D = 7200.7;
  const at = (start: number) => ({ startTime: String(start / D), endTime: String((start + 16) / D) });
  const old = [
    { id: 1076, title: "Pass found · 22 m · 14:48", ...at(880.5) },
    { id: 1080, title: "Pass found · 28 m · 26:36", ...at(1589.7) },
    { id: 1079, title: "Your dribble · 6 m past 1 player · 48:36", ...at(2908.5) },
  ];

  it("reads the kind of moment without its numbers", () => {
    expect(momentTitleKind("Pass found · 18 m · 26:36")).toBe("pass found");
    expect(momentTitleKind("Your shot on target · 25:41")).toBe("your shot on target");
  });

  it("finds the clip already made for a moment whose title changed", () => {
    const wanted = { title: "Pass found · 16 m · 14:48", startTime: 880.8 / D, endTime: 896.8 / D };
    expect(findSameMomentClip(old, wanted, D)?.id).toBe(1076);
    const hidden = { title: "Pass found · 18 m · 26:36", startTime: 1589.2 / D, endTime: 1605.2 / D };
    expect(findSameMomentClip(old, hidden, D)?.id).toBe(1080);
  });

  it("keeps different moments and different kinds apart", () => {
    // a pass 3 s later is another pass
    expect(findSameMomentClip(old, { title: "Pass found · 16 m · 14:51", startTime: 883.6 / D, endTime: 899.6 / D }, D)).toBeUndefined();
    // a shot at the same second as a pass is its own moment
    expect(findSameMomentClip(old, { title: "Your shot on target · 14:48", startTime: 880.5 / D, endTime: 896.5 / D }, D)).toBeUndefined();
    // the player's own cuts never match a moment
    expect(findSameMomentClip([{ id: 1, title: "E-Long pass 17_2026-10-12_22:00", ...at(880.5) }], { title: "Pass found · 16 m · 14:48", startTime: 880.8 / D, endTime: 896.8 / D }, D)).toBeUndefined();
    expect(findSameMomentClip(old, { title: "Pass found · 16 m · 14:48", startTime: 880.8 / D, endTime: 896.8 / D }, 0)).toBeUndefined();
  });

  it("picks the closest when two qualify", () => {
    const two = [{ id: 1, title: "Pass found · 20 m · 14:48", ...at(881.9) }, { id: 2, title: "Pass found · 20 m · 14:48", ...at(880.6) }];
    expect(findSameMomentClip(two, { title: "Pass found · 16 m · 14:48", startTime: 880.5 / D, endTime: 896.5 / D }, D)?.id).toBe(2);
  });
});

describe("missing clip-export backfill eligibility", () => {
  const clip = {
    videoId: "12345678-1234-4234-8234-123456789abc",
    exportStatus: null as string | null,
  };

  it("retries only when a valid source is known to exist and the clip is not expired or busy", () => {
    expect(shouldRetryMissingClipExport(clip, true, false)).toBe(true);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: "error" }, true, false)).toBe(true);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: "expired" }, true, false)).toBe(false);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: "done" }, true, false)).toBe(false);
    expect(shouldRetryMissingClipExport({ ...clip, exportedUrl: "https://cdn.test/already-exported.mp4" }, true, false)).toBe(false);
    expect(shouldRetryMissingClipExport(clip, false, false)).toBe(false);
    expect(shouldRetryMissingClipExport(clip, true, true)).toBe(false);
    expect(shouldRetryMissingClipExport({ ...clip, videoId: "live:camera1" }, true, false)).toBe(false);
    expect(shouldRetryMissingClipExport({ ...clip, videoId: "not-a-bunny-guid" }, true, false)).toBe(false);
  });

  it("stops retrying a failed export once the clip is older than the backfill window", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    const recent = new Date(now - 60 * 60 * 1000);
    const old = new Date(now - MISSING_EXPORT_BACKFILL_MAX_AGE_MS - 60_000);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: "error", createdAt: recent }, true, false, now)).toBe(true);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: "error", createdAt: old }, true, false, now)).toBe(false);
    expect(shouldRetryMissingClipExport({ ...clip, exportStatus: null, createdAt: old }, true, false, now)).toBe(false);
  });
});

describe("POST /api/user-clips", () => {
  it("returns 401 when not authenticated", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(null);

    const res = await request(app).post("/api/user-clips").send(SAMPLE_CLIP_BODY);

    expect(res.status).toBe(401);
  });

  it("creates a clip owned by the authenticated user", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send(SAMPLE_CLIP_BODY);

    expect(res.status).toBe(201);
    expect(res.body.userId).toBe(userAId);
    expect(res.body.videoId).toBe(SAMPLE_CLIP_BODY.videoId);
    expect(res.body.title).toBe(SAMPLE_CLIP_BODY.title);
    expect(typeof res.body.id).toBe("number");
    const [row] = await db.select({ sourceRecordingId: userClipsTable.sourceRecordingId })
      .from(userClipsTable).where(eq(userClipsTable.id, res.body.id));
    expect(row.sourceRecordingId).toBe(recordingId);
  });

  it("stores the supplied recording when the source video matches exactly", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, recordingId });

    expect(res.status).toBe(201);
    const [row] = await db.select({ sourceRecordingId: userClipsTable.sourceRecordingId })
      .from(userClipsTable).where(eq(userClipsTable.id, res.body.id));
    expect(row.sourceRecordingId).toBe(recordingId);
  });

  it("keeps streamless clip playback direct from H.264", async () => {
    const streamlessVideoId = "123e4567-e89b-12d3-a456-426614174000";
    const requests: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      if (url.endsWith("/h264.m3u8")) return new Response("#EXTM3U\n#EXT-X-ENDLIST", { status: 200 });
      return new Response("not found", { status: 404 });
    });
    try {
      const [clip] = await db.insert(userClipsTable).values({
        userId: userAId,
        videoId: streamlessVideoId,
        title: "Storage highlight",
        startTime: "0.1",
        endTime: "0.2",
        cropPath: [],
        visibility: "private",
        aspectRatio: "16:9",
        sourceRecordingId: storageRecordingId,
      }).returning({ id: userClipsTable.id, sourceRecordingId: userClipsTable.sourceRecordingId });
      expect(clip.sourceRecordingId).toBe(storageRecordingId);

      mockedGetLocalUserId.mockResolvedValueOnce(userAId);
      const clips = await request(app).get("/api/user-clips").expect(200);
      const listed = clips.body.find((candidate: { id: number }) => candidate.id === clip.id);
      expect(listed.playbackUrl).toMatch(/\/vod\/123e4567-e89b-12d3-a456-426614174000\/h264\.m3u8$/);
      expect(listed.exportStatus).toBeNull();
      expect(listed.exportedUrl).toBeNull();

      mockedGetLocalUserId.mockResolvedValueOnce(userAId);
      const shareLink = await request(app)
        .get(`/api/user-clips/${clip.id}/share-link`)
        .expect(200);
      expect(shareLink.body.shareUrl).toContain(`/s/${clip.id}/`);
      expect(shareLink.body.ready).toBe(false);

      // Counting a share needs a signed-in person who can see the clip.
      mockedGetLocalUserId.mockResolvedValueOnce(userAId);
      const shareCount = await request(app)
        .post(`/api/user-clips/${clip.id}/share`)
        .expect(200);
      expect(shareCount.body).toMatchObject({ ok: true, shareCount: 1 });

      expect(requests.some((url) => url.includes("video.bunnycdn.com"))).toBe(false);
      expect(requests.filter((url) => url.endsWith(".m3u8")).map((url) => url.slice(url.lastIndexOf("/") + 1))).toEqual(["h264.m3u8"]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("leaves the source unset when an inferred video matches multiple recordings", async () => {
    const [duplicate] = await db.insert(recordingsTable).values({
      fieldId,
      court: "2",
      date: "2026-09-22",
      timeSlot: "12:00",
      duration: "00:30:00",
      videoUrl: "https://cdn.test/test-video-abc123/playlist.m3u8",
      isVisible: true,
    }).returning({ id: recordingsTable.id });
    duplicateRecordingId = duplicate.id;
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app).post("/api/user-clips").send(SAMPLE_CLIP_BODY);

    expect(res.status).toBe(201);
    const [row] = await db.select({ sourceRecordingId: userClipsTable.sourceRecordingId })
      .from(userClipsTable).where(eq(userClipsTable.id, res.body.id));
    expect(row.sourceRecordingId).toBeNull();
    await db.delete(recordingsTable).where(eq(recordingsTable.id, duplicate.id));
    duplicateRecordingId = null;
  });

  it("rejects a recording ID that points to another video", async () => {
    const [otherRecording] = await db.insert(recordingsTable).values({
      fieldId,
      court: "2",
      date: "2026-09-21",
      timeSlot: "13:00",
      duration: "00:30:00",
      videoUrl: "https://cdn.test/another-video-abc123/playlist.m3u8",
      isVisible: true,
    }).returning({ id: recordingsTable.id });
    mismatchRecordingId = otherRecording.id;
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, recordingId: otherRecording.id });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("recordingId does not match videoId");
    await db.delete(recordingsTable).where(eq(recordingsTable.id, otherRecording.id));
    mismatchRecordingId = null;
  });

  it("round-trips startTime and endTime as numeric fractions", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, startTime: 0.123456, endTime: 99.999999 });

    expect(res.status).toBe(201);
    expect(res.body.startTime).toBeCloseTo(0.123456, 5);
    expect(res.body.endTime).toBeCloseTo(99.999999, 5);
  });

  it("ignores userId in the request body and uses the session user", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, userId: userBId });

    expect(res.status).toBe(201);
    expect(res.body.userId).toBe(userAId);
  });

  it("creates an owner-share clip from the server-resolved footage request", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({
        ...SAMPLE_CLIP_BODY,
        videoId: "client-supplied-video-must-be-ignored",
        ownerShareToken: OWNER_SHARE_TOKEN,
      });

    expect(res.status).toBe(201);
    expect(res.body.videoId).toBe(`owner-video-${TEST_TAG}`);
    expect(res.body.footageRequestId).toBe(ownerRequestIds[0]);

    const [row] = await db
      .select({
        videoId: userClipsTable.videoId,
        footageRequestId: userClipsTable.footageRequestId,
      })
      .from(userClipsTable)
      .where(eq(userClipsTable.id, res.body.id));
    expect(row).toEqual({
      videoId: `owner-video-${TEST_TAG}`,
      footageRequestId: ownerRequestIds[0],
    });
  });

  it("creates an owner-share clip without a client-supplied videoId", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const { videoId: _videoId, ...ownerShareBody } = SAMPLE_CLIP_BODY;
    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...ownerShareBody, ownerShareToken: OWNER_SHARE_TOKEN });

    expect(res.status).toBe(201);
    expect(res.body.videoId).toBe(`owner-video-${TEST_TAG}`);
    expect(res.body.footageRequestId).toBe(ownerRequestIds[0]);
  });

  it.each([
    ["revoked", REVOKED_SHARE_TOKEN],
    ["expired", EXPIRED_SHARE_TOKEN],
  ])("returns 404 for a %s owner share", async (_label, ownerShareToken) => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, ownerShareToken });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("This link is no longer available");
  });

  it("returns 401 for an owner-share clip when signed out", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(null);

    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, ownerShareToken: OWNER_SHARE_TOKEN });

    expect(res.status).toBe(401);
  });
});

describe("clip export window and source selection", () => {
  it("clamps out-of-range stored fractions before calculating the buffer window", () => {
    expect(normalizeExportWindow(0.25, 99.999999, 100)).toEqual({
      startSec: 25,
      endSec: 100,
      clipDuration: 75,
    });
  });

  it("keeps a near-end selection ordered and within the recording", () => {
    expect(normalizeExportWindow(0.99, 1.2, 100)).toEqual({
      startSec: 99,
      endSec: 100,
      clipDuration: 1,
    });
  });

  it("rejects a selection whose start is already past the recording", () => {
    expect(normalizeExportWindow(1.2, 2, 100)).toEqual({
      startSec: 100,
      endSec: 100,
      clipDuration: 0,
    });
  });

  it("rejects a zero-length selection", () => {
    expect(normalizeExportWindow(0.5, 0.5, 100)).toEqual({
      startSec: 50,
      endSec: 50,
      clipDuration: 0,
    });
  });

  it("caps the buffered request at the remaining source duration", () => {
    expect(getBufferedWindow({
      startSec: 95,
      clipDuration: 10,
      totalDuration: 100,
    })).toEqual({
      availableDuration: 5,
      requestedWindow: 5,
    });
    expect(getBufferedWindow({
      startSec: 10,
      clipDuration: 10,
      totalDuration: 100,
    })).toEqual({
      availableDuration: 90,
      requestedWindow: 17,
    });
  });

  // Source-rendition pinning moved to lib/exportSource.ts and is covered in
  // depth by src/lib/exportSource.test.ts, which drives it with the real master
  // playlists recorded from library 694315. The cases below only assert the
  // contract this module depends on: a resolution-matched variant, and a throw
  // rather than a fallback.
  const MASTER_TWO_RUNGS = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=7749701,CODECS="avc1.640020",RESOLUTION=1920x540',
    "1080p/video.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=27036736,CODECS="avc1.640032",RESOLUTION=3840x1080',
    "2160p/video.m3u8",
    "",
  ].join("\n");

  function mockCdn(routes: Record<string, { status?: number; body: string }>) {
    return vi.spyOn(globalThis, "fetch").mockImplementation((async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      for (const [suffix, r] of Object.entries(routes)) {
        if (url.endsWith(suffix)) return new Response(r.body, { status: r.status ?? 200 });
      }
      return new Response("not found", { status: 404 });
    }) as any);
  }

  it("resolves the variant that declares 3840x1080, not the first one listed", async () => {
    const fetchSpy = mockCdn({
      "/playlist.m3u8": { body: MASTER_TWO_RUNGS },
      "/2160p/video.m3u8": { body: "#EXTM3U\n#EXT-X-TARGETDURATION:4\n" },
    });
    try {
      const source = await selectExportSource({
        videoId: "video-id",
        hasMP4Fallback: false,
        availableResolutions: "1080p,2160p",
        referer: "https://cdn.example/",
      });
      expect(source.url).toContain("/video-id/2160p/video.m3u8");
      expect([source.width, source.height]).toEqual([3840, 1080]);
      expect(source.path).toBe("resolution-matched HLS variant");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("throws rather than falling back to the master playlist", async () => {
    const fetchSpy = mockCdn({ "/playlist.m3u8": { body: MASTER_TWO_RUNGS } });
    try {
      await expect(
        selectExportSource({
          videoId: "video-id",
          hasMP4Fallback: false,
          availableResolutions: "1080p,2160p",
          referer: "https://cdn.example/",
        }),
      ).rejects.toBeInstanceOf(ExportSourceUnavailableError);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("GET /api/user-clips", () => {
  it("returns 401 when not authenticated", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(null);

    const res = await request(app).get("/api/user-clips");

    expect(res.status).toBe(401);
  });

  it("returns only clips belonging to the authenticated user", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    await request(app).post("/api/user-clips").send({ ...SAMPLE_CLIP_BODY, title: "Clip A" });

    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    await request(app).post("/api/user-clips").send({ ...SAMPLE_CLIP_BODY, title: "Clip B" });

    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const res = await request(app).get("/api/user-clips");

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const allBelongToA = res.body.every((c: { userId: number }) => c.userId === userAId);
    expect(allBelongToA).toBe(true);
    const hasClipB = res.body.some((c: { title: string }) => c.title === "Clip B");
    expect(hasClipB).toBe(false);
  });

  it("returns an empty array for a new user with no clips", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    const cleanupRes = await request(app).get("/api/user-clips");

    await Promise.all(
      cleanupRes.body
        .filter((c: { userId: number }) => c.userId === userBId)
        .map((c: { id: number }) => {
          mockedGetLocalUserId.mockResolvedValueOnce(userBId);
          return request(app).delete(`/api/user-clips/${c.id}`);
        })
    );

    const [freshUser] = await db
      .insert(usersTable)
      .values({
        name: "Empty User",
        email: `empty_${TEST_TAG}@test.local`,
        isGuest: false,
        profileComplete: false,
      })
      .returning({ id: usersTable.id });

    mockedGetLocalUserId.mockResolvedValueOnce(freshUser.id);
    const res = await request(app).get("/api/user-clips");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);

    await db.delete(usersTable).where(eq(usersTable.id, freshUser.id));
  });
});

describe("DELETE /api/user-clips/:id", () => {
  it("returns 401 when not authenticated", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const createRes = await request(app).post("/api/user-clips").send(SAMPLE_CLIP_BODY);
    const clipId: number = createRes.body.id;

    mockedGetLocalUserId.mockResolvedValueOnce(null);
    const res = await request(app).delete(`/api/user-clips/${clipId}`);

    expect(res.status).toBe(401);

    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    await request(app).delete(`/api/user-clips/${clipId}`);
  });

  it("returns 403 when a different user tries to delete", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const createRes = await request(app).post("/api/user-clips").send(SAMPLE_CLIP_BODY);
    const clipId: number = createRes.body.id;

    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    const res = await request(app).delete(`/api/user-clips/${clipId}`);

    expect(res.status).toBe(403);

    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    await request(app).delete(`/api/user-clips/${clipId}`);
  });

  it("allows the owner to delete their own clip", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const createRes = await request(app).post("/api/user-clips").send(SAMPLE_CLIP_BODY);
    const clipId: number = createRes.body.id;

    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const res = await request(app).delete(`/api/user-clips/${clipId}`);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const [event] = await db.select().from(userClipAuditEventsTable)
      .where(eq(userClipAuditEventsTable.clipId, clipId));
    expect(event).toMatchObject({
      clipOwnerId: userAId,
      actorUserId: userAId,
      actorRole: "owner",
      action: "deleted",
    });
    await db.delete(userClipAuditEventsTable).where(eq(userClipAuditEventsTable.clipId, clipId));
  });

  it("returns 404 for a clip that does not exist", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const res = await request(app).delete(`/api/user-clips/999999999`);

    expect(res.status).toBe(404);
  });
});

describe("clip length limit on POST /api/user-clips", () => {
  const longVideoId = `long-video-${TEST_TAG}`;
  let longRecordingId: number;

  beforeAll(async () => {
    const [recording] = await db.insert(recordingsTable).values({
      fieldId,
      court: "1",
      date: "2026-09-21",
      timeSlot: "12:00",
      duration: "02:00:00",
      videoUrl: `https://cdn.test/${longVideoId}/playlist.m3u8`,
      isVisible: true,
    }).returning({ id: recordingsTable.id });
    longRecordingId = recording.id;
  });

  afterAll(async () => {
    await db.delete(userClipsTable).where(eq(userClipsTable.videoId, longVideoId));
    if (longRecordingId) await db.delete(recordingsTable).where(eq(recordingsTable.id, longRecordingId));
  });

  it("refuses a selection longer than the export's 1800 s limit, before saving it", async () => {
    // Half of a two-hour recording is 3600 s.
    const before = await db.select({ id: userClipsTable.id }).from(userClipsTable).where(eq(userClipsTable.userId, userAId));
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const res = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, videoId: longVideoId, recordingId: longRecordingId, startTime: 0, endTime: 0.5 });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("clip_too_long");
    expect(res.body.maxDurationSeconds).toBe(1800);
    const after = await db.select({ id: userClipsTable.id }).from(userClipsTable).where(eq(userClipsTable.userId, userAId));
    expect(after).toHaveLength(before.length);
  });

  it("still saves 600–1800 s selections, which have always exported", async () => {
    // 0.1–0.3 of two hours is 1440 s; half of the 30-minute fixture is 900 s.
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const atLimit = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, videoId: longVideoId, recordingId: longRecordingId, startTime: 0.1, endTime: 0.3 });
    expect(atLimit.status).toBe(201);

    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    const fifteenMinutes = await request(app)
      .post("/api/user-clips")
      .send({ ...SAMPLE_CLIP_BODY, recordingId, startTime: 0, endTime: 0.5 });
    expect(fifteenMinutes.status).toBe(201);
  });
});

describe("POST /api/user-clips/:id/view and /share", () => {
  let publicClipId: number;
  let privateClipId: number;

  async function counts(id: number) {
    const [row] = await db.select({ viewCount: userClipsTable.viewCount, shareCount: userClipsTable.shareCount })
      .from(userClipsTable).where(eq(userClipsTable.id, id));
    return row;
  }

  beforeAll(async () => {
    const rows = await db.insert(userClipsTable).values([
      { userId: userAId, videoId: SAMPLE_CLIP_BODY.videoId, title: "Public", startTime: "0.1", endTime: "0.2", visibility: "public" },
      { userId: userAId, videoId: SAMPLE_CLIP_BODY.videoId, title: "Private", startTime: "0.1", endTime: "0.2", visibility: "private" },
    ]).returning({ id: userClipsTable.id });
    [publicClipId, privateClipId] = rows.map((row) => row.id);
  });

  beforeEach(() => {
    resetClipEngagementCounting();
  });

  it("refuses a share from a signed-out caller", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(null);
    const res = await request(app).post(`/api/user-clips/${publicClipId}/share`);
    expect(res.status).toBe(401);
    expect((await counts(publicClipId)).shareCount).toBe(0);
  });

  it("refuses a share or a view of a clip the caller cannot see", async () => {
    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    expect((await request(app).post(`/api/user-clips/${privateClipId}/share`)).status).toBe(404);
    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    expect((await request(app).post(`/api/user-clips/${privateClipId}/view`).send({ secondsWatched: 10 })).status).toBe(404);
    mockedGetLocalUserId.mockResolvedValueOnce(null);
    expect((await request(app).post(`/api/user-clips/${privateClipId}/view`).send({ secondsWatched: 10 })).status).toBe(404);
    expect(await counts(privateClipId)).toEqual({ viewCount: 0, shareCount: 0 });
  });

  it("counts one share per person per clip in an hour", async () => {
    for (let i = 0; i < 3; i += 1) {
      mockedGetLocalUserId.mockResolvedValueOnce(userBId);
      const res = await request(app).post(`/api/user-clips/${publicClipId}/share`);
      expect(res.status).toBe(200);
      expect(res.body.shareCount).toBe(1);
    }
    // The owner sharing their own private clip still counts.
    mockedGetLocalUserId.mockResolvedValueOnce(userAId);
    expect((await request(app).post(`/api/user-clips/${privateClipId}/share`)).status).toBe(200);
    expect((await counts(publicClipId)).shareCount).toBe(1);
    expect((await counts(privateClipId)).shareCount).toBe(1);
  });

  it("counts a signed-out view of a public clip once per address", async () => {
    for (let i = 0; i < 3; i += 1) {
      mockedGetLocalUserId.mockResolvedValueOnce(null);
      const res = await request(app).post(`/api/user-clips/${publicClipId}/view`)
        .set("X-Forwarded-For", "203.0.113.7").send({ secondsWatched: 10 });
      expect(res.status).toBe(200);
    }
    expect((await counts(publicClipId)).viewCount).toBe(1);

    mockedGetLocalUserId.mockResolvedValueOnce(null);
    await request(app).post(`/api/user-clips/${publicClipId}/view`)
      .set("X-Forwarded-For", "198.51.100.9").send({ secondsWatched: 10 });
    mockedGetLocalUserId.mockResolvedValueOnce(userBId);
    await request(app).post(`/api/user-clips/${publicClipId}/view`).send({ secondsWatched: 10 });
    expect((await counts(publicClipId)).viewCount).toBe(3);
  });
});
