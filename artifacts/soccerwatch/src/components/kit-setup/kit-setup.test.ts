import { describe, expect, it } from "vitest";
import {
  CONTRACT_ORDER,
  centreOn,
  clampView,
  cleanSize,
  cornersDone,
  defaultSize,
  dotRadius,
  fromPixelPoints,
  imageBox,
  imageToStage,
  isTap,
  nextMissing,
  panBy,
  shapeHint,
  stageToImage,
  toPixelPoints,
  zoomAbout,
  scalePitchLines,
  type Marks,
  type Stage,
} from "./pitch-geometry";
import { parseClaimInput, withoutToken } from "./claim-code";
import { behindLive, playMode, previewPath, withStream } from "./live";

const good: Marks = {
  farLeft: { x: 0.25, y: 0.3 },
  farRight: { x: 0.75, y: 0.31 },
  nearRight: { x: 0.95, y: 0.8 },
  nearLeft: { x: 0.05, y: 0.79 },
};

describe("dot order", () => {
  it("asks for the far side first, then the near corners, then the optional halfway point", () => {
    expect(nextMissing({})).toBe("farLeft");
    expect(nextMissing({ farLeft: good.farLeft })).toBe("farRight");
    expect(nextMissing({ farLeft: good.farLeft, farRight: good.farRight })).toBe("nearRight");
    expect(nextMissing(good)).toBe("halfwayFar");
    expect(nextMissing({ ...good, halfwayFar: { x: 0.5, y: 0.3 } })).toBeNull();
  });

  it("fills a corner removed in the middle before the optional point", () => {
    const { nearRight: _gone, ...rest } = good;
    expect(nextMissing({ ...rest, halfwayFar: { x: 0.5, y: 0.3 } })).toBe("nearRight");
    expect(cornersDone(rest)).toBe(false);
  });
});

describe("dots to the API and back", () => {
  it("sends pixels in the contract order (near-left, far-left, far-right, near-right [, halfway])", () => {
    const pts = toPixelPoints(good, 7680, 2160);
    expect(pts).toEqual([
      { x: 384, y: 1706.4 },
      { x: 1920, y: 648 },
      { x: 5760, y: 669.6 },
      { x: 7296, y: 1728 },
    ]);
    const withHalf = toPixelPoints({ ...good, halfwayFar: { x: 0.5, y: 0.29 } }, 4096, 1152);
    expect(withHalf).toHaveLength(5);
    expect(withHalf[4]).toEqual({ x: 2048, y: 334.1 });
    expect(CONTRACT_ORDER[0]).toBe("nearLeft");
  });

  it("refuses to send without all four corners", () => {
    expect(() => toPixelPoints({ farLeft: good.farLeft }, 100, 100)).toThrow("need_corners");
  });

  it("round-trips stored marks", () => {
    const back = fromPixelPoints(toPixelPoints(good, 7680, 2160), 7680, 2160);
    for (const k of ["farLeft", "farRight", "nearRight", "nearLeft"] as const) {
      expect(back[k]!.x).toBeCloseTo(good[k]!.x, 4);
      expect(back[k]!.y).toBeCloseTo(good[k]!.y, 4);
    }
    expect(fromPixelPoints(null, 10, 10)).toEqual({});
  });
});

describe("size boxes", () => {
  it("takes comma decimals and rounds to 0.1", () => {
    expect(cleanSize({ lengthM: "40,25", widthM: "20", mastHeightM: "4.04" })).toEqual({ ok: true, size: { lengthM: 40.3, widthM: 20, mastHeightM: 4 } });
  });
  it("names the wrong box", () => {
    expect(cleanSize({ lengthM: "", widthM: 20, mastHeightM: 4 })).toEqual({ ok: false, field: "lengthM" });
    expect(cleanSize({ lengthM: 40, widthM: 20, mastHeightM: 30 })).toEqual({ ok: false, field: "mastHeightM" });
    expect(cleanSize({ lengthM: 30, widthM: 40, mastHeightM: 4 })).toEqual({ ok: false, field: "widthM" });
  });
  it("defaults from the n-a-side size and the set-up", () => {
    expect(defaultSize({ placeSize: "7", mastHeightM: 3.5 })).toEqual({ lengthM: 60, widthM: 40, mastHeightM: 3.5 });
    expect(defaultSize({ lengthM: 42, widthM: 22 })).toEqual({ lengthM: 42, widthM: 22, mastHeightM: 4 });
  });
});

describe("what the dots alone say", () => {
  it("passes a normal pitch", () => {
    expect(shapeHint(good)).toBeNull();
    expect(shapeHint({ farLeft: good.farLeft })).toBeNull();
  });
  it("names a corner at the edge of the picture", () => {
    expect(shapeHint({ ...good, nearLeft: { x: 0.005, y: 0.8 } })).toBe("cut_nearLeft");
    expect(shapeHint({ ...good, farRight: { x: 0.7, y: 0.01 } })).toBe("cut_farRight");
  });
  it("catches swapped dots", () => {
    expect(shapeHint({ ...good, farLeft: good.nearLeft, nearLeft: good.farLeft })).toBe("order");
    expect(shapeHint({ ...good, farLeft: good.farRight, farRight: good.farLeft })).toBe("order");
  });
  it("asks to tilt down when the far line hugs the top", () => {
    expect(shapeHint({ ...good, farLeft: { x: 0.25, y: 0.05 } })).toBe("tilt_down");
  });
});

describe("zoomable view", () => {
  // a phone: 343×200 stage, a 32:9 still
  const s: Stage = { width: 343, height: 200, aspect: 32 / 9 };

  it("at 1x shows the whole width, centred vertically", () => {
    const v = clampView({ zoom: 1, cx: 0.1, cy: 0.9 }, s);
    expect(v).toEqual({ zoom: 1, cx: 0.5, cy: 0.5 });
    const b = imageBox(v, s);
    expect(b.left).toBeCloseTo(0);
    expect(b.width).toBeCloseTo(343);
    expect(b.top).toBeCloseTo((200 - 343 * 9 / 32) / 2);
  });

  it("maps stage and image points both ways", () => {
    const v = clampView({ zoom: 3, cx: 0.3, cy: 0.4 }, s);
    const p = { x: 0.31, y: 0.42 };
    const sp = imageToStage(p, v, s);
    const back = stageToImage(sp.x, sp.y, v, s)!;
    expect(back.x).toBeCloseTo(p.x, 9);
    expect(back.y).toBeCloseTo(p.y, 9);
    expect(stageToImage(-5000, 10, v, s)).toBeNull();
  });

  it("never pans past the picture's edge", () => {
    const v = clampView({ zoom: 3, cx: 0, cy: 0 }, s);
    const b = imageBox(v, s);
    expect(b.left).toBeCloseTo(0);
    expect(b.top).toBeCloseTo(0);
    const far = panBy(v, -1e6, -1e6, s);
    const fb = imageBox(far, s);
    expect(fb.left + fb.width).toBeCloseTo(s.width);
    expect(fb.top + fb.height).toBeCloseTo(s.height);
  });

  it("keeps the point under the fingers still while zooming", () => {
    const v = clampView({ zoom: 2, cx: 0.5, cy: 0.5 }, s);
    const under = stageToImage(120, 90, v, s)!;
    const z = zoomAbout(v, 4, 120, 90, s);
    const after = stageToImage(120, 90, z, s)!;
    expect(z.zoom).toBe(4);
    expect(after.x).toBeCloseTo(under.x, 9);
    expect(after.y).toBeCloseTo(under.y, 9);
    expect(zoomAbout(v, 50, 0, 0, s).zoom).toBe(5);
    expect(zoomAbout(v, 0.2, 0, 0, s).zoom).toBe(1);
  });

  it("centres on the next dot's likely spot, within bounds", () => {
    const v = centreOn({ zoom: 3, cx: 0.5, cy: 0.5 }, { x: 0.95, y: 0.75 }, s);
    expect(v.cx).toBeLessThan(0.95);
    expect(imageBox(v, s).left + imageBox(v, s).width).toBeCloseTo(s.width);
  });

  it("keeps dots the same size on screen", () => {
    const a = dotRadius(10, 7680, { zoom: 1, cx: 0.5, cy: 0.5 }, s);
    const b = dotRadius(10, 7680, { zoom: 5, cx: 0.5, cy: 0.5 }, s);
    expect(a / b).toBeCloseTo(5);
  });

  it("tells a tap from a drag", () => {
    expect(isTap(3, 4)).toBe(true);
    expect(isTap(9, 0)).toBe(false);
  });
});

describe("the sticker code", () => {
  const token = "0123456789abcdef01234567";
  it("reads the token from the sticker's link", () => {
    expect(parseClaimInput(`https://replayjo.com/kit?k=${token}`)).toEqual({ kind: "token", token });
    expect(parseClaimInput(`/kit?x=1&k=${token.toUpperCase()}#top`)).toEqual({ kind: "token", token });
  });
  it("takes a typed code with spaces or dashes", () => {
    expect(parseClaimInput("0123 4567 89AB CDEF 0123 4567")).toEqual({ kind: "token", token });
    expect(parseClaimInput("01234567-89abcdef-01234567")).toEqual({ kind: "token", token });
  });
  it("recognises the camera's own Reolink UID and says it isn't the claim code", () => {
    expect(parseClaimInput("9527000ABCDEF123")).toEqual({ kind: "uid", uid: "9527000ABCDEF123" });
    expect(parseClaimInput("UID:9527000abcdef123")).toEqual({ kind: "uid", uid: "9527000ABCDEF123" });
  });
  it("rejects nonsense and empty input", () => {
    expect(parseClaimInput("  ")).toEqual({ kind: "empty" });
    expect(parseClaimInput("hello!")).toEqual({ kind: "invalid" });
    expect(parseClaimInput("https://example.com/?k=<script>")).toEqual({ kind: "invalid" });
  });
  it("drops the token from the address after a claim", () => {
    expect(withoutToken(`?k=${token}&camera=4`)).toBe("?camera=4");
    expect(withoutToken(`k=${token}`)).toBe("");
  });
});

describe("live view", () => {
  const yes = { isTypeSupported: () => true };
  const no = { isTypeSupported: () => false };
  const hevcOnly = { isTypeSupported: (t: string) => t.includes("hvc1") || t.includes("hev1") };
  it("plays Full only where H.265 plays", () => {
    expect(playMode("main", { nativeHls: false, apple: false, mediaSource: no })).toBeNull();
    expect(playMode("main", { nativeHls: false, apple: false, mediaSource: hevcOnly })).toBe("hlsjs");
    expect(playMode("main", { nativeHls: true, apple: false, mediaSource: undefined })).toBeNull();
    expect(playMode("main", { nativeHls: true, apple: true, mediaSource: undefined })).toBe("native");
  });
  it("plays Smaller everywhere HLS plays", () => {
    expect(playMode("sub", { nativeHls: false, apple: false, mediaSource: yes })).toBe("hlsjs");
    expect(playMode("sub", { nativeHls: true, apple: false, mediaSource: undefined })).toBe("native");
    expect(playMode("sub", { nativeHls: false, apple: false, mediaSource: undefined, managedMediaSource: yes })).toBe("hlsjs");
  });
  it("reads how far behind live the picture is", () => {
    expect(behindLive(10_000, 32_400)).toBe(22);
    expect(behindLive(null, 1)).toBeNull();
    expect(behindLive(50_000, 10_000)).toBeNull();
    expect(behindLive(0, 10_000)).toBeNull();
  });
  it("keeps the stream on every relay request", () => {
    expect(previewPath("/api", 7, "main")).toBe("/api/kits/7/preview/index.m3u8?stream=main");
    expect(withStream("/api/kits/7/preview/abc_stream.m3u8?session=x1", "sub")).toBe("/api/kits/7/preview/abc_stream.m3u8?session=x1&stream=sub");
    expect(withStream("/api/kits/7/preview/abc_seg3.mp4", "sub")).toBe("/api/kits/7/preview/abc_seg3.mp4?stream=sub");
    expect(withStream("/x?stream=main", "sub")).toBe("/x?stream=main");
  });
});

describe("scalePitchLines (fitted panorama lines on another still size)", () => {
  const lines = {
    farTouchline: [[[100, 50], [200, 40], [300, 50]]],
    nearTouchline: [],
    leftGoalLine: [[[100, 50], [10, 200]]],
    rightGoalLine: [[[300, 50], [390, 200]]],
    halfwayLine: [[[200, 40], [200, 200]]],
  };
  it("keeps the curve, scaled to the new picture", () => {
    const out = scalePitchLines(lines, 400, 200, 800, 400)!;
    expect(out.farTouchline[0]).toEqual([[200, 100], [400, 80], [600, 100]]);
    expect(out.nearTouchline).toEqual([]);
  });
  it("draws nothing without a fit: never straight lines between the dots", () => {
    expect(scalePitchLines(null, 400, 200, 400, 200)).toBeNull();
    expect(scalePitchLines({ farTouchline: [] }, 400, 200, 400, 200)).toBeNull();
    expect(scalePitchLines(lines, 0, 200, 400, 200)).toBeNull();
  });
});

// No DOM in these tests: the two guards below are checked in the source, where a refactor would drop them.
describe("player and dots guards", () => {
  const read = async (rel: string) => (await import("node:fs")).readFileSync(new URL(rel, import.meta.url), "utf8");

  it("the live preview fails (and offers Retry) when Safari's own HLS can't load", async () => {
    const src = await read("../KitLivePreview.tsx");
    const native = src.slice(src.indexOf('video.canPlayType("application/vnd.apple.mpegurl")'));
    expect(native.slice(0, 400)).toContain('video.addEventListener("error", onNativeError)');
    expect(src).toContain('const onNativeError = () => setInfo((s) => ({ ...s, state: "failed" }))');
    expect(src).toContain('video.removeEventListener("error", onNativeError)');
  });

  it("a retake keeps the dots placed since: saved dots come back once per mount", async () => {
    const src = await read("./MarkPitch.tsx");
    expect(src).toContain('if (still.state !== "ok" || !saved || saved.source !== source || restoredSavedRef.current) return;');
    const at = src.indexOf("restoredSavedRef.current) return;");
    expect(src.slice(at, at + 120)).toContain("restoredSavedRef.current = true;");
  });
});
