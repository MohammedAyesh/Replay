import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Router, type IRouter, type Request, type Response } from "express";

import { z } from "zod";
import { COACH_TAG_PRESETS, coachBoardRosterIds, coachBoardSchema, coachNoteInputSchema, tagClip, type CoachNote } from "@workspace/api-zod";
import {
  academiesTable,
  academyCoachNotesTable,
  academyPlayersTable,
  academySessionsTable,
  academySquadsTable,
  db,
  recordingTrackingBundlesTable,
  usersTable,
  type AcademyCoachNote,
} from "@workspace/db";
import { resolveBindings } from "../lib/academyMatchStats";
import { boardForRoster, buildCoachAnalysis, familyRosterIds, trainingRosterFlags } from "../lib/coachAnalysis";
import { ballInWindow, rosterBoxes, trackIndex } from "../lib/coachTracks";
import { recordingBall } from "../lib/creative/framing";
import { logger } from "../lib/logger";
import { loadRecordingPlay } from "../lib/matchPlayLoad";
import { labToHex } from "../lib/matchPlay";
import { matchTrainingGroups } from "../lib/matchRoster";
import { readMatchWindow } from "../lib/matchWindow";
import { recordingStart } from "../lib/phoneMedia";
import { normaliseSegments, trainingSplitsInput, withTrainingEdits } from "../lib/trainingEdits";
import {
  consoleSession,
  familyCanSee,
  familyViewer,
  loadContext,
  loadSession,
  type MatchContext,
} from "./academyMatches";

/**
 * Coach board (academy console → Matches → Coach view).
 *
 * Staff (owner, managers, coaches who see Matches):
 *   GET    …/matches/:sessionId/coach                  the video, every tracked player (named when bound), notes
 *   GET    …/matches/:sessionId/coach/tracks?from&to   players' boxes and the ball through ≤ 120 s of video
 *   GET    …/matches/:sessionId/coach/analysis         the camera's pitch model, sides, ends, training flags
 *   POST   …/matches/:sessionId/coach/notes            save a moment (drawings, spotlights, comment)
 *   PATCH  …/matches/:sessionId/coach/notes/:noteId    change it (its author or the owner)
 *   DELETE …/matches/:sessionId/coach/notes/:noteId    remove it (its author or the owner)
 *   PUT    …/matches/:sessionId/coach/splits           the coach's own split of a training into parts
 *   DELETE …/matches/:sessionId/coach/splits           back to the analysis's split
 *   GET    …/matches/:sessionId/coach/tags             the session's live tags and its squad (the phone page)
 *   POST   …/matches/:sessionId/coach/tags             tag a moment now, during the session
 *   PATCH  …/matches/:sessionId/coach/tags/:noteId     say who it was and how it went
 *
 * A live tag is an unshared note whose board carries `tag.at` (wall clock). Until the coach
 * finishes it in Coach view, its clip is placed from the recording's start each time it is read,
 * so a tag made before the video existed lands in the right place once it does.
 *
 * Families (a parent, or the player himself):
 *   GET /academy/family/coach-notes                              shared notes about the viewer's children
 *   GET /academy/family/coach-notes/:noteId                      one, with its match's video
 *   GET /academy/family/coach-notes/:noteId/tracks?from&to       the players the note points at only, inside the note
 *   GET /academy/family/coach-notes/:noteId/analysis             the pitch model, and sides for those players
 *
 * A note reaches a family only when the coach shares it AND tags one of their
 * children; the video is the session's own recording (canViewPinnedAcademyRecording).
 */

const router: IRouter = Router();
const base = "/academy/console/academies/:academyId/matches/:sessionId/coach";

const MAX_WINDOW_SECONDS = 120;
/** A family's tracks: the note's moment, a little before and its whole play-through. */
const FAMILY_LEAD_SECONDS = 3;
const FAMILY_MAX_SECONDS = 60;

function intParam(value: unknown): number | null {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function secondsParam(value: unknown): number | null {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function failed(res: Response, error: unknown, what: string) {
  logger.error({ error: (error as Error)?.message }, what);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong. Try again." });
}

type VideoView = {
  recordingId: number;
  videoUrl: string;
  videoStartSeconds: number;
  width: number;
  height: number;
  fps: number;
  segments: Array<{ startSeconds: number; endSeconds: number; frameRate?: number }>;
  /** seconds of video */
  duration: number | null;
  /** the match itself inside the recording, video seconds; null: the whole recording */
  matchWindow: { from: number; to: number } | null;
};

function videoView(ctx: MatchContext): VideoView | null {
  const recording = ctx.recordings.find((r) => r.id === ctx.recordingId);
  if (!recording?.videoUrl) return null;
  const m = ctx.bundle?.manifest;
  const offset = m?.videoStartSeconds ?? 0;
  const window = m ? readMatchWindow(m) : null;
  return {
    recordingId: recording.id,
    videoUrl: recording.videoUrl,
    videoStartSeconds: offset,
    width: m?.width ?? 3840,
    height: m?.height ?? 1080,
    fps: m?.frameRate && m.frameRate > 0 ? m.frameRate : 20,
    segments: m?.segments.map(({ startSeconds, endSeconds, frameRate }) => ({ startSeconds, endSeconds, frameRate })) ?? [],
    duration: m ? m.duration + offset : null,
    matchWindow: window ? { from: Math.round((window.startSeconds + offset) * 10) / 10, to: Math.round((window.endSeconds + offset) * 10) / 10 } : null,
  };
}

export type CoachPlayerView = {
  rosterId: string;
  /** the shirt number the analysis read (or its best guess), as text */
  number: string | null;
  minutes: number;
  /** the academy player the owner's line-up bound to this track, when there is one */
  playerId: number | null;
  name: string | null;
  shirtNumber: number | null;
  /** the analysis read a shirt number on him and kept it (not just a candidate, not dropped) */
  numbered?: boolean;
  /** when he is on camera, video seconds [from, to], merged across small gaps (Coach view's "find him") */
  spans?: Array<[number, number]>;
};

/** A roster player's time on camera as video-second spans, gaps under `mergeGap` joined, at most `max`. */
export function cameraSpans(
  parts: ReadonlyArray<{ trackId?: string; fromFrame: number; toFrame: number }>,
  clock: {
    frameRate: number;
    videoStartSeconds?: number | null;
    segments?: ReadonlyArray<{ index: number; startFrame: number; startSeconds: number; frameRate?: number }>;
  },
  mergeGap = 3,
  max = 120,
): Array<[number, number]> {
  const offset = clock.videoStartSeconds ?? 0;
  const at = (frame: number, trackId?: string) => {
    const index = Number(/^s(\d+):/.exec(trackId ?? "")?.[1]);
    const segment = Number.isFinite(index) ? clock.segments?.find((item) => item.index === index) : undefined;
    const fps = segment?.frameRate && segment.frameRate > 0
      ? segment.frameRate
      : clock.frameRate > 0 ? clock.frameRate : 20;
    return (segment ? segment.startSeconds + (frame - segment.startFrame) / fps : frame / fps) + offset;
  };
  const raw = parts
    .filter((p) => Number.isFinite(p.fromFrame) && Number.isFinite(p.toFrame) && p.toFrame >= p.fromFrame)
    .map((p) => [at(p.fromFrame, p.trackId), at(p.toFrame, p.trackId)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of raw) {
    const last = out[out.length - 1];
    if (last && a - last[1] <= mergeGap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  // Too many: keep the longest, in time order.
  const kept = out.length <= max ? out : [...out].sort((x, y) => (y[1] - y[0]) - (x[1] - x[0])).slice(0, max).sort((x, y) => x[0] - y[0]);
  return kept.map(([a, b]) => [Math.round(a * 10) / 10, Math.round(b * 10) / 10]);
}

/** Every tracked player, ours first (named, by shirt number), then the rest by time on camera. */
export function coachPlayers(ctx: Pick<MatchContext, "roster" | "lineup"> & { bundle?: MatchContext["bundle"] }, trainingAdultIds: ReadonlySet<string> = new Set()): CoachPlayerView[] {
  if (!ctx.roster) return [];
  const bindings = resolveBindings(ctx.lineup, ctx.roster, trainingAdultIds);
  const byRoster = new Map(bindings.map((b) => [b.rosterPlayerId, b.playerId]));
  const lineup = new Map(ctx.lineup.map((l) => [l.playerId, l]));
  const out = ctx.roster.players.map((p) => {
    const playerId = byRoster.get(p.id) ?? null;
    const entry = playerId ? lineup.get(playerId) : undefined;
    return {
      rosterId: p.id,
      number: p.numberDropped ? null : p.number ?? p.numberCandidate ?? null,
      minutes: Math.round(p.minutes * 10) / 10,
      playerId,
      name: entry?.name ?? null,
      shirtNumber: p.numberDropped ? null : entry?.shirtNumber ?? null,
      numbered: Boolean(p.number) && !p.numberDropped,
      ...(ctx.bundle ? { spans: cameraSpans(p.parts, ctx.bundle.manifest) } : {}),
    };
  });
  return out.sort((a, b) => {
    if ((a.playerId === null) !== (b.playerId === null)) return a.playerId === null ? 1 : -1;
    if (a.playerId !== null) return (a.shirtNumber ?? 999) - (b.shirtNumber ?? 999) || (a.name ?? "").localeCompare(b.name ?? "");
    return b.minutes - a.minutes;
  });
}

function noteView(row: AcademyCoachNote & { authorName?: string | null }, viewerId: number | null): CoachNote {
  const board = coachBoardSchema.safeParse(row.board);
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    atMs: row.atMs,
    endMs: row.endMs,
    board: board.success ? board.data : { v: 1, shapes: [], spotlights: [] },
    playerIds: Array.isArray(row.playerIds) ? row.playerIds.filter((n) => Number.isSafeInteger(n)) : [],
    shared: row.shared,
    author: row.authorName ?? null,
    mine: viewerId !== null && row.createdBy === viewerId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function notesFor(sessionId: number, viewerId: number) {
  const rows = await db.select({ note: academyCoachNotesTable, authorName: usersTable.name })
    .from(academyCoachNotesTable)
    .leftJoin(usersTable, eq(usersTable.id, academyCoachNotesTable.createdBy))
    .where(eq(academyCoachNotesTable.sessionId, sessionId))
    .orderBy(asc(academyCoachNotesTable.atMs), asc(academyCoachNotesTable.id))
    .limit(500);
  return rows.map((r) => noteView({ ...r.note, authorName: r.authorName }, viewerId));
}

/** When the session's video starts (epoch ms): its recording's date and slot, or the session's planned start. */
export function videoStartMs(ctx: Pick<MatchContext, "recordings" | "recordingId" | "session">): number {
  const rec = ctx.recordings.find((r) => r.id === ctx.recordingId);
  return (rec ? recordingStart(rec.date, rec.timeSlot)?.getTime() : null) ?? ctx.session.startsAt.getTime();
}

/** Unfinished live tags, placed on the video from their wall-clock time. */
export function placeTags(notes: CoachNote[], startMs: number): CoachNote[] {
  return notes.map((n) => {
    const clip = n.board.tag ? tagClip(n.board.tag.at, startMs) : null;
    return clip ? { ...n, ...clip } : n;
  }).sort((a, b) => a.atMs - b.atMs || a.id - b.id);
}

/** Players tagged on a note must be this academy's. */
async function academyPlayerIds(academyId: number, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const rows = await db.select({ id: academyPlayersTable.id }).from(academyPlayersTable)
    .where(and(eq(academyPlayersTable.academyId, academyId), inArray(academyPlayersTable.id, ids)));
  const ok = new Set(rows.map((r) => r.id));
  return [...new Set(ids)].filter((id) => ok.has(id));
}

router.get(base, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  try {
    const ctx = await loadContext(found.session);
    let trainingAdultIds = new Set<string>();
    if (ctx.roster?.training && ctx.recordingId) {
      try {
        const play = await loadRecordingPlay(ctx.recordingId, { keepSegments: true });
        if (play) {
          trainingAdultIds = new Set([...trainingRosterFlags(play, ctx.roster).entries()]
            .filter(([, flags]) => flags.adult === true)
            .map(([id]) => id));
        }
      } catch (error) {
        logger.warn({ sessionId: found.session.id, error: (error as Error).message }, "Coach board training flags unavailable");
      }
    }
    const selectedRecording = ctx.recordings.find((recording) => recording.id === ctx.recordingId);
    const analysisTraining = ctx.roster?.training
      ? {
          groups: matchTrainingGroups(ctx.roster).map((group) => ({
            id: group.id,
            name: group.name,
            color: group.torso ? labToHex(group.torso) : null,
          })),
          segments: ctx.roster.training.segments ?? [],
          games: ctx.roster.training.games ?? [],
          ground: typeof ctx.roster.training.ground === "string" ? ctx.roster.training.ground : null,
          recordingDate: selectedRecording?.date ?? null,
          recordingTimeSlot: selectedRecording?.timeSlot ?? null,
        }
      : null;
    // A coach's own split wins over the analysis's (and gives a session without one a timeline).
    const training = withTrainingEdits(analysisTraining, ctx.bundle?.manifest.trainingEdits, () => ({
      groups: [], segments: [], games: [], ground: null,
      recordingDate: selectedRecording?.date ?? null, recordingTimeSlot: selectedRecording?.timeSlot ?? null,
    }));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      session: {
        id: found.session.id,
        type: found.session.type,
        squadName: found.session.squadName,
        startsAt: found.session.startsAt,
        opponent: found.session.opponent,
        ownScore: found.session.ownScore,
        opponentScore: found.session.opponentScore,
        location: found.session.location,
      },
      role: found.isOwner ? "owner" : "staff",
      video: videoView(ctx),
      analysed: Boolean(ctx.bundle && ctx.roster),
      players: coachPlayers(ctx, trainingAdultIds),
      lineup: ctx.lineup.filter((l) => l.inSquad).map((l) => ({ playerId: l.playerId, name: l.name, shirtNumber: l.shirtNumber })),
      training,
      notes: placeTags(await notesFor(found.session.id, found.user.id), videoStartMs(ctx)),
    });
  } catch (error) {
    failed(res, error, "Coach board: match failed");
  }
});

/** Boxes of the players in `only` (or everyone), and the ball, through [from, to] video seconds. */
async function tracksFor(ctx: MatchContext, from: number, to: number, only?: ReadonlySet<string>) {
  if (!ctx.recordingId || !ctx.roster) return null;
  const play = await loadRecordingPlay(ctx.recordingId, { keepSegments: true });
  if (!play?.segments) return null;
  const m = play.manifest;
  const players = rosterBoxes(trackIndex(play.segments), ctx.roster, m, from, to, { only, perSecond: 10 });
  const ball = ballInWindow(await recordingBall(ctx.recordingId).catch(() => null), from, to);
  return { from, to, players, ball };
}

/** The coach tools' analysis: the pitch model, every player's side and training flags. */
async function analysisFor(ctx: MatchContext, only?: ReadonlySet<string>) {
  if (!ctx.recordingId || !ctx.roster) return null;
  const play = await loadRecordingPlay(ctx.recordingId, { keepSegments: true });
  if (!play) return null;
  const trainingAdultIds = new Set([...trainingRosterFlags(play, ctx.roster).entries()]
    .filter(([, flags]) => flags.adult === true)
    .map(([id]) => id));
  const bound = new Set(resolveBindings(ctx.lineup, ctx.roster, trainingAdultIds).map((b) => b.rosterPlayerId));
  return buildCoachAnalysis(play, ctx.roster, bound, { only });
}

function windowParams(req: Request, res: Response, max: number): { from: number; to: number } | null {
  const from = secondsParam(req.query.from);
  const to = secondsParam(req.query.to);
  if (from === null || to === null || to <= from || to - from > max) {
    res.status(400).json({ error: `Ask for at most ${max} seconds of video` });
    return null;
  }
  return { from, to };
}

router.get(`${base}/tracks`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  const window = windowParams(req, res, MAX_WINDOW_SECONDS);
  if (!window) return;
  try {
    const ctx = await loadContext(found.session);
    const out = await tracksFor(ctx, window.from, window.to);
    if (!out) { res.status(404).json({ error: "This match has not been analysed" }); return; }
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json(out);
  } catch (error) {
    failed(res, error, "Coach board: tracks failed");
  }
});

router.get(`${base}/analysis`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  try {
    const ctx = await loadContext(found.session);
    const out = await analysisFor(ctx);
    if (!out) { res.status(404).json({ error: "This match has not been analysed" }); return; }
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json(out);
  } catch (error) {
    failed(res, error, "Coach board: analysis failed");
  }
});

router.post(`${base}/notes`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  const body = coachNoteInputSchema.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "That note could not be saved", issues: body.error.issues.slice(0, 5) }); return; }
  try {
    const ctx = await loadContext(found.session);
    const b = body.data;
    const [row] = await db.insert(academyCoachNotesTable).values({
      academyId: found.academyId,
      sessionId: found.session.id,
      recordingId: ctx.recordingId,
      title: b.title,
      body: b.body ?? null,
      atMs: b.atMs,
      endMs: b.endMs !== null && b.endMs !== undefined && b.endMs > b.atMs ? b.endMs : null,
      board: boardForRoster(b.board, ctx),
      playerIds: await academyPlayerIds(found.academyId, b.playerIds),
      shared: b.shared,
      createdBy: found.user.id,
    }).returning();
    res.status(201).json({ note: noteView({ ...row, authorName: found.user.name ?? null }, found.user.id) });
  } catch (error) {
    failed(res, error, "Coach board: save failed");
  }
});

async function editableNote(req: Request, res: Response) {
  const found = await consoleSession(req, res);
  if (!found) return null;
  const noteId = intParam(req.params.noteId);
  const [row] = noteId
    ? await db.select().from(academyCoachNotesTable).where(and(eq(academyCoachNotesTable.id, noteId), eq(academyCoachNotesTable.sessionId, found.session.id)))
    : [];
  if (!row) { res.status(404).json({ error: "Note not found" }); return null; }
  if (row.createdBy !== found.user.id && !found.isOwner) { res.status(403).json({ error: "Only its author or the owner can change a note" }); return null; }
  return { ...found, row };
}

const patchBody = coachNoteInputSchema.partial();

router.patch(`${base}/notes/:noteId`, async (req, res): Promise<void> => {
  const found = await editableNote(req, res);
  if (!found) return;
  const body = patchBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "That change could not be saved", issues: body.error.issues.slice(0, 5) }); return; }
  try {
    const b = body.data;
    const set: Partial<typeof academyCoachNotesTable.$inferInsert> = { updatedAt: new Date() };
    if (b.title !== undefined) set.title = b.title;
    if (b.body !== undefined) set.body = b.body ?? null;
    if (b.atMs !== undefined) set.atMs = b.atMs;
    if (b.endMs !== undefined) set.endMs = b.endMs ?? null;
    if (b.shared !== undefined) set.shared = b.shared;
    if (b.playerIds !== undefined) set.playerIds = await academyPlayerIds(found.academyId, b.playerIds);
    if (b.board !== undefined) set.board = boardForRoster(b.board, await loadContext(found.session));
    const atMs = set.atMs ?? found.row.atMs;
    if (set.endMs !== undefined && set.endMs !== null && set.endMs <= atMs) set.endMs = null;
    const [row] = await db.update(academyCoachNotesTable).set(set).where(eq(academyCoachNotesTable.id, found.row.id)).returning();
    const [author] = row.createdBy ? await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, row.createdBy)) : [];
    res.json({ note: noteView({ ...row, authorName: author?.name ?? null }, found.user.id) });
  } catch (error) {
    failed(res, error, "Coach board: change failed");
  }
});

router.delete(`${base}/notes/:noteId`, async (req, res): Promise<void> => {
  const found = await editableNote(req, res);
  if (!found) return;
  try {
    await db.delete(academyCoachNotesTable).where(eq(academyCoachNotesTable.id, found.row.id));
    res.status(204).end();
  } catch (error) {
    failed(res, error, "Coach board: delete failed");
  }
});

// ─── The coach's split of a training ───────────────────────────────────────────

router.put(`${base}/splits`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  const body = trainingSplitsInput.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Those parts could not be saved" }); return; }
  try {
    const ctx = await loadContext(found.session);
    if (!ctx.bundle) { res.status(409).json({ error: "This session's video has not been analysed yet" }); return; }
    const segments = normaliseSegments(body.data.segments, ctx.bundle.manifest.duration);
    const trainingEdits = { segments, by: found.user.id, at: new Date().toISOString() };
    await db.update(recordingTrackingBundlesTable)
      .set({ manifest: { ...ctx.bundle.manifest, trainingEdits } })
      .where(eq(recordingTrackingBundlesTable.id, ctx.bundle.id));
    res.json({ segments, editedAt: trainingEdits.at });
  } catch (error) {
    failed(res, error, "Coach splits: save failed");
  }
});

router.delete(`${base}/splits`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  try {
    const ctx = await loadContext(found.session);
    if (ctx.bundle?.manifest.trainingEdits) {
      const { trainingEdits: _drop, ...manifest } = ctx.bundle.manifest;
      await db.update(recordingTrackingBundlesTable).set({ manifest }).where(eq(recordingTrackingBundlesTable.id, ctx.bundle.id));
    }
    res.status(204).end();
  } catch (error) {
    failed(res, error, "Coach splits: reset failed");
  }
});

// ─── Live tags (the coach's phone, during the session) ──────────────────────────

const TAG_MAX_SKEW_MS = 10 * 60_000;
const tagBody = z.object({
  /** when the coach tapped (his phone's clock); far from now, the server's clock is used */
  at: z.string().max(40).optional(),
  playerId: z.number().int().positive().nullable().optional(),
  preset: z.enum(COACH_TAG_PRESETS).nullable().optional(),
  title: z.string().max(120).optional(),
});

/** The tap's time: the phone's, unless it is more than 10 minutes from the server's. */
export function tagTime(at: string | undefined, now = Date.now()): string {
  const t = at ? Date.parse(at) : Number.NaN;
  return new Date(Number.isFinite(t) && Math.abs(t - now) <= TAG_MAX_SKEW_MS ? t : now).toISOString();
}

function tagView(n: CoachNote) {
  return { id: n.id, at: n.board.tag?.at ?? null, title: n.title, playerId: n.playerIds[0] ?? null, preset: n.board.tag?.preset ?? null, mine: n.mine };
}

router.get(`${base}/tags`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  try {
    const ctx = await loadContext(found.session);
    const notes = (await notesFor(found.session.id, found.user.id)).filter((n) => n.board.tag);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      session: { id: found.session.id, type: found.session.type, squadName: found.session.squadName, startsAt: found.session.startsAt, endsAt: found.session.endsAt },
      lineup: ctx.lineup.filter((l) => l.inSquad).map((l) => ({ playerId: l.playerId, name: l.name, shirtNumber: l.shirtNumber })),
      tags: notes.map(tagView).sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? "")),
    });
  } catch (error) {
    failed(res, error, "Coach tags: list failed");
  }
});

router.post(`${base}/tags`, async (req, res): Promise<void> => {
  const found = await consoleSession(req, res);
  if (!found) return;
  const body = tagBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "That moment could not be saved" }); return; }
  try {
    const ctx = await loadContext(found.session);
    const at = tagTime(body.data.at);
    const clip = tagClip(at, videoStartMs(ctx))!;
    const [row] = await db.insert(academyCoachNotesTable).values({
      academyId: found.academyId,
      sessionId: found.session.id,
      recordingId: ctx.recordingId,
      title: body.data.title ?? "",
      body: null,
      ...clip,
      board: { v: 1, shapes: [], spotlights: [], tag: { at, preset: body.data.preset ?? null } },
      playerIds: body.data.playerId ? await academyPlayerIds(found.academyId, [body.data.playerId]) : [],
      shared: false,
      createdBy: found.user.id,
    }).returning();
    res.status(201).json({ tag: tagView(noteView({ ...row, authorName: found.user.name ?? null }, found.user.id)) });
  } catch (error) {
    failed(res, error, "Coach tags: save failed");
  }
});

router.patch(`${base}/tags/:noteId`, async (req, res): Promise<void> => {
  const found = await editableNote(req, res);
  if (!found) return;
  const board = coachBoardSchema.safeParse(found.row.board);
  if (!board.success || !board.data.tag) { res.status(409).json({ error: "This moment was already finished in Coach view" }); return; }
  const body = tagBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "That change could not be saved" }); return; }
  try {
    const b = body.data;
    const set: Partial<typeof academyCoachNotesTable.$inferInsert> = { updatedAt: new Date() };
    if (b.title !== undefined) set.title = b.title;
    if (b.playerId !== undefined) set.playerIds = b.playerId ? await academyPlayerIds(found.academyId, [b.playerId]) : [];
    if (b.preset !== undefined) set.board = { ...board.data, tag: { ...board.data.tag, preset: b.preset } };
    const [row] = await db.update(academyCoachNotesTable).set(set).where(eq(academyCoachNotesTable.id, found.row.id)).returning();
    res.json({ tag: tagView(noteView({ ...row, authorName: found.user.name ?? null }, found.user.id)) });
  } catch (error) {
    failed(res, error, "Coach tags: change failed");
  }
});

// ─── Families ────────────────────────────────────────────────────────────────

type Viewer = NonNullable<Awaited<ReturnType<typeof familyViewer>>>;

/** A shared note this viewer may open, with its session; null otherwise. */
async function familyNote(viewer: Viewer, noteId: number | null) {
  if (!noteId) return null;
  const [row] = await db.select().from(academyCoachNotesTable).where(and(eq(academyCoachNotesTable.id, noteId), eq(academyCoachNotesTable.shared, true)));
  if (!row) return null;
  const tagged = (Array.isArray(row.playerIds) ? row.playerIds : []).filter((id) => viewer.familyPlayerIds.has(id));
  if (!tagged.length) return null;
  const session = await loadSession(row.academyId, row.sessionId);
  if (!session || !(await familyCanSee(viewer, session))) return null;
  return { row, session, tagged };
}

router.get("/academy/family/coach-notes", async (req, res): Promise<void> => {
  const viewer = await familyViewer(req, res);
  if (!viewer) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const ids = [...viewer.familyPlayerIds];
    if (!ids.length) { res.json({ notes: [] }); return; }
    const players = await db.select({ id: academyPlayersTable.id, academyId: academyPlayersTable.academyId, name: academyPlayersTable.name })
      .from(academyPlayersTable).where(inArray(academyPlayersTable.id, ids));
    const academyIds = [...new Set(players.map((p) => p.academyId))];
    if (!academyIds.length) { res.json({ notes: [] }); return; }
    const rows = await db.select({
      note: academyCoachNotesTable,
      authorName: usersTable.name,
      startsAt: academySessionsTable.startsAt,
      opponent: academySessionsTable.opponent,
      type: academySessionsTable.type,
      squadName: academySquadsTable.name,
      academyName: academiesTable.name,
    })
      .from(academyCoachNotesTable)
      .innerJoin(academySessionsTable, eq(academySessionsTable.id, academyCoachNotesTable.sessionId))
      .leftJoin(academySquadsTable, eq(academySquadsTable.id, academySessionsTable.squadId))
      .innerJoin(academiesTable, eq(academiesTable.id, academyCoachNotesTable.academyId))
      .leftJoin(usersTable, eq(usersTable.id, academyCoachNotesTable.createdBy))
      .where(and(eq(academyCoachNotesTable.shared, true), inArray(academyCoachNotesTable.academyId, academyIds)))
      .orderBy(desc(academySessionsTable.startsAt), asc(academyCoachNotesTable.atMs))
      .limit(300);
    const nameOf = new Map(players.map((p) => [p.id, p.name]));
    const seen = new Map<number, boolean>();
    const out = [];
    for (const r of rows) {
      const tagged = (Array.isArray(r.note.playerIds) ? r.note.playerIds : []).filter((id) => viewer.familyPlayerIds.has(id));
      if (!tagged.length) continue;
      if (!seen.has(r.note.sessionId)) {
        const session = await loadSession(r.note.academyId, r.note.sessionId);
        seen.set(r.note.sessionId, Boolean(session && (await familyCanSee(viewer, session))));
      }
      if (!seen.get(r.note.sessionId)) continue;
      out.push({
        ...noteView({ ...r.note, authorName: r.authorName }, null),
        sessionId: r.note.sessionId,
        academyName: r.academyName,
        session: { startsAt: r.startsAt, opponent: r.opponent, type: r.type, squadName: r.squadName ?? null },
        players: tagged.map((id) => ({ playerId: id, name: nameOf.get(id) ?? "" })),
      });
    }
    res.json({ notes: out });
  } catch (error) {
    failed(res, error, "Coach board: family notes failed");
  }
});

router.get("/academy/family/coach-notes/:noteId", async (req, res): Promise<void> => {
  const viewer = await familyViewer(req, res);
  if (!viewer) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const found = await familyNote(viewer, intParam(req.params.noteId));
    if (!found) { res.status(404).json({ error: "Note not found" }); return; }
    const ctx = await loadContext(found.session);
    const parsed = coachBoardSchema.safeParse(found.row.board);
    const spotlit = parsed.success ? coachBoardRosterIds(parsed.data) : new Set<string>();
    const [author] = found.row.createdBy ? await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, found.row.createdBy)) : [];
    res.json({
      note: noteView({ ...found.row, authorName: author?.name ?? null }, null),
      session: { id: found.session.id, type: found.session.type, squadName: found.session.squadName, startsAt: found.session.startsAt, opponent: found.session.opponent },
      video: videoView(ctx),
      // Only the players the coach pointed at, labelled as he labelled them.
      players: coachPlayers(ctx).filter((p) => spotlit.has(p.rosterId)).map((p) => ({ ...p, name: found.tagged.includes(p.playerId ?? -1) ? p.name : null })),
    });
  } catch (error) {
    failed(res, error, "Coach board: family note failed");
  }
});

router.get("/academy/family/coach-notes/:noteId/tracks", async (req, res): Promise<void> => {
  const viewer = await familyViewer(req, res);
  if (!viewer) return;
  const window = windowParams(req, res, FAMILY_MAX_SECONDS + FAMILY_LEAD_SECONDS);
  if (!window) return;
  try {
    const found = await familyNote(viewer, intParam(req.params.noteId));
    if (!found) { res.status(404).json({ error: "Note not found" }); return; }
    // Only inside the note: its moment, a little before, and its play-through.
    const lo = found.row.atMs / 1000 - FAMILY_LEAD_SECONDS;
    const hi = Math.max(found.row.atMs / 1000 + 2, (found.row.endMs ?? found.row.atMs) / 1000) + 1;
    const from = Math.max(window.from, lo);
    const to = Math.min(window.to, hi, lo + FAMILY_LEAD_SECONDS + FAMILY_MAX_SECONDS);
    const board = coachBoardSchema.safeParse(found.row.board);
    if (to <= from || !board.success) { res.json({ from: window.from, to: window.to, players: {}, ball: [] }); return; }
    const ctx = await loadContext(found.session);
    const sides = board.data.teamLines ? (await analysisFor(ctx))?.players ?? null : null;
    const spotlit = familyRosterIds(board.data, sides);
    if (!spotlit.size) { res.json({ from: window.from, to: window.to, players: {}, ball: [] }); return; }
    const out = await tracksFor(ctx, from, to, spotlit);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json(out ? { ...out, ball: board.success && board.data.ball ? out.ball : [] } : { from, to, players: {}, ball: [] });
  } catch (error) {
    failed(res, error, "Coach board: family tracks failed");
  }
});


router.get("/academy/family/coach-notes/:noteId/analysis", async (req, res): Promise<void> => {
  const viewer = await familyViewer(req, res);
  if (!viewer) return;
  try {
    const found = await familyNote(viewer, intParam(req.params.noteId));
    if (!found) { res.status(404).json({ error: "Note not found" }); return; }
    const board = coachBoardSchema.safeParse(found.row.board);
    const ctx = await loadContext(found.session);
    const all = board.success ? await analysisFor(ctx) : null;
    if (!all || !board.success) { res.status(404).json({ error: "This match has not been analysed" }); return; }
    // Only the players the note shows, and no training flags beyond theirs.
    const ids = familyRosterIds(board.data, all.players);
    const players = Object.fromEntries(Object.entries(all.players).filter(([id]) => ids.has(id)));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json({ ...all, players, groups: [], groupDetails: [], isTraining: false, hasAdults: false });
  } catch (error) {
    failed(res, error, "Coach board: family analysis failed");
  }
});

export default router;
