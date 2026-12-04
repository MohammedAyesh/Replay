import { describe, expect, it } from "vitest";
import {
  absoluteUrl,
  analysisPhase,
  clipCropPath,
  clipWindowAround,
  clipWindowToFractions,
  formatClock,
  gameDurationSeconds,
  gamePhase,
  isGameBusy,
  libraryPollMs,
  metresTrust,
  nudgeClip,
  pitchState,
  pollMsFor,
  setClipEnd,
  shareActive,
  shareDaysLeft,
  stepIndex,
  storedClipSeconds,
  type GameStateInput,
} from "./kit-games";

const NOW = Date.parse("2026-12-04T18:00:00Z");
const base: GameStateInput = { status: "recording", startedAt: "2026-12-04T17:00:00Z", stoppedAt: null, endsAt: "2026-12-04T18:30:00Z", recordingId: null, videoId: null };

describe("gamePhase", () => {
  it("is recording until the planned end", () => {
    expect(gamePhase(base, NOW)).toBe("recording");
  });
  it("is getting the footage once stopped or past the end", () => {
    expect(gamePhase({ ...base, stoppedAt: "2026-12-04T17:50:00Z" }, NOW)).toBe("fetching");
    expect(gamePhase({ ...base, endsAt: "2026-12-04T17:59:00Z" }, NOW)).toBe("fetching");
  });
  it("is preparing when the footage is in but has no playable video yet", () => {
    expect(gamePhase({ ...base, status: "measuring" }, NOW)).toBe("preparing");
    expect(gamePhase({ ...base, status: "approved", recordingId: 4 }, NOW)).toBe("preparing");
  });
  it("is ready with a recording and a video, whatever the pitch review says", () => {
    for (const status of ["measuring", "measured", "needs_look", "approved"]) {
      expect(gamePhase({ ...base, status, recordingId: 4, videoId: "abc" }, NOW)).toBe("ready");
    }
  });
  it("maps the end states", () => {
    expect(gamePhase({ ...base, status: "setting_up" }, NOW)).toBe("not_started");
    expect(gamePhase({ ...base, status: "failed" }, NOW)).toBe("failed");
    expect(gamePhase({ ...base, status: "cancelled" }, NOW)).toBe("cancelled");
  });
});

describe("analysisPhase", () => {
  it("follows the analysis job", () => {
    expect(analysisPhase({ analyse: true, analysisStatus: "queued" })).toBe("queued");
    expect(analysisPhase({ analyse: true, analysisStatus: "claimed" })).toBe("queued");
    expect(analysisPhase({ analyse: true, analysisStatus: "running" })).toBe("running");
    expect(analysisPhase({ analyse: true, analysisStatus: "succeeded" })).toBe("done");
    expect(analysisPhase({ analyse: true, analysisStatus: "failed" })).toBe("failed");
    expect(analysisPhase({ analyse: true, analysisStatus: "cancelled" })).toBe("failed");
  });
  it("is off only when switched off, waiting otherwise (older servers send no flag)", () => {
    expect(analysisPhase({ analyse: false, analysisStatus: null })).toBe("off");
    expect(analysisPhase({ analyse: true, analysisStatus: null })).toBe("waiting");
    expect(analysisPhase({ analyse: undefined, analysisStatus: null })).toBe("waiting");
  });
  it("a job that exists wins over the flag (switched on later)", () => {
    expect(analysisPhase({ analyse: false, analysisStatus: "running" })).toBe("running");
  });
});

describe("polling", () => {
  it("is fast while the footage moves, slower while recording or analysing, idle otherwise", () => {
    expect(pollMsFor("fetching", "waiting", false)).toBe(2500);
    expect(pollMsFor("preparing", "off", false)).toBe(2500);
    expect(pollMsFor("recording", "waiting", false)).toBe(10_000);
    expect(pollMsFor("ready", "running", false)).toBe(10_000);
    expect(pollMsFor("ready", "done", false)).toBe(false);
    expect(pollMsFor("ready", "off", 20_000)).toBe(20_000);
    expect(pollMsFor("failed", "waiting", false)).toBe(false);
  });
  it("busy means something will still change by itself", () => {
    expect(isGameBusy("ready", "queued")).toBe(true);
    expect(isGameBusy("ready", "failed")).toBe(false);
    expect(isGameBusy("cancelled", "waiting")).toBe(false);
  });
  it("the library takes the fastest any game needs", () => {
    const ready = { ...base, status: "approved", recordingId: 1, videoId: "v", analyse: true, analysisStatus: "succeeded" };
    expect(libraryPollMs([], NOW)).toBe(20_000);
    expect(libraryPollMs([ready], NOW)).toBe(20_000);
    expect(libraryPollMs([ready, { ...ready, analysisStatus: "running" }], NOW)).toBe(10_000);
    expect(libraryPollMs([ready, { ...base, stoppedAt: "2026-12-04T17:50:00Z", analyse: true, analysisStatus: null }], NOW)).toBe(2500);
  });
});

describe("steps", () => {
  it("places each phase on the progress card", () => {
    expect(stepIndex("recording")).toBe(0);
    expect(stepIndex("fetching")).toBe(1);
    expect(stepIndex("preparing")).toBe(2);
    expect(stepIndex("ready")).toBe(3);
    expect(stepIndex("failed")).toBe(-1);
  });
});

describe("duration", () => {
  it("runs from start to stop, to the planned end, or to now", () => {
    expect(gameDurationSeconds({ ...base, stoppedAt: "2026-12-04T17:45:30Z" }, NOW)).toBe(2730);
    expect(gameDurationSeconds({ ...base, endsAt: "2026-12-04T17:30:00Z" }, NOW)).toBe(1800);
    expect(gameDurationSeconds(base, NOW)).toBe(3600);
    expect(gameDurationSeconds({ ...base, startedAt: null }, NOW)).toBeNull();
  });
  it("formats as a clock", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(42.9)).toBe("0:42");
    expect(formatClock(725)).toBe("12:05");
    expect(formatClock(5525)).toBe("1:32:05");
    expect(formatClock(null)).toBe("0:00");
    expect(formatClock(Number.NaN)).toBe("0:00");
  });
});

describe("clip window", () => {
  it("defaults to 8 s before and 4 s after the playhead", () => {
    expect(clipWindowAround(100, 600)).toEqual({ from: 92, to: 104 });
  });
  it("stays inside the game", () => {
    expect(clipWindowAround(3, 600)).toEqual({ from: 0, to: 7 });
    expect(clipWindowAround(599, 600)).toEqual({ from: 591, to: 600 });
    expect(clipWindowAround(0, 0.5)).toEqual({ from: 0, to: 0.5 });
  });
  it("nudges each end within 1 s to 3 min", () => {
    const w = { from: 92, to: 104 };
    expect(nudgeClip(w, "from", -1, 600)).toEqual({ from: 91, to: 104 });
    expect(nudgeClip(w, "from", 20, 600)).toEqual({ from: 103, to: 104 });
    expect(nudgeClip(w, "to", -20, 600)).toEqual({ from: 92, to: 93 });
    expect(nudgeClip(w, "to", 1000, 600)).toEqual({ from: 92, to: 272 });
    expect(nudgeClip({ from: 0, to: 5 }, "from", -3, 600)).toEqual({ from: 0, to: 5 });
    expect(nudgeClip({ from: 590, to: 599 }, "to", 5, 600)).toEqual({ from: 590, to: 600 });
  });
  it("sets an end to the playhead", () => {
    expect(setClipEnd({ from: 92, to: 104 }, "to", 110, 600)).toEqual({ from: 92, to: 110 });
    expect(setClipEnd({ from: 92, to: 104 }, "from", 120, 600)).toEqual({ from: 103, to: 104 });
  });
});

describe("clip times are fractions of the recording", () => {
  it("saves a window in seconds as 0..1 fractions of the real video length", () => {
    expect(clipWindowToFractions({ from: 60, to: 72 }, 600)).toEqual({ startTime: 0.1, endTime: 0.12 });
    expect(clipWindowToFractions({ from: 590, to: 610 }, 600)).toEqual({ startTime: 590 / 600, endTime: 1 });
  });
  it("refuses to save while the video length is unknown, or an empty window", () => {
    expect(clipWindowToFractions({ from: 60, to: 72 }, null)).toBeNull();
    expect(clipWindowToFractions({ from: 60, to: 72 }, 0)).toBeNull();
    expect(clipWindowToFractions({ from: 60, to: 72 }, Number.NaN)).toBeNull();
    expect(clipWindowToFractions({ from: 700, to: 712 }, 600)).toBeNull();
  });
  it("reads stored fractions back as seconds with the video length", () => {
    expect(storedClipSeconds(0.1, 0.12, 600)).toEqual({ from: 60, to: 72 });
    expect(storedClipSeconds(0.1, 0.12, null)).toBeNull();
  });
  it("reads clips saved in seconds before the fix as seconds", () => {
    expect(storedClipSeconds(92, 104, 600)).toEqual({ from: 92, to: 104 });
    expect(storedClipSeconds(92, 104, null)).toEqual({ from: 92, to: 104 });
  });
});

describe("clip crop", () => {
  it("panorama is the whole picture letterboxed into 16:9", () => {
    const [a, b] = clipCropPath("panorama", { from: 0, to: 10 }, null);
    expect(a).toEqual({ t: 0, x: 0, y: -0.5, w: 1, h: 2 });
    expect(b.t).toBe(1);
  });
  it("follow keeps a full-height 16:9 window on the camera path, inside the picture", () => {
    const path: [number, number, number][] = [[0, 0.1, 0.5], [10, 0.9, 0.5]];
    const frames = clipCropPath("follow", { from: 0, to: 10 }, path);
    expect(frames).toHaveLength(21);
    expect(frames[0]).toEqual({ t: 0, x: 0, y: 0, w: 0.5, h: 1 });
    expect(frames[10].x).toBeCloseTo(0.25, 4);
    expect(frames[20]).toEqual({ t: 1, x: 0.5, y: 0, w: 0.5, h: 1 });
  });
  it("follow without a path falls back to the whole picture, never a frozen crop", () => {
    expect(clipCropPath("follow", { from: 0, to: 10 }, null)[0].w).toBe(1);
    expect(clipCropPath("follow", { from: 0, to: 10 }, [])[0].w).toBe(1);
  });
});

describe("pitch", () => {
  it("dots that pass win, then review dots, then automatic, else nothing", () => {
    expect(pitchState({ pitchMarks: { verdict: "pass" }, hasModel: true })).toBe("dots");
    expect(pitchState({ pitchMarks: { verdict: "review" }, hasModel: true })).toBe("dots_review");
    expect(pitchState({ pitchMarks: { verdict: "fail" }, hasModel: true })).toBe("auto");
    expect(pitchState({ pitchMarks: { verdict: "fail" }, hasModel: false })).toBe("none");
    expect(pitchState({ pitch: "dots" })).toBe("dots");
    expect(pitchState({ pitch: "auto" })).toBe("auto");
    expect(pitchState({ pitch: null })).toBe("none");
  });
  it("shows metres only on a trusted pitch (D60)", () => {
    expect(metresTrust("dots")).toBe("trusted");
    expect(metresTrust("auto")).toBe("trusted");
    expect(metresTrust("dots_review")).toBe("approximate");
    expect(metresTrust("none")).toBe("hidden");
  });
});

describe("share", () => {
  it("counts whole days left, rounded up", () => {
    expect(shareDaysLeft("2026-12-11T18:00:00Z", NOW)).toBe(7);
    expect(shareDaysLeft("2026-12-04T19:00:00Z", NOW)).toBe(1);
    expect(shareDaysLeft("2026-12-04T17:00:00Z", NOW)).toBe(0);
    expect(shareDaysLeft(null, NOW)).toBe(0);
  });
  it("is active only with a url that has not run out", () => {
    expect(shareActive({ url: "/w/x", expiresAt: "2026-12-05T00:00:00Z" }, NOW)).toBe(true);
    expect(shareActive({ url: "/w/x", expiresAt: "2026-12-01T00:00:00Z" }, NOW)).toBe(false);
    expect(shareActive(null, NOW)).toBe(false);
  });
  it("turns the server's path into a full link", () => {
    expect(absoluteUrl("/w/abc", "https://replay.example/")).toBe("https://replay.example/w/abc");
    expect(absoluteUrl("https://x.test/w/abc", "https://replay.example")).toBe("https://x.test/w/abc");
  });
});
