import { useEffect, useMemo, useRef, useState } from "react";
import Hls from "hls.js";
import { Loader2, RefreshCw, Video } from "lucide-react";
import { useKitCopy } from "@/i18n/kit-strings";
import { cn } from "@/lib/utils";
import { kitPreviewState, kitPreviewUrl, startKitPreview, type KitPreview, type KitPreviewStream } from "@/lib/kits-api";
import { behindLive, browserPlayMode, withStream } from "@/components/kit-setup/live";

/**
 * A portable camera's live picture, from anywhere. Replay-link cameras come through vps1's link relay (MediaMTX HLS
 * fMP4): "Smaller" = the 1536×432 H.264 sub stream, every browser; "Full" = the main stream, H.265, offered only
 * where this browser can play it (contract P3). Cloud-only cameras come through Reolink's cloud, sub only.
 * Starting takes 10–40 s; the player's playlist refreshes keep it running and vps1 stops it after the last viewer.
 *
 * With `qualityToggle` off (the field console) it behaves as before: the sub stream, no picker.
 */
export type KitPreviewOutcome = "connecting" | "playing" | "failed" | "password";

type Props = {
  kitId: number;
  className?: string;
  onOutcome?: (o: KitPreviewOutcome) => void;
  /** Show Smaller / Full and the data each uses. */
  qualityToggle?: boolean;
  /** Reolink-cloud camera: sub stream only. */
  cloudOnly?: boolean;
  /** Accessible name for the video. */
  label?: string;
};

export function KitLivePreview({ kitId, className, onOutcome, qualityToggle = false, cloudOnly = false, label }: Props) {
  const c = useKitCopy();
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const canFull = useMemo(() => qualityToggle && !cloudOnly && browserPlayMode("main") != null, [qualityToggle, cloudOnly]);
  const [stream, setStream] = useState<KitPreviewStream>("sub");
  const [info, setInfo] = useState<KitPreview>({ state: "starting", via: null, message: null });
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [behind, setBehind] = useState<number | null>(null);

  // 1. Ask vps1 to start it, then wait for "ready".
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setInfo({ state: "starting", via: null, message: null });
    setPlaying(false);
    setBehind(null);
    const started = Date.now();
    const known: readonly string[] = ["starting", "ready", "failed", "stopped", "unsupported"];
    const poll = (p: Promise<KitPreview>) => p.then((raw) => {
      if (!alive) return;
      // vps1 can also answer "offline" or "error": anything this view doesn't know is a failure the person can retry.
      const s: KitPreview = known.includes(raw.state)
        ? raw
        : { ...raw, state: "failed", reason: raw.reason ?? ((raw.state as string) === "offline" ? "offline" : "relay") };
      setInfo(s);
      if (s.state === "starting" || (s.state === "stopped" && Date.now() - started < 5_000)) {
        if (Date.now() - started > 120_000) { setInfo({ ...s, state: "failed" }); return; }
        timer = setTimeout(() => poll(kitPreviewState(kitId, stream)), 2_000);
      }
    }).catch(() => alive && setInfo({ state: "failed", via: null, message: null }));
    poll(startKitPreview(kitId, stream));
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [kitId, attempt, stream]);

  // 2. Play it.
  useEffect(() => {
    const video = videoRef.current;
    if (info.state !== "ready" || !video) return;
    const url = kitPreviewUrl(kitId, stream);
    let hls: Hls | null = null;
    const onPlaying = () => setPlaying(true);
    const onNativeError = () => setInfo((s) => ({ ...s, state: "failed" }));
    video.addEventListener("playing", onPlaying);
    const mode = browserPlayMode(stream);
    if (mode !== "native" && Hls.isSupported()) {
      hls = new Hls({
        liveSyncDurationCount: 2,
        manifestLoadingMaxRetry: 6,
        levelLoadingMaxRetry: 6,
        fragLoadingMaxRetry: 6,
        // MediaMTX's child playlists and segments are relative: keep `stream` on every request to the proxy.
        xhrSetup: (xhr, reqUrl) => { xhr.open("GET", withStream(reqUrl, stream), true); xhr.withCredentials = true; },
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { hls?.recoverMediaError(); return; }
        setInfo((s) => ({ ...s, state: "failed" }));
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      hlsRef.current = hls;
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      // Safari's own HLS: a playlist or segment it can't load shows as the video's error, not hls.js's.
      video.addEventListener("error", onNativeError);
      video.src = url;
    } else {
      setInfo((s) => ({ ...s, state: "failed" }));
    }
    void video.play().catch(() => undefined);
    return () => {
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("error", onNativeError);
      hls?.destroy();
      hlsRef.current = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [info.state, kitId, stream]);

  // 3. How far behind real life the picture is (the relay stamps each segment with its wall clock).
  useEffect(() => {
    if (!playing) return;
    const tick = () => {
      const video = videoRef.current;
      if (!video) return;
      let at: number | null = hlsRef.current?.playingDate?.getTime() ?? null;
      const v = video as HTMLVideoElement & { getStartDate?: () => Date };
      if (at == null && typeof v.getStartDate === "function") {
        const d = v.getStartDate().getTime();
        if (Number.isFinite(d) && d > 0) at = d + video.currentTime * 1000;
      }
      setBehind(behindLive(at, Date.now()));
    };
    tick();
    const t = setInterval(tick, 2_000);
    return () => clearInterval(t);
  }, [playing]);

  const failedNow = info.state === "failed" || info.state === "stopped" || info.state === "unsupported";
  // The stable code (vps1 `reason`); older vps1 builds sent the code as the message itself.
  const why = info.reason ?? info.message;
  const outcome: KitPreviewOutcome = info.state === "ready" && playing ? "playing" : failedNow ? (why === "password" ? "password" : "failed") : "connecting";
  useEffect(() => { onOutcome?.(outcome); }, [outcome, onOutcome]);

  const p = c.preview;
  const s = c.sheet;
  const waiting = info.state === "starting" || (info.state === "ready" && !playing);
  const failed = info.state === "failed" || info.state === "stopped";
  const caption = qualityToggle
    ? (stream === "main" ? s.fullHint : s.smallerHint)
    : info.via === "cloud" ? p.viaCloud : p.lowQuality;
  return (
    <div className={className}>
      {qualityToggle && (
        <div role="group" aria-label={s.quality} className="mb-2 grid grid-cols-2 gap-1 rounded-full border border-line bg-surface p-1">
          {(["sub", "main"] as const).map((q) => {
            const on = stream === q;
            const disabled = q === "main" && !canFull;
            return (
              <button key={q} type="button" aria-pressed={on} disabled={disabled} onClick={() => setStream(q)}
                className={cn("min-h-11 rounded-full text-sm font-semibold transition-colors disabled:opacity-40", on ? "bg-turf text-void" : "text-text")}
                data-testid={`button-live-${q}`}>
                {q === "sub" ? s.smaller : s.full}
              </button>
            );
          })}
        </div>
      )}
      <div className="relative overflow-hidden rounded-2xl border border-line bg-black" style={{ aspectRatio: "1536 / 432" }}>
        <video ref={videoRef} muted playsInline autoPlay aria-label={label} className="h-full w-full object-contain" />
        {waiting && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-raised/80 px-4 text-center text-xs text-muted-text" role="status">
            <Loader2 className="h-5 w-5 animate-spin" />
            {info.via === "cloud" ? p.connectingCloud : p.connecting}
          </div>
        )}
        {(failed || info.state === "unsupported") && (
          <div className="absolute inset-0 flex items-center justify-center bg-raised px-4 text-center text-xs text-muted-text" role="alert">
            <Video className="me-2 h-4 w-4 shrink-0" />{info.state === "unsupported" ? p.unsupported : why === "password" ? p.badPassword : why === "offline" ? p.cloudOffline : p.failed}
          </div>
        )}
        {info.state === "ready" && playing && (
          <span className="absolute end-2 top-1.5 rounded-full bg-[#FF5A3C] px-2 py-0.5 text-[10px] font-bold text-white">LIVE</span>
        )}
      </div>
      <div className="mt-1.5 flex min-h-6 items-center justify-between gap-2 text-[11px] text-muted-text">
        <span>{caption}</span>
        {playing && behind != null && <span className="shrink-0 font-mono" aria-live="polite"><bdi>{s.behind(behind)}</bdi></span>}
        {failed && (
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="inline-flex min-h-11 items-center gap-1 px-2 font-semibold text-text">
            <RefreshCw className="h-3.5 w-3.5" />{p.retry}
          </button>
        )}
      </div>
      {qualityToggle && !cloudOnly && !canFull && <p className="mt-1 text-[11px] leading-4 text-muted-text">{s.fullNotHere}</p>}
    </div>
  );
}
