import { auth as defaultAuth, db as defaultDb } from "./firebase.js";
import { ALLOWED_POSITIONS, ALLOWED_ROLES, POSITION_TO_DEFAULT_ROLES, expandUserPermissions } from "./authMiddleware.js";

const ELEVATED_ROLES = new Set([
  "MASTER_ADMIN",
  "SECRETARY",
  "JOINT_SECRETARY",
  "VICE_PRESIDENT",
  "SAA",
  "FINANCE",
]);

export function createRolesService({ auth = defaultAuth, db = defaultDb } = {}) {
  /**
   * Fetches all registered users from Firebase Auth and merges their role data from Firestore.
   */
  async function getAllUsers() {
    if (!auth || !db) throw new Error("Firebase not initialized");

    try {
      const listUsersResult = await auth.listUsers(1000);
      const authUsers = listUsersResult.users.map((userRecord) => ({
        uid: userRecord.uid,
        email: userRecord.email || "",
        name: userRecord.displayName || (userRecord.email ? userRecord.email.split("@")[0] : userRecord.uid),
        disabled: Boolean(userRecord.disabled),
        createdAt: userRecord.metadata.creationTime,
        lastSignInTime: userRecord.metadata.lastSignInTime,
      }));

      const usersSnapshot = await db.collection("users").get();
      const rolesMap = {};
      usersSnapshot.forEach((doc) => {
        rolesMap[doc.id] = doc.data();
      });

      const mergedUsers = authUsers.map((user) => {
        const docData = rolesMap[user.uid] || {};
        const position = docData.position || "GBM";
        const roles = (docData.roles || ["MEMBER"]).filter((r) => r !== "TECHNICAL_CUSTODIAN");
        const extraPermissions = Array.isArray(docData.extraPermissions) ? docData.extraPermissions : [];
        const revokedPermissions = Array.isArray(docData.revokedPermissions) ? docData.revokedPermissions : [];
        const disabled = user.disabled || docData.disabled === true;
        return {
          ...user,
          position,
          roles,
          assignedAvenues: docData.assignedAvenues || [],
          extraPermissions,
          revokedPermissions,
          effectivePermissions: expandUserPermissions({
            position,
            roles,
            extraPermissions,
            revokedPermissions,
            disabled,
          }),
          disabled,
        };
      });

      return mergedUsers.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      console.error("Error fetching all users:", error);
      throw new Error("Failed to fetch users");
    }
  }

  /**
   * Validates target user existence, blocks self-demotion from President,
   * prevents mismatched privilege-role escalation, and persists server-derived roles.
   */
  async function assignPosition(targetUid, newPosition, roles = [], actor = {}) {
    if (!db) throw new Error("Firebase database not initialized");

    const normalizedTargetUid = typeof targetUid === "string" ? targetUid.trim() : "";
    if (!normalizedTargetUid || normalizedTargetUid.length > 128 || normalizedTargetUid.includes("/")) {
      const err = new Error("Invalid targetUid.");
      err.statusCode = 400;
      throw err;
    }

    const normalizedPos = typeof newPosition === "string" ? newPosition.trim().toUpperCase() : "";
    if (!ALLOWED_POSITIONS.includes(normalizedPos)) {
      const err = new Error(`Invalid position: ${newPosition}`);
      err.statusCode = 400;
      throw err;
    }

    if (actor?.uid && actor.uid === normalizedTargetUid && normalizedPos !== "PRESIDENT") {
      const err = new Error("Presidents cannot demote their own Master Admin session.");
      err.statusCode = 400;
      throw err;
    }

    if (roles !== undefined && !Array.isArray(roles)) {
      const err = new Error("roles must be an array.");
      err.statusCode = 400;
      throw err;
    }

    const expectedRoles = POSITION_TO_DEFAULT_ROLES[normalizedPos] || ["MEMBER"];
    const expectedRoleSet = new Set(expectedRoles);
    const requestedRoles = (Array.isArray(roles) ? roles : [])
      .map((r) => String(r || "").trim().toUpperCase())
      .filter(Boolean);

    if (requestedRoles.includes("TECHNICAL_CUSTODIAN")) {
      const err = new Error("Role Manager cannot assign or modify TECHNICAL_CUSTODIAN.");
      err.statusCode = 403;
      throw err;
    }

    for (const r of requestedRoles) {
      if (!ALLOWED_ROLES.includes(r)) {
        const err = new Error(`Invalid role: ${r}`);
        err.statusCode = 400;
        throw err;
      }
      // Block vertical escalation attempts such as assigning position: GBM with roles: ["MASTER_ADMIN"]
      if (ELEVATED_ROLES.has(r) && !expectedRoleSet.has(r)) {
        const err = new Error(`Role ${r} cannot be assigned to position ${normalizedPos}.`);
        err.statusCode = 400;
        throw err;
      }
    }

    // Verify target user exists in Firebase Auth when auth lookup is available
    if (auth && typeof auth.getUser === "function") {
      try {
        await auth.getUser(normalizedTargetUid);
      } catch (err) {
        if (err?.code === "auth/user-not-found") {
          const notFound = new Error("Target user does not exist.");
          notFound.statusCode = 404;
          throw notFound;
        }
        throw err;
      }
    }

    const userRef = db.collection("users").doc(normalizedTargetUid);
    await userRef.set(
      {
        position: normalizedPos,
        roles: [...expectedRoles],
        updatedAt: new Date().toISOString(),
        assignedByUid: actor.uid || "system",
        assignedByEmail: actor.email || "",
      },
      { merge: true }
    );

    return {
      status: "success",
      message: `Successfully assigned ${normalizedPos}`,
      position: normalizedPos,
      roles: [...expectedRoles],
    };
  }

  return { getAllUsers, assignPosition };
}

const defaultRolesService = createRolesService();
export const getAllUsers = defaultRolesService.getAllUsers;
export const assignPosition = defaultRolesService.assignPosition;
