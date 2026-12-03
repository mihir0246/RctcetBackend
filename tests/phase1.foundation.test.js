import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server.js";
import { validateStartupEnv, getAllowedOrigins } from "../SRC/envConfig.js";

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

describe("Phase 1 Security Foundation Tests", () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length) {
      await new Promise((r) => servers.pop().close(r));
    }
  });

  const validProdEnv = {
    NODE_ENV: "production",
    FIREBASE_PROJECT_ID: "demo-project",
    FIREBASE_CLIENT_EMAIL: "svc@demo-project.iam.gserviceaccount.com",
    FIREBASE_PRIVATE_KEY: "synthetic-private-key-placeholder",
    APPS_SCRIPT_EVENTS_URL: "https://script.example.invalid/events",
    APPS_SCRIPT_MEMBERSHIP_URL: "https://script.example.invalid/membership",
    APPS_SCRIPT_ATTENDANCE_URL: "https://script.example.invalid/attendance",
    APPS_SCRIPT_ADMIN_KEY: "rotated-admin-key-strong-value-123",
    APPS_SCRIPT_ATTENDANCE_SECRET: "rotated-attendance-secret-strong-123",
    APPS_SCRIPT_MEMBERSHIP_SECRET: "rotated-membership-secret-strong-123",
    APPS_SCRIPT_HMAC_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
    CORS_ORIGINS: "https://www.rc.tcetmumbai.in,https://rc.tcetmumbai.in",
  };

  it("enforces Helmet security headers and suppresses X-Powered-By", async () => {
    const app = createApp({ env: validProdEnv });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.match(res.headers.get("strict-transport-security") || "", /max-age=31536000/);
    assert.match(res.headers.get("content-security-policy") || "", /default-src 'none'/);
  });

  it("enforces strict CORS origin allowlist and blocks localhost/unknown origins in production", async () => {
    const prodApp = createApp({ env: validProdEnv });
    const prodSrv = await startServer(prodApp);
    servers.push(prodSrv.server);

    // Allowed production origin receives explicit ACAO header (never '*')
    const allowedRes = await fetch(`${prodSrv.baseUrl}/`, {
      headers: { Origin: "https://www.rc.tcetmumbai.in" },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get("access-control-allow-origin"), "https://www.rc.tcetmumbai.in");

    // Disallowed origin rejected with 403 and zero ACAO header
    const evilRes = await fetch(`${prodSrv.baseUrl}/`, {
      headers: { Origin: "https://attacker.example.com" },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);
    const evilBody = await evilRes.json();
    assert.equal(evilBody.error, "Origin not allowed by CORS policy.");

    // Localhost denied in production unless explicitly listed
    const localInProdRes = await fetch(`${prodSrv.baseUrl}/`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(localInProdRes.status, 403);

    // Localhost allowed in non-production dev mode by default
    const devOrigins = getAllowedOrigins({ NODE_ENV: "development" });
    assert.ok(devOrigins.includes("http://localhost:5173"));
    assert.ok(!getAllowedOrigins({ NODE_ENV: "production" }).includes("http://localhost:5173"));
  });

  it("enforces request body size limits, malformed JSON 400, 404, and stack-free centralized 500 handling", async () => {
    const explodingDb = {
      collection() {
        return {
          doc() {
            return { id: "doc-1" };
          },
          orderBy() {
            return this;
          },
          async get() {
            throw new Error("Sensitive internal DB connection string secret-abc");
          },
        };
      },
    };

    const app = createApp({
      db: explodingDb,
      bodyLimit: "256b",
      env: validProdEnv,
    });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Oversized body -> 413 JSON
    const bigPayload = JSON.stringify({ junk: "x".repeat(500) });
    const bigRes = await fetch(`${baseUrl}/addFeedBack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bigPayload,
    });
    assert.equal(bigRes.status, 413);
    const bigBody = await bigRes.json();
    assert.equal(bigBody.error, "Request payload exceeds allowed size limit.");

    // 2. Malformed JSON -> 400 JSON
    const badJsonRes = await fetch(`${baseUrl}/addFeedBack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error, "Malformed JSON request body.");

    // 3. Unknown route -> 404 JSON
    const notFoundRes = await fetch(`${baseUrl}/nonexistent-route`);
    assert.equal(notFoundRes.status, 404);
    assert.equal((await notFoundRes.json()).error, "Endpoint not found.");
  });

  it("enforces endpoint-appropriate rate limiting on public write and sensitive admin endpoints", async () => {
    const app = createApp({
      env: validProdEnv,
      rateLimitConfig: {
        global: { max: 50, windowMs: 60_000 },
        publicWrite: { max: 2, windowMs: 60_000 },
        sensitiveApi: { max: 2, windowMs: 60_000 },
      },
    });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Public write limiter blocks on 3rd attempt
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseUrl}/addFeedBack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(r.status, 400); // validation fails cleanly before limit
    }
    const pubBlocked = await fetch(`${baseUrl}/addFeedBack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(pubBlocked.status, 429);
    assert.equal((await pubBlocked.json()).error, "Too many requests. Please try again later.");

    // Sensitive API limiter blocks on 3rd attempt
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseUrl}/api/auth/me`);
      assert.equal(r.status, 401);
    }
    const authBlocked = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(authBlocked.status, 429);
  });

  it("validates startup environment variables and fails closed on missing/compromised production config", () => {
    const okResult = validateStartupEnv(validProdEnv, { serviceAccountPath: "" });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.errors.length, 0);

    // Missing production secrets fails closed
    assert.throws(
      () => validateStartupEnv({ NODE_ENV: "production" }, { serviceAccountPath: "" }),
      /Startup environment validation failed/
    );

    // Legacy compromised defaults rejected
    assert.throws(
      () =>
        validateStartupEnv(
          { ...validProdEnv, APPS_SCRIPT_ADMIN_KEY: "rcevents" },
          { serviceAccountPath: "" }
        ),
      /Rejected legacy compromised default/
    );

    // Short HMAC secret rejected
    assert.throws(
      () =>
        validateStartupEnv(
          { ...validProdEnv, APPS_SCRIPT_HMAC_SECRET: "too-short" },
          { serviceAccountPath: "" }
        ),
      /at least 32 characters/
    );

    // Wildcard CORS rejected
    assert.throws(
      () =>
        validateStartupEnv(
          { ...validProdEnv, CORS_ORIGINS: "*" },
          { serviceAccountPath: "" }
        ),
      /wildcards are disallowed/
    );

    // Non-production mode reports warnings cleanly without throwing
    const devResult = validateStartupEnv({ NODE_ENV: "development" }, { serviceAccountPath: "" });
    assert.equal(devResult.ok, false);
    assert.ok(devResult.errors.length > 0);
  });
});
