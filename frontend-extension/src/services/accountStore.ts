import crypto from "crypto";
import fs from "fs";
import path from "path";
import { hashPin, verifyPinWithHash, getOtpSecret } from "./pinResetService";

export const HIGH_VALUE_STEP_UP_THRESHOLD = 5000; // R5,000.00 unified policy threshold (FR-04 / BR-04)

export interface StoredUserAccount {
  userId: string;
  userName: string;
  userPinHash: string; // HMAC-SHA256 hex digest ONLY (plaintext PINs are never persisted)
  userFacePhoto: string;
  isSecurityRegistered: boolean;
  startingBalance: number;
  monthlySalary: number;
  userEmail: string;
  userPhone: string;
  accountNumber: string;
  accountType: string;
  enrollmentDate: string;
  idNumber?: string;
  dateOfBirth?: string;
  isFrozen?: boolean;
  lastLogin?: string;
}

export interface SanitizedUserAccount {
  userId: string;
  userName: string;
  userFacePhoto: string;
  isSecurityRegistered: boolean;
  startingBalance: number;
  monthlySalary: number;
  userEmail: string;
  userPhone: string;
  accountNumber: string;
  accountType: string;
  enrollmentDate: string;
  idNumber?: string;
  dateOfBirth?: string;
  isFrozen: boolean;
  hasFacePhoto: boolean;
  biometricEnrolled: boolean;
  lastLogin?: string;
  role: "user";
}

export interface FailedAttemptRecord {
  count: number;
  lockedUntil: number;
  lastAttempt: number;
}

const USERS_FILE_PATH = path.join(process.cwd(), "users_database.json");
const EVENTS_FILE_PATH = path.join(process.cwd(), "login_events.json");
const SUPPORT_MESSAGES_FILE = path.join(process.cwd(), "support_messages.json");
const SENT_EMAILS_FILE = path.join(process.cwd(), "sent_emails.json");

/**
 * Atomic, failure-safe JSON write (writes to a temporary file then renames).
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, serialized, "utf-8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Windows fallback if target file is momentarily locked by indexer
    fs.writeFileSync(filePath, serialized, "utf-8");
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function hashAdminSecret(secret: string): string {
  return crypto
    .createHmac("sha256", getOtpSecret())
    .update("admin:" + String(secret).trim())
    .digest("hex");
}

function getConfiguredAdminUsername(): string {
  return (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
}

function getConfiguredAdminPinHash(): string {
  const preHashed = (process.env.ADMIN_PIN_HASH || "").trim();
  if (preHashed.length === 64 && /^[a-f0-9]+$/i.test(preHashed)) {
    return preHashed.toLowerCase();
  }
  const rawAdminPin = (process.env.ADMIN_PIN || "9999").trim();
  return hashAdminSecret(rawAdminPin);
}

/**
 * Verifies dedicated administrator credentials via constant-time HMAC comparison.
 * Admin login is strictly isolated to /api/admin/login (never permitted via retail /api/verify-pin).
 */
export function verifyAdminCredentials(username: string, pinOrPassword: string): boolean {
  const cleanUser = String(username || "").trim().toLowerCase();
  const cleanSecret = String(pinOrPassword || "").trim();
  if (!cleanUser || !cleanSecret) return false;
  if (cleanUser !== getConfiguredAdminUsername()) return false;

  const candidateHash = hashAdminSecret(cleanSecret);
  const expectedHash = getConfiguredAdminPinHash();
  const a = Buffer.from(candidateHash, "utf8");
  const b = Buffer.from(expectedHash, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Strips all credential material (userPin, userPinHash) before sending to clients.
 */
export function sanitizeUserForClient(u: StoredUserAccount): SanitizedUserAccount {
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
    ...(u.idNumber ? { idNumber: u.idNumber } : {}),
    ...(u.dateOfBirth ? { dateOfBirth: u.dateOfBirth } : {}),
    isFrozen: Boolean(u.isFrozen),
    hasFacePhoto: Boolean(u.userFacePhoto),
    biometricEnrolled: Boolean(u.isSecurityRegistered || u.userFacePhoto),
    lastLogin: u.lastLogin,
    role: "user",
  };
}

class AccountStore {
  private users: Record<string, StoredUserAccount> = {};
  private failedAttempts: Record<string, FailedAttemptRecord> = {};
  private loginEvents: Array<any> = [];
  private supportMessages: Array<any> = [];
  private sentEmails: Array<any> = [];

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    // 1. Load & migrate users_database.json (stripping any legacy plaintext userPin)
    let migrated = false;
    try {
      if (fs.existsSync(USERS_FILE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(USERS_FILE_PATH, "utf-8"));
        if (raw && typeof raw === "object") {
          for (const [key, entry] of Object.entries<any>(raw)) {
            if (!entry || typeof entry !== "object") continue;
            // Deduplicate legacy "Ofentse" alias into "Ofentse Batlang"
            const canonicalKey = key === "Ofentse" ? "Ofentse Batlang" : key;
            if (canonicalKey === "Ofentse Batlang" && this.users["Ofentse Batlang"]) {
              migrated = true;
              continue;
            }

            let pinHash = typeof entry.userPinHash === "string" && entry.userPinHash.length === 64
              ? entry.userPinHash
              : "";
            if (!pinHash && entry.userPin) {
              pinHash = hashPin(String(entry.userPin).trim());
              migrated = true;
            }
            if (!pinHash) {
              pinHash = hashPin("1234");
              migrated = true;
            }
            if ("userPin" in entry) {
              migrated = true;
            }

            const cleanEmail = String(entry.userEmail || "").trim().toLowerCase();
            this.users[canonicalKey] = {
              userId: entry.userId || `usr_${canonicalKey.toLowerCase().replace(/[^a-z0-9]/g, "_")}`,
              userName: entry.userName === "Ofentse" ? "Ofentse Batlang" : (entry.userName || canonicalKey),
              userPinHash: pinHash,
              userFacePhoto: entry.userFacePhoto || "",
              isSecurityRegistered: entry.isSecurityRegistered !== false,
              startingBalance: Number(entry.startingBalance ?? 0),
              monthlySalary: Number(entry.monthlySalary ?? 0),
              userEmail: cleanEmail,
              userPhone: entry.userPhone || "",
              accountNumber: String(entry.accountNumber || `16${Math.floor(10000000 + Math.random() * 90000000)}`),
              accountType: entry.accountType || "Global One Account",
              enrollmentDate: entry.enrollmentDate || "July 1, 2026",
              ...(entry.idNumber ? { idNumber: entry.idNumber } : {}),
              ...(entry.dateOfBirth ? { dateOfBirth: entry.dateOfBirth } : {}),
              isFrozen: Boolean(entry.isFrozen),
              lastLogin: entry.lastLogin,
            };
          }
        }
      }
    } catch (err) {
      console.error("[WealthIQ Store] Failed to load users_database.json:", err);
    }

    // Ensure baseline demonstration accounts exist with hashed PINs only
    if (!this.findByEmail("ofentsebatlang@gmail.com")) {
      this.users["Ofentse Batlang"] = {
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
        idNumber: "940615 5123 08 1",
        dateOfBirth: "June 15, 1994",
        isFrozen: false,
      };
      migrated = true;
    }

    if (!this.findByEmail("khakhaumoepeng@gmail.com")) {
      this.users["Bokang Khakhau"] = {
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
        idNumber: "050622 5216 08 9",
        dateOfBirth: "June 22, 2005",
        isFrozen: false,
      };
      migrated = true;
    }

    if (migrated) {
      this.persistUsers();
      console.log("[WealthIQ Store] Migrated users_database.json to hash-only credential storage (0 plaintext PINs).");
    }

    // 2. Load login events
    try {
      if (fs.existsSync(EVENTS_FILE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(EVENTS_FILE_PATH, "utf-8"));
        if (Array.isArray(parsed)) this.loginEvents = parsed;
      }
    } catch {}

    // 3. Load support messages
    try {
      if (fs.existsSync(SUPPORT_MESSAGES_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SUPPORT_MESSAGES_FILE, "utf-8"));
        if (Array.isArray(parsed)) this.supportMessages = parsed;
      }
    } catch {}

    // 4. Load sent emails
    try {
      if (fs.existsSync(SENT_EMAILS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SENT_EMAILS_FILE, "utf-8"));
        if (Array.isArray(parsed)) this.sentEmails = parsed;
      }
    } catch {}
  }

  public persistUsers(): void {
    try {
      writeJsonAtomic(USERS_FILE_PATH, this.users);
    } catch (err) {
      console.error("[WealthIQ Store] Failed to persist users_database.json:", err);
    }
  }

  public persistEvents(): void {
    try {
      writeJsonAtomic(EVENTS_FILE_PATH, this.loginEvents.slice(0, 250));
    } catch (err) {
      console.error("[WealthIQ Store] Failed to persist login_events.json:", err);
    }
  }

  public persistSupportMessages(): void {
    try {
      writeJsonAtomic(SUPPORT_MESSAGES_FILE, this.supportMessages.slice(0, 300));
    } catch (err) {
      console.error("[WealthIQ Store] Failed to persist support_messages.json:", err);
    }
  }

  public persistSentEmails(): void {
    try {
      writeJsonAtomic(SENT_EMAILS_FILE, this.sentEmails.slice(0, 300));
    } catch (err) {
      console.error("[WealthIQ Store] Failed to persist sent_emails.json:", err);
    }
  }

  public listAllUsers(): StoredUserAccount[] {
    const seen = new Set<string>();
    const out: StoredUserAccount[] = [];
    for (const u of Object.values(this.users)) {
      const dedupKey = (u.userEmail || u.accountNumber || u.userId).toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push(u);
    }
    return out;
  }

  public findByEmail(email: string): { key: string; user: StoredUserAccount } | null {
    const clean = String(email || "").trim().toLowerCase();
    if (!clean) return null;
    for (const [key, u] of Object.entries(this.users)) {
      if (u.userEmail && u.userEmail.trim().toLowerCase() === clean) {
        return { key, user: u };
      }
    }
    return null;
  }

  public findByIdentifier(identifier: string): { key: string; user: StoredUserAccount } | null {
    const clean = String(identifier || "").trim().toLowerCase();
    if (!clean) return null;
    for (const [key, u] of Object.entries(this.users)) {
      if (
        (u.userEmail && u.userEmail.trim().toLowerCase() === clean) ||
        (u.userName && u.userName.trim().toLowerCase() === clean) ||
        key.toLowerCase() === clean ||
        (u.accountNumber && String(u.accountNumber).trim() === clean) ||
        (u.userId && u.userId.toLowerCase() === clean)
      ) {
        return { key, user: u };
      }
    }
    // Alias "ofentse" -> "Ofentse Batlang" for biometric backend username mapping
    if (clean === "ofentse" && this.users["Ofentse Batlang"]) {
      return { key: "Ofentse Batlang", user: this.users["Ofentse Batlang"] };
    }
    return null;
  }

  public createAccount(params: {
    userName: string;
    userEmail: string;
    userPin: string;
    userFacePhoto?: string;
    startingBalance?: number;
    monthlySalary?: number;
    userPhone?: string;
    accountNumber?: string;
    accountType?: string;
    enrollmentDate?: string;
    idNumber?: string;
    dateOfBirth?: string;
    userId?: string;
  }): { ok: true; user: StoredUserAccount } | { ok: false; status: number; error: string; message: string } {
    const cleanName = String(params.userName || "").trim();
    const cleanEmail = String(params.userEmail || "").trim().toLowerCase();
    const cleanPin = String(params.userPin || "").trim();

    if (!cleanName) {
      return { ok: false, status: 400, error: "NAME_REQUIRED", message: "Full name is required." };
    }
    if (!cleanEmail || !/^\S+@\S+\.\S+$/.test(cleanEmail)) {
      return { ok: false, status: 400, error: "INVALID_EMAIL", message: "Please enter a valid email address." };
    }
    if (!/^\d{4}$/.test(cleanPin)) {
      return { ok: false, status: 400, error: "INVALID_PIN", message: "Remote PIN must be exactly 4 numeric digits." };
    }

    if (this.findByEmail(cleanEmail)) {
      return {
        ok: false,
        status: 409,
        error: "EMAIL_ALREADY_IN_USE",
        message: "This email is already in use. Please log in or use a different email.",
      };
    }

    const userId = params.userId || `usr_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const accountNumber = params.accountNumber
      ? String(params.accountNumber).trim()
      : `16${Math.floor(10000000 + Math.random() * 90000000)}`;

    const record: StoredUserAccount = {
      userId,
      userName: cleanName,
      userPinHash: hashPin(cleanPin),
      userFacePhoto: params.userFacePhoto || "",
      isSecurityRegistered: true,
      startingBalance: params.startingBalance !== undefined ? Number(params.startingBalance) : 0,
      monthlySalary: params.monthlySalary !== undefined ? Number(params.monthlySalary) : 0,
      userEmail: cleanEmail,
      userPhone: params.userPhone || "",
      accountNumber,
      accountType: params.accountType || "Global One Account",
      enrollmentDate: params.enrollmentDate || new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }),
      ...(params.idNumber ? { idNumber: params.idNumber } : {}),
      ...(params.dateOfBirth ? { dateOfBirth: params.dateOfBirth } : {}),
      isFrozen: false,
    };

    const storeKey = this.users[cleanName] ? `${cleanName} (${userId})` : cleanName;
    this.users[storeKey] = record;
    this.persistUsers();
    return { ok: true, user: record };
  }

  public updateAccountByIdentifier(
    identifier: string,
    updates: Partial<{
      userName: string;
      userEmail: string;
      userPhone: string;
      userFacePhoto: string;
      startingBalance: number;
      monthlySalary: number;
      newPin: string;
      isFrozen: boolean;
      lastLogin: string;
    }>
  ): { ok: true; user: StoredUserAccount } | { ok: false; status: number; error: string; message: string } {
    const found = this.findByIdentifier(identifier);
    if (!found) {
      return { ok: false, status: 404, error: "USER_NOT_FOUND", message: "User account not found." };
    }

    const { key, user } = found;

    if (updates.userEmail !== undefined) {
      const nextEmail = String(updates.userEmail).trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(nextEmail)) {
        return { ok: false, status: 400, error: "INVALID_EMAIL", message: "Please enter a valid email address." };
      }
      const conflict = this.findByEmail(nextEmail);
      if (conflict && conflict.key !== key) {
        return {
          ok: false,
          status: 409,
          error: "EMAIL_ALREADY_IN_USE",
          message: "This email is already in use. Please log in or use a different email.",
        };
      }
      user.userEmail = nextEmail;
    }

    if (updates.newPin !== undefined && String(updates.newPin).trim() !== "") {
      const cleanPin = String(updates.newPin).trim();
      if (!/^\d{4}$/.test(cleanPin)) {
        return { ok: false, status: 400, error: "INVALID_PIN", message: "Remote PIN must be exactly 4 numeric digits." };
      }
      user.userPinHash = hashPin(cleanPin);
    }

    if (updates.userName !== undefined && updates.userName.trim()) {
      user.userName = updates.userName.trim();
    }
    if (updates.userPhone !== undefined) user.userPhone = updates.userPhone;
    if (updates.userFacePhoto !== undefined) user.userFacePhoto = updates.userFacePhoto;
    if (typeof updates.startingBalance === "number" && Number.isFinite(updates.startingBalance)) {
      user.startingBalance = updates.startingBalance;
    }
    if (typeof updates.monthlySalary === "number" && Number.isFinite(updates.monthlySalary)) {
      user.monthlySalary = updates.monthlySalary;
    }
    if (typeof updates.isFrozen === "boolean") user.isFrozen = updates.isFrozen;
    if (updates.lastLogin !== undefined) user.lastLogin = updates.lastLogin;

    this.users[key] = user;
    this.persistUsers();
    return { ok: true, user };
  }

  public updatePinHashByEmail(email: string, pinHash: string): { userName: string; userId: string } {
    const found = this.findByEmail(email) || this.findByIdentifier(email);
    if (!found) {
      throw new Error("USER_NOT_FOUND");
    }
    found.user.userPinHash = pinHash;
    this.users[found.key] = found.user;
    this.clearLockoutForUser(found.user);
    this.persistUsers();
    return { userName: found.user.userName, userId: found.user.userId };
  }

  public verifyUserPin(user: StoredUserAccount, candidatePin: string): boolean {
    return verifyPinWithHash(candidatePin, user.userPinHash);
  }

  public deleteAccountForTesting(identifier: string): boolean {
    const found = this.findByIdentifier(identifier);
    if (!found) return false;
    this.clearLockoutForUser(found.user);
    delete this.users[found.key];
    this.persistUsers();
    return true;
  }

  // --- Brute-force lockout tracking ---
  private getLockKey(userOrKey: StoredUserAccount | string): string {
    if (typeof userOrKey === "string") return userOrKey.trim().toLowerCase();
    return (userOrKey.userEmail || userOrKey.userId).trim().toLowerCase();
  }

  public getLockoutRecord(userOrKey: StoredUserAccount | string): FailedAttemptRecord | undefined {
    return this.failedAttempts[this.getLockKey(userOrKey)];
  }

  public isLockedOut(userOrKey: StoredUserAccount | string, now = Date.now()): { locked: boolean; remainingMinutes: number } {
    const rec = this.getLockoutRecord(userOrKey);
    if (rec && rec.lockedUntil > now) {
      return { locked: true, remainingMinutes: Math.max(1, Math.ceil((rec.lockedUntil - now) / 60000)) };
    }
    return { locked: false, remainingMinutes: 0 };
  }

  public recordFailedAttempt(userOrKey: StoredUserAccount | string, now = Date.now()): {
    locked: boolean;
    count: number;
    remaining: number;
    remainingMinutes: number;
  } {
    const key = this.getLockKey(userOrKey);
    const prev = this.failedAttempts[key];
    const isExpiredLock = Boolean(prev && prev.lockedUntil > 0 && prev.lockedUntil <= now);
    const isStale = Boolean(prev && prev.lockedUntil === 0 && prev.lastAttempt && now - prev.lastAttempt > 15 * 60 * 1000);
    const count = isExpiredLock || isStale ? 1 : (prev?.count || 0) + 1;

    if (count >= 3) {
      this.failedAttempts[key] = {
        count,
        lockedUntil: now + 15 * 60 * 1000,
        lastAttempt: now,
      };
      return { locked: true, count, remaining: 0, remainingMinutes: 15 };
    }

    this.failedAttempts[key] = {
      count,
      lockedUntil: 0,
      lastAttempt: now,
    };
    return { locked: false, count, remaining: 3 - count, remainingMinutes: 0 };
  }

  public clearLockoutForUser(userOrKey: StoredUserAccount | string): void {
    const key = this.getLockKey(userOrKey);
    delete this.failedAttempts[key];
    if (typeof userOrKey === "string") {
      const found = this.findByIdentifier(userOrKey);
      if (found) {
        delete this.failedAttempts[this.getLockKey(found.user)];
      }
    }
  }

  public clearAllLockouts(): void {
    for (const k of Object.keys(this.failedAttempts)) {
      delete this.failedAttempts[k];
    }
  }

  // --- Audit events ---
  public addLoginEvent(event: Record<string, any>): Record<string, any> {
    this.loginEvents.unshift(event);
    if (this.loginEvents.length > 250) {
      this.loginEvents.length = 250;
    }
    this.persistEvents();
    return event;
  }

  public getLoginEvents(): Array<any> {
    return [...this.loginEvents];
  }

  public clearLoginEvents(): void {
    this.loginEvents = [];
    this.persistEvents();
  }

  // --- Support messages & sent emails ---
  public addSupportMessage(record: Record<string, any>): void {
    this.supportMessages.unshift(record);
    this.persistSupportMessages();
  }

  public getSupportMessages(filterEmail?: string): Array<any> {
    if (!filterEmail) return [...this.supportMessages];
    const clean = filterEmail.trim().toLowerCase();
    return this.supportMessages.filter((m) => String(m.userEmail || "").trim().toLowerCase() === clean);
  }

  public addSentEmail(record: Record<string, any>): void {
    this.sentEmails.unshift(record);
    this.persistSentEmails();
  }

  public getSentEmails(filterEmail?: string): Array<any> {
    if (!filterEmail) return [...this.sentEmails];
    const clean = filterEmail.trim().toLowerCase();
    return this.sentEmails.filter(
      (e) =>
        String(e.userEmail || "").trim().toLowerCase() === clean ||
        String(e.recipientEmail || "").trim().toLowerCase() === clean
    );
  }
}

export const accountStore = new AccountStore();
