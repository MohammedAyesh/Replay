import { useEffect, useState } from "react";
import { AlertTriangle, Ban, Check, Clock, Download, Film, Loader2, Activity, CircleOff } from "lucide-react";
import type { AnalysisPhase, GamePhase } from "@/lib/kit-games";
import type { KitGamesStrings } from "@/i18n/kit-games-strings";
import { cn } from "@/lib/utils";

/** Amman wall-clock date and time of a game, in the viewer's language. */
export function formatGameWhen(iso: string | null | undefined, locale: "en" | "ar"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-JO" : "en-GB", {
    timeZone: "Asia/Amman",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

export function formatAmmanTime(iso: string | null | undefined, locale: "en" | "ar"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-JO" : "en-GB", { timeZone: "Asia/Amman", hour: "numeric", minute: "2-digit" }).format(d);
}

export function gameTitle(c: KitGamesStrings, g: { title: string | null; kind: string }): string {
  return g.title?.trim() || c.kinds[g.kind] || c.kinds.match;
}

const phaseTone: Record<GamePhase, string> = {
  not_started: "border-line bg-raised text-muted-text",
  recording: "border-live/40 bg-live/10 text-live",
  fetching: "border-floodlight/35 bg-floodlight/10 text-floodlight",
  preparing: "border-floodlight/35 bg-floodlight/10 text-floodlight",
  ready: "border-turf/40 bg-turf/10 text-turf",
  failed: "border-[#FF5A3C]/40 bg-[#FF5A3C]/10 text-[#FF5A3C]",
  cancelled: "border-line bg-raised text-muted-text",
};

export function PhaseIcon({ phase, className }: { phase: GamePhase; className?: string }) {
  const cls = cn("h-3.5 w-3.5 shrink-0", className);
  switch (phase) {
    case "recording": return <span className={cn("inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-live", className)} aria-hidden="true" />;
    case "fetching": return <Download className={cls} aria-hidden="true" />;
    case "preparing": return <Loader2 className={cn(cls, "animate-spin")} aria-hidden="true" />;
    case "ready": return <Film className={cls} aria-hidden="true" />;
    case "failed": return <AlertTriangle className={cls} aria-hidden="true" />;
    case "cancelled": return <Ban className={cls} aria-hidden="true" />;
    default: return <Clock className={cls} aria-hidden="true" />;
  }
}

export function PhaseChip({ phase, label, className }: { phase: GamePhase; label: string; className?: string }) {
  return (
    <span className={cn("inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold", phaseTone[phase], className)}>
      <PhaseIcon phase={phase} />
      {label}
    </span>
  );
}

const analysisTone: Record<AnalysisPhase, string> = {
  off: "border-line text-muted-text",
  waiting: "border-line text-muted-text",
  queued: "border-violet/40 text-violet",
  running: "border-violet/40 text-violet",
  done: "border-turf/40 text-turf",
  failed: "border-[#FF5A3C]/40 text-[#FF5A3C]",
};

export function AnalysisChip({ analysis, label, className }: { analysis: AnalysisPhase; label: string; className?: string }) {
  const icon = analysis === "done" ? <Check className="h-3.5 w-3.5" aria-hidden="true" />
    : analysis === "running" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      : analysis === "off" ? <CircleOff className="h-3.5 w-3.5" aria-hidden="true" />
        : analysis === "failed" ? <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          : <Activity className="h-3.5 w-3.5" aria-hidden="true" />;
  return (
    <span className={cn("inline-flex min-h-6 items-center gap-1.5 rounded-full border bg-transparent px-2.5 py-0.5 text-[11px] font-semibold", analysisTone[analysis], className)}>
      {icon}
      {label}
    </span>
  );
}

/** A thin bar; indeterminate (moving stripe) when the percentage is unknown. */
export function ProgressBar({ value, label, className }: { value: number | null; label: string; className?: string }) {
  const known = value != null && Number.isFinite(value);
  const pct = known ? Math.max(3, Math.min(100, Math.round(value))) : null;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct ?? undefined}
      className={cn("relative h-1.5 overflow-hidden rounded-full bg-raised", className)}
    >
      {pct != null
        ? <div className="h-full rounded-full bg-turf transition-[width] duration-500" style={{ width: `${pct}%` }} />
        : <div className="absolute inset-y-0 w-1/3 animate-pulse rounded-full bg-turf/70 [inset-inline-start:33%]" />}
    </div>
  );
}

/** A clock that ticks with each refetch and every 30 s, so "recording" turns into "getting the footage" on time. */
export function useNow(dataUpdatedAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setNow(Date.now()); }, [dataUpdatedAt]);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}
