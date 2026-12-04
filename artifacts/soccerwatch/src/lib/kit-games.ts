/**
 * Replay Cameras v2: the pure part of Games (library + one game).
 *
 * A game is a camera set-up (`camera_setups`). Its server status says where the set-up is; the
 * person wants to know where the *game* is, so this file turns the set-up into the steps of the
 * Veo-style flow (replay-cam-veo D56): Recording → Getting the footage → Preparing → Ready, with
 * the analysis tracked on its own line (off / waiting / queued / running / done / failed).
 *
 * No React, no fetch: everything here is tested in node (kit-games.test.ts).
 */
import { cameraAt, type CameraPoint } from "@/lib/follow-ball";

export type KitSetupStatusLike =
  | "setting_up" | "recording" | "measuring" | "measured" | "needs_look" | "approved" | "failed" | "cancelled";

/** Where the game is, as the person sees it. */
export type GamePhase = "not_started" | "recording" | "fetching" | "preparing" | "ready" | "failed" | "cancelled";

/** Where the analysis is. "waiting" = switched on, starts by itself once the footage is in. */
export type AnalysisPhase = "off" | "waiting" | "queued" | "running" | "done" | "failed";

/** The fields of a game both the list (GameSummary) and the set-up (KitSetup) carry. */
export type GameStateInput = {
  status: KitSetupStatusLike | string;
  startedAt: string | null;
  stoppedAt: string | null;
  endsAt: string | null;
  recordingId: number | null;
  videoId: string | null;
};

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : null;
};

export function gamePhase(g: GameStateInput, nowMs: number): GamePhase {
  switch (g.status) {
    case "setting_up":
      return "not_started";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "recording": {
      // The set-up stays "recording" after the whistle until the footage is in (cameraKits.ts syncSetup).
      const ends = ms(g.endsAt);
      if (g.stoppedAt || (ends != null && nowMs >= ends)) return "fetching";
      return "recording";
    }
    default:
      // measuring / measured / needs_look / approved: the footage is in. It plays once the
      // recording and its Bunny video exist; until then it is still being prepared.
      return g.recordingId != null && g.videoId ? "ready" : "preparing";
  }
}

export function analysisPhase(g: { analyse: boolean | null | undefined; analysisStatus: string | null }): AnalysisPhase {
  switch (g.analysisStatus) {
    case "queued":
    case "claimed":
      return "queued";
    case "running":
      return "running";
    case "succeeded":
      return "done";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      // No job yet. `analyse` is new (contract §2, default true); an older server leaves it out.
      return g.analyse === false ? "off" : "waiting";
  }
}

/** Steps of the progress card, in order. */
export const GAME_STEPS = ["recording", "fetching", "preparing", "ready"] as const;
export type GameStep = (typeof GAME_STEPS)[number];

/** Index of the current step in GAME_STEPS, or -1 when the game is off the happy path. */
export function stepIndex(phase: GamePhase): number {
  return (GAME_STEPS as readonly string[]).indexOf(phase);
}

/** Something on this game is still moving and the page should keep checking. */
export function isGameBusy(phase: GamePhase, analysis: AnalysisPhase): boolean {
  if (phase === "recording" || phase === "fetching" || phase === "preparing") return true;
  if (phase === "ready" && (analysis === "waiting" || analysis === "queued" || analysis === "running")) return true;
  return false;
}

/**
 * How often to check again. Getting the footage and preparing change within seconds (2.5 s, like
 * replay-cam-veo's library); a recording or an analysis takes an hour or more, so 10 s is plenty
 * there. `idleMs` is what a page wants when nothing moves (the library: 20 s; one game: stop).
 */
export function pollMsFor(phase: GamePhase, analysis: AnalysisPhase, idleMs: number | false): number | false {
  if (phase === "fetching" || phase === "preparing") return 2500;
  if (isGameBusy(phase, analysis)) return 10_000;
  return idleMs;
}

/** The library polls at the fastest rate any of its games needs, 20 s when all are settled. */
export function libraryPollMs(games: Array<GameStateInput & { analyse: boolean | null | undefined; analysisStatus: string | null }>, nowMs: number): number {
  let best = 20_000;
  for (const g of games) {
    const p = pollMsFor(gamePhase(g, nowMs), analysisPhase(g), 20_000);
    if (p !== false && p < best) best = p;
  }
  return best;
}

/** Length of the game in seconds: start to stop (or to the planned end, or to now while it records). */
export function gameDurationSeconds(g: Pick<GameStateInput, "startedAt" | "stoppedAt" | "endsAt">, nowMs: number): number | null {
  const start = ms(g.startedAt);
  if (start == null) return null;
  const stop = ms(g.stoppedAt);
  const ends = ms(g.endsAt);
  const end = stop ?? (ends != null ? Math.min(ends, nowMs) : nowMs);
  return Math.max(0, Math.round((end - start) / 1000));
}

/** 0:42, 12:05, 1:32:05. Always Western digits: the caller wraps it in dir="ltr". */
export function formatClock(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

// ─── Clips (replay-cam-veo D61: 8 s before to 4 s after where you are) ─────────────────────────

export const CLIP_BEFORE_S = 8;
export const CLIP_AFTER_S = 4;
export const CLIP_MIN_S = 1;
export const CLIP_MAX_S = 180;

export type ClipWindow = { from: number; to: number };

/** The default clip around the playhead, kept inside the game. */
export function clipWindowAround(playhead: number, durationS: number | null): ClipWindow {
  const end = durationS != null && durationS > 0 ? durationS : Number.POSITIVE_INFINITY;
  const t = Math.max(0, Math.min(Number.isFinite(playhead) ? playhead : 0, end));
  let from = Math.max(0, t - CLIP_BEFORE_S);
  let to = Math.min(end, t + CLIP_AFTER_S);
  if (to - from < CLIP_MIN_S) {
    if (from === 0) to = Math.min(end, from + CLIP_MIN_S);
    else from = Math.max(0, to - CLIP_MIN_S);
  }
  return { from: round1(from), to: round1(to) };
}

/** Move one end by `delta` seconds, keeping the clip between 1 s and 3 min and inside the game. */
export function nudgeClip(w: ClipWindow, which: "from" | "to", delta: number, durationS: number | null): ClipWindow {
  const end = durationS != null && durationS > 0 ? durationS : Number.POSITIVE_INFINITY;
  if (which === "from") {
    const from = Math.max(0, Math.max(w.to - CLIP_MAX_S, Math.min(w.to - CLIP_MIN_S, w.from + delta)));
    return { from: round1(from), to: w.to };
  }
  const to = Math.min(end, Math.min(w.from + CLIP_MAX_S, Math.max(w.from + CLIP_MIN_S, w.to + delta)));
  return { from: w.from, to: round1(to) };
}

/** Set one end to the playhead, same limits as nudgeClip. */
export function setClipEnd(w: ClipWindow, which: "from" | "to", playhead: number, durationS: number | null): ClipWindow {
  return nudgeClip(w, which, playhead - (which === "from" ? w.from : w.to), durationS);
}

/**
 * A user clip stores its start and end as 0..1 fractions of the recording (the API's
 * normalizeExportWindow and every player multiply them by the video's duration). Converts a
 * window in seconds with the video's real duration; null while that duration is unknown or
 * the window is empty.
 */
export function clipWindowToFractions(w: ClipWindow, videoDurationS: number | null | undefined): { startTime: number; endTime: number } | null {
  if (videoDurationS == null || !Number.isFinite(videoDurationS) || videoDurationS <= 0) return null;
  const startTime = Math.max(0, Math.min(1, w.from / videoDurationS));
  const endTime = Math.max(0, Math.min(1, w.to / videoDurationS));
  if (!(endTime > startTime)) return null;
  return { startTime, endTime };
}

/**
 * Seconds into the video for a stored clip. Fractions are multiplied by the video's duration
 * (null while it is unknown). Clips this tab saved before 2026-12-04 stored seconds; an end
 * past 1 can only be seconds, so those are read as they are.
 */
export function storedClipSeconds(startTime: number, endTime: number, videoDurationS: number | null | undefined): ClipWindow | null {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return null;
  if (endTime > 1) return { from: startTime, to: endTime };
  if (videoDurationS == null || !Number.isFinite(videoDurationS) || videoDurationS <= 0) return null;
  return { from: startTime * videoDurationS, to: endTime * videoDurationS };
}

export type ClipView = "follow" | "panorama";
export type CropKeyframe = { t: number; x: number; y: number; w: number; h: number };

/** Bunny's rendition of the Duo 3 panorama is 3840×1080. */
export const PANORAMA_ASPECT = 32 / 9;
const OUT_16_9 = 16 / 9;

/**
 * The crop a 16:9 clip is cut with (fractions of the full picture; see lib/cropFrame.ts).
 * - "panorama": the whole picture, letterboxed into 16:9 (a frame wider than the source is allowed).
 * - "follow": a full-height 16:9 window that follows the follow camera's path, keyframed every 0.5 s.
 *   Without a path it falls back to the whole picture, never a frozen crop (replay-cam-veo D64).
 */
export function clipCropPath(view: ClipView, w: ClipWindow, cameraPath: CameraPoint[] | null, srcAspect = PANORAMA_ASPECT): CropKeyframe[] {
  const len = Math.max(0.1, w.to - w.from);
  if (view === "panorama" || !cameraPath || cameraPath.length === 0) {
    const fw = 1;
    const fh = (fw * srcAspect) / OUT_16_9;
    const y = round4((1 - fh) / 2);
    return [{ t: 0, x: 0, y, w: fw, h: round4(fh) }, { t: 1, x: 0, y, w: fw, h: round4(fh) }];
  }
  const fw = OUT_16_9 / srcAspect;
  const steps = Math.max(1, Math.ceil(len / 0.5));
  const frames: CropKeyframe[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const frac = i / steps;
    const centre = cameraAt(cameraPath, w.from + frac * len);
    const x = Math.max(0, Math.min(1 - fw, centre - fw / 2));
    frames.push({ t: round4(frac), x: round4(x), y: 0, w: round4(fw), h: 1 });
  }
  return frames;
}

// ─── Pitch (contract P5, replay-cam-veo D60) ────────────────────────────────────────────────────

export type PitchState = "dots" | "dots_review" | "auto" | "none";

type PitchMarksLike = { verdict: "pass" | "review" | "fail" } | null | undefined;

/**
 * What this game's pitch is measured from. Dots that passed win; dots that need a look are still
 * used ("≈"); otherwise the automatic measuring from the analysis; otherwise nothing.
 */
export function pitchState(input: { pitch?: "dots" | "auto" | null; pitchMarks?: PitchMarksLike; hasModel?: boolean | null }): PitchState {
  const marks = input.pitchMarks;
  if (marks && marks.verdict === "pass") return "dots";
  if (marks && marks.verdict === "review") return "dots_review";
  if (input.pitch === "dots") return "dots";
  if (input.pitch === "auto" || input.hasModel) return "auto";
  return "none";
}

/** Metres (distances, speeds, heatmaps) are only worth showing on a trusted pitch; "≈" on review. */
export function metresTrust(state: PitchState): "trusted" | "approximate" | "hidden" {
  if (state === "dots" || state === "auto") return "trusted";
  if (state === "dots_review") return "approximate";
  return "hidden";
}

// ─── Share links (contract P8: 7 days) ──────────────────────────────────────────────────────────

/** Whole days left on a share link, rounded up; 0 once it has run out. */
export function shareDaysLeft(expiresAt: string | null | undefined, nowMs: number): number {
  const end = ms(expiresAt);
  if (end == null) return 0;
  return Math.max(0, Math.ceil((end - nowMs) / 86_400_000));
}

export function shareActive(share: { url: string; expiresAt: string } | null | undefined, nowMs: number): boolean {
  const end = ms(share?.expiresAt);
  return Boolean(share?.url) && end != null && end > nowMs;
}

/** The server answers with a path ("/w/<token>"); people copy a full link. */
export function absoluteUrl(pathOrUrl: string, origin: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${origin.replace(/\/$/, "")}/${pathOrUrl.replace(/^\//, "")}`;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}
