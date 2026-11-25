import { inPlaySec, kept, MIN_PLAYABLE_SECONDS, ovPos, Y, type Ctx } from "./claim";
import { OUT, overlapSeconds, union, type ManualPiece } from "./model";

/**
 * What the claim means to the rest of Replay.
 *
 * The identity board, player stats, earned clips and "claimed matches" all
 * read a claimant's identity row: parts of tracks, in absolute frames. Every
 * piece kept in the claim -- a whole track from a picked group, or the stretch
 * of a track a tap landed on -- becomes one part. A tap on empty grass has no
 * track and makes no part. Bench time becomes the claimant's off-pitch spans.
 */

export type ChainPartOut = { trackId: string; fromFrame: number; toFrame: number };
export type RosterPartIn = { trackId: string; fromFrame: number; toFrame: number };

function chunkRate(ctx: Ctx, k: number): number {
  const rate = ctx.CH[k]?.frameRate ?? ctx.game.chunks?.find((chunk) => chunk.k === k)?.frameRate ?? ctx.game.frameRate;
  return Number.isFinite(rate) && rate > 0 ? rate : 20;
}

function frameAtChunkTime(ctx: Ctx, k: number, time: number): number {
  const meta = ctx.game.chunks?.find((chunk) => chunk.k === k);
  const fps = chunkRate(ctx, k);
  const anchor = meta?.startFrame ?? Math.round((meta?.start ?? 0) * fps);
  return anchor + Math.round((time - (meta?.start ?? 0)) * fps);
}

function frameAtChunkTimeCeil(ctx: Ctx, k: number, time: number): number {
  const meta = ctx.game.chunks?.find((chunk) => chunk.k === k);
  const fps = chunkRate(ctx, k);
  const anchor = meta?.startFrame ?? Math.round((meta?.start ?? 0) * fps);
  return anchor + Math.ceil((time - (meta?.start ?? 0)) * fps);
}

function timeAtChunkFrame(ctx: Ctx, k: number, frame: number): number {
  const meta = ctx.game.chunks?.find((chunk) => chunk.k === k);
  const fps = chunkRate(ctx, k);
  const anchor = meta?.startFrame ?? Math.round((meta?.start ?? 0) * fps);
  return (meta?.start ?? 0) + (frame - anchor) / fps;
}

/** Drop sub-10-second roster fragments that overlap a longer piece in the same card/chunk. */
export function dropOverlappingShortRosterParts(
  parts: RosterPartIn[],
  frameRate: number,
): RosterPartIn[] {
  const fps = frameRate > 0 ? frameRate : 20;
  return parts.filter((part, index) => {
    const duration = part.toFrame - part.fromFrame;
    if (duration / fps >= 10) return true;
    return !parts.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      const otherDuration = other.toFrame - other.fromFrame;
      return otherDuration > duration
        && Math.max(part.fromFrame, other.fromFrame) < Math.min(part.toFrame, other.toFrame);
    });
  });
}

function rosterManualId(part: { trackId: string; fromFrame: number; toFrame: number }): string {
  return `roster:${part.trackId}:${part.fromFrame}:${part.toFrame}`;
}

/** Convert exact roster ranges into reviewable pieces as their chunks load. */
export function materializeRosterParts(ctx: Ctx, k: number): void {
  const chunk = ctx.CH[k];
  if (!chunk) return;
  const answers = Y(ctx, k);
  const pending = answers.rosterParts ?? [];
  const unresolved: typeof pending = [];
  const fps = chunk.frameRate > 0 ? chunk.frameRate : chunkRate(ctx, k);

  for (const part of pending) {
    const id = rosterManualId(part);
    if (answers.manual.some((piece) => piece.id === id)) continue;
    const source = chunk.pieces[part.trackId];
    if (!source) {
      unresolved.push(part);
      continue;
    }
    const anchor = chunk.startFrame ?? Math.round(chunk.start * fps);
    const t0 = Math.max(source.t0, (part.fromFrame - anchor) / fps);
    const t1 = Math.min(source.t1, (part.toFrame - anchor) / fps);
    if (t1 <= t0) {
      unresolved.push(part);
      continue;
    }
    const start = ovPos(ctx, k, part.trackId, t0);
    const end = ovPos(ctx, k, part.trackId, t1);
    const piece: ManualPiece = {
      id,
      manual: true,
      t0,
      t1,
      a: start?.foot ?? source.a,
      b: end?.foot ?? source.b,
      h0: start?.h ?? source.h0,
      h1: end?.h ?? source.h1,
      img: source.img,
      s: source.s,
      e: source.e,
      src: part.trackId,
    };
    answers.manual.push(piece);
  }
  answers.rosterParts = unresolved;
}

/** Save exact roster ranges and materialize them immediately when the chunk is already loaded. */
export function seedRosterParts(ctx: Ctx, k: number, parts: RosterPartIn[]): void {
  Y(ctx, k).rosterParts = parts;
  materializeRosterParts(ctx, k);
}

/** Seconds of this player's roster ranges that remain after out-of-play ranges are removed. */
export function rosterPartSeconds(ctx: Ctx, k: number, parts: RosterPartIn[]): number {
  const chunk = ctx.game.chunks.find((candidate) => candidate.k === k);
  if (!chunk || !parts.length) return 0;
  const fps = chunkRate(ctx, k);
  const ranges = union(parts.flatMap((part) => {
    const start = Math.max(chunk.start, timeAtChunkFrame(ctx, k, part.fromFrame));
    const end = Math.min(chunk.start + chunk.dur, timeAtChunkFrame(ctx, k, part.toFrame));
    return end > start ? [[start, end] as [number, number]] : [];
  }));
  const out = union(ctx.S.off.filter((range) => OUT(range[2])).map(([start, end]) => [start, end] as [number, number]));
  return ranges.reduce(
    (seconds, [start, end]) => seconds + Math.max(0, end - start - overlapSeconds(start, end, out)),
    0,
  );
}

/** First playable chunk with enough roster footage, or the best positive playable score. */
export function firstRosterChunk(
  ctx: Ctx,
  byChunk: Map<number, RosterPartIn[]>,
): number | null {
  const available = ctx.game.chunks.filter(
    ({ k }) =>
      byChunk.has(k) &&
      !Y(ctx, k).skipped &&
      inPlaySec(ctx, k) >= MIN_PLAYABLE_SECONDS,
  );
  if (!available.length) return null;
  const scores = available.map(({ k }) => ({
    k,
    seconds: rosterPartSeconds(ctx, k, byChunk.get(k) ?? []),
  }));
  const firstQualified = scores.find(({ seconds }) => seconds >= MIN_PLAYABLE_SECONDS);
  if (firstQualified) return firstQualified.k;
  const best = scores.reduce((winner, current) => current.seconds > winner.seconds ? current : winner);
  return best.seconds > 0 ? best.k : null;
}

export function chainParts(ctx: Ctx): ChainPartOut[] {
  const windows = ctx.S.windowRanges ?? [];
  const clip = (k: number, fromFrame: number, toFrame: number): Array<[number, number]> => {
    if (!windows.length) return [[fromFrame, toFrame]];
    return windows.flatMap(([start, end]) => {
      const from = Math.max(fromFrame, frameAtChunkTimeCeil(ctx, k, start));
      const to = Math.min(toFrame, frameAtChunkTimeCeil(ctx, k, end) - 1);
      return to > from ? [[from, to] as [number, number]] : [];
    });
  };
  const byTrack = new Map<string, Array<[number, number]>>();
  for (const key of Object.keys(ctx.S.you)) {
    const k = Number(key);
    const y = ctx.S.you[key];
    const chunk = ctx.CH[k];
    const fps = chunkRate(ctx, k);
    if (y.skipped) continue;
    if (chunk) {
      for (const p of kept(ctx, k)) {
        const trackId = p.manual ? p.src : p.id;
        if (!trackId) continue;
        const from = frameAtChunkTime(ctx, k, chunk.start + p.t0);
        const to = frameAtChunkTime(ctx, k, chunk.start + p.t1);
        if (to <= from) continue;
        byTrack.set(trackId, [...(byTrack.get(trackId) ?? []), ...clip(k, from, to)]);
      }
    }
    for (const part of y.rosterParts ?? []) {
      if (part.toFrame <= part.fromFrame) continue;
      byTrack.set(part.trackId, [
        ...(byTrack.get(part.trackId) ?? []),
        ...clip(k, part.fromFrame, part.toFrame),
      ]);
    }
  }
  const parts: ChainPartOut[] = [];
  for (const [trackId, spans] of byTrack) {
    for (const [fromFrame, toFrame] of union(spans)) parts.push({ trackId, fromFrame, toFrame });
  }
  return parts.sort((a, b) => a.fromFrame - b.fromFrame || a.trackId.localeCompare(b.trackId));
}

/** Bench time, in tracking seconds, as the claimant's off-pitch spans. */
export function benchSpansOut(ctx: Ctx): Array<{ fromSeconds: number; toSeconds: number }> {
  return union(ctx.S.off.filter((r) => r[2] === "bench").map((r) => [r[0], r[1]] as [number, number]))
    .map(([fromSeconds, toSeconds]) => ({ fromSeconds, toSeconds }));
}
