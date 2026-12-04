/**
 * An export longer than the export's hard limit (MAX_CLIP_SECONDS, 1800 s) is refused
 * before any footage is buffered, is not handed on, and is not retried by the
 * missing-export backfill.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, userClipsTable, usersTable } from "@workspace/db";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(),
  getLocalUserRecord: vi.fn(),
  unauthenticatedResponse: vi.fn(),
}));

vi.mock("../lib/bunny", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/bunny")>()),
  isBunnyConfigured: () => true,
  isBunnyStorageConfigured: () => true,
  getBunnyVideoInfo: vi.fn(async () => ({ duration: 3600, hasMP4Fallback: true, availableResolutions: "1080p" })),
}));

vi.mock("../lib/clipExportSource", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/clipExportSource")>()),
  waitForCamera4kSource: vi.fn(async () => ({
    kind: "camera-4k" as const,
    url: "https://source.test/long.m3u8",
    playlist: "#EXTM3U\n#EXTINF:3600,\nsegment.m4s\n",
    path: "camera-original-4k HLS" as const,
    duration: 3600,
    renditionLabel: null,
  })),
}));

vi.mock("../lib/ffmpegExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ffmpegExport")>()),
  bufferCameraHlsClip: vi.fn(async () => { throw new Error("buffering must not start"); }),
  bufferRemoteClip: vi.fn(async () => { throw new Error("buffering must not start"); }),
  renderClip: vi.fn(async () => { throw new Error("rendering must not start"); }),
}));

import { bufferCameraHlsClip, bufferRemoteClip, renderClip } from "../lib/ffmpegExport";
import { queueMissingClipExportIfEligible, queueUserClipExport } from "./userClips";

const TAG = `clip_len_${Date.now()}`;
let userId: number;
let clipId: number;

beforeAll(async () => {
  const [user] = await db.insert(usersTable).values({
    name: `Length limit ${TAG}`,
    email: `${TAG}@test.local`,
    isGuest: false,
  }).returning({ id: usersTable.id });
  userId = user.id;
  // Three quarters of a one-hour recording: 2700 s, over the 1800 s export limit.
  const [clip] = await db.insert(userClipsTable).values({
    userId,
    videoId: "12345678-1234-4234-8234-123456789abc",
    title: `Whole half ${TAG}`,
    startTime: "0",
    endTime: "0.75",
  }).returning({ id: userClipsTable.id });
  clipId = clip.id;
});

afterAll(async () => {
  if (clipId) await db.delete(userClipsTable).where(eq(userClipsTable.id, clipId));
  if (userId) await db.delete(usersTable).where(eq(usersTable.id, userId));
});

async function exportStatus(): Promise<string | null> {
  const [row] = await db.select({ exportStatus: userClipsTable.exportStatus }).from(userClipsTable)
    .where(eq(userClipsTable.id, clipId));
  return row?.exportStatus ?? null;
}

describe("clip length limit in the export", () => {
  it("fails an over-long clip before buffering, and the backfill leaves it alone", async () => {
    const [clip] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
    expect(await queueUserClipExport(clip)).toBe("pending");

    const deadline = Date.now() + 30_000;
    while (await exportStatus() === "pending" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await exportStatus()).toBe("error");
    expect(bufferCameraHlsClip).not.toHaveBeenCalled();
    expect(bufferRemoteClip).not.toHaveBeenCalled();
    expect(renderClip).not.toHaveBeenCalled();

    const [failed] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
    expect(await queueMissingClipExportIfEligible(failed)).toBe(false);
    expect(await exportStatus()).toBe("error");
  });
});
