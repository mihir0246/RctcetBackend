import crypto from "crypto";
import { db as defaultDb, auth as defaultAuth } from "./firebase.js";
import { isActiveMember } from "./authMiddleware.js";
import { sendMemberOtpEmail, sendMemberAlreadyActiveNoticeEmail } from "./mailer.js";

const DEFAULT_OTP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const CLAIM_STALE_MS = 30 * 1000;

export function stableMemberIdForEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return `mem_${crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

export function hashEmailKey(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}

export function normalizeMemberDoc(docId, data = {}) {
  const firstName = String(data["First Name"] || data["Name"] || data.firstName || "").trim();
  const lastName = String(data["Last Name"] || data.lastName || "").trim();
  const fullName = `${firstName} ${lastName}`.replace(/\s+/g, " ").trim() || String(data.fullName || "").trim();
  const email = String(data["Email"] || data["email"] || "").trim().toLowerCase();
  const rawCategory = String(data["Category"] || data.category || "GBM").trim().toUpperCase();
  const rawStatus = String(data.membershipStatus || "").trim().toUpperCase();
  const explicitlyUnapproved = data.approved === false;
  const legacyMigratedRoster =
    data.migrated === true &&
    !explicitlyUnapproved &&
    (!rawStatus || rawStatus === "ACTIVE") &&
    rawCategory !== "ALUMNI" &&
    rawCategory !== "INACTIVE";
  const approvedFlag =
    data.approved === true || (rawStatus === "ACTIVE" && !explicitlyUnapproved) || legacyMigratedRoster;

  let membershipStatus = "INACTIVE";
  if (rawStatus === "ALUMNI" || rawStatus === "INACTIVE" || explicitlyUnapproved) {
    membershipStatus = rawStatus === "ALUMNI" ? "ALUMNI" : "INACTIVE";
  } else if (rawStatus === "ACTIVE" || approvedFlag) {
    membershipStatus = "ACTIVE";
  }

  return {
    memberId: typeof data.memberId === "string" && data.memberId.trim() ? data.memberId.trim() : String(docId),
    docId: String(docId),
    firstName,
    lastName,
    fullName,
    email,
    phone: String(data["Mobile Number"] || data["Mobile"] || data["Phone"] || data.phone || "").trim(),
    department: String(data["Department"] || data["Branch"] || data.department || "").trim(),
    year: String(data["Year"] || data["Year of Study"] || data.year || "").trim(),
    division: String(data["Division"] || data.division || "").trim(),
    rollNumber: String(data["Roll Number"] || data["Roll No"] || data.rollNumber || "").trim(),
    category: String(data["Category"] || data.category || "GBM").trim(),
    approved: approvedFlag,
    membershipStatus,
    firebaseUid: typeof data.firebaseUid === "string" && data.firebaseUid.trim() ? data.firebaseUid.trim() : null,
  };
}

export function isEligibleActiveRosterMember(member) {
  if (!member) return false;
  return member.membershipStatus === "ACTIVE" && member.approved !== false;
}

function getOtpHmacSecret(env = process.env) {
  const secret = String(env.OTP_HMAC_SECRET || env.APPS_SCRIPT_HMAC_SECRET || "").trim();
  const isProd = String(env.NODE_ENV || "").trim().toLowerCase() === "production";
  if (!secret || secret.length < 32) {
    if (isProd) {
      throw new Error("Missing or weak OTP_HMAC_SECRET / APPS_SCRIPT_HMAC_SECRET (32+ chars required).");
    }
    return secret || "dev-local-otp-hmac-secret-do-not-use-in-prod-000";
  }
  return secret;
}

function computeOtpHmac(secret, email, otp) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${String(email).trim().toLowerCase()}:${String(otp).trim()}`, "utf8")
    .digest("hex");
}

function parseHoursValue(rawHours) {
  if (typeof rawHours === "number" && Number.isFinite(rawHours) && rawHours >= 0) return rawHours;
  const parsed = parseFloat(String(rawHours || "0").replace(/[^0-9.]/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function createMemberIdentityService({
  db = defaultDb,
  auth = defaultAuth,
  env = process.env,
  mailer = { sendMemberOtpEmail, sendMemberAlreadyActiveNoticeEmail },
  invalidateCache = () => {},
  otpGenerator = () => String(crypto.randomInt(100000, 1000000)),
  nowFn = () => Date.now(),
} = {}) {
  async function findMemberByEmail(email) {
    if (!db) throw new Error("Firestore database is not initialized.");
    const normalized = String(email || "").trim().toLowerCase();
    if (!normalized) return null;

    const snap = await db.collection("members").get();
    const matches = snap.docs
      .map((d) => normalizeMemberDoc(d.id, d.data()))
      .filter((m) => m.email === normalized);

    if (matches.length === 0) return null;
    // Prefer explicitly active/approved record if duplicates exist in legacy sheet
    return matches.find(isEligibleActiveRosterMember) || matches[0];
  }

  async function resolveActiveMemberForUser(user) {
    if (!isActiveMember(user)) return null;
    if (!db) return null;

    const doc = await db.collection("members").doc(String(user.memberId)).get();
    if (!doc.exists) return null;
    const normalized = normalizeMemberDoc(doc.id, doc.data());
    return isEligibleActiveRosterMember(normalized) ? normalized : null;
  }

  /**
   * Synchronizes approved/inactive rows from Membership Google Sheet into Firestore `members`
   * using deterministic `memberId`, and propagates status updates to linked `users/{uid}`.
   */
  async function syncMembersFromSheet({ members = [] }) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const existingSnap = await db.collection("members").get();
    const byEmail = new Map();
    const byMemberId = new Map();

    existingSnap.docs.forEach((d) => {
      const norm = normalizeMemberDoc(d.id, d.data());
      if (norm.email) byEmail.set(norm.email, norm);
      byMemberId.set(norm.memberId, norm);
    });

    const nowIso = new Date(nowFn()).toISOString();
    let syncedCount = 0;
    let activeCount = 0;
    let inactiveCount = 0;

    for (const row of members) {
      const email = String(row.email || "").trim().toLowerCase();
      if (!email) continue;

      const existing = (row.memberId && byMemberId.get(row.memberId)) || byEmail.get(email) || null;
      const memberId = (row.memberId && row.memberId.trim()) || existing?.memberId || stableMemberIdForEmail(email);

      let targetStatus = "INACTIVE";
      let targetApproved = row.approved === true;
      if (row.membershipStatus === "ALUMNI" || row.membershipStatus === "INACTIVE") {
        targetStatus = row.membershipStatus;
        targetApproved = false;
      } else if (row.membershipStatus === "ACTIVE" || row.approved === true) {
        targetStatus = "ACTIVE";
        targetApproved = true;
      }

      const targetDocId = existing?.docId || memberId;
      await db
        .collection("members")
        .doc(targetDocId)
        .set(
          {
            memberId,
            Email: email,
            email,
            "First Name": row.firstName || existing?.firstName || "",
            "Last Name": row.lastName || existing?.lastName || "",
            Department: row.department || existing?.department || "",
            Year: row.year || existing?.year || "",
            Division: row.division || existing?.division || "",
            "Roll Number": row.rollNumber || existing?.rollNumber || "",
            "Mobile Number": row.phone || existing?.phone || "",
            Category: row.category || existing?.category || "GBM",
            approved: targetApproved,
            membershipStatus: targetStatus,
            syncedAt: nowIso,
          },
          { merge: true }
        );

      const linkedUids = new Set();
      if (existing?.firebaseUid) {
        linkedUids.add(existing.firebaseUid);
      }
      const linkedUsersSnap = await db.collection("users").where("memberId", "==", memberId).get();
      linkedUsersSnap.forEach((docSnap) => {
        if (docSnap?.id) linkedUids.add(docSnap.id);
      });

      for (const linkedUid of linkedUids) {
        await db
          .collection("users")
          .doc(linkedUid)
          .set(
            {
              memberId,
              membershipStatus: targetStatus,
              updatedAt: nowIso,
            },
            { merge: true }
          );
      }

      syncedCount++;
      if (targetStatus === "ACTIVE") activeCount++;
      else inactiveCount++;
    }

    invalidateCache("attendanceMembers", "membersOld");
    return { syncedCount, activeCount, inactiveCount };
  }

  /**
   * Generates and emails an HMAC-hashed single-use OTP strictly for approved ACTIVE roster members.
   * Always returns a uniform response to prevent anonymous roster email enumeration.
   */
  async function requestMemberOtp({ email }) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const normalizedEmail = String(email || "").trim().toLowerCase();
    const uniformResponse = {
      ok: true,
      message: "If your email belongs to an approved active RCTCET member, a verification code has been sent.",
    };

    const member = await findMemberByEmail(normalizedEmail);
    if (!isEligibleActiveRosterMember(member)) {
      return uniformResponse;
    }

    // Check if member account is already activated
    let alreadyActiveUid = member.firebaseUid || null;
    if (!alreadyActiveUid && auth && typeof auth.getUserByEmail === "function") {
      try {
        const existingAuth = await auth.getUserByEmail(normalizedEmail);
        if (existingAuth?.uid) {
          const userDoc = await db.collection("users").doc(existingAuth.uid).get();
          if (userDoc.exists && userDoc.data()?.memberId === member.memberId && userDoc.data()?.membershipStatus === "ACTIVE") {
            alreadyActiveUid = existingAuth.uid;
          }
        }
      } catch (err) {
        if (err?.code !== "auth/user-not-found") {
          throw err;
        }
      }
    }

    if (alreadyActiveUid) {
      if (mailer?.sendMemberAlreadyActiveNoticeEmail) {
        await mailer.sendMemberAlreadyActiveNoticeEmail({
          to: normalizedEmail,
          name: member.fullName || "Member",
        });
      }
      return uniformResponse;
    }

    const secret = getOtpHmacSecret(env);
    const otp = String(otpGenerator());
    const otpHmac = computeOtpHmac(secret, normalizedEmail, otp);
    const emailHash = hashEmailKey(normalizedEmail);
    const otpRef = db.collection("member_otps").doc(emailHash);
    const nowMs = nowFn();

    const txOutcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(otpRef);
      if (snap.exists) {
        const prev = snap.data() || {};
        if (prev.status === "PENDING" && typeof prev.lastSentAtMs === "number" && nowMs - prev.lastSentAtMs < DEFAULT_COOLDOWN_MS) {
          return { shouldSend: false };
        }
      }

      tx.set(otpRef, {
        email: normalizedEmail,
        memberId: member.memberId,
        memberDocId: member.docId,
        otpHmac,
        expiresAtMs: nowMs + DEFAULT_OTP_TTL_MS,
        lastSentAtMs: nowMs,
        attempts: 0,
        maxAttempts: MAX_OTP_ATTEMPTS,
        status: "PENDING",
        createdAt: new Date(nowMs).toISOString(),
      });

      return { shouldSend: true };
    });

    if (txOutcome.shouldSend && mailer?.sendMemberOtpEmail) {
      const sent = await mailer.sendMemberOtpEmail({
        to: normalizedEmail,
        name: member.fullName || "Member",
        otp,
        expiresMinutes: Math.round(DEFAULT_OTP_TTL_MS / 60000),
      });
      if (!sent) {
        console.warn(`[Member OTP] Email dispatch skipped or failed for memberId=${member.memberId} (check EMAIL_USER / EMAIL_PASS in .env).`);
      }
    }

    return uniformResponse;
  }

  /**
   * Recoverable 3-phase activation state machine:
   *  Phase A: Atomic Firestore transaction verifies HMAC-SHA256 OTP & claims PENDING -> CLAIMING.
   *  Phase B: External Firebase Auth create/update OUTSIDE Firestore transaction (supports crash recovery).
   *  Phase C: Atomic Firestore link sets users/{uid}, members/{memberId}, and marks OTP CONSUMED.
   */
  async function activateMemberAccount({ email, otp, password }) {
    if (!db) throw new Error("Firestore database is not initialized.");
    if (!auth) throw new Error("Firebase Auth Admin is not initialized.");

    const normalizedEmail = String(email || "").trim().toLowerCase();
    const secret = getOtpHmacSecret(env);
    const submittedHmac = computeOtpHmac(secret, normalizedEmail, otp);
    const emailHash = hashEmailKey(normalizedEmail);
    const otpRef = db.collection("member_otps").doc(emailHash);
    const nowMs = nowFn();

    // Phase A: Atomic OTP verification & activation claim
    const claimResult = await db.runTransaction(async (tx) => {
      const otpSnap = await tx.get(otpRef);
      if (!otpSnap.exists) {
        return { ok: false, statusCode: 400, error: "Invalid or expired verification code." };
      }

      const record = otpSnap.data() || {};
      if (record.status === "CONSUMED") {
        return { ok: false, statusCode: 400, error: "Verification code has already been used." };
      }
      if (record.status === "CLAIMING" && typeof record.claimedAtMs === "number" && nowMs - record.claimedAtMs < CLAIM_STALE_MS) {
        return { ok: false, statusCode: 409, error: "Account activation is already in progress." };
      }
      if (typeof record.expiresAtMs !== "number" || nowMs > record.expiresAtMs) {
        return { ok: false, statusCode: 400, error: "Verification code has expired. Please request a new code." };
      }
      if (Number(record.attempts || 0) >= Number(record.maxAttempts || MAX_OTP_ATTEMPTS)) {
        return { ok: false, statusCode: 429, error: "Too many failed verification attempts. Request a new code." };
      }

      const memberRef = db.collection("members").doc(String(record.memberDocId || record.memberId));
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap.exists) {
        return { ok: false, statusCode: 403, error: "Approved roster membership not found." };
      }
      const member = normalizeMemberDoc(memberSnap.id, memberSnap.data());
      if (!isEligibleActiveRosterMember(member)) {
        return { ok: false, statusCode: 403, error: "Approved active roster membership is required." };
      }

      const expectedBuf = Buffer.from(String(record.otpHmac || ""), "utf8");
      const submittedBuf = Buffer.from(submittedHmac, "utf8");
      const matches = expectedBuf.length === submittedBuf.length && crypto.timingSafeEqual(expectedBuf, submittedBuf);

      if (!matches) {
        const nextAttempts = Number(record.attempts || 0) + 1;
        tx.set(otpRef, { attempts: nextAttempts, updatedAt: new Date(nowMs).toISOString() }, { merge: true });
        return {
          ok: false,
          statusCode: nextAttempts >= Number(record.maxAttempts || MAX_OTP_ATTEMPTS) ? 429 : 400,
          error:
            nextAttempts >= Number(record.maxAttempts || MAX_OTP_ATTEMPTS)
              ? "Too many failed verification attempts. Request a new code."
              : "Invalid verification code.",
        };
      }

      tx.set(
        otpRef,
        {
          status: "CLAIMING",
          claimedAtMs: nowMs,
          updatedAt: new Date(nowMs).toISOString(),
        },
        { merge: true }
      );

      return { ok: true, member, memberDocId: memberSnap.id };
    });

    if (!claimResult.ok) {
      const err = new Error(claimResult.error);
      err.statusCode = claimResult.statusCode;
      throw err;
    }

    const { member, memberDocId } = claimResult;

    // Phase B: Create or recover Firebase Auth account OUTSIDE Firestore transaction
    let uid;
    try {
      let existingUser = null;
      if (typeof auth.getUserByEmail === "function") {
        try {
          existingUser = await auth.getUserByEmail(normalizedEmail);
        } catch (lookupErr) {
          if (lookupErr?.code !== "auth/user-not-found") {
            throw lookupErr;
          }
        }
      }

      if (existingUser) {
        if (member.firebaseUid && existingUser.uid !== member.firebaseUid) {
          const conflictErr = new Error("Roster identity is already bound to a different Firebase account.");
          conflictErr.statusCode = 409;
          throw conflictErr;
        }
        const updated = await auth.updateUser(existingUser.uid, {
          password,
          emailVerified: true,
          disabled: false,
          displayName: member.fullName || normalizedEmail.split("@")[0],
        });
        uid = updated?.uid || existingUser.uid;
      } else {
        const created = await auth.createUser({
          email: normalizedEmail,
          password,
          emailVerified: true,
          displayName: member.fullName || normalizedEmail.split("@")[0],
        });
        uid = created.uid;
      }
    } catch (authErr) {
      // Revert claim so activation can be retried cleanly within OTP TTL
      await otpRef.set(
        {
          status: authErr.statusCode === 409 ? "CONSUMED" : "PENDING",
          lastError: String(authErr.message || "Auth provisioning failed").slice(0, 300),
          updatedAt: new Date(nowFn()).toISOString(),
        },
        { merge: true }
      );
      if (authErr.statusCode) throw authErr;
      const serviceErr = new Error("Failed to provision authentication account. Please retry.");
      serviceErr.statusCode = 503;
      throw serviceErr;
    }

    // Phase C: Atomically bind users/{uid}, members/{memberDocId}, and consume OTP
    const completedIso = new Date(nowFn()).toISOString();
    const userRef = db.collection("users").doc(uid);
    const memberRef = db.collection("members").doc(memberDocId);

    await db.runTransaction(async (tx) => {
      const existingUserSnap = await tx.get(userRef);
      const existingUser = existingUserSnap.exists ? existingUserSnap.data() || {} : {};
      const preservedRoles =
        Array.isArray(existingUser.roles) && existingUser.roles.length > 0 ? existingUser.roles : ["MEMBER"];

      tx.set(
        userRef,
        {
          uid,
          email: normalizedEmail,
          name: existingUser.name || member.fullName || normalizedEmail.split("@")[0],
          position: existingUser.position || "MEMBER",
          roles: preservedRoles,
          assignedAvenues: Array.isArray(existingUser.assignedAvenues) ? existingUser.assignedAvenues : [],
          memberId: member.memberId,
          membershipStatus: "ACTIVE",
          disabled: false,
          activatedAt: existingUser.activatedAt || completedIso,
          updatedAt: completedIso,
        },
        { merge: true }
      );

      tx.set(
        memberRef,
        {
          memberId: member.memberId,
          firebaseUid: uid,
          approved: true,
          membershipStatus: "ACTIVE",
          activatedAt: completedIso,
        },
        { merge: true }
      );

      tx.set(
        otpRef,
        {
          status: "CONSUMED",
          firebaseUid: uid,
          consumedAt: completedIso,
          updatedAt: completedIso,
        },
        { merge: true }
      );
    });

    invalidateCache("attendanceMembers", "membersOld");

    return {
      ok: true,
      uid,
      memberId: member.memberId,
      message: "Account activated successfully. You may now sign in with your email and password.",
    };
  }

  /**
   * Reads Secretary-controlled member attendance/hours publication flags.
   * Fail-closed defaults: both false until explicitly published.
   */
  async function getAttendanceVisibility() {
    if (!db) {
      return {
        showEventsToMembers: false,
        showHoursToMembers: false,
        updatedAt: null,
        updatedByPosition: null,
      };
    }

    const doc = await db.collection("settings").doc("attendance_visibility").get();
    if (!doc.exists) {
      return {
        showEventsToMembers: false,
        showHoursToMembers: false,
        updatedAt: null,
        updatedByPosition: null,
      };
    }

    const data = doc.data() || {};
    const showEvents = data.showEventsToMembers === true;
    const showHours = showEvents && data.showHoursToMembers === true;

    return {
      showEventsToMembers: showEvents,
      showHoursToMembers: showHours,
      updatedAt: data.updatedAt || null,
      updatedByPosition: data.updatedByPosition || null,
    };
  }

  /**
   * Updates Secretary-controlled attendance & hours visibility flags with confirmation check + audit log.
   */
  async function updateAttendanceVisibility({ showEventsToMembers, showHoursToMembers, confirmed, actor }) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const normalizedShowEvents = Boolean(showEventsToMembers);
    const normalizedShowHours = normalizedShowEvents ? Boolean(showHoursToMembers) : false;

    if ((normalizedShowEvents || normalizedShowHours) && confirmed !== true) {
      const err = new Error("Explicit confirmation is required before publishing attendance records or hours.");
      err.statusCode = 400;
      throw err;
    }

    const previousState = await getAttendanceVisibility();
    const nowIso = new Date(nowFn()).toISOString();
    const nextState = {
      showEventsToMembers: normalizedShowEvents,
      showHoursToMembers: normalizedShowHours,
      updatedAt: nowIso,
      updatedByUid: actor?.uid || "",
      updatedByPosition: actor?.position || "",
    };

    const settingsRef = db.collection("settings").doc("attendance_visibility");
    const auditRef = db.collection("settings_audit_logs").doc();

    await db.runTransaction(async (tx) => {
      tx.set(settingsRef, nextState, { merge: true });
      tx.set(auditRef, {
        settingId: "attendance_visibility",
        actorUid: actor?.uid || "",
        actorEmail: actor?.email || "",
        actorPosition: actor?.position || "",
        previousState: {
          showEventsToMembers: previousState.showEventsToMembers,
          showHoursToMembers: previousState.showHoursToMembers,
        },
        newState: {
          showEventsToMembers: normalizedShowEvents,
          showHoursToMembers: normalizedShowHours,
        },
        updatedAt: nowIso,
      });
    });

    return nextState;
  }

  /**
   * Returns personal attendance records strictly for an ACTIVE roster member,
   * enforced server-side against Secretary visibility switches.
   */
  async function getMemberAttendance({ user }) {
    const member = await resolveActiveMemberForUser(user);
    if (!member) {
      const err = new Error("Active RCTCET roster membership is required.");
      err.statusCode = 403;
      throw err;
    }

    const visibility = await getAttendanceVisibility();
    if (!visibility.showEventsToMembers) {
      return {
        eventsPublished: false,
        hoursPublished: false,
        status: "UNDER_VERIFICATION",
        message:
          "Attendance & service hours verification is currently in progress. Records will appear once published by the Club Secretary.",
        attendedCount: null,
        totalHours: null,
        events: [],
      };
    }

    const [attendanceSnap, eventsSnap] = await Promise.all([
      db.collection("attendance").get(),
      db.collection("events").get(),
    ]);

    const eventsByName = new Map();
    eventsSnap.docs.forEach((d) => {
      const ev = d.data() || {};
      if (ev.eventName) {
        eventsByName.set(String(ev.eventName).trim().toLowerCase(), {
          eventId: ev.eventId || d.id,
          eventName: ev.eventName,
          date: ev.date || "",
          avenue: ev.avenue || "",
          hours: parseHoursValue(ev.hours),
        });
      }
    });

    const memberEmail = String(member.email || user.email || "").trim().toLowerCase();
    const matchedEvents = [];

    attendanceSnap.docs.forEach((doc) => {
      const data = doc.data() || {};
      const attendees = Array.isArray(data.attendees) ? data.attendees : [];
      const match = attendees.find((a) => {
        if (a?.memberId && a.memberId === member.memberId) return true;
        // Fallback only for legacy entries recorded before memberId linking
        if (!a?.memberId && memberEmail && String(a?.email || "").trim().toLowerCase() === memberEmail) {
          return true;
        }
        return false;
      });

      if (match) {
        const evName = String(data.eventName || doc.id).trim();
        const evMeta = eventsByName.get(evName.toLowerCase());
        const baseRecord = {
          eventId: evMeta?.eventId || null,
          eventName: evName,
          date: evMeta?.date || "",
          avenue: evMeta?.avenue || "",
          verifiedAt: match.timestamp || data.updatedAt || "",
        };

        if (visibility.showHoursToMembers) {
          baseRecord.hours = evMeta ? evMeta.hours : 0;
        }

        matchedEvents.push(baseRecord);
      }
    });

    matchedEvents.sort((a, b) => String(b.date || b.verifiedAt).localeCompare(String(a.date || a.verifiedAt)));

    if (!visibility.showHoursToMembers) {
      return {
        eventsPublished: true,
        hoursPublished: false,
        status: "HOURS_UNDER_VERIFICATION",
        message: "Verified attendance events are published. Official AICTE/service hours are still under verification.",
        attendedCount: matchedEvents.length,
        totalHours: null,
        events: matchedEvents,
      };
    }

    const totalHours = matchedEvents.reduce((sum, ev) => sum + parseHoursValue(ev.hours), 0);
    return {
      eventsPublished: true,
      hoursPublished: true,
      status: "PUBLISHED",
      message: "Verified attendance and service hours published.",
      attendedCount: matchedEvents.length,
      totalHours,
      events: matchedEvents,
    };
  }

  /**
   * Returns complete ACTIVE Member Portal dashboard state (profile, gated attendance,
   * personal registrations, and upcoming active events).
   */
  async function getMemberDashboard({ user }) {
    const member = await resolveActiveMemberForUser(user);
    if (!member) {
      const err = new Error("Active RCTCET roster membership is required.");
      err.statusCode = 403;
      throw err;
    }

    const [attendance, eventsSnap, regsSnap] = await Promise.all([
      getMemberAttendance({ user }),
      db.collection("events").get(),
      db.collection("registrations").get(),
    ]);

    const todayStartMs = new Date(new Date(nowFn()).toISOString().split("T")[0]).getTime();
    const upcomingEvents = [];
    const eventNamesById = new Map();

    eventsSnap.docs.forEach((doc) => {
      const ev = doc.data() || {};
      const id = ev.eventId || doc.id;
      eventNamesById.set(String(id), ev.eventName || String(id));
      if (ev.isActive !== true) return;
      const evDate = ev.date ? new Date(ev.date) : null;
      if (evDate && !isNaN(evDate.getTime()) && evDate.getTime() < todayStartMs) return;
      upcomingEvents.push({
        eventId: id,
        eventName: ev.eventName || "",
        date: ev.date || "",
        startTime: ev.startTime || "",
        endTime: ev.endTime || "",
        avenue: ev.avenue || "",
        memberPrice: ev.memberPrice ?? "Free",
        nonMemberPrice: ev.nonMemberPrice ?? "Free",
        isTeamEvent: Boolean(ev.isTeamEvent),
        registrationLimit: ev.registrationLimit || null,
        registrationCount: typeof ev.registrationCount === "number" ? ev.registrationCount : 0,
      });
    });

    upcomingEvents.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const myRegistrations = [];
    regsSnap.docs.forEach((doc) => {
      const r = doc.data() || {};
      const matchesIdentity =
        (r.memberId && r.memberId === member.memberId) ||
        (r.registeredByUid && r.registeredByUid === user.uid) ||
        (member.email && String(r.email || "").trim().toLowerCase() === member.email);

      if (matchesIdentity) {
        const eid = String(r.eventId || r.id || "");
        myRegistrations.push({
          registrationId: doc.id,
          eventId: eid,
          eventName: eventNamesById.get(eid) || eid,
          computedAmount: Number(r.computedAmount ?? r.totalAmount ?? 0),
          isPaid: Boolean(r.isPaid),
          totalTeamSize: Number(r.totalTeamSize || 1),
          createdAt: r.createdAt || "",
        });
      }
    });

    myRegistrations.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    return {
      member: {
        memberId: member.memberId,
        firstName: member.firstName,
        lastName: member.lastName,
        name: member.fullName || user.name || "",
        email: member.email || user.email || "",
        phone: member.phone,
        department: member.department,
        year: member.year,
        division: member.division,
        rollNumber: member.rollNumber,
        category: member.category,
        membershipStatus: member.membershipStatus,
      },
      attendance,
      registrations: myRegistrations,
      upcomingEvents,
    };
  }

  async function searchActiveMembers({ query }) {
    if (!db) throw new Error("Firestore database is not initialized.");
    const q = String(query || "").trim().toLowerCase();
    if (q.length < 2) {
      return { members: [] };
    }

    const snap = await db.collection("members").get();
    const matches = [];
    snap.docs.forEach((doc) => {
      if (matches.length >= 8) return;
      const m = normalizeMemberDoc(doc.id, doc.data());
      if (!isEligibleActiveRosterMember(m)) return;
      const nameHit = m.fullName.toLowerCase().includes(q);
      const rollHit = m.rollNumber && m.rollNumber.toLowerCase().includes(q);
      if (nameHit || rollHit) {
        matches.push({
          memberId: m.memberId,
          name: m.fullName,
          branch: m.department,
          rollNumber: m.rollNumber,
        });
      }
    });

    return { members: matches };
  }

  return {
    findMemberByEmail,
    resolveActiveMemberForUser,
    searchActiveMembers,
    syncMembersFromSheet,
    requestMemberOtp,
    activateMemberAccount,
    getAttendanceVisibility,
    updateAttendanceVisibility,
    getMemberAttendance,
    getMemberDashboard,
  };
}
