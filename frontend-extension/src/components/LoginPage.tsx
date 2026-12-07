import { useState, useEffect } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  Smartphone,
  ScanFace,
  AlertCircle,
  UserPlus,
  KeyRound,
  CheckCircle2,
  Mail,
} from "lucide-react";
import { saveStoredSession } from "../utils/authClient";
import PinRecoveryModal from "./auth/PinRecoveryModal";
import AdminLoginModal from "./auth/AdminLoginModal";
import BiometricLoginPanel from "./auth/BiometricLoginPanel";

interface LoginPageProps {
  isSecurityRegistered: boolean;
  userPin: string;
  userFacePhoto: string;
  onLoginSuccess: (name?: string, role?: "user" | "admin") => void;
  onOpenEnrollment: () => void;
}

export default function LoginPage({
  onLoginSuccess,
  onOpenEnrollment,
}: LoginPageProps) {
  const [loginMethod, setLoginMethod] = useState<"pin" | "biometric">("pin");
  const [loginEmail, setLoginEmail] = useState("");
  const [loginEmailReadOnly, setLoginEmailReadOnly] = useState(true);
  const [enteredPin, setEnteredPin] = useState("");
  const [pinError, setPinError] = useState("");
  const [pinSuccessBanner, setPinSuccessBanner] = useState("");
  const [isVerifyingPin, setIsVerifyingPin] = useState(false);
  const [isAccountLocked, setIsAccountLocked] = useState(false);

  const [isAdminModalOpen, setIsAdminModalOpen] = useState(false);
  const [isForgotPinOpen, setIsForgotPinOpen] = useState(false);

  // Neutralize residual autofill on mount
  useEffect(() => {
    setLoginEmail("");
    try {
      localStorage.removeItem("wealthiq_last_email");
      localStorage.removeItem("wealthiq_last_user");
      sessionStorage.removeItem("wealthiq_last_email");
      sessionStorage.removeItem("wealthiq_last_user");
    } catch {}
  }, []);

  const verifyPin = async (pinToVerify: string) => {
    setIsVerifyingPin(true);
    const cleanEmail = loginEmail.trim().toLowerCase();
    if (!cleanEmail) {
      setPinError("Please enter your registered WealthIQ email address.");
      setEnteredPin("");
      setIsVerifyingPin(false);
      return;
    }

    try {
      const res = await fetch("/api/verify-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pin: pinToVerify,
          email: cleanEmail,
          identifier: cleanEmail,
        }),
      });
      const data = await res.json();
      if (res.ok && data.valid && data.token && data.user) {
        saveStoredSession({
          isLoggedIn: true,
          role: "user",
          userName: data.user.userName,
          userEmail: data.user.userEmail,
          accountNumber: data.user.accountNumber,
          token: data.token,
          expiresAt: data.expiresAt,
        });
        setPinSuccessBanner("");
        onLoginSuccess(data.user.userName, "user");
        return;
      }

      setPinError(data.message || "Invalid 4-digit Remote PIN. Please try again.");
      setIsAccountLocked(Boolean(data.locked));
      setEnteredPin("");
      setIsVerifyingPin(false);
    } catch {
      setPinError("Unable to reach the security server. Please try again.");
      setEnteredPin("");
      setIsVerifyingPin(false);
    }
  };

  const handleKeypadPress = (val: string) => {
    if (isVerifyingPin) return;
    setPinError("");
    if (!loginEmail.trim()) {
      setPinError("Please enter your registered WealthIQ email address.");
      document.getElementById("login-email-input")?.focus();
      return;
    }
    if (enteredPin.length < 4) {
      const updated = enteredPin + val;
      setEnteredPin(updated);
      if (updated.length === 4) {
        verifyPin(updated);
      }
    }
  };

  const handleBackspace = () => {
    if (isVerifyingPin) return;
    setPinError("");
    setEnteredPin((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    if (isVerifyingPin) return;
    setPinError("");
    setEnteredPin("");
  };

  // Keyboard support for PIN keypad
  useEffect(() => {
    if (loginMethod !== "pin" || isAdminModalOpen || isForgotPinOpen || isVerifyingPin) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key >= "0" && e.key <= "9") handleKeypadPress(e.key);
      else if (e.key === "Backspace") handleBackspace();
      else if (e.key === "Escape") handleClear();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [loginMethod, isAdminModalOpen, isForgotPinOpen, isVerifyingPin, enteredPin, loginEmail]);

  return (
    <div
      id="login-page-container"
      className="fixed inset-0 bg-slate-100 flex items-center justify-center z-40 p-3 sm:p-4 font-sans overflow-y-auto"
    >
      <div className="bg-white rounded-3xl w-full max-w-4xl border border-slate-200 overflow-hidden shadow-2xl flex flex-col md:flex-row h-auto md:min-h-[620px] animate-scaleUp">
        {/* Left Side: Brand Panel */}
        <div className="bg-capitec-blue p-6 md:p-10 md:w-5/12 text-white flex flex-col justify-between text-left relative overflow-hidden shrink-0">
          <div className="absolute top-0 right-0 w-48 h-48 bg-capitec-red/10 rounded-full blur-3xl" />

          <div className="space-y-4 md:space-y-8 z-10">
            <div>
              <span className="text-2xl md:text-3xl font-extrabold font-display tracking-tight text-white">
                Wealth<span className="text-capitec-red">IQ</span>
              </span>
              <p className="text-[9px] md:text-[10px] font-bold text-slate-300 tracking-widest uppercase mt-0.5 md:mt-1">
                Personal Finance & Biometric Prototype
              </p>
            </div>

            <div className="space-y-2 md:space-y-4">
              <h2 className="text-lg md:text-2xl font-bold font-display tracking-tight leading-snug">
                Simplify. Personalize. Grow.
              </h2>
              <p className="text-slate-300 text-xs leading-relaxed hidden md:block">
                Explore interactive cash-flow analytics, savings goal modeling, and server-enforced PIN, Email OTP, and facial biometric authentication.
              </p>
            </div>
          </div>

          <div className="pt-4 md:pt-8 border-t border-slate-100/10 space-y-3 md:space-y-4 text-slate-300 text-[10px] md:text-[11px] z-10 hidden sm:block">
            <div className="flex items-center space-x-2.5">
              <ShieldCheck className="w-3.5 h-3.5 md:w-4 md:h-4 text-emerald-400 shrink-0" />
              <span>HMAC-SHA256 Hashed PINs & Signed Sessions</span>
            </div>
            <div className="flex items-center space-x-2.5">
              <Smartphone className="w-3.5 h-3.5 md:w-4 md:h-4 text-emerald-400 shrink-0" />
              <span>3-Strike Lockout & Token-Gated OTP Reset</span>
            </div>
            <p className="text-[9px] text-slate-400 font-mono mt-2 pt-2 border-t border-slate-800 hidden md:block">
              © 2026 WealthIQ Academic Prototype (SPU NPRJ740)
            </p>
          </div>
        </div>

        {/* Right Side: Auth Tabs & Controls */}
        <div className="p-6 md:p-10 flex-1 flex flex-col justify-between bg-white text-left overflow-y-auto">
          <div className="flex justify-center items-center pb-4 border-b border-slate-100 shrink-0">
            <div className="flex space-x-1 bg-slate-100 p-1 rounded-xl">
              <button
                id="btn-tab-pin-login"
                onClick={() => setLoginMethod("pin")}
                className={`px-3 md:px-4 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                  loginMethod === "pin" ? "bg-white text-capitec-blue shadow-3xs" : "text-slate-500 hover:text-slate-800"
                }`}
              >
                Remote PIN
              </button>
              <button
                id="btn-tab-bio-login"
                onClick={() => setLoginMethod("biometric")}
                className={`px-3 md:px-4 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer flex items-center space-x-1 ${
                  loginMethod === "biometric" ? "bg-white text-capitec-blue shadow-3xs" : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <ScanFace className="w-3.5 h-3.5" />
                <span>Biometrics</span>
              </button>
            </div>
          </div>

          <div className="flex-1 my-4 md:my-5 flex flex-col justify-center">
            {loginMethod === "pin" ? (
              <div className="space-y-4 animate-fadeIn max-w-sm mx-auto w-full">
                <div className="text-center space-y-1">
                  <h3 className="font-bold text-slate-800 text-lg font-display">
                    Sign In to Wealth<span className="text-capitec-red">IQ</span>
                  </h3>
                  <p className="text-slate-400 text-xs">
                    Enter your registered email and 4-digit Remote PIN.
                  </p>
                </div>

                <div className="space-y-1.5 text-left">
                  <div className="flex justify-between items-center">
                    <label className="text-xs font-semibold text-slate-700">Registered Email Address</label>
                    <span className="text-[10px] text-slate-400 font-mono">Bearer Session Auth</span>
                  </div>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                      <Mail className="w-4 h-4" />
                    </div>
                    <input
                      id="login-email-input"
                      name="noval_direct_login_user"
                      type="text"
                      readOnly={loginEmailReadOnly}
                      onFocus={() => setLoginEmailReadOnly(false)}
                      onClick={() => setLoginEmailReadOnly(false)}
                      value={loginEmail}
                      onChange={(e) => {
                        setLoginEmail(e.target.value);
                        setPinError("");
                      }}
                      placeholder="johndoe@email.com"
                      className="w-full pl-9 pr-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-capitec-blue/20 focus:border-capitec-blue transition"
                      autoComplete="off"
                    />
                  </div>
                </div>

                {pinError && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-600 font-semibold space-y-2">
                    <div className="flex items-center space-x-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{pinError}</span>
                    </div>
                    {isAccountLocked && (
                      <button
                        type="button"
                        onClick={() => setIsForgotPinOpen(true)}
                        className="w-full py-2 bg-capitec-red hover:bg-capitec-red-dark text-white rounded-lg text-xs font-bold transition flex items-center justify-center space-x-1 cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>Unlock Account via Email OTP</span>
                      </button>
                    )}
                  </div>
                )}

                {pinSuccessBanner && !pinError && (
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-700 font-semibold flex items-center space-x-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                    <span>{pinSuccessBanner}</span>
                  </div>
                )}

                {/* PIN Dots */}
                <div className="flex space-x-4 justify-center py-4 bg-slate-50 rounded-2xl border border-slate-200">
                  {[0, 1, 2, 3].map((idx) => (
                    <div
                      key={idx}
                      className={`w-4 h-4 rounded-full transition-all duration-200 ${
                        enteredPin.length > idx
                          ? "bg-capitec-blue scale-110 shadow-xs"
                          : "bg-slate-200 border border-slate-300"
                      }`}
                    />
                  ))}
                </div>

                {/* Numeric Keypad */}
                <div className="grid grid-cols-3 gap-2.5 max-w-[260px] mx-auto">
                  {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((num) => (
                    <button
                      key={num}
                      type="button"
                      disabled={isVerifyingPin}
                      onClick={() => handleKeypadPress(num)}
                      className="h-12 rounded-xl bg-slate-50 hover:bg-slate-100 active:scale-95 border border-slate-200 text-slate-800 font-bold text-lg font-mono transition cursor-pointer"
                    >
                      {num}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={isVerifyingPin}
                    onClick={handleClear}
                    className="h-12 rounded-xl bg-slate-50 hover:bg-red-50 border border-slate-200 text-slate-500 hover:text-capitec-red font-semibold text-xs transition cursor-pointer"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={isVerifyingPin}
                    onClick={() => handleKeypadPress("0")}
                    className="h-12 rounded-xl bg-slate-50 hover:bg-slate-100 active:scale-95 border border-slate-200 text-slate-800 font-bold text-lg font-mono transition cursor-pointer"
                  >
                    0
                  </button>
                  <button
                    type="button"
                    disabled={isVerifyingPin}
                    onClick={handleBackspace}
                    className="h-12 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-600 font-semibold text-xs transition cursor-pointer"
                  >
                    ⌫
                  </button>
                </div>

                <div className="flex items-center justify-between pt-1 text-xs">
                  <button
                    id="btn-open-forgot-pin"
                    type="button"
                    onClick={() => setIsForgotPinOpen(true)}
                    className="text-capitec-blue hover:text-capitec-red font-semibold transition cursor-pointer flex items-center space-x-1"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>Forgot Remote PIN?</span>
                  </button>
                  <button
                    id="btn-open-enrollment"
                    type="button"
                    onClick={onOpenEnrollment}
                    className="text-slate-600 hover:text-capitec-blue font-semibold transition cursor-pointer flex items-center space-x-1"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>Register Account</span>
                  </button>
                </div>
              </div>
            ) : (
              <BiometricLoginPanel
                active={loginMethod === "biometric"}
                onBiometricLoginSuccess={(name) => onLoginSuccess(name, "user")}
                onFallbackToPin={() => setLoginMethod("pin")}
              />
            )}
          </div>

          {/* Footer: Administrator Portal Entry */}
          <div className="pt-4 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400">
            <span>Server-enforced RBAC & Session Contract</span>
            <button
              id="btn-open-admin-portal"
              type="button"
              onClick={() => setIsAdminModalOpen(true)}
              className="flex items-center space-x-1 text-slate-500 hover:text-capitec-red font-semibold transition cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>Admin SecOps</span>
            </button>
          </div>
        </div>
      </div>

      {/* Separated Recovery & Admin Modals */}
      <PinRecoveryModal
        isOpen={isForgotPinOpen}
        initialEmail={loginEmail.trim()}
        onClose={() => setIsForgotPinOpen(false)}
        onResetComplete={(msg) => {
          setLoginMethod("pin");
          setEnteredPin("");
          setPinError("");
          setIsAccountLocked(false);
          setPinSuccessBanner(msg);
        }}
      />

      <AdminLoginModal
        isOpen={isAdminModalOpen}
        onClose={() => setIsAdminModalOpen(false)}
        onAdminLoginSuccess={(name) => onLoginSuccess(name, "admin")}
      />
    </div>
  );
}
