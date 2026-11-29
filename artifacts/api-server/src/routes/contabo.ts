import { createHash } from "node:crypto";
import { Router, type IRouter } from "express";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getLocalUserId } from "../lib/clerkUserBridge";
import { gapPullPath, remoteJobPath } from "../lib/gapStore";
import { logger } from "../lib/logger";
import { controlPostWithRetry } from "../lib/controlPostRetry";
import { liveCameraAlias, parseLiveCamera } from "../lib/liveCameras";
import { registerCompletedAdminCameraJob } from "../lib/adminCameraRecording";

const router: IRouter = Router();

// ─── Env / secrets ───────────────────────────────────────────────────────────

const CONTROL_URL = () => {
  let url = process.env.CONTABO_CONTROL_URL?.trim() ?? "";
  if (url && !/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/$/, "");
};
const CONTROL_KEY = () => process.env.CONTABO_CONTROL_KEY ?? "";

function missingSecrets(): string[] {
  const missing: string[] = [];
  if (!process.env.CONTABO_CONTROL_URL) missing.push("CONTABO_CONTROL_URL");
  if (!process.env.CONTABO_CONTROL_KEY) missing.push("CONTABO_CONTROL_KEY");
  return missing;
}

// ─── Auth helpers ─────────────────────────────────────────────────────────────

async function requireAdmin(req: Parameters<typeof getLocalUserId>[0]): Promise<number | null> {
  const userId = await getLocalUserId(req);
  if (!userId) return null;
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user?.isAdmin) return null;
  return userId;
}

/** Middleware: Contabo controls are available to authenticated DB admins. */
function contaboAuth() {
  return async function requireContaboAuth(
    req: import("express").Request,
    res: import("express").Response,
    next: import("express").NextFunction,
  ): Promise<void> {
    const adminId = await requireAdmin(req);
    if (!adminId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    next();
  };
}

const requireContaboAuth = contaboAuth();

type VarControlCamera = "cam1" | "cam2" | "cam3";

function parseVarControlCamera(value: string | string[] | undefined): VarControlCamera | null {
  const camera = Array.isArray(value) ? value[0] : value;
  if (camera === "camera1" || camera === "cam1") return "cam1";
  if (camera === "camera2" || camera === "cam2") return "cam2";
  if (camera === "camera3" || camera === "cam3") return "cam3";
  return null;
}

function sendControlResult(
  res: import("express").Response,
  result: { ok: boolean; status: number; body: unknown },
): void {
  if (result.status === 204) {
    res.status(204).send();
    return;
  }
  res.status(result.ok ? 200 : result.status).json(result.body);
}

function parseAmmanLocal(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return null;
  const parsed = Date.parse(`${value.replace(" ", "T")}:00.000Z`) - 3 * 60 * 60 * 1000;
  return Number.isFinite(parsed) ? parsed : null;
}

function scheduleWindowError(start: unknown, end: unknown): string | null {
  const startMs = parseAmmanLocal(start);
  const endMs = parseAmmanLocal(end);
  if (startMs == null || endMs == null) return "start and end must be YYYY-MM-DD HH:MM in Amman time";
  if (endMs <= startMs) return "end must be after start";
  if (endMs - startMs > 6 * 60 * 60 * 1000) return "VAR windows cannot exceed 6 hours";
  if (startMs < Date.now() - 60 * 1000) return "start must be in the future";
  if (startMs > Date.now() + 30 * 24 * 60 * 60 * 1000) return "start cannot be more than 30 days ahead";
  return null;
}

// ─── In-memory recording request log ─────────────────────────────────────────

interface RecordingJob {
  id: string;
  camera: string;
  title: string;
  startTime: string;
  duration: number;
  submittedAt: string;
  status: string;
  jobId?: string;
  controlResponse?: unknown;
}

const recordingJobs: RecordingJob[] = [];

// ─── Control-server proxy helper ──────────────────────────────────────────────

export async function controlFetch(
  path: string,
  opts: RequestInit = {},
  timeoutMs = 15_000,
  baseUrl?: string,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  // Every other outbound call in this codebase is bounded; this one was not, so
  // a control API that accepts the connection and never answers (hung ffmpeg,
  // camera off WiFi) held the admin's request open until the platform edge
  // timeout, and each retry added another.
  const res = await controlResponse(path, opts, timeoutMs, baseUrl);

  let body: unknown = null;
  const ct = res.headers.get("content-type") ?? "";
  try {
    body = ct.includes("application/json")
      ? await res.json()
      : ct.startsWith("image/")
        ? Buffer.from(await res.arrayBuffer())
        : await res.text();
  } catch { /* non-JSON body */ }

  return { ok: res.ok, status: res.status, body };
}

/** Fetch a control-server response without consuming its body. */
export async function controlResponse(
  path: string,
  opts: RequestInit = {},
  timeoutMs = 15_000,
  baseUrl?: string,
): Promise<Response> {
  const base = baseUrl?.replace(/\/+$/, "") ?? CONTROL_URL();
  const key = CONTROL_KEY();
  return fetch(`${base}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": key,
      ...(opts.headers as Record<string, string> ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * Admin VAR control proxy.
 *
 * The control API uses cam1/cam2/cam3 while the admin UI and existing routes
 * use camera1/camera2/camera3. Keep the alias conversion at this boundary.
 */
router.get("/admin/var/:camera/state", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/var/${camera}/state`));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.post("/admin/var/:camera/start", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const rawMinutes = req.query.minutes;
  const minutes = rawMinutes == null || rawMinutes === ""
    ? 240
    : Number(Array.isArray(rawMinutes) ? rawMinutes[0] : rawMinutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) {
    res.status(400).json({ error: "minutes must be an integer from 5 to 240" });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/var/${camera}/start?minutes=${minutes}`, { method: "POST" }));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.post("/admin/var/:camera/stop", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/var/${camera}/stop`, { method: "POST" }));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.post("/admin/var/:camera/schedule", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const start = req.body?.start;
  const end = req.body?.end;
  const validationError = scheduleWindowError(start, end);
  if (validationError) {
    res.status(400).json({ error: validationError });
    return;
  }

  try {
    const query = `?start=${encodeURIComponent(start as string)}&end=${encodeURIComponent(end as string)}`;
    sendControlResult(res, await controlFetch(`/var/${camera}/schedule${query}`, { method: "POST" }));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.get("/admin/var/:camera/windows", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/var/${camera}/windows`));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.delete("/admin/var/:camera/windows/:id", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const camera = parseVarControlCamera(req.params.camera);
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  if (!camera) {
    res.status(400).json({ error: "Invalid VAR camera" });
    return;
  }
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    res.status(400).json({ error: "Invalid VAR window id" });
    return;
  }
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/var/${camera}/windows/${encodeURIComponent(id)}`, { method: "DELETE" }));
  } catch (err) {
    logger.error({ err, camera, id }, "Failed to reach VAR control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * GET /admin/contabo/config
 * Returns which required secrets are missing and whether the server is reachable.
 * Used by the frontend on mount to show a setup warning.
 */
router.get("/admin/contabo/config", requireContaboAuth as import("express").RequestHandler, async (_req, res): Promise<void> => {
  const missing = missingSecrets();
  res.json({ configured: missing.length === 0, missing });
});

/**
 * Admin livepan proxies. The GPU worker owns the rented instance lifecycle;
 * these routes only forward authenticated admin controls and status.
 */
router.get("/admin/contabo/livepan/status/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/livepan/status/${camera}`));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach livepan control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.post("/admin/contabo/livepan/start/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/livepan/start/${camera}`, {
      method: "POST",
      body: JSON.stringify(req.body ?? {}),
    }));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach livepan control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

router.post("/admin/contabo/livepan/stop/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    sendControlResult(res, await controlFetch(`/livepan/stop/${camera}`, {
      method: "POST",
      body: JSON.stringify(req.body ?? {}),
    }));
  } catch (err) {
    logger.error({ err, camera }, "Failed to reach livepan control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * GET /admin/contabo/status/:camera
 * Proxy: GET {CONTROL_URL}/live/status/{camera}
 * Expected control-server response: { live: boolean, startedAt?: string, viewers?: number, ... }
 */
router.get("/admin/contabo/status/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    const result = await controlFetch(`/live/status/${camera}`, { method: "GET" });
    logger.info({ camera, ok: result.ok, status: result.status, body: result.body }, "Control server status");
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * POST /admin/contabo/live/start/:camera
 * Proxy: POST {CONTROL_URL}/live/start/{camera}
 */
router.post("/admin/contabo/live/start/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    const result = await controlFetch(`/live/start/${camera}`, {
      method: "POST",
      body: JSON.stringify(req.body ?? {}),
    });
    logger.info({ camera, ok: result.ok }, "Live start");
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * POST /admin/contabo/live/stop/:camera
 * Proxy: POST {CONTROL_URL}/live/stop/{camera}
 */
router.post("/admin/contabo/live/stop/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = parseLiveCamera(req.params.camera);
  if (!camera) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  try {
    const result = await controlFetch(`/live/stop/${camera}`, {
      method: "POST",
      body: JSON.stringify(req.body ?? {}),
    });
    logger.info({ camera, ok: result.ok }, "Live stop");
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * POST /admin/contabo/record/:camera
 * Body: { startTime: string, duration: number, title: string }
 * Proxy: POST {CONTROL_URL}/record/{camera}
 * Stores the job locally so /recordings can list it.
 */
router.post("/admin/contabo/record/:camera", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) {
    res.status(503).json({ error: "Control server not configured", missing });
    return;
  }

  const camera = req.params.camera as string;
  if (!["camera1", "camera2"].includes(camera)) {
    res.status(400).json({ error: "Invalid camera" });
    return;
  }

  const { startTime, duration, title } = req.body as {
    startTime?: string;
    duration?: number;
    title?: string;
  };

  if (!startTime || !duration || !title) {
    res.status(400).json({ error: "startTime, duration, and title are required" });
    return;
  }

  const jobLocalId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  let controlResponse: unknown = null;
  let jobStatus = "submitted";
  let controlJobId: string | undefined;

  try {
    const result = await controlFetch(`/record/${camera}`, {
      method: "POST",
      body: JSON.stringify({ startTime, duration, title }),
    });

    controlResponse = result.body;

    if (!result.ok) {
      jobStatus = "error";
    } else {
      jobStatus = "queued";
      // Try to extract a job ID from the control server response
      if (result.body && typeof result.body === "object") {
        const body = result.body as Record<string, unknown>;
        controlJobId = (body.jobId ?? body.id ?? body.job_id) as string | undefined;
      }
    }
  } catch (err) {
    logger.error({ err }, "Failed to reach control server for recording");
    jobStatus = "error";
    controlResponse = { error: "Control server unreachable" };
  }

  const job: RecordingJob = {
    id: jobLocalId,
    camera,
    title,
    startTime,
    duration,
    submittedAt: new Date().toISOString(),
    status: jobStatus,
    jobId: controlJobId,
    controlResponse,
  };

  recordingJobs.unshift(job);
  // Keep last 50 jobs in memory
  if (recordingJobs.length > 50) recordingJobs.splice(50);

  res.status(jobStatus === "error" ? 502 : 201).json(job);
});

/**
 * GET /admin/contabo/recordings
 * Returns in-memory recording job list, optionally refreshing status from the control server.
 */
router.get("/admin/contabo/recordings", requireContaboAuth as import("express").RequestHandler, async (_req, res): Promise<void> => {
  // Try to refresh status for pending jobs from the control server
  if (CONTROL_URL() && CONTROL_KEY()) {
    await Promise.allSettled(
      recordingJobs
        .filter((j) => j.jobId && (j.status === "queued" || j.status === "processing"))
        .map(async (j) => {
          try {
            const result = await controlFetch(`/record/${j.camera}/${j.jobId}`, { method: "GET" });
            if (result.ok && result.body && typeof result.body === "object") {
              const body = result.body as Record<string, unknown>;
              if (body.status) j.status = String(body.status);
              j.controlResponse = result.body;
            }
          } catch { /* ignore — keep last known status */ }
        })
    );
  }

  res.json(recordingJobs);
});

// ─── FTP instant-footage route ────────────────────────────────────────────────
/**
 * GET /admin/contabo/ftp/:cam/available[?date=YYYY-MM-DD]
 * Proxy: GET {CONTROL_URL}/gapstore/{cam}/available
 * The off-schedule FTP store on vps1 (ops/gapstore): the camera pushes its
 * footage over FTP in the hours its SD recording schedule leaves out, and vps1
 * keeps it on a rolling 100 GB basis.
 * Response: { cam, clips: [{ start, end, seconds }], earliest, latest, note,
 *   usedBytes, capBytes, and with ?date: hours: [{ hour, seconds, segments, bytes }] }
 * start/end are "YYYY-MM-DD HH:MM:SS" Amman local time (UTC+3).
 */
router.get("/admin/contabo/ftp/:cam/available", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) { res.status(503).json({ error: "Control server not configured", missing }); return; }

  const cam = req.params.cam as string;
  if (!["camera1", "camera2"].includes(cam)) { res.status(400).json({ error: "Invalid camera" }); return; }

  const date = req.query.date as string | undefined;
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "date query param must be YYYY-MM-DD" });
    return;
  }

  try {
    const result = await controlFetch(`/gapstore/${cam}/available${date ? `?date=${date}` : ""}`);
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server (ftp available)");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

// ─── SD-card 4K pull routes ───────────────────────────────────────────────────

/**
 * GET /admin/contabo/sd/:cam/available?date=YYYY-MM-DD
 * Proxy: GET {CONTROL_URL}/sd/{cam}/available?date=...
 * Returns which hours of footage actually exist on the SD card for that date.
 * All times are Amman local (UTC+3). Response: { cam, date, totalSegments,
 * hours: [{ hour, segments, bytes }] }
 */
router.get("/admin/contabo/sd/:cam/available", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) { res.status(503).json({ error: "Control server not configured", missing }); return; }

  const cam = req.params.cam as string;
  if (!["camera1", "camera2"].includes(cam)) { res.status(400).json({ error: "Invalid camera" }); return; }

  const date = req.query.date as string | undefined;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "date query param must be YYYY-MM-DD" });
    return;
  }

  try {
    const result = await controlFetch(`/sd/${cam}/available?date=${date}`);
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server (sd available)");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * POST /admin/contabo/hq/:cam?source=sd|playback|ftp&start=...&end=...&title=...
 * Proxy: POST {CONTROL_URL}/record-hq/{cam}?source=...&start=...&end=...&title=...
 * source defaults to "playback" and pulls from the camera's SD card through
 * the playback engine. source="sd" pulls from the same card through a
 * different, slower command. source="ftp" assembles the window (with audio)
 * from the off-schedule FTP store on vps1: POST {CONTROL_URL}/gapstore/{cam}/pull.
 * start/end are "YYYY-MM-DD HH:MM:SS" Amman local time.
 * Returns { status, cam, jobId, poll }
 */
router.post("/admin/contabo/hq/:cam", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) { res.status(503).json({ error: "Control server not configured", missing }); return; }

  const cam = liveCameraAlias(req.params.cam);
  if (!cam || !["camera1", "camera2"].includes(cam)) { res.status(400).json({ error: "Invalid camera" }); return; }

  const source = (req.query.source as string | undefined) ?? "playback";
  if (!["sd", "playback", "ftp"].includes(source)) {
    res.status(400).json({ error: "source must be 'sd', 'playback' or 'ftp'" });
    return;
  }

  const start = req.query.start as string | undefined;
  const end   = req.query.end   as string | undefined;
  const title = req.query.title as string | undefined;
  const suppliedRef = typeof req.query.ref === "string" ? req.query.ref.trim() : "";

  if (!start || !end || !title) {
    res.status(400).json({ error: "start, end, and title query params are required" });
    return;
  }
  if (suppliedRef && !/^[A-Za-z0-9._:-]{1,100}$/.test(suppliedRef)) {
    res.status(400).json({ error: "ref must contain only letters, digits, '.', '_', ':' or '-'" });
    return;
  }

  try {
    const ref = `admin-${suppliedRef || createHash("sha256").update(`${cam}\n${source}\n${start}\n${end}\n${title}`).digest("hex").slice(0, 32)}`;
    const query = new URLSearchParams({ source, start, end, title, ref });
    const dispatch = source === "ftp"
      ? { ok: true as const, result: await controlFetch(gapPullPath(cam, start, end, title), { method: "POST" }, 30_000), attempts: 1 }
      : await controlPostWithRetry(() => controlFetch(`/record-hq/${cam}?${query}`, { method: "POST" }));
    const result = dispatch.result;
    if (!result) {
      logger.error({ cam, source, ref, error: "error" in dispatch ? dispatch.error : undefined, attempts: dispatch.attempts }, "Control server did not return a footage response");
      res.status(502).json({ error: "Control server unreachable", ref });
      return;
    }
    logger.info({ cam, source, ref, ok: result.ok, attempts: dispatch.attempts }, "Footage request queued");
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server (hq queue)");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * GET /admin/contabo/hq/:cam/:jobId
 * Proxy: GET {CONTROL_URL}/record-hq/{cam}/{jobId}
 * Job status. Status field: queued → searching → downloading → waiting_for_camera
 * → assembling → uploading → done | failed.
 * While downloading: segments, bytesExpected, bytesDownloaded, note.
 * When done: videoId, playback (Bunny HLS URL). When failed: error string.
 */
router.get("/admin/contabo/hq/:cam/:jobId", requireContaboAuth as import("express").RequestHandler, async (req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) { res.status(503).json({ error: "Control server not configured", missing }); return; }

  const cam   = liveCameraAlias(req.params.cam);
  const jobId = req.params.jobId as string;

  if (!cam || !["camera1", "camera2"].includes(cam)) { res.status(400).json({ error: "Invalid camera" }); return; }

  try {
    // 30 s — assembling/uploading stages can take a moment to respond.
    const result = await controlFetch(remoteJobPath(cam, jobId), {}, 30_000);
    let body = result.body;
    if (result.ok && body && typeof body === "object" && !Array.isArray(body)) {
      const remoteBody = body as Record<string, unknown>;
      const status = typeof remoteBody.status === "string" ? remoteBody.status.toLowerCase() : "";
      if (status === "done" || status === "completed") {
        try {
          const recordingImport = await registerCompletedAdminCameraJob(cam, remoteBody);
          if (recordingImport) body = { ...remoteBody, recordingImport };
        } catch (error) {
          logger.warn({ cam, jobId, videoId: remoteBody.videoId, err: error }, "Completed Admin footage could not be added to recordings");
          body = {
            ...remoteBody,
            recordingImport: { error: "The video is ready, but could not be added to recordings." },
          };
        }
      }
    }
    res.status(result.ok ? 200 : result.status).json(body);
  } catch (err) {
    logger.error({ err, cam, jobId }, "Failed to reach control server (hq status)");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

/**
 * GET /admin/contabo/hq
 * Proxy: GET {CONTROL_URL}/record-hq
 * All past SD-pull jobs, newest first. Response: { jobs: [...] }
 */
router.get("/admin/contabo/hq", requireContaboAuth as import("express").RequestHandler, async (_req, res): Promise<void> => {
  const missing = missingSecrets();
  if (missing.length > 0) { res.status(503).json({ error: "Control server not configured", missing }); return; }

  try {
    const [result, gap] = await Promise.all([
      controlFetch("/record-hq"),
      controlFetch("/gapstore/pulls").catch(() => null),
    ]);
    const gapJobs = gap?.ok && Array.isArray((gap.body as { jobs?: unknown })?.jobs)
      ? (gap.body as { jobs: Array<Record<string, unknown>> }).jobs
      : [];
    if (result.ok && gapJobs.length > 0 && result.body && typeof result.body === "object"
      && Array.isArray((result.body as { jobs?: unknown }).jobs)) {
      const jobs = [...(result.body as { jobs: Array<Record<string, unknown>> }).jobs, ...gapJobs];
      const when = (j: Record<string, unknown>) => String(j.createdAt ?? j.created_at ?? j.submittedAt ?? "");
      jobs.sort((a, b) => when(b).localeCompare(when(a)));
      res.status(200).json({ ...(result.body as object), jobs });
      return;
    }
    res.status(result.ok ? 200 : result.status).json(result.body);
  } catch (err) {
    logger.error({ err }, "Failed to reach control server (hq list)");
    res.status(502).json({ error: "Control server unreachable" });
  }
});

export default router;
