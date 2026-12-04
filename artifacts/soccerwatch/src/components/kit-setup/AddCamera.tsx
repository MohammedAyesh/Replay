import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, QrCode, X } from "lucide-react";
import { useKitCopy } from "@/i18n/kit-strings";
import { ApiError, venueCall } from "@/lib/venue-api";
import { useClaimKit, type Kit } from "@/lib/kits-api";
import { parseClaimInput } from "./claim-code";
import { inputCls } from "./ui";

/**
 * Add a camera (replay-cam-veo add.js, cut down to what a buyer needs): scan the Replay sticker with the phone's
 * camera (BarcodeDetector), or type the code printed under it, then POST /kits/claim. The sticker link (`/kit?k=…`)
 * arrives as `autoToken` and is claimed straight away.
 */
type BarcodeDetectorLike = { detect: (source: CanvasImageSource) => Promise<Array<{ rawValue: string }>> };
type BarcodeDetectorCtor = new (opts: { formats: string[] }) => BarcodeDetectorLike;

type Problem = { kind: "claimed" } | { kind: "line"; text: string } | null;

export function AddCamera({ autoToken, onClaimed, canClaim }: { autoToken?: string | null; onClaimed: (kit: Kit) => void; canClaim: boolean }) {
  const c = useKitCopy();
  const a = c.add;
  const claim = useClaimKit();
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<Problem>(null);
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const autoDone = useRef<string | null>(null);
  const Detector = typeof window !== "undefined" ? (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector : undefined;
  const canScan = !!Detector && typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

  const submitToken = (token: string) => {
    setProblem(null);
    claim.mutate(token, {
      onSuccess: onClaimed,
      onError: async (err) => {
        const status = err instanceof ApiError ? err.status : 0;
        // 409 "academy": an academy's camera isn't claimed by a person; its staff open it through by-token below.
        if (status === 409 && err instanceof Error && err.message !== "academy") { setProblem({ kind: "claimed" }); return; }
        if (status === 404) { setProblem({ kind: "line", text: a.unknown }); return; }
        if (status === 429) { setProblem({ kind: "line", text: a.tooMany }); return; }
        // An academy camera opened from its sticker: it isn't claimed, it's already shared with the academy's staff.
        if (status === 403 || status === 400 || status === 405 || status === 409) {
          try {
            const r = await venueCall<{ kit: Kit }>(`/kits/by-token/${encodeURIComponent(token)}`);
            onClaimed(r.kit);
            return;
          } catch { /* fall through */ }
        }
        setProblem({ kind: "line", text: err instanceof Error && err.message ? err.message : c.errors.generic });
      },
    });
  };

  const handle = (raw: string) => {
    const parsed = parseClaimInput(raw);
    if (parsed.kind === "token") { submitToken(parsed.token); return true; }
    setProblem({ kind: "line", text: parsed.kind === "uid" ? a.reolinkUid : parsed.kind === "empty" ? a.empty : a.notACode });
    return parsed.kind === "uid";
  };

  // The sticker's own link: claim once, as soon as the person can.
  useEffect(() => {
    if (!autoToken || !canClaim || autoDone.current === autoToken) return;
    autoDone.current = autoToken;
    handle(`?k=${autoToken}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoToken, canClaim]);

  // The scanner: rear camera, one look every 300 ms, stops on the first Replay code (or a Reolink UID, to explain).
  useEffect(() => {
    if (!scanning || !Detector) return;
    let live = true;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      } catch {
        if (live) { setScanning(false); setScanNote(a.scanDenied); }
        return;
      }
      if (!live || !videoRef.current) { stream.getTracks().forEach((t) => t.stop()); return; }
      const video = videoRef.current;
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      const det = new Detector({ formats: ["qr_code"] });
      const look = async () => {
        if (!live) return;
        try {
          const codes = await det.detect(video);
          for (const code of codes) {
            const parsed = parseClaimInput(code.rawValue);
            if (parsed.kind === "token" || parsed.kind === "uid") {
              live = false;
              setScanning(false);
              handle(code.rawValue);
              return;
            }
          }
        } catch { /* not ready yet */ }
        timer = setTimeout(look, 300);
      };
      void look();
    })();
    return () => { live = false; if (timer) clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);

  const busy = claim.isPending;
  return (
    <section className="mt-4 rounded-3xl border border-line bg-surface p-4" aria-labelledby="add-camera-title" data-testid="add-camera">
      <h2 id="add-camera-title" className="text-base font-bold">{a.title}</h2>
      <p className="mt-1 text-sm leading-5 text-muted-text">{a.lead}</p>

      {busy && <p className="mt-3 flex items-center gap-2 text-sm font-semibold" role="status"><Loader2 className="h-4 w-4 animate-spin" />{a.adding}</p>}

      {problem?.kind === "claimed" && (
        <div className="mt-3 rounded-2xl border border-[#FF5A3C]/40 bg-[#FF5A3C]/[0.06] p-3" role="alert" data-testid="status-claimed-by-other">
          <p className="flex items-center gap-2 text-sm font-bold"><AlertTriangle className="h-4 w-4 text-[#FF5A3C]" aria-hidden="true" />{a.claimedTitle}</p>
          <p className="mt-1 text-xs leading-5 text-muted-text">{a.claimedBody}</p>
        </div>
      )}
      {problem?.kind === "line" && <p className="mt-3 text-sm text-red-400" role="alert">{problem.text}</p>}

      {canScan ? (
        scanning ? (
          <div className="mt-3">
            <div className="relative overflow-hidden rounded-2xl border border-line bg-black" style={{ aspectRatio: "4 / 3" }}>
              <video ref={videoRef} muted playsInline className="h-full w-full object-cover" aria-label={a.scanHint} />
              <div className="pointer-events-none absolute inset-[18%] rounded-2xl border-2 border-floodlight/80" aria-hidden="true" />
            </div>
            <p className="mt-2 text-xs text-muted-text" role="status">{a.scanHint}</p>
            <button type="button" onClick={() => setScanning(false)} className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-line bg-raised px-4 text-sm font-semibold">
              <X className="h-4 w-4" aria-hidden="true" />{a.stopScan}
            </button>
          </div>
        ) : (
          <button type="button" disabled={busy} onClick={() => { setProblem(null); setScanNote(null); setScanning(true); }}
            className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-floodlight text-base font-bold text-void disabled:opacity-40" data-testid="button-scan-sticker">
            <QrCode className="h-5 w-5" aria-hidden="true" />{a.scan}
          </button>
        )
      ) : (
        <p className="mt-3 text-xs leading-5 text-muted-text">{a.noScanner}</p>
      )}
      {scanNote && <p className="mt-2 text-xs text-red-400" role="alert">{scanNote}</p>}

      <form className="mt-4" onSubmit={(e) => { e.preventDefault(); handle(code); }}>
        <label htmlFor="sticker-code" className="text-sm font-semibold">{canScan ? a.orType : a.code}</label>
        <input id="sticker-code" value={code} onChange={(e) => setCode(e.target.value)} dir="ltr" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          aria-describedby="sticker-code-hint" maxLength={200} placeholder="a1b2 c3d4 e5f6 …"
          className={`${inputCls} mt-1.5 font-mono tracking-wider`} data-testid="input-sticker-code" />
        <p id="sticker-code-hint" className="mt-1 text-xs text-muted-text">{a.codeHint}</p>
        <button type="submit" disabled={busy || !code.trim()} className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-line bg-raised text-[15px] font-semibold disabled:opacity-40" data-testid="button-claim-code">
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{a.submit}
        </button>
      </form>
    </section>
  );
}
