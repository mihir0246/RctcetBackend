import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { FieldValue as DefaultFieldValue } from "firebase-admin/firestore";
import { getAllowedOrigins, validateStartupEnv } from "./SRC/envConfig.js";
import {
  PERMISSIONS,
  hasPermission,
  expandUserPermissions,
  isActiveMember,
  createAuthMiddleware,
  verifyAuth as defaultVerifyAuth,
  requireAuth as defaultRequireAuth,
  requireActiveMember as defaultRequireActiveMember,
  requirePermission as defaultRequirePermission,
} from "./SRC/authMiddleware.js";
import { canonicalJsonStringify, verifySignedAppsScriptEnvelope } from "./SRC/appsScriptClient.js";
import { dispatchAppsScriptSync, stageOutboxInTransaction, listFailedSyncs, retryFailedSync } from "./SRC/syncOutbox.js";
import {
  parseWithZod,
  AssignPositionSchema,
  SaaFineCreateSchema,
  SaaFineUpdateSchema,
  SaaFinePaySchema,
  FinanceEntrySchema,
  ContactUsSchema,
  FeedBackSchema,
  EventCreateSchema,
  EventUpdateSchema,
  MemberRegistrationSchema,
  AttendanceSubmitSchema,
  MemberSyncSchema,
  MemberOtpRequestSchema,
  MemberActivateSchema,
  AttendanceVisibilityUpdateSchema,
} from "./SRC/validation.js";
import { db as defaultDb, auth as defaultFirebaseAuth } from "./SRC/firebase.js";

// Database Service Modules with Dual-Sync
import {
  readSaaFine as defaultReadSaaFine,
  appendSaaFine as defaultAppendSaaFine,
  updateSaaFine as defaultUpdateSaaFine,
  markSaaFinePaid as defaultMarkSaaFinePaid,
  deleteSaaFine as defaultDeleteSaaFine,
  createSaaFineService,
} from "./SRC/SaaFine.js";
import { sendFineIssuedEmail, sendFineReceiptEmail, sendMemberOtpEmail, sendMemberAlreadyActiveNoticeEmail } from "./SRC/mailer.js";
import { createMemberIdentityService } from "./SRC/memberIdentity.js";
import { readContactUs, appendDataContactUs } from "./SRC/ContactUs.js";
import { readEventsDrive } from "./SRC/EventsDrive.js";
import { appendFeedBack } from "./SRC/FeedBack.js";
import {
  getAllEvents as defaultGetAllEvents,
  getEvent as defaultGetEvent,
  toggleEvent as defaultToggleEvent,
  deleteEvent as defaultDeleteEvent,
  createEvent as defaultCreateEvent,
  editEvent as defaultEditEvent,
  createEventsService,
} from "./SRC/Events.js";
import {
  getAllUsers as defaultGetAllUsers,
  assignPosition as defaultAssignPosition,
  createRolesService,
} from "./SRC/Roles.js";
import {
  submitRegistration as defaultSubmitRegistration,
  getEventCounts as defaultGetEventCounts,
  createRegistrationService,
} from "./SRC/Registrations.js";
import { getHrdReport } from "./SRC/HRD.js";
import {
  getCache as defaultGetCache,
  setCache as defaultSetCache,
  invalidateCache as defaultInvalidateCache,
  getCacheStats as defaultGetCacheStats,
} from "./SRC/cache.js";

dotenv.config();

const MEMBERSHIP_ALLOWED_FIELDS = [
  "email",
  "personalEmail",
  "gsuiteId",
  "firstName",
  "middleName",
  "lastName",
  "dob",
  "gender",
  "bloodGroup",
  "phone",
  "year",
  "department",
  "division",
  "rollNumber",
  "addressLine1",
  "addressLine2",
  "addressLine3",
  "pincode",
  "city",
  "railwayStation",
  "fatherName",
  "fatherAge",
  "fatherOccupation",
  "motherName",
  "motherAge",
  "motherOccupation",
  "motherOccupationOther",
  "parentContact",
  "hasSiblings",
  "siblingCount",
  "rotaractYear",
  "hobbies",
  "helpWith",
  "playSports",
  "sportsAchievement",
  "culturalActivities",
  "culturalAchievement",
  "paymentMethod",
  "receiptUrl",
  "eventId",
  "eventName",
];

export function sanitizeMembershipRegistration(raw = {}) {
  const clean = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  for (const field of MEMBERSHIP_ALLOWED_FIELDS) {
    if (raw[field] !== undefined) {
      clean[field] = raw[field];
    }
  }
  return clean;
}

const sanitizeUserProfile = (user) => ({
  uid: user.uid,
  email: user.email || "",
  emailVerified: Boolean(user.emailVerified),
  name: user.name || "",
  position: user.position || "GBM",
  roles: Array.isArray(user.roles) ? user.roles : ["MEMBER"],
  assignedAvenues: Array.isArray(user.assignedAvenues) ? user.assignedAvenues : [],
  memberId: user.memberId || null,
  membershipStatus: user.membershipStatus || "NONE",
  isActiveMember: isActiveMember(user),
  permissions: expandUserPermissions(user),
});

const pickPrefillFromWebDoc = (data, fallbackEmail = "") => ({
  firstName: data.firstName || "",
  lastName: data.lastName || "",
  email: data.email || fallbackEmail || "",
  phone: data.phone || "",
  department: data.department || "",
  year: data.year || "",
  division: data.division || "",
  rollNumber: data.rollNumber || "",
});

const pickPrefillFromLegacyDoc = (data, fallbackEmail = "") => ({
  firstName: data["First Name"] || "",
  lastName: data["Last Name"] || "",
  email: data["Email"] || data["email"] || fallbackEmail || "",
  phone: data["Mobile Number"] || data["Mobile"] || data["Phone"] || "",
  department: data["Department"] || data["Branch"] || "",
  year: data["Year"] || data["Year of Study"] || "",
  division: data["Division"] || "",
  rollNumber: data["Roll Number"] || data["Roll No"] || "",
});

export function createApp(deps = {}) {
  const db = deps.db !== undefined ? deps.db : defaultDb;
  const firebaseAuth =
    deps.auth !== undefined
      ? deps.auth
      : deps.firebaseAuth !== undefined
      ? deps.firebaseAuth
      : defaultFirebaseAuth;
  const fetchImpl = deps.fetchImpl || fetch;
  const env = deps.env || process.env;
  const FieldValue = deps.fieldValue || DefaultFieldValue;

  const registrationService =
    deps.registrationService ||
    (deps.db !== undefined || deps.fetchImpl !== undefined || deps.env !== undefined
      ? createRegistrationService({ db, env, fetchImpl })
      : { submitRegistration: defaultSubmitRegistration, getEventCounts: defaultGetEventCounts });
  const submitRegistration = deps.submitRegistration || registrationService.submitRegistration;
  const getEventCounts = deps.getEventCounts || registrationService.getEventCounts;

  const saaFineService =
    deps.saaFineService ||
    (deps.db !== undefined
      ? createSaaFineService({ db })
      : {
          readSaaFine: defaultReadSaaFine,
          appendSaaFine: defaultAppendSaaFine,
          updateSaaFine: defaultUpdateSaaFine,
          markSaaFinePaid: defaultMarkSaaFinePaid,
          deleteSaaFine: defaultDeleteSaaFine,
        });
  const { readSaaFine, appendSaaFine, updateSaaFine, markSaaFinePaid, deleteSaaFine } = saaFineService;

  const eventsService =
    deps.eventsService ||
    (deps.db !== undefined || deps.fetchImpl !== undefined || deps.env !== undefined
      ? createEventsService({ db, env, fetchImpl })
      : {
          getAllEvents: defaultGetAllEvents,
          getEvent: defaultGetEvent,
          toggleEvent: defaultToggleEvent,
          deleteEvent: defaultDeleteEvent,
          createEvent: defaultCreateEvent,
          editEvent: defaultEditEvent,
        });
  const { getAllEvents, getEvent, toggleEvent, deleteEvent, createEvent, editEvent } = eventsService;

  const rolesService =
    deps.rolesService ||
    (deps.db !== undefined || deps.auth !== undefined || deps.firebaseAuth !== undefined
      ? createRolesService({ auth: firebaseAuth, db })
      : { getAllUsers: defaultGetAllUsers, assignPosition: defaultAssignPosition });
  const { getAllUsers, assignPosition } = rolesService;

  const getCache = deps.getCache || defaultGetCache;
  const setCache = deps.setCache || defaultSetCache;
  const invalidateCache = deps.invalidateCache || defaultInvalidateCache;
  const getCacheStats = deps.getCacheStats || defaultGetCacheStats;

  const { verifyAuth, requireAuth, requireActiveMember, requirePermission } =
    deps.authMiddleware ||
    (deps.db !== undefined || deps.auth !== undefined || deps.firebaseAuth !== undefined
      ? createAuthMiddleware({ auth: firebaseAuth, db })
      : {
          verifyAuth: defaultVerifyAuth,
          requireAuth: defaultRequireAuth,
          requireActiveMember: defaultRequireActiveMember,
          requirePermission: defaultRequirePermission,
        });

  const memberIdentityService =
    deps.memberIdentityService ||
    createMemberIdentityService({
      db,
      auth: firebaseAuth,
      env,
      mailer: deps.mailer || { sendMemberOtpEmail, sendMemberAlreadyActiveNoticeEmail },
      invalidateCache,
      otpGenerator: deps.otpGenerator,
      nowFn: deps.nowFn,
    });
  const internalSyncSeenNonces = new Map();

  const allowedOrigins = deps.allowedOrigins || getAllowedOrigins(env);
  const rateLimits = deps.rateLimitConfig || {};

  const app = express();
  app.set("trust proxy", 1);

  // Security Headers (Helmet)
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: "same-site" },
      frameguard: { action: "deny" },
      hsts: { maxAge: 31536000, includeSubDomains: true },
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    })
  );

  // Strict CORS Allowlist (rejects unknown browser origins with 403)
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        const err = new Error("Origin not allowed by CORS policy.");
        err.statusCode = 403;
        return callback(err);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    })
  );

  // Explicit Request Body Size Limits
  const bodyLimit = deps.bodyLimit || env.REQUEST_BODY_LIMIT || "64kb";
  app.use(express.json({ limit: bodyLimit }));
  app.use(express.urlencoded({ extended: true, limit: bodyLimit }));

  // Endpoint-Appropriate Rate Limiting
  const makeLimiter = (defaults, override = {}) =>
    rateLimit({
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { error: "Too many requests. Please try again later." },
      ...defaults,
      ...override,
    });

  const globalLimiter = makeLimiter(
    { windowMs: 15 * 60 * 1000, max: 300 },
    rateLimits.global
  );
  const publicWriteLimiter = makeLimiter(
    { windowMs: 15 * 60 * 1000, max: 20 },
    rateLimits.publicWrite
  );
  const sensitiveApiLimiter = makeLimiter(
    { windowMs: 15 * 60 * 1000, max: 60 },
    rateLimits.sensitiveApi
  );
  const otpLimiter = makeLimiter(
    { windowMs: 15 * 60 * 1000, max: 12 },
    rateLimits.otp
  );

  app.use(globalLimiter);
  app.use(
    [
      "/api/auth",
      "/api/admin",
      "/api/members/prefill",
      "/api/attendance",
      "/getSaaFine",
      "/addSaaFine",
      "/updateSaaFine",
      "/deleteSaaFine",
      "/getFinanceLedger",
      "/addFinanceEntry",
      "/getContactUs",
    ],
    sensitiveApiLimiter
  );
  app.post(
    [
      "/api/events/:id/register",
      "/api/members/register",
      "/addContactUs",
      "/addFeedBack",
    ],
    publicWriteLimiter
  );

  // Global Authentication Middleware (Attaches req.user if Bearer token present)
  app.use(verifyAuth);

  // Public rate-limited Member Activation endpoints (strictly roster-gated; mounted before /api/auth requireAuth)
  app.post("/api/auth/member/request-otp", otpLimiter, async (req, res) => {
    try {
      const { email } = parseWithZod(MemberOtpRequestSchema, req.body);
      const result = await memberIdentityService.requestMemberOtp({ email });
      res.json(result);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 429) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error requesting member OTP:", error);
      res.status(500).json({ error: "Failed to process verification request." });
    }
  });

  app.post("/api/auth/member/activate", otpLimiter, async (req, res) => {
    try {
      const parsed = parseWithZod(MemberActivateSchema, req.body);
      const result = await memberIdentityService.activateMemberAccount(parsed);
      res.json(result);
    } catch (error) {
      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error.statusCode === 503) {
        return res.status(503).json({ error: error.message });
      }
      console.error("Error activating member account:", error);
      res.status(500).json({ error: "Failed to activate member account." });
    }
  });

  // HMAC-Signed Internal Apps Script Sync for Approved Membership Sheet Roster
  app.post("/api/internal/members/sync", async (req, res) => {
    try {
      const hmacSecret = String(env.APPS_SCRIPT_HMAC_SECRET || "").trim();
      const memSecret = String(env.APPS_SCRIPT_MEMBERSHIP_SECRET || "").trim();
      if (!hmacSecret || !memSecret) {
        return res.status(503).json({ error: "Server integration secrets not configured." });
      }

      const check = verifySignedAppsScriptEnvelope(req.body, {
        hmacSecret,
        seenNonces: internalSyncSeenNonces,
      });
      if (!check.ok) {
        return res.status(401).json({ error: `Unauthorized sync signature (${check.reason}).` });
      }

      const parsed = parseWithZod(MemberSyncSchema, check.payload);
      const providedBuf = Buffer.from(String(parsed.membershipSecret || ""), "utf8");
      const expectedBuf = Buffer.from(memSecret, "utf8");
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return res.status(401).json({ error: "Unauthorized membership sync secret." });
      }

      const opId = parsed._operationId || "";
      if (opId && db) {
        const opRef = db.collection("idempotency_keys").doc(`memsync_${crypto.createHash("sha256").update(opId).digest("hex").slice(0, 24)}`);
        const existingOp = await opRef.get();
        if (existingOp.exists) {
          return res.json({ ...(existingOp.data()?.response || {}), deduplicated: true });
        }
        const summary = await memberIdentityService.syncMembersFromSheet({ members: parsed.members });
        const response = { ok: true, ...summary };
        await opRef.set({ opId, response, createdAt: new Date().toISOString() });
        return res.json(response);
      }

      const summary = await memberIdentityService.syncMembersFromSheet({ members: parsed.members });
      res.json({ ok: true, ...summary });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: error.message });
      }
      console.error("Error syncing membership roster:", error);
      res.status(500).json({ error: "Failed to synchronize members." });
    }
  });

  // Default-Deny Authentication Boundary on Admin, Member Portal & Auth namespaces
  app.use("/api/admin", requireAuth);
  app.use("/api/auth", requireAuth);
  app.use("/api/member", requireActiveMember);

  // ACTIVE MEMBER PORTAL ENDPOINTS (requireActiveMember enforces ACTIVE status + memberId)
  app.get("/api/member/dashboard", async (req, res) => {
    try {
      const data = await memberIdentityService.getMemberDashboard({ user: req.user });
      res.json(data);
    } catch (error) {
      if (error.statusCode === 403) {
        return res.status(403).json({ error: error.message });
      }
      console.error("Error loading member dashboard:", error);
      res.status(500).json({ error: "Failed to load member dashboard." });
    }
  });

  app.get("/api/member/attendance", async (req, res) => {
    try {
      const data = await memberIdentityService.getMemberAttendance({ user: req.user });
      res.json(data);
    } catch (error) {
      if (error.statusCode === 403) {
        return res.status(403).json({ error: error.message });
      }
      console.error("Error loading member attendance:", error);
      res.status(500).json({ error: "Failed to load member attendance." });
    }
  });

  app.get("/api/member/roster-search", async (req, res) => {
    try {
      const data = await memberIdentityService.searchActiveMembers({ query: req.query.q });
      res.json(data);
    } catch (error) {
      console.error("Error searching member roster:", error);
      res.status(500).json({ error: "Failed to search members." });
    }
  });

// Base Health Endpoint
app.get("/", (req, res) => {
  res.send("Hello! The RC TCET website has been developed by Rtr. Fuzail and Rtr. Mihir for RI Year 2026-27!");
});

/* -------------------------------------------------------------------------- */
/*                     AUTHENTICATION & RBAC USER MANAGEMENT                  */
/* -------------------------------------------------------------------------- */

/**
 * GET /api/auth/me
 * Returns profile, position, and assigned avenues for the logged-in user (including GBMs)
 */
app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({
    user: sanitizeUserProfile(req.user),
  });
});

/* -------------------------------------------------------------------------- */
/*                         ROLE MANAGEMENT (PRESIDENT ONLY)                   */
/* -------------------------------------------------------------------------- */

// ADMIN: Get current user profile
app.get("/api/admin/me", requireAuth, (req, res) => {
  res.json({ user: sanitizeUserProfile(req.user) });
});

// ADMIN: Get all users
app.get(
  "/api/admin/users",
  requirePermission({ permission: PERMISSIONS.ROLES_MANAGE }),
  async (req, res) => {
    try {
      const users = await getAllUsers();
      res.json(users);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Failed to fetch users." });
    }
  }
);

// ADMIN: Assign position
app.post(
  "/api/admin/assign-position",
  requirePermission({ permission: PERMISSIONS.ROLES_MANAGE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(AssignPositionSchema, req.body);
      const result = await assignPosition(parsed.targetUid, parsed.newPosition, parsed.roles, {
        uid: req.user.uid,
        email: req.user.email || "",
      });
      res.json(result);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 404) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error assigning position:", error);
      res.status(500).json({ error: "Failed to assign position." });
    }
  }
);

// ADMIN: Assign per-user permission overrides (President / Master Admin)
app.post(
  "/api/admin/assign-permissions",
  requirePermission({ permission: PERMISSIONS.ROLES_MANAGE }),
  async (req, res) => {
    try {
      const { targetUid, extraPermissions = [], revokedPermissions = [], assignedAvenues } = req.body || {};
      if (!targetUid || typeof targetUid !== "string") {
        return res.status(400).json({ error: "targetUid is required." });
      }
      const allowedValues = new Set(
        Object.values(PERMISSIONS).filter(
          (p) =>
            p !== PERMISSIONS.TECHNICAL_DASHBOARD_READ &&
            p !== PERMISSIONS.SECURITY_AUDIT_READ &&
            p !== PERMISSIONS.ROLES_MANAGE
        )
      );
      const OFFICIAL_AVENUES = new Set([
        "Sports", "Shiksha", "Club Service", "Community Service", "Public Relations",
        "Digital Communication", "Social media relations", "Entrepreneurship Development",
        "Editorial Service", "Partners in Service", "Professional Development",
        "International Service", "Marketing", "Club Ambassador",
      ]);
      const cleanExtra = Array.isArray(extraPermissions)
        ? [...new Set(extraPermissions.filter((p) => allowedValues.has(p)))]
        : [];
      const extraSet = new Set(cleanExtra);
      const cleanRevoked = Array.isArray(revokedPermissions)
        ? [...new Set(revokedPermissions.filter((p) => allowedValues.has(p) && !extraSet.has(p)))]
        : [];

      const userRef = db.collection("users").doc(targetUid);
      const snap = await userRef.get();
      if (!snap.exists) {
        return res.status(404).json({ error: "Target user not found." });
      }

      const updatePayload = {
        extraPermissions: cleanExtra,
        revokedPermissions: cleanRevoked,
        updatedAt: new Date().toISOString(),
        updatedBy: req.user.uid,
      };
      if (Array.isArray(assignedAvenues)) {
        updatePayload.assignedAvenues = [...new Set(assignedAvenues.map((a) => String(a).trim()).filter(Boolean))];
      }

      await userRef.update(updatePayload);

      res.json({
        success: true,
        targetUid,
        extraPermissions: cleanExtra,
        revokedPermissions: cleanRevoked,
        ...(updatePayload.assignedAvenues ? { assignedAvenues: updatePayload.assignedAvenues } : {}),
      });
    } catch (error) {
      console.error("Error assigning permissions:", error);
      res.status(500).json({ error: "Failed to assign permissions." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/*                       SAA FINE LEDGER (STRICTLY SAA & PRESIDENT ONLY)      */
/* -------------------------------------------------------------------------- */

// READ SaaFine Ledger (Strictly SAA & PRESIDENT only; NO CPF, NO OTHERS)
app.get(
  "/getSaaFine",
  requirePermission({ permission: PERMISSIONS.SAA_FINES_READ }),
  async (req, res) => {
    try {
      const cached = getCache("saafine");
      if (cached) return res.json(cached);

      const data = await readSaaFine();
      setCache("saafine", data);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch SaaFine data." });
    }
  }
);

// ADD SaaFine (Strictly SAA & PRESIDENT only)
app.post(
  "/addSaaFine",
  requirePermission({ permission: PERMISSIONS.SAA_FINES_WRITE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(SaaFineCreateSchema, req.body);
      const fineId = parsed.id ? String(parsed.id) : String(crypto.randomInt(100000, 999999));

      const newRecord = {
        id: fineId,
        name: parsed.name,
        date: parsed.date || new Date().toISOString().split("T")[0],
        baseAmount: parsed.baseAmount,
        surcharge: parsed.surcharge,
        paymentDeadline: parsed.paymentDeadline,
        reason: parsed.reason,
        mail: parsed.mail,
        status: parsed.status,
      };

      const result = await appendSaaFine(newRecord);
      invalidateCache("saafine");

      if (newRecord.mail) {
        sendFineIssuedEmail({
          to: newRecord.mail,
          name: newRecord.name,
          baseAmount: newRecord.baseAmount,
          surcharge: newRecord.surcharge,
          paymentDeadline: newRecord.paymentDeadline,
          reason: newRecord.reason,
        });
      }

      res.json({ message: "SaaFine added successfully and email dispatched", id: fineId, result });
    } catch (err) {
      if (err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      console.error(err);
      res.status(500).json({ error: "Failed to append SaaFine data." });
    }
  }
);

// UPDATE SaaFine Status (Strictly SAA & PRESIDENT only)
app.put(
  "/updateSaaFine/:id",
  requirePermission({ permission: PERMISSIONS.SAA_FINES_WRITE }),
  async (req, res) => {
    try {
      const id = req.params.id;
      const updatedValues = parseWithZod(SaaFineUpdateSchema, req.body);

      const result = await updateSaaFine(id, updatedValues);
      invalidateCache("saafine");

      if (!result) return res.status(404).json({ error: "SaaFine ID not found." });
      res.json({ message: "SaaFine updated successfully", result });
    } catch (err) {
      if (err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      console.error(err);
      res.status(500).json({ error: "Failed to update SaaFine data." });
    }
  }
);

// MARK AS PAID & SEND RECEIPT
app.post(
  "/api/admin/saafine/:id/pay",
  requirePermission({ permission: PERMISSIONS.SAA_FINES_WRITE }),
  async (req, res) => {
    try {
      const id = req.params.id;
      const parsed = parseWithZod(SaaFinePaySchema, req.body || {});

      const paidRecord = await markSaaFinePaid(id, {
        totalPaid: parsed.totalPaid,
        actor: { uid: req.user.uid, email: req.user.email || "" },
      });
      invalidateCache("saafine");

      // Send Receipt Email strictly using authoritative DB fields
      if (paidRecord.mail) {
        sendFineReceiptEmail({
          to: paidRecord.mail,
          name: paidRecord.name,
          reason: paidRecord.reason,
          totalPaid: paidRecord.totalPaid,
        });
      }

      res.json({
        message: "Marked as paid and receipt sent",
        totalPaid: paidRecord.totalPaid,
      });
    } catch (err) {
      if (err.statusCode === 400 || err.statusCode === 404 || err.statusCode === 409) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error(err);
      res.status(500).json({ error: "Failed to mark as paid." });
    }
  }
);

// DELETE SaaFine Record (Strictly SAA & PRESIDENT only)
app.delete(
  "/deleteSaaFine/:id",
  requirePermission({ permission: PERMISSIONS.SAA_FINES_WRITE }),
  async (req, res) => {
    try {
      const id = req.params.id;
      const result = await deleteSaaFine(id);
      invalidateCache("saafine");
      if (!result) return res.status(404).json({ error: "SaaFine ID not found." });
      res.json({ message: "SaaFine record deleted", result });
    } catch (err) {
      res.status(500).json({ error: "Failed to delete SaaFine row." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/*                     FINANCE LEDGER (STRICTLY CPF & PRESIDENT ONLY)         */
/* -------------------------------------------------------------------------- */

// READ Finance Ledger (Strictly CPF & PRESIDENT only; NO SAA, NO OTHERS)
app.get(
  "/getFinanceLedger",
  requirePermission({ permission: PERMISSIONS.FINANCE_READ }),
  async (req, res) => {
    try {
      if (!db) return res.status(500).json({ error: "Firestore backup unavailable." });
      const snapshot = await db.collection("finance").orderBy("createdAt", "desc").get();
      const records = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      res.json(records);
    } catch (err) {
      res.status(500).json({ error: "Failed to fetch Finance ledger data." });
    }
  }
);

// ADD Finance Entry (Strictly CPF & PRESIDENT only)
app.post(
  "/addFinanceEntry",
  requirePermission({ permission: PERMISSIONS.FINANCE_WRITE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(FinanceEntrySchema, req.body);

      if (!db) return res.status(500).json({ error: "Firestore backup unavailable." });

      const entry = {
        title: parsed.title,
        type: parsed.type,
        amount: parsed.amount,
        avenue: parsed.avenue || "GENERAL",
        description: parsed.description || "",
        createdByUid: req.user.uid,
        createdBy: req.user.email,
        createdAt: new Date().toISOString(),
      };

      const docRef = await db.collection("finance").add(entry);
      res.json({ message: "Finance entry recorded successfully", id: docRef.id, entry });
    } catch (err) {
      if (err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      res.status(500).json({ error: "Failed to record finance entry." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/*                           HRD DASHBOARD                                    */
/* -------------------------------------------------------------------------- */

// ADMIN: Get Secretary Attendance & Hours Publication Visibility Settings
app.get(
  "/api/admin/attendance-visibility",
  requirePermission({ permission: PERMISSIONS.ATTENDANCE_VISIBILITY_MANAGE }),
  async (req, res) => {
    try {
      const settings = await memberIdentityService.getAttendanceVisibility();
      res.json(settings);
    } catch (error) {
      console.error("Error fetching attendance visibility settings:", error);
      res.status(500).json({ error: "Failed to fetch visibility settings." });
    }
  }
);

// ADMIN: Update Secretary Attendance & Hours Publication Visibility Settings (Confirmation-Guarded + Audited)
app.put(
  "/api/admin/attendance-visibility",
  requirePermission({ permission: PERMISSIONS.ATTENDANCE_VISIBILITY_MANAGE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(AttendanceVisibilityUpdateSchema, req.body);
      const updated = await memberIdentityService.updateAttendanceVisibility({
        ...parsed,
        actor: req.user,
      });
      res.json(updated);
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: error.message });
      }
      console.error("Error updating attendance visibility settings:", error);
      res.status(500).json({ error: "Failed to update visibility settings." });
    }
  }
);

// READ Attendance Log Report (Restricted to PRESIDENT, SECRETARY, SAA, CP_HRD)
app.get(
  "/api/admin/hrd-report",
  requireAuth,
  async (req, res) => {
    try {
      if (!hasPermission(req.user, PERMISSIONS.HRD_READ) && !hasPermission(req.user, PERMISSIONS.ATTENDANCE_READ)) {
        return res.status(403).json({ error: "Forbidden" });
      }
      const reportData = await getHrdReport();
      const canViewPhone =
        req.user.position === "PRESIDENT" ||
        req.user.position === "SECRETARY" ||
        req.user.position === "CP_HRD" ||
        (Array.isArray(req.user.roles) &&
          (req.user.roles.includes("MASTER_ADMIN") || req.user.roles.includes("SECRETARY")));

      if (!canViewPhone && reportData && Array.isArray(reportData.report)) {
        return res.json({
          ...reportData,
          report: reportData.report.map(({ phone: _omitted, ...rest }) => rest),
        });
      }
      res.json(reportData);
    } catch (error) {
      console.error("Error fetching HRD report:", error);
      res.status(500).json({ error: "Failed to fetch HRD report." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/*                           CONTACT US ENDPOINTS                             */
/* -------------------------------------------------------------------------- */

// READ ContactUs submissions (Restricted to Executive Council & PR)
app.get(
  "/getContactUs",
  requirePermission({ permission: PERMISSIONS.CONTACT_READ }),
  async (req, res) => {
    try {
      const contacts = await readContactUs();
      res.json(contacts);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch ContactUs data." });
    }
  }
);

// PUBLIC submit ContactUs (Zod validated, persisted to Firestore)
app.post("/addContactUs", async (req, res) => {
  try {
    const parsed = parseWithZod(ContactUsSchema, req.body);
    const contactId = parsed.id ? String(parsed.id) : String(crypto.randomInt(100000, 999999));

    const result = await appendDataContactUs([
      contactId,
      parsed.firstname,
      parsed.lastname,
      parsed.mail,
      parsed.phno,
      parsed.message,
    ]);
    res.json({ message: "Contact inquiry submitted successfully", result });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: "Failed to append ContactUs data." });
  }
});

/* -------------------------------------------------------------------------- */
/*                         EVENTS MANAGEMENT (APPS SCRIPT PORT)               */
/* -------------------------------------------------------------------------- */

// PUBLIC: Get all active, future events
app.get("/api/events", async (req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    const cached = getCache("eventsPublic");
    if (cached) return res.json(cached);

    const events = await getAllEvents(true);
    setCache("eventsPublic", events);
    res.json(events);
  } catch (error) {
    console.error("Error fetching public events:", error);
    res.status(500).json({ error: "Failed to fetch events." });
  }
});

// PUBLIC: Get a single active event by ID (inactive/draft events require EVENTS_MANAGE)
app.get("/api/events/:id", async (req, res) => {
  try {
    const event = await getEvent(req.params.id);
    if (event.isActive !== true && !hasPermission(req.user, PERMISSIONS.EVENTS_MANAGE)) {
      return res.status(404).json({ error: "Event not found" });
    }
    res.json(event);
  } catch (error) {
    if (error.message === "Event not found") {
      return res.status(404).json({ error: "Event not found" });
    }
    console.error("Error fetching event:", error);
    res.status(500).json({ error: "Failed to fetch event." });
  }
});

// ADMIN: Get all events (including inactive & past)
app.get(
  "/api/admin/events",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const cached = getCache("eventsAdmin");
      if (cached) return res.json(cached);

      const events = await getAllEvents(false);
      setCache("eventsAdmin", events);
      res.json(events);
    } catch (error) {
      console.error("Error fetching admin events:", error);
      res.status(500).json({ error: "Failed to fetch events." });
    }
  }
);

// ADMIN: Toggle Event Active Status
app.post(
  "/api/admin/events/:id/toggle",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const result = await toggleEvent(req.params.id);
      invalidateCache("eventsPublic", "eventsAdmin", "attendanceMembers");
      res.json(result);
    } catch (error) {
      if (error.message === "Event not found") {
        return res.status(404).json({ error: "Event not found" });
      }
      console.error("Error toggling event:", error);
      res.status(500).json({ error: "Failed to toggle event status." });
    }
  }
);

// ADMIN: Delete (Deactivate) Event
app.delete(
  "/api/admin/events/:id",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const result = await deleteEvent(req.params.id);
      invalidateCache("eventsPublic", "eventsAdmin", "attendanceMembers");
      res.json(result);
    } catch (error) {
      if (error.message === "Event not found") {
        return res.status(404).json({ error: "Event not found" });
      }
      console.error("Error deleting event:", error);
      res.status(500).json({ error: "Failed to delete event." });
    }
  }
);

// ADMIN: Get Event Registration Counts
app.get(
  "/api/admin/events/counts",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const cached = getCache("eventCounts");
      if (cached) return res.json(cached);

      const counts = await getEventCounts();
      setCache("eventCounts", counts);
      res.json(counts);
    } catch (error) {
      console.error("Error fetching event counts:", error);
      res.status(500).json({ error: "Failed to fetch event counts." });
    }
  }
);

// ADMIN: Create Event (Zod validated, Dual-Sync to Firestore & Outbox Apps Script)
app.post(
  "/api/admin/events",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(EventCreateSchema, req.body);
      const data = await createEvent(parsed);
      invalidateCache("eventsPublic", "eventsAdmin", "attendanceMembers");
      res.json(data);
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: error.message });
      }
      console.error("Error creating event:", error);
      res.status(500).json({ error: "Failed to create event." });
    }
  }
);

// ADMIN: Edit Event (Zod validated, Dual-Sync to Firestore & Outbox Apps Script)
app.put(
  "/api/admin/events/:id",
  requirePermission({ permission: PERMISSIONS.EVENTS_MANAGE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(EventUpdateSchema, req.body);
      const data = await editEvent(req.params.id, parsed);
      invalidateCache("eventsPublic", "eventsAdmin", "attendanceMembers");
      res.json(data);
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: error.message });
      }
      if (error.message === "Event not found") {
        return res.status(404).json({ error: "Event not found" });
      }
      console.error("Error editing event:", error);
      res.status(500).json({ error: "Failed to edit event." });
    }
  }
);

// PUBLIC: Submit Event Registration (Atomic Transaction + Server Pricing + Outbox Sync)
app.post("/api/events/:id/register", async (req, res) => {
  try {
    const headerIdemKey = req.get("Idempotency-Key") || null;
    const data = await submitRegistration(req.params.id, req.body, {
      headerIdempotencyKey: headerIdemKey,
      authenticatedUser: req.user,
    });
    invalidateCache("eventCounts");
    res.json(data);
  } catch (error) {
    if (error.message === "Event not found") {
      return res.status(404).json({ error: "Event not found" });
    }
    if (error.statusCode === 400 || error.statusCode === 409) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.reason ? { reason: error.reason } : {}),
      });
    }
    console.error("Error submitting registration:", error);
    res.status(500).json({ error: "Failed to submit registration." });
  }
});

// PUBLIC: Submit Member Registration (Zod Allowlist, Atomic Deduplication/Idempotency, Outbox Sync)
app.post("/api/members/register", async (req, res) => {
  try {
    if (!db) throw new Error("Firestore database is not initialized.");

    const safePayload = parseWithZod(MemberRegistrationSchema, req.body);
    const idempotencyKey =
      safePayload.idempotencyKey || String(req.get("Idempotency-Key") || "").trim();
    const rawPrimaryEmail =
      safePayload.email ||
      safePayload.personalEmail ||
      (!/^n\/?a$/i.test(safePayload.gsuiteId || "") ? safePayload.gsuiteId : "");
    const normalizedEmail = String(rawPrimaryEmail || "").trim().toLowerCase();
    const dedupDocId = crypto.createHash("sha256").update(normalizedEmail).digest("hex").slice(0, 24);

    const entryData = { ...safePayload };
    delete entryData.idempotencyKey;
    const nowIso = new Date().toISOString();
    const entry = {
      ...entryData,
      email: normalizedEmail,
      createdAt: nowIso,
    };

    const payloadHash = crypto
      .createHash("sha256")
      .update(canonicalJsonStringify(entryData))
      .digest("hex");

    const dedupRef = db.collection("member_dedup").doc(dedupDocId);
    const idemRef = idempotencyKey
      ? db
          .collection("idempotency_keys")
          .doc(`mem_${crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24)}`)
      : null;

    const txResult = await db.runTransaction(async (tx) => {
      if (idemRef) {
        const idemSnap = await tx.get(idemRef);
        if (idemSnap.exists) {
          const prev = idemSnap.data() || {};
          if (prev.payloadHash !== payloadHash) {
            const err = new Error("Idempotency key already used with different membership payload.");
            err.statusCode = 409;
            throw err;
          }
          return { replayed: true, response: prev.response };
        }
      }

      const dedupSnap = await tx.get(dedupRef);
      if (dedupSnap.exists) {
        const err = new Error("A membership registration with this email already exists.");
        err.statusCode = 409;
        err.reason = "DUPLICATE_MEMBERSHIP";
        throw err;
      }

      const memberRef = db.collection("membersWebRegi").doc();
      const responsePayload = {
        success: true,
        message: "Membership registration submitted successfully.",
        registrationId: memberRef.id,
      };

      tx.set(memberRef, entry);
      tx.set(dedupRef, { email: normalizedEmail, registrationId: memberRef.id, createdAt: nowIso });
      if (idemRef) {
        tx.set(idemRef, { payloadHash, response: responsePayload, createdAt: nowIso });
      }
      const { outboxId } = stageOutboxInTransaction({
        tx,
        db,
        operationType: "membership_registration",
        entityId: memberRef.id,
        urlEnvName: "APPS_SCRIPT_MEMBERSHIP_URL",
        secretEnvName: "APPS_SCRIPT_MEMBERSHIP_SECRET",
        secretFieldName: "membershipSecret",
        payload: { ...entryData, email: normalizedEmail, registrationId: memberRef.id },
        nowIso,
      });

      return { replayed: false, registrationId: memberRef.id, outboxId, response: responsePayload };
    });

    invalidateCache("attendanceMembers", "membersWebRegi");

    if (!txResult.replayed) {
      void dispatchAppsScriptSync({
        db,
        operationType: "membership_registration",
        entityId: txResult.registrationId,
        outboxId: txResult.outboxId,
        urlEnvName: "APPS_SCRIPT_MEMBERSHIP_URL",
        secretEnvName: "APPS_SCRIPT_MEMBERSHIP_SECRET",
        secretFieldName: "membershipSecret",
        payload: { ...entryData, email: normalizedEmail, registrationId: txResult.registrationId },
        env,
        fetchImpl,
      });
    }

    res.json(txResult.response);
  } catch (error) {
    if (error.statusCode === 400 || error.statusCode === 409) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    console.error("Error submitting member registration:", error);
    res.status(500).json({ error: "Failed to submit membership registration." });
  }
});

/* -------------------------------------------------------------------------- */
/*                         ATTENDANCE & MEMBERSHIP                            */
/* -------------------------------------------------------------------------- */

// ADMIN: Get allowlisted member directory for attendance & SAA dropdowns (Cached for 60 mins)
app.get(
  "/api/attendance/members",
  requirePermission({ permission: PERMISSIONS.MEMBERS_READ_DIRECTORY }),
  async (req, res) => {
    try {
      const cached = getCache("attendanceMembers");
      if (cached) return res.json(cached);

      if (!db) throw new Error("Firestore database is not initialized.");

      // 1. Calculate Active Event
      let activeEventStr = "";
      const today = new Date();
      const todayStr = today.toISOString().split('T')[0];

      const eventsSnap = await db.collection("events").get();
      let closestEvent = null;
      let smallestTimeDiff = Infinity;
      const allEvents = [];

      eventsSnap.forEach(doc => {
        const ev = doc.data();
        if (ev.eventName) {
          allEvents.push(ev.eventName);
        }
        if (ev.date) {
          try {
            const evDate = new Date(ev.date);
            if (isNaN(evDate.getTime())) return;

            const evDateStr = evDate.toISOString().split('T')[0];

            if (evDateStr === todayStr) {
              activeEventStr = ev.eventName;
            } else {
              const diff = today.getTime() - evDate.getTime();
              if (diff > 0 && diff < smallestTimeDiff) {
                smallestTimeDiff = diff;
                closestEvent = ev.eventName;
              }
            }
          } catch (err) {
            // Skip invalid event dates safely
          }
        }
      });

      if (!activeEventStr && closestEvent) {
        activeEventStr = closestEvent;
      }

      // 2. Fetch Home Members (strictly allowlisted minimal directory fields; no phone/rollNumber/PII)
      const membersSnap = await db.collection("members").get();
      const homeMembers = membersSnap.docs.map(doc => {
        const data = doc.data();
        const firstName = data["First Name"] || data["Name"] || "";
        const lastName = data["Last Name"] || "";
        const fullName = `${firstName} ${lastName}`.replace(/\s+/g, ' ').trim();
        return {
          name: fullName,
          email: data["Email"] || data["email"] || "",
          department: data["Department"] || data["Branch"] || "",
          yearOfStudy: data["Year"] || data["Year of Study"] || "",
          division: data["Division"] || "",
        };
      });

      // 3. Fetch Ambassadorials (strictly allowlisted directory fields; no phone)
      const ambaSnap = await db.collection("ambassadorials").get();
      const ambassadorials = ambaSnap.docs.map(doc => {
        const data = doc.data();
        return {
          name: data.name || data.Name || "",
          email: data.email || data.Email || "",
          college: data.college || data.College || "",
        };
      });

      const responsePayload = {
        status: "success",
        activeEvent: activeEventStr,
        allEvents: allEvents,
        homeMembers: homeMembers,
        ambassadorials: ambassadorials,
        nonRotaractors: []
      };

      setCache("attendanceMembers", responsePayload);
      res.json(responsePayload);
    } catch (error) {
      console.error("Error fetching attendance members:", error);
      res.status(500).json({ status: "error", error: "Failed to fetch members." });
    }
  }
);

// AUTHENTICATED SELF-PROFILE: Fetch own allowlisted member profile via UID or verified unambiguous email
app.post(
  "/api/members/prefill",
  requirePermission({ permission: PERMISSIONS.MEMBERS_READ_SELF }),
  async (req, res) => {
    try {
      if (!db) throw new Error("Firestore database is not initialized.");

      const requesterUid = String(req.user.uid || "").trim();
      const requesterEmail = typeof req.user.email === "string" ? req.user.email.trim().toLowerCase() : "";
      const emailVerified = req.user.emailVerified === true;

      let newRegDocs = getCache("membersWebRegi");
      if (!newRegDocs) {
        const newRegSnapshot = await db.collection("membersWebRegi").get();
        newRegDocs = newRegSnapshot.docs.map(doc => ({ _docId: doc.id, ...doc.data() }));
        setCache("membersWebRegi", newRegDocs);
      }

      let oldRegDocs = getCache("membersOld");
      if (!oldRegDocs) {
        const oldRegSnapshot = await db.collection("members").get();
        oldRegDocs = oldRegSnapshot.docs.map(doc => ({ _docId: doc.id, ...doc.data() }));
        setCache("membersOld", oldRegDocs);
      }

      // 1. Prefer immutable Firebase UID mapping (client req.body identity fields are ignored)
      if (requesterUid) {
        const webUidMatches = newRegDocs.filter(
          data => data._docId === requesterUid || data.uid === requesterUid || data.firebaseUid === requesterUid
        );
        if (webUidMatches.length > 1) {
          return res.status(409).json({ found: false, error: "Ambiguous member record match." });
        }
        if (webUidMatches.length === 1) {
          return res.json({ found: true, data: pickPrefillFromWebDoc(webUidMatches[0], req.user.email) });
        }

        const oldUidMatches = oldRegDocs.filter(
          data => data._docId === requesterUid || data.uid === requesterUid || data.firebaseUid === requesterUid
        );
        if (oldUidMatches.length > 1) {
          return res.status(409).json({ found: false, error: "Ambiguous member record match." });
        }
        if (oldUidMatches.length === 1) {
          return res.json({ found: true, data: pickPrefillFromLegacyDoc(oldUidMatches[0], req.user.email) });
        }
      }

      // 2. Fallback to verified email mapping ONLY with email_verified === true and unambiguous single match
      if (!emailVerified || !requesterEmail) {
        return res.status(403).json({
          found: false,
          error: "Verified email or UID-linked member record required for profile prefill.",
        });
      }

      const webEmailMatches = newRegDocs.filter(data => {
        const candidates = [data.email, data.gsuiteId, data.personalEmail]
          .filter(v => typeof v === "string" && v.trim() !== "")
          .map(v => v.trim().toLowerCase());
        return candidates.includes(requesterEmail);
      });

      if (webEmailMatches.length > 1) {
        return res.status(409).json({ found: false, error: "Ambiguous member record match." });
      }
      if (webEmailMatches.length === 1) {
        return res.json({ found: true, data: pickPrefillFromWebDoc(webEmailMatches[0], req.user.email) });
      }

      const oldEmailMatches = oldRegDocs.filter(data => {
        const candidates = [data["Email"], data["email"], data["Gsuite ID"], data["Personal mail ID"]]
          .filter(v => typeof v === "string" && v.trim() !== "")
          .map(v => v.trim().toLowerCase());
        return candidates.includes(requesterEmail);
      });

      if (oldEmailMatches.length > 1) {
        return res.status(409).json({ found: false, error: "Ambiguous member record match." });
      }
      if (oldEmailMatches.length === 1) {
        return res.json({ found: true, data: pickPrefillFromLegacyDoc(oldEmailMatches[0], req.user.email) });
      }

      return res.json({ found: false });
    } catch (error) {
      console.error("Error prefilling member details:", error);
      res.status(500).json({ error: "Failed to prefill member details." });
    }
  }
);

// ADMIN: In-Memory Cache Diagnostics and Manual Purge
app.get(
  "/api/admin/security-audit",
  requirePermission({ permission: PERMISSIONS.ROLES_MANAGE }),
  async (req, res) => {
    try {
      const snap = await db.collection("security_audit_logs").orderBy("timestamp", "desc").limit(50).get();
      res.json({ logs: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
    } catch (error) {
      res.status(500).json({ error: "Failed to load security audit logs." });
    }
  }
);

app.get(
  "/api/admin/cache/stats",
  requirePermission({ permission: PERMISSIONS.SYSTEM_DIAGNOSTICS_READ }),
  (req, res) => {
    res.json(getCacheStats());
  }
);

app.post(
  "/api/admin/cache/clear",
  requirePermission({ permission: PERMISSIONS.CACHE_MANAGE }),
  (req, res) => {
    invalidateCache();
    res.json({ success: true, message: "All in-memory cache flushed successfully!" });
  }
);

// ADMIN: Sync Outbox Diagnostics and Bounded Reconciliation Retry
app.get(
  "/api/admin/sync/failures",
  requirePermission({ permission: PERMISSIONS.SYSTEM_DIAGNOSTICS_READ }),
  async (req, res) => {
    try {
      const failures = await listFailedSyncs(db);
      res.json({ failures });
    } catch (error) {
      res.status(500).json({ error: "Failed to load sync outbox records." });
    }
  }
);

app.post(
  "/api/admin/sync/:id/retry",
  requirePermission({ permission: PERMISSIONS.CACHE_MANAGE }),
  async (req, res) => {
    try {
      const result = await retryFailedSync({ db, outboxId: req.params.id, env, fetchImpl });
      if (!result.ok) {
        return res.status(502).json({ error: result.error, outboxId: result.outboxId });
      }
      res.json(result);
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 409) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: "Failed to retry sync record." });
    }
  }
);

app.delete(
  "/api/admin/sync/:id",
  requirePermission({ permission: PERMISSIONS.CACHE_MANAGE }),
  async (req, res) => {
    try {
      const ref = db.collection("sync_outbox").doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: "Sync record not found." });
      await ref.delete();
      res.json({ success: true, deletedId: req.params.id });
    } catch (error) {
      res.status(500).json({ error: "Failed to dismiss sync record." });
    }
  }
);

app.delete(
  "/api/admin/sync",
  requirePermission({ permission: PERMISSIONS.CACHE_MANAGE }),
  async (req, res) => {
    try {
      const failures = await listFailedSyncs(db);
      for (let i = 0; i < failures.length; i += 450) {
        const batch = db.batch();
        for (const item of failures.slice(i, i + 450)) {
          batch.delete(db.collection("sync_outbox").doc(item.id));
        }
        await batch.commit();
      }
      res.json({ success: true, cleared: failures.length });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear sync outbox." });
    }
  }
);

/*   PHASE 1: POA, REPORTS, CALENDARS, SAA STATUS, BUDGET, CERTIFICATES       */
/* -------------------------------------------------------------------------- */

const isExecutive = (user) =>
  user?.position === "PRESIDENT" || (Array.isArray(user?.roles) && user.roles.includes("TECHNICAL_CUSTODIAN"));

const hasAvenueAccess = (user, avenue) => {
  if (isExecutive(user)) return true;
  const assigned = Array.isArray(user?.assignedAvenues) ? user.assignedAvenues : [];
  if (assigned.length === 0 || assigned.includes("ALL")) return true;
  return assigned.includes(avenue);
};

app.get("/api/admin/poa", requirePermission({ permission: PERMISSIONS.POA_READ }), async (req, res) => {
  try {
    const snap = await db.collection("poas").orderBy("createdAt", "desc").limit(200).get();
    const items = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((item) => hasAvenueAccess(req.user, item.avenue));
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Failed to load POAs." });
  }
});

app.post("/api/admin/poa", requirePermission({ permission: PERMISSIONS.POA_WRITE }), async (req, res) => {
  try {
    const { eventName, avenue, targetDate, objectives, budgetEstimate } = req.body || {};
    if (!eventName || !avenue) return res.status(400).json({ error: "eventName and avenue are required." });
    const cleanAvenue = String(avenue).trim();
    if (!hasAvenueAccess(req.user, cleanAvenue)) {
      return res.status(403).json({ error: "You are not assigned to this avenue." });
    }
    const cleanTargetDate = String(targetDate || "").trim();
    if (cleanTargetDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanTargetDate)) {
      return res.status(400).json({ error: "targetDate must be YYYY-MM-DD." });
    }
    const doc = {
      eventName: String(eventName).trim().slice(0, 150),
      avenue: cleanAvenue.slice(0, 80),
      targetDate: cleanTargetDate,
      objectives: String(objectives || "").slice(0, 2000),
      budgetEstimate: String(budgetEstimate || "").slice(0, 60),
      createdBy: req.user.uid,
      createdByEmail: req.user.email || "",
      createdAt: new Date().toISOString(),
    };
    const ref = await db.collection("poas").add(doc);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: "Failed to save POA." });
  }
});

app.get("/api/admin/reports", requirePermission({ permission: PERMISSIONS.REPORTS_READ }), async (req, res) => {
  try {
    const snap = await db.collection("event_reports").orderBy("createdAt", "desc").limit(200).get();
    const items = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((item) => hasAvenueAccess(req.user, item.avenue));
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Failed to load reports." });
  }
});

app.post("/api/admin/reports", requirePermission({ permission: PERMISSIONS.REPORTS_WRITE }), async (req, res) => {
  try {
    const { eventName, avenue, eventDate, attendanceCount, summary, highlights } = req.body || {};
    if (!eventName) return res.status(400).json({ error: "eventName is required." });
    const cleanAvenue = String(avenue || "General").trim();
    if (!hasAvenueAccess(req.user, cleanAvenue)) {
      return res.status(403).json({ error: "You are not assigned to this avenue." });
    }
    const countNum = Number(attendanceCount || 0);
    if (!Number.isFinite(countNum) || countNum < 0 || countNum > 50000) {
      return res.status(400).json({ error: "attendanceCount must be between 0 and 50000." });
    }
    const doc = {
      eventName: String(eventName).trim().slice(0, 150),
      avenue: cleanAvenue.slice(0, 80),
      eventDate: String(eventDate || "").slice(0, 20),
      attendanceCount: countNum,
      summary: String(summary || "").slice(0, 3000),
      highlights: String(highlights || "").slice(0, 1500),
      createdBy: req.user.uid,
      createdByEmail: req.user.email || "",
      createdAt: new Date().toISOString(),
    };
    const ref = await db.collection("event_reports").add(doc);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: "Failed to save report." });
  }
});

app.get("/api/admin/calendar", requireAuth, async (req, res) => {
  try {
    const scope = req.query.scope === "core" ? "core" : "bod";
    const needed = scope === "core" ? PERMISSIONS.CALENDAR_CORE_READ : PERMISSIONS.CALENDAR_BOD_READ;
    if (!hasPermission(req.user, needed)) return res.status(403).json({ error: "Forbidden" });
    const snap = await db.collection("calendar_events").where("scope", "==", scope).limit(200).get();
    const items = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Failed to load calendar." });
  }
});

app.post("/api/admin/calendar", requireAuth, async (req, res) => {
  try {
    const { scope = "bod", title, date, avenue = "", notes = "" } = req.body || {};
    const cleanScope = scope === "core" ? "core" : "bod";
    const needed = cleanScope === "core" ? PERMISSIONS.CALENDAR_CORE_WRITE : PERMISSIONS.CALENDAR_BOD_WRITE;
    if (!hasPermission(req.user, needed)) return res.status(403).json({ error: "Forbidden" });
    if (!title || !date) return res.status(400).json({ error: "title and date are required." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
      return res.status(400).json({ error: "date must be YYYY-MM-DD." });
    }
    const doc = {
      scope: cleanScope,
      title: String(title).trim().slice(0, 150),
      date: String(date).trim(),
      avenue: String(avenue).trim().slice(0, 80),
      notes: String(notes).trim().slice(0, 1000),
      createdBy: req.user.uid,
      createdAt: new Date().toISOString(),
    };
    const ref = await db.collection("calendar_events").add(doc);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: "Failed to create calendar item." });
  }
});

app.delete("/api/admin/calendar/:id", requireAuth, async (req, res) => {
  try {
    const docRef = db.collection("calendar_events").doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Not found" });
    const scope = snap.data()?.scope === "core" ? "core" : "bod";
    const needed = scope === "core" ? PERMISSIONS.CALENDAR_CORE_WRITE : PERMISSIONS.CALENDAR_BOD_WRITE;
    if (!hasPermission(req.user, needed)) return res.status(403).json({ error: "Forbidden" });
    if (scope === "bod" && !isExecutive(req.user) && snap.data()?.createdBy !== req.user.uid) {
      return res.status(403).json({ error: "You can only delete your own BOD calendar entries." });
    }
    await docRef.delete();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete calendar item." });
  }
});

app.patch("/api/admin/saafine/:id/status", requirePermission({ permission: PERMISSIONS.SAA_FINES_WRITE }), async (req, res) => {
  try {
    const { status } = req.body || {};
    if (status !== "PAID" && status !== "UNPAID") {
      return res.status(400).json({ error: "status must be PAID or UNPAID." });
    }
    const cleanStatus = status;
    const fineRef = db.collection("saafine").doc(req.params.id);
    const snap = await fineRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Fine record not found." });
    await fineRef.update({
      status: cleanStatus,
      statusUpdatedAt: new Date().toISOString(),
      statusUpdatedBy: req.user.uid,
    });
    res.json({ success: true, id: req.params.id, status: cleanStatus });
  } catch (err) {
    res.status(500).json({ error: "Failed to update fine status." });
  }
});

app.get("/api/admin/budget", requirePermission({ permission: PERMISSIONS.FINANCE_READ }), async (req, res) => {
  try {
    const snap = await db.collection("event_budgets").orderBy("createdAt", "desc").limit(200).get();
    res.json({ items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  } catch (err) {
    res.status(500).json({ error: "Failed to load budget entries." });
  }
});

app.post("/api/admin/budget", requirePermission({ permission: PERMISSIONS.FINANCE_WRITE }), async (req, res) => {
  try {
    const { eventName, type = "EXPENSE", amount, description = "", receiptUrl = "" } = req.body || {};
    if (!eventName || amount === undefined) return res.status(400).json({ error: "eventName and amount are required." });
    if (type !== "INCOME" && type !== "EXPENSE") {
      return res.status(400).json({ error: "type must be INCOME or EXPENSE." });
    }
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt < 0 || amt > 10000000) {
      return res.status(400).json({ error: "amount must be between 0 and 10000000." });
    }
    const cleanReceipt = String(receiptUrl || "").trim();
    if (cleanReceipt && !/^https?:\/\//i.test(cleanReceipt)) {
      return res.status(400).json({ error: "receiptUrl must start with http:// or https://" });
    }
    const doc = {
      eventName: String(eventName).trim().slice(0, 150),
      type: type === "INCOME" ? "INCOME" : "EXPENSE",
      amount: amt,
      description: String(description).trim().slice(0, 500),
      receiptUrl: cleanReceipt,
      createdBy: req.user.uid,
      createdAt: new Date().toISOString(),
    };
    const ref = await db.collection("event_budgets").add(doc);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: "Failed to save budget entry." });
  }
});

app.post("/api/admin/certificates/approve", requirePermission({ permission: PERMISSIONS.CERTIFICATES_APPROVE }), async (req, res) => {
  try {
    const { eventName, memberEmail, memberName, certificateUrl = "" } = req.body || {};
    if (!eventName || !memberEmail) return res.status(400).json({ error: "eventName and memberEmail are required." });
    const cleanCertUrl = String(certificateUrl || "").trim();
    if (cleanCertUrl && !/^https?:\/\//i.test(cleanCertUrl)) {
      return res.status(400).json({ error: "certificateUrl must start with http:// or https://" });
    }
    const cleanEvent = String(eventName).trim().slice(0, 150);
    const cleanEmail = String(memberEmail).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Invalid memberEmail format." });
    }
    const existing = await db.collection("certificates").where("memberEmail", "==", cleanEmail).where("eventName", "==", cleanEvent).limit(1).get();
    if (!existing.empty) return res.status(409).json({ error: "Certificate already approved for this member and event." });
    const doc = {
      eventName: cleanEvent,
      memberEmail: cleanEmail,
      memberName: String(memberName || cleanEmail).trim().slice(0, 120),
      ...(cleanCertUrl ? { certificateUrl: cleanCertUrl } : {}),
      approvedBy: req.user.uid,
      approvedAt: new Date().toISOString(),
    };
    const ref = await db.collection("certificates").add(doc);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: "Failed to approve certificate." });
  }
});

app.get("/api/member/certificates", requireAuth, async (req, res) => {
  try {
    const email = String(req.user.email || "").toLowerCase();
    if (!email) return res.json({ items: [] });
    const snap = await db.collection("certificates").where("memberEmail", "==", email).limit(100).get();
    res.json({ items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  } catch (err) {
    res.status(500).json({ error: "Failed to load certificates." });
  }
});

const RECOVERY_TOKEN_PREFIX = "tr1.";
const RECOVERY_TOKEN_TTL_MS = 15 * 60 * 1000;

function signTechnicalRecoveryToken(sub, secret) {
  const payload = Buffer.from(
    JSON.stringify({ sub, scope: "technical_dashboard", exp: Date.now() + RECOVERY_TOKEN_TTL_MS }),
    "utf8"
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return `${RECOVERY_TOKEN_PREFIX}${payload}.${sig}`;
}

function verifyTechnicalRecoveryToken(token, secret) {
  if (typeof token !== "string" || !token.startsWith(RECOVERY_TOKEN_PREFIX) || !secret) return null;
  const rest = token.slice(RECOVERY_TOKEN_PREFIX.length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  const payload = rest.slice(0, dotIdx);
  const sig = rest.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed?.sub || parsed.scope !== "technical_dashboard" || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function requireTechnicalCustodian(req, res, next) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer " + RECOVERY_TOKEN_PREFIX)) {
    const rawToken = authHeader.slice("Bearer ".length).trim();
    const recoverySecret = process.env.TECHNICAL_RECOVERY_SECRET || "";
    const parsed = verifyTechnicalRecoveryToken(rawToken, recoverySecret);
    if (!parsed) {
      return res.status(401).json({ error: "Invalid or expired recovery session." });
    }
    req.user = {
      uid: `recovery:${parsed.sub}`,
      roles: ["TECHNICAL_CUSTODIAN"],
      isRecoverySession: true,
      disabled: false,
    };
    return next();
  }
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required. Please log in." });
  }
  if (req.user.disabled === true) {
    return res.status(403).json({ error: "Account is disabled." });
  }
  if (!Array.isArray(req.user.roles) || !req.user.roles.includes("TECHNICAL_CUSTODIAN")) {
    return res.status(403).json({ error: "Insufficient permissions." });
  }
  next();
}

app.post("/api/technical/recovery/google", async (req, res) => {
  const clientId = (process.env.GOOGLE_RECOVERY_CLIENT_ID || "").trim();
  const expectedSub = (process.env.GOOGLE_RECOVERY_SUB || "").trim();
  const recoverySecret = (process.env.TECHNICAL_RECOVERY_SECRET || "").trim();
  if (!clientId || !expectedSub || !recoverySecret) {
    return res.status(503).json({ error: "Google recovery sign-in is not configured." });
  }
  const idToken = typeof req.body?.idToken === "string" ? req.body.idToken.trim() : "";
  if (!idToken) {
    return res.status(400).json({ error: "Missing Google idToken." });
  }
  const correlationId = req.headers["x-correlation-id"] || `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const verifyFn =
      deps.verifyGoogleIdToken ||
      (async (token, aud) => {
        const client = new OAuth2Client(aud);
        const ticket = await client.verifyIdToken({ idToken: token, audience: aud });
        return ticket.getPayload();
      });
    const payload = await verifyFn(idToken, clientId);
    const actualSub = typeof payload?.sub === "string" ? payload.sub.trim() : "";
    const emailVerified = payload?.email_verified === true;
    const subBuf = Buffer.from(actualSub, "utf8");
    const expectedBuf = Buffer.from(expectedSub, "utf8");
    const subMatch = emailVerified && subBuf.length === expectedBuf.length && crypto.timingSafeEqual(subBuf, expectedBuf);

    if (!subMatch) {
      if (db) {
        await db.collection("security_audit_logs").add({
          actorUid: actualSub ? `google:${actualSub}` : "unknown",
          action: "TECHNICAL_RECOVERY_DENIED",
          resource: "technical_recovery",
          timestamp: new Date().toISOString(),
          outcome: "DENIED",
          correlationId,
        });
      }
      return res.status(403).json({ error: "Google account is not authorized for technical recovery." });
    }

    if (db) {
      await db.collection("security_audit_logs").add({
        actorUid: `recovery:${actualSub}`,
        action: "TECHNICAL_RECOVERY_LOGIN",
        resource: "technical_recovery",
        timestamp: new Date().toISOString(),
        outcome: "SUCCESS",
        correlationId,
      });
    }
    const token = signTechnicalRecoveryToken(actualSub, recoverySecret);
    return res.json({ token, expiresInSeconds: Math.floor(RECOVERY_TOKEN_TTL_MS / 1000) });
  } catch {
    return res.status(401).json({ error: "Invalid Google ID token." });
  }
});

app.use((req, res, next) => {
  const traps = ["/wp-login.php", "/.env", "/phpmyadmin", "/api/admin/export-db"];
  if (traps.includes(req.path.toLowerCase())) {
    if (db) {
      db.collection("security_audit_logs").add({
        actorUid: `ip:${req.ip || "unknown"}`,
        action: "HONEYPOT_TRIGGERED",
        resource: req.path,
        userAgent: String(req.headers["user-agent"] || "").slice(0, 120),
        timestamp: new Date().toISOString(),
        outcome: "BLOCKED",
      }).catch(() => {});
    }
    return res.status(404).json({ error: "Not found" });
  }
  next();
});

app.get(
  "/api/technical/dashboard",
  requireTechnicalCustodian,
  requirePermission({ permission: PERMISSIONS.TECHNICAL_DASHBOARD_READ }),
  async (req, res) => {
    const correlationId = req.headers["x-correlation-id"] || `tech-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const failures = db ? await listFailedSyncs(db) : [];
      if (db) {
        await db.collection("security_audit_logs").add({
          actorUid: req.user.uid,
          action: "TECHNICAL_DASHBOARD_VIEW",
          resource: "technical_dashboard",
          timestamp: new Date().toISOString(),
          outcome: "SUCCESS",
          correlationId,
        });
      }
      res.json({
        health: {
          status: "OK",
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString(),
        },
        system: {
          nodeVersion: process.version,
          platform: process.platform,
          environment: process.env.NODE_ENV || "development",
          version: "1.0.0",
        },
        cache: getCacheStats(),
        securityPosture: {
          nistCsf: {
            identify: "Asset inventory & Firestore limits active",
            protect: "Zero hardcoded non-President RBAC + avenue scoping",
            detect: "SIEM security_audit_logs active",
            respond: "15-min tr1. Google OAuth recovery",
            recover: "In-memory cache flush + sync outbox retry",
          },
          owaspTop10: {
            A01_BrokenAccessControl: "ENFORCED",
            A02_CryptographicFailures: process.env.BREVO_API_KEY ? "HTTPS_BREVO_ACTIVE" : "SMTP_FALLBACK",
            A03_InjectionXSS: "VALIDATED",
            A07_AuthFailures: "FIREBASE_ID_TOKEN",
            A09_SecurityLogging: "SIEM_ACTIVE",
          },
        },
        sync: {
          failedCount: failures.length,
          failures,
        },
        effectivePermissions: expandUserPermissions(req.user),
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to load technical dashboard." });
    }
  }
);

app.get(
  "/api/technical/audit",
  requireTechnicalCustodian,
  requirePermission({ permission: PERMISSIONS.SECURITY_AUDIT_READ }),
  async (req, res) => {
    const correlationId = req.headers["x-correlation-id"] || `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      let auditLogs = [];
      let custodianRecords = [];
      if (db) {
        const auditSnap = await db.collection("security_audit_logs").get();
        auditLogs = auditSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() || {}) }))
          .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
          .slice(0, 50);

        const custodianSnap = await db.collection("technical_custodians").get();
        custodianRecords = custodianSnap.docs.map((d) => {
          const data = d.data() || {};
          return {
            uid: d.id,
            role: data.role || "TECHNICAL_CUSTODIAN",
            active: data.active === true,
            authorizedBy: data.authorizedBy || null,
            updatedAt: data.updatedAt || null,
          };
        });

        await db.collection("security_audit_logs").add({
          actorUid: req.user.uid,
          action: "SECURITY_AUDIT_VIEW",
          resource: "security_audit_logs",
          timestamp: new Date().toISOString(),
          outcome: "SUCCESS",
          correlationId,
        });
      }
      res.json({ auditLogs, custodianRecords });
    } catch (error) {
      res.status(500).json({ error: "Failed to load security audit records." });
    }
  }
);

// ADMIN: Submit attendance (Zod validation, duplicate prevention, atomic transaction, outbox sync)
app.post(
  "/api/attendance",
  requirePermission({ permission: PERMISSIONS.ATTENDANCE_WRITE }),
  async (req, res) => {
    try {
      const parsed = parseWithZod(AttendanceSubmitSchema, req.body);
      const eventName = parsed.event;
      const idempotencyKey =
        parsed.idempotencyKey || String(req.get("Idempotency-Key") || "").trim();

      const attendeeIdentityKey = (a) => {
        const em = String(a.email || "").trim().toLowerCase();
        return em ? `email:${em}` : `name:${String(a.name || "").trim().toLowerCase()}`;
      };

      // Reject duplicates inside the same submission batch
      const batchSeen = new Set();
      const sanitizedAttendees = [];
      for (const raw of parsed.attendees) {
        const key = attendeeIdentityKey(raw);
        if (batchSeen.has(key)) {
          return res.status(400).json({ error: `Duplicate attendee in submission: ${raw.name}` });
        }
        batchSeen.add(key);
        sanitizedAttendees.push({
          memberId: raw.memberId || "",
          name: raw.name,
          email: raw.email || "",
          type: raw.type || "",
          club: raw.club || raw.otherClub || "",
          department: raw.department || "",
          division: raw.division || "",
        });
      }

      const markedAt = new Date().toISOString();
      const auditActor = {
        uid: req.user.uid,
        email: req.user.email || "",
        position: req.user.position || "",
        markedAt,
      };

      const payloadHash = crypto
        .createHash("sha256")
        .update(canonicalJsonStringify({ eventName, attendees: sanitizedAttendees }))
        .digest("hex");

      let auditRecordId = null;
      let stagedOutboxId = null;
      let txReplayedResponse = null;

      if (db) {
        // Resolve stable memberId from synced members directory so attendance persists across email edits
        const knownMemberEmails = new Set();
        const knownMemberNames = new Set();
        const memberIdByEmail = new Map();
        const memberIdByName = new Map();
        const membersSnap = await db.collection("members").get();
        membersSnap.forEach((doc) => {
          const d = doc.data() || {};
          const stableId = typeof d.memberId === "string" && d.memberId.trim() ? d.memberId.trim() : doc.id;
          const em = String(d["Email"] || d["email"] || "").trim().toLowerCase();
          const fn = `${d["First Name"] || d["Name"] || ""} ${d["Last Name"] || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
          if (em) {
            knownMemberEmails.add(em);
            memberIdByEmail.set(em, stableId);
          }
          if (fn) {
            knownMemberNames.add(fn);
            memberIdByName.set(fn, stableId);
          }
        });

        const attendanceDocRef = db.collection("attendance").doc(eventName);
        const auditDocRef = db.collection("attendance_audit_logs").doc();
        const idemRef = idempotencyKey
          ? db
              .collection("idempotency_keys")
              .doc(`att_${crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24)}`)
          : null;
        auditRecordId = auditDocRef.id;

        const firestoreAttendees = sanitizedAttendees.map((a) => {
          const emailLower = String(a.email || "").trim().toLowerCase();
          const nameLower = String(a.name || "").trim().toLowerCase();
          const resolvedMemberId =
            (a.memberId && String(a.memberId).trim()) ||
            (emailLower && memberIdByEmail.get(emailLower)) ||
            (nameLower && memberIdByName.get(nameLower)) ||
            null;
          return {
            memberId: resolvedMemberId,
            name: a.name,
            email: a.email,
            timestamp: markedAt,
            markedByUid: auditActor.uid,
            markedByPosition: auditActor.position,
            verifiedDirectoryMember:
              Boolean(resolvedMemberId) ||
              (emailLower && knownMemberEmails.has(emailLower)) ||
              knownMemberNames.has(nameLower),
          };
        });

        const auditRecord = {
          eventName,
          actorUid: auditActor.uid,
          actorEmail: auditActor.email,
          actorPosition: auditActor.position,
          markedAt,
          attendeeCount: firestoreAttendees.length,
          attendeeNames: firestoreAttendees.map((a) => a.name),
          attendeeEmails: firestoreAttendees.map((a) => a.email).filter(Boolean),
        };

        txReplayedResponse = await db.runTransaction(async (tx) => {
          if (idemRef) {
            const idemSnap = await tx.get(idemRef);
            if (idemSnap.exists) {
              const prev = idemSnap.data() || {};
              if (prev.payloadHash !== payloadHash) {
                const err = new Error("Idempotency key already used with different attendance list.");
                err.statusCode = 409;
                throw err;
              }
              return prev.response;
            }
          }

          const existingSnap = await tx.get(attendanceDocRef);
          const existingData = existingSnap.exists ? existingSnap.data() || {} : {};
          const existingAttendees = Array.isArray(existingData.attendees) ? existingData.attendees : [];
          const existingAuditLogs = Array.isArray(existingData.auditLogs) ? existingData.auditLogs : [];

          const alreadyMarkedKeys = new Set(existingAttendees.map(attendeeIdentityKey));
          const duplicateEntry = firestoreAttendees.find((a) => alreadyMarkedKeys.has(attendeeIdentityKey(a)));
          if (duplicateEntry) {
            const dupErr = new Error(`Duplicate attendance entry already logged for: ${duplicateEntry.name}`);
            dupErr.statusCode = 409;
            dupErr.reason = "DUPLICATE_ATTENDANCE";
            throw dupErr;
          }

          const responsePayload = {
            status: "success",
            message: "Attendance logged atomically to Firestore (syncing to sheets in background)",
            markedCount: sanitizedAttendees.length,
            markedBy: auditActor.uid,
            auditId: auditRecordId,
          };

          tx.set(
            attendanceDocRef,
            {
              eventName,
              updatedAt: markedAt,
              lastMarkedBy: auditActor,
              attendees: [...existingAttendees, ...firestoreAttendees],
              auditLogs: [
                ...existingAuditLogs,
                {
                  ...auditActor,
                  attendeeCount: firestoreAttendees.length,
                  auditDocId: auditRecordId,
                },
              ],
            },
            { merge: true }
          );

          tx.set(auditDocRef, auditRecord);
          if (idemRef) {
            tx.set(idemRef, { payloadHash, response: responsePayload, createdAt: markedAt });
          }

          const staged = stageOutboxInTransaction({
            tx,
            db,
            operationType: "attendance_submit",
            entityId: `${eventName}_${auditRecordId || markedAt}`,
            urlEnvName: "APPS_SCRIPT_ATTENDANCE_URL",
            secretEnvName: "APPS_SCRIPT_ATTENDANCE_SECRET",
            secretFieldName: "pin",
            payload: {
              event: eventName,
              attendees: sanitizedAttendees,
              markedBy: auditActor,
            },
            contentType: "text/plain;charset=utf-8",
            nowIso: markedAt,
          });
          stagedOutboxId = staged.outboxId;

          return null;
        });
      }

      if (txReplayedResponse) {
        return res.json(txReplayedResponse);
      }

      res.json({
        status: "success",
        message: "Attendance logged atomically to Firestore (syncing to sheets in background)",
        markedCount: sanitizedAttendees.length,
        markedBy: auditActor.uid,
        auditId: auditRecordId,
      });

      void dispatchAppsScriptSync({
        db,
        operationType: "attendance_submit",
        entityId: `${eventName}_${auditRecordId || markedAt}`,
        outboxId: stagedOutboxId,
        urlEnvName: "APPS_SCRIPT_ATTENDANCE_URL",
        secretEnvName: "APPS_SCRIPT_ATTENDANCE_SECRET",
        secretFieldName: "pin",
        payload: {
          event: eventName,
          attendees: sanitizedAttendees,
          markedBy: auditActor,
        },
        contentType: "text/plain;charset=utf-8",
        env,
        fetchImpl,
      });
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 409) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error("Error submitting attendance:", error);
      res.status(500).json({ error: "Failed to submit attendance." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/*                         EVENTS DRIVE & FEEDBACK                            */
/* -------------------------------------------------------------------------- */

// READ Events Drive
app.get("/getEventsDrive", async (req, res) => {
  try {
    const events = await readEventsDrive();
    res.json(events);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch EventsDrive data." });
  }
});

// PUBLIC submit Event Feedback (Zod validated)
app.post("/addFeedBack", async (req, res) => {
  try {
    const parsed = parseWithZod(FeedBackSchema, req.body);

    const result = await appendFeedBack(parsed);
    if (!result) {
      return res.status(500).json({ error: "Failed to append FeedBack data." });
    }

    res.json({ message: "FeedBack added successfully (Dual-Synced)", updates: result });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: "Server error while adding FeedBack." });
  }
});

  // 404 Handler for unmatched routes
  app.use((req, res) => {
    res.status(404).json({ error: "Endpoint not found." });
  });

  // Centralized Error Handler (safe responses; never leaks stack traces or secrets)
  app.use((err, req, res, _next) => {
    if (res.headersSent) return;

    if (err.type === "entity.too.large" || err.status === 413 || err.statusCode === 413) {
      return res.status(413).json({ error: "Request payload exceeds allowed size limit." });
    }

    if (err instanceof SyntaxError && (err.type === "entity.parse.failed" || err.status === 400)) {
      return res.status(400).json({ error: "Malformed JSON request body." });
    }

    const status = Number(err.statusCode || err.status) || 500;
    if (status >= 400 && status < 500) {
      return res.status(status).json({ error: err.message || "Request rejected." });
    }

    console.error(`[Error] ${req.method} ${req.path}: ${err.message}`);
    return res.status(500).json({ error: "Internal server error." });
  });

  return app;
}

const app = createApp();
export { app };
export default app;

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/* -------------------------------------------------------------------------- */
if (isMainModule) {
  const envCheck = validateStartupEnv(process.env);
  if (!envCheck.ok) {
    console.warn(`[Startup Env Warning] ${envCheck.errors.join(" | ")}`);
  }
  for (const w of envCheck.warnings) {
    console.warn(`[Startup Env Notice] ${w}`);
  }

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`RctcetBackend running with Strict Privilege Boundaries on http://localhost:${PORT}`);
  });
}