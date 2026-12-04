import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import type { GameSetup, GameSummary } from "@/lib/kit-games-api";

(globalThis as { React?: typeof React }).React = React;

const state = vi.hoisted(() => ({
  locale: "en" as "en" | "ar",
  games: [] as unknown[],
  setup: null as unknown,
  role: "manage" as "manage" | "use",
  ballPath: null as unknown,
  gamesError: false,
  clips: [] as unknown[],
}));

vi.mock("@/i18n/context", () => ({ useLocale: () => ({ locale: state.locale, setLocale: () => {} }) }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: 1 }, isGuest: false }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }) }));
vi.mock("@/components/clip-player/ClipPlayer", () => ({
  ClipPlayer: (p: { stageBadge?: React.ReactNode; source: { videoId: string } }) => <div data-testid="clip-player" data-video={p.source.videoId}>{p.stageBadge}</div>,
}));
vi.mock("@workspace/api-client-react", () => ({
  getListUserClipsQueryKey: () => ["clips"],
  useCreateUserClip: () => ({ mutateAsync: async () => ({}), isPending: false, isError: false, reset: () => {} }),
  useListUserClips: () => ({ data: state.clips, isLoading: false, isError: false }),
  getUserClipShareLink: async () => ({ shareUrl: "https://x/c/1" }),
  recordShare: async () => ({}),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: () => {}, setQueryData: () => {} }),
}));
vi.mock("@/lib/kit-games-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/kit-games-api")>();
  const m = { mutate: () => {}, reset: () => {}, isPending: false, isError: false, error: null };
  return {
    ...actual,
    useKitGames: () => ({
      isLoading: false,
      isError: state.gamesError,
      data: state.gamesError ? undefined : { pages: [{ games: state.games, nextCursor: null }] },
      dataUpdatedAt: 0,
      hasNextPage: false,
      refetch: () => {},
    }),
    useKitGame: () => ({ isLoading: false, data: state.setup ? { setup: state.setup, role: state.role } : undefined, error: null, dataUpdatedAt: 0, refetch: () => {} }),
    useGameRecording: () => ({ isLoading: false, data: { id: 7, fieldId: 3, videoUrl: "https://v/playlist.m3u8", fieldName: null } }),
    useBallPath: () => ({ data: state.ballPath }),
    useAnalyseGame: () => m,
    useShareGame: () => m,
    useStopSharingGame: () => m,
  };
});

import { GameView, GamesLibrary } from "./index";
import { GameClips } from "./GameClips";

const iso = (minFromNow: number) => new Date(Date.now() + minFromNow * 60_000).toISOString();

const summary = (over: Partial<GameSummary>): GameSummary => ({
  id: 1, kitId: 2, kitName: "Kit A", title: "Thursday 5s", kind: "match", status: "approved",
  startedAt: iso(-120), stoppedAt: iso(-30), endsAt: iso(-30), analyse: true, analysisStatus: "succeeded",
  recordingId: 7, videoId: "vid-1", posterUrl: null, pitch: null, ...over,
});

const setup = (over: Partial<GameSetup>): GameSetup => ({
  id: 5, kitId: 2, kitName: "Kit A", cameraId: "camera40", academyId: null, pitchId: null, pitchName: "Pitch 1", pitchNameAr: null,
  placeSize: "5", knownLengthM: null, knownWidthM: null, mastHeightM: 4, kind: "match", title: "Thursday 5s", status: "recording",
  viewConfirmedAt: null, startedAt: iso(-60), endsAt: iso(30), stoppedAt: null, startLocal: null, endLocal: null, footage: null,
  recordingId: null, analysisStatus: null, calibration: null, measuredLengthM: null, measuredWidthM: null, hasModel: false,
  reviewNote: null, reviewedAt: null, createdAt: iso(-70), wifiSsid: null, wifiPassword: null, localUrl: null,
  analyse: true, pitchMarks: null, share: null, videoId: null, ...over,
});

const lib = (games: GameSummary[], locale: "en" | "ar" = "en") => {
  state.locale = locale; state.games = games; state.gamesError = false;
  return renderToStaticMarkup(<Router ssrPath="/kit"><GamesLibrary /></Router>);
};
const view = (s: GameSetup, opts: { locale?: "en" | "ar"; role?: "manage" | "use"; ball?: unknown } = {}) => {
  state.locale = opts.locale ?? "en"; state.setup = s; state.role = opts.role ?? "manage"; state.ballPath = opts.ball ?? null;
  return renderToStaticMarkup(<Router ssrPath="/kit"><GameView setupId={s.id} /></Router>);
};

describe("GamesLibrary", () => {
  it("shows the empty state", () => {
    expect(lib([])).toContain('data-testid="kit-games-empty"');
  });
  it("lists games with their state, analysis and duration, linking to the game", () => {
    const html = lib([summary({}), summary({ id: 2, status: "recording", stoppedAt: null, endsAt: iso(30), recordingId: null, videoId: null, analysisStatus: null })]);
    expect(html).toContain('href="/kit/s/1"');
    expect(html).toContain("Ready to watch");
    expect(html).toContain("Analysed");
    expect(html).toContain("1:30:00");
    expect(html).toContain("Recording");
  });
  it("speaks Arabic", () => {
    const html = lib([summary({ analyse: false, analysisStatus: null })], "ar");
    expect(html).toContain("جاهز تتفرّج");
    expect(html).toContain("بدون تحليل");
  });
  it("offers a retry when the list fails", () => {
    state.gamesError = true;
    expect(renderToStaticMarkup(<Router ssrPath="/kit"><GamesLibrary /></Router>)).toContain('data-testid="kit-games-error"');
  });
});

describe("GameView progress", () => {
  it("shows recording with the planned end and the steps", () => {
    const html = view(setup({}));
    expect(html).toContain('data-testid="kit-game-progress"');
    expect(html).toContain("Recording until");
    expect(html).toContain('aria-current="step"');
    expect(html).toContain("Analysis is on");
  });
  it("shows getting the footage with its percentage", () => {
    const html = view(setup({ stoppedAt: iso(-5), footage: { id: 1, status: "running", progress: 42, message: null, videoId: null } }));
    expect(html).toContain("Getting the footage");
    expect(html).toContain("42%");
    expect(html).toContain('role="progressbar"');
  });
  it("offers to analyse while the footage comes in when analysis is off", () => {
    expect(view(setup({ stoppedAt: iso(-5), analyse: false }))).toContain('data-testid="kit-game-analyse-offer"');
  });
  it("shows the server's message and what to do when it failed", () => {
    const html = view(setup({ status: "failed", reviewNote: "The camera didn't answer." }));
    expect(html).toContain("The camera didn&#x27;t answer.");
    expect(html).toContain("What you can do");
  });
});

describe("GameView ready", () => {
  const ready = setup({ status: "approved", stoppedAt: iso(-30), recordingId: 7, videoId: "vid-1", analysisStatus: "succeeded" });
  const ball = { v: 1, samples: [[0, 0.5, 0.5]], gameSpans: [], cameraSpans: [], coverage: 0.8 };

  it("plays the game with the follow camera when a ball path exists", () => {
    const html = view(ready, { ball });
    expect(html).toContain('data-testid="clip-player"');
    expect(html).toContain("Follow cam");
    expect(html).toContain('href="/find/7"');
    expect(html).toContain('data-testid="button-game-share"');
  });
  it("says Panorama without a usable ball path, and hides Share from a plain user", () => {
    const html = view(ready, { role: "use", ball: { ...ball, coverage: 0.1 } });
    expect(html).toContain("Panorama");
    expect(html).not.toContain('data-testid="button-game-share"');
  });
  it("offers Analyse this game when analysis was off, and no Find me", () => {
    const html = view({ ...ready, analyse: false, analysisStatus: null });
    expect(html).toContain('data-testid="button-analyse-game"');
    expect(html).not.toContain('href="/find/7"');
  });
  it("renders right-to-left in Arabic", () => {
    const html = view(ready, { locale: "ar", ball });
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("كاميرا بتلحق الطابة");
  });
});

describe("GameClips", () => {
  const clip = (over: Record<string, unknown>) => ({ id: 1, videoId: "vid-1", title: "Goal", startTime: 0.1, endTime: 0.12, ...over });
  const render = (videoDurationS: number | null) => {
    state.locale = "en";
    return renderToStaticMarkup(<Router ssrPath="/kit"><GameClips videoId="vid-1" videoDurationS={videoDurationS} enabled onPlay={() => {}} /></Router>);
  };
  it("shows a clip's stored fractions as times in the video", () => {
    state.clips = [clip({})];
    expect(render(600)).toContain("1:00–1:12");
  });
  it("still shows clips saved in seconds before the fix", () => {
    state.clips = [clip({ startTime: 92, endTime: 104 })];
    expect(render(600)).toContain("1:32–1:44");
  });
  it("shows no made-up times while the video length is unknown", () => {
    state.clips = [clip({})];
    const html = render(null);
    expect(html).not.toContain("0:00–0:00");
    expect(html).toContain("disabled");
  });
});
