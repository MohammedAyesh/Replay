import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { venueCall } from "@/lib/venue-api";

/** Portable cameras (Labs): client for routes/cameraKits.ts. */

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
};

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
};

export type KitRecordingPlayback = {
  id: number;
  fieldId: number;
  date: string;
  timeSlot: string;
  videoUrl: string | null;
  fieldName: string | null;
};

export type KitStatus = { online: boolean; reason?: "unsupported" | "offline" | "unreachable" | "cloud"; ssid?: string | null; signal?: number | null; battery?: number | null };

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });
const apiBase = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api`;

export function kitSnapshotUrl(setupId: number, bust: number): string {
  return `${apiBase}/kits/setups/${setupId}/snapshot?t=${bust}`;
}

export function useKitAccess(enabled = true) {
  return useQuery({
    queryKey: ["kits", "access"],
    queryFn: () => venueCall<{
      enabled: boolean;
      isAdmin: boolean;
      manageableAcademies: Array<{ id: number; name: string }>;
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

export function useKitStatus(kitId: number | null, poll = false) {
  return useQuery({
    queryKey: ["kits", kitId, "status"],
    queryFn: () => venueCall<KitStatus>(`/kits/${kitId}/status`),
    enabled: kitId != null,
    refetchInterval: poll ? 10_000 : false,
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

export const usePatchSetup = (id: number | null) => useSetupMutation<{ mastHeightM?: number; viewConfirmed?: boolean; kind?: KitSetupKind; title?: string | null }>(id, "", "PATCH");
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

// ─── Low-quality live preview (vps1 kit_preview.py) ──────────────────────────

export type KitPreview = { state: "starting" | "ready" | "failed" | "stopped" | "unsupported"; via: "direct" | "cloud" | null; message: string | null };

export function startKitPreview(kitId: number): Promise<KitPreview> {
  return venueCall<KitPreview>(`/kits/${kitId}/preview`, { method: "POST" });
}

export function kitPreviewState(kitId: number): Promise<KitPreview> {
  return venueCall<KitPreview>(`/kits/${kitId}/preview`);
}

export function kitPreviewUrl(kitId: number): string {
  return `${apiBase}/kits/${kitId}/preview/index.m3u8`;
}

// ─── Full quality: router tunnel or FTP (vps1 kitnet.py / kitftp.py) ────────

export type KitLink = {
  pull: "cli" | "ftp" | null;
  router: { configured: boolean; routerAddress?: string; connected?: boolean; lastSeenSeconds?: number | null; camera?: string | null };
  ftp: { configured: boolean; server?: string; port?: number; user?: string; folder?: string; lastClipSecondsAgo?: number | null; clips?: number; storedGB?: number };
};
export type KitRouterFile = { config: string; routerAddress: string; lan: string };
export type KitFtpLogin = { server: string; port: number; user: string; password: string; folder: string; ftpsOnly: boolean };

export function useKitLink(kitId: number | null, poll = false) {
  return useQuery({
    queryKey: ["kits", "link", kitId],
    queryFn: () => venueCall<KitLink>(`/kits/manage/${kitId}/link`),
    enabled: !!kitId,
    refetchInterval: poll ? 5_000 : false,
    retry: false,
  });
}

function useLinkMutation<T>(kitId: number | null, what: "router" | "ftp", method: "POST" | "DELETE") {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => venueCall<T>(`/kits/manage/${kitId}/${what}`, { method }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["kits", "link", kitId] }),
  });
}
export const useCreateKitRouter = (kitId: number | null) => useLinkMutation<KitRouterFile>(kitId, "router", "POST");
export const useRemoveKitRouter = (kitId: number | null) => useLinkMutation<{ ok: true }>(kitId, "router", "DELETE");
export const useCreateKitFtp = (kitId: number | null) => useLinkMutation<KitFtpLogin>(kitId, "ftp", "POST");
export const useRemoveKitFtp = (kitId: number | null) => useLinkMutation<{ ok: true }>(kitId, "ftp", "DELETE");
