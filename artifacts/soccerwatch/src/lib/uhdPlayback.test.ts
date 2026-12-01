import { describe, expect, it } from "vitest";
import {
  createUhdStallGuard,
  isStreamlessStorageUrl,
  readUhdPlaybackPreference,
  storagePlaybackUrlForSource,
  uhdPlaybackUrlForGuid,
  uhdPlaybackUrlForSource,
  UHD_PLAYBACK_PREFERENCE_KEY,
  writeUhdPlaybackPreference,
} from "./uhdPlayback";

describe("Storage-only recording playback URLs", () => {
  it("uses the play master playlist for full recordings and owner shares", () => {
    const guid = "123e4567-e89b-12d3-a456-426614174000";
    const master = `https://replayjo.b-cdn.net/vod/${guid}/play.m3u8`;
    expect(uhdPlaybackUrlForGuid(guid)).toBe(master);
    expect(storagePlaybackUrlForSource({ kind: "bunny", videoId: guid }, "h264")).toBe(master);
    expect(uhdPlaybackUrlForSource({ kind: "ownerShare", token: "a".repeat(32) }))
      .toBe(`/w/${"a".repeat(32)}/manifest.m3u8`);
    expect(uhdPlaybackUrlForGuid("live:camera-1")).toBeNull();
    expect(uhdPlaybackUrlForSource({ kind: "ownerShare", token: "bad-token" })).toBeNull();
  });

  it("recognizes Storage playback routes without classifying Bunny Stream routes as Storage", () => {
    const guid = "123e4567-e89b-12d3-a456-426614174000";
    expect(isStreamlessStorageUrl(`https://replayjo.b-cdn.net/vod/${guid}/play.m3u8`)).toBe(true);
    expect(isStreamlessStorageUrl(`/api/hls-proxy/manifest?url=https%3A%2F%2Freplayjo.b-cdn.net%2Fvod%2F${guid}%2Fplay.m3u8`)).toBe(true);
    expect(isStreamlessStorageUrl("/api/hls-proxy/manifest?url=https://vz-123.b-cdn.net/video/playlist.m3u8")).toBe(false);
  });

  it("keeps playback preferences readable for legacy admin controls", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
    expect(readUhdPlaybackPreference(storage)).toBe("4k");
    writeUhdPlaybackPreference("hd", storage);
    expect(values.get(UHD_PLAYBACK_PREFERENCE_KEY)).toBe("hd");
    expect(readUhdPlaybackPreference(storage)).toBe("hd");
  });
});

describe("legacy player stall guard", () => {
  it("detects repeated long stalls and can be disposed", () => {
    let now = 0;
    let timerId = 0;
    const timers = new Map<number, () => void>();
    const onRepeatedStall = () => { throw new Error("callback should not run after dispose"); };
    const guard = createUhdStallGuard({
      onRepeatedStall,
      now: () => now,
      setTimer: (callback) => {
        timerId += 1;
        timers.set(timerId, callback);
        return timerId;
      },
      clearTimer: (id) => { timers.delete(Number(id)); },
    });
    guard.dispose();
    guard.waiting();
    now = 10_000;
    for (const callback of timers.values()) callback();
    expect(timers.size).toBe(0);
  });
});
