import { useLocation } from "wouter";
import { CheckCircle2, AlertTriangle, LandPlot, Target } from "lucide-react";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import type { PitchState } from "@/lib/kit-games";
import type { GameSetup } from "@/lib/kit-games-api";
import { cn } from "@/lib/utils";

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * This game's pitch (contract P5, replay-cam-veo D59): what it is measured from, and "Mark the pitch",
 * which hands over to the set-up flow's dots editor on a frame of this game (/kit/s/:id?step=pitch).
 */
export function PitchCard({ setup, state, analysed }: { setup: GameSetup; state: PitchState; analysed: boolean }) {
  const c = useKitGamesCopy();
  const [, navigate] = useLocation();
  const marks = setup.pitchMarks ?? null;
  const length = state === "dots" || state === "dots_review" ? marks?.lengthM : setup.measuredLengthM;
  const width = state === "dots" || state === "dots_review" ? marks?.widthM : setup.measuredWidthM;
  const label = state === "dots" ? c.pitch.dots : state === "dots_review" ? c.pitch.dotsReview : state === "auto" ? c.pitch.auto : c.pitch.none;
  const body = state === "dots" ? c.pitch.bodyDots
    : state === "dots_review" ? c.pitch.bodyReview
      : state === "auto" ? c.pitch.bodyAuto
        : analysed ? c.pitch.bodyNone : c.pitch.bodyNoneOff;
  const good = state === "dots" || state === "auto";
  const fix = marks && marks.verdict !== "pass" ? marks.fix : null;

  return (
    <section className="rounded-3xl border border-line bg-surface p-4" data-testid="kit-game-pitch">
      <h3 className="flex items-center gap-2 font-display text-lg font-bold">
        <LandPlot className="h-4 w-4 text-turf" aria-hidden="true" />{c.pitch.title}
      </h3>
      <p className="mt-2">
        <span className={cn(
          "inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold",
          good ? "border-turf/40 bg-turf/10 text-turf" : state === "dots_review" ? "border-floodlight/40 bg-floodlight/10 text-floodlight" : "border-line bg-raised text-muted-text",
        )}>
          {good ? <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> : <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />}
          {label}
        </span>
        {length != null && width != null && length > 0 && width > 0 && (
          <span className="ms-2 text-sm text-muted-text">{c.pitch.size(round1(length), round1(width))}</span>
        )}
      </p>
      <p className="mt-2 text-sm leading-6 text-muted-text">{body}</p>
      {fix && <p className="mt-2 rounded-xl bg-raised px-3 py-2 text-sm" dir="auto">{c.pitch.fix(fix)}</p>}
      <button
        type="button"
        onClick={() => navigate(`/kit/s/${setup.id}?step=pitch`)}
        className={cn(
          "mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-full text-[15px] font-bold",
          good ? "border border-line bg-raised text-text" : "bg-floodlight text-void",
        )}
        data-testid="button-mark-pitch"
      >
        <Target className="h-4 w-4" aria-hidden="true" />
        {state === "none" ? c.pitch.mark : c.pitch.redo}
      </button>
      <p className="mt-3 text-xs leading-5 text-muted-text">{c.pitch.rule}</p>
    </section>
  );
}
