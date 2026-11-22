import {
  BUNNY_STORAGE_API_KEY,
  BUNNY_STORAGE_HOSTNAME,
  BUNNY_STORAGE_ZONE,
  isBunnyStorageConfigured,
} from "./bunny";
import { normalizeUhdVideoGuid } from "./uhdPlayback";

const MAX_META_BYTES = 64 * 1024;
const MAX_DIRECTORY_BYTES = 8 * 1024 * 1024;
const STORAGE_READ_TIMEOUT_MS = 15_000;
const STORAGE_LIST_CONCURRENCY = 8;

type BunnyStorageDirectoryItem = {
  ObjectName?: unknown;
  IsDirectory?: unknown;
};

export type AmmanLocalDateTime = {
  date: string;
  time: string;
  wallClockMs: number;
};

export type StreamlessRecordingMetadata = {
  videoId: string;
  camera: string;
  startAmman: string;
  endAmman: string;
  durationSeconds: number | null;
};

function readAmmanDateTime(value: unknown): AmmanLocalDateTime | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value.trim());
  if (!match) return null;

  const [, date, hourText, minuteText, secondText = "0"] = match;
  const [year, month, day] = date.split("-").map(Number);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dateCheck.toISOString().slice(0, 10) !== date
    || hour > 23
    || minute > 59
    || second > 59
  ) {
    return null;
  }
  return {
    date,
    time: `${hourText}:${minuteText}`,
    wallClockMs: Date.UTC(year, month - 1, day, hour, minute, second),
  };
}

function objectUrl(path: string): string {
  const zone = BUNNY_STORAGE_ZONE.split("/").map(encodeURIComponent).join("/");
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `https://${BUNNY_STORAGE_HOSTNAME}/${zone}/${encodedPath}`;
}

async function fetchStorageJson(
  path: string,
  maxBytes: number,
): Promise<{ status: number; body: unknown | null }> {
  const response = await fetch(objectUrl(path), {
    headers: { AccessKey: BUNNY_STORAGE_API_KEY, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(STORAGE_READ_TIMEOUT_MS),
  });
  if (response.status === 404) return { status: 404, body: null };
  if (!response.ok) throw new Error(`Bunny Storage returned HTTP ${response.status}`);

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Bunny Storage metadata exceeded the size limit");
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("Bunny Storage metadata exceeded the size limit");
  }
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new Error("Bunny Storage returned invalid JSON metadata");
  }
}

export async function fetchStreamlessRecordingMetadata(
  rawVideoId: string,
): Promise<StreamlessRecordingMetadata | null> {
  const videoId = normalizeUhdVideoGuid(rawVideoId);
  if (!videoId) throw new Error("Invalid Storage video ID");
  if (!isBunnyStorageConfigured()) throw new Error("Bunny Storage is not configured");

  const { body } = await fetchStorageJson(`vod/${videoId}/meta.json`, MAX_META_BYTES);
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const meta = body as Record<string, unknown>;
  if (meta.streamless !== true) return null;

  const metadataId = normalizeUhdVideoGuid(typeof meta.id === "string" ? meta.id : null);
  const camera = typeof meta.camera === "string" ? meta.camera.trim() : "";
  const startAmman = typeof meta.startAmman === "string" ? meta.startAmman.trim() : "";
  const endAmman = typeof meta.endAmman === "string" ? meta.endAmman.trim() : "";
  const start = readAmmanDateTime(startAmman);
  const end = readAmmanDateTime(endAmman);
  const durationValue = typeof meta.durationSeconds === "number" ? meta.durationSeconds : null;
  const durationSeconds = durationValue !== null && Number.isFinite(durationValue) && durationValue > 0
    ? durationValue
    : null;

  if (
    !metadataId
    || metadataId !== videoId
    || !/^cam(?:era)?\d+$/i.test(camera)
    || !start
    || !end
    || end.wallClockMs <= start.wallClockMs
  ) {
    throw new Error("Bunny Storage metadata is missing a valid ID, camera, or Amman window");
  }

  return { videoId, camera, startAmman, endAmman, durationSeconds };
}

export async function listStreamlessRecordingMetadata(): Promise<{
  recordings: StreamlessRecordingMetadata[];
  warnings: string[];
}> {
  if (!isBunnyStorageConfigured()) {
    return { recordings: [], warnings: ["Bunny Storage is not configured; Storage recordings were not scanned."] };
  }

  const { body } = await fetchStorageJson("vod/", MAX_DIRECTORY_BYTES);
  if (!Array.isArray(body)) throw new Error("Bunny Storage returned an invalid VOD directory listing");

  const videoIds = [...new Set((body as BunnyStorageDirectoryItem[])
    .filter((item) => item.IsDirectory === true && typeof item.ObjectName === "string")
    .map((item) => normalizeUhdVideoGuid((item.ObjectName as string).replace(/\/+$/, "")))
    .filter((videoId): videoId is string => videoId !== null))];

  const recordings: StreamlessRecordingMetadata[] = [];
  const warnings: string[] = [];
  for (let offset = 0; offset < videoIds.length; offset += STORAGE_LIST_CONCURRENCY) {
    const batch = videoIds.slice(offset, offset + STORAGE_LIST_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(fetchStreamlessRecordingMetadata));
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        if (result.value) recordings.push(result.value);
      } else {
        warnings.push(`Could not read Storage metadata for ${batch[index]}.`);
      }
    });
  }

  return { recordings, warnings };
}

export function parseAmmanLocalDateTime(value: unknown): AmmanLocalDateTime | null {
  return readAmmanDateTime(value);
}
