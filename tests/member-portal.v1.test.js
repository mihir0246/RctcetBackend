import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createApp } from "../server.js";
import { buildSignedAppsScriptPayload } from "../SRC/appsScriptClient.js";

function createTransactionalDb(initialCollections = {}) {
  let collections = structuredClone(initialCollections);
  let txChain = Promise.resolve();

  function buildDocRef(docId, colName) {
    return {
      _colName: colName,
      id: docId,
      async get() {
        const d = (collections[colName] || {})[docId];
        return { id: docId, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
      },
      async set(payload, options = {}) {
        if (!collections[colName]) collections[colName] = {};
        if (options.merge && collections[colName][docId]) {
          collections[colName][docId] = { ...collections[colName][docId], ...structuredClone(payload) };
        } else {
          collections[colName][docId] = structuredClone(payload);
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

  function makeQuery(name, filters = []) {
    return {
      _queryFilter: { colName: name, filters },
      where(field, op, target) {
        return makeQuery(name, [...filters, { field, op, target }]);
      },
      orderBy() {
        return this;
      },
      async get() {
        const matched = Object.entries(collections[name] || {}).filter(([, d]) =>
          filters.every(({ field, op, target }) => op === "==" && d[field] === target)
        );
        const docs = matched.map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data) }));
        return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
      },
    };
  }

  return {
    get _store() {
      return collections;
    },
    collection(name) {
      if (!collections[name]) collections[name] = {};
      return {
        async get() {
          const docs = Object.entries(collections[name] || {}).map(([id, data]) => ({
            id,
            exists: true,
            data: () => structuredClone(data),
          }));
          return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
        },
        where(field, op, target) {
          return makeQuery(name, [{ field, op, target }]);
        },
        orderBy() {
          return this;
        },
        doc(id) {
          const colStore = collections[name] || {};
          return buildDocRef(id || `${name}-${Object.keys(colStore).length + 1}`, name);
        },
      };
    },
    runTransaction(fn) {
      const next = txChain.then(async () => {
        const staged = structuredClone(collections);
        const tx = {
          async get(docRef) {
            if (docRef && docRef._queryFilter) {
              const { colName, filters } = docRef._queryFilter;
              const matched = Object.entries(staged[colName] || {}).filter(([, d]) =>
                filters.every(({ field, op, target }) => op === "==" && d[field] === target)
              );
              const docs = matched.map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data) }));
              return { docs, size: docs.length, empty: docs.length === 0, forEach: (cb) => docs.forEach(cb) };
            }
            const d = (staged[docRef._colName] || {})[docRef.id];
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
          update(docRef, payload) {
            if (!staged[docRef._colName]?.[docRef.id]) throw new Error("Not found");
            staged[docRef._colName][docRef.id] = { ...staged[docRef._colName][docRef.id], ...structuredClone(payload) };
          },
          delete(docRef) {
            if (staged[docRef._colName]) delete staged[docRef._colName][docRef.id];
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

function createMockAuth(tokensMap, initialAuthUsers = {}, { failCreateUserOnce = false } = {}) {
  const authUsersByEmail = new Map(
    Object.values(initialAuthUsers).map((u) => [u.email.toLowerCase(), { ...u }])
  );
  const authUsersByUid = new Map(
    Object.entries(initialAuthUsers).map(([uid, u]) => [uid, { uid, ...u }])
  );
  let createFailUsed = false;
  let seq = 100;

  return {
    _authUsersByEmail: authUsersByEmail,
    async verifyIdToken(token, checkRevoked) {
      if (!checkRevoked || !tokensMap[token]) throw new Error("Unauthorized");
      return tokensMap[token];
    },
    async getUserByEmail(email) {
      const found = authUsersByEmail.get(String(email).toLowerCase());
      if (!found) {
        const err = new Error("User not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      return { ...found };
    },
    async createUser({ email, password, displayName }) {
      if (failCreateUserOnce && !createFailUsed) {
        createFailUsed = true;
        throw new Error("Transient Firebase Auth outage");
      }
      const key = String(email).toLowerCase();
      if (authUsersByEmail.has(key)) {
        const err = new Error("Email already exists");
        err.code = "auth/email-already-exists";
        throw err;
      }
      const uid = `uid-gen-${++seq}`;
      const record = { uid, email: key, displayName: displayName || "", password, disabled: false };
      authUsersByEmail.set(key, record);
      authUsersByUid.set(uid, record);
      tokensMap[`tok-${uid}`] = { uid, email: key };
      return { ...record };
    },
    async updateUser(uid, updates) {
      const existing = authUsersByUid.get(uid);
      if (!existing) throw new Error("Missing UID");
      const updated = { ...existing, ...updates };
      authUsersByUid.set(uid, updated);
      authUsersByEmail.set(updated.email.toLowerCase(), updated);
      return { ...updated };
    },
  };
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function buildFixture({ initialDb = {}, tokens = {}, initialAuthUsers = {}, failCreateUserOnce = false, otpValue = "654321", startTimeMs = Date.UTC(2026, 11, 3, 12, 0, 0) } = {}) {
  let currentNowMs = startTimeMs;
  const sentEmails = [];
  const defaultCollections = {
    users: {
      "uid-sec": { email: "sec@example.edu", position: "SECRETARY", roles: ["SECRETARY"], memberId: "MEM-SEC", membershipStatus: "ACTIVE", disabled: false },
      "uid-saa": { email: "saa@example.edu", position: "SAA", roles: ["SAA"], memberId: "MEM-SAA", membershipStatus: "ACTIVE", disabled: false },
      "uid-mem": { email: "active@example.edu", name: "Active Member", position: "GBM", roles: ["MEMBER"], memberId: "MEM-ACT", membershipStatus: "ACTIVE", disabled: false },
      "uid-none": { email: "orphan@example.edu", position: "GBM", roles: ["MEMBER"], membershipStatus: "NONE", disabled: false },
      "uid-alumni": { email: "alumni@example.edu", position: "GBM", roles: ["MEMBER"], memberId: "MEM-ALU", membershipStatus: "INACTIVE", disabled: false },
    },
    members: {
      "MEM-SEC": { memberId: "MEM-SEC", email: "sec@example.edu", Email: "sec@example.edu", "First Name": "Sec", "Last Name": "Officer", membershipStatus: "ACTIVE", approved: true },
      "MEM-ACT": {
        memberId: "MEM-ACT",
        email: "active@example.edu",
        Email: "active@example.edu",
        "First Name": "Active",
        "Last Name": "Member",
        name: "Active Member",
        phone: "9876543210",
        department: "CMPN",
        "Year of Study": "TE",
        Division: "B",
        "Roll Number": "42",
        membershipStatus: "ACTIVE",
        approved: true,
      },
      "MEM-NEW": {
        memberId: "MEM-NEW",
        email: "newbie@example.edu",
        Email: "newbie@example.edu",
        "First Name": "Newbie",
        "Last Name": "Rotaractor",
        name: "Newbie Rotaractor",
        phone: "9811112222",
        department: "IT",
        "Year of Study": "SE",
        membershipStatus: "ACTIVE",
        approved: true,
      },
      "MEM-UNAPPROVED": {
        memberId: "MEM-UNAPPROVED",
        email: "pending@example.edu",
        Email: "pending@example.edu",
        membershipStatus: "INACTIVE",
        approved: false,
      },
      "MEM-ALU": {
        memberId: "MEM-ALU",
        email: "alumni@example.edu",
        Email: "alumni@example.edu",
        membershipStatus: "INACTIVE",
        approved: true,
      },
    },
    events: {
      "EVT-V1": {
        eventId: "EVT-V1",
        eventName: "Service Drive Alpha",
        date: "2027-04-10",
        isActive: true,
        isTeamEvent: false,
        registrationLimit: 50,
        registrationCount: 0,
        memberPrice: "50",
        nonMemberPrice: "150",
        otherCollegePrice: "100",
        externalAllowed: true,
        hours: 4,
      },
      "EVT-CLEANUP": {
        eventId: "EVT-CLEANUP",
        eventName: "Beach Cleanup",
        date: "2026-11-15",
        isActive: false,
        hours: 3,
      },
      "EVT-BLOOD": {
        eventId: "EVT-BLOOD",
        eventName: "Blood Donation Camp",
        date: "2026-11-22",
        isActive: false,
        hours: 4,
      },
    },
    attendance: {
      "att-1": {
        eventName: "Beach Cleanup",
        updatedAt: "2026-11-15T10:00:00Z",
        attendees: [
          { memberId: "MEM-ACT", name: "Active Member", email: "old-email@example.edu", department: "CMPN", hours: 3 },
          { memberId: "MEM-OTHER", name: "Someone Else", email: "other@example.edu", department: "IT", hours: 5 },
        ],
      },
      "att-2": {
        eventName: "Blood Donation Camp",
        updatedAt: "2026-11-22T10:00:00Z",
        attendees: [
          { memberId: "MEM-ACT", name: "Active Member", email: "active@example.edu", department: "CMPN", hours: 4 },
        ],
      },
    },
    registrations: {},
    member_otps: {},
    app_settings: {},
    settings_audit_logs: {},
    internal_sync_operations: {},
    ...initialDb,
  };

  const tokenMap = {
    "tok-sec": { uid: "uid-sec", email: "sec@example.edu" },
    "tok-saa": { uid: "uid-saa", email: "saa@example.edu" },
    "tok-mem": { uid: "uid-mem", email: "active@example.edu" },
    "tok-none": { uid: "uid-none", email: "orphan@example.edu" },
    "tok-alumni": { uid: "uid-alumni", email: "alumni@example.edu" },
    ...tokens,
  };

  const db = createTransactionalDb(defaultCollections);
  const auth = createMockAuth(tokenMap, initialAuthUsers, { failCreateUserOnce });

  const env = {
    NODE_ENV: "test",
    CORS_ORIGINS: "https://www.rc.tcetmumbai.in",
    APPS_SCRIPT_EVENTS_URL: "https://script.google.com/macros/s/test-events/exec",
    APPS_SCRIPT_MEMBERSHIP_URL: "https://script.google.com/macros/s/test-mem/exec",
    APPS_SCRIPT_ATTENDANCE_URL: "https://script.google.com/macros/s/test-att/exec",
    APPS_SCRIPT_ADMIN_KEY: "test-admin-key-rot",
    APPS_SCRIPT_MEMBERSHIP_SECRET: "test-mem-secret-rot",
    APPS_SCRIPT_ATTENDANCE_SECRET: "test-att-secret-rot",
    APPS_SCRIPT_HMAC_SECRET: "member-portal-v1-hmac-secret-32chars",
    OTP_HMAC_SECRET: "member-portal-v1-otp-secret-32chars!",
    CLOUDINARY_CLOUD_NAMES: "dtc2xaeaf,rctcet",
  };

  const cache = createIsolatedCache();
  const app = createApp({
    db,
    auth,
    env,
    fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success" }) }),
    otpGenerator: () => otpValue,
    nowFn: () => currentNowMs,
    mailer: {
      async sendMemberOtpEmail(details) {
        sentEmails.push({ type: "otp", ...details });
        return true;
      },
      async sendMemberAlreadyActiveNoticeEmail(details) {
        sentEmails.push({ type: "already-active", ...details });
        return true;
      },
    },
    ...cache,
  });

  return {
    app,
    db,
    auth,
    env,
    sentEmails,
    advanceTimeMs: (ms) => {
      currentNowMs += ms;
    },
  };
}

describe("Member Portal v1 Security & Functional Verification", () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length) {
      await new Promise((r) => servers.pop().close(r));
    }
  });

  it("authenticates /api/internal/members/sync, deduplicates _operationId, and revokes alumni status on users/{uid}", async () => {
    const { app, db, env } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Unsigned or tampered secret rejected
    const badRes = await fetch(`${baseUrl}/api/internal/members/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ members: [] }),
    });
    assert.equal(badRes.status, 401);

    // 2. Signed sync downgrades active@example.edu to INACTIVE / alumni and approves candidate
    const payload = {
      membershipSecret: env.APPS_SCRIPT_MEMBERSHIP_SECRET,
      _operationId: "mem_sync_batch_1",
      members: [
        {
          memberId: "MEM-ACT",
          email: "active@example.edu",
          firstName: "Active",
          lastName: "Member",
          approved: true,
          membershipStatus: "ALUMNI",
        },
        {
          memberId: "MEM-APPROVED-ROW",
          email: "fresh@example.edu",
          firstName: "Fresh",
          lastName: "Joiner",
          approved: true,
          membershipStatus: "ACTIVE",
        },
      ],
    };
    const signed1 = buildSignedAppsScriptPayload(payload, { hmacSecret: env.APPS_SCRIPT_HMAC_SECRET, env });
    const res1 = await fetch(`${baseUrl}/api/internal/members/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(signed1),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.activeCount, 1);
    assert.equal(body1.inactiveCount, 1);

    // Linked user uid-mem must immediately lose ACTIVE access (status becomes ALUMNI and portal returns 403)
    assert.equal(db._store.users["uid-mem"].membershipStatus, "ALUMNI");
    assert.equal(db._store.members["MEM-APPROVED-ROW"].membershipStatus, "ACTIVE");
    const revokedPortalRes = await fetch(`${baseUrl}/api/member/dashboard`, {
      headers: { Authorization: "Bearer tok-mem" },
    });
    assert.equal(revokedPortalRes.status, 403);

    // 3. Re-sending with same _operationId returns deduplicated without re-processing
    const signed2 = buildSignedAppsScriptPayload(payload, { hmacSecret: env.APPS_SCRIPT_HMAC_SECRET, env });
    const res2 = await fetch(`${baseUrl}/api/internal/members/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(signed2),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.deduplicated, true);
  });

  it("enforces anti-enumeration on /api/auth/member/request-otp for unlisted, unapproved, and alumni emails while supporting migrated official roster docs", async () => {
    const { app, db, sentEmails } = buildFixture({
      initialDb: {
        members: {
          "MEM-UNAPPROVED": { memberId: "MEM-UNAPPROVED", Email: "pending@example.edu", approved: false },
          "MEM-ALU": { memberId: "MEM-ALU", Email: "alumni@example.edu", membershipStatus: "ALUMNI", approved: true },
          "MEM-MIGRATED": {
            Email: "legacy-migrated@example.edu",
            "First Name": "Legacy",
            "Last Name": "Member",
            Category: "GBM",
            migrated: true,
          },
          "MEM-MIGRATED-ALUMNI": {
            Email: "legacy-alumni@example.edu",
            Category: "ALUMNI",
            migrated: true,
          },
        },
      },
    });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    const targets = ["stranger@example.edu", "pending@example.edu", "alumni@example.edu", "legacy-alumni@example.edu"];
    const responses = [];
    for (const email of targets) {
      const res = await fetch(`${baseUrl}/api/auth/member/request-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      assert.equal(res.status, 200);
      responses.push(await res.json());
    }

    assert.equal(responses[0].message, responses[1].message);
    assert.equal(responses[1].message, responses[2].message);
    assert.equal(responses[2].message, responses[3].message);
    assert.equal(sentEmails.length, 0);
    assert.equal(Object.keys(db._store.member_otps).length, 0);

    // Migrated active official roster row triggers OTP email and stays eligible for /api/member/dashboard after activation
    const migRes = await fetch(`${baseUrl}/api/auth/member/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "legacy-migrated@example.edu" }),
    });
    assert.equal(migRes.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, "legacy-migrated@example.edu");

    const migActRes = await fetch(`${baseUrl}/api/auth/member/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "legacy-migrated@example.edu",
        otp: sentEmails[0].otp,
        password: "MigratedPassword123!",
      }),
    });
    assert.equal(migActRes.status, 200);
    const migActBody = await migActRes.json();
    const migDashRes = await fetch(`${baseUrl}/api/member/dashboard`, {
      headers: { Authorization: `Bearer tok-${migActBody.uid}` },
    });
    assert.equal(migDashRes.status, 200);
    const migDashBody = await migDashRes.json();
    assert.equal(migDashBody.member.email, "legacy-migrated@example.edu");
  });

  it("handles recoverable 3-phase activation crash without orphan OTP lock or duplicate Auth accounts", async () => {
    const { app, db, auth, sentEmails } = buildFixture({
      failCreateUserOnce: true,
      otpValue: "778899",
    });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // Step 1: Request OTP for approved unlinked member newbie@example.edu
    const reqRes = await fetch(`${baseUrl}/api/auth/member/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "newbie@example.edu" }),
    });
    assert.equal(reqRes.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].otp, "778899");

    // Step 2: Simulate transient Firebase Auth outage during createUser (Phase B)
    const failRes = await fetch(`${baseUrl}/api/auth/member/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "newbie@example.edu",
        otp: "778899",
        password: "StrongPassword123!",
      }),
    });
    assert.equal(failRes.status, 503);

    // Retry immediately with same OTP succeeds after rollback to PENDING
    const okRes = await fetch(`${baseUrl}/api/auth/member/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "newbie@example.edu",
        otp: "778899",
        password: "StrongPassword123!",
      }),
    });
    assert.equal(okRes.status, 200);
    const activated = await okRes.json();
    assert.equal(activated.ok, true);
    assert.equal(activated.memberId, "MEM-NEW");
    assert.equal(db._store.users[activated.uid].membershipStatus, "ACTIVE");
    assert.equal(db._store.members["MEM-NEW"].firebaseUid, activated.uid);

    // Step 3: Verify crash recovery if Auth user already existed before Firestore linking
    assert.ok(auth._authUsersByEmail.has("newbie@example.edu"));
    // OTP is single-use: re-using consumed OTP must fail
    const reuseRes = await fetch(`${baseUrl}/api/auth/member/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "newbie@example.edu",
        otp: "778899",
        password: "AnotherPassword123!",
      }),
    });
    assert.ok(reuseRes.status >= 400);
  });

  it("locks OTP after 5 wrong verification attempts", async () => {
    const { app, advanceTimeMs } = buildFixture({ otpValue: "112233" });
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    await fetch(`${baseUrl}/api/auth/member/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "newbie@example.edu" }),
    });

    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/member/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "newbie@example.edu",
          otp: "999999",
          password: "StrongPassword123!",
        }),
      });
      assert.ok(r.status === 400 || r.status === 429);
    }

    // Even correct OTP must fail after lockout
    advanceTimeMs(1000);
    const lockedRes = await fetch(`${baseUrl}/api/auth/member/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "newbie@example.edu",
        otp: "112233",
        password: "StrongPassword123!",
      }),
    });
    assert.equal(lockedRes.status, 429);
  });

  it("denies member portal routes to INACTIVE alumni and unlinked NONE users while enforcing default-OFF Secretary visibility gate", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. NONE user and INACTIVE alumni denied 403
    for (const tok of ["tok-none", "tok-alumni"]) {
      const dashRes = await fetch(`${baseUrl}/api/member/dashboard`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(dashRes.status, 403);
      const attRes = await fetch(`${baseUrl}/api/member/attendance`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(attRes.status, 403);
    }

    // 2. Default OFF visibility returns UNDER_VERIFICATION and zero attendance/hours data
    const defaultRes = await fetch(`${baseUrl}/api/member/attendance`, {
      headers: { Authorization: `Bearer tok-mem` },
    });
    assert.equal(defaultRes.status, 200);
    const defaultBody = await defaultRes.json();
    assert.equal(defaultBody.status, "UNDER_VERIFICATION");
    assert.equal(defaultBody.eventsPublished, false);
    assert.equal(defaultBody.hoursPublished, false);
    assert.equal(defaultBody.attendedCount, null);
    assert.equal(defaultBody.totalHours, null);
    assert.deepEqual(defaultBody.events, []);

    // 3. SAA cannot toggle visibility (403); Secretary without confirmed:true rejected (400)
    const saaToggle = await fetch(`${baseUrl}/api/admin/attendance-visibility`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-saa" },
      body: JSON.stringify({ showEventsToMembers: true, showHoursToMembers: false, confirmed: true }),
    });
    assert.equal(saaToggle.status, 403);

    const unconfirmedToggle = await fetch(`${baseUrl}/api/admin/attendance-visibility`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-sec" },
      body: JSON.stringify({ showEventsToMembers: true, showHoursToMembers: false, confirmed: false }),
    });
    assert.equal(unconfirmedToggle.status, 400);

    // 4. Secretary enables events ON, hours OFF -> member gets HOURS_UNDER_VERIFICATION & matches by memberId even after email mismatch
    const pubEventsRes = await fetch(`${baseUrl}/api/admin/attendance-visibility`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-sec" },
      body: JSON.stringify({ showEventsToMembers: true, showHoursToMembers: false, confirmed: true }),
    });
    assert.equal(pubEventsRes.status, 200);
    assert.ok(Object.keys(db._store.settings_audit_logs).length >= 1);

    const partialAtt = await fetch(`${baseUrl}/api/member/attendance`, {
      headers: { Authorization: "Bearer tok-mem" },
    });
    assert.equal(partialAtt.status, 200);
    const partialBody = await partialAtt.json();
    assert.equal(partialBody.status, "HOURS_UNDER_VERIFICATION");
    assert.equal(partialBody.eventsPublished, true);
    assert.equal(partialBody.hoursPublished, false);
    assert.equal(partialBody.attendedCount, 2); // Only MEM-ACT's 2 events, never MEM-OTHER
    assert.equal(partialBody.totalHours, null);
    assert.equal(partialBody.events.length, 2);
    assert.ok(partialBody.events.every((e) => e.hours === null || e.hours === undefined));

    // 5. Secretary enables hours ON -> member sees PUBLISHED status + totalHours = 7
    const pubBothRes = await fetch(`${baseUrl}/api/admin/attendance-visibility`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-sec" },
      body: JSON.stringify({ showEventsToMembers: true, showHoursToMembers: true, confirmed: true }),
    });
    assert.equal(pubBothRes.status, 200);

    const fullDash = await fetch(`${baseUrl}/api/member/dashboard`, {
      headers: { Authorization: "Bearer tok-mem" },
    });
    assert.equal(fullDash.status, 200);
    const fullBody = await fullDash.json();
    assert.equal(fullBody.attendance.status, "PUBLISHED");
    assert.equal(fullBody.attendance.attendedCount, 2);
    assert.equal(fullBody.attendance.totalHours, 7);
  });

  it("enforces server-derived pricing on event registration and supports authenticated 1-click quickRegister", async () => {
    const { app, db } = buildFixture();
    const { server, baseUrl } = await startServer(app);
    servers.push(server);

    // 1. Unauthenticated caller spoofing isMember: "Yes" + member price 50 is rejected (guest price is 150)
    const spoofRes = await fetch(`${baseUrl}/api/events/EVT-V1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Guest Tamperer",
        email: "tamper@example.edu",
        phone: "9900001111",
        isFromTcet: "Yes",
        isMember: "Yes",
        totalAmount: 50,
      }),
    });
    assert.equal(spoofRes.status, 400);

    // 2. Inactive alumni caller spoofing member discount cannot claim member pricing either
    const alumniReg = await fetch(`${baseUrl}/api/events/EVT-V1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-alumni" },
      body: JSON.stringify({
        name: "Alumni User",
        email: "alumni@example.edu",
        phone: "9900002222",
        isFromTcet: "Yes",
        isMember: "Yes",
        totalAmount: 50,
      }),
    });
    assert.equal(alumniReg.status, 400);

    // 3. Verified active member 1-click quickRegister auto-hydrates profile and grants member fee 50
    const quickRes = await fetch(`${baseUrl}/api/events/EVT-V1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-mem" },
      body: JSON.stringify({
        quickRegister: true,
        receiptUrl: "https://res.cloudinary.com/dtc2xaeaf/image/upload/v1/receipt.png",
      }),
    });
    assert.equal(quickRes.status, 200);
    const quickBody = await quickRes.json();
    assert.equal(quickBody.success, true);

    const savedRegs = Object.values(db._store.registrations);
    assert.equal(savedRegs.length, 1);
    assert.equal(savedRegs[0].memberId, "MEM-ACT");
    assert.equal(savedRegs[0].email, "active@example.edu");
    assert.equal(savedRegs[0].totalAmount, 50);

    // Registration immediately shows up in GET /api/member/dashboard
    const dashRes = await fetch(`${baseUrl}/api/member/dashboard`, {
      headers: { Authorization: "Bearer tok-mem" },
    });
    const dashBody = await dashRes.json();
    assert.equal(dashBody.registrations.length, 1);
    assert.equal(dashBody.registrations[0].eventId, "EVT-V1");
  });
});
