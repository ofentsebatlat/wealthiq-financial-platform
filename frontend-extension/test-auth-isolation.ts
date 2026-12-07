import assert from "assert";
import fs from "fs";
import http from "http";
import path from "path";
import { Socket } from "net";
import { clearOtpStoreForTesting } from "./src/services/pinResetService";
import { clearTestInbox, getLatestTestInboxEmail } from "./src/services/emailService";
import { clearAllSessionsForTesting } from "./src/services/sessionService";

const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

interface TestResult {
  name: string;
  passed: boolean;
  error?: any;
}

const results: TestResult[] = [];

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`  ${GREEN}✓${RESET} ${name}`);
  } catch (err: any) {
    results.push({ name, passed: false, error: err });
    console.error(`  ${RED}✗${RESET} ${name}`);
    console.error(`    ${RED}${err?.message || err}${RESET}`);
  }
}

function invokeApp(
  expressApp: any,
  method: string,
  urlPath: string,
  body?: any,
  token?: string,
  ipAddress = "127.0.0.1"
): Promise<{ status: number; headers: Record<string, any>; body: any }> {
  return new Promise((resolve) => {
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", {
      value: ipAddress,
      configurable: true,
    });

    const req = new http.IncomingMessage(socket) as any;
    req.method = method.toUpperCase();
    req.url = urlPath;
    req.headers = {
      "content-type": "application/json",
      host: "localhost:3000",
      "x-forwarded-for": ipAddress,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    req.body = body || {};

    const res = new http.ServerResponse(req) as any;
    let responseData = "";
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) responseData += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk: any, ...args: any[]) => {
      if (chunk && typeof chunk !== "function") {
        responseData += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      let parsed: any = responseData;
      try {
        parsed = JSON.parse(responseData);
      } catch {}
      resolve({
        status: res.statusCode || 200,
        headers: res.getHeaders ? res.getHeaders() : {},
        body: parsed,
      });
      return origEnd(chunk, ...args);
    }) as any;

    expressApp.handle(req, res, (err: any) => {
      if (err) resolve({ status: 500, headers: {}, body: { error: err.message } });
    });
  });
}

async function main() {
  console.log(`\n${BOLD}=== WEALTHIQ SECURITY, AUTHORIZATION & DATA ISOLATION SUITE ===${RESET}\n`);

  process.env.NODE_ENV = "test";
  process.env.VITEST = "true";
  const serverMod = await import("./server");
  const app = serverMod.app;
  const store = serverMod.accountStore;

  const ts = Date.now();
  const aliceEmail = `alice.iso.${ts}@wealthiq-test.co.za`;
  const bobEmail = `bob.iso.${ts}@wealthiq-test.co.za`;
  const aliceName = `Alice Isolation ${ts}`;
  const bobName = `Bob Isolation ${ts}`;
  const alicePin = "4821";
  const bobPin = "7392";

  let aliceToken = "";
  let bobToken = "";
  let adminToken = "";

  try {
    clearOtpStoreForTesting();
    clearTestInbox();
    clearAllSessionsForTesting();

    // 1. Register two completely isolated ephemeral users
    await test("1. Isolated account enrollment issues signed Bearer tokens and strips plaintext PINs", async () => {
      const regA = await invokeApp(app, "POST", "/api/auth/register", {
        userName: aliceName,
        userEmail: aliceEmail,
        userPin: alicePin,
        startingBalance: 12500,
        monthlySalary: 32000,
        accountNumber: `161000${String(ts).slice(-4)}`,
      });
      assert.strictEqual(regA.status, 200, `Expected 200 for Alice registration, got ${regA.status}`);
      assert(typeof regA.body.token === "string" && regA.body.token.startsWith("wiq1."), "Expected signed Bearer token for Alice");
      assert.strictEqual(regA.body.profile.userPin, undefined, "Plaintext userPin must NEVER be returned");
      assert.strictEqual(regA.body.profile.userPinHash, undefined, "userPinHash must NEVER be returned");
      aliceToken = regA.body.token;

      const regB = await invokeApp(app, "POST", "/api/auth/register", {
        userName: bobName,
        userEmail: bobEmail,
        userPin: bobPin,
        startingBalance: 41000,
        monthlySalary: 58000,
        accountNumber: `162000${String(ts).slice(-4)}`,
      });
      assert.strictEqual(regB.status, 200, `Expected 200 for Bob registration, got ${regB.status}`);
      assert(typeof regB.body.token === "string" && regB.body.token.startsWith("wiq1."), "Expected signed Bearer token for Bob");
      assert.strictEqual(regB.body.profile.userPin, undefined, "Plaintext userPin must NEVER be returned");
      bobToken = regB.body.token;
    });

    // 2. Duplicate email enforcement (exact + mixed case + whitespace)
    await test("2. Duplicate email enrollment returns 409 EMAIL_ALREADY_IN_USE across case/whitespace variants", async () => {
      const dupExact = await invokeApp(app, "POST", "/api/auth/register", {
        userName: "Imposter One",
        userEmail: aliceEmail,
        userPin: "1111",
      });
      assert.strictEqual(dupExact.status, 409);
      assert.strictEqual(dupExact.body.error, "EMAIL_ALREADY_IN_USE");

      const dupMixed = await invokeApp(app, "POST", "/api/security-profile", {
        userName: "Imposter Two",
        userEmail: `   ${aliceEmail.toUpperCase()}   `,
        userPin: "2222",
      });
      assert.strictEqual(dupMixed.status, 409);
      assert.strictEqual(dupMixed.body.error, "EMAIL_ALREADY_IN_USE");
    });

    // 3. Strict email normalization on OTP request (must strictly return 200, NOT 429)
    await test("3. OTP request strictly normalizes mixed-case + whitespace email and returns 200 (not 429)", async () => {
      clearOtpStoreForTesting();
      clearTestInbox();

      const res = await invokeApp(app, "POST", "/api/pin-reset/request-otp", {
        email: `   ${aliceEmail.toUpperCase()}   `,
      });
      assert.strictEqual(res.status, 200, `Expected strict 200 on normalized email, got ${res.status}`);
      assert.strictEqual(res.body.ok, true);
      assert.strictEqual(res.body.liveSmtpDelivered, false, "Test fallback must explicitly report liveSmtpDelivered=false");
      assert.strictEqual(res.body.transportMode, "dev_inbox");

      const sent = getLatestTestInboxEmail(aliceEmail);
      assert(sent !== null, "Expected OTP email recorded for normalized lowercase email");
    });

    // 4. Unregistered email strictly rejected with 404
    await test("4. OTP request for unregistered email returns 404 EMAIL_NOT_FOUND without dispatching email", async () => {
      clearTestInbox();
      const unknownEmail = `nobody.${ts}@wealthiq-test.co.za`;
      const res = await invokeApp(app, "POST", "/api/pin-reset/request-otp", { email: unknownEmail });
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.error, "EMAIL_NOT_FOUND");
      assert.strictEqual(getLatestTestInboxEmail(unknownEmail), null);
    });

    // 5. Direct unauthenticated access to sensitive routes is strictly denied (401)
    await test("5. Unauthenticated requests to profile, users, events, lockout, and AI routes are denied with 401", async () => {
      const checks = [
        await invokeApp(app, "GET", "/api/users"),
        await invokeApp(app, "GET", `/api/security-profile?name=${encodeURIComponent(aliceName)}`),
        await invokeApp(app, "GET", "/api/admin/users"),
        await invokeApp(app, "GET", "/api/admin/login-events"),
        await invokeApp(app, "POST", "/api/admin/clear-events"),
        await invokeApp(app, "POST", "/api/clear-lockout", { email: aliceEmail }),
        await invokeApp(app, "POST", "/api/admin/user-status", { userName: bobName, isFrozen: true }),
        await invokeApp(app, "POST", "/api/gemini/insights", { transactions: [] }),
      ];
      for (const r of checks) {
        assert.strictEqual(r.status, 401, `Expected 401 UNAUTHORIZED, got ${r.status}: ${JSON.stringify(r.body)}`);
      }
      // Assert Bob was NOT frozen by the unauthenticated call
      assert.strictEqual(store.findByEmail(bobEmail)?.user.isFrozen, false, "Stored state must be unchanged after 401");
    });

    // 6. Cross-tenant authorization boundary: User A cannot read or modify User B
    await test("6. Cross-tenant isolation: Alice is denied (403) reading or mutating Bob's profile", async () => {
      // Alice CAN read her own profile
      const ownRes = await invokeApp(app, "GET", `/api/security-profile?name=${encodeURIComponent(aliceName)}`, undefined, aliceToken);
      assert.strictEqual(ownRes.status, 200);
      assert.strictEqual(ownRes.body.userEmail, aliceEmail);
      assert.strictEqual(ownRes.body.startingBalance, 12500);

      // Alice CANNOT read Bob's profile
      const crossRead = await invokeApp(app, "GET", `/api/security-profile?name=${encodeURIComponent(bobName)}`, undefined, aliceToken);
      assert.strictEqual(crossRead.status, 403, `Expected 403 on cross-user read, got ${crossRead.status}`);

      // Alice CANNOT modify Bob's profile
      const crossWrite = await invokeApp(
        app,
        "POST",
        "/api/security-profile",
        {
          userName: bobName,
          userEmail: bobEmail,
          startingBalance: 999999,
          userPin: "1111",
          isUpdate: true,
        },
        aliceToken
      );
      assert.strictEqual(crossWrite.status, 403, `Expected 403 on cross-user write, got ${crossWrite.status}`);

      // Verify Bob's stored balance and PIN remain completely intact
      const bobStored = store.findByEmail(bobEmail)!.user;
      assert.strictEqual(bobStored.startingBalance, 41000, "Bob's balance must remain 41000 after denied cross-write");
      assert.strictEqual(store.verifyUserPin(bobStored, bobPin), true, "Bob's PIN must remain unchanged");
    });

    // 7. Legacy /api/reset-pin bypass without resetToken is strictly blocked
    await test("7. Direct POST /api/reset-pin without a verified resetToken is rejected (401) and leaves PIN unchanged", async () => {
      const attack = await invokeApp(app, "POST", "/api/reset-pin", {
        identifier: bobEmail,
        email: bobEmail,
        newPin: "9876",
      });
      assert.strictEqual(attack.status, 401, `Expected 401 RESET_TOKEN_REQUIRED, got ${attack.status}`);
      assert.strictEqual(attack.body.error, "RESET_TOKEN_REQUIRED");

      // Confirm attacker's PIN does NOT work and Bob's original PIN STILL works
      const attackerLogin = await invokeApp(app, "POST", "/api/verify-pin", { identifier: bobEmail, pin: "9876" });
      assert.strictEqual(attackerLogin.status, 401);
      const bobLogin = await invokeApp(app, "POST", "/api/verify-pin", { identifier: bobEmail, pin: bobPin });
      assert.strictEqual(bobLogin.status, 200);
      assert.strictEqual(bobLogin.body.valid, true);
    });

    // 8. Master-PIN bypasses (9999 / 0000) are strictly rejected on /api/verify-pin
    await test("8. Master-PIN bypasses (9999 / 0000) on /api/verify-pin never grant admin access", async () => {
      const m1 = await invokeApp(app, "POST", "/api/verify-pin", { pin: "9999" });
      assert.strictEqual(m1.status, 400, "PIN without identifier must be rejected");
      assert.notStrictEqual(m1.body.role, "admin");

      const m2 = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: "9999" });
      assert.strictEqual(m2.status, 401, "9999 must fail as invalid PIN for retail account");
      assert.notStrictEqual(m2.body.role, "admin");

      const m3 = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: "0000" });
      assert.strictEqual(m3.status, 401, "0000 must fail as invalid PIN for retail account");
      assert.notStrictEqual(m3.body.role, "admin");

      // Reset Alice's failed attempt counter for the next isolated lockout test
      store.clearLockoutForUser(aliceEmail);
    });

    // 9. Brute-force 3-strike lockout & non-admin denial on /api/clear-lockout and /api/admin/*
    await test("9. 3-strike lockout enforces 423 and refuses non-admin /api/clear-lockout & /api/admin/* calls", async () => {
      const f1 = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: "1111" });
      assert.strictEqual(f1.status, 401);
      assert.strictEqual(f1.body.attemptsRemaining, 2);

      const f2 = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: "2222" });
      assert.strictEqual(f2.status, 401);
      assert.strictEqual(f2.body.attemptsRemaining, 1);

      const f3 = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: "3333" });
      assert.strictEqual(f3.status, 423);
      assert.strictEqual(f3.body.locked, true);

      // Non-admin user (Bob) attempting to clear Alice's lockout or call admin endpoints -> 403
      const nonAdminClear = await invokeApp(app, "POST", "/api/clear-lockout", { email: aliceEmail }, bobToken);
      assert.strictEqual(nonAdminClear.status, 403);

      const nonAdminUsers = await invokeApp(app, "GET", "/api/admin/users", undefined, bobToken);
      assert.strictEqual(nonAdminUsers.status, 403);

      const nonAdminEvents = await invokeApp(app, "GET", "/api/admin/login-events", undefined, bobToken);
      assert.strictEqual(nonAdminEvents.status, 403);

      const nonAdminClearEvents = await invokeApp(app, "POST", "/api/admin/clear-events", undefined, bobToken);
      assert.strictEqual(nonAdminClearEvents.status, 403);

      // Alice MUST STILL be locked even with her correct PIN
      const stillLocked = await invokeApp(app, "POST", "/api/verify-pin", { identifier: aliceEmail, pin: alicePin });
      assert.strictEqual(stillLocked.status, 423);
      assert.strictEqual(stillLocked.body.locked, true);
    });

    // 10. Dedicated Admin login (/api/admin/login), sanitized admin users list, unlock & account freeze
    await test("10. Dedicated /api/admin/login grants admin session; admin actions work without exposing plaintext PINs", async () => {
      const badAdmin = await invokeApp(app, "POST", "/api/admin/login", { username: "admin", pin: "1111" });
      assert.strictEqual(badAdmin.status, 401);

      const goodAdmin = await invokeApp(app, "POST", "/api/admin/login", {
        username: process.env.ADMIN_USERNAME || "admin",
        pin: process.env.ADMIN_PIN || "9999",
      });
      assert.strictEqual(goodAdmin.status, 200, `Expected 200 on admin login, got ${goodAdmin.status}`);
      assert.strictEqual(goodAdmin.body.role, "admin");
      assert(typeof goodAdmin.body.token === "string" && goodAdmin.body.token.startsWith("wiq1."));
      adminToken = goodAdmin.body.token;

      // Admin reads users list — ZERO plaintext PINs or hashes returned
      const usersRes = await invokeApp(app, "GET", "/api/admin/users", undefined, adminToken);
      assert.strictEqual(usersRes.status, 200);
      assert(Array.isArray(usersRes.body.users) && usersRes.body.users.length >= 2);
      for (const u of usersRes.body.users) {
        assert.strictEqual(u.userPin, undefined, `Admin /api/admin/users leaked userPin for ${u.userName}`);
        assert.strictEqual(u.userPinHash, undefined, `Admin /api/admin/users leaked userPinHash for ${u.userName}`);
      }

      // Admin clears Alice's lockout -> Alice can now log in cleanly
      const unlockRes = await invokeApp(app, "POST", "/api/clear-lockout", { email: aliceEmail }, adminToken);
      assert.strictEqual(unlockRes.status, 200);

      const aliceLoginAfterUnlock = await invokeApp(app, "POST", "/api/verify-pin", {
        identifier: aliceEmail,
        pin: alicePin,
      });
      assert.strictEqual(aliceLoginAfterUnlock.status, 200);
      aliceToken = aliceLoginAfterUnlock.body.token;

      // Admin freezes Bob -> Bob's active session is immediately revoked and login returns 403 ACCOUNT_FROZEN
      const freezeRes = await invokeApp(
        app,
        "POST",
        "/api/admin/user-status",
        { email: bobEmail, isFrozen: true },
        adminToken
      );
      assert.strictEqual(freezeRes.status, 200);

      const bobOldSessionCheck = await invokeApp(app, "GET", "/api/auth/session", undefined, bobToken);
      assert.strictEqual(bobOldSessionCheck.status, 401, "Frozen user's existing token must be revoked immediately");

      const bobFrozenLogin = await invokeApp(app, "POST", "/api/verify-pin", { identifier: bobEmail, pin: bobPin });
      assert.strictEqual(bobFrozenLogin.status, 403);
      assert.strictEqual(bobFrozenLogin.body.error, "ACCOUNT_FROZEN");
    });

    // 11. Step-up verification & logout revocation
    await test("11. Step-up verification checks PIN server-side, health reports R5,000 threshold, and logout revokes token", async () => {
      const health = await invokeApp(app, "GET", "/api/health");
      assert.strictEqual(health.status, 200);
      assert.strictEqual(health.body.stepUpThreshold, 5000, "Unified step-up threshold must be R5,000");

      const badStepUp = await invokeApp(app, "POST", "/api/auth/verify-step-up", { pin: "0000" }, aliceToken);
      assert.strictEqual(badStepUp.status, 401);

      const okStepUp = await invokeApp(
        app,
        "POST",
        "/api/auth/verify-step-up",
        { pin: alicePin, action: "transfer_6500" },
        aliceToken
      );
      assert.strictEqual(okStepUp.status, 200);
      assert.strictEqual(okStepUp.body.valid, true);

      const logoutRes = await invokeApp(app, "POST", "/api/auth/logout", {}, aliceToken);
      assert.strictEqual(logoutRes.status, 200);

      const afterLogout = await invokeApp(app, "GET", "/api/auth/session", undefined, aliceToken);
      assert.strictEqual(afterLogout.status, 401, "Revoked token must return 401 after logout");
    });

    // 12. Disk credential audit: zero plaintext userPin keys persisted in users_database.json
    await test("12. Authoritative users_database.json on disk contains ZERO plaintext userPin fields", async () => {
      const dbPath = path.resolve(process.cwd(), "users_database.json");
      assert(fs.existsSync(dbPath), "Expected users_database.json on disk");
      const raw = fs.readFileSync(dbPath, "utf-8");
      assert(!raw.includes('"userPin":'), "CRITICAL: Found plaintext userPin field persisted in users_database.json!");
      const parsed = JSON.parse(raw);
      for (const [k, rec] of Object.entries<any>(parsed)) {
        assert(typeof rec.userPinHash === "string" && /^[a-f0-9]{64}$/.test(rec.userPinHash), `Missing valid 64-hex userPinHash for ${k}`);
      }
    });
  } finally {
    // Always clean up ephemeral test accounts and test state
    store.deleteAccountForTesting(aliceEmail);
    store.deleteAccountForTesting(bobEmail);
    store.clearLockoutForUser("admin:admin");
    clearOtpStoreForTesting();
    clearTestInbox();
    clearAllSessionsForTesting();
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n${BOLD}Security & Data Isolation Summary: ${passedCount}/${results.length} passed${RESET}\n`);
  process.exit(passedCount === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error("Fatal error in test-auth-isolation:", err);
  process.exit(1);
});
