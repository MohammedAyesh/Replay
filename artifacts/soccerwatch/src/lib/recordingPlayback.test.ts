import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chooseRecordingPlaybackSource,
  isStorageMirrorPlaylistAvailable,
  markStorageMirrorPlaybackFailed,
  resetStorageMirrorCachesForTests,
  storageMirrorCandidateForUrl,
  supportsHevcPlayback,
} from "./recordingPlayback";

const VIDEO_ID = "40b7b9ce-5c18-49b3-97d5-c6583c419a74";

afterEach(() => {
  resetStorageMirrorCachesForTests();
  vi.restoreAllMocks();
});

describe("recording Storage mirror playback", () => {
  it("derives the Storage original from a Bunny Stream recording URL", () => {
    expect(storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`))
      .toEqual({
        key: `recording:${VIDEO_ID}`,
        videoId: VIDEO_ID,
        url: `https://replayjo.b-cdn.net/vod/${VIDEO_ID}/4k.m3u8`,
      });
  });

  it("uses the token-checked Storage route for a full owner-share URL", () => {
    expect(storageMirrorCandidateForUrl(`/w/${VIDEO_ID}/manifest.m3u8`))
      .toEqual({
        key: `owner-share:${VIDEO_ID}`,
        videoId: null,
        url: `/w/${VIDEO_ID}/4k.m3u8`,
      });
  });

  it("does not treat live or already-Storage playlists as Stream recordings", () => {
    expect(storageMirrorCandidateForUrl("https://replayjo.b-cdn.net/var/cam1/live/index.m3u8")).toBeNull();
    expect(storageMirrorCandidateForUrl(`https://replayjo.b-cdn.net/vod/${VIDEO_ID}/4k.m3u8`)).toBeNull();
    expect(storageMirrorCandidateForUrl("/w/s-0123456789abcdef0123456789abcdef/manifest.m3u8")).toBeNull();
  });

  it("accepts HEVC through MSE or Safari native HLS, but not generic HLS alone", () => {
    expect(supportsHevcPlayback(
      { canPlayType: () => "" },
      { isTypeSupported: (type) => type.includes("hvc1.") },
    )).toBe(true);
    expect(supportsHevcPlayback(
      { canPlayType: (type) => type.includes("hvc1.") ? "probably" : type === "application/vnd.apple.mpegurl" ? "maybe" : "" },
      null,
    )).toBe(true);
    expect(supportsHevcPlayback(
      { canPlayType: (type) => type === "application/vnd.apple.mpegurl" ? "maybe" : "" },
      null,
    )).toBe(false);
  });

  it("chooses Storage only when HEVC is supported and its playlist exists", () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const stream = `https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`;
    expect(chooseRecordingPlaybackSource({
      originalUrl: stream,
      candidate,
      hevcSupported: true,
      playlistAvailable: true,
    })).toEqual({ url: candidate.url, source: "storage" });
    expect(chooseRecordingPlaybackSource({
      originalUrl: stream,
      candidate,
      hevcSupported: false,
      playlistAvailable: true,
    })).toEqual({ url: stream, source: "stream" });
    expect(chooseRecordingPlaybackSource({
      originalUrl: stream,
      candidate,
      hevcSupported: true,
      playlistAvailable: false,
    })).toEqual({ url: stream, source: "stream" });
  });

  it("checks the playlist once per recording and remembers runtime failures", async () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(true);
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(candidate.url, expect.objectContaining({ method: "HEAD", credentials: "omit" }));

    markStorageMirrorPlaybackFailed(candidate);
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("caches a missing playlist and falls back to the Stream URL", async () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const stream = `https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`;
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    const available = await isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch);
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(false);
    expect(available).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(chooseRecordingPlaybackSource({
      originalUrl: stream,
      candidate,
      hevcSupported: true,
      playlistAvailable: available,
    })).toEqual({ url: stream, source: "stream" });
  });
});
