import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chooseRecordingPlaybackSource,
  clearLegacyStorageFallbackKeys,
  isStorageMirrorPlaylistAvailable,
  resetStorageMirrorCachesForTests,
  StorageFallbackRecovery,
  storageMirrorCandidateForUrl,
} from "./recordingPlayback";

const VIDEO_ID = "40b7b9ce-5c18-49b3-97d5-c6583c419a74";

function fakeVideo() {
  const video = new EventTarget() as EventTarget & {
    currentTime: number;
    paused: boolean;
    seeking: boolean;
    playbackRate: number;
    duration: number;
    src: string;
    currentSrc: string;
    load: () => void;
    play: () => Promise<void>;
    pause: () => void;
  };
  video.currentTime = 638.4;
  video.paused = false;
  video.seeking = false;
  video.playbackRate = 1.5;
  video.duration = 1200;
  video.src = "https://replayjo.b-cdn.net/vod/x/play.m3u8";
  video.currentSrc = video.src;
  video.load = vi.fn();
  video.play = vi.fn().mockResolvedValue(undefined);
  video.pause = vi.fn();
  return video;
}

afterEach(() => {
  vi.useRealTimers();
  resetStorageMirrorCachesForTests();
  vi.restoreAllMocks();
});

describe("Storage-only recording playback", () => {
  it("derives the play master from a Bunny Stream recording URL", () => {
    expect(storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`))
      .toEqual({
        key: `recording:${VIDEO_ID}`,
        videoId: VIDEO_ID,
        url: `https://replayjo.b-cdn.net/vod/${VIDEO_ID}/play.m3u8`,
      });
  });

  it("uses the play master for existing Storage renditions and owner-share links", () => {
    expect(storageMirrorCandidateForUrl(`https://replayjo.b-cdn.net/vod/${VIDEO_ID}/4k.m3u8`)?.url)
      .toBe(`https://replayjo.b-cdn.net/vod/${VIDEO_ID}/play.m3u8`);
    expect(storageMirrorCandidateForUrl(`/w/${VIDEO_ID}/4k.m3u8`)?.url)
      .toBe(`/w/${VIDEO_ID}/manifest.m3u8`);
  });

  it("does not treat live playlists or unrelated share tokens as recordings", () => {
    expect(storageMirrorCandidateForUrl("https://replayjo.b-cdn.net/var/cam1/live/index.m3u8")).toBeNull();
    expect(storageMirrorCandidateForUrl("/w/not-a-share-token/manifest.m3u8")).toBeNull();
  });

  it("plays Storage only when the play master is available", () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    expect(chooseRecordingPlaybackSource({ candidate, playlistAvailable: true }))
      .toEqual({ url: candidate.url, source: "storage" });
    expect(chooseRecordingPlaybackSource({ candidate, playlistAvailable: false }))
      .toEqual({ url: "", source: "unavailable" });
    expect(chooseRecordingPlaybackSource({ candidate: null, playlistAvailable: false }))
      .toEqual({ url: "", source: "unavailable" });
  });

  it("checks play.m3u8 once per recording and caches a missing playlist", async () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(false);
    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(candidate.url, expect.objectContaining({ method: "HEAD" }));
  });

  it("uses same-origin credentials when a share playlist redirects to the Storage CDN", async () => {
    const candidate = storageMirrorCandidateForUrl(`/w/${"a".repeat(32)}/manifest.m3u8`)!;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(new Response(null, { status: 206 }));

    await expect(isStorageMirrorPlaylistAvailable(candidate, fetcher as typeof fetch)).resolves.toBe(true);

    expect(fetcher).toHaveBeenNthCalledWith(1, candidate.url, expect.objectContaining({
      method: "HEAD",
      credentials: "same-origin",
      redirect: "follow",
    }));
    expect(fetcher).toHaveBeenNthCalledWith(2, candidate.url, expect.objectContaining({
      method: "GET",
      credentials: "same-origin",
      redirect: "follow",
    }));
  });

  it("recovers, swaps audio and recovers, then reloads Storage at the same time", () => {
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const video = fakeVideo();
    const recover = vi.fn();
    const swapAudio = vi.fn();
    const reload = vi.fn();
    const recovery = new StorageFallbackRecovery(video, candidate);
    recovery.setRecoveryCallback(recover, swapAudio, reload);

    recovery.handleFatal({ details: "bufferAppendError" });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(swapAudio).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    video.currentTime = 641.2;
    recovery.handleFatal({ details: "bufferAppendError", second: true });
    expect(swapAudio).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();

    recovery.handleFatal({ details: "bufferAppendError", third: true });
    expect(reload).toHaveBeenCalledWith({
      currentTime: 641.2,
      paused: false,
      playbackRate: 1.5,
    });
    recovery.dispose();
  });

  it("gives up once when a fatal error follows the last step, so the player can show Retry", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const video = fakeVideo();
    const recover = vi.fn();
    const reload = vi.fn();
    const giveUp = vi.fn();
    const recovery = new StorageFallbackRecovery(video, candidate, giveUp);
    recovery.setRecoveryCallback(recover, undefined, reload);

    recovery.handleFatal({ details: "fragLoadError", code: 404 });
    recovery.handleFatal({ details: "fragLoadError", code: 404 });
    recovery.handleFatal({ details: "fragLoadError", code: 404 });
    expect(reload).toHaveBeenCalledOnce();
    expect(giveUp).not.toHaveBeenCalled();

    recovery.handleFatal({ details: "manifestLoadError", code: 404 });
    expect(giveUp).toHaveBeenCalledOnce();
    expect(giveUp).toHaveBeenCalledWith({ details: "manifestLoadError", code: 404 });
    recovery.handleFatal({ details: "manifestLoadError", code: 404 });
    expect(giveUp).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    recovery.dispose();
  });

  it("starts the recovery over, not giving up, once playback moves again", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const video = fakeVideo();
    const recover = vi.fn();
    const reload = vi.fn();
    const giveUp = vi.fn();
    const recovery = new StorageFallbackRecovery(video, candidate, giveUp);
    recovery.setRecoveryCallback(recover, undefined, reload);
    recovery.handleFatal({});
    recovery.handleFatal({});
    recovery.handleFatal({});
    video.currentTime += 5;
    video.dispatchEvent(new Event("timeupdate"));
    recovery.handleFatal({});
    expect(giveUp).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(3);
    recovery.dispose();
  });

  it("clears legacy session-only Stream fallback markers", () => {
    const storage = {
      length: 2,
      key: vi.fn((index: number) => ["replay.storage-fallback:old", "other"][index] ?? null),
      removeItem: vi.fn(),
    } as unknown as Storage;
    clearLegacyStorageFallbackKeys(storage);
    expect(storage.removeItem).toHaveBeenCalledWith("replay.storage-fallback:old");
    expect(storage.removeItem).not.toHaveBeenCalledWith("other");
  });

  it("skips two seconds after six seconds stuck while playing", () => {
    vi.useFakeTimers();
    const candidate = storageMirrorCandidateForUrl(`https://vz-abc.b-cdn.net/${VIDEO_ID}/playlist.m3u8`)!;
    const video = fakeVideo();
    const recovery = new StorageFallbackRecovery(video, candidate);
    vi.advanceTimersByTime(6_000);
    expect(video.currentTime).toBe(640.4);
    recovery.dispose();
  });
});
