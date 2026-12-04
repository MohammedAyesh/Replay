import { useEffect, useState } from "react";
import { Link } from "wouter";
import { ArrowLeft, Check, Copy, Loader2, Minus, Plus } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { useKitCopy } from "@/i18n/kit-strings";
import { cn } from "@/lib/utils";

/**
 * The building blocks of the camera screens, in the app's own look (Book a recording): numbered steps,
 * turf-selected cards, floodlight pill buttons. Every target is at least 44 px.
 */

export const cardSelected = "border-turf bg-turf/10";
export const cardIdle = "border-line bg-surface";
export const inputCls = "min-h-11 w-full rounded-xl border border-line bg-surface px-3 text-sm text-text outline-none focus:border-turf focus-visible:ring-2 focus-visible:ring-turf/40";

export function Page({ ar, children }: { ar: boolean; children: React.ReactNode }) {
  return <div dir={ar ? "rtl" : "ltr"} className="min-h-0 flex-1 overflow-y-auto no-scrollbar px-4 pb-32 pt-3 text-text">{children}</div>;
}

export function Back({ label, href, onClick }: { label: string; href?: string; onClick?: () => void }) {
  const cls = "inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-muted-text hover:text-text";
  const body = <><ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />{label}</>;
  return onClick ? <button type="button" onClick={onClick} className={cls}>{body}</button> : <Link href={href ?? "/account"} className={cls}>{body}</Link>;
}

export function Title({ title, sub }: { title: string; sub?: string }) {
  return <>
    <h1 className="mt-3 font-display text-3xl font-bold">{title}</h1>
    {sub && <p className="mt-1 text-sm text-muted-text">{sub}</p>}
  </>;
}

export function Step({ n, label, children, id }: { n: number; label: string; children: React.ReactNode; id?: string }) {
  return (
    <section className="mt-6" aria-labelledby={id}>
      <p id={id} className="mb-2 flex items-center gap-2 text-sm font-bold">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-raised font-mono text-xs" aria-hidden="true">{n}</span>{label}
      </p>
      {children}
    </section>
  );
}

export function Info({ children, className }: { children: React.ReactNode; className?: string }) {
  return <section className={cn("mt-5 rounded-3xl border border-turf/25 p-4", className)} style={{ background: "radial-gradient(120% 120% at 100% 0%, rgba(47,216,196,.12), transparent 60%), #141B2C" }}>{children}</section>;
}

export function Primary({ children, disabled, onClick, busy, className, type = "button", testId }: { children: React.ReactNode; disabled?: boolean; onClick?: () => void; busy?: boolean; className?: string; type?: "button" | "submit"; testId?: string }) {
  return (
    <button type={type} disabled={disabled || busy} onClick={onClick} aria-busy={busy || undefined} data-testid={testId}
      className={cn("mt-6 flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-floodlight text-base font-bold text-void focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-floodlight/60 focus-visible:ring-offset-2 focus-visible:ring-offset-void disabled:opacity-40", className)}>
      {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{children}
    </button>
  );
}

export function Secondary({ children, onClick, className, disabled, testId }: { children: React.ReactNode; onClick?: () => void; className?: string; disabled?: boolean; testId?: string }) {
  return <button type="button" onClick={onClick} disabled={disabled} data-testid={testId} className={cn("flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-line bg-raised text-[15px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-turf/50 disabled:opacity-40", className)}>{children}</button>;
}

export function ErrorLine({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="mt-3 text-sm text-red-400" role="alert">{error instanceof Error ? error.message : String(error)}</p>;
}

export function Tile({ icon, label, value, hint, ltr = true }: { icon: React.ReactNode; label: string; value: string; hint?: string; ltr?: boolean }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-3">
      <span className="flex items-center gap-1.5 text-xs text-muted-text">{icon}{label}</span>
      <span className="mt-0.5 block truncate font-display text-[22px] font-bold rtl:text-right" dir={ltr ? "ltr" : undefined}>{value}</span>
      {hint && <span className="block truncate text-xs text-muted-text">{hint}</span>}
    </div>
  );
}

/** Online / offline / checking, always colour + shape + word. */
export function StatusDot({ state, label }: { state: "on" | "off" | "wait" | "rec" | "cloud"; label: string }) {
  const dot = state === "on" ? "bg-turf" : state === "rec" ? "bg-[#FF5A3C] animate-pulse" : state === "cloud" ? "bg-sky-400" : state === "wait" ? "bg-muted-text animate-pulse" : "border-2 border-muted-text bg-transparent";
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
      <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", dot)} aria-hidden="true" />
      <span className={state === "off" ? "text-muted-text" : "text-text"}>{label}</span>
    </span>
  );
}

export const round1 = (n: number) => Math.round(n * 10) / 10;

export function ammanTime(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Amman", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

export function ammanDay(iso: string, locale: "en" | "ar"): string {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB", { timeZone: "Asia/Amman", weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));
}

export function ammanToday(): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function HeightInput({ value, onChange, id }: { value: string; onChange: (v: string) => void; id?: string }) {
  const c = useKitCopy();
  const n = Number(value.replace(",", "."));
  const has = value.trim() !== "" && Number.isFinite(n);
  const nudge = (d: number) => onChange(String(Math.max(1, Math.min(20, round1(n + d)))));
  return (
    <div className="flex items-stretch gap-2" dir="ltr">
      <button type="button" aria-label="−0.1 m" disabled={!has} onClick={() => nudge(-0.1)} className="flex min-h-[52px] w-[52px] items-center justify-center rounded-xl border border-line bg-surface disabled:opacity-40"><Minus className="h-5 w-5" /></button>
      <label className="flex min-h-[52px] flex-1 items-center justify-center gap-1 rounded-xl border border-line bg-surface px-3 focus-within:border-turf">
        <input id={id} value={value} onChange={(e) => onChange(e.target.value.replace(/[^0-9.,]/g, ""))} inputMode="decimal" placeholder="—" aria-label={c.mast.height}
          className="w-20 bg-transparent text-center font-mono text-[22px] font-bold text-text outline-none placeholder:text-muted-text" data-testid="input-mast-height" />
        <span className="font-mono text-[22px] font-bold text-muted-text">m</span>
      </label>
      <button type="button" aria-label="+0.1 m" disabled={!has} onClick={() => nudge(0.1)} className="flex min-h-[52px] w-[52px] items-center justify-center rounded-xl border border-line bg-surface disabled:opacity-40"><Plus className="h-5 w-5" /></button>
    </div>
  );
}

export function Checklist({ n, title, items, onAll }: { n: number; title: string; items: string[]; onAll: (all: boolean) => void }) {
  const [done, setDone] = useState<boolean[]>(items.map(() => false));
  useEffect(() => { onAll(done.every(Boolean)); }, [done, onAll]);
  return (
    <Step n={n} label={title}>
      <div className="overflow-hidden rounded-2xl border border-line bg-surface">
        {items.map((item, i) => (
          <label key={item} className={cn("flex min-h-12 items-center justify-between gap-3 px-4 py-2.5 text-sm", i > 0 && "border-t border-line")}>
            <span className={done[i] ? "text-text" : "text-muted-text"}>{item}</span>
            <Switch checked={done[i]} onCheckedChange={(v) => setDone((d) => d.map((x, j) => (j === i ? v : x)))} aria-label={item} />
          </label>
        ))}
      </div>
    </Step>
  );
}

export function MastDiagram({ height, back, side }: { height: string; back: string; side: string }) {
  return (
    <div className="mt-4 flex justify-center rounded-2xl border border-line bg-surface pb-1 pt-2.5" aria-hidden="true" dir="ltr">
      <svg width="100%" viewBox="0 0 356 150" fill="none" strokeLinecap="round" style={{ maxWidth: 356 }}>
        <line x1="10" y1="128" x2="346" y2="128" stroke="#232c42" strokeWidth="2" />
        <rect x="80" y="126" width="266" height="4" rx="2" fill="#2fd8c4" opacity=".35" />
        <line x1="48" y1="128" x2="48" y2="30" stroke="#8a93a6" strokeWidth="3" />
        <line x1="38" y1="128" x2="58" y2="128" stroke="#8a93a6" strokeWidth="3" />
        <rect x="40" y="20" width="22" height="12" rx="3" fill="#d4ff4f" />
        <path d="M60 30 L346 112 M60 30 L84 126" stroke="#d4ff4f" strokeWidth="1.2" strokeDasharray="4 4" opacity=".6" />
        <line x1="24" y1="26" x2="24" y2="128" stroke="#d4ff4f" strokeWidth="1.5" />
        <line x1="19" y1="26" x2="29" y2="26" stroke="#d4ff4f" strokeWidth="1.5" />
        <line x1="19" y1="128" x2="29" y2="128" stroke="#d4ff4f" strokeWidth="1.5" />
        <text x="16" y="82" fill="#d4ff4f" fontFamily="ui-monospace,Menlo,monospace" fontSize="12" fontWeight="700" transform="rotate(-90 16 82)" textAnchor="middle">{height}</text>
        <line x1="48" y1="140" x2="80" y2="140" stroke="#8a93a6" strokeWidth="1" />
        <text x="64" y="149" fill="#8a93a6" fontFamily="Inter,sans-serif" fontSize="9" textAnchor="middle">{back}</text>
        <text x="212" y="146" fill="#8a93a6" fontFamily="Inter,sans-serif" fontSize="10" textAnchor="middle">{side}</text>
      </svg>
    </div>
  );
}

export function CopyField({ label, value }: { label: string; value: string }) {
  const c = useKitCopy();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="min-w-0"><span className="block text-xs text-muted-text">{label}</span><span className="block truncate font-mono text-base font-bold" dir="ltr">{value}</span></span>
      <button type="button" onClick={() => { void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}
        aria-label={`${c.connect.copy}: ${label}`}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-line bg-raised px-3 text-xs font-semibold">
        {copied ? <Check className="h-3.5 w-3.5 text-turf" /> : <Copy className="h-3.5 w-3.5" />}<span aria-live="polite">{copied ? c.connect.copied : c.connect.copy}</span>
      </button>
    </div>
  );
}

/** The game's place in View → Game → Recording → Watch. */
export function GameStepper({ at }: { at: "view" | "session" | "recording" | "after" }) {
  const c = useKitCopy();
  const order = ["view", "session", "recording", "after"] as const;
  const i = order.indexOf(at);
  return (
    <ol className="mt-3 flex items-center gap-1.5" aria-label={c.game.progress}>
      {order.map((k, j) => (
        <li key={k} aria-current={j === i ? "step" : undefined} className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={cn("h-1.5 rounded-full", j < i ? "bg-turf" : j === i ? "bg-floodlight" : "bg-raised")} aria-hidden="true" />
          <span className={cn("truncate text-[11px] font-semibold", j === i ? "text-text" : "text-muted-text")}>{c.game.steps[k]}</span>
        </li>
      ))}
    </ol>
  );
}
