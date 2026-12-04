import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Loader2, Minus, Plus, RefreshCw, Target, Trash2 } from "lucide-react";
import type { CameraSetupPolylines } from "@workspace/api-client-react";
import { PitchModelPolylineOverlay } from "@/components/camera-setup/FieldOverlay";
import { useKitCopy } from "@/i18n/kit-strings";
import { cn } from "@/lib/utils";
import { kitStillUrl, kitsApiBase, usePitchFit, type PitchMarks } from "@/lib/kits-api";
import {
  EXPECT_X,
  EXPECT_Y,
  MARK_ORDER,
  REQUIRED,
  ZOOMS,
  centreOn,
  clampView,
  cleanSize,
  cornersDone,
  dotRadius,
  fromPixelPoints,
  imageBox,
  isTap,
  nextMissing,
  panBy,
  scalePitchLines,
  shapeHint,
  stageToImage,
  toPixelPoints,
  zoomAbout,
  type CleanSize,
  type MarkKey,
  type Marks,
  type NormPoint,
  type Stage,
  type View,
} from "./pitch-geometry";
import { ErrorLine } from "./ui";

/**
 * Mark the pitch, Veo-style (contract P5; replay-cam-veo D55/D59): dot the four corners (far side first, then
 * the near corners, optionally the far end of the halfway line) on a full-size still. Zoom 1–5×, drag to pan, pinch on
 * touch; keyboard users move a cross with the arrows and press Enter. "Check the pitch" sends the dots with the size
 * and mast height; vps1 fits the camera's lens and answers pass / review / fail plus one fix.
 *
 * `source: "live"` uses a fresh still from the camera; `"game"` a frame of the game's recording at `frameAt` seconds.
 */
type Props = {
  kitId: number;
  setupId: number;
  source?: "live" | "game";
  frameAt?: number;
  /** Starting size (pitch and mast) and any dots saved before. */
  initialSize: CleanSize;
  saved?: PitchMarks | null;
  onSaved?: (marks: PitchMarks) => void;
  onClose?: () => void;
};

type Still = { state: "loading" } | { state: "ok"; url: string; width: number; height: number; mode?: "8k" | "4k" } | { state: "cloud" } | { state: "failed" };

export function MarkPitch({ kitId, setupId, source = "live", frameAt = 0, initialSize, saved, onSaved, onClose }: Props) {
  const c = useKitCopy();
  const p = c.pitch;
  const fit = usePitchFit(setupId);
  const [bust, setBust] = useState(() => Date.now());
  const [still, setStill] = useState<Still>({ state: "loading" });
  const [marks, setMarks] = useState<Marks>({});
  const [active, setActive] = useState<MarkKey>("farLeft");
  const [size, setSize] = useState({ lengthM: String(initialSize.lengthM), widthM: String(initialSize.widthM), mastHeightM: String(initialSize.mastHeightM) });
  const [sizeOpen, setSizeOpen] = useState(false);
  const [result, setResult] = useState<PitchMarks | null>(saved && saved.source === source ? saved : null);
  const [stageW, setStageW] = useState(0);
  const [view, setView] = useState<View>({ zoom: 3, cx: EXPECT_X.farLeft, cy: EXPECT_Y.farLeft });
  const [cursor, setCursor] = useState<NormPoint>({ x: EXPECT_X.farLeft, y: EXPECT_Y.farLeft });
  const [focused, setFocused] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const restoredSavedRef = useRef(false);

  // ── the still: full size first (a far corner is ~5× sharper), the sub stream as a fallback
  useEffect(() => {
    let alive = true;
    let url: string | null = null;
    setStill({ state: "loading" });
    (async () => {
      const urls = source === "game"
        ? [`${kitsApiBase}/kits/setups/${setupId}/still?t=${Math.max(0, Math.round(frameAt))}`]
        : [kitStillUrl(kitId, "main", bust), kitStillUrl(kitId, "sub", bust)];
      for (const u of urls) {
        try {
          const r = await fetch(u, { credentials: "include" });
          if (r.status === 409 && source === "live") { if (alive) setStill({ state: "cloud" }); return; }
          if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/")) continue;
          url = URL.createObjectURL(await r.blob());
          const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = () => resolve(null);
            img.src = url!;
          });
          if (!dims || !alive) { URL.revokeObjectURL(url); url = null; continue; }
          // A game frame says how the camera was recording (vps1's X-Recording-Mode, passed on by the API).
          const rec = (r.headers.get("x-recording-mode") ?? "").toLowerCase();
          const mode = rec === "8k" || rec === "4k" ? rec : undefined;
          setStill({ state: "ok", url, width: dims.w, height: dims.h, mode });
          return;
        } catch { /* try the next one */ }
      }
      if (alive) setStill({ state: "failed" });
    })();
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [kitId, setupId, source, frameAt, bust]);

  // Dots saved on this same picture size come back as they were: once, on the first picture. A retake
  // loads a new picture but must keep the dots the person has placed since.
  useEffect(() => {
    if (still.state !== "ok" || !saved || saved.source !== source || restoredSavedRef.current) return;
    restoredSavedRef.current = true;
    const back = fromPixelPoints(saved.points, saved.imageWidth, saved.imageHeight);
    setMarks(back);
    setActive(nextMissing(back) ?? "farLeft");
    setSize({ lengthM: String(saved.lengthM), widthM: String(saved.widthM), mastHeightM: String(saved.mastHeightM) });
  }, [still.state, saved, source]);

  // ── the stage follows its width; its height is a comfortable tapping area on a phone
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStageW(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [still.state]);
  const aspect = still.state === "ok" ? still.width / still.height : 32 / 9;
  const stageH = Math.round(Math.min(Math.max(stageW * 0.58, 200), 460));
  const stage: Stage = useMemo(() => ({ width: Math.max(1, stageW), height: stageH, aspect }), [stageW, stageH, aspect]);
  const v = useMemo(() => clampView(view, stage), [view, stage]);
  const box = imageBox(v, stage);

  const goTo = useCallback((k: MarkKey, m: Marks = marks) => {
    const target = m[k] ?? { x: EXPECT_X[k], y: EXPECT_Y[k] };
    setView((cur) => centreOn(cur, target, stage));
    setCursor(target);
  }, [marks, stage]);

  const place = (pt: NormPoint) => {
    const next: Marks = { ...marks, [active]: pt };
    setMarks(next);
    setResult(null);
    fit.reset();
    const following = nextMissing(next);
    if (following) { setActive(following); if (v.zoom > 1) goTo(following, next); }
  };

  // ── pointers: one finger drags, two pinch, a still tap places the dot
  const gesture = useRef<{ pts: Map<number, { x: number; y: number }>; moved: boolean; startView: View; startDist: number; startMid: { x: number; y: number }; downAt: { x: number; y: number } } | null>(null);
  const local = (e: React.PointerEvent) => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (still.state !== "ok" || fit.isPending) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const pt = local(e);
    const g = gesture.current ?? { pts: new Map(), moved: false, startView: v, startDist: 0, startMid: pt, downAt: pt };
    g.pts.set(e.pointerId, pt);
    if (g.pts.size === 1) { g.moved = false; g.downAt = pt; g.startView = v; }
    if (g.pts.size === 2) {
      const [a, b] = [...g.pts.values()];
      g.startDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      g.startMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      g.startView = v;
      g.moved = true;
    }
    gesture.current = g;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || !g.pts.has(e.pointerId)) return;
    const pt = local(e);
    const prev = g.pts.get(e.pointerId)!;
    g.pts.set(e.pointerId, pt);
    if (g.pts.size === 1) {
      if (!g.moved && !isTap(pt.x - g.downAt.x, pt.y - g.downAt.y)) g.moved = true;
      if (g.moved) setView((cur) => panBy(clampView(cur, stage), pt.x - prev.x, pt.y - prev.y, stage));
    } else if (g.pts.size === 2) {
      const [a, b] = [...g.pts.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const zoomed = zoomAbout(g.startView, g.startView.zoom * (dist / g.startDist), g.startMid.x, g.startMid.y, stage);
      setView(panBy(zoomed, mid.x - g.startMid.x, mid.y - g.startMid.y, stage));
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    const pt = g.pts.get(e.pointerId);
    g.pts.delete(e.pointerId);
    if (g.pts.size === 0) {
      if (!g.moved && pt && e.type === "pointerup") {
        const hit = stageToImage(pt.x, pt.y, v, stage);
        if (hit) place(hit);
      }
      gesture.current = null;
    }
  };

  // Ctrl/⌘ + wheel (and trackpad pinch) zooms; a plain wheel scrolls the page as usual.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      setView((cur) => zoomAbout(clampView(cur, stage), clampView(cur, stage).zoom * Math.exp(-e.deltaY * 0.004), e.clientX - r.left, e.clientY - r.top, stage));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [stage, still.state]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (still.state !== "ok") return;
    const step = (e.shiftKey ? 0.02 : 0.004) / v.zoom;
    const move = (dx: number, dy: number) => {
      e.preventDefault();
      const next = { x: Math.min(1, Math.max(0, cursor.x + dx)), y: Math.min(1, Math.max(0, cursor.y + dy * aspect)) };
      setCursor(next);
      setView((cur) => centreOn(cur, next, stage));
    };
    switch (e.key) {
      case "ArrowLeft": return move(-step, 0);
      case "ArrowRight": return move(step, 0);
      case "ArrowUp": return move(0, -step);
      case "ArrowDown": return move(0, step);
      case "Enter": case " ": e.preventDefault(); place(cursor); return;
      case "+": case "=": e.preventDefault(); setView((cur) => centreOn({ ...cur, zoom: Math.min(5, cur.zoom + 1) }, cursor, stage)); return;
      case "-": case "_": e.preventDefault(); setView((cur) => centreOn({ ...cur, zoom: Math.max(1, cur.zoom - 1) }, cursor, stage)); return;
    }
  };

  const setZoom = (z: number) => setView((cur) => {
    const cc = clampView(cur, stage);
    return zoomAbout(cc, z, stage.width / 2, stage.height / 2, stage);
  });

  // ── checking
  const sizeCheck = cleanSize(size);
  const ready = cornersDone(marks) && sizeCheck.ok && still.state === "ok";
  const hint = shapeHint(marks);
  const check = () => {
    if (!ready || still.state !== "ok" || !sizeCheck.ok) return;
    fit.mutate({
      points: toPixelPoints(marks, still.width, still.height),
      imageWidth: still.width,
      imageHeight: still.height,
      ...sizeCheck.size,
      source,
      ...(still.mode ? { mode: still.mode } : {}),
    }, {
      onSuccess: (m) => { setResult(m); if (m.verdict !== "fail") onSaved?.(m); },
    });
  };
  const removeActive = () => { const { [active]: _gone, ...rest } = marks; setMarks(rest); setResult(null); fit.reset(); };
  const startOver = () => { setMarks({}); setActive("farLeft"); setResult(null); fit.reset(); goTo("farLeft", {}); };

  const prompt = !cornersDone(marks) || !marks[active] ? p.tap(p.points[active]) : !result ? p.allDone : "";
  const imgW = still.state === "ok" ? still.width : 1;
  const imgH = still.state === "ok" ? still.height : 1;
  // The Duo 3 picture is a panorama: the pitch's straight lines come out curved. Only vps1's fit knows the
  // lens, so the outline is drawn from its lines (on this still's size) and never as straight lines between dots.
  const polylines = result
    ? (scalePitchLines(result.polylines, result.imageWidth, result.imageHeight, imgW, imgH) as CameraSetupPolylines | null)
    : null;
  const r = dotRadius(9, imgW, v, stage);

  return (
    <div className="mt-4" data-testid="mark-pitch">
      {/* size and mast height */}
      <div className="rounded-2xl border border-line bg-surface">
        <button type="button" onClick={() => setSizeOpen((o) => !o)} aria-expanded={sizeOpen} aria-controls="pitch-size"
          className="flex min-h-12 w-full items-center justify-between gap-3 px-4 text-start text-sm">
          <span className="font-semibold"><bdi>{sizeCheck.ok ? p.sizeSummary(sizeCheck.size.lengthM, sizeCheck.size.widthM, sizeCheck.size.mastHeightM) : p.sizeBad[sizeCheck.field]}</bdi></span>
          <span className="shrink-0 text-xs font-bold text-turf">{p.change}</span>
        </button>
        {sizeOpen && (
          <div id="pitch-size" className="border-t border-line px-4 pb-4 pt-3">
            <div className="grid grid-cols-3 gap-2">
              {(["lengthM", "widthM", "mastHeightM"] as const).map((k) => (
                <label key={k} className="flex flex-col gap-1 text-xs text-muted-text">
                  {k === "lengthM" ? p.length : k === "widthM" ? p.width : p.height}
                  <span className="flex items-center gap-1">
                    <input value={size[k]} inputMode="decimal" dir="ltr" onChange={(e) => { setSize((s) => ({ ...s, [k]: e.target.value.replace(/[^0-9.,]/g, "") })); setResult(null); }}
                      aria-invalid={!sizeCheck.ok && sizeCheck.field === k}
                      className={cn("min-h-11 w-full rounded-xl border bg-void px-2 text-center font-mono text-base font-bold text-text outline-none focus:border-turf", !sizeCheck.ok && sizeCheck.field === k ? "border-red-400" : "border-line")} />
                    <span>{p.unitM}</span>
                  </span>
                </label>
              ))}
            </div>
            <p className="mt-2 text-xs leading-5 text-muted-text">{!sizeCheck.ok ? <span className="text-red-400" role="alert">{p.sizeBad[sizeCheck.field]}</span> : p.sizeHint}</p>
          </div>
        )}
      </div>

      {/* what to tap next */}
      <div className="mt-3 flex items-center gap-3">
        <MiniPitch active={active} marks={marks} />
        <p className="min-w-0 flex-1 text-[15px] font-bold leading-6" aria-live="polite">{prompt}</p>
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={p.title}>
        {MARK_ORDER.map((k, i) => {
          const on = k === active;
          const done = !!marks[k];
          return (
            <button key={k} type="button" aria-pressed={on} onClick={() => { setActive(k); goTo(k); }}
              className={cn("inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold", on ? "border-floodlight bg-floodlight/15 text-text" : done ? "border-turf/50 bg-turf/10 text-text" : "border-line bg-surface text-muted-text")}
              data-testid={`chip-${k}`}>
              <span className={cn("flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px]", done ? "bg-turf text-void" : "bg-raised")} aria-hidden="true">{done ? <Check className="h-3 w-3" /> : i + 1}</span>
              <span className="first-letter:uppercase">{p.points[k]}</span>
              {k === "halfwayFar" && <span className="text-muted-text">· {p.optional}</span>}
            </button>
          );
        })}
      </div>

      {/* the picture */}
      <div
        ref={stageRef}
        dir="ltr"
        role="application"
        aria-label={`${p.stage} ${prompt}`}
        aria-describedby="pitch-keys"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="relative mt-3 select-none overflow-hidden rounded-2xl border border-line bg-black outline-none focus-visible:ring-2 focus-visible:ring-floodlight"
        style={{ height: stageH, touchAction: "none", cursor: still.state === "ok" ? "crosshair" : undefined }}
        data-testid="pitch-stage"
      >
        {still.state === "ok" && stageW > 0 && (
          <div className="absolute" style={{ left: box.left, top: box.top, width: box.width, height: box.height }}>
            <img src={still.url} alt="" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full object-fill" />
            <svg viewBox={`0 0 ${imgW} ${imgH}`} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
              {polylines && <PitchModelPolylineOverlay polylines={polylines} opacity={0.9} />}
              {MARK_ORDER.map((k, i) => {
                const m = marks[k];
                if (!m) return null;
                const cx = m.x * imgW, cy = m.y * imgH;
                const on = k === active;
                return (
                  <g key={k}>
                    <circle cx={cx} cy={cy} r={r * 1.9} fill="none" stroke={on ? "#d4ff4f" : "#ffffff"} strokeWidth={2.5} vectorEffect="non-scaling-stroke" />
                    <circle cx={cx} cy={cy} r={r * 0.35} fill={on ? "#d4ff4f" : "#ffffff"} />
                    <text x={cx} y={cy - r * 2.5} textAnchor="middle" fontSize={r * 2.2} fontWeight={700} fill={on ? "#d4ff4f" : "#ffffff"} stroke="#000" strokeWidth={r * 0.25} paintOrder="stroke">{i + 1}</text>
                  </g>
                );
              })}
              {focused && (
                <g>
                  <line x1={cursor.x * imgW - r * 3} y1={cursor.y * imgH} x2={cursor.x * imgW + r * 3} y2={cursor.y * imgH} stroke="#d4ff4f" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                  <line x1={cursor.x * imgW} y1={cursor.y * imgH - r * 3} x2={cursor.x * imgW} y2={cursor.y * imgH + r * 3} stroke="#d4ff4f" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                </g>
              )}
            </svg>
          </div>
        )}
        {still.state === "loading" && <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-text" role="status"><Loader2 className="h-5 w-5 animate-spin" />{p.loading}</div>}
        {(still.state === "failed" || still.state === "cloud") && <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-text" role="alert">{still.state === "cloud" ? p.cloudStill : p.noStill}</div>}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1" role="group" aria-label={p.zoomIn}>
          <button type="button" onClick={() => setZoom(v.zoom - 1)} disabled={v.zoom <= 1} aria-label={p.zoomOut} className="flex h-11 w-11 items-center justify-center rounded-full border border-line bg-surface disabled:opacity-40"><Minus className="h-4 w-4" /></button>
          {ZOOMS.map((z) => (
            <button key={z} type="button" onClick={() => setZoom(z)} aria-pressed={Math.round(v.zoom) === z} aria-label={p.zoomTo(z)}
              className={cn("h-11 min-w-11 rounded-full border px-2 font-mono text-xs font-bold", Math.round(v.zoom) === z ? "border-turf bg-turf/15 text-turf" : "border-line bg-surface")}>{z}×</button>
          ))}
          <button type="button" onClick={() => setZoom(v.zoom + 1)} disabled={v.zoom >= 5} aria-label={p.zoomIn} className="flex h-11 w-11 items-center justify-center rounded-full border border-line bg-surface disabled:opacity-40"><Plus className="h-4 w-4" /></button>
        </div>
        {source === "live" && (
          <button type="button" onClick={() => { setBust(Date.now()); setResult(null); }} className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs font-semibold">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{p.retake}
          </button>
        )}
      </div>
      <p className="mt-2 text-xs leading-5 text-muted-text">{p.dragHint} <span className="sm:hidden">{p.rotateHint}</span></p>
      <p id="pitch-keys" className="sr-only">{p.keysHint}</p>

      {/* the dots alone already show a problem */}
      {hint && !result && (
        <p className="mt-3 flex gap-2 rounded-2xl border border-amber-400/40 bg-amber-400/[0.07] p-3 text-sm leading-5" role="status">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />{p.hints[hint]}
        </p>
      )}

      {/* the verdict */}
      {fit.isPending && <p className="mt-3 flex items-center gap-2 text-sm text-muted-text" role="status"><Loader2 className="h-4 w-4 animate-spin" />{p.checking}</p>}
      {result && !fit.isPending && <Verdict marks={result} />}
      <ErrorLine error={fit.error ? (fit.error instanceof Error && fit.error.message ? fit.error : p.checkFailed) : null} />

      <div className="mt-4 flex flex-col gap-2">
        {result && result.verdict !== "fail" && onClose ? (
          <button type="button" onClick={onClose} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-floodlight text-base font-bold text-void" data-testid="button-pitch-done">
            <Check className="h-[18px] w-[18px]" />{p.done}
          </button>
        ) : (
          <button type="button" onClick={check} disabled={!ready || fit.isPending} aria-busy={fit.isPending || undefined}
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-floodlight text-base font-bold text-void disabled:opacity-40" data-testid="button-pitch-check">
            {fit.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Target className="h-[18px] w-[18px]" />}{result ? p.checkAgain : p.check}
          </button>
        )}
        {result && result.verdict !== "fail" && (
          <button type="button" onClick={check} disabled={!ready || fit.isPending} className="min-h-11 text-sm font-semibold text-muted-text underline-offset-4 hover:underline">{p.checkAgain}</button>
        )}
        <div className="flex gap-2">
          {marks[active] && (
            <button type="button" onClick={removeActive} disabled={fit.isPending} className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs font-semibold">
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{p.removeDot}
            </button>
          )}
          {Object.keys(marks).length > 0 && (
            <button type="button" onClick={startOver} disabled={fit.isPending} className="inline-flex min-h-11 flex-1 items-center justify-center rounded-full border border-line bg-surface px-3 text-xs font-semibold">{p.startOver}</button>
          )}
        </div>
      </div>
    </div>
  );
}

function Verdict({ marks }: { marks: PitchMarks }) {
  const c = useKitCopy();
  const p = c.pitch;
  const tone = marks.verdict === "pass" ? "good" : marks.verdict === "review" ? "warn" : "bad";
  return (
    <div className={cn("mt-3 rounded-2xl border p-4", tone === "good" ? "border-turf/50 bg-turf/[0.08]" : tone === "warn" ? "border-amber-400/50 bg-amber-400/[0.07]" : "border-[#FF5A3C]/50 bg-[#FF5A3C]/[0.06]")} role="status" data-testid="pitch-verdict">
      <p className="flex items-center gap-2 text-base font-bold">
        {tone === "good" ? <CheckCircle2 className="h-5 w-5 text-turf" aria-hidden="true" /> : <AlertTriangle className={cn("h-5 w-5", tone === "warn" ? "text-amber-300" : "text-[#FF5A3C]")} aria-hidden="true" />}
        {marks.verdict === "pass" ? p.pass : marks.verdict === "review" ? p.review : p.fail}
      </p>
      <p className="mt-1 text-sm text-muted-text">{marks.verdict === "pass" ? p.passBody : marks.verdict === "review" ? p.reviewBody : p.failBody}</p>
      {marks.fix && marks.verdict !== "pass" && <p className="mt-2 text-[15px] font-semibold leading-6"><bdi>{marks.fix}</bdi></p>}
      {marks.rmsPx != null && <p className="mt-2 text-xs text-muted-text"><bdi>{p.rms(Math.round(marks.rmsPx * 10) / 10)}</bdi></p>}
    </div>
  );
}

/** A little pitch as the camera sees it: far side narrow at the top, the next dot lit. Drawn the same in both languages. */
function MiniPitch({ active, marks }: { active: MarkKey; marks: Marks }) {
  const pos: Record<MarkKey, [number, number]> = { farLeft: [22, 8], farRight: [78, 8], nearRight: [97, 38], nearLeft: [3, 38], halfwayFar: [50, 8] };
  return (
    <svg viewBox="0 0 100 46" className="h-12 w-[104px] shrink-0" aria-hidden="true" direction="ltr">
      <polygon points="22,8 78,8 97,38 3,38" fill="rgba(47,216,196,.12)" stroke="#2fd8c4" strokeWidth="1.2" />
      <line x1="50" y1="8" x2="50" y2="38" stroke="#2fd8c4" strokeWidth="0.8" strokeDasharray="2 2" />
      <rect x="46" y="40" width="8" height="5" rx="1" fill="#8a93a6" />
      {(Object.keys(pos) as MarkKey[]).map((k) => (
        <circle key={k} cx={pos[k][0]} cy={pos[k][1]} r={k === active ? 4.4 : 2.8}
          fill={k === active ? "#d4ff4f" : marks[k] ? "#2fd8c4" : REQUIRED.includes(k) ? "#232c42" : "#1a2133"} stroke={k === active ? "#000" : "#8a93a6"} strokeWidth="0.6" />
      ))}
    </svg>
  );
}
