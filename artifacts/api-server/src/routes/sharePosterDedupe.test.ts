import { describe, expect, it, vi } from "vitest";

process.env.CLIP_SHARE_URL_SECRET = process.env.CLIP_SHARE_URL_SECRET || "share-secret";

const generatePosterFrame = vi.fn();
const uploadBufferToBunnyStorage = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock("../lib/posterFrame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/posterFrame")>()),
  probeDuration: vi.fn(async () => 6),
  generatePosterFrame: (...args: unknown[]) => generatePosterFrame(...args),
}));

vi.mock("../lib/bunny", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/bunny")>()),
  isBunnyStorageConfigured: () => true,
  uploadBufferToBunnyStorage: (...args: unknown[]) => uploadBufferToBunnyStorage(...args),
}));

const { ensureClipPoster } = await import("./share");

function clipRow(id: number) {
  return {
    id,
    posterPath: null,
    exportedUrl: "https://fake-cdn.b-cdn.net/clips/poster-dedupe.mp4",
    aspectRatio: "16:9",
  } as unknown as Parameters<typeof ensureClipPoster>[0];
}

describe("ensureClipPoster", () => {
  it("starts one poster render per clip however many shares arrive at once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    generatePosterFrame.mockReset().mockImplementation(async () => {
      await gate;
      return { buffer: Buffer.from("jpeg"), atSec: 1, degraded: false };
    });
    uploadBufferToBunnyStorage.mockClear();

    // An id no real clip has: the final row update touches nothing.
    const clip = clipRow(2_000_000_001);
    const calls = Array.from({ length: 5 }, () => ensureClipPoster(clip));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const paths = await Promise.all(calls);

    expect(generatePosterFrame).toHaveBeenCalledTimes(1);
    expect(uploadBufferToBunnyStorage).toHaveBeenCalledTimes(1);
    expect(new Set(paths).size).toBe(1);
    expect(paths[0]).toMatch(/2000000001/);
  });

  it("renders again after a finished attempt, and keeps different clips apart", async () => {
    generatePosterFrame.mockReset().mockResolvedValue({ buffer: Buffer.from("jpeg"), atSec: 1, degraded: false });

    await Promise.all([ensureClipPoster(clipRow(2_000_000_002)), ensureClipPoster(clipRow(2_000_000_003))]);
    expect(generatePosterFrame).toHaveBeenCalledTimes(2);

    // The first attempt has settled, so a later share with a still-posterless row tries again.
    await ensureClipPoster(clipRow(2_000_000_002));
    expect(generatePosterFrame).toHaveBeenCalledTimes(3);
  });
});
