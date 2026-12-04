import { useState } from "react";
import { ChevronRight, Cloud, Video } from "lucide-react";
import { useKitCopy } from "@/i18n/kit-strings";
import { kitStillUrl, useKitStatus, type Kit, type KitStatus } from "@/lib/kits-api";
import { StatusDot } from "./ui";

/** What one camera is doing right now, in one word (contract §5 hub: online dot). */
export type CameraState = "checking" | "recording" | "online" | "offline" | "cloud";

export function cameraState(kit: Kit, status: KitStatus | undefined, loading: boolean): CameraState {
  if (kit.latest?.status === "recording" || status?.recording === true) return "recording";
  if (kit.connection === "cloud" || status?.reason === "cloud") return "cloud";
  if (loading && !status) return "checking";
  return status?.online ? "online" : "offline";
}

export function isActiveGame(kit: Kit): boolean {
  return !!kit.latest && (kit.latest.status === "setting_up" || kit.latest.status === "recording");
}

export function CameraStateDot({ state }: { state: CameraState }) {
  const h = useKitCopy().hub;
  const map = { checking: ["wait", h.checking], recording: ["rec", h.recording], online: ["on", h.online], offline: ["off", h.offline], cloud: ["cloud", h.liveOnly] } as const;
  const [s, label] = map[state];
  return <StatusDot state={s} label={label} />;
}

/** My cameras: one row per camera. Tapping it opens the camera sheet; the button starts (or reopens) the game. */
export function CameraCard({ kit, onOpen, onStart }: { kit: Kit; onOpen: () => void; onStart: () => void }) {
  const c = useKitCopy();
  const h = c.hub;
  const status = useKitStatus(kit.id, 30_000);
  const state = cameraState(kit, status.data, status.isLoading);
  const [bust] = useState(() => Date.now());
  const [thumbOk, setThumbOk] = useState(true);
  const showThumb = thumbOk && (state === "online" || state === "recording") && kit.connection !== "cloud";
  const active = isActiveGame(kit);
  return (
    <li className="overflow-hidden rounded-2xl border border-line bg-surface" data-testid={`camera-${kit.id}`}>
      <button type="button" onClick={onOpen} aria-label={h.details(kit.name)} className="flex w-full items-center gap-3 p-3 text-start">
        <span className="relative flex h-[52px] w-[92px] shrink-0 items-center justify-center overflow-hidden rounded-xl bg-raised text-turf">
          {showThumb
            ? <img src={kitStillUrl(kit.id, "sub", bust)} alt="" loading="lazy" onError={() => setThumbOk(false)} className="h-full w-full object-cover" />
            : state === "cloud" ? <Cloud className="h-5 w-5" aria-hidden="true" /> : <Video className="h-5 w-5" aria-hidden="true" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-bold"><bdi>{kit.name}</bdi></span>
          <span className="mt-1 block"><CameraStateDot state={state} /></span>
          {state === "cloud" && <span className="mt-0.5 block text-xs leading-4 text-muted-text">{h.liveOnlyHint}</span>}
          {state === "offline" && <span className="mt-0.5 block text-xs leading-4 text-muted-text">{h.offlineHint}</span>}
        </span>
        <ChevronRight className="h-5 w-5 shrink-0 text-muted-text rtl:rotate-180" aria-hidden="true" />
      </button>
      {state !== "cloud" && (
        <div className="border-t border-line p-2">
          <button type="button" onClick={onStart}
            className={active ? "flex min-h-11 w-full items-center justify-center rounded-full border border-turf/50 bg-turf/10 text-sm font-bold text-turf" : "flex min-h-11 w-full items-center justify-center rounded-full bg-floodlight text-sm font-bold text-void"}
            data-testid={`button-start-game-${kit.id}`}>
            {active ? h.openGame : h.startGame}
          </button>
        </div>
      )}
    </li>
  );
}
