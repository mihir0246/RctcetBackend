import crypto from "node:crypto";
import { auth as defaultAuth, db as defaultDb } from "./firebase.js";

const RECOVERY_TOKEN_PREFIX = "tr1.";

export function verifyTechnicalRecoveryToken(token, secret) {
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
    const expectedSub = (process.env.GOOGLE_RECOVERY_SUB || "").trim();
    if (
      !parsed?.sub ||
      !expectedSub ||
      parsed.sub !== expectedSub ||
      parsed.scope !== "technical_dashboard" ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Centralized Phase 0 Named Permissions.
 * Club positions are mapped centrally below; avoid duplicating ad-hoc role lists in routes.
 */
export const PERMISSIONS = Object.freeze({
  MEMBERS_READ_SELF: "members:read:self",
  MEMBERS_READ_DIRECTORY: "members:read:directory",
  ATTENDANCE_READ: "attendance:read",
  ATTENDANCE_WRITE: "attendance:write",
  ATTENDANCE_VISIBILITY_MANAGE: "attendance:visibility:manage",
  SAA_FINES_READ: "saa:fines:read",
  SAA_FINES_WRITE: "saa:fines:write",
  FINANCE_READ: "finance:read",
  FINANCE_WRITE: "finance:write",
  ROLES_MANAGE: "roles:manage",
  SYSTEM_DIAGNOSTICS_READ: "system:diagnostics:read",
  CACHE_MANAGE: "cache:manage",
  EVENTS_MANAGE: "events:manage",
  HRD_READ: "hrd:read",
  CONTACT_READ: "contact:read",
  TECHNICAL_DASHBOARD_READ: "technical:dashboard:read",
  SECURITY_AUDIT_READ: "security:audit:read",
});

/**
 * Exact existing privilege boundaries expressed via named permissions.
 * IMPORTANT: Do not expand any position's access during Phase 0 containment.
 */
export const POSITION_PERMISSIONS = Object.freeze({
  PRESIDENT: ["*"],
  SECRETARY: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.ATTENDANCE_READ,
    PERMISSIONS.ATTENDANCE_WRITE,
    PERMISSIONS.ATTENDANCE_VISIBILITY_MANAGE,
    PERMISSIONS.SYSTEM_DIAGNOSTICS_READ,
    PERMISSIONS.CACHE_MANAGE,
    PERMISSIONS.EVENTS_MANAGE,
    PERMISSIONS.HRD_READ,
    PERMISSIONS.CONTACT_READ,
  ],
  JOINT_SECRETARY: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.ATTENDANCE_READ,
    PERMISSIONS.ATTENDANCE_WRITE,
    PERMISSIONS.SYSTEM_DIAGNOSTICS_READ,
    PERMISSIONS.CACHE_MANAGE,
    PERMISSIONS.EVENTS_MANAGE,
    PERMISSIONS.CONTACT_READ,
  ],
  VICE_PRESIDENT: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.SYSTEM_DIAGNOSTICS_READ,
    PERMISSIONS.CACHE_MANAGE,
    PERMISSIONS.EVENTS_MANAGE,
    PERMISSIONS.CONTACT_READ,
  ],
  TECH_LEAD: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.SYSTEM_DIAGNOSTICS_READ,
    PERMISSIONS.CACHE_MANAGE,
    PERMISSIONS.EVENTS_MANAGE,
    PERMISSIONS.CONTACT_READ,
  ],
  SAA: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.SAA_FINES_READ,
    PERMISSIONS.SAA_FINES_WRITE,
    PERMISSIONS.HRD_READ,
  ],
  CPF: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.FINANCE_READ,
    PERMISSIONS.FINANCE_WRITE,
  ],
  CP_HRD: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.HRD_READ,
  ],
  PR_HEAD: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.CONTACT_READ,
  ],
  GBM: [PERMISSIONS.MEMBERS_READ_SELF],
  MEMBER: [PERMISSIONS.MEMBERS_READ_SELF],
  CORE: [PERMISSIONS.MEMBERS_READ_SELF],
  AVENUE_DIRECTOR: [PERMISSIONS.MEMBERS_READ_SELF],
});

export const ROLE_PERMISSIONS = Object.freeze({
  MASTER_ADMIN: ["*"],
  SECRETARY: POSITION_PERMISSIONS.SECRETARY,
  JOINT_SECRETARY: POSITION_PERMISSIONS.JOINT_SECRETARY,
  VICE_PRESIDENT: POSITION_PERMISSIONS.VICE_PRESIDENT,
  TECH_LEAD: POSITION_PERMISSIONS.TECH_LEAD,
  SAA: POSITION_PERMISSIONS.SAA,
  FINANCE: POSITION_PERMISSIONS.CPF,
  MEMBER: [PERMISSIONS.MEMBERS_READ_SELF],
  TECHNICAL_CUSTODIAN: [
    PERMISSIONS.MEMBERS_READ_SELF,
    PERMISSIONS.MEMBERS_READ_DIRECTORY,
    PERMISSIONS.ATTENDANCE_READ,
    PERMISSIONS.ATTENDANCE_WRITE,
    PERMISSIONS.ATTENDANCE_VISIBILITY_MANAGE,
    PERMISSIONS.SAA_FINES_READ,
    PERMISSIONS.SAA_FINES_WRITE,
    PERMISSIONS.FINANCE_READ,
    PERMISSIONS.FINANCE_WRITE,
    PERMISSIONS.ROLES_MANAGE,
    PERMISSIONS.SYSTEM_DIAGNOSTICS_READ,
    PERMISSIONS.CACHE_MANAGE,
    PERMISSIONS.EVENTS_MANAGE,
    PERMISSIONS.HRD_READ,
    PERMISSIONS.CONTACT_READ,
    PERMISSIONS.TECHNICAL_DASHBOARD_READ,
    PERMISSIONS.SECURITY_AUDIT_READ,
  ],
});

export const POSITION_TO_DEFAULT_ROLES = Object.freeze({
  PRESIDENT: ["MASTER_ADMIN", "MEMBER"],
  SECRETARY: ["SECRETARY", "MEMBER"],
  JOINT_SECRETARY: ["JOINT_SECRETARY", "MEMBER"],
  VICE_PRESIDENT: ["VICE_PRESIDENT", "MEMBER"],
  TECH_LEAD: ["TECH_LEAD", "MEMBER"],
  SAA: ["SAA", "MEMBER"],
  CPF: ["FINANCE", "MEMBER"],
  CP_HRD: ["MEMBER"],
  PR_HEAD: ["MEMBER"],
  AVENUE_DIRECTOR: ["MEMBER"],
  CORE: ["MEMBER"],
  GBM: ["MEMBER"],
  MEMBER: ["MEMBER"],
});

export const ALLOWED_POSITIONS = Object.freeze(Object.keys(POSITION_PERMISSIONS));
export const ALLOWED_ROLES = Object.freeze(Object.keys(ROLE_PERMISSIONS));
export const ALLOWED_MEMBERSHIP_STATUSES = Object.freeze(["ACTIVE", "INACTIVE", "ALUMNI", "NONE"]);

/**
 * Membership gate separated from Firebase Auth & administrative roles:
 * having a Firebase Auth account alone never confers active membership.
 */
export function isActiveMember(user) {
  if (!user || user.disabled === true) return false;
  const memberId = typeof user.memberId === "string" ? user.memberId.trim() : "";
  const status = String(user.membershipStatus || "NONE").trim().toUpperCase();
  return Boolean(memberId && status === "ACTIVE");
}

/**
 * Resolves the effective permission set for an authenticated user.
 */
export function resolveUserPermissions(user) {
  if (!user || user.disabled === true) {
    return new Set();
  }

  const perms = new Set([PERMISSIONS.MEMBERS_READ_SELF]);
  const normalizedPosition = String(user.position || "").trim().toUpperCase();
  const roles = Array.isArray(user.roles)
    ? user.roles.map((r) => String(r || "").trim().toUpperCase())
    : [];

  for (const perm of POSITION_PERMISSIONS[normalizedPosition] || []) {
    perms.add(perm);
  }

  for (const role of roles) {
    for (const perm of ROLE_PERMISSIONS[role] || []) {
      perms.add(perm);
    }
  }

  // President-controlled per-user permission overrides
  if (Array.isArray(user.extraPermissions)) {
    for (const perm of user.extraPermissions) {
      if (typeof perm === "string" && perm.trim()) {
        perms.add(perm.trim());
      }
    }
  }
  if (Array.isArray(user.revokedPermissions) && !perms.has("*")) {
    for (const perm of user.revokedPermissions) {
      if (typeof perm === "string" && perm.trim()) {
        perms.delete(perm.trim());
      }
    }
  }

  return perms;
}

export function hasPermission(user, permission) {
  if (!permission) return false;
  const perms = resolveUserPermissions(user);
  return perms.has("*") || perms.has(permission);
}

/**
 * Expands wildcards into concrete sorted permission identifiers for frontend UI consumption.
 */
export function expandUserPermissions(user) {
  const perms = resolveUserPermissions(user);
  if (perms.has("*")) {
    return Object.values(PERMISSIONS).sort();
  }
  return Array.from(perms).sort();
}

/**
 * Factory for auth middlewares (supports dependency injection for unit/integration tests).
 */
export function createAuthMiddleware({ auth = defaultAuth, db = defaultDb } = {}) {
  /**
   * Middleware to verify Firebase ID Token (Bearer Token) with revocation checks.
   * Attaches immutable uid, verified email flags, position, roles, and assignedAvenues to req.user.
   */
  async function verifyAuth(req, res, next) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      req.user = null;
      return next();
    }

    const idToken = authHeader.slice("Bearer ".length).trim();
    if (!idToken) {
      req.user = null;
      return next();
    }

    if (idToken.startsWith(RECOVERY_TOKEN_PREFIX)) {
      const parsed = verifyTechnicalRecoveryToken(idToken, process.env.TECHNICAL_RECOVERY_SECRET || "");
      if (!parsed) {
        req.user = null;
        return next();
      }
      req.user = {
        uid: `recovery:${parsed.sub}`,
        email: "",
        emailVerified: true,
        position: "GBM",
        roles: ["TECHNICAL_CUSTODIAN"],
        assignedAvenues: [],
        memberId: null,
        membershipStatus: "NONE",
        disabled: false,
        isRecoverySession: true,
        name: "Technical Recovery",
      };
      return next();
    }

    if (!auth) {
      req.user = null;
      return next();
    }

    try {
      // Enforce checkRevoked = true so revoked or disabled Firebase sessions are rejected
      const decodedToken = await auth.verifyIdToken(idToken, true);
      const { uid } = decodedToken;
      const tokenEmail = typeof decodedToken.email === "string" ? decodedToken.email : "";

      let userProfile = {
        uid,
        email: tokenEmail,
        emailVerified: Boolean(decodedToken.email_verified),
        position: "GBM",
        roles: ["MEMBER"],
        assignedAvenues: [],
        memberId: null,
        membershipStatus: "NONE",
        disabled: false,
        name: decodedToken.name || (tokenEmail ? tokenEmail.split("@")[0] : uid),
      };

      if (decodedToken.disabled === true) {
        req.user = null;
        return next();
      }

      if (db) {
        const userDoc = await db.collection("users").doc(uid).get();
        if (userDoc.exists) {
          const docData = userDoc.data() || {};
          // Allowlist only trusted RBAC/profile attributes from users/{uid};
          // never accept ad-hoc permissions arrays or overwrite token uid/emailVerified
          const rawPos = typeof docData.position === "string" ? docData.position.trim().toUpperCase() : "";
          const validPos = ALLOWED_POSITIONS.includes(rawPos) ? rawPos : "GBM";
          const rawRoles = Array.isArray(docData.roles)
            ? docData.roles
                .map((r) => String(r || "").trim().toUpperCase())
                .filter((r) => ALLOWED_ROLES.includes(r))
            : ["MEMBER"];

          const rawStatus =
            typeof docData.membershipStatus === "string"
              ? docData.membershipStatus.trim().toUpperCase()
              : "NONE";
          const validMembershipStatus = ALLOWED_MEMBERSHIP_STATUSES.includes(rawStatus)
            ? rawStatus
            : "NONE";
          const validMemberId =
            typeof docData.memberId === "string" && docData.memberId.trim()
              ? docData.memberId.trim()
              : null;

          userProfile = {
            uid,
            email: tokenEmail || (typeof docData.email === "string" ? docData.email : ""),
            emailVerified: Boolean(decodedToken.email_verified),
            position: validPos,
            roles: rawRoles.length > 0 ? rawRoles : ["MEMBER"],
            assignedAvenues: Array.isArray(docData.assignedAvenues)
              ? docData.assignedAvenues.filter((a) => typeof a === "string")
              : [],
            memberId: validMemberId,
            membershipStatus: validMembershipStatus,
            disabled: docData.disabled === true,
            name: typeof docData.name === "string" && docData.name.trim()
              ? docData.name.trim()
              : userProfile.name,
          };
        }

        if (userProfile.disabled !== true) {
          let isTechnicalCustodian = false;
          const envCustodianUid = typeof process.env.TECHNICAL_KEY === "string"
            ? process.env.TECHNICAL_KEY.trim()
            : "";
          const custodianDoc = await db.collection("technical_custodians").doc(uid).get();
          if (custodianDoc.exists) {
            const custodianData = custodianDoc.data() || {};
            isTechnicalCustodian =
              custodianData.active === true &&
              custodianData.role === "TECHNICAL_CUSTODIAN";
          } else if (envCustodianUid && uid === envCustodianUid) {
            isTechnicalCustodian = true;
          }

          if (isTechnicalCustodian && !userProfile.roles.includes("TECHNICAL_CUSTODIAN")) {
            userProfile.roles = [...userProfile.roles, "TECHNICAL_CUSTODIAN"];
          }
        }
      }

      req.user = userProfile;
      next();
    } catch (error) {
      console.warn(`[verifyAuth] Token rejected on ${req.method} ${req.path}: ${error.code || error.message}`);
      req.user = null;
      next();
    }
  }

  /**
   * Middleware enforcing mandatory authentication and active account status.
   */
  function requireAuth(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required. Please log in." });
    }
    if (req.user.disabled === true) {
      return res.status(403).json({ error: "Account is disabled." });
    }
    next();
  }

  /**
   * Middleware restricting member portal / member-only endpoints strictly to verified ACTIVE roster members.
   * Rejects INACTIVE/ALUMNI accounts and non-roster Firebase Auth accounts with 403.
   */
  function requireActiveMember(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required. Please log in." });
    }
    if (req.user.disabled === true) {
      return res.status(403).json({ error: "Account is disabled." });
    }
    if (!isActiveMember(req.user)) {
      return res.status(403).json({
        error: "Active RCTCET roster membership is required to access this resource.",
        code: "MEMBERSHIP_INACTIVE",
      });
    }
    next();
  }

  /**
   * Strict Permission Middleware enforcing centralized permissions and legacy boundary flags.
   */
  function requirePermission({
    permission = null,
    allowedPositions = [],
    requiredAvenue = null,
    isSaaOnly = false,
    isFinanceOnly = false,
    isMasterAdminOnly = false,
  } = {}) {
    return (req, res, next) => {
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required." });
      }
      if (req.user.disabled === true) {
        return res.status(403).json({ error: "Account is disabled." });
      }

      const { position, assignedAvenues = [], roles = [] } = req.user;
      const normalizedPosition = String(position || "").trim().toUpperCase();
      const normalizedRoles = Array.isArray(roles)
        ? roles.map((r) => String(r || "").trim().toUpperCase())
        : [];

      // Default-deny when no explicit authorization rule or permission is specified
      if (
        !permission &&
        !isMasterAdminOnly &&
        !isSaaOnly &&
        !isFinanceOnly &&
        (!Array.isArray(allowedPositions) || allowedPositions.length === 0) &&
        !requiredAvenue
      ) {
        return res.status(403).json({ error: "Access denied. Explicit permission policy required." });
      }

      // Named permission check (preferred centralized RBAC entry point)
      if (permission) {
        if (hasPermission(req.user, permission)) {
          return next();
        }
        return res.status(403).json({ error: `Access denied. Missing required permission: ${permission}` });
      }

      // Master Admin Override: PRESIDENT has full master access to everything
      if (normalizedPosition === "PRESIDENT" || normalizedRoles.includes("MASTER_ADMIN")) {
        return next();
      }

      // Master Admin Only routes (e.g. Master Role Assignment)
      if (isMasterAdminOnly) {
        return res.status(403).json({ error: "Access denied. Restricted strictly to the President." });
      }

      // SAA Only routes (Strictly SAA & PRESIDENT only; no CPF or others)
      if (isSaaOnly) {
        if (normalizedPosition === "SAA" || normalizedRoles.includes("SAA")) {
          return next();
        }
        return res.status(403).json({ error: "Access denied. Restricted strictly to SAA and President." });
      }

      // Finance Only routes (Strictly CPF & PRESIDENT only; no SAA or others)
      if (isFinanceOnly) {
        if (normalizedPosition === "CPF" || normalizedRoles.includes("FINANCE")) {
          return next();
        }
        return res.status(403).json({ error: "Access denied. Restricted strictly to CPF and President." });
      }

      // Secretary access (High executive access)
      if (normalizedPosition === "SECRETARY" || normalizedRoles.includes("SECRETARY")) {
        return next();
      }

      // Joint Secretary access (Limited executive access)
      if (normalizedPosition === "JOINT_SECRETARY" || normalizedRoles.includes("JOINT_SECRETARY")) {
        if (allowedPositions.includes("JOINT_SECRETARY") || allowedPositions.length === 0) {
          return next();
        }
      }

      // Check specific allowed positions
      if (allowedPositions.length > 0) {
        const hasPosition = allowedPositions.some(
          (pos) => pos.toUpperCase() === normalizedPosition || normalizedRoles.includes(pos.toUpperCase())
        );
        if (hasPosition) {
          return next();
        }
      }

      // Check avenue match
      if (requiredAvenue) {
        const hasAvenue =
          assignedAvenues.includes("ALL") ||
          assignedAvenues.some((av) => av.toLowerCase() === requiredAvenue.toLowerCase());
        if (hasAvenue) {
          return next();
        }
      }

      return res.status(403).json({ error: "Access denied. Insufficient position or avenue permissions." });
    };
  }

  return { verifyAuth, requireAuth, requireActiveMember, requirePermission };
}

const defaultMiddlewares = createAuthMiddleware();
export const verifyAuth = defaultMiddlewares.verifyAuth;
export const requireAuth = defaultMiddlewares.requireAuth;
export const requireActiveMember = defaultMiddlewares.requireActiveMember;
export const requirePermission = defaultMiddlewares.requirePermission;
