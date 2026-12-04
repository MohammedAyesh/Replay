import { Link } from "wouter";
import { Activity, AlertTriangle, CheckCircle2, Loader2, Ruler, Sparkles, UserSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { metresTrust, type AnalysisPhase, type PitchState } from "@/lib/kit-games";
import { useAnalyseGame } from "@/lib/kit-games-api";
import { cn } from "@/lib/utils";

/** "Analyse this game": offered when the game was recorded with analysis off (contract P4). */
export function AnalyseOffer({ setupId, className }: { setupId: number; className?: string }) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const analyse = useAnalyseGame(setupId);
  return (
    <section className={cn("rounded-3xl border border-violet/30 bg-surface p-4", className)} data-testid="kit-game-analyse-offer">
      <h3 className="flex items-center gap-2 font-display text-lg font-bold">
        <Sparkles className="h-4 w-4 text-violet" aria-hidden="true" />{c.analysisCard.offTitle}
      </h3>
      <p className="mt-2 text-sm leading-6 text-muted-text">{c.analysisCard.offBody}</p>
      <p className="mt-1 text-sm leading-6 text-muted-text">{c.analysisCard.offStill}</p>
      {analyse.isError && <p role="alert" className="mt-2 text-sm text-[#FF5A3C]" dir="auto">{analyse.error.message}</p>}
      <Button
        type="button"
        className="mt-3 min-h-11 w-full rounded-full bg-floodlight font-bold text-void hover:bg-floodlight/90"
        disabled={analyse.isPending}
        onClick={() => analyse.mutate(undefined, { onSuccess: () => toast({ title: c.analysisCard.queuedNow, duration: 3500 }) })}
        data-testid="button-analyse-game"
      >
        {analyse.isPending ? <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Sparkles className="me-2 h-4 w-4" aria-hidden="true" />}
        {c.analysisCard.analyse}
      </Button>
    </section>
  );
}

/** The Analysis tab: where the analysis is, then Find me and how far to trust the metres (D60). */
export function AnalysisPanel({ setupId, analysis, recordingId, pitch }: { setupId: number; analysis: AnalysisPhase; recordingId: number; pitch: PitchState }) {
  const c = useKitGamesCopy();

  if (analysis === "off") return <AnalyseOffer setupId={setupId} />;

  if (analysis !== "done") {
    const busy = analysis === "running" || analysis === "queued" || analysis === "waiting";
    const text = analysis === "running" ? c.analysisCard.running
      : analysis === "queued" ? c.analysisCard.queued
        : analysis === "waiting" ? c.analysisCard.waiting
          : c.analysisCard.failed;
    return (
      <section className={cn("rounded-3xl border p-4", busy ? "border-line bg-surface" : "border-[#FF5A3C]/40 bg-[#FF5A3C]/[0.06]")} aria-live="polite">
        <h3 className="flex items-center gap-2 font-display text-lg font-bold">
          {busy ? <Activity className="h-4 w-4 text-violet" aria-hidden="true" /> : <AlertTriangle className="h-4 w-4 text-[#FF5A3C]" aria-hidden="true" />}
          {c.analysisCard.title} · {c.analysis[analysis]}
        </h3>
        <p className="mt-2 text-sm leading-6 text-muted-text">{text}</p>
      </section>
    );
  }

  const trust = metresTrust(pitch);
  return (
    <div className="space-y-3">
      <section className="rounded-3xl border border-turf/30 p-4" style={{ background: "radial-gradient(120% 120% at 100% 0%, rgba(47,216,196,.12), transparent 60%), #141B2C" }}>
        <h3 className="flex items-center gap-2 font-display text-lg font-bold">
          <UserSearch className="h-4 w-4 text-turf" aria-hidden="true" />{c.analysisCard.findMeTitle}
        </h3>
        <p className="mt-2 text-sm leading-6 text-muted-text">{c.analysisCard.findMeBody}</p>
        <Link href={`/find/${recordingId}`} className="mt-3 flex min-h-11 w-full items-center justify-center rounded-full bg-floodlight text-[15px] font-bold text-void" data-testid="link-find-me">
          {c.game.findMe}
        </Link>
      </section>
      <div
        className={cn(
          "flex items-start gap-3 rounded-2xl border px-4 py-3",
          trust === "trusted" ? "border-turf/40 bg-turf/[0.06]" : trust === "approximate" ? "border-floodlight/40 bg-floodlight/[0.06]" : "border-line bg-surface",
        )}
        data-testid="kit-game-metres-trust"
      >
        {trust === "trusted" ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-turf" aria-hidden="true" />
          : trust === "approximate" ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-floodlight" aria-hidden="true" />
            : <Ruler className="mt-0.5 h-4 w-4 shrink-0 text-muted-text" aria-hidden="true" />}
        <p className="text-sm leading-6">
          {trust === "trusted" ? c.analysisCard.metresOk : trust === "approximate" ? c.analysisCard.metresApprox : c.analysisCard.metresHidden}
        </p>
      </div>
    </div>
  );
}
