import { useMemo, useState } from "react";
import { Link } from "wouter";
import { Film, Loader2, Play, Trophy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { analysisPhase, formatClock, gameDurationSeconds, gamePhase } from "@/lib/kit-games";
import { useKitGames, type GameSummary } from "@/lib/kit-games-api";
import { AnalysisChip, PhaseChip, PhaseIcon, formatGameWhen, gameTitle, useNow } from "./shared";

/**
 * The Games library (replay-cam-veo games.js): every game on every camera the person can use,
 * newest first, each with its poster, state and analysis. Updates itself while anything moves
 * (2.5 s while footage is on its way, 10 s while recording or analysing, 20 s otherwise).
 */
export function GamesLibrary() {
  const c = useKitGamesCopy();
  const q = useKitGames();
  const now = useNow(q.dataUpdatedAt);
  const games = useMemo(() => q.data?.pages.flatMap((p) => p.games ?? []) ?? [], [q.data]);

  return (
    <section aria-labelledby="kit-games-title" className="mt-6" data-testid="kit-games-library">
      <h2 id="kit-games-title" className="font-display text-2xl font-bold">{c.library.title}</h2>
      <p className="mt-1 text-sm text-muted-text">{c.library.intro}</p>

      {q.isLoading ? (
        <div className="mt-4 space-y-3" aria-busy="true" aria-label={c.loading}>
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-2xl bg-surface" />)}
        </div>
      ) : q.isError && games.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-line bg-surface p-5" data-testid="kit-games-error">
          <p role="alert" className="text-sm text-muted-text">{c.library.loadError}</p>
          <Button type="button" variant="outline" className="mt-3 min-h-10" onClick={() => void q.refetch()}>{c.retry}</Button>
        </div>
      ) : games.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-dashed border-line bg-surface p-8 text-center" data-testid="kit-games-empty">
          <span className="mx-auto grid h-12 w-12 place-items-center rounded-xl bg-turf/10 text-turf"><Trophy className="h-5 w-5" aria-hidden="true" /></span>
          <h3 className="mt-4 font-display text-xl font-bold">{c.library.emptyTitle}</h3>
          <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-text">{c.library.emptyBody}</p>
        </div>
      ) : (
        <>
          <ul className="mt-4 space-y-3" aria-label={c.library.listLabel}>
            {games.map((g) => <GameCard key={g.id} game={g} now={now} />)}
          </ul>
          {q.hasNextPage && (
            <Button type="button" variant="outline" className="mt-3 min-h-11 w-full rounded-xl" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} data-testid="kit-games-more">
              {q.isFetchingNextPage && <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {c.library.more}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function GameCard({ game, now }: { game: GameSummary; now: number }) {
  const c = useKitGamesCopy();
  const phase = gamePhase(game, now);
  const analysis = analysisPhase(game);
  const duration = gameDurationSeconds(game, now);
  const title = gameTitle(c, game);
  const when = formatGameWhen(game.startedAt ?? game.endsAt, c.locale);
  const [posterFailed, setPosterFailed] = useState(false);
  const showPoster = Boolean(game.posterUrl) && !posterFailed;
  // Analysis only matters once the game exists; before that the phase says it all.
  const showAnalysis = phase === "ready" || (phase !== "failed" && phase !== "cancelled" && phase !== "not_started" && analysis === "off");

  return (
    <li>
      <Link
        href={`/kit/s/${game.id}`}
        className="flex gap-3 rounded-2xl border border-line bg-surface p-3 text-text transition-colors hover:border-turf/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-turf"
        data-testid={`kit-game-${game.id}`}
      >
        <div className="relative h-[72px] w-32 shrink-0 overflow-hidden rounded-xl bg-raised sm:w-40">
          {showPoster ? (
            <img src={game.posterUrl ?? undefined} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setPosterFailed(true)} />
          ) : (
            <span className="grid h-full w-full place-items-center text-muted-text">
              {phase === "ready" ? <Film className="h-6 w-6" aria-hidden="true" /> : <PhaseIcon phase={phase} className="h-6 w-6" />}
            </span>
          )}
          {phase === "ready" && (
            <span className="absolute inset-0 grid place-items-center bg-black/20">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-black/55 text-white"><Play className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" /></span>
            </span>
          )}
          {duration != null && duration > 0 && phase !== "not_started" && (
            <span className="absolute bottom-1 end-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white" dir="ltr">{formatClock(duration)}</span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate font-display text-lg font-bold leading-tight" dir="auto">{title}</p>
          <p className="mt-0.5 truncate text-xs text-muted-text">
            {game.title?.trim() ? `${c.kinds[game.kind] ?? ""} · ` : ""}{when}
            {game.kitName ? <> · <bdi>{game.kitName}</bdi></> : null}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <PhaseChip phase={phase} label={c.phase[phase]} />
            {showAnalysis && <AnalysisChip analysis={analysis} label={c.analysis[analysis]} />}
          </div>
        </div>
      </Link>
    </li>
  );
}
