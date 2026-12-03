import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "../server.js";
import { PERMISSIONS } from "../SRC/authMiddleware.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createStatefulDb(initialCollections = {}) {
  const collections = structuredClone(initialCollections);

  function ensureCol(name) {
    if (!collections[name]) collections[name] = {};
    return collections[name];
  }

  return {
    _store: collections,
    collection(name) {
      const store = ensureCol(name);
      return {
        async get() {
          const docs = Object.entries(store).map(([id, data]) => ({
            id,
            exists: true,
            data: () => structuredClone(data),
          }));
          return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
        },
        where(field, op, target) {
          return {
            async get() {
              const docs = Object.entries(store)
                .filter(([, d]) => op === "==" && d[field] === target)
                .map(([id, d]) => ({ id, exists: true, data: () => structuredClone(d) }));
              return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
            },
          };
        },
        orderBy() {
          return this;
        },
        doc(id) {
          const docId = id || `${name}-${Object.keys(store).length + 1}`;
          return {
            _colName: name,
            id: docId,
            async get() {
              const d = store[docId];
              return { id: docId, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
            },
            async set(payload, options = {}) {
              if (options.merge && store[docId]) {
                store[docId] = { ...store[docId], ...structuredClone(payload) };
              } else {
                store[docId] = structuredClone(payload);
              }
            },
            async update(payload) {
              if (store[docId] === undefined) throw new Error("Not found");
              store[docId] = { ...store[docId], ...structuredClone(payload) };
            },
            async delete() {
              delete store[docId];
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const staged = structuredClone(collections);
      const tx = {
        async get(docRef) {
          const col = staged[docRef._colName] || {};
          const d = col[docRef.id];
          return { id: docRef.id, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
        },
        set(docRef, payload, options = {}) {
          if (!staged[docRef._colName]) staged[docRef._colName] = {};
          if (options.merge && staged[docRef._colName][docRef.id]) {
            staged[docRef._colName][docRef.id] = { ...staged[docRef._colName][docRef.id], ...structuredClone(payload) };
          } else {
            staged[docRef._colName][docRef.id] = structuredClone(payload);
          }
        },
      };
      const out = await fn(tx);
      for (const k of Object.keys(staged)) {
        collections[k] = staged[k];
      }
      return out;
    },
  };
}

function createMockAuth(tokensMap, knownUsers = new Set()) {
  return {
    async verifyIdToken(token, checkRevoked) {
      if (!checkRevoked) throw new Error("checkRevoked must be true");
      if (token === "firebase-disabled-token") {
        const err = new Error("User account is disabled.");
        err.code = "auth/user-disabled";
        throw err;
      }
      if (!tokensMap[token]) {
        const err = new Error("Unauthorized");
        err.code = "auth/argument-error";
        throw err;
      }
      return tokensMap[token];
    },
    async getUser(uid) {
      if (!knownUsers.has(uid)) {
        const err = new Error("User not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      return { uid, disabled: false };
    },
    async listUsers() {
      return {
        users: Array.from(knownUsers).map((uid) => ({
          uid,
          email: `${uid}@example.edu`,
          disabled: false,
          metadata: { creationTime: "2026-01-01", lastSignInTime: "2026-12-01" },
        })),
      };
    },
  };
}

function createIsolatedCache() {
  const m = new Map();
  return {
    getCache: (k) => (m.has(k) ? m.get(k) : null),
    setCache: (k, v) => m.set(k, v),
    invalidateCache: (...keys) => {
      if (keys.length === 0) m.clear();
      else keys.forEach((k) => m.delete(k));
    },
    getCacheStats: () => ({}),
  };
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

describe("Phase 2 Authentication & RBAC Authorization Suite", () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length) {
      await new Promise((r) => servers.pop().close(r));
    }
  });

  const env = {
    NODE_ENV: "production",
    APPS_SCRIPT_EVENTS_URL: "https://apps.example.invalid/events",
    APPS_SCRIPT_MEMBERSHIP_URL: "https://apps.example.invalid/membership",
    APPS_SCRIPT_ATTENDANCE_URL: "https://apps.example.invalid/attendance",
    APPS_SCRIPT_ADMIN_KEY: "rotated-admin-key-strong-123456",
    APPS_SCRIPT_ATTENDANCE_SECRET: "rotated-attend-secret-strong-123456",
    APPS_SCRIPT_MEMBERSHIP_SECRET: "rotated-member-secret-strong-123456",
    APPS_SCRIPT_HMAC_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
  };

  function buildFixture() {
    const db = createStatefulDb({
      users: {
        "uid-pres": { position: "PRESIDENT", roles: ["MASTER_ADMIN"] },
        "uid-sec": { position: "SECRETARY", roles: ["SECRETARY"] },
        "uid-saa": { position: "SAA", roles: ["SAA"] },
        "uid-hrd": { position: "CP_HRD", roles: ["MEMBER"] },
        "uid-core": { position: "CORE", roles: ["MEMBER"] },
        "uid-avd": { position: "AVENUE_DIRECTOR", roles: ["MEMBER"] },
        "uid-gbm": { position: "GBM", roles: ["MEMBER"] },
        "uid-doc-disabled": { position: "SAA", roles: ["SAA"], disabled: true },
      },
      events: {
        "EVT-OPEN": { eventName: "Open Seminar", date: "2027-01-10", isActive: true, registrationLimit: 50 },
        "EVT-DRAFT": { eventName: "Hidden Admin Draft", date: "2027-02-10", isActive: false, registrationLimit: 50 },
      },
      registrations: {},
      saafine: {
        "FINE-1": { id: "FINE-1", name: "Synth Member", baseAmount: 50, surcharge: 25, status: "UNPAID", createdAt: "2026-12-01T00:00:00.000Z" },
      },
      members: {
        "m-1": { "First Name": "Alice", "Last Name": "Synth", Email: "alice@example.edu", "Mobile Number": "9998887776", Category: "Core", Position: "CORE" },
      },
      attendance: {},
      ambassadorials: {},
    });

    const tokens = {
      "tok-pres": { uid: "uid-pres", email: "pres@example.edu", email_verified: true },
      "tok-sec": { uid: "uid-sec", email: "sec@example.edu", email_verified: true },
      "tok-saa": { uid: "uid-saa", email: "saa@example.edu", email_verified: true },
      "tok-hrd": { uid: "uid-hrd", email: "hrd@example.edu", email_verified: true },
      "tok-core": { uid: "uid-core", email: "core@example.edu", email_verified: true },
      "tok-avd": { uid: "uid-avd", email: "avd@example.edu", email_verified: true },
      "tok-gbm": { uid: "uid-gbm", email: "gbm@example.edu", email_verified: true },
      "tok-doc-disabled": { uid: "uid-doc-disabled", email: "dis@example.edu", email_verified: true },
    };

    const knownUsers = new Set(Object.keys(db._store.users));
    const cache = createIsolatedCache();
    const app = createApp({
      db,
      auth: createMockAuth(tokens, knownUsers),
      env,
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success" }) }),
      getCache: cache.getCache,
      setCache: cache.setCache,
      invalidateCache: cache.invalidateCache,
      getCacheStats: cache.getCacheStats,
    });

    return { app, db };
  }

  it("enforces default-deny admin/auth boundary, disabled Firebase Auth accounts, and authoritative expanded permissions in /me", async () => {
    const { app } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Unauthenticated requests to any /api/admin/* or /api/auth/* fail with 401
    for (const p of ["/api/admin/me", "/api/auth/me", "/api/admin/unknown-future-route", "/api/admin/events"]) {
      const r = await fetch(`${baseUrl}${p}`);
      assert.equal(r.status, 401, `${p} must deny unauthenticated requests`);
    }

    // Disabled Firebase Auth user token rejected
    const fbDis = await fetch(`${baseUrl}/api/admin/me`, {
      headers: { Authorization: "Bearer firebase-disabled-token" },
    });
    assert.equal(fbDis.status, 401);

    // Firestore-disabled user rejected cleanly (403)
    const docDis = await fetch(`${baseUrl}/api/admin/me`, {
      headers: { Authorization: "Bearer tok-doc-disabled" },
    });
    assert.equal(docDis.status, 403);

    // Check authoritative permissions payload for CORE, AVENUE_DIRECTOR, SAA, CP_HRD, PRESIDENT
    const presMe = await (await fetch(`${baseUrl}/api/admin/me`, { headers: { Authorization: "Bearer tok-pres" } })).json();
    assert.ok(presMe.user.permissions.includes(PERMISSIONS.ROLES_MANAGE));
    assert.ok(presMe.user.permissions.includes(PERMISSIONS.EVENTS_MANAGE));

    const coreMe = await (await fetch(`${baseUrl}/api/admin/me`, { headers: { Authorization: "Bearer tok-core" } })).json();
    assert.deepEqual(coreMe.user.permissions, [PERMISSIONS.MEMBERS_READ_SELF]);

    const avdMe = await (await fetch(`${baseUrl}/api/admin/me`, { headers: { Authorization: "Bearer tok-avd" } })).json();
    assert.deepEqual(avdMe.user.permissions, [PERMISSIONS.MEMBERS_READ_SELF]);

    const hrdMe = await (await fetch(`${baseUrl}/api/admin/me`, { headers: { Authorization: "Bearer tok-hrd" } })).json();
    assert.ok(hrdMe.user.permissions.includes(PERMISSIONS.ATTENDANCE_WRITE));
    assert.ok(hrdMe.user.permissions.includes(PERMISSIONS.HRD_READ));
    assert.ok(!hrdMe.user.permissions.includes(PERMISSIONS.EVENTS_MANAGE));
  });

  it("prevents IDOR/BOLA on inactive/draft events, nonexistent event IDs, and SaaFine state/existence", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Active event readable publicly
    assert.equal((await fetch(`${baseUrl}/api/events/EVT-OPEN`)).status, 200);

    // Inactive/draft event hidden (404) from anonymous & non-event-managers (horizontal/state IDOR block)
    assert.equal((await fetch(`${baseUrl}/api/events/EVT-DRAFT`)).status, 404);
    assert.equal(
      (await fetch(`${baseUrl}/api/events/EVT-DRAFT`, { headers: { Authorization: "Bearer tok-saa" } })).status,
      404
    );

    // Authorized event manager CAN view inactive/draft event
    assert.equal(
      (await fetch(`${baseUrl}/api/events/EVT-DRAFT`, { headers: { Authorization: "Bearer tok-sec" } })).status,
      200
    );

    // Public visitor CANNOT register onto inactive/draft event via ID guessing
    const draftReg = await fetch(`${baseUrl}/api/events/EVT-DRAFT/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bypass Tester", email: "bypass@example.edu" }),
    });
    assert.equal(draftReg.status, 400);
    assert.deepEqual(db._store.registrations, {});

    // Nonexistent event mutations return 404 instead of 500
    const badToggle = await fetch(`${baseUrl}/api/admin/events/EVT-NOPE/toggle`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(badToggle.status, 404);

    // SaaFine: PUT/DELETE on nonexistent fine ID returns 404 (no upsert on PUT)
    const putMissing = await fetch(`${baseUrl}/updateSaaFine/NONEXISTENT-99`, {
      method: "PUT",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "PAID" }),
    });
    assert.equal(putMissing.status, 404);
    assert.equal(db._store.saafine["NONEXISTENT-99"], undefined);

    const delMissing = await fetch(`${baseUrl}/deleteSaaFine/NONEXISTENT-99`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-saa" },
    });
    assert.equal(delMissing.status, 404);

    // SaaFine: legitimate pay succeeds once (baseAmount 50 without overdue deadline), then second pay returns 409 conflict
    const firstPay = await fetch(`${baseUrl}/api/admin/saafine/FINE-1/pay`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ totalPaid: 50 }),
    });
    assert.equal(firstPay.status, 200);
    assert.equal(db._store.saafine["FINE-1"].paidByUid, "uid-saa");

    const dupPay = await fetch(`${baseUrl}/api/admin/saafine/FINE-1/pay`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ totalPaid: 50 }),
    });
    assert.equal(dupPay.status, 409);
  });

  it("blocks vertical role/position escalation, nonexistent target UID, and self-demotion on role assignment", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Unauthorized roles denied
    for (const tok of ["tok-sec", "tok-saa", "tok-core", "tok-avd", "tok-gbm"]) {
      const r = await fetch(`${baseUrl}/api/admin/assign-position`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ targetUid: "uid-gbm", newPosition: "PRESIDENT", roles: ["MASTER_ADMIN"] }),
      });
      assert.equal(r.status, 403);
    }

    // Mismatched role injection (position GBM + elevated MASTER_ADMIN role) blocked -> 400
    const mixedEsc = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-pres", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-gbm", newPosition: "GBM", roles: ["MASTER_ADMIN"] }),
    });
    assert.equal(mixedEsc.status, 400);

    // Target user must exist in Firebase Auth -> 404
    const missingUser = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-pres", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-phantom", newPosition: "SAA", roles: ["SAA"] }),
    });
    assert.equal(missingUser.status, 404);

    // Self-demotion from President blocked -> 400
    const selfDemote = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-pres", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-pres", newPosition: "GBM", roles: ["MEMBER"] }),
    });
    assert.equal(selfDemote.status, 400);

    // Valid assignment persists canonical server-derived roles
    const validAssign = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-pres", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-gbm", newPosition: "SAA", roles: ["MEMBER"] }),
    });
    assert.equal(validAssign.status, 200);
    assert.deepEqual(db._store.users["uid-gbm"].roles, ["SAA", "MEMBER"]);
  });

  it("enforces CORE and AVENUE_DIRECTOR strict least-privilege on backend and synchronizes frontend App.jsx routes", async () => {
    const { app } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Neither CORE nor AVENUE_DIRECTOR can manage events, attendance, HRD, SaaFine, or roles
    for (const tok of ["tok-core", "tok-avd"]) {
      assert.equal((await fetch(`${baseUrl}/api/admin/events`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/attendance/members`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal(
        (await fetch(`${baseUrl}/api/attendance`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
          body: JSON.stringify({ event: "Test", attendees: [{ name: "A" }] }),
        })).status,
        403
      );
      assert.equal((await fetch(`${baseUrl}/api/admin/hrd-report`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/getSaaFine`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
    }

    // Frontend App.jsx route guards match backend permissions (zero CORE/AVENUE_DIRECTOR mismatch)
    const appJsx = fs.readFileSync(
      path.resolve(__dirname, "../../WEB2025-26/src/App.jsx"),
      "utf8"
    );
    assert.equal(/'CORE'|'AVENUE_DIRECTOR'/.test(appJsx), false, "App.jsx must not grant unbacked CORE/AVENUE_DIRECTOR routes");
    assert.equal(/<ProtectedRoute>/.test(appJsx), false, "App.jsx must not leave unconfigured open ProtectedRoute wrappers");
    assert.ok(appJsx.includes('requiredPermission="events:manage"'));
    assert.ok(appJsx.includes('requiredPermission="attendance:write"'));
    assert.ok(appJsx.includes('requiredPermission="hrd:read"'));
    assert.ok(appJsx.includes('requiredPermission="saa:fines:read"'));
    assert.ok(appJsx.includes('requiredPermission="roles:manage"'));
  });
});
