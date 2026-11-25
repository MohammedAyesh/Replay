import { describe, expect, it } from "vitest";
import type { JerseySidecar, TrackingManifest } from "@workspace/api-client-react";
import { buildChunk, groupChunk, splitAtColourJumps, type BundleTrack } from "./game-claim/build";
import {
  chunkPercent,
  afterChunk,
  candidates,
  clearPick,
  claimVisitOrder,
  firstChunk,
  inPlaySec,
  isSure,
  newState,
  pick,
  profile,
  profileTimeForChunk,
  rankNext,
  recordSwitch,
  questions,
  restoreClaimVisitOrder,
  startClaim,
  startClaimWithWindows,
  subtract,
  tapSpan,
  totals,
  timeline,
  twins,
  updatePendingSwitchIdentity,
  Y,
  type Ctx,
} from "./game-claim/claim";
import { gameFromManifest, kitsFromPeople, loadChunkData } from "./game-claim/load";
import type { Chunk, Game, Group } from "./game-claim/model";
import { complement, union } from "./game-claim/model";
import { benchSpansOut, chainParts } from "./game-claim/parts";
import { computeStats } from "./game-claim/stats";
import {
  applyShirtConfirmationParts,
  emptyShirtConfirmationState,
  prepareShirtConfirmation,
  toggleShirtGroupSelection,
  toggleShirtPictureRemoval,
} from "./game-claim/shirt-confirmation";

const FPS = 20;

/** A track walking in a straight line: one box per frame, 100 px tall. */
function walk(id: string, t0: number, t1: number, x0: number, vx: number): BundleTrack {
  const boxes = [];
  for (let f = Math.round(t0 * FPS); f <= Math.round(t1 * FPS); f++) {
    boxes.push({ frame: f, x: x0 + vx * (f / FPS - t0), y: 400, w: 40, h: 100 });
  }
  return { id, boxes };
}

function game(dur = 60): Game {
  return {
    chunks: [{ k: 0, start: 0, dur }],
    total: dur,
    srcW: 4096,
    srcH: 1152,
    frameRate: FPS,
    videoStartSeconds: 0,
    matchOffset: 0,
    outOfPlay: [],
    inplay: [[0, dur]],
    pitch: null,
  };
}

function group(cid: string, members: string[], chunk: Chunk, extra: Partial<Group> = {}): Group {
  const g: Group = {
    cid,
    dur: members.reduce((s, m) => s + chunk.pieces[m].t1 - chunk.pieces[m].t0, 0),
    team: null,
    members,
    junctions: [],
    nb: [],
    ...extra,
  };
  chunk.groups.push(g);
  chunk.byCid[cid] = g;
  for (const m of members) chunk.gOf[m] = cid;
  return g;
}

/**
 * A: 0-20 s, walks right; B: 22-40 s, starts where A ended (a 2 s handover the
 * bridge closes); C: 45-60 s, 3000 px away (someone else).
 */
function fixture(): Ctx {
  const chunk = buildChunk({
    k: 0,
    start: 0,
    dur: 60,
    frameRate: FPS,
    tracks: [walk("A", 0, 20, 100, 20), walk("B", 22, 40, 500, 20), walk("C", 45, 60, 3500, 0)],
    crossings: [],
    sprites: {},
  });
  group("g1", ["A", "B"], chunk, { junctions: [{ a: "A", b: "B", gap: 2, dm: 0, d: 0.3, ask: true }] });
  group("g2", ["C"], chunk);
  const g = game();
  const ctx: Ctx = { game: g, CH: { 0: chunk }, S: newState(g) };
  Y(ctx, 0).cid = "g1";
  return ctx;
}

function wrappedFixture(): Ctx {
  const current = fixture().CH[0];
  const previous = buildChunk({
    k: 1,
    start: 60,
    dur: 60,
    frameRate: FPS,
    tracks: [walk("W", 60, 120, 700, 0)],
    crossings: [],
    sprites: {},
  });
  group("wrapped", ["W"], previous);
  const g: Game = {
    ...game(120),
    chunks: [{ k: 0, start: 0, dur: 60 }, { k: 1, start: 60, dur: 60 }],
    total: 120,
    inplay: [[0, 120]],
  };
  const ctx: Ctx = { game: g, CH: { 0: current, 1: previous }, S: newState(g) };
  ctx.S.order = [1, 0];
  ctx.S.oi = 1;
  ctx.S.k = 0;
  ctx.S.step = "review";
  Y(ctx, 1).cid = "wrapped";
  return ctx;
}

function continuityFixture(adjacent: boolean): Ctx {
  const previousK = adjacent ? 0 : 1;
  const currentK = adjacent ? 1 : 0;
  const previousStart = adjacent ? 0 : 120;
  const currentStart = adjacent ? 60 : 0;
  const previous = buildChunk({
    k: previousK,
    start: previousStart,
    dur: 60,
    frameRate: FPS,
    tracks: [walk("P", previousStart, previousStart + 60, 100, 0)],
    crossings: [],
    sprites: {},
  });
  const current = buildChunk({
    k: currentK,
    start: currentStart,
    dur: 60,
    frameRate: FPS,
    tracks: [walk("C", currentStart, currentStart + 60, 100, 0)],
    crossings: [],
    sprites: {},
  });
  group("previous", ["P"], previous);
  group("current", ["C"], current);
  const g: Game = {
    ...game(adjacent ? 120 : 180),
    chunks: [
      { k: 0, start: 0, dur: 60 },
      { k: 1, start: adjacent ? 60 : 120, dur: 60 },
    ],
    total: adjacent ? 120 : 180,
    inplay: [[0, adjacent ? 120 : 180]],
  };
  const ctx: Ctx = {
    game: g,
    CH: { [previousK]: previous, [currentK]: current },
    S: newState(g),
  };
  ctx.S.order = adjacent ? [0, 1] : [1, 0];
  ctx.S.oi = 1;
  ctx.S.k = currentK;
  ctx.S.step = "review";
  Y(ctx, previousK).cid = "previous";
  const feature = {
    to: [120, 128, 128] as [number, number, number],
    sh: [120, 128, 128] as [number, number, number],
    hi: [1],
    hr: 1,
  };
  previous.pieces.P.feat = feature;
  previous.pieces.P.nr = 1;
  current.pieces.C.feat = feature;
  current.pieces.C.nr = 1;
  return ctx;
}

function orderFixture(play: number[]): Ctx {
  const g: Game = {
    chunks: play.map((seconds, k) => ({ k, start: k * 600, dur: 600 })),
    total: play.length * 600,
    srcW: 4096,
    srcH: 1152,
    frameRate: FPS,
    videoStartSeconds: 0,
    matchOffset: 0,
    outOfPlay: [],
    inplay: [],
    pitch: null,
  };
  const ctx: Ctx = { game: g, CH: {}, S: newState(g) };
  // `off` is the complement of play: make each chunk's requested amount
  // visible while keeping the fixture independent of tracking data.
  ctx.S.off = play.flatMap((seconds, k) => {
    const start = k * 600;
    return seconds < 600 ? [[start, start + 600 - seconds, "play" as const]] : [];
  });
  return ctx;
}

describe("claim visit order", () => {
  it("starts with the first block that has 2m47s of play", () => {
    const ctx = orderFixture([167, 240, 300]);
    expect(firstChunk(ctx)).toBe(0);
    expect(claimVisitOrder(ctx)).toEqual([0, 1, 2]);
  });

  it("wraps earlier playable blocks after a later starting block", () => {
    const ctx = orderFixture([167, 240, 300]);
    expect(claimVisitOrder(ctx, 2)).toEqual([2, 0, 1]);
    ctx.S.order = claimVisitOrder(ctx, 2);
    ctx.S.k = 2;
    ctx.S.oi = 0;
    expect(afterChunk(ctx)).toBe("next");
    expect(ctx.S.k).toBe(0);
  });

  it("restores an older saved suffix at its current chunk and appends omitted earlier blocks", () => {
    const ctx = orderFixture([167, 240, 300]);
    expect(restoreClaimVisitOrder(ctx, [2], 0, 2)).toEqual({
      order: [2, 0, 1],
      index: 0,
      chunk: 2,
    });
    expect(restoreClaimVisitOrder(ctx, [2, 0, 1], 2, 1)).toEqual({
      order: [2, 0, 1],
      index: 2,
      chunk: 1,
    });
  });

  it("skips blocks with under thirty seconds of play", () => {
    const ctx = orderFixture([29, 240, 10, 300]);
    ctx.S.v = 2;
    expect(firstChunk(ctx)).toBe(1);
    expect(claimVisitOrder(ctx)).toEqual([1, 3]);
    ctx.S.order = claimVisitOrder(ctx);
    expect(totals(ctx).ip).toBe(540);
  });

  it("applies selected match windows before deriving the visit order", () => {
    const ctx = orderFixture([600, 600, 600]);
    expect(startClaimWithWindows(ctx, [[600, 1200]])).toBe("kit");
    expect(ctx.S.order).toEqual([1]);
    expect(ctx.S.k).toBe(1);
    expect(ctx.S.you["0"].skipped).toBe(true);
    expect(afterChunk(ctx)).toBe("done");
  });

  it("starts from the next playable block when the chosen block has no play", () => {
    const ctx = orderFixture([29, 240, 240]);
    expect(startClaim(ctx, 0)).toBe("kit");
    expect(ctx.S.order).toEqual([1, 2]);
    expect(ctx.S.k).toBe(1);
  });

  it("skips a block that falls below thirty playable seconds after the order is built", () => {
    const ctx = orderFixture([240, 240, 240]);
    ctx.S.order = [0, 1, 2];
    ctx.S.k = 0;
    ctx.S.oi = 0;
    ctx.S.off.push([600, 1171, "bench"]);

    expect(inPlaySec(ctx, 1)).toBe(29);
    expect(afterChunk(ctx)).toBe("next");
    expect(ctx.S.oi).toBe(2);
    expect(ctx.S.k).toBe(2);
  });

  it("skips later blocks after a came-off range lasts through the end of the game", () => {
    const ctx = orderFixture([600, 600, 600]);
    ctx.S.order = [0, 1, 2];
    ctx.S.k = 0;
    ctx.S.oi = 0;
    ctx.S.off.push([300, 1800, "bench"]);

    expect(afterChunk(ctx)).toBe("done");
    expect(ctx.S.step).toBe("done");
  });

  it("skips a block the player marked skipped while advancing", () => {
    const ctx = orderFixture([240, 240, 240]);
    ctx.S.order = [0, 1, 2];
    ctx.S.k = 0;
    ctx.S.oi = 0;
    Y(ctx, 1).skipped = true;

    expect(afterChunk(ctx)).toBe("next");
    expect(ctx.S.oi).toBe(2);
    expect(ctx.S.k).toBe(2);
  });

  it("does not include unplayable chunks in a claim order", () => {
    const ctx = orderFixture([29, 10]);
    expect(claimVisitOrder(ctx)).toEqual([]);
    expect(startClaim(ctx)).toBe("done");
    expect(ctx.S.order).toEqual([]);
    expect(ctx.S.step).toBe("done");
  });

  it("includes answered blocks outside the saved order in new done totals", () => {
    const current = orderFixture([240, 240, 240]);
    current.S.v = 2;
    current.S.order = [2];
    Y(current, 0).cid = "answered-before-wrap";
    Y(current, 1).out.push("rejected-track");
    expect(totals(current).ip).toBe(720);
  });

  it("counts every block in completed version-1 totals regardless of saved visit order", () => {
    for (const step of ["done", "stats"] as const) {
      const oldSaved = orderFixture([240, 240, 240]);
      oldSaved.S.v = 1;
      oldSaved.S.step = step;
      oldSaved.S.order = [2];
      Y(oldSaved, 0).cid = "legacy-answer-outside-order";

      expect(totals(oldSaved).ip).toBe(720);
    }
  });
});

describe("shirt switch profile timeline", () => {
  it("does not use the old shirt after a shirt change", () => {
    const ctx = fixture();
    const oldFeat = { to: [20, 128, 128] as [number, number, number], sh: [20, 128, 128] as [number, number, number], hi: [1], hr: 1 };
    const newFeat = { to: [220, 128, 128] as [number, number, number], sh: [220, 128, 128] as [number, number, number], hi: [1], hr: 1 };
    const laterFeat = { to: [40, 128, 128] as [number, number, number], sh: [40, 128, 128] as [number, number, number], hi: [1], hr: 1 };
    ctx.CH[0].pieces.A.feat = oldFeat;
    ctx.CH[0].pieces.B.feat = newFeat;
    ctx.CH[0].pieces.C.feat = laterFeat;
    Y(ctx, 0).added.push("g2");
    Y(ctx, 0).cid = "g1";
    recordSwitch(ctx, { atSeconds: 21, shirtChanged: true, kitKey: "red", number: "9" });
    recordSwitch(ctx, { atSeconds: 41, shirtChanged: true, kitKey: "blue", number: "10" });
    expect(profile(ctx, 20)?.to[0]).toBe(20);
    expect(profile(ctx, 40)?.to[0]).toBe(220);
    expect(profile(ctx, 50)?.to[0]).toBe(40);
  });

  it("includes claimed appearance evidence on both sides of an earlier time after wrap", () => {
    const feature = (value: number) => ({
      to: [value, 128, 128] as [number, number, number],
      sh: [value, 128, 128] as [number, number, number],
      hi: [1],
      hr: 1,
    });
    const ctx = wrappedFixture();
    ctx.CH[1].pieces.W.feat = feature(180);
    ctx.CH[1].pieces.W.nr = 1;

    expect(profile(ctx, 10)).toBeNull();
    expect(profile(ctx, 10, 0)?.to[0]).toBe(180);
    expect(rankNext(ctx, 0, 10).every(({ d }) => d !== null)).toBe(true);
  });

  it("uses wrapped appearance evidence for one-tap selection, twins, and hole candidates", () => {
    const ctx = wrappedFixture();
    const feature = (value: number) => ({
      to: [value, 128, 128] as [number, number, number],
      sh: [value, 128, 128] as [number, number, number],
      hi: [1],
      hr: 1,
    });
    const d = ctx.CH[0];
    const matching = feature(127);
    ctx.CH[1].pieces.W.feat = matching;
    ctx.CH[1].pieces.W.nr = 1;
    d.pieces.A.feat = feature(0);
    d.pieces.B.feat = matching;
    d.pieces.C.feat = feature(127);
    d.pieces.A.feat = matching;
    d.pieces.A.nr = d.pieces.B.nr = d.pieces.C.nr = 1;
    d.byCid.g1.dur = 60;
    d.pieces.C.a = [...d.pieces.A.b];
    d.pieces.C.b = [...d.pieces.A.b];
    d.pieces.D = {
      ...d.pieces.C,
      id: "D",
      feat: feature(0),
      a: [...d.pieces.C.a],
      b: [...d.pieces.C.b],
    };
    group("g3", ["D"], d);

    const ranked = rankNext(ctx, 0, 10);
    expect(ranked[0].g.cid).toBe("g1");
    expect(isSure(ranked)).toBe(true);
    const hole = { t0: 45, t1: 60, a: null, b: null };
    expect(candidates(ctx, 0, hole, 10).map((piece) => piece.id)).toEqual(["C"]);

    pick(ctx, 0, "g1", 10);
    expect(Y(ctx, 0).added).toContain("g2");
  });

  it("does not auto-add an old-shirt lookalike after a mid-chunk shirt change", () => {
    const ctx = fixture();
    const oldFeat = { to: [80, 128, 128] as [number, number, number], sh: [80, 128, 128] as [number, number, number], hi: [1], hr: 1 };
    const newFeat = { to: [200, 128, 128] as [number, number, number], sh: [200, 128, 128] as [number, number, number], hi: [1], hr: 1 };
    ctx.CH[0].pieces.A.feat = oldFeat;
    ctx.CH[0].pieces.B.feat = newFeat;
    ctx.CH[0].pieces.C.feat = oldFeat;
    recordSwitch(ctx, { atSeconds: 21, shirtChanged: true, kitKey: "red", number: "9" });

    expect(profileTimeForChunk(ctx, 0)).toBe(21);
    expect(twins(ctx, 0, 20).map(({ g }) => g.cid)).toContain("g2");
    expect(rankNext(ctx, 0, 0).every(({ d }) => d === null)).toBe(true);
    pick(ctx, 0, "g1");
    expect(Y(ctx, 0).added).not.toContain("g2");
  });
});

describe("rankNext continuity bonus", () => {
  it("applies the bonus only when the previous and current chunks are chronologically adjacent", () => {
    const adjacent = continuityFixture(true);
    const wrappedNonAdjacent = continuityFixture(false);

    expect(rankNext(adjacent, 1)[0].d).toBeCloseTo(-1.2);
    expect(rankNext(wrappedNonAdjacent, 0)[0].d).toBeCloseTo(0);
  });
});

describe("shirt-number confirmation selections", () => {
  it("confirms the longest selected group as primary and adds the other selected group", () => {
    const ctx = fixture();
    const groups = ctx.CH[0].groups;
    const pictures = new Map([
      ["g1", ["A", "B"]],
      ["g2", ["C"]],
    ]);
    const state = { selectedCids: ["g2", "g1"], removedPieceIds: [] };
    const selection = prepareShirtConfirmation(groups, state, pictures);

    expect(selection).toEqual({
      primaryCid: "g1",
      addedCids: ["g2"],
      removedPieceIds: [],
    });
    if (!selection) throw new Error("expected selected groups");
    pick(ctx, 0, selection.primaryCid);
    applyShirtConfirmationParts(Y(ctx, 0), selection);
    expect(Y(ctx, 0).cid).toBe("g1");
    expect(Y(ctx, 0).added.filter((cid) => cid === "g2")).toHaveLength(1);
  });

  it("puts removed pieces from selected groups out, but ignores unselected groups", () => {
    const ctx = fixture();
    const groups = ctx.CH[0].groups;
    const selection = prepareShirtConfirmation(
      groups,
      { selectedCids: ["g1"], removedPieceIds: ["A", "C"] },
      new Map([["g1", ["A", "B"]], ["g2", ["C"]]]),
    );
    expect(selection?.removedPieceIds).toEqual(["A"]);
    if (!selection) throw new Error("expected selected group");

    pick(ctx, 0, selection.primaryCid);
    applyShirtConfirmationParts(Y(ctx, 0), selection);
    expect(Y(ctx, 0).out).toEqual(["A"]);
    expect(Y(ctx, 0).out).not.toContain("C");
  });

  it("unselects a card when all its pictures are removed and allows selection after restoring one", () => {
    const photos = ["A", "B"];
    let state = toggleShirtGroupSelection(emptyShirtConfirmationState(), "g1", photos);
    state = toggleShirtPictureRemoval(state, "g1", "A", photos);
    expect(state.selectedCids).toContain("g1");
    state = toggleShirtPictureRemoval(state, "g1", "B", photos);
    expect(state.selectedCids).not.toContain("g1");
    state = toggleShirtGroupSelection(state, "g1", photos);
    expect(state.selectedCids).not.toContain("g1");
    state = toggleShirtPictureRemoval(state, "g1", "A", photos);
    state = toggleShirtGroupSelection(state, "g1", photos);
    expect(state.selectedCids).toContain("g1");
  });

  it("keeps extra selections and removals in a deferred name-prompt pick", () => {
    const ctx = fixture();
    const selection = prepareShirtConfirmation(
      ctx.CH[0].groups,
      { selectedCids: ["g1", "g2"], removedPieceIds: ["A"] },
      new Map([["g1", ["A", "B"]], ["g2", ["C"]]]),
    );
    if (!selection) throw new Error("expected selected groups");
    const pendingPick = { k: 0, cid: selection.primaryCid, shirtConfirmation: selection };

    expect(Y(ctx, 0).added).toEqual([]);
    expect(Y(ctx, 0).out).toEqual([]);
    pick(ctx, pendingPick.k, pendingPick.cid);
    applyShirtConfirmationParts(Y(ctx, 0), pendingPick.shirtConfirmation);
    // A repeated completion must not duplicate the deferred review state.
    applyShirtConfirmationParts(Y(ctx, 0), pendingPick.shirtConfirmation);
    expect(Y(ctx, 0).added.filter((cid) => cid === "g2")).toHaveLength(1);
    expect(Y(ctx, 0).out).toEqual(["A"]);
  });
});

describe("switch identity updates", () => {
  it("updates the pending switch after kit and number confirmation", () => {
    const ctx = fixture();
    recordSwitch(ctx, {
      atSeconds: 21,
      teamChanged: true,
      shirtChanged: true,
      kitKey: null,
      number: null,
      pendingIdentity: true,
    });

    expect(updatePendingSwitchIdentity(ctx, { kitKey: "blue" })).toBe(true);
    expect(ctx.S.switches?.[0]).toMatchObject({ kitKey: "blue", number: null, pendingIdentity: true });
    expect(updatePendingSwitchIdentity(ctx, { number: "12", complete: true })).toBe(true);
    expect(ctx.S.switches?.[0]).toMatchObject({ kitKey: "blue", number: "12" });
    expect(ctx.S.switches?.[0]).not.toHaveProperty("pendingIdentity");
  });

  it("leaves a same-shirt switch's current kit and number untouched", () => {
    const ctx = fixture();
    recordSwitch(ctx, {
      atSeconds: 21,
      teamChanged: true,
      shirtChanged: false,
      kitKey: "red",
      number: "9",
    });

    expect(updatePendingSwitchIdentity(ctx, { kitKey: "blue", number: "12", complete: true })).toBe(false);
    expect(ctx.S.switches?.[0]).toMatchObject({ kitKey: "red", number: "9" });
  });
});

describe("jersey sidecar loading", () => {
  const manifest: TrackingManifest = {
    version: 1,
    label: "test",
    width: 4096,
    height: 1152,
    frameRate: FPS,
    frameCount: 200,
    duration: 10,
    matchOffset: 0,
    segmentCount: 1,
    segments: [{
      index: 0,
      name: "segment-01",
      startFrame: 0,
      endFrame: 200,
      startSeconds: 0,
      endSeconds: 10,
      objectPath: "segment.json",
    }],
  };

  function load(fetchJersey: () => Promise<JerseySidecar | null>) {
    return loadChunkData({
      manifest,
      k: 0,
      fetchSegment: async () => ({ startSeconds: 0, endSeconds: 10, tracks: [], crossings: [] }),
      fetchSprites: async () => ({}),
      fetchPeople: async () => null,
      fetchJersey,
    });
  }

  it("attaches sidecar readings to the loaded chunk", async () => {
    const jersey = {
      v: 1 as const,
      tracks: { "s0:t1": { number: "8", seenFrames: 3, confidence: 0.9 } },
      numbers: { "8": ["s0:t1"] },
    };

    await expect(load(async () => jersey)).resolves.toMatchObject({ jersey });
  });

  it("treats missing, failed, and empty sidecars as no numbers", async () => {
    await expect(load(async () => null)).resolves.toMatchObject({ jersey: null });
    await expect(load(async () => { throw new Error("not available"); })).resolves.toMatchObject({ jersey: null });
    await expect(load(async () => ({ tracks: {}, numbers: {} }))).resolves.toMatchObject({ jersey: null });
  });

  it("filters track samples and shirt-number frames to the selected session", async () => {
    const loaded = await loadChunkData({
      manifest,
      k: 0,
      windowRanges: [[4, 6]],
      fetchSegment: async () => ({
        startSeconds: 0,
        endSeconds: 10,
        tracks: [{
          id: "s0:t1",
          boxes: Array.from({ length: 21 }, (_, index) => ({
            frame: index * 5,
            x: 100 + index,
            y: 100,
            w: 20,
            h: 40,
          })),
        }],
        crossings: [],
      }),
      fetchSprites: async () => ({}),
      fetchPeople: async () => null,
      fetchJersey: async () => ({
        v: 1,
        tracks: { "s0:t1": { number: "8", seenFrames: 3, confidence: 0.9, frames: [10, 50, 80] } },
        numbers: { "8": ["s0:t1"] },
      }),
    });

    expect(loaded.pieces["s0:t1"]).toMatchObject({ t0: 4, t1: 5 });
    expect(loaded.jersey).toEqual({
      v: 1,
      tracks: { "s0:t1": { number: "8", seenFrames: 1, confidence: 0.9, frames: [80] } },
      numbers: { "8": ["s0:t1"] },
    });
  });

  it("filters selected-game windows with the segment's rate and frame origin", async () => {
    const segmentManifest = {
      ...manifest,
      frameRate: 20,
      segments: [{
        ...manifest.segments[0],
        startFrame: 1000,
        startSeconds: 40,
        endFrame: 1500,
        endSeconds: 60,
        frameRate: 25,
      }],
    };
    const loaded = await loadChunkData({
      manifest: segmentManifest,
      k: 0,
      windowRanges: [[42, 44.1]],
      fetchSegment: async () => ({
        startSeconds: 40,
        endSeconds: 60,
        tracks: [{
          id: "s0:rate-check",
          boxes: [1000, 1050, 1100, 1150].map((frame) => ({
            frame, x: 100, y: 100, w: 20, h: 40,
          })),
        }],
        crossings: [],
      }),
      fetchSprites: async () => ({}),
      fetchPeople: async () => null,
      fetchJersey: async () => null,
    });
    expect(loaded.pieces["s0:rate-check"]).toMatchObject({ t0: 2, t1: 4 });
  });
});

describe("spans", () => {
  it("unions and complements", () => {
    expect(union([[5, 10], [0, 3], [8, 12]])).toEqual([[0, 3], [5, 12]]);
    expect(complement([[5, 10], [20, 30]], 40)).toEqual([[0, 5], [10, 20], [30, 40]]);
  });

  it("subtracts off ranges from a hole", () => {
    const r = subtract({ t0: 40, t1: 60, a: null, b: null }, [[45, 50, "play"], [55, 70, "cam"]]);
    expect(r.open.map((h) => [h.t0, h.t1])).toEqual([[40, 45], [50, 55]]);
    expect(r.off).toEqual([[45, 50, "play"], [55, 60, "cam"]]);
  });
});

describe("buildChunk", () => {
  it("samples boxes every half second and makes one piece per track", () => {
    const ctx = fixture();
    const c = ctx.CH[0];
    expect(Object.keys(c.pieces).sort()).toEqual(["A", "B", "C"]);
    expect(c.pieces.A.t0).toBe(0);
    expect(c.pieces.A.t1).toBe(20);
    expect(c.ov.A.length).toBe(41);
    // foot point: bottom centre of the box
    expect(c.pieces.A.a).toEqual([120, 500]);
  });
});

describe("timeline", () => {
  it("bridges a short reachable handover and leaves the rest as a hole", () => {
    const ctx = fixture();
    const t = timeline(ctx, 0);
    expect(t.found).toEqual([[0, 20], [22, 40]]);
    expect(t.br).toEqual([[20, 22]]);
    expect(t.holes.map((h) => [h.t0, h.t1])).toEqual([[40, 60]]);
    expect(t.fs).toBe(38);
    expect(t.bs).toBe(2);
  });

  it("counts overlapping out-of-play ranges once (never above 100%)", () => {
    const ctx = fixture();
    ctx.S.off = [[38, 55, "play"], [50, 60, "play"]];
    const t = timeline(ctx, 0);
    expect(t.inplay).toBe(38);
    expect(t.holes).toEqual([]);
    expect(t.fs).toBe(36);
    expect(chunkPercent(t)).toBe(100);
  });

  it("counts off-camera time only inside play", () => {
    const ctx = fixture();
    ctx.S.off = [[40, 50, "play"], [45, 60, "cam"]];
    const t = timeline(ctx, 0);
    expect(t.os).toBe(10);
  });
});

describe("questions", () => {
  it("after a No at A→B, asks about the piece that followed B instead of keeping it silently", () => {
    const chunk = buildChunk({
      k: 0,
      start: 0,
      dur: 60,
      frameRate: FPS,
      tracks: [walk("A", 0, 15, 100, 20), walk("B", 17, 30, 420, 20), walk("C", 32, 45, 700, 20)],
      crossings: [],
      sprites: {},
    });
    group("g1", ["A", "B", "C"], chunk, {
      junctions: [
        { a: "A", b: "B", gap: 2, dm: 0, d: 0.3, ask: true },
        { a: "B", b: "C", gap: 2, dm: 0, d: 0.3, ask: true },
      ],
    });
    const g = game();
    const ctx: Ctx = { game: g, CH: { 0: chunk }, S: newState(g) };
    Y(ctx, 0).cid = "g1";
    expect(questions(ctx, 0).map((j) => `${j.a}-${j.b}`)).toEqual(["A-B", "B-C"]);
    // The claimant says B is not them (the page puts j.b out).
    Y(ctx, 0).out.push("B");
    // C followed B, not A: it must be asked about, from the last piece that is still theirs.
    expect(questions(ctx, 0).map((j) => `${j.a}-${j.b}`)).toEqual(["A-C"]);
    Y(ctx, 0).out.push("C");
    expect(questions(ctx, 0)).toEqual([]);
  });

  it("asks the normal question for sequential pieces, and not once one is dropped", () => {
    const ctx = fixture();
    expect(questions(ctx, 0).map((j) => `${j.a}-${j.b}`)).toEqual(["A-B"]);
    Y(ctx, 0).out.push("B");
    expect(questions(ctx, 0)).toEqual([]);
  });

  it("skips and keeps overlapping pieces that are side by side on a calibrated pitch", () => {
    const ctx = fixture();
    ctx.CH[0].pieces.B.t0 = 18.5;
    ctx.game.pitch = {
      w: 105,
      h: 68,
      grid: [
        [[0, 0], [105, 0]],
        [[0, 68], [105, 68]],
      ],
    };
    ctx.CH[0].ov.A = [[19, 100, 300, 40, 100], [19.5, 100, 300, 40, 100]];
    ctx.CH[0].ov.B = [[19, 120, 300, 40, 100], [19.5, 120, 300, 40, 100]];

    expect(questions(ctx, 0)).toEqual([]);
    expect(Y(ctx, 0).out).not.toContain("B");
  });

  it("skips and marks overlapping pieces out when calibrated pitch shows they are far apart", () => {
    const ctx = fixture();
    ctx.CH[0].pieces.B.t0 = 18.5;
    ctx.game.pitch = {
      w: 105,
      h: 68,
      grid: [
        [[0, 0], [105, 0]],
        [[0, 68], [105, 68]],
      ],
    };
    ctx.CH[0].ov.A = [[19, 100, 300, 40, 100], [19.5, 100, 300, 40, 100]];
    ctx.CH[0].ov.B = [[19, 3000, 300, 40, 100], [19.5, 3000, 300, 40, 100]];

    expect(questions(ctx, 0)).toEqual([]);
    expect(Y(ctx, 0).out).toContain("B");
  });

  it("marks overlapping pieces out when no pitch model can establish side-by-side evidence", () => {
    const ctx = fixture();
    ctx.CH[0].pieces.B.t0 = 18.5;

    expect(questions(ctx, 0)).toEqual([]);
    expect(Y(ctx, 0).out).toContain("B");
  });
});

describe("overlapping seeded chains", () => {
  it("does not create a junction when the next chain starts over one second before the previous ends", () => {
    const chunk = buildChunk({
      k: 0,
      start: 0,
      dur: 60,
      frameRate: FPS,
      tracks: [walk("A", 0, 20, 100, 0), walk("B", 18, 40, 100, 0)],
      crossings: [],
      sprites: {},
    });

    groupChunk(chunk, [["A", "B"]]);

    const combined = chunk.groups.find((g) => g.members.includes("A") && g.members.includes("B"));
    expect(combined).toBeDefined();
    expect(combined?.junctions).toEqual([]);
  });
});

describe("tapSpan", () => {
  it("walks out from the tap until the track jumps further than a body can move", () => {
    const chunk = buildChunk({
      k: 0,
      start: 0,
      dur: 60,
      frameRate: FPS,
      tracks: [{
        id: "T",
        // steady 0-10 s, then an ID switch: the box jumps 2000 px at 10.5 s
        boxes: Array.from({ length: 401 }, (_, f) => ({ frame: f, x: f <= 200 ? 100 : 2100, y: 400, w: 40, h: 100 })),
      }],
      crossings: [],
      sprites: {},
    });
    const g = game();
    const ctx: Ctx = { game: g, CH: { 0: chunk }, S: newState(g) };
    expect(tapSpan(ctx, 0, "T", 5, { t0: 0, t1: 60, a: null, b: null })).toEqual([0, 10]);
    expect(tapSpan(ctx, 0, "T", 15, { t0: 12, t1: 60, a: null, b: null })).toEqual([12, 20]);
  });
});

describe("isSure", () => {
  it("needs a clear lead over the runner-up", () => {
    expect(isSure([{ d: -1.2 }, { d: 0.1 }])).toBe(true);
    expect(isSure([{ d: -1.2 }, { d: -0.8 }])).toBe(false);
    expect(isSure([{ d: 0.4 }, { d: 3 }])).toBe(false);
    expect(isSure([{ d: -0.5 }])).toBe(true);
    expect(isSure([{ d: null }])).toBe(false);
  });
});

describe("chainParts", () => {
  it("turns kept pieces into identity parts in absolute frames", () => {
    const ctx = fixture();
    expect(chainParts(ctx)).toEqual([
      { trackId: "A", fromFrame: 0, toFrame: 400 },
      { trackId: "B", fromFrame: 440, toFrame: 800 },
    ]);
    Y(ctx, 0).out.push("A");
    expect(chainParts(ctx).map((p) => p.trackId)).toEqual(["B"]);
  });

  it("keeps a tap as the stretch of the track it landed on", () => {
    const ctx = fixture();
    Y(ctx, 0).manual.push({ id: "m1", manual: true, t0: 50, t1: 55, a: [0, 0], b: [0, 0], h0: 100, h1: 100, img: null, src: "C" });
    expect(chainParts(ctx)).toContainEqual({ trackId: "C", fromFrame: 1000, toFrame: 1100 });
  });

  it("reports bench time as off-pitch spans", () => {
    const ctx = fixture();
    ctx.S.off = [[0, 5, "play"], [100, 200, "bench"], [150, 250, "bench"]];
    expect(benchSpansOut(ctx)).toEqual([{ fromSeconds: 100, toSeconds: 250 }]);
  });
});

describe("gameFromManifest", () => {
  const manifest = {
    duration: 1200,
    width: 4096,
    height: 1152,
    frameRate: 20,
    videoStartSeconds: 30,
    matchOffset: 5,
    segments: [
      { index: 1, startFrame: 12000, startSeconds: 600, endSeconds: 1200, frameRate: 25 },
      { index: 0, startFrame: 0, startSeconds: 0, endSeconds: 600, frameRate: 20 },
    ],
  } as unknown as TrackingManifest;

  it("orders chunks and marks the gaps between in-play spans as out of play", () => {
    const g = gameFromManifest(manifest, [[10, 300], [302, 900], [1000, 1150]]);
    expect(g.chunks.map((c) => c.k)).toEqual([0, 1]);
    expect(g.chunks.map((c) => c.frameRate)).toEqual([20, 25]);
    expect(g.total).toBe(1200);
    // the 2 s gap is too short to mark
    expect(g.outOfPlay).toEqual([[0, 10], [900, 1000], [1150, 1200]]);
  });

  it("shows stoppages, not every dead ball", () => {
    const g = gameFromManifest(manifest, [[10, 300], [308, 400], [420, 500], [510, 520], [590, 900], [940, 1200]]);
    // 300-308 is a restart; 500-590 merges across 10 s of play; 900-940 is 40 s, too short
    expect(g.outOfPlay).toEqual([[0, 10], [500, 590]]);
    expect(g.pitch).toBeNull();
  });

  it("marks nothing out of play when the bundle has no in-play spans", () => {
    const g = gameFromManifest(manifest, []);
    expect(g.outOfPlay).toEqual([]);
    expect(g.inplay).toEqual([[0, 1200]]);
  });
});

describe("splitAtColourJumps", () => {
  it("cuts a chain where a piece without pictures bridged two different shirts", () => {
    const ctx = fixture();
    const c = ctx.CH[0];
    const red = { to: [120, 190, 170] as [number, number, number], sh: [30, 128, 128] as [number, number, number], hi: new Array(32).fill(1 / 32), hr: 1 };
    const blue = { ...red, to: [80, 170, 55] as [number, number, number] };
    c.pieces.A.feat = red;
    c.pieces.B.feat = null;
    c.pieces.C.feat = blue;
    const out = splitAtColourJumps(c, { members: ["A", "B", "C"], junctions: [{ a: "A", b: "B", gap: 2, dm: 0, d: 1.4, ask: true }, { a: "B", b: "C", gap: 5, dm: 3, d: 1.4, ask: true }] }, 2.2);
    expect(out.map((x) => x.members)).toEqual([["A", "B"], ["C"]]);
    expect(out[0].junctions.map((j) => j.b)).toEqual(["B"]);
    c.pieces.C.feat = { ...red, to: [118, 189, 171] };
    expect(splitAtColourJumps(c, { members: ["A", "B", "C"], junctions: [] }, 2.2).length).toBe(1);
  });
});

describe("kitsFromPeople", () => {
  const g = (cid: string, dur: number) => ({ cid, dur, team: null as string | null, members: [cid], junctions: [], nb: [] });
  const sidecar = (rows: Array<[string, string | null, number]>) => ({
    pieces: {},
    groups: rows.map(([cid, team, L]) => ({ cid, dur: 1, team, torso: [L, 128, 128] as [number, number, number], members: [cid], junctions: [], nb: [] })),
  });

  it("makes kit tiles from the pipeline's labels, biggest first, and tags every group", () => {
    const chunk = { groups: [g("a", 500), g("b", 400), g("c", 300), g("d", 200), g("e", 100)] } as unknown as Parameters<typeof kitsFromPeople>[0];
    const kits = kitsFromPeople(chunk, sidecar([["a", "bib", 150], ["b", "bib", 150], ["c", "dark", 20], ["d", "dark", 20], ["e", "blue", 60]]));
    expect(kits?.separated).toBe(true);
    expect(kits?.groups.map((k) => k.key)).toEqual(["bib", "dark"]);
    expect(kits?.unreadableIds).toEqual(["e"]);
    expect(chunk.groups.map((x) => x.team)).toEqual(["bib", "bib", "dark", "dark", "blue"]);
  });

  it("gives up when only one kit has two people", () => {
    const chunk = { groups: [g("a", 500), g("b", 400), g("c", 300)] } as unknown as Parameters<typeof kitsFromPeople>[0];
    expect(kitsFromPeople(chunk, sidecar([["a", "dark", 20], ["b", "dark", 20], ["c", "light", 200]]))).toBeNull();
  });
});

describe("computeStats distance", () => {
  it("does not scale a few seconds of measured running up to a whole block of found time", () => {
    const chunk = buildChunk({
      k: 0,
      start: 0,
      dur: 600,
      frameRate: FPS,
      // ~3 m/s for 7.5 s: about 22 m measured.
      tracks: [walk("A", 0, 7.5, 100, 117)],
      crossings: [],
      sprites: {},
    });
    group("g1", ["A"], chunk);
    // The piece is credited for the whole block, but only 7.5 s of it was tracked cleanly.
    chunk.pieces.A.t1 = 600;
    const g = game(600);
    g.pitch = { w: 105, h: 68, grid: [[[0, 0], [105, 0]], [[0, 68], [105, 68]]] };
    const ctx: Ctx = { game: g, CH: { 0: chunk }, S: newState(g) };
    Y(ctx, 0).cid = "g1";
    const st = computeStats(ctx);
    expect(st.dist).toBeGreaterThan(15);
    expect(st.dist).toBeLessThan(30);
    // The headline km may fill short gaps, but never multiply a sliver of tracking 80-fold.
    expect(st.km).toBeLessThanOrEqual((st.dist / 1000) * 3 + 1e-9);
  });
});

describe("buildChunk at the end of a block", () => {
  it("keeps a track that runs past the block running to the block's end (19.99 fps)", () => {
    const fps = 19.99;
    const boxes = [];
    for (let f = 0; f <= Math.round(605 * fps); f++) boxes.push({ frame: f, x: 100, y: 400, w: 40, h: 100 });
    const chunk = buildChunk({ k: 0, start: 0, dur: 600, frameRate: fps, tracks: [{ id: "A", boxes }], crossings: [], sprites: {} });
    // Otherwise "Where were you?" asks about a hole at 9:59.65 that is the same player.
    expect(chunk.pieces.A.t1).toBeGreaterThan(599.9);
  });

  it("uses a segment's start frame and source rate for local overlay time", () => {
    const chunk = buildChunk({
      k: 1,
      start: 10,
      startFrame: 250,
      dur: 2,
      frameRate: 25,
      tracks: [{
        id: "A",
        boxes: [250, 275, 300].map((frame) => ({ frame, x: 100, y: 400, w: 40, h: 100 })),
      }],
      crossings: [{ frame: 275, trackId: "A", otherTrackId: "B" }],
      sprites: {},
    });
    expect(chunk.ov.A.map(([time]) => time)).toEqual([0, 1, 2]);
    expect(chunk.crossings).toEqual([{ t: 1, a: "A", b: "B" }]);
  });
});

describe("startClaimWithWindows run twice", () => {
  it("replaces the first booking's windows instead of stacking them (Back, then a different game)", () => {
    const ctx = orderFixture([600, 600, 600, 600]);
    expect(startClaimWithWindows(ctx, [[0, 600]])).toBe("kit");
    // The player goes back and picks the other game instead.
    expect(startClaimWithWindows(ctx, [[1200, 1800]])).toBe("kit");
    expect(ctx.S.order).toEqual([2]);
  });
});

describe("Not me on \"Is this you?\"", () => {
  it("does not offer the person just turned down again", () => {
    const ctx = fixture();
    expect(rankNext(ctx, 0).map(({ g }) => g.cid)).toContain("g1");
    clearPick(ctx, 0, "g1");
    expect(rankNext(ctx, 0).map(({ g }) => g.cid)).not.toContain("g1");
    // Picking again later in the same block still works; the rejection stays.
    Y(ctx, 0).cid = "g2";
    clearPick(ctx, 0);
    expect(rankNext(ctx, 0).map(({ g }) => g.cid)).not.toContain("g1");
  });
});
