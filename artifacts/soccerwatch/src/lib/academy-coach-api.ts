import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CoachAnalysis, CoachNote, CoachNoteInput, CoachTracks } from "@workspace/api-zod";
import { parseTrainingSession, type TrainingSegment, type TrainingSessionData } from "@/lib/academy-training";

/** Coach board: hand-written client for routes/academyCoach.ts. */

const apiBase = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api`;

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(`${apiBase}${path}`, { credentials: "include", ...init, headers });
  if (response.status === 204) return undefined as T;
  let data: unknown = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const error = new Error(typeof (data as { error?: unknown })?.error === "string" ? (data as { error: string }).error : `Request failed (${response.status})`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return data as T;
}

export type CoachVideo = {
  recordingId: number;
  videoUrl: string;
  videoStartSeconds: number;
  width: number;
  height: number;
  fps: number;
  segments?: Array<{ startSeconds: number; endSeconds: number; frameRate?: number }>;
  duration: number | null;
  matchWindow: { from: number; to: number } | null;
};

export type CoachPlayer = {
  rosterId: string;
  number: string | null;
  minutes: number;
  playerId: number | null;
  name: string | null;
  shirtNumber: number | null;
  /** the analysis kept a shirt number for him (not only a guess) */
  numbered?: boolean;
  /** when he is on camera, as video-second spans (analysed matches) */
  spans?: Array<[number, number]>;
};

export type CoachSession = {
  id: number;
  type: "match" | "training";
  squadName: string | null;
  startsAt: string;
  opponent: string | null;
  ownScore?: number | null;
  opponentScore?: number | null;
  location?: string | null;
};

export type CoachMatch = {
  session: CoachSession;
  role: "owner" | "staff";
  video: CoachVideo | null;
  analysed: boolean;
  players: CoachPlayer[];
  lineup: Array<{ playerId: number; name: string; shirtNumber: number | null }>;
  training: CoachTraining | null;
  notes: CoachNote[];
};

export type CoachTraining = TrainingSessionData & {
  recordingDate: string | null;
  recordingTimeSlot: string | null;
  /** the parts are the coach's own split, not the analysis's */
  edited: boolean;
  /** the analysis's own parts, for "back to the analysis's split" */
  analysisSegments: TrainingSegment[];
};

type CoachTrainingPayload = {
  groups?: unknown;
  segments?: unknown;
  games?: unknown;
  ground?: unknown;
  recordingDate?: unknown;
  recordingTimeSlot?: unknown;
  edited?: unknown;
  analysisSegments?: unknown;
};

type CoachMatchPayload = Omit<CoachMatch, "training"> & { training: CoachTrainingPayload | null };

const coachPath = (academyId: number, sessionId: number, rest = "") =>
  `/academy/console/academies/${academyId}/matches/${sessionId}/coach${rest}`;
export const coachKeys = {
  match: (academyId: number, sessionId: number) => ["academy-coach", academyId, sessionId] as const,
  familyNotes: () => ["academy-family-coach-notes"] as const,
  familyNote: (noteId: number) => ["academy-family-coach-note", noteId] as const,
};

export function useCoachMatch(academyId: number, sessionId: number | null) {
  return useQuery({
    queryKey: coachKeys.match(academyId, sessionId ?? 0),
    enabled: sessionId !== null,
    staleTime: 30_000,
    queryFn: async () => {
      const data = await call<CoachMatchPayload>(coachPath(academyId, sessionId!));
      const training = data.training
        ? {
            ...parseTrainingSession(data.training),
            recordingDate: typeof data.training.recordingDate === "string" ? data.training.recordingDate : null,
            recordingTimeSlot: typeof data.training.recordingTimeSlot === "string" ? data.training.recordingTimeSlot : null,
            edited: data.training.edited === true,
            analysisSegments: parseTrainingSession({ segments: data.training.analysisSegments }).segments,
          }
        : null;
      return { ...data, training };
    },
  });
}

export const coachTracksLoader = (academyId: number, sessionId: number) =>
  (from: number, to: number) => call<CoachTracks>(coachPath(academyId, sessionId, `/tracks?from=${from.toFixed(1)}&to=${to.toFixed(1)}`));

/** The coach tools' analysis (pitch model, sides, training flags); fetched once per match. */
export const coachAnalysisLoader = (academyId: number, sessionId: number) =>
  () => call<CoachAnalysis>(coachPath(academyId, sessionId, "/analysis"));

export function useSaveCoachNote(academyId: number, sessionId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: number; input: Partial<CoachNoteInput> }) => id
      ? call<{ note: CoachNote }>(coachPath(academyId, sessionId, `/notes/${id}`), { method: "PATCH", body: JSON.stringify(input) }).then((r) => r.note)
      : call<{ note: CoachNote }>(coachPath(academyId, sessionId, "/notes"), { method: "POST", body: JSON.stringify(input) }).then((r) => r.note),
    onSuccess: (note) => {
      qc.setQueryData<CoachMatch>(coachKeys.match(academyId, sessionId), (old) => old && ({
        ...old,
        notes: [...old.notes.filter((n) => n.id !== note.id), note].sort((a, b) => a.atMs - b.atMs || a.id - b.id),
      }));
    },
  });
}

export function useDeleteCoachNote(academyId: number, sessionId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => call<void>(coachPath(academyId, sessionId, `/notes/${id}`), { method: "DELETE" }).then(() => id),
    onSuccess: (id) => {
      qc.setQueryData<CoachMatch>(coachKeys.match(academyId, sessionId), (old) => old && ({ ...old, notes: old.notes.filter((n) => n.id !== id) }));
    },
  });
}

// ─── Families ────────────────────────────────────────────────────────────────

export type FamilyCoachNote = CoachNote & {
  sessionId: number;
  academyName: string;
  session: { startsAt: string; opponent: string | null; type: "match" | "training"; squadName: string | null };
  players: Array<{ playerId: number; name: string }>;
};

export function useFamilyCoachNotes(enabled = true) {
  return useQuery({
    queryKey: coachKeys.familyNotes(),
    enabled,
    staleTime: 60_000,
    queryFn: () => call<{ notes: FamilyCoachNote[] }>("/academy/family/coach-notes").then((r) => r.notes),
  });
}

export type FamilyCoachNoteDetail = {
  note: CoachNote;
  session: CoachSession;
  video: CoachVideo | null;
  players: CoachPlayer[];
};

export function useFamilyCoachNote(noteId: number | null) {
  return useQuery({
    queryKey: coachKeys.familyNote(noteId ?? 0),
    enabled: noteId !== null,
    staleTime: 60_000,
    queryFn: () => call<FamilyCoachNoteDetail>(`/academy/family/coach-notes/${noteId}`),
  });
}

export const familyTracksLoader = (noteId: number) =>
  (from: number, to: number) => call<CoachTracks>(`/academy/family/coach-notes/${noteId}/tracks?from=${from.toFixed(1)}&to=${to.toFixed(1)}`);

export const familyAnalysisLoader = (noteId: number) =>
  () => call<CoachAnalysis>(`/academy/family/coach-notes/${noteId}/analysis`);

// ─── Live tags (the coach's phone, during the session) ─────────────────────────

export type CoachTagPreset = "good" | "watch" | "work";
export type CoachLiveTag = { id: number; at: string | null; title: string; playerId: number | null; preset: CoachTagPreset | null; mine: boolean };
export type CoachTagsPage = {
  session: { id: number; type: "match" | "training"; squadName: string | null; startsAt: string; endsAt: string | null };
  lineup: Array<{ playerId: number; name: string; shirtNumber: number | null }>;
  tags: CoachLiveTag[];
};
const tagsKey = (academyId: number, sessionId: number) => ["academy-coach-tags", academyId, sessionId] as const;

export function useCoachTags(academyId: number, sessionId: number) {
  return useQuery({ queryKey: tagsKey(academyId, sessionId), staleTime: 10_000, queryFn: () => call<CoachTagsPage>(coachPath(academyId, sessionId, "/tags")) });
}

/** Tag, change and remove live moments; every change also refreshes the Coach view's notes. */
export function useCoachTagActions(academyId: number, sessionId: number) {
  const qc = useQueryClient();
  const put = (tag: CoachLiveTag, replaces?: number) => qc.setQueryData<CoachTagsPage>(tagsKey(academyId, sessionId), (old) => old && ({
    ...old, tags: [tag, ...old.tags.filter((t) => t.id !== tag.id && t.id !== replaces)].sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? "")),
  }));
  const settle = () => void qc.invalidateQueries({ queryKey: coachKeys.match(academyId, sessionId) });
  return {
    put,
    create: async (input: { at: string; title: string }) => {
      const r = await call<{ tag: CoachLiveTag }>(coachPath(academyId, sessionId, "/tags"), { method: "POST", body: JSON.stringify(input) });
      settle();
      return r.tag;
    },
    change: async (id: number, input: { playerId?: number | null; preset?: CoachTagPreset | null; title?: string }) => {
      const r = await call<{ tag: CoachLiveTag }>(coachPath(academyId, sessionId, `/tags/${id}`), { method: "PATCH", body: JSON.stringify(input) });
      put(r.tag);
      settle();
      return r.tag;
    },
    remove: async (id: number) => {
      await call<void>(coachPath(academyId, sessionId, `/notes/${id}`), { method: "DELETE" });
      qc.setQueryData<CoachTagsPage>(tagsKey(academyId, sessionId), (old) => old && ({ ...old, tags: old.tags.filter((t) => t.id !== id) }));
      settle();
    },
  };
}

/** Around a session's time (from 30 min before to 30 min after its end, or 3 h without one) a coach can tag moments. */
export function canTagNow(startsAt: string, endsAt: string | null, now = Date.now()): boolean {
  const start = Date.parse(startsAt);
  const end = endsAt ? Date.parse(endsAt) : start + 3 * 3_600_000;
  return Number.isFinite(start) && now >= start - 30 * 60_000 && now <= end + 30 * 60_000;
}

// ─── The coach's split of a training ───────────────────────────────────────────

/** Save the coach's parts (or reset to the analysis's with null); the Coach view and the session page refresh. */
export function useCoachSplits(academyId: number, sessionId: number) {
  const qc = useQueryClient();
  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: coachKeys.match(academyId, sessionId) }),
    qc.invalidateQueries({ queryKey: ["academy-matches", academyId] }),
  ]);
  return async (segments: TrainingSegment[] | null) => {
    if (segments) await call(coachPath(academyId, sessionId, "/splits"), { method: "PUT", body: JSON.stringify({ segments }) });
    else await call<void>(coachPath(academyId, sessionId, "/splits"), { method: "DELETE" });
    await refresh();
  };
}
