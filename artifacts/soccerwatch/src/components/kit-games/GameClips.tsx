import { useMemo, useState } from "react";
import { Link } from "wouter";
import { Loader2, Play, Scissors, Share2 } from "lucide-react";
import { getListUserClipsQueryKey, getUserClipShareLink, recordShare, useListUserClips } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { formatClock, storedClipSeconds } from "@/lib/kit-games";
import { copyText } from "./ShareDialog";

/**
 * The Clips tab: this person's clips of this game (the user-clips API, filtered to the game's
 * video), each playable in place and shareable with the clip's own public link.
 */
export function GameClips({ videoId, videoDurationS, enabled, onPlay }: {
  videoId: string;
  /** The loaded video's length in seconds; a clip's stored ends are fractions of it. */
  videoDurationS: number | null;
  enabled: boolean;
  onPlay: (seconds: number) => void;
}) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const q = useListUserClips({ query: { enabled, queryKey: getListUserClipsQueryKey() } });
  const [sharing, setSharing] = useState<number | null>(null);
  const clips = useMemo(
    () => (q.data ?? [])
      .filter((clip) => clip.videoId.toLowerCase() === videoId.toLowerCase())
      .sort((a, b) => Number(a.startTime) - Number(b.startTime)),
    [q.data, videoId],
  );

  const share = async (id: number, title: string) => {
    setSharing(id);
    try {
      const { shareUrl } = await getUserClipShareLink(id);
      void recordShare(id).catch(() => undefined);
      if (typeof navigator.share === "function") {
        await navigator.share({ title, url: shareUrl }).catch(() => undefined);
      } else if (await copyText(shareUrl)) {
        toast({ title: c.copied, duration: 2000 });
      }
    } catch {
      toast({ title: c.clips.shareFailed, variant: "destructive", duration: 3000 });
    } finally {
      setSharing(null);
    }
  };

  if (!enabled) return <p className="rounded-2xl border border-line bg-surface p-4 text-sm text-muted-text">{c.clips.guest}</p>;
  if (q.isLoading) return <p className="flex items-center gap-2 text-sm text-muted-text"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{c.loading}</p>;
  if (q.isError) return <p role="alert" className="rounded-2xl border border-line bg-surface p-4 text-sm text-muted-text">{c.clips.loadError}</p>;

  return (
    <section aria-label={c.clips.title}>
      {clips.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-line bg-surface p-6 text-center">
          <Scissors className="mx-auto h-5 w-5 text-turf" aria-hidden="true" />
          <p className="mt-2 text-sm text-muted-text">{c.clips.empty}</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {clips.map((clip) => {
            const at = storedClipSeconds(Number(clip.startTime), Number(clip.endTime), videoDurationS);
            const from = at ? formatClock(at.from) : "–";
            const to = at ? formatClock(at.to) : "–";
            return (
              <li key={clip.id} className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-2">
                <button
                  type="button"
                  disabled={!at}
                  onClick={() => { if (at) onPlay(at.from); }}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-start hover:bg-raised"
                  aria-label={`${clip.title} · ${c.clips.play(from, to)}`}
                >
                  <Play className="h-4 w-4 shrink-0 text-turf rtl:-scale-x-100" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold" dir="auto">{clip.title}</span>
                    <span className="block font-mono text-xs text-muted-text" dir="ltr">{from}–{to}</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void share(clip.id, clip.title)}
                  disabled={sharing === clip.id}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-line bg-raised disabled:opacity-50"
                  aria-label={c.clips.share}
                  title={c.clips.share}
                >
                  {sharing === clip.id ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Share2 className="h-4 w-4" aria-hidden="true" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Link href="/my-clips?tab=created" className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold text-turf underline-offset-2 hover:underline">
        {c.clips.all}
      </Link>
    </section>
  );
}
