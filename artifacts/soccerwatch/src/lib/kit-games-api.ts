import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { venueCall } from "@/lib/venue-api";
import type { KitSetup, KitSetupKind, KitSetupStatus } from "@/lib/kits-api";
import { analysisPhase, gamePhase, libraryPollMs, pollMsFor } from "@/lib/kit-games";

/**
 * Replay Cameras v2: Games. Client for the game endpoints of routes/cameraKits.ts
 * (docs/portable-cameras/CONTRACT-2026-12-04.md §3). Hand-written, like lib/kits-api.ts.
 *
 * The set-up query shares its key with kits-api's useKitSetup (["kits", "setup", id]) so a stop,
 * start or pitch save made by the set-up flow shows up here at once, and the other way round.
 */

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
};

export type GameShare = { url: string; expiresAt: string };

export type GameSummary = {
  id: number;
  kitId: number;
  kitName: string;
  title: string | null;
  kind: KitSetupKind;
  status: KitSetupStatus;
  startedAt: string | null;
  stoppedAt: string | null;
  endsAt: string | null;
  analyse: boolean;
  analysisStatus: string | null;
  recordingId: number | null;
  videoId: string | null;
  posterUrl: string | null;
  pitch: "dots" | "auto" | null;
};

export type GamesPage = { games: GameSummary[]; nextCursor: string | null };

/** KitSetup plus the v2 fields (contract §3). Optional so an older server still type-checks at runtime. */
export type GameSetup = KitSetup & {
  analyse?: boolean;
  pitchMarks?: PitchMarks | null;
  share?: GameShare | null;
  videoId?: string | null;
};

export type GameSetupResponse = { setup: GameSetup; role: "manage" | "use" };

export type GameRecording = { id: number; fieldId: number; videoUrl: string | null; fieldName: string | null };

export type BallPathPayload = {
  v: 1;
  samples: Array<[number, number, number]>;
  gameSpans: Array<[number, number]>;
  cameraSpans: Array<[number, number]>;
  coverage: number;
};

const apiBase = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api`;
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

export const gamesKey = ["kits", "games"] as const;
export const gameKey = (setupId: number) => ["kits", "setup", setupId] as const;

/** GET /kits/games, 20 a page, newest first. Re-checks by itself while any game is moving. */
export function useKitGames() {
  return useInfiniteQuery({
    queryKey: gamesKey,
    queryFn: ({ pageParam }) =>
      venueCall<GamesPage>(`/kits/games${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? null,
    refetchInterval: (query) => {
      const games = query.state.data?.pages.flatMap((p) => p.games ?? []) ?? [];
      return libraryPollMs(games, Date.now());
    },
  });
}

/** GET /kits/setups/:id. Polls while the game is moving; stops when it has settled. */
export function useKitGame(setupId: number) {
  return useQuery({
    queryKey: gameKey(setupId),
    queryFn: () => venueCall<GameSetupResponse>(`/kits/setups/${setupId}`),
    enabled: Number.isSafeInteger(setupId) && setupId > 0,
    refetchInterval: (query) => {
      const setup = query.state.data?.setup;
      if (!setup) return false;
      const phase = gamePhase({ ...setup, videoId: setupVideoId(setup) }, Date.now());
      return pollMsFor(phase, analysisPhase({ analyse: setup.analyse, analysisStatus: setup.analysisStatus }), false);
    },
  });
}

/** The Bunny video of a set-up: the v2 field, else the footage request's. */
export function setupVideoId(setup: GameSetup): string | null {
  return setup.videoId ?? setup.footage?.videoId ?? null;
}

function useUpdateGame<T>(setupId: number, path: string, method: string, send: (body: T) => RequestInit) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => venueCall<{ setup: GameSetup }>(`/kits/setups/${setupId}${path}`, { method, ...send(body) }),
    onSuccess: (r) => {
      qc.setQueryData<GameSetupResponse>(gameKey(setupId), (old) => ({ setup: r.setup, role: old?.role ?? "use" }));
      void qc.invalidateQueries({ queryKey: gamesKey });
    },
  });
}

/** PATCH {analyse:true}: switch the analysis on after the game (queues it once the footage is in). */
export function useAnalyseGame(setupId: number) {
  return useUpdateGame<void>(setupId, "", "PATCH", () => json({ analyse: true }));
}

/** POST /kits/setups/:id/share: make or renew the 7-day view-only link (manage only). */
export function useShareGame(setupId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => venueCall<GameShare>(`/kits/setups/${setupId}/share`, { method: "POST" }),
    onSuccess: (share) => {
      qc.setQueryData<GameSetupResponse>(gameKey(setupId), (old) => (old ? { ...old, setup: { ...old.setup, share } } : old));
    },
  });
}

/** DELETE /kits/setups/:id/share: the link stops working at once. */
export function useStopSharingGame(setupId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => venueCall<unknown>(`/kits/setups/${setupId}/share`, { method: "DELETE" }),
    onSuccess: () => {
      qc.setQueryData<GameSetupResponse>(gameKey(setupId), (old) => (old ? { ...old, setup: { ...old.setup, share: null } } : old));
    },
  });
}

/** GET /recordings/:id for the playable URL (same key and shape as kits-api's useKitRecordingPlayback). */
export function useGameRecording(recordingId: number | null) {
  return useQuery({
    queryKey: ["kits", "recording-playback", recordingId],
    queryFn: () => venueCall<GameRecording>(`/recordings/${recordingId}`),
    enabled: recordingId != null,
    retry: false,
  });
}

/**
 * Does this game have a ball path the follow camera can use? Same query key and payload as the
 * one ClipPlayer makes, so it is fetched once. Coverage under 25% is not followed (ClipPlayer's rule).
 */
export function useBallPath(videoId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["ball-path", videoId],
    queryFn: async (): Promise<BallPathPayload | null> => {
      const response = await fetch(`${apiBase}/videos/${encodeURIComponent(videoId ?? "")}/ball-path`, { credentials: "include" });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Ball path unavailable (${response.status})`);
      return response.json() as Promise<BallPathPayload>;
    },
    enabled: Boolean(videoId) && enabled,
    staleTime: 60 * 60 * 1000,
    refetchOnMount: false,
    retry: false,
  });
}

export const FOLLOW_MIN_COVERAGE = 0.25;

export function followable(path: BallPathPayload | null | undefined): path is BallPathPayload {
  return Boolean(path && path.coverage >= FOLLOW_MIN_COVERAGE && path.samples.length > 0);
}
