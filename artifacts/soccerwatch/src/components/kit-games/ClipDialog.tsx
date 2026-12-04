import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Scissors } from "lucide-react";
import { getListUserClipsQueryKey, useCreateUserClip } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { computeFollowBallPath } from "@/lib/follow-ball-compute";
import {
  clipCropPath,
  clipWindowAround,
  clipWindowToFractions,
  formatClock,
  nudgeClip,
  setClipEnd,
  type ClipView,
  type ClipWindow,
} from "@/lib/kit-games";
import type { BallPathPayload } from "@/lib/kit-games-api";
import { cn } from "@/lib/utils";

/**
 * Clip (replay-cam-veo D61): from 8 s before to 4 s after where you are, each end movable by a
 * second or set to "now", saved to My clips as the follow camera's view or the whole pitch.
 */
export function ClipDialog({ open, onOpenChange, playhead, getPlayhead, durationS, videoDurationS, videoId, recordingId, academyId, gameName, ballPath }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the video was when the dialog opened. */
  playhead: number;
  /** Where the video is now (for "Now"). */
  getPlayhead: () => number;
  durationS: number | null;
  /** The loaded video's real length in seconds: clips are saved as fractions of it. */
  videoDurationS: number | null;
  videoId: string;
  recordingId: number;
  academyId: number | null;
  gameName: string;
  ballPath: BallPathPayload | null;
}) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const qc = useQueryClient();
  const create = useCreateUserClip();
  const [win, setWin] = useState<ClipWindow>(() => clipWindowAround(playhead, durationS));
  const [name, setName] = useState("");
  const [view, setView] = useState<ClipView>(ballPath ? "follow" : "panorama");
  const [noDuration, setNoDuration] = useState(false);

  useEffect(() => {
    if (!open) return;
    setWin(clipWindowAround(playhead, durationS));
    setName("");
    setView(ballPath ? "follow" : "panorama");
    setNoDuration(false);
    create.reset();
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const save = async () => {
    // The platform stores a clip's ends as 0..1 fractions of the recording, never seconds.
    const fractions = clipWindowToFractions(win, videoDurationS);
    setNoDuration(!fractions);
    if (!fractions) return;
    let cameraPath = null;
    if (view === "follow" && ballPath) {
      const length = durationS ?? Math.max(win.to + 60, 0);
      cameraPath = await computeFollowBallPath(videoId, ballPath.samples, ballPath.cameraSpans ?? ballPath.gameSpans, length).catch(() => null);
    }
    const title = name.trim() || c.clips.defaultTitle(gameName, formatClock(win.from));
    try {
      await create.mutateAsync({
        data: {
          videoId,
          recordingId,
          title,
          startTime: fractions.startTime,
          endTime: fractions.endTime,
          cropPath: clipCropPath(view, win, cameraPath),
          visibility: "private",
          aspectRatio: "16:9",
          academyId: academyId ?? undefined,
        },
      });
      void qc.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
      toast({ title: c.clips.saved, duration: 3000 });
      onOpenChange(false);
    } catch {
      /* shown below */
    }
  };

  const row = (which: "from" | "to", label: string) => (
    <div className="flex items-center gap-2">
      <span className="w-10 shrink-0 text-sm font-semibold">{label}</span>
      <Button type="button" variant="outline" className="min-h-10 min-w-12 rounded-xl px-2" aria-label={c.clips.earlier(label)} onClick={() => setWin((w) => nudgeClip(w, which, -1, durationS))}>
        <span dir="ltr">−1s</span>
      </Button>
      <output className="min-w-16 flex-1 text-center font-mono text-lg font-bold" dir="ltr" aria-live="polite">{formatClock(win[which])}</output>
      <Button type="button" variant="outline" className="min-h-10 min-w-12 rounded-xl px-2" aria-label={c.clips.later(label)} onClick={() => setWin((w) => nudgeClip(w, which, 1, durationS))}>
        <span dir="ltr">+1s</span>
      </Button>
      <Button type="button" variant="ghost" className="min-h-10 rounded-xl px-2.5" aria-label={c.clips.setNow(label)} onClick={() => setWin((w) => setClipEnd(w, which, getPlayhead(), durationS))}>
        {c.clips.now}
      </Button>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir={c.locale === "ar" ? "rtl" : "ltr"} data-testid="kit-game-clip-dialog">
        <DialogHeader>
          <DialogTitle>{c.clips.newTitle}</DialogTitle>
          <DialogDescription>{c.clips.newHint}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {row("from", c.clips.from)}
          {row("to", c.clips.to)}
          <p className="text-xs text-muted-text">{c.clips.length(formatClock(win.to - win.from))}</p>
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-semibold">{c.clips.view}</legend>
          <div className="grid grid-cols-2 gap-2" role="radiogroup">
            {(["follow", "panorama"] as const).map((v) => {
              const disabled = v === "follow" && !ballPath;
              const on = view === v;
              return (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={disabled}
                  onClick={() => setView(v)}
                  className={cn("min-h-12 rounded-xl border px-3 py-2 text-start disabled:opacity-40", on ? "border-turf bg-turf/15" : "border-line bg-surface")}
                >
                  <span className={cn("block text-sm font-bold", on && "text-turf")}>{v === "follow" ? c.clips.viewFollow : c.clips.viewPanorama}</span>
                  <span className="block text-xs text-muted-text">{v === "follow" ? c.clips.viewFollowHint : c.clips.viewPanoramaHint}</span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <div>
          <label htmlFor={`clip-name-${recordingId}`} className="mb-1.5 block text-sm font-semibold">{c.clips.name}</label>
          <input
            id={`clip-name-${recordingId}`}
            value={name}
            maxLength={60}
            dir="auto"
            placeholder={c.clips.namePh}
            onChange={(e) => setName(e.target.value)}
            className="min-h-11 w-full rounded-xl border border-line bg-raised px-3 text-sm text-text placeholder:text-muted-text"
          />
        </div>

        {(create.isError || noDuration) && <p role="alert" className="text-sm text-[#FF5A3C]">{c.clips.saveFailed}</p>}
        <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" className="min-h-11 rounded-xl" onClick={() => onOpenChange(false)}>{c.cancel}</Button>
          <Button type="button" className="min-h-11 rounded-xl bg-floodlight font-bold text-void hover:bg-floodlight/90" disabled={create.isPending} onClick={() => void save()} data-testid="button-save-clip">
            {create.isPending ? <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Scissors className="me-2 h-4 w-4" aria-hidden="true" />}
            {c.save}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
