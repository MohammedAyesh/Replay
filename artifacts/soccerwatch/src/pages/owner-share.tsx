import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useRoute, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListUserClipsQueryKey,
  useCreateUserClip,
} from "@workspace/api-client-react";
import { ClipPlayer, type ClipDraft } from "@/components/clip-player/ClipPlayer";
import { MatchMomentsPanel, useMatchMoments } from "@/components/match/moments/MatchMoments";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useTranslation } from "@/i18n";
import { useAuth } from "@/lib/auth";
import { cn } from "@/lib/utils";

export type OwnerShareMeta = {
  token: string;
  streamless?: boolean;
  playbackUrl?: string | null;
  directStoragePlayback?: { fourKUrl: string; h264Url: string } | null;
  fieldName: string;
  startLocal: string;
  endLocal: string;
  expiresAt: string;
  keyMoments: Array<{
    kind: string;
    note: string | null;
    offsetSeconds: number;
  }>;
};

declare global {
  interface Window {
    __OWNER_SHARE__?: OwnerShareMeta;
  }
}

function calendarDate(value: string): Date {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function ownerWindowLabel(meta: OwnerShareMeta, locale: "en" | "ar"): string {
  const date = calendarDate(meta.startLocal);
  const formatterLocale = locale === "ar" ? "ar-JO" : "en-US";
  const weekday = new Intl.DateTimeFormat(formatterLocale, {
    weekday: "long",
    timeZone: "Asia/Amman",
  }).format(date);
  const month = new Intl.DateTimeFormat(formatterLocale, {
    month: "long",
    timeZone: "Asia/Amman",
  }).format(date);
  return `${weekday} ${date.getUTCDate()} ${month} · ${meta.startLocal.slice(11, 16)}–${meta.endLocal.slice(11, 16)}`;
}

function expiryLabel(meta: OwnerShareMeta, locale: "en" | "ar"): string {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-JO" : "en-GB", {
    day: "numeric",
    month: "long",
    timeZone: "Asia/Amman",
  }).format(new Date(meta.expiresAt));
}

function readDraft(token: string): ClipDraft | null {
  try {
    const raw = sessionStorage.getItem(`ownerShareDraft:${token}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ClipDraft;
    if (
      typeof parsed.startTime !== "number" ||
      typeof parsed.endTime !== "number" ||
      !Array.isArray(parsed.cropPath) ||
      (parsed.aspectRatio !== "16:9" && parsed.aspectRatio !== "9:16") ||
      typeof parsed.title !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveDraft(token: string, draft: ClipDraft): void {
  try {
    sessionStorage.setItem(`ownerShareDraft:${token}`, JSON.stringify(draft));
  } catch {
    // The save prompt still works if storage is unavailable; the user can retry.
  }
}

function clearDraft(token: string): void {
  try {
    sessionStorage.removeItem(`ownerShareDraft:${token}`);
  } catch {
    // Ignore storage cleanup failures after a successful save.
  }
}

export default function OwnerShare() {
  const [, params] = useRoute("/w/:token");
  const [, setLocation] = useLocation();
  const { locale } = useTranslation();
  const { toast } = useToast();
  const { user, isGuest } = useAuth();
  const queryClient = useQueryClient();
  const createUserClip = useCreateUserClip();
  const token = params?.token ?? window.__OWNER_SHARE__?.token ?? "";
  const injectedMeta = window.__OWNER_SHARE__?.token === token ? window.__OWNER_SHARE__ : null;
  const [meta, setMeta] = useState<OwnerShareMeta | null>(injectedMeta);
  const [metaLoading, setMetaLoading] = useState(!injectedMeta);
  const [unavailable, setUnavailable] = useState(false);
  const [roomStoragePlayback, setRoomStoragePlayback] = useState<{ roomCode: string; fourKUrl: string; h264Url: string } | null>(null);
  const [roomPlaybackFailed, setRoomPlaybackFailed] = useState(false);
  const [authPromptOpen, setAuthPromptOpen] = useState(false);
  const [isRestoringDraft, setIsRestoringDraft] = useState(false);
  const search = useSearch();
  const searchParams = new URLSearchParams(search);
  const matchCode = (searchParams.get("m") ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase().slice(0, 12) || null;
  const startAt = Number.parseInt(searchParams.get("t") ?? "", 10);
  const [selectedMomentSeconds, setSelectedMomentSeconds] = useState<number | null>(Number.isFinite(startAt) && startAt >= 0 ? startAt : null);
  const restoringRef = useRef(false);
  const isArabic = locale === "ar";
  const flags = useMemo(
    () => (meta?.keyMoments ?? []).map((moment) => ({ at: moment.offsetSeconds, kind: moment.kind, note: moment.note })),
    [meta],
  );
  // With a match code the page becomes the full-match player: every goal, and
  // the viewer's touches, passes, shots and dribbles, on the seek bar and listed.
  const moments = useMatchMoments(matchCode, flags, isArabic);
  const activeRoomStoragePlayback = roomStoragePlayback?.roomCode === matchCode ? roomStoragePlayback : null;
  const directStoragePlayback = activeRoomStoragePlayback ?? meta?.directStoragePlayback ?? null;

  useEffect(() => {
    let cancelled = false;
    setRoomStoragePlayback(null);
    setRoomPlaybackFailed(false);
    if (!matchCode || !token || !meta?.streamless) {
      return () => { cancelled = true; };
    }
    fetch(`/w/${encodeURIComponent(token)}/room-playback?m=${encodeURIComponent(matchCode)}`, { credentials: "include" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Room playback request failed: ${response.status}`);
        const payload = await response.json() as Partial<{ fourKUrl: string; h264Url: string }>;
        if (typeof payload.fourKUrl !== "string" || typeof payload.h264Url !== "string") {
          throw new Error("Room playback response is incomplete");
        }
        if (!cancelled) setRoomStoragePlayback({ roomCode: matchCode, fourKUrl: payload.fourKUrl, h264Url: payload.h264Url });
      })
      .catch(() => {
        if (!cancelled) setRoomPlaybackFailed(true);
      });
    return () => { cancelled = true; };
  }, [matchCode, meta?.streamless, token]);
  const copy = isArabic
    ? {
        availableUntil: "متاح حتى",
        wantClips: "بدك مقاطعك الخاصة؟",
        openReplay: "افتح Replay",
        saving: "جاري حفظ مقطعك…",
        saved: "تم الحفظ في مقاطعي",
        myClips: "مقاطعي",
        authTitle: "سجّل مجاناً لحفظ هذا المقطع",
        authDescription: "أنشئ حسابًا مجانيًا للعودة إلى هذا المقطع وحفظه.",
        signUp: "إنشاء حساب",
        signIn: "تسجيل الدخول",
        unavailable: "هذا الرابط لم يعد متاحاً.",
        loading: "جاري تحميل المقطع…",
        keyMoments: "اللحظات المهمة",
        noKeyMoments: "لم يتم تحديد لحظات مهمة بعد.",
      }
    : {
        availableUntil: "Available until",
        wantClips: "Want your own clips?",
        openReplay: "Open Replay",
        saving: "Saving your clip…",
        saved: "Saved to My Clips",
        myClips: "My Clips",
        authTitle: "Sign up free to save this clip",
        authDescription: "Create a free account to return to this footage and save it.",
        signUp: "Sign up",
        signIn: "Sign in",
        unavailable: "This link is no longer available.",
        loading: "Loading clip…",
        keyMoments: "Key moments",
        noKeyMoments: "No key moments marked yet.",
      };

  useEffect(() => {
    document.title = meta ? `${meta.fieldName} · Replay` : "Replay";
  }, [meta]);

  useEffect(() => {
    if (!token) {
      setMetaLoading(false);
      setUnavailable(true);
      return;
    }
    if (injectedMeta) {
      setMeta(injectedMeta);
      setMetaLoading(false);
      return;
    }

    let cancelled = false;
    setMetaLoading(true);
    fetch(`/w/${encodeURIComponent(token)}/meta`, { credentials: "include" })
      .then(async (response) => {
        if (cancelled) return;
        if (response.status === 404) {
          setUnavailable(true);
          setMeta(null);
          return;
        }
        if (!response.ok) throw new Error(`Metadata request failed: ${response.status}`);
        setMeta((await response.json()) as OwnerShareMeta);
      })
      .catch(() => {
        if (!cancelled) setUnavailable(true);
      })
      .finally(() => {
        if (!cancelled) setMetaLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [injectedMeta, token]);

  const redirectPath = `/w/${encodeURIComponent(token)}${search ? `?${search}` : ""}`;
  const authPath = (path: "/sign-up" | "/sign-in") =>
    `${path}?redirect_url=${encodeURIComponent(redirectPath)}`;

  const notifySaved = useCallback(() => {
    toast({
      title: copy.saved,
      description: (
        <Link href="/my-clips?tab=created" className="font-semibold underline underline-offset-2">
          {copy.myClips}
        </Link>
      ),
      className: "bg-floodlight text-void border-none",
      duration: 3500,
    });
  }, [copy.myClips, copy.saved, toast]);

  const saveOwnerClip = useCallback(async (draft: ClipDraft) => {
    await createUserClip.mutateAsync({
      data: {
        title: draft.title,
        startTime: draft.startTime,
        endTime: draft.endTime,
        cropPath: draft.cropPath,
        // Clips cut from a match page are shared with that match's players.
        visibility: matchCode ? "match" : "private",
        aspectRatio: draft.aspectRatio,
        ownerShareToken: token,
      },
    });
    await queryClient.invalidateQueries({ queryKey: getListUserClipsQueryKey() });
    if (matchCode) await queryClient.invalidateQueries({ queryKey: ["match-room", matchCode] });
  }, [createUserClip, matchCode, queryClient, token]);

  useEffect(() => {
    if (!user || isGuest || !token || restoringRef.current) return;
    const draft = readDraft(token);
    if (!draft) return;

    restoringRef.current = true;
    setIsRestoringDraft(true);
    saveOwnerClip(draft)
      .then(() => {
        clearDraft(token);
        notifySaved();
      })
      .catch(() => {
        restoringRef.current = false;
        toast({
          title: isArabic ? "تعذر حفظ المقطع" : "Could not save your clip",
          variant: "destructive",
        });
      })
      .finally(() => setIsRestoringDraft(false));
  }, [isArabic, isGuest, notifySaved, saveOwnerClip, toast, token, user]);

  const onRequireAuth = (draft: ClipDraft) => {
    saveDraft(token, draft);
    setAuthPromptOpen(true);
  };

  if (metaLoading) {
    return (
      <main className="flex min-h-0 flex-1 items-center justify-center bg-void px-6 text-center text-muted-foreground">
        {copy.loading}
      </main>
    );
  }

  if (unavailable || !meta) {
    return (
      <main
        dir={isArabic ? "rtl" : "ltr"}
        className="flex min-h-0 flex-1 items-center justify-center bg-void px-6 text-center text-muted-foreground"
      >
        {copy.unavailable}
      </main>
    );
  }

  return (
    <main
      dir={isArabic ? "rtl" : "ltr"}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-void text-foreground"
    >
      <div className="border-b border-line px-4 pb-3 pt-5">
        {matchCode ? (
          <Link href={`/m/${matchCode}`} className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-turf">
            ← {isArabic ? "الماتش" : "Match"} #{matchCode}
          </Link>
        ) : (
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.22em] text-primary">REPLAY</p>
        )}
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">{meta.fieldName}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{ownerWindowLabel(meta, locale)}</p>
        <span className="mt-3 inline-flex rounded-full border border-primary/25 bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
          {copy.availableUntil} {expiryLabel(meta, locale)}
        </span>
      </div>

      {isRestoringDraft && (
        <div className="px-4 pt-3 text-sm font-medium text-primary" role="status">
          {copy.saving}
        </div>
      )}

      <div className="p-3 sm:p-5">
        {matchCode && meta.streamless && !activeRoomStoragePlayback ? (
          <div className="flex min-h-48 items-center justify-center rounded-xl border border-line bg-surface px-4 text-center text-sm text-muted-foreground" role="status">
            {roomPlaybackFailed ? copy.unavailable : copy.loading}
          </div>
        ) : (
          <ClipPlayer
            src={directStoragePlayback?.fourKUrl ?? meta?.playbackUrl ?? `/w/${token}/manifest.m3u8`}
            directStoragePlayback={directStoragePlayback ?? undefined}
            title={meta.fieldName}
            source={{ kind: "ownerShare", token }}
            layout="inline"
            canSave={Boolean(user) && !isGuest}
            onRequireAuth={onRequireAuth}
            onSave={async (draft) => {
              await saveOwnerClip(draft);
            }}
            seekToSeconds={selectedMomentSeconds}
            timelineMarkers={matchCode ? moments.markers : undefined}
            timelineBands={matchCode ? moments.bands : undefined}
            onPositionChange={matchCode ? moments.onPositionChange : undefined}
            seekRequest={matchCode ? moments.seekRequest : undefined}
            stageBadge={matchCode ? moments.badge : undefined}
          />
        )}
      </div>

      {matchCode && <MatchMomentsPanel state={moments} />}

      {(!matchCode || (!moments.room && !moments.loading)) && (
      <section className="mx-3 mb-5 rounded-2xl border border-line bg-surface p-4 sm:mx-5">
        <h2 className="text-sm font-bold">{copy.keyMoments}</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          {(meta.keyMoments ?? []).length === 0 ? (
            <p className="text-xs text-muted-foreground">{copy.noKeyMoments}</p>
          ) : (
            (meta.keyMoments ?? []).map((moment, index) => (
              <button
                key={`${moment.offsetSeconds}-${index}`}
                type="button"
                onClick={() => setSelectedMomentSeconds(moment.offsetSeconds)}
                className="rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-start text-xs text-primary"
              >
                <span className="block font-bold capitalize">{moment.kind}</span>
                <span className="font-mono text-[11px]">{formatShareOffset(moment.offsetSeconds)}</span>
                {moment.note && <span className="mt-0.5 block max-w-40 truncate text-[10px] text-foreground/70">{moment.note}</span>}
              </button>
            ))
          )}
        </div>
      </section>
      )}

      <div className="mx-3 mb-6 flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-4 sm:mx-5">
        <p className="text-sm font-semibold">{copy.wantClips}</p>
        <Link
          href="/home"
          className="shrink-0 rounded-xl bg-floodlight px-3 py-2 text-sm font-bold text-void"
        >
          {copy.openReplay}
        </Link>
      </div>

      <Dialog open={authPromptOpen} onOpenChange={setAuthPromptOpen}>
        <DialogContent
          dir={isArabic ? "rtl" : "ltr"}
          className={cn("border-line bg-surface text-text", isArabic && "text-right")}
        >
          <DialogHeader>
            <DialogTitle>{copy.authTitle}</DialogTitle>
            <DialogDescription className="text-muted-text">{copy.authDescription}</DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setLocation(authPath("/sign-up"))}
              className="flex-1 rounded-xl bg-floodlight px-4 py-3 text-sm font-bold text-void"
            >
              {copy.signUp}
            </button>
            <button
              type="button"
              onClick={() => setLocation(authPath("/sign-in"))}
              className="flex-1 rounded-xl border border-line bg-raised px-4 py-3 text-sm font-semibold text-text"
            >
              {copy.signIn}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function formatShareOffset(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const remainder = safe % 60;
  return `${hours ? `${hours}:` : ""}${minutes.toString().padStart(2, "0")}:${remainder.toString().padStart(2, "0")}`;
}