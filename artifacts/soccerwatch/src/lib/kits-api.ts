import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { venueCall } from "@/lib/venue-api";

/**
 * Portable cameras: client for routes/cameraKits.ts. Replay Cameras v2 (docs/portable-cameras/CONTRACT-2026-12-04.md
 * §3) adds ownership (claim by the sticker token), the link/cloud connection, live streams, pitch dots and Analyse.
 */

export type KitSetupStatus = "setting_up" | "recording" | "measuring" | "measured" | "needs_look" | "approved" | "failed" | "cancelled";
export type KitSetupKind = "match" | "training" | "session";

export type Kit = {
  id: number;
  name: string;
  cameraId: string;
  academyId: number | null;
  wifiSsid: string | null;
  wifiPassword: string | null;
  localUrl: string | null;
  token?: string;
  role: "manage" | "use" | null;
  latest: { id: number; status: KitSetupStatus; placeName: string | null; pitchId: number | null; createdAt: string; startedAt: string | null; endsAt: string | null } | null;
  /** v2 (contract §3): the user who claimed it; academy kits have none. */
  ownerUserId?: number | null;
  uid?: string | null;
  linkN?: number | null;
  /** "link" = our firmware dials vps1 (records); "cloud" = Reolink's cloud only (live picture only); "none" = not set up yet. */
  connection?: KitConnection;
};

export type KitConnection = "link" | "cloud" | "none";

/** Contract §2: the dots someone placed on a still, and vps1's verdict on them. */
export type PitchMarks = {
  points: { x: number; y: number }[];
  imageWidth: number;
  imageHeight: number;
  lengthM: number;
  widthM: number;
  mastHeightM: number;
  verdict: "pass" | "review" | "fail";
  rmsPx: number | null;
  fix: string | null;
  at: string;
  source: "live" | "game";
  /** How the camera was recording ("8k" | "4k"): picks the lens. A 3840-wide game frame can't tell by itself. */
  mode?: "8k" | "4k";
  fixCode?: string | null;
  /** The fitted pitch lines as the panorama lens bends them, in this still's pixels (absent before a fit). */
  polylines?: Record<"farTouchline" | "nearTouchline" | "leftGoalLine" | "rightGoalLine" | "halfwayLine", number[][][]> | null;
  /** Which dot the fix is about (0 near-left, 1 far-left, 2 far-right, 3 near-right, 4 far end of the halfway line). */
  fixPoint?: number | null;
};

export type PitchMarksBody = Pick<PitchMarks, "points" | "imageWidth" | "imageHeight" | "lengthM" | "widthM" | "mastHeightM" | "source" | "mode">;

export type Measured = { lengthM: number; widthM: number; setups: number; mastHeightM: number; at: string };

export type KitPlace = { id: number; name: string; nameAr: string | null; size: string; lengthM: number | null; widthM: number | null; measured: Measured | null };

export type KitCalibration = {
  lengthM?: number | null;
  widthM?: number | null;
  mastHeightM?: number | null;
  tiltDeg?: number | null;
  rollDeg?: number | null;
  linesPx?: number | null;
  circleAspectPct?: number | null;
  statureM?: number | null;
  warnings?: string[];
  overlayUrl?: string | null;
};

export type KitSetup = {
  id: number;
  kitId: number;
  kitName: string | null;
  cameraId: string | null;
  academyId: number | null;
  pitchId: number | null;
  pitchName: string | null;
  pitchNameAr: string | null;
  placeSize: string | null;
  knownLengthM: number | null;
  knownWidthM: number | null;
  mastHeightM: number;
  kind: KitSetupKind;
  title: string | null;
  status: KitSetupStatus;
  viewConfirmedAt: string | null;
  startedAt: string | null;
  endsAt: string | null;
  stoppedAt: string | null;
  startLocal: string | null;
  endLocal: string | null;
  footage: { id: number; status: string; progress: number; message: string | null; videoId: string | null } | null;
  recordingId: number | null;
  analysisStatus: string | null;
  calibration: KitCalibration | null;
  measuredLengthM: number | null;
  measuredWidthM: number | null;
  hasModel: boolean;
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string;
  wifiSsid: string | null;
  wifiPassword: string | null;
  localUrl: string | null;
  /** v2 (contract §3); optional until the API branch lands. */
  analyse?: boolean;
  pitchMarks?: PitchMarks | null;
  share?: { url: string; expiresAt: string } | null;
  videoId?: string | null;
};

export type KitRecordingPlayback = {
  id: number;
  fieldId: number;
  date: string;
  timeSlot: string;
  videoUrl: string | null;
  fieldName: string | null;
};

export type KitStatus = {
  online: boolean;
  reason?: "unsupported" | "offline" | "unreachable" | "cloud";
  ssid?: string | null;
  signal?: number | null;
  battery?: number | null;
  /** v2 (contract §3) */
  link?: boolean;
  recording?: boolean | null;
  sd?: { totalGB: number; freeGB: number } | null;
  firmware?: string | null;
};

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });
const apiBase = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api`;

export function kitSnapshotUrl(setupId: number, bust: number): string {
  return `${apiBase}/kits/setups/${setupId}/snapshot?t=${bust}`;
}

/** A JPEG straight from the camera (contract §3: `main` is full size, for marking the pitch). 409 = cloud-only. */
export function kitStillUrl(kitId: number, q: "sub" | "main", bust: number): string {
  return `${apiBase}/kits/${kitId}/still?q=${q}&t=${bust}`;
}

export { apiBase as kitsApiBase };

export function useKitAccess(enabled = true) {
  return useQuery({
    queryKey: ["kits", "access"],
    queryFn: () => venueCall<{
      enabled: boolean;
      isAdmin: boolean;
      manageableAcademies: Array<{ id: number; name: string }>;
      /** v2: true when the user owns a camera (then `enabled` is true without Labs). */
      ownsCameras?: boolean;
    }>("/kits/access"),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

export function useKits(enabled = true) {
  return useQuery({ queryKey: ["kits", "mine"], queryFn: () => venueCall<{ kits: Kit[] }>("/kits"), enabled });
}

export function useKitByToken(token: string | null) {
  return useQuery({
    queryKey: ["kits", "token", token],
    queryFn: () => venueCall<{ kit: Kit }>(`/kits/by-token/${encodeURIComponent(token ?? "")}`),
    enabled: Boolean(token),
    retry: false,
  });
}

export function useKitPlaces(kitId: number | null) {
  return useQuery({
    queryKey: ["kits", kitId, "places"],
    queryFn: () => venueCall<{ venueName: string | null; pitches: KitPlace[] }>(`/kits/${kitId}/places`),
    enabled: kitId != null,
  });
}

export function useKitStatus(kitId: number | null, poll: boolean | number = false) {
  return useQuery({
    queryKey: ["kits", kitId, "status"],
    queryFn: () => venueCall<KitStatus>(`/kits/${kitId}/status`),
    enabled: kitId != null,
    refetchInterval: poll === true ? 10_000 : poll || false,
  });
}

/** Claim a camera with the token from its sticker (contract §3). 404 unknown, 409 `{error:"claimed"}` = someone else's. */
export function useClaimKit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (token: string): Promise<Kit> => {
      // The contract says the response is a `Kit`; accept `{kit}` too, like the other kit endpoints.
      const r = await venueCall<Kit | { kit: Kit }>("/kits/claim", { method: "POST", ...json({ token }) });
      return "kit" in r ? r.kit : r;
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["kits"] }); },
  });
}

/** Send the dots; vps1 fits the lens and answers pass / review / fail with one fix (contract §3, P5). */
export function usePitchFit(setupId: number | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: PitchMarksBody): Promise<PitchMarks> => {
      const r = await venueCall<PitchMarks | { pitchMarks: PitchMarks }>(`/kits/setups/${setupId}/pitch`, { method: "POST", ...json(body) });
      return "pitchMarks" in r ? r.pitchMarks : r;
    },
    onSuccess: (marks) => {
      qc.setQueryData(["kits", "setup", setupId], (old: { setup: KitSetup; role: "manage" | "use" } | undefined) => (old ? { ...old, setup: { ...old.setup, pitchMarks: marks } } : old));
      void qc.invalidateQueries({ queryKey: ["kits", "setup", setupId] });
    },
  });
}

export function useKitSetup(setupId: number | null, poll = false) {
  return useQuery({
    queryKey: ["kits", "setup", setupId],
    queryFn: () => venueCall<{ setup: KitSetup; role: "manage" | "use" }>(`/kits/setups/${setupId}`),
    enabled: setupId != null,
    refetchInterval: poll ? 15_000 : false,
  });
}

export function useKitRecordingPlayback(recordingId: number | null, enabled: boolean) {
  return useQuery({
    queryKey: ["kits", "recording-playback", recordingId],
    queryFn: () => venueCall<KitRecordingPlayback>(`/recordings/${recordingId}`),
    enabled: recordingId != null && enabled,
    retry: false,
  });
}

export type NewSetup = { pitchId?: number | null; placeName?: string | null; placeSize?: string | null; knownLengthM?: number | null; knownWidthM?: number | null; mastHeightM: number };

export function useCreateSetup(kitId: number | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: NewSetup) => venueCall<{ setup: KitSetup }>(`/kits/${kitId}/setups`, { method: "POST", ...json(body) }),
    onSuccess: (r) => { qc.setQueryData(["kits", "setup", r.setup.id], { setup: r.setup, role: "use" }); void qc.invalidateQueries({ queryKey: ["kits", "mine"] }); },
  });
}

function useSetupMutation<T>(setupId: number | null, path: string, method = "POST") {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => venueCall<{ setup: KitSetup }>(`/kits/setups/${setupId}${path}`, { method, ...json(body) }),
    onSuccess: (r) => {
      qc.setQueryData(["kits", "setup", r.setup.id], (old: { setup: KitSetup; role: "manage" | "use" } | undefined) => ({ setup: r.setup, role: old?.role ?? "use" }));
      void qc.invalidateQueries({ queryKey: ["kits", "mine"] });
      void qc.invalidateQueries({ queryKey: ["kits", "manage"] });
    },
  });
}

export const usePatchSetup = (id: number | null) => useSetupMutation<{ mastHeightM?: number; viewConfirmed?: boolean; kind?: KitSetupKind; title?: string | null; analyse?: boolean }>(id, "", "PATCH");
export const useStartSetup = (id: number | null) => useSetupMutation<{ minutes: number; kind: KitSetupKind; title?: string | null }>(id, "/start");
export const useStopSetup = (id: number | null) => useSetupMutation<Record<string, never>>(id, "/stop");
export const useCancelSetup = (id: number | null) => useSetupMutation<Record<string, never>>(id, "/cancel");
export const useReviewSetup = (id: number | null) => useSetupMutation<{ action: "approve" | "use_saved" | "remeasure" }>(id, "/review");

export function useManageKits(academyId: number | null, enabled = true) {
  return useQuery({
    queryKey: ["kits", "manage", academyId],
    queryFn: () => venueCall<{ kits: Kit[]; setups: KitSetup[]; canAdd: boolean; canAddReplayCamera?: boolean }>(`/kits/manage${academyId ? `?academyId=${academyId}` : ""}`),
    enabled,
  });
}

export function useAddKit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { academyId: number | null; name: string; cameraId: string; wifiSsid?: string | null; wifiPassword?: string | null; localUrl?: string | null }) =>
      venueCall<{ kit: Kit }>("/kits/manage", { method: "POST", ...json(body) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["kits"] }),
  });
}

/** A camera someone set up in the Reolink app: its ID (UID) and password. vps1 keeps the password. */
export function useConnectKit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { academyId: number; name: string; uid: string; password: string; user?: string; wifiSsid?: string | null }) =>
      venueCall<{ kit: Kit }>("/kits/manage/connect", { method: "POST", ...json(body) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["kits"] }),
  });
}

export function useFixKitConnection(kitId: number | null) {
  return useMutation({
    mutationFn: (body: { uid: string; password: string; user?: string }) =>
      venueCall<{ ok: true }>(`/kits/manage/${kitId}/connection`, { method: "POST", ...json(body) }),
  });
}

/** Cameras connected from the app (camera10 and up) are reached through Reolink's cloud. */
export function isConnectedCamera(cameraId: string): boolean {
  const m = /^camera(\d+)$/.exec(cameraId);
  return !!m && Number(m[1]) >= 10;
}

export function useUpdateKit(kitId: number | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<{ name: string; wifiSsid: string | null; wifiPassword: string | null; localUrl: string | null; archived: boolean }>) =>
      venueCall<{ kit: Kit }>(`/kits/manage/${kitId}`, { method: "PATCH", ...json(body) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["kits"] }),
  });
}

export function useKitWifi(kitId: number | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { ssid: string; password: string }) => venueCall<{ kit: Kit }>(`/kits/manage/${kitId}/wifi`, { method: "POST", ...json(body) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["kits"] }),
  });
}

// ─── Watch on the pitch: the kit relay on the MiFi (ops/kit-relay) ───────────

export type LocalRecording = { start: string; end: string; main: { name: string; size: number } | null; sub: { name: string; size: number } | null };

/**
 * The relay answers over HTTPS on a name that points at the MiFi's own address, so the
 * browser treats it as a normal secure site; Chrome asks once to allow local network access.
 */
export async function localRecordings(localUrl: string, date: string): Promise<LocalRecording[]> {
  const init: RequestInit & { targetAddressSpace?: string } = { targetAddressSpace: "local", signal: AbortSignal.timeout(8000) };
  const response = await fetch(`${localUrl.replace(/\/$/, "")}/api/recordings?date=${encodeURIComponent(date)}`, init);
  if (!response.ok) throw new Error(`The camera answered ${response.status}`);
  const body = await response.json() as { recordings?: LocalRecording[] };
  return body.recordings ?? [];
}

export function localFileUrl(localUrl: string, name: string): string {
  return `${localUrl.replace(/\/$/, "")}/api/file?name=${encodeURIComponent(name)}`;
}

// ─── Live view (vps1: the link relay for Replay-link cameras, kit_preview.py for cloud ones) ──

export type KitPreviewStream = "sub" | "main";
export type KitPreview = {
  state: "starting" | "ready" | "failed" | "stopped" | "unsupported";
  via: "direct" | "cloud" | "link" | null;
  /** A sentence from vps1 (English). */
  message: string | null;
  /** Stable code for the app's own wording: "password" | "offline" | "unreachable" | "relay". */
  reason?: string | null;
  stream?: KitPreviewStream;
};

export function startKitPreview(kitId: number, stream: KitPreviewStream = "sub"): Promise<KitPreview> {
  return venueCall<KitPreview>(`/kits/${kitId}/preview?stream=${stream}`, { method: "POST" });
}

export function kitPreviewState(kitId: number, stream: KitPreviewStream = "sub"): Promise<KitPreview> {
  return venueCall<KitPreview>(`/kits/${kitId}/preview?stream=${stream}`);
}

export function kitPreviewUrl(kitId: number, stream: KitPreviewStream = "sub"): string {
  return `${apiBase}/kits/${kitId}/preview/index.m3u8?stream=${stream}`;
}
