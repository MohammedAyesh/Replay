import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { AlertTriangle, Check, CheckCircle2, MapPin, Plus, Ruler, Target, Trophy, Video, Wifi, WifiOff } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { KitLivePreview } from "@/components/KitLivePreview";
import { GameView } from "@/components/kit-games";
import { useKitCopy } from "@/i18n/kit-strings";
import { cn } from "@/lib/utils";
import {
  useCancelSetup,
  useCreateSetup,
  useKitPlaces,
  useKitStatus,
  usePatchSetup,
  useStartSetup,
  useStopSetup,
  type Kit,
  type KitPlace,
  type KitSetup,
  type KitSetupKind,
  type PitchMarks,
} from "@/lib/kits-api";
import { MarkPitch } from "./MarkPitch";
import { defaultSize } from "./pitch-geometry";
import {
  Back,
  ErrorLine,
  GameStepper,
  HeightInput,
  Info,
  MastDiagram,
  Page,
  Primary,
  Secondary,
  Step,
  Tile,
  Title,
  ammanTime,
  cardIdle,
  cardSelected,
  inputCls,
  round1,
} from "./ui";

/**
 * A game (contract P7: the set-up is the game), from "Start a game" to the whistle:
 *   Start a game (where + mast height)  →  /kit/s/:id  View (live + Mark the pitch) → Game (title, kind, length,
 *   Analyse) → Recording (timer, live, Stop) → After = <GameView setupId />.
 */

const SIZES = ["5", "6", "7", "8", "9", "11"];
const MINUTES = [60, 90, 120, 180];

// ─── Start a game: where, and how high the camera is ─────────────────────────

export function StartGame({ kit, onBack }: { kit: Kit; onBack: () => void }) {
  const c = useKitCopy();
  const g = c.game;
  const ar = c.locale === "ar";
  const [, setLocation] = useLocation();
  const places = useKitPlaces(kit.id);
  const create = useCreateSetup(kit.id);
  const pitches = places.data?.pitches ?? [];
  const [pitchId, setPitchId] = useState<number | null>(null);
  const [elsewhere, setElsewhere] = useState(false);
  const [placeName, setPlaceName] = useState("");
  const [placeSize, setPlaceSize] = useState("5");
  const [height, setHeight] = useState("");
  const somewhere = elsewhere || (!places.isLoading && pitches.length === 0);
  const heightN = Number(height.replace(",", "."));
  const heightOk = Number.isFinite(heightN) && heightN >= 1 && heightN <= 20;
  const placeOk = somewhere ? placeName.trim().length > 0 : pitchId != null;
  const submit = () => {
    create.mutate(somewhere
      ? { placeName: placeName.trim(), placeSize, mastHeightM: round1(heightN) }
      : { pitchId, mastHeightM: round1(heightN) },
    { onSuccess: (r) => setLocation(`/kit/s/${r.setup.id}`) });
  };
  return (
    <Page ar={ar}>
      <Back label={c.back} onClick={onBack} />
      <Title title={g.startTitle} sub={g.startSub} />
      <p className="mt-2 text-sm font-semibold text-muted-text"><bdi>{kit.name}</bdi></p>
      <Step n={1} label={g.where} id="start-where">
        <div className="flex flex-col gap-2">
          {places.isLoading && <div className="h-20 animate-pulse rounded-2xl bg-raised" />}
          {pitches.map((p) => <PlaceButton key={p.id} p={p} on={!elsewhere && pitchId === p.id} venue={places.data?.venueName ?? null} onClick={() => { setPitchId(p.id); setElsewhere(false); }} />)}
          {pitches.length > 0 && (
            <button type="button" aria-pressed={elsewhere} onClick={() => { setElsewhere(true); setPitchId(null); }} className={cn("flex items-center gap-3 rounded-2xl border p-3 text-start transition-colors", elsewhere ? cardSelected : cardIdle)}>
              <span className="flex h-12 w-16 shrink-0 items-center justify-center rounded-xl bg-raised text-turf"><Plus className="h-5 w-5" aria-hidden="true" /></span>
              <span className="min-w-0 flex-1"><span className="block text-sm font-bold">{c.place.elsewhere}</span><span className="block text-xs leading-5 text-muted-text">{c.place.elsewhereHint}</span></span>
            </button>
          )}
          {somewhere && (
            <div className="space-y-3 rounded-2xl border border-line bg-surface p-3">
              <label className="block text-sm font-semibold">{g.placeName}
                <input value={placeName} onChange={(e) => setPlaceName(e.target.value)} maxLength={80} placeholder={c.place.namePh} dir="auto" className={cn(inputCls, "mt-1.5 bg-void")} data-testid="input-place-name" />
              </label>
              <div role="radiogroup" aria-label={c.place.size}>
                <p className="mb-1.5 text-sm font-semibold">{c.place.size}</p>
                <div className="grid grid-cols-3 gap-2">
                  {SIZES.map((s) => (
                    <button key={s} type="button" role="radio" aria-checked={placeSize === s} onClick={() => setPlaceSize(s)}
                      className={cn("min-h-11 rounded-xl border text-sm font-semibold", placeSize === s ? "border-turf bg-turf/15 text-turf" : "border-line bg-void")}>{c.place.sizes(s)}</button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </Step>
      <Step n={2} label={g.heightTitle} id="start-height">
        <MastDiagram height={heightOk ? `${round1(heightN)} m` : "? m"} back={c.mast.back} side={c.mast.side} />
        <div className="mt-3"><HeightInput value={height} onChange={setHeight} /></div>
        <p className="mt-2 text-xs leading-5 text-muted-text">{c.mast.heightHint}</p>
      </Step>
      <ErrorLine error={create.error} />
      <Primary disabled={!heightOk || !placeOk} busy={create.isPending} onClick={submit} testId="button-start-game-next">{c.mast.next}</Primary>
    </Page>
  );
}

function PlaceButton({ p, on, venue, onClick }: { p: KitPlace; on: boolean; venue: string | null; onClick: () => void }) {
  const c = useKitCopy();
  const name = c.locale === "ar" ? p.nameAr || p.name : p.name;
  const line = p.measured
    ? c.place.measured(round1(p.measured.lengthM), round1(p.measured.widthM), p.measured.setups)
    : p.lengthM && p.widthM ? c.place.saved(p.lengthM, p.widthM) : c.place.notMeasured;
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={cn("flex items-center gap-3 rounded-2xl border p-3 text-start transition-colors", on ? cardSelected : cardIdle)}>
      <span className="flex h-12 w-16 shrink-0 items-center justify-center rounded-xl bg-raised text-turf"><Trophy className="h-5 w-5" aria-hidden="true" /></span>
      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-bold">{venue ? `${venue} · ${name}` : name}</span><span className="block truncate text-xs leading-5 text-muted-text">{line}</span></span>
      {on && <Check className="h-5 w-5 shrink-0 text-turf" aria-hidden="true" />}
    </button>
  );
}

// ─── View: the live picture, and Mark the pitch ──────────────────────────────

function setupSize(setup: KitSetup) {
  return defaultSize({ lengthM: setup.knownLengthM ?? setup.pitchMarks?.lengthM, widthM: setup.knownWidthM ?? setup.pitchMarks?.widthM, placeSize: setup.placeSize, mastHeightM: setup.pitchMarks?.mastHeightM ?? setup.mastHeightM });
}

export function ViewStep({ setup }: { setup: KitSetup }) {
  const c = useKitCopy();
  const g = c.game;
  const ar = c.locale === "ar";
  const [, setLocation] = useLocation();
  const [marking, setMarking] = useState(false);
  const status = useKitStatus(setup.kitId, true);
  const patch = usePatchSetup(setup.id);
  const cancel = useCancelSetup(setup.id);
  const cloud = status.data?.reason === "cloud";
  const marks = setup.pitchMarks ?? null;

  const saved = (m: PitchMarks) => {
    // The mast height typed while marking is the set-up's height too.
    if (Math.abs(m.mastHeightM - setup.mastHeightM) >= 0.05) patch.mutate({ mastHeightM: m.mastHeightM });
  };

  if (marking) {
    return (
      <Page ar={ar}>
        <Back label={c.back} onClick={() => setMarking(false)} />
        <Title title={c.pitch.title} sub={c.pitch.intro} />
        <MarkPitch kitId={setup.kitId} setupId={setup.id} source="live" initialSize={setupSize(setup)} saved={marks} onSaved={saved} onClose={() => setMarking(false)} />
      </Page>
    );
  }

  return (
    <Page ar={ar}>
      <Back label={c.back} onClick={() => cancel.mutate({}, { onSuccess: () => setLocation("/kit") })} />
      <GameStepper at="view" />
      <Title title={g.viewTitle} sub={g.viewSub} />
      <KitLivePreview kitId={setup.kitId} qualityToggle cloudOnly={cloud} className="mt-4" label={`${c.sheet.live}: ${setup.kitName ?? ""}`} />
      {cloud && <p className="mt-3 flex gap-2 rounded-2xl border border-sky-400/40 bg-sky-400/[0.06] p-3 text-xs leading-5 text-muted-text" role="note"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-sky-300" aria-hidden="true" />{g.cloudNoRecord}</p>}

      <section className="mt-5 rounded-2xl border border-line bg-surface p-4" aria-labelledby="mark-title" data-testid="card-mark-pitch">
        <div className="flex items-start gap-3">
          <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl", marks?.verdict === "pass" ? "bg-turf/15 text-turf" : marks ? "bg-amber-400/15 text-amber-300" : "bg-raised text-floodlight")}>
            {marks?.verdict === "pass" ? <CheckCircle2 className="h-5 w-5" aria-hidden="true" /> : <Target className="h-5 w-5" aria-hidden="true" />}
          </span>
          <span className="min-w-0 flex-1">
            <h2 id="mark-title" className="text-sm font-bold">{g.markTitle}</h2>
            <p className="text-xs leading-5 text-muted-text">{marks ? (marks.verdict === "pass" ? g.markPass : marks.verdict === "review" ? g.markReview : g.markFail) : g.markSub}</p>
            {marks?.fix && marks.verdict !== "pass" && <p className="mt-1 text-xs leading-5"><bdi>{marks.fix}</bdi></p>}
          </span>
        </div>
        <Secondary className="mt-3 min-h-11 text-sm" onClick={() => setMarking(true)} disabled={cloud} testId="button-open-mark-pitch">
          <Ruler className="h-4 w-4" aria-hidden="true" />{marks ? g.markAgain : g.markOpen}
        </Secondary>
        {!marks && <p className="mt-2 text-xs leading-5 text-muted-text">{g.markSkip}</p>}
      </section>

      <ErrorLine error={patch.error ?? cancel.error} />
      <Primary busy={patch.isPending} disabled={cloud} onClick={() => patch.mutate({ viewConfirmed: true })} testId="button-view-ok">{g.looksRight}</Primary>
    </Page>
  );
}

// ─── Game: title, kind, length, Analyse ──────────────────────────────────────

export function SessionStep({ setup }: { setup: KitSetup }) {
  const c = useKitCopy();
  const g = c.game;
  const ar = c.locale === "ar";
  const [kind, setKind] = useState<KitSetupKind>(setup.kind);
  const [title, setTitle] = useState(setup.title ?? "");
  const [minutes, setMinutes] = useState(90);
  const [analyse, setAnalyse] = useState(setup.analyse ?? true);
  const start = useStartSetup(setup.id);
  const patch = usePatchSetup(setup.id);
  const go = () => {
    const name = title.trim() || null;
    // Analyse is stored on the set-up (contract §3 PATCH); then the camera starts.
    patch.mutate({ analyse, kind, title: name }, { onSuccess: () => start.mutate({ minutes, kind, title: name }) });
  };
  return (
    <Page ar={ar}>
      <Back label={c.back} onClick={() => patch.mutate({ viewConfirmed: false })} />
      <GameStepper at="session" />
      <Title title={c.session.title} />
      <Step n={1} label={c.session.name} id="session-name">
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} placeholder={c.session.namePh} dir="auto" aria-labelledby="session-name" className={inputCls} data-testid="input-game-title" />
      </Step>
      <Step n={2} label={c.session.type} id="session-kind">
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby="session-kind">
          {(["match", "training", "session"] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => setKind(k)} className={cn("min-h-11 rounded-2xl border px-4 text-sm font-semibold", kind === k ? "border-turf bg-turf text-void" : "border-line bg-surface text-text")}>{c.session.kinds[k]}</button>
          ))}
        </div>
      </Step>
      <Step n={3} label={c.session.howLong} id="session-length">
        <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-labelledby="session-length">
          {MINUTES.map((m) => (
            <button key={m} type="button" role="radio" aria-checked={minutes === m} onClick={() => setMinutes(m)} className={cn("min-h-11 rounded-xl border text-sm font-semibold", minutes === m ? "border-turf bg-turf/15 text-turf" : "border-line bg-surface")}>{c.session.minutes(m)}</button>
          ))}
        </div>
      </Step>
      <label className={cn("mt-6 flex min-h-16 cursor-pointer items-center justify-between gap-3 rounded-2xl border px-4 py-3", analyse ? "border-turf/50 bg-turf/[0.06]" : "border-line bg-surface")} data-testid="toggle-analyse">
        <span className="min-w-0">
          <span className="block text-sm font-bold">{g.analyse}</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-text" aria-live="polite">{analyse ? g.analyseOn : g.analyseOff}</span>
        </span>
        <Switch checked={analyse} onCheckedChange={setAnalyse} aria-label={g.analyse} />
      </label>
      <ErrorLine error={patch.error ?? start.error} />
      <Primary busy={patch.isPending || start.isPending} onClick={go} testId="button-start-recording"><Video className="h-[18px] w-[18px]" aria-hidden="true" />{c.session.start}</Primary>
    </Page>
  );
}

// ─── Recording ───────────────────────────────────────────────────────────────

function useElapsed(startIso: string | null): string {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  if (!startIso) return "00:00:00";
  const s = Math.max(0, Math.floor((now - new Date(startIso).getTime()) / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, "0")).join(":");
}

export function RecordingStep({ setup }: { setup: KitSetup }) {
  const c = useKitCopy();
  const g = c.game;
  const ar = c.locale === "ar";
  const elapsed = useElapsed(setup.startedAt);
  const stop = useStopSetup(setup.id);
  const status = useKitStatus(setup.kitId, true);
  const [live, setLive] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const name = setup.title || c.session.kinds[setup.kind];
  const place = c.locale === "ar" ? setup.pitchNameAr || setup.pitchName : setup.pitchName;
  return (
    <Page ar={ar}>
      <Back label={g.backToCameras} href="/kit" />
      <GameStepper at="recording" />
      <Info>
        <div className="py-2 text-center">
          <span className="inline-flex rounded-full bg-[#FF5A3C] px-2.5 py-1 text-[11px] font-bold text-white">● {c.live.rec}</span>
          <p className="mt-3 font-mono text-[44px] font-bold leading-none tracking-wide" dir="ltr" role="timer" aria-live="off">{elapsed}</p>
          <p className="mt-2 text-sm text-muted-text"><bdi>{name}</bdi>{place ? <> · <bdi>{place}</bdi></> : null}</p>
          <p className="text-xs text-muted-text"><bdi>{setup.kitName}</bdi> · {c.live.stopsAt(ammanTime(setup.endsAt))}</p>
          <p className="mt-1 text-xs font-semibold text-muted-text">{setup.analyse === false ? g.notAnalysing : g.analysing}</p>
        </div>
      </Info>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Tile icon={<Ruler className="h-3.5 w-3.5" />} label={c.live.pitch} value={setup.pitchMarks ? `${setup.pitchMarks.lengthM} × ${setup.pitchMarks.widthM} m` : setup.knownLengthM && setup.knownWidthM ? `${setup.knownLengthM} × ${setup.knownWidthM} m` : "—"} hint={setup.pitchMarks?.verdict === "pass" ? g.markPass : c.live.measuringSoon} />
        <Tile icon={<MapPin className="h-3.5 w-3.5" />} label={c.live.camera} value={`${setup.mastHeightM} m`} hint={c.live.height(setup.mastHeightM)} />
        <Tile icon={status.data?.online ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />} label={c.sheet.wifi} value={status.data?.online ? (status.data.ssid ?? "✓") : "—"} hint={status.data?.sd ? c.sheet.sdFree(Math.round(status.data.sd.freeGB), Math.round(status.data.sd.totalGB)) : status.data?.battery != null ? c.connect.battery(status.data.battery) : ""} />
        <Tile icon={<Video className="h-3.5 w-3.5" />} label={c.live.footage} value={c.status.recording} ltr={false} hint={setup.footage?.message ?? ""} />
      </div>
      {live && <KitLivePreview kitId={setup.kitId} qualityToggle className="mt-3" label={`${c.sheet.live}: ${setup.kitName ?? ""}`} />}
      <Secondary className="mt-3" onClick={() => setLive((v) => !v)}><Video className="h-[18px] w-[18px]" aria-hidden="true" />{live ? c.sheet.stopLive : c.sheet.startLive}</Secondary>
      {setup.localUrl && <Link href={`/kit/s/${setup.id}/watch`} className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-line bg-raised text-[15px] font-semibold">{c.live.watch}</Link>}
      <ErrorLine error={stop.error} />
      <button type="button" disabled={stop.isPending} onClick={() => setConfirm(true)}
        className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-[#FF5A3C]/50 bg-raised text-[15px] font-semibold text-[#FF5A3C] disabled:opacity-40" data-testid="button-stop-recording">
        {c.live.stop}
      </button>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent dir={ar ? "rtl" : "ltr"} className="border-line bg-surface text-text">
          <AlertDialogHeader className="text-start">
            <AlertDialogTitle>{g.stopTitle}</AlertDialogTitle>
            <AlertDialogDescription className="text-muted-text">{c.live.stopConfirm}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2">
            <AlertDialogCancel className="min-h-11 rounded-full">{g.keepGoing}</AlertDialogCancel>
            <AlertDialogAction className="min-h-11 rounded-full bg-[#FF5A3C] text-white hover:bg-[#FF5A3C]/90" onClick={() => stop.mutate({})} data-testid="button-stop-confirm">{g.stopNow}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  );
}

// ─── After the whistle ───────────────────────────────────────────────────────

export function AfterStep({ setup }: { setup: KitSetup }) {
  const c = useKitCopy();
  const ar = c.locale === "ar";
  return (
    <Page ar={ar}>
      <Back label={c.game.backToCameras} href="/kit" />
      <GameStepper at="after" />
      <GameView setupId={setup.id} />
      {setup.localUrl && <Link href={`/kit/s/${setup.id}/watch`} className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-line bg-raised text-[15px] font-semibold">{c.live.watch}</Link>}
    </Page>
  );
}

