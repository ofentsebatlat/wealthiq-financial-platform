import { useState, FormEvent } from "react";
import { ShieldAlert, X, AlertCircle, Lock } from "lucide-react";
import { saveStoredSession } from "../../utils/authClient";

interface AdminLoginModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAdminLoginSuccess: (name: string) => void;
}

export default function AdminLoginModal({
  isOpen,
  onClose,
  onAdminLoginSuccess,
}: AdminLoginModalProps) {
  const [username, setUsername] = useState("admin");
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  if (!isOpen) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: username.trim(),
          pin: pin.trim(),
        }),
      });
      const data = await res.json();
      if (res.ok && data.valid && data.token) {
        saveStoredSession({
          isLoggedIn: true,
          role: "admin",
          userName: data.user?.userName || "System Administrator",
          userEmail: data.user?.userEmail || "admin.secops@wealthiq.co.za",
          accountNumber: data.user?.accountNumber || "CAP-ADMIN-001",
          token: data.token,
          expiresAt: data.expiresAt,
        });
        setPin("");
        onClose();
        onAdminLoginSuccess(data.user?.userName || "System Administrator");
        return;
      }
      setError(data.message || "Invalid administrator credentials.");
      setPin("");
    } catch {
      setError("Unable to reach the WealthIQ security server.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div id="admin-login-modal" className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center z-50 p-4 animate-fadeIn">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-md p-6 sm:p-7 text-left space-y-5 shadow-2xl text-white">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-xl bg-capitec-red/20 text-capitec-red border border-capitec-red/30 flex items-center justify-center">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-sm text-white">Administrator Access Portal</h3>
              <p className="text-[10px] text-slate-400 font-mono">Server-Verified RBAC Session</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1">
              Administrator Username
            </label>
            <input
              id="admin-username-input"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-hidden focus:border-capitec-red"
              placeholder="admin"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1">
              Administrator Credential
            </label>
            <input
              id="admin-pin-input"
              type="password"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono focus:outline-hidden focus:border-capitec-red"
              placeholder="Enter configured ADMIN_PIN"
              required
            />
            <p className="text-[10px] text-slate-400 mt-1">
              Verified server-side via HMAC-SHA256 on <code className="text-slate-300">/api/admin/login</code> with 3-strike lockout.
            </p>
          </div>

          {error && (
            <div className="p-2.5 bg-rose-950/60 border border-rose-800 rounded-xl text-rose-300 text-xs flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            id="btn-submit-admin-login"
            type="submit"
            disabled={loading}
            className="w-full py-2.5 bg-capitec-red hover:bg-capitec-red-dark disabled:opacity-50 text-white font-bold text-xs rounded-xl shadow-md transition cursor-pointer flex items-center justify-center space-x-1.5"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>{loading ? "Verifying..." : "Authorize Administrator Session"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
