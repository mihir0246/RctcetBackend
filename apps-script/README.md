# Google Apps Script Cutover & Security Patch Guide

Each Google Apps Script Web App (**Events/Registrations**, **Attendance**, **Membership**) executes on Google's infrastructure and **must** authenticate every inbound `POST` request before reading or modifying any Spreadsheet tab.

## 1. ContentService HTTP Status Behavior
Google Apps Script `ContentService.createTextOutput(...)` **always returns HTTP 200** from `script.google.com`. Do **not** test rejection by asserting HTTP 403/405. Instead verify:
- Response JSON contains `"ok": false` and `"status": "error"` (e.g., `"code": "MISSING_AUTH"` / `"INVALID_SIGNATURE"` / `"METHOD_NOT_ALLOWED"`).
- No protected data is returned.
- No Spreadsheet row or Firebase document is created or modified.
- Backend callers inspect `data?.status === "error" || Boolean(data?.error)`.

## 2. Deploy `SecurityAuth.gs` to All 3 Apps Script Projects

Add [`SecurityAuth.gs`](./SecurityAuth.gs) into each Apps Script project, and configure **Project Settings -> Script Properties**:

| Apps Script Project | Required Script Properties | Secret Body Field Verified |
|---|---|---|
| Events & Registrations | `APPS_SCRIPT_HMAC_SECRET`, `APPS_SCRIPT_ADMIN_KEY` | `adminKey` |
| Attendance | `APPS_SCRIPT_HMAC_SECRET`, `APPS_SCRIPT_ATTENDANCE_SECRET` | `pin` |
| Membership | `APPS_SCRIPT_HMAC_SECRET`, `APPS_SCRIPT_MEMBERSHIP_SECRET` | `membershipSecret` |

## 3. Wrap Every `doPost(e)` Before Any Sheet Access

### Events & Registrations `doPost(e)`
```javascript
function doPost(e) {
  var auth = verifySignedRequest_(e, "APPS_SCRIPT_ADMIN_KEY", "adminKey");
  if (!auth.ok) {
    return jsonErrorResponse_(auth.error, auth.code);
  }
  var data = auth.payload;
  // Existing createEvent / editEvent / toggleEvent / deleteEvent / submit handlers using `data`
}
```

### Attendance `doPost(e)`
```javascript
function doPost(e) {
  var auth = verifySignedRequest_(e, "APPS_SCRIPT_ATTENDANCE_SECRET", "pin");
  if (!auth.ok) {
    return jsonErrorResponse_(auth.error, auth.code);
  }
  var data = auth.payload;
  // Existing attendance logging using `data.event` and `data.attendees`
}
```

### Membership `doPost(e)`
```javascript
function doPost(e) {
  var auth = verifySignedRequest_(e, "APPS_SCRIPT_MEMBERSHIP_SECRET", "membershipSecret");
  if (!auth.ok) {
    return jsonErrorResponse_(auth.error, auth.code);
  }
  var data = auth.payload;
  // Existing membership append using `data`
}
```

> Remove any default `doGet(e)` in existing scripts (or keep the `doGet()` from `SecurityAuth.gs`) so unauthenticated `GET` requests are denied.

## 4. Replay Scalability, Quotas & Business Idempotency (`_operationId`)
- Nonces are sharded into 1-minute UTC epoch buckets (`RCTCET_RB_<minute>`) to stay safely below Google Apps Script's **9 KB per-property limit** (`MAX_BUCKET_BYTES_ = 7500`) and bounded below the 500 KB total properties quota via pruning (`bucketMin < currentMinute - 6`).
- `LockService.getScriptLock().tryLock(10000)` serializes concurrent executions; lock timeout (`LOCK_BUSY`), full bucket (`REPLAY_BUCKET_FULL`), or quota exceptions (`REPLAY_STORE_QUOTA`) all **fail closed**.
- Wait: replay protection validates single-use transport requests only. Every outbox-dispatched payload from `RctcetBackend` embeds a deterministic `_operationId` (`sync_<op>_<hash>`). Even when retries mint a fresh nonce/timestamp (e.g., after a lost HTTP response), handlers should call `claimBusinessOperation_(data._operationId)` immediately after `verifySignedRequest_` (and before mutating sheets):
```javascript
var idem = claimBusinessOperation_(data._operationId);
if (!idem.ok) return jsonErrorResponse_(idem.error, idem.code);
if (idem.duplicate) {
  return ContentService.createTextOutput(
    JSON.stringify({ ok: true, status: "success", deduplicated: true })
  ).setMimeType(ContentService.MimeType.JSON);
}
```

## 5. Inbound Membership Sheet Synchronization (`POST /api/internal/members/sync`)
To enable Member Portal OTP activation (`feat/member-portal-v1`), an Apps Script `onEdit` or time-driven trigger sends signed membership roster batches to `POST <BACKEND_URL>/api/internal/members/sync`.

- **Authentication:** Compute HMAC-SHA256 using `APPS_SCRIPT_HMAC_SECRET` over `${timestamp}:${nonce}:${JSON.stringify(payload)}` (exact same signature format as `SecurityAuth.gs`), plus include `"membershipSecret": APPS_SCRIPT_MEMBERSHIP_SECRET` and optional deterministic `"_operationId"` for idempotent retries.
- **Row Eligibility Rules:** Only rows explicitly marked `approved: true` (or `membershipStatus: "ACTIVE"`) activate Member Portal & 1-click discount eligibility. Unapproved rows or `"INACTIVE"` / `"ALUMNI"` rows immediately revoke portal access on linked `users/{uid}` accounts during sync.
