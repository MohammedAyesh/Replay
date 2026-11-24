/**
 * Find yourself in the whole game — the 19 Sep prototype's claim, in Replay.
 *
 * replayjo.b-cdn.net/proto/game is the reference: every screen, button and
 * rule here is that page's, running on this recording's tracking bundle
 * instead of files a separate pipeline wrote for one game. The flow:
 *
 *   intro   whole-game video; check what was play, mark or remove out-of-play
 *   kit     what were you wearing (first ten minutes with play)
 *   shirt   choose a shirt number and confirm it from the pictures
 *   gallery which one is you, with ▶ Watch
 *   review  check it's all you: strike pictures, bench, look-alikes
 *   joins   same person? at each handover the tracker was unsure of
 *   gaps    where were you? tap yourself in the video, or say why not
 *   next    is this you? for every following ten minutes, then review again
 *   done    the whole game, found vs on camera, time and taps
 *   stats   distance, speeds, runs, the map from above, heat map, zones
 *
 * The claim saves to the server after every step (the prototype kept it in the
 * browser), and each save also becomes the claimant's identity row, so the
 * rest of Replay sees it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Users } from "lucide-react";
import {
  getClaimMatchSegment,
  getGetClaimChainQueryKey,
  getGetClaimMatchQueryKey,
  getGetClaimMatchRosterQueryKey,
  useGetClaimChain,
  useGetClaimMatch,
  useGetClaimMatchRoster,
  type ClaimMatchRosterResponse,
  type TrackingManifest,
} from "@workspace/api-client-react";

import { useAuth } from "@/lib/auth";
import { checkDeckKey, useCheckDeck } from "@/lib/check-deck";
import { useCheckCopy } from "@/i18n/check-strings";
import { useFriends, useSendPlayerIdentificationRequest } from "@/lib/friends-api";
import { matchKey, myMatchesKey } from "@/lib/match-api";
import { useGameCopy, type GameStrings } from "@/i18n/game-strings";
import { GameMedia, type MediaHandle, type MediaView, type TapHit } from "@/components/game-claim/GameMedia";
import { Btn, Chip, ChunkTimeline, Crop, Eyebrow, GameTimeline, Lede, ProgressRail, Row, Section, Stat, Title } from "@/components/game-claim/bits";
import { authPathWithReturn, findBackTarget, matchReportPath, previousInAppLocation, resolveFindMatchCode } from "@/lib/find-nav";
import { ClaimantNameDialog } from "@/components/claim/ClaimantNameDialog";
import { StatsScreen } from "@/components/game-claim/StatsScreen";
import { gameFromManifest, loadChunkData, kitNameKey, type LoadedChunk } from "@/lib/game-claim/load";
import { groupsForShirtIdentity, shirtNumberCandidateForKit, shirtNumbersForKit, type ShirtIdentity } from "@/lib/game-claim/jersey";
import {
  applyShirtConfirmationParts,
  emptyShirtConfirmationState,
  prepareShirtConfirmation,
  selectAllShirtGroups,
  toggleShirtGroupSelection,
  toggleShirtPictureRemoval,
  type ShirtConfirmationPayload,
  type ShirtConfirmationUiState,
} from "@/lib/game-claim/shirt-confirmation";
import { matchBenchRanges, type ClaimMatchWindow } from "@/lib/game-claim/match-windows";
import {
  bookingsForDetectedGame,
  claimCoverageForWindow,
  claimWindowsForSelection,
  defaultDetectedGame,
  detectedGameTimeRange,
  detectedGamesFromProvenance,
  type DetectedGame,
} from "@/lib/game-claim/detected-games";
import { claimCountsForGroups, claimStatusForGroup, otherClaimOwners, type ClaimStatusIdentity } from "@/lib/game-claim/claim-status";
import { pictureForPiece, type PiecePicture } from "@/lib/game-claim/images";
import type { Game, Group, OffRange, Point } from "@/lib/game-claim/model";
import { chunkAt, L2G, mmss, spread } from "@/lib/game-claim/model";
import {
  addTap, afterChunk, applyClaimWindows, benchInHole, benchSpans, candidates, claimVisitOrder, clearPick, clearRosterPick, chunkMeta, chunkPercent, inPlaySec, isSure, kept, mine,
  newState, nextHole, nextIllustratedJoin, notYetYours, ovPos, pick, profileTimeForChunk, questions, rankNext, startClaim, timeline, totals, twins, weakColour, wrappedFrom, Y, youIds,
  hkey, recordSwitch, restoreClaimVisitOrder, resumableSavedClaim, startClaimWithWindows, updatePendingSwitchIdentity, type ClaimState, type Ctx, type Hole, type Step,
} from "@/lib/game-claim/claim";
import { benchSpansOut, chainParts, dropOverlappingShortRosterParts, firstRosterChunk, materializeRosterParts, seedRosterParts } from "@/lib/game-claim/parts";
import { enterKitAfterLoadingCurrentChunk } from "@/lib/game-claim/roster-navigation";
import { loadResumeChunks } from "@/lib/game-claim/resume";
import { sendClaimSave } from "@/lib/game-claim/save";
import { registerFindReloadGuard } from "@/lib/fresh-build";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

type ClaimMatch = ClaimMatchWindow & {
  title: string;
  fieldName: string | null;
  rostered: boolean;
  teamCount: number;
  recordingOffsetSec: number;
};

type MatchRosterPlayer = ClaimMatchRosterResponse["players"][number];

type ServerGame = {
  state: (ClaimState & { saved?: number }) | null;
  completed?: boolean;
  bundleFingerprint: string;
  staleState?: boolean;
  inPlaySpans: Array<[number, number]>;
  /** Optional Part 2 match windows; older responses omit this field. */
  matches?: ClaimMatch[];
  /**
   * Where the match is on this recording (tracking seconds), set by an admin
   * or the detector; null or absent means the whole recording. Booking
   * windows in `matches` are already clipped to it.
   */
  matchWindow?: { startSeconds: number; endSeconds: number } | null;
  continuation?: null | { recordingId: number; timeLabel: string; matchCode: string };
};

type GameDecisionLabel =
  | { kind: "switch"; frame: number; wrongTrackId: string; rightTrackId: string }
  | { kind: "lost"; frame: number; wrongTrackId: string }
  | { kind: "confirm"; frame: number; rightTrackId: string };

export default function ClaimGamePage() {
  const params = useParams<{ id?: string }>();
  const [location, setLocation] = useLocation();
  const { user, isLoading: authLoading, isGuest } = useAuth();
  const copy = useGameCopy();
  const requestedMatchCode = new URLSearchParams(window.location.search).get("match");
  const exit = useFindExit(requestedMatchCode);
  const recordingId = Number(params.id);
  const enabled = Number.isInteger(recordingId) && recordingId > 0 && Boolean(user) && !isGuest;
  const matchQueryKey = useMemo(() => getGetClaimMatchQueryKey(recordingId), [recordingId]);
  // The summary view: this page reads the chain, name and coverage, never the
  // open questions, and those cost the server a read of every box in the game.
  // Its own key, so the /claim page never gets a summary from the cache; the
  // invalidations below use the shorter key, which matches this one too.
  const chainQueryKey = useMemo(() => [...getGetClaimChainQueryKey(recordingId), "summary"] as const, [recordingId]);
  const rosterQueryKey = useMemo(() => getGetClaimMatchRosterQueryKey(recordingId), [recordingId]);
  const claimQuery = useGetClaimMatch(recordingId, {
    query: {
      enabled,
      queryKey: matchQueryKey,
      refetchInterval: 60_000,
      refetchOnWindowFocus: "always",
    },
  });
  const chainQuery = useGetClaimChain(recordingId, {
    query: { enabled, queryKey: chainQueryKey },
    request: { headers: { "x-claim-chain-view": "summary" } },
  });
  const rosterQuery = useGetClaimMatchRoster(recordingId, {
    query: {
      enabled,
      queryKey: rosterQueryKey,
      retry: false,
      refetchOnWindowFocus: false,
    },
  });
  const rosterPlayers = rosterQuery.data?.players ?? [];
  const manifest = claimQuery.data?.manifest;
  const recording = claimQuery.data?.recording ?? null;
  const detectedGames = useMemo(
    () => manifest ? detectedGamesFromProvenance(manifest.provenance, manifest.duration) : [],
    [manifest],
  );

  const [server, setServer] = useState<ServerGame | null>(null);
  const [serverError, setServerError] = useState(false);
  const gameRequestRef = useRef(0);
  const fetchGame = useCallback(async () => {
    const requestId = ++gameRequestRef.current;
    setServerError(false);
    try {
      const response = await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/game`, { credentials: "include" });
      if (!response.ok) throw new Error(String(response.status));
      const next = await response.json() as ServerGame;
      if (requestId === gameRequestRef.current) setServer(next);
    } catch {
      if (requestId === gameRequestRef.current) setServerError(true);
    }
  }, [recordingId]);
  useEffect(() => {
    if (!enabled) return;
    void fetchGame();
  }, [enabled, fetchGame]);

  const retryGame = useCallback(() => {
    setServerError(false);
    setServer(null);
    void Promise.all([
      claimQuery.refetch(),
      fetchGame(),
      chainQuery.refetch(),
    ]);
  }, [chainQuery, claimQuery, fetchGame]);

  const game: Game | null = useMemo(
    () => (manifest && server ? gameFromManifest(manifest, server.inPlaySpans) : null),
    [manifest, server],
  );

  if (!authLoading && (!user || isGuest)) {
    // Both come back to this exact URL (path + ?match=...), not to Home.
    const returnTo = `${location}${window.location.search}`;
    return (
      <Shell copy={copy} onBack={exit}>
        <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
          <Title>{copy.find.signedOutTitle}</Title>
          <Lede>{copy.find.signedOutDesc}</Lede>
          <div className="mt-1 flex flex-col gap-2.5">
            <Btn kind="primary" testId="button-find-sign-up" onClick={() => setLocation(authPathWithReturn("sign-up", returnTo))}>{copy.find.signUp}</Btn>
            <Btn testId="button-find-sign-in" onClick={() => setLocation(authPathWithReturn("sign-in", returnTo))}>{copy.find.signIn}</Btn>
          </div>
        </div>
      </Shell>
    );
  }
  const claimErrorStatus = (claimQuery.error as { status?: number } | null)?.status;
  const claimNotReady = claimQuery.isError && claimErrorStatus === 404;
  const manifestNotReady = claimQuery.isSuccess && Boolean(manifest && manifest.segments.length === 0);
  if (claimNotReady || manifestNotReady) {
    return (
      <Shell copy={copy} onBack={exit}>
        <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
          <Title>{copy.common.notReady}</Title>
          <Lede>{copy.common.notReadyDesc}</Lede>
          <Row><Btn onClick={() => setLocation(recording?.fieldId ? `/fields/${recording.fieldId}` : "/fields")}>{copy.common.back}</Btn></Row>
        </div>
      </Shell>
    );
  }
  if ((claimQuery.isError && !claimNotReady) || chainQuery.isError || serverError) {
    return (
      <Shell copy={copy} onBack={exit}>
        <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
          <Lede>{copy.common.gameLoadError}</Lede>
          <Row><Btn kind="primary" testId="button-retry-find-game" onClick={retryGame}>{copy.common.retry}</Btn></Row>
        </div>
      </Shell>
    );
  }
  if (!game || !manifest || !server || chainQuery.isLoading) {
    return (
      <Shell copy={copy} onBack={exit}>
        <p className="flex items-center justify-center gap-2 py-10 text-center text-sm text-muted-text">
          <span aria-hidden="true" className="h-1.5 w-10 animate-pulse rounded-full bg-turf" />
          {copy.common.loading}
        </p>
      </Shell>
    );
  }
  const identities: ClaimStatusIdentity[] = (manifest.identities ?? []).map((identity) => ({
    id: identity.id,
    name: identity.name ?? null,
    parts: (identity.parts ?? []).map((part) => ({ trackId: part.trackId })),
  }));
  const chain = chainQuery.data;
  const resetByAdmin = Boolean(chain?.resetByAdmin && !chain.chain?.length);
  return (
    <GameClaim
      key={server.bundleFingerprint}
      game={game}
      manifest={manifest}
      recordingId={recordingId}
      videoUrl={recording?.videoUrl ?? null}
      eyebrow={recording ? `${recording.date ?? ""} · ${recording.court ?? ""}`.replace(/^ · | · $/g, "") : ""}
      saved={resetByAdmin ? null : server.state}
      serverCompleted={server.completed ?? false}
      fingerprint={server.bundleFingerprint}
      staleState={server.staleState ?? false}
      copy={copy}
      identities={identities}
      identityId={chain?.identityId ?? null}
      identityName={chain?.name ?? null}
      resetByAdmin={resetByAdmin}
      coveragePercent={chain?.coveragePercent ?? 0}
      accountName={user?.name ?? ""}
      matches={server.matches ?? []}
      matchWindow={server.matchWindow ?? null}
      detectedGames={detectedGames}
      recordingDate={recording?.date ?? null}
      recordingTimeSlot={recording?.timeSlot ?? null}
      claimParts={chain?.chain ?? []}
      offPitchSpans={(server.state?.off ?? [])
        .filter((range) => range[2] === "bench")
        .map(([fromSeconds, toSeconds]) => ({ fromSeconds, toSeconds }))}
      continuation={server.continuation ?? null}
      rosterPlayers={rosterPlayers}
      loadRoster={async () => {
        if (rosterQuery.isFetched) return rosterQuery.data?.players ?? [];
        const refreshed = await rosterQuery.refetch();
        return refreshed.data?.players ?? [];
      }}
    />
  );
}

/**
 * The page around every step. The app's own header (with the language switch)
 * and tab bar sit around it; this adds the match-report row: a back/close
 * button, the page's name, the time/taps meter, and progress through the
 * game's ten-minute blocks.
 */
function Shell({ children, meter, onBack, copy, progress }: {
  children: React.ReactNode;
  meter?: React.ReactNode;
  onBack: () => void;
  copy: GameStrings;
  progress?: { step: number; of: number } | null;
}) {
  return (
    <div className="min-h-full px-4 pb-28" data-testid="page-find-yourself">
      <div className="mx-auto max-w-[760px]">
        <div className="flex items-center gap-3 pb-3 pt-1">
          <button
            type="button"
            onClick={onBack}
            aria-label={copy.find.back}
            data-testid="button-find-back"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-line bg-surface/80 text-text hover:border-muted-text"
          >
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
          </button>
          <span className="min-w-0 flex-1 truncate font-display text-[11px] font-bold uppercase tracking-[0.3em] text-turf rtl:text-xs rtl:tracking-normal">
            {copy.find.title}
          </span>
          {meter && <div className="shrink-0">{meter}</div>}
        </div>
        {progress && progress.of > 1 && (
          <div className="pb-4">
            <ProgressRail step={progress.step} of={progress.of} label={copy.find.progress(progress.step, progress.of)} />
          </div>
        )}
        <div className="flex flex-col gap-4">{children}</div>
      </div>
    </div>
  );
}

/** Back/close: history when the player came from inside the app, else the match, else their matches. */
function useFindExit(matchCode: string | null) {
  const [, setLocation] = useLocation();
  return useCallback(() => {
    const target = findBackTarget(previousInAppLocation(), matchCode);
    if (target.kind === "history") window.history.back();
    else setLocation(target.path);
  }, [matchCode, setLocation]);
}

type Props = {
  game: Game;
  manifest: TrackingManifest;
  recordingId: number;
  videoUrl: string | null;
  eyebrow: string;
  saved: (ClaimState & { saved?: number }) | null;
  serverCompleted: boolean;
  fingerprint: string;
  staleState?: boolean;
  copy: ReturnType<typeof useGameCopy>;
  identities: ClaimStatusIdentity[];
  identityId: string | null;
  identityName: string | null;
  resetByAdmin: boolean;
  coveragePercent: number;
  accountName: string;
  matches: ClaimMatch[];
  matchWindow?: ServerGame["matchWindow"];
  detectedGames: DetectedGame[];
  recordingDate: string | null;
  recordingTimeSlot: string | null;
  claimParts: Array<{ trackId: string; fromFrame: number; toFrame: number }>;
  offPitchSpans: Array<{ fromSeconds: number; toSeconds: number }>;
  continuation: ServerGame["continuation"];
  rosterPlayers: MatchRosterPlayer[];
  loadRoster: () => Promise<MatchRosterPlayer[]>;
};

type PendingNamePick = {
  pickId: number;
  k: number;
  cid: string;
  expectedCid: string | null;
  shirtIdentity: ShirtIdentity | null;
  shirtConfirmation?: ShirtConfirmationPayload;
};

export function GameClaim({
  game, manifest, recordingId, videoUrl, eyebrow, saved, fingerprint, copy,
  staleState = false, rosterPlayers, loadRoster,
  identities, identityId, identityName, resetByAdmin, coveragePercent, accountName,
  matches, matchWindow = null, detectedGames, recordingDate, recordingTimeSlot, claimParts, offPitchSpans, continuation,
  serverCompleted,
}: Props) {
  const queryClient = useQueryClient();
  const friendsQuery = useFriends();
  const sendPlayerSuggestion = useSendPlayerIdentificationRequest();
  const [, setLocation] = useLocation();
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const [ver, setVer] = useState(0);
  const chunks = useRef<Record<number, LoadedChunk>>({});
  const [chunkVer, setChunkVer] = useState(0);
  const loading = useRef<Record<number, Promise<LoadedChunk>>>({});
  const ctxRef = useRef<Ctx>({ game, CH: chunks.current, S: newState(game) });
  const ctx = ctxRef.current;
  const S = ctx.S;
  const [savedClaim, setSavedClaim] = useState(() => resumableSavedClaim(saved));
  // The server holds a row for this claim even when it isn't worth resuming;
  // Start still clears it.
  const serverHadClaim = useRef(Boolean(saved));
  // Start found no block to claim in the chosen game(s).
  const [nothingToClaim, setNothingToClaim] = useState(false);
  const [claimCompleted, setClaimCompleted] = useState(serverCompleted);
  const [claimName, setClaimName] = useState(identityName);
  const namePromptHandled = useRef(Boolean(identityName));
  const pendingClaimName = useRef<string | null>(null);
  const [pendingNamePick, setPendingNamePick] = useState<PendingNamePick | null>(null);
  const nextPickId = useRef(0);
  const completedPickIds = useRef(new Set<number>());
  const [shirtConfirmation, setShirtConfirmation] = useState<ShirtConfirmationUiState>(emptyShirtConfirmationState);
  const [markA, setMarkA] = useState<number | null>(null);
  const [introT, setIntroT] = useState<number | null>(null);
  const [pickSet, setPickSet] = useState<Set<string>>(new Set());
  const [switchPrompt, setSwitchPrompt] = useState(false);
  const [pendingSwitchKind, setPendingSwitchKind] = useState<"new-new" | "same-new" | "new-same" | null>(null);
  const [switchSide, setSwitchSide] = useState<"A" | "B" | "C" | null>(null);
  const [switchMatchCode, setSwitchMatchCode] = useState<string | null>(null);
  const pendingContinuationNumber = useRef<string | null>(null);
  const pendingAutoKit = useRef<string | null>(null);
  const requestedMatchCode = new URLSearchParams(window.location.search).get("match");
  // A link for a game that isn't on this recording (it used to be sent here for
  // a 0.9 s overlap): say so instead of quietly claiming another game.
  const requestedMatchMissing = Boolean(requestedMatchCode && !matches.some((match) => match.code === requestedMatchCode));
  const detectedGameFlow = detectedGames.length >= 2;
  const savedDetectedGame = detectedGames.find((game) => (
    saved?.detectedGameWindow?.startSeconds === game.startSeconds
    && saved?.detectedGameWindow?.endSeconds === game.endSeconds
  ));
  const initialDetectedGame = detectedGameFlow
    ? savedDetectedGame ?? defaultDetectedGame(detectedGames)
    : null;
  const [detectedGameKey, setDetectedGameKey] = useState<string | null>(initialDetectedGame?.key ?? null);
  const selectedDetectedGame = detectedGameFlow
    ? detectedGames.find((game) => game.key === detectedGameKey) ?? defaultDetectedGame(detectedGames)
    : null;
  const defaultSessionBookings = selectedDetectedGame
    ? bookingsForDetectedGame(matches, selectedDetectedGame)
    : [];
  const savedSessionChoices = saved?.matchChoices?.filter((code) => defaultSessionBookings.includes(code)) ?? [];
  const initialMatchChoices = detectedGameFlow
    ? savedDetectedGame && savedSessionChoices.length
      ? [savedSessionChoices[0]]
      : requestedMatchCode && defaultSessionBookings.includes(requestedMatchCode)
        ? [requestedMatchCode]
        : defaultSessionBookings
    : saved?.matchChoices?.length
      ? saved.matchChoices
      : requestedMatchCode && matches.some((match) => match.code === requestedMatchCode)
        ? [requestedMatchCode]
        : matches.filter((match) => match.rostered).map((match) => match.code);
  const [matchChoices, setMatchChoices] = useState<string[]>(initialMatchChoices);
  // The match this visit is about: back/close and "See my match report" go there.
  const reportMatchCode = resolveFindMatchCode({ requested: requestedMatchCode, choices: matchChoices, matches });
  const exit = useFindExit(reportMatchCode);
  /** Picking someone another player already picked: asked inline before it counts. */
  const [pendingShare, setPendingShare] = useState<{ slot: string; names: string; proceed: () => void } | null>(null);
  const [saveError, setSaveError] = useState(false);
  // The last block's save builds the player's clips, stats and squad places on
  // the server and takes seconds; without this the finished screen sat blank.
  const [finishing, setFinishing] = useState(false);
  // The tracking was replaced while the page was open: every save now 409s.
  const [bundleReplaced, setBundleReplaced] = useState(false);
  // A block's tracking failed to download: show Retry, not "Loading…" for ever.
  const [chunkError, setChunkError] = useState(false);
  // Saves go out one at a time, in order; a reset drops the ones still queued.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const saveGen = useRef(0);
  const [staleNoticeDismissed, setStaleNoticeDismissed] = useState(false);
  const [labelError, setLabelError] = useState(false);
  const t0 = useRef<number | null>(null);
  const pendingNextGuess = useRef<string | null>(null);

  useEffect(() => {
    setClaimName(identityName);
    namePromptHandled.current = Boolean(identityName);
  }, [identityName]);

  /* ------------------------------------------------------------ chunks */

  const loadChunk = useCallback((k: number): Promise<LoadedChunk> => {
    if (chunks.current[k]) return Promise.resolve(chunks.current[k]);
    if (!loading.current[k]) {
      loading.current[k] = loadChunkData({
        manifest,
        k,
        ...(ctxRef.current.S.detectedGameWindow
          ? { windowRanges: ctxRef.current.S.windowRanges ?? [] }
          : {}),
        fetchSegment: (index) => getClaimMatchSegment(recordingId, index) as never,
        fetchSprites: async (index) => {
          const r = await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/sprites/${index}`, { credentials: "include" });
          return r.ok ? r.json() : {};
        },
        fetchPeople: async (index) => {
          const r = await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/people/${index}`, { credentials: "include" });
          return r.ok ? r.json() : null;
        },
        fetchJersey: async (index) => {
          const r = await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/jersey/${index}`, { credentials: "include" });
          return r.ok ? r.json() : null;
        },
      }).then((c) => {
        chunks.current[k] = c;
        if (ctxRef.current.S.you[String(k)]?.rosterParts?.length) {
          materializeRosterParts(ctxRef.current, k);
        }
        setChunkVer((v) => v + 1);
        return c;
      }).catch((error) => {
        delete loading.current[k];
        throw error;
      });
    }
    return loading.current[k];
  }, [manifest, recordingId]);

  /* -------------------------------------------------------------- saving */

  const saveTimer = useRef<number | null>(null);
  const sendSave = useCallback(async (keepalive = false): Promise<boolean> => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!Object.keys(ctxRef.current.S.you).length) return true;
    const currentCtx = ctxRef.current;
    const currentState = currentCtx.S;
    const chunksNeededForSave = Object.entries(currentState.you)
      .filter(([, answers]) => !answers.skipped && (
        answers.cid || answers.manual.length || answers.added.length || answers.extra.length || answers.rosterParts?.length
      ))
      .map(([key]) => Number(key))
      .filter((key) => !chunks.current[key]);
    const send = async (includeParts: boolean): Promise<boolean> => {
      if (includeParts) currentCtx.CH = chunks.current;
      currentState.elapsed = t0.current ? Date.now() - t0.current : currentState.elapsed;
      const body = {
        state: { ...currentState, saved: Date.now() },
        ...(includeParts ? { parts: chainParts(currentCtx) } : {}),
        bench: benchSpansOut(currentCtx),
        done: currentState.step === "done" || currentState.step === "stats",
        bundleFingerprint: fingerprint,
        ...(includeParts && pendingClaimName.current ? { name: pendingClaimName.current } : {}),
      };
      try {
        const r = await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/game`, {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          ...(keepalive ? { keepalive: true } : {}),
        });
        if (r.status === 409) {
          setBundleReplaced(true);
          return false;
        }
        if (!r.ok) {
          setSaveError(true);
          return false;
        }
        const response = await r.json() as { completed?: boolean };
        if (typeof response.completed === "boolean") setClaimCompleted(response.completed);
        setSaveError(false);
        if (body.done) {
          void queryClient.invalidateQueries({ queryKey: myMatchesKey });
          if (reportMatchCode) {
            void queryClient.invalidateQueries({ queryKey: [...matchKey(reportMatchCode), "replay"] });
          }
        }
        if (body.name && pendingClaimName.current === body.name) {
          pendingClaimName.current = null;
          void queryClient.invalidateQueries({ queryKey: getGetClaimMatchQueryKey(recordingId) });
          void queryClient.invalidateQueries({ queryKey: getGetClaimChainQueryKey(recordingId) });
        }
        return true;
      } catch {
        setSaveError(true);
        return false;
      }
    };
    const run = async (): Promise<boolean> => {
      // A save queued before Start over belongs to the claim that was deleted.
      if (gen !== saveGen.current) return true;
      try {
        return await sendClaimSave(
          chunksNeededForSave,
          keepalive,
          async (key) => {
            await loadChunk(key);
            currentCtx.CH = chunks.current;
          },
          send,
        );
      } catch {
        setSaveError(true);
        return false;
      }
    };
    const gen = saveGen.current;
    // Leaving the page cannot wait behind a slow save; everything else queues,
    // so an older save can never land after a newer one (or after "done").
    if (keepalive) return run();
    const queued = saveQueue.current.then(run, run);
    saveQueue.current = queued.catch(() => undefined);
    return queued;
  }, [fingerprint, loadChunk, recordingId, queryClient, reportMatchCode]);

  const save = useCallback((options: { immediate?: boolean; keepalive?: boolean } = {}) => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!Object.keys(ctxRef.current.S.you).length) return;
    if (options.immediate) return sendSave(Boolean(options.keepalive));
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void sendSave();
    }, 700);
    return undefined;
  }, [sendSave]);

  const flushPendingSave = useCallback(() => {
    if (saveTimer.current === null) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    void sendSave(true);
  }, [sendSave]);

  useEffect(() => registerFindReloadGuard(() => sendSave()), [sendSave]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushPendingSave();
    };
    window.addEventListener("pagehide", flushPendingSave);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushPendingSave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flushPendingSave();
    };
  }, [flushPendingSave]);

  /**
   * Labels are decision events, not snapshots of ClaimState. In particular,
   * this is never called by save(), which runs after ordinary page steps.
   */
  const writeDecisionLabel = useCallback((decision: GameDecisionLabel) => {
    void fetch(`${basePath}/api/recordings/${recordingId}/claim-match/game/decision`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...decision, bundleFingerprint: fingerprint }),
    })
      .then(async (r) => {
        if (!r.ok) {
          setLabelError(true);
          return;
        }
        const result = await r.json() as { labelRecorded?: boolean };
        if (result.labelRecorded === false) setLabelError(true);
      })
      .catch(() => setLabelError(true));
  }, [fingerprint, recordingId]);

  const segmentForIndex = (segmentIndex: number) => manifest.segments.find((segment) => segment.index === segmentIndex);
  const segmentIndexForTrack = (trackId: string) => {
    const match = /^s(\d+):/.exec(trackId);
    return match ? Number(match[1]) : null;
  };
  const segmentFps = (segmentIndex: number | null) => {
    const rate = segmentIndex == null ? undefined : segmentForIndex(segmentIndex)?.frameRate;
    return rate && rate > 0 ? rate : manifest.frameRate > 0 ? manifest.frameRate : 20;
  };
  const frameAtTrackingTime = (time: number, segmentIndex: number | null, ceil = false) => {
    const segment = segmentIndex == null ? undefined : segmentForIndex(segmentIndex);
    const fps = segmentFps(segmentIndex);
    const raw = segment
      ? segment.startFrame + (time - segment.startSeconds) * fps
      : time * fps;
    return ceil ? Math.ceil(raw) : Math.round(raw);
  };
  const trackingTimeAtFrame = (frame: number, segmentIndex: number | null) => {
    const segment = segmentIndex == null ? undefined : segmentForIndex(segmentIndex);
    const fps = segmentFps(segmentIndex);
    return segment
      ? segment.startSeconds + (frame - segment.startFrame) / fps
      : frame / fps;
  };

  const decisionFrame = (k: number, localSeconds: number) => Math.max(
    0,
    frameAtTrackingTime(L2G(game, k, localSeconds), k),
  );

  const representativePiece = (d: LoadedChunk, group: Group, excludedTrackIds?: ReadonlySet<string>) => group.members
    .map((id) => d.pieces[id])
    .filter((piece) => piece != null && !excludedTrackIds?.has(piece.id))
    .sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0))[0] ?? null;

  const writeGroupDecision = (d: LoadedChunk, group: Group, rejected?: Group, excludedTrackIds?: ReadonlySet<string>) => {
    const chosen = representativePiece(d, group, excludedTrackIds);
    if (!chosen) return;
    const wrong = rejected && rejected.cid !== group.cid
      ? representativePiece(d, rejected)
      : null;
    const frame = decisionFrame(d.k, (chosen.t0 + chosen.t1) / 2);
    if (wrong) {
      writeDecisionLabel({ kind: "switch", frame, wrongTrackId: wrong.id, rightTrackId: chosen.id });
    } else {
      writeDecisionLabel({ kind: "confirm", frame, rightTrackId: chosen.id });
    }
  };

  const writeRejectedGroup = (d: LoadedChunk, group: Group) => {
    const rejected = representativePiece(d, group);
    if (!rejected) return;
    writeDecisionLabel({
      kind: "lost",
      frame: decisionFrame(d.k, (rejected.t0 + rejected.t1) / 2),
      wrongTrackId: rejected.id,
    });
  };

  const writeRejectedTrack = (k: number, trackId: string | null | undefined, localSeconds: number) => {
    if (!trackId) return;
    writeDecisionLabel({ kind: "lost", frame: decisionFrame(k, localSeconds), wrongTrackId: trackId });
  };

  const writeConfirmedTrack = (k: number, trackId: string | null | undefined, localSeconds: number) => {
    if (!trackId) return;
    writeDecisionLabel({ kind: "confirm", frame: decisionFrame(k, localSeconds), rightTrackId: trackId });
  };

  const tap = () => {
    const state = ctxRef.current.S;
    state.taps++;
    if (!t0.current) t0.current = Date.now() - state.elapsed;
  };
  /** Every action: mutate, re-render, save. */
  const act = (fn: () => void, counts = true) => {
    if (counts) tap();
    fn();
    setVer((v) => v + 1);
    save();
  };
  const go = (step: Step) => {
    ctxRef.current.S.step = step;
    setVer((v) => v + 1);
    window.scrollTo({ top: 0 });
    save();
  };

  // No 1-second ticker: the timer is no longer shown, and re-rendering the whole game every second cost phones.

  /* --------------------------------------------------------------- media */

  const media = useRef<MediaHandle>(null);
  const holder = useMemo(() => {
    const el = document.createElement("div");
    return el;
  }, []);
  const mediaSlot = (
    <div
      ref={(el) => {
        if (el && holder.parentElement !== el) el.appendChild(holder);
      }}
    />
  );
  const show = (v: MediaView) => media.current?.show(v);
  const mediaNow = useCallback(() => media.current?.now() ?? 0, []);

  const beginSwitch = (atVideoTime = false) => {
    const k = S.k;
    if (k === null) return;
    const atSeconds = atVideoTime ? mediaNow() : chunkMeta(ctx, k).start;
    // Store the prompt locally; no decision label is emitted for identity changes.
    (ctxRef.current as Ctx & { pendingSwitchTime?: number }).pendingSwitchTime = atSeconds;
    setSwitchPrompt(true);
  };

  const switchTime = () => (ctxRef.current as Ctx & { pendingSwitchTime?: number }).pendingSwitchTime
    ?? (S.k === null ? 0 : chunkMeta(ctx, S.k).start);

  const coveredSwitchMatches = () => matches.filter((match) => matchChoices.includes(match.code) && (
    match.games.length
      ? match.games.some((g) => g.startSeconds <= switchTime() && g.endSeconds > switchTime())
      : match.startSeconds <= switchTime() && match.endSeconds > switchTime()
  ));

  const chooseSwitch = (kind: "new-new" | "same-new" | "new-same") => {
    const covered = coveredSwitchMatches();
    if (kind !== "same-new" && covered.length) {
      const match = covered[0];
      const sides = (match.teamCount ?? 2) === 3 ? ["A", "B", "C"] as const : ["A", "B"] as const;
      const roster = match.rosterTeam ?? null;
      setSwitchMatchCode(covered.length === 1 ? match.code : null);
      setSwitchSide(sides.find((side) => side !== roster) ?? sides[0]);
      setPendingSwitchKind(kind);
      return;
    }
    commitSwitch(kind, covered.length === 1 ? covered[0].code : null, null);
  };

  const commitSwitch = (
    kind: "new-new" | "same-new" | "new-same",
    matchCode: string | null,
    side: "A" | "B" | "C" | null,
  ) => {
    const atSeconds = switchTime();
    const teamChanged = kind !== "same-new";
    const shirtChanged = kind !== "new-same";
    act(() => {
      recordSwitch(ctx, {
        atSeconds,
        teamChanged,
        shirtChanged,
        ...(teamChanged && side && matchCode ? { team: side, matchCode } : {}),
        kitKey: teamChanged && kind !== "new-same" ? null : S.team,
        number: shirtChanged ? null : S.shirtIdentity?.number ?? null,
        ...(shirtChanged ? { pendingIdentity: true } : {}),
      });
      if (shirtChanged) {
        S.shirtIdentity = null;
        S.shirtCandidate = null;
      }
      S.step = kind === "new-same" ? "gallery" : "kit";
      if (pendingAutoKit.current && kind === "new-new") {
        const kit = pendingAutoKit.current;
        S.team = kit;
        const options = currentChunk ? shirtNumbersForKit(currentChunk.groups, currentChunk.jersey, kit) : [];
        S.step = options.length ? "shirt" : "gallery";
        updatePendingSwitchIdentity(ctx, {
          kitKey: kit,
          number: null,
          complete: options.length === 0,
        });
        pendingAutoKit.current = null;
      }
    });
    setSwitchPrompt(false);
    setPendingSwitchKind(null);
    setSwitchSide(null);
    setSwitchMatchCode(null);
  };

  const currentChunk = S.k !== null ? chunks.current[S.k] : undefined;

  // Kits that don't separate leave nothing to choose between: straight to everyone.
  useEffect(() => {
    if (S.step === "kit" && currentChunk && !currentChunk.kits.separated) {
      act(() => { S.team = null; S.step = "gallery"; }, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [S.step, currentChunk]);

  // The screen's picture, set after each action the way the prototype's after() did.
  useEffect(() => {
    const k = S.k;
    const d = k !== null ? chunks.current[k] : undefined;
    const L = (kk: number, t: number) => L2G(game, kk, t);
    switch (S.step) {
      case "intro": {
        const t = introT ?? game.inplay[0]?.[0] ?? 0;
        show({ t, lo: 0, hi: game.total, k: chunkAt(game, t), label: copy.media.wholeGame });
        break;
      }
      case "gallery": {
        if (!d) break;
        const gs = galleryGroups(d, S.team);
        if (gs[0]) previewGroup(d, gs[0]);
        break;
      }
      case "review": {
        if (!d || k === null) break;
        const K = kept(ctx, k);
        const p = K.filter((x) => x.manual && x.id.startsWith("roster:"))
          .sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0))[0]
          ?? K.filter((x) => !x.manual).sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0))[0]
          ?? K[0];
        if (p) {
          const tm = (p.t0 + p.t1) / 2;
          show({ t: L(k, tm), lo: L(k, 0), hi: L(k, chunkMeta(ctx, k).dur), k, hl: youIds(ctx, k), focus: (!p.manual ? ovPos(ctx, k, p.id, tm)?.foot : null) ?? p.a, label: copy.media.you });
        }
        break;
      }
      case "joins": {
        if (!d || k === null) break;
        const qs = questions(ctx, k);
        const j = qs[S.qi];
        if (!j) break;
        const A = d.pieces[j.a];
        const B = d.pieces[j.b];
        show({ t: L(k, A.t1), lo: L(k, Math.max(0, A.t1 - 3)), hi: L(k, B.t0 + 3), k, hl: new Set([j.a, j.b]), focus: A.b, label: copy.media.handover, loop: true });
        break;
      }
      case "gaps": {
        if (!d || k === null) break;
        const h = nextHole(ctx, k);
        if (!h) break;
        const focus: Point | null = h.a ? h.a.b : h.b ? h.b.a : null;
        const tStart = Math.min(h.t1, h.t0 + 0.6);
        show({
          t: L(k, tStart),
          lo: L(k, Math.max(0, h.t0 - 1)),
          hi: L(k, Math.min(chunkMeta(ctx, k).dur, h.t1 + 1)),
          k,
          hl: youIds(ctx, k),
          focus,
          label: copy.media.tapYour,
          loop: true,
          onTap: (hit: TapHit) => {
            if (hit.k !== k) return;
            if (hit.box) {
              writeDecisionLabel({
                kind: "confirm",
                frame: decisionFrame(k, hit.lt),
                rightTrackId: hit.box.id,
              });
            }
            act(() => addTap(ctx, k, h, hit.lt, hit.box, hit.pt));
          },
        });
        break;
      }
      case "next": {
        if (!d || k === null) break;
        const r = rankNext(ctx, k, chunkMeta(ctx, k).start);
        if (r[0]) previewGroup(d, r[0].g);
        break;
      }
      case "stats": {
        const t = game.inplay[0]?.[0] ?? 0;
        show({ t, lo: 0, hi: game.total, k: chunkAt(game, t), label: copy.media.wholeGame });
        break;
      }
      default:
        break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ver, S.step, chunkVer === 0 ? 0 : S.k !== null && chunks.current[S.k] ? S.k : -1]);

  function previewGroup(d: LoadedChunk, g: Group) {
    const ms = g.members.map((m) => d.pieces[m]).sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0));
    const p = ms[0];
    if (!p) return;
    const t = (p.t0 + p.t1) / 2;
    show({
      t: L2G(game, d.k, t),
      lo: L2G(game, d.k, p.t0),
      hi: L2G(game, d.k, p.t1),
      k: d.k,
      hl: new Set(g.members),
      focus: ovPos(ctx, d.k, p.id, t)?.foot ?? null,
      label: copy.media.highlighted,
      loop: true,
    });
    holder.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  /* ------------------------------------------------------- step helpers */

  const ensure = useCallback(async (k: number) => {
    await loadChunk(k);
    ctx.CH = chunks.current;
    // Fetch the next block in the visit order while the player works on this
    // one, so moving on does not wait on a ~10 MB download. One block ahead
    // only: a whole game is ~130 MB of tracking and crops on mobile data.
    const order = ctxRef.current.S.order;
    const next = order[order.indexOf(k) + 1];
    if (next !== undefined && !chunks.current[next]) {
      void loadChunk(next).catch(() => { /* loaded again, with Retry, when reached */ });
    }
  }, [ctx, loadChunk]);

  const applyShirtIdentityToChunk = (k: number): boolean => {
    const d = chunks.current[k];
    if (!d) return false;
    const state = ctxRef.current.S;
    const match = groupsForShirtIdentity(d.groups, d.jersey, state.shirtIdentity)[0];
    if (!match) return false;
    pick(ctxRef.current, k, match.groupId, profileTimeForChunk(ctxRef.current, k));
    state.step = "review";
    return true;
  };

  const resolveLoadedChunk = (k: number): void => {
    materializeRosterParts(ctxRef.current, k);
    const hasRosterParts = Y(ctxRef.current, k).manual.some((piece) => piece.id.startsWith("roster:"));
    if (hasRosterParts) ctxRef.current.S.step = "review";
    else applyShirtIdentityToChunk(k);
  };

  /** Drop pending and queued saves, and wait for one already sent, before a reset. */
  const settleSaves = async () => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    saveGen.current++;
    await saveQueue.current;
  };

  const startNew = async () => {
    // A game with no block to claim (no play in this footage) used to go
    // straight to the end screen and save itself as finished. Check first, on
    // a copy, before anything is deleted or saved.
    const trial: Ctx = {
      game,
      CH: chunks.current,
      S: {
        ...newState(game),
        off: S.off.slice(),
        matchChoices: [...matchChoices],
        detectedGameWindow: selectedDetectedGame
          ? { startSeconds: selectedDetectedGame.startSeconds, endSeconds: selectedDetectedGame.endSeconds }
          : null,
        windowOff: S.windowOff,
      },
    };
    if (applyMatchWindows(trial, matchChoices, selectedDetectedGame) === "done") {
      setNothingToClaim(true);
      return;
    }
    setNothingToClaim(false);
    // Starting again deletes the saved claim: ask first, as Done's "Start over" does.
    if (savedClaim && !window.confirm(copy.done.againConfirm)) return;
    pendingNextGuess.current = null;
    await settleSaves();
    if (savedClaim || resetByAdmin || serverHadClaim.current) {
      serverHadClaim.current = false;
      try {
        await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/game`, { method: "DELETE", credentials: "include" });
      } catch { /* the next save overwrites anyway */ }
      setSavedClaim(null);
      void queryClient.invalidateQueries({ queryKey: getGetClaimMatchQueryKey(recordingId) });
      void queryClient.invalidateQueries({ queryKey: getGetClaimChainQueryKey(recordingId) });
      void queryClient.invalidateQueries({ queryKey: checkDeckKey(recordingId) });
    }
    pendingClaimName.current = null;
    setPendingNamePick(null);
    const off = S.off;
    // Keep the bookings this claim is for: the server reads them from the
    // saved state to put the player on the right match and record team switches.
    ctxRef.current.S = {
      ...newState(game),
      off,
      matchChoices: [...matchChoices],
      detectedGameWindow: selectedDetectedGame
        ? { startSeconds: selectedDetectedGame.startSeconds, endSeconds: selectedDetectedGame.endSeconds }
        : null,
      windowOff: S.windowOff,
    };
    pendingContinuationNumber.current = new URLSearchParams(window.location.search).get("number");
    t0.current = null;
    tap();
    const destination = applyMatchWindows(ctxRef.current, matchChoices, selectedDetectedGame);
    bump();
    if (destination === "done") {
      // Checked above; never land on the end screen without a pick.
      ctxRef.current.S.step = "intro";
      setNothingToClaim(true);
      setVer((v) => v + 1);
      return;
    }
    const availableRoster = scopeRosterPlayers(await loadRoster());
    const suggestedPlayerId = new URLSearchParams(window.location.search).get("suggestedPlayer");
    const suggestedPlayer = suggestedPlayerId
      ? availableRoster.find((player) => player.id === suggestedPlayerId)
      : undefined;
    if (suggestedPlayer) {
      pickRosterPlayer(suggestedPlayer);
      return;
    }
    if (availableRoster.length) {
      go("roster");
      return;
    }
    // A failed download lands on the kit step, which shows Retry.
    await ensure(ctxRef.current.S.k!).catch(() => setChunkError(true));
    go("kit");
  };

  const pickRosterPlayer = (player: MatchRosterPlayer) => {
    const byChunk = new Map<number, Array<{ trackId: string; fromFrame: number; toFrame: number }>>();
    for (const part of player.parts) {
      if (
        !Number.isInteger(part.segmentIndex)
        || !Number.isSafeInteger(part.fromFrame)
        || !Number.isSafeInteger(part.toFrame)
        || part.toFrame <= part.fromFrame
      ) continue;
      const ranges = byChunk.get(part.segmentIndex) ?? [];
      ranges.push({
        trackId: part.trackId,
        fromFrame: part.fromFrame,
        toFrame: part.toFrame,
      });
      byChunk.set(part.segmentIndex, ranges);
    }
    const filteredByChunk = new Map(
      [...byChunk].map(([k, parts]) => [k, dropOverlappingShortRosterParts(parts, segmentFps(k))]),
    );
    const firstChunk = firstRosterChunk(ctxRef.current, filteredByChunk);
    if (firstChunk === null) {
      void enterKitAfterLoadingCurrentChunk(ctxRef.current.S.k, ensure, go).catch(() => { setChunkError(true); go("kit"); });
      return;
    }

    for (const [k, parts] of filteredByChunk) {
      if (Y(ctxRef.current, k).skipped) continue;
      seedRosterParts(ctxRef.current, k, parts);
    }
    const state = ctxRef.current.S;
    state.k = firstChunk;
    state.order = claimVisitOrder(ctxRef.current, firstChunk);
    state.oi = 0;
    state.step = "review";
    setVer((v) => v + 1);
    go("review");
  };

  const scopeRosterPlayers = (players: MatchRosterPlayer[]): MatchRosterPlayer[] => {
    if (!detectedGameFlow || !selectedDetectedGame) return players;
    const windows = claimWindowsForSelection(
      matches,
      matchChoices,
      matchWindow ? [matchWindow.startSeconds, matchWindow.endSeconds] : null,
      selectedDetectedGame,
    );
    if (!windows.length) return [];
    return players.flatMap((player) => {
      const parts = player.parts.flatMap((part) => {
        const segmentIndex = segmentIndexForTrack(part.trackId);
        return windows.flatMap(([start, end]) => {
          const clippedFrom = Math.max(part.fromFrame, frameAtTrackingTime(start, segmentIndex, true));
          const clippedTo = Math.min(part.toFrame, frameAtTrackingTime(end, segmentIndex, true) - 1);
          return clippedTo > clippedFrom ? [{ ...part, fromFrame: clippedFrom, toFrame: clippedTo }] : [];
        });
      });
      if (!parts.length) return [];
      const photos = player.photos.filter((photo) => windows.some(([start, end]) => {
        const time = trackingTimeAtFrame(photo.frame, photo.segmentIndex);
        return time >= start && time < end;
      })).slice(0, 3);
      const seconds = parts.reduce((sum, part) => sum + (part.toFrame - part.fromFrame) / segmentFps(segmentIndexForTrack(part.trackId)), 0);
      return [{ ...player, parts, photos, minutes: Math.min(player.minutes, seconds / 60) }];
    });
  };

  const applyMatchWindows = (target: Ctx, choices: string[], detectedGame: DetectedGame | null = selectedDetectedGame): "kit" | "done" => {
    const selected = matches.filter((m) => choices.includes(m.code));
    const windows = claimWindowsForSelection(
      matches,
      choices,
      matchWindow ? [matchWindow.startSeconds, matchWindow.endSeconds] : null,
      detectedGame,
    );
    if (detectedGame && windows.length === 0) return "done";
    const benchRanges = selected.flatMap((match) => (
      matchBenchRanges(match, target.S.switches ?? [])
    )).flatMap(([start, end]) => windows.flatMap(([windowStart, windowEnd]) => {
      const from = Math.max(start, windowStart);
      const to = Math.min(end, windowEnd);
      return to > from ? [[from, to] as [number, number]] : [];
    }));
    target.S.matchChoices = [...choices];
    target.S.detectedGameWindow = detectedGame
      ? { startSeconds: detectedGame.startSeconds, endSeconds: detectedGame.endSeconds }
      : null;
    return startClaimWithWindows(target, windows, benchRanges);
  };

  const resume = async (j: ClaimState) => {
    ctxRef.current.S = { ...newState(game), ...j };
    const s = ctxRef.current.S;
    const selectionChanged = detectedGameFlow && (
      !j.detectedGameWindow
      || !selectedDetectedGame
      || j.detectedGameWindow.startSeconds !== selectedDetectedGame.startSeconds
      || j.detectedGameWindow.endSeconds !== selectedDetectedGame.endSeconds
      || JSON.stringify(j.matchChoices ?? []) !== JSON.stringify(matchChoices)
    );
    if (selectionChanged) {
      await startNew();
      return;
    }
    if (detectedGameFlow && selectedDetectedGame) {
      const windows = claimWindowsForSelection(
        matches,
        matchChoices,
        matchWindow ? [matchWindow.startSeconds, matchWindow.endSeconds] : null,
        selectedDetectedGame,
      );
      if (!windows.length) {
        setNothingToClaim(true);
        return;
      }
      const selected = matches.filter((match) => matchChoices.includes(match.code));
      const bench = selected.flatMap((match) => matchBenchRanges(match, s.switches ?? []))
        .flatMap(([start, end]) => windows.flatMap(([windowStart, windowEnd]) => {
          const from = Math.max(start, windowStart);
          const to = Math.min(end, windowEnd);
          return to > from ? [[from, to] as [number, number]] : [];
        }));
      s.matchChoices = [...matchChoices];
      s.detectedGameWindow = { startSeconds: selectedDetectedGame.startSeconds, endSeconds: selectedDetectedGame.endSeconds };
      applyClaimWindows(ctxRef.current, windows, bench, true);
    }
    // Expand older saved orders without moving the claimant off their current
    // chunk. Already-finished earlier chunks stay behind the cursor.
    if (s.k !== null && s.step !== "done" && s.step !== "stats") {
      const restored = restoreClaimVisitOrder(ctxRef.current, s.order, s.oi, s.k);
      s.order = restored.order;
      s.oi = restored.index;
      s.k = restored.chunk;
      s.v = 2;
      if (s.k === null) s.step = "done";
    }
    t0.current = Date.now() - (s.elapsed || 0);
    const savedChunks = Object.entries(s.you)
      .filter(([, answers]) => !answers.skipped)
      .map(([key]) => Number(key));
    await loadResumeChunks(s.k, savedChunks, ensure);
    if (s.k !== null && s.step === "next") resolveLoadedChunk(s.k);
    const st = s.step === "done" || s.step === "stats" ? s.step : s.step === "intro" ? "review" : s.step;
    go(st);
  };

  const completeGroupPick = (pending: PendingNamePick) => {
    const d = chunks.current[pending.k];
    const chosen = d?.byCid[pending.cid];
    if (!d || !chosen) {
      setPendingNamePick(null);
      return;
    }
    if (completedPickIds.current.has(pending.pickId)) return;
    completedPickIds.current.add(pending.pickId);
    const expected = pending.expectedCid ? d.byCid[pending.expectedCid] : undefined;
    const removedPieceIds = new Set(pending.shirtConfirmation?.removedPieceIds ?? []);
    writeGroupDecision(d, chosen, expected, removedPieceIds);
    for (const cid of pending.shirtConfirmation?.addedCids ?? []) {
      const group = d.byCid[cid];
      if (group) writeGroupDecision(d, group, undefined, removedPieceIds);
    }
    for (const pieceId of pending.shirtConfirmation?.removedPieceIds ?? []) {
      const piece = d.pieces[pieceId];
      if (piece) writeRejectedTrack(pending.k, piece.id, (piece.t0 + piece.t1) / 2);
    }
    pendingNextGuess.current = null;
    act(() => {
      if (pending.shirtIdentity) {
        S.shirtIdentity = { ...pending.shirtIdentity };
        S.shirtCandidate = null;
        updatePendingSwitchIdentity(ctx, {
          kitKey: pending.shirtIdentity.kitKey,
          number: pending.shirtIdentity.number,
          complete: true,
        });
      }
      pick(ctx, pending.k, pending.cid);
      if (pending.shirtConfirmation) {
        applyShirtConfirmationParts(Y(ctx, pending.k), pending.shirtConfirmation);
      }
      S.step = "review";
    });
  };

  const chooseGroup = (pending: Omit<PendingNamePick, "pickId">) => {
    const pickWithId = { ...pending, pickId: nextPickId.current++ };
    if (!claimName && !namePromptHandled.current) {
      setPendingNamePick(pickWithId);
      return;
    }
    completeGroupPick(pickWithId);
  };

  const confirmClaimName = (name: string) => {
    if (!pendingNamePick) return;
    pendingClaimName.current = name;
    namePromptHandled.current = true;
    setClaimName(name);
    setPendingNamePick(null);
    completeGroupPick(pendingNamePick);
  };

  /** Names of the other players who already picked these groups, or null when nobody else did. */
  const sharedWith = (groups: Group[]): string | null => {
    const names = new Map<string, string>();
    for (const group of groups) {
      for (const owner of otherClaimOwners(group.members, identities, identityId, claimName)) {
        names.set(owner.identityId, owner.name);
      }
    }
    return names.size ? [...names.values()].join(", ") : null;
  };

  /**
   * Run a pick, first asking "is it you too?" when another player already
   * picked that person (approved decision #8). Never blocks: yes proceeds
   * exactly as an ordinary pick, no changes nothing.
   */
  const confirmIfShared = (slot: string, groups: Group[], proceed: () => void) => {
    const names = sharedWith(groups);
    if (!names) {
      setPendingShare(null);
      proceed();
      return;
    }
    setPendingShare({ slot, names, proceed });
  };

  const pickGroup = (cid: string, slot = `card:${cid}`) => {
    const k = S.k;
    const d = k === null ? null : chunks.current[k];
    if (!d || k === null || !d.byCid[cid]) return;
    const group = d.byCid[cid];
    const kit = group.kitKey ?? group.team;
    if (S.team && kit && kit !== S.team) {
      pendingAutoKit.current = kit;
      setSwitchPrompt(true);
      return;
    }
    const expectedCid = S.step === "next"
      ? rankNext(ctx, k, chunkMeta(ctx, k).start)[0]?.g.cid ?? null
      : pendingNextGuess.current;
    confirmIfShared(slot, [group], () => chooseGroup({ k, cid, expectedCid, shirtIdentity: null }));
  };

  // A question about a pick belongs to the screen it was asked on.
  useEffect(() => { setPendingShare(null); }, [S.step, S.k]);

  const sharedPickConfirm = (slot: string) => pendingShare?.slot === slot ? (
    <SharedPickConfirm
      key={`share-${slot}`}
      text={copy.find.sharedPick(pendingShare.names)}
      yes={copy.find.sharedYes}
      no={copy.find.sharedNo}
      onYes={() => {
        const run = pendingShare.proceed;
        setPendingShare(null);
        run();
      }}
      onNo={() => setPendingShare(null)}
    />
  ) : null;

  const chooseKit = (team: string | null) => {
    const shirtIdentity = team && S.shirtIdentity?.kitKey === team
      ? S.shirtIdentity
        : null;
    const continuationCandidate = team && currentChunk && pendingContinuationNumber.current
      ? shirtNumberCandidateForKit(currentChunk.groups, currentChunk.jersey, pendingContinuationNumber.current, team)
      : null;
    const hasNumbers = Boolean(currentChunk && shirtNumbersForKit(currentChunk.groups, currentChunk.jersey, team).length);
    const nextStep: Step = continuationCandidate ? "shirt" : shirtIdentity || !hasNumbers ? "gallery" : "shirt";
    act(() => {
      S.team = team;
      S.shirtIdentity = shirtIdentity;
      S.shirtCandidate = continuationCandidate;
      S.step = nextStep;
      updatePendingSwitchIdentity(ctx, {
        kitKey: team,
        number: shirtIdentity?.number ?? null,
        complete: nextStep !== "shirt",
      });
    });
    if (continuationCandidate || nextStep !== "shirt") pendingContinuationNumber.current = null;
  };

  const chooseShirtNumber = (number: string) => {
    const kitKey = S.team;
    if (!kitKey) return;
    pendingContinuationNumber.current = null;
    setShirtConfirmation(emptyShirtConfirmationState());
    act(() => { S.shirtCandidate = { number, kitKey }; });
  };

  const chooseAnotherShirtNumber = () => {
    setShirtConfirmation(emptyShirtConfirmationState());
    act(() => { S.shirtCandidate = null; });
  };

  const continueWithoutShirtNumber = () => {
    pendingContinuationNumber.current = null;
    setShirtConfirmation(emptyShirtConfirmationState());
    act(() => {
      S.shirtIdentity = null;
      S.shirtCandidate = null;
      S.step = "gallery";
      updatePendingSwitchIdentity(ctx, {
        kitKey: S.team,
        number: null,
        complete: true,
      });
    });
  };

  const backToKitFromShirt = () => act(() => {
    S.shirtCandidate = null;
    S.step = "kit";
  });

  const confirmShirtGroup = (selection: ShirtConfirmationPayload) => {
    const k = S.k;
    const candidate = S.shirtCandidate;
    const d = k === null ? null : chunks.current[k];
    if (k === null || !candidate || !d) return;
    const matchingCids = new Set(groupsForShirtIdentity(d.groups, d.jersey, candidate).map((match) => match.groupId));
    if (!matchingCids.has(selection.primaryCid) || selection.addedCids.some((cid) => !matchingCids.has(cid))) return;
    const picked = [selection.primaryCid, ...selection.addedCids].flatMap((cid) => d.byCid[cid] ? [d.byCid[cid]] : []);
    confirmIfShared("shirt", picked, () => chooseGroup({
      k,
      cid: selection.primaryCid,
      expectedCid: null,
      shirtIdentity: candidate,
      shirtConfirmation: selection,
    }));
  };

  /** Finish at the match report, which shows the player's stats once the claim is saved. */
  const openMatchReport = async () => {
    if (!reportMatchCode) return;
    await save({ immediate: true });
    void queryClient.invalidateQueries({ queryKey: ["match-stats", reportMatchCode] });
    setLocation(matchReportPath(reportMatchCode));
  };

  const advance = async () => {
    pendingNextGuess.current = null;
    const where = afterChunk(ctx);
    if (where === "done") {
      setFinishing(true);
      window.scrollTo({ top: 0 });
      try {
        await save({ immediate: true });
      } finally {
        setFinishing(false);
      }
    } else save();
    setVer((v) => v + 1);
    window.scrollTo({ top: 0 });
    if (where === "next" && S.k !== null) {
      const nextK = S.k;
      try {
        await ensure(nextK);
      } catch {
        setChunkError(true);
        return;
      }
      resolveLoadedChunk(nextK);
      setVer((v) => v + 1);
      save();
    }
  };

  // Gaps screen: when the last hole is answered, move on.
  useEffect(() => {
    if (S.step === "gaps" && S.k !== null && chunks.current[S.k] && !nextHole(ctx, S.k)) void advance();
    if (S.step === "joins" && S.k !== null && chunks.current[S.k] && S.qi >= questions(ctx, S.k).length) go("gaps");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ver, chunkVer]);

  /* ------------------------------------------------------------ keyboard */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT") return;
      if (S.step === "joins") {
        if (e.key === "y") answerJoin("yes");
        if (e.key === "n") answerJoin("no");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const answerJoin = (v: "yes" | "no" | "skip") => {
    const k = S.k;
    const d = k === null ? null : chunks.current[k];
    const j = k === null ? null : questions(ctx, k)[S.qi];
    const laterPiece = d && j ? d.pieces[j.b] : null;
    if (k !== null && laterPiece && v !== "skip") {
      const frame = decisionFrame(k, laterPiece.t0);
      if (v === "yes") {
        writeDecisionLabel({ kind: "confirm", frame, rightTrackId: laterPiece.id });
      } else {
        writeDecisionLabel({ kind: "lost", frame, wrongTrackId: laterPiece.id });
      }
    }
    act(() => {
      if (!j || k === null) return;
      if (v === "no") Y(ctx, k).out.push(j.b);
      else S.qi++;
    });
  };

  useLayoutEffect(() => {
    if (S.step !== "joins" || S.k === null || !chunks.current[S.k]) return;
    const next = nextIllustratedJoin(ctx, S.k, S.qi);
    if (next.skipped > 0) {
      act(() => {
        for (let i = 1; i < next.skipped; i++) tap();
        S.qi = next.index;
      });
    }
    // Keep the saved question index aligned: an unillustratable prompt is the
    // same as the claimant choosing "Can't tell".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ver, chunkVer]);

  /* -------------------------------------------------------------- render */

  const elapsed = t0.current ? ((S.step === "done" || S.step === "stats") && S.elapsed ? S.elapsed : Date.now() - t0.current) : S.elapsed;
  const span = (k: number) => {
    const c = chunkMeta(ctx, k);
    return `\u2066${mmss(c.start + game.matchOffset)}–${mmss(c.start + c.dur + game.matchOffset)}\u2069`;
  };
  const disp = (t: number) => mmss(t + game.matchOffset);
  const wrappedK = S.step === "next" || S.step === "review" ? wrappedFrom(ctx) : null;
  const wrapStart = wrappedK === null ? null : (
    <p className="rounded-xl border border-line bg-surface px-3 py-2 text-sm text-text" data-testid="claim-wrapped">
      {copy.next.backToStart(`\u2066${mmss(chunkMeta(ctx, wrappedK).start + game.matchOffset)}\u2069`)}
    </p>
  );
  const claimLabelForGroup = (group: Group): string | undefined => {
    const status = claimStatusForGroup(group.members, identities, identityId, claimName);
    if (!status.taken) return undefined;
    const others = sharedWith([group]);
    return others ? copy.find.alsoPickedBy(others) : copy.find.pickedByYou;
  };

  const needsChunk = ["kit", "shirt", "gallery", "review", "joins", "gaps", "next"].includes(S.step);
  const currentRosterPlayers = scopeRosterPlayers(rosterPlayers);
  const introWindows = selectedDetectedGame
    ? claimWindowsForSelection(
      matches,
      matchChoices,
      matchWindow ? [matchWindow.startSeconds, matchWindow.endSeconds] : null,
      selectedDetectedGame,
    )
    : [];
  const introCoverage = selectedDetectedGame
    ? claimCoverageForWindow(
      claimParts,
      game.frameRate,
      introWindows,
      [
        ...offPitchSpans,
        ...S.off.filter((range) => range[2] === "bench").map(([fromSeconds, toSeconds]) => ({ fromSeconds, toSeconds })),
      ],
      (frame, trackId) => trackingTimeAtFrame(frame, trackId ? segmentIndexForTrack(trackId) : null),
    )
    : coveragePercent;
  const resumeDifferentGame = Boolean(savedClaim && detectedGameFlow && (
    !savedClaim.detectedGameWindow
    || !selectedDetectedGame
    || savedClaim.detectedGameWindow.startSeconds !== selectedDetectedGame.startSeconds
    || savedClaim.detectedGameWindow.endSeconds !== selectedDetectedGame.endSeconds
    || JSON.stringify(savedClaim.matchChoices ?? []) !== JSON.stringify(matchChoices)
  ));

  let body: React.ReactNode = null;

  if (finishing) {
    body = (
      <div className="flex flex-col items-center gap-3 py-16 text-center" role="status" aria-live="polite">
        <span className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-[#D4FF4F]" aria-hidden="true" />
        <p className="text-base font-semibold text-text">{copy.common.finishing}</p>
        <p className="max-w-xs text-sm text-muted-text">{copy.common.finishingLede}</p>
      </div>
    );
  } else if (needsChunk && chunkError && !currentChunk) {
    body = (
      <div className="flex flex-col items-center gap-3 py-12 text-center" role="alert">
        <p className="max-w-xs text-sm text-muted-text">{copy.common.chunkFailed}</p>
        <Btn kind="primary" onClick={() => { setChunkError(false); setVer((v) => v + 1); }}>{copy.common.retry}</Btn>
      </div>
    );
  } else if (needsChunk && (S.k === null || !currentChunk)) {
    if (S.k !== null) void ensure(S.k).then(() => setVer((v) => v + 1), () => setChunkError(true));
    body = <p className="py-10 text-center text-sm text-muted-text">{S.step === "next" ? copy.common.loadingChunk : copy.common.loading}</p>;
  } else if (S.step === "intro") {
    body = (
      <IntroScreen
        ctx={ctx} copy={copy} eyebrow={eyebrow} mediaSlot={mediaSlot} markA={markA} saved={savedClaim}
        resetByAdmin={resetByAdmin} coveragePercent={introCoverage}
        matches={matches} matchChoices={matchChoices} onMatchChoices={(choices) => {
          setMatchChoices(choices);
          S.matchChoices = choices;
          setNothingToClaim(false);
        }}
        detectedGames={detectedGameFlow ? detectedGames : []}
        selectedDetectedGameKey={selectedDetectedGame?.key ?? null}
        detectedGameTime={(session) => detectedGameTimeRange(
          session,
          recordingDate,
          recordingTimeSlot,
          manifest.videoStartSeconds ?? 0,
          copy.locale,
        )}
        onDetectedGame={(session) => {
          const codes = bookingsForDetectedGame(matches, session);
          const choices = requestedMatchCode && codes.includes(requestedMatchCode)
            ? [requestedMatchCode]
            : codes;
          setDetectedGameKey(session.key);
          setMatchChoices(choices);
          S.matchChoices = choices;
          S.detectedGameWindow = { startSeconds: session.startSeconds, endSeconds: session.endSeconds };
          setNothingToClaim(false);
        }}
        resumeLabel={resumeDifferentGame ? copy.intro.startNew : copy.intro.resume}
        resumeDifferentGame={resumeDifferentGame}
        nothingToClaim={nothingToClaim || requestedMatchMissing}
        onGoToGame={(() => {
          const code = requestedMatchMissing ? requestedMatchCode : null;
          if (continuation && (code ? continuation.matchCode === code : matchChoices.includes(continuation.matchCode))) {
            return () => setLocation(`/find/${continuation.recordingId}?match=${encodeURIComponent(continuation.matchCode)}`);
          }
          return code ? () => setLocation(matchReportPath(code)) : null;
        })()}
        onMarkA={() => { const t = media.current?.now() ?? 0; setMarkA(t); setIntroT(t); }}
        onMarkB={() => {
          const a = markA;
          const b = media.current?.now() ?? 0;
          if (a !== null && b > a) { S.off.push([a, b, "play"]); S.off.sort((x, y) => x[0] - y[0]); }
          setMarkA(null);
          setIntroT(b);
          setVer((v) => v + 1);
        }}
        onDel={(i) => { S.off.splice(i, 1); setVer((v) => v + 1); }}
        onWatch={(i) => { const r = S.off[i]; setIntroT(r[0]); show({ t: r[0], lo: 0, hi: game.total, k: chunkAt(game, r[0]), label: copy.media.outOfPlay(disp(r[0]), disp(r[1])) }); }}
        onStart={() => void startNew()}
        onResume={() => savedClaim && void resume(savedClaim)}
      />
    );
  } else if (S.step === "roster") {
    body = (
      <div className="flex flex-col gap-4">
        <Eyebrow>{copy.roster.eyebrow}</Eyebrow>
        <Title>{copy.roster.title}</Title>
        <Lede>{copy.roster.lead}</Lede>
        {/* Above the cards: a match can list 100+ cards, and a player whose number is
            missing must not have to scroll past all of them to find the way out
            (rec 402: the button sat ~21,000 px down). */}
        <Row>
          <Btn className="w-full sm:w-auto" testId="button-roster-not-here" onClick={() => {
            void enterKitAfterLoadingCurrentChunk(ctxRef.current.S.k, ensure, go).catch(() => { setChunkError(true); go("kit"); });
          }}>{copy.roster.notHere}</Btn>
        </Row>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {currentRosterPlayers.map((player) => {
            const label = player.name || copy.roster.unnamed;
            const number = player.number ? `#${player.number}` : copy.roster.noNumber;
            const photos = player.photos.slice(0, 3);
            return (
              <button
                key={player.id}
                type="button"
                onClick={() => pickRosterPlayer(player)}
                aria-label={`${label}, ${number}, ${copy.roster.minutes(Math.round(player.minutes))}`}
                className="group rounded-2xl border border-line bg-surface p-3 text-start transition hover:border-accent hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
              >
                <div className="grid h-24 grid-cols-3 gap-1 overflow-hidden rounded-xl bg-black/30">
                  {photos.length ? photos.map((photo) => (
                    <img
                      key={`${photo.segmentIndex}-${photo.trackId}-${photo.frame}`}
                      src={`data:image/jpeg;base64,${photo.jpeg}`}
                      alt=""
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  )) : (
                    <div className="col-span-3 flex items-center justify-center text-3xl font-display font-bold text-muted-text">
                      {player.number || label.slice(0, 1)}
                    </div>
                  )}
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-display text-lg font-bold text-text">{label}</span>
                  {player.number ? (
                    <span className="rounded-full border border-line px-2 py-0.5 text-sm font-display tabular-nums text-text">
                      #{player.number}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-text">{copy.roster.noNumber}</span>
                  )}
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-text">
                  <span>{copy.roster.minutes(Math.round(player.minutes))}</span>
                  <span className="font-semibold text-accent">{copy.roster.choose}</span>
                </div>
              </button>
            );
          })}
        </div>
        <Row>
          <Btn onClick={() => go("intro")}>{copy.roster.back}</Btn>
        </Row>
      </div>
    );
  } else if (S.step === "kit" && currentChunk) {
    const d = currentChunk;
    body = (
      <div className="flex flex-col gap-4">
        <Eyebrow>{span(d.k)}</Eyebrow>
        <Title>{copy.kit.title}</Title>
        <div className="grid grid-cols-2 gap-3">
          {d.kits.groups.map((kit) => {
            const gs = d.groups.filter((g) => g.team === kit.key);
            if (!gs.length) return null;
            const claimCounts = claimCountsForGroups(gs, identities, identityId, claimName);
            const kitPictures = gs.slice(0, 3).flatMap((g) => {
              const picture = picturesForGroup(d, g, game.frameRate, 1)[0]?.picture;
              return picture ? [{ id: g.cid, picture }] : [];
            });
            return (
              <button key={kit.key} type="button" onClick={() => chooseKit(kit.key)}
                className="flex flex-col gap-2.5 rounded-2xl border border-line bg-surface p-3 text-start hover:border-floodlight">
                {kitPictures.length > 0 && (
                  <div className="flex h-24 gap-1 overflow-hidden">
                    {kitPictures.map(({ id, picture }) => (
                      <CropWithNote key={id} d={d} picture={picture} h={96} nearbyLabel={copy.media.nearbyPicture} />
                    ))}
                  </div>
                )}
                <div>
                  <strong className="font-display text-lg text-text">
                    <span className="me-2 inline-block h-3 w-3 rounded-full align-[-1px] ring-1 ring-white/25" style={{ background: kit.swatch }} />
                    {copy.kit.names[kit.key] ?? copy.kit.names[kitNameKey(kit.swatch)] ?? kit.key}
                  </strong>
                  <div className="text-xs text-muted-text">
                    {copy.kit.people(gs.length)} · {copy.kit.claimCounts(claimCounts.free, claimCounts.taken)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
        <Row><Btn size="sm" onClick={() => chooseKit(null)}>{copy.kit.everyone}</Btn></Row>
        <Row>
          <span className="text-xs text-muted-text">{copy.kit.startElsewhere}</span>
          <select
            value={d.k}
            onChange={async (e) => {
              const k = Number(e.target.value);
              const destination = startClaim(ctx, k);
              setVer((v) => v + 1);
              if (destination === "done" || S.k === null) {
                go("done");
                return;
              }
              await ensure(S.k).catch(() => setChunkError(true));
              setVer((v) => v + 1);
            }}
            className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-text"
          >
            {game.chunks.map((c) => (
              <option key={c.k} value={c.k}>{span(c.k)}{inPlaySec(ctx, c.k) < 30 ? ` ${copy.kit.noPlay}` : ""}</option>
            ))}
          </select>
        </Row>
      </div>
    );
  } else if (S.step === "shirt" && currentChunk) {
    const d = currentChunk;
    const kitLabel = S.team ? copy.kit.names[S.team] ?? S.team : "";
    const options = shirtNumbersForKit(d.groups, d.jersey, S.team);
    const candidate = S.shirtCandidate;
    const matches = candidate?.kitKey === S.team
      ? groupsForShirtIdentity(d.groups, d.jersey, candidate)
      : [];
    const shirtCards = matches.flatMap((match) => {
      const group = d.byCid[match.groupId];
      if (!group) return [];
      return [{ match, group, photos: picturesForGroup(d, group, game.frameRate, 6) }];
    });
    const photoIdsByCid = new Map(shirtCards.map(({ group, photos }) => [
      group.cid,
      photos.map(({ id }) => id),
    ] as const));
    const cardPictures = shirtCards.map(({ group, photos }) => ({
      cid: group.cid,
      photoIds: photos.map(({ id }) => id),
    }));
    const removedPictureIds = new Set(shirtConfirmation.removedPieceIds);
    const selectedCids = new Set(shirtConfirmation.selectedCids);
    const selectedShirtGroups = prepareShirtConfirmation(
      shirtCards.map(({ group }) => group),
      shirtConfirmation,
      photoIdsByCid,
    );
    const selectedCount = selectedShirtGroups ? selectedShirtGroups.addedCids.length + 1 : 0;
    body = (
      <div className="flex flex-col gap-4">
        <Eyebrow>{span(d.k)}</Eyebrow>
        <Title>
          {candidate
            ? copy.shirtNumber.confirmTitle(candidate.number, kitLabel)
            : copy.shirtNumber.title}
        </Title>
        <Lede>
          {candidate
            ? copy.shirtNumber.confirmLead
            : options.length
              ? copy.shirtNumber.lead(kitLabel)
              : copy.shirtNumber.noNumbers}
        </Lede>
        {!candidate && options.length > 0 && (
          <div className="grid grid-cols-2 gap-3">
            {options.map((option) => (
              <button
                key={`${option.kitKey}:${option.number}`}
                type="button"
                onClick={() => chooseShirtNumber(option.number)}
                className="flex min-h-24 flex-col items-center justify-center gap-1 rounded-2xl border border-line bg-surface px-3 py-4 text-center hover:border-floodlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-floodlight"
              >
                <span dir="ltr" className="font-display text-4xl font-bold tabular-nums text-text">{option.number}</span>
                <span className="text-xs text-muted-text">{copy.shirtNumber.coverage(mmss(option.coverageSeconds))}</span>
              </button>
            ))}
          </div>
        )}
        {candidate && matches.length > 0 && (
          <div className="flex flex-col gap-3">
            <p className="text-xs leading-5 text-muted-text">{copy.shirtNumber.removalHint}</p>
            {matches.length >= 2 && (
              <Row>
                <Btn size="sm" onClick={() => setShirtConfirmation((state) => selectAllShirtGroups(state, cardPictures))}>
                  {copy.shirtNumber.selectAll}
                </Btn>
              </Row>
            )}
            <div className="flex flex-col gap-3">
              {shirtCards.map(({ match, group, photos }) => {
                const photoIds = photoIdsByCid.get(group.cid) ?? [];
                const selectable = photoIds.some((id) => !removedPictureIds.has(id));
                return (
                  <div key={match.groupId} className="flex flex-col gap-2">
                    {match.uncertain && (
                      <p role="note" className="rounded-xl border border-line bg-surface px-3 py-2 text-sm text-text">
                        {copy.shirtNumber.hardToRead}
                      </p>
                    )}
                    <GroupCard
                      d={d}
                      g={group}
                      copy={copy}
                      game={game}
                      claimLabel={claimLabelForGroup(group)}
                      onWatch={() => previewGroup(d, group)}
                      photos={photos}
                      selected={selectedCids.has(group.cid)}
                      selectable={{
                        selected: selectedCids.has(group.cid),
                        disabled: !selectable,
                        label: copy.shirtNumber.selectCard,
                        onChange: () => setShirtConfirmation((state) => toggleShirtGroupSelection(state, group.cid, photoIds)),
                      }}
                      photoRemoval={{
                        removedPieceIds: removedPictureIds,
                        removeLabel: copy.shirtNumber.removePicture,
                        restoreLabel: copy.shirtNumber.removedPicture,
                        onToggle: (pieceId) => setShirtConfirmation((state) =>
                          toggleShirtPictureRemoval(state, group.cid, pieceId, photoIds)),
                      }}
                    />
                  </div>
                );
              })}
            </div>
            {sharedPickConfirm("shirt")}
            <div>
              <Btn kind="primary" disabled={!selectedShirtGroups} onClick={() => {
                if (selectedShirtGroups) confirmShirtGroup(selectedShirtGroups);
              }}>
                {selectedCount === 1 ? copy.shirtNumber.confirmAction : copy.shirtNumber.confirmMultiple(selectedCount)}
              </Btn>
            </div>
          </div>
        )}
        {candidate && matches.length === 0 && (
          <p role="status" className="rounded-xl border border-line bg-surface px-3 py-2 text-sm text-muted-text">
            {copy.shirtNumber.noMatch}
          </p>
        )}
        {candidate ? (
          <Row>
            <Btn onClick={chooseAnotherShirtNumber}>{copy.shirtNumber.pickAnother}</Btn>
            <Btn onClick={continueWithoutShirtNumber}>{copy.shirtNumber.skip}</Btn>
          </Row>
        ) : (
          <Row>
            <Btn onClick={backToKitFromShirt}>{copy.shirtNumber.backToKit}</Btn>
            <Btn kind="primary" onClick={continueWithoutShirtNumber}>{copy.shirtNumber.skip}</Btn>
          </Row>
        )}
      </div>
    );
  } else if (S.step === "gallery" && currentChunk) {
    const d = currentChunk;
    const gs = galleryGroups(d, S.team);
    body = (
      <div className="flex flex-col gap-4">
        <Eyebrow>{span(d.k)}</Eyebrow>
        <Title>{copy.gallery.title}</Title>
        <Lede>{copy.gallery.lead}</Lede>
        {mediaSlot}
        <div className="flex flex-col gap-3">
          {gs.length === 0 && <p className="text-sm text-muted-text">{copy.gallery.empty}</p>}
          {gs.map((g) => (
            <GroupCard key={g.cid} d={d} g={g} copy={copy} game={game} claimLabel={claimLabelForGroup(g)} onWatch={() => previewGroup(d, g)}
              action={<Btn kind="primary" size="sm" onClick={() => pickGroup(g.cid)}>{copy.gallery.thatsMe}</Btn>}
              footer={sharedPickConfirm(`card:${g.cid}`)} />
          ))}
        </div>
        <Row><Btn onClick={() => go("kit")}>{copy.gallery.changeKit}</Btn></Row>
      </div>
    );
  } else if (S.step === "review" && currentChunk && S.k !== null) {
    body = <ReviewScreen ctx={ctx} d={currentChunk} copy={copy} mediaSlot={mediaSlot} span={span(S.k)} disp={disp} wrapStart={wrapStart}
      act={act} go={go} show={show} media={media} previewGroup={previewGroup}
      writeGroupDecision={writeGroupDecision} writeRejectedGroup={writeRejectedGroup}
      writeRejectedTrack={writeRejectedTrack} hasSquadList={currentRosterPlayers.length > 0} />;
  } else if (S.step === "joins" && currentChunk && S.k !== null) {
    const next = nextIllustratedJoin(ctx, S.k, S.qi);
    const j = next.junction;
    const prompt = next.prompt;
    if (next.skipped > 0 || !j || !prompt || prompt.kind === "skip") {
      body = null;
    } else {
      const d = currentChunk;
      const A = d.pieces[j.a];
      const B = d.pieces[j.b];
      body = (
        <div className="flex flex-col gap-4">
          <Eyebrow>{copy.joins.eyebrow(S.qi + 1, questions(ctx, S.k).length)}</Eyebrow>
          <Title>{copy.joins.title}</Title>
          <Lede>{copy.joins.lead}</Lede>
          <div className="flex items-center justify-center gap-3">
            <Tile d={d} photo={prompt.before} nearbyLabel={copy.media.nearbyPicture} label={copy.joins.before(disp(L2G(game, d.k, A.t1)))} />
            <div className="text-center text-xs text-muted-text">{copy.joins.later(j.gap < 1 ? copy.joins.moments : mmss(j.gap), Math.round(j.dm))}</div>
            <Tile d={d} photo={prompt.after} nearbyLabel={copy.media.nearbyPicture} label={copy.joins.after(disp(L2G(game, d.k, B.t0)))} />
          </div>
          {mediaSlot}
          <Row>
            <Btn kind="primary" onClick={() => answerJoin("yes")}>{copy.joins.same}</Btn>
            <Btn kind="violet" onClick={() => answerJoin("no")}>{copy.joins.different}</Btn>
            <Btn onClick={() => answerJoin("skip")}>{copy.joins.cantTell}</Btn>
          </Row>
        </div>
      );
    }
  } else if (S.step === "gaps" && currentChunk && S.k !== null) {
    body = (
      <div className="flex flex-col gap-4">
        {!switchPrompt ? (
          <Row><Btn onClick={() => beginSwitch()}>{copy.next.switchTeam}</Btn></Row>
        ) : (
          <Section title={copy.next.switchTitle}>
            {!pendingSwitchKind ? <Row>
              <Btn kind="primary" onClick={() => chooseSwitch("new-new")}>{copy.next.newTeamNewShirt}</Btn>
              <Btn onClick={() => chooseSwitch("same-new")}>{copy.next.sameTeamNewShirt}</Btn>
              <Btn onClick={() => chooseSwitch("new-same")}>{copy.next.newTeamSameShirt}</Btn>
            </Row> : (() => {
              const covered = coveredSwitchMatches();
              const selected = covered.find((m) => m.code === switchMatchCode) ?? covered[0];
              const sides = (selected?.teamCount ?? 2) === 3 ? ["A", "B", "C"] : ["A", "B"];
              return <Row>
                {covered.length > 1 && <select value={switchMatchCode ?? selected?.code ?? ""} onChange={(e) => setSwitchMatchCode(e.target.value)} className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-text">
                  {covered.map((m) => <option key={m.code} value={m.code}>{m.title}</option>)}
                </select>}
                <select value={switchSide ?? ""} onChange={(e) => setSwitchSide(e.target.value as "A" | "B" | "C")} className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-text">
                  {sides.map((side) => <option key={side} value={side}>{side}</option>)}
                </select>
                <Btn kind="primary" onClick={() => commitSwitch(pendingSwitchKind, switchMatchCode ?? selected?.code ?? null, switchSide)}>{copy.next.confirmSwitch}</Btn>
              </Row>;
            })()}
            <Row><Btn onClick={() => beginSwitch(true)}>{copy.next.useVideoTime}</Btn></Row>
          </Section>
        )}
        <GapsScreen ctx={ctx} d={currentChunk} copy={copy} mediaSlot={mediaSlot} span={span(S.k)} disp={disp}
          act={act} pickSet={pickSet} setPickSet={setPickSet} writeConfirmedTrack={writeConfirmedTrack} />
      </div>
    );
  } else if (S.step === "next" && currentChunk && S.k !== null) {
    const d = currentChunk;
    const r = rankNext(ctx, d.k, chunkMeta(ctx, d.k).start);
    const sure = isSure(r);
    const fastClaimLabel = r[0] ? claimLabelForGroup(r[0].g) : undefined;
    body = (
      <div className="flex flex-col gap-4">
        <Eyebrow>{copy.next.eyebrow(span(d.k))}</Eyebrow>
        {wrapStart}
        <Title>{copy.next.title}</Title>
        <Lede>{copy.next.lead}</Lede>
        {!switchPrompt ? (
          <Row>
            <Btn onClick={() => beginSwitch()}>{copy.next.switchTeam}</Btn>
          </Row>
        ) : (
          <Section title={copy.next.switchTitle}>
            {!pendingSwitchKind ? <Row>
              <Btn kind="primary" onClick={() => chooseSwitch("new-new")}>{copy.next.newTeamNewShirt}</Btn>
              <Btn onClick={() => chooseSwitch("same-new")}>{copy.next.sameTeamNewShirt}</Btn>
              <Btn onClick={() => chooseSwitch("new-same")}>{copy.next.newTeamSameShirt}</Btn>
            </Row> : (() => {
              const covered = coveredSwitchMatches();
              const selected = covered.find((m) => m.code === switchMatchCode) ?? covered[0];
              const sides = (selected?.teamCount ?? 2) === 3 ? ["A", "B", "C"] : ["A", "B"];
              return <Row>
                {covered.length > 1 && <select value={switchMatchCode ?? selected?.code ?? ""} onChange={(e) => setSwitchMatchCode(e.target.value)} className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-text">
                  {covered.map((m) => <option key={m.code} value={m.code}>{m.title}</option>)}
                </select>}
                <select value={switchSide ?? ""} onChange={(e) => setSwitchSide(e.target.value as "A" | "B" | "C")} className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-text">
                  {sides.map((side) => <option key={side} value={side}>{side}</option>)}
                </select>
                <Btn kind="primary" onClick={() => commitSwitch(pendingSwitchKind, switchMatchCode ?? selected?.code ?? null, switchSide)}>{copy.next.confirmSwitch}</Btn>
              </Row>;
            })()}
            <Row><Btn onClick={() => beginSwitch(true)}>{copy.next.useVideoTime}</Btn></Row>
          </Section>
        )}
        {mediaSlot}
        <GameTimeline ctx={ctx} ph={chunkMeta(ctx, d.k).start} />
        {sure && r[0] && (
          <>
            <Row><Btn kind="primary" onClick={() => pickGroup(r[0].g.cid, "fast")}>{copy.next.fast}</Btn></Row>
            <p className="-mt-2 text-xs text-muted-text">
              {copy.next.fastNote}{fastClaimLabel ? ` · ${fastClaimLabel}` : ""}
            </p>
            {sharedPickConfirm("fast")}
          </>
        )}
        <div className="flex flex-col gap-3">
          {r.map(({ g }) => (
            <GroupCard key={g.cid} d={d} g={g} copy={copy} game={game} claimLabel={claimLabelForGroup(g)} onWatch={() => previewGroup(d, g)}
              action={<Btn kind={sure ? "ghost" : "primary"} size="sm" onClick={() => pickGroup(g.cid)}>{copy.gallery.thatsMe}</Btn>}
              footer={sharedPickConfirm(`card:${g.cid}`)} />
          ))}
        </div>
        <Row>
          <Btn onClick={() => {
            pendingNextGuess.current = r[0]?.g.cid ?? null;
            act(() => { S.step = "gallery"; });
          }}>{copy.next.showAll}</Btn>
          <Btn onClick={() => act(() => { Y(ctx, d.k).skipped = true; void advance(); })}>{copy.next.notPlay}</Btn>
        </Row>
      </div>
    );
  } else if (S.step === "done") {
    body = <DoneScreen ctx={ctx} copy={copy} elapsed={elapsed}
      completed={claimCompleted}
      recordingId={recordingId}
      rosterPlayers={currentRosterPlayers}
      friends={friendsQuery.data?.friends ?? []}
      matchCode={matches.find((match) => matchChoices.includes(match.code))?.code ?? null}
      sendSuggestion={(input) => sendPlayerSuggestion.mutateAsync(input)}
      suggestionPending={sendPlayerSuggestion.isPending}
      onStats={() => go("stats")}
      onReport={reportMatchCode ? () => void openMatchReport() : null}
      continuation={continuation && (!matchChoices.length || matchChoices.includes(continuation.matchCode)) ? continuation : null}
      onContinue={() => continuation && (!matchChoices.length || matchChoices.includes(continuation.matchCode)) && setLocation(`/find/${continuation.recordingId}?match=${encodeURIComponent(continuation.matchCode)}&kit=${encodeURIComponent(S.shirtIdentity?.kitKey ?? S.team ?? "")}&number=${encodeURIComponent(S.shirtIdentity?.number ?? "")}`)}
      onAgain={async () => {
        if (!window.confirm(copy.done.againConfirm)) return;
        await settleSaves();
        try { await fetch(`${basePath}/api/recordings/${recordingId}/claim-match/game`, { method: "DELETE", credentials: "include" }); } catch { /* ignore */ }
        setSavedClaim(null);
        pendingClaimName.current = null;
        setPendingNamePick(null);
        void queryClient.invalidateQueries({ queryKey: getGetClaimMatchQueryKey(recordingId) });
        void queryClient.invalidateQueries({ queryKey: getGetClaimChainQueryKey(recordingId) });
        void queryClient.invalidateQueries({ queryKey: checkDeckKey(recordingId) });
        ctxRef.current.S = { ...newState(game), matchChoices: [...matchChoices] };
        t0.current = null;
        go("intro");
      }} />;
  } else if (S.step === "stats") {
    body = <StatsScreen ctx={ctx} copy={copy} mediaSlot={mediaSlot} now={mediaNow} eyebrow={eyebrow}
      recordingId={recordingId} videoUrl={videoUrl}
      onTeams={(pick) => act(() => { S.teams = pick; }, false)}
      onBack={() => go("done")}
      onReport={reportMatchCode ? () => void openMatchReport() : null}
      reportLabel={copy.find.seeReport}
      ensure={ensure} />;
  }

  // Progress through the ten-minute blocks while the player is working on one.
  const playableOrder = S.order.filter((k) => !S.you[String(k)]?.skipped && inPlaySec(ctx, k) >= 30);
  const progress = needsChunk && S.k !== null && playableOrder.length > 1
    ? { step: Math.max(1, playableOrder.indexOf(S.k) + 1), of: playableOrder.length }
    : null;

  // No time/taps meter on screen: it read like a race clock. S.taps is still counted.
  return (
    <Shell copy={copy} onBack={exit} progress={progress}>
      {staleState && !staleNoticeDismissed && (
        <div role="status" aria-live="polite" className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
          <p className="text-sm leading-6 text-muted-text">{copy.common.staleStateNotice}</p>
          <Btn kind="ghost" size="sm" onClick={() => setStaleNoticeDismissed(true)}>{copy.common.close}</Btn>
        </div>
      )}
      {bundleReplaced ? (
        <div role="alert" className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
          <p className="text-sm leading-6 text-muted-text">{copy.common.bundleReplaced}</p>
          <Btn kind="primary" size="sm" onClick={() => window.location.reload()}>{copy.common.reload}</Btn>
        </div>
      ) : saveError && <p className="rounded-xl border border-line bg-surface px-3 py-2 text-xs text-muted-text">{copy.common.saveFailed}</p>}
      {labelError && <p role="status" className="rounded-xl border border-line bg-surface px-3 py-2 text-xs text-muted-text">{copy.common.labelFailed}</p>}
      {body}
      {pendingNamePick && (
        <ClaimantNameDialog
          defaultName={claimName || accountName}
          saving={false}
          onCancel={() => {
            // Closing the name box keeps the pick (under the account name) and
            // does not ask again: it used to drop the pick and re-open on every
            // later "That's me".
            const pending = pendingNamePick;
            namePromptHandled.current = true;
            setPendingNamePick(null);
            if (pending) completeGroupPick(pending);
          }}
          onConfirm={confirmClaimName}
        />
      )}
      {createPortal(
        <GameMedia ref={media} game={game} chunks={chunks.current} videoUrl={videoUrl} copy={copy.media} />,
        holder,
      )}
    </Shell>
  );
}

/* ------------------------------------------------------------------ helpers */

function galleryGroups(d: LoadedChunk, team: string | null): Group[] {
  return d.groups.filter((g) => !team || g.team === team);
}

function picturesForGroup(d: LoadedChunk, group: Group, frameRate: number, count: number) {
  const pictures = group.members.flatMap((id) => {
    const piece = d.pieces[id];
    if (!piece) return [];
    const picture = pictureForPiece(d, piece, (piece.t0 + piece.t1) / 2, frameRate);
    return picture ? [{ id: piece.id, picture }] : [];
  });
  return spread(pictures, count);
}

function CropWithNote({ d, picture, h, nearbyLabel }: {
  d: LoadedChunk; picture: PiecePicture | null; h: number; nearbyLabel: string;
}) {
  if (!picture || !d.crops[picture.key]) return null;
  return (
    <div className="relative inline-flex w-fit shrink-0">
      <Crop chunk={d} keyName={picture.key} h={h} />
      {picture.nearby && (
        <span role="note" className="absolute bottom-1 start-1 rounded bg-black/80 px-1.5 py-0.5 text-[9px] leading-tight text-white shadow">
          {nearbyLabel}
        </span>
      )}
    </div>
  );
}

function Tile({ d, photo, nearbyLabel, label, children, onClick, out, pickOn }: {
  d: LoadedChunk; photo: PiecePicture | null; nearbyLabel: string; label: string; children?: React.ReactNode;
  onClick?: () => void; out?: boolean; pickOn?: boolean;
}) {
  return (
    <div
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      className={`relative flex flex-col items-center gap-1 rounded-xl border bg-surface p-1 ${out ? "border-violet" : pickOn ? "border-floodlight" : "border-line"} ${onClick ? "cursor-pointer" : ""}`}
    >
      <div className={out ? "opacity-25" : ""}>
        <CropWithNote d={d} picture={photo} h={108} nearbyLabel={nearbyLabel} />
      </div>
      <span dir="ltr" className="text-[11px] tabular-nums text-muted-text">{label}</span>
      {children}
    </div>
  );
}

function GroupCard({
  d, g, copy, game, onWatch, action, claimLabel, photos: suppliedPhotos, selected, selectable, photoRemoval, footer,
}: {
  d: LoadedChunk;
  g: Group;
  copy: GameStrings;
  game: Game;
  onWatch: () => void;
  action?: React.ReactNode;
  claimLabel?: string;
  /** Inline follow-up under the card, e.g. "is it you too?". */
  footer?: React.ReactNode;
  photos?: Array<{ id: string; picture: PiecePicture }>;
  selected?: boolean;
  selectable?: { selected: boolean; disabled: boolean; label: string; onChange: () => void };
  photoRemoval?: {
    removedPieceIds: ReadonlySet<string>;
    removeLabel: string;
    restoreLabel: string;
    onToggle: (pieceId: string) => void;
  };
}) {
  const ms = g.members.map((m) => d.pieces[m]).filter(Boolean);
  const photos = suppliedPhotos ?? picturesForGroup(d, g, game.frameRate, 6);
  const t0 = Math.min(...ms.map((m) => m.t0));
  const t1 = Math.max(...ms.map((m) => m.t1));
  return (
    <div className={`flex flex-col gap-2.5 rounded-2xl border bg-surface p-3 ${selected ? "border-floodlight ring-2 ring-floodlight/30" : "border-line"}`}>
      {photos.length > 0 && (
        <div className="flex gap-1 overflow-x-auto">
          {photos.map(({ id, picture }) => {
            const removed = photoRemoval?.removedPieceIds.has(id) ?? false;
            if (!photoRemoval) {
              return <CropWithNote key={id} d={d} picture={picture} h={104} nearbyLabel={copy.media.nearbyPicture} />;
            }
            return (
              <button
                key={id}
                type="button"
                aria-label={removed ? photoRemoval.restoreLabel : photoRemoval.removeLabel}
                aria-pressed={removed}
                onClick={() => photoRemoval.onToggle(id)}
                className={`relative inline-flex w-fit shrink-0 overflow-hidden rounded-xl border p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-floodlight ${removed ? "border-violet" : "border-line hover:border-floodlight"}`}
              >
                <span className={removed ? "opacity-25" : ""}>
                  <CropWithNote d={d} picture={picture} h={104} nearbyLabel={copy.media.nearbyPicture} />
                </span>
                {removed && (
                  <span aria-hidden="true" className="absolute inset-0 grid place-items-center bg-black/20 text-3xl font-bold leading-none text-[#A98CFF]">
                    ×
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {claimLabel && (
        <Chip tone="violet">
          <Users className="h-3.5 w-3.5" aria-hidden="true" />
          <span role="note">{claimLabel}</span>
        </Chip>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="me-auto text-xs text-muted-text">
          <b dir="ltr" className="me-1.5 font-display text-lg font-semibold tabular-nums text-text">{mmss(g.dur)}</b>
          {copy.gallery.onCamera} · <span dir="ltr" className="tabular-nums">{mmss(L2G(game, d.k, t0) + game.matchOffset)}–{mmss(L2G(game, d.k, t1) + game.matchOffset)}</span>
        </div>
        <Btn size="sm" onClick={onWatch}>{copy.gallery.watch}</Btn>
        {action}
        {selectable && (
          <label className={`inline-flex min-h-9 items-center gap-2 rounded-lg px-2 py-1 text-sm font-semibold text-text ${selectable.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}>
            <input
              className="peer sr-only"
              type="checkbox"
              checked={selectable.selected}
              disabled={selectable.disabled}
              onChange={selectable.onChange}
            />
            <span aria-hidden="true" className="grid h-5 w-5 place-items-center rounded border border-line bg-void text-transparent peer-checked:border-floodlight peer-checked:bg-floodlight peer-checked:text-void peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-floodlight">
              ✓
            </span>
            <span>{selectable.label}</span>
          </label>
        )}
      </div>
      {footer}
    </div>
  );
}

/**
 * "{name} already picked this person. Is it you too?" -- inline, under the
 * pick, in the app's card style. Yes proceeds with the pick; No leaves
 * everything as it was.
 */
function SharedPickConfirm({ text, yes, no, onYes, onNo }: {
  text: string; yes: string; no: string; onYes: () => void; onNo: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);
  return (
    <div ref={ref} role="alertdialog" aria-live="polite" aria-label={text} data-testid="shared-pick-confirm"
      className="flex flex-col gap-3 rounded-2xl border border-violet/50 bg-violet/10 p-3.5">
      <p className="flex items-start gap-2 text-sm leading-6 text-text">
        <Users className="mt-1 h-4 w-4 shrink-0 text-[#A98CFF]" aria-hidden="true" />
        <span>{text}</span>
      </p>
      <div className="grid grid-cols-2 gap-2">
        <Btn kind="primary" size="sm" testId="button-shared-pick-yes" onClick={onYes}>{yes}</Btn>
        <Btn size="sm" testId="button-shared-pick-no" onClick={onNo}>{no}</Btn>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ intro */

function IntroScreen({ ctx, copy, eyebrow, mediaSlot, markA, saved, resetByAdmin, coveragePercent, matches, matchChoices, onMatchChoices, detectedGames, selectedDetectedGameKey, detectedGameTime, onDetectedGame, resumeLabel, resumeDifferentGame, nothingToClaim, onGoToGame, onMarkA, onMarkB, onDel, onWatch, onStart, onResume }: {
  ctx: Ctx; copy: GameStrings; eyebrow: string; mediaSlot: React.ReactNode; markA: number | null; saved: (ClaimState & { saved?: number }) | null;
  resetByAdmin: boolean; coveragePercent: number; matches: ClaimMatch[]; matchChoices: string[]; onMatchChoices: (choices: string[]) => void;
  detectedGames: DetectedGame[]; selectedDetectedGameKey: string | null; detectedGameTime: (game: DetectedGame) => string;
  onDetectedGame: (game: DetectedGame) => void; resumeLabel: string; resumeDifferentGame: boolean;
  nothingToClaim: boolean; onGoToGame: (() => void) | null;
  onMarkA: () => void; onMarkB: () => void; onDel: (i: number) => void; onWatch: (i: number) => void; onStart: () => void; onResume: () => void;
}) {
  const off = ctx.S.off;
  const mo = ctx.game.matchOffset;
  return (
    <div className="flex flex-col gap-4">
      {eyebrow && <Eyebrow>{eyebrow}</Eyebrow>}
      <Title big>{copy.intro.title}</Title>
      <Lede>{copy.intro.lead}</Lede>
      {detectedGames.length >= 2 ? (
        <Section title={copy.intro.matchesTitle}>
          <Lede>{copy.intro.detectedGamesLead}</Lede>
          <div className="flex flex-col gap-2">
            {detectedGames.map((game) => {
              const bookingCodes = bookingsForDetectedGame(matches, game);
              const relatedBookings = matches.filter((match) => bookingCodes.includes(match.code)).map((match) => match.title);
              const detail = [
                relatedBookings.join(" · "),
                game.players ? copy.intro.detectedGamePlayers(game.players) : "",
              ].filter(Boolean).join(" · ");
              return (
                <label key={game.key} className="flex items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm">
                  <input
                    type="radio"
                    name="detected-game-choice"
                    checked={selectedDetectedGameKey === game.key}
                    onChange={() => onDetectedGame(game)}
                    data-testid={`radio-detected-game-${game.index}`}
                  />
                  <span className="flex-1">
                    <b className="text-text">{copy.intro.detectedGame(game.index, detectedGameTime(game))}</b>
                    {detail && <><br /><span className="text-xs text-muted-text">{detail}</span></>}
                  </span>
                </label>
              );
            })}
          </div>
        </Section>
      ) : matches.length >= 2 && (
        <Section title={copy.intro.matchesTitle}>
          <Lede>{copy.intro.matchesLead}</Lede>
          <div className="flex flex-col gap-2">
            {matches.map((match) => {
              const checked = matchChoices.includes(match.code);
              return (
                <label key={match.code} className="flex items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm">
                  <input type="checkbox" checked={checked}
                    onChange={() => onMatchChoices(checked ? matchChoices.filter((x) => x !== match.code) : [...matchChoices, match.code])} />
                  <span className="flex-1"><b className="text-text">{match.title}</b><br /><span className="text-xs text-muted-text">{match.fieldName}</span></span>
                  {match.rostered && <span className="text-xs text-floodlight">{copy.intro.rostered}</span>}
                </label>
              );
            })}
          </div>
        </Section>
      )}
      {nothingToClaim && (
        <div role="alert" data-testid="find-nothing-to-claim" className="flex flex-col gap-2 rounded-2xl border border-violet/50 bg-violet/10 p-3.5">
          <strong className="font-display text-base text-text">{copy.intro.nothingToClaim}</strong>
          <p className="text-sm leading-6 text-muted-text">
            {copy.intro.nothingToClaimLede}{matches.length >= 2 || onGoToGame ? ` ${copy.intro.nothingToClaimOther}` : ""}
          </p>
          {onGoToGame && <Row><Btn kind="primary" size="sm" testId="button-find-go-to-game" onClick={onGoToGame}>{copy.intro.goToGame}</Btn></Row>}
        </div>
      )}
      {resetByAdmin && (
        <div role="status" className="rounded-2xl border border-line bg-surface p-3">
          <strong className="font-display text-sm text-text">{copy.intro.resetTitle}</strong>
          <p className="mt-1 text-sm leading-6 text-muted-text">{copy.intro.resetBody}</p>
        </div>
      )}
      {mediaSlot}
      <GameTimeline ctx={ctx} />
      <Row>
        <Btn size="sm" onClick={onMarkA}>{copy.intro.outFromHere}</Btn>
        <Btn size="sm" disabled={markA === null} onClick={onMarkB}>{copy.intro.backInPlay}</Btn>
        {markA !== null && <span className="text-xs text-muted-text">{copy.intro.startedAt(mmss(markA + mo))}</span>}
      </Row>
      <h3 className="font-display text-lg font-bold text-text">{copy.intro.outOfPlay}</h3>
      <div className="flex flex-col gap-2">
        {off.every((r) => r[2] !== "play") && <span className="text-xs text-muted-text">{copy.intro.nothingMarked}</span>}
        {off.map((r, i) => r[2] === "play" && (
          <div key={`${r[0]}-${i}`} className="flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2">
            <b dir="ltr" className="font-display tabular-nums text-text">{mmss(r[0] + mo)} – {mmss(r[1] + mo)}</b>
            <span dir="ltr" className="text-xs tabular-nums text-muted-text">{mmss(r[1] - r[0])}</span>
            <span className="flex-1" />
            <Btn size="sm" onClick={() => onWatch(i)}>{copy.intro.watch}</Btn>
            <Btn size="sm" onClick={() => onDel(i)}>{copy.intro.remove}</Btn>
          </div>
        ))}
      </div>
      {saved && (
        <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface p-3">
          <div className="me-auto text-xs text-muted-text">
            <b className="me-1.5 font-display text-base text-text">{copy.intro.savedClaim}</b>
            {copy.intro.savedMeta(Object.keys(saved.you ?? {}).length)}
            {saved.saved ? ` · ${new Date(saved.saved).toLocaleString()}` : ""}
            <div className="mt-1">{copy.intro.resumeDesc(Math.max(0, Math.min(100, Math.round(coveragePercent))))}</div>
            {resumeDifferentGame && <div className="mt-1">{copy.intro.resumeDifferentGame}</div>}
          </div>
          <Btn kind="primary" onClick={onResume}>{resumeDifferentGame ? resumeLabel : saved.step === "done" || saved.step === "stats" ? copy.intro.seeStats : resumeLabel}</Btn>
        </div>
      )}
      <Row><Btn kind={saved ? "ghost" : "primary"} onClick={onStart}>{saved ? copy.intro.startNew : copy.intro.start}</Btn></Row>
    </div>
  );
}

/* ----------------------------------------------------------------- review */

function ReviewScreen({
  ctx, d, copy, mediaSlot, span, disp, wrapStart, act, go, show, media, previewGroup,
  writeGroupDecision, writeRejectedGroup, writeRejectedTrack, hasSquadList,
}: {
  ctx: Ctx; d: LoadedChunk; copy: GameStrings; mediaSlot: React.ReactNode; span: string; disp: (t: number) => string;
  /** "Back to the start of the match" on the first block after the visit wrapped */
  wrapStart: React.ReactNode;
  act: (fn: () => void, counts?: boolean) => void; go: (s: Step) => void; show: (v: MediaView) => void;
  media: React.RefObject<MediaHandle | null>; previewGroup: (d: LoadedChunk, g: Group) => void;
  writeGroupDecision: (d: LoadedChunk, g: Group, rejected?: Group) => void;
  writeRejectedGroup: (d: LoadedChunk, g: Group) => void;
  writeRejectedTrack: (k: number, trackId: string | null | undefined, localSeconds: number) => void;
  hasSquadList: boolean;
}) {
  const S = ctx.S;
  const k = d.k;
  const y = Y(ctx, k);
  const ms = mine(ctx, k);
  const g = y.cid ? d.byCid[y.cid] : null;
  const bs = benchSpans(ctx, k);
   const tw = twins(ctx, k, profileTimeForChunk(ctx, k));
  const twc = new Set(tw.map((x) => x.g.cid));
  const nb = (g ? g.nb : []).filter(([, c]) => !y.added.includes(c) && d.byCid[c] && c !== y.cid && !twc.has(c)
    && notYetYours(ctx, k, d.byCid[c]).length > 0);
  const G = ctx.game;
  const watchPiece = (id: string) => {
    const p = ms.find((x) => x.id === id);
    if (!p) return;
    const src = p.manual ? p.src : p.id;
    const tm = (p.t0 + p.t1) / 2;
    show({ t: L2G(G, k, tm), lo: L2G(G, k, p.t0), hi: L2G(G, k, p.t1), k, hl: new Set(src ? [src] : []), focus: (src ? ovPos(ctx, k, src, tm)?.foot : null) ?? p.a, label: copy.media.thisPicture, loop: true });
    media.current?.element()?.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  return (
    <div className="flex flex-col gap-4">
      <Eyebrow>{span} · {copy.review.eyebrow}</Eyebrow>
      {wrapStart}
      <Title>{copy.review.title}</Title>
      <Lede>{copy.review.lead}{S.autoAdded && y.added.length ? copy.review.autoAdded(y.added.length) : ""}</Lede>
      {mediaSlot}
      <ChunkTimeline ctx={ctx} k={k} copy={copy.timeline} />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-2">
        {ms.map((m) => {
          const photo = pictureForPiece(d, m, (m.t0 + m.t1) / 2, G.frameRate);
          if (!photo) return null;
          return (
            <Tile key={m.id} d={d} photo={photo} nearbyLabel={copy.media.nearbyPicture} out={y.out.includes(m.id)}
              label={`${disp(L2G(G, k, m.t0))}–${disp(L2G(G, k, m.t1))}`}
              onClick={() => {
                const i = y.out.indexOf(m.id);
                if (i < 0) writeRejectedTrack(k, m.manual ? m.src : m.id, (m.t0 + m.t1) / 2);
                act(() => { if (i >= 0) y.out.splice(i, 1); else y.out.push(m.id); });
              }}>
              <button type="button" aria-label={copy.media.play} onClick={(e) => { e.stopPropagation(); watchPiece(m.id); }}
                className="absolute bottom-7 end-1.5 grid h-9 w-9 place-items-center rounded-full bg-black/60 text-xs text-white">▶</button>
            </Tile>
          );
        })}
      </div>
      {bs.length > 0 && (
        <Section title={copy.review.offPitchTitle}>
          <Lede>{copy.review.offPitchLead(bs.map(([a, b]) => `\u2066${disp(a)}–${disp(b)}\u2069`).join(", "))}</Lede>
          <Row><Btn kind="primary" size="sm" onClick={() => act(() => { bs.forEach(([a, b]) => S.off.push([a, b, "bench"])); S.off.sort((x, z) => x[0] - z[0]); })}>{copy.review.benchYes}</Btn></Row>
        </Section>
      )}
      {tw.length > 0 && (
        <Section title={copy.review.alsoYouTitle}>
          <Lede>{weakColour(ctx, chunkMeta(ctx, k).start, k) ? copy.review.alsoYouLeadDark : copy.review.alsoYouLead}</Lede>
          <div className="flex flex-col gap-3">
            {tw.slice(0, 3).map(({ g: gg }) => (
              <GroupCard key={gg.cid} d={d} g={gg} copy={copy} game={G} onWatch={() => previewGroup(d, gg)}
                action={<Btn kind="primary" size="sm" onClick={() => {
                  writeGroupDecision(d, gg);
                  act(() => { y.added.push(gg.cid); });
                }}>{copy.review.alsoMe}</Btn>} />
            ))}
          </div>
          {tw.length > 1 && <Row><Btn size="sm" onClick={() => {
            for (const candidate of tw) writeGroupDecision(d, candidate.g);
            act(() => { tw.forEach((x) => { if (!y.added.includes(x.g.cid)) y.added.push(x.g.cid); }); });
          }}>{copy.review.allOfThese}</Btn></Row>}
        </Section>
      )}
      {nb.length > 0 && (
        <Section title={copy.review.mightTitle}>
          <div className="flex flex-col gap-3">
            {nb.slice(0, 3).map(([, c]) => (
              <GroupCard key={c} d={d} g={d.byCid[c]} copy={copy} game={G} onWatch={() => previewGroup(d, d.byCid[c])}
                action={<Btn size="sm" onClick={() => {
                  const candidate = d.byCid[c];
                  if (candidate) writeGroupDecision(d, candidate);
                  act(() => { y.added.push(c); });
                }}>{copy.review.alsoMe}</Btn>} />
            ))}
          </div>
        </Section>
      )}
      <Row>
        <Btn kind="primary" onClick={() => {
          if (g) writeGroupDecision(d, g);
          act(() => { S.qi = 0; S.step = "joins"; });
        }}>{copy.review.looksRight}</Btn>
        <Btn testId="button-review-not-me" onClick={() => {
          if (g) writeRejectedGroup(d, g);
          // A squad-list pick seeded every block: clear it everywhere and go
          // back to the squad list, or later blocks open on the wrong person.
          const fromSquad = clearRosterPick(ctx);
          // Forget this block's pick before saving, or the rejected person
          // stays in the saved claim as you; and never offer them again here.
          clearPick(ctx, k, g?.cid ?? null);
          go(fromSquad && hasSquadList ? "roster" : S.oi ? "next" : "gallery");
        }}>{copy.review.notMe}</Btn>
        <Btn title={copy.review.cameOff} onClick={() => act(() => {
          const t = media.current?.now() ?? 0;
          const end = S.off.find((r) => r[2] === "bench" && r[0] > t);
          S.off.push([t, end ? end[0] : G.total, "bench"]);
          S.off.sort((x, z) => x[0] - z[0]);
        })}>{copy.review.cameOff}</Btn>
      </Row>
    </div>
  );
}

/* ------------------------------------------------------------------- gaps */

function GapsScreen({ ctx, d, copy, mediaSlot, span, disp, act, pickSet, setPickSet, writeConfirmedTrack }: {
  ctx: Ctx; d: LoadedChunk; copy: GameStrings; mediaSlot: React.ReactNode; span: string; disp: (t: number) => string;
  act: (fn: () => void, counts?: boolean) => void; pickSet: Set<string>; setPickSet: (s: Set<string>) => void;
  writeConfirmedTrack: (k: number, trackId: string | null | undefined, localSeconds: number) => void;
}) {
  const S = ctx.S;
  const k = d.k;
  const G = ctx.game;
  const h = nextHole(ctx, k);
  if (!h) return null;
  const bg = benchInHole(ctx, k, h);
  const c = candidates(ctx, k, h, L2G(G, k, h.t0));
  const prefilledBench = h && ctx.S.off.find((r) => r[2] === "bench" &&
    r[0] < L2G(G, k, h.t1) && r[1] > L2G(G, k, h.t0));
  const ref = [h.a, h.b].filter((p): p is NonNullable<Hole["a"]> => Boolean(p));
  const refPictures = ref.flatMap((piece) => {
    const at = piece === h.a ? piece.t1 : piece.t0;
    const photo = pictureForPiece(d, piece, at, G.frameRate);
    return photo ? [{ piece, photo }] : [];
  });
  const candidatePictures = c.flatMap((piece) => {
    const photo = pictureForPiece(d, piece, (piece.t0 + piece.t1) / 2, G.frameRate);
    return photo ? [{ piece, photo }] : [];
  });
  const toG = (x: Hole): [number, number] => [L2G(G, k, x.t0), L2G(G, k, x.t1)];
  const y = Y(ctx, k);
  const lastManual = y.manual[y.manual.length - 1];
  const mark = (kind: OffRange[2]) => act(() => { const [a, b] = toG(h); S.off.push([a, b, kind]); S.off.sort((x, z) => x[0] - z[0]); });
  return (
    <div className="flex flex-col gap-4">
      <Eyebrow>{span} · {copy.gaps.eyebrow}</Eyebrow>
      <Title>{copy.gaps.title(disp(L2G(G, k, h.t0)), disp(L2G(G, k, h.t1)))}</Title>
      <Lede>{copy.gaps.lead(mmss(h.t1 - h.t0))}</Lede>
      <ChunkTimeline ctx={ctx} k={k} cur={h} copy={copy.timeline} />
      {mediaSlot}
      {refPictures.length > 0 && (
        <Row>
          {refPictures.map(({ piece, photo }) => (
            <Tile key={piece.id} d={d} photo={photo} nearbyLabel={copy.media.nearbyPicture}
              label={piece === h.a ? copy.gaps.youBefore : copy.gaps.youAfter} />
          ))}
        </Row>
      )}
      {bg && (
        <Section title={copy.gaps.benchTitle}>
          <Lede>{copy.gaps.benchLead(disp(bg.a), disp(bg.b))}</Lede>
          <GroupCard d={d} g={bg.g} copy={copy} game={G} onWatch={() => undefined}
            action={<Btn kind="primary" size="sm" onClick={() => act(() => { const [, b] = toG(h); S.off.push([bg.a, Math.max(bg.b, b), "bench"]); S.off.sort((x, z) => x[0] - z[0]); })}>{copy.gaps.benchMe}</Btn>} />
        </Section>
      )}
      {prefilledBench && (
        <Section title={copy.gaps.benchTitle}>
          <Lede>{copy.gaps.benchLead(disp(prefilledBench[0]), disp(prefilledBench[1]))}</Lede>
          <Row>
            <Btn kind="primary" onClick={() => act(() => { const i = ctx.S.off.indexOf(prefilledBench); if (i >= 0) ctx.S.off.splice(i, 1); })}>{copy.gaps.undoBench}</Btn>
          </Row>
        </Section>
      )}
      {candidatePictures.length > 0 && (
        <>
          <h3 className="font-display text-lg font-bold text-text">{copy.gaps.orOne}</h3>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-2">
            {candidatePictures.map(({ piece, photo }) => (
              <Tile key={piece.id} d={d} photo={photo} nearbyLabel={copy.media.nearbyPicture}
                pickOn={pickSet.has(piece.id)} label={`${disp(L2G(G, k, piece.t0))}–${disp(L2G(G, k, piece.t1))}`}
                onClick={() => { const n = new Set(pickSet); if (n.has(piece.id)) n.delete(piece.id); else n.add(piece.id); setPickSet(n); }} />
            ))}
          </div>
          <Row><Btn kind="primary" disabled={!pickSet.size} onClick={() => {
            for (const candidate of c) {
              if (!pickSet.has(candidate.id)) continue;
              const from = Math.max(h.t0, candidate.t0);
              const to = Math.min(h.t1, candidate.t1);
              if (to > from) writeConfirmedTrack(k, candidate.id, (from + to) / 2);
            }
            act(() => { pickSet.forEach((id) => { if (!y.extra.includes(id)) y.extra.push(id); }); setPickSet(new Set()); });
          }}>{copy.gaps.addPicked}</Btn></Row>
        </>
      )}
      <Row>
        <Btn onClick={() => mark("play")}>{copy.gaps.outOfPlay}</Btn>
        <Btn onClick={() => mark("cam")}>{copy.gaps.offCamera}</Btn>
        <Btn onClick={() => mark("bench")}>{copy.gaps.bench}</Btn>
        <Btn onClick={() => act(() => { y.seen.push(hkey(h)); })}>{copy.gaps.skip}</Btn>
        {lastManual && <Btn size="sm" onClick={() => act(() => { y.manual.pop(); }, false)}>{copy.gaps.undoTap}</Btn>}
      </Row>
    </div>
  );
}

/* ------------------------------------------------------------------- done */

function DoneScreen({ ctx, copy, elapsed, completed, onStats, onReport, onAgain, continuation, onContinue, recordingId, rosterPlayers, friends, matchCode, sendSuggestion, suggestionPending }: {
  ctx: Ctx; copy: GameStrings; elapsed: number; completed: boolean; onStats: () => void; onReport: (() => void) | null; onAgain: () => void;
  continuation: ServerGame["continuation"]; onContinue: () => void;
  recordingId: number; rosterPlayers: MatchRosterPlayer[]; friends: Array<{ userId: number; name: string }>;
  matchCode: string | null;
  sendSuggestion: (input: { recordingId: number; recipientUserId: number; rosterPlayerId: string; playerName?: string | null; shirtNumber?: string | null; matchCode?: string | null }) => Promise<unknown>;
  suggestionPending: boolean;
}) {
  const tt = totals(ctx);
  const mo = ctx.game.matchOffset;
  const [, setDeckLocation] = useLocation();
  const deck = useCheckDeck(recordingId);
  const checkCopy = useCheckCopy();
  const deckCards = deck.data?.cards ?? [];
  const deckYou = deckCards.filter((card) => card.kind === "you").length;
  return (
    <div className="flex flex-col gap-4">
      <Eyebrow>{copy.done.eyebrow}</Eyebrow>
      <Title>{tt.fs <= 0 ? copy.done.titleNone : completed ? copy.done.title : copy.done.titlePartial}</Title>
      {tt.fs <= 0
        ? <Lede>{copy.done.noneLede}</Lede>
        : !completed && <Lede>{copy.done.partialLede}</Lede>}
      {deckCards.length > 0 && (
        // "Is this you?": the moments we're not sure were his wait for him here
        <button type="button" data-testid="button-open-check-deck" onClick={() => setDeckLocation(`/find/${recordingId}/check`)}
          className="flex items-center gap-3 rounded-2xl border border-turf/40 bg-surface p-4 text-start transition-colors hover:border-turf">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-turf/15 text-turf"><Users className="h-5 w-5" /></span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-display text-lg font-bold leading-tight text-text">{deckYou ? checkCopy.introTitle(deckYou) : checkCopy.introGoalsOnly(deckCards.length)}</span>
            <span className="text-xs text-muted-text">{checkCopy.swipeRight} · {checkCopy.thatsMe}</span>
          </span>
          <span className="inline-flex min-h-9 shrink-0 items-center rounded-full bg-floodlight px-4 text-sm font-bold text-void">{checkCopy.start}</span>
        </button>
      )}
      <GameTimeline ctx={ctx} />
      <div className="grid grid-cols-1 gap-2.5">
        <Stat value={mmss(tt.fs)} label={copy.done.found(mmss(Math.max(tt.ip - tt.os, 0)))} />
      </div>
      <div className="flex flex-col gap-1.5">
        {ctx.game.chunks.map((c) => {
          const y = ctx.S.you[String(c.k)];
          const sk = y?.skipped;
          const has = ctx.CH[c.k] && y && !sk && (y.cid || y.manual.length);
          const v = inPlaySec(ctx, c.k);
          return (
            <div key={c.k} className="grid grid-cols-[64px_1fr_72px] items-center gap-2 text-xs">
              <span dir="ltr" className="tabular-nums text-text">{mmss(c.start + mo)}</span>
              {has ? <ChunkTimeline ctx={ctx} k={c.k} copy={copy.timeline} bare /> : <div className="h-5 rounded-md bg-raised" />}
              <span className="text-end text-muted-text">{has ? `${chunkPercent(timeline(ctx, c.k))}%` : sk ? copy.done.notPlaying : v < 30 ? copy.done.noPlay : "—"}</span>
            </div>
          );
        })}
      </div>
      <p className="border-s-2 border-violet ps-2.5 text-xs text-muted-text">{copy.done.note}</p>
      <TeammateSuggestionForm
        recordingId={recordingId}
        rosterPlayers={rosterPlayers}
        friends={friends}
        matchCode={matchCode}
        sendSuggestion={sendSuggestion}
        pending={suggestionPending}
      />
      {/* Finishing leads to the match report (it now shows the player's
          stats). Without a known match the in-flow stats stay primary. */}
      <div className="flex flex-col gap-2.5">
        {onReport
          ? <Btn kind="primary" testId="button-find-see-report" onClick={onReport}>{copy.find.seeReport}</Btn>
          : <Btn kind="primary" onClick={onStats}>{copy.done.toStats}</Btn>}
        {continuation && <Btn kind="turf" testId="button-find-keep-going" onClick={onContinue}>{copy.done.keepGoing}</Btn>}
        {onReport && <Btn onClick={onStats}>{copy.done.toStats}</Btn>}
        <button type="button" onClick={onAgain} data-testid="button-find-start-over"
          className="flex min-h-11 items-center justify-center px-2 text-sm font-medium text-muted-text underline-offset-4 hover:text-text hover:underline">
          {copy.done.again}
        </button>
      </div>
    </div>
  );
}

function TeammateSuggestionForm({
  recordingId, rosterPlayers, friends, matchCode, sendSuggestion, pending,
}: {
  recordingId: number;
  rosterPlayers: MatchRosterPlayer[];
  friends: Array<{ userId: number; name: string }>;
  matchCode: string | null;
  sendSuggestion: (input: { recordingId: number; recipientUserId: number; rosterPlayerId: string; playerName?: string | null; shirtNumber?: string | null; matchCode?: string | null }) => Promise<unknown>;
  pending: boolean;
}) {
  const [playerId, setPlayerId] = useState("");
  const [friendId, setFriendId] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const selected = rosterPlayers.find((player) => player.id === playerId);
  // The language setting, not the page direction: they disagreed until the next render.
  const isArabic = useGameCopy().locale === "ar";
  const label = (player: MatchRosterPlayer) => [
    player.name || (isArabic ? "لاعب" : "Player"),
    player.number ? `#${player.number}` : "",
  ].filter(Boolean).join(" · ");

  if (!friends.length || !rosterPlayers.length) return null;
  return (
    <section className="rounded-2xl border border-line bg-surface p-4">
      <h3 className="font-display text-base font-bold">{isArabic ? "بتعرف مين من أصحابك؟" : "Recognize a teammate?"}</h3>
      <p className="mt-1 text-xs text-muted-text">{isArabic
        ? "اقترح اللاعب على صاحبك. هو اللي بأكد هويته وبكمل اختياره."
        : "Suggest a player to a friend. They confirm it and finish finding themselves."}</p>
      {sent ? <p role="status" className="mt-3 text-sm font-semibold text-turf">{isArabic ? "انبعث الطلب لصاحبك." : "Request sent to your friend."}</p> : (
        <div className="mt-3 flex flex-col gap-2">
          <label className="text-xs font-semibold text-muted-text">
            {isArabic ? "اللاعب" : "Player"}
            <select value={playerId} onChange={(event) => setPlayerId(event.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-line bg-void px-3 text-sm text-text">
              <option value="">{isArabic ? "اختار لاعب" : "Choose a player"}</option>
              {rosterPlayers.map((player) => <option key={player.id} value={player.id}>{label(player)}</option>)}
            </select>
          </label>
          <label className="text-xs font-semibold text-muted-text">
            {isArabic ? "صاحبك" : "Friend"}
            <select value={friendId} onChange={(event) => setFriendId(event.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-line bg-void px-3 text-sm text-text">
              <option value="">{isArabic ? "اختار صاحب" : "Choose a friend"}</option>
              {friends.map((friend) => <option key={friend.userId} value={friend.userId}>{friend.name}</option>)}
            </select>
          </label>
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <button type="button" disabled={!playerId || !friendId || pending} onClick={async () => {
            if (!selected) return;
            setError("");
            try {
              await sendSuggestion({
                recordingId,
                recipientUserId: Number(friendId),
                rosterPlayerId: selected.id,
                playerName: selected.name,
                shirtNumber: selected.number == null ? null : String(selected.number),
                matchCode,
              });
              setSent(true);
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : (isArabic ? "ما قدرنا نبعت الطلب." : "Couldn't send the request."));
            }
          }} className="min-h-11 rounded-full bg-turf px-4 text-sm font-bold text-void disabled:opacity-50">
            {pending ? (isArabic ? "جاري الإرسال…" : "Sending…") : (isArabic ? "اطلب منه التأكيد" : "Ask them to confirm")}
          </button>
        </div>
      )}
    </section>
  );
}
