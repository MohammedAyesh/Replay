import { describe, expect, it } from "vitest";
import { buildOwnerEndTimeOptions, ammanNowLocal, formatOwnerRequestWindow, nextFutureWeeklySlot } from "./owner";

describe("owner booking end-time options", () => {
  it("orders end times by elapsed duration across midnight", () => {
    expect(buildOwnerEndTimeOptions("22:45", "en").slice(0, 5)).toEqual([
      { value: "23:00", label: "23:00" },
      { value: "23:15", label: "23:15" },
      { value: "23:30", label: "23:30" },
      { value: "23:45", label: "23:45" },
      { value: "00:00", label: "00:00 (next day)" },
    ]);
  });

  it("uses the Arabic next-day label", () => {
    expect(buildOwnerEndTimeOptions("23:45", "ar")[0]).toEqual({
      value: "00:00",
      label: "00:00 (اليوم التالي)",
    });
  });

  it("shows the start date and cross-midnight time range without changing the end date", () => {
    expect(formatOwnerRequestWindow("2026-11-30 23:00", "2026-12-01 01:00", "en"))
      .toBe("Mon, Nov 30 · 23:00–01:00");
  });
});

describe("book same slot next week", () => {
  it("is next week when that is still ahead", () => {
    expect(nextFutureWeeklySlot("2026-12-01 20:00", "2026-12-01 21:00", "2026-12-04 21:45"))
      .toEqual({ startLocal: "2026-12-08 20:00", endLocal: "2026-12-08 21:00" });
  });

  it("never books a slot in the past: an old booking moves to its first repeat after now", () => {
    expect(nextFutureWeeklySlot("2026-11-03 20:00", "2026-11-03 21:00", "2026-12-04 21:45"))
      .toEqual({ startLocal: "2026-12-08 20:00", endLocal: "2026-12-08 21:00" });
  });

  it("skips a repeat that starts right now, and keeps a cross-midnight end", () => {
    expect(nextFutureWeeklySlot("2026-11-27 23:00", "2026-11-28 01:00", "2026-12-04 23:00"))
      .toEqual({ startLocal: "2026-12-11 23:00", endLocal: "2026-12-12 01:00" });
  });

  it("reads now on Amman's clock (UTC+3), with a 00 hour after midnight", () => {
    expect(ammanNowLocal(new Date("2026-12-04T21:30:00Z"))).toBe("2026-12-05 00:30");
    expect(ammanNowLocal(new Date("2026-12-04T08:05:00Z"))).toBe("2026-12-04 11:05");
  });

  it("refuses times it cannot read", () => {
    expect(nextFutureWeeklySlot("soon", "later", "2026-12-04 21:45")).toBeNull();
  });
});
