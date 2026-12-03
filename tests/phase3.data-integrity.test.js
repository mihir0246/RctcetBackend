import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server.js";

/**
 * Transactional in-memory Firestore double with mutex-serialized async transactions
 * to realistically test concurrent race conditions (overbooking & duplicate SaaFine payments).
 */
function createTransactionalMockDb(initialCollections = {}) {
  let collections = structuredClone(initialCollections);
  let txChain = Promise.resolve();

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
            // Async tick simulates Firestore network read latency inside optimistic tx
            await new Promise((r) => setTimeout(r, 2));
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

describe("Phase 3 Data & Business Logic Security Suite", () => {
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

  function buildFixture({ fetchImpl } = {}) {
    const pastDeadline = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    const db = createTransactionalMockDb({
      users: {
        "uid-sec": { position: "SECRETARY", roles: ["SECRETARY"] },
        "uid-saa": { position: "SAA", roles: ["SAA"] },
        "uid-cpf": { position: "CPF", roles: ["FINANCE"] },
      },
      events: {
        "EVT-CONCURRENT": {
          eventName: "Capacity Race Summit",
          isActive: true,
          registrationLimit: 3,
          externalAllowed: true,
          memberPrice: "Free",
          nonMemberPrice: "Free",
          isTeamEvent: false,
        },
        "EVT-PRICED": {
          eventName: "Flagship Gala",
          isActive: true,
          registrationLimit: 50,
          externalAllowed: true,
          memberPrice: "100",
          nonMemberPrice: "200",
          otherCollegePrice: "250",
          isTeamEvent: true,
          minTeamSize: 2,
          maxTeamSize: 3,
          bulkTeamPrice: "500",
          enableMembershipUpgrade: true,
          membershipUpgradePrice: "450",
          formFields: [
            { label: "T-Shirt Size", type: "dropdown", required: true },
            { label: "Portfolio PDF", type: "file", required: false },
          ],
        },
        "EVT-TCET-ONLY": {
          eventName: "TCET Internal Only",
          isActive: true,
          externalAllowed: false,
          memberPrice: "Free",
          nonMemberPrice: "Free",
        },
        "EVT-EXPIRED": {
          eventName: "Expired Registration Event",
          isActive: true,
          registrationDeadline: "2020-01-01",
        },
      },
      registrations: {},
      registration_dedup: {},
      membersWebRegi: {},
      member_dedup: {},
      saafine: {
        "FINE-LATE": {
          id: "FINE-LATE",
          name: "Overdue Member",
          mail: "overdue@example.edu",
          reason: "Missed meeting",
          baseAmount: 50,
          surcharge: 25,
          paymentDeadline: pastDeadline,
          status: "UNPAID",
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      },
      attendance: {},
      attendance_audit_logs: {},
      members: {
        "m-1": { "First Name": "Alice", "Last Name": "Synth", Email: "alice@example.edu" },
      },
      sync_outbox: {},
      idempotency_keys: {},
    });

    const tokens = {
      "tok-sec": { uid: "uid-sec", email: "sec@example.edu", email_verified: true },
      "tok-saa": { uid: "uid-saa", email: "saa@example.edu", email_verified: true },
      "tok-cpf": { uid: "uid-cpf", email: "cpf@example.edu", email_verified: true },
    };

    const cache = createIsolatedCache();
    const app = createApp({
      db,
      auth: createMockAuth(tokens),
      env,
      fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ status: "success" }) })),
      getCache: cache.getCache,
      setCache: cache.setCache,
      invalidateCache: cache.invalidateCache,
      getCacheStats: cache.getCacheStats,
    });

    return { app, db };
  }

  it("rejects unexpected mass-assignment fields and invalid inputs across strict Zod endpoints", async () => {
    const { app } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Attendance rejects extra `pin` / `markedBy` fields and intra-batch duplicate attendees
    const extraAttendance = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        pin: "legacy-pin",
        event: "Weekly Meet",
        attendees: [{ name: "Alice Synth" }],
      }),
    });
    assert.equal(extraAttendance.status, 400);

    const dupBatchAttendance = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "Weekly Meet",
        attendees: [
          { name: "Alice Synth", email: "alice@example.edu" },
          { name: "Alice Synth", email: "ALICE@example.edu" },
        ],
      }),
    });
    assert.equal(dupBatchAttendance.status, 400);

    // 2. Member registration rejects injected privilege/UID keys & untrusted receipt URLs
    const evilMemReg = await fetch(`${baseUrl}/api/members/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "Evil",
        email: "evil@example.edu",
        phone: "9990001111",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/r.png",
        uid: "uid-sec",
        roles: ["MASTER_ADMIN"],
      }),
    });
    assert.equal(evilMemReg.status, 400);

    const badReceiptUrl = await fetch(`${baseUrl}/api/members/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "SSRF",
        email: "ssrf@example.edu",
        phone: "9990001112",
        receiptUrl: "https://evil.example.com/payload.svg",
      }),
    });
    assert.equal(badReceiptUrl.status, 400);

    // 3. SaaFine create/update & Finance & Event schemas reject negative numbers / unexpected fields / SSRF images
    assert.equal(
      (await fetch(`${baseUrl}/addSaaFine`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Test", baseAmount: -10, paymentDeadline: "2026-12-20", reason: "Late", extra: true }),
      })).status,
      400
    );

    assert.equal(
      (await fetch(`${baseUrl}/addFinanceEntry`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-cpf", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Expense", amount: 0 }),
      })).status,
      400
    );

    assert.equal(
      (await fetch(`${baseUrl}/api/admin/events`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-sec", "Content-Type": "application/json" },
        body: JSON.stringify({
          eventName: "Bad Team Range",
          date: "2027-01-01",
          minTeamSize: 5,
          maxTeamSize: 2,
          eventImage: "https://evil.example.org/xss.svg",
        }),
      })).status,
      400
    );
  });

  it("enforces server pricing, eligibility, deadlines, custom field allowlists & receipt validation on event registration", async () => {
    const { app } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Expired deadline rejected
    const expiredRes = await fetch(`${baseUrl}/api/events/EVT-EXPIRED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Late", email: "late@example.edu", phone: "9000000001" }),
    });
    assert.equal(expiredRes.status, 400);
    assert.equal((await expiredRes.json()).reason, "DEADLINE_PASSED");

    // External denied when externalAllowed === false
    const extRes = await fetch(`${baseUrl}/api/events/EVT-TCET-ONLY/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Outsider", email: "out@example.edu", phone: "9000000001", isFromTcet: "No" }),
    });
    assert.equal(extRes.status, 400);

    // Unexpected extra field / missing required custom field / below minTeamSize rejected
    const missingCustom = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Solo Priced",
        email: "priced@example.edu",
        phone: "9000000001",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/p.png",
      }),
    });
    assert.equal(missingCustom.status, 400);

    // Client pricing tampering (bulkTeamPrice should be 500 for 3 non-members, client tries totalAmount: 10)
    const tamperedPrice = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Leader",
        email: "team@example.edu",
        phone: "9000000001",
        isMember: "No",
        "Member 1 Name": "M1",
        "Member 1 Phone": "9000000002",
        "Member 1 Rotaractor?": "Non-Rotaractor",
        "Member 2 Name": "M2",
        "Member 2 Phone": "9000000003",
        "Member 2 Rotaractor?": "Non-Rotaractor",
        "T-Shirt Size": "L",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/team.png",
        totalAmount: 10,
      }),
    });
    assert.equal(tamperedPrice.status, 400);

    // Legitimate bulk team submission succeeds with server-computed 500
    const validTeam = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "team-gala-001" },
      body: JSON.stringify({
        name: "Leader",
        email: "team@example.edu",
        phone: "9000000001",
        isMember: "No",
        "Member 1 Name": "M1",
        "Member 1 Phone": "9000000002",
        "Member 1 Rotaractor?": "Non-Rotaractor",
        "Member 2 Name": "M2",
        "Member 2 Phone": "9000000003",
        "Member 2 Rotaractor?": "Non-Rotaractor",
        "T-Shirt Size": "L",
        "Portfolio PDF": "https://res.cloudinary.com/dtc2xaeaf/raw/upload/cv.pdf",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/team.png",
      }),
    });
    assert.equal(validTeam.status, 200);
    const body = await validTeam.json();
    assert.equal(body.computedAmount, 500);
    assert.match(body.pricingBreakdown, /Bulk Discount/);
  });

  it("prevents concurrent overbooking, enforces duplicate & idempotency protection", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Fire 10 simultaneous registrations for an event with capacity limit = 3
    const attempts = Array.from({ length: 10 }, (_, idx) =>
      fetch(`${baseUrl}/api/events/EVT-CONCURRENT/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `Racer ${idx}`,
          email: `racer${idx}@example.edu`,
          phone: `900000010${idx}`,
        }),
      }).then((r) => r.json())
    );

    const results = await Promise.all(attempts);
    const successes = results.filter((r) => r.success === true);
    const fullRejections = results.filter((r) => r.reason === "FORM_FULL");

    assert.equal(successes.length, 3, "Strictly max 3 registrations allowed concurrently");
    assert.equal(fullRejections.length, 7, "Remaining 7 must receive FORM_FULL");
    assert.equal(Object.keys(db._store.registrations).length, 3);
    assert.equal(db._store.events["EVT-CONCURRENT"].registrationCount, 3);

    // Duplicate email rejected with 409; idempotent retry with same Idempotency-Key succeeds safely without extra record
    const dupRes = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "solo-idem-01" },
      body: JSON.stringify({
        name: "Idem User",
        email: "idem@example.edu",
        phone: "9000000011",
        isMember: "Yes",
        "Member 1 Name": "Companion",
        "Member 1 Phone": "9000000012",
        "Member 1 Rotaractor?": "Yes",
        "T-Shirt Size": "M",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/idem.png",
      }),
    });
    assert.equal(dupRes.status, 200);
    const firstId = (await dupRes.json()).registrationId;

    // Replay same Idempotency-Key -> returns identical registrationId without throwing 409 duplicate email
    const replayRes = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "solo-idem-01" },
      body: JSON.stringify({
        name: "Idem User",
        email: "idem@example.edu",
        phone: "9000000011",
        isMember: "Yes",
        "Member 1 Name": "Companion",
        "Member 1 Phone": "9000000012",
        "Member 1 Rotaractor?": "Yes",
        "T-Shirt Size": "M",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/idem.png",
      }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal((await replayRes.json()).registrationId, firstId);

    // Different Idempotency-Key (or none) with same email -> 409 DUPLICATE_REGISTRATION
    const secondRegSameEmail = await fetch(`${baseUrl}/api/events/EVT-PRICED/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "solo-idem-02" },
      body: JSON.stringify({
        name: "Idem User",
        email: "IDEM@example.edu",
        phone: "9000000011",
        isMember: "Yes",
        "Member 1 Name": "Companion",
        "Member 1 Phone": "9000000012",
        "Member 1 Rotaractor?": "Yes",
        "T-Shirt Size": "M",
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/idem.png",
      }),
    });
    assert.equal(secondRegSameEmail.status, 409);
  });

  it("enforces atomic SaaFine overdue calculation and prevents concurrent double payment", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Surcharge tampering (baseAmount=50 + 2 weeks * 25 = 100 due; client tries totalPaid=50) -> 400
    const underpay = await fetch(`${baseUrl}/api/admin/saafine/FINE-LATE/pay`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({ totalPaid: 50 }),
    });
    assert.equal(underpay.status, 400);

    // Fire 5 concurrent valid payment requests -> strictly 1 succeeds (200), 4 conflict (409)
    const payCalls = Array.from({ length: 5 }, () =>
      fetch(`${baseUrl}/api/admin/saafine/FINE-LATE/pay`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
        body: JSON.stringify({ totalPaid: 100 }),
      })
    );
    const responses = await Promise.all(payCalls);
    const statuses = responses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409, 409, 409, 409]);
    assert.equal(db._store.saafine["FINE-LATE"].totalPaid, 100);
    assert.equal(db._store.saafine["FINE-LATE"].status, "PAID");
  });

  it("prevents duplicate attendance records and reconciles Apps Script sync failures via durable sync_outbox", async () => {
    let shouldFailSync = true;
    let syncAttempts = 0;

    const { app, db } = buildFixture({
      fetchImpl: async () => {
        syncAttempts++;
        if (shouldFailSync) {
          return { ok: false, status: 503, json: async () => ({ status: "error", error: "Upstream Apps Script busy" }) };
        }
        return { ok: true, json: async () => ({ status: "success" }) };
      },
    });

    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Mark attendance with Idempotency-Key while Apps Script upstream fails
    const att1 = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-saa",
        "Content-Type": "application/json",
        "Idempotency-Key": "att-meet-1",
      },
      body: JSON.stringify({
        event: "Weekly Meet",
        attendees: [{ name: "Alice Synth", email: "alice@example.edu" }],
      }),
    });
    assert.equal(att1.status, 200);
    assert.equal(db._store.attendance["Weekly Meet"].attendees[0].verifiedDirectoryMember, true);

    // Wait for bounded background retries (maxAttempts=2) + outbox persistence
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(syncAttempts, 2, "Bounded retry must attempt twice before writing outbox");

    // Replaying same Idempotency-Key returns cached success cleanly
    const attReplay = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-saa",
        "Content-Type": "application/json",
        "Idempotency-Key": "att-meet-1",
      },
      body: JSON.stringify({
        event: "Weekly Meet",
        attendees: [{ name: "Alice Synth", email: "alice@example.edu" }],
      }),
    });
    assert.equal(attReplay.status, 200);
    assert.equal(db._store.attendance["Weekly Meet"].attendees.length, 1);

    // Different submission for already-marked attendee -> 409 DUPLICATE_ATTENDANCE
    const attDup = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-saa", "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "Weekly Meet",
        attendees: [{ name: "Alice Synth", email: "alice@example.edu" }],
      }),
    });
    assert.equal(attDup.status, 409);

    // Executive checks sync failure outbox and retries once upstream recovers
    const listRes = await fetch(`${baseUrl}/api/admin/sync/failures`, {
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(listRes.status, 200);
    const { failures } = await listRes.json();
    assert.equal(failures.length, 1);
    const outboxId = failures[0].outboxId;

    shouldFailSync = false;
    const retryRes = await fetch(`${baseUrl}/api/admin/sync/${outboxId}/retry`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(retryRes.status, 200);
    assert.equal(db._store.sync_outbox[outboxId].reconciled, true);

    // Retrying already reconciled record -> 409
    const dupRetry = await fetch(`${baseUrl}/api/admin/sync/${outboxId}/retry`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-sec" },
    });
    assert.equal(dupRetry.status, 409);
  });
});
