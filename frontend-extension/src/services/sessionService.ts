import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { getOtpSecret } from "./pinResetService";

export type UserRole = "user" | "admin";

export interface AuthSession {
  sessionId: string;
  userId: string;
  userName: string;
  userEmail: string;
  accountNumber: string;
  role: UserRole;
  issuedAt: number;
  expiresAt: number;
  stepUpVerifiedUntil?: number;
}

export interface AuthenticatedRequest extends Request {
  authSession?: AuthSession;
  authToken?: string;
}

export const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const STEP_UP_TTL_MS = 5 * 60 * 1000; // 5 minutes for high-value step-up verification

// Server-authoritative active session store (keyed by HMAC hash of the raw token)
const activeSessions = new Map<string, AuthSession>();

function getSessionSecret(): string {
  const envSessionSecret = (process.env.SESSION_SECRET || "").trim();
  if (envSessionSecret && envSessionSecret.length >= 16) {
    return envSessionSecret;
  }
  return getOtpSecret();
}

function hashSessionToken(rawToken: string): string {
  return crypto
    .createHmac("sha256", getSessionSecret())
    .update("session:" + rawToken)
    .digest("hex");
}

function signTokenBody(bodyB64: string): string {
  return crypto
    .createHmac("sha256", getSessionSecret())
    .update("wiq.v1." + bodyB64)
    .digest("base64url");
}

/**
 * Issues a cryptographically signed, server-tracked session token.
 */
export function issueSession(params: {
  userId: string;
  userName: string;
  userEmail: string;
  accountNumber: string;
  role: UserRole;
  ttlMs?: number;
}): { token: string; session: AuthSession } {
  const now = Date.now();
  const sessionId = crypto.randomBytes(16).toString("hex");
  const expiresAt = now + (params.ttlMs || SESSION_TTL_MS);

  const payload = {
    sid: sessionId,
    uid: params.userId,
    role: params.role,
    iat: now,
    exp: expiresAt,
    nonce: crypto.randomBytes(12).toString("hex"),
  };

  const bodyB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signTokenBody(bodyB64);
  const token = `wiq1.${bodyB64}.${sig}`;

  const session: AuthSession = {
    sessionId,
    userId: params.userId,
    userName: params.userName,
    userEmail: params.userEmail.trim().toLowerCase(),
    accountNumber: params.accountNumber,
    role: params.role,
    issuedAt: now,
    expiresAt,
  };

  activeSessions.set(hashSessionToken(token), session);
  pruneExpiredSessions(now);

  return { token, session };
}

/**
 * Verifies token signature, server-side revocation state, and expiry.
 */
export function verifySession(rawToken?: string | null): AuthSession | null {
  if (!rawToken || typeof rawToken !== "string") return null;
  const trimmed = rawToken.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts[0] !== "wiq1") return null;

  const [, bodyB64, providedSig] = parts;
  const expectedSig = signTokenBody(bodyB64);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  const tokenHash = hashSessionToken(trimmed);
  const session = activeSessions.get(tokenHash);
  if (!session) return null;

  if (Date.now() > session.expiresAt) {
    activeSessions.delete(tokenHash);
    return null;
  }

  return session;
}

/**
 * Revokes an active session token immediately (used on logout or account freeze).
 */
export function revokeSession(rawToken?: string | null): boolean {
  if (!rawToken) return false;
  return activeSessions.delete(hashSessionToken(rawToken.trim()));
}

/**
 * Revokes all sessions belonging to a specific user (e.g. when frozen or PIN is reset).
 */
export function revokeUserSessions(identifier: { userEmail?: string; userName?: string; userId?: string }): number {
  const email = identifier.userEmail?.trim().toLowerCase();
  const name = identifier.userName?.trim().toLowerCase();
  const uid = identifier.userId?.trim();
  let revoked = 0;

  for (const [tokenHash, session] of activeSessions.entries()) {
    if (
      (uid && session.userId === uid) ||
      (email && session.userEmail === email) ||
      (name && session.userName.toLowerCase() === name)
    ) {
      activeSessions.delete(tokenHash);
      revoked++;
    }
  }
  return revoked;
}

/**
 * Marks a session as step-up verified for high-value operations (e.g. transfers >= R5,000, CVV reveal).
 */
export function markStepUpVerified(rawToken: string, ttlMs = STEP_UP_TTL_MS): boolean {
  const session = verifySession(rawToken);
  if (!session) return false;
  session.stepUpVerifiedUntil = Date.now() + ttlMs;
  return true;
}

export function isSessionStepUpValid(session?: AuthSession | null): boolean {
  if (!session || !session.stepUpVerifiedUntil) return false;
  return Date.now() <= session.stepUpVerifiedUntil;
}

export function pruneExpiredSessions(now = Date.now()): void {
  for (const [key, sess] of activeSessions.entries()) {
    if (now > sess.expiresAt) {
      activeSessions.delete(key);
    }
  }
}

export function clearAllSessionsForTesting(): void {
  activeSessions.clear();
}

/**
 * Extracts a Bearer token from Authorization header or x-wealthiq-session header.
 */
export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers["authorization"] || req.headers["Authorization"];
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const altHeader = req.headers["x-wealthiq-session"];
  if (typeof altHeader === "string" && altHeader.trim()) {
    return altHeader.trim();
  }
  return null;
}

/**
 * Express middleware: requires a valid authenticated session (user or admin).
 */
export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const session = verifySession(token);
  if (!session) {
    res.status(401).json({
      ok: false,
      success: false,
      error: "UNAUTHORIZED",
      message: "Authentication required. Please sign in to access this resource.",
    });
    return;
  }
  req.authSession = session;
  req.authToken = token || undefined;
  next();
}

/**
 * Express middleware: requires an authenticated administrator session.
 */
export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const session = verifySession(token);
  if (!session) {
    res.status(401).json({
      ok: false,
      success: false,
      error: "UNAUTHORIZED",
      message: "Administrator authentication required.",
    });
    return;
  }
  if (session.role !== "admin") {
    res.status(403).json({
      ok: false,
      success: false,
      error: "FORBIDDEN",
      message: "Forbidden. Administrator privileges are required for this endpoint.",
    });
    return;
  }
  req.authSession = session;
  req.authToken = token || undefined;
  next();
}
