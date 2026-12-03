import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server.js";
import {
  buildSignedAppsScriptPayload,
  verifySignedAppsScriptEnvelope,
  postToAppsScript,
  requireServerEnv,
} from "../SRC/appsScriptClient.js";
import { PERMISSIONS, hasPermission } from "../SRC/authMiddleware.js";

function createMockDb(initialCollections = {}) {
  const collections = structuredClone(initialCollections);

  function ensureCollection(name) {
    if (!collections[name]) collections[name] = {};
    return collections[name];
  }

  return {
    _store: collections,
    collection(name) {
      const store = ensureCollection(name);
      return {
        async get() {
          const docs = Object.entries(store).map(([id, data]) => ({
            id,
            exists: true,
            data: () => structuredClone(data),
          }));
          return { docs, size: docs.length, forEach: (cb) => docs.forEach(cb) };
        },
        doc(id) {
          const docId = id || `auto-${Object.keys(store).length + 1}`;
          return {
            _colName: name,
            id: docId,
            async get() {
              const data = store[docId];
              return {
                id: docId,
                exists: data !== undefined,
                data: () => (data !== undefined ? structuredClone(data) : undefined),
              };
            },
            async set(payload, options = {}) {
              if (options.merge && store[docId]) {
                store[docId] = { ...store[docId], ...structuredClone(payload) };
              } else {
                store[docId] = structuredClone(payload);
              }
            },
            async update(payload) {
              const current = store[docId] || {};
              const next = { ...current };
              for (const [k, v] of Object.entries(payload)) {
                if (v && v.__arrayUnion) {
                  const existing = Array.isArray(next[k]) ? next[k] : [];
                  next[k] = [...existing, ...structuredClone(v.__arrayUnion)];
                } else {
                  next[k] = structuredClone(v);
                }
              }
              store[docId] = next;
            },
          };
        },
        orderBy() {
          return this;
        },
      };
    },
    async runTransaction(fn) {
      const staged = structuredClone(collections);
      const tx = {
        async get(docRef) {
          const colName = docRef._colName || "attendance";
          const col = staged[colName] || {};
          const existing = col[docRef.id];
          return {
            id: docRef.id,
            exists: existing !== undefined,
            data: () => (existing !== undefined ? structuredClone(existing) : undefined),
          };
        },
        set(docRef, payload, options = {}) {
          const colName =
            docRef._colName ||
            (payload && payload.actorUid !== undefined ? "attendance_audit_logs" : "attendance");
          if (!staged[colName]) staged[colName] = {};
          if (options.merge && staged[colName][docRef.id]) {
            staged[colName][docRef.id] = {
              ...staged[colName][docRef.id],
              ...structuredClone(payload),
            };
          } else {
            staged[colName][docRef.id] = structuredClone(payload);
          }
        },
      };
      const result = await fn(tx);
      for (const k of Object.keys(staged)) {
        collections[k] = staged[k];
      }
      return result;
    },
  };
}

const mockFieldValue = {
  arrayUnion: (...items) => ({ __arrayUnion: items }),
};

function createIsolatedCache() {
  const map = new Map();
  return {
    getCache: (k) => (map.has(k) ? map.get(k) : null),
    setCache: (k, v) => map.set(k, v),
    invalidateCache: (...keys) => {
      if (keys.length === 0) map.clear();
      else keys.forEach((k) => map.delete(k));
    },
    getCacheStats: () => {
      const stats = {};
      for (const [k] of map.entries()) {
        stats[k] = { cached: true, ageSeconds: 1, remainingSeconds: 3599 };
      }
      return stats;
    },
  };
}

function createMockAuth(tokensMap) {
  const verifyCalls = [];
  return {
    verifyCalls,
    async verifyIdToken(token, checkRevoked) {
      verifyCalls.push({ token, checkRevoked });
      if (token === "expired-token") {
        const err = new Error("Firebase ID token has expired.");
        err.code = "auth/id-token-expired";
        throw err;
      }
      if (token === "revoked-token") {
        if (checkRevoked) {
          const err = new Error("Firebase ID token has been revoked.");
          err.code = "auth/id-token-revoked";
          throw err;
        }
      }
      if (!tokensMap[token]) {
        const err = new Error("Invalid token.");
        err.code = "auth/argument-error";
        throw err;
      }
      return tokensMap[token];
    },
  };
}

async function startTestServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

describe("Phase 0 Security Containment Tests", () => {
  const activeServers = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const s = activeServers.pop();
      await new Promise((resolve) => s.close(resolve));
    }
  });

  function buildFixtureApp({ fetchImpl, env, submitRegistration } = {}) {
    const db = createMockDb({
      users: {
        "uid-president": { position: "PRESIDENT", roles: ["MASTER_ADMIN"], assignedAvenues: ["ALL"] },
        "uid-secretary": { position: "SECRETARY", roles: ["SECRETARY"], assignedAvenues: [] },
        "uid-saa": { position: "SAA", roles: ["SAA"], assignedAvenues: [] },
        "uid-cpf": { position: "CPF", roles: ["FINANCE"], assignedAvenues: [] },
        "uid-hrd": { position: "CP_HRD", roles: ["MEMBER"], assignedAvenues: [] },
        "uid-gbm": { position: "GBM", roles: ["MEMBER"], assignedAvenues: [] },
        "uid-alice": { position: "GBM", roles: ["MEMBER"], assignedAvenues: [] },
        "uid-unverified": { position: "GBM", roles: ["MEMBER"], assignedAvenues: [] },
        "uid-ambiguous": { position: "GBM", roles: ["MEMBER"], assignedAvenues: [] },
        "uid-disabled": { position: "SAA", roles: ["SAA"], disabled: true },
      },
      events: {
        "evt-001": { eventName: "Synthetic Summit 2026", date: "2026-12-01", isActive: true },
      },
      members: {
        "mem-alice": {
          uid: "uid-alice",
          "First Name": "Alice",
          "Last Name": "Synth",
          Email: "alice@example.edu",
          "Personal mail ID": "alice.personal@example.net",
          "Mobile Number": "9990001111",
          Department: "COMP",
          Year: "TE",
          Division: "A",
          "Roll Number": "101",
          "Date of Birth": "2004-01-15",
          "Blood Group": "O+",
          "Residential Address Line 1": "123 Synthetic Lane",
          "Full Name of Father": "Father Synth",
          "Mobile Number of Father": "9990002222",
        },
        "mem-bob": {
          "First Name": "Bob",
          "Last Name": "Target",
          Email: "bob@example.edu",
          "Mobile Number": "9990003333",
          Department: "IT",
          Year: "BE",
          Division: "B",
          "Roll Number": "202",
          "Date of Birth": "2003-05-20",
          "Blood Group": "A+",
          "Residential Address Line 1": "999 Private Road",
          "Full Name of Mother": "Mother Target",
        },
        "mem-dup-1": {
          "First Name": "Dup",
          "Last Name": "One",
          Email: "dup@example.edu",
          Department: "IT",
        },
        "mem-dup-2": {
          "First Name": "Dup",
          "Last Name": "Two",
          Email: "dup@example.edu",
          Department: "COMP",
        },
      },
      ambassadorials: {
        "amb-1": {
          name: "Amb Visitor",
          email: "amb@otherclub.example.org",
          phone: "8887776665",
          college: "Other Institute",
        },
      },
      finance: {
        "fin-1": { amount: 100, description: "Synthetic ledger entry", createdAt: "2026-12-01T00:00:00.000Z" },
      },
    });

    const auth = createMockAuth({
      "tok-president": { uid: "uid-president", email: "pres@example.edu", email_verified: true },
      "tok-secretary": { uid: "uid-secretary", email: "sec@example.edu", email_verified: true },
      "tok-saa": { uid: "uid-saa", email: "saa@example.edu", email_verified: true },
      "tok-cpf": { uid: "uid-cpf", email: "cpf@example.edu", email_verified: true },
      "tok-hrd": { uid: "uid-hrd", email: "hrd@example.edu", email_verified: true },
      "tok-gbm": { uid: "uid-gbm", email: "bob@example.edu", email_verified: true },
      "tok-alice": { uid: "uid-alice", email: "alice-changed@example.edu", email_verified: false },
      "tok-unverified": { uid: "uid-unverified", email: "bob@example.edu", email_verified: false },
      "tok-ambiguous": { uid: "uid-ambiguous", email: "dup@example.edu", email_verified: true },
      "tok-disabled": { uid: "uid-disabled", email: "disabled@example.edu", email_verified: true },
    });

    const cache = createIsolatedCache();
    const app = createApp({
      db,
      auth,
      fieldValue: mockFieldValue,
      getCache: cache.getCache,
      setCache: cache.setCache,
      invalidateCache: cache.invalidateCache,
      getCacheStats: cache.getCacheStats,
      fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ status: "success" }) })),
      env: env || {
        APPS_SCRIPT_ATTENDANCE_URL: "https://apps.example.invalid/attendance",
        APPS_SCRIPT_ATTENDANCE_SECRET: "rotated-server-attendance-secret",
        APPS_SCRIPT_HMAC_SECRET: "unit-test-hmac-secret-32-bytes-minimum",
      },
      submitRegistration:
        submitRegistration ||
        (async (eventId, data) => ({
          success: true,
          message: "Registration submitted successfully",
          registrationId: `reg-${eventId}`,
          applicant: data.name,
        })),
    });

    return { app, db, auth };
  }

  it("rejects missing, malformed, expired, revoked tokens and disabled accounts", async () => {
    const { app, auth } = buildFixtureApp();
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    const protectedPaths = [
      ["GET", "/api/attendance/members"],
      ["POST", "/api/members/prefill"],
      ["GET", "/api/admin/cache/stats"],
      ["POST", "/api/attendance"],
    ];

    for (const [method, endpoint] of protectedPaths) {
      const noAuth = await fetch(`${baseUrl}${endpoint}`, { method });
      assert.equal(noAuth.status, 401, `${method} ${endpoint} must reject unauthenticated requests`);

      const malformed = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { Authorization: "Token not-a-bearer" },
      });
      assert.equal(malformed.status, 401, `${method} ${endpoint} must reject malformed headers`);

      const expired = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { Authorization: "Bearer expired-token" },
      });
      assert.equal(expired.status, 401, `${method} ${endpoint} must reject expired tokens`);

      const revoked = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { Authorization: "Bearer revoked-token" },
      });
      assert.equal(revoked.status, 401, `${method} ${endpoint} must reject revoked tokens`);

      const disabled = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { Authorization: "Bearer tok-disabled" },
      });
      assert.equal(disabled.status, 403, `${method} ${endpoint} must reject disabled accounts`);
    }

    assert.ok(
      auth.verifyCalls.some((c) => c.token === "revoked-token" && c.checkRevoked === true),
      "verifyIdToken must be called with checkRevoked = true"
    );
  });

  it("enforces member directory RBAC and strips sensitive PII from responses", async () => {
    const { app } = buildFixtureApp();
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    // Unauthorized positions rejected
    for (const tok of ["tok-gbm", "tok-cpf"]) {
      const res = await fetch(`${baseUrl}/api/attendance/members`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(res.status, 403);
    }

    // Authorized SAA / CP_HRD / SECRETARY get strictly allowlisted fields
    const res = await fetch(`${baseUrl}/api/attendance/members`, {
      headers: { Authorization: "Bearer tok-saa" },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "success");
    assert.equal(body.homeMembers.length, 4);

    const alice = body.homeMembers.find((m) => m.email === "alice@example.edu");
    assert.deepEqual(Object.keys(alice).sort(), ["department", "division", "email", "name", "yearOfStudy"]);
    assert.equal(alice.phone, undefined);
    assert.equal(alice.rollNumber, undefined);

    const amb = body.ambassadorials[0];
    assert.deepEqual(Object.keys(amb).sort(), ["college", "email", "name"]);
    assert.equal(amb.phone, undefined);
  });

  it("enforces self-only UID/verified-email prefill, blocks cross-user impersonation, and strips PII", async () => {
    const { app } = buildFixtureApp();
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    // Unverified email with NO UID link is denied even if claiming another member in body
    const unverifiedRes = await fetch(`${baseUrl}/api/members/prefill`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-unverified",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fullName: "Bob Target", email: "bob@example.edu" }),
    });
    assert.equal(unverifiedRes.status, 403);

    // Ambiguous verified email match fails closed with 409
    const ambiguousRes = await fetch(`${baseUrl}/api/members/prefill`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-ambiguous",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fullName: "Dup One" }),
    });
    assert.equal(ambiguousRes.status, 409);

    // Alice uses immutable UID match and attempts to pass Bob's identity in body -> gets ONLY Alice's allowlisted fields
    const aliceRes = await fetch(`${baseUrl}/api/members/prefill`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fullName: "Bob Target", firstName: "Bob", lastName: "Target", email: "bob@example.edu" }),
    });
    assert.equal(aliceRes.status, 200);
    const aliceBody = await aliceRes.json();
    assert.equal(aliceBody.found, true);
    assert.equal(aliceBody.data.firstName, "Alice");
    assert.deepEqual(
      Object.keys(aliceBody.data).sort(),
      ["department", "division", "email", "firstName", "lastName", "phone", "rollNumber", "year"]
    );

    // Ensure high-sensitivity PII is completely absent
    for (const forbidden of [
      "dob",
      "bloodGroup",
      "addressLine1",
      "fatherName",
      "fatherPhone",
      "motherName",
      "personalEmail",
      "_docId",
      "uid",
    ]) {
      assert.equal(aliceBody.data[forbidden], undefined, `Sensitive field ${forbidden} must be omitted`);
    }
  });

  it("protects cache diagnostics without expanding privileges", async () => {
    const { app } = buildFixtureApp();
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    for (const deniedTok of ["tok-gbm", "tok-saa", "tok-cpf", "tok-hrd"]) {
      const r = await fetch(`${baseUrl}/api/admin/cache/stats`, {
        headers: { Authorization: `Bearer ${deniedTok}` },
      });
      assert.equal(r.status, 403);
    }

    for (const allowedTok of ["tok-secretary", "tok-president"]) {
      const r = await fetch(`${baseUrl}/api/admin/cache/stats`, {
        headers: { Authorization: `Bearer ${allowedTok}` },
      });
      assert.equal(r.status, 200);
    }

    // Verify SAA cannot read Finance and CPF cannot call roles/directory
    assert.equal(hasPermission({ position: "SAA", roles: ["SAA"] }, PERMISSIONS.FINANCE_READ), false);
    assert.equal(hasPermission({ position: "CPF", roles: ["FINANCE"] }, PERMISSIONS.SAA_FINES_READ), false);
    assert.equal(hasPermission({ position: "SECRETARY", roles: ["SECRETARY"] }, PERMISSIONS.ROLES_MANAGE), false);

    const saaFinance = await fetch(`${baseUrl}/getFinanceLedger`, {
      headers: { Authorization: "Bearer tok-saa" },
    });
    assert.equal(saaFinance.status, 403);
  });

  it("secures POST /api/attendance with permission checks, validation, audit logging, and rotated signed sync", async () => {
    const capturedSyncCalls = [];
    const { app, db } = buildFixtureApp({
      fetchImpl: async (url, init) => {
        capturedSyncCalls.push({ url, init, body: JSON.parse(init.body) });
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    // Unauthorized positions cannot submit attendance
    for (const tok of ["tok-gbm", "tok-cpf"]) {
      const res = await fetch(`${baseUrl}/api/attendance`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ event: "Test", attendees: [{ name: "Valid User" }] }),
      });
      assert.equal(res.status, 403);
    }

    // Invalid payloads rejected with 400
    const badRes = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ event: "bad/path", attendees: [] }),
    });
    assert.equal(badRes.status, 400);

    // Authorized SAA submits valid strict-schema attendance -> uses server secret + HMAC + audit log
    const goodRes = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "Synthetic General Body Meeting",
        attendees: [{ name: "Alice Synth", email: "alice@example.edu", department: "COMP", division: "A" }],
      }),
    });
    assert.equal(goodRes.status, 200);
    const body = await goodRes.json();
    assert.equal(body.status, "success");
    assert.equal(body.markedBy, "uid-saa");

    // Verify Firestore audit trail written
    const storedEvent = db._store.attendance["Synthetic General Body Meeting"];
    assert.equal(storedEvent.lastMarkedBy.uid, "uid-saa");
    assert.equal(storedEvent.lastMarkedBy.position, "SAA");
    assert.equal(storedEvent.attendees[0].markedByUid, "uid-saa");
    assert.equal(storedEvent.auditLogs.length, 1);

    // Allow microtask queue to flush background Apps Script call
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(capturedSyncCalls.length, 1);
    assert.equal(capturedSyncCalls[0].url, "https://apps.example.invalid/attendance");
    assert.equal(capturedSyncCalls[0].body.pin, "rotated-server-attendance-secret");
    assert.notEqual(capturedSyncCalls[0].body.pin, "client-spoofed-pin");
    assert.ok(capturedSyncCalls[0].body._auth.sig, "HMAC signature must be attached when APPS_SCRIPT_HMAC_SECRET is set");
  });

  it("fails closed when server Apps Script secrets/URLs are missing and verifies HMAC replay protection", async () => {
    assert.throws(() => requireServerEnv("MISSING_ENV_VAR", {}), /Missing required server environment variable/);

    let fetchCalled = false;
    await assert.rejects(
      () =>
        postToAppsScript({
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "toggleEvent", id: "EVT1" },
          env: {},
          fetchImpl: async () => {
            fetchCalled = true;
            return { ok: true };
          },
        }),
      /Missing required server environment variable/
    );
    assert.equal(fetchCalled, false, "Must never hit hardcoded Apps Script URL when env is missing");

    // HMAC verification & replay protection
    const hmacSecret = "super-strong-unit-test-hmac-key";
    let clock = 1_700_000_000_000;
    const signed = buildSignedAppsScriptPayload(
      { action: "mark", event: "E1" },
      { hmacSecret, now: () => clock, nonceFn: () => "nonce-123" }
    );
    const seenNonces = new Set();

    assert.deepEqual(
      verifySignedAppsScriptEnvelope(signed, { hmacSecret, now: () => clock, seenNonces }),
      { ok: true, payload: { action: "mark", event: "E1" } }
    );
    assert.deepEqual(
      verifySignedAppsScriptEnvelope(signed, { hmacSecret, now: () => clock, seenNonces }),
      { ok: false, reason: "REPLAY_DETECTED" }
    );

    const tampered = { ...signed, event: "E2" };
    assert.deepEqual(
      verifySignedAppsScriptEnvelope(tampered, { hmacSecret, now: () => clock, seenNonces: new Set() }),
      { ok: false, reason: "INVALID_SIGNATURE" }
    );

    clock += 10 * 60 * 1000;
    assert.deepEqual(
      verifySignedAppsScriptEnvelope(signed, { hmacSecret, now: () => clock, seenNonces: new Set() }),
      { ok: false, reason: "EXPIRED_TIMESTAMP" }
    );
  });

  it("preserves legitimate unauthenticated public event registration", async () => {
    const { app } = buildFixtureApp();
    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    const res = await fetch(`${baseUrl}/api/events/EVT-SYNTH-1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Public Synthetic Visitor",
        email: "visitor@example.edu",
        phone: "9000000000",
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.applicant, "Public Synthetic Visitor");
  });
});
