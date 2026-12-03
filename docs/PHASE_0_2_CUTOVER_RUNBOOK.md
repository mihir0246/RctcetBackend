# Phase 0.2 -> Phase 4 Production Cutover Runbook (RCTCET)

> **Status:** `BLOCKED — Awaiting Owner Authorization`
> Do **not** execute against production Firebase, GCP, Render, Hosting, or Google Apps Script until authorized by the current club/infrastructure owner.

---

## 1. Pre-Cutover Environment & Secret Checklist

Configure the following environment variables in `RctcetBackend` (`process.env`, never in `WEB2025-26/.env` or client bundles):

| Variable | Requirement | Purpose |
|---|---|---|
| `NODE_ENV` | `production` (Mandatory) | Enables fail-closed startup env validation (`validateStartupEnv`) and production error sanitization |
| `PORT` | `3000` (or platform port) | Express listener port |
| `CORS_ORIGINS` | Comma-separated origins (e.g., `https://www.rc.tcetmumbai.in,https://rc.tcetmumbai.in`) | Strict CORS allowlist (Phase 1); empty/wildcard forbidden in production |
| `REQUEST_BODY_LIMIT` | `64kb` (default) | JSON/URL-encoded request body cap |
| `CLOUDINARY_CLOUD_NAMES` | `dtc2xaeaf,rctcet` (comma-separated) | Approved Cloudinary cloud tenant prefix enforcement in `validateUploadedFileUrl` |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | Rotated Service Account JSON values | Firebase Admin SDK initialization (excluded from Git; verified offline) |
| `APPS_SCRIPT_EVENTS_URL`, `APPS_SCRIPT_MEMBERSHIP_URL`, `APPS_SCRIPT_ATTENDANCE_URL` | Newly rotated Web App URLs (`/exec`) | Server-only Apps Script integration endpoints |
| `APPS_SCRIPT_ADMIN_KEY`, `APPS_SCRIPT_ATTENDANCE_SECRET`, `APPS_SCRIPT_MEMBERSHIP_SECRET` | Newly rotated shared secrets (`>= 24` chars) | Per-deployment secret fields (`adminKey`, `pin`, `membershipSecret`) |
| `APPS_SCRIPT_HMAC_SECRET` | Newly generated 64-char hex secret | Canonical HMAC-SHA256 request signing key shared with Apps Script |
| `EMAIL_USER`, `EMAIL_PASS` | Dedicated club mailer credentials | SAA fine receipt and notification delivery (`SRC/mailer.js`) |

---

## 2. Pre-Deployment Data & Infrastructure Prerequisites

1. **GCP API Key Audit (P1 External Blocker):**
   - Inspect Google Cloud Console (`Credentials`) for historical `AIza...` keys previously committed in `WEB2025-26` Git history (`seed_admin.mjs`, `contactus.jsx`, `ClubInsightHero.jsx`).
   - Restrict active public Firebase Web API key to approved HTTP referrers (`rc.tcetmumbai.in/*`, `www.rc.tcetmumbai.in/*`) and Firebase APIs only; delete/rotate any non-Firebase Maps/unrestricted keys.
2. **Legacy `registrationCount` Backfill (Phase 3/4 Migration):**
   - Although `Registrations.js` now initializes missing `registrationCount` fields transactionally via `tx.get(query)`, run a one-time pre-cutover verification/backfill across `events` so every active event explicitly carries numeric `registrationCount` matching `registrations` count prior to opening high-concurrency registrations.
3. **Google Apps Script Security Deployment (`apps-script/SecurityAuth.gs`):**
   - Deploy `apps-script/SecurityAuth.gs` to **Events & Registrations**, **Attendance**, and **Membership** Apps Script projects.
   - Populate `Script Properties` (`APPS_SCRIPT_HMAC_SECRET` + respective deployment secret).
   - Wrap `doPost(e)` with `verifySignedRequest_(...)` followed immediately by `claimBusinessOperation_(data._operationId)` before any Spreadsheet read/write, and retain default-deny `doGet()`.
   - Verify old Web App URLs/deployments are revoked/archived after cutover.
4. **Firestore Security Rules (`firestore.rules`):**
   - Deploy `RctcetBackend/firestore.rules` (`allow read, write: if false;`) via `firebase deploy --only firestore:rules`. Zero client Firestore SDK access is used by `WEB2025-26`.
5. **Frontend Deployment (`WEB2025-26`):**
   - Verify `.env` contains ONLY public `VITE_FIREBASE_*`, `VITE_API_BASE_URL`, and `VITE_CLOUDINARY_*` values (zero backend keys).
   - Run `npm run build` and verify zero hardcoded secrets in `dist/`.
   - Deploy `WEB2025-26/public/.htaccess` (Apache security headers + SPA rewrite) and `WEB2025-26/vercel.json`.

---

## 3. Role & Sync Reconciliation Reference (Phases 2–4)

- **Sync Failure Diagnostics & Recovery:**
  - `GET /api/admin/sync/failures` — requires `system:diagnostics:read` (`PRESIDENT`, `SECRETARY`, `JOINT_SECRETARY`, `VICE_PRESIDENT`, `MASTER_ADMIN`). Lists `reconciled === false` entries including transactionally staged `PENDING_SYNC` and `FAILED_SYNC` items.
  - `POST /api/admin/sync/:id/retry` — requires `cache:manage` (`PRESIDENT`, `SECRETARY`, `JOINT_SECRETARY`, `VICE_PRESIDENT`, `MASTER_ADMIN`). Uses atomic transaction locking (`status: "RETRYING"` -> `409` on concurrent calls) and preserves deterministic `_operationId`.
- **Least-Privilege Verification:**
  - Confirm `CORE` / `AVENUE_DIRECTOR` accounts do NOT receive `events:manage` or `saa:fines:write` unless explicitly assigned on user documents.

---

## 4. Post-Cutover Live Smoke Verification Checklist

1. **Fail-Closed Startup & Security Headers:**
   - Verify `GET /` / `GET /api/events` includes Helmet headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Strict-Transport-Security`, CSP) and rejects requests from untrusted `Origin` headers.
   - Verify `POST /api/events/...` > `64kb` payload returns `413`.
   - Confirm rate limiters throttle excessive bursts (`429`) on `/api/members/*`, `/api/events/*/register`, and `/api/attendance`.
2. **Authentication & Default-Deny Boundary:**
   - Unauthenticated `GET /api/attendance/members`, `GET /api/admin/me`, `GET /api/admin/cache/stats`, `GET /api/admin/sync/failures`, `POST /api/attendance` -> `401`.
   - `MEMBER` token against `/api/admin/sync/failures`, `/api/admin/roles`, `/addSaaFine` -> `403`.
   - Disabled Firebase user -> `401` (`verifyIdToken(..., true)`).
3. **Public & Transactional Flows:**
   - Submit 1 synthetic test registration via UI (`/event/<testEvent>`) -> `200`, verified in Firestore + Google Sheet (`_operationId` present).
   - Submit unapproved Cloudinary domain (`https://res.cloudinary.com/demo/...`) -> `400`.
   - Submit duplicate registration email -> `409`; concurrent paid settlement on test fine -> `200` + `409`.
4. **Direct Firestore Client Block:**
   - Verify unauthenticated and authenticated browser client SDK read/write attempts against `members`, `users`, `registrations`, `attendance`, `saafine`, `sync_outbox` return `PERMISSION_DENIED`.

---

## 5. Rollback Strategy

1. **Backend Rollback:** Revert to previous stable release tag on hosting platform if critical runtime outage occurs **while keeping rotated secrets active** (never revert to leaked keys/credentials).
2. **Apps Script Rollback:** Re-enable backup deployment ONLY with rotated `APPS_SCRIPT_HMAC_SECRET` / `SecurityAuth.gs` enforced; use `GET /api/admin/sync/failures` + `POST /api/admin/sync/:id/retry` after rollback to replay any `PENDING_SYNC`/`FAILED_SYNC` outbox items without data loss.
3. **Firestore Rules:** Never relax `allow read, write: if false;` during rollback.
