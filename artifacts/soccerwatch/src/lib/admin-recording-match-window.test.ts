import { describe, expect, it } from "vitest";
import { getAdminRecordingMatchWindow } from "./admin-recording-match-window";

describe("getAdminRecordingMatchWindow", () => {
  it("keeps a recording window in Amman time across midnight and snaps its bounds", () => {
    expect(getAdminRecordingMatchWindow("2026-11-30", "23:02–01:02", "02:00:00")).toEqual({
      start: "2026-11-30T23:05",
      end: "2026-12-01T01:00",
      min: "2026-11-30T23:05",
      max: "2026-12-01T01:00",
    });
  });

  it("returns null when the recording does not contain a five-minute interval", () => {
    expect(getAdminRecordingMatchWindow("2026-11-30", "23:00", "00:04")).toBeNull();
    expect(getAdminRecordingMatchWindow("bad-date", "23:00", "01:00")).toBeNull();
  });
});
