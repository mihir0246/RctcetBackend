/**
 * SecurityAuth.gs — Drop-in receiver verification module for Google Apps Script Web Apps
 * (Events, Attendance, and Membership deployments).
 *
 * IMPORTANT RUNTIME CONTRACT:
 * - Google Apps Script ContentService ALWAYS returns HTTP 200 and cannot set arbitrary HTTP status
 *   codes (e.g., 401/403/405). All authentication and authorization rejections MUST be evaluated by
 *   the application-level JSON body `{ ok: false, status: "error", code: "...", error: "..." }` and
 *   verified to return ZERO data and perform ZERO spreadsheet/database mutations.
 * - Authentication replay nonces protect transport requests for the 5-minute signature window.
 *   Business-operation idempotency (preventing duplicate domain submissions across retries) is a
 *   separate concern handled server-side in Phase 3; retries MUST mint a fresh nonce + timestamp.
 *
 * Setup in each Google Apps Script project:
 * 1. Add this file as `SecurityAuth.gs`.
 * 2. Configure Project Settings -> Script Properties:
 *    - APPS_SCRIPT_HMAC_SECRET         (32+ char shared key matching RctcetBackend)
 *    - Endpoint secret property:
 *        Events & Registrations: APPS_SCRIPT_ADMIN_KEY        (verifies `adminKey`)
 *        Attendance:             APPS_SCRIPT_ATTENDANCE_SECRET (verifies `pin`)
 *        Membership:             APPS_SCRIPT_MEMBERSHIP_SECRET (verifies `membershipSecret`)
 * 3. Call `verifySignedRequest_(e, '<SECRET_PROP>', '<BODY_FIELD>')` BEFORE reading/writing sheets.
 */

var MAX_CLOCK_SKEW_MS_ = 5 * 60 * 1000;
var BUCKET_MS_ = 60 * 1000; // 1-minute sharded buckets keep properties far below 9 KB limit
var REPLAY_BUCKET_PREFIX_ = "RCTCET_RB_";
var OP_BUCKET_PREFIX_ = "RCTCET_OP_";
var MAX_BUCKET_BYTES_ = 7500; // Stay safely under Apps Script 9 KB per-property limit
var MAX_OP_RETENTION_DAYS_ = 14;

/**
 * Default-deny handler for unauthenticated HTTP GET requests.
 * Note: ContentService returns HTTP 200 with JSON `{ ok: false, status: "error", code: "METHOD_NOT_ALLOWED" }`.
 */
function doGet() {
  return jsonErrorResponse_("Method not allowed. Signed POST request required.", "METHOD_NOT_ALLOWED");
}

/**
 * Verifies rotated shared secret, canonical HMAC-SHA256 signature, timestamp drift,
 * and lock-serialized, minute-sharded durable replay storage before any data access.
 * Fails closed on lock timeout or PropertiesService quota errors.
 *
 * @param {Object} e Apps Script doPost event object
 * @param {string} secretPropName Script property holding rotated shared secret
 * @param {string} secretFieldName JSON body property holding rotated shared secret
 * @return {{ ok: boolean, payload?: Object, error?: string, code?: string }}
 */
function verifySignedRequest_(e, secretPropName, secretFieldName) {
  if (!e || !e.postData || !e.postData.contents) {
    return { ok: false, code: "MISSING_BODY", error: "Missing POST body." };
  }

  var envelope;
  try {
    envelope = JSON.parse(e.postData.contents);
  } catch (err) {
    return { ok: false, code: "INVALID_JSON", error: "Malformed JSON request body." };
  }

  if (!envelope || typeof envelope !== "object" || !envelope._auth) {
    return { ok: false, code: "MISSING_AUTH", error: "Unsigned request rejected." };
  }

  var props = PropertiesService.getScriptProperties();
  var hmacSecret = (props.getProperty("APPS_SCRIPT_HMAC_SECRET") || "").trim();
  var expectedSharedSecret = (props.getProperty(secretPropName) || "").trim();

  if (!hmacSecret || !expectedSharedSecret) {
    return { ok: false, code: "MISCONFIGURED_RECEIVER", error: "Receiver security properties not configured." };
  }

  var auth = envelope._auth;
  if (auth.v !== 1 || !auth.ts || !auth.nonce || typeof auth.sig !== "string") {
    return { ok: false, code: "MALFORMED_AUTH", error: "Malformed request signature metadata." };
  }

  var nonce = String(auth.nonce);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(nonce)) {
    return { ok: false, code: "INVALID_NONCE", error: "Invalid replay nonce format." };
  }

  var nowMs = Date.now();
  var tsMs = Number(auth.ts);
  if (!isFinite(tsMs) || Math.abs(nowMs - tsMs) > MAX_CLOCK_SKEW_MS_) {
    return { ok: false, code: "EXPIRED_TIMESTAMP", error: "Request timestamp outside allowed window." };
  }

  var providedSharedSecret = typeof envelope[secretFieldName] === "string" ? envelope[secretFieldName] : "";
  if (!constantTimeEqual_(providedSharedSecret, expectedSharedSecret)) {
    return { ok: false, code: "INVALID_SECRET", error: "Unauthorized integration credential." };
  }

  // Strip _auth before computing canonical signature
  var payloadWithoutAuth = {};
  var keys = Object.keys(envelope);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] !== "_auth") {
      payloadWithoutAuth[keys[i]] = envelope[keys[i]];
    }
  }

  var signingInput = String(auth.ts) + "." + nonce + "." + canonicalJsonStringify_(payloadWithoutAuth);
  var sigBytes = Utilities.computeHmacSha256Signature(signingInput, hmacSecret, Utilities.Charset.UTF_8);
  var expectedSig = bytesToHex_(sigBytes);

  if (!constantTimeEqual_(String(auth.sig).toLowerCase(), expectedSig)) {
    return { ok: false, code: "INVALID_SIGNATURE", error: "HMAC signature verification failed." };
  }

  // Atomic & durable sharded replay protection (fails closed on contention or quota limits)
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, code: "LOCK_BUSY", error: "Security replay lock unavailable; mint new nonce and retry." };
  }

  try {
    var cache = CacheService.getScriptCache();
    if (cache.get("nonce_" + nonce) !== null) {
      return { ok: false, code: "REPLAY_DETECTED", error: "Replay detected (cache)." };
    }

    var currentMinute = Math.floor(nowMs / BUCKET_MS_);
    var minValidMinute = currentMinute - 6; // Keep small grace buffer around 5-minute skew window

    // Prune expired minute buckets from PropertiesService to bound 500 KB total storage
    var allKeys = props.getKeys();
    for (var kIdx = 0; kIdx < allKeys.length; kIdx++) {
      var propKey = allKeys[kIdx];
      if (propKey.indexOf(REPLAY_BUCKET_PREFIX_) === 0) {
        var bucketMin = Number(propKey.slice(REPLAY_BUCKET_PREFIX_.length));
        if (!isFinite(bucketMin) || bucketMin < minValidMinute) {
          props.deleteProperty(propKey);
        }
      }
    }

    // Read target minute bucket bound cleanly to signed `tsMs`
    var targetBucketKey = REPLAY_BUCKET_PREFIX_ + Math.floor(tsMs / BUCKET_MS_);
    var rawBucket = props.getProperty(targetBucketKey);
    var bucket = {};
    if (rawBucket) {
      try {
        bucket = JSON.parse(rawBucket) || {};
      } catch (parseErr) {
        return { ok: false, code: "REPLAY_STORE_CORRUPT", error: "Replay bucket state corrupt; failing closed." };
      }
    }

    if (Object.prototype.hasOwnProperty.call(bucket, nonce)) {
      return { ok: false, code: "REPLAY_DETECTED", error: "Replay detected (durable store)." };
    }

    bucket[nonce] = 1;
    var serializedBucket = JSON.stringify(bucket);
    if (serializedBucket.length > MAX_BUCKET_BYTES_) {
      // Fail closed cleanly before hitting 9 KB ScriptProperty value limit
      return { ok: false, code: "REPLAY_BUCKET_FULL", error: "Replay bucket capacity exceeded; retry shortly." };
    }

    try {
      props.setProperty(targetBucketKey, serializedBucket);
    } catch (quotaErr) {
      // Fail closed on PropertiesService quota exhaustion; never allow unrecorded execution
      return { ok: false, code: "REPLAY_STORE_QUOTA", error: "Replay store write failed; failing closed." };
    }

    cache.put("nonce_" + nonce, "1", 360);
  } finally {
    lock.releaseLock();
  }

  return { ok: true, payload: payloadWithoutAuth };
}

/**
 * Lock-serialized business-operation idempotency guard for Apps Script handlers.
 * Prevents duplicate Google Sheet row insertions when RctcetBackend retries after a lost HTTP response
 * (where transport nonces must be newly minted on retry, while `_operationId` remains constant).
 *
 * Call IMMEDIATELY after `verifySignedRequest_` succeeds, BEFORE mutating Spreadsheet tabs:
 * ```js
 * var idem = claimBusinessOperation_(data._operationId);
 * if (!idem.ok) return jsonErrorResponse_(idem.error, idem.code);
 * if (idem.duplicate) return ContentService.createTextOutput(JSON.stringify({ ok: true, status: "success", deduplicated: true })).setMimeType(ContentService.MimeType.JSON);
 * ```
 */
function claimBusinessOperation_(operationId) {
  if (!operationId || !/^[a-zA-Z0-9_-]{8,128}$/.test(String(operationId))) {
    return { ok: true, duplicate: false };
  }
  var opId = String(operationId);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, code: "LOCK_BUSY", error: "Idempotency lock unavailable; retry later." };
  }
  try {
    var props = PropertiesService.getScriptProperties();
    var todayDay = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    var minDay = todayDay - MAX_OP_RETENTION_DAYS_;
    var allKeys = props.getKeys();
    for (var i = 0; i < allKeys.length; i++) {
      var k = allKeys[i];
      if (k.indexOf(OP_BUCKET_PREFIX_) === 0) {
        var dayNum = Number(k.slice(OP_BUCKET_PREFIX_.length));
        if (!isFinite(dayNum) || dayNum < minDay) {
          props.deleteProperty(k);
        } else {
          var existingRaw = props.getProperty(k);
          if (existingRaw) {
            var existingMap = JSON.parse(existingRaw) || {};
            if (Object.prototype.hasOwnProperty.call(existingMap, opId)) {
              return { ok: true, duplicate: true };
            }
          }
        }
      }
    }

    var todayKey = OP_BUCKET_PREFIX_ + todayDay;
    var todayRaw = props.getProperty(todayKey);
    var todayMap = todayRaw ? JSON.parse(todayRaw) || {} : {};
    todayMap[opId] = 1;
    var serialized = JSON.stringify(todayMap);
    if (serialized.length > MAX_BUCKET_BYTES_) {
      // Sharded suffix fallback if daily volume approaches 7.5 KB
      todayKey = OP_BUCKET_PREFIX_ + todayDay + "_ext";
      var extRaw = props.getProperty(todayKey);
      todayMap = extRaw ? JSON.parse(extRaw) || {} : {};
      todayMap[opId] = 1;
      serialized = JSON.stringify(todayMap);
    }
    props.setProperty(todayKey, serialized);
    return { ok: true, duplicate: false };
  } catch (err) {
    return { ok: false, code: "IDEM_STORE_ERROR", error: "Idempotency verification failed; failing closed." };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Recursive sorted-key JSON serializer matching Node.js canonicalJsonStringify().
 */
function canonicalJsonStringify_(value) {
  if (value === null) return "null";
  var t = typeof value;
  if (t === "number" || t === "boolean" || t === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    var items = [];
    for (var i = 0; i < value.length; i++) {
      var item = value[i];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        items.push("null");
      } else {
        items.push(canonicalJsonStringify_(item));
      }
    }
    return "[" + items.join(",") + "]";
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (t === "object") {
    if (typeof value.toJSON === "function") {
      return canonicalJsonStringify_(value.toJSON());
    }
    var keys = Object.keys(value)
      .filter(function (k) {
        var v = value[k];
        return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
      })
      .sort();
    var parts = [];
    for (var i2 = 0; i2 < keys.length; i2++) {
      var key = keys[i2];
      parts.push(JSON.stringify(key) + ":" + canonicalJsonStringify_(value[key]));
    }
    return "{" + parts.join(",") + "}";
  }
  return "null";
}

function bytesToHex_(bytes) {
  var hex = "";
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    var h = b.toString(16);
    hex += h.length === 1 ? "0" + h : h;
  }
  return hex;
}

function constantTimeEqual_(a, b) {
  var strA = String(a || "");
  var strB = String(b || "");
  var maxLen = Math.max(strA.length, strB.length);
  var diff = strA.length ^ strB.length;
  for (var i = 0; i < maxLen; i++) {
    var codeA = i < strA.length ? strA.charCodeAt(i) : 0;
    var codeB = i < strB.length ? strB.charCodeAt(i) : 0;
    diff |= codeA ^ codeB;
  }
  return diff === 0;
}

function jsonErrorResponse_(message, reasonCode) {
  return ContentService.createTextOutput(
    JSON.stringify({
      ok: false,
      status: "error",
      code: reasonCode || "UNAUTHORIZED",
      error: message,
    })
  ).setMimeType(ContentService.MimeType.JSON);
}
