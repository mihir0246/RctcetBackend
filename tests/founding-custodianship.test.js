import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server.js";
import { createRolesService } from "../SRC/Roles.js";
import { createFoundingDeveloperDocs } from "../scripts/seed-founding-developers.js";

function createMockDb(initial = {}) {
  const store = {
    users: { ...(initial.users || {}) },
    technical_custodians: { ...(initial.technical_custodians || {}) },
    security_audit_logs: { ...(initial.security_audit_logs || {}) },
    sync_outbox: { ...(initial.sync_outbox || {}) },
    founding_developers: { ...(initial.founding_developers || {}) },
  };
  let autoId = 1;

  return {
    store,
    collection(name) {
      if (!store[name]) store[name] = {};
      return {
        doc(id) {
          return {
            async get() {
              const data = store[name][id];
              return { exists: Boolean(data), id, data: () => data };
            },
            async set(payload, opts = {}) {
              store[name][id] = opts.merge ? { ...(store[name][id] || {}), ...payload } : { ...payload };
            },
          };
        },
        async add(payload) {
          const id = `auto-${autoId++}`;
          store[name][id] = { ...payload };
          return { id };
        },
        where() {
          return {
            async get() {
              return { docs: [] };
            },
          };
        },
        async get() {
          const docs = Object.entries(store[name]).map(([id, data]) => ({
            id,
            data: () => data,
          }));
          return {
            docs,
            forEach: (fn) => docs.forEach(fn),
          };
        },
      };
    },
  };
}

test("Founding Developer Legacy & Technical Custodianship", async (t) => {
  await t.test("founding_developers/{uid} collection gives equal recognition and no privileges", () => {
    const docs = createFoundingDeveloperDocs({
      mihirUid: "uid-mihir",
      fuzailUid: "uid-fuzail",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    assert.equal(docs.length, 2);
    assert.deepEqual(
      docs.map((d) => ({ uid: d.uid, name: d.name, designation: d.designation, recognitionType: d.recognitionType })),
      [
        { uid: "uid-mihir", name: "Mihir Sonawane", designation: "Founding Developer", recognitionType: "HISTORICAL" },
        { uid: "uid-fuzail", name: "Fuzail Khan", designation: "Founding Developer", recognitionType: "HISTORICAL" },
      ]
    );
  });

  await t.test("Role Manager blocks assigning TECHNICAL_CUSTODIAN and hides it from getAllUsers", async () => {
    const db = createMockDb({
      users: {
        "uid-custodian": { position: "GBM", roles: ["MEMBER", "TECHNICAL_CUSTODIAN"] },
      },
    });
    const auth = {
      async listUsers() {
        return {
          users: [
            {
              uid: "uid-custodian",
              email: "custodian@example.com",
              disabled: false,
              metadata: { creationTime: "2026-01-01T00:00:00Z", lastSignInTime: "2026-12-01T00:00:00Z" },
            },
          ],
        };
      },
    };
    const rolesService = createRolesService({ auth, db });

    await assert.rejects(
      () => rolesService.assignPosition("uid-custodian", "GBM", ["TECHNICAL_CUSTODIAN"], { uid: "admin-1" }),
      (err) => err.statusCode === 403
    );

    const listed = await rolesService.getAllUsers();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].roles.includes("TECHNICAL_CUSTODIAN"), false);
  });

  await t.test("Authorized TECHNICAL_CUSTODIAN accesses /api/technical/dashboard and /api/technical/audit without exposing secrets", async () => {
    const db = createMockDb({
      users: {
        "uid-custodian": { position: "GBM", roles: ["MEMBER"], membershipStatus: "ACTIVE", disabled: false },
        "uid-member": { position: "GBM", roles: ["MEMBER"], membershipStatus: "ACTIVE", disabled: false },
      },
      technical_custodians: {
        "uid-custodian": { active: true, role: "TECHNICAL_CUSTODIAN", authorizedBy: "owner-1", updatedAt: "2026-12-03T00:00:00Z" },
      },
    });
    const auth = {
      async verifyIdToken(token) {
        if (token === "custodian-token") return { uid: "uid-custodian", email: "c@example.com", email_verified: true };
        if (token === "member-token") return { uid: "uid-member", email: "m@example.com", email_verified: true };
        throw new Error("Invalid token");
      },
    };
    const app = createApp({ db, firebaseAuth: auth });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Ordinary member is denied
      const memberRes = await fetch(`${baseUrl}/api/technical/dashboard`, {
        headers: { Authorization: "Bearer member-token" },
      });
      assert.equal(memberRes.status, 403);

      // Authorized custodian succeeds
      const dashRes = await fetch(`${baseUrl}/api/technical/dashboard`, {
        headers: { Authorization: "Bearer custodian-token" },
      });
      assert.equal(dashRes.status, 200);
      const dashBody = await dashRes.json();
      assert.equal(dashBody.health.status, "OK");
      assert.ok(Array.isArray(dashBody.effectivePermissions));
      assert.ok(dashBody.effectivePermissions.includes("technical:dashboard:read"));
      assert.equal(JSON.stringify(dashBody).includes("FIREBASE_PRIVATE_KEY"), false);

      // Audit endpoint succeeds and recorded dashboard view
      const auditRes = await fetch(`${baseUrl}/api/technical/audit`, {
        headers: { Authorization: "Bearer custodian-token" },
      });
      assert.equal(auditRes.status, 200);
      const auditBody = await auditRes.json();
      assert.ok(auditBody.auditLogs.some((l) => l.action === "TECHNICAL_DASHBOARD_VIEW" && l.actorUid === "uid-custodian"));
    } finally {
      server.close();
    }
  });

  await t.test("Revoked technical custodian (active: false) is denied access", async () => {
    const db = createMockDb({
      users: {
        "uid-custodian": { position: "GBM", roles: ["MEMBER"], membershipStatus: "ACTIVE", disabled: false },
      },
      technical_custodians: {
        "uid-custodian": { active: false, role: "TECHNICAL_CUSTODIAN", authorizedBy: "owner-1", updatedAt: "2026-12-03T00:00:00Z" },
      },
    });
    const auth = {
      async verifyIdToken() {
        return { uid: "uid-custodian", email: "c@example.com", email_verified: true };
      },
    };
    const app = createApp({ db, firebaseAuth: auth });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/technical/dashboard`, {
        headers: { Authorization: "Bearer custodian-token" },
      });
      assert.equal(res.status, 403);
    } finally {
      server.close();
    }
  });

  await t.test("Google OAuth recovery sign-in issues scoped token for enrolled sub and denies other accounts", async () => {
    process.env.GOOGLE_RECOVERY_CLIENT_ID = "test-google-client-id";
    process.env.GOOGLE_RECOVERY_SUB = "google-sub-mihir";
    process.env.TECHNICAL_RECOVERY_SECRET = "test-recovery-secret-32-chars-minimum";

    const db = createMockDb();
    const app = createApp({
      db,
      verifyGoogleIdToken: async (token) => {
        if (token === "valid-mihir-google-token") {
          return { sub: "google-sub-mihir", email: "mihirsonawane2006@gmail.com", email_verified: true };
        }
        return { sub: "google-sub-other", email: "other@gmail.com", email_verified: true };
      },
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Different Google account is denied (403)
      const deniedRes = await fetch(`${baseUrl}/api/technical/recovery/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "other-google-token" }),
      });
      assert.equal(deniedRes.status, 403);

      // Enrolled Google account receives scoped recovery token
      const okRes = await fetch(`${baseUrl}/api/technical/recovery/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "valid-mihir-google-token" }),
      });
      assert.equal(okRes.status, 200);
      const { token } = await okRes.json();
      assert.ok(token.startsWith("tr1."));

      // Recovery token loads /api/technical/dashboard
      const dashRes = await fetch(`${baseUrl}/api/technical/dashboard`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(dashRes.status, 200);

      // Recovery token is rejected on ordinary admin routes
      const cacheRes = await fetch(`${baseUrl}/api/admin/cache/stats`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(cacheRes.status, 401);
    } finally {
      server.close();
      delete process.env.GOOGLE_RECOVERY_CLIENT_ID;
      delete process.env.GOOGLE_RECOVERY_SUB;
      delete process.env.TECHNICAL_RECOVERY_SECRET;
    }
  });
});
