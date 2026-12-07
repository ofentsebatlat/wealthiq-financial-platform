import { LoginEvent, AdminUserAccount } from "../types";
import { authFetch } from "./authClient";

const LOCAL_EVENTS_KEY = "wealthiq_login_events_backup";

/**
 * Record an authenticated security telemetry event to the server audit log.
 */
export async function recordLoginEvent(
  eventData: Omit<LoginEvent, "id" | "timestamp">
): Promise<LoginEvent | null> {
  try {
    const res = await authFetch("/api/admin/login-events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(eventData),
    });

    if (res.ok) {
      const data = await res.json();
      return data.event;
    }
  } catch (err) {
    console.warn("[AdminService] Server event logging notice:", err);
  }

  return null;
}

/**
 * Fetch the latest live login events stream (requires authenticated admin session).
 */
export async function fetchLoginEvents(): Promise<LoginEvent[]> {
  try {
    const res = await authFetch("/api/admin/login-events");
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.events)) {
        return data.events;
      }
    }
  } catch (err) {
    console.warn("[AdminService] Failed to fetch server login events:", err);
  }
  return [];
}

/**
 * Clear the live login audit log (requires authenticated admin session).
 */
export async function clearLoginEvents(): Promise<boolean> {
  try {
    localStorage.removeItem(LOCAL_EVENTS_KEY);
    const res = await authFetch("/api/admin/clear-events", { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Fetch sanitized registered user accounts for admin management (zero plaintext PINs).
 */
export async function fetchAdminUsers(): Promise<AdminUserAccount[]> {
  try {
    const res = await authFetch("/api/admin/users");
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.users)) {
        return data.users;
      }
    }
  } catch (err) {
    console.warn("[AdminService] Failed to fetch users for admin:", err);
  }
  return [];
}

/**
 * Freeze, unfreeze, reset PIN (hashed server-side), or adjust balance on an account.
 */
export async function updateUserAccountStatus(
  userName: string,
  updates: { isFrozen?: boolean; resetPin?: string; adjustBalance?: number }
): Promise<boolean> {
  try {
    const res = await authFetch("/api/admin/user-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userName, ...updates }),
    });
    return res.ok;
  } catch (err) {
    console.error("[AdminService] Failed to update user status:", err);
    return false;
  }
}
