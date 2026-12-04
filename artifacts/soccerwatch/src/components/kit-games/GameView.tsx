import { Check, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useKitGamesCopy, type KitGamesStrings } from "@/i18n/kit-games-strings";
import {
  analysisPhase,
  formatClock,
  gameDurationSeconds,
  gamePhase,
  GAME_STEPS,
  stepIndex,
  type AnalysisPhase,
  type GamePhase,
} from "@/lib/kit-games";
import { setupVideoId, useKitGame, type GameSetup } from "@/lib/kit-games-api";
import { ApiError } from "@/lib/venue-api";
import { cn } from "@/lib/utils";
import { AnalyseOffer } from "./AnalysisPanel";
import { GameReady } from "./GameReady";
import { AnalysisChip, PhaseChip, PhaseIcon, ProgressBar, formatAmmanTime, formatGameWhen, gameTitle, useNow } from "./shared";

/**
 * One game (replay-cam-veo game.js), through every state: a progress card that updates itself
 * (Recording → Getting the footage → Preparing → Ready, analysis on its own line), then the
 * player with Follow / Panorama, clips, share, Find me and the pitch.
 *
 * Rendered by pages/kit.tsx at /kit/s/:id once the game has been started.
 */
export function GameView({ setupId }: { setupId: number }) {
  const c = useKitGamesCopy();
  const q = useKitGame(setupId);
  const now = useNow(q.dataUpdatedAt);

  if (q.isLoading) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label={c.loading} data-testid="kit-game-loading">
        <Skeleton className="h-9 w-2/3 rounded-lg bg-surface" />
        <Skeleton className="h-4 w-1/2 rounded bg-surface" />
        <Skeleton className="aspect-[32/9] w-full rounded-2xl bg-surface" />
      </div>
    );
  }
  if (!q.data) {
    const missing = q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 403);
    return (
      <div className="rounded-2xl border border-line bg-surface p-5" data-testid="kit-game-error">
        <p role="alert" className="text-sm text-muted-text">{missing ? c.game.notFound : c.game.loadError}</p>
        {!missing && <Button type="button" variant="outline" className="mt-3 min-h-10" onClick={() => void q.refetch()}>{c.retry}</Button>}
      </div>
    );
  }

  const { setup, role } = q.data;
  const videoId = setupVideoId(setup);
  const phase = gamePhase({ ...setup, videoId }, now);
  const analysis = analysisPhase({ analyse: setup.analyse, analysisStatus: setup.analysisStatus });

  return (
    <div data-testid={`kit-game-${setup.id}`}>
      <GameHeader setup={setup} phase={phase} analysis={analysis} now={now} />
      {phase === "ready" && videoId && setup.recordingId != null ? (
        <GameReady setup={setup} role={role} videoId={videoId} recordingId={setup.recordingId} analysis={analysis} now={now} />
      ) : (
        <>
          <ProgressCard setup={setup} phase={phase} analysis={analysis} />
          {analysis === "off" && (phase === "recording" || phase === "fetching" || phase === "preparing") && (
            <AnalyseOffer setupId={setup.id} className="mt-3" />
          )}
        </>
      )}
    </div>
  );
}

function GameHeader({ setup, phase, analysis, now }: { setup: GameSetup; phase: GamePhase; analysis: AnalysisPhase; now: number }) {
  const c = useKitGamesCopy();
  const duration = gameDurationSeconds(setup, now);
  const when = formatGameWhen(setup.startedAt ?? setup.createdAt, c.locale);
  const place = c.locale === "ar" ? setup.pitchNameAr || setup.pitchName : setup.pitchName;
  const showAnalysis = phase === "ready" || (analysis === "off" && phase !== "failed" && phase !== "cancelled");
  return (
    <header>
      <h1 className="font-display text-3xl font-bold leading-tight" dir="auto">{gameTitle(c, setup)}</h1>
      <p className="mt-1 text-sm text-muted-text">
        {when}
        {duration != null && duration > 0 && <> · <span dir="ltr" className="font-mono">{formatClock(duration)}</span></>}
        {place ? <> · <bdi>{place}</bdi></> : null}
        {setup.kitName ? <> · <bdi>{setup.kitName}</bdi></> : null}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <PhaseChip phase={phase} label={c.phase[phase]} />
        {showAnalysis && <AnalysisChip analysis={analysis} label={c.analysis[analysis]} />}
      </div>
    </header>
  );
}

/** Where a game in progress is: the steps, the current one, its progress and what happens next. */
function ProgressCard({ setup, phase, analysis }: { setup: GameSetup; phase: GamePhase; analysis: AnalysisPhase }) {
  const c = useKitGamesCopy();
  const current = stepIndex(phase);
  const bad = phase === "failed";
  const footagePct = phase === "fetching" && setup.footage && setup.footage.progress > 0 ? setup.footage.progress : null;
  const serverMessage = bad ? (setup.reviewNote || setup.footage?.message || null) : null;
  return (
    <section
      aria-live="polite"
      aria-label={c.progress.label}
      className={cn("mt-5 rounded-3xl border p-4", bad ? "border-[#FF5A3C]/40 bg-[#FF5A3C]/[0.06]" : "border-line bg-surface")}
      data-testid="kit-game-progress"
    >
      <div className="flex items-center gap-3">
        <span className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-xl", bad ? "bg-[#FF5A3C]/15 text-[#FF5A3C]" : phase === "recording" ? "bg-live/15 text-live" : "bg-raised text-turf")}>
          <PhaseIcon phase={phase} className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <p className="font-display text-xl font-bold">{c.phase[phase]}{footagePct != null && <span className="ms-2 text-sm font-semibold text-muted-text" dir="ltr">{c.progress.percent(Math.round(footagePct))}</span>}</p>
          {phase === "recording" && setup.endsAt && <p className="text-sm text-muted-text">{c.progress.recUntil(formatAmmanTime(setup.endsAt, c.locale))}</p>}
        </div>
      </div>

      {(phase === "fetching" || phase === "preparing") && (
        <ProgressBar className="mt-4" value={footagePct} label={c.phase[phase]} />
      )}

      {current >= 0 && <Steps c={c} current={current} />}

      <p className="mt-4 text-sm leading-6 text-muted-text">{c.progress.hint[phase]}</p>
      {bad && (
        <>
          {serverMessage && <p className="mt-2 rounded-xl bg-raised px-3 py-2 text-sm text-text" role="alert" dir="auto">{serverMessage}</p>}
          <p className="mt-3 text-sm leading-6">{c.progress.failedWhat}</p>
        </>
      )}
      {(phase === "recording" || phase === "fetching" || phase === "preparing") && analysis !== "off" && (
        <p className="mt-3 border-t border-line pt-3 text-xs leading-5 text-muted-text">{c.progress.analysisNext}</p>
      )}
    </section>
  );
}

function Steps({ c, current }: { c: KitGamesStrings; current: number }) {
  return (
    <ol className="mt-4 grid grid-cols-4 gap-1.5">
      {GAME_STEPS.map((step, i) => {
        const done = i < current;
        const now = i === current;
        return (
          <li key={step} className="min-w-0" aria-current={now ? "step" : undefined}>
            <span className={cn("block h-1 rounded-full", done ? "bg-turf" : now ? "bg-turf/60" : "bg-raised")} />
            <span className={cn("mt-1.5 flex items-center gap-1 text-[11px] font-semibold leading-tight", done ? "text-turf" : now ? "text-text" : "text-muted-text")}>
              {done ? <Check className="h-3 w-3 shrink-0" aria-hidden="true" /> : now ? null : <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />}
              <span className="min-w-0">{c.progress.steps[step]}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
