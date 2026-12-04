import { Router, type IRouter, type Request } from "express";
import crypto from "node:crypto";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { cameraSetupsTable, db, fieldsTable, footageRequestsTable, recordingsTable, userClipsTable, usersTable, varMarksTable } from "@workspace/db";
import { GetPortfolioClipMediaParams } from "@workspace/api-zod";
import {
  BUNNY_STORAGE_API_KEY,
  BUNNY_STORAGE_HOSTNAME,
  BUNNY_STORAGE_ZONE,
  BUNNY_CDN_HOSTNAME,
  getBunnyVideoInfo,
  uploadBufferToBunnyStorage,
  isBunnyStorageConfigured,
  getClipExportCdnUrl,
  storagePullZoneBase,
} from "../lib/bunny";
import {
  forwardExportContentLength,
  isBackupExportRef,
} from "../lib/backupExport";
import {
  hasCompletedPortfolioExport,
  isPortfolioClipShared,
} from "../lib/portfolioPlayback";
import { selectExportSource } from "../lib/exportSource";
import {
  generatePosterFrame,
  posterCropForClip,
  posterStoragePath,
  probeDuration,
  POSTER_WIDTH,
  POSTER_HEIGHT,
} from "../lib/posterFrame";
import {
  getStoragePlaylist,
  normalizeUhdVideoGuid,
  storageRenditionMediaUrl,
  STORAGE_RENDITIONS,
  type StorageRendition,
  isStreamlessStorageVideoUrl,
  storageH264Or4kSource,
  uhdMediaUrl,
} from "../lib/uhdPlayback";
import {
  buildShareCardHtml,
  shareCardPath,
  shareToken,
  verifyPortfolioPlaybackToken,
  verifyShareToken,
} from "../lib/shareCard";
import { logger } from "../lib/logger";
import { loadRoomByCode, matchWindow, rosterFor } from "../lib/matchRooms";

const router: IRouter = Router();

/**
 * Public origin the share links are built against.
 *
 * Open Graph consumers reject relative URLs outright, so this has to resolve to
 * something absolute. The env var wins because behind a CDN or a proxy the
 * request's own Host header is not necessarily the name people were given.
 */
export function publicBaseUrl(req: Request): string {
  const configured = process.env.PUBLIC_SHARE_BASE_URL || process.env.PUBLIC_BASE_URL;
  if (configured) return configured.replace(/\/$/, "");
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0] || req.get("host") || "";
  return `${proto}://${host}`;
}

function appClipUrl(req: Request, clipId: number): string {
  const configured = process.env.PUBLIC_APP_BASE_URL;
  const base = (configured || publicBaseUrl(req)).replace(/\/$/, "");
  return `${base}/watch?clip=${clipId}`;
}

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  }[character] ?? character));
}

type OwnerShareRow = typeof footageRequestsTable.$inferSelect;
export type OwnerShareMeta = {
  token: string;
  streamless: boolean;
  playbackUrl: string | null;
  directStoragePlayback: { fourKUrl: string; h264Url: string } | null;
  fieldName: string;
  startLocal: string;
  endLocal: string;
  expiresAt: string;
  keyMoments: Array<{
    kind: string;
    note: string | null;
    offsetSeconds: number;
  }>;
};

export async function resolveOwnerShare(token: string): Promise<(OwnerShareRow & { fieldName: string }) | null> {
  if (!/^(?:[a-f0-9]{32}|s-[a-f0-9]{32})$/i.test(token)) return null;
  const [row] = await db
    .select({ request: footageRequestsTable, fieldName: fieldsTable.name })
    .from(footageRequestsTable)
    .innerJoin(fieldsTable, eq(fieldsTable.id, footageRequestsTable.fieldId))
    .where(and(
      eq(footageRequestsTable.shareToken, token),
      inArray(footageRequestsTable.status, ["ready", "partial"]),
      // Owner footage, or a portable camera's game (an academy's kit games share too).
      or(
        isNull(footageRequestsTable.academyId),
        sql`exists (select 1 from ${cameraSetupsTable} where ${cameraSetupsTable.footageRequestId} = ${footageRequestsTable.id})`,
      ),
      eq(footageRequestsTable.shareRevoked, false),
      gt(footageRequestsTable.shareExpiresAt, new Date()),
    ));
  if (!row || !row.request.videoId) return null;
  return { ...row.request, fieldName: row.fieldName };
}

function isStreamlessShare(share: Pick<OwnerShareRow, "shareToken">): boolean {
  return typeof share.shareToken === "string" && /^s-[a-f0-9]{32}$/i.test(share.shareToken);
}

function verifyStreamResourceId(token: string, resourceId: string): string | null {
  const separator = resourceId.lastIndexOf(".");
  if (separator <= 0 || separator === resourceId.length - 1) return null;

  const encodedPath = resourceId.slice(0, separator);
  const presentedSignature = resourceId.slice(separator + 1);
  if (!/^[0-9a-f]{32}$/.test(presentedSignature)) return null;

  let upstreamPath: string;
  try {
    upstreamPath = Buffer.from(encodedPath, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!upstreamPath.startsWith("/") || upstreamPath.includes("\0")) return null;

  const expectedSignature = crypto
    .createHmac(
      "sha256",
      process.env.CLIP_SHARE_URL_SECRET ||
        process.env.CLIP_EXPORT_URL_SECRET ||
        BUNNY_STORAGE_API_KEY ||
        "replay-dev-share-secret",
    )
    .update(`${token}\n${upstreamPath}`)
    .digest("hex")
    .slice(0, 32);
  const expected = Buffer.from(expectedSignature, "hex");
  const presented = Buffer.from(presentedSignature, "hex");
  if (expected.length !== presented.length || !crypto.timingSafeEqual(expected, presented)) {
    return null;
  }
  return upstreamPath;
}

const ENGLISH_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const ARABIC_MONTHS = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
];
const ENGLISH_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ARABIC_WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function localCalendarDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  const [, year, month, day] = match;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), 12));
}

function localDateLabel(value: string, language: "en" | "ar"): string {
  const date = localCalendarDate(value);
  if (!date) return value;
  const day = date.getUTCDate();
  const month = language === "ar" ? ARABIC_MONTHS[date.getUTCMonth()] : ENGLISH_MONTHS[date.getUTCMonth()];
  const weekday = language === "ar" ? ARABIC_WEEKDAYS[date.getUTCDay()] : ENGLISH_WEEKDAYS[date.getUTCDay()];
  return `${weekday} ${day} ${month}`;
}

function ownerWindowLabel(
  startLocal: string,
  endLocal: string,
  language: "en" | "ar",
): string {
  const startDate = localDateLabel(startLocal, language);
  const endDate = localDateLabel(endLocal, language);
  const startTime = startLocal.slice(11, 16);
  const endTime = endLocal.slice(11, 16);
  return startDate === endDate
    ? `${startDate} · ${startTime}–${endTime}`
    : `${startDate} · ${startTime}–${endDate} · ${endTime}`;
}

function ammanLocalInstant(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) return Number.NaN;
  const [, year, month, day, hour, minute] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) - 3 * 60 * 60 * 1000;
}

async function ownerShareMeta(share: OwnerShareRow & { fieldName: string }): Promise<OwnerShareMeta> {
  const marks = await db.select({
    kind: varMarksTable.kind,
    note: varMarksTable.note,
    atUtc: varMarksTable.atUtc,
  }).from(varMarksTable)
    .where(eq(varMarksTable.footageRequestId, share.id))
    .orderBy(asc(varMarksTable.atUtc), asc(varMarksTable.id));
  const startInstant = ammanLocalInstant(share.startLocal);
  const streamless = isStreamlessShare(share);
  const storageGuid = streamless ? normalizeUhdVideoGuid(share.videoId) : null;
  const directStoragePlayback = storageGuid
    ? {
      fourKUrl: `${storagePullZoneBase()}/vod/${storageGuid}/play.m3u8`,
      h264Url: `${storagePullZoneBase()}/vod/${storageGuid}/play.m3u8`,
    }
    : null;
  const playbackGuid = normalizeUhdVideoGuid(share.videoId);
  const playbackUrl = playbackGuid
    ? `/w/${share.shareToken!}/manifest.m3u8`
    : null;
  return {
    token: share.shareToken!,
    streamless,
    playbackUrl,
    directStoragePlayback,
    fieldName: share.fieldName,
    startLocal: share.startLocal,
    endLocal: share.endLocal,
    expiresAt: share.shareExpiresAt!.toISOString(),
    keyMoments: marks
      .filter((mark) => Number.isFinite(startInstant))
      .map((mark) => ({
        kind: mark.kind,
        note: mark.note,
        offsetSeconds: (mark.atUtc.getTime() - startInstant) / 1000,
      })),
  };
}

function expiryDateLabel(value: Date, language: "en" | "ar"): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Amman",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value).map((part) => [part.type, part.value]));
  const monthIndex = Number(parts.month) - 1;
  const month = language === "ar" ? ARABIC_MONTHS[monthIndex] : ENGLISH_MONTHS[monthIndex];
  return `${Number(parts.day)} ${month}`;
}

function ownerShareUnavailableHtml(req: Request): string {
  const base = publicBaseUrl(req);
  const e = htmlEscape;
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>This link is no longer available. · Replay</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Cairo:wght@500;600;700&family=Rajdhani:wght@500;600;700&display=swap');
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: #0B0F1A; color: #eef4f8;
    font: 15px/1.5 "Rajdhani", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { width: min(100%, 560px); min-height: 100vh; display: grid; place-content: center;
    margin: 0 auto; padding: 2rem 1.25rem; text-align: center; }
  .brand { margin-bottom: 2rem; color: #D4FF4F; font-size: .8rem; font-weight: 700; letter-spacing: .28em; }
  .card { border: 1px solid rgba(255,255,255,.1); border-radius: 1.5rem; padding: 2rem 1.25rem;
    background: rgba(20,27,43,.78); box-shadow: 0 24px 80px rgba(0,0,0,.28); }
  h1 { margin: 0; color: #f5f8fb; font-size: clamp(1.8rem, 7vw, 2.6rem); line-height: 1; }
  p { margin: .75rem 0 0; color: #a7b4c2; font-family: "Cairo", sans-serif; }
  .ar { display: none; direction: rtl; }
  .language { display: flex; justify-content: center; gap: .45rem; margin-top: 1.5rem; }
  button, a { border: 0; border-radius: .7rem; padding: .65rem .9rem; background: #17212c;
    color: #d9e6f0; text-decoration: none; font: inherit; cursor: pointer; }
  button.active, .home { background: #D4FF4F; color: #0B0F1A; font-weight: 700; }
  .home { display: inline-block; margin-top: 1.5rem; }
</style>
</head>
<body>
<main>
  <div class="brand">REPLAY</div>
  <div class="card">
    <div class="en">
      <h1>This link is no longer available.</h1>
      <a class="home" href="${e(base)}">Open Replay</a>
    </div>
    <div class="ar">
      <h1>هذا الرابط لم يعد متاحاً.</h1>
      <a class="home" href="${e(base)}">فتح Replay</a>
    </div>
    <div class="language" aria-label="Language">
      <button id="en-button" type="button">English</button>
      <button id="ar-button" type="button">العربية</button>
    </div>
  </div>
</main>
<script>
(() => {
  const en = document.querySelector(".en");
  const ar = document.querySelector(".ar");
  const enButton = document.getElementById("en-button");
  const arButton = document.getElementById("ar-button");
  const setLanguage = (language) => {
    const arabic = language === "ar";
    document.documentElement.lang = language;
    document.documentElement.dir = arabic ? "rtl" : "ltr";
    en.style.display = arabic ? "none" : "block";
    ar.style.display = arabic ? "block" : "none";
    enButton.classList.toggle("active", !arabic);
    arButton.classList.toggle("active", arabic);
  };
  enButton.addEventListener("click", () => setLanguage("en"));
  arButton.addEventListener("click", () => setLanguage("ar"));
  setLanguage(new URLSearchParams(location.search).get("lang") === "ar"
    || navigator.language.toLowerCase().startsWith("ar") ? "ar" : "en");
})();
</script>
</body>
</html>`;
}

/**
 * The API owns the public share URL, but the interactive page belongs to the
 * web artifact. In production the built file is available beside the API
 * process; in development the API asks Vite for its current index so HMR
 * module URLs remain valid. Tests deliberately use the existing HTML fallback.
 */
async function getSpaIndexHtml(): Promise<string | null> {
  if (process.env.NODE_ENV === "production") {
    const candidates = [
      path.resolve(process.cwd(), "artifacts/soccerwatch/dist/public/index.html"),
      path.resolve(process.cwd(), "../soccerwatch/dist/public/index.html"),
      path.resolve(process.cwd(), "../../artifacts/soccerwatch/dist/public/index.html"),
    ];
    for (const candidate of candidates) {
      try {
        return await readFile(candidate, "utf8");
      } catch {
        // Try the next deployment layout.
      }
    }
  }

  if (process.env.NODE_ENV !== "test") {
    const webPort = process.env.SOCCERWATCH_PORT ?? process.env.WEB_PORT ?? "20097";
    try {
      const response = await fetch(`http://127.0.0.1:${webPort}/`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (response.ok) {
        const html = await response.text();
        if (/<head[\s>]/i.test(html) && /<\/head>/i.test(html)) return html;
      }
    } catch {
      // The old server-rendered page is the explicit fallback below.
    }
  }

  return null;
}

async function injectOwnerShareTags(
  indexHtml: string,
  req: Request,
  share: OwnerShareRow & { fieldName: string },
): Promise<string | null> {
  const meta = await ownerShareMeta(share);
  const base = publicBaseUrl(req);
  const pageUrl = `${base}/w/${meta.token}`;
  const posterUrl = `${pageUrl}/poster.jpg`;
  const description = ownerWindowLabel(meta.startLocal, meta.endLocal, "en");
  const escapedJson = JSON.stringify(meta)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
  const e = htmlEscape;
  const tags = [
    `<title>${e(`${meta.fieldName} · Replay`)}</title>`,
    `<meta name="description" content="${e(description)}" />`,
    `<meta property="og:title" content="${e(`${meta.fieldName} · Replay`)}" />`,
    `<meta property="og:description" content="${e(description)}" />`,
    `<meta property="og:type" content="video.other" />`,
    `<meta property="og:url" content="${e(pageUrl)}" />`,
    `<meta property="og:image" content="${e(posterUrl)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${e(`${meta.fieldName} · Replay`)}" />`,
    `<meta name="twitter:description" content="${e(description)}" />`,
    `<meta name="twitter:image" content="${e(posterUrl)}" />`,
    `<script>window.__OWNER_SHARE__ = ${escapedJson};</script>`,
  ].join("\n");
  const head = indexHtml.match(/<head[^>]*>/i);
  if (!head || head.index == null) return null;

  // Remove the generic title/description and let the share-specific values
  // win for crawlers that use the first matching tag.
  const withoutGenericTags = indexHtml
    .replace(/<title>[\s\S]*?<\/title>/i, "")
    .replace(/<meta\s+name=["']description["'][^>]*\/?>/gi, "")
    .replace(/<meta\s+property=["']og:(?:title|description|type|url|image)["'][^>]*\/?>/gi, "")
    .replace(/<meta\s+name=["']twitter:(?:card|title|description|image)["'][^>]*\/?>/gi, "");
  return withoutGenericTags.replace(/<\/head>/i, `${tags}\n</head>`);
}

function ownerShareHtml(
  req: Request,
  share: OwnerShareRow & { fieldName: string },
): string {
  const token = share.shareToken!;
  const base = publicBaseUrl(req);
  const pageUrl = `${base}/w/${token}`;
  const manifestUrl = `${pageUrl}/manifest.m3u8`;
  const title = share.fieldName;
  const windowEnglish = ownerWindowLabel(share.startLocal, share.endLocal, "en");
  const windowArabic = ownerWindowLabel(share.startLocal, share.endLocal, "ar");
  const expiryEnglish = `Available until ${expiryDateLabel(share.shareExpiresAt!, "en")}`;
  const expiryArabic = `متاح حتى ${expiryDateLabel(share.shareExpiresAt!, "ar")}`;
  const e = htmlEscape;
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${e(title)} · Replay</title>
<meta name="description" content="${e(windowEnglish)}" />
<link rel="canonical" href="${e(pageUrl)}" />
<meta property="og:type" content="video.other" />
<meta property="og:site_name" content="Replay" />
<meta property="og:title" content="${e(title)}" />
<meta property="og:description" content="${e(windowEnglish)}" />
<meta property="og:url" content="${e(pageUrl)}" />
<meta name="twitter:card" content="summary" />
<style>
  @import url('https://fonts.googleapis.com/css2?family=Cairo:wght@500;600;700&family=Rajdhani:wght@500;600;700&display=swap');
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: #0B0F1A; color: #eef4f8;
    font: 15px/1.5 "Rajdhani", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { width: min(100%, 980px); margin: 0 auto; padding: 0 0 2rem; }
  .stage { position: relative; background: #000; }
  video { display: block; width: 100%; max-height: 78vh; background: #000; }
  .quality-toggle { position: absolute; z-index: 2; inset-block-start: .75rem; inset-inline-end: .75rem;
    display: none; border: 1px solid rgba(255,255,255,.25); background: rgba(11,15,26,.8);
    color: #eef4f8; font-size: .75rem; font-weight: 700; }
  .quality-toast { position: absolute; z-index: 2; inset-inline: .75rem; inset-block-end: .75rem;
    display: none; width: fit-content; margin-inline: auto; border-radius: 999px; padding: .45rem .75rem;
    background: rgba(11,15,26,.9); color: #fff; font-size: .78rem; }
  .content { padding: 1.1rem 1rem; }
  .brand { padding: 1rem 1rem .65rem; color: #D4FF4F; font-size: .75rem; font-weight: 700;
    letter-spacing: .28em; }
  h1 { margin: 0 0 .35rem; font-size: clamp(1.45rem, 5vw, 2rem); line-height: 1; }
  p { margin: 0; color: #a7b4c2; }
  .window { font-size: 1rem; font-weight: 600; }
  .ar { display: none; direction: rtl; font-family: "Cairo", sans-serif; }
  .ar h1, .ar p, .ar a, .ar button { font-family: "Cairo", sans-serif; }
  .expiry { display: inline-block; margin-top: .75rem; border: 1px solid rgba(212,255,79,.25);
    border-radius: 999px; padding: .25rem .65rem; color: #D4FF4F; font-size: .78rem; font-weight: 600; }
  .language { display: flex; gap: .45rem; margin: 1rem 0 0; }
  button, a { border: 0; border-radius: .65rem; padding: .65rem .9rem;
    background: #17212c; color: #d9e6f0; text-decoration: none; font: inherit; cursor: pointer; }
  button.active { background: #D4FF4F; color: #0B0F1A; }
  .cta { display: flex; align-items: center; justify-content: space-between; gap: 1rem;
    margin-top: 1.25rem; border: 1px solid rgba(255,255,255,.1); border-radius: 1rem;
    padding: .85rem 1rem; background: rgba(20,27,43,.78); }
  .cta p { color: #eef4f8; font-weight: 600; }
  .home { display: inline-block; flex-shrink: 0; background: #D4FF4F; color: #0B0F1A; font-weight: 700; }
</style>
</head>
<body>
<main>
  <div class="brand">REPLAY</div>
  <div class="stage">
    <video id="owner-video" controls controlsList="nodownload noplaybackrate" playsinline preload="metadata"></video>
    <button id="quality-toggle" class="quality-toggle" type="button">4K</button>
    <div id="quality-toast" class="quality-toast" aria-live="polite"></div>
  </div>
  <div class="content">
    <div class="en">
      <h1>${e(title)}</h1>
      <p class="window">${e(windowEnglish)}</p>
      <span class="expiry">${e(expiryEnglish)}</span>
      <div class="cta"><p>Want your own clips?</p><a class="home" href="${e(base)}">Open Replay</a></div>
    </div>
    <div class="ar">
      <h1>${e(title)}</h1>
      <p class="window">${e(windowArabic)}</p>
      <span class="expiry">${e(expiryArabic)}</span>
      <div class="cta"><p>بدك مقاطعك الخاصة؟</p><a class="home" href="${e(base)}">افتح Replay</a></div>
    </div>
    <div class="language" aria-label="Language">
      <button id="en-button" type="button">English</button>
      <button id="ar-button" type="button">العربية</button>
    </div>
  </div>
</main>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.6.16/dist/hls.min.js"></script>
<script>
(() => {
  const videoId = "owner-share";
  const manifest = ${JSON.stringify(manifestUrl)};
  const video = document.getElementById("owner-video");
  const en = document.querySelector(".en");
  const ar = document.querySelector(".ar");
  const enButton = document.getElementById("en-button");
  const arButton = document.getElementById("ar-button");
  const qualityButton = document.getElementById("quality-toggle");
  const qualityToast = document.getElementById("quality-toast");
  let activeLanguage = "en";
  let sourceStage = "storage";
  let hls = null;
  let waitTimer = null;
  let waiting = false;
  let storageRecoveryStep = 0;
  let lastVideoTime = 0;
  const setLanguage = (language) => {
    const arabic = language === "ar";
    activeLanguage = language;
    document.documentElement.lang = language;
    document.documentElement.dir = arabic ? "rtl" : "ltr";
    en.style.display = arabic ? "none" : "block";
    ar.style.display = arabic ? "block" : "none";
    enButton.classList.toggle("active", !arabic);
    arButton.classList.toggle("active", arabic);
  };
  enButton.addEventListener("click", () => setLanguage("en"));
  arButton.addEventListener("click", () => setLanguage("ar"));
  setLanguage(new URLSearchParams(location.search).get("lang") === "ar"
    || navigator.language.toLowerCase().startsWith("ar") ? "ar" : "en");
  const playlistAvailable = async (url) => {
    try {
      const response = await fetch(url, { method: "HEAD", credentials: "include", cache: "no-store" });
      const available = response.ok;
      if (!available) console.warn("[owner-share] Direct CDN playlist rejected", { url: response.url || url, status: response.status });
      try { await response.body?.cancel(); } catch {}
      return available;
    } catch (error) {
      console.warn("[owner-share] Direct CDN playlist request failed", { url, status: null, error: String(error) });
      return false;
    }
  };
  const reloadStorageAtCurrentTime = (details) => {
    if (storageRecoveryStep >= 3) {
      qualityToast.textContent = activeLanguage === "ar"
        ? "الفيديو قيد التجهيز، ارجع بعد شوي."
        : "This video is being prepared, check back soon.";
      qualityToast.style.display = "block";
      return;
    }
    storageRecoveryStep = 3;
    const position = Math.max(0, video.currentTime || 0);
    const paused = video.paused;
    const playbackRate = video.playbackRate;
    console.warn("[storage-playback]", { videoId, time: position, action: "reload-storage-source", error: details });
    startSource("storage", position, paused, playbackRate);
  };
  const recoverStorageFatal = (instance, details) => {
    if (storageRecoveryStep === 0) {
      storageRecoveryStep = 1;
      try { instance.recoverMediaError(); } catch { reloadStorageAtCurrentTime(details); }
      return;
    }
    if (storageRecoveryStep === 1) {
      storageRecoveryStep = 2;
      try { instance.swapAudioCodec(); } catch {}
      try { instance.recoverMediaError(); } catch { reloadStorageAtCurrentTime(details); }
      return;
    }
    reloadStorageAtCurrentTime(details);
  };
  const setQualityButton = () => {
    qualityButton.style.display = "none";
  };
  const startSource = (stage, position = null, paused = null, playbackRate = video.playbackRate) => {
    sourceStage = stage;
    if (hls) { hls.destroy(); hls = null; }
    video.pause();
    video.removeAttribute("src");
    video.load();
    lastVideoTime = position ?? 0;
    const source = manifest;
    const restorePlayback = () => {
      if (position !== null && Number.isFinite(position)) video.currentTime = position;
      video.playbackRate = playbackRate;
      if (paused !== true) video.play().catch(() => {});
      else video.pause();
      setQualityButton();
    };
    if (window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls({ enableWorker: false, startLevel: 0, startPosition: position ?? -1 });
      const instance = hls;
      const max720Index = () => Math.max(0, ...instance.levels.map((level, index) =>
        (level.height || 0) <= 720 ? index : -1));
      const screenAllows4k = () => window.innerWidth >= 1280 && window.innerHeight >= 720;
      const applyLevelCap = () => {
        if (!instance.levels.length) return;
        const cap = screenAllows4k() ? instance.levels.length - 1 : max720Index();
        instance.autoLevelCapping = cap;
        if (!screenAllows4k() && (instance.currentLevel < 0 || instance.currentLevel > cap)) {
          instance.currentLevel = cap;
        }
      };
      const onLevelSwitched = (_event, data) => {
        const level = instance.levels[data.level];
        if (!level || (level.height || 0) <= 720) return;
        const measured = instance.bandwidthEstimate;
        if (!screenAllows4k() || !Number.isFinite(measured) || measured < (level.bitrate || 0) * 1.25) {
          instance.autoLevelCapping = max720Index();
          instance.currentLevel = max720Index();
        }
      };
      window.addEventListener("resize", applyLevelCap);
      instance.on(window.Hls.Events.DESTROYING, () => window.removeEventListener("resize", applyLevelCap));
      instance.on(window.Hls.Events.MANIFEST_PARSED, applyLevelCap);
      instance.on(window.Hls.Events.LEVEL_SWITCHED, onLevelSwitched);
      instance.on(window.Hls.Events.ERROR, (_event, data) => {
        const details = String(data.details ?? "");
        if (data.fatal) {
          console.error("[owner-share] Storage playback failed", {
            url: data.frag?.url ?? data.url ?? source,
            status: data.response?.code ?? null,
            details,
          });
        }
        if (instance !== hls || !data.fatal) return;
        recoverStorageFatal(instance, data);
      });
      instance.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (instance !== hls) return;
        applyLevelCap();
        if (position !== null) instance.startLoad(position);
        restorePlayback();
      });
      instance.loadSource(source);
      instance.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = source;
      video.addEventListener("loadedmetadata", restorePlayback, { once: true });
      video.onerror = () => {
        reloadStorageAtCurrentTime({ code: video.error?.code ?? null, message: video.error?.message ?? null });
      };
      video.load();
    } else {
      video.src = source;
      video.addEventListener("loadedmetadata", restorePlayback, { once: true });
    }
    setQualityButton();
  };
  qualityButton.addEventListener("click", () => {
    return;
  });
  const clearStallTimer = () => {
    waiting = false;
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
  };
  const onPlaying = () => {
    clearStallTimer();
  };
  const onWait = () => {
    if (sourceStage !== "storage" || video.paused || waiting) return;
    waiting = true;
    const stalledAt = Math.max(0, video.currentTime || 0);
    waitTimer = window.setTimeout(() => {
      waitTimer = null;
      if (!waiting || video.paused || Math.abs((video.currentTime || 0) - stalledAt) > 0.15) return;
      const nextTime = Math.min(Number.isFinite(video.duration) ? video.duration : stalledAt + 2, stalledAt + 2);
      console.warn("[storage-playback]", { videoId, time: stalledAt, action: "skip-damaged-stretch" });
      video.currentTime = nextTime;
      waiting = false;
    }, 6000);
  };
  const onProgress = () => {
    const now = Math.max(0, video.currentTime || 0);
    if (Math.abs(now - lastVideoTime) > 0.15) {
      lastVideoTime = now;
      storageRecoveryStep = 0;
      clearStallTimer();
    }
  };
  video.addEventListener("waiting", onWait);
  video.addEventListener("stalled", onWait);
  video.addEventListener("playing", onPlaying);
  video.addEventListener("pause", clearStallTimer);
  video.addEventListener("timeupdate", onProgress);
  void (async () => {
    const available = await playlistAvailable(manifest);
    console.info("[owner-share] Source selected", {
      source: available ? "Storage play.m3u8" : "Storage unavailable",
    });
    setQualityButton();
    if (available) startSource("storage");
    else {
      qualityToast.textContent = activeLanguage === "ar"
        ? "يتم تجهيز هذا الفيديو، يرجى العودة قريباً."
        : "This video is being prepared, check back soon.";
      qualityToast.style.display = "block";
    }
  })();
})();
</script>
</body>
</html>`;
}

router.get(["/w/:token", "/api/w/:token"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.setHeader("Cache-Control", "no-store");
    res.removeHeader("Vary");
    res.status(404).type("text/html").send(ownerShareUnavailableHtml(req));
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.removeHeader("Vary");
  const indexHtml = await getSpaIndexHtml();
  const spaHtml = indexHtml ? await injectOwnerShareTags(indexHtml, req, share) : null;
  res.type("text/html").send(spaHtml ?? ownerShareHtml(req, share));
});

router.get(["/w/:token/meta", "/api/w/:token/meta"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.setHeader("Cache-Control", "no-store");
    res.removeHeader("Vary");
    res.status(404).type("text/html").send(ownerShareUnavailableHtml(req));
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.removeHeader("Vary");
  res.json(await ownerShareMeta(share));
});

router.get(["/w/:token/room-playback", "/api/w/:token/room-playback"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  const roomCode = typeof req.query.m === "string" ? req.query.m : "";
  const room = roomCode ? await loadRoomByCode(roomCode) : null;
  const guid = share && isStreamlessShare(share) && room?.request.id === share.id
    ? normalizeUhdVideoGuid(share.videoId)
    : null;
  if (!guid) {
    res.setHeader("Cache-Control", "no-store");
    res.status(404).json({ error: "Not found" });
    return;
  }
  const base = storagePullZoneBase();
  res.setHeader("Cache-Control", "no-store");
  const playbackUrl = `${base}/vod/${guid}/play.m3u8`;
  res.json({ fourKUrl: playbackUrl, h264Url: playbackUrl });
});

const ownerPosterCache = new Map<string, string>();
const ownerPosterInFlight = new Map<string, Promise<string | null>>();

function ownerPosterPath(token: string): string {
  return `posters/owner-${token}.jpg`;
}

async function ownerPosterExists(storagePath: string): Promise<boolean> {
  if (!isBunnyStorageConfigured()) return false;
  try {
    const response = await fetch(
      `https://${BUNNY_STORAGE_HOSTNAME}/${BUNNY_STORAGE_ZONE}/${storagePath}`,
      {
        method: "HEAD",
        headers: { AccessKey: BUNNY_STORAGE_API_KEY },
        signal: AbortSignal.timeout(5_000),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

async function ensureOwnerSharePoster(
  share: OwnerShareRow & { fieldName: string },
): Promise<string | null> {
  const token = share.shareToken!;
  const cached = ownerPosterCache.get(token);
  if (cached) return cached;

  const existingPath = ownerPosterPath(token);
  if (await ownerPosterExists(existingPath)) {
    ownerPosterCache.set(token, existingPath);
    return existingPath;
  }

  const running = ownerPosterInFlight.get(token);
  if (running) return running;

  const generation = (async (): Promise<string | null> => {
    try {
      let result;
      if (isStreamlessShare(share)) {
        const source = await storageH264Or4kSource(share.videoId);
        if (!source) throw new Error("No H.264 or 4K Storage playlist is available for this poster");
        const referer = `${new URL(source.url).origin}/`;
        const duration = await probeDuration(source.url, referer);
        result = await generatePosterFrame({
          sourceUrl: source.url,
          referer,
          startSec: 0,
          endSec: duration,
          crop: null,
          sourceAspect: 32 / 9,
        });
      } else {
        const { duration, hasMP4Fallback, availableResolutions } = await getBunnyVideoInfo(share.videoId!);
        const referer = `https://${BUNNY_CDN_HOSTNAME}/`;
        const source = await selectExportSource({
          videoId: share.videoId!,
          hasMP4Fallback,
          availableResolutions,
          referer,
        });
        result = await generatePosterFrame({
          sourceUrl: source.url,
          referer,
          startSec: 0,
          endSec: duration,
          crop: null,
          sourceAspect: 32 / 9,
        });
      }
      await uploadBufferToBunnyStorage(result.buffer, existingPath, "image/jpeg");
      ownerPosterCache.set(token, existingPath);
      logger.info({ token, path: existingPath, atSec: result.atSec }, "Generated owner share poster");
      return existingPath;
    } catch (err) {
      logger.error({ err, token }, "Owner share poster generation failed");
      return null;
    } finally {
      ownerPosterInFlight.delete(token);
    }
  })();
  ownerPosterInFlight.set(token, generation);
  return generation;
}

router.get(["/w/:token/poster.jpg", "/api/w/:token/poster.jpg"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.setHeader("Cache-Control", "no-store");
    res.removeHeader("Vary");
    res.status(404).type("text/html").send(ownerShareUnavailableHtml(req));
    return;
  }
  if (isStreamlessShare(share)) {
    const guid = normalizeUhdVideoGuid(share.videoId);
    if (!guid) {
      res.status(404).end();
      return;
    }
    await proxyOwnerShareStorageMedia(
      req,
      res,
      share,
      `${storagePullZoneBase()}/vod/${guid}/thumb.jpg`,
      "image/jpeg",
    );
    return;
  }
  const posterPath = await ensureOwnerSharePoster(share);
  if (!posterPath) {
    res.status(404).end();
    return;
  }
  await proxyStorageObject(req, res, posterPath, "image/jpeg", 31536000);
});

async function proxyOwnerShareStorageMedia(
  req: Request,
  res: import("express").Response,
  share: OwnerShareRow & { fieldName: string },
  mediaUrl: string,
  contentType: string,
): Promise<void> {
  const range = req.header("range");
  if (range && !/^bytes=\d+-\d*$/i.test(range)) {
    res.setHeader("Accept-Ranges", "bytes");
    res.status(416).type("text/plain").send("Invalid byte range");
    return;
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const headers: Record<string, string> = {};
  if (range) headers.Range = range;
  const ifRange = req.header("if-range");
  if (ifRange) headers["If-Range"] = ifRange;
  const response = await fetch(mediaUrl, {
    headers,
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]),
  }).catch(() => null);
  if (!response?.ok || !response.body) {
    try { await response?.body?.cancel(); } catch { /* upstream closed */ }
    res.setHeader("Accept-Ranges", "bytes");
    if (response?.headers.get("content-range")) {
      res.setHeader("Content-Range", response.headers.get("content-range")!);
    }
    res.status(response?.status === 404 ? 404 : response?.status === 416 ? 416 : 502)
      .type("text/plain").send("Not found");
    return;
  }
  if (range && response.status !== 206) {
    try { await response.body.cancel(); } catch { /* upstream ignored the range */ }
    res.setHeader("Accept-Ranges", "bytes");
    res.status(502).type("text/plain").send("Storage did not honor the byte range");
    return;
  }
  res.status(response.status);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Accept-Ranges", response.headers.get("accept-ranges") ?? "bytes");
  for (const header of ["content-length", "content-range", "etag", "last-modified"] as const) {
    const value = response.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  try {
    await pipeline(
      Readable.fromWeb(response.body as import("stream/web").ReadableStream<Uint8Array>),
      res,
    );
  } catch (error) {
    if (!abort.signal.aborted) logger.warn({ err: error, requestId: share.id }, "Owner-share Storage media proxy failed");
  }
}

router.get(["/w/:token/manifest.m3u8", "/api/w/:token/manifest.m3u8"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  const guid = normalizeUhdVideoGuid(share.videoId);
  if (!guid) {
    res.status(404).type("text/plain").send("The recording is still processing");
    return;
  }
  res.redirect(302, `${storagePullZoneBase()}/vod/${guid}/play.m3u8`);
});

for (const rendition of ["h264", "720", "uhd", "play"] as const) {
  router.get([`/w/:token/${rendition}.m3u8`, `/api/w/:token/${rendition}.m3u8`], async (req, res): Promise<void> => {
    const token = String(req.params.token ?? "");
    const share = await resolveOwnerShare(token);
    if (!share) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    const guid = normalizeUhdVideoGuid(share.videoId);
    if (!guid) {
      res.status(404).type("text/plain").send("The recording is still processing");
      return;
    }
    res.redirect(302, `${storagePullZoneBase()}/vod/${guid}/play.m3u8`);
  });
}

router.get(["/w/:token/4k.m3u8", "/api/w/:token/4k.m3u8"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  const guid = normalizeUhdVideoGuid(share.videoId);
  if (!guid) {
    res.status(404).type("text/plain").send("The recording is still processing");
    return;
  }
  res.redirect(302, `${storagePullZoneBase()}/vod/${guid}/play.m3u8`);
});

for (const rendition of ["h264"] as const) {
  router.get([`/w/:token/${rendition}.mp4`, `/api/w/:token/${rendition}.mp4`], async (req, res): Promise<void> => {
    const token = String(req.params.token ?? "");
    const share = await resolveOwnerShare(token);
    const guid = normalizeUhdVideoGuid(share?.videoId);
    if (!share || !guid || !STORAGE_RENDITIONS.includes(rendition)) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.redirect(302, storageRenditionMediaUrl(guid, rendition));
  });
}

router.get(["/w/:token/4k.mp4", "/api/w/:token/4k.mp4"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }

  let mediaUrl: string;
  try {
    mediaUrl = storageRenditionMediaUrl(share.videoId!, "4k");
  } catch {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  res.redirect(302, mediaUrl);
});

router.get(["/w/:token/resource/:resourceId", "/api/w/:token/resource/:resourceId"], async (req, res): Promise<void> => {
  const token = String(req.params.token ?? "");
  const upstreamPath = verifyStreamResourceId(token, String(req.params.resourceId ?? ""));
  if (!upstreamPath) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  const share = await resolveOwnerShare(token);
  if (!share) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  const upstreamUrl = `https://${BUNNY_CDN_HOSTNAME}${upstreamPath}`;
  res.redirect(302, upstreamUrl);
});

type ClipRow = typeof userClipsTable.$inferSelect;

/** Resolve `:id`/`:token`, or null. Every failure is a 404: a wrong token must
 *  not be distinguishable from a missing clip, or the ids become enumerable. */
async function resolveSharedClip(req: Request): Promise<ClipRow | null> {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clipId = Number.parseInt(String(rawId), 10);
  if (!Number.isFinite(clipId)) return null;
  const token = String(Array.isArray(req.params.token) ? req.params.token[0] : req.params.token ?? "");
  if (!verifyShareToken(clipId, token)) return null;

  const [clip] = await db.select().from(userClipsTable).where(eq(userClipsTable.id, clipId));
  if (!clip || clip.isHidden) return null;
  return clip;
}

/**
 * Make sure the clip has a poster, generating one if not.
 *
 * Lazy on purpose: most clips are never shared, and a poster costs a seek
 * against an hour-long source. Generating at export time would pay that for
 * every clip in the product to serve the few that get sent to somebody.
 *
 * The rendered export is the preferred source when it exists — it is already
 * cropped, branded and small, so the poster is both cheaper and a truthful
 * preview of what the viewer will actually watch. The panorama is the fallback,
 * and there the clip's own crop has to be applied or the card advertises the
 * wrong part of the pitch.
 *
 * One render per clip at a time: concurrent callers (a burst of shares, the
 * card and the share link together) wait on the render already running instead
 * of each starting FFmpeg.
 */
export function ensureClipPoster(clip: ClipRow): Promise<string | null> {
  if (clip.posterPath) return Promise.resolve(clip.posterPath);
  if (!isBunnyStorageConfigured()) return Promise.resolve(null);
  const running = posterRenders.get(clip.id);
  if (running) return running;
  const render = renderClipPoster(clip).finally(() => {
    posterRenders.delete(clip.id);
  });
  posterRenders.set(clip.id, render);
  return render;
}

const posterRenders = new Map<number, Promise<string | null>>();

async function renderClipPoster(clip: ClipRow): Promise<string | null> {
  try {
    let result;
    // A backup (vps1) export is not a URL FFmpeg can open; take the poster
    // from the panorama for those, exactly as for a clip not yet exported.
    if (clip.exportedUrl && !isBackupExportRef(clip.exportedUrl)) {
      const duration = await probeDuration(clip.exportedUrl);
      result = await generatePosterFrame({
        sourceUrl: clip.exportedUrl,
        startSec: 0,
        endSec: duration,
        crop: null,
        sourceAspect: clip.aspectRatio === "9:16" ? 9 / 16 : 16 / 9,
      });
    } else {
      const [recording, request] = await Promise.all([
        clip.sourceRecordingId
          ? db.select({ videoUrl: recordingsTable.videoUrl }).from(recordingsTable)
            .where(eq(recordingsTable.id, clip.sourceRecordingId)).limit(1)
          : Promise.resolve([]),
        clip.footageRequestId
          ? db.select({ shareToken: footageRequestsTable.shareToken }).from(footageRequestsTable)
            .where(eq(footageRequestsTable.id, clip.footageRequestId)).limit(1)
          : Promise.resolve([]),
      ]);
      const streamlessStorage = isStreamlessStorageVideoUrl(recording[0]?.videoUrl)
        || /^s-[a-f0-9]{32}$/i.test(request[0]?.shareToken ?? "");
      if (streamlessStorage) {
        let sourceUrl: string | null = null;
        for (const rendition of ["h264", "4k"] as const) {
          if (await getStoragePlaylist(clip.videoId, rendition)) {
            sourceUrl = storageRenditionMediaUrl(clip.videoId, rendition);
            break;
          }
        }
        if (!sourceUrl) throw new Error("No Storage rendition is ready for this clip poster");
        const duration = await probeDuration(sourceUrl);
        const startSec = Math.max(0, Number.parseFloat(clip.startTime) * duration);
        const endSec = Math.min(duration, Number.parseFloat(clip.endTime) * duration);
        result = await generatePosterFrame({
          sourceUrl,
          referer: `${new URL(sourceUrl).origin}/`,
          startSec,
          endSec,
          crop: posterCropForClip(clip.cropPath ?? [], clip.aspectRatio),
        });
      } else {
        const { duration, hasMP4Fallback, availableResolutions } = await getBunnyVideoInfo(clip.videoId);
        const referer = `https://${BUNNY_CDN_HOSTNAME}/`;
        const source = await selectExportSource({
          videoId: clip.videoId,
          hasMP4Fallback,
          availableResolutions,
          referer,
        });
        const startSec = Math.max(0, Number.parseFloat(clip.startTime) * duration);
        const endSec = Math.min(duration, Number.parseFloat(clip.endTime) * duration);
        result = await generatePosterFrame({
          sourceUrl: source.url,
          referer,
          startSec,
          endSec,
          crop: posterCropForClip(clip.cropPath ?? [], clip.aspectRatio),
        });
      }
    }

    const path = posterStoragePath(clip.id, shareToken(clip.id));
    await uploadBufferToBunnyStorage(result.buffer, path, "image/jpeg");
    await db
      .update(userClipsTable)
      .set({ posterPath: path, posterAtSec: String(result.atSec.toFixed(3)) })
      .where(eq(userClipsTable.id, clip.id));

    logger.info(
      { clipId: clip.id, path, atSec: result.atSec, degraded: result.degraded,
        from: clip.exportedUrl && !isBackupExportRef(clip.exportedUrl) ? "export" : "source" },
      "Generated clip poster",
    );
    return path;
  } catch (err) {
    // A missing poster costs a small share card. It must never cost the share.
    logger.error({ err, clipId: clip.id }, "Poster generation failed");
    return null;
  }
}

/** Stream a Bunny Storage object through this server, honouring Range.
 *
 *  Range is not optional: Safari will not start an inline <video> against an
 *  origin that answers 200 to a ranged request, which is every iPhone opening
 *  the share card. */
export async function proxyStorageObject(
  req: Request,
  res: import("express").Response,
  storagePath: string,
  contentType: string,
  cacheSeconds: number,
  cacheControl?: string,
): Promise<void> {
  const upstreamUrl = `https://${BUNNY_STORAGE_HOSTNAME}/${BUNNY_STORAGE_ZONE}/${storagePath}`;
  const abort = new AbortController();
  res.on("close", () => abort.abort());

  const headers: Record<string, string> = { AccessKey: BUNNY_STORAGE_API_KEY };
  const range = req.headers.range;
  if (typeof range === "string") headers.Range = range;

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, { headers, signal: abort.signal });
  } catch {
    if (!res.headersSent) res.status(502).end();
    return;
  }
  if (!upstream.ok || !upstream.body) {
    res.status(upstream.status === 404 ? 404 : 502).end();
    return;
  }

  res.status(upstream.status);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Accept-Ranges", "bytes");
  // Share assets are immutable per token and are fetched by crawlers that will
  // not come back. The /api no-store default above is wrong for them.
  res.setHeader("Cache-Control", cacheControl ?? `public, max-age=${cacheSeconds}, immutable`);
  res.removeHeader("Vary");
  forwardExportContentLength(res, upstream, typeof range === "string");
  for (const h of ["content-range", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }

  const node = Readable.fromWeb(upstream.body as import("stream/web").ReadableStream<Uint8Array>);
  try {
    await pipeline(node, res);
  } catch (err) {
    if (!abort.signal.aborted) logger.error({ err, storagePath }, "Error proxying share asset");
    if (!res.headersSent) res.status(500).end();
  }
}

/**
 * Portfolio playback serves only the clip's rendered export. Every request
 * re-reads the share flags, then redirects the browser to the Bunny CDN.
 */
router.get(
  ["/portfolio-clips/:id/:token/clip.mp4", "/api/portfolio-clips/:id/:token/clip.mp4"],
  async (req, res): Promise<void> => {
    const params = GetPortfolioClipMediaParams.safeParse(req.params);
    if (!params.success || params.data.id <= 0
      || !verifyPortfolioPlaybackToken(params.data.id, params.data.token)) {
      res.status(404).end();
      return;
    }

    const [clip] = await db
      .select({
        id: userClipsTable.id,
        videoId: userClipsTable.videoId,
        visibility: userClipsTable.visibility,
        showInPortfolio: userClipsTable.showInPortfolio,
        isHidden: userClipsTable.isHidden,
        exportStatus: userClipsTable.exportStatus,
        exportedUrl: userClipsTable.exportedUrl,
      })
      .from(userClipsTable)
      .where(eq(userClipsTable.id, params.data.id));

    if (!clip || !isPortfolioClipShared(clip) || !hasCompletedPortfolioExport(clip)) {
      res.status(404).end();
      return;
    }
    if (clip.videoId.startsWith("live:")) {
      res.status(404).end();
      return;
    }

    const cdnUrl = getClipExportCdnUrl(clip.id, clip.exportedUrl);
    if (!cdnUrl) {
      res.status(503).json({ error: "This export is not available on the playback CDN.", code: "direct_cdn_unavailable" });
      return;
    }
    res.set("Cache-Control", "private, max-age=300");
    res.redirect(302, cdnUrl);
  },
);

/** The share card itself. No auth, no interstitial, no JavaScript required. */
router.get(["/s/:id/:token", "/api/s/:id/:token"], async (req, res): Promise<void> => {
  const clip = await resolveSharedClip(req);
  if (!clip) { res.status(404).type("text/plain").send("Not found"); return; }

  const posterPath = await ensureClipPoster(clip);
  const [creator] = clip.userId
    ? await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, clip.userId))
    : [];

  const base = publicBaseUrl(req);
  const cardPath = shareCardPath(clip.id);
  const html = buildShareCardHtml({
    clipId: clip.id,
    title: clip.title,
    creatorName: creator?.name ?? null,
    fieldName: null,
    baseUrl: base,
    posterUrl: posterPath ? `${base}${cardPath}/poster.jpg` : null,
    videoUrl: clip.exportedUrl ? `${base}${cardPath}/clip.mp4` : null,
    appUrl: appClipUrl(req, clip.id),
    posterWidth: POSTER_WIDTH,
    posterHeight: POSTER_HEIGHT,
  });

  res.setHeader("Cache-Control", "public, max-age=300");
  res.removeHeader("Vary");
  res.type("text/html").send(html);
});

router.get(["/s/:id/:token/poster.jpg", "/api/s/:id/:token/poster.jpg"], async (req, res): Promise<void> => {
  const clip = await resolveSharedClip(req);
  if (!clip) { res.status(404).end(); return; }
  const posterPath = await ensureClipPoster(clip);
  if (!posterPath) { res.status(404).end(); return; }
  await proxyStorageObject(req, res, posterPath, "image/jpeg", 31536000);
});

router.get(["/s/:id/:token/clip.mp4", "/api/s/:id/:token/clip.mp4"], async (req, res): Promise<void> => {
  const clip = await resolveSharedClip(req);
  if (!clip || !clip.exportedUrl) { res.status(404).end(); return; }
  const cdnUrl = getClipExportCdnUrl(clip.id, clip.exportedUrl);
  if (!cdnUrl) {
    res.status(503).json({ error: "This export is not available on the playback CDN.", code: "direct_cdn_unavailable" });
    return;
  }
  res.set("Cache-Control", "public, max-age=300");
  res.redirect(302, cdnUrl);
});

/**
 * The match room link people paste into WhatsApp. The SPA renders the page;
 * this route only puts the right preview card on it (title, time, who's in)
 * so the link unfurls as an invitation rather than a bare URL.
 */
router.get("/m/:code", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  res.removeHeader("Vary");
  const indexHtml = await getSpaIndexHtml();
  const ctx = await loadRoomByCode(String(req.params.code ?? "")).catch(() => null);
  if (!indexHtml) {
    res.status(ctx ? 200 : 404).type("text/html").send(`<!doctype html><html><head><meta charset="utf-8"><title>Replay</title></head><body><p>Open this match in the Replay app.</p></body></html>`);
    return;
  }
  if (!ctx) {
    res.status(404).type("text/html").send(indexHtml);
    return;
  }
  const roster = await rosterFor(ctx.room.id);
  const going = roster.filter((p) => p.rsvp === "in").length;
  const needed = ctx.room.playersPerSide * 2;
  const byId = Number.parseInt(String(req.query.by ?? ""), 10);
  const inviteToken = typeof req.query.i === "string" ? req.query.i : "";
  const personal = inviteToken ? roster.find((p) => p.inviteToken === inviteToken) : undefined;
  const inviter = roster.find((p) => p.id === (personal?.invitedByPlayerId ?? byId));
  const w = matchWindow(ctx.request);
  const start = new Date(w.startMs + 3 * 60 * 60 * 1000);
  const days = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const hh = (n: number) => String(n).padStart(2, "0");
  const when = Number.isFinite(w.startMs)
    ? `${days[start.getUTCDay()]} ${hh(start.getUTCHours())}:${hh(start.getUTCMinutes())}`
    : "";
  const title = `${ctx.room.title || "ماتش"} · ${ctx.field.name}${when ? ` · ${when}` : ""}`;
  const who = inviter ? `${inviter.displayName} عزمك · ` : "";
  const description = `${who}${going} من ${needed} جايين · إحصائيات، VAR وتسجيل الماتش على Replay`;
  const base = publicBaseUrl(req);
  const pageUrl = `${base}/m/${ctx.room.code}`;
  const imageUrl = ctx.field.thumbnailUrl && /^https:\/\//.test(ctx.field.thumbnailUrl)
    ? ctx.field.thumbnailUrl
    : `${base}/opengraph.jpg`;
  const e = htmlEscape;
  const tags = [
    `<title>${e(title)}</title>`,
    `<meta name="description" content="${e(description)}" />`,
    `<meta property="og:title" content="${e(title)}" />`,
    `<meta property="og:description" content="${e(description)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:url" content="${e(pageUrl)}" />`,
    `<meta property="og:image" content="${e(imageUrl)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${e(title)}" />`,
    `<meta name="twitter:description" content="${e(description)}" />`,
    `<meta name="twitter:image" content="${e(imageUrl)}" />`,
  ].join("\n");
  const html = indexHtml
    .replace(/<title>[\s\S]*?<\/title>/i, "")
    .replace(/<meta\s+name=["']description["'][^>]*\/?>/gi, "")
    .replace(/<meta\s+property=["']og:(?:title|description|type|url|image)["'][^>]*\/?>/gi, "")
    .replace(/<meta\s+name=["']twitter:(?:card|title|description|image)["'][^>]*\/?>/gi, "")
    .replace(/<\/head>/i, `${tags}\n</head>`);
  res.type("text/html").send(html);
});

export default router;
