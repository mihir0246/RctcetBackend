import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "../server.js";
import {
  postToAppsScript,
  canonicalJsonStringify,
  appsScriptBytesToHex,
} from "../SRC/appsScriptClient.js";
import {
  PERMISSIONS,
  hasPermission,
  ALLOWED_POSITIONS,
} from "../SRC/authMiddleware.js";
import { readContactUs } from "../SRC/ContactUs.js";
import { readEventsDrive } from "../SRC/EventsDrive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SECURITY_AUTH_GS_PATH = path.resolve(__dirname, "../apps-script/SecurityAuth.gs");

/**
 * Stateful Firestore-compatible in-memory store with ACID transaction rollback
 * so integration tests exercise real service modules (Registrations, SaaFine, Roles, Attendance).
 */
function createStatefulDb(initialCollections = {}, { failAuditCommit = false } = {}) {
  let collections = structuredClone(initialCollections);

  function buildDocRef(colStore, docId, colName) {
    return {
      _colName: colName,
      id: docId,
      async get() {
        const data = colStore[docId];
        return {
          id: docId,
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(payload, options = {}) {
        if (options.merge && colStore[docId]) {
          colStore[docId] = { ...colStore[docId], ...structuredClone(payload) };
        } else {
          colStore[docId] = structuredClone(payload);
        }
      },
      async update(payload) {
        const current = colStore[docId] || {};
        colStore[docId] = { ...current, ...structuredClone(payload) };
      },
      async delete() {
        delete colStore[docId];
      },
    };
  }

  function makeCollectionApi(storeSnapshot, name) {
    if (!storeSnapshot[name]) storeSnapshot[name] = {};
    const colStore = storeSnapshot[name];

    const wrapDocs = (entries) => {
      const docs = entries.map(([id, data]) => ({
        id,
        exists: true,
        data: () => structuredClone(data),
      }));
      return {
        docs,
        size: docs.length,
        empty: docs.length === 0,
        forEach: (cb) => docs.forEach(cb),
      };
    };

    return {
      async get() {
        return wrapDocs(Object.entries(colStore));
      },
      where(field, op, target) {
        return {
          _queryFilter: { colName: name, field, op, target },
          async get() {
            const matched = Object.entries(colStore).filter(([, data]) => {
              if (op === "==") return data[field] === target;
              return false;
            });
            return wrapDocs(matched);
          },
        };
      },
      orderBy(field, dir = "asc") {
        return {
          async get() {
            const sorted = Object.entries(colStore).sort(([, a], [, b]) => {
              const va = String(a[field] || "");
              const vb = String(b[field] || "");
              return dir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb);
            });
            return wrapDocs(sorted);
          },
        };
      },
      doc(id) {
        const docId = id || `${name}-${Object.keys(colStore).length + 1}`;
        return buildDocRef(colStore, docId, name);
      },
      async add(payload) {
        const docId = `${name}-${Object.keys(colStore).length + 1}`;
        colStore[docId] = structuredClone(payload);
        return { id: docId };
      },
    };
  }

  return {
    get _store() {
      return collections;
    },
    collection(name) {
      return makeCollectionApi(collections, name);
    },
    async runTransaction(fn) {
      // Clone full state; commit ONLY if callback succeeds without throwing
      const staged = structuredClone(collections);
      const tx = {
        async get(docRef) {
          if (docRef && docRef._queryFilter) {
            const { colName: qCol, field, op, target } = docRef._queryFilter;
            const matched = Object.entries(staged[qCol] || {}).filter(([, data]) => op === "==" && data[field] === target);
            const docs = matched.map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data) }));
            return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
          }
          const colName = docRef._colName || "attendance";
          const colObj = staged[colName] || {};
          if (colObj[docRef.id] !== undefined) {
            return {
              id: docRef.id,
              exists: true,
              data: () => structuredClone(colObj[docRef.id]),
            };
          }
          return { id: docRef.id, exists: false, data: () => undefined };
        },
        set(docRef, payload, options = {}) {
          const colName =
            docRef._colName ||
            (payload && payload.actorUid !== undefined ? "attendance_audit_logs" : "attendance");
          if (colName === "attendance_audit_logs" && failAuditCommit) {
            throw new Error("Simulated atomic audit write failure");
          }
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
      const res = await fn(tx);
      collections = staged;
      return res;
    },
  };
}

function createIsolatedCache() {
  const map = new Map();
  return {
    getCache: (k) => (map.has(k) ? map.get(k) : null),
    setCache: (k, v) => map.set(k, v),
    invalidateCache: (...keys) => {
      if (keys.length === 0) map.clear();
      else keys.forEach((k) => map.delete(k));
    },
    getCacheStats: () => ({}),
  };
}

function createMockAuth(tokensMap, allUsersList = []) {
  return {
    async verifyIdToken(token, checkRevoked) {
      if (!checkRevoked) throw new Error("checkRevoked must be true");
      if (!tokensMap[token]) {
        const err = new Error("Unauthorized");
        err.code = "auth/argument-error";
        throw err;
      }
      return tokensMap[token];
    },
    async listUsers() {
      return { users: allUsersList };
    },
  };
}

/**
 * Evaluates actual RctcetBackend/apps-script/SecurityAuth.gs inside a Node VM
 * with mocked Google Apps Script runtime globals (Utilities, PropertiesService, CacheService, LockService).
 */
function loadSecurityAuthGsHarness({ props = {}, clockMs = () => Date.now(), lockBusy = false } = {}) {
  const scriptProps = new Map(Object.entries(props));
  const scriptCache = new Map();
  let lockHeld = false;

  const sandbox = {
    Date: class extends Date {
      static now() {
        return clockMs();
      }
    },
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    isFinite,
    RegExp,
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      computeHmacSha256Signature(value, key) {
        const digest = crypto.createHmac("sha256", key).update(value, "utf8").digest();
        // Apps Script returns a signed byte array (-128..127)
        return Array.from(digest, (b) => (b > 127 ? b - 256 : b));
      },
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
          setProperty: (k, v) => scriptProps.set(k, String(v)),
          getKeys: () => Array.from(scriptProps.keys()),
          deleteProperty: (k) => scriptProps.delete(k),
        };
      },
    },
    CacheService: {
      getScriptCache() {
        return {
          get: (k) => (scriptCache.has(k) ? scriptCache.get(k) : null),
          put: (k, v) => scriptCache.set(k, String(v)),
          remove: (k) => scriptCache.delete(k),
        };
      },
    },
    LockService: {
      getScriptLock() {
        return {
          tryLock() {
            if (lockBusy || lockHeld) return false;
            lockHeld = true;
            return true;
          },
          releaseLock() {
            lockHeld = false;
          },
        };
      },
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput(txt) {
        return {
          _txt: txt,
          setMimeType() {
            return { body: JSON.parse(txt) };
          },
        };
      },
    },
  };

  const gsSource = fs.readFileSync(SECURITY_AUTH_GS_PATH, "utf8");
  vm.createContext(sandbox);
  vm.runInContext(gsSource, sandbox);

  return {
    sandbox,
    scriptCache,
    scriptProps,
    verify(e, secretProp, secretField) {
      return sandbox.verifySignedRequest_(e, secretProp, secretField);
    },
    doGet() {
      return sandbox.doGet();
    },
  };
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

describe("Phase 0.1 Containment Verification & Integration Suite", () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length) {
      await new Promise((r) => servers.pop().close(r));
    }
  });

  const testEnv = {
    NODE_ENV: "production",
    APPS_SCRIPT_EVENTS_URL: "https://apps.example.invalid/events",
    APPS_SCRIPT_MEMBERSHIP_URL: "https://apps.example.invalid/membership",
    APPS_SCRIPT_ATTENDANCE_URL: "https://apps.example.invalid/attendance",
    APPS_SCRIPT_ADMIN_KEY: "rotated-events-key-strong-32chars",
    APPS_SCRIPT_ATTENDANCE_SECRET: "rotated-attend-key-strong-32chars",
    APPS_SCRIPT_MEMBERSHIP_SECRET: "rotated-member-key-strong-32chars",
    APPS_SCRIPT_HMAC_SECRET: "rotated-shared-hmac-secret-32-chars",
  };

  it("Apps Script SecurityAuth.gs verifies Node canonical HMAC, rejects unsigned/tampered/expired/replayed even after CacheService eviction", async () => {
    let nowMs = Date.now();
    const gs = loadSecurityAuthGsHarness({
      props: {
        APPS_SCRIPT_HMAC_SECRET: testEnv.APPS_SCRIPT_HMAC_SECRET,
        APPS_SCRIPT_ADMIN_KEY: testEnv.APPS_SCRIPT_ADMIN_KEY,
        APPS_SCRIPT_ATTENDANCE_SECRET: testEnv.APPS_SCRIPT_ATTENDANCE_SECRET,
        APPS_SCRIPT_MEMBERSHIP_SECRET: testEnv.APPS_SCRIPT_MEMBERSHIP_SECRET,
      },
      clockMs: () => nowMs,
    });

    // Verify canonical serialization & byte[] hex conversion match
    const sampleA = { b: 2, nested: { z: true, a: "ok" }, a: 1 };
    const sampleB = { a: 1, nested: { a: "ok", z: true }, b: 2 };
    assert.equal(canonicalJsonStringify(sampleA), canonicalJsonStringify(sampleB));
    assert.equal(
      gs.sandbox.canonicalJsonStringify_(sampleA),
      canonicalJsonStringify(sampleB)
    );
    assert.equal(
      appsScriptBytesToHex([-128, -1, 0, 15, 127]),
      "80ff000f7f"
    );

    // doGet rejected via ContentService application-level error payload
    const getResp = gs.doGet().body;
    assert.equal(getResp.ok, false);
    assert.equal(getResp.status, "error");
    assert.equal(getResp.code, "METHOD_NOT_ALLOWED");

    // Capture real outbound requests across all 3 protected Apps Script integrations via postToAppsScript
    const capturedBodies = [];
    const mockFetch = async (_url, init) => {
      capturedBodies.push(init.body);
      return { ok: true, json: async () => ({ status: "success" }) };
    };

    // 1) Events integration
    await postToAppsScript({
      urlEnvName: "APPS_SCRIPT_EVENTS_URL",
      secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
      secretFieldName: "adminKey",
      payload: { action: "submit", id: "EVT-100", name: "Synthetic Registrant", pricing: { total: 250 } },
      env: testEnv,
      fetchImpl: mockFetch,
    });

    // 2) Attendance integration
    await postToAppsScript({
      urlEnvName: "APPS_SCRIPT_ATTENDANCE_URL",
      secretEnvName: "APPS_SCRIPT_ATTENDANCE_SECRET",
      secretFieldName: "pin",
      payload: { event: "Synthetic GBM", attendees: [{ name: "Member A" }] },
      env: testEnv,
      fetchImpl: mockFetch,
    });

    // 3) Membership integration
    await postToAppsScript({
      urlEnvName: "APPS_SCRIPT_MEMBERSHIP_URL",
      secretEnvName: "APPS_SCRIPT_MEMBERSHIP_SECRET",
      secretFieldName: "membershipSecret",
      payload: { firstName: "Member", lastName: "One", email: "m1@example.edu" },
      env: testEnv,
      fetchImpl: mockFetch,
    });

    assert.equal(
      gs.verify({ postData: { contents: capturedBodies[0] } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey").ok,
      true
    );
    assert.equal(
      gs.verify({ postData: { contents: capturedBodies[1] } }, "APPS_SCRIPT_ATTENDANCE_SECRET", "pin").ok,
      true
    );
    assert.equal(
      gs.verify({ postData: { contents: capturedBodies[2] } }, "APPS_SCRIPT_MEMBERSHIP_SECRET", "membershipSecret").ok,
      true
    );

    // Clear CacheService to prove durable PropertiesService store still blocks replay!
    gs.scriptCache.clear();
    const replayedAfterCacheEviction = gs.verify(
      { postData: { contents: capturedBodies[0] } },
      "APPS_SCRIPT_ADMIN_KEY",
      "adminKey"
    );
    assert.equal(replayedAfterCacheEviction.ok, false);
    assert.equal(replayedAfterCacheEviction.code, "REPLAY_DETECTED");

    // Unsigned request rejected
    const unsigned = JSON.stringify({ action: "toggleEvent", id: "EVT-1", adminKey: testEnv.APPS_SCRIPT_ADMIN_KEY });
    assert.equal(
      gs.verify({ postData: { contents: unsigned } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey").code,
      "MISSING_AUTH"
    );

    // Tampered request rejected
    const parsed = JSON.parse(capturedBodies[1]);
    parsed.attendees.push({ name: "Injected Attacker" });
    assert.equal(
      gs.verify({ postData: { contents: JSON.stringify(parsed) } }, "APPS_SCRIPT_ATTENDANCE_SECRET", "pin").code,
      "INVALID_SIGNATURE"
    );

    // Expired timestamp rejected (6 minutes later) + expired replay buckets pruned
    nowMs += 6 * 60 * 1000;
    assert.equal(
      gs.verify({ postData: { contents: capturedBodies[2] } }, "APPS_SCRIPT_MEMBERSHIP_SECRET", "membershipSecret").code,
      "EXPIRED_TIMESTAMP"
    );

    // Seed an expired bucket (> 6 mins old) + verify next valid signed call prunes it safely
    const staleBucketKey = `RCTCET_RB_${Math.floor(nowMs / 60000) - 10}`;
    gs.scriptProps.set(staleBucketKey, JSON.stringify({ oldnonce12345: 1 }));
    let freshBody = null;
    await postToAppsScript({
      urlEnvName: "APPS_SCRIPT_EVENTS_URL",
      secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
      secretFieldName: "adminKey",
      payload: { action: "pruneTest", ts: nowMs },
      env: testEnv,
      fetchImpl: async (_url, init) => {
        freshBody = init.body;
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });
    // Patch freshBody ts if postToAppsScript used real Date.now() vs nowMs -> align clock for test
    const realNow = Date.now();
    nowMs = realNow;
    gs.scriptProps.set(`RCTCET_RB_${Math.floor(realNow / 60000) - 10}`, JSON.stringify({ oldnonce12345: 1 }));
    assert.equal(gs.verify({ postData: { contents: freshBody } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey").ok, true);
    assert.equal(gs.scriptProps.has(`RCTCET_RB_${Math.floor(realNow / 60000) - 10}`), false, "Expired bucket must be pruned");

    // Lock contention fails closed (LOCK_BUSY)
    const busyGs = loadSecurityAuthGsHarness({
      props: {
        APPS_SCRIPT_HMAC_SECRET: testEnv.APPS_SCRIPT_HMAC_SECRET,
        APPS_SCRIPT_ADMIN_KEY: testEnv.APPS_SCRIPT_ADMIN_KEY,
      },
      lockBusy: true,
    });
    const busyRes = busyGs.verify({ postData: { contents: freshBody } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey");
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.code, "LOCK_BUSY");

    // Mandatory HMAC in production fails closed if APPS_SCRIPT_HMAC_SECRET is missing
    await assert.rejects(
      () =>
        postToAppsScript({
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "createEvent" },
          requireHmac: false, // Even if caller passes false, NODE_ENV=production MUST enforce HMAC
          env: { ...testEnv, APPS_SCRIPT_HMAC_SECRET: "" },
          fetchImpl: mockFetch,
        }),
      /APPS_SCRIPT_HMAC_SECRET/
    );
  });

  it("integrates real solo & team event registration, capacity checks, receipt handling, and member registration mass-assignment defense", async () => {
    const appsScriptPosts = [];
    const gs = loadSecurityAuthGsHarness({
      props: {
        APPS_SCRIPT_HMAC_SECRET: testEnv.APPS_SCRIPT_HMAC_SECRET,
        APPS_SCRIPT_ADMIN_KEY: testEnv.APPS_SCRIPT_ADMIN_KEY,
        APPS_SCRIPT_MEMBERSHIP_SECRET: testEnv.APPS_SCRIPT_MEMBERSHIP_SECRET,
      },
    });

    const db = createStatefulDb({
      events: {
        "EVT-OPEN": {
          eventName: "Tech Workshop",
          registrationLimit: 2,
          isActive: true,
          isTeamEvent: true,
          minTeamSize: 1,
          maxTeamSize: 3,
          nonMemberPrice: "150",
          enableMembershipUpgrade: true,
          membershipUpgradePrice: "500",
        },
      },
      registrations: {},
      membersWebRegi: {},
    });

    const cache = createIsolatedCache();
    const app = createApp({
      db,
      auth: createMockAuth({}),
      getCache: cache.getCache,
      setCache: cache.setCache,
      invalidateCache: cache.invalidateCache,
      getCacheStats: cache.getCacheStats,
      env: testEnv,
      fetchImpl: async (url, init) => {
        appsScriptPosts.push({ url, rawBody: init.body });
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });

    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Solo registration with matching server pricing & receipt URL
    const soloRes = await fetch(`${baseUrl}/api/events/EVT-OPEN/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Solo Synthetic",
        email: "solo@example.edu",
        phone: "9000000001",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/receipt-solo.png",
        totalAmount: 150,
      }),
    });
    assert.equal(soloRes.status, 200);
    const soloBody = await soloRes.json();
    assert.equal(soloBody.success, true);
    assert.equal(soloBody.registrationCount, 1);

    // 2. Team registration with team metadata & server-computed total (150 + 500 combo = 650)
    const teamRes = await fetch(`${baseUrl}/api/events/EVT-OPEN/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Team Captain",
        email: "captain@example.edu",
        phone: "9000000002",
        "Member 1 Name": "Teammate One",
        "Member 1 Phone": "9000000003",
        "Member 1 Membership Upgrade?": "Yes",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/receipt-team.png",
        totalAmount: 650,
      }),
    });
    assert.equal(teamRes.status, 200);
    const teamBody = await teamRes.json();
    assert.equal(teamBody.registrationCount, 2);

    // 3. Capacity enforcement (limit=2 -> 3rd registration rejected with FORM_FULL)
    const fullRes = await fetch(`${baseUrl}/api/events/EVT-OPEN/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Latecomer",
        email: "late@example.edu",
        phone: "9000000099",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/receipt-late.png",
      }),
    });
    assert.equal(fullRes.status, 200);
    assert.equal((await fullRes.json()).reason, "FORM_FULL");

    // Verify stored registrations contain zero injected privilege keys
    const storedRegs = Object.values(db._store.registrations);
    assert.equal(storedRegs.length, 2);
    for (const reg of storedRegs) {
      assert.equal(reg.uid, undefined);
      assert.equal(reg.roles, undefined);
      assert.equal(reg.position, undefined);
    }

    // 4. Valid member registration persists safely cleanly
    const memRegRes = await fetch(`${baseUrl}/api/members/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "New",
        lastName: "Joiner",
        email: "joiner@example.edu",
        phone: "9000000004",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/member-fee.png",
      }),
    });
    assert.equal(memRegRes.status, 200);
    const memDoc = Object.values(db._store.membersWebRegi)[0];
    assert.equal(memDoc.firstName, "New");
    assert.equal(memDoc.uid, undefined);
    assert.equal(memDoc.firebaseUid, undefined);
    assert.equal(memDoc.roles, undefined);
    assert.equal(memDoc.position, undefined);
    assert.equal(memDoc.disabled, undefined);

    await new Promise((r) => setTimeout(r, 30));
    // All 3 outbound Apps Script requests verify cleanly in SecurityAuth.gs!
    assert.equal(appsScriptPosts.length, 3);
    assert.equal(
      gs.verify({ postData: { contents: appsScriptPosts[0].rawBody } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey").ok,
      true
    );
    assert.equal(
      gs.verify({ postData: { contents: appsScriptPosts[1].rawBody } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey").ok,
      true
    );
    assert.equal(
      gs.verify({ postData: { contents: appsScriptPosts[2].rawBody } }, "APPS_SCRIPT_MEMBERSHIP_SECRET", "membershipSecret").ok,
      true
    );
  });

  it("enforces atomic attendance + audit log writes and rolls back cleanly on transaction failure", async () => {
    const baseData = {
      users: { "uid-saa": { position: "SAA", roles: ["SAA"] } },
      attendance: {},
      attendance_audit_logs: {},
    };
    const tokens = {
      "tok-saa": { uid: "uid-saa", email: "saa@example.edu", email_verified: true },
    };

    // Failing transaction test: simulate mid-transaction error on audit write
    let failSyncCount = 0;
    const failingDb = createStatefulDb(baseData, { failAuditCommit: true });
    const failingApp = createApp({
      db: failingDb,
      auth: createMockAuth(tokens),
      env: testEnv,
      fetchImpl: async () => {
        failSyncCount++;
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });
    const failSrv = await startServer(failingApp);
    servers.push(failSrv.server);

    const failRes = await fetch(`${failSrv.baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ event: "Atomic Event", attendees: [{ name: "Alice" }] }),
    });
    assert.equal(failRes.status, 500);
    // Neither attendance record nor audit record committed!
    assert.deepEqual(failingDb._store.attendance, {});
    assert.deepEqual(failingDb._store.attendance_audit_logs, {});
    assert.equal(failSyncCount, 0);

    // Successful transaction test: BOTH commit together with server actor/timestamp
    const okDb = createStatefulDb(baseData);
    const okApp = createApp({
      db: okDb,
      auth: createMockAuth(tokens),
      env: testEnv,
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success" }) }),
    });
    const okSrv = await startServer(okApp);
    servers.push(okSrv.server);

    const okRes = await fetch(`${okSrv.baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "Atomic Event",
        attendees: [{ name: "Alice" }],
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.ok(okBody.auditId);

    const attDoc = okDb._store.attendance["Atomic Event"];
    const auditDoc = okDb._store.attendance_audit_logs[okBody.auditId];
    assert.ok(attDoc && auditDoc);
    assert.equal(auditDoc.actorUid, "uid-saa");
    assert.equal(auditDoc.actorPosition, "SAA");
    assert.notEqual(auditDoc.markedAt, "1999-01-01T00:00:00.000Z");
    assert.equal(attDoc.auditLogs[0].auditDocId, okBody.auditId);
  });

  it("enforces SaaFine CRUD workflow, Role Manager protections, and complete Permission Regression Matrix with zero privilege escalation", async () => {
    const db = createStatefulDb({
      users: {
        "uid-president": { position: "PRESIDENT", roles: ["MASTER_ADMIN"], permissions: ["*"] },
        "uid-secretary": { position: "SECRETARY", roles: ["SECRETARY"] },
        "uid-joint": { position: "JOINT_SECRETARY", roles: ["JOINT_SECRETARY"] },
        "uid-vp": { position: "VICE_PRESIDENT", roles: ["VICE_PRESIDENT"] },
        "uid-saa": { position: "SAA", roles: ["SAA"] },
        "uid-cpf": { position: "CPF", roles: ["FINANCE"] },
        "uid-hrd": { position: "CP_HRD", roles: ["MEMBER"] },
        "uid-pr": { position: "PR_HEAD", roles: ["MEMBER"] },
        "uid-avd": { position: "AVENUE_DIRECTOR", roles: ["MEMBER"] },
        "uid-core": { position: "CORE", roles: ["MEMBER"] },
        // Simulated malicious arbitrary `permissions` field in Firestore user doc: MUST be ignored!
        "uid-gbm-forged": { position: "GBM", roles: ["MEMBER"], permissions: ["*"] },
      },
      saafine: {},
      finance: { "f-1": { title: "Expense", amount: 50, createdAt: "2026-12-01T00:00:00.000Z" } },
      events: {},
      members: {},
      ambassadorials: {},
    });

    const tokens = {
      "tok-president": { uid: "uid-president", email: "pres@example.edu", email_verified: true },
      "tok-secretary": { uid: "uid-secretary", email: "sec@example.edu", email_verified: true },
      "tok-joint": { uid: "uid-joint", email: "js@example.edu", email_verified: true },
      "tok-vp": { uid: "uid-vp", email: "vp@example.edu", email_verified: true },
      "tok-saa": { uid: "uid-saa", email: "saa@example.edu", email_verified: true },
      "tok-cpf": { uid: "uid-cpf", email: "cpf@example.edu", email_verified: true },
      "tok-hrd": { uid: "uid-hrd", email: "hrd@example.edu", email_verified: true },
      "tok-pr": { uid: "uid-pr", email: "pr@example.edu", email_verified: true },
      "tok-avd": { uid: "uid-avd", email: "avd@example.edu", email_verified: true },
      "tok-core": { uid: "uid-core", email: "core@example.edu", email_verified: true },
      "tok-gbm-forged": { uid: "uid-gbm-forged", email: "gbm@example.edu", email_verified: true },
    };

    const cache = createIsolatedCache();
    const app = createApp({
      db,
      auth: createMockAuth(tokens, []),
      getCache: cache.getCache,
      setCache: cache.setCache,
      invalidateCache: cache.invalidateCache,
      getCacheStats: cache.getCacheStats,
      env: testEnv,
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success" }) }),
    });

    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Authorized SaaFine workflow + allowlisted update
    const addFineRes = await fetch(`${baseUrl}/addSaaFine`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "FINE-101",
        name: "Synthetic Member",
        reason: "Late arrival",
        baseAmount: 50,
        surcharge: 25,
        paymentDeadline: "2026-12-10",
      }),
    });
    assert.equal(addFineRes.status, 200);

    const getFineRes = await fetch(`${baseUrl}/getSaaFine`, {
      headers: { Authorization: "Bearer tok-saa" },
    });
    assert.equal(getFineRes.status, 200);
    const fines = await getFineRes.json();
    assert.equal(fines.length, 1);

    const updRes = await fetch(`${baseUrl}/updateSaaFine/FINE-101`, {
      method: "PUT",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "PAID", totalPaid: 75 }),
    });
    assert.equal(updRes.status, 200);
    assert.equal(db._store.saafine["FINE-101"].status, "PAID");

    // 2. Role Manager authorization & input validation
    for (const nonPres of ["tok-secretary", "tok-saa", "tok-cpf", "tok-gbm-forged", "tok-avd"]) {
      const r = await fetch(`${baseUrl}/api/admin/assign-position`, {
        method: "POST",
        headers: { Authorization: `Bearer ${nonPres}`, "Content-Type": "application/json" },
        body: JSON.stringify({ targetUid: "uid-gbm-forged", newPosition: "PRESIDENT", roles: ["MASTER_ADMIN"] }),
      });
      assert.equal(r.status, 403);
    }

    const badPosRes = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-president", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-gbm-forged", newPosition: "SUPER_ROOT", roles: ["MASTER_ADMIN"] }),
    });
    assert.equal(badPosRes.status, 400);

    const badRoleRes = await fetch(`${baseUrl}/api/admin/assign-position`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-president", "Content-Type": "application/json" },
      body: JSON.stringify({ targetUid: "uid-gbm-forged", newPosition: "SAA", roles: ["ARBITRARY_ROLE"] }),
    });
    assert.equal(badRoleRes.status, 400);

    // 3. Exhaustive HTTP Permission Regression Matrix across positions (zero expansion, forged permissions ignored)
    const expectedDirectoryAllowed = new Set(["tok-president", "tok-secretary", "tok-joint", "tok-vp", "tok-saa", "tok-hrd"]);
    const expectedSaaAllowed = new Set(["tok-president", "tok-saa"]);
    const expectedFinanceAllowed = new Set(["tok-president", "tok-cpf"]);
    const expectedCacheAllowed = new Set(["tok-president", "tok-secretary", "tok-joint", "tok-vp"]);

    for (const tok of Object.keys(tokens)) {
      const dirRes = await fetch(`${baseUrl}/api/attendance/members`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(dirRes.status, expectedDirectoryAllowed.has(tok) ? 200 : 403, `dir mismatch for ${tok}`);

      const saaRes = await fetch(`${baseUrl}/getSaaFine`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(saaRes.status, expectedSaaAllowed.has(tok) ? 200 : 403, `saa mismatch for ${tok}`);

      const finRes = await fetch(`${baseUrl}/getFinanceLedger`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(finRes.status, expectedFinanceAllowed.has(tok) ? 200 : 403, `finance mismatch for ${tok}`);

      const statsRes = await fetch(`${baseUrl}/api/admin/cache/stats`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(statsRes.status, expectedCacheAllowed.has(tok) ? 200 : 403, `cache mismatch for ${tok}`);
    }

    // Check matrix helpers match Contact & HRD strict scoping
    assert.equal(hasPermission({ position: "CP_HRD", roles: ["MEMBER"] }, PERMISSIONS.CONTACT_READ), false);
    assert.equal(hasPermission({ position: "JOINT_SECRETARY", roles: ["JOINT_SECRETARY"] }, PERMISSIONS.HRD_READ), false);
    assert.equal(hasPermission({ position: "AVENUE_DIRECTOR", roles: ["MEMBER"] }, PERMISSIONS.SAA_FINES_READ), false);
    assert.ok(ALLOWED_POSITIONS.includes("CORE"));
  });

  it("verifies ContactUs and EventsDrive no longer use unauthenticated public gviz/tq endpoints", async () => {
    const contactSrc = fs.readFileSync(path.resolve(__dirname, "../SRC/ContactUs.js"), "utf8");
    const driveSrc = fs.readFileSync(path.resolve(__dirname, "../SRC/EventsDrive.js"), "utf8");
    assert.equal(/docs\.google\.com\/spreadsheets/.test(contactSrc), false, "ContactUs.js must not query Google Sheets URLs directly");
    assert.equal(/docs\.google\.com\/spreadsheets/.test(driveSrc), false, "EventsDrive.js must not query Google Sheets URLs directly");
    assert.equal(typeof readContactUs, "function");
    assert.equal(typeof readEventsDrive, "function");
  });
});
