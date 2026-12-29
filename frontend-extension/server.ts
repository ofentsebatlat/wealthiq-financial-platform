import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import { spawn, ChildProcess } from "child_process";
import {
  handleRequestOtp,
  handleVerifyOtp,
  handleSetNewPinWithToken,
  hashPin,
  UserRecordLookupResult,
  AuditLoggerFn,
} from "./src/services/pinResetService";
import {
  issueSession,
  verifySession,
  revokeSession,
  revokeUserSessions,
  markStepUpVerified,
  isSessionStepUpValid,
  extractBearerToken,
  requireAuth,
  requireAdmin,
  AuthenticatedRequest,
} from "./src/services/sessionService";
import {
  accountStore,
  sanitizeUserForClient,
  verifyAdminCredentials,
  HIGH_VALUE_STEP_UP_THRESHOLD,
} from "./src/services/accountStore";
import {
  getGeminiClient,
  generateContentWithRetry,
  generateDynamicFinancialInsights,
  generateLocalCoachResponse,
} from "./src/services/aiCoachService";
import { isSmtpConfigured, sendTransactionalEmail } from "./src/services/emailService";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Initialize Gemini client lazily on startup
getGeminiClient();

function getClientIp(req: express.Request): string {
  return (
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    req.ip ||
    req.socket?.remoteAddress ||
    "127.0.0.1"
  );
}

// Helper: Look up user by email in authoritative accountStore
function lookupUserByEmailInDb(email: string): UserRecordLookupResult {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const found = accountStore.findByEmail(cleanEmail);
  if (found) {
    return {
      exists: true,
      userKey: found.key,
      userName: found.user.userName,
      userEmail: found.user.userEmail,
      accountNumber: found.user.accountNumber,
    };
  }
  return { exists: false, userEmail: cleanEmail };
}

// Helper: Persist hashed PIN ONLY via accountStore and revoke prior sessions
function updateUserPinInPersistentDb(email: string, _cleanPin: string, pinHash: string): { userName: string } {
  const updated = accountStore.updatePinHashByEmail(email, pinHash);
  revokeUserSessions({ userEmail: email, userName: updated.userName, userId: updated.userId });
  return { userName: updated.userName };
}

// Helper: Audit logger for OTP & PIN reset events (never logs OTP or PIN values)
const recordOtpAuditEvent: AuditLoggerFn = (evt) => {
  const found = accountStore.findByEmail(evt.email) || accountStore.findByIdentifier(evt.email);
  accountStore.addLoginEvent({
    id: `evt-${evt.action}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    userName: evt.userName || found?.user.userName || evt.email,
    accountNumber: found?.user.accountNumber || "N/A",
    method: evt.action,
    status: evt.status,
    device: "WealthIQ Security OTP Service",
    ipAddress: evt.ipAddress || "127.0.0.1",
    details: evt.details,
  });
};

// ============================================================================
// 1. PUBLIC HEALTH & PRE-REGISTRATION CHECKS
// ============================================================================

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    gemini_active: Boolean(getGeminiClient()),
    smtpConfigured: isSmtpConfigured(),
    stepUpThreshold: HIGH_VALUE_STEP_UP_THRESHOLD,
    authContract: "bearer-hmac-v1",
  });
});

// Check whether an email is already registered (does not expose user identity or credentials)
app.get("/api/check-email", (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ error: "EMAIL_REQUIRED", message: "Email is required." });
  }
  const existing = accountStore.findByEmail(email);
  if (existing) {
    return res.json({
      exists: true,
      message: "This email is already in use. Please log in or use a different email.",
    });
  }
  return res.json({ exists: false });
});

// ============================================================================
// 2. AUTHENTICATION, SESSION ISSUANCE & STEP-UP VERIFICATION
// ============================================================================

// POST /api/verify-pin — Retail User 4-digit PIN authentication (strictly bound to identifier; no master-PIN bypass)
app.post("/api/verify-pin", (req, res) => {
  const { pin, identifier, email } = req.body || {};
  const cleanPin = String(pin || "").trim();
  const cleanId = String(identifier || email || "").trim().toLowerCase();

  if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
    return res.status(400).json({ valid: false, success: false, message: "A 4-digit numeric Remote PIN is required." });
  }

  if (!cleanId) {
    return res.status(400).json({
      valid: false,
      success: false,
      message: "Registered email address or account identifier is required.",
    });
  }

  const found = accountStore.findByIdentifier(cleanId);
  if (!found) {
    accountStore.addLoginEvent({
      id: "evt-fail-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: cleanId,
      accountNumber: "N/A",
      method: "pin",
      status: "failed",
      device: "WealthIQ Client (Web)",
      ipAddress: getClientIp(req),
      details: "Failed login attempt: Unknown account identifier.",
    });
    return res.status(404).json({
      valid: false,
      success: false,
      error: "EMAIL_NOT_FOUND",
      message: "Email not found. This email is not registered with WealthIQ.",
    });
  }

  const matchedUser = found.user;

  // Check active brute-force lockout (Security Measure 2)
  const lockStatus = accountStore.isLockedOut(matchedUser);
  if (lockStatus.locked) {
    return res.status(423).json({
      valid: false,
      success: false,
      locked: true,
      remainingMinutes: lockStatus.remainingMinutes,
      message: `Security Lockout: Account temporarily locked due to 3 consecutive failed PIN attempts. Please wait ${lockStatus.remainingMinutes} minute(s) or reset your Remote PIN via Email OTP.`,
    });
  }

  if (accountStore.verifyUserPin(matchedUser, cleanPin)) {
    if (matchedUser.isFrozen) {
      return res.status(403).json({
        valid: false,
        success: false,
        error: "ACCOUNT_FROZEN",
        message: "This account has been temporarily frozen by Bank Security. Please contact Banker Support.",
      });
    }

    accountStore.clearLockoutForUser(matchedUser);
    accountStore.updateAccountByIdentifier(matchedUser.userEmail, {
      lastLogin: new Date().toISOString(),
    });

    const { token, session } = issueSession({
      userId: matchedUser.userId,
      userName: matchedUser.userName,
      userEmail: matchedUser.userEmail,
      accountNumber: matchedUser.accountNumber,
      role: "user",
    });

    accountStore.addLoginEvent({
      id: "evt-pin-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: matchedUser.userName,
      accountNumber: matchedUser.accountNumber,
      method: "pin",
      status: "success",
      device: "WealthIQ Client (Web)",
      ipAddress: getClientIp(req),
      details: `Authenticated via 4-digit Remote Banking PIN (hashed HMAC-SHA256 verification).`,
    });

    return res.json({
      valid: true,
      success: true,
      token,
      expiresAt: session.expiresAt,
      role: "user",
      user: sanitizeUserForClient(matchedUser),
    });
  }

  // Record failed PIN attempt
  const failOutcome = accountStore.recordFailedAttempt(matchedUser);
  if (failOutcome.locked) {
    accountStore.addLoginEvent({
      id: "evt-lockout-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: matchedUser.userName,
      accountNumber: matchedUser.accountNumber,
      method: "pin_brute_force_shield",
      status: "blocked",
      severity: "high",
      device: "WealthIQ Security Shield",
      ipAddress: getClientIp(req),
      details: `Intrusion Defense: 3 consecutive failed PIN attempts detected for ${matchedUser.userName}. Account locked for 15 minutes.`,
    });

    return res.status(423).json({
      valid: false,
      success: false,
      locked: true,
      remainingMinutes: failOutcome.remainingMinutes,
      message:
        "Security Lockout: Account temporarily locked due to 3 consecutive failed PIN attempts. Please wait 15 minutes or reset your Remote PIN via Email OTP.",
    });
  }

  accountStore.addLoginEvent({
    id: "evt-pin-fail-" + Date.now(),
    timestamp: new Date().toISOString(),
    userName: matchedUser.userName,
    accountNumber: matchedUser.accountNumber,
    method: "pin",
    status: "failed",
    severity: "medium",
    device: "WealthIQ Client (Web)",
    ipAddress: getClientIp(req),
    details: `Failed PIN attempt (${failOutcome.count}/3) for user ${matchedUser.userName}.`,
  });

  return res.status(401).json({
    valid: false,
    success: false,
    attemptsRemaining: failOutcome.remaining,
    message: `Invalid 4-digit Remote PIN. ${failOutcome.remaining} attempt(s) remaining before security lockout.`,
  });
});

// POST /api/admin/login — Dedicated Administrator Authentication Endpoint (isolated from retail PINs)
app.post("/api/admin/login", (req, res) => {
  const { username, pin, password } = req.body || {};
  const cleanUser = String(username || "").trim().toLowerCase();
  const secret = String(pin || password || "").trim();

  if (!cleanUser || !secret) {
    return res.status(400).json({
      valid: false,
      success: false,
      message: "Administrator username and credential are required.",
    });
  }

  const adminLockKey = `admin:${cleanUser}`;
  const lockStatus = accountStore.isLockedOut(adminLockKey);
  if (lockStatus.locked) {
    return res.status(423).json({
      valid: false,
      success: false,
      locked: true,
      remainingMinutes: lockStatus.remainingMinutes,
      message: `Administrator login temporarily locked due to repeated failed attempts. Wait ${lockStatus.remainingMinutes} minute(s).`,
    });
  }

  if (verifyAdminCredentials(cleanUser, secret)) {
    accountStore.clearLockoutForUser(adminLockKey);
    const { token, session } = issueSession({
      userId: "admin_secops_001",
      userName: "System Administrator",
      userEmail: "admin.secops@wealthiq.co.za",
      accountNumber: "CAP-ADMIN-001",
      role: "admin",
    });

    accountStore.addLoginEvent({
      id: "evt-adm-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: "System Administrator",
      accountNumber: "CAP-ADMIN-001",
      method: "admin_portal",
      status: "success",
      device: "SecOps Admin Console",
      ipAddress: getClientIp(req),
      details: "SecOps Administrator session authenticated via server-side HMAC credential verification.",
    });

    return res.json({
      valid: true,
      success: true,
      token,
      expiresAt: session.expiresAt,
      role: "admin",
      user: {
        userId: "admin_secops_001",
        userName: "System Administrator",
        userEmail: "admin.secops@wealthiq.co.za",
        accountNumber: "CAP-ADMIN-001",
        accountType: "Security Operations Center",
        role: "admin",
        isAdmin: true,
      },
    });
  }

  const failOutcome = accountStore.recordFailedAttempt(adminLockKey);
  accountStore.addLoginEvent({
    id: "evt-adm-fail-" + Date.now(),
    timestamp: new Date().toISOString(),
    userName: cleanUser,
    accountNumber: "CAP-ADMIN-001",
    method: "admin_portal",
    status: "failed",
    severity: "high",
    device: "SecOps Admin Console",
    ipAddress: getClientIp(req),
    details: `Failed administrator login attempt (${failOutcome.count}/3).`,
  });

  if (failOutcome.locked) {
    return res.status(423).json({
      valid: false,
      success: false,
      locked: true,
      remainingMinutes: failOutcome.remainingMinutes,
      message: "Administrator console locked for 15 minutes after 3 consecutive failed attempts.",
    });
  }

  return res.status(401).json({
    valid: false,
    success: false,
    attemptsRemaining: failOutcome.remaining,
    message: `Invalid administrator credentials. ${failOutcome.remaining} attempt(s) remaining.`,
  });
});

// POST /api/auth/biometric-login — Server-verified facial identification issuing a signed session token
app.post("/api/auth/biometric-login", async (req, res) => {
  const { photo_b64 } = req.body || {};
  if (!photo_b64 || typeof photo_b64 !== "string") {
    return res.status(400).json({ valid: false, success: false, message: "Facial image capture is required." });
  }

  try {
    const pyRes = await fetch("http://127.0.0.1:8000/identify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ photo_b64 }),
      signal: AbortSignal.timeout(8000),
    });

    if (!pyRes.ok) {
      return res.status(503).json({
        valid: false,
        success: false,
        error: "BIOMETRIC_ENGINE_ERROR",
        message: "Biometric verification engine returned an error. Please use your 4-digit Remote PIN.",
      });
    }

    const data: any = await pyRes.json();
    if (!data.identified || !data.is_match || !data.username) {
      accountStore.addLoginEvent({
        id: "evt-bio-fail-" + Date.now(),
        timestamp: new Date().toISOString(),
        userName: "Unrecognized Subject",
        accountNumber: "N/A",
        method: "biometric_face",
        status: "failed",
        similarity: typeof data.similarity === "number" ? data.similarity : 0,
        distance: typeof data.distance === "number" ? data.distance : undefined,
        device: "Webcam Face Scanner",
        ipAddress: getClientIp(req),
        details: data.advice || "Biometric face scan did not match any enrolled profile.",
      });
      return res.status(401).json({
        valid: false,
        success: false,
        similarity: data.similarity ?? 0,
        distance: data.distance,
        message: data.advice || "Face not recognized against enrolled profiles.",
      });
    }

    const found = accountStore.findByIdentifier(data.username);
    if (!found) {
      return res.status(404).json({
        valid: false,
        success: false,
        message: "Matched biometric profile has no active WealthIQ account record.",
      });
    }

    if (found.user.isFrozen) {
      return res.status(403).json({
        valid: false,
        success: false,
        error: "ACCOUNT_FROZEN",
        message: "This account has been temporarily frozen by Bank Security.",
      });
    }

    const lockStatus = accountStore.isLockedOut(found.user);
    if (lockStatus.locked) {
      return res.status(423).json({
        valid: false,
        success: false,
        locked: true,
        remainingMinutes: lockStatus.remainingMinutes,
        message: `Account is currently locked. Please wait ${lockStatus.remainingMinutes} minute(s) or reset your PIN via Email OTP.`,
      });
    }

    accountStore.updateAccountByIdentifier(found.user.userEmail, {
      lastLogin: new Date().toISOString(),
    });

    const { token, session } = issueSession({
      userId: found.user.userId,
      userName: found.user.userName,
      userEmail: found.user.userEmail,
      accountNumber: found.user.accountNumber,
      role: "user",
    });

    accountStore.addLoginEvent({
      id: "evt-bio-" + Date.now(),
      timestamp: new Date().toISOString(),
      userName: found.user.userName,
      accountNumber: found.user.accountNumber,
      method: "biometric_face",
      status: "success",
      similarity: typeof data.similarity === "number" ? data.similarity : undefined,
      distance: typeof data.distance === "number" ? data.distance : undefined,
      device: "Webcam Face Scanner (Server-Verified)",
      ipAddress: getClientIp(req),
      details: `Biometric facial authentication verified (similarity ${data.similarity ?? "N/A"}%).`,
    });

    return res.json({
      valid: true,
      success: true,
      token,
      expiresAt: session.expiresAt,
      role: "user",
      similarity: data.similarity,
      distance: data.distance,
      user: sanitizeUserForClient(found.user),
    });
  } catch {
    return res.status(503).json({
      valid: false,
      success: false,
      error: "BIOMETRIC_ENGINE_OFFLINE",
      message: "Biometric recognition service is offline (fail-closed). Please authenticate with your 4-digit Remote PIN.",
    });
  }
});

// GET /api/auth/session — Verify current session token
app.get("/api/auth/session", requireAuth, (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  if (sess.role === "admin") {
    return res.json({
      authenticated: true,
      role: "admin",
      expiresAt: sess.expiresAt,
      stepUpValid: isSessionStepUpValid(sess),
      user: {
        userId: sess.userId,
        userName: sess.userName,
        userEmail: sess.userEmail,
        accountNumber: sess.accountNumber,
        role: "admin",
      },
    });
  }
  const found = accountStore.findByIdentifier(sess.userEmail || sess.userId);
  if (!found || found.user.isFrozen) {
    revokeSession(req.authToken);
    return res.status(401).json({ authenticated: false, error: "SESSION_REVOKED", message: "Session is no longer valid." });
  }
  return res.json({
    authenticated: true,
    role: "user",
    expiresAt: sess.expiresAt,
    stepUpValid: isSessionStepUpValid(sess),
    user: sanitizeUserForClient(found.user),
  });
});

// POST /api/auth/logout — Immediately revoke active session token
app.post("/api/auth/logout", requireAuth, (req: AuthenticatedRequest, res) => {
  revokeSession(req.authToken);
  return res.json({ ok: true, success: true, message: "Session signed out cleanly." });
});

// POST /api/auth/verify-step-up — Server-side PIN or biometric step-up verification for sensitive operations (transfers >= R5,000, CVV reveal, lock screen unlock)
app.post("/api/auth/verify-step-up", requireAuth, async (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const { pin, photo_b64, action } = req.body || {};

  if (sess.role === "admin") {
    if (pin && verifyAdminCredentials("admin", String(pin))) {
      markStepUpVerified(req.authToken!);
      return res.json({ valid: true, success: true, method: "pin" });
    }
    return res.status(401).json({ valid: false, success: false, message: "Invalid administrator credential." });
  }

  const found = accountStore.findByIdentifier(sess.userEmail || sess.userId);
  if (!found) {
    return res.status(404).json({ valid: false, success: false, message: "Account not found." });
  }

  if (pin) {
    const cleanPin = String(pin).trim();
    if (accountStore.verifyUserPin(found.user, cleanPin)) {
      markStepUpVerified(req.authToken!);
      accountStore.addLoginEvent({
        id: "evt-stepup-" + Date.now(),
        timestamp: new Date().toISOString(),
        userName: found.user.userName,
        accountNumber: found.user.accountNumber,
        method: "step_up_pin",
        status: "success",
        device: "WealthIQ Step-Up Guard",
        ipAddress: getClientIp(req),
        details: `Step-up PIN verified for action: ${action || "sensitive_operation"}.`,
      });
      return res.json({ valid: true, success: true, method: "pin", stepUpVerifiedUntil: sess.stepUpVerifiedUntil });
    }
    return res.status(401).json({ valid: false, success: false, message: "Incorrect 4-digit Remote PIN." });
  }

  if (photo_b64) {
    try {
      const pyRes = await fetch("http://127.0.0.1:8000/verify-user", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: found.user.userName, photo_b64 }),
        signal: AbortSignal.timeout(8000),
      });
      if (!pyRes.ok) {
        return res.status(503).json({ valid: false, success: false, message: "Biometric verification engine unavailable." });
      }
      const data: any = await pyRes.json();
      if (data.is_match) {
        markStepUpVerified(req.authToken!);
        accountStore.addLoginEvent({
          id: "evt-stepup-bio-" + Date.now(),
          timestamp: new Date().toISOString(),
          userName: found.user.userName,
          accountNumber: found.user.accountNumber,
          method: "step_up_biometric",
          status: "success",
          similarity: data.similarity,
          device: "WealthIQ Step-Up Guard",
          ipAddress: getClientIp(req),
          details: `Step-up biometric verified for action: ${action || "sensitive_operation"}.`,
        });
        return res.json({ valid: true, success: true, method: "biometric", similarity: data.similarity, stepUpVerifiedUntil: sess.stepUpVerifiedUntil });
      }
      return res.status(401).json({ valid: false, success: false, message: data.advice || "Facial verification did not match." });
    } catch {
      return res.status(503).json({ valid: false, success: false, message: "Biometric service offline (fail-closed)." });
    }
  }

  return res.status(400).json({ valid: false, success: false, message: "PIN or facial capture required for step-up verification." });
});

// ============================================================================
// 3. USER ACCOUNT REGISTRATION & AUTHORIZED PROFILE ACCESS
// ============================================================================

// GET /api/security-profile — Strictly authenticated; users can ONLY read their own profile (admin can query any)
app.get("/api/security-profile", requireAuth, (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const queryName = ((req.query.name as string) || (req.query.identifier as string) || "").trim();

  if (queryName) {
    const found = accountStore.findByIdentifier(queryName);
    if (!found) {
      return res.status(404).json({ error: "USER_NOT_FOUND", message: "User profile not found." });
    }
    const isOwner =
      found.user.userId === sess.userId ||
      found.user.userEmail.toLowerCase() === sess.userEmail.toLowerCase();
    if (sess.role !== "admin" && !isOwner) {
      return res.status(403).json({
        ok: false,
        error: "FORBIDDEN",
        message: "Access denied. You may only access your own account profile.",
      });
    }
    return res.json(sanitizeUserForClient(found.user));
  }

  const self = accountStore.findByIdentifier(sess.userEmail || sess.userId);
  if (!self) {
    return res.status(404).json({ error: "USER_NOT_FOUND", message: "User profile not found." });
  }
  return res.json(sanitizeUserForClient(self.user));
});

// POST /api/security-profile (and /api/auth/register) —
// Creates a brand-new account (returns signed sessionToken) OR updates an existing account ONLY when authorized as owner/admin.
const registerOrUpdateProfileHandler = (req: AuthenticatedRequest, res: express.Response) => {
  const {
    userPin,
    userFacePhoto,
    userName,
    startingBalance,
    monthlySalary,
    userEmail,
    userPhone,
    idNumber,
    dateOfBirth,
    accountNumber,
    accountType,
    enrollmentDate,
    userId,
    isUpdate,
  } = req.body || {};

  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  const cleanName = String(userName || "").trim();

  if (!cleanEmail || !/^\S+@\S+\.\S+$/.test(cleanEmail)) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: "INVALID_EMAIL",
      message: "Please enter a valid email address.",
    });
  }

  const token = extractBearerToken(req);
  const callerSession = verifySession(token);
  const existingByEmail = accountStore.findByEmail(cleanEmail);
  const existingByName = cleanName ? accountStore.findByIdentifier(cleanName) : null;

  // Case A: Authenticated profile update (must match session owner or admin)
  if (callerSession && (isUpdate || existingByEmail || existingByName)) {
    const targetRecord = existingByEmail || existingByName;
    if (targetRecord) {
      const isOwner =
        targetRecord.user.userId === callerSession.userId ||
        targetRecord.user.userEmail.toLowerCase() === callerSession.userEmail.toLowerCase();

      if (callerSession.role !== "admin" && !isOwner) {
        return res.status(403).json({
          ok: false,
          success: false,
          error: "FORBIDDEN",
          message: "Access denied. You cannot modify another user's account.",
        });
      }

      const updateRes = accountStore.updateAccountByIdentifier(targetRecord.user.userEmail, {
        userName: cleanName || targetRecord.user.userName,
        userEmail: cleanEmail,
        userPhone: userPhone !== undefined ? String(userPhone) : targetRecord.user.userPhone,
        userFacePhoto: userFacePhoto !== undefined ? String(userFacePhoto) : targetRecord.user.userFacePhoto,
        startingBalance: startingBalance !== undefined ? Number(startingBalance) : targetRecord.user.startingBalance,
        monthlySalary: monthlySalary !== undefined ? Number(monthlySalary) : targetRecord.user.monthlySalary,
        ...(userPin && /^\d{4}$/.test(String(userPin).trim()) ? { newPin: String(userPin).trim() } : {}),
      });

      if (!("user" in updateRes)) {
        return res.status(updateRes.status).json({
          ok: false,
          success: false,
          error: updateRes.error,
          message: updateRes.message,
        });
      }

      return res.json({
        ok: true,
        success: true,
        profile: sanitizeUserForClient(updateRes.user),
      });
    }
  }

  // Case B: Unauthenticated call targeting an already-registered email -> 409 EMAIL_ALREADY_IN_USE
  if (existingByEmail) {
    return res.status(409).json({
      ok: false,
      success: false,
      error: "EMAIL_ALREADY_IN_USE",
      message: "This email is already in use. Please log in or use a different email.",
    });
  }

  // Case C: Explicit update flag without authentication -> 401 UNAUTHORIZED
  if (isUpdate && !callerSession) {
    return res.status(401).json({
      ok: false,
      success: false,
      error: "UNAUTHORIZED",
      message: "Authentication required to update an existing profile.",
    });
  }

  // Case D: New user registration
  const created = accountStore.createAccount({
    userName: cleanName,
    userEmail: cleanEmail,
    userPin: String(userPin || "").trim(),
    userFacePhoto: userFacePhoto || "",
    startingBalance: startingBalance !== undefined ? Number(startingBalance) : 0,
    monthlySalary: monthlySalary !== undefined ? Number(monthlySalary) : 0,
    userPhone: userPhone || "",
    accountNumber,
    accountType,
    enrollmentDate,
    idNumber,
    dateOfBirth,
    userId,
  });

  if (!("user" in created)) {
    return res.status(created.status).json({
      ok: false,
      success: false,
      error: created.error,
      message: created.message,
    });
  }

  const { token: newSessionToken, session } = issueSession({
    userId: created.user.userId,
    userName: created.user.userName,
    userEmail: created.user.userEmail,
    accountNumber: created.user.accountNumber,
    role: "user",
  });

  // Sync biometric photo to Python engine if provided (never sends plaintext PIN to Python)
  if (userFacePhoto) {
    fetch("http://127.0.0.1:8000/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: created.user.userName,
        pin: created.user.userPinHash.slice(0, 16),
        photo_b64: userFacePhoto,
      }),
    }).catch(() => {});
  }

  accountStore.addLoginEvent({
    id: "evt-reg-" + Date.now(),
    timestamp: new Date().toISOString(),
    userName: created.user.userName,
    accountNumber: created.user.accountNumber,
    method: "account_enrollment",
    status: "success",
    device: "WealthIQ Onboarding",
    ipAddress: getClientIp(req),
    details: `New account enrolled for ${created.user.userEmail}.`,
  });

  return res.json({
    ok: true,
    success: true,
    token: newSessionToken,
    expiresAt: session.expiresAt,
    profile: sanitizeUserForClient(created.user),
  });
};

app.post("/api/auth/register", registerOrUpdateProfileHandler);
app.post("/api/security-profile", registerOrUpdateProfileHandler);

// ============================================================================
// 4. SECURE EMAIL OTP & TOKEN-GATED PIN RESET FLOW (NO LEGACY BYPASS)
// ============================================================================

const requestOtpHandler = async (req: express.Request, res: express.Response) => {
  const emailInput = String(req.body?.email || req.body?.identifier || "");
  const result = await handleRequestOtp({
    emailInput,
    ipAddress: getClientIp(req),
    lookupUserByEmail: lookupUserByEmailInDb,
    onAuditLog: recordOtpAuditEvent,
  });
  return res.status(result.status).json(result.body);
};

app.post("/api/pin-reset/request-otp", requestOtpHandler);
app.post("/api/request-otp", requestOtpHandler);

const verifyOtpHandler = (req: express.Request, res: express.Response) => {
  const emailInput = String(req.body?.email || req.body?.identifier || "");
  const otpInput = String(req.body?.otp || req.body?.code || "");
  const result = handleVerifyOtp({
    emailInput,
    otpInput,
    ipAddress: getClientIp(req),
    onAuditLog: recordOtpAuditEvent,
  });
  return res.status(result.status).json(result.body);
};

app.post("/api/pin-reset/verify-otp", verifyOtpHandler);
app.post("/api/verify-otp", verifyOtpHandler);

// Strict token-gated PIN reset (BOTH /api/pin-reset/set-pin and /api/reset-pin enforce resetToken)
const setPinWithResetTokenHandler = (req: express.Request, res: express.Response) => {
  const { resetToken, newPin } = req.body || {};
  if (!resetToken || typeof resetToken !== "string" || !resetToken.trim()) {
    return res.status(401).json({
      ok: false,
      success: false,
      error: "RESET_TOKEN_REQUIRED",
      message: "A verified single-use OTP reset token is required to change a Remote PIN.",
    });
  }

  const result = handleSetNewPinWithToken({
    resetToken: resetToken.trim(),
    newPin: String(newPin || ""),
    ipAddress: getClientIp(req),
    updateUserPinInDb: updateUserPinInPersistentDb,
    onAuditLog: recordOtpAuditEvent,
  });

  // Never include plaintext PIN in any response body
  if (result.body && "userPin" in result.body) {
    delete result.body.userPin;
  }

  return res.status(result.status).json(result.body);
};

app.post("/api/pin-reset/set-pin", setPinWithResetTokenHandler);
app.post("/api/reset-pin", setPinWithResetTokenHandler);

// ============================================================================
// 5. ADMINISTRATOR-ONLY SECOPS ENDPOINTS (STRICT requireAdmin)
// ============================================================================

// GET /api/users & /api/admin/users — Admin-only, sanitized (zero PINs or hashes)
const listAdminUsersHandler = (_req: AuthenticatedRequest, res: express.Response) => {
  const users = accountStore.listAllUsers().map((u) => sanitizeUserForClient(u));
  return res.json({ users });
};

app.get("/api/users", requireAdmin, listAdminUsersHandler);
app.get("/api/admin/users", requireAdmin, listAdminUsersHandler);

// POST /api/clear-lockout — Admin-only lockout clearing
app.post("/api/clear-lockout", requireAdmin, (req: AuthenticatedRequest, res) => {
  const { email, identifier } = req.body || {};
  if (email || identifier) {
    accountStore.clearLockoutForUser(String(email || identifier));
  } else {
    accountStore.clearAllLockouts();
  }
  accountStore.addLoginEvent({
    id: "evt-unlock-" + Date.now(),
    timestamp: new Date().toISOString(),
    userName: req.authSession!.userName,
    accountNumber: "CAP-ADMIN-001",
    method: "admin_clear_lockout",
    status: "success",
    device: "SecOps Admin Console",
    ipAddress: getClientIp(req),
    details: `Administrator cleared lockout for ${email || identifier || "all accounts"}.`,
  });
  return res.json({ ok: true, success: true, message: "Security lockout cleared by administrator." });
});

// GET /api/admin/login-events — Admin-only audit stream
app.get("/api/admin/login-events", requireAdmin, (_req: AuthenticatedRequest, res) => {
  return res.json({ events: accountStore.getLoginEvents() });
});

// POST /api/admin/login-events — Requires authenticated session; non-admins bound to own identity
app.post("/api/admin/login-events", requireAuth, (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const body = req.body || {};
  const newEvent = accountStore.addLoginEvent({
    id: "evt-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
    timestamp: new Date().toISOString(),
    userName: sess.role === "admin" ? (body.userName || sess.userName) : sess.userName,
    accountNumber: sess.role === "admin" ? (body.accountNumber || sess.accountNumber) : sess.accountNumber,
    method: body.method || "client_telemetry",
    status: body.status || "success",
    similarity: typeof body.similarity === "number" ? body.similarity : undefined,
    distance: typeof body.distance === "number" ? body.distance : undefined,
    device: body.device || "WealthIQ Web Client",
    ipAddress: getClientIp(req),
    details: body.details || "Authenticated security telemetry event.",
  });
  return res.json({ success: true, event: newEvent });
});

// POST /api/admin/clear-events — Admin-only audit log clearing
app.post("/api/admin/clear-events", requireAdmin, (_req: AuthenticatedRequest, res) => {
  accountStore.clearLoginEvents();
  return res.json({ ok: true, success: true, message: "Login audit log cleared." });
});

// POST /api/admin/user-status — Admin-only account freeze, PIN reset (hashed), and balance adjustment
app.post("/api/admin/user-status", requireAdmin, (req: AuthenticatedRequest, res) => {
  const { userName, email, identifier, isFrozen, resetPin, adjustBalance } = req.body || {};
  const targetId = String(identifier || email || userName || "").trim();
  if (!targetId) {
    return res.status(400).json({ ok: false, error: "IDENTIFIER_REQUIRED", message: "Target account identifier is required." });
  }

  const updated = accountStore.updateAccountByIdentifier(targetId, {
    ...(typeof isFrozen === "boolean" ? { isFrozen } : {}),
    ...(resetPin ? { newPin: String(resetPin).trim() } : {}),
    ...(typeof adjustBalance === "number" ? { startingBalance: adjustBalance } : {}),
  });

  if (!("user" in updated)) {
    return res.status(updated.status).json({ ok: false, error: updated.error, message: updated.message });
  }

  if (isFrozen === true || resetPin) {
    revokeUserSessions({
      userId: updated.user.userId,
      userEmail: updated.user.userEmail,
      userName: updated.user.userName,
    });
  }

  accountStore.addLoginEvent({
    id: "evt-adm-mod-" + Date.now(),
    timestamp: new Date().toISOString(),
    userName: updated.user.userName,
    accountNumber: updated.user.accountNumber,
    method: "admin_account_update",
    status: "success",
    device: "SecOps Admin Console",
    ipAddress: getClientIp(req),
    details: `Admin updated status for ${updated.user.userName} (frozen=${updated.user.isFrozen}, pinReset=${Boolean(resetPin)}).`,
  });

  return res.json({ ok: true, success: true, user: sanitizeUserForClient(updated.user) });
});

// ============================================================================
// 6. AUTHENTICATED SUPPORT & PROOF-OF-PAYMENT SIMULATION ENDPOINTS
// ============================================================================

app.post("/api/support/message", requireAuth, async (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const { category, subject, description, message, preferredContact, callTime, bankReference, userPhone } = req.body || {};
  const desc = description || message || "";
  if (!desc) {
    return res.status(400).json({ success: false, message: "Message description is required." });
  }

  const ref = bankReference || `CAS-${Math.floor(10000 + Math.random() * 90000)}-WIQ`;
  const timestamp = new Date().toISOString();
  const phone = userPhone || "Not provided";
  const contactMethod = preferredContact || "Phone Call";
  const timeSlot = callTime || "Immediate (Within 15 minutes)";
  const smsAlertText = `WealthIQ Support Alert (Simulated): Your inquiry (${ref}) regarding "${category || "General"}" has been logged.`;

  const emailSubject = `WealthIQ Banker Support Reference: ${ref} — ${subject || `${category || "General"} Inquiry`}`;
  const emailText = `Dear ${sess.userName},\n\nYour WealthIQ Banker Support inquiry (${ref}) has been logged.\n\nCategory: ${category || "General"}\nPreferred Contact: ${contactMethod} (${timeSlot})\nMessage: ${desc}\n\nThank you for banking with WealthIQ.`;
  const emailHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:540px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;color:#0f172a;"><h2 style="margin:0 0 12px;color:#003366;">WealthIQ Banker Support Confirmation</h2><p style="font-size:14px;color:#334155;">Dear <strong>${sess.userName}</strong>, your support inquiry has been received.</p><div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px;margin:16px 0;font-size:13px;"><p style="margin:4px 0;"><strong>Reference:</strong> ${ref}</p><p style="margin:4px 0;"><strong>Category:</strong> ${category || "General"}</p><p style="margin:4px 0;"><strong>Contact Method:</strong> ${contactMethod} (${timeSlot})</p><p style="margin:4px 0;"><strong>Details:</strong> ${desc}</p></div><p style="font-size:12px;color:#64748b;">Logged at ${timestamp}.</p></div>`;

  const mailResult = await sendTransactionalEmail({
    to: sess.userEmail,
    subject: emailSubject,
    text: emailText,
    html: emailHtml,
  });

  accountStore.addSupportMessage({
    id: `msg-${Date.now()}`,
    bankReference: ref,
    timestamp,
    userName: sess.userName,
    userEmail: sess.userEmail,
    userPhone: phone,
    userAccountNumber: sess.accountNumber,
    category: category || "General",
    subject: subject || `${category || "General"} Inquiry`,
    description: desc,
    preferredContact: contactMethod,
    callTime: timeSlot,
    status: mailResult.liveSmtpDelivered ? "Dispatched via Live SMTP" : "Logged (Local Prototype Queue)",
    routedTo: "clientcare@wealthiq.co.za",
    liveSmtpDelivered: mailResult.liveSmtpDelivered,
    deliveryMode: mailResult.mode,
    smsDispatched: false,
    smsStatus: "Simulated local SMS record",
    smsMessage: smsAlertText,
  });

  return res.json({
    success: true,
    message: mailResult.liveSmtpDelivered
      ? `Your inquiry (${ref}) has been logged and a confirmation email was sent to ${sess.userEmail}.`
      : `Your inquiry (${ref}) has been logged in the local support queue.`,
    bankReference: ref,
    deliveredTo: "clientcare@wealthiq.co.za",
    clientCopy: sess.userEmail,
    liveSmtpDelivered: mailResult.liveSmtpDelivered,
    deliveryMode: mailResult.mode,
    smsDispatched: false,
    smsDeliveryStatus: "Simulated Local Record",
    smsMessage: smsAlertText,
    timestamp,
  });
});

app.get("/api/support/messages", requireAuth, (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const messages = sess.role === "admin"
    ? accountStore.getSupportMessages()
    : accountStore.getSupportMessages(sess.userEmail);
  return res.json({ messages });
});

app.post("/api/support/send-pop", requireAuth, async (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const {
    recipientEmail,
    ccEmail,
    subject,
    body,
    transactionId,
    transactionAmount,
    transactionDescription,
    attachments,
  } = req.body || {};

  if (!recipientEmail || !/^\S+@\S+\.\S+$/.test(String(recipientEmail).trim())) {
    return res.status(400).json({ success: false, message: "A valid recipient email is required." });
  }

  const timestamp = new Date().toISOString();
  const ref = `POP-${transactionId ? String(transactionId).toUpperCase() : Date.now()}-2026`;
  const popSubject = subject || `WealthIQ Proof of Payment & Statement (${ref})`;
  const formattedAmt = Number(transactionAmount || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const popText = body || `WealthIQ Proof of Payment\nReference: ${ref}\nFrom: ${sess.userName} (Account: ${sess.accountNumber})\nAmount: R ${formattedAmt}\nDescription: ${transactionDescription || "Payment"}\nDate: ${timestamp}`;
  const popHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;color:#0f172a;"><h2 style="margin:0 0 12px;color:#003366;">WealthIQ Proof of Payment</h2><div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:16px;margin:16px 0;font-size:14px;"><p style="margin:6px 0;"><strong>Reference:</strong> ${ref}</p><p style="margin:6px 0;"><strong>Payer:</strong> ${sess.userName} (${sess.accountNumber})</p><p style="margin:6px 0;"><strong>Amount:</strong> R ${formattedAmt}</p><p style="margin:6px 0;"><strong>Description:</strong> ${transactionDescription || "Payment"}</p><p style="margin:6px 0;"><strong>Timestamp:</strong> ${timestamp}</p></div>${body ? `<p style="font-size:13px;color:#334155;white-space:pre-wrap;">${String(body).replace(/</g, "&lt;")}</p>` : ""}</div>`;

  const mailResult = await sendTransactionalEmail({
    to: String(recipientEmail).trim(),
    cc: ccEmail ? String(ccEmail).trim() : undefined,
    subject: popSubject,
    text: popText,
    html: popHtml,
  });

  const emailRecord = {
    id: `email-${Date.now()}`,
    reference: ref,
    timestamp,
    to: recipientEmail,
    cc: ccEmail || undefined,
    from: mailResult.from,
    userEmail: sess.userEmail,
    subject: popSubject,
    body: body || "",
    senderName: sess.userName,
    senderAccount: sess.accountNumber,
    amount: transactionAmount || 0,
    transactionDescription: transactionDescription || "Payment",
    attachments: attachments || [
      { name: `WealthIQ_POP_${transactionId || "tx"}.pdf`, type: "application/pdf" },
    ],
    liveSmtpDelivered: mailResult.liveSmtpDelivered,
    deliveryMode: mailResult.mode,
    deliveryStatus: mailResult.liveSmtpDelivered
      ? "Delivered via Live SMTP"
      : "Recorded Locally (Simulated Dispatch — No Live SMTP)",
  };

  accountStore.addSentEmail(emailRecord);

  return res.json({
    success: true,
    message: mailResult.liveSmtpDelivered
      ? `Proof of Payment (${ref}) sent via live SMTP to ${recipientEmail}.`
      : `Proof of Payment record (${ref}) logged locally for ${recipientEmail} (simulated dispatch; configure SMTP for live email transmission).`,
    reference: ref,
    deliveredTo: recipientEmail,
    ccDeliveredTo: ccEmail || null,
    liveSmtpDelivered: mailResult.liveSmtpDelivered,
    deliveryMode: mailResult.mode,
    timestamp,
    attachmentsCount: (emailRecord.attachments || []).length,
  });
});

app.get("/api/support/emails", requireAuth, (req: AuthenticatedRequest, res) => {
  const sess = req.authSession!;
  const emails = sess.role === "admin"
    ? accountStore.getSentEmails()
    : accountStore.getSentEmails(sess.userEmail);
  return res.json({ emails });
});

// ============================================================================
// 7. PYTHON BIOMETRIC & AI PROXY (WITH ACCESS CONTROLS)
// ============================================================================

app.all(["/api/face/*", "/api/models/*", "/api/models", "/api/classify"], async (req: AuthenticatedRequest, res) => {
  const originalUrl = req.originalUrl;
  // Restrict sensitive biometric management endpoints
  if (originalUrl.startsWith("/api/face/users")) {
    const sess = verifySession(extractBearerToken(req));
    if (!sess) return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
    if (sess.role !== "admin") return res.status(403).json({ error: "FORBIDDEN", message: "Administrator access required." });
  }
  if (originalUrl.startsWith("/api/face/enroll")) {
    const sess = verifySession(extractBearerToken(req));
    if (!sess) return res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required to enroll biometric templates." });
  }

  let pythonPath = originalUrl;
  if (pythonPath.startsWith("/api/face")) {
    pythonPath = pythonPath.replace(/^\/api\/face/, "") || "/";
  } else if (pythonPath.startsWith("/api/models")) {
    pythonPath = pythonPath.replace(/^\/api/, "") || "/";
  } else if (pythonPath.startsWith("/api/classify")) {
    pythonPath = "/classify";
  }

  const pythonUrl = `http://127.0.0.1:8000${pythonPath}`;
  try {
    const fetchOptions: RequestInit = {
      method: req.method,
      headers: { "Content-Type": "application/json" },
    };
    if (req.method !== "GET" && req.method !== "HEAD" && req.body) {
      fetchOptions.body = JSON.stringify(req.body);
    }

    const pyRes = await fetch(pythonUrl, fetchOptions);
    const contentType = pyRes.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const data = await pyRes.json();
      return res.status(pyRes.status).json(data);
    }
    const text = await pyRes.text();
    return res.status(pyRes.status).send(text);
  } catch (err: any) {
    console.error(`[AI Backend Proxy Error] Failed to connect to Python backend at ${pythonUrl}:`, err.message);
    return res.status(503).json({
      error: "Python AI & Face Recognition Service offline",
      detail: "Ensure the Python facial recognition backend is running on port 8000.",
      engine: "submit_module_face_recognition",
    });
  }
});

// ============================================================================
// 8. AUTHENTICATED AI FINANCIAL COACH & INSIGHTS ENDPOINTS
// ============================================================================

app.post("/api/gemini/insights", requireAuth, async (req: AuthenticatedRequest, res) => {
  const { transactions, balance, income, expenses, savingsRate } = req.body || {};
  const context = { transactions, balance, income, expenses, savingsRate };

  if (!getGeminiClient()) {
    return res.json({ insights: generateDynamicFinancialInsights(context), mode: "heuristic_fallback" });
  }

  try {
    const prompt = `Analyze the following South African personal finance state (currency in Rands 'R') and generate 4 specific, actionable financial tips as a JSON array of 4 strings.
Current state:
- Available Balance: R${balance}
- Monthly Income: R${income}
- Monthly Expenses: R${expenses}
- Savings Rate: ${savingsRate}%
- Recent Transactions: ${JSON.stringify((transactions || []).slice(0, 20))}`;

    const response = await generateContentWithRetry({
      contents: prompt,
      config: { responseMimeType: "application/json" },
    });

    const text = response.text || "[]";
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return res.json({ insights: parsed, mode: "gemini_live" });
      }
    } catch {}
    return res.json({ insights: generateDynamicFinancialInsights(context), mode: "heuristic_fallback" });
  } catch {
    return res.json({ insights: generateDynamicFinancialInsights(context), mode: "heuristic_fallback" });
  }
});

app.post("/api/gemini/guidance", requireAuth, async (req: AuthenticatedRequest, res) => {
  const { prompt, transactions, balance, income, expenses } = req.body || {};
  const coachPersona = req.body?.coachPersona || req.body?.persona || req.body?.context?.coachPersona || "wealth_builder";
  const userIncome = income ?? req.body?.context?.income ?? 0;

  if (!getGeminiClient()) {
    return res.json({
      response: generateLocalCoachResponse(prompt, { transactions, balance, income: userIncome, expenses, coachPersona }),
      mode: "heuristic_fallback",
    });
  }

  try {
    const systemInstruction = `You are "WealthIQ Coach", a South African personal finance assistant (currency: R). Persona: ${coachPersona}. Balance: R${balance}, Income: R${userIncome}, Expenses: R${expenses}. Reply concisely in Markdown (<250 words).`;
    const response = await generateContentWithRetry({
      contents: String(prompt || ""),
      config: { systemInstruction },
    });
    return res.json({ response: response.text || "Unable to analyze your query right now.", mode: "gemini_live" });
  } catch {
    return res.json({
      response: generateLocalCoachResponse(prompt, { transactions, balance, income: userIncome, expenses, coachPersona }),
      mode: "heuristic_fallback",
    });
  }
});

// Fail-closed facial analysis helper (NEVER returns match: true when AI vision is offline)
app.post("/api/gemini/analyze-face", requireAuth, async (req: AuthenticatedRequest, res) => {
  const { capturedPhoto } = req.body || {};
  if (!capturedPhoto) {
    return res.status(400).json({ error: "Captured photo is required." });
  }

  return res.status(503).json({
    similarity: 0,
    match: false,
    isFacePresent: false,
    advice: "Facial verification is enforced exclusively by the dlib ResNet-34 biometric microservice (/api/face/verify).",
    engine: "fail_closed_redirect",
  });
});

// ============================================================================
// 9. PYTHON SUBPROCESS & VITE DEV/PROD SERVER BOOTSTRAP
// ============================================================================

let pythonProcess: ChildProcess | null = null;

async function isPortOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensurePythonBackend() {
  if (await isPortOpen(8000)) {
    console.log("[WealthIQ Server] Python Face Recognition & AI Backend is already running on port 8000.");
    return;
  }

  console.log("[WealthIQ Server] Launching Python Face Recognition & AI Backend on port 8000...");
  const backendDir = path.join(process.cwd(), "python-backend");
  pythonProcess = spawn("python", ["main.py"], {
    cwd: backendDir,
    stdio: "inherit",
    shell: false,
  });

  pythonProcess.on("error", (err) => {
    console.error("[WealthIQ Server] Failed to spawn Python backend:", err.message);
  });

  pythonProcess.on("exit", (code, signal) => {
    console.log(`[WealthIQ Server] Python backend process exited (code ${code}, signal ${signal})`);
    pythonProcess = null;
  });

  const cleanup = () => {
    if (pythonProcess && pythonProcess.pid) {
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", pythonProcess.pid.toString(), "/f", "/t"]);
        } else {
          pythonProcess.kill("SIGTERM");
        }
      } catch {}
      pythonProcess = null;
    }
  };

  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  for (let attempts = 0; attempts < 15; attempts++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isPortOpen(8000)) {
      console.log("[WealthIQ Server] Python Face Recognition & AI Backend successfully connected on port 8000.");
      break;
    }
  }
}

async function startServer() {
  await ensurePythonBackend();

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        watch: {
          ignored: ["**/*.json", "**/*.pkl", "**/python-backend/**", "**/dist/**", "**/.git/**"],
        },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[WealthIQ Server] running on http://localhost:${PORT}`);
  });
}

export { app, startServer, accountStore };
export default app;

if (process.env.NODE_ENV !== "test") {
  startServer();
}
