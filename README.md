# WealthIQ — Intelligent Personal Financial Management & Biometric Authentication Prototype

**Module:** NPRJ740 — Software Development Project (Sol Plaatje University)  
**Author:** Ofentse Batlang (`202300977`)  
**Live Deployment:** https://wealthiqfinancialplatform.netlify.app

---

## Authoritative Release Structure

This repository contains a single clean authoritative release package:

```text
wealthiq-financial-platform/
├── frontend-extension/            # Authoritative WealthIQ application (React + Express + Python CV)
│   ├── server.ts                  # Hardened Express API gateway & Vite dev/prod server (port 3000)
│   ├── src/
│   │   ├── services/              # sessionService.ts, accountStore.ts, pinResetService.ts, emailService.ts, aiCoachService.ts
│   │   ├── utils/                 # authClient.ts, faceMatcher.ts (fail-closed), adminService.ts, firebaseSync.ts
│   │   └── components/            # Dashboard, Transactions, Savings, Virtual Cards, AI Coach, AdminPortal, auth/
│   ├── python-backend/            # FastAPI + dlib ResNet-34 128-D face recognition & EAR liveness engine (port 8000)
│   ├── netlify/functions/api.mts  # Synchronized Netlify serverless API enforcing identical Bearer/RBAC rules
│   ├── test-auth-isolation.ts     # 12-case isolated security, RBAC & cross-tenant denial suite
│   ├── test-otp-flow.ts           # 9-case Email OTP expiry, rate-limit & single-use reset-token suite
│   ├── test-brutal.ts             # 21-case ledger integrity, annuity math & authenticated API suite
│   └── test-new-user-simulation.ts# New-account clean-slate & onboarding guide verification
├── docs/                          # Final Capstone Report (.docx & .md) and architectural diagrams
└── netlify.toml                   # Netlify build & function routing configuration
```

## Security & Scope Boundaries

- **Enforced Server-Side Controls:**
  - HMAC-SHA256 hashed PINs only (`userPinHash` stored via atomic JSON writes in `accountStore.ts`; zero plaintext PINs stored or returned).
  - Signed Bearer session tokens (`wiq1.<payload>.<sig>`) verified via `requireAuth` and `requireAdmin` middleware with immediate revocation on logout, freeze, or PIN reset.
  - Dedicated administrator authentication (`POST /api/admin/login`) isolated from retail PIN login (`POST /api/verify-pin`) with 3-strike brute-force lockout (`423 Locked`).
  - Strictly token-gated PIN recovery (`POST /api/pin-reset/request-otp` → `verify-otp` → `set-pin` / `reset-pin`).
  - Unified **R5,000.00** high-value step-up threshold (`FR-04` / `BR-04`) verified server-side via `POST /api/auth/verify-step-up`.
  - Fail-closed facial recognition (`faceMatcher.ts` & `/api/auth/biometric-login`).
- **Simulated Prototype Scope:**
  - Retail bank balances, ledger transactions, savings pocket compounding, and virtual card checkouts operate as local academic simulations (no live payment rails).
  - Email OTP and Proof-of-Payment APIs explicitly report `liveSmtpDelivered: true | false` and `transportMode` (`smtp` vs `ethereal_smtp` vs `dev_inbox` / `local_simulated_record`).

## Setup, Launch & Automated Verification

### 1. Prerequisites
- Node.js `v18+` (recommended `v20 LTS`)
- Python `3.10–3.13` (optional for local dlib facial recognition microservice on port `8000`)

### 2. Install & Configure
```powershell
cd frontend-extension
npm install
copy .env.example .env
# Edit .env to configure OTP_SECRET, SESSION_SECRET, ADMIN_PIN, and optional GEMINI_API_KEY / SMTP settings
```

### 3. Run the Full Automated Verification Suite
```powershell
cd frontend-extension
npm test
```
Executes `tsc --noEmit` + `test-auth-isolation.ts` (12 checks) + `test-otp-flow.ts` (9 checks) + `test-brutal.ts` (21 checks) + `test-new-user-simulation.ts`.

### 4. Start Local Development Server
```powershell
cd frontend-extension
npm run dev
```
- **Web App & Express API Gateway:** http://localhost:3000  
- **Python Face Recognition Engine (auto-spawned if Python deps installed):** http://127.0.0.1:8000
