import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Video } from "lucide-react";
import { getListUserClipsQueryKey, useCreateUserClip } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ClipPlayer } from "@/components/clip-player/ClipPlayer";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { useAuth } from "@/lib/auth";
import { useGameRecording } from "@/lib/kit-games-api";
import { cn } from "@/lib/utils";
import { stopKitPlayerRowEvent } from "./kit-player-events";

/**
 * "Watch the game" for a kit recording, opening the shared ClipPlayer full screen. Used where a
 * game is a row in a list (the console's Cameras page); the game page itself (components/kit-games
 * GameView) plays inline. Signed-in players can save clips from it, like any other recording.
 */
export function KitRecordingPlayerButton({
  recordingId,
  videoId,
  title,
  academyId,
  compact = false,
}: {
  recordingId: number;
  videoId: string | null;
  title: string;
  academyId?: number | null;
  compact?: boolean;
}) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const qc = useQueryClient();
  const { user, isGuest } = useAuth();
  const createClip = useCreateUserClip();
  const [open, setOpen] = useState(false);
  const recording = useGameRecording(open ? recordingId : null);
  const videoUrl = recording.data?.videoUrl;
  const canSave = Boolean(user) && !isGuest && Boolean(videoId);

  return (
    <>
      <Button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        className={cn(
          compact
            ? "min-h-9 rounded-lg border border-line bg-raised px-2.5 text-xs font-semibold text-text hover:bg-raised/80"
            : "min-h-12 w-full rounded-xl bg-floodlight font-bold text-void hover:bg-floodlight/90",
        )}
        data-testid={`button-watch-kit-recording-${recordingId}`}
      >
        <Video className="me-2 h-4 w-4" aria-hidden="true" />
        {c.player.watch}
      </Button>

      <div
        className="contents"
        data-testid={`kit-recording-player-layer-${recordingId}`}
        onClick={stopKitPlayerRowEvent}
        onPointerDown={stopKitPlayerRowEvent}
      >
        {open && videoUrl && (
          <ClipPlayer
            src={videoUrl}
            title={recording.data?.fieldName ? `${recording.data.fieldName} · ${title}` : title}
            source={{ kind: "bunny", videoId: videoId ?? String(recordingId) }}
            fieldId={recording.data?.fieldId}
            academyId={academyId ?? undefined}
            layout="overlay"
            canSave={canSave}
            onClose={() => setOpen(false)}
            onRequireAuth={() => toast({ title: c.clips.guest, duration: 3000 })}
            onSave={async (draft) => {
              if (!videoId) return;
              await createClip.mutateAsync({
                data: {
                  videoId,
                  recordingId,
                  title: draft.title,
                  startTime: draft.startTime,
                  endTime: draft.endTime,
                  cropPath: draft.cropPath,
                  visibility: "private",
                  aspectRatio: draft.aspectRatio,
                  academyId: academyId ?? undefined,
                },
              });
              void qc.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
            }}
          />
        )}

        <Dialog open={open && !videoUrl} onOpenChange={(next) => { if (!next) setOpen(false); }}>
          <DialogContent dir={c.locale === "ar" ? "rtl" : "ltr"}>
            <DialogHeader><DialogTitle>{c.player.watch}</DialogTitle></DialogHeader>
            {recording.isLoading ? (
              <p className="flex items-center gap-2 text-sm text-muted-text"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{c.player.loading}</p>
            ) : (
              <p role="alert" className="text-sm text-muted-text">{c.player.error}</p>
            )}
            <Button type="button" variant="outline" data-testid={`button-close-kit-recording-${recordingId}`} onClick={() => setOpen(false)}>{c.back}</Button>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
