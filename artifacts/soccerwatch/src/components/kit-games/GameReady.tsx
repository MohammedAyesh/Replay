import { useCallback, useRef, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, RectangleHorizontal, Radar, Scissors, Share2, UserSearch } from "lucide-react";
import { getListUserClipsQueryKey, useCreateUserClip } from "@workspace/api-client-react";
import { ClipPlayer, type ClipSeekRequest } from "@/components/clip-player/ClipPlayer";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { useAuth } from "@/lib/auth";
import { gameDurationSeconds, pitchState, type AnalysisPhase } from "@/lib/kit-games";
import { followable, useBallPath, useGameRecording, type GameSetup } from "@/lib/kit-games-api";
import { AnalysisPanel } from "./AnalysisPanel";
import { ClipDialog } from "./ClipDialog";
import { GameClips } from "./GameClips";
import { PitchCard } from "./PitchCard";
import { ShareDialog } from "./ShareDialog";
import { gameTitle } from "./shared";

const tabTrigger = "min-h-10 flex-1 rounded-lg px-3 text-sm font-semibold text-muted-text data-[state=active]:bg-surface data-[state=active]:text-text";

/** A game whose footage is in: the player, then Clip / Share / Find me, then Analysis, Clips and Pitch. */
export function GameReady({ setup, role, videoId, recordingId, analysis, now }: {
  setup: GameSetup;
  role: "manage" | "use";
  videoId: string;
  recordingId: number;
  analysis: AnalysisPhase;
  now: number;
}) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const qc = useQueryClient();
  const { user, isGuest } = useAuth();
  const canClip = Boolean(user) && !isGuest;
  const recording = useGameRecording(recordingId);
  const ball = useBallPath(videoId, analysis === "done");
  const ballPath = followable(ball.data) ? ball.data : null;
  const createClip = useCreateUserClip();

  const playheadRef = useRef(0);
  const playerRef = useRef<HTMLDivElement>(null);
  const [seekRequest, setSeekRequest] = useState<ClipSeekRequest | null>(null);
  const [clipOpen, setClipOpen] = useState(false);
  const [clipAt, setClipAt] = useState(0);
  // The real video's length (from the player), not the planned game length: clips store fractions of it.
  const [videoDurationS, setVideoDurationS] = useState<number | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [tab, setTab] = useState("analysis");

  const title = gameTitle(c, setup);
  const durationS = gameDurationSeconds(setup, now);
  const pitch = pitchState({ pitchMarks: setup.pitchMarks, hasModel: setup.hasModel });
  const videoUrl = recording.data?.videoUrl ?? null;

  const onPlay = useCallback((seconds: number) => {
    setSeekRequest((prev) => ({ seconds, id: (prev?.id ?? 0) + 1, play: true }));
    playerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const badge = (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-bold text-white backdrop-blur" data-testid="kit-game-view-badge">
      {ballPath ? <Radar className="h-3.5 w-3.5" aria-hidden="true" /> : <RectangleHorizontal className="h-3.5 w-3.5" aria-hidden="true" />}
      {ballPath ? c.game.badgeFollow : c.game.badgePanorama}
    </span>
  );
  const viewLine = ballPath ? c.game.viewFollow
    : analysis === "done" ? c.game.viewPanoramaAnalysed
      : analysis === "off" ? c.game.viewPanoramaOff
        : c.game.viewPanoramaPending;

  return (
    <>
      <div ref={playerRef} className="mt-4 scroll-mt-4">
        {recording.isLoading ? (
          <div className="grid aspect-[32/9] w-full place-items-center rounded-2xl border border-line bg-black" aria-busy="true">
            <Loader2 className="h-6 w-6 animate-spin text-muted-text" aria-label={c.loading} />
          </div>
        ) : !videoUrl ? (
          <div className="rounded-2xl border border-line bg-surface p-5">
            <p role="alert" className="text-sm text-muted-text">{c.game.playerError}</p>
            <Button type="button" variant="outline" className="mt-3 min-h-10" onClick={() => void recording.refetch()}>{c.retry}</Button>
          </div>
        ) : (
          <ClipPlayer
            src={videoUrl}
            title={title}
            source={{ kind: "bunny", videoId }}
            fieldId={recording.data?.fieldId}
            academyId={setup.academyId ?? undefined}
            layout="inline"
            canSave={canClip}
            onRequireAuth={() => toast({ title: c.clips.guest, duration: 3000 })}
            onSave={async (draft) => {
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
                  academyId: setup.academyId ?? undefined,
                },
              });
              void qc.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
            }}
            onPositionChange={(seconds) => { playheadRef.current = seconds; }}
            onDurationChange={setVideoDurationS}
            seekRequest={seekRequest}
            stageBadge={badge}
          />
        )}
        <p className="mt-2 text-xs leading-5 text-muted-text">{viewLine}</p>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          type="button"
          className="min-h-11 flex-1 rounded-full bg-floodlight font-bold text-void hover:bg-floodlight/90"
          disabled={!videoUrl}
          onClick={() => {
            if (!canClip) { toast({ title: c.clips.guest, duration: 3000 }); return; }
            setClipAt(playheadRef.current);
            setClipOpen(true);
          }}
          data-testid="button-game-clip"
        >
          <Scissors className="me-2 h-4 w-4" aria-hidden="true" />{c.game.clip}
        </Button>
        {role === "manage" && (
          <Button type="button" variant="outline" className="min-h-11 flex-1 rounded-full" onClick={() => setShareOpen(true)} data-testid="button-game-share">
            <Share2 className="me-2 h-4 w-4" aria-hidden="true" />{c.game.share}
          </Button>
        )}
        {analysis === "done" && (
          <Link href={`/find/${recordingId}`} className="inline-flex min-h-11 flex-1 items-center justify-center rounded-full border border-line bg-raised px-4 text-sm font-semibold" data-testid="link-game-find-me">
            <UserSearch className="me-2 h-4 w-4" aria-hidden="true" />{c.game.findMe}
          </Link>
        )}
      </div>

      <Tabs value={tab} onValueChange={setTab} dir={c.locale === "ar" ? "rtl" : "ltr"} className="mt-5">
        <TabsList aria-label={c.game.sections} className="flex h-auto w-full rounded-xl bg-raised p-1">
          <TabsTrigger value="analysis" className={tabTrigger}>{c.game.tabAnalysis}</TabsTrigger>
          <TabsTrigger value="clips" className={tabTrigger}>{c.game.tabClips}</TabsTrigger>
          <TabsTrigger value="pitch" className={tabTrigger}>{c.game.tabPitch}</TabsTrigger>
        </TabsList>
        <TabsContent value="analysis" className="mt-3">
          <AnalysisPanel setupId={setup.id} analysis={analysis} recordingId={recordingId} pitch={pitch} />
        </TabsContent>
        <TabsContent value="clips" className="mt-3">
          <GameClips videoId={videoId} videoDurationS={videoDurationS} enabled={canClip} onPlay={onPlay} />
        </TabsContent>
        <TabsContent value="pitch" className="mt-3">
          <PitchCard setup={setup} state={pitch} analysed={analysis !== "off"} />
        </TabsContent>
      </Tabs>

      {canClip && (
        <ClipDialog
          open={clipOpen}
          onOpenChange={setClipOpen}
          playhead={clipAt}
          getPlayhead={() => playheadRef.current}
          durationS={durationS}
          videoDurationS={videoDurationS}
          videoId={videoId}
          recordingId={recordingId}
          academyId={setup.academyId}
          gameName={title}
          ballPath={ballPath}
        />
      )}
      {role === "manage" && (
        <ShareDialog open={shareOpen} onOpenChange={setShareOpen} setupId={setup.id} share={setup.share} title={title} now={now} />
      )}
    </>
  );
}
