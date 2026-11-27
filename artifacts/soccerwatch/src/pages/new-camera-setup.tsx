import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowLeft, Camera, Check, CircleAlert, Eye, EyeOff, Globe, LockKeyhole, Maximize2, RefreshCw, ShieldCheck, Wifi, X } from "lucide-react";
import jsQR from "jsqr";
import QRCode from "qrcode";
import type { CameraSetupField, CameraUidProbeResult } from "@workspace/api-client-react";
import {
  useCreateAdminCameraFromUid,
  useCreateOwnerCameraFromUid,
  useListAdminCameraSetupCameras,
  useListOwnerCameraSetupCameras,
  useProbeAdminCameraUid,
  useProbeOwnerCameraUid,
} from "@workspace/api-client-react";
import { buildCameraWifiPayloadBytes, normalizeReolinkUid } from "@/lib/cameraOnboarding";
import { useTranslation } from "@/i18n";
import "./new-camera-setup.css";

type Role = "admin" | "owner";
type Stage = "details" | "qr" | "probing" | "found" | "already" | "managed" | "timeout" | "field" | "success";
type DetectorInstance = { detect: (source: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>> };
type DetectorConstructor = new (options?: { formats?: string[] }) => DetectorInstance;

const TEXT = {
  en: {
    title: "Bring your camera online.", intro: "A short, reliable setup for a new Reolink camera at the pitch.", trust: "Your WiFi password stays on this device.", top: "CAMERA INSTALLATION", detailsTitle: "Camera & WiFi", detailsHelp: "Scan the UID on the camera sticker, then enter the pitch network.", cameraId: "Camera ID", cameraPlaceholder: "Scan or enter the 16-character UID", validId: (last: string) => `Camera ID …${last}`, invalidId: "Enter a valid 16-character Reolink UID starting with 9527.", scan: "Scan QR sticker", manual: "Enter ID manually", typeInstead: "Type it instead", stopScan: "Stop scanning", cameraPermission: "Camera access is unavailable. Enter the ID manually instead.", scanHelp: "Allow camera access and hold the QR sticker inside the frame.", wifi: "WiFi name", wifiPlaceholder: "Network name", wifiHint: "2.4 GHz WiFi with internet at the pitch. Not 5 GHz.", password: "WiFi password", show: "Show password", hide: "Hide password", prepare: "Create setup code", codeTitle: "Scan this code with your camera", codeHelp: "The code contains your WiFi details and is generated only in this browser.", codePrivacy: "Your WiFi password is browser-only. It is not sent to SoccerWatch.", enlarge: "Make the code bigger", instructions: "At the pitch", plug: "Plug in the new camera. If it was used before, press the RST button under the SD-card cover to reset it.", wait: "Wait until the camera says it is ready to be set up.", brightness: "Turn your screen brightness all the way up. Hold it 20–30 cm in front of the camera lenses until it chimes.", chimed: "It chimed", timer: (s: number) => `Automatic connection check in ${s} seconds`, probingTitle: "Looking for the camera...", probingHelp: "Keep the camera powered and close to the WiFi router. We check at most once every 10 seconds.", looking: "Looking for the camera...", offline: "Camera not found yet. Keep the code in view and check that the camera is powered and connected to 2.4 GHz WiFi.", foundTitle: "Camera found", found: (model: string, firmware: string) => `Found ${model} (firmware ${firmware}).`, firmware: "Firmware", foundHelp: "The camera is online and ready to add to a field.", alreadyTitle: "Camera already has a password", alreadyHelp: "The camera is online but already has a password. Reset it with the RST button under the SD-card cover and start again.", alreadyRegistered: "This camera is already registered.", duplicateAdmin: (cameraId: string) => `This camera is already registered as ${cameraId}.`, timeoutTitle: "The camera did not connect yet", timeoutHelp: "Try these checks, then show the code again.", tip1: "Confirm the camera is powered and has finished starting up.", tip2: "Use a 2.4 GHz network with internet access at the pitch.", tip3: "Check that the WiFi name and password were typed correctly, then move the camera closer to the router.", showAgain: "Show the code again", retry: "Check again", chooseField: "Choose a field", fieldHelp: "Select where this camera will be installed.", field: "Field", selectField: "Select a field", noFields: "No available fields are listed for your account.", addCamera: "Add camera", adding: "Adding camera…", conflict: "This camera could not be added to that field. Choose another available field or contact support.", successTitle: "Camera added.", success: "Camera added. It is online. Replay will finish connecting it for recording - you will see it under your cameras.", back: "Back", retryList: "Retry loading fields", cameraError: "We could not load available fields. Please try again.", setupError: "We could not complete this step. Try again.", wifiValidation: "Use Latin-1 characters only; do not use <, >, or &. WiFi name limit: 32 bytes; password limit: 64 bytes.", step: (n: number) => `STEP ${n} OF 3`, online: "ONLINE", connection: "Connection check", camera: "New Reolink camera", close: "Close enlarged code", continue: "Continue",
  },
  ar: {
    title: "شغّل الكاميرا في الملعب.", intro: "إعداد واضح وموثوق لكاميرا Reolink جديدة في الملعب.", trust: "تبقى كلمة مرور WiFi على هذا الجهاز.", top: "تركيب الكاميرا", detailsTitle: "الكاميرا وWiFi", detailsHelp: "امسح رمز UID على ملصق الكاميرا، ثم أدخل شبكة الملعب.", cameraId: "معرّف الكاميرا", cameraPlaceholder: "امسح أو أدخل UID المكوّن من 16 حرفاً", validId: (last: string) => `معرّف الكاميرا …${last}`, invalidId: "أدخل معرّف Reolink صالحاً من 16 حرفاً يبدأ بـ 9527.", scan: "امسح رمز الملصق", manual: "أدخل المعرّف يدوياً", typeInstead: "اكتب المعرّف بدلاً من ذلك", stopScan: "إيقاف المسح", cameraPermission: "الوصول إلى الكاميرا غير متاح. أدخل المعرّف يدوياً.", scanHelp: "اسمح بالوصول إلى الكاميرا وضع ملصق QR داخل الإطار.", wifi: "اسم شبكة WiFi", wifiPlaceholder: "اسم الشبكة", wifiHint: "اتصل بشبكة WiFi بتردد 2.4 GHz وبإنترنت في الملعب. ليس 5 GHz.", password: "كلمة مرور WiFi", show: "إظهار كلمة المرور", hide: "إخفاء كلمة المرور", prepare: "إنشاء رمز الإعداد", codeTitle: "امسح هذا الرمز بكاميرتك", codeHelp: "يحتوي الرمز على بيانات WiFi، ويتم إنشاؤه في هذا المتصفح فقط.", codePrivacy: "تبقى كلمة مرور WiFi في المتصفح فقط ولا تُرسل إلى SoccerWatch.", enlarge: "تكبير الرمز", instructions: "في الملعب", plug: "صِل الكاميرا الجديدة بالطاقة. إن استُخدمت من قبل، اضغط زر RST أسفل غطاء بطاقة SD لإعادة ضبطها.", wait: "انتظر حتى تعلن الكاميرا أنها جاهزة للإعداد.", brightness: "ارفع سطوع الشاشة إلى أقصى حد. أمسكها على بُعد 20–30 سم أمام عدسات الكاميرا حتى تسمع الرنين.", chimed: "سمعت الرنين", timer: (s: number) => `سيبدأ فحص الاتصال تلقائياً خلال ${s} ثانية`, probingTitle: "جارٍ البحث عن الكاميرا...", probingHelp: "أبقِ الكاميرا قيد التشغيل وبالقرب من موجّه WiFi. لا نجري الفحص أكثر من مرة كل 10 ثوانٍ.", looking: "جارٍ البحث عن الكاميرا...", offline: "لم نعثر على الكاميرا بعد. أبقِ الرمز ظاهراً وتأكد من تشغيل الكاميرا واتصالها بشبكة WiFi بتردد 2.4 GHz.", foundTitle: "تم العثور على الكاميرا", found: (model: string, firmware: string) => `تم العثور على ${model} (البرنامج الثابت ${firmware}).`, firmware: "البرنامج الثابت", foundHelp: "الكاميرا متصلة وجاهزة لإضافتها إلى ملعب.", alreadyTitle: "للكاميرا كلمة مرور مسبقة", alreadyHelp: "الكاميرا متصلة بالإنترنت لكن لديها كلمة مرور مسبقة. أعد ضبطها بزر RST أسفل غطاء بطاقة SD وابدأ من جديد.", alreadyRegistered: "هذه الكاميرا مسجلة بالفعل.", duplicateAdmin: (cameraId: string) => `هذه الكاميرا مسجلة بالفعل باسم ${cameraId}.`, timeoutTitle: "لم تتصل الكاميرا بعد", timeoutHelp: "جرّب هذه الخطوات، ثم اعرض الرمز مجدداً.", tip1: "تأكد من توصيل الكاميرا بالطاقة واكتمال تشغيلها.", tip2: "استخدم شبكة 2.4 GHz متصلة بالإنترنت في الملعب.", tip3: "تحقق من كتابة اسم الشبكة وكلمة المرور بشكل صحيح، ثم قرّب الكاميرا من الموجّه.", showAgain: "اعرض الرمز مجدداً", retry: "تحقق مجدداً", chooseField: "اختر ملعباً", fieldHelp: "حدد الملعب الذي ستُركب فيه هذه الكاميرا.", field: "الملعب", selectField: "اختر ملعباً", noFields: "لا توجد ملاعب متاحة مدرجة لحسابك.", addCamera: "إضافة الكاميرا", adding: "جارٍ إضافة الكاميرا…", conflict: "تعذرت إضافة هذه الكاميرا إلى هذا الملعب. اختر ملعباً آخر متاحاً أو تواصل مع الدعم.", successTitle: "تمت إضافة الكاميرا.", success: "تمت إضافة الكاميرا وهي متصلة. سيكمل Replay ربطها للتسجيل، وستظهر ضمن كاميراتك.", back: "رجوع", retryList: "إعادة تحميل الملاعب", cameraError: "تعذر تحميل الملاعب المتاحة. حاول مجدداً.", setupError: "تعذر إكمال هذه الخطوة. حاول مجدداً.", wifiValidation: "استخدم أحرف ISO-8859-1 فقط، وتجنب < و> و&. الحد الأقصى لاسم الشبكة 32 بايت وكلمة المرور 64 بايت.", step: (n: number) => `الخطوة ${n} من 3`, online: "متصلة", connection: "فحص الاتصال", camera: "كاميرا Reolink جديدة", close: "إغلاق الرمز المكبّر", continue: "متابعة",
  },
} as const;

function alreadyManagedMessage(role: Role, ar: boolean): string {
  if (role === "admin") {
    return ar
      ? "هذه الكاميرا مُدارة بالفعل بواسطة Replay (وتقبل كلمة مرور Replay)."
      : "This camera is already managed by Replay (it accepts the Replay password).";
  }
  return ar ? "هذه الكاميرا مسجلة بالفعل." : "This camera is already registered.";
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as { status?: number; response?: { status?: number } };
  return e.status ?? e.response?.status;
}

function errorBody(error: unknown): Record<string, unknown> {
  if (typeof error !== "object" || error === null) return {};
  const data = (error as { data?: unknown }).data;
  return typeof data === "object" && data !== null ? data as Record<string, unknown> : {};
}

export default function NewCameraSetup({ role }: { role: Role }) {
  const { locale, setLocale } = useTranslation();
  const ar = locale === "ar";
  const c = TEXT[ar ? "ar" : "en"];
  const queryClient = useQueryClient();
  const [uidInput, setUidInput] = useState("");
  const [wifiName, setWifiName] = useState("");
  const [wifiPassword, setWifiPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [stage, setStage] = useState<Stage>("details");
  const [qrSrc, setQrSrc] = useState("");
  const [qrError, setQrError] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState("");
  const [fullScreen, setFullScreen] = useState(false);
  const [probeResult, setProbeResult] = useState<CameraUidProbeResult | null>(null);
  const [offline, setOffline] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(30);
  const [selectedField, setSelectedField] = useState("");
  const [saveError, setSaveError] = useState("");
  const [createdCamera, setCreatedCamera] = useState<string | null>(null);
  const [listRetry, setListRetry] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const uidInputRef = useRef<HTMLInputElement>(null);
  const probingRef = useRef(false);
  const probingActiveRef = useRef(false);
  const startedAtRef = useRef(0);
  const lastProbeRef = useRef(0);
  const fieldsQueryKey = role === "admin" ? ["camera-setup-admin-list"] : ["camera-setup-owner-list"];
  const adminList = useListAdminCameraSetupCameras({ query: { queryKey: ["camera-setup-admin-list"], enabled: role === "admin" || listRetry > 0 } });
  const ownerList = useListOwnerCameraSetupCameras({ query: { queryKey: ["camera-setup-owner-list"], enabled: role === "owner" || listRetry > 0 } });
  const list = role === "admin" ? adminList : ownerList;
  const availableFields = useMemo(() => (list.data?.fields ?? []).filter((field: CameraSetupField) => field.cameraId === null), [list.data?.fields]);
  const probeAdmin = useProbeAdminCameraUid();
  const probeOwner = useProbeOwnerCameraUid();
  const createAdmin = useCreateAdminCameraFromUid();
  const createOwner = useCreateOwnerCameraFromUid();
  const normalizedUid = normalizeReolinkUid(uidInput);
  const qrReady = Boolean(normalizedUid && wifiName.trim() && qrSrc && !qrError);
  const progress = Math.max(0, Math.min(100, ((300 - secondsLeft) / 300) * 100));

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setScanOpen(false);
  }, []);

  useEffect(() => () => {
    probingActiveRef.current = false;
    streamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    if (stage === "success" || !normalizedUid || !wifiName.trim()) {
      setQrSrc("");
      setQrError(wifiName && !wifiName.trim() ? c.wifiValidation : "");
      return;
    }
    let cancelled = false;
    setQrSrc("");
    setQrError("");
    try {
      const bytes = buildCameraWifiPayloadBytes(normalizedUid, wifiName, wifiPassword);
      void QRCode.toDataURL([{ data: bytes, mode: "byte" }], {
        errorCorrectionLevel: "L",
        margin: 4,
        color: { dark: "#10251d", light: "#ffffff" },
        width: 1000,
      }).then((url) => { if (!cancelled) setQrSrc(url); }).catch(() => { if (!cancelled) setQrError(ar ? "تعذر إنشاء رمز WiFi. تحقق من الأحرف المستخدمة." : "Could not create the WiFi code. Check the characters used."); });
    } catch (error) {
      setQrSrc("");
      const code = (error as { code?: string }).code;
      const message = code === "not-latin1" || code === "xml-character" || code === "ssid-too-long" || code === "password-too-long"
        ? c.wifiValidation
        : (ar ? "تحقق من معرّف الكاميرا واسم شبكة WiFi." : "Check the camera ID and WiFi name.");
      setQrError(message);
    }
    return () => { cancelled = true; };
  }, [ar, c.wifiValidation, normalizedUid, stage, wifiName, wifiPassword]);

  const acceptScannedValue = useCallback((value: string) => {
    const match = value.match(/9527[0-9A-Za-z]{12}/);
    const normalized = match ? normalizeReolinkUid(match[0]) : normalizeReolinkUid(value);
    if (normalized) {
      setUidInput(normalized);
      stopCamera();
      setScanError("");
    }
  }, [stopCamera]);

  useEffect(() => {
    if (!scanOpen || !videoRef.current) return;
    let cancelled = false;
    let animation = 0;
    const video = videoRef.current;
    const setup = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
        if (cancelled) { stream.getTracks().forEach((track) => track.stop()); return; }
        streamRef.current = stream;
        video.srcObject = stream;
        await video.play();
        const Detector = (window as unknown as { BarcodeDetector?: DetectorConstructor }).BarcodeDetector;
        const detector = Detector ? new Detector({ formats: ["qr_code"] }) : null;
        const canvas = document.createElement("canvas");
        scanCanvasRef.current = canvas;
        const scan = async () => {
          if (cancelled || video.readyState < 2) { animation = requestAnimationFrame(scan); return; }
          try {
            if (detector) {
              const codes = await detector.detect(video);
              const value = codes.find((code) => code.rawValue)?.rawValue;
              if (value) acceptScannedValue(value);
            } else {
              canvas.width = video.videoWidth;
              canvas.height = video.videoHeight;
              const context = canvas.getContext("2d", { willReadFrequently: true });
              if (context && canvas.width && canvas.height) {
                context.drawImage(video, 0, 0, canvas.width, canvas.height);
                const image = context.getImageData(0, 0, canvas.width, canvas.height);
                const decoded = jsQR(image.data, image.width, image.height, { inversionAttempts: "attemptBoth" });
                if (decoded?.data) acceptScannedValue(decoded.data);
              }
            }
          } catch {
            // Keep the local scan loop alive; manual entry remains available.
          }
          if (!cancelled) animation = window.setTimeout(scan, 220) as unknown as number;
        };
        void scan();
      } catch {
        if (!cancelled) setScanError(c.cameraPermission);
      }
    };
    void setup();
    return () => {
      cancelled = true;
      cancelAnimationFrame(animation);
      window.clearTimeout(animation);
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, [acceptScannedValue, c.cameraPermission, scanOpen]);

  const runProbe = useCallback(async () => {
    if (!normalizedUid || probingRef.current || !probingActiveRef.current) return;
    const now = Date.now();
    if (now - lastProbeRef.current < 10_000) return;
    probingRef.current = true;
    lastProbeRef.current = now;
    setOffline(false);
    setProbeError("");
    try {
      const result = role === "admin"
        ? await probeAdmin.mutateAsync({ data: { uid: normalizedUid } })
        : await probeOwner.mutateAsync({ data: { uid: normalizedUid } });
      if (!probingActiveRef.current || Date.now() - startedAtRef.current >= 5 * 60 * 1000) return;
      setProbeResult(result);
      if (result.alreadyManaged) { probingActiveRef.current = false; setStage("managed"); }
      else if (result.online && result.loggedIn) { probingActiveRef.current = false; setStage("found"); }
      else if (result.online && !result.loggedIn) { probingActiveRef.current = false; setStage("already"); }
      else setOffline(true);
    } catch (error) {
      if (!probingActiveRef.current || Date.now() - startedAtRef.current >= 5 * 60 * 1000) return;
      setProbeError((error as { status?: number })?.status === 409
        ? c.alreadyHelp
        : c.setupError);
    } finally {
      probingRef.current = false;
    }
  }, [c.alreadyHelp, c.setupError, normalizedUid, probeAdmin.mutateAsync, probeOwner.mutateAsync, role]);

  const beginProbe = useCallback(() => {
    setStage("probing");
    setSecondsLeft(300);
    setProbeResult(null);
    setProbeError("");
    setOffline(false);
    startedAtRef.current = Date.now();
    lastProbeRef.current = 0;
    probingRef.current = false;
    probingActiveRef.current = true;
    void runProbe();
  }, [runProbe]);

  useEffect(() => {
    if (stage !== "qr") return;
    setSecondsLeft(30);
    const started = Date.now();
    const tick = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - started) / 1000);
      setSecondsLeft(Math.max(0, 30 - elapsed));
      if (elapsed >= 30) {
        window.clearInterval(tick);
        beginProbe();
      }
    }, 1000);
    return () => window.clearInterval(tick);
  }, [beginProbe, stage]);

  useEffect(() => {
    if (stage !== "probing") return;
    const poll = window.setInterval(() => {
      const elapsed = Date.now() - startedAtRef.current;
      setSecondsLeft(Math.max(0, 300 - Math.floor(elapsed / 1000)));
      if (elapsed >= 5 * 60 * 1000) {
        window.clearInterval(poll);
        probingActiveRef.current = false;
        setStage("timeout");
        return;
      }
      if (Date.now() - lastProbeRef.current >= 10_000) void runProbe();
    }, 1000);
    return () => window.clearInterval(poll);
  }, [runProbe, stage]);

  const showCodeAgain = () => {
    probingActiveRef.current = false;
    setStage("qr");
    setProbeResult(null);
    setOffline(false);
    setProbeError("");
  };

  const createCamera = async () => {
    if (!normalizedUid || !selectedField || !probeResult || probeResult.alreadyManaged) return;
    setSaveError("");
    const data = { uid: normalizedUid, fieldId: Number(selectedField), model: probeResult.model, firmware: probeResult.firmware };
    try {
      const camera = role === "admin"
        ? await createAdmin.mutateAsync({ data })
        : await createOwner.mutateAsync({ data });
      setCreatedCamera(camera.id);
      setWifiPassword("");
      setStage("success");
      void queryClient.invalidateQueries({ queryKey: fieldsQueryKey });
    } catch (error) {
      const status = errorStatus(error);
      const body = errorBody(error);
      const duplicateCameraId = typeof body.cameraId === "string" ? body.cameraId : null;
      setSaveError(status === 409 && role === "admin" && duplicateCameraId
        ? c.duplicateAdmin(duplicateCameraId)
        : status === 409 && body.error === "This camera is already registered."
          ? c.alreadyRegistered
          : status === 409 ? c.conflict : c.setupError);
    }
  };

  const stepNumber = ["details", "qr", "probing", "found", "already", "managed", "timeout", "field"].includes(stage) ? (stage === "details" ? 1 : stage === "qr" || stage === "probing" || stage === "timeout" ? 2 : 3) : 3;
  const selectField = (fieldId: string) => setSelectedField(fieldId);

  return (
    <main className="fresh-camera" dir={ar ? "rtl" : "ltr"} data-testid="page-new-camera-setup">
      <div className="fc-shell">
        <header className="fc-topbar">
          <Link href={role === "admin" ? "/admin/camera-setup" : "/owner/camera-setup"} className="fc-brand" data-testid="link-back-camera-setup">
            <span className="fc-brand-mark"><Camera size={17} /></span><span>SOCCERWATCH <span style={{ opacity: .48 }}>/</span> REOLINK</span>
          </Link>
          <button type="button" className="fc-locale" onClick={() => setLocale(ar ? "en" : "ar")} data-testid="button-change-language"><Globe size={15} />{ar ? "EN" : "عربي"}</button>
        </header>
        <div className="fc-layout">
          <section className="fc-intro">
            <p className="fc-kicker">{c.top}</p>
            <h1>{c.title}</h1>
            <p className="fc-intro-copy">{c.intro}</p>
            <div className="fc-assurance"><ShieldCheck size={17} />{c.trust}</div>
          </section>
          <section className="fc-stage" aria-live="polite">
            <div className="fc-stage-head">
              <span className="fc-step-no">{stage === "success" ? <Check size={16} /> : stepNumber}</span>
              <div><strong>{stage === "details" ? c.detailsTitle : stage === "found" ? c.foundTitle : stage === "already" ? c.alreadyTitle : stage === "field" ? c.chooseField : stage === "success" ? c.successTitle : stage === "timeout" ? c.timeoutTitle : stage === "probing" ? c.probingTitle : c.codeTitle}</strong><small>{stage === "details" ? c.detailsHelp : stage === "field" ? c.fieldHelp : stage === "probing" ? c.probingHelp : c.step(stepNumber)}</small></div>
            </div>

            {stage === "details" && <div className="fc-body">
              <div className="fc-field">
                <label className="fc-label" htmlFor="uid-input">{c.cameraId}</label>
                <input id="uid-input" ref={uidInputRef} className="fc-input" value={uidInput} onChange={(event) => setUidInput(event.target.value.toUpperCase())} placeholder={c.cameraPlaceholder} autoCapitalize="characters" autoComplete="off" data-testid="input-camera-uid" aria-invalid={Boolean(uidInput && !normalizedUid)} />
                {normalizedUid ? <span className="fc-uid-chip" data-testid="text-camera-uid">● {c.validId(normalizedUid.slice(-4))}</span> : uidInput ? <p className="fc-hint" role="alert" data-testid="status-invalid-uid">{c.invalidId}</p> : null}
                {scanOpen && <div className="fc-scan-box"><video ref={videoRef} muted playsInline data-testid="video-qr-scanner" /><div className="fc-scan-target" /></div>}
                {scanError && <p className="fc-error" role="alert" data-testid="status-scan-error"><CircleAlert size={16} />{scanError}</p>}
                <div className="fc-actions">
                  <button type="button" className="fc-button fc-button-secondary" onClick={() => { setScanError(""); setScanOpen((value) => !value); }} data-testid="button-scan-uid"><Camera size={16} />{scanOpen ? c.stopScan : c.scan}</button>
                  <button type="button" className="fc-button fc-button-secondary" onClick={() => { stopCamera(); uidInputRef.current?.focus(); }} data-testid="button-type-uid-instead">{c.typeInstead}</button>
                  {scanOpen && <span className="fc-subtle">{c.scanHelp}</span>}
                  {!scanOpen && <span className="fc-subtle">{c.manual}</span>}
                </div>
              </div>
              <div className="fc-field">
                <label className="fc-label" htmlFor="wifi-name">{c.wifi}</label>
                <input id="wifi-name" className="fc-input" value={wifiName} onChange={(event) => setWifiName(event.target.value)} placeholder={c.wifiPlaceholder} autoComplete="off" data-testid="input-wifi-name" />
                <p className="fc-hint">{c.wifiHint}</p>
              </div>
              <div className="fc-field">
                <label className="fc-label" htmlFor="wifi-password">{c.password}</label>
                <div className="fc-password-wrap">
                  <input id="wifi-password" className="fc-input" type={showPassword ? "text" : "password"} value={wifiPassword} onChange={(event) => setWifiPassword(event.target.value)} autoComplete="off" data-testid="input-wifi-password" />
                  <button type="button" className="fc-eye" aria-label={showPassword ? c.hide : c.show} onClick={() => setShowPassword((value) => !value)} data-testid="button-toggle-password">{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button>
                </div>
                <p className="fc-hint"><LockKeyhole size={13} style={{ display: "inline", verticalAlign: "middle", marginInlineEnd: 5 }} />{c.codePrivacy}</p>
              </div>
              {qrError && <p className="fc-error" role="alert" data-testid="status-qr-error"><CircleAlert size={16} />{qrError}</p>}
              <button type="button" className="fc-button" onClick={() => { setStage("qr"); setOffline(false); }} disabled={!qrReady} data-testid="button-create-wifi-code"><Wifi size={17} />{c.prepare}</button>
            </div>}

            {stage === "qr" && <div className="fc-body">
              <p className="fc-hint">{c.codeHelp}</p>
              <div className="fc-qr-frame" data-testid="image-wifi-qr"><img className="fc-qr" src={qrSrc} alt={c.codeTitle} /></div>
              <div className="fc-actions">
                <button type="button" className="fc-button fc-button-secondary" onClick={() => setFullScreen(true)} data-testid="button-enlarge-qr"><Maximize2 size={16} />{c.enlarge}</button>
                <span className="fc-uid-chip" data-testid="text-qr-uid">UID · {normalizedUid?.slice(-4)}</span>
              </div>
              <div>
                <h3 className="fc-label" style={{ margin: "0 0 13px" }}>{c.instructions}</h3>
                <ol className="fc-steps">
                  <li>{c.plug}</li><li>{c.wait}</li><li>{c.brightness}</li>
                </ol>
              </div>
              <div className="fc-progress" aria-label={c.timer(secondsLeft)}><span style={{ width: `${((30 - secondsLeft) / 30) * 100}%` }} /></div>
              <p className="fc-hint" data-testid="status-auto-probe-timer">{c.timer(secondsLeft)}</p>
              <button type="button" className="fc-button" onClick={beginProbe} data-testid="button-it-chimed"><Check size={17} />{c.chimed}</button>
            </div>}

              {stage === "probing" && <div className="fc-body">
              <div className="fc-qr-frame" data-testid="image-wifi-qr-probing"><img className="fc-qr" src={qrSrc} alt={c.codeTitle} /></div>
              <button type="button" className="fc-button fc-button-secondary" onClick={() => setFullScreen(true)} data-testid="button-enlarge-qr-probing"><Maximize2 size={16} />{c.enlarge}</button>
                <div className="fc-status" data-testid="status-looking-for-camera"><RefreshCw size={16} />{c.looking}</div>
              {offline && <div className="fc-status" data-testid="status-camera-offline"><RefreshCw size={16} />{c.offline}</div>}
              {probeError && <div className="fc-error" role="alert" data-testid="status-probe-error"><CircleAlert size={16} />{probeError}</div>}
              <div className="fc-progress"><span style={{ width: `${progress}%` }} /></div>
              <p className="fc-subtle">{c.probingHelp}</p>
              <button type="button" className="fc-button fc-button-secondary" onClick={showCodeAgain} data-testid="button-return-to-qr">{c.showAgain}</button>
            </div>}

            {stage === "found" && <div className="fc-body">
              <div className="fc-status" data-testid="status-camera-found"><Check size={16} />{c.found(probeResult?.model || c.camera, probeResult?.firmware || "—")}</div>
              <div className="fc-model-card"><span className="fc-model-symbol"><Camera size={21} /></span><div><strong data-testid="text-camera-model">{probeResult?.model || c.camera}</strong><small>{c.firmware}: {probeResult?.firmware || "—"}</small></div><span className="fc-uid-chip" style={{ marginInlineStart: "auto" }}>{c.online}</span></div>
              <button type="button" className="fc-button" onClick={() => setStage("field")} data-testid="button-continue-to-field">{c.continue}</button>
            </div>}

            {stage === "already" && <div className="fc-body">
              <div className="fc-error" role="alert" data-testid="status-camera-already-password"><CircleAlert size={17} />{probeError || c.alreadyHelp}</div>
              <button type="button" className="fc-button fc-button-secondary" onClick={showCodeAgain} data-testid="button-retry-after-reset">{c.showAgain}</button>
            </div>}

            {stage === "managed" && <div className="fc-body">
              <div className="fc-error" role="alert" data-testid="status-camera-already-managed"><CircleAlert size={17} />{alreadyManagedMessage(role, ar)}</div>
            </div>}

            {stage === "timeout" && <div className="fc-body">
              <div className="fc-error" role="status" data-testid="status-probe-timeout"><CircleAlert size={17} />{c.timeoutHelp}</div>
              <ol className="fc-steps"><li>{c.tip1}</li><li>{c.tip2}</li><li>{c.tip3}</li></ol>
              <button type="button" className="fc-button" onClick={showCodeAgain} data-testid="button-show-code-again">{c.showAgain}</button>
            </div>}

            {stage === "field" && <div className="fc-body">
              <div className="fc-model-card"><span className="fc-model-symbol"><Camera size={21} /></span><div><strong>{probeResult?.model || c.camera}</strong><small>{c.firmware}: {probeResult?.firmware || "—"}</small></div></div>
              {list.isLoading && <div className="fc-subtle" aria-busy="true" data-testid="status-fields-loading">{ar ? "جارٍ تحميل الملاعب المتاحة…" : "Loading available fields…"}</div>}
              {list.isError && <div className="fc-error" role="alert" data-testid="status-fields-error"><CircleAlert size={16} />{c.cameraError}<button type="button" className="fc-button fc-button-secondary" onClick={() => { setListRetry((v) => v + 1); void list.refetch(); }} data-testid="button-retry-fields">{c.retryList}</button></div>}
              {!list.isLoading && !list.isError && <div className="fc-field">
                <label className="fc-label" htmlFor="field-select">{c.field}</label>
                <select id="field-select" className="fc-select" value={selectedField} onChange={(event) => selectField(event.target.value)} data-testid="select-camera-field">
                  <option value="">{c.selectField}</option>
                  {availableFields.map((field: CameraSetupField) => <option key={field.id} value={field.id}>{field.name}</option>)}
                </select>
                {!availableFields.length && <p className="fc-hint" data-testid="status-no-fields">{c.noFields}</p>}
              </div>}
              {saveError && <div className="fc-error" role="alert" data-testid="status-create-camera-error"><CircleAlert size={16} />{saveError}</div>}
              <div className="fc-actions">
                <button type="button" className="fc-button fc-button-secondary" onClick={() => setStage("found")} data-testid="button-back-to-found"><ArrowLeft size={15} />{c.back}</button>
                <button type="button" className="fc-button" onClick={() => void createCamera()} disabled={!selectedField || createAdmin.isPending || createOwner.isPending} data-testid="button-add-camera-from-uid">{createAdmin.isPending || createOwner.isPending ? c.adding : c.addCamera}</button>
              </div>
            </div>}

            {stage === "success" && <div className="fc-success" data-testid="status-camera-added">
              <span className="fc-success-mark"><Check size={30} /></span>
              <h2>{c.successTitle}</h2>
              <p>{c.success}</p>
              {createdCamera && <span className="fc-uid-chip" style={{ marginTop: 18 }}>{createdCamera}</span>}
              <p><Link href={role === "admin" ? "/admin/camera-setup" : "/owner/camera-setup"} className="fc-button" data-testid="link-return-camera-setup">{c.back}</Link></p>
            </div>}
          </section>
        </div>
      </div>
      {fullScreen && <div className="fc-screen-qr" role="dialog" aria-modal="true" aria-label={c.codeTitle} data-testid="dialog-fullscreen-qr">
        <button type="button" className="fc-screen-close" onClick={() => setFullScreen(false)} data-testid="button-close-fullscreen-qr"><X size={17} />{c.close}</button>
        <img src={qrSrc} alt={c.codeTitle} />
      </div>}
      <canvas ref={scanCanvasRef} hidden />
    </main>
  );
}
