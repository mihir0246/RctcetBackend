import crypto from "crypto";
import { db as defaultDb } from "./firebase.js";
import dotenv from "dotenv";
import { validateEventRegistrationBody } from "./validation.js";
import { canonicalJsonStringify } from "./appsScriptClient.js";
import { dispatchAppsScriptSync, stageOutboxInTransaction } from "./syncOutbox.js";
import { isActiveMember } from "./authMiddleware.js";
import { isEligibleActiveRosterMember, normalizeMemberDoc } from "./memberIdentity.js";

dotenv.config();

export function parseEventPrice(p) {
  if (p === undefined || p === null) return 0;
  if (typeof p === "number") return Number.isFinite(p) && p >= 0 ? p : 0;
  if (typeof p === "string" && p.trim().toLowerCase() === "free") return 0;
  const parsed = parseInt(String(p).replace(/[^0-9]/g, ""), 10);
  return isNaN(parsed) ? 0 : parsed;
}

/**
 * Authoritative server-side event pricing calculation matching EventRegistration.jsx rules.
 * Client-supplied totals are never trusted.
 */
export function calculateAuthoritativeEventPricing(
  event,
  { core, normalizedIsFromTcet, teamData = {} }
) {
  const hasMembershipUpgrade =
    Boolean(event.enableMembershipUpgrade) && Boolean(event.membershipUpgradePrice);
  const memberPrice = parseEventPrice(event.memberPrice);
  const nonMemberPrice = parseEventPrice(event.nonMemberPrice);
  const otherCollegePrice = parseEventPrice(event.otherCollegePrice || event.nonMemberPrice);
  const upgradePrice = parseEventPrice(event.membershipUpgradePrice);

  let computedAmount = 0;
  let pricingBreakdown = "";
  let totalTeamSize = 1;

  if (event.isTeamEvent) {
    let tcetMemberCount = 0;
    let nonTcetMemberCount = 0;
    let nonMemberCount = 0;
    let upgradeCount = 0;

    const leaderWantsUpgrade =
      core.isMember !== "Yes" &&
      (core.membershipUpgrade === "Yes" || core["Membership Upgrade?"] === "Yes") &&
      hasMembershipUpgrade;

    if (core.isMember === "Yes") {
      if (normalizedIsFromTcet === "Yes") {
        tcetMemberCount++;
        computedAmount += memberPrice;
      } else {
        nonTcetMemberCount++;
        computedAmount += otherCollegePrice;
      }
    } else if (leaderWantsUpgrade) {
      upgradeCount++;
      computedAmount += upgradePrice;
    } else {
      nonMemberCount++;
      computedAmount += nonMemberPrice;
    }

    const maxAdditional = Math.max(0, (Number(event.maxTeamSize) || 1) - 1);
    for (let i = 1; i <= maxAdditional; i++) {
      const mName = String(teamData[`Member ${i} Name`] || "").trim();
      const mPhone = String(teamData[`Member ${i} Phone`] || "").trim();
      if (!mName && !mPhone) continue;
      if (!mName) {
        const err = new Error(`Member ${i} Name is required when Member ${i} details are provided.`);
        err.statusCode = 400;
        throw err;
      }

      const rotStatus = String(teamData[`Member ${i} Rotaractor?`] || "Non-Rotaractor").trim();
      const wantsUpgrade =
        String(teamData[`Member ${i} Membership Upgrade?`] || "No").trim() === "Yes";

      if (rotStatus === "TCET Rotaractor" || rotStatus === "Yes") {
        tcetMemberCount++;
        computedAmount += memberPrice;
      } else if (rotStatus === "Non-TCET Rotaractor") {
        nonTcetMemberCount++;
        computedAmount += otherCollegePrice;
      } else if (wantsUpgrade && hasMembershipUpgrade) {
        upgradeCount++;
        computedAmount += upgradePrice;
      } else {
        nonMemberCount++;
        computedAmount += nonMemberPrice;
      }
    }

    totalTeamSize = tcetMemberCount + nonTcetMemberCount + nonMemberCount + upgradeCount;
    const minSize = Number(event.minTeamSize) || 1;
    const maxSize = Number(event.maxTeamSize) || 1;
    if (totalTeamSize < minSize || totalTeamSize > maxSize) {
      const err = new Error(`Team size (${totalTeamSize}) must be between ${minSize} and ${maxSize}.`);
      err.statusCode = 400;
      throw err;
    }

    const bulkPrice = parseEventPrice(event.bulkTeamPrice);
    const isFullTeam = totalTeamSize === maxSize;
    const allNonMembers = nonMemberCount + upgradeCount === maxSize && upgradeCount === 0;

    if (bulkPrice > 0 && isFullTeam && allNonMembers) {
      computedAmount = bulkPrice;
      pricingBreakdown = `Full Team Non-Member Bulk Discount Applied (₹${bulkPrice})`;
    } else {
      const parts = [];
      if (tcetMemberCount > 0) parts.push(`${tcetMemberCount}x TCET Member`);
      if (nonTcetMemberCount > 0) parts.push(`${nonTcetMemberCount}x Non-TCET Rotaractor`);
      if (upgradeCount > 0) parts.push(`${upgradeCount}x Member Upgrade Combo`);
      if (nonMemberCount > 0) parts.push(`${nonMemberCount}x Non-Member`);
      pricingBreakdown = parts.join(", ");
    }
  } else {
    const leaderWantsUpgrade =
      core.isMember !== "Yes" &&
      (core.membershipUpgrade === "Yes" || core["Membership Upgrade?"] === "Yes") &&
      hasMembershipUpgrade;

    if (core.isMember === "Yes") {
      computedAmount = normalizedIsFromTcet === "Yes" ? memberPrice : otherCollegePrice;
      pricingBreakdown = normalizedIsFromTcet === "Yes" ? "TCET Member Price" : "Non-TCET Rotaractor Price";
    } else if (leaderWantsUpgrade) {
      computedAmount = upgradePrice;
      pricingBreakdown = `Event + Membership Combo Applied (₹${computedAmount})`;
    } else {
      computedAmount = nonMemberPrice;
      pricingBreakdown = "Non-Member Price";
    }
  }

  return {
    computedAmount,
    isPaid: computedAmount > 0,
    pricingBreakdown,
    totalTeamSize,
    hasMembershipUpgrade,
  };
}

function isDeadlinePassed(deadlineStr, now = new Date()) {
  if (!deadlineStr || typeof deadlineStr !== "string" || !deadlineStr.trim()) return false;
  const trimmed = deadlineStr.trim();
  let parsed = new Date(trimmed);
  if (isNaN(parsed.getTime())) return false;
  // Date-only strings apply through end of that calendar day (UTC)
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    parsed = new Date(`${trimmed}T23:59:59.999Z`);
  }
  return now.getTime() > parsed.getTime();
}

export function createRegistrationService({
  db = defaultDb,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  // 1. Submit Registration (Strict Validation, Authoritative Member Pricing, Atomic Capacity & Deduplication)
  async function submitRegistration(
    eventId,
    registrationData,
    { headerIdempotencyKey = null, authenticatedUser = null } = {}
  ) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const cleanEventId = typeof eventId === "string" ? eventId.trim() : "";
    if (!cleanEventId || cleanEventId.includes("/")) {
      const err = new Error("Invalid event identifier.");
      err.statusCode = 400;
      throw err;
    }

    // Resolve authoritative event document
    let trueEventId = cleanEventId;
    let event = null;

    const doc = await db.collection("events").doc(cleanEventId).get();
    if (doc.exists) {
      event = doc.data();
    } else {
      const decodedSearch = decodeURIComponent(cleanEventId).replace(/_/g, " ").toLowerCase();
      const snapshot = await db.collection("events").get();
      const matchedDocs = snapshot.docs.filter(
        (d) => String(d.data().eventName || "").toLowerCase() === decodedSearch
      );
      if (matchedDocs.length === 0) throw new Error("Event not found");

      const activeDoc = matchedDocs.find((d) => d.data().isActive === true);
      const foundDoc = activeDoc || matchedDocs[0];
      event = foundDoc.data();
      trueEventId = foundDoc.id;
    }

    if (event.isActive !== true) {
      const closedErr = new Error("Event is inactive or closed for registration.");
      closedErr.statusCode = 400;
      throw closedErr;
    }

    if (isDeadlinePassed(event.registrationDeadline)) {
      const dlErr = new Error("Registration deadline has passed.");
      dlErr.statusCode = 400;
      dlErr.reason = "DEADLINE_PASSED";
      throw dlErr;
    }

    // Authoritative server-side membership resolution (never trust client isMember for pricing)
    let verifiedMemberProfile = null;
    if (isActiveMember(authenticatedUser)) {
      const memberSnap = await db.collection("members").doc(String(authenticatedUser.memberId)).get();
      if (memberSnap.exists) {
        const normalized = normalizeMemberDoc(memberSnap.id, memberSnap.data());
        if (isEligibleActiveRosterMember(normalized)) {
          verifiedMemberProfile = normalized;
        }
      }
    }

    let preparedInput = registrationData;
    if (verifiedMemberProfile && registrationData && typeof registrationData === "object" && !Array.isArray(registrationData)) {
      if (registrationData.quickRegister === true) {
        preparedInput = {
          ...registrationData,
          name: registrationData.name || verifiedMemberProfile.fullName || authenticatedUser.name || "",
          email: verifiedMemberProfile.email || authenticatedUser.email || "",
          phone: registrationData.phone || verifiedMemberProfile.phone || "",
          branch: registrationData.branch || verifiedMemberProfile.department || "",
          yearOfStudy: registrationData.yearOfStudy || verifiedMemberProfile.year || "",
          division: registrationData.division || verifiedMemberProfile.division || "",
          rollNumber: registrationData.rollNumber || verifiedMemberProfile.rollNumber || "",
          isFromTcet: "Yes",
          isMember: "Yes",
        };
      }

      if (event.isTeamEvent) {
        const cloned = { ...preparedInput };
        for (let i = 1; i <= 10; i++) {
          const midKey = `Member ${i} MemberId`;
          const rawMid = typeof cloned[midKey] === "string" ? cloned[midKey].trim() : "";
          if (rawMid) {
            const tmSnap = await db.collection("members").doc(rawMid).get();
            if (tmSnap.exists) {
              const tmNorm = normalizeMemberDoc(tmSnap.id, tmSnap.data());
              if (isEligibleActiveRosterMember(tmNorm)) {
                cloned[`Member ${i} Name`] = tmNorm.fullName;
                cloned[`Member ${i} Phone`] = tmNorm.phone || "0000000000";
                cloned[`Member ${i} Rotaractor?`] = "TCET Rotaractor";
              }
            }
            delete cloned[midKey];
          }
        }
        preparedInput = cloned;
      }
    }

    // Validate request structure, team slots, receipt URLs & dynamic form fields via Zod
    const { core, teamData, customData } = validateEventRegistrationBody(event, preparedInput);
    const verifiedActiveMember = Boolean(verifiedMemberProfile);
    const effectiveCore = {
      ...core,
      isMember: verifiedActiveMember ? "Yes" : "No",
    };

    // Event eligibility check (external participation)
    if (!event.externalAllowed && effectiveCore.isFromTcet === "No") {
      const eligErr = new Error("This event is restricted to TCET participants only.");
      eligErr.statusCode = 400;
      throw eligErr;
    }
    const normalizedIsFromTcet = event.externalAllowed ? effectiveCore.isFromTcet : "Yes";

    // Authoritative server-side pricing calculation using server-verified membership status
    const pricing = calculateAuthoritativeEventPricing(event, {
      core: effectiveCore,
      normalizedIsFromTcet,
      teamData,
    });

    if (pricing.isPaid && !effectiveCore.receiptUrl) {
      const receiptErr = new Error("Valid payment receipt URL is required for paid event registration.");
      receiptErr.statusCode = 400;
      throw receiptErr;
    }

    const clientSentTotal = effectiveCore.clientTotal ?? effectiveCore.totalAmount;
    if (clientSentTotal !== undefined && Math.abs(Number(clientSentTotal) - pricing.computedAmount) > 0.01) {
      const priceErr = new Error("Submitted pricing amount does not match server calculation.");
      priceErr.statusCode = 400;
      throw priceErr;
    }

    const nowIso = new Date().toISOString();
    const idempotencyKey =
      effectiveCore.idempotencyKey || (typeof headerIdempotencyKey === "string" ? headerIdempotencyKey.trim() : "");
    const normalizedEmail = (verifiedActiveMember && verifiedMemberProfile.email)
      ? verifiedMemberProfile.email
      : effectiveCore.email.toLowerCase();

    const canonicalPayloadForHash = canonicalJsonStringify({
      eventId: String(trueEventId),
      email: normalizedEmail,
      name: core.name,
      phone: core.phone,
      isMember: core.isMember,
      isFromTcet: normalizedIsFromTcet,
      teamData,
      customData,
    });
    const payloadHash = crypto.createHash("sha256").update(canonicalPayloadForHash).digest("hex");

    const eventDocRef = db.collection("events").doc(String(trueEventId));
    const dedupKey = `${trueEventId}__${crypto
      .createHash("sha256")
      .update(normalizedEmail)
      .digest("hex")
      .slice(0, 24)}`;
    const dedupRef = db.collection("registration_dedup").doc(dedupKey);
    const idemRef = idempotencyKey
      ? db
          .collection("idempotency_keys")
          .doc(`reg_${trueEventId}_${crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24)}`)
      : null;

    const upgradeApplied =
      !verifiedActiveMember &&
      (effectiveCore.membershipUpgrade === "Yes" || effectiveCore["Membership Upgrade?"] === "Yes") &&
      pricing.hasMembershipUpgrade
        ? "Yes"
        : "No";

    const finalEntry = {
      action: "submit",
      id: String(trueEventId),
      name: effectiveCore.name,
      email: normalizedEmail,
      phone: effectiveCore.phone,
      isFromTcet: normalizedIsFromTcet,
      branch: normalizedIsFromTcet === "Yes" ? effectiveCore.branch : "",
      collegeName: normalizedIsFromTcet === "No" ? effectiveCore.collegeName : "TCET",
      yearOfStudy: effectiveCore.yearOfStudy,
      division: normalizedIsFromTcet === "Yes" ? effectiveCore.division : "",
      rollNumber: normalizedIsFromTcet === "Yes" ? effectiveCore.rollNumber : "",
      isMember: effectiveCore.isMember,
      pricingTier: verifiedActiveMember ? "ACTIVE_MEMBER" : "GUEST",
      memberId: verifiedMemberProfile?.memberId || null,
      registeredByUid: authenticatedUser?.uid || null,
      membershipUpgrade: upgradeApplied,
      "Membership Upgrade?": upgradeApplied,
      receiptUrl: effectiveCore.receiptUrl || "",
      ...teamData,
      ...customData,
      eventId: String(trueEventId),
      computedAmount: pricing.computedAmount,
      totalAmount: pricing.computedAmount,
      pricingBreakdown: pricing.pricingBreakdown,
      isPaid: pricing.isPaid,
      totalTeamSize: pricing.totalTeamSize,
      createdAt: nowIso,
    };

    const txOutcome = await db.runTransaction(async (tx) => {
      if (idemRef) {
        const idemSnap = await tx.get(idemRef);
        if (idemSnap.exists) {
          const prev = idemSnap.data() || {};
          if (prev.payloadHash !== payloadHash) {
            const conflictErr = new Error("Idempotency key already used with different registration details.");
            conflictErr.statusCode = 409;
            throw conflictErr;
          }
          return { replayed: true, response: prev.response };
        }
      }

      const dedupSnap = await tx.get(dedupRef);
      if (dedupSnap.exists) {
        const dupErr = new Error("A registration with this email already exists for this event.");
        dupErr.statusCode = 409;
        dupErr.reason = "DUPLICATE_REGISTRATION";
        throw dupErr;
      }

      const freshEventSnap = await tx.get(eventDocRef);
      const freshEvent = freshEventSnap.exists ? freshEventSnap.data() || {} : event;
      if (freshEvent.isActive !== true) {
        const closedErr = new Error("Event is inactive or closed for registration.");
        closedErr.statusCode = 400;
        throw closedErr;
      }

      // Query legacy registration count INSIDE the transaction (before writes) to avoid concurrent initialization races
      let currentCount;
      if (typeof freshEvent.registrationCount === "number") {
        currentCount = freshEvent.registrationCount;
      } else {
        const legacySnap = await tx.get(
          db.collection("registrations").where("eventId", "==", String(trueEventId))
        );
        currentCount = legacySnap.size;
      }

      const registrationLimit = freshEvent.registrationLimit
        ? parseInt(freshEvent.registrationLimit, 10)
        : null;

      if (registrationLimit && currentCount >= registrationLimit) {
        return {
          replayed: false,
          response: {
            success: false,
            reason: "FORM_FULL",
            registrationCount: currentCount,
          },
        };
      }

      const registrationRef = db.collection("registrations").doc();
      const responsePayload = {
        success: true,
        message: "Registration submitted successfully",
        registrationId: registrationRef.id,
        registrationCount: currentCount + 1,
        limit: registrationLimit || null,
        computedAmount: pricing.computedAmount,
        pricingBreakdown: pricing.pricingBreakdown,
      };

      tx.set(registrationRef, finalEntry);
      tx.set(dedupRef, {
        eventId: String(trueEventId),
        email: normalizedEmail,
        registrationId: registrationRef.id,
        createdAt: nowIso,
      });
      tx.set(
        eventDocRef,
        {
          registrationCount: currentCount + 1,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      if (idemRef) {
        tx.set(idemRef, {
          payloadHash,
          response: responsePayload,
          createdAt: nowIso,
        });
      }

      const { outboxId } = stageOutboxInTransaction({
        tx,
        db,
        operationType: "event_registration",
        entityId: registrationRef.id,
        urlEnvName: "APPS_SCRIPT_EVENTS_URL",
        secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
        secretFieldName: "adminKey",
        payload: { ...finalEntry, registrationId: registrationRef.id },
        nowIso,
      });

      return {
        replayed: false,
        response: responsePayload,
        registrationId: registrationRef.id,
        outboxId,
      };
    });

    if (!txOutcome.replayed && txOutcome.response.success) {
      // Non-blocking durable sync updating transactionally staged sync_outbox record
      void dispatchAppsScriptSync({
        db,
        operationType: "event_registration",
        entityId: txOutcome.registrationId,
        outboxId: txOutcome.outboxId,
        urlEnvName: "APPS_SCRIPT_EVENTS_URL",
        secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
        secretFieldName: "adminKey",
        payload: { ...finalEntry, registrationId: txOutcome.registrationId },
        env,
        fetchImpl,
      });
    }

    return txOutcome.response;
  }

  // 2. Get Event Counts
  async function getEventCounts() {
    if (!db) throw new Error("Firestore database is not initialized.");

    const snapshot = await db.collection("registrations").get();
    const counts = {};

    snapshot.forEach((doc) => {
      const data = doc.data();
      if (data.eventId) {
        counts[data.eventId] = (counts[data.eventId] || 0) + 1;
      }
    });

    return counts;
  }

  return { submitRegistration, getEventCounts };
}

const defaultRegistrationService = createRegistrationService();
export const submitRegistration = defaultRegistrationService.submitRegistration;
export const getEventCounts = defaultRegistrationService.getEventCounts;
