import type { Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { GoogleGenAI } from "@google/genai";

function getEnv(key: string): string {
  try {
    const netlifyEnv = (globalThis as any).Netlify?.env?.get?.(key);
    if (typeof netlifyEnv === "string" && netlifyEnv.trim()) {
      return netlifyEnv.trim();
    }
  } catch {}
  return (process.env[key] || "").trim();
}

function isSmtpConfigured(): boolean {
  const user = getEnv("EMAIL_USER");
  const pass = getEnv("EMAIL_PASS").replace(/\s+/g, "");
  return (
    Boolean(user && pass) &&
    user !== "your-email@gmail.com" &&
    pass !== "your-16-char-app-password"
  );
}

async function sendSmtpEmail(options: {
  to: string;
  cc?: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{ liveSmtpDelivered: boolean; transportMode: "smtp" | "serverless_fallback"; from: string; error?: string }> {
  const user = getEnv("EMAIL_USER");
  const pass = getEnv("EMAIL_PASS").replace(/\s+/g, "");
  const host = getEnv("EMAIL_HOST") || "smtp.gmail.com";
  const portRaw = getEnv("EMAIL_PORT");
  // Default to 465 (implicit SSL) for Gmail in serverless functions; honor explicit 587/STARTTLS too
  const port = portRaw ? parseInt(portRaw, 10) : 465;
  const from =
    getEnv("EMAIL_FROM") ||
    (user ? `"WealthIQ Security" <${user}>` : `"WealthIQ Security" <security@wealthiq.co.za>`);

  if (!isSmtpConfigured()) {
    return { liveSmtpDelivered: false, transportMode: "serverless_fallback", from };
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      ...(port !== 465 ? { requireTLS: true } : {}),
      auth: { user, pass },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 12000,
    });

    await transporter.sendMail({
      from,
      to: options.to,
      ...(options.cc ? { cc: options.cc } : {}),
      subject: options.subject,
      text: options.text,
      html: options.html,
    });

    return { liveSmtpDelivered: true, transportMode: "smtp", from };
  } catch (err: any) {
    console.error("[WealthIQ Netlify SMTP] Delivery failed:", err?.message || err);
    return {
      liveSmtpDelivered: false,
      transportMode: "serverless_fallback",
      from,
      error: err?.message || "SMTP_DELIVERY_FAILED",
    };
  }
}

function buildOtpEmail(otp: string) {
  const subject = "Your WealthIQ security code";
  const text = `Your Global One Remote Banking verification code is: ${otp}. This code expires in 5 minutes. Never share it with anyone, including bank staff. If you did not request this, ignore this email and contact support.`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; color: #0f172a;">
      <h2 style="margin: 0 0 12px 0; font-size: 18px; color: #003366;">WealthIQ Global One Remote Banking Reset</h2>
      <p style="font-size: 14px; line-height: 1.6; color: #334155;">
        Your Global One Remote Banking verification code is:
      </p>
      <div style="margin: 16px 0; padding: 14px 20px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; font-family: monospace; font-size: 24px; font-weight: 700; letter-spacing: 6px; text-align: center; color: #0f172a;">
        ${otp}
      </div>
      <p style="font-size: 13px; line-height: 1.5; color: #475569;">
        This code expires in <strong>5 minutes</strong>. Never share it with anyone, including bank staff. If you did not request this, ignore this email and contact support on 078 697 6181.
      </p>
    </div>
  `.trim();
  return { subject, text, html };
}

const OTP_TTL_MS = 5 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const HIGH_VALUE_STEP_UP_THRESHOLD = 5000;

const DEFAULT_FALLBACK_SECRET = "wealthiq-netlify-hmac-secret-configure-env-9f8e7d6c5b4a3210";

function getSecret(): string {
  const s = getEnv("SESSION_SECRET") || getEnv("OTP_SECRET");
  return s.length >= 16 ? s : DEFAULT_FALLBACK_SECRET;
}

function hmacHex(prefix: string, value: string): string {
  return crypto.createHmac("sha256", getSecret()).update(prefix + value).digest("hex");
}

function hashPin(pin: string): string {
  return hmacHex("pin:", String(pin).trim());
}

function hashOtp(otp: string): string {
  return hmacHex("otp:", String(otp).trim());
}

function hashResetToken(token: string): string {
  return hmacHex("reset:", String(token).trim());
}

function hashAdminSecret(secret: string): string {
  return hmacHex("admin:", String(secret).trim());
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function verifyPinHash(candidate: string, storedHash?: string): boolean {
  const clean = String(candidate || "").trim();
  if (!/^\d{4}$/.test(clean) || !storedHash || storedHash.length !== 64) return false;
  return timingSafeEqualStr(hashPin(clean), storedHash);
}

function verifyAdminCreds(username: string, secret: string): boolean {
  const expectedUser = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
  if (String(username || "").trim().toLowerCase() !== expectedUser) return false;
  const preHashed = (process.env.ADMIN_PIN_HASH || "").trim().toLowerCase();
  const expectedHash = preHashed.length === 64 ? preHashed : hashAdminSecret(process.env.ADMIN_PIN || "9999");
  return timingSafeEqualStr(hashAdminSecret(secret), expectedHash);
}

interface TokenSession {
  sid: string;
  uid: string;
  userName: string;
  userEmail: string;
  accountNumber: string;
  role: "user" | "admin";
  iat: number;
  exp: number;
}

function issueSignedToken(params: Omit<TokenSession, "sid" | "iat" | "exp">): { token: string; expiresAt: number; sid: string } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const sid = crypto.randomBytes(12).toString("hex");
  const payload: TokenSession = { ...params, sid, iat: now, exp: expiresAt };
  const bodyB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getSecret()).update("wiq.v1." + bodyB64).digest("base64url");
  return { token: `wiq1.${bodyB64}.${sig}`, expiresAt, sid };
}

function parseAndVerifyToken(rawToken: string | null, revokedSids: Record<string, number>): TokenSession | null {
  if (!rawToken) return null;
  const parts = rawToken.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "wiq1") return null;
  const [, bodyB64, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", getSecret()).update("wiq.v1." + bodyB64).digest("base64url");
  if (!timingSafeEqualStr(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8")) as TokenSession;
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    if (revokedSids[parsed.sid]) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractBearer(req: Request): string | null {
  const h = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  const alt = req.headers.get("x-wealthiq-session") || "";
  return alt.trim() || null;
}

function maskEmail(email: string): string {
  const clean = email.trim().toLowerCase();
  const at = clean.indexOf("@");
  if (at <= 0) return "us***@wealthiq.co.za";
  const local = clean.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}${"*".repeat(Math.max(3, local.length - 2))}${clean.slice(at)}`;
}

function sanitizeUser(u: any) {
  return {
    userId: u.userId,
    userName: u.userName,
    userFacePhoto: u.userFacePhoto || "",
    isSecurityRegistered: Boolean(u.isSecurityRegistered),
    startingBalance: Number(u.startingBalance ?? 0),
    monthlySalary: Number(u.monthlySalary ?? 0),
    userEmail: u.userEmail,
    userPhone: u.userPhone || "",
    accountNumber: u.accountNumber,
    accountType: u.accountType || "Global One Account",
    enrollmentDate: u.enrollmentDate || "",
    isFrozen: Boolean(u.isFrozen),
    hasFacePhoto: Boolean(u.userFacePhoto),
    biometricEnrolled: Boolean(u.isSecurityRegistered || u.userFacePhoto),
    lastLogin: u.lastLogin,
    role: "user" as const,
  };
}

interface BlobState {
  users: Record<string, any>;
  events: any[];
  messages: any[];
  emails: any[];
  lockouts: Record<string, { count: number; lockedUntil: number; lastAttempt: number }>;
  otps: Record<string, { hash: string; createdAt: number; expiresAt: number; attempts: number; used: boolean }>;
  resetTokens: Record<string, { email: string; expiresAt: number; used: boolean }>;
  lastOtpReq: Record<string, number>;
  revokedSids: Record<string, number>;
}

function createInitialState(): BlobState {
  return {
    users: {
      "Ofentse Batlang": {
        userId: "usr_ofentse_batlang_01",
        userName: "Ofentse Batlang",
        userPinHash: hashPin("1234"),
        userFacePhoto: "",
        isSecurityRegistered: true,
        startingBalance: 36546.55,
        monthlySalary: 45000,
        userEmail: "ofentsebatlang@gmail.com",
        userPhone: "+27 78 697 6181",
        accountNumber: "1431289445",
        accountType: "Global One Account",
        enrollmentDate: "July 1, 2026",
        isFrozen: false,
      },
      "Bokang Khakhau": {
        userId: "usr_bokang_khakhau_02",
        userName: "Bokang Khakhau",
        userPinHash: hashPin("2025"),
        userFacePhoto: "",
        isSecurityRegistered: true,
        startingBalance: 80000,
        monthlySalary: 68000,
        userEmail: "khakhaumoepeng@gmail.com",
        userPhone: "0710894216",
        accountNumber: "1602309986",
        accountType: "Global One Transactional",
        enrollmentDate: "November 5, 2026",
        isFrozen: false,
      },
    },
    events: [],
    messages: [],
    emails: [],
    lockouts: {},
    otps: {},
    resetTokens: {},
    lastOtpReq: {},
    revokedSids: {},
  };
}

let memoryFallbackState: BlobState | null = null;

async function loadState(): Promise<BlobState> {
  try {
    const store = getStore("wealthiq-state-v2");
    const raw = await store.get("db", { type: "json" });
    if (raw && typeof raw === "object") {
      const state = { ...createInitialState(), ...(raw as any) } as BlobState;
      // Strip any legacy plaintext userPin fields if present
      let changed = false;
      for (const u of Object.values(state.users)) {
        if (u && "userPin" in u) {
          if (!u.userPinHash && u.userPin) u.userPinHash = hashPin(String(u.userPin));
          delete u.userPin;
          changed = true;
        }
      }
      if (changed) await saveState(state);
      return state;
    }
    const init = createInitialState();
    await store.setJSON("db", init);
    return init;
  } catch {
    if (!memoryFallbackState) memoryFallbackState = createInitialState();
    return memoryFallbackState;
  }
}

async function saveState(state: BlobState): Promise<void> {
  // Prune expired revoked session IDs
  const now = Date.now();
  for (const [sid, exp] of Object.entries(state.revokedSids)) {
    if (now > exp) delete state.revokedSids[sid];
  }
  try {
    const store = getStore("wealthiq-state-v2");
    await store.setJSON("db", state);
  } catch {
    memoryFallbackState = state;
  }
}

function findUser(state: BlobState, identifier: string): { key: string; user: any } | null {
  const clean = String(identifier || "").trim().toLowerCase();
  if (!clean) return null;
  for (const [key, u] of Object.entries(state.users)) {
    if (
      (u.userEmail && String(u.userEmail).trim().toLowerCase() === clean) ||
      (u.userName && String(u.userName).trim().toLowerCase() === clean) ||
      key.toLowerCase() === clean ||
      (u.accountNumber && String(u.accountNumber).trim() === clean) ||
      (u.userId && String(u.userId).toLowerCase() === clean)
    ) {
      return { key, user: u };
    }
  }
  return null;
}

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function generateDynamicInsights(context: any = {}): string[] {
  const { transactions = [], balance = 0, income = 0, expenses = 0 } = context;
  const balNum = typeof balance === "number" ? balance : 0;
  const incNum = typeof income === "number" ? income : 0;
  const expNum = typeof expenses === "number" ? expenses : 0;

  if (!Array.isArray(transactions) || transactions.length === 0 || (incNum === 0 && expNum === 0)) {
    return [
      "Account Clean Slate: Your Global One account is initialized as of today. Record your first deposit or expense to start tracking live telemetry.",
      "7-Day Compound Yield: At 8.25% p.a., even unallocated transactional funds earn interest. Move funds to a 32-Day Notice Pocket to maximize return.",
      "Liquid Capital Target: Financial advisors recommend maintaining a 3 to 6-month living reserve. As you log transactions, your runway will calculate live.",
      "SARS TFSA Exemption: South African tax law allows up to R36,000 annually in Tax-Free Savings Accounts with zero tax on dividends or interest.",
    ];
  }
  const runway = (balNum / (expNum || 1)).toFixed(1);
  const weekly = (balNum * 0.0825 * (7 / 365)).toFixed(2);
  return [
    `Liquid Capital Runway: At R${balNum.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}, you maintain ~${runway} months of liquid reserve against R${expNum.toLocaleString("en-ZA")} monthly outflows.`,
    `7-Day Simulated Yield: At 8.25% p.a., your balance accrues ~R${weekly} per week.`,
    "SARS Tax Immunity: Maximize your annual R36,000 Tax-Free Savings Account (TFSA) allowance before February 28.",
    "Savings Consistency: Directing surplus inflows into goal-based pockets strengthens long-term compound growth.",
  ];
}

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/\.netlify\/functions\/api/, "/api");
  const method = req.method.toUpperCase();

  let body: any = {};
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  }

  const state = await loadState();
  const rawToken = extractBearer(req);
  const authSession = parseAndVerifyToken(rawToken, state.revokedSids);

  const requireAuthCheck = (): Response | null => {
    if (!authSession) return jsonResponse({ ok: false, error: "UNAUTHORIZED", message: "Authentication required." }, 401);
    return null;
  };
  const requireAdminCheck = (): Response | null => {
    if (!authSession) return jsonResponse({ ok: false, error: "UNAUTHORIZED", message: "Administrator authentication required." }, 401);
    if (authSession.role !== "admin") return jsonResponse({ ok: false, error: "FORBIDDEN", message: "Administrator privileges required." }, 403);
    return null;
  };

  // Health
  if (route === "/api/health" && method === "GET") {
    return jsonResponse({
      status: "ok",
      timestamp: new Date().toISOString(),
      gemini_active: Boolean(getEnv("GEMINI_API_KEY")),
      smtpConfigured: isSmtpConfigured(),
      stepUpThreshold: HIGH_VALUE_STEP_UP_THRESHOLD,
      authContract: "bearer-hmac-v1",
      mode: "netlify-functions",
    });
  }

  // Check email availability
  if (route === "/api/check-email" && method === "GET") {
    const email = String(url.searchParams.get("email") || "").trim().toLowerCase();
    if (!email) return jsonResponse({ error: "EMAIL_REQUIRED", message: "Email is required." }, 400);
    const exists = Boolean(findUser(state, email));
    return jsonResponse(exists ? { exists: true, message: "This email is already in use. Please log in or use a different email." } : { exists: false });
  }

  // Retail PIN Login (strictly identifier-bound, zero master-PIN bypass)
  if (route === "/api/verify-pin" && method === "POST") {
    const cleanPin = String(body.pin || "").trim();
    const cleanId = String(body.identifier || body.email || "").trim().toLowerCase();
    if (!/^\d{4}$/.test(cleanPin)) return jsonResponse({ valid: false, message: "A 4-digit numeric PIN is required." }, 400);
    if (!cleanId) return jsonResponse({ valid: false, message: "Registered email or identifier is required." }, 400);

    const found = findUser(state, cleanId);
    if (!found) return jsonResponse({ valid: false, error: "EMAIL_NOT_FOUND", message: "Email not found. This email is not registered with WealthIQ." }, 404);

    const lockKey = found.user.userEmail.toLowerCase();
    const lockRec = state.lockouts[lockKey];
    if (lockRec && lockRec.lockedUntil > Date.now()) {
      const remainingMinutes = Math.max(1, Math.ceil((lockRec.lockedUntil - Date.now()) / 60000));
      return jsonResponse({ valid: false, locked: true, remainingMinutes, message: `Security Lockout: Wait ${remainingMinutes} minute(s) or reset PIN via Email OTP.` }, 423);
    }

    if (verifyPinHash(cleanPin, found.user.userPinHash)) {
      if (found.user.isFrozen) return jsonResponse({ valid: false, error: "ACCOUNT_FROZEN", message: "Account frozen by Bank Security." }, 403);
      delete state.lockouts[lockKey];
      found.user.lastLogin = new Date().toISOString();
      const { token, expiresAt } = issueSignedToken({
        uid: found.user.userId,
        userName: found.user.userName,
        userEmail: found.user.userEmail,
        accountNumber: found.user.accountNumber,
        role: "user",
      });
      state.events.unshift({
        id: "evt-pin-" + Date.now(),
        timestamp: new Date().toISOString(),
        userName: found.user.userName,
        accountNumber: found.user.accountNumber,
        method: "pin",
        status: "success",
        device: "WealthIQ Web (Netlify)",
        details: "Authenticated via HMAC-SHA256 Remote PIN.",
      });
      await saveState(state);
      return jsonResponse({ valid: true, success: true, token, expiresAt, role: "user", user: sanitizeUser(found.user) });
    }

    const nextCount = (lockRec && lockRec.lockedUntil <= Date.now() ? 0 : (lockRec?.count || 0)) + 1;
    if (nextCount >= 3) {
      state.lockouts[lockKey] = { count: nextCount, lockedUntil: Date.now() + 15 * 60 * 1000, lastAttempt: Date.now() };
      await saveState(state);
      return jsonResponse({ valid: false, locked: true, remainingMinutes: 15, message: "Security Lockout: 3 consecutive failed PIN attempts. Account locked for 15 minutes." }, 423);
    }
    state.lockouts[lockKey] = { count: nextCount, lockedUntil: 0, lastAttempt: Date.now() };
    await saveState(state);
    return jsonResponse({ valid: false, attemptsRemaining: 3 - nextCount, message: `Invalid 4-digit Remote PIN. ${3 - nextCount} attempt(s) remaining.` }, 401);
  }

  // Dedicated Admin Login
  if (route === "/api/admin/login" && method === "POST") {
    const cleanUser = String(body.username || "").trim().toLowerCase();
    const secret = String(body.pin || body.password || "").trim();
    if (!cleanUser || !secret) return jsonResponse({ valid: false, message: "Administrator credentials required." }, 400);

    const lockKey = `admin:${cleanUser}`;
    const lockRec = state.lockouts[lockKey];
    if (lockRec && lockRec.lockedUntil > Date.now()) {
      return jsonResponse({ valid: false, locked: true, message: "Administrator login temporarily locked." }, 423);
    }

    if (verifyAdminCreds(cleanUser, secret)) {
      delete state.lockouts[lockKey];
      const { token, expiresAt } = issueSignedToken({
        uid: "admin_secops_001",
        userName: "System Administrator",
        userEmail: "admin.secops@wealthiq.co.za",
        accountNumber: "CAP-ADMIN-001",
        role: "admin",
      });
      state.events.unshift({
        id: "evt-adm-" + Date.now(),
        timestamp: new Date().toISOString(),
        userName: "System Administrator",
        accountNumber: "CAP-ADMIN-001",
        method: "admin_portal",
        status: "success",
        device: "SecOps Admin Console",
        details: "SecOps admin authenticated via /api/admin/login.",
      });
      await saveState(state);
      return jsonResponse({
        valid: true,
        success: true,
        token,
        expiresAt,
        role: "admin",
        user: { userId: "admin_secops_001", userName: "System Administrator", accountNumber: "CAP-ADMIN-001", role: "admin" },
      });
    }

    const nextCount = (lockRec?.count || 0) + 1;
    state.lockouts[lockKey] = {
      count: nextCount,
      lockedUntil: nextCount >= 3 ? Date.now() + 15 * 60 * 1000 : 0,
      lastAttempt: Date.now(),
    };
    await saveState(state);
    return jsonResponse({ valid: false, message: "Invalid administrator credentials." }, nextCount >= 3 ? 423 : 401);
  }

  // Biometric login (proxies to PYTHON_BACKEND_URL if configured, else fails closed)
  if (route === "/api/auth/biometric-login" && method === "POST") {
    const pyBase = (process.env.PYTHON_BACKEND_URL || "").trim().replace(/\/+$/, "");
    if (!pyBase) {
      return jsonResponse({
        valid: false,
        error: "BIOMETRIC_ENGINE_OFFLINE",
        message: "Biometric microservice is not configured on this serverless deployment (fail-closed). Please sign in with your 4-digit Remote PIN.",
      }, 503);
    }
    try {
      const pyRes = await fetch(`${pyBase}/identify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ photo_b64: body.photo_b64 }),
      });
      const data: any = await pyRes.json();
      if (!pyRes.ok || !data.identified || !data.is_match || !data.username) {
        return jsonResponse({ valid: false, message: data.advice || "Face not recognized." }, 401);
      }
      const found = findUser(state, data.username);
      if (!found || found.user.isFrozen) return jsonResponse({ valid: false, message: "Account unavailable or frozen." }, 403);
      const { token, expiresAt } = issueSignedToken({
        uid: found.user.userId,
        userName: found.user.userName,
        userEmail: found.user.userEmail,
        accountNumber: found.user.accountNumber,
        role: "user",
      });
      return jsonResponse({ valid: true, success: true, token, expiresAt, role: "user", user: sanitizeUser(found.user) });
    } catch {
      return jsonResponse({ valid: false, error: "BIOMETRIC_ENGINE_OFFLINE", message: "Biometric backend unreachable (fail-closed)." }, 503);
    }
  }

  // Session check, logout, step-up verification
  if (route === "/api/auth/session" && method === "GET") {
    const err = requireAuthCheck();
    if (err) return err;
    return jsonResponse({ authenticated: true, role: authSession!.role, user: { userId: authSession!.uid, userName: authSession!.userName, userEmail: authSession!.userEmail, accountNumber: authSession!.accountNumber, role: authSession!.role } });
  }

  if (route === "/api/auth/logout" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    state.revokedSids[authSession!.sid] = authSession!.exp;
    await saveState(state);
    return jsonResponse({ ok: true, success: true });
  }

  if (route === "/api/auth/verify-step-up" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const found = findUser(state, authSession!.userEmail);
    if (!found) return jsonResponse({ valid: false, message: "Account not found." }, 404);
    if (body.pin && verifyPinHash(String(body.pin), found.user.userPinHash)) {
      return jsonResponse({ valid: true, success: true, method: "pin" });
    }
    return jsonResponse({ valid: false, message: "Incorrect 4-digit Remote PIN." }, 401);
  }

  // Authenticated profile read (self or admin only)
  if (route === "/api/security-profile" && method === "GET") {
    const err = requireAuthCheck();
    if (err) return err;
    const q = (url.searchParams.get("name") || url.searchParams.get("identifier") || "").trim();
    const target = q ? findUser(state, q) : findUser(state, authSession!.userEmail);
    if (!target) return jsonResponse({ error: "USER_NOT_FOUND", message: "User profile not found." }, 404);
    const isOwner = target.user.userId === authSession!.uid || target.user.userEmail.toLowerCase() === authSession!.userEmail.toLowerCase();
    if (authSession!.role !== "admin" && !isOwner) return jsonResponse({ error: "FORBIDDEN", message: "Access denied." }, 403);
    return jsonResponse(sanitizeUser(target.user));
  }

  // Registration & authenticated owner profile update
  if ((route === "/api/auth/register" || route === "/api/security-profile") && method === "POST") {
    const cleanEmail = String(body.userEmail || "").trim().toLowerCase();
    const cleanName = String(body.userName || "").trim();
    if (!cleanEmail || !/^\S+@\S+\.\S+$/.test(cleanEmail)) {
      return jsonResponse({ ok: false, error: "INVALID_EMAIL", message: "Please enter a valid email address." }, 400);
    }

    const existing = findUser(state, cleanEmail);
    if (authSession && (body.isUpdate || existing)) {
      const target = existing || findUser(state, cleanName);
      if (target) {
        const isOwner = target.user.userId === authSession.uid || target.user.userEmail.toLowerCase() === authSession.userEmail.toLowerCase();
        if (authSession.role !== "admin" && !isOwner) return jsonResponse({ ok: false, error: "FORBIDDEN", message: "Access denied." }, 403);
        if (cleanName) target.user.userName = cleanName;
        if (body.userPhone !== undefined) target.user.userPhone = body.userPhone;
        if (body.userFacePhoto !== undefined) target.user.userFacePhoto = body.userFacePhoto;
        if (typeof body.startingBalance === "number") target.user.startingBalance = body.startingBalance;
        if (body.userPin && /^\d{4}$/.test(String(body.userPin).trim())) target.user.userPinHash = hashPin(String(body.userPin).trim());
        await saveState(state);
        return jsonResponse({ ok: true, success: true, profile: sanitizeUser(target.user) });
      }
    }

    if (existing) {
      return jsonResponse({ ok: false, error: "EMAIL_ALREADY_IN_USE", message: "This email is already in use. Please log in or use a different email." }, 409);
    }
    if (body.isUpdate && !authSession) {
      return jsonResponse({ ok: false, error: "UNAUTHORIZED", message: "Authentication required." }, 401);
    }

    const cleanPin = String(body.userPin || "").trim();
    if (!cleanName || !/^\d{4}$/.test(cleanPin)) {
      return jsonResponse({ ok: false, error: "INVALID_INPUT", message: "Full name and 4-digit PIN are required." }, 400);
    }

    const userId = body.userId || `usr_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const accNo = body.accountNumber ? String(body.accountNumber).trim() : `16${Math.floor(10000000 + Math.random() * 90000000)}`;
    const record = {
      userId,
      userName: cleanName,
      userPinHash: hashPin(cleanPin),
      userFacePhoto: body.userFacePhoto || "",
      isSecurityRegistered: true,
      startingBalance: body.startingBalance !== undefined ? Number(body.startingBalance) : 0,
      monthlySalary: body.monthlySalary !== undefined ? Number(body.monthlySalary) : 0,
      userEmail: cleanEmail,
      userPhone: body.userPhone || "",
      accountNumber: accNo,
      accountType: body.accountType || "Global One Account",
      enrollmentDate: body.enrollmentDate || new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }),
      isFrozen: false,
    };
    state.users[cleanName] = record;
    const { token, expiresAt } = issueSignedToken({ uid: userId, userName: cleanName, userEmail: cleanEmail, accountNumber: accNo, role: "user" });
    await saveState(state);
    return jsonResponse({ ok: true, success: true, token, expiresAt, profile: sanitizeUser(record) });
  }

  // OTP Request / Verify / Token-Gated Reset
  if ((route === "/api/pin-reset/request-otp" || route === "/api/request-otp") && method === "POST") {
    const cleanEmail = String(body.email || body.identifier || "").trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) return jsonResponse({ ok: false, error: "INVALID_EMAIL", message: "Please enter a valid email address." }, 400);
    const last = state.lastOtpReq[cleanEmail] || 0;
    if (Date.now() - last < RESEND_COOLDOWN_MS) return jsonResponse({ ok: false, error: "WAIT_BEFORE_RESEND", message: "Please wait a moment before requesting another code." }, 429);
    const found = findUser(state, cleanEmail);
    if (!found) return jsonResponse({ ok: false, error: "EMAIL_NOT_FOUND", message: "Email not found. This email is not registered with WealthIQ." }, 404);

    const otp = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const expiresAt = Date.now() + OTP_TTL_MS;
    state.otps[cleanEmail] = { hash: hashOtp(otp), createdAt: Date.now(), expiresAt, attempts: 0, used: false };
    state.lastOtpReq[cleanEmail] = Date.now();
    await saveState(state);

    const { subject, text, html } = buildOtpEmail(otp);
    const mailRes = await sendSmtpEmail({ to: cleanEmail, subject, text, html });

    return jsonResponse({
      ok: true,
      success: true,
      expiresAt,
      maskedEmail: maskEmail(cleanEmail),
      resendCooldownSeconds: 60,
      deliveryMode: "email",
      transportMode: mailRes.transportMode,
      liveSmtpDelivered: mailRes.liveSmtpDelivered,
      message: mailRes.liveSmtpDelivered
        ? `A 6-digit security code has been emailed to ${maskEmail(cleanEmail)}.`
        : "Security OTP generated (serverless fallback — set EMAIL_USER & EMAIL_PASS in Netlify Environment Variables for live Gmail delivery).",
    });
  }

  if ((route === "/api/pin-reset/verify-otp" || route === "/api/verify-otp") && method === "POST") {
    const cleanEmail = String(body.email || body.identifier || "").trim().toLowerCase();
    const cleanOtp = String(body.otp || body.code || "").replace(/\D/g, "").trim();
    const rec = state.otps[cleanEmail];
    if (!rec || rec.used) return jsonResponse({ ok: false, error: "OTP_INVALID", message: "Invalid or already used OTP." }, 400);
    if (Date.now() > rec.expiresAt) return jsonResponse({ ok: false, error: "OTP_EXPIRED", message: "This code has expired." }, 400);
    if (rec.attempts >= MAX_OTP_ATTEMPTS) return jsonResponse({ ok: false, error: "OTP_LOCKED", message: "Too many attempts." }, 429);
    if (!timingSafeEqualStr(hashOtp(cleanOtp), rec.hash)) {
      rec.attempts += 1;
      await saveState(state);
      const left = Math.max(0, MAX_OTP_ATTEMPTS - rec.attempts);
      return jsonResponse({ ok: false, error: left === 0 ? "OTP_LOCKED" : "OTP_INVALID", attemptsLeft: left, message: left === 0 ? "Too many attempts." : `Incorrect code. ${left} attempt(s) left.` }, left === 0 ? 429 : 400);
    }
    rec.used = true;
    const rawResetToken = crypto.randomBytes(24).toString("hex");
    state.resetTokens[hashResetToken(rawResetToken)] = { email: cleanEmail, expiresAt: Date.now() + RESET_TOKEN_TTL_MS, used: false };
    await saveState(state);
    return jsonResponse({ ok: true, valid: true, resetToken: rawResetToken });
  }

  if ((route === "/api/pin-reset/set-pin" || route === "/api/reset-pin") && method === "POST") {
    const rawReset = String(body.resetToken || "").trim();
    const newPin = String(body.newPin || "").trim();
    if (!rawReset) return jsonResponse({ ok: false, error: "RESET_TOKEN_REQUIRED", message: "A verified single-use OTP reset token is required." }, 401);
    if (!/^\d{4}$/.test(newPin)) return jsonResponse({ ok: false, error: "INVALID_PIN", message: "New PIN must be 4 numeric digits." }, 400);
    const rec = state.resetTokens[hashResetToken(rawReset)];
    if (!rec || rec.used || Date.now() > rec.expiresAt) return jsonResponse({ ok: false, error: "RESET_TOKEN_INVALID", message: "Reset token is invalid or expired." }, 400);
    const found = findUser(state, rec.email);
    if (!found) return jsonResponse({ ok: false, error: "USER_NOT_FOUND", message: "Account not found." }, 404);
    found.user.userPinHash = hashPin(newPin);
    delete state.lockouts[rec.email];
    rec.used = true;
    await saveState(state);
    return jsonResponse({ ok: true, success: true, userName: found.user.userName, message: "Remote PIN reset successfully." });
  }

  // Admin-only routes
  if ((route === "/api/users" || route === "/api/admin/users") && method === "GET") {
    const err = requireAdminCheck();
    if (err) return err;
    return jsonResponse({ users: Object.values(state.users).map(sanitizeUser) });
  }

  if (route === "/api/clear-lockout" && method === "POST") {
    const err = requireAdminCheck();
    if (err) return err;
    if (body.email || body.identifier) {
      delete state.lockouts[String(body.email || body.identifier).trim().toLowerCase()];
    } else {
      state.lockouts = {};
    }
    await saveState(state);
    return jsonResponse({ ok: true, success: true, message: "Security lockout cleared." });
  }

  if (route === "/api/admin/login-events" && method === "GET") {
    const err = requireAdminCheck();
    if (err) return err;
    return jsonResponse({ events: state.events });
  }

  if (route === "/api/admin/login-events" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const evt = {
      id: "evt-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: authSession!.role === "admin" ? (body.userName || authSession!.userName) : authSession!.userName,
      accountNumber: authSession!.role === "admin" ? (body.accountNumber || authSession!.accountNumber) : authSession!.accountNumber,
      method: body.method || "client_telemetry",
      status: body.status || "success",
      details: body.details || "Authenticated event logged.",
    };
    state.events.unshift(evt);
    await saveState(state);
    return jsonResponse({ success: true, event: evt });
  }

  if (route === "/api/admin/clear-events" && method === "POST") {
    const err = requireAdminCheck();
    if (err) return err;
    state.events = [];
    await saveState(state);
    return jsonResponse({ ok: true, success: true });
  }

  if (route === "/api/admin/user-status" && method === "POST") {
    const err = requireAdminCheck();
    if (err) return err;
    const target = findUser(state, String(body.identifier || body.email || body.userName || ""));
    if (!target) return jsonResponse({ ok: false, error: "USER_NOT_FOUND", message: "Account not found." }, 404);
    if (typeof body.isFrozen === "boolean") target.user.isFrozen = body.isFrozen;
    if (body.resetPin && /^\d{4}$/.test(String(body.resetPin).trim())) target.user.userPinHash = hashPin(String(body.resetPin).trim());
    if (typeof body.adjustBalance === "number") target.user.startingBalance = body.adjustBalance;
    await saveState(state);
    return jsonResponse({ ok: true, success: true, user: sanitizeUser(target.user) });
  }

  // Authenticated Support & AI routes
  if (route === "/api/support/message" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const desc = String(body.description || body.message || "").trim();
    if (!desc) return jsonResponse({ success: false, message: "Message description is required." }, 400);
    const ref = body.bankReference || `CAS-${Math.floor(10000 + Math.random() * 90000)}-WIQ`;
    const timestamp = new Date().toISOString();
    const category = body.category || "General";
    const subject = body.subject || `${category} Inquiry`;

    const mailRes = await sendSmtpEmail({
      to: authSession!.userEmail,
      subject: `WealthIQ Banker Support Reference: ${ref} — ${subject}`,
      text: `Dear ${authSession!.userName},\n\nYour WealthIQ Banker Support inquiry (${ref}) has been received.\nCategory: ${category}\nDetails: ${desc}\n\nLogged at ${timestamp}.`,
      html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:540px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;color:#0f172a;"><h2 style="margin:0 0 12px;color:#003366;">WealthIQ Banker Support Confirmation</h2><p style="font-size:14px;color:#334155;">Dear <strong>${authSession!.userName}</strong>, your support inquiry has been received.</p><div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px;margin:16px 0;font-size:13px;"><p style="margin:4px 0;"><strong>Reference:</strong> ${ref}</p><p style="margin:4px 0;"><strong>Category:</strong> ${category}</p><p style="margin:4px 0;"><strong>Details:</strong> ${desc.replace(/</g, "&lt;")}</p></div><p style="font-size:12px;color:#64748b;">Logged at ${timestamp}.</p></div>`,
    });

    state.messages.unshift({
      id: `msg-${Date.now()}`,
      bankReference: ref,
      timestamp,
      userName: authSession!.userName,
      userEmail: authSession!.userEmail,
      category,
      subject,
      description: desc,
      deliveryMode: mailRes.liveSmtpDelivered ? "smtp" : "local_simulated_record",
      liveSmtpDelivered: mailRes.liveSmtpDelivered,
    });
    await saveState(state);
    return jsonResponse({
      success: true,
      bankReference: ref,
      clientCopy: authSession!.userEmail,
      deliveryMode: mailRes.liveSmtpDelivered ? "smtp" : "local_simulated_record",
      liveSmtpDelivered: mailRes.liveSmtpDelivered,
      timestamp,
      message: mailRes.liveSmtpDelivered
        ? `Inquiry (${ref}) logged and confirmation emailed to ${authSession!.userEmail}.`
        : `Inquiry (${ref}) recorded in local support queue.`,
    });
  }

  if (route === "/api/support/messages" && method === "GET") {
    const err = requireAuthCheck();
    if (err) return err;
    const messages = authSession!.role === "admin"
      ? state.messages
      : state.messages.filter((m: any) => String(m.userEmail || "").toLowerCase() === authSession!.userEmail.toLowerCase());
    return jsonResponse({ messages });
  }

  if (route === "/api/support/send-pop" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const recipientEmail = String(body.recipientEmail || "").trim();
    if (!recipientEmail || !/^\S+@\S+\.\S+$/.test(recipientEmail)) {
      return jsonResponse({ success: false, message: "A valid recipient email is required." }, 400);
    }
    const ref = `POP-${body.transactionId ? String(body.transactionId).toUpperCase() : Date.now()}-2026`;
    const timestamp = new Date().toISOString();
    const popSubject = body.subject || `WealthIQ Proof of Payment & Statement (${ref})`;
    const formattedAmt = Number(body.transactionAmount || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const desc = body.transactionDescription || "Payment";
    const popText = body.body || `WealthIQ Proof of Payment\nReference: ${ref}\nFrom: ${authSession!.userName} (Account: ${authSession!.accountNumber})\nAmount: R ${formattedAmt}\nDescription: ${desc}\nDate: ${timestamp}`;
    const popHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;color:#0f172a;"><h2 style="margin:0 0 12px;color:#003366;">WealthIQ Proof of Payment</h2><div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:16px;margin:16px 0;font-size:14px;"><p style="margin:6px 0;"><strong>Reference:</strong> ${ref}</p><p style="margin:6px 0;"><strong>Payer:</strong> ${authSession!.userName} (${authSession!.accountNumber})</p><p style="margin:6px 0;"><strong>Amount:</strong> R ${formattedAmt}</p><p style="margin:6px 0;"><strong>Description:</strong> ${desc}</p><p style="margin:6px 0;"><strong>Timestamp:</strong> ${timestamp}</p></div>${body.body ? `<p style="font-size:13px;color:#334155;white-space:pre-wrap;">${String(body.body).replace(/</g, "&lt;")}</p>` : ""}</div>`;

    const mailRes = await sendSmtpEmail({
      to: recipientEmail,
      cc: body.ccEmail ? String(body.ccEmail).trim() : undefined,
      subject: popSubject,
      text: popText,
      html: popHtml,
    });

    state.emails.unshift({
      id: `email-${Date.now()}`,
      reference: ref,
      timestamp,
      to: recipientEmail,
      cc: body.ccEmail || undefined,
      from: mailRes.from,
      userEmail: authSession!.userEmail,
      subject: popSubject,
      deliveryMode: mailRes.liveSmtpDelivered ? "smtp" : "local_simulated_record",
      liveSmtpDelivered: mailRes.liveSmtpDelivered,
    });
    await saveState(state);
    return jsonResponse({
      success: true,
      reference: ref,
      deliveredTo: recipientEmail,
      ccDeliveredTo: body.ccEmail || null,
      deliveryMode: mailRes.liveSmtpDelivered ? "smtp" : "local_simulated_record",
      liveSmtpDelivered: mailRes.liveSmtpDelivered,
      timestamp,
      message: mailRes.liveSmtpDelivered
        ? `Proof of Payment (${ref}) emailed via live SMTP to ${recipientEmail}.`
        : `POP record (${ref}) logged locally (configure EMAIL_USER & EMAIL_PASS in Netlify for live Gmail delivery).`,
    });
  }

  if (route === "/api/support/emails" && method === "GET") {
    const err = requireAuthCheck();
    if (err) return err;
    const emails = authSession!.role === "admin"
      ? state.emails
      : state.emails.filter((e: any) => String(e.userEmail || "").toLowerCase() === authSession!.userEmail.toLowerCase());
    return jsonResponse({ emails });
  }

  if (route === "/api/gemini/insights" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (apiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey });
        const resp = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: `Generate 4 concise South African personal finance tips as a JSON array of 4 strings. Balance: R${body.balance}, Income: R${body.income}, Expenses: R${body.expenses}.`,
          config: { responseMimeType: "application/json" },
        });
        const parsed = JSON.parse(resp.text || "[]");
        if (Array.isArray(parsed) && parsed.length > 0) return jsonResponse({ insights: parsed, mode: "gemini_live" });
      } catch {}
    }
    return jsonResponse({ insights: generateDynamicInsights(body), mode: "heuristic_fallback" });
  }

  if (route === "/api/gemini/guidance" && method === "POST") {
    const err = requireAuthCheck();
    if (err) return err;
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (apiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey });
        const resp = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: String(body.prompt || ""),
          config: { systemInstruction: `You are WealthIQ Coach (South Africa, currency R). Balance: R${body.balance}, Income: R${body.income}, Expenses: R${body.expenses}. Reply concisely in Markdown (<250 words).` },
        });
        if (resp.text) return jsonResponse({ response: resp.text, mode: "gemini_live" });
      } catch {}
    }
    return jsonResponse({ response: "### WealthIQ Coach (Offline Heuristic Mode)\nFocus on building a 3–6 month emergency reserve in a high-yield pocket and maximizing your R36,000/yr SARS TFSA limit.", mode: "heuristic_fallback" });
  }

  return jsonResponse({ error: "NOT_FOUND", message: `API route ${route} not found.` }, 404);
};
