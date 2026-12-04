import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { Link } from "wouter";
import {
  Activity, AlertTriangle, ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronDown, CircleCheck, CircleX,
  Download, Expand, Focus, LoaderCircle, LockKeyhole, Plus, RefreshCw, RotateCw, Ruler, Signal, WifiOff, Radio,
} from "lucide-react";
import {
  applyAdminCameraSetupProfile, applyOwnerCameraSetupProfile, useCreateAdminCameraSetupCamera,
  useCaptureAdminCameraSetupSnapshot, useCaptureOwnerCameraSetupSnapshot,
  useDetectAdminCameraSetupLines, useDetectOwnerCameraSetupLines, useFinishAdminCameraSetup,
  useFinishOwnerCameraSetup, useFitAdminCameraSetupPitch, useFitOwnerCameraSetupPitch,
  useGetAdminCameraSetupCamera, useGetAdminCameraSetupDetectedSnapshot, useGetAdminCameraSetupHealth,
  useGetAdminCameraSetupOverlay, useGetAdminCameraSetupProfiles, useGetAdminCameraSetupSnapshot,
  useGetAdminCameraSetupStatus, useGetOwnerCameraSetupCamera, useGetOwnerCameraSetupDetectedSnapshot,
  useGetOwnerCameraSetupHealth, useGetOwnerCameraSetupOverlay, useGetOwnerCameraSetupProfiles,
  useGetOwnerCameraSetupSnapshot, useGetOwnerCameraSetupStatus, useListAdminCameraSetupCameras,
  useListOwnerCameraSetupCameras, useSaveAdminCameraSetupCalibration, useSaveOwnerCameraSetupCalibration,
  useStartAdminCameraSetupLive, useStartOwnerCameraSetupLive, useStopAdminCameraSetupLive, useStopOwnerCameraSetupLive,
  useUpdateAdminCameraSetupCamera, useUpdateOwnerCameraSetupCamera,
  modelAdminCameraSetupPitch, modelOwnerCameraSetupPitch,
} from "@workspace/api-client-react";
import type {
  CameraSetupCalibrationPoints, CameraSetupFitResult, CameraSetupLineDetectionSegmentsItem, CameraSetupPoint, CameraSetupProfile,
  CameraSetupFitInput, CameraSetupMarkingPoints, CameraSetupModelInput, CameraSetupModelResult,
} from "@workspace/api-client-react";
import { HlsPlayer } from "@/components/HlsPlayer";
import { Form, FormControl, FormField, FormItem, FormLabel } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/i18n";
import { fetchLiveSource, type LiveSource } from "@/lib/liveSource";
import { snapPointToHalfwayGuide, type HalfwayGuide } from "./geometry";
import { HalfwayGuideLine, PitchModelPolylineOverlay, PitchModelSnapshotPreview } from "./FieldOverlay";
import { buildMarkingPoints, calibrationInputsKey, CAMERA_SETUP_STEPS, getCameraSetupStep, getSavedCameraSetupStep, hasUsableQualityProfile, type WizardStep } from "./wizard-steps";

type Role = "admin" | "owner";
type PointName = "nearLeft" | "nearRight" | "farRight" | "farLeft" | "halfwayFar";
type NewCameraValues = { id: string; name: string; model: string; host: string; fieldId: string };
const STEPS = CAMERA_SETUP_STEPS;
const POINT_ORDER: PointName[] = ["nearLeft", "nearRight", "farRight", "farLeft", "halfwayFar"];
const PRESETS = [
  ["5-a-side", 40, 20], ["6-a-side", 45, 25], ["7-a-side", 55, 35], ["8-a-side", 65, 45], ["11-a-side", 105, 68],
] as const;
const COPY = {
  en: {
    zoomOut: "Zoom out", zoomIn: "Zoom in", zoomReset: "Reset zoom",
    profileTarget: "Target profile: 25 fps at 40 Mbps.",
    title: "Fixed camera setup", fixedCamera: "FIXED CAMERA", nearFar: "NEAR / FAR", subtitle: "Calibrate the view, choose a stable profile, then verify live playback.",
    steps: ["Camera", "Connection", "Dimensions", "Mark field", "Fit check", "Picture quality", "Watch"],
    loading: "Loading camera setup…", error: "Camera setup could not be loaded.", retry: "Try again", empty: "No cameras are assigned yet.",
    camera: "Choose a camera", cameraHelp: "Select a fixed camera to continue.", field: "Field", selectField: "Choose a field",
    addCamera: "Add camera", registerManual: "Register manually (advanced)", hideManual: "Hide manual form", addTitle: "Register a fixed camera", cameraId: "Camera ID", name: "Camera name", model: "Model", host: "Camera IP / host", create: "Add camera", cancel: "Cancel",
    connectionTitle: "Confirm the camera is reachable", connectionHelp: "We will read its connection status and capture a fresh frame.", online: "Camera is online", offline: "Camera is offline", firmware: "Firmware", snapshot: "Refresh snapshot", powered: "Check that the camera is powered on.", wifi: "Confirm it is connected to the ReplayJo WiFi.", serviceError: "Camera service unavailable. Check the connection and try again.", snapshotError: "The snapshot could not be loaded. Check the camera network, then retry.", snapshotLoading: "Capturing a frame…",
    fieldTitle: "Mark the pitch", fieldHelp: "Place the four pitch corners in order. The far halfway point is optional. The near halfway line is usually below the picture.", detect: "Find the halfway line", hand: "Mark by hand", detecting: "Looking for pitch lines…", nextPoint: "Tap the image to place", currentPoint: "Next point", removePoints: "Clear points", halfway: "Pitch points", magnify: "Drag a handle to fine-tune it", confidence: "Detection confidence", cornersMissing: "Tap the four pitch corners in order. The near halfway line is normally below the picture.", cornersMissingNoGuide: "Tap the four pitch corners in order.", detected: "Suggested corners added. Drag any handle to refine it.", pointsRequired: "Mark all four corners before continuing.", nearLeft: "Near-left corner", nearRight: "Near-right corner", farRight: "Far-right corner", farLeft: "Far-left corner", halfwayFar: "Far halfway line — where it meets the far touchline", farTouchline: "Far touchline", nearTouchlineBelow: "Near touchline (below the image)", cameraPosition: "Camera above halfway line", curvedModel: "Curved pitch model", fitOverlay: "Fit overlay", noWarnings: "No warnings reported.",
    dimensionsTitle: "Enter field dimensions", dimensionsHelp: "Measurements are in metres. Presets can be edited after selection.", length: "Length · goal line to goal line", width: "Width · touchline to touchline", height: "Camera height above ground", distance: "Camera distance from near touchline", optional: "Optional", preset: "Quick size", validation: "Check the measurements: length 15–120 m, width 10–90 m, height 1–20 m.", meters: "m",
    fitTitle: "Review the calibration", fitHelp: "The overlay shows the fitted pitch lines on the captured frame.", runFit: "Calculate pitch fit", fitting: "Calculating fit…", good: "Good fit", fair: "Acceptable fit", redo: "Redo the corners", pixelError: "Reprojection error", save: "Save calibration", saving: "Saving…", saved: "Calibration saved", warnings: "Notes", download: "Download pitch model JSON", saveError: "Calibration could not be saved. Retry when the camera service is available.", fitMethod: "Fit method", placement: "Estimated camera placement", yaw: "Yaw", tilt: "Tilt", roll: "Roll", cameraOffset: "Camera position", pointError: "Point error", largestError: "Largest error", halfwayAccuracy: "Strongly recommended: mark both halfway-line ends. Median accuracy is about 0.2 m with halfway points, versus 0.9 m with corners only.", duo3Lens: "Duo 3 lens model", homography: "Homography",
    qualityTitle: "Choose a picture profile", qualityHelp: "Profiles are validated against frame delivery. The camera rejects settings that drop frames.", recommended: "Recommended", tested: "Tested", untested: "Not tested", unsupported: "Unsupported", current: "Current", fps: "fps", bitrate: "Mbps", shutter: "Shutter", fpsOut: "Measured fps out", dropped: "Dropped frames", apply: "Apply profile", applying: "Applying profile…", confirm: "Apply this camera profile? The camera will confirm the read-back before we continue.", applied: "Profile applied and verified", applyError: "Profile was not applied", applyTimeout: "Applying the profile took too long. Check the camera status before retrying.", profileUnavailable: "No suitable tested profile is available yet.", adminOnly: "Admins can review untested profiles; owners only see tested settings.", ownerOnly: "Only profiles tested for stable frame delivery are available to owners.", applyingLong: "This takes 40–60 seconds. The camera measures frame delivery before and after, and automatically restores the previous profile if frames drop.",
    watchTitle: "Verify live playback", watchHelp: "Confirm the picture is advancing before finishing setup.", liveReady: "Live source ready", liveUnavailable: "Live playback is not available yet.", health: "Camera health", fpsOutLabel: "fps out", liveAdvancing: "Live advancing", recordingAge: "Last recording", finish: "Finish setup", finishing: "Finishing…", finished: "Camera setup is complete", onlineYes: "Online", onlineNo: "Offline", yes: "Yes", no: "No", seconds: "s", minutes: "m", hours: "h", stopLive: "Stop live preview", liveWarning: "The 4K live preview adds load to the camera.", liveStarting: "Starting the live preview…", fpsIn: "fps in", sdFree: "SD free", schedule: "Recording schedule", livePublished: "Live published", stale: "Health data is stale", problem: "Camera warning", cacheAge: "Health sample age", shutterCap: "Shutter cap", droppedCount: "Dropped frames", sampleWindow: "Measurement window", measuredAt: "Measured at", liveAge: "Live age",
    back: "Back", next: "Continue", stepOf: "Step", progress: "Setup progress", genericError: "Something went wrong. Please try again.", savedStep: "Progress saved",
  },
  ar: {
    zoomOut: "تصغير", zoomIn: "تكبير", zoomReset: "إعادة ضبط التكبير",
    profileTarget: "الملف المستهدف: 25 إطاراً/ث عند 40 ميغابت/ث.",
    title: "إعداد الكاميرا الثابتة", fixedCamera: "كاميرا ثابتة", nearFar: "قريب / بعيد", subtitle: "عاير زاوية الملعب، واختر ملفاً مستقراً، ثم تحقق من البث المباشر.",
    steps: ["الكاميرا", "الاتصال", "الأبعاد", "تحديد الملعب", "فحص المعايرة", "جودة الصورة", "المشاهدة"],
    loading: "جارٍ تحميل إعداد الكاميرا…", error: "تعذر تحميل إعداد الكاميرا.", retry: "إعادة المحاولة", empty: "لا توجد كاميرات مخصصة حتى الآن.",
    camera: "اختر كاميرا", cameraHelp: "حدد كاميرا ثابتة للمتابعة.", field: "الملعب", selectField: "اختر ملعباً",
    addCamera: "إضافة كاميرا", registerManual: "التسجيل يدوياً (متقدم)", hideManual: "إخفاء النموذج اليدوي", addTitle: "تسجيل كاميرا ثابتة", cameraId: "معرّف الكاميرا", name: "اسم الكاميرا", model: "الطراز", host: "عنوان IP / المضيف", create: "إضافة الكاميرا", cancel: "إلغاء",
    connectionTitle: "تحقق من إمكانية الوصول إلى الكاميرا", connectionHelp: "سنقرأ حالة الاتصال ونلتقط إطاراً جديداً.", online: "الكاميرا متصلة", offline: "الكاميرا غير متصلة", firmware: "البرنامج الثابت", snapshot: "تحديث الصورة", powered: "تحقق من تشغيل الكاميرا.", wifi: "تأكد من اتصالها بشبكة ReplayJo WiFi.", serviceError: "خدمة الكاميرا غير متاحة. تحقق من الاتصال وحاول مجدداً.", snapshotError: "تعذر تحميل الصورة. تحقق من شبكة الكاميرا ثم أعد المحاولة.", snapshotLoading: "جارٍ التقاط إطار…",
    fieldTitle: "حدد الملعب", fieldHelp: "ضع زوايا الملعب الأربع بالترتيب. نقطة خط المنتصف البعيدة اختيارية. يكون طرف خط المنتصف القريب غالباً أسفل الصورة.", detect: "اعثر على خط المنتصف", hand: "تحديد يدوياً", detecting: "جارٍ البحث عن خطوط الملعب…", nextPoint: "المس الصورة لوضع النقطة", currentPoint: "النقطة التالية", removePoints: "مسح النقاط", halfway: "نقاط الملعب", magnify: "اسحب المقبض لضبطه بدقة", confidence: "دقة الاكتشاف", cornersMissing: "المس زوايا الملعب الأربع بالترتيب. يكون خط المنتصف القريب عادةً أسفل الصورة.", cornersMissingNoGuide: "المس زوايا الملعب الأربع بالترتيب.", detected: "تمت إضافة الزوايا المقترحة. اسحب أي مقبض لضبطه.", pointsRequired: "حدد زوايا الملعب الأربع قبل المتابعة.", nearLeft: "الزاوية القريبة اليسرى", nearRight: "الزاوية القريبة اليمنى", farRight: "الزاوية البعيدة اليمنى", farLeft: "الزاوية البعيدة اليسرى", halfwayFar: "خط المنتصف البعيد — عند تقاطعه مع خط التماس البعيد", farTouchline: "خط التماس البعيد", nearTouchlineBelow: "خط التماس القريب (أسفل الصورة)", cameraPosition: "الكاميرا فوق خط المنتصف", curvedModel: "نموذج الملعب المنحني", fitOverlay: "طبقة المعايرة", noWarnings: "لم يتم الإبلاغ عن تحذيرات.",
    dimensionsTitle: "أدخل أبعاد الملعب", dimensionsHelp: "القياسات بالمتر. يمكن تعديل المقاسات السريعة بعد اختيارها.", length: "الطول · من خط مرمى إلى الآخر", width: "العرض · من خط تماس إلى الآخر", height: "ارتفاع الكاميرا عن الأرض", distance: "بعد الكاميرا عن خط التماس القريب", optional: "اختياري", preset: "مقاس سريع", validation: "تحقق من القياسات: الطول 15–120 م، العرض 10–90 م، الارتفاع 1–20 م.", meters: "م",
    fitTitle: "راجع المعايرة", fitHelp: "تعرض الطبقة خطوط الملعب المطابقة فوق الإطار الملتقط.", runFit: "احسب معايرة الملعب", fitting: "جارٍ حساب المعايرة…", good: "معايرة جيدة", fair: "معايرة مقبولة", redo: "أعد تحديد الزوايا", pixelError: "خطأ الإسقاط", save: "حفظ المعايرة", saving: "جارٍ الحفظ…", saved: "تم حفظ المعايرة", warnings: "ملاحظات", download: "تنزيل ملف نموذج الملعب JSON", saveError: "تعذر حفظ المعايرة. حاول مجدداً عند توفر خدمة الكاميرا.", fitMethod: "طريقة المعايرة", placement: "الموقع التقديري للكاميرا", yaw: "الانحراف", tilt: "الميل", roll: "الدوران", cameraOffset: "موضع الكاميرا", pointError: "خطأ النقطة", largestError: "أكبر خطأ", halfwayAccuracy: "يوصى بشدة بتحديد طرفي خط المنتصف. دقة الخطأ الوسيط نحو 0.2 م مع نقاط المنتصف مقابل 0.9 م باستخدام الزوايا فقط.", duo3Lens: "نموذج عدسة Duo 3", homography: "تحويل إسقاطي",
    qualityTitle: "اختر ملف جودة الصورة", qualityHelp: "تم التحقق من الملفات وفق ثبات الإطارات. ترفض الكاميرا الإعدادات التي تسبب فقد الإطارات.", recommended: "موصى به", tested: "تم اختباره", untested: "لم يُختبر", unsupported: "غير مدعوم", current: "الحالي", fps: "إطار/ث", bitrate: "ميغابت/ث", shutter: "الغالق", fpsOut: "الإطارات المقاسة", dropped: "الإطارات المفقودة", apply: "تطبيق الملف", applying: "جارٍ تطبيق الملف…", confirm: "هل تريد تطبيق هذا الملف؟ ستؤكد الكاميرا الإعدادات قبل المتابعة.", applied: "تم تطبيق الملف والتحقق منه", applyError: "لم يتم تطبيق الملف", applyTimeout: "استغرق تطبيق الملف وقتاً طويلاً. تحقق من حالة الكاميرا قبل إعادة المحاولة.", profileUnavailable: "لا يتوفر ملف مختبر مناسب حالياً.", adminOnly: "يمكن للمشرفين مراجعة الملفات غير المختبرة؛ يرى المالك الملفات المختبرة فقط.", ownerOnly: "تظهر للمالك الملفات التي تم اختبار ثبات الإطارات فيها فقط.", applyingLong: "تستغرق العملية 40–60 ثانية. تقيس الكاميرا تسليم الإطارات قبل التغيير وبعده، وتعيد الملف السابق تلقائياً إذا انخفض عدد الإطارات.",
    watchTitle: "تحقق من البث المباشر", watchHelp: "تأكد من تقدم الصورة قبل إنهاء الإعداد.", liveReady: "مصدر البث جاهز", liveUnavailable: "البث المباشر غير متاح حالياً.", health: "حالة الكاميرا", fpsOutLabel: "إطار/ث", liveAdvancing: "تقدم البث", recordingAge: "آخر تسجيل", finish: "إنهاء الإعداد", finishing: "جارٍ الإنهاء…", finished: "اكتمل إعداد الكاميرا", onlineYes: "متصلة", onlineNo: "غير متصلة", yes: "نعم", no: "لا", seconds: "ث", minutes: "د", hours: "س", stopLive: "إيقاف المعاينة المباشرة", liveWarning: "تضيف المعاينة المباشرة بدقة 4K حملاً إضافياً على الكاميرا.", liveStarting: "جارٍ بدء المعاينة المباشرة…", fpsIn: "الإطارات الواردة", sdFree: "مساحة البطاقة", schedule: "جدول التسجيل", livePublished: "البث منشور", stale: "بيانات الحالة قديمة", problem: "تحذير الكاميرا", cacheAge: "عمر عينة الحالة", shutterCap: "حد سرعة الغالق", droppedCount: "الإطارات المفقودة", sampleWindow: "نافذة القياس", measuredAt: "وقت القياس", liveAge: "عمر البث",
    back: "رجوع", next: "متابعة", stepOf: "الخطوة", progress: "تقدم الإعداد", savedStep: "تم حفظ التقدم",
    genericError: "حدث خطأ. يرجى المحاولة مجدداً.",
  },
} as const;

function useBlobUrl(blob: Blob | undefined) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) { setUrl(undefined); return; }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

function liveCameraAlias(cameraId: string): string {
  return cameraId.replace(/^cam(\d+)$/, "camera$1");
}

const initialPoints = (): Partial<CameraSetupCalibrationPoints> => ({});

export function CameraSetupWizard({ role, initialCameraId, initialFieldId }: { role: Role; initialCameraId?: string; initialFieldId?: number }) {
  const { locale } = useTranslation();
  const queryClient = useQueryClient();
  const ar = locale === "ar";
  const c = COPY[ar ? "ar" : "en"];
  const admin = role === "admin";
  const [cameraId, setCameraId] = useState(initialCameraId ?? "");
  const [step, setStep] = useState<WizardStep>("camera");
  const [fieldId, setFieldId] = useState<number | undefined>(initialFieldId);
  const [newCameraOpen, setNewCameraOpen] = useState(false);
  const newCameraForm = useForm<NewCameraValues>({
    defaultValues: { id: "", name: "", model: "Reolink Duo 3", host: "", fieldId: initialFieldId ? String(initialFieldId) : "" },
  });
  const [points, setPoints] = useState<Partial<CameraSetupCalibrationPoints>>(initialPoints);
  const [manualIndex, setManualIndex] = useState(0);
  const [dimensions, setDimensions] = useState<{ length: string | number; width: string | number; height: string | number; distance: string }>({ length: "", width: "", height: "", distance: "" });
  const [fitResult, setFitResult] = useState<CameraSetupFitResult | null>(null);
  // calibrationInputsKey of the points and dimensions the shown fit was computed from.
  const fitInputsRef = useRef<string | null>(null);
  const [modelResult, setModelResult] = useState<CameraSetupModelResult | null>(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelError, setModelError] = useState("");
  const [calibrationDirty, setCalibrationDirty] = useState(false);
  const [pointErrors, setPointErrors] = useState<Record<string, number>>({});
  const [saveMessage, setSaveMessage] = useState("");
  const [applyMessage, setApplyMessage] = useState("");
  const [selectedProfile, setSelectedProfile] = useState("");
  const [appliedProfileId, setAppliedProfileId] = useState("");
  const [applyingProfileId, setApplyingProfileId] = useState("");
  const [snapshotId, setSnapshotId] = useState("");
  const [imageSize, setImageSize] = useState({ width: 1920, height: 960 });
  const [imageZoom, setImageZoom] = useState(1);
  const [lineSegments, setLineSegments] = useState<CameraSetupLineDetectionSegmentsItem[]>([]);
  const [halfwayGuide, setHalfwayGuide] = useState<HalfwayGuide | null>(null);
  const [detectionWarnings, setDetectionWarnings] = useState<string[]>([]);
  const [detectionComplete, setDetectionComplete] = useState(false);
  const [dragPosition, setDragPosition] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [liveSource, setLiveSource] = useState<LiveSource | null>(null);
  const [liveError, setLiveError] = useState("");
  const [liveStopped, setLiveStopped] = useState(false);
  const [dragging, setDragging] = useState<PointName | null>(null);
  const imageWrapRef = useRef<HTMLDivElement>(null);
  const modelRequestSequence = useRef(0);
  const mainRef = useRef<HTMLElement>(null);
  const [screenVisible, setScreenVisible] = useState(() => document.visibilityState === "visible");
  const liveStartedByWizard = useRef(false);
  const liveStartAttempted = useRef(false);
  const activeWatch = useRef(false);
  const fitSnapshotRequestSequence = useRef(0);
  const cameraIdRef = useRef(cameraId);
  cameraIdRef.current = cameraId;

  const adminList = useListAdminCameraSetupCameras({ query: { enabled: admin, queryKey: ["camera-setup-admin-list"] } });
  const ownerList = useListOwnerCameraSetupCameras({ query: { enabled: !admin, queryKey: ["camera-setup-owner-list"] } });
  const cameraList = admin ? adminList.data : ownerList.data;
  const camera = cameraList?.cameras.find((item) => item.id === cameraId);
  const resolvedFieldId = fieldId ?? camera?.fieldId ?? initialFieldId;
  const fieldIdRef = useRef(resolvedFieldId);
  fieldIdRef.current = resolvedFieldId;
  const fields = cameraList?.fields ?? [];

  const adminCamera = useGetAdminCameraSetupCamera(cameraId || "", { query: { enabled: admin && !!cameraId, queryKey: ["camera-setup-camera", "admin", cameraId] } });
  const ownerCamera = useGetOwnerCameraSetupCamera(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!resolvedFieldId, queryKey: ["camera-setup-camera", "owner", cameraId, resolvedFieldId] } });
  const currentCamera = admin ? adminCamera.data : ownerCamera.data;
  const adminStatus = useGetAdminCameraSetupStatus(cameraId || "", { query: { enabled: admin && !!cameraId && (step === "camera" || step === "connection"), queryKey: ["camera-setup-status", "admin", cameraId], refetchInterval: step === "connection" ? 30_000 : false, refetchIntervalInBackground: false } });
  const ownerStatus = useGetOwnerCameraSetupStatus(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!resolvedFieldId && (step === "camera" || step === "connection"), queryKey: ["camera-setup-status", "owner", cameraId, resolvedFieldId], refetchInterval: step === "connection" ? 30_000 : false, refetchIntervalInBackground: false } });
  const status = admin ? adminStatus.data : ownerStatus.data;
  const adminSnapshot = useGetAdminCameraSetupSnapshot(cameraId || "", { query: { enabled: admin && !!cameraId && ["connection", "field"].includes(step), queryKey: ["camera-setup-snapshot", "admin", cameraId] } });
  const ownerSnapshot = useGetOwnerCameraSetupSnapshot(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!resolvedFieldId && ["connection", "field"].includes(step), queryKey: ["camera-setup-snapshot", "owner", cameraId, resolvedFieldId] } });
  const adminDetected = useGetAdminCameraSetupDetectedSnapshot(cameraId || "", snapshotId || "pending", { query: { enabled: admin && !!cameraId && !!snapshotId, queryKey: ["camera-setup-detected-frame", "admin", cameraId, snapshotId] } });
  const ownerDetected = useGetOwnerCameraSetupDetectedSnapshot(cameraId || "", snapshotId || "pending", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!snapshotId && !!resolvedFieldId, queryKey: ["camera-setup-detected-frame", "owner", cameraId, snapshotId] } });
  const snapshotBlob = snapshotId ? (admin ? adminDetected.data : ownerDetected.data) : (admin ? adminSnapshot.data : ownerSnapshot.data);
  const snapshotUrl = useBlobUrl(snapshotBlob);
  const adminHealth = useGetAdminCameraSetupHealth(cameraId || "", { query: { enabled: admin && screenVisible && !!cameraId && (step === "watch" || step === "connection"), queryKey: ["camera-setup-health", "admin", cameraId], refetchInterval: step === "watch" ? 300_000 : false, refetchIntervalInBackground: false } });
  const ownerHealth = useGetOwnerCameraSetupHealth(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && screenVisible && !!cameraId && !!resolvedFieldId && (step === "watch" || step === "connection"), queryKey: ["camera-setup-health", "owner", cameraId, resolvedFieldId], refetchInterval: step === "watch" ? 300_000 : false, refetchIntervalInBackground: false } });
  const health = admin ? adminHealth.data : ownerHealth.data;
  const healthExtra = health;
  const adminProfiles = useGetAdminCameraSetupProfiles(cameraId || "", { query: { enabled: admin && !!cameraId && step === "quality", queryKey: ["camera-setup-profiles", "admin", cameraId] } });
  const ownerProfiles = useGetOwnerCameraSetupProfiles(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!resolvedFieldId && step === "quality", queryKey: ["camera-setup-profiles", "owner", cameraId, resolvedFieldId] } });
  const profiles = admin ? adminProfiles.data : ownerProfiles.data;
  const adminOverlay = useGetAdminCameraSetupOverlay(cameraId || "", { query: { enabled: admin && !!cameraId && step === "fit" && !!currentCamera?.calibrationOverlayUrl && !fitResult, queryKey: ["camera-setup-overlay", "admin", cameraId] } });
  const ownerOverlay = useGetOwnerCameraSetupOverlay(cameraId || "", { fieldId: resolvedFieldId }, { query: { enabled: !admin && !!cameraId && !!resolvedFieldId && step === "fit" && !!currentCamera?.calibrationOverlayUrl && !fitResult, queryKey: ["camera-setup-overlay", "owner", cameraId, resolvedFieldId] } });
  const overlayUrl = useBlobUrl(admin ? adminOverlay.data : ownerOverlay.data);

  const createCamera = useCreateAdminCameraSetupCamera();
  const captureAdmin = useCaptureAdminCameraSetupSnapshot();
  const captureOwner = useCaptureOwnerCameraSetupSnapshot();
  const updateAdmin = useUpdateAdminCameraSetupCamera();
  const updateOwner = useUpdateOwnerCameraSetupCamera();
  const detectAdmin = useDetectAdminCameraSetupLines();
  const detectOwner = useDetectOwnerCameraSetupLines();
  const fitAdmin = useFitAdminCameraSetupPitch();
  const fitOwner = useFitOwnerCameraSetupPitch();
  const saveAdmin = useSaveAdminCameraSetupCalibration();
  const saveOwner = useSaveOwnerCameraSetupCalibration();
  const finishAdmin = useFinishAdminCameraSetup();
  const finishOwner = useFinishOwnerCameraSetup();
  const startAdminLive = useStartAdminCameraSetupLive();
  const startOwnerLive = useStartOwnerCameraSetupLive();
  const stopAdminLive = useStopAdminCameraSetupLive();
  const stopOwnerLive = useStopOwnerCameraSetupLive();
  const startAdminRef = useRef(startAdminLive.mutateAsync);
  const startOwnerRef = useRef(startOwnerLive.mutateAsync);
  const stopAdminRef = useRef(stopAdminLive.mutateAsync);
  const stopOwnerRef = useRef(stopOwnerLive.mutateAsync);
  startAdminRef.current = startAdminLive.mutateAsync;
  startOwnerRef.current = startOwnerLive.mutateAsync;
  stopAdminRef.current = stopAdminLive.mutateAsync;
  stopOwnerRef.current = stopOwnerLive.mutateAsync;
  activeWatch.current = step === "watch";
  const snapshotLoading = admin ? adminSnapshot.isLoading || adminDetected.isLoading : ownerSnapshot.isLoading || ownerDetected.isLoading;
  const listLoading = admin ? adminList.isLoading : ownerList.isLoading;
  const listError = admin ? adminList.isError : ownerList.isError;

  useEffect(() => {
    const element = mainRef.current;
    if (!element) return;
    const updateVisibility = (intersecting = true) => setScreenVisible(intersecting && document.visibilityState === "visible");
    const observer = new IntersectionObserver(([entry]) => updateVisibility(entry.isIntersecting), { threshold: 0.05 });
    observer.observe(element);
    const onVisibility = () => updateVisibility(element.getBoundingClientRect().bottom > 0 && element.getBoundingClientRect().top < window.innerHeight);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (initialCameraId) setCameraId(initialCameraId);
  }, [initialCameraId]);
  useEffect(() => {
    if (!cameraId || !currentCamera) return;
    setFieldId(currentCamera.fieldId ?? initialFieldId);
      setStep(getCameraSetupStep(currentCamera.onboardingStep));
    setPoints(buildMarkingPoints(currentCamera.calibrationPoints ?? {}) ?? {});
    setCalibrationDirty(false);
    setSaveMessage("");
    setDimensions({
       length: currentCamera.fieldLengthM ?? "",
       width: currentCamera.fieldWidthM ?? "",
       height: currentCamera.cameraHeightM ?? "",
      distance: currentCamera.distanceFromTouchlineM == null ? "" : String(currentCamera.distanceFromTouchlineM),
    });
    if (currentCamera.calibrationErrorPx != null && currentCamera.pitchModel) {
      setSaveMessage(c.saved);
    }
    // Initialize local draft once per selected camera.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraId, currentCamera?.id]);

  useEffect(() => {
    if (step !== "watch" || !cameraId) return;
    liveStartAttempted.current = false;
    setLiveStopped(false);
    setLiveSource(null);
    setLiveError("");
    return () => {
      activeWatch.current = false;
      liveStartAttempted.current = false;
      if (!liveStartedByWizard.current) return;
      liveStartedByWizard.current = false;
      if (admin) void stopAdminRef.current({ cameraId }).catch(() => undefined);
      else void stopOwnerRef.current({ cameraId, params: { fieldId: fieldIdRef.current } }).catch(() => undefined);
    };
  }, [cameraId, step, admin]);

  useEffect(() => {
    if (step !== "watch" || !cameraId || !health || liveStopped) return;
    let cancelled = false;
    const showSource = async () => {
      try {
        const source = await fetchLiveSource(liveCameraAlias(cameraId), "hls");
        if (!source.status.live) {
          if (!cancelled) setLiveError(source.message || c.liveUnavailable);
          return false;
        }
        if (!cancelled) setLiveSource(source);
        return true;
      } catch (error) {
        if (!cancelled) setLiveError((error as Error).message || c.liveUnavailable);
        return false;
      }
    };
    if (health.live.playing) {
      void showSource();
    } else if (!liveStartAttempted.current && !liveStartedByWizard.current) {
      liveStartAttempted.current = true;
      (async () => {
        try {
          if (admin) await startAdminRef.current({ cameraId });
          else await startOwnerRef.current({ cameraId, params: { fieldId: resolvedFieldId } });
          liveStartedByWizard.current = true;
          void queryClient.invalidateQueries({ queryKey: ["camera-setup-health", admin ? "admin" : "owner", cameraId] });
          if (!activeWatch.current || liveStopped || cancelled) {
            liveStartedByWizard.current = false;
            if (admin) await stopAdminRef.current({ cameraId });
            else await stopOwnerRef.current({ cameraId, params: { fieldId: resolvedFieldId } });
            return;
          }
          await showSource();
        } catch (error) {
          if (!cancelled) setLiveError((error as Error).message || c.liveUnavailable);
        }
      })();
    }
    return () => { cancelled = true; };
  }, [admin, cameraId, resolvedFieldId, health?.live.playing, step, liveStopped, c.liveUnavailable, queryClient]);

  useEffect(() => {
    if (step !== "fit" || !cameraId || snapshotId || (!admin && !resolvedFieldId)) return;
    const requestSequence = ++fitSnapshotRequestSequence.current;
    const requestedCameraId = cameraId;
    setNotice(c.snapshotLoading);
    void (async () => {
      try {
        const capture = admin
          ? await captureAdmin.mutateAsync({ cameraId: requestedCameraId })
          : await captureOwner.mutateAsync({ cameraId: requestedCameraId, params: { fieldId: resolvedFieldId! } });
        if (requestSequence !== fitSnapshotRequestSequence.current || cameraIdRef.current !== requestedCameraId) return;
        setSnapshotId(capture.snapshotId);
        setNotice("");
      } catch {
        if (requestSequence === fitSnapshotRequestSequence.current && cameraIdRef.current === requestedCameraId) {
          setNotice(c.serviceError);
        }
      }
    })();
    return () => {
      if (fitSnapshotRequestSequence.current === requestSequence) fitSnapshotRequestSequence.current += 1;
    };
  }, [admin, cameraId, c.serviceError, c.snapshotLoading, captureAdmin.mutateAsync, captureOwner.mutateAsync, resolvedFieldId, snapshotId, step]);

  const persist = useCallback((data: Record<string, unknown>) => {
    if (!cameraId) return;
    const invalidate = () => {
      const scope = admin ? "admin" : "owner";
      void queryClient.invalidateQueries({ queryKey: ["camera-setup-camera", scope, cameraId] });
      void queryClient.invalidateQueries({ queryKey: [`camera-setup-${scope}-list`] });
    };
    if (admin) updateAdmin.mutate(
      { cameraId, data: data as never },
      { onSuccess: invalidate, onError: () => setNotice(c.genericError) },
    );
    else if (resolvedFieldId) updateOwner.mutate(
      { cameraId, data: data as never, params: { fieldId: resolvedFieldId } },
      { onSuccess: invalidate, onError: () => setNotice(c.genericError) },
    );
  }, [admin, cameraId, resolvedFieldId, c.genericError, queryClient, updateAdmin.mutate, updateOwner.mutate]);

  const goStep = (next: WizardStep) => {
    setNotice("");
    setStep(next);
    persist({ onboardingStep: getSavedCameraSetupStep(next) });
  };

  const imageWidth = imageSize.width;
  const imageHeight = imageSize.height;
  const orderedPointsReady = POINT_ORDER.slice(0, 4).every((key) => !!points[key]);
  const largestErrorPoint = useMemo(() => {
    return Object.entries(pointErrors).reduce<{ name: string; value: number } | null>((largest, [name, value]) => {
      if (!Number.isFinite(value) || !POINT_ORDER.includes(name as PointName)) return largest;
      return !largest || value > largest.value ? { name, value } : largest;
    }, null);
  }, [pointErrors]);

  useEffect(() => {
    const markingPoints = buildMarkingPoints(points);
    const lengthM = Number(dimensions.length);
    const widthM = Number(dimensions.width);
    const cameraHeightM = Number(dimensions.height);
    const dimensionsValid = Number.isFinite(lengthM) && lengthM >= 15 && lengthM <= 120
      && Number.isFinite(widthM) && widthM >= 10 && widthM <= 90
      && Number.isFinite(cameraHeightM) && cameraHeightM >= 1 && cameraHeightM <= 20;
    if (step !== "field" || dragging || !cameraId || !snapshotId || !markingPoints || !dimensionsValid) {
      setModelLoading(false);
      return;
    }

    const controller = new AbortController();
    const requestSequence = ++modelRequestSequence.current;
    const timeout = window.setTimeout(() => {
      setModelLoading(true);
      setModelError("");
      const data: CameraSetupModelInput = {
        imageWidth,
        imageHeight,
        points: markingPoints,
        ...(halfwayGuide ? { halfwayGuide } : {}),
        lengthM,
        widthM,
        cameraHeightM,
      };
      const request = admin
        ? modelAdminCameraSetupPitch(cameraId, data, { signal: controller.signal })
        : modelOwnerCameraSetupPitch(cameraId, data, { signal: controller.signal });
      void request.then((result) => {
        if (controller.signal.aborted || requestSequence !== modelRequestSequence.current) return;
        setModelResult(result);
        setPointErrors(result.perPointErrorPx);
      }).catch((error: unknown) => {
        if (controller.signal.aborted || requestSequence !== modelRequestSequence.current) return;
        setModelError((error as Error)?.message || c.serviceError);
      }).finally(() => {
        if (!controller.signal.aborted && requestSequence === modelRequestSequence.current) setModelLoading(false);
      });
    }, 600);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [admin, cameraId, c.serviceError, dimensions.height, dimensions.length, dimensions.width, dragging, halfwayGuide, imageHeight, imageWidth, points, snapshotId, step]);

  const updatePoint = (name: PointName, point: CameraSetupPoint, shouldPersist = true) => {
    const markingPoints = { ...points };
    delete markingPoints.halfwayNear;
    const next = { ...markingPoints, [name]: { x: Math.max(0, Math.round(point.x)), y: Math.max(0, Math.round(point.y)) } };
    setPoints(next);
    setCalibrationDirty(true);
    setFitResult(null);
    setSaveMessage("");
    if (shouldPersist) persist({ calibrationPoints: next });
  };

  const imagePointFromEvent = (event: React.PointerEvent | React.MouseEvent) => {
    const rect = imageWrapRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return { x: Math.round(((event.clientX - rect.left) / rect.width) * imageWidth), y: Math.round(((event.clientY - rect.top) / rect.height) * imageHeight) };
  };
  const handleCanvasTap = (event: React.MouseEvent<HTMLDivElement>) => {
    if (dragging || !snapshotUrl || (event.target as HTMLElement).closest("button")) return;
    const point = imagePointFromEvent(event);
    if (!point) return;
    const pointName = POINT_ORDER[manualIndex];
    if (!pointName) return;
    const adjusted = pointName === "halfwayFar"
      ? snapPointToHalfwayGuide(point, halfwayGuide)
      : point;
    updatePoint(pointName, adjusted);
    setManualIndex((index) => Math.min(index + 1, POINT_ORDER.length));
  };

  const detectLines = async () => {
    if (!cameraId) return;
    setNotice("");
    setSnapshotId("");
    setPoints({});
    setModelResult(null);
    setModelError("");
    setManualIndex(0);
    setModelLoading(false);
    setDetectionWarnings([]);
    setDetectionComplete(false);
    setCalibrationDirty(true);
    setFitResult(null);
    setSaveMessage("");
    setHalfwayGuide(null);
    try {
      const capture = admin
        ? await captureAdmin.mutateAsync({ cameraId })
        : await captureOwner.mutateAsync({ cameraId, params: { fieldId: resolvedFieldId! } });
      setSnapshotId(capture.snapshotId);
      setPointErrors({});
      const result = admin
        ? await detectAdmin.mutateAsync({ cameraId, data: { snapshotId: capture.snapshotId } })
        : await detectOwner.mutateAsync({ cameraId, data: { snapshotId: capture.snapshotId }, params: { fieldId: resolvedFieldId! } });
      setSnapshotId(capture.snapshotId);
      setImageSize({ width: result.imageWidth, height: result.imageHeight });
      setLineSegments(result.segments);
      setHalfwayGuide(result.halfwayGuide ?? null);
      setDetectionWarnings(result.warnings || []);
      setDetectionComplete(true);
      if (result.corners?.length === 4) {
        const cornerKeys: PointName[] = ["nearLeft", "nearRight", "farRight", "farLeft"];
        const next: Partial<CameraSetupCalibrationPoints> = {};
        result.corners.forEach((point, index) => { next[cornerKeys[index]] = point; });
        if (result.halfway?.far) next.halfwayFar = result.halfway.far;
        setPoints(next);
        persist({ calibrationPoints: next });
        setManualIndex(4);
        setNotice(result.halfwayGuide
          ? `${c.detected} ${c.confidence}: ${Math.round(result.confidence * 100)}%`
          : c.cornersMissingNoGuide);
      } else {
        setPoints({});
        setManualIndex(0);
        setNotice(result.halfwayGuide ? c.cornersMissing : c.cornersMissingNoGuide);
      }
    } catch {
      setNotice(c.serviceError);
    }
  };

  const captureFreshFrameForMarking = async () => {
    if (!cameraId) return;
    setImageZoom(1);
    setNotice(c.snapshotLoading);
    setSnapshotId("");
    setPoints({});
    setCalibrationDirty(true);
    setSaveMessage("");
    setManualIndex(0);
    setLineSegments([]);
    setHalfwayGuide(null);
    setDetectionWarnings([]);
    setDetectionComplete(false);
    setPointErrors({});
    setFitResult(null);
    setModelResult(null);
    setModelError("");
    persist({ calibrationPoints: null });
    try {
      const capture = admin
        ? await captureAdmin.mutateAsync({ cameraId })
        : await captureOwner.mutateAsync({ cameraId, params: { fieldId: resolvedFieldId! } });
      setSnapshotId(capture.snapshotId);
      setNotice("");
    } catch {
      setNotice(c.serviceError);
    }
  };

  const fitPitch = async () => {
    if (!cameraId || !snapshotId || !orderedPointsReady) return;
    setCalibrationDirty(true);
    setSaveMessage("");
    const markingPoints = buildMarkingPoints(points);
    if (!markingPoints) return;
    const inputsKey = calibrationInputsKey(points, dimensions);
    const data: CameraSetupFitInput = {
      snapshotId,
      imageWidth,
      imageHeight,
      points: markingPoints,
      ...(halfwayGuide ? { halfwayGuide } : {}),
      lengthM: Number(dimensions.length), widthM: Number(dimensions.width), cameraHeightM: Number(dimensions.height),
      ...(dimensions.distance ? { distanceFromTouchlineM: Number(dimensions.distance) } : {}),
    };
    try {
      const result = admin
        ? await fitAdmin.mutateAsync({ cameraId, data })
        : await fitOwner.mutateAsync({ cameraId, data, params: { fieldId: resolvedFieldId! } });
      fitInputsRef.current = inputsKey;
      setFitResult(result);
      setPointErrors(result.perPointErrorPx);
      setNotice("");
    } catch {
      setNotice(c.serviceError);
    }
  };

  const saveCalibration = async () => {
    if (!cameraId || !fitResult) return;
    if (fitInputsRef.current !== calibrationInputsKey(points, dimensions)) {
      // The marks or dimensions changed after this fit: it must be recalculated, never saved.
      setFitResult(null);
      return;
    }
    const markingPoints = buildMarkingPoints(points);
    if (!markingPoints) return;
    const data = {
      pitchModel: fitResult.pitchModel, points: markingPoints,
      lengthM: Number(dimensions.length), widthM: Number(dimensions.width), cameraHeightM: Number(dimensions.height),
      distanceFromTouchlineM: dimensions.distance ? Number(dimensions.distance) : null,
      errorPx: fitResult.errorPx, overlayJpegBase64: fitResult.overlayJpegBase64,
    };
    try {
      if (admin) await saveAdmin.mutateAsync({ cameraId, data });
      else await saveOwner.mutateAsync({ cameraId, data, params: { fieldId: resolvedFieldId! } });
      persist({ fieldLengthM: data.lengthM, fieldWidthM: data.widthM, cameraHeightM: data.cameraHeightM, distanceFromTouchlineM: data.distanceFromTouchlineM, calibrationPoints: data.points, onboardingStep: "quality" });
      setCalibrationDirty(false);
      setSaveMessage(c.saved);
      setNotice("");
    } catch {
      setNotice(c.saveError);
    }
  };

  const applyProfile = async (profile: CameraSetupProfile) => {
    if (!cameraId) return;
    if (!window.confirm(c.confirm)) return;
    setSelectedProfile(profile.id);
    setApplyingProfileId(profile.id);
    setApplyMessage("");
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 130_000);
    try {
      const result = admin
        ? await applyAdminCameraSetupProfile(cameraId, { id: profile.id }, { signal: controller.signal })
        : await applyOwnerCameraSetupProfile(cameraId, { id: profile.id }, { fieldId: resolvedFieldId! }, { signal: controller.signal });
      if (result.ok && result.applied) {
        setApplyMessage(result.message || c.applied);
        setAppliedProfileId(profile.id);
        const scope = admin ? "admin" : "owner";
        void queryClient.invalidateQueries({ queryKey: ["camera-setup-profiles", scope, cameraId] });
        void queryClient.invalidateQueries({ queryKey: ["camera-setup-health", scope, cameraId] });
        persist({ qualityProfile: profile.id });
      } else setApplyMessage(result.message || c.applyError);
    } catch (error) {
      setApplyMessage(controller.signal.aborted ? c.applyTimeout : (error as Error)?.message || c.applyError);
    } finally {
      window.clearTimeout(timeout);
      setApplyingProfileId("");
    }
  };

  const finish = async () => {
    if (!cameraId) return;
    try {
      if (admin) await finishAdmin.mutateAsync({ cameraId });
      else await finishOwner.mutateAsync({ cameraId, params: { fieldId: resolvedFieldId! } });
      persist({ onboardingStep: "complete" });
      setStep("watch");
      setNotice(c.finished);
    } catch {
      setNotice(c.genericError);
    }
  };

  const stopPreview = async () => {
    setLiveStopped(true);
    setLiveSource(null);
    if (!liveStartedByWizard.current || !cameraId) return;
    try {
      if (admin) await stopAdminRef.current({ cameraId });
      else await stopOwnerRef.current({ cameraId, params: { fieldId: resolvedFieldId } });
      liveStartedByWizard.current = false;
      setLiveError("");
      void queryClient.invalidateQueries({ queryKey: ["camera-setup-health", admin ? "admin" : "owner", cameraId] });
    } catch (error) {
      setLiveError((error as Error).message || c.genericError);
    }
  };

  const retryLive = async () => {
    if (!cameraId) return;
    setLiveStopped(false);
    setLiveError("");
    try {
      if (!health?.live.playing && !liveStartedByWizard.current) {
        if (admin) await startAdminRef.current({ cameraId });
        else await startOwnerRef.current({ cameraId, params: { fieldId: resolvedFieldId } });
        liveStartedByWizard.current = true;
        void queryClient.invalidateQueries({ queryKey: ["camera-setup-health", admin ? "admin" : "owner", cameraId] });
      }
      const source = await fetchLiveSource(liveCameraAlias(cameraId), "hls");
      if (!source.status.live) throw new Error(source.message || c.liveUnavailable);
      setLiveSource(source);
    } catch (error) {
      setLiveError((error as Error).message || c.liveUnavailable);
    }
  };

  const downloadModel = () => {
    const model = fitResult?.pitchModel ?? currentCamera?.pitchModel;
    if (!admin || !model) return;
    const blob = new Blob([JSON.stringify(model, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${cameraId}-pitch-model.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const currentStep = STEPS.indexOf(step);
  const canContinue = () => {
    if (step === "camera") return !!cameraId && !!resolvedFieldId;
    if (step === "connection") return !!status?.online;
    if (step === "field") return orderedPointsReady;
    if (step === "dimensions") {
      const length = Number(dimensions.length);
      const width = Number(dimensions.width);
      const height = Number(dimensions.height);
      return Number.isFinite(length) && length >= 15 && length <= 120
        && Number.isFinite(width) && width >= 10 && width <= 90
        && Number.isFinite(height) && height >= 1 && height <= 20
        && (!dimensions.distance || (Number(dimensions.distance) >= 0 && Number(dimensions.distance) <= 100));
    }
    if (step === "fit") return !calibrationDirty && (!!currentCamera?.pitchModel || saveMessage === c.saved);
    if (step === "quality") return hasUsableQualityProfile(profiles?.current, currentCamera?.qualityProfile, appliedProfileId);
    return true;
  };
  const next = () => {
    if (!canContinue()) {
      setNotice(step === "field" ? c.pointsRequired : step === "dimensions" ? c.validation : c.genericError);
      return;
    }
    const following = STEPS[Math.min(currentStep + 1, STEPS.length - 1)];
    if (step === "camera" && resolvedFieldId) persist({ fieldId: resolvedFieldId });
    if (step === "dimensions") persist({ fieldLengthM: Number(dimensions.length), fieldWidthM: Number(dimensions.width), cameraHeightM: Number(dimensions.height), distanceFromTouchlineM: dimensions.distance ? Number(dimensions.distance) : null });
    goStep(following);
  };

  const chooseCamera = (id: string) => {
    setCameraId(id);
    setAppliedProfileId("");
    setApplyingProfileId("");
    setImageZoom(1);
    setSnapshotId("");
    setHalfwayGuide(null);
    setFitResult(null);
    setCalibrationDirty(false);
    setSaveMessage("");
    setPointErrors({});
    setPoints({});
    setModelResult(null);
    setModelError("");
    const selected = cameraList?.cameras.find((item) => item.id === id);
    setFieldId(selected?.fieldId ?? initialFieldId);
    if (selected?.onboardingStep) setStep(getCameraSetupStep(selected.onboardingStep));
    else setStep("camera");
  };

  const addCamera = async (values: NewCameraValues) => {
    if (!values.id || !values.name || !values.fieldId) return;
    try {
      const result = await createCamera.mutateAsync({ data: { id: values.id, name: values.name, model: values.model || null, host: values.host || null, fieldId: Number(values.fieldId) } });
      setCameraId(result.id);
      setFieldId(result.fieldId ?? Number(values.fieldId));
      setStep("camera");
      setNewCameraOpen(false);
      setNotice(c.savedStep);
      newCameraForm.reset({ id: "", name: "", model: "Reolink Duo 3", host: "", fieldId: "" });
      void adminList.refetch();
    } catch (error) {
      setNotice((error as Error)?.message || c.genericError);
    }
  };

  const pointLabels: Record<PointName, string> = { nearLeft: c.nearLeft, nearRight: c.nearRight, farRight: c.farRight, farLeft: c.farLeft, halfwayFar: c.halfwayFar };
  const pointColors: Record<PointName, string> = { nearLeft: "#d4ff4f", nearRight: "#2fd8c4", farRight: "#d4ff4f", farLeft: "#2fd8c4", halfwayFar: "#f3b66b" };
  const markingWarnings = [...new Set([...detectionWarnings, ...(modelResult?.warnings ?? [])])];
  const fitOverlayImage = fitResult?.overlayJpegBase64
    ? `data:image/jpeg;base64,${fitResult.overlayJpegBase64}`
    : overlayUrl;
  const fitPolylines = fitResult?.polylines ?? modelResult?.polylines;
  const refreshSnapshot = () => {
    setSnapshotId("");
    setImageZoom(1);
    setPoints({});
    setCalibrationDirty(true);
    setSaveMessage("");
    setManualIndex(0);
    setLineSegments([]);
    setHalfwayGuide(null);
    setDetectionWarnings([]);
    setDetectionComplete(false);
    setFitResult(null);
    setModelResult(null);
    setModelError("");
    setPointErrors({});
    persist({ calibrationPoints: null });
    if (admin) void adminSnapshot.refetch(); else void ownerSnapshot.refetch();
  };

  return (
    <main ref={mainRef} dir={ar ? "rtl" : "ltr"} className="min-h-[100dvh] bg-void px-3 py-5 text-text sm:px-6 sm:py-8" data-testid="camera-setup-wizard">
      <div className="mx-auto w-full max-w-6xl">
        <header className="mb-5 flex flex-col gap-4 sm:mb-7 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="mb-2 flex items-center gap-2 text-[10px] font-bold uppercase tracking-[.19em] text-turf"><span className="h-px w-7 bg-turf" />SOCCERWATCH / {c.fixedCamera}</div>
            <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">{c.title}</h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-text">{c.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link href={admin ? "/admin/camera-setup/new" : "/owner/camera-setup/new"} data-testid="link-add-new-camera" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-turf/35 bg-turf/10 px-4 text-sm font-bold text-turf transition-colors hover:bg-turf/15">
              <Plus className="h-4 w-4" />{locale === "ar" ? "إضافة كاميرا جديدة" : "Add a new camera"}
            </Link>
            {camera && <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5 text-start"><div className="text-[10px] uppercase tracking-wider text-muted-text">{camera.fieldName || c.field}</div><div className="mt-0.5 text-sm font-bold">{camera.name}</div></div>}
          </div>
        </header>

        <nav aria-label={c.progress} className="mb-5 rounded-2xl border border-line bg-surface p-3 sm:p-4">
          <div className="mb-3 flex items-center justify-between text-xs"><span className="font-semibold text-text">{c.progress}</span><span className="font-mono text-muted-text">{String(currentStep + 1).padStart(2, "0")} / 07</span></div>
          <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-raised"><div className="h-full rounded-full bg-floodlight transition-[width] duration-300" style={{ width: `${((currentStep + 1) / STEPS.length) * 100}%` }} /></div>
          <ol className="grid grid-cols-7 gap-1">
            {STEPS.map((key, index) => <li key={key} className="min-w-0">
              <button type="button" data-testid={`button-camera-setup-step-${key}`} onClick={() => index <= currentStep && goStep(key)} disabled={index > currentStep} className={`flex min-h-12 w-full flex-col items-center justify-center gap-1 rounded-lg px-0.5 text-center text-[9px] leading-tight transition-colors sm:flex-row sm:justify-start sm:gap-2 sm:px-2 sm:text-xs ${index === currentStep ? "bg-raised text-text" : index < currentStep ? "text-turf" : "text-muted-text/60"}`} aria-current={index === currentStep ? "step" : undefined}>
                <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[9px] font-bold ${index < currentStep ? "border-turf bg-turf text-void" : index === currentStep ? "border-floodlight text-floodlight" : "border-line"}`}>{index < currentStep ? <Check className="h-3 w-3" /> : index + 1}</span><span className="truncate">{c.steps[index]}</span>
              </button>
            </li>)}
          </ol>
        </nav>

        {listLoading ? <Skeleton /> : listError ? <ErrorPanel title={c.error} retry={() => void (admin ? adminList.refetch() : ownerList.refetch())} copy={c.retry} /> : (
          <section className="overflow-hidden rounded-2xl border border-line bg-surface shadow-xl shadow-black/10">
            <div className="border-b border-line px-4 py-5 sm:px-7 sm:py-6">
              <p className="font-mono text-[10px] uppercase tracking-[.17em] text-turf">{c.stepOf} {String(currentStep + 1).padStart(2, "0")} / 07</p>
              <h2 className="mt-2 font-display text-2xl font-bold sm:text-3xl">{stepTitle(step, c)}</h2>
              <p className="mt-1.5 max-w-3xl text-sm leading-6 text-muted-text">{stepHelp(step, c)}</p>
            </div>
            <div className="min-h-[320px] p-4 sm:p-7">
              {!cameraList?.cameras.length ? <EmptyState text={c.empty} /> : null}
              {step === "camera" && (
                <div className="grid gap-5 lg:grid-cols-[1.1fr_.9fr]">
                  <div className="space-y-4">
                    <label className="block text-xs font-bold">{c.camera}<span className="mt-2 block relative">
                      <select data-testid="select-setup-camera" value={cameraId} onChange={(event) => chooseCamera(event.target.value)} className="min-h-12 w-full appearance-none rounded-xl border border-line bg-raised px-4 text-sm text-text outline-none focus:border-turf/60" aria-label={c.camera}>
                        <option value="">{c.camera}</option>{cameraList?.cameras.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.id}{item.fieldName ? ` · ${item.fieldName}` : ""}</option>)}
                      </select><ChevronDown className="pointer-events-none absolute end-4 top-4 h-4 w-4 text-muted-text" />
                    </span></label>
                    <label className="block text-xs font-bold">{c.field}<span className="mt-2 block relative">
                      <select data-testid="select-setup-field" value={resolvedFieldId ?? ""} onChange={(event) => setFieldId(event.target.value ? Number(event.target.value) : undefined)} className="min-h-12 w-full appearance-none rounded-xl border border-line bg-raised px-4 text-sm text-text outline-none focus:border-turf/60" aria-label={c.field}>
                        <option value="">{c.selectField}</option>{fields.filter((field) => !field.cameraId || field.cameraId === cameraId).map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
                      </select><ChevronDown className="pointer-events-none absolute end-4 top-4 h-4 w-4 text-muted-text" />
                    </span></label>
                    {camera && <div className="rounded-xl border border-line bg-raised p-4"><div className="flex items-center justify-between gap-2"><div><p className="text-xs font-bold">{camera.name}</p><p className="mt-1 text-[11px] text-muted-text">{camera.model || "—"} · {camera.host || "—"}</p></div><StatusPill online={status?.online ?? false} label={status?.online ? c.online : c.offline} /></div></div>}
                  </div>
                  <div className="rounded-xl border border-line bg-raised/70 p-4 sm:p-5">
                    <Link href={admin ? "/admin/camera-setup/new" : "/owner/camera-setup/new"} data-testid="button-add-camera" className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-turf/30 bg-turf/10 px-4 text-sm font-bold text-turf hover:bg-turf/15"><Plus className="h-4 w-4" />{c.addCamera}</Link>
                    {admin
                      ? <button type="button" data-testid="button-register-camera-manually" aria-expanded={newCameraOpen} onClick={() => setNewCameraOpen((value) => !value)} className="mt-2 min-h-8 text-xs font-medium text-muted-text underline decoration-dotted underline-offset-2 hover:text-text">{newCameraOpen ? c.hideManual : c.registerManual}</button>
                      : <p className="mt-3 flex items-start gap-2 text-xs leading-5 text-muted-text"><LockKeyhole className="mt-0.5 h-4 w-4 shrink-0 text-turf" />{c.cameraHelp}</p>}
                    {newCameraOpen && admin && <Form {...newCameraForm}>
                      <form onSubmit={newCameraForm.handleSubmit(addCamera)} className="mt-4 grid gap-3">
                        <h3 className="text-sm font-bold">{c.addTitle}</h3>
                        {(["id", "name", "model", "host"] as const).map((name) => <FormField key={name} control={newCameraForm.control} name={name} render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-[11px] font-semibold text-muted-text">{c[name === "id" ? "cameraId" : name]}</FormLabel>
                            <FormControl><Input data-testid={`input-new-camera-${name}`} {...field} required={name === "id" || name === "name"} placeholder={name === "id" ? "camera4" : name === "model" ? "Reolink Duo 3" : name === "host" ? "192.168.1.40" : ""} className="min-h-11 rounded-lg border-line bg-surface px-3 text-sm text-text" /></FormControl>
                          </FormItem>
                        )} />)}
                        <FormField control={newCameraForm.control} name="fieldId" render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-[11px] font-semibold text-muted-text">{c.field}</FormLabel>
                            <FormControl>
                              <select data-testid="select-new-camera-field" required {...field} className="min-h-11 rounded-lg border border-line bg-surface px-3 text-sm text-text">
                                <option value="">{c.selectField}</option>{fields.map((fieldOption) => <option key={fieldOption.id} value={fieldOption.id}>{fieldOption.name}</option>)}
                              </select>
                            </FormControl>
                          </FormItem>
                        )} />
                        <div className="flex gap-2">
                          <button type="submit" data-testid="button-create-camera" disabled={createCamera.isPending} className="min-h-11 flex-1 rounded-lg bg-floodlight px-3 text-sm font-bold text-void disabled:opacity-60">{createCamera.isPending ? c.loading : c.create}</button>
                          <button type="button" data-testid="button-cancel-camera-create" onClick={() => setNewCameraOpen(false)} className="min-h-11 rounded-lg border border-line px-3 text-sm font-semibold">{c.cancel}</button>
                        </div>
                      </form>
                    </Form>}
                  </div>
                </div>
              )}

              {step === "connection" && <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
                <div className="overflow-hidden rounded-2xl border border-line bg-void">
                  {snapshotUrl ? <img src={snapshotUrl} alt={c.snapshot} className="aspect-video w-full object-contain" /> : <div className="grid aspect-video place-items-center text-center text-sm text-muted-text">{snapshotLoading ? <span><LoaderCircle className="mx-auto mb-2 h-5 w-5 animate-spin text-turf" />{c.snapshotLoading}</span> : c.snapshotError}</div>}
                </div>
                <aside className="space-y-3">
                  <div className={`rounded-xl border p-4 ${status?.online ? "border-turf/30 bg-turf/5" : "border-live/25 bg-live/5"}`}>
                    <div className="flex items-center gap-2 text-sm font-bold">{status?.online ? <CircleCheck className="h-5 w-5 text-turf" /> : <WifiOff className="h-5 w-5 text-live" />}{status?.online ? c.online : c.offline}</div>
                  <div className="mt-3 text-xs text-muted-text">{c.firmware}: <span className="font-mono text-text">{status?.firmware || health?.firmware || "—"}</span></div>
                    {!status?.online && <div className="mt-3 space-y-2 text-xs leading-5 text-muted-text"><p className="flex gap-2"><span className="text-floodlight">01</span>{c.powered}</p><p className="flex gap-2"><span className="text-floodlight">02</span>{c.wifi}</p><p className="mt-2 border-t border-line pt-2 text-live">{c.serviceError}</p></div>}
                  </div>
                  <button type="button" data-testid="button-refresh-camera-snapshot" onClick={refreshSnapshot} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-line bg-raised px-4 text-sm font-bold hover:border-turf/40"><RefreshCw className="h-4 w-4" />{c.snapshot}</button>
                </aside>
              </div>}

              {step === "field" && <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap gap-2">
                      <button data-testid="button-detect-pitch-lines" type="button" disabled={captureAdmin.isPending || captureOwner.isPending || detectAdmin.isPending || detectOwner.isPending} onClick={() => void detectLines()} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-floodlight px-4 text-sm font-bold text-void disabled:opacity-60"><Focus className="h-4 w-4" />{captureAdmin.isPending || captureOwner.isPending || detectAdmin.isPending || detectOwner.isPending ? c.detecting : c.detect}</button>
                      <button type="button" data-testid="button-mark-field-by-hand" disabled={captureAdmin.isPending || captureOwner.isPending} onClick={() => void captureFreshFrameForMarking()} className="min-h-11 rounded-xl border border-line px-4 text-sm font-bold hover:bg-raised disabled:opacity-60">{c.hand}</button>
                  <button type="button" data-testid="button-clear-field-points" onClick={() => { setPoints({}); setManualIndex(0); setModelResult(null); setModelError(""); setLineSegments([]); setHalfwayGuide(null); setDetectionWarnings([]); setDetectionComplete(false); setPointErrors({}); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); persist({ calibrationPoints: null }); }} className="min-h-11 rounded-xl border border-line px-3 text-xs font-semibold text-muted-text hover:text-text">{c.removePoints}</button>
                  </div>
                  <button type="button" data-testid="button-capture-fresh-snapshot" disabled={captureAdmin.isPending || captureOwner.isPending} onClick={() => void captureFreshFrameForMarking()} className="inline-flex min-h-10 items-center gap-2 self-start rounded-lg px-2 text-xs font-semibold text-muted-text hover:text-text disabled:opacity-60"><RotateCw className="h-3.5 w-3.5" />{c.snapshot}</button>
                </div>
                {notice && <Notice text={notice} />}
                <Notice text={c.halfwayAccuracy} positive />
                 {(detectionComplete || modelResult || modelError) && <div className="rounded-xl border border-floodlight/20 bg-floodlight/5 p-3"><p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-floodlight">{c.warnings}</p>{markingWarnings.length ? markingWarnings.map((warning, index) => <p key={index} className="text-xs leading-5 text-muted-text">{warning}</p>) : !modelError ? <p className="text-xs text-muted-text">{c.noWarnings}</p> : null}{modelError && <p className="text-xs leading-5 text-live">{modelError}</p>}</div>}
                <div className="grid gap-4">
                  <div className="space-y-2">
                    <div className="flex items-center justify-end gap-2">
                      <button type="button" data-testid="button-camera-setup-zoom-out" aria-label={c.zoomOut} onClick={() => setImageZoom((value) => Math.max(1, value - 0.5))} disabled={imageZoom <= 1} className="grid h-10 w-10 place-items-center rounded-lg border border-line text-sm font-bold disabled:opacity-40">−</button>
                      <span className="min-w-12 text-center font-mono text-xs text-muted-text" aria-live="polite">{Math.round(imageZoom * 100)}%</span>
                      <button type="button" data-testid="button-camera-setup-zoom-in" aria-label={c.zoomIn} onClick={() => setImageZoom((value) => Math.min(3, value + 0.5))} disabled={imageZoom >= 3} className="grid h-10 w-10 place-items-center rounded-lg border border-line text-sm font-bold disabled:opacity-40">+</button>
                      <button type="button" data-testid="button-camera-setup-zoom-reset" onClick={() => setImageZoom(1)} className="min-h-10 rounded-lg border border-line px-3 text-xs font-semibold">{c.zoomReset}</button>
                    </div>
                    <div
                      onClick={handleCanvasTap}
                      style={{ aspectRatio: `${imageWidth} / ${imageHeight}`, touchAction: imageZoom > 1 ? "pan-x pan-y" : "none" }}
                      className="relative overflow-auto rounded-xl border border-line bg-void"
                      aria-label={c.fieldTitle}
                    >
                      <div ref={imageWrapRef} style={{ aspectRatio: `${imageWidth} / ${imageHeight}`, width: `${imageZoom * 100}%` }} className="relative">
                    {snapshotUrl ? <img src={snapshotUrl} alt={c.fieldTitle} onLoad={(event) => setImageSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} className="absolute inset-0 block h-full w-full select-none object-fill" draggable={false} /> : <div className="grid h-full place-items-center text-xs text-muted-text">{snapshotLoading || (captureAdmin.isPending || captureOwner.isPending) ? c.snapshotLoading : c.snapshotError}</div>}
                    {snapshotUrl && <svg viewBox={`0 0 ${imageWidth} ${imageHeight}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible pointer-events-none">
                      {lineSegments.map((raw, index) => {
                        const segment = raw as { x1?: number; y1?: number; x2?: number; y2?: number };
                        return Number.isFinite(segment.x1) && Number.isFinite(segment.y1) && Number.isFinite(segment.x2) && Number.isFinite(segment.y2)
                          ? <line key={index} x1={segment.x1} y1={segment.y1} x2={segment.x2} y2={segment.y2} stroke="#d4ff4f" strokeWidth="3" vectorEffect="non-scaling-stroke" opacity=".28" />
                          : null;
                      })}
                      {halfwayGuide && <HalfwayGuideLine guide={halfwayGuide} />}
                      {modelResult?.polylines && <g opacity={modelLoading ? 0.28 : 1}><PitchModelPolylineOverlay polylines={modelResult.polylines} opacity={1} /></g>}
                      {POINT_ORDER.slice(0, 4).map((key) => points[key] && <circle key={key} cx={points[key]!.x} cy={points[key]!.y} r="8" fill={(pointErrors[key] ?? 0) > 40 ? "#ff5a3c" : pointColors[key]} opacity=".9" />)}
                    </svg>}
                    {snapshotUrl && POINT_ORDER.map((key, index) => {
                      const point = points[key];
                      if (!point) return null;
                      const pointError = pointErrors[key];
                      const pointHasLargeError = pointError != null && pointError > 40;
                      return <button key={key} type="button" data-testid={`button-camera-field-point-${key}`} aria-label={`${pointLabels[key]}${pointError != null ? ` · ${pointError.toFixed(1)} px` : ""} · ${c.magnify}`} onPointerDown={(event) => { event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); setDragging(key); }} onPointerMove={(event) => { if (dragging !== key) return; const updated = imagePointFromEvent(event); if (updated) { updatePoint(key, updated, false); setDragPosition({ x: updated.x / imageWidth * 100, y: updated.y / imageHeight * 100 }); } }} onPointerUp={() => { if (points[key]) persist({ calibrationPoints: points }); setDragging(null); setDragPosition(null); }} style={{ left: `${point.x / imageWidth * 100}%`, top: `${point.y / imageHeight * 100}%`, backgroundColor: pointHasLargeError ? "#ff5a3c" : pointColors[key] }} className="absolute z-10 grid h-9 w-9 -translate-x-1/2 -translate-y-1/2 touch-none place-items-center rounded-full border-2 border-void text-[10px] font-black text-void shadow-lg ring-2 ring-white/70">{index < 4 ? index + 1 : "•"}</button>;
                    })}
                    {dragging && dragPosition && snapshotUrl && <div aria-hidden="true" className="pointer-events-none absolute z-20 h-24 w-24 -translate-x-1/2 -translate-y-[125%] rounded-full border-2 border-floodlight shadow-xl" style={{ left: `${dragPosition.x}%`, top: `${dragPosition.y}%`, backgroundImage: `url("${snapshotUrl}")`, backgroundSize: "300% 300%", backgroundPosition: `${dragPosition.x}% ${dragPosition.y}%` }} />}
                     {(!orderedPointsReady || !points.halfwayFar) && <div className="pointer-events-none absolute bottom-3 start-3 rounded-lg bg-void/85 px-3 py-2 text-xs font-semibold text-text backdrop-blur">{orderedPointsReady ? `${c.optional}: ${c.halfwayFar}` : `${c.nextPoint}: ${pointLabels[POINT_ORDER[manualIndex] ?? POINT_ORDER[4]]}`}</div>}
                      </div>
                    </div>
                  </div>
                  <aside className="space-y-3">
                    <div className="rounded-xl border border-line bg-raised p-4">
                      <div className="mb-3 flex items-center justify-between"><h3 className="text-xs font-bold">{c.currentPoint}</h3><Expand className="h-4 w-4 text-turf" /></div>
                      <CameraPerspectiveDiagram c={c} />
                      <p className="mt-3 text-[11px] leading-5 text-muted-text">{c.fieldHelp}</p>
                    </div>
                    <div className="rounded-xl border border-line p-3">
                      <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-muted-text">{c.halfway}</p>
                      {POINT_ORDER.map((key, index) => <div key={key} className="flex items-center gap-2 py-1.5 text-xs"><span className={`grid h-5 w-5 place-items-center rounded-full text-[9px] font-bold ${points[key] ? "bg-turf text-void" : "bg-raised text-muted-text"}`}>{points[key] ? <Check className="h-3 w-3" /> : index + 1}</span><span className={`min-w-0 flex-1 ${points[key] ? "text-text" : "text-muted-text"}`}>{pointLabels[key]}</span>{pointErrors[key] != null && <span className={`font-mono text-[10px] font-bold ${pointErrors[key]! > 40 ? "text-live" : "text-muted-text"}`}>{pointErrors[key]!.toFixed(1)} px</span>}</div>)}
                    </div>
                  </aside>
                </div>
              </div>}

              {step === "dimensions" && <div className="grid gap-5 lg:grid-cols-[1fr_300px]">
                <div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <DimensionField testId="input-field-length" label={c.length} value={dimensions.length} min={15} max={120} onChange={(value) => { setDimensions((current) => ({ ...current, length: value })); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); }} />
                    <DimensionField testId="input-field-width" label={c.width} value={dimensions.width} min={10} max={90} onChange={(value) => { setDimensions((current) => ({ ...current, width: value })); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); }} />
                    <DimensionField testId="input-camera-height" label={c.height} value={dimensions.height} min={1} max={20} onChange={(value) => { setDimensions((current) => ({ ...current, height: value })); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); }} />
                    <label className="grid content-start gap-2 text-xs font-bold">{c.distance}<span className="text-[10px] font-normal text-muted-text">{c.optional}</span><span className="relative"><input data-testid="input-camera-distance" type="number" min="0" max="100" step="0.1" value={dimensions.distance} onChange={(event) => { setDimensions((current) => ({ ...current, distance: event.target.value })); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); }} className="min-h-12 w-full rounded-xl border border-line bg-raised px-4 pe-10 text-sm outline-none focus:border-turf/60" /><span className="absolute end-3 top-4 text-xs text-muted-text">{c.meters}</span></span></label>
                  </div>
                  {notice && <p className="mt-3 text-xs text-live">{notice}</p>}
                </div>
                <aside className="rounded-xl border border-line bg-raised p-4">
                  <h3 className="mb-3 flex items-center gap-2 text-xs font-bold"><Ruler className="h-4 w-4 text-turf" />{c.preset}</h3>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-1">
                    {PRESETS.map(([name, length, width]) => <button key={name} type="button" data-testid={`button-field-size-${name}`} onClick={() => { setDimensions((value) => ({ ...value, length, width })); setCalibrationDirty(true); setFitResult(null); setSaveMessage(""); }} className={`flex min-h-11 items-center justify-between rounded-lg border px-3 text-start text-xs font-semibold transition-colors ${dimensions.length === length && dimensions.width === width ? "border-turf/40 bg-turf/10 text-turf" : "border-line bg-surface hover:border-turf/30"}`}><span>{name}</span><span className="font-mono text-muted-text">{length} × {width}</span></button>)}
                  </div>
                  <div className="mt-3 flex items-start gap-2 rounded-lg border border-floodlight/20 bg-floodlight/5 p-3 text-[11px] leading-5 text-muted-text"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-floodlight" />{c.dimensionsHelp}</div>
                </aside>
              </div>}

              {step === "fit" && <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_290px]">
                <div className="grid gap-3 lg:grid-cols-2">
                  <figure className="min-w-0 space-y-2">
                    <figcaption className="text-xs font-semibold text-muted-text">{c.curvedModel}</figcaption>
                    <PitchModelSnapshotPreview imageUrl={snapshotUrl} alt={c.snapshotLoading} imageWidth={imageWidth} imageHeight={imageHeight} polylines={fitPolylines} testId="fit-curved-model-preview" />
                  </figure>
                  <figure className="min-w-0 space-y-2">
                    <figcaption className="text-xs font-semibold text-muted-text">{c.fitOverlay}</figcaption>
                    <div className="relative w-full overflow-hidden rounded-xl border border-line bg-void" style={{ aspectRatio: `${imageWidth} / ${imageHeight}` }}>
                      {fitOverlayImage ? <img src={fitOverlayImage} alt={c.fitTitle} className="absolute inset-0 h-full w-full object-fill" /> : <div className="grid h-full place-items-center text-xs text-muted-text">{c.snapshotLoading}</div>}
                    </div>
                  </figure>
                </div>
                <aside className="space-y-3">
                  {!fitResult && <button type="button" data-testid="button-calculate-pitch-fit" disabled={!orderedPointsReady || !snapshotId || fitAdmin.isPending || fitOwner.isPending} onClick={() => void fitPitch()} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-floodlight px-4 text-sm font-bold text-void disabled:opacity-50"><Focus className="h-4 w-4" />{fitAdmin.isPending || fitOwner.isPending ? c.fitting : c.runFit}</button>}
                  {fitResult && <div className={`rounded-xl border p-4 ${fitResult.errorPx < 8 ? "border-turf/35 bg-turf/5" : fitResult.errorPx < 20 ? "border-floodlight/30 bg-floodlight/5" : "border-live/30 bg-live/5"}`}>
                    <div className="flex items-center gap-2 text-sm font-bold">{fitResult.errorPx < 8 ? <CircleCheck className="h-5 w-5 text-turf" /> : fitResult.errorPx < 20 ? <AlertTriangle className="h-5 w-5 text-floodlight" /> : <CircleX className="h-5 w-5 text-live" />}{fitResult.errorPx < 8 ? c.good : fitResult.errorPx < 20 ? c.fair : c.redo}</div>
                    <div className="mt-3 flex items-end gap-2"><span className="font-display text-4xl font-bold tabular-nums">{fitResult.errorPx.toFixed(1)}</span><span className="pb-1 text-xs text-muted-text">{c.pixelError} px</span></div>
                    {fitResult.method && <p className="mt-2 text-[11px] text-muted-text">{c.fitMethod}: <span className="font-semibold text-text">{fitResult.method === "duo3-lens" ? c.duo3Lens : c.homography}</span></p>}
                    {fitResult.placement && <div className="mt-3 border-t border-line pt-3">
                      <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-muted-text">{c.placement}</p>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px]">
                        <HealthRow label={c.yaw} value={fmtPlacement(fitResult.placement.yawDeg, "°")} />
                        <HealthRow label={c.tilt} value={fmtPlacement(fitResult.placement.tiltDeg, "°")} />
                        <HealthRow label={c.roll} value={fmtPlacement(fitResult.placement.rollDeg, "°")} />
                        <HealthRow label={c.cameraOffset} value={fmtPlacement(fitResult.placement.cameraXM, " m")} />
                        <HealthRow label={c.distance} value={fmtPlacement(fitResult.placement.distanceBehindNearTouchlineM, " m")} />
                        <HealthRow label={c.height} value={fmtPlacement(fitResult.placement.heightM, " m")} />
                      </div>
                    </div>}
                      {!!Object.keys(pointErrors).length && <div className="mt-3 border-t border-line pt-3">
                      <p className="mb-1 text-[10px] font-bold uppercase tracking-wider">{c.pointError}</p>
                        {Object.entries(pointErrors).map(([name, value]) => <HealthRow key={name} label={pointLabels[name as PointName] || name} value={`${Number(value).toFixed(1)} px`} good={largestErrorPoint?.name !== name} danger={largestErrorPoint?.name === name} />)}
                    </div>}
                    {!!fitResult.warnings.length && <div className="mt-3 border-t border-line pt-3"><p className="mb-1 text-[10px] font-bold uppercase tracking-wider">{c.warnings}</p>{fitResult.warnings.map((warning, index) => <p key={index} className="text-xs leading-5 text-muted-text">{warning}</p>)}</div>}
                    <button type="button" data-testid="button-redo-pitch-fit" onClick={() => { setFitResult(null); setSaveMessage(""); }} className="mt-3 min-h-10 w-full rounded-lg border border-line text-xs font-bold">{c.redo}</button>
                  </div>}
                  {notice && <Notice text={notice} />}
                  {saveMessage && <p className="flex items-center gap-2 text-xs font-bold text-turf"><CheckCircle2 className="h-4 w-4" />{saveMessage}</p>}
                  {fitResult && <button type="button" data-testid="button-save-pitch-calibration" disabled={saveAdmin.isPending || saveOwner.isPending || fitResult.errorPx >= 20} onClick={() => void saveCalibration()} className="min-h-12 w-full rounded-xl bg-turf px-4 text-sm font-bold text-void disabled:opacity-50">{saveAdmin.isPending || saveOwner.isPending ? c.saving : c.save}</button>}
                  {admin && (fitResult?.pitchModel || currentCamera?.pitchModel) && <button type="button" data-testid="button-download-pitch-model" onClick={downloadModel} className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-line text-xs font-semibold hover:bg-raised"><Download className="h-4 w-4" />{c.download}</button>}
                </aside>
              </div>}

              {step === "quality" && <div className="space-y-4">
                <div className="flex items-start gap-3 rounded-xl border border-turf/20 bg-turf/5 p-4 text-xs leading-5 text-muted-text"><Signal className="mt-0.5 h-4 w-4 shrink-0 text-turf" /><span>{c.qualityHelp} {admin ? c.adminOnly : c.ownerOnly}<strong className="mt-1 block font-semibold text-turf">{c.profileTarget}</strong></span></div>
                {(admin ? adminProfiles.isLoading : ownerProfiles.isLoading) ? <Skeleton rows={3} /> : null}
                {(admin ? adminProfiles.isError : ownerProfiles.isError) && <ErrorPanel title={c.serviceError} retry={() => void (admin ? adminProfiles.refetch() : ownerProfiles.refetch())} copy={c.retry} />}
                {!(admin ? adminProfiles.isError : ownerProfiles.isError) && profiles?.profiles.filter((profile) => admin || profile.status === "tested").length ? <div className="grid gap-3 lg:grid-cols-2">
                  {profiles.profiles.filter((profile) => admin || profile.status === "tested").map((profile) => <ProfileCard key={profile.id} profile={profile} recommended={profiles.recommended === profile.id} current={profiles.current === profile.id} selected={selectedProfile === profile.id} copy={c} allowUntested={admin} onApply={() => void applyProfile(profile)} pending={applyingProfileId === profile.id} disabled={!!applyingProfileId} />)}
                </div> : !(admin ? adminProfiles.isLoading || adminProfiles.isError : ownerProfiles.isLoading || ownerProfiles.isError) ? <EmptyState text={c.profileUnavailable} /> : null}
                {!!applyingProfileId && <div role="status" className="rounded-xl border border-turf/25 bg-turf/5 p-4">
                  <div className="flex items-center gap-2 text-sm font-bold text-text"><LoaderCircle className="h-4 w-4 animate-spin text-turf" />{c.applying}</div>
                  <p className="mt-2 text-xs leading-5 text-muted-text">{c.applyingLong}</p>
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-raised"><div className="h-full w-1/3 animate-pulse rounded-full bg-turf" /></div>
                </div>}
                {applyMessage && <Notice text={applyMessage} positive={applyMessage.includes(c.applied) || applyMessage.includes("applied")} />}
              </div>}

              {step === "watch" && <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_280px]">
                <div>
                  {liveSource?.url ? <HlsPlayer url={liveSource.url} label={camera?.name || cameraId} retryOnNetworkError controls showDvrControls={false} /> : <div className="grid aspect-video place-items-center rounded-xl border border-line bg-void p-6 text-center text-sm text-muted-text"><div><Radio className="mx-auto mb-3 h-7 w-7 text-live" />{liveError || (startAdminLive.isPending || startOwnerLive.isPending ? c.liveStarting : c.liveUnavailable)}</div></div>}
                  {!liveSource?.url && <button type="button" data-testid="button-retry-live-preview" onClick={() => void retryLive()} disabled={startAdminLive.isPending || startOwnerLive.isPending} className="mt-2 min-h-10 rounded-lg border border-line px-3 text-xs font-bold hover:bg-raised disabled:opacity-50">{c.retry}</button>}
                  <p className="mt-3 text-xs text-muted-text">{liveSource ? c.liveReady : c.watchHelp}</p>
                </div>
                <aside className="space-y-3">
                  <div className="rounded-xl border border-line bg-raised p-4">
                    <h3 className="mb-3 flex items-center gap-2 text-sm font-bold"><Activity className="h-4 w-4 text-turf" />{c.health}</h3>
                    <div className="space-y-2 text-xs">
                      <HealthRow label={c.onlineYes} value={health?.online ? c.onlineYes : c.onlineNo} good={!!health?.online} />
                      <HealthRow label={c.fpsIn} value={healthExtra?.measured?.fpsIn == null ? "—" : healthExtra.measured.fpsIn.toFixed(1)} />
                      <HealthRow label={c.fpsOutLabel} value={health?.measured ? health.measured.fpsOut.toFixed(1) : "—"} />
                      <HealthRow label={c.dropped} value={health?.measured ? `${health.measured.dropPct.toFixed(1)}%` : "—"} />
                      <HealthRow label={c.droppedCount} value={healthExtra?.measured ? String(healthExtra.measured.dropped) : "—"} />
                      {healthExtra?.measured && <HealthRow label={c.sampleWindow} value={`${healthExtra.measured.windowS} s`} />}
                      {healthExtra?.measured?.at && <HealthRow label={c.measuredAt} value={new Date(healthExtra.measured.at).toLocaleTimeString(ar ? "ar" : "en", { hour: "2-digit", minute: "2-digit" })} />}
                      <HealthRow label={c.liveAdvancing} value={health?.live.advancing ? c.yes : c.no} good={!!health?.live.advancing} />
                      <HealthRow label={c.recordingAge} value={formatAge(health?.recording.lastFileAgeS ?? null, c)} />
                      {healthExtra?.recording?.sdFreeMB != null && <HealthRow label={c.sdFree} value={`${Math.round(healthExtra.recording.sdFreeMB)} MB`} />}
                      {healthExtra?.recording?.inSchedule != null && <HealthRow label={c.schedule} value={healthExtra.recording.inSchedule ? c.yes : c.no} good={healthExtra.recording.inSchedule} />}
                      {healthExtra?.recording?.scheduleText && <p className="rounded-md bg-surface px-2 py-1.5 text-[10px] text-muted-text">{healthExtra.recording.scheduleText}</p>}
                      {healthExtra?.live?.published != null && <HealthRow label={c.livePublished} value={healthExtra.live.published ? c.yes : c.no} good={healthExtra.live.published} />}
                      {healthExtra?.live?.ageS != null && <HealthRow label={c.liveAge} value={formatAge(healthExtra.live.ageS, c)} />}
                      {healthExtra?.shutterCapMs != null && <HealthRow label={c.shutterCap} value={`${healthExtra.shutterCapMs} ms`} />}
                    </div>
                    {!!healthExtra?.stale && <p className="mt-3 rounded-lg border border-floodlight/20 bg-floodlight/5 p-2 text-[10px] text-floodlight">{c.stale}{healthExtra.cacheAgeS != null ? ` · ${c.cacheAge}: ${formatAge(healthExtra.cacheAgeS, c)}` : ""}</p>}
                    {!!healthExtra?.problems?.length && <div className="mt-3 space-y-1.5 border-t border-line pt-3"><p className="text-[10px] font-bold uppercase tracking-wider text-floodlight">{c.problem}</p>{healthExtra.problems.map((problem, index) => <p key={index} className="rounded-lg bg-floodlight/5 px-2.5 py-2 text-[10px] leading-4 text-muted-text">{problem}</p>)}</div>}
                    {!health && <button type="button" data-testid="button-refresh-camera-health" onClick={() => void (admin ? adminHealth.refetch() : ownerHealth.refetch())} className="mt-2 text-xs font-bold text-turf">{c.retry}</button>}
                  </div>
                  <Notice text={c.liveWarning} />
                  <button type="button" data-testid="button-stop-live-preview" onClick={() => void stopPreview()} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-line px-4 text-sm font-bold hover:border-live/40 hover:bg-live/5"><CircleX className="h-4 w-4 text-live" />{c.stopLive}</button>
                  {notice && <Notice text={notice} positive />}
                  <button type="button" data-testid="button-finish-camera-setup" onClick={() => void finish()} disabled={finishAdmin.isPending || finishOwner.isPending} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-floodlight px-4 text-sm font-bold text-void disabled:opacity-60"><CheckCircle2 className="h-4 w-4" />{finishAdmin.isPending || finishOwner.isPending ? c.finishing : c.finish}</button>
                </aside>
              </div>}
            </div>
            <footer className="flex flex-col-reverse gap-3 border-t border-line bg-raised/35 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7">
              <button data-testid="button-camera-setup-back" type="button" disabled={currentStep === 0} onClick={() => goStep(STEPS[Math.max(0, currentStep - 1)])} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-line px-4 text-sm font-bold text-muted-text transition-colors hover:bg-raised hover:text-text disabled:opacity-35"><ArrowLeft className="h-4 w-4" />{c.back}</button>
              <div className="text-center text-[10px] text-muted-text">{updateAdmin.isPending || updateOwner.isPending ? <span className="inline-flex items-center gap-1"><LoaderCircle className="h-3 w-3 animate-spin" />{c.loading}</span> : c.savedStep}</div>
              {step !== "watch" && <button data-testid="button-camera-setup-next" type="button" onClick={next} disabled={!canContinue()} className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-floodlight px-6 text-sm font-extrabold text-void transition-transform hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-40">{c.next}<ArrowRight className="h-4 w-4" /></button>}
            </footer>
          </section>
        )}
      </div>
    </main>
  );
}

function stepTitle(step: WizardStep, c: typeof COPY.en | typeof COPY.ar) {
  const titles: Record<WizardStep, string> = { camera: c.camera, connection: c.connectionTitle, field: c.fieldTitle, dimensions: c.dimensionsTitle, fit: c.fitTitle, quality: c.qualityTitle, watch: c.watchTitle };
  return titles[step];
}
function stepHelp(step: WizardStep, c: typeof COPY.en | typeof COPY.ar) {
  const helps: Record<WizardStep, string> = { camera: c.cameraHelp, connection: c.connectionHelp, field: c.fieldHelp, dimensions: c.dimensionsHelp, fit: c.fitHelp, quality: c.qualityHelp, watch: c.watchHelp };
  return helps[step];
}
function Skeleton({ rows = 1 }: { rows?: number }) { return <div className="space-y-3" aria-busy="true">{Array.from({ length: rows }, (_, index) => <div key={index} className="h-20 animate-pulse rounded-xl border border-line bg-raised" />)}</div>; }
function EmptyState({ text }: { text: string }) { return <div className="grid min-h-40 place-items-center rounded-xl border border-dashed border-line bg-raised/40 p-6 text-center text-sm text-muted-text">{text}</div>; }
function ErrorPanel({ title, retry, copy }: { title: string; retry: () => void; copy: string }) { return <div role="alert" className="rounded-xl border border-live/25 bg-live/5 p-5 text-sm"><p className="text-text">{title}</p><button type="button" data-testid="button-camera-setup-retry" onClick={retry} className="mt-3 min-h-10 rounded-lg border border-line px-3 text-xs font-bold">{copy}</button></div>; }
function Notice({ text, positive = false }: { text: string; positive?: boolean }) { return <p role="status" className={`rounded-lg border px-3 py-2 text-xs leading-5 ${positive ? "border-turf/25 bg-turf/5 text-turf" : "border-floodlight/20 bg-floodlight/5 text-muted-text"}`}>{text}</p>; }
function StatusPill({ online, label }: { online: boolean; label: string }) { return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-bold ${online ? "bg-turf/10 text-turf" : "bg-live/10 text-live"}`}>{online ? <CircleCheck className="h-3 w-3" /> : <CircleX className="h-3 w-3" />}{label}</span>; }
function DimensionField({ label, testId, value, min, max, onChange }: { label: string; testId: string; value: string | number; min: number; max: number; onChange: (value: string) => void }) { return <label className="grid gap-2 text-xs font-bold">{label}<span className="relative"><input data-testid={testId} type="number" required min={min} max={max} step="0.1" value={value} onChange={(event) => onChange(event.target.value)} className="min-h-12 w-full rounded-xl border border-line bg-raised px-4 pe-10 text-sm outline-none focus:border-turf/60" /><span className="absolute end-3 top-4 text-xs text-muted-text">m</span></span></label>; }
function CameraPerspectiveDiagram({ c }: { c: typeof COPY.en | typeof COPY.ar }) {
  return <svg viewBox="0 0 360 165" role="img" aria-label={`${c.cameraPosition}: ${c.farTouchline}`} className="w-full rounded-lg border border-line bg-void">
    <defs><linearGradient id="camera-panorama-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#d4ff4f" stopOpacity=".12" /><stop offset="1" stopColor="#d4ff4f" stopOpacity=".015" /></linearGradient></defs>
    <path d="M64 31 Q180 3 296 31 C337 45 354 58 356 70 C338 84 311 94 282 102 Q180 122 78 102 C49 94 22 84 4 70 C6 58 23 45 64 31Z" fill="url(#camera-panorama-fill)" stroke="#425044" strokeWidth="2" />
    <path d="M64 31 Q180 3 296 31" fill="none" stroke="#d4ff4f" strokeWidth="3" vectorEffect="non-scaling-stroke" />
    <path d="M64 31 C39 43 20 56 4 70 M296 31 C321 43 340 56 356 70" fill="none" stroke="#30e4ce" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    <path d="M4 70 C57 83 114 89 180 89 C246 89 303 83 356 70" fill="none" stroke="#fff27a" strokeWidth="2" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
    <circle cx="64" cy="31" r="4" fill="#d4ff4f" /><circle cx="296" cy="31" r="4" fill="#d4ff4f" />
    <circle cx="4" cy="70" r="4" fill="#30e4ce" /><circle cx="356" cy="70" r="4" fill="#30e4ce" />
    <text x="180" y="17" textAnchor="middle" fill="#d4ff4f" fontSize="9" fontWeight="700">{c.farTouchline}</text>
    <path d="M10 125 Q180 104 350 125" fill="none" stroke="#30e4ce" strokeWidth="2" strokeDasharray="5 5" opacity=".7" vectorEffect="non-scaling-stroke" />
    <text x="180" y="120" textAnchor="middle" fill="#8a93a6" fontSize="8">{c.nearTouchlineBelow}</text>
    <g transform="translate(180 139)">
      <path d="M-10 5 L-7 -4 L7 -4 L10 5 Z" fill="#f3b66b" />
      <circle cx="0" cy="-5" r="2.5" fill="#0b0f1a" />
      <path d="M0 -8 L0 -21" stroke="#f3b66b" strokeWidth="2" markerEnd="url(#camera-panorama-arrow)" vectorEffect="non-scaling-stroke" />
    </g>
    <defs><marker id="camera-panorama-arrow" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto"><path d="M0 6 L3 0 L6 6" fill="none" stroke="#f3b66b" strokeWidth="1.5" /></marker></defs>
    <text x="180" y="161" textAnchor="middle" fill="#f3b66b" fontSize="8" fontWeight="700">{c.cameraPosition}</text>
  </svg>;
}
function ProfileCard({ profile, recommended, current, selected, copy, allowUntested, onApply, pending, disabled }: { profile: CameraSetupProfile; recommended: boolean; current: boolean; selected: boolean; copy: typeof COPY.en | typeof COPY.ar; allowUntested: boolean; onApply: () => void; pending: boolean; disabled: boolean }) {
  const statusLabel = profile.status === "tested" ? copy.tested : profile.status === "unsupported" ? copy.unsupported : copy.untested;
  const canApply = profile.status === "tested" || (allowUntested && profile.status === "untested");
  return <article className={`rounded-xl border p-4 transition-colors ${recommended ? "border-turf/40 bg-turf/5" : "border-line bg-raised/45"}`}>
    <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex flex-wrap items-center gap-2"><h3 className="text-sm font-bold">{profile.label}</h3>{recommended && <span className="rounded-full bg-floodlight/15 px-2 py-1 text-[9px] font-extrabold uppercase tracking-wider text-floodlight">{copy.recommended}</span>}{current && <span className="rounded-full bg-turf/10 px-2 py-1 text-[9px] font-bold text-turf">{copy.current}</span>}</div><p className="mt-1 text-[10px] text-muted-text">{statusLabel}</p></div><span className={`rounded-full px-2 py-1 text-[10px] font-bold ${profile.status === "tested" ? "bg-turf/10 text-turf" : "bg-floodlight/10 text-floodlight"}`}>{profile.fps} {copy.fps}</span></div>
    <div className="mt-4 grid grid-cols-3 gap-2"><HealthTiny label={copy.bitrate} value={`${profile.bitrateMbps}`} /><HealthTiny label={copy.shutter} value={`${profile.shutterMs} ms`} /><HealthTiny label={copy.fpsOut} value={profile.result ? `${Number(profile.result.fpsOut ?? 0).toFixed(1)}` : "—"} /></div>
    {profile.result && <p className="mt-2 text-[10px] text-muted-text">{copy.dropped}: {String(profile.result.dropPct ?? "—")}%</p>}
      <button type="button" data-testid={`button-apply-camera-profile-${profile.id}`} onClick={onApply} disabled={disabled || !canApply || current} className="mt-4 inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-surface px-3 text-xs font-bold transition-colors hover:bg-turf hover:text-void disabled:cursor-not-allowed disabled:opacity-45">{pending && selected ? <><LoaderCircle className="h-4 w-4 animate-spin" />{copy.applying}</> : current ? copy.current : copy.apply}</button>
  </article>;
}
function HealthTiny({ label, value }: { label: string; value: string }) { return <div className="rounded-lg bg-surface p-2"><p className="truncate text-[9px] text-muted-text">{label}</p><p className="mt-1 font-mono text-xs font-bold tabular-nums">{value}</p></div>; }
function HealthRow({ label, value, good, danger }: { label: string; value: string; good?: boolean; danger?: boolean }) { return <div className="flex items-center justify-between gap-2"><span className="text-muted-text">{label}</span><span className={`font-mono font-bold ${danger ? "text-live" : good ? "text-turf" : "text-text"}`}>{value}</span></div>; }
function fmtPlacement(value: number | undefined, suffix: string) { return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(1)}${suffix}`; }
function formatAge(age: number | null, c: typeof COPY.en | typeof COPY.ar) { if (age == null) return "—"; if (age < 60) return `${Math.round(age)}${c.seconds}`; if (age < 3600) return `${Math.round(age / 60)}${c.minutes}`; return `${(age / 3600).toFixed(1)}${c.hours}`; }
