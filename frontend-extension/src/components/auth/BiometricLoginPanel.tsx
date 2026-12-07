import { useState, useRef, useEffect, ChangeEvent } from "react";
import { Camera, Upload, RefreshCw, AlertCircle, ShieldCheck, Sun, Move } from "lucide-react";
import {
  trackLiveFaceFrame,
  biometricLoginWithServer,
  FaceBoundingBox,
  FaceTrackResult,
} from "../../utils/faceMatcher";
import { saveStoredSession } from "../../utils/authClient";
import CircularFaceScanner from "../CircularFaceScanner";

interface BiometricLoginPanelProps {
  active: boolean;
  onBiometricLoginSuccess: (userName: string) => void;
  onFallbackToPin: () => void;
}

const REQUIRED_VERIFY_SAMPLES = 7;

function captureCenterCropFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  targetW = 360,
  targetH = 360
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const videoAspect = vw / vh;
  const targetAspect = targetW / targetH;
  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (videoAspect > targetAspect) {
    sw = vh * targetAspect;
    sx = (vw - sw) / 2;
  } else {
    sh = vw / targetAspect;
    sy = (vh - sh) / 2;
  }

  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, targetW, targetH);
  return canvas.toDataURL("image/jpeg", 0.85);
}

export default function BiometricLoginPanel({
  active,
  onBiometricLoginSuccess,
  onFallbackToPin,
}: BiometricLoginPanelProps) {
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState("");
  const [scanResult, setScanResult] = useState<"idle" | "success" | "unrecognized" | "quality_issue">("idle");
  const [frozenFrame, setFrozenFrame] = useState<string | null>(null);
  const [biometricErrorBanner, setBiometricErrorBanner] = useState<string | null>(null);

  const [trackBox, setTrackBox] = useState<FaceBoundingBox | null>(null);
  const [trackStatus, setTrackStatus] = useState<FaceTrackResult["status"]>("no_face");
  const [isInPlace, setIsInPlace] = useState(false);
  const [verifyProgress, setVerifyProgress] = useState(0);
  const [liveAdvice, setLiveAdvice] = useState("Position your face inside the circular frame...");
  const [lightingStatus, setLightingStatus] = useState<"dim" | "harsh" | "good">("good");
  const [distanceStatus, setDistanceStatus] = useState<"none" | "too_far" | "too_close" | "good">("none");
  const [livenessConfirmed, setLivenessConfirmed] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const samplesRef = useRef<Array<{ identified: boolean; username: string | null; similarity: number }>>([]);
  const outOfPlaceCountRef = useRef(0);

  const stopCameraStream = () => {
    if (videoRef.current) videoRef.current.srcObject = null;
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      setCameraStream(null);
    }
    setCameraActive(false);
    setTrackBox(null);
    setIsInPlace(false);
    setLivenessConfirmed(false);
  };

  const startCamera = async () => {
    setCameraError("");
    setBiometricErrorBanner(null);
    setFrozenFrame(null);
    setScanResult("idle");
    setVerifyProgress(0);
    setTrackBox(null);
    setIsInPlace(false);
    samplesRef.current = [];
    outOfPlaceCountRef.current = 0;
    setLiveAdvice("Position your face inside the camera frame...");

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
      });
      setCameraStream(stream);
      setCameraActive(true);
      if (videoRef.current) videoRef.current.srcObject = stream;
    } catch {
      setCameraError("Camera access denied or unavailable. You may upload a face photo or use your Remote PIN.");
    }
  };

  useEffect(() => {
    if (active) {
      startCamera();
    } else {
      stopCameraStream();
    }
    return () => {
      if (cameraStream) cameraStream.getTracks().forEach((t) => t.stop());
    };
  }, [active]);

  useEffect(() => {
    if (cameraActive && cameraStream && videoRef.current) {
      videoRef.current.srcObject = cameraStream;
      videoRef.current.play().catch(() => {});
    }
  }, [cameraStream, cameraActive]);

  const completeServerBiometricAuth = async (frameB64: string) => {
    const authRes = await biometricLoginWithServer(frameB64);
    if (authRes.valid && authRes.token && authRes.user) {
      saveStoredSession({
        isLoggedIn: true,
        role: "user",
        userName: authRes.user.userName,
        userEmail: authRes.user.userEmail,
        accountNumber: authRes.user.accountNumber,
        token: authRes.token,
        expiresAt: authRes.expiresAt,
      });
      setScanResult("success");
      setLiveAdvice(`Identity verified for ${authRes.user.userName}. Opening session...`);
      window.setTimeout(() => onBiometricLoginSuccess(authRes.user.userName), 700);
    } else {
      setScanResult("unrecognized");
      setBiometricErrorBanner(authRes.message);
      setLiveAdvice(authRes.message);
    }
  };

  // Continuous live frame tracking -> server-verified biometric login
  useEffect(() => {
    if (!active || !cameraActive || scanResult !== "idle") return;
    let cancelled = false;
    let timerId: number | undefined;

    const runStep = async () => {
      if (cancelled) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState < 2 || video.videoWidth === 0) {
        timerId = window.setTimeout(runStep, 300);
        return;
      }

      const frameB64 = captureCenterCropFrame(video, canvas, 360, 360);
      if (!frameB64) {
        timerId = window.setTimeout(runStep, 350);
        return;
      }

      const res = await trackLiveFaceFrame(frameB64, "verify");
      if (cancelled) return;

      setTrackBox(res.box);
      setTrackStatus(res.status);
      setIsInPlace(res.inPlace);
      setLightingStatus(res.lighting);
      setDistanceStatus(res.distanceStatus);

      if (res.liveness?.blinkDetected || (res.liveness?.blinkCount && res.liveness.blinkCount > 0)) {
        setLivenessConfirmed(true);
      }

      if (!res.inPlace) {
        outOfPlaceCountRef.current += 1;
        setLiveAdvice(res.advice);
        if (res.status === "offline") {
          setBiometricErrorBanner("Biometric CV engine (port 8000) is offline. Fail-closed policy active — please sign in using your 4-digit Remote PIN.");
          stopCameraStream();
          setScanResult("quality_issue");
          return;
        }
        timerId = window.setTimeout(runStep, 450);
        return;
      }

      outOfPlaceCountRef.current = 0;
      samplesRef.current.push({
        identified: res.identified,
        username: res.username,
        similarity: res.similarity || 0,
      });

      const pct = Math.min(100, Math.round((samplesRef.current.length / REQUIRED_VERIFY_SAMPLES) * 100));
      setVerifyProgress(pct);

      if (samplesRef.current.length < REQUIRED_VERIFY_SAMPLES) {
        setLiveAdvice("Hold steady — verifying 128-D facial embeddings and EAR liveness...");
        timerId = window.setTimeout(runStep, 520);
        return;
      }

      // Final authoritative server-side verification & token issuance
      setFrozenFrame(frameB64);
      stopCameraStream();
      await completeServerBiometricAuth(frameB64);
    };

    timerId = window.setTimeout(runStep, 450);
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [active, cameraActive, scanResult]);

  const handlePhotoUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = async () => {
      const b64 = String(reader.result || "");
      setFrozenFrame(b64);
      stopCameraStream();
      setLiveAdvice("Verifying uploaded photo against enrolled biometric embeddings...");
      await completeServerBiometricAuth(b64);
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  return (
    <div className="space-y-4 animate-fadeIn max-w-sm mx-auto w-full text-center">
      <div className="space-y-1">
        <h3 className="font-bold text-slate-800 text-lg font-display">Biometric Face Verification</h3>
        <p className="text-slate-400 text-xs">
          128-D ResNet-34 embeddings + EAR passive liveness (fail-closed)
        </p>
      </div>

      <canvas ref={canvasRef} className="hidden" />
      <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoUpload} />

      <div className="relative mx-auto flex items-center justify-center">
        <CircularFaceScanner
          videoRef={videoRef}
          cameraActive={cameraActive}
          frozenPhoto={frozenFrame}
          trackBox={trackBox}
          trackStatus={trackStatus}
          isInPlace={isInPlace}
          isCoachingWarning={
            trackStatus === "too_far" ||
            trackStatus === "too_close" ||
            trackStatus === "too_dark" ||
            trackStatus === "glare" ||
            trackStatus === "off_center" ||
            trackStatus === "multiple_faces" ||
            trackStatus === "blurry"
          }
          progress={verifyProgress}
          distanceStatus={distanceStatus}
          lightingStatus={lightingStatus}
          overlayState={
            scanResult === "success"
              ? "success"
              : scanResult === "unrecognized"
              ? "unrecognized"
              : scanResult === "quality_issue"
              ? "failed"
              : "none"
          }
          livenessConfirmed={livenessConfirmed}
        />
      </div>

      <div className="flex items-center justify-center space-x-3 text-[10px] font-semibold">
        <span className={`px-2 py-0.5 rounded-full flex items-center space-x-1 ${lightingStatus === "good" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}`}>
          <Sun className="w-3 h-3" />
          <span>Light: {lightingStatus}</span>
        </span>
        <span className={`px-2 py-0.5 rounded-full flex items-center space-x-1 ${distanceStatus === "good" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>
          <Move className="w-3 h-3" />
          <span>Pos: {distanceStatus}</span>
        </span>
        <span className={`px-2 py-0.5 rounded-full flex items-center space-x-1 ${livenessConfirmed ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}`}>
          <ShieldCheck className="w-3 h-3" />
          <span>{livenessConfirmed ? "Liveness OK" : "Blink check"}</span>
        </span>
      </div>

      <p className="text-xs font-medium text-slate-600">{liveAdvice}</p>

      {(cameraError || biometricErrorBanner) && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 text-left flex items-start space-x-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{biometricErrorBanner || cameraError}</span>
        </div>
      )}

      <div className="flex items-center justify-center space-x-2 pt-1">
        <button
          type="button"
          onClick={startCamera}
          className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold flex items-center space-x-1.5 cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Retry Scan</span>
        </button>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold flex items-center space-x-1.5 cursor-pointer"
        >
          <Upload className="w-3.5 h-3.5" />
          <span>Upload Photo</span>
        </button>
        <button
          type="button"
          onClick={onFallbackToPin}
          className="px-3.5 py-2 bg-capitec-blue hover:bg-capitec-blue-light text-white rounded-xl text-xs font-semibold flex items-center space-x-1.5 cursor-pointer"
        >
          <Camera className="w-3.5 h-3.5" />
          <span>Use PIN</span>
        </button>
      </div>
    </div>
  );
}
