import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERVICE_ACCOUNT_PATH = path.resolve(__dirname, "../firebase-service-account.json");

export const DEFAULT_PRODUCTION_ORIGINS = Object.freeze([
  "https://www.rc.tcetmumbai.in",
  "https://rc.tcetmumbai.in",
]);

export const DEFAULT_DEV_ORIGINS = Object.freeze([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
]);

const KNOWN_COMPROMISED_DEFAULTS = new Set(["rcevents", "rctcet"]);

function isValidHttpUrl(raw, { requireHttps = false } = {}) {
  try {
    const parsed = new URL(raw);
    if (requireHttps) return parsed.protocol === "https:";
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Resolves explicit CORS origin allowlist without wildcard fallback.
 * Dev localhost origins are excluded automatically when NODE_ENV === "production".
 */
export function getAllowedOrigins(env = process.env) {
  const isProd = String(env.NODE_ENV || "").trim().toLowerCase() === "production";
  const configured = String(env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  if (configured.length > 0) {
    return Array.from(new Set(configured));
  }

  return isProd
    ? [...DEFAULT_PRODUCTION_ORIGINS]
    : [...DEFAULT_PRODUCTION_ORIGINS, ...DEFAULT_DEV_ORIGINS];
}

/**
 * Validates required startup environment configuration.
 * Fails closed (throws) when NODE_ENV === "production" and required variables are missing or malformed.
 * Never logs or echoes secret values.
 */
export function validateStartupEnv(
  env = process.env,
  { serviceAccountPath = DEFAULT_SERVICE_ACCOUNT_PATH } = {}
) {
  const isProd = String(env.NODE_ENV || "").trim().toLowerCase() === "production";
  const errors = [];
  const warnings = [];

  const hasServiceAccountFile = Boolean(serviceAccountPath && fs.existsSync(serviceAccountPath));
  const hasFirebaseEnv = Boolean(
    String(env.FIREBASE_PROJECT_ID || "").trim() &&
      String(env.FIREBASE_CLIENT_EMAIL || "").trim() &&
      String(env.FIREBASE_PRIVATE_KEY || "").trim()
  );

  if (!hasServiceAccountFile && !hasFirebaseEnv) {
    errors.push(
      "Firebase Admin credentials missing (set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY or provide firebase-service-account.json)."
    );
  }

  const requiredUrlVars = [
    "APPS_SCRIPT_EVENTS_URL",
    "APPS_SCRIPT_MEMBERSHIP_URL",
    "APPS_SCRIPT_ATTENDANCE_URL",
  ];
  for (const name of requiredUrlVars) {
    const val = String(env[name] || "").trim();
    if (!val) {
      errors.push(`Missing required server environment variable: ${name}`);
    } else if (!isValidHttpUrl(val, { requireHttps: isProd })) {
      errors.push(`Invalid URL format for ${name}${isProd ? " (https required in production)" : ""}.`);
    }
  }

  const requiredSecretVars = [
    "APPS_SCRIPT_ADMIN_KEY",
    "APPS_SCRIPT_ATTENDANCE_SECRET",
    "APPS_SCRIPT_MEMBERSHIP_SECRET",
    "APPS_SCRIPT_HMAC_SECRET",
  ];
  for (const name of requiredSecretVars) {
    const val = String(env[name] || "").trim();
    if (!val) {
      errors.push(`Missing required server environment variable: ${name}`);
    } else {
      if (KNOWN_COMPROMISED_DEFAULTS.has(val.toLowerCase())) {
        errors.push(`Rejected legacy compromised default value configured for ${name}.`);
      }
      if (name === "APPS_SCRIPT_HMAC_SECRET" && val.length < 32) {
        errors.push("APPS_SCRIPT_HMAC_SECRET must be at least 32 characters.");
      }
    }
  }

  const rawCors = String(env.CORS_ORIGINS || "").trim();
  if (rawCors) {
    const origins = rawCors.split(",").map((s) => s.trim()).filter(Boolean);
    for (const origin of origins) {
      if (origin === "*" || !isValidHttpUrl(origin, { requireHttps: false })) {
        errors.push(`Invalid entry in CORS_ORIGINS: wildcards are disallowed and valid origin URLs are required.`);
        break;
      }
    }
  } else if (isProd) {
    warnings.push("CORS_ORIGINS not explicitly set; defaulting to club production domains.");
  }

  if (!String(env.EMAIL_USER || "").trim() || !String(env.EMAIL_PASS || "").trim()) {
    warnings.push("EMAIL_USER / EMAIL_PASS not set; SAA fine email notifications will be skipped.");
  }

  if (isProd && errors.length > 0) {
    throw new Error(`Startup environment validation failed:\n- ${errors.join("\n- ")}`);
  }

  return {
    ok: errors.length === 0,
    isProd,
    errors,
    warnings,
    allowedOrigins: getAllowedOrigins(env),
  };
}
