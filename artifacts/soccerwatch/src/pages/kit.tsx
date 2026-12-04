import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams, useSearch } from "wouter";
import { Camera, Loader2, Plus } from "lucide-react";
import { useForm } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { GamesLibrary } from "@/components/kit-games";
import { AddCamera } from "@/components/kit-setup/AddCamera";
import { CameraCard, isActiveGame } from "@/components/kit-setup/CameraCard";
import { CameraSheet } from "@/components/kit-setup/CameraSheet";
import { withoutToken } from "@/components/kit-setup/claim-code";
import { MarkPitch } from "@/components/kit-setup/MarkPitch";
import { defaultSize } from "@/components/kit-setup/pitch-geometry";
import { AfterStep, RecordingStep, SessionStep, StartGame, ViewStep } from "@/components/kit-setup/GameFlow";
import { Back, ErrorLine, Page, Title, ammanToday, cardIdle, cardSelected } from "@/components/kit-setup/ui";
import { useToast } from "@/hooks/use-toast";
import { useKitCopy } from "@/i18n/kit-strings";
import { useAuth } from "@/lib/auth";
import { authPathWithReturn } from "@/lib/find-nav";
import { cn } from "@/lib/utils";
import {
  localFileUrl,
  localRecordings,
  useConnectKit,
  useKitAccess,
  useKits,
  useKitSetup,
  type Kit,
  type KitSetup,
  type LocalRecording,
} from "@/lib/kits-api";

/**
 * Replay Cameras (contract §5). The game is the noun (P7).
 *
 *   /kit                 My cameras (live dot, thumbnail, Start a game) + Games + Add a camera
 *   /kit?k=<token>       the sticker's link: claims the camera, then opens it
 *   /kit?camera=<id>     one camera, as a sheet: live Smaller/Full, status, Wi-Fi help
 *   /kit?start=<id>      Start a game on that camera: where + mast height
 *   /kit/s/:id           one game: View (live + Mark the pitch) → Game (Analyse) → Recording → After (GameView)
 *   /kit/s/:id/watch     Watch on the pitch, straight off the camera's card (kits with a relay)
 */

// ─── /kit ────────────────────────────────────────────────────────────────────

export function KitHub() {
  const c = useKitCopy();
  const h = c.hub;
  const ar = c.locale === "ar";
  const [location, setLocation] = useLocation();
  const search = useSearch();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const token = params.get("k");
  const cameraParam = Number(params.get("camera")) || null;
  const startParam = Number(params.get("start")) || null;
  const { user, isGuest, isLoading: authLoading } = useAuth();
  const signedIn = !!user && !isGuest;
  const access = useKitAccess(signedIn);
  const enabled = access.data?.enabled === true;
  const kits = useKits(signedIn && enabled);
  const [claimed, setClaimed] = useState<Kit | null>(null);
  const { toast } = useToast();
  const list = kits.data?.kits ?? [];
  const byId = (id: number | null) => (id == null ? null : list.find((k) => k.id === id) ?? (claimed?.id === id ? claimed : null));
  const sheetKit = byId(cameraParam);
  const startKit = byId(startParam);

  const go = (q: string, replace = false) => setLocation(`/kit${q}`, { replace });
  const startOn = (kit: Kit) => {
    if (isActiveGame(kit)) setLocation(`/kit/s/${kit.latest!.id}`);
    else go(`?start=${kit.id}`);
  };
  const onClaimed = (kit: Kit) => {
    setClaimed(kit);
    toast({ title: c.add.added(kit.name) });
    const rest = withoutToken(search);
    const q = new URLSearchParams(rest.slice(1));
    q.set("camera", String(kit.id));
    go(`?${q.toString()}`, true);
  };

  // A game already running on the camera opens that game instead of a second one.
  useEffect(() => {
    if (startKit && isActiveGame(startKit)) setLocation(`/kit/s/${startKit.latest!.id}`, { replace: true });
  }, [startKit, setLocation]);

  if (authLoading || (signedIn && access.isLoading)) return <Page ar={ar}><Loader2 className="mx-auto mt-16 h-6 w-6 animate-spin text-muted-text" aria-label={h.checking} /></Page>;

  if (!user || isGuest) {
    const back = `${location}${search ? `?${search}` : ""}`;
    return (
      <Page ar={ar}>
        <Back label={c.back} href="/home" />
        <Title title={h.title} sub={h.sub} />
        <section className="mt-6 rounded-3xl border border-line bg-surface p-5 text-center" data-testid="kit-signed-out">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-raised text-turf"><Camera className="h-6 w-6" aria-hidden="true" /></span>
          <h2 className="mt-3 text-lg font-bold">{h.signInTitle}</h2>
          <p className="mt-1 text-sm leading-5 text-muted-text">{isGuest ? h.guest : h.signInBody}</p>
          <div className="mt-5 flex flex-col gap-2">
            <button type="button" onClick={() => setLocation(authPathWithReturn("sign-up", back))} className="flex min-h-12 w-full items-center justify-center rounded-full bg-floodlight text-base font-bold text-void" data-testid="button-kit-sign-up">{h.signUp}</button>
            {!isGuest && <button type="button" onClick={() => setLocation(authPathWithReturn("sign-in", back))} className="flex min-h-12 w-full items-center justify-center rounded-full border border-line bg-raised text-[15px] font-semibold" data-testid="button-kit-sign-in">{h.signIn}</button>}
          </div>
        </section>
      </Page>
    );
  }

  if (startParam && startKit && !isActiveGame(startKit)) return <StartGame kit={startKit} onBack={() => go("")} />;

  const manageableAcademies = access.data?.manageableAcademies ?? [];
  const hasCameras = list.length > 0;
  return (
    <Page ar={ar}>
      <Back label={c.back} />
      <Title title={h.title} sub={h.sub} />

      <section className="mt-6" aria-labelledby="my-cameras">
        <h2 id="my-cameras" className="mb-2 text-sm font-bold">{h.title}</h2>
        {enabled && kits.isLoading ? (
          <div className="h-24 animate-pulse rounded-2xl bg-raised" />
        ) : hasCameras ? (
          <ul className="flex flex-col gap-2">
            {list.map((kit) => <CameraCard key={kit.id} kit={kit} onOpen={() => go(`?camera=${kit.id}`)} onStart={() => startOn(kit)} />)}
          </ul>
        ) : (
          <div className="rounded-2xl border border-line bg-surface p-4" data-testid="kit-no-cameras">
            <p className="text-sm font-bold">{h.none}</p>
            <p className="mt-1 text-xs leading-5 text-muted-text">{h.noneBody}</p>
          </div>
        )}
        <ErrorLine error={kits.error} />
      </section>

      {hasCameras && (
        <section className="mt-8" aria-labelledby="my-games">
          <h2 id="my-games" className="mb-2 text-sm font-bold">{h.games}</h2>
          <GamesLibrary />
        </section>
      )}

      <AddCamera autoToken={token} canClaim={signedIn} onClaimed={onClaimed} />

      {manageableAcademies.length > 0 && <AcademyConnect academies={manageableAcademies} onConnected={(kit) => go(`?camera=${kit.id}`)} />}

      <CameraSheet kit={sheetKit} open={cameraParam != null} onOpenChange={(o) => { if (!o) go(""); }} onStart={startOn} />
    </Page>
  );
}

// ─── An academy connects a Reolink camera it set up in the Reolink app (unchanged from v1) ──

type ConnectCameraValues = { name: string; uid: string; password: string; user: string };

function AcademyConnect({ academies, onConnected }: { academies: Array<{ id: number; name: string }>; onConnected: (kit: Kit) => void }) {
  const c = useKitCopy();
  const connectCamera = useConnectKit();
  const connectForm = useForm<ConnectCameraValues>({ defaultValues: { name: "", uid: "", password: "", user: "admin" } });
  const [open, setOpen] = useState(false);
  const [academyId, setAcademyId] = useState("");

  useEffect(() => {
    if (academies.some((academy) => String(academy.id) === academyId)) return;
    setAcademyId(academies[0] ? String(academies[0].id) : "");
  }, [academyId, academies]);

  const submit = connectForm.handleSubmit((values) => {
    if (!academyId) return;
    connectCamera.mutate({
      academyId: Number(academyId),
      name: values.name.trim(),
      uid: values.uid.trim(),
      password: values.password,
      user: values.user.trim() || "admin",
    }, {
      onSuccess: ({ kit }) => {
        connectForm.reset();
        setOpen(false);
        onConnected(kit);
      },
    });
  });

  return (
    <section className="mt-4 overflow-hidden rounded-2xl border border-line bg-surface" aria-label={c.hub.academyCameras}>
      <button
        type="button"
        onClick={() => {
          if (open) { connectForm.reset(); connectCamera.reset(); }
          setOpen((o) => !o);
        }}
        className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-start"
        aria-expanded={open}
        data-testid="button-toggle-connect-camera"
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-raised text-turf"><Plus className="h-5 w-5" aria-hidden="true" /></span>
        <span className="min-w-0">
          <span className="block text-sm font-bold">{c.main.connectNew}</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-text">{c.main.connectNewHint}</span>
        </span>
      </button>
      {open && (
        <Form {...connectForm}>
          <form onSubmit={submit} className="space-y-3 border-t border-line p-4">
            {academies.length > 1 && (
              <div className="space-y-1.5">
                <label htmlFor="connect-camera-academy" className="text-sm font-medium">{c.main.academy}</label>
                <select id="connect-camera-academy" value={academyId} onChange={(event) => setAcademyId(event.target.value)}
                  className="min-h-11 w-full rounded-xl border border-line bg-void px-3 text-sm text-text outline-none focus:border-turf" data-testid="select-connect-camera-academy">
                  {academies.map((academy) => <option key={academy.id} value={academy.id}>{academy.name}</option>)}
                </select>
              </div>
            )}
            <FormField control={connectForm.control} name="name" rules={{ required: c.main.required }} render={({ field }) => (
              <FormItem className="space-y-1.5">
                <FormLabel>{c.console.connectForm.name}</FormLabel>
                <FormControl><Input {...field} data-testid="input-connect-camera-name" maxLength={40} placeholder={c.console.connectForm.namePlaceholder} /></FormControl>
                <FormMessage data-testid="status-connect-camera-name-error" />
              </FormItem>
            )} />
            <FormField control={connectForm.control} name="uid"
              rules={{ required: c.main.required, validate: (value) => /^[A-Z0-9]{12,24}$/.test(value.replace(/[\s-]/g, "").toUpperCase()) || c.console.connectForm.uidHint }}
              render={({ field }) => (
                <FormItem className="space-y-1.5">
                  <FormLabel>{c.console.connectForm.uid}</FormLabel>
                  <FormControl>
                    <Input {...field} data-testid="input-connect-camera-uid" maxLength={30} dir="ltr" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
                      className="font-mono tracking-wider" placeholder="9527000XXXXXXXXX" onChange={(event) => field.onChange(event.target.value.toUpperCase())} />
                  </FormControl>
                  <FormDescription className="text-xs leading-5 text-muted-text">{c.console.connectForm.uidHint}</FormDescription>
                  <FormMessage data-testid="status-connect-camera-uid-error" />
                </FormItem>
              )} />
            <FormField control={connectForm.control} name="password" rules={{ required: c.main.required }} render={({ field }) => (
              <FormItem className="space-y-1.5">
                <FormLabel>{c.console.connectForm.password}</FormLabel>
                <FormControl><Input {...field} data-testid="input-connect-camera-password" type="password" autoComplete="new-password" maxLength={64} /></FormControl>
                <FormDescription className="text-xs leading-5 text-muted-text">{c.console.connectForm.passwordHint}</FormDescription>
                <FormMessage data-testid="status-connect-camera-password-error" />
              </FormItem>
            )} />
            <details className="text-xs text-muted-text">
              <summary className="min-h-11 cursor-pointer select-none py-3" data-testid="summary-connect-camera-options">{c.console.connectForm.more}</summary>
              <FormField control={connectForm.control} name="user" rules={{ maxLength: { value: 32, message: c.console.connectForm.more } }} render={({ field }) => (
                <FormItem className="mt-2 space-y-1.5">
                  <FormLabel>{c.console.connectForm.user}</FormLabel>
                  <FormControl><Input {...field} data-testid="input-connect-camera-user" maxLength={32} dir="ltr" /></FormControl>
                  <FormMessage data-testid="status-connect-camera-user-error" />
                </FormItem>
              )} />
            </details>
            <ErrorLine error={connectCamera.error} />
            <Button type="submit" disabled={!academyId || connectCamera.isPending || connectForm.formState.isSubmitting}
              className="min-h-11 w-full rounded-full bg-floodlight font-bold text-void hover:bg-floodlight/90" data-testid="button-connect-camera">
              {connectCamera.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
              {c.console.connectForm.connect}
            </Button>
          </form>
        </Form>
      )}
    </section>
  );
}

// ─── /kit/s/:id ──────────────────────────────────────────────────────────────

export function KitSetupPage() {
  const c = useKitCopy();
  const ar = c.locale === "ar";
  const params = useParams<{ id: string }>();
  const id = Number(params.id) || null;
  const q = useKitSetup(id, true);
  const setup = q.data?.setup;
  const [, setLocation] = useLocation();
  const query = new URLSearchParams(useSearch());
  const step = query.get("step");
  const frameAt = Math.max(0, Number(query.get("t")) || 0);

  if (q.isLoading) return <Page ar={ar}><Loader2 className="mx-auto mt-16 h-6 w-6 animate-spin text-muted-text" /></Page>;
  if (q.isError || !setup) return <Page ar={ar}><Back label={c.game.backToCameras} href="/kit" /><ErrorLine error={q.error ?? c.errors.generic} /></Page>;
  // GameView's "Mark the pitch" (any state): on a frame of the game once its footage is ready, else on the live still.
  if (step === "pitch") return <PitchPage setup={setup} frameAt={frameAt} onClose={() => setLocation(`/kit/s/${setup.id}`)} />;
  if (setup.status === "setting_up" && !setup.viewConfirmedAt) return <ViewStep setup={setup} />;
  if (setup.status === "setting_up") return <SessionStep setup={setup} />;
  if (setup.status === "recording" && !setup.stoppedAt) return <RecordingStep setup={setup} />;
  return <AfterStep setup={setup} />;
}

/** `/kit/s/:id?step=pitch[&t=<s>]`: Mark the pitch for this game, from GameView or after the whistle. */
function PitchPage({ setup, frameAt, onClose }: { setup: KitSetup; frameAt: number; onClose: () => void }) {
  const c = useKitCopy();
  const ar = c.locale === "ar";
  const footageReady = setup.recordingId != null || !!setup.videoId || !!setup.footage?.videoId;
  const source = footageReady ? "game" : "live";
  // Without a time from GameView, a frame a minute in: the players are on, the light is the game's.
  const t = frameAt || (footageReady ? 60 : 0);
  const size = defaultSize({ lengthM: setup.pitchMarks?.lengthM ?? setup.knownLengthM, widthM: setup.pitchMarks?.widthM ?? setup.knownWidthM, placeSize: setup.placeSize, mastHeightM: setup.pitchMarks?.mastHeightM ?? setup.mastHeightM });
  return (
    <Page ar={ar}>
      <Back label={c.back} onClick={onClose} />
      <Title title={c.pitch.title} sub={c.pitch.intro} />
      <MarkPitch key={`${source}-${t}`} kitId={setup.kitId} setupId={setup.id} source={source} frameAt={t} initialSize={size} saved={setup.pitchMarks ?? null} onClose={onClose} />
    </Page>
  );
}

// ─── /kit/s/:id/watch ────────────────────────────────────────────────────────

export function KitWatchPage() {
  const c = useKitCopy();
  const ar = c.locale === "ar";
  const params = useParams<{ id: string }>();
  const id = Number(params.id) || null;
  const q = useKitSetup(id);
  const localUrl = q.data?.setup.localUrl ?? null;
  const [list, setList] = useState<{ state: "loading" | "ok" | "error"; items: LocalRecording[] }>({ state: "loading", items: [] });
  const [picked, setPicked] = useState<LocalRecording | null>(null);
  const [quality, setQuality] = useState<"sub" | "main">("sub");
  const [videoError, setVideoError] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!localUrl) return;
    let alive = true;
    setList({ state: "loading", items: [] });
    localRecordings(localUrl, ammanToday())
      .then((items) => { if (!alive) return; setList({ state: "ok", items }); setPicked(items[items.length - 1] ?? null); })
      .catch(() => alive && setList({ state: "error", items: [] }));
    return () => { alive = false; };
  }, [localUrl]);

  const file = picked ? (quality === "main" ? picked.main ?? picked.sub : picked.sub ?? picked.main) : null;
  const src = useMemo(() => (localUrl && file ? localFileUrl(localUrl, file.name) : null), [localUrl, file]);
  useEffect(() => { setVideoError(false); }, [src]);

  return (
    <Page ar={ar}>
      <Back label={c.back} href={id ? `/kit/s/${id}` : "/kit"} />
      <Title title={c.watch.title} sub={c.watch.sub} />
      {q.data && !localUrl ? <p className="mt-5 rounded-2xl border border-line bg-surface p-4 text-sm text-muted-text">{c.watch.noRelay}</p> : <>
        <div className="mt-5 grid grid-cols-2 gap-2">
          {(["sub", "main"] as const).map((k) => (
            <button key={k} type="button" aria-pressed={quality === k} onClick={() => setQuality(k)} className={cn("min-h-12 rounded-xl border px-3 text-start", quality === k ? "border-turf bg-turf/15" : "border-line bg-surface")}>
              <span className={cn("block text-sm font-bold", quality === k && "text-turf")}>{k === "sub" ? c.watch.low : c.watch.high}</span>
              <span className="block text-xs text-muted-text">{k === "sub" ? c.watch.lowHint : c.watch.highHint}</span>
            </button>
          ))}
        </div>
        <div className="mt-3 overflow-hidden rounded-2xl border border-line bg-black" style={{ aspectRatio: "32 / 9" }}>
          {src && <video ref={videoRef} key={src} src={src} controls playsInline preload="metadata" className="h-full w-full" onError={() => setVideoError(true)} />}
        </div>
        {videoError && <p className="mt-2 text-xs text-[#FF5A3C]">{quality === "main" ? c.watch.noHigh : c.watch.cantReach}</p>}
        {list.state === "loading" && <p className="mt-3 flex items-center gap-2 text-sm text-muted-text"><Loader2 className="h-4 w-4 animate-spin" />{c.watch.loading}</p>}
        {list.state === "error" && <div className="mt-3 rounded-2xl border border-line bg-surface p-4 text-sm text-muted-text"><p>{c.watch.cantReach}</p><p className="mt-1 text-xs">{c.watch.allow}</p></div>}
        {list.state === "ok" && list.items.length === 0 && <p className="mt-3 rounded-2xl border border-line bg-surface p-4 text-sm text-muted-text">{c.watch.none}</p>}
        {list.items.length > 0 && (
          <div className="mt-4 flex flex-col gap-2">
            {[...list.items].reverse().map((r) => (
              <button key={`${r.start}-${r.end}`} type="button" onClick={() => setPicked(r)} className={cn("flex min-h-12 items-center justify-between rounded-2xl border px-4 py-3 text-start", picked === r ? cardSelected : cardIdle)}>
                <span className="font-mono text-sm font-bold" dir="ltr">{r.start.slice(11, 16)}–{r.end.slice(11, 16)}</span>
                <span className="text-xs text-muted-text">{Math.round(((quality === "main" ? r.main?.size : r.sub?.size) ?? 0) / 1_000_000)} MB</span>
              </button>
            ))}
          </div>
        )}
      </>}
    </Page>
  );
}

/** Kept for anything that still imports the old name. */
export const KitSetupStart = KitHub;

export default KitHub;
