import { useRef } from "react";
import { Copy, Link2, Loader2, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useKitGamesCopy } from "@/i18n/kit-games-strings";
import { absoluteUrl, shareActive, shareDaysLeft } from "@/lib/kit-games";
import { useShareGame, useStopSharingGame, type GameShare } from "@/lib/kit-games-api";
import { formatGameWhen } from "./shared";

/** Copy text, falling back to selecting the field when the clipboard is blocked. */
export async function copyText(text: string, fallback?: HTMLInputElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    fallback?.select();
    return false;
  }
}

/**
 * Share a game (contract P8): a 7-day view-only link at /w/<token>, made or renewed with POST and
 * stopped with DELETE. Only a camera's owner or manager can share.
 */
export function ShareDialog({ open, onOpenChange, setupId, share, title, now }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  setupId: number;
  share: GameShare | null | undefined;
  title: string;
  now: number;
}) {
  const c = useKitGamesCopy();
  const { toast } = useToast();
  const make = useShareGame(setupId);
  const stop = useStopSharingGame(setupId);
  const inputRef = useRef<HTMLInputElement>(null);
  const active = shareActive(share, now) && share ? share : null;
  const url = active ? absoluteUrl(active.url, window.location.origin) : null;
  const days = active ? shareDaysLeft(active.expiresAt, now) : 0;
  const canNativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  const onCopy = async () => {
    if (!url) return;
    if (await copyText(url, inputRef.current)) toast({ title: c.copied, duration: 2000 });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir={c.locale === "ar" ? "rtl" : "ltr"} data-testid="kit-game-share-dialog">
        <DialogHeader>
          <DialogTitle>{c.share.title}</DialogTitle>
          <DialogDescription>{c.share.body}</DialogDescription>
        </DialogHeader>

        {url ? (
          <div className="space-y-3">
            <label className="block text-sm font-semibold" htmlFor={`share-url-${setupId}`}>{c.share.link}</label>
            <div className="flex gap-2">
              <input
                id={`share-url-${setupId}`}
                ref={inputRef}
                readOnly
                value={url}
                dir="ltr"
                onFocus={(e) => e.currentTarget.select()}
                className="min-h-11 min-w-0 flex-1 rounded-xl border border-line bg-raised px-3 font-mono text-xs text-text"
              />
              <Button type="button" className="min-h-11 shrink-0 rounded-xl bg-floodlight font-bold text-void hover:bg-floodlight/90" onClick={() => void onCopy()} data-testid="button-copy-share">
                <Copy className="me-1.5 h-4 w-4" aria-hidden="true" />{c.copy}
              </Button>
            </div>
            <p className="text-xs text-muted-text">
              {c.share.daysLeft(days)} {c.share.until(formatGameWhen(active?.expiresAt, c.locale))}
            </p>
            {canNativeShare && (
              <Button type="button" variant="outline" className="min-h-11 w-full rounded-xl" onClick={() => void navigator.share({ title, url }).catch(() => undefined)}>
                <Share2 className="me-2 h-4 w-4" aria-hidden="true" />{c.game.share}
              </Button>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Button type="button" variant="outline" className="min-h-11 rounded-xl" disabled={make.isPending} onClick={() => make.mutate()}>
                {make.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" />}{c.share.renew}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 rounded-xl border-[#FF5A3C]/50 text-[#FF5A3C]"
                disabled={stop.isPending}
                onClick={() => {
                  if (!window.confirm(c.share.stopConfirm)) return;
                  stop.mutate(undefined, { onSuccess: () => toast({ title: c.share.stopped, duration: 2500 }) });
                }}
                data-testid="button-stop-share"
              >
                {stop.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" />}{c.share.stop}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            className="min-h-12 w-full rounded-full bg-floodlight text-base font-bold text-void hover:bg-floodlight/90"
            disabled={make.isPending}
            onClick={() => make.mutate()}
            data-testid="button-make-share"
          >
            {make.isPending ? <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Link2 className="me-2 h-4 w-4" aria-hidden="true" />}
            {c.share.make}
          </Button>
        )}
        {(make.isError || stop.isError) && <p role="alert" className="text-sm text-[#FF5A3C]">{c.share.failed}</p>}
        <Button type="button" variant="ghost" className="min-h-10" onClick={() => onOpenChange(false)}>{c.close}</Button>
      </DialogContent>
    </Dialog>
  );
}
