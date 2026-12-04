import { useState } from "react";
import { Cloud, HardDrive, Loader2, Radio, Video, Wifi, WifiOff } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { KitLivePreview } from "@/components/KitLivePreview";
import { useKitCopy } from "@/i18n/kit-strings";
import { useKitStatus, useKitWifi, type Kit } from "@/lib/kits-api";
import { CameraStateDot, cameraState, isActiveGame } from "./CameraCard";
import { CopyField, ErrorLine, inputCls } from "./ui";

/**
 * One camera, as a bottom sheet over the hub (`/kit?camera=<id>`): the live picture (Smaller / Full), what it is
 * doing (online, recording, SD card, Wi-Fi), the plain-words cloud-only note, and how to get it online on a phone
 * hotspot. Contract §5 "Camera page".
 */
export function CameraSheet({ kit, open, onOpenChange, onStart }: { kit: Kit | null; open: boolean; onOpenChange: (o: boolean) => void; onStart: (kit: Kit) => void }) {
  const c = useKitCopy();
  const ar = c.locale === "ar";
  return (
    <Sheet open={open && !!kit} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" closeLabel={c.sheet.close} dir={ar ? "rtl" : "ltr"}
        className="max-h-[92dvh] overflow-y-auto rounded-t-3xl border-line bg-void px-4 pb-10 pt-5 text-text" data-testid="camera-sheet">
        {kit && <SheetBody kit={kit} onStart={() => onStart(kit)} />}
      </SheetContent>
    </Sheet>
  );
}

function SheetBody({ kit, onStart }: { kit: Kit; onStart: () => void }) {
  const c = useKitCopy();
  const s = c.sheet;
  const status = useKitStatus(kit.id, 10_000);
  const st = status.data;
  const state = cameraState(kit, st, status.isLoading);
  const cloud = state === "cloud";
  const offline = state === "offline";
  const active = isActiveGame(kit);
  const connection = kit.connection ?? (st?.reason === "cloud" ? "cloud" : st?.link ? "link" : null);
  return (
    <div className="mx-auto w-full max-w-xl">
      <SheetHeader className="pe-12 text-start">
        <SheetTitle className="font-display text-2xl font-bold text-text"><bdi>{kit.name}</bdi></SheetTitle>
        <SheetDescription className="sr-only">{c.hub.details(kit.name)}</SheetDescription>
        <div><CameraStateDot state={state} /></div>
      </SheetHeader>

      {/* live */}
      <section className="mt-4" aria-label={s.live}>
        {offline
          ? <div className="flex items-center justify-center rounded-2xl border border-line bg-raised px-4 text-center text-sm text-muted-text" style={{ aspectRatio: "1536 / 432" }}><WifiOff className="me-2 h-4 w-4 shrink-0" aria-hidden="true" />{s.offlineTitle}</div>
          : state === "checking"
            ? <div className="flex items-center justify-center rounded-2xl border border-line bg-raised" style={{ aspectRatio: "1536 / 432" }} role="status"><Loader2 className="h-5 w-5 animate-spin text-muted-text" /></div>
            : <KitLivePreview kitId={kit.id} qualityToggle cloudOnly={cloud} label={`${s.live}: ${kit.name}`} />}
      </section>

      {cloud && (
        <div className="mt-4 rounded-2xl border border-sky-400/40 bg-sky-400/[0.06] p-4" role="note" data-testid="status-cloud-only">
          <p className="flex items-center gap-2 text-sm font-bold"><Cloud className="h-4 w-4 text-sky-300" aria-hidden="true" />{s.cloudTitle}</p>
          <p className="mt-1 text-xs leading-5 text-muted-text">{s.cloudBody}</p>
        </div>
      )}
      {offline && (
        <div className="mt-4 rounded-2xl border border-line bg-surface p-4" role="note">
          <p className="text-sm font-bold">{s.offlineTitle}</p>
          <p className="mt-1 text-xs leading-5 text-muted-text">{s.offlineBody}</p>
        </div>
      )}

      {!cloud && (
        <button type="button" onClick={onStart} className={active ? "mt-4 flex min-h-12 w-full items-center justify-center rounded-full border border-turf/50 bg-turf/10 text-base font-bold text-turf" : "mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-floodlight text-base font-bold text-void"} data-testid="button-sheet-start-game">
          {!active && <Video className="h-[18px] w-[18px]" aria-hidden="true" />}{active ? c.hub.openGame : c.hub.startGame}
        </button>
      )}

      {/* status */}
      <section className="mt-6" aria-labelledby="cam-status">
        <h3 id="cam-status" className="mb-2 text-sm font-bold">{s.status}</h3>
        <dl className="grid grid-cols-2 gap-2">
          <Fact icon={<Radio className="h-3.5 w-3.5" />} label={s.recording} value={st?.recording === true || kit.latest?.status === "recording" ? s.recordingNow : st?.recording === false ? s.notRecording : "—"} />
          <Fact icon={<HardDrive className="h-3.5 w-3.5" />} label={s.sd} value={st?.sd ? s.sdFree(Math.round(st.sd.freeGB), Math.round(st.sd.totalGB)) : "—"} />
          <Fact icon={st?.online ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />} label={s.wifi} value={st?.online ? (st.ssid ?? s.online) : cloud ? s.viaCloud : s.offline} hint={st?.signal != null ? s.signal(st.signal) : undefined} ltrValue={!!st?.ssid} />
          <Fact icon={<Cloud className="h-3.5 w-3.5" />} label={s.connection} value={connection === "link" ? s.viaLink : connection === "cloud" ? s.viaCloud : s.viaNone} />
        </dl>
        {st?.firmware && <p className="mt-2 text-xs text-muted-text">{s.software}: <bdi dir="ltr">{st.firmware}</bdi></p>}
      </section>

      {/* Wi-Fi help */}
      {!cloud && (
        <details className="group mt-6 rounded-2xl border border-line bg-surface" open={offline}>
          <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between px-4 text-sm font-bold [&::-webkit-details-marker]:hidden">
            {s.wifiTitle}<span className="text-muted-text transition-transform group-open:rotate-90 rtl:group-open:-rotate-90" aria-hidden="true">›</span>
          </summary>
          <div className="border-t border-line px-4 pb-4 pt-3">
            <ol className="list-decimal space-y-1.5 ps-5 text-sm leading-5">
              <li>{s.wifiStep1}</li>
              <li>{kit.wifiSsid ? s.wifiStep2Named(kit.wifiSsid) : s.wifiStep2}</li>
              <li>{kit.wifiPassword ? s.wifiStep3Pw(kit.wifiPassword) : s.wifiStep3}</li>
              <li>{s.wifiStep4}</li>
            </ol>
            {kit.wifiSsid && (
              <div className="mt-3 divide-y divide-line overflow-hidden rounded-xl border border-line bg-void">
                <CopyField label={s.ssid} value={kit.wifiSsid} />
                {kit.wifiPassword && <CopyField label={s.password} value={kit.wifiPassword} />}
              </div>
            )}
            <p className="mt-4 text-sm font-bold">{s.dataTitle}</p>
            <p className="mt-1 text-xs leading-5 text-muted-text">{s.dataBody}</p>
          </div>
        </details>
      )}

      {kit.role === "manage" && !cloud && st?.online && <OtherWifi kitId={kit.id} />}
    </div>
  );
}

function Fact({ icon, label, value, hint, ltrValue }: { icon: React.ReactNode; label: string; value: string; hint?: string; ltrValue?: boolean }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-3">
      <dt className="flex items-center gap-1.5 text-xs text-muted-text"><span aria-hidden="true">{icon}</span>{label}</dt>
      <dd className="mt-0.5 truncate text-[15px] font-bold" dir={ltrValue ? "ltr" : undefined}>{value}</dd>
      {hint && <dd className="text-xs text-muted-text">{hint}</dd>}
    </div>
  );
}

/** The home or pitch Wi-Fi: sent to the camera while it is online (managers only, as in the console). */
function OtherWifi({ kitId }: { kitId: number }) {
  const s = useKitCopy().sheet;
  const wifi = useKitWifi(kitId);
  const [ssid, setSsid] = useState("");
  const [password, setPassword] = useState("");
  return (
    <details className="group mt-3 rounded-2xl border border-line bg-surface">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between px-4 text-sm font-bold [&::-webkit-details-marker]:hidden">
        {s.otherWifi}<span className="text-muted-text transition-transform group-open:rotate-90 rtl:group-open:-rotate-90" aria-hidden="true">›</span>
      </summary>
      <form className="space-y-3 border-t border-line px-4 pb-4 pt-3" onSubmit={(e) => { e.preventDefault(); wifi.mutate({ ssid: ssid.trim(), password }); }}>
        <p className="text-xs leading-5 text-muted-text">{s.otherWifiHint}</p>
        <label className="block text-sm font-semibold">{s.ssid}
          <input value={ssid} onChange={(e) => setSsid(e.target.value)} maxLength={32} required dir="auto" autoComplete="off" className={`${inputCls} mt-1`} />
        </label>
        <label className="block text-sm font-semibold">{s.password}
          <input value={password} onChange={(e) => setPassword(e.target.value)} maxLength={64} type="password" autoComplete="new-password" className={`${inputCls} mt-1`} />
        </label>
        <ErrorLine error={wifi.error} />
        {wifi.isSuccess && <p className="text-sm text-turf" role="status">{s.sent}</p>}
        <button type="submit" disabled={wifi.isPending || !ssid.trim()} className="flex min-h-11 w-full items-center justify-center gap-2 rounded-full border border-line bg-raised text-sm font-semibold disabled:opacity-40">
          {wifi.isPending && <Loader2 className="h-4 w-4 animate-spin" />}{s.send}
        </button>
      </form>
    </details>
  );
}
