import crypto from "crypto";

/**
 * Deterministic recursive JSON canonicalizer so Node.js and Google Apps Script
 * produce byte-for-byte identical strings regardless of object key insertion order.
 */
export function canonicalJsonStringify(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "number" || t === "boolean" || t === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        return "null";
      }
      return canonicalJsonStringify(item);
    });
    return `[${items.join(",")}]`;
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (t === "object") {
    if (typeof value.toJSON === "function") {
      return canonicalJsonStringify(value.toJSON());
    }
    const keys = Object.keys(value)
      .filter((k) => {
        const v = value[k];
        return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
      })
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`);
    return `{${parts.join(",")}}`;
  }
  return "null";
}

/**
 * Converts a signed byte array (Google Apps Script Utilities.computeHmacSha256Signature)
 * into lowercase hexadecimal, proving exact encoding parity with Node's crypto digest('hex').
 */
export function appsScriptBytesToHex(signedBytes) {
  let hex = "";
  for (let i = 0; i < signedBytes.length; i++) {
    const b = signedBytes[i] < 0 ? signedBytes[i] + 256 : signedBytes[i];
    const h = b.toString(16);
    hex += h.length === 1 ? `0${h}` : h;
  }
  return hex;
}

/**
 * Resolves a required server-only environment variable without any hardcoded fallback.
 */
export function requireServerEnv(name, env = process.env) {
  const value = typeof env[name] === "string" ? env[name].trim() : "";
  if (!value) {
    throw new Error(`Missing required server environment variable: ${name}`);
  }
  return value;
}

/**
 * Signs an outbound Google Apps Script JSON payload using HMAC-SHA256.
 * Signature travels inside `_auth` because Apps Script doPost(e) cannot read HTTP headers.
 */
export function buildSignedAppsScriptPayload(
  payload,
  {
    hmacSecret = process.env.APPS_SCRIPT_HMAC_SECRET,
    requireHmac = true,
    env = process.env,
    now = () => Date.now(),
    nonceFn = () => crypto.randomBytes(16).toString("hex"),
  } = {}
) {
  const cleanPayload = { ...payload };
  delete cleanPayload._auth;

  const isProd = String(env?.NODE_ENV || "").trim().toLowerCase() === "production";
  const secret = typeof hmacSecret === "string" ? hmacSecret.trim() : "";

  if (!secret) {
    if (isProd || requireHmac) {
      throw new Error("Missing required server environment variable: APPS_SCRIPT_HMAC_SECRET");
    }
    return cleanPayload;
  }

  const ts = String(now());
  const nonce = String(nonceFn());
  const canonical = canonicalJsonStringify(cleanPayload);
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${ts}.${nonce}.${canonical}`, "utf8")
    .digest("hex");

  return {
    ...cleanPayload,
    _auth: {
      v: 1,
      ts,
      nonce,
      sig,
    },
  };
}

/**
 * Verifies an Apps Script signed body envelope (supports durable nonce map with TTL expiry).
 */
export function verifySignedAppsScriptEnvelope(
  envelope,
  {
    hmacSecret,
    now = () => Date.now(),
    maxSkewMs = 5 * 60 * 1000,
    seenNonces = new Map(),
  } = {}
) {
  const secret = typeof hmacSecret === "string" ? hmacSecret.trim() : "";
  if (!secret) return { ok: false, reason: "MISSING_SECRET" };
  if (!envelope || typeof envelope !== "object" || !envelope._auth) {
    return { ok: false, reason: "MISSING_AUTH" };
  }

  const { v, ts, nonce, sig } = envelope._auth;
  if (v !== 1 || !ts || !nonce || typeof sig !== "string") {
    return { ok: false, reason: "MALFORMED_AUTH" };
  }

  const currentMs = now();
  const timestampMs = Number(ts);
  if (!Number.isFinite(timestampMs)) {
    return { ok: false, reason: "INVALID_TIMESTAMP" };
  }
  if (Math.abs(currentMs - timestampMs) > maxSkewMs) {
    return { ok: false, reason: "EXPIRED_TIMESTAMP" };
  }

  const nonceKey = String(nonce);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(nonceKey)) {
    return { ok: false, reason: "INVALID_NONCE" };
  }

  // Prune expired nonces when using a Map<nonce, expiresAt>
  if (seenNonces instanceof Map) {
    for (const [k, exp] of seenNonces.entries()) {
      if (exp < currentMs) seenNonces.delete(k);
    }
    if (seenNonces.has(nonceKey)) {
      return { ok: false, reason: "REPLAY_DETECTED" };
    }
  } else if (seenNonces.has(nonceKey)) {
    return { ok: false, reason: "REPLAY_DETECTED" };
  }

  const payloadWithoutAuth = { ...envelope };
  delete payloadWithoutAuth._auth;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${ts}.${nonceKey}.${canonicalJsonStringify(payloadWithoutAuth)}`, "utf8")
    .digest("hex");

  const actualBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: "INVALID_SIGNATURE" };
  }

  if (seenNonces instanceof Map) {
    seenNonces.set(nonceKey, currentMs + maxSkewMs);
  } else {
    seenNonces.add(nonceKey);
  }

  return { ok: true, payload: payloadWithoutAuth };
}

/**
 * Sends an authenticated JSON POST request to a configured Google Apps Script endpoint.
 * Always fails closed when URL, shared secret, or mandatory HMAC secret are missing.
 */
export async function postToAppsScript({
  urlEnvName,
  secretEnvName,
  secretFieldName,
  payload,
  contentType = "application/json",
  requireHmac = true,
  env = process.env,
  fetchImpl = fetch,
}) {
  const url = requireServerEnv(urlEnvName, env);
  if (!secretEnvName || !secretFieldName) {
    throw new Error("Protected Apps Script calls require secretEnvName and secretFieldName.");
  }

  const finalPayload = {
    ...payload,
    [secretFieldName]: requireServerEnv(secretEnvName, env),
  };

  const hmacSecret = requireHmac
    ? requireServerEnv("APPS_SCRIPT_HMAC_SECRET", env)
    : env.APPS_SCRIPT_HMAC_SECRET;

  const signedBody = buildSignedAppsScriptPayload(finalPayload, {
    hmacSecret,
    requireHmac: true,
    env,
  });

  return fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: JSON.stringify(signedBody),
  });
}
