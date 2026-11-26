import { useEffect, useState } from "react";
import { Activity, CircleAlert, CircleCheck, Radio, RotateCw } from "lucide-react";
import {
  useGetAdminCameraSetupHealth,
  useGetOwnerCameraSetupHealth,
} from "@workspace/api-client-react";
import { useTranslation } from "@/i18n";

type Props = {
  role: "admin" | "owner";
  cameraId: string;
  fieldId?: number;
  onSetup?: () => void;
};

export function CameraHealthCard({ role, cameraId, fieldId, onSetup }: Props) {
  const { locale } = useTranslation();
  const ar = locale === "ar";
  const [visible, setVisible] = useState(false);
  const admin = role === "admin";
  const adminHealth = useGetAdminCameraSetupHealth(cameraId, {
    query: { enabled: admin && visible, queryKey: ["camera-setup-health", role, cameraId], refetchInterval: 300_000, refetchIntervalInBackground: false },
  });
  const ownerHealth = useGetOwnerCameraSetupHealth(cameraId, { fieldId }, {
    query: { enabled: !admin && visible && !!cameraId, queryKey: ["camera-setup-health", role, cameraId, fieldId], refetchInterval: 300_000, refetchIntervalInBackground: false },
  });
  const health = admin ? adminHealth.data : ownerHealth.data;
  const isLoading = admin ? adminHealth.isLoading : ownerHealth.isLoading;
  const isError = admin ? adminHealth.isError : ownerHealth.isError;
  const refetch = admin ? adminHealth.refetch : ownerHealth.refetch;

  useEffect(() => {
    const element = document.getElementById(`camera-health-${cameraId}`);
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting && document.visibilityState === "visible"), { threshold: 0.1 });
    observer.observe(element);
    const visibility = () => setVisible(element.getBoundingClientRect().bottom > 0 && element.getBoundingClientRect().top < window.innerHeight && document.visibilityState === "visible");
    document.addEventListener("visibilitychange", visibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [cameraId]);

  const copy = ar
    ? { title: "حالة الكاميرا", online: "متصلة", offline: "غير متصلة", fps: "إطار/ث", dropped: "نسبة الفقد", live: "البث يتقدم", yes: "نعم", no: "لا", recording: "آخر تسجيل", unavailable: "تعذر تحميل الحالة", retry: "إعادة المحاولة", setup: "إعداد الكاميرا", loading: "جارٍ فحص الكاميرا…", fpsIn: "الإطارات الواردة", sd: "مساحة البطاقة", published: "البث منشور", stale: "بيانات الحالة قديمة", warning: "تحذير الكاميرا", droppedCount: "إطارات مفقودة", window: "نافذة القياس", measuredAt: "وقت القياس", schedule: "جدول التسجيل", inSchedule: "ضمن الجدول", liveAge: "عمر البث", shutter: "حد الغالق", cacheAge: "عمر العينة" }
    : { title: "Camera health", online: "Online", offline: "Offline", fps: "fps out", dropped: "Drop rate", live: "Live advancing", yes: "Yes", no: "No", recording: "Last recording", unavailable: "Health data unavailable", retry: "Retry", setup: "Set up camera", loading: "Checking camera…", fpsIn: "fps in", sd: "SD free", published: "Live published", stale: "Health data is stale", warning: "Camera warning", droppedCount: "Dropped frames", window: "Measured window", measuredAt: "Measured at", schedule: "Recording schedule", inSchedule: "In schedule", liveAge: "Live age", shutter: "Shutter cap", cacheAge: "Sample age" };
  const age = health?.recording.lastFileAgeS;
  const ageLabel = age == null ? "—" : age < 60 ? `${Math.round(age)}s` : age < 3600 ? `${Math.round(age / 60)}m` : `${(age / 3600).toFixed(1)}h`;

  return (
    <section id={`camera-health-${cameraId}`} dir={ar ? "rtl" : "ltr"} className="rounded-2xl border border-line bg-surface p-4 text-text shadow-sm" aria-label={copy.title} data-testid={`card-camera-health-${cameraId}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-raised text-turf"><Activity className="h-4 w-4" /></span>
          <div className="min-w-0">
            <h3 className="text-sm font-bold">{copy.title}</h3>
            {health && <p className="mt-0.5 text-xs text-muted-text">{health.firmware || cameraId}</p>}
          </div>
        </div>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold ${health?.online ? "bg-turf/10 text-turf" : "bg-live/10 text-live"}`}>
          {health?.online ? <CircleCheck className="h-3.5 w-3.5" /> : <CircleAlert className="h-3.5 w-3.5" />}
          {health ? (health.online ? copy.online : copy.offline) : isLoading ? copy.loading : "—"}
        </span>
      </div>
      {isError ? (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-live/20 bg-live/5 p-3 text-xs text-muted-text">
          <span>{copy.unavailable}</span>
          <button type="button" data-testid={`button-camera-health-retry-${cameraId}`} onClick={() => void refetch()} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 font-semibold text-text hover:bg-raised" aria-label={copy.retry}>
            <RotateCw className="h-3.5 w-3.5" />{copy.retry}
          </button>
        </div>
      ) : health ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <HealthMetric label={copy.fps} value={health.measured ? health.measured.fpsOut.toFixed(1) : "—"} />
            <HealthMetric label={copy.dropped} value={health.measured ? `${health.measured.dropPct.toFixed(1)}%` : "—"} />
            <HealthMetric label={copy.live} value={health.live.advancing ? copy.yes : copy.no} icon={<Radio className="h-3.5 w-3.5" />} />
            <HealthMetric label={copy.recording} value={ageLabel} />
          </div>
          {(() => {
            const extra = health;
            return <div className="mt-3 space-y-2">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {extra.measured?.fpsIn != null && <HealthMetric label={copy.fpsIn} value={extra.measured.fpsIn.toFixed(1)} />}
                {extra.measured?.dropped != null && <HealthMetric label={copy.droppedCount} value={String(extra.measured.dropped)} />}
                {extra.measured?.windowS != null && <HealthMetric label={copy.window} value={`${extra.measured.windowS}s`} />}
                {extra.measured?.at && <HealthMetric label={copy.measuredAt} value={new Date(extra.measured.at).toLocaleTimeString(ar ? "ar" : "en", { hour: "2-digit", minute: "2-digit" })} />}
                {extra.recording?.sdFreeMB != null && <HealthMetric label={copy.sd} value={`${Math.round(extra.recording.sdFreeMB)} MB`} />}
                {extra.recording?.inSchedule != null && <HealthMetric label={copy.inSchedule} value={extra.recording.inSchedule ? copy.yes : copy.no} />}
                {extra.live?.published != null && <HealthMetric label={copy.published} value={extra.live.published ? copy.yes : copy.no} />}
                {extra.live?.ageS != null && <HealthMetric label={copy.liveAge} value={ageText(extra.live.ageS)} />}
                {extra.shutterCapMs != null && <HealthMetric label={copy.shutter} value={`${extra.shutterCapMs}ms`} />}
                {extra.cacheAgeS != null && <HealthMetric label={copy.cacheAge} value={ageText(extra.cacheAgeS)} />}
              </div>
              {extra.recording?.scheduleText && <p className="text-[11px] text-muted-text">{copy.schedule}: {extra.recording.scheduleText}</p>}
              {extra.stale && <p className="rounded-lg border border-floodlight/20 bg-floodlight/5 px-3 py-2 text-[11px] text-floodlight">{copy.stale}</p>}
              {!!extra.problems?.length && <div className="space-y-1.5 rounded-lg border border-floodlight/20 bg-floodlight/5 p-3"><p className="text-[10px] font-bold uppercase tracking-wider text-floodlight">{copy.warning}</p>{extra.problems.map((problem, index) => <p key={index} className="text-xs leading-5 text-muted-text">{problem}</p>)}</div>}
            </div>;
          })()}
        </>
      ) : (
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-busy="true">
          {["a", "b", "c", "d"].map((key) => <div key={key} className="h-14 animate-pulse rounded-xl bg-raised" />)}
        </div>
      )}
      {onSetup && <button type="button" data-testid={`button-camera-health-setup-${cameraId}`} onClick={onSetup} className="mt-3 min-h-10 rounded-lg border border-line px-3 text-xs font-bold text-text transition-colors hover:border-turf/40 hover:bg-raised">{copy.setup}</button>}
    </section>
  );
}

function HealthMetric({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return <div className="min-w-0 rounded-xl bg-raised px-3 py-2.5"><div className="flex items-center gap-1 text-[10px] font-semibold text-muted-text">{icon}{label}</div><div className="mt-1 truncate font-display text-base font-bold tabular-nums">{value}</div></div>;
}
function ageText(seconds: number) { return seconds < 60 ? `${Math.round(seconds)}s` : seconds < 3600 ? `${Math.round(seconds / 60)}m` : `${(seconds / 3600).toFixed(1)}h`; }
