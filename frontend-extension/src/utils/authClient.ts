/**
 * WealthIQ Unified Client Session & Authorization Contract
 * Manages server-issued HMAC-SHA256 Bearer session tokens consistently across
 * login, biometric verification, recovery, retail banking, and admin operations.
 */

export interface StoredClientSession {
  isLoggedIn: boolean;
  role: "user" | "admin";
  userName: string;
  userEmail?: string;
  accountNumber?: string;
  token: string;
  expiresAt?: number;
}

const SESSION_KEY = "wealthiq_session";

export function getStoredSession(): StoredClientSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
      clearStoredSession();
      return null;
    }
    return parsed as StoredClientSession;
  } catch {
    return null;
  }
}

export function getSessionToken(): string | null {
  const sess = getStoredSession();
  return sess?.token && typeof sess.token === "string" ? sess.token : null;
}

export function saveStoredSession(session: StoredClientSession): void {
  try {
    const serialized = JSON.stringify(session);
    sessionStorage.setItem(SESSION_KEY, serialized);
    localStorage.setItem(SESSION_KEY, serialized);
  } catch {}
}

export function clearStoredSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem("wealthiq_last_email");
    localStorage.removeItem("wealthiq_last_user");
    sessionStorage.removeItem("wealthiq_last_email");
    sessionStorage.removeItem("wealthiq_last_user");
  } catch {}
}

/**
 * Authenticated fetch wrapper that automatically attaches the Bearer session token.
 */
export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const token = getSessionToken();
  const headers = new Headers(init.headers || {});
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return fetch(input, { ...init, headers });
}
