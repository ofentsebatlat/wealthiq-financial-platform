import { useState, useEffect, FormEvent } from "react";
import {
  KeyRound,
  X,
  Check,
  AlertCircle,
  ArrowRight,
  ShieldCheck,
  RefreshCw,
  Eye,
  EyeOff,
  Lock,
  CheckCircle2,
} from "lucide-react";

interface PinRecoveryModalProps {
  isOpen: boolean;
  initialEmail?: string;
  onClose: () => void;
  onResetComplete: (message: string) => void;
}

function formatCountdown(totalSeconds: number) {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function mapOtpErrorCode(errorCode?: string, attemptsLeft?: number, fallbackMsg?: string): string {
  switch (errorCode) {
    case "EMAIL_NOT_FOUND":
      return "Email not found. This email is not registered with WealthIQ.";
    case "OTP_INVALID": {
      const rem = typeof attemptsLeft === "number" ? attemptsLeft : 0;
      return `Incorrect code. You have ${rem} attempt${rem === 1 ? "" : "s"} left.`;
    }
    case "OTP_EXPIRED":
      return "This code has expired. Please request a new one.";
    case "OTP_LOCKED":
      return "Too many attempts. Please request a new code.";
    case "WAIT_BEFORE_RESEND":
      return "Please wait a moment before requesting another code.";
    case "INVALID_EMAIL":
      return "Please enter a valid email address.";
    default:
      return fallbackMsg || "Unable to verify security code. Please try again.";
  }
}

export default function PinRecoveryModal({
  isOpen,
  initialEmail = "",
  onClose,
  onResetComplete,
}: PinRecoveryModalProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [email, setEmail] = useState(initialEmail);
  const [otp, setOtp] = useState("");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [otpExpiresAt, setOtpExpiresAt] = useState<number | null>(null);
  const [otpSecondsLeft, setOtpSecondsLeft] = useState(300);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resetToken, setResetToken] = useState("");
  const [deliverySummary, setDeliverySummary] = useState<{
    liveSmtpDelivered: boolean;
    transportMode: string;
    previewUrl?: string;
    notice?: string;
  } | null>(null);

  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [showNewPin, setShowNewPin] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);

  // Reset modal state whenever opened
  useEffect(() => {
    if (isOpen) {
      setStep(1);
      setEmail(initialEmail);
      setOtp("");
      setResetToken("");
      setNewPin("");
      setConfirmPin("");
      setError("");
      setDeliverySummary(null);
    }
  }, [isOpen, initialEmail]);

  // 5-minute OTP expiry countdown
  useEffect(() => {
    if (!isOpen || step !== 2 || !otpExpiresAt) return;
    const update = () => setOtpSecondsLeft(Math.max(0, Math.ceil((otpExpiresAt - Date.now()) / 1000)));
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [isOpen, step, otpExpiresAt]);

  // 60-second resend cooldown
  useEffect(() => {
    if (!isOpen || resendCooldown <= 0) return;
    const id = window.setInterval(() => setResendCooldown((prev) => Math.max(0, prev - 1)), 1000);
    return () => window.clearInterval(id);
  }, [isOpen, resendCooldown]);

  if (!isOpen) return null;

  const requestOtp = async (cleanEmail: string) => {
    setError("");
    setDeliverySummary(null);
    setLoading(true);
    try {
      const res = await fetch("/api/pin-reset/request-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail.trim().toLowerCase() }),
      });
      const data = await res.json();
      if (res.ok && (data.ok || data.success)) {
        setMaskedEmail(data.maskedEmail || cleanEmail);
        const exp = typeof data.expiresAt === "number" ? data.expiresAt : Date.now() + 5 * 60 * 1000;
        setOtpExpiresAt(exp);
        setOtpSecondsLeft(Math.max(0, Math.ceil((exp - Date.now()) / 1000)));
        setResendCooldown(60);
        setOtp("");
        setStep(2);

        setDeliverySummary({
          liveSmtpDelivered: Boolean(data.liveSmtpDelivered),
          transportMode: data.transportMode || data.deliveryMode || "email",
          previewUrl: data.demoMailto?.previewUrl,
          notice: data.liveSmtpDelivered
            ? "Delivered via live SMTP mail gateway."
            : `Local prototype fallback (${data.transportMode || data.deliveryMode || "dev_inbox"}) — not sent via external live SMTP.`,
        });
      } else {
        setError(mapOtpErrorCode(data.error, data.attemptsLeft, data.message));
      }
    } catch {
      setError("Unable to reach the WealthIQ security server. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleStep1Submit = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    const clean = email.trim().toLowerCase();
    if (!clean || !/^\S+@\S+\.\S+$/.test(clean)) {
      setError("Please enter a valid email address.");
      return;
    }
    await requestOtp(clean);
  };

  const handleStep2Submit = async (customOtp?: string, e?: FormEvent) => {
    if (e) e.preventDefault();
    setError("");
    const cleanOtp = (customOtp !== undefined ? customOtp : otp).replace(/\D/g, "").trim();
    if (cleanOtp.length !== 6) {
      setError("Please enter the complete 6-digit OTP security code.");
      return;
    }
    if (otpSecondsLeft <= 0) {
      setOtp("");
      setError("This code has expired. Please request a new one.");
      return;
    }
    setIsVerifyingOtp(true);
    try {
      const res = await fetch("/api/pin-reset/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase(), otp: cleanOtp }),
      });
      const data = await res.json();
      if (res.ok && (data.ok || data.valid) && data.resetToken) {
        setResetToken(data.resetToken);
        setNewPin("");
        setConfirmPin("");
        setStep(3);
      } else {
        setOtp("");
        setError(mapOtpErrorCode(data.error, data.attemptsLeft, data.message));
      }
    } catch {
      setOtp("");
      setError("Failed to verify OTP security code. Please try again.");
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  const handleStep3Submit = async (autoConfirmVal?: string, e?: FormEvent) => {
    if (e) e.preventDefault();
    setError("");
    const cleanNewPin = newPin.trim();
    const cleanConfirm = (autoConfirmVal !== undefined ? autoConfirmVal : confirmPin).trim();

    if (!/^\d{4}$/.test(cleanNewPin)) {
      setError("New Remote PIN must be exactly 4 numeric digits.");
      return;
    }
    if (cleanNewPin !== cleanConfirm) {
      setError("New PIN and confirmation PIN do not match. Please re-enter.");
      return;
    }
    if (!resetToken) {
      setError("Your PIN reset session has expired. Please verify a new security code.");
      setStep(1);
      return;
    }

    setLoading(true);
    try {
      const res = await fetch("/api/pin-reset/set-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetToken, newPin: cleanNewPin }),
      });
      const data = await res.json();
      if (res.ok && (data.ok || data.success)) {
        setResetToken("");
        setNewPin("");
        setConfirmPin("");
        setStep(4);
      } else {
        setError(data.message || "Failed to reset Remote PIN. Please request a new code.");
      }
    } catch {
      setError("Unable to reach the server to save your new PIN. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div id="forgot-pin-modal" className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center z-50 p-4 animate-fadeIn">
      <div className="bg-white border border-slate-200 rounded-3xl w-full max-w-md p-6 sm:p-7 text-left space-y-5 shadow-2xl text-slate-800">
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center space-x-2.5">
            <div className="w-9 h-9 rounded-xl bg-capitec-red/10 text-capitec-red border border-capitec-red/20 flex items-center justify-center">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-sm text-slate-900 font-display">Forgot Remote PIN</h3>
              <p className="text-[10px] text-slate-400 font-mono">Token-Gated OTP Recovery</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 text-sm p-1 rounded-lg hover:bg-slate-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="flex items-center justify-between px-2 pt-1">
          {[
            { num: 1, label: "Email" },
            { num: 2, label: "Security OTP" },
            { num: 3, label: "New PIN" },
            { num: 4, label: "Done" },
          ].map((s, idx) => (
            <div key={s.num} className="flex items-center">
              <div className="flex flex-col items-center">
                <div
                  className={`w-6 h-6 rounded-full text-[11px] font-bold flex items-center justify-center transition-all ${
                    step === s.num
                      ? "bg-capitec-red text-white shadow-xs scale-105"
                      : step > s.num
                      ? "bg-emerald-600 text-white"
                      : "bg-slate-100 text-slate-400"
                  }`}
                >
                  {step > s.num ? <Check className="w-3.5 h-3.5" /> : s.num}
                </div>
                <span className="text-[9px] font-medium text-slate-500 mt-0.5">{s.label}</span>
              </div>
              {idx < 3 && (
                <div className={`w-8 sm:w-12 h-0.5 mx-1 mb-3 ${step > s.num ? "bg-emerald-500" : "bg-slate-200"}`} />
              )}
            </div>
          ))}
        </div>

        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-600 font-semibold flex items-center space-x-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {step === 1 && (
          <form onSubmit={handleStep1Submit} className="space-y-4" autoComplete="off">
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Registered Email Address</label>
              <input
                id="forgot-email-input"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-800 focus:bg-white focus:outline-none focus:border-capitec-blue transition"
                placeholder="johndoe@email.com"
                autoComplete="off"
                required
              />
              <p className="text-[10px] text-slate-400">
                A 6-digit HMAC-hashed OTP will be generated with a 5-minute server-enforced expiry.
              </p>
            </div>
            <div className="pt-2 flex justify-end space-x-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 border border-slate-200 text-slate-500 hover:bg-slate-50 rounded-xl text-xs font-semibold transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-5 py-2 bg-capitec-blue hover:bg-capitec-blue-light disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-sm transition cursor-pointer flex items-center space-x-1"
              >
                <span>{loading ? "Sending OTP..." : "Request Security OTP"}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </form>
        )}

        {step === 2 && (
          <form onSubmit={(e) => handleStep2Submit(undefined, e)} className="space-y-4">
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl space-y-1.5 text-emerald-950 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold flex items-center space-x-1.5 text-emerald-800">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Security OTP Issued</span>
                </span>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-md font-semibold ${
                    otpSecondsLeft > 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"
                  }`}
                >
                  {otpSecondsLeft > 0 ? `Expires in ${formatCountdown(otpSecondsLeft)}` : "Code expired (0:00)"}
                </span>
              </div>
              <p className="text-[11px] text-emerald-900">
                Verification code issued for <strong className="font-mono">{maskedEmail}</strong>.
              </p>
              {deliverySummary && (
                <p className="text-[10px] text-emerald-800">
                  {deliverySummary.notice}
                  {deliverySummary.previewUrl && (
                    <a
                      href={deliverySummary.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-2 underline font-bold"
                    >
                      Open Ethereal Preview
                    </a>
                  )}
                </p>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-700">Enter 6-Digit OTP Security Code</label>
                <button
                  type="button"
                  onClick={() => resendCooldown === 0 && !loading && requestOtp(email)}
                  disabled={resendCooldown > 0 || loading}
                  className="text-[11px] font-semibold flex items-center space-x-1 text-capitec-blue disabled:text-slate-400 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                  <span>{resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend code"}</span>
                </button>
              </div>
              <input
                type="text"
                maxLength={6}
                inputMode="numeric"
                value={otp}
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setOtp(val);
                  if (val.length === 6 && otpSecondsLeft > 0) handleStep2Submit(val);
                }}
                disabled={otpSecondsLeft <= 0 || isVerifyingOtp}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-center text-sm font-mono tracking-widest text-slate-900 focus:bg-white focus:outline-none focus:border-capitec-blue transition"
                placeholder="••••••"
                autoFocus
                required
              />
            </div>

            <div className="pt-2 flex justify-between space-x-2">
              <button
                type="button"
                onClick={() => {
                  setError("");
                  setOtp("");
                  setStep(1);
                }}
                className="px-4 py-2 border border-slate-200 text-slate-500 hover:bg-slate-50 rounded-xl text-xs font-semibold transition cursor-pointer"
              >
                Back
              </button>
              <button
                type="submit"
                disabled={isVerifyingOtp || otp.length !== 6 || otpSecondsLeft <= 0}
                className="px-5 py-2 bg-capitec-blue hover:bg-capitec-blue-light disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-sm transition cursor-pointer flex items-center space-x-1"
              >
                <span>{isVerifyingOtp ? "Verifying..." : "Verify Security Code"}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </form>
        )}

        {step === 3 && (
          <form onSubmit={(e) => handleStep3Submit(undefined, e)} className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="block text-xs font-semibold text-slate-700">New 4-Digit Remote PIN</label>
                <button
                  type="button"
                  onClick={() => setShowNewPin(!showNewPin)}
                  className="text-[10px] text-slate-400 hover:text-slate-600 flex items-center space-x-1 cursor-pointer"
                >
                  {showNewPin ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  <span>{showNewPin ? "Hide" : "Show"}</span>
                </button>
              </div>
              <input
                type={showNewPin ? "text" : "password"}
                maxLength={4}
                inputMode="numeric"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ""))}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-center text-base font-mono tracking-widest text-slate-900 focus:bg-white focus:outline-none focus:border-capitec-blue transition"
                placeholder="••••"
                autoFocus
                required
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Confirm New 4-Digit Remote PIN</label>
              <input
                type={showNewPin ? "text" : "password"}
                maxLength={4}
                inputMode="numeric"
                value={confirmPin}
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, "");
                  setConfirmPin(val);
                  if (val.length === 4 && newPin.length === 4 && val === newPin) {
                    handleStep3Submit(val);
                  }
                }}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-center text-base font-mono tracking-widest text-slate-900 focus:bg-white focus:outline-none focus:border-capitec-blue transition"
                placeholder="••••"
                required
              />
            </div>

            <div className="pt-2 flex justify-between space-x-2">
              <button
                type="button"
                onClick={() => setStep(2)}
                disabled={loading}
                className="px-4 py-2 border border-slate-200 text-slate-500 hover:bg-slate-50 rounded-xl text-xs font-semibold transition cursor-pointer"
              >
                Back
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-5 py-2 bg-capitec-red hover:bg-capitec-red-dark text-white rounded-xl text-xs font-bold shadow-sm transition cursor-pointer flex items-center space-x-1 disabled:opacity-50"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{loading ? "Saving..." : "Save New PIN"}</span>
              </button>
            </div>
          </form>
        )}

        {step === 4 && (
          <div className="text-center space-y-4 py-2 animate-fadeIn">
            <div className="w-14 h-14 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto shadow-sm">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <div className="space-y-1">
              <h4 className="text-base font-bold text-slate-900 font-display">New PIN Saved Securely</h4>
              <p className="text-xs text-slate-500">
                Your new 4-digit Remote PIN has been hashed with HMAC-SHA256 and prior sessions revoked.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onResetComplete("New PIN created successfully. Sign in with your new 4-digit PIN.");
                onClose();
              }}
              className="w-full py-2.5 bg-capitec-blue hover:bg-capitec-blue-light text-white font-bold text-xs rounded-xl shadow-md transition cursor-pointer flex items-center justify-center space-x-1.5"
            >
              <span>Proceed to Login Page</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
