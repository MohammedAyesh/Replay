export interface AdminRecordingMatchWindow {
  start: string;
  end: string;
  min: string;
  max: string;
}

const AMMAN_OFFSET_MS = 3 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

function durationToSeconds(value: string): number | null {
  const parts = value.split(":").map((part) => Number.parseInt(part, 10));
  if (parts.length >= 2 && parts.length <= 3 && parts.every((part) => Number.isFinite(part) && part >= 0)) {
    return parts.length === 2
      ? parts[0] * 60 + parts[1]
      : parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  const trimmed = value.trim();
  const minutes = /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)$/i.exec(trimmed);
  if (minutes) return Math.round(Number(minutes[1]) * 60);
  const hours = /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)(?:\s+(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes))?$/i.exec(trimmed);
  if (hours) return Math.round(Number(hours[1]) * 3600 + Number(hours[2] ?? 0) * 60);
  return null;
}

function ammanWallTimeToEpoch(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return null;
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    local.getUTCFullYear() !== year
    || local.getUTCMonth() !== month - 1
    || local.getUTCDate() !== day
    || local.getUTCHours() !== hour
    || local.getUTCMinutes() !== minute
  ) return null;
  return local.getTime() - AMMAN_OFFSET_MS;
}

function epochToAmmanInput(epochMs: number): string {
  const local = new Date(epochMs + AMMAN_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = String(local.getUTCMonth() + 1).padStart(2, "0");
  const day = String(local.getUTCDate()).padStart(2, "0");
  const hour = String(local.getUTCHours()).padStart(2, "0");
  const minute = String(local.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

/** Build a 5-minute-aligned default window using Amman wall time, independent of the browser timezone. */
export function getAdminRecordingMatchWindow(
  date: string,
  timeSlot: string,
  duration: string,
): AdminRecordingMatchWindow | null {
  const timeMatch = /^(\d{1,2}):(\d{2})/.exec(timeSlot);
  const seconds = durationToSeconds(duration);
  if (!timeMatch || seconds == null || seconds <= 0) return null;
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour > 23 || minute > 59) return null;
  const startMs = ammanWallTimeToEpoch(
    `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  );
  if (startMs == null) return null;
  const endMs = startMs + seconds * 1000;
  const snappedStart = Math.ceil(startMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
  const snappedEnd = Math.floor(endMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
  if (snappedEnd <= snappedStart) return null;
  return {
    start: epochToAmmanInput(snappedStart),
    end: epochToAmmanInput(snappedEnd),
    min: epochToAmmanInput(snappedStart),
    max: epochToAmmanInput(snappedEnd),
  };
}
