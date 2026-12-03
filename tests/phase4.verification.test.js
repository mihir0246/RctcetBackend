import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createApp } from "../server.js";
import { buildSignedAppsScriptPayload } from "../SRC/appsScriptClient.js";

function createTransactionalMockDb(initialCollections = {}, { failAfterCommitTxOnce = false } = {}) {
  let collections = structuredClone(initialCollections);
  let txChain = Promise.resolve();
  let crashHookUsed = false;

  function buildDocRef(docId, colName) {
    return {
      _colName: colName,
      id: docId,
      async get() {
        const colStore = collections[colName] || {};
        const d = colStore[docId];
        return { id: docId, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
      },
      async set(payload, options = {}) {
        if (!collections[colName]) collections[colName] = {};
        const colStore = collections[colName];
        if (options.merge && colStore[docId]) {
          colStore[docId] = { ...colStore[docId], ...structuredClone(payload) };
        } else {
          colStore[docId] = structuredClone(payload);
        }
      },
      async update(payload) {
        if (!collections[colName] || collections[colName][docId] === undefined) throw new Error("Not found");
        collections[colName][docId] = { ...collections[colName][docId], ...structuredClone(payload) };
      },
      async delete() {
        if (collections[colName]) delete collections[colName][docId];
      },
    };
  }

  return {
    get _store() {
      return collections;
    },
    collection(name) {
      if (!collections[name]) collections[name] = {};
      const wrap = (entries) => {
        const docs = entries.map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data) }));
        return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
      };
      return {
        async get() {
          return wrap(Object.entries(collections[name] || {}));
        },
        where(field, op, target) {
          return {
            _queryFilter: { colName: name, field, op, target },
            async get() {
              return wrap(Object.entries(collections[name] || {}).filter(([, d]) => op === "==" && d[field] === target));
            },
          };
        },
        orderBy() {
          return this;
        },
        doc(id) {
          const colStore = collections[name] || {};
          const docId = id || `${name}-${Object.keys(colStore).length + 1}`;
          return buildDocRef(docId, name);
        },
        async add(payload) {
          if (!collections[name]) collections[name] = {};
          const docId = `${name}-${Object.keys(collections[name]).length + 1}`;
          collections[name][docId] = structuredClone(payload);
          return { id: docId };
        },
      };
    },
    runTransaction(fn) {
      const next = txChain.then(async () => {
        const staged = structuredClone(collections);
        const tx = {
          async get(docRef) {
            await new Promise((r) => setTimeout(r, 3));
            if (docRef && docRef._queryFilter) {
              const { colName: qCol, field, op, target } = docRef._queryFilter;
              const matched = Object.entries(staged[qCol] || {}).filter(([, d]) => op === "==" && d[field] === target);
              const docs = matched.map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data) }));
              return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
            }
            const col = staged[docRef._colName] || {};
            const d = col[docRef.id];
            return { id: docRef.id, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
          },
          set(docRef, payload, options = {}) {
            const colName = docRef._colName;
            if (!staged[colName]) staged[colName] = {};
            if (options.merge && staged[colName][docRef.id]) {
              staged[colName][docRef.id] = { ...staged[colName][docRef.id], ...structuredClone(payload) };
            } else {
              staged[colName][docRef.id] = structuredClone(payload);
            }
          },
        };
        const out = await fn(tx);
        collections = staged;
        if (failAfterCommitTxOnce && !crashHookUsed) {
          crashHookUsed = true;
        }
        return out;
      });
      txChain = next.catch(() => {});
      return next;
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

function createMockAuth(tokensMap) {
  return {
    async verifyIdToken(token, checkRevoked) {
      if (!checkRevoked || !tokensMap[token]) throw new Error("Unauthorized");
      return tokensMap[token];
    },
  };
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function buildPhase4Fixture({ initialDb = {}, fetchImpl } = {}) {
  const defaultCollections = {
    users: {
      "uid-sec": { email: "sec@example.edu", position: "SECRETARY", roles: ["SECRETARY"], disabled: false },
      "uid-saa": { email: "saa@example.edu", position: "SAA", roles: ["SAA"], disabled: false },
      "uid-mem": { email: "mem@example.edu", position: "MEMBER", roles: [], disabled: false },
    },
    events: {
      "EVT-LEGACY": {
        eventId: "EVT-LEGACY",
        eventName: "Legacy Event Without Counter",
        date: "2027-03-01",
        isActive: true,
        registrationLimit: 4,
        price: "Free",
        externalAllowed: true,
        // Deliberately omit registrationCount to trigger legacy fallback query inside tx
      },
      "EVT-OPEN": {
        eventId: "EVT-OPEN",
        eventName: "Approved Cloud Test Event",
        date: "2027-03-05",
        isActive: true,
        registrationLimit: 50,
        registrationCount: 0,
        memberPrice: "100",
        nonMemberPrice: "100",
        otherCollegePrice: "100",
        externalAllowed: true,
      },
    },
    registrations: {
      "reg-old-1": { eventId: "EVT-LEGACY", email: "old1@example.edu", name: "Old One" },
      "reg-old-2": { eventId: "EVT-LEGACY", email: "old2@example.edu", name: "Old Two" },
    },
    members: {
      "mem-1": { "First Name": "Alice", "Last Name": "Synth", Email: "alice@example.edu" },
    },
    membersWebRegi: {},
    attendance: {},
    attendance_audit_logs: {},
    sync_outbox: {},
    ...initialDb,
  };

  const db = createTransactionalMockDb(defaultCollections);
  const auth = createMockAuth({
    "tok-sec": { uid: "uid-sec", email: "sec@example.edu" },
    "tok-saa": { uid: "uid-saa", email: "saa@example.edu" },
    "tok-mem": { uid: "uid-mem", email: "mem@example.edu" },
  });

  const env = {
    NODE_ENV: "test",
    CORS_ORIGINS: "https://www.rc.tcetmumbai.in",
    APPS_SCRIPT_EVENTS_URL: "https://script.google.com/macros/s/test-events/exec",
    APPS_SCRIPT_MEMBERSHIP_URL: "https://script.google.com/macros/s/test-mem/exec",
    APPS_SCRIPT_ATTENDANCE_URL: "https://script.google.com/macros/s/test-att/exec",
    APPS_SCRIPT_ADMIN_KEY: "test-admin-key-rot",
    APPS_SCRIPT_MEMBERSHIP_SECRET: "test-mem-secret-rot",
    APPS_SCRIPT_ATTENDANCE_SECRET: "test-att-secret-rot",
    APPS_SCRIPT_HMAC_SECRET: "phase4-hmac-secret-32-chars-minimum",
    CLOUDINARY_CLOUD_NAMES: "dtc2xaeaf,rctcet",
  };

  const cache = createIsolatedCache();
  const app = createApp({
    db,
    auth,
    env,
    fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ status: "success" }) })),
    ...cache,
  });

  return { app, db, env };
}

describe("Phase 4 Final Security Gap Verification Suite", () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length) {
      await new Promise((r) => servers.pop().close(r));
    }
  });

  it("initializes legacy event registrationCount transactionally without overbooking under concurrency", async () => {
    const { app, db } = buildPhase4Fixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // EVT-LEGACY starts with limit=4, no registrationCount field, and 2 existing registration docs -> max 2 slots remain
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(`${baseUrl}/api/events/EVT-LEGACY/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `Legacy Racer ${idx}`,
            email: `legacy${idx}@example.edu`,
            phone: `980000001${idx}`,
          }),
        }).then((r) => r.json())
      )
    );

    const accepted = results.filter((r) => r.success === true);
    const fullRejected = results.filter((r) => r.reason === "FORM_FULL");

    assert.equal(accepted.length, 2, "Only 2 remaining seats must be granted concurrently");
    assert.equal(fullRejected.length, 6, "Remaining 6 requests must receive FORM_FULL");
    assert.equal(db._store.events["EVT-LEGACY"].registrationCount, 4);
    assert.equal(Object.keys(db._store.registrations).length, 4);
  });

  it("stages PENDING_SYNC outbox inside atomic transaction and locks concurrent /retry calls (409)", async () => {
    let outboundCalls = 0;
    let seenOperationIds = [];

    const { app, db } = buildPhase4Fixture({
      fetchImpl: async (_url, init) => {
        outboundCalls++;
        const parsed = JSON.parse(init.body);
        if (parsed._operationId) seenOperationIds.push(parsed._operationId);
        // Simulate upstream delay so concurrent retry attempts overlap cleanly
        await new Promise((r) => setTimeout(r, 40));
        if (outboundCalls <= 2) {
          return { ok: false, status: 503, json: async () => ({ status: "error", error: "Upstream unavailable" }) };
        }
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });

    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    const regRes = await fetch(`${baseUrl}/api/events/EVT-OPEN/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Outbox User",
        email: "outbox@example.edu",
        phone: "9811111111",
        receiptUrl: "https://res.cloudinary.com/rctcet/image/upload/v1/receipt.png",
        totalAmount: 100,
      }),
    });
    assert.equal(regRes.status, 200);

    // Wait for bounded background attempts (2 failures) to settle FAILED_SYNC
    await new Promise((r) => setTimeout(r, 180));
    const entries = Object.values(db._store.sync_outbox);
    assert.equal(entries.length, 1);
    const outboxRecord = entries[0];
    assert.equal(outboxRecord.status, "FAILED_SYNC");
    assert.equal(outboxRecord.reconciled, false);
    assert.equal(outboxRecord.payload._operationId, outboxRecord.outboxId);

    // RBAC check on sync endpoints
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/sync/failures`, { headers: { Authorization: "Bearer tok-mem" } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/sync/${outboxRecord.outboxId}/retry`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-saa" },
      })).status,
      403
    );

    // Concurrent retry race: 3 simultaneous retries -> strictly 1 upstream call succeeds (200), 2 get 409
    const callsBeforeRetry = outboundCalls;
    const retryResponses = await Promise.all([
      fetch(`${baseUrl}/api/admin/sync/${outboxRecord.outboxId}/retry`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-sec" },
      }),
      fetch(`${baseUrl}/api/admin/sync/${outboxRecord.outboxId}/retry`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-sec" },
      }),
      fetch(`${baseUrl}/api/admin/sync/${outboxRecord.outboxId}/retry`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-sec" },
      }),
    ]);

    const statuses = retryResponses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409, 409], "Concurrent retries must execute once (200) and conflict-reject duplicates (409)");
    assert.equal(outboundCalls - callsBeforeRetry, 1, "Upstream Apps Script must receive strictly 1 retry delivery");
    assert.equal(seenOperationIds.every((id) => id === outboxRecord.outboxId), true, "Deterministic _operationId preserved across attempts");
    assert.equal(db._store.sync_outbox[outboxRecord.outboxId].status, "RECONCILED");
    assert.equal(db._store.sync_outbox[outboxRecord.outboxId].reconciled, true);

    // Crash recovery verification: orphan PENDING_SYNC record left after tx commit is listed & reconcilable
    const crashOutboxId = "sync_event_registration_crashed_tx";
    db._store.sync_outbox[crashOutboxId] = {
      outboxId: crashOutboxId,
      operationType: "event_registration",
      entityId: "reg-crashed-1",
      urlEnvName: "APPS_SCRIPT_EVENTS_URL",
      secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
      secretFieldName: "adminKey",
      payload: { action: "submit", _operationId: crashOutboxId, email: "crash@example.edu" },
      status: "PENDING_SYNC",
      reconciled: false,
      attempts: 0,
    };
    const crashListRes = await fetch(`${baseUrl}/api/admin/sync/failures`, {
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(crashListRes.status, 200);
    const { failures: crashFailures } = await crashListRes.json();
    assert.equal(crashFailures.some((f) => f.outboxId === crashOutboxId), true);
    const crashRetry = await fetch(`${baseUrl}/api/admin/sync/${crashOutboxId}/retry`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(crashRetry.status, 200);
    assert.equal(db._store.sync_outbox[crashOutboxId].status, "RECONCILED");
  });

  it("enforces Cloudinary cloud ownership and blocks proxy fetch / query tampering / unauthorized clouds", async () => {
    const { app } = buildPhase4Fixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    const maliciousUrls = [
      "https://res.cloudinary.com/demo/image/upload/v1/other-tenant.png",
      "https://res.cloudinary.com/attacker-cloud/raw/upload/payload.pdf",
      "https://res.cloudinary.com/dtc2xaeaf/image/fetch/https://169.254.169.254/meta",
      "https://res.cloudinary.com/dtc2xaeaf/image/upload/v1/receipt.png?redirect=evil",
      "https://res.cloudinary.com/dtc2xaeaf/video/upload/v1/clip.mp4",
    ];

    for (const badUrl of maliciousUrls) {
      const res = await fetch(`${baseUrl}/api/members/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Tenant",
          lastName: "Check",
          email: `check_${Math.random().toString(36).slice(2)}@example.edu`,
          phone: "9822222222",
          receiptUrl: badUrl,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 rejection for ${badUrl}`);
    }

    const validRes = await fetch(`${baseUrl}/api/members/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "Valid",
        lastName: "Cloud",
        email: "validcloud@example.edu",
        phone: "9822222223",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/v1700000/member-receipt.jpg",
      }),
    });
    assert.equal(validRes.status, 200);
  });

  it("deduplicates Apps Script business operations by _operationId across lost-response fresh-nonce retries in SecurityAuth.gs", () => {
    const gsPath = path.resolve("apps-script/SecurityAuth.gs");
    const gsCode = fs.readFileSync(gsPath, "utf8");

    const scriptProps = new Map([
      ["APPS_SCRIPT_HMAC_SECRET", "phase4-hmac-secret-32-chars-minimum"],
      ["APPS_SCRIPT_ADMIN_KEY", "test-admin-key-rot"],
    ]);
    const cacheMap = new Map();

    const sandbox = {
      Object,
      Array,
      String,
      Number,
      Boolean,
      Date,
      Math,
      JSON,
      isFinite,
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
          setProperty: (k, v) => scriptProps.set(k, String(v)),
          deleteProperty: (k) => scriptProps.delete(k),
          getKeys: () => Array.from(scriptProps.keys()),
        }),
      },
      CacheService: {
        getScriptCache: () => ({
          get: (k) => (cacheMap.has(k) ? cacheMap.get(k) : null),
          put: (k, v) => cacheMap.set(k, v),
        }),
      },
      LockService: {
        getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
      },
      Utilities: {
        Charset: { UTF_8: "UTF_8" },
        computeHmacSha256Signature: (input, secret) =>
          Array.from(crypto.createHmac("sha256", secret).update(input, "utf8").digest()),
      },
      ContentService: {
        MimeType: { JSON: "application/json" },
        createTextOutput: (txt) => ({ _text: txt, setMimeType: () => ({ _text: txt }) }),
      },
    };

    vm.createContext(sandbox);
    vm.runInContext(gsCode, sandbox);

    const sharedOpId = "sync_event_registration_abc1234567";
    const body1 = buildSignedAppsScriptPayload(
      {
        action: "submit",
        adminKey: "test-admin-key-rot",
        _operationId: sharedOpId,
        email: "dup@example.edu",
      },
      { hmacSecret: "phase4-hmac-secret-32-chars-minimum" }
    );
    const body2 = buildSignedAppsScriptPayload(
      {
        action: "submit",
        adminKey: "test-admin-key-rot",
        _operationId: sharedOpId,
        email: "dup@example.edu",
      },
      { hmacSecret: "phase4-hmac-secret-32-chars-minimum" }
    );

    const auth1 = sandbox.verifySignedRequest_({ postData: { contents: JSON.stringify(body1) } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey");
    assert.equal(auth1.ok, true);
    const idem1 = sandbox.claimBusinessOperation_(auth1.payload._operationId);
    assert.equal(idem1.ok, true);
    assert.equal(idem1.duplicate, false);

    // Retry with fresh nonce passes signature/replay checks, then is cleanly deduplicated by _operationId
    const auth2 = sandbox.verifySignedRequest_({ postData: { contents: JSON.stringify(body2) } }, "APPS_SCRIPT_ADMIN_KEY", "adminKey");
    assert.equal(auth2.ok, true);
    const idem2 = sandbox.claimBusinessOperation_(auth2.payload._operationId);
    assert.equal(idem2.ok, true);
    assert.equal(idem2.duplicate, true);
  });
});
