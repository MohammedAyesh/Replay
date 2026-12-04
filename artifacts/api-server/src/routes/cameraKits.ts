import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import {
  academiesTable,
  academyMembersTable,
  cameraKitsTable,
  cameraSetupsTable,
  db,
  fieldsTable,
  footageRequestsTable,
  venuePitchesTable,
  type CameraKit,
  type CameraSetup,
  type FootageRequest,
} from "@workspace/db";

import { requireAcademyConsoleUser, type AcademyConsoleUser } from "../lib/academyAccess";
import { workerKeyMatches } from "../lib/analysisJobs";
import {
  KitError,
  SETUP_MINUTES,
  applyCalibration,
  claimKit,
  footageVideoId,
  kitRole,
  kitView,
  kitsForUser,
  latestSetups,
  listGames,
  newKitToken,
  ownsCameras,
  pendingCalibrations,
  pitchMeasurements,
  portableEnabled,
  reviewSetup,
  parsePitchPolylines,
  savePitchMarks,
  setGameAnalyse,
  setupRole,
  setupView,
  setupViews,
  shareGame,
  startSetupRecording,
  stopSetupRecording,
  syncSetup,
  unshareGame,
  type KitRole,
  type PitchFitResult,
} from "../lib/cameraKits";
import { logger } from "../lib/logger";
import { controlFetch, controlResponse } from "./contabo";

/**
 * Portable cameras: Me → Set up a camera / Replay Cameras, the console's Cameras page, and
 * vps1's autocal worker. Reachable for a user with the Labs switch on, or who owns a camera
 * (claimed with its sticker); nothing here is reachable for anyone else.
 */
const router: IRouter = Router();

// ─── Claim rate limit ────────────────────────────────────────────────────────
// Sticker tokens are 96 random bits; the limit stops anyone scripting guesses and keeps a
// stuck client from hammering the claim. In memory: one API process.

const CLAIM_LIMIT = 10;
const CLAIM_WINDOW_MS = 60 * 60_000;
const claimAttempts = new Map<number, number[]>();

function claimAllowed(userId: number, now = Date.now()): boolean {
  const recent = (claimAttempts.get(userId) ?? []).filter((at) => at > now - CLAIM_WINDOW_MS);
  if (recent.length >= CLAIM_LIMIT) {
    claimAttempts.set(userId, recent);
    return false;
  }
  recent.push(now);
  claimAttempts.set(userId, recent);
  if (claimAttempts.size > 10_000) {
    for (const [id, times] of claimAttempts) if (!times.some((at) => at > now - CLAIM_WINDOW_MS)) claimAttempts.delete(id);
  }
  return true;
}

/** Tests only. */
export function resetKitClaimLimits(): void {
  claimAttempts.clear();
}

function intParam(value: string | string[] | undefined): number | null {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function fail(res: Response, error: unknown, fallback: string): void {
  if (error instanceof KitError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  logger.warn({ error: (error as Error)?.message }, fallback);
  res.status(500).json({ error: fallback });
}

async function myAcademyIds(userId: number): Promise<number[]> {
  const rows = await db.select({ academyId: academyMembersTable.academyId }).from(academyMembersTable).where(eq(academyMembersTable.userId, userId));
  return [...new Set(rows.map((r) => r.academyId))];
}

/** Labs on, or they own a camera: a camera owner needs no Labs switch. */
async function camerasEnabled(user: AcademyConsoleUser): Promise<boolean> {
  return (await portableEnabled(user, await myAcademyIds(user.id))) || (await ownsCameras(user.id));
}

/** Signed in (not a guest), and cameras are on for them. */
async function labsUser(req: Request, res: Response): Promise<AcademyConsoleUser | null> {
  const user = await requireAcademyConsoleUser(req, res);
  if (!user) return null;
  if (!(await camerasEnabled(user))) {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  return user;
}

async function loadKit(req: Request, res: Response, user: AcademyConsoleUser, need: KitRole = "use"): Promise<{ kit: CameraKit; role: KitRole } | null> {
  const id = intParam(req.params.kitId);
  const [kit] = id ? await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, id)) : [];
  if (!kit) { res.status(404).json({ error: "Camera not found" }); return null; }
  const role = await kitRole(user, kit);
  if (!role || (need === "manage" && role !== "manage")) { res.status(403).json({ error: "This camera isn't one of yours." }); return null; }
  return { kit, role };
}

async function loadSetup(req: Request, res: Response, user: AcademyConsoleUser, need: KitRole = "use"): Promise<{ setup: CameraSetup; kit: CameraKit; role: KitRole } | null> {
  const id = intParam(req.params.setupId);
  const [setup] = id ? await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, id)) : [];
  if (!setup) { res.status(404).json({ error: "Set-up not found" }); return null; }
  const [kit] = await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.id, setup.kitId));
  // The game's own access (its academy, or the camera's owner since they claimed it), not
  // the camera's current one: moving or selling a camera never moves who sees old games.
  const role = kit ? await setupRole(user, setup, kit) : null;
  if (!kit || !role || (need === "manage" && role !== "manage")) { res.status(403).json({ error: "This camera isn't one of yours." }); return null; }
  return { setup: await syncSetup(setup), kit, role };
}

// ─── Me → Set up a camera ────────────────────────────────────────────────────

router.get("/kits/access", async (req, res): Promise<void> => {
  const user = await requireAcademyConsoleUser(req, res);
  if (!user) return;
  const academyIds = await myAcademyIds(user.id);
  const labs = await portableEnabled(user, academyIds);
  const owns = await ownsCameras(user.id);
  const enabled = labs || owns;
  let manageableAcademies: { id: number; name: string }[] = [];
  if (labs && user.isAdmin) {
    manageableAcademies = await db.select({ id: academiesTable.id, name: academiesTable.name })
      .from(academiesTable)
      .orderBy(asc(academiesTable.name), asc(academiesTable.id));
  } else if (labs && academyIds.length) {
    const manageableIds = (await Promise.all(academyIds.map(async (academyId) =>
      (await kitRole(user, { academyId })) === "manage" ? academyId : null
    ))).filter((academyId): academyId is number => academyId != null);
    if (manageableIds.length) {
      manageableAcademies = await db.select({ id: academiesTable.id, name: academiesTable.name })
        .from(academiesTable)
        .where(inArray(academiesTable.id, manageableIds))
        .orderBy(asc(academiesTable.name), asc(academiesTable.id));
    }
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ enabled, ownsCameras: owns, isAdmin: user.isAdmin, manageableAcademies });
});

/**
 * Claim a camera with the token on its sticker (/kit?k=<token>). Any signed-in user, no Labs
 * switch. 404 unknown sticker; 409 {error:"claimed"} when someone else owns it, 409
 * {error:"academy"} when it belongs to a field or academy; idempotent for its owner.
 */
router.post("/kits/claim", async (req, res): Promise<void> => {
  const user = await requireAcademyConsoleUser(req, res);
  if (!user) return;
  if (!claimAllowed(user.id)) {
    res.setHeader("Retry-After", String(CLAIM_WINDOW_MS / 1000));
    res.status(429).json({ error: "Too many tries. Wait an hour and scan the sticker again.", code: "rate_limited" });
    return;
  }
  try {
    const kit = await claimKit(user, (req.body as { token?: unknown } | undefined)?.token);
    res.setHeader("Cache-Control", "no-store");
    res.json({ kit: kitView(kit, (await latestSetups([kit.id])).get(kit.id), "manage") });
  } catch (error) {
    fail(res, error, "Could not claim the camera");
  }
});

/** Games on every camera the user can use, newest first, 20 a page: `{games, nextCursor}`. */
router.get("/kits/games", async (req, res): Promise<void> => {
  const user = await requireAcademyConsoleUser(req, res);
  if (!user) return;
  const rawCursor = req.query.cursor;
  const cursor = rawCursor === undefined || rawCursor === "" ? null : intParam(rawCursor as string);
  if (rawCursor !== undefined && rawCursor !== "" && cursor == null) { res.status(400).json({ error: "Bad cursor" }); return; }
  res.setHeader("Cache-Control", "no-store");
  if (!(await camerasEnabled(user))) { res.json({ games: [], nextCursor: null }); return; }
  try {
    res.json(await listGames(user, cursor));
  } catch (error) {
    fail(res, error, "Could not list the games");
  }
});

router.get("/kits", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const kits = await kitsForUser(user);
  const latest = await latestSetups(kits.map((k) => k.id));
  res.json({ kits: kits.map((k) => kitView(k, latest.get(k.id), k.role)) });
});

router.get("/kits/by-token/:token", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const token = String(req.params.token ?? "").trim();
  const [kit] = /^[0-9a-f]{24}$/.test(token) ? await db.select().from(cameraKitsTable).where(eq(cameraKitsTable.token, token)) : [];
  if (!kit || kit.archived) { res.status(404).json({ error: "We don't know this sticker." }); return; }
  const role = await kitRole(user, kit);
  if (!role && kit.academyId == null && kit.ownerUserId == null) {
    res.status(403).json({ error: "This camera isn't anyone's yet. Add it to your account.", code: "unclaimed" });
    return;
  }
  if (!role) {
    res.status(403).json({ error: kit.academyId != null ? "This camera belongs to another field or academy." : "This camera belongs to someone else.", code: "not_yours" });
    return;
  }
  res.json({ kit: kitView(kit, (await latestSetups([kit.id])).get(kit.id), role) });
});

/** Pitches the kit's owner has, with what was measured there before. */
router.get("/kits/:kitId/places", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  const pitches = k.kit.academyId
    ? await db.select().from(venuePitchesTable).where(and(eq(venuePitchesTable.academyId, k.kit.academyId), eq(venuePitchesTable.active, true))).orderBy(venuePitchesTable.sortOrder, venuePitchesTable.id)
    : [];
  const measured = await pitchMeasurements(pitches.map((p) => p.id));
  const [academy] = k.kit.academyId ? await db.select({ name: academiesTable.name }).from(academiesTable).where(eq(academiesTable.id, k.kit.academyId)) : [];
  res.json({
    venueName: academy?.name ?? null,
    pitches: pitches.map((p) => ({ id: p.id, name: p.name, nameAr: p.nameAr, size: p.size, lengthM: p.lengthM, widthM: p.widthM, measured: measured.get(p.id) ?? null })),
  });
});

function sdStatus(value: unknown): { totalGB: number; freeGB: number } | null {
  const sd = (value ?? null) as Record<string, unknown> | null;
  if (!sd || typeof sd !== "object") return null;
  const totalGB = Number(sd.totalGB);
  const freeGB = Number(sd.freeGB);
  return Number.isFinite(totalGB) && Number.isFinite(freeGB) && totalGB >= 0 && freeGB >= 0 ? { totalGB, freeGB } : null;
}

/** A JPEG from vps1, or the reason there isn't one. */
async function sendUpstreamJpeg(res: Response, path: string, timeoutMs: number, missing: string): Promise<void> {
  try {
    const upstream = await controlResponse(path, { method: "GET", headers: { Accept: "image/jpeg" } }, timeoutMs);
    const type = upstream.headers.get("content-type") ?? "";
    if (upstream.status === 409) { res.status(409).json({ error: "This camera is reached through Reolink's cloud: use the live picture.", reason: "cloud" }); return; }
    if (!upstream.ok || !type.startsWith("image/")) {
      res.status(upstream.status === 404 ? 501 : 502).json({ error: upstream.status === 404 ? missing : "The camera didn't send a picture." });
      return;
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // What the camera recorded ("8k" | "4k"): the app sends it back with dots placed on this frame.
    const recordingMode = (upstream.headers.get("x-recording-mode") ?? "").trim().toLowerCase();
    if (recordingMode === "8k" || recordingMode === "4k") {
      res.setHeader("X-Recording-Mode", recordingMode);
      res.setHeader("Access-Control-Expose-Headers", "X-Recording-Mode");
    }
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: "The camera didn't answer." });
  }
}

/** A full-size still from the camera, for marking the pitch before kick-off. `q=main` (default) or `sub`. */
router.get("/kits/:kitId/still", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  const q = req.query.q === "sub" ? "sub" : req.query.q === undefined || req.query.q === "main" ? "main" : null;
  if (!q) { res.status(400).json({ error: "q is sub or main" }); return; }
  await sendUpstreamJpeg(res, `/kit/${encodeURIComponent(k.kit.cameraId)}/snapshot?q=${q}`, 20_000, "Stills aren't switched on for this camera yet.");
});

/** Is the camera online, and on which network. Needs vps1's /kit/<cam>/status; says so when it isn't there. */
router.get("/kits/:kitId/status", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const result = await controlFetch(`/kit/${encodeURIComponent(k.kit.cameraId)}/status`, { method: "GET" }, 12_000);
    if (!result.ok) { res.json({ online: false, reason: result.status === 404 ? "unsupported" : "offline" }); return; }
    const body = (result.body ?? {}) as Record<string, unknown>;
    // Connected from the app: vps1 only reaches it through Reolink's cloud, so the live
    // preview is the check, not a status call.
    if (body.reason === "cloud") { res.json({ online: false, reason: "cloud" }); return; }
    res.json({
      online: body.online !== false,
      ssid: typeof body.ssid === "string" ? body.ssid : null,
      signal: typeof body.signal === "number" ? body.signal : null,
      battery: typeof body.battery === "number" ? body.battery : null,
      link: body.link === true,
      recording: typeof body.recording === "boolean" ? body.recording : null,
      sd: sdStatus(body.sd),
      firmware: typeof body.firmware === "string" ? body.firmware : null,
    });
  } catch {
    res.json({ online: false, reason: "unreachable" });
  }
});

const setupBody = z.object({
  pitchId: z.number().int().positive().nullable().optional(),
  placeName: z.string().trim().min(1).max(80).nullable().optional(),
  placeSize: z.enum(["5", "6", "7", "8", "9", "11"]).nullable().optional(),
  knownLengthM: z.number().min(10).max(130).nullable().optional(),
  knownWidthM: z.number().min(5).max(100).nullable().optional(),
  mastHeightM: z.number().min(1).max(20),
  analyse: z.boolean().optional(),
});

router.post("/kits/:kitId/setups", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  const body = setupBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Pick the pitch and type the camera's height (1–20 m)." }); return; }
  const d = body.data;
  if (d.pitchId) {
    const [pitch] = await db.select({ academyId: venuePitchesTable.academyId }).from(venuePitchesTable).where(eq(venuePitchesTable.id, d.pitchId));
    if (!pitch || pitch.academyId !== k.kit.academyId) { res.status(400).json({ error: "That pitch isn't one of this camera's." }); return; }
  } else if (!d.placeName) {
    res.status(400).json({ error: "Name the pitch." });
    return;
  }
  const [row] = await db.insert(cameraSetupsTable).values({
    kitId: k.kit.id,
    academyId: k.kit.academyId,
    pitchId: d.pitchId ?? null,
    placeName: d.pitchId ? null : d.placeName ?? null,
    placeSize: d.pitchId ? null : d.placeSize ?? null,
    knownLengthM: d.knownLengthM ?? null,
    knownWidthM: d.knownWidthM ?? null,
    mastHeightM: d.mastHeightM,
    ...(d.analyse !== undefined ? { analyse: d.analyse } : {}),
    createdBy: user.id,
  }).returning();
  res.status(201).json({ setup: await setupView(row) });
});

router.get("/kits/setups/:setupId", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  res.setHeader("Cache-Control", "no-store");
  res.json({ setup: await setupView(s.setup), role: s.role });
});

const patchBody = z.object({
  mastHeightM: z.number().min(1).max(20).optional(),
  viewConfirmed: z.boolean().optional(),
  kind: z.enum(["match", "training", "session"]).optional(),
  title: z.string().trim().max(80).nullable().optional(),
  analyse: z.boolean().optional(),
});

router.patch("/kits/setups/:setupId", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  const body = patchBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Check the details." }); return; }
  if (s.setup.status !== "setting_up" && body.data.mastHeightM !== undefined) {
    res.status(409).json({ error: "The camera is already recording. Stop it to change the height." });
    return;
  }
  const { viewConfirmed, analyse, ...rest } = body.data;
  try {
    // Analyse first: it is the one change that can be refused (off after kick-off).
    let setup = analyse !== undefined ? await setGameAnalyse(s.setup, analyse) : s.setup;
    const changes = { ...rest, ...(viewConfirmed !== undefined ? { viewConfirmedAt: viewConfirmed ? new Date() : null } : {}) };
    if (Object.keys(changes).length) {
      [setup] = await db.update(cameraSetupsTable).set({ ...changes, updatedAt: new Date() })
        .where(eq(cameraSetupsTable.id, s.setup.id)).returning();
    }
    res.json({ setup: await setupView(setup) });
  } catch (error) {
    fail(res, error, "Could not save the game");
  }
});

/** A still from the camera for the view check. Needs vps1's /kit/<cam>/snapshot. */
router.get("/kits/setups/:setupId/snapshot", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  try {
    const upstream = await controlResponse(`/kit/${encodeURIComponent(s.kit.cameraId)}/snapshot`, { method: "GET", headers: { Accept: "image/jpeg" } }, 20_000);
    const type = upstream.headers.get("content-type") ?? "";
    if (upstream.status === 409) { res.status(409).json({ error: "This camera is reached through Reolink's cloud: use the live picture.", reason: "cloud" }); return; }
    if (!upstream.ok || !type.startsWith("image/")) {
      res.status(upstream.status === 404 ? 501 : 502).json({ error: upstream.status === 404 ? "Preview isn't switched on for this camera yet." : "The camera didn't send a picture." });
      return;
    }
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: "The camera didn't answer." });
  }
});

// ─── Low-quality live preview ────────────────────────────────────────────────
// vps1's kit_preview.py: straight to the camera over WireGuard when it can, else through
// Reolink's own cloud relay (~0.5 Mbps, enough for the 1536×432 sub stream). It starts on
// the first request and stops by itself a minute after the last one, so the player's own
// playlist refreshes are what keep it alive.

// Link cameras are served from vps1's MediaMTX relay (fMP4 HLS: index.m3u8, *_stream.m3u8,
// *_init.mp4, *_seg*.mp4); `stream=sub` (1536×432 H.264, the default) or `main`.

/** A relay file name: letters, digits, `_`, `.`, `-`, never starting with a dot (no `..`). */
const PREVIEW_FILE = /^(?!\.)[A-Za-z0-9_.-]{1,80}$/;
const PREVIEW_SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const PREVIEW_TYPES = new Set(["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "video/mp4", "audio/mp4", "video/iso.segment", "video/mp2t"]);
type PreviewStream = "sub" | "main";
type PreviewState = { state: "starting" | "ready" | "failed" | "stopped" | "unsupported"; via: "direct" | "cloud" | "link" | null; message: string | null; reason: string | null; stream: PreviewStream };
const PREVIEW_REASONS = new Set(["password", "offline", "unreachable", "relay"]);

function previewStream(value: unknown): PreviewStream | null {
  if (value === undefined || value === "" || value === "sub") return "sub";
  return value === "main" ? "main" : null;
}

function previewState(body: unknown, stream: PreviewStream): PreviewState {
  const b = (body ?? {}) as Record<string, unknown>;
  const state = ["starting", "ready", "failed", "stopped"].includes(String(b.state)) ? (b.state as PreviewState["state"]) : "failed";
  const via = b.via === "direct" || b.via === "cloud" || b.via === "link" ? b.via : null;
  // vps1 sends a stable `reason` code next to its sentence; its own "offline" / "error" states become "failed".
  const reason = typeof b.reason === "string" && PREVIEW_REASONS.has(b.reason) ? b.reason
    : b.state === "offline" ? "offline" : b.state === "error" ? "relay" : null;
  return { state, via, message: typeof b.message === "string" ? b.message : null, reason, stream: b.stream === "main" || b.stream === "sub" ? b.stream : stream };
}

/**
 * Safari's own HLS player drops our query on child playlists and segments, so every
 * relative URI in a playlist (lines, and URI="..." attributes such as EXT-X-MAP) gets the
 * request's `stream` and `session`. Parameters a URI already has are kept; absolute URIs
 * are left alone.
 */
export function rewritePreviewPlaylist(text: string, params: URLSearchParams): string {
  if (![...params.keys()].length) return text;
  const withParams = (uri: string): string => {
    if (!uri || /^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("/") || uri.startsWith("#")) return uri;
    const hashAt = uri.indexOf("#");
    const hash = hashAt >= 0 ? uri.slice(hashAt) : "";
    const bare = hashAt >= 0 ? uri.slice(0, hashAt) : uri;
    const queryAt = bare.indexOf("?");
    const path = queryAt >= 0 ? bare.slice(0, queryAt) : bare;
    const query = new URLSearchParams(queryAt >= 0 ? bare.slice(queryAt + 1) : "");
    for (const [key, value] of params) if (!query.has(key)) query.set(key, value);
    return `${path}?${query.toString()}${hash}`;
  };
  return text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${withParams(uri)}"`);
    return withParams(trimmed);
  }).join("\n");
}

function previewContentType(file: string, upstream: string | null): string {
  const type = (upstream ?? "").split(";")[0].trim().toLowerCase();
  if (PREVIEW_TYPES.has(type)) return type;
  if (file.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (file.endsWith(".ts")) return "video/mp2t";
  return "video/mp4";
}

async function previewCall(req: Request, res: Response, method: "POST" | "GET" | "DELETE"): Promise<void> {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  const stream = previewStream(req.query.stream);
  if (!stream) { res.status(400).json({ error: "stream is sub or main" }); return; }
  res.setHeader("Cache-Control", "no-store");
  try {
    const r = await controlFetch(`/kit/${encodeURIComponent(k.kit.cameraId)}/preview?stream=${stream}`, { method }, 15_000);
    if (r.status === 404) { res.json({ state: "unsupported", via: null, message: null, reason: null, stream } satisfies PreviewState); return; }
    if (!r.ok) { res.status(502).json({ error: "The preview didn't start." }); return; }
    res.json(previewState(r.body, stream));
  } catch {
    res.status(502).json({ error: "The preview didn't start." });
  }
}

router.post("/kits/:kitId/preview", (req, res) => previewCall(req, res, "POST"));
router.get("/kits/:kitId/preview", (req, res) => previewCall(req, res, "GET"));
router.delete("/kits/:kitId/preview", (req, res) => previewCall(req, res, "DELETE"));

router.get("/kits/:kitId/preview/:file", async (req, res): Promise<void> => {
  const file = String(req.params.file ?? "");
  if (!PREVIEW_FILE.test(file)) { res.status(404).end(); return; }
  const query = new URLSearchParams();
  if (req.query.stream !== undefined) {
    const stream = previewStream(req.query.stream);
    if (!stream) { res.status(404).end(); return; }
    query.set("stream", stream);
  }
  if (req.query.session !== undefined) {
    const session = typeof req.query.session === "string" ? req.query.session : "";
    if (!PREVIEW_SESSION.test(session)) { res.status(404).end(); return; }
    query.set("session", session);
  }
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user);
  if (!k) return;
  try {
    const qs = query.toString();
    const upstream = await controlResponse(`/kit/${encodeURIComponent(k.kit.cameraId)}/preview/${encodeURIComponent(file)}${qs ? `?${qs}` : ""}`, { method: "GET" }, 20_000);
    if (!upstream.ok) { res.status(upstream.status === 404 ? 404 : 502).end(); return; }
    res.setHeader("Content-Type", previewContentType(file, upstream.headers.get("content-type")));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (file.endsWith(".m3u8")) {
      res.send(Buffer.from(rewritePreviewPlaylist(await upstream.text(), query), "utf8"));
      return;
    }
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).end();
  }
});

const startBody = z.object({
  minutes: z.number().int().refine((m) => (SETUP_MINUTES as readonly number[]).includes(m)),
  kind: z.enum(["match", "training", "session"]).optional(),
  title: z.string().trim().max(80).nullable().optional(),
});

router.post("/kits/setups/:setupId/start", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  const body = startBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Pick how long to record." }); return; }
  try {
    if (body.data.kind || body.data.title !== undefined) {
      await db.update(cameraSetupsTable).set({ kind: body.data.kind ?? s.setup.kind, title: body.data.title ?? s.setup.title, updatedAt: new Date() }).where(eq(cameraSetupsTable.id, s.setup.id));
    }
    const row = await startSetupRecording(s.setup, s.kit, user.id, body.data.minutes);
    res.json({ setup: await setupView(row) });
  } catch (error) {
    fail(res, error, "Could not start recording");
  }
});

router.post("/kits/setups/:setupId/stop", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  try {
    const row = await stopSetupRecording(s.setup, s.kit, user.id);
    res.json({ setup: await setupView(row) });
  } catch (error) {
    fail(res, error, "Could not stop recording");
  }
});

router.post("/kits/setups/:setupId/cancel", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  if (s.setup.status !== "setting_up") { res.status(409).json({ error: "Stop the recording instead." }); return; }
  const [row] = await db.update(cameraSetupsTable).set({ status: "cancelled", updatedAt: new Date() }).where(eq(cameraSetupsTable.id, s.setup.id)).returning();
  res.json({ setup: await setupView(row) });
});

// ─── Mark the pitch (Veo-style dots) ─────────────────────────────────────────

const point = z.object({ x: z.number().finite(), y: z.number().finite() });
const pitchBody = z.object({
  points: z.array(point).min(4).max(5),
  imageWidth: z.number().int().min(320).max(8192),
  imageHeight: z.number().int().min(180).max(4320),
  lengthM: z.number().min(10).max(130),
  widthM: z.number().min(5).max(100),
  mastHeightM: z.number().min(1).max(20),
  source: z.enum(["live", "game"]),
  /** Optional: the still's geometry; when absent it follows the still's width (> 4096 is 8K). */
  mode: z.enum(["8k", "4k"]).optional(),
}).refine((b) => b.points.every((p) => p.x >= 0 && p.y >= 0 && p.x <= b.imageWidth && p.y <= b.imageHeight), { message: "points" });

/**
 * vps1's `fixPoint`: the index, in the contract order (0 near-left … 4 far end of the halfway
 * line), of the dot its fix is about; null when the fix isn't about one dot.
 */
function fixPointOf(b: Record<string, unknown>): number | null {
  const v = b.fixPoint;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 4 ? v : null;
}

function parseFit(body: unknown, imageWidth: number, imageHeight: number): PitchFitResult | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.verdict !== "pass" && b.verdict !== "review" && b.verdict !== "fail") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    verdict: b.verdict,
    rmsPx: num(b.rmsPx),
    fix: typeof b.fix === "string" && b.fix.trim() ? b.fix.trim().slice(0, 300) : null,
    // vps1 codes look like "dot_off:2" (pitch_fit.py).
    fixCode: typeof b.fixCode === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(b.fixCode) ? b.fixCode : null,
    lengthM: num(b.lengthM),
    widthM: num(b.widthM),
    pitchModel: b.pitchModel ?? null,
    polylines: parsePitchPolylines(b.polylines, imageWidth, imageHeight),
  };
}

/**
 * Four corners (+ the far end of the halfway line) on a full-size still, before kick-off
 * (`source: "live"`) or on a frame of the game (`"game"`). vps1 fits them with the camera's
 * lens; pass/review keeps them as the game's pitch model. → PitchMarks.
 */
router.post("/kits/setups/:setupId/pitch", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  const body = pitchBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Place the four corners on the picture and type the pitch size and camera height." }); return; }
  if (s.setup.status === "failed" || s.setup.status === "cancelled") { res.status(409).json({ error: "This game has nothing to mark." }); return; }
  if (body.data.source === "game" && !footageVideoId(await footageOf(s.setup))) { res.status(409).json({ error: "The game's footage isn't ready yet." }); return; }
  // The lens profile depends on what the camera recorded. A live still says it by its width
  // (7680 is 8K, the 4096 panorama 4K); a game frame is scaled to ≤ 3840 for Bunny, so the app
  // sends the mode vps1 gave with the frame (X-Recording-Mode).
  const mode = body.data.mode
    ?? (body.data.imageWidth > 4096 ? "8k" as const : body.data.source === "live" || body.data.imageWidth === 4096 ? "4k" as const : null);
  if (!mode) {
    res.status(400).json({ error: "Say whether the game was recorded in 8K or 4K (the frame's X-Recording-Mode).", code: "mode_required" });
    return;
  }
  const input = { ...body.data, mode };
  try {
    const r = await controlFetch(`/kit/${encodeURIComponent(s.kit.cameraId)}/pitch-fit`, {
      method: "POST",
      body: JSON.stringify(input),
    }, 30_000);
    if (r.status === 404) { res.status(501).json({ error: "Marking the pitch isn't switched on for this camera yet." }); return; }
    if (r.status === 409) { res.status(409).json({ error: "This camera is reached through Reolink's cloud: the pitch can't be measured.", reason: "cloud" }); return; }
    const fit = r.ok ? parseFit(r.body, input.imageWidth, input.imageHeight) : null;
    if (!fit) { res.status(502).json({ error: "The pitch couldn't be checked. Try again." }); return; }
    const saved = await savePitchMarks(s.setup, input, fit);
    // The curved lines are saved with the marks (they redraw on the saved picture); a failed fit
    // still shows its lines once, so the person sees where the lens put the pitch.
    const polylines = saved.marks.polylines ?? (fit.verdict === "fail" ? fit.polylines ?? null : null);
    res.json({ ...saved.marks, polylines, fixPoint: fixPointOf((r.body ?? {}) as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof KitError) { fail(res, error, "Could not check the pitch"); return; }
    res.status(502).json({ error: "The pitch couldn't be checked. Try again." });
  }
});

async function footageOf(setup: CameraSetup): Promise<FootageRequest | null> {
  if (!setup.footageRequestId) return null;
  const [request] = await db.select().from(footageRequestsTable).where(eq(footageRequestsTable.id, setup.footageRequestId));
  return request ?? null;
}

/** A frame of the game's recording at `t` seconds, for marking the pitch after the game. 409 until the footage is in. */
router.get("/kits/setups/:setupId/still", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user);
  if (!s) return;
  const t = req.query.t === undefined || req.query.t === "" ? 0 : Number(req.query.t);
  if (!Number.isFinite(t) || t < 0 || t > 6 * 3600) { res.status(400).json({ error: "t is seconds into the game" }); return; }
  const videoId = footageVideoId(await footageOf(s.setup));
  if (!videoId) { res.status(409).json({ error: "The game's footage isn't ready yet." }); return; }
  const query = new URLSearchParams({ video: videoId, t: String(Math.round(t * 10) / 10) });
  await sendUpstreamJpeg(res, `/kit/${encodeURIComponent(s.kit.cameraId)}/frame?${query}`, 45_000, "Game stills aren't switched on yet.");
});

// ─── Share a game (7 days, /w/<token>) ───────────────────────────────────────

router.post("/kits/setups/:setupId/share", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user, "manage");
  if (!s) return;
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await shareGame(s.setup));
  } catch (error) {
    fail(res, error, "Could not share the game");
  }
});

router.delete("/kits/setups/:setupId/share", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user, "manage");
  if (!s) return;
  try {
    await unshareGame(s.setup);
    res.json({ ok: true, share: null });
  } catch (error) {
    fail(res, error, "Could not stop sharing the game");
  }
});

// ─── Console: Cameras ────────────────────────────────────────────────────────

/** Kits and every set-up they've had. An academy's own, or (admins) everything. */
router.get("/kits/manage", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const academyId = intParam(req.query.academyId as string | undefined);
  if (!academyId && !user.isAdmin) { res.status(400).json({ error: "Which field or academy?" }); return; }
  if (academyId && !user.isAdmin) {
    const role = await kitRole(user, { academyId });
    if (role !== "manage") { res.status(403).json({ error: "Only owners and managers see the cameras page." }); return; }
  }
  const kits = await db.select().from(cameraKitsTable)
    .where(academyId ? and(eq(cameraKitsTable.academyId, academyId), eq(cameraKitsTable.archived, false)) : eq(cameraKitsTable.archived, false))
    .orderBy(cameraKitsTable.name);
  const latest = await latestSetups(kits.map((k) => k.id));
  const setups = kits.length
    ? await db.select().from(cameraSetupsTable).where(inArray(cameraSetupsTable.kitId, kits.map((k) => k.id))).orderBy(desc(cameraSetupsTable.createdAt)).limit(100)
    : [];
  const synced = await Promise.all(setups.map((s) => syncSetup(s)));
  res.setHeader("Cache-Control", "no-store");
  res.json({
    kits: kits.map((k) => kitView(k, latest.get(k.id), "manage")),
    setups: await setupViews(synced),
    canAdd: user.isAdmin || (academyId ? (await kitRole(user, { academyId })) === "manage" : false),
    canAddReplayCamera: user.isAdmin,
  });
});

const kitBody = z.object({
  academyId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1).max(40),
  cameraId: z.string().trim().regex(/^[a-z0-9_-]{2,32}$/i),
  wifiSsid: z.string().trim().max(32).nullable().optional(),
  wifiPassword: z.string().max(63).nullable().optional(),
  localUrl: z.string().trim().url().max(200).nullable().optional(),
  /** Admins: the Reolink UID and the Replay link number of a camera running our firmware. */
  uid: z.string().trim().transform((u) => u.replace(/[\s-]/g, "").toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{12,24}$/)).nullable().optional(),
  linkN: z.number().int().min(1).max(599).nullable().optional(),
});

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

// ─── Connect a new camera (anyone who manages the academy or field) ──────────────────────
// They set it up in the Reolink app first (password, WiFi), then give us its Reolink ID and
// password here. vps1 keeps the password (0600, never in this database) and reaches the
// camera through Reolink's cloud. Replay's own cameras are camera1-camera9; connected ones
// get camera10 upwards.

const connectBody = z.object({
  academyId: z.number().int().positive(),
  name: z.string().trim().min(1).max(40),
  uid: z.string().trim().transform((u) => u.replace(/[\s-]/g, "").toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{12,24}$/)),
  user: z.string().trim().regex(/^[A-Za-z0-9_.@-]{1,32}$/).optional(),
  password: z.string().min(1).max(64),
  wifiSsid: z.string().trim().max(32).nullable().optional(),
});
const fixBody = connectBody.pick({ uid: true, user: true, password: true });

async function nextCameraId(): Promise<string> {
  const used = [
    ...(await db.select({ c: fieldsTable.cameraId }).from(fieldsTable)),
    ...(await db.select({ c: cameraKitsTable.cameraId }).from(cameraKitsTable)),
  ];
  let top = 9;
  for (const { c } of used) {
    const m = /^camera(\d+)$/.exec(c ?? "");
    if (m) top = Math.max(top, Number(m[1]));
  }
  return `camera${top + 1}`;
}

/** Hand the camera's details to vps1. An error string means the person has something to fix. */
async function registerWithVps1(cameraId: string, body: { uid: string; user?: string; password: string }): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const r = await controlFetch(`/kit/${encodeURIComponent(cameraId)}/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: body.uid, user: body.user ?? "admin", password: body.password }),
    }, 15_000);
    if (r.ok) return { ok: true };
    const detail = String(((r.body ?? {}) as Record<string, unknown>).detail ?? "");
    if (r.status === 409 && detail === "uid in use") return { ok: false, status: 409, error: "That camera is already connected to Replay." };
    if (r.status === 400 && detail === "uid") return { ok: false, status: 400, error: "That isn't a Reolink camera ID. It's the 16 letters and numbers on the camera's sticker." };
    if (r.status === 400) return { ok: false, status: 400, error: "Check the camera's password." };
    return { ok: false, status: 503, error: "Replay couldn't save the camera right now. Try again in a minute." };
  } catch {
    return { ok: false, status: 503, error: "Replay couldn't save the camera right now. Try again in a minute." };
  }
}

router.post("/kits/manage/connect", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const body = connectBody.safeParse(req.body ?? {});
  if (!body.success) {
    const uidBad = body.error.issues.some((i) => i.path[0] === "uid");
    res.status(400).json({ error: uidBad ? "That isn't a Reolink camera ID. It's the 16 letters and numbers on the camera's sticker." : "Give the camera a name and its password." });
    return;
  }
  if ((await kitRole(user, { academyId: body.data.academyId })) !== "manage") { res.status(403).json({ error: "Only owners and managers add cameras." }); return; }
  const cameraId = await nextCameraId();
  const saved = await registerWithVps1(cameraId, body.data);
  if (!saved.ok) { res.status(saved.status).json({ error: saved.error }); return; }
  const [row] = await db.insert(cameraKitsTable).values({
    academyId: body.data.academyId, name: body.data.name, cameraId,
    wifiSsid: body.data.wifiSsid || null, token: newKitToken(), createdBy: user.id,
  }).returning();
  logger.info({ kitId: row.id, cameraId, academyId: body.data.academyId, userId: user.id }, "Camera connected from the app");
  res.status(201).json({ kit: kitView(row, null, "manage") });
});

/** Wrong ID or password: type them again. Only for cameras connected from the app. */
router.post("/kits/manage/:kitId/connection", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user, "manage");
  if (!k) return;
  const m = /^camera(\d+)$/.exec(k.kit.cameraId);
  if (!m || Number(m[1]) < 10) { res.status(409).json({ error: "This is one of Replay's cameras. Ask Replay to change it." }); return; }
  const body = fixBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "That isn't a Reolink camera ID. It's the 16 letters and numbers on the camera's sticker." }); return; }
  const saved = await registerWithVps1(k.kit.cameraId, body.data);
  if (!saved.ok) { res.status(saved.status).json({ error: saved.error }); return; }
  res.json({ ok: true });
});

/** Kits are Replay hardware: only admins add them (with the camera name vps1 knows). */
router.post("/kits/manage", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  if (!user.isAdmin) { res.status(403).json({ error: "Ask Replay to add a camera to your account." }); return; }
  const body = kitBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Give the kit a name and the camera's name on the server (e.g. camera3)." }); return; }
  try {
    const [row] = await db.insert(cameraKitsTable).values({ ...body.data, academyId: body.data.academyId ?? null, token: newKitToken(), createdBy: user.id }).returning();
    res.status(201).json({ kit: kitView(row, null, "manage") });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: "Another camera already has that UID." }); return; }
    fail(res, error, "Could not add the camera");
  }
});

router.patch("/kits/manage/:kitId", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user, "manage");
  if (!k) return;
  const body = kitBody.partial().extend({
    archived: z.boolean().optional(),
    /** Admins only: null releases the camera so it can be claimed again. */
    ownerUserId: z.number().int().positive().nullable().optional(),
  }).safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Check the details." }); return; }
  const { academyId, cameraId, archived, uid, linkN, ownerUserId, ...rest } = body.data;
  const adminOnly = user.isAdmin ? {
    ...(academyId !== undefined ? { academyId } : {}),
    ...(cameraId ? { cameraId } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(linkN !== undefined ? { linkN } : {}),
    ...(ownerUserId !== undefined ? { ownerUserId, claimedAt: ownerUserId == null ? null : new Date() } : {}),
  } : {};
  try {
    const [row] = await db.update(cameraKitsTable).set({ ...rest, ...adminOnly, updatedAt: new Date() }).where(eq(cameraKitsTable.id, k.kit.id)).returning();
    res.json({ kit: kitView(row, null, "manage") });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: "Another camera already has that UID." }); return; }
    fail(res, error, "Could not save the camera");
  }
});

/**
 * Change the WiFi the camera joins (Reolink SetWifi through vps1). Only works while the
 * camera is online; it drops off this network and joins the new one.
 */
router.post("/kits/manage/:kitId/wifi", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const k = await loadKit(req, res, user, "manage");
  if (!k) return;
  const body = z.object({ ssid: z.string().trim().min(1).max(32), password: z.string().min(8).max(63) }).safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "WiFi name, and a password of at least 8 characters." }); return; }
  try {
    const result = await controlFetch(`/kit/${encodeURIComponent(k.kit.cameraId)}/wifi`, { method: "POST", body: JSON.stringify(body.data) }, 30_000);
    if (!result.ok) {
      res.status(result.status === 404 ? 501 : 502).json({ error: result.status === 404 ? "Changing WiFi isn't switched on for this camera yet." : "The camera didn't take the change. Is it online?" });
      return;
    }
    const [row] = await db.update(cameraKitsTable).set({ wifiSsid: body.data.ssid, wifiPassword: body.data.password, updatedAt: new Date() }).where(eq(cameraKitsTable.id, k.kit.id)).returning();
    res.json({ kit: kitView(row, null, "manage") });
  } catch {
    res.status(502).json({ error: "The camera didn't answer." });
  }
});

router.post("/kits/setups/:setupId/review", async (req, res): Promise<void> => {
  const user = await labsUser(req, res);
  if (!user) return;
  const s = await loadSetup(req, res, user, "manage");
  if (!s) return;
  const body = z.object({ action: z.enum(["approve", "use_saved", "remeasure"]) }).safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Approve, use the saved size, or measure again." }); return; }
  try {
    const row = await reviewSetup(s.setup, body.data.action, user.id);
    res.json({ setup: await setupView(row) });
  } catch (error) {
    fail(res, error, "Could not save the review");
  }
});

// ─── vps1 autocal worker ─────────────────────────────────────────────────────

function workerOk(req: Request, res: Response): boolean {
  const expected = process.env.ANALYSIS_WORKER_KEY ?? "";
  if (!expected) { res.status(503).json({ error: "This deployment has no ANALYSIS_WORKER_KEY set." }); return false; }
  if (!workerKeyMatches(expected, req.header("x-worker-key"))) { res.status(401).json({ error: "Bad worker key" }); return false; }
  return true;
}

router.get("/worker/kit-setups/pending", async (req, res): Promise<void> => {
  if (!workerOk(req, res)) return;
  try {
    res.json({ setups: await pendingCalibrations() });
  } catch (error) {
    fail(res, error, "Could not list set-ups");
  }
});

const calibrationBody = z.object({
  ok: z.boolean(),
  error: z.string().max(500).nullable().optional(),
  lengthM: z.number().positive().max(200).nullable().optional(),
  widthM: z.number().positive().max(150).nullable().optional(),
  tiltDeg: z.number().nullable().optional(),
  rollDeg: z.number().nullable().optional(),
  linesPx: z.number().nullable().optional(),
  circleAspectPct: z.number().nullable().optional(),
  statureM: z.number().nullable().optional(),
  warnings: z.array(z.string().max(300)).max(20).optional(),
  overlayUrl: z.string().url().max(500).nullable().optional(),
  pitchModel: z.unknown().optional(),
  /** "dots" when the worker measured from hand-marked dots that passed. */
  source: z.enum(["autocal", "dots"]).optional(),
});

router.post("/worker/kit-setups/:setupId/calibration", async (req, res): Promise<void> => {
  if (!workerOk(req, res)) return;
  const id = intParam(req.params.setupId);
  const [setup] = id ? await db.select().from(cameraSetupsTable).where(eq(cameraSetupsTable.id, id)) : [];
  if (!setup) { res.status(404).json({ error: "Set-up not found" }); return; }
  if (setup.status !== "measuring") { res.status(409).json({ error: `Set-up is ${setup.status}, not measuring` }); return; }
  const body = calibrationBody.safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: "Bad calibration" }); return; }
  try {
    const row = await applyCalibration(setup, body.data);
    res.json({ status: row.status, warnings: row.calibration?.warnings ?? [] });
  } catch (error) {
    fail(res, error, "Could not save the calibration");
  }
});

export default router;
