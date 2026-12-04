import { useState } from "react";
import { Loader2, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ClipPlayer } from "@/components/clip-player/ClipPlayer";
import { useKitCopy } from "@/i18n/kit-strings";
import { useKitRecordingPlayback } from "@/lib/kits-api";
import { cn } from "@/lib/utils";
import { stopKitPlayerRowEvent } from "./kit-player-events";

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
  const c = useKitCopy();
  const [open, setOpen] = useState(false);
  const recording = useKitRecordingPlayback(recordingId, open);
  const videoUrl = recording.data?.videoUrl;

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
        {c.after.watchGame}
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
            canSave={false}
            onClose={() => setOpen(false)}
            onRequireAuth={() => undefined}
            onSave={async () => undefined}
          />
        )}

        <Dialog open={open && !videoUrl} onOpenChange={(next) => { if (!next) setOpen(false); }}>
          <DialogContent>
            <DialogHeader><DialogTitle>{c.after.watchGame}</DialogTitle></DialogHeader>
            {recording.isLoading ? (
              <p className="flex items-center gap-2 text-sm text-muted-text"><Loader2 className="h-4 w-4 animate-spin" />{c.after.watchLoading}</p>
            ) : (
              <p role="alert" className="text-sm text-muted-text">{c.after.watchError}</p>
            )}
            <Button type="button" variant="outline" data-testid={`button-close-kit-recording-${recordingId}`} onClick={() => setOpen(false)}>{c.back}</Button>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
