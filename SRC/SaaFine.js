// SaaFine.js with Firestore Transaction Concurrency & Server-Computed Late Surcharges
import { db as defaultDb } from "./firebase.js";

const ALLOWED_SAAFINE_UPDATE_FIELDS = [
  "name",
  "date",
  "baseAmount",
  "surcharge",
  "paymentDeadline",
  "reason",
  "mail",
  "status",
  "totalPaid",
];

/**
 * Authoritative server-side SaaFine due calculation matching SaaFineTable.jsx surcharge policy.
 */
export function computeAuthoritativeFineTotal(fineRecord, now = new Date()) {
  const base = Number(fineRecord.baseAmount ?? 50);
  const surcharge = Number(fineRecord.surcharge ?? 25);

  if (!fineRecord.paymentDeadline) return base;

  const deadline = new Date(fineRecord.paymentDeadline);
  if (isNaN(deadline.getTime())) return base;

  const normalizedNow = new Date(now);
  deadline.setHours(0, 0, 0, 0);
  normalizedNow.setHours(0, 0, 0, 0);

  if (normalizedNow <= deadline) return base;

  const diffDays = Math.ceil(Math.abs(normalizedNow - deadline) / (1000 * 60 * 60 * 24));
  const weeksLate = Math.ceil(diffDays / 7);
  return base + weeksLate * surcharge;
}

export function createSaaFineService({ db = defaultDb } = {}) {
  // ---------- READ ----------
  async function readSaaFine() {
    if (!db) {
      console.error("Firestore not initialized.");
      return [];
    }

    try {
      const snapshot = await db.collection("saafine").orderBy("createdAt", "desc").get();
      if (!snapshot.empty) {
        return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      }
      return [];
    } catch (err) {
      console.error("Firestore SaaFine read error:", err.message);
      return [];
    }
  }

  // ---------- APPEND ----------
  async function appendSaaFine(newRecord) {
    const { id, name, date, baseAmount, surcharge, paymentDeadline, reason, mail, status } = newRecord;

    if (!db) throw new Error("Firestore database is not initialized.");

    await db.collection("saafine").doc(String(id)).set({
      id: String(id),
      name,
      date,
      baseAmount: Number(baseAmount ?? 50),
      surcharge: Number(surcharge ?? 25),
      paymentDeadline,
      reason,
      mail,
      status: status || "UNPAID",
      createdAt: new Date().toISOString(),
    });
    console.log(`Firestore backup saved for SaaFine ID ${id}`);

    return { updatedCells: 9 };
  }

  // ---------- UPDATE ----------
  async function updateSaaFine(id, updatedValues = {}) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("saafine").doc(String(id));
    const existing = await docRef.get();
    if (!existing.exists) {
      return null;
    }

    const safeUpdate = {};
    for (const key of ALLOWED_SAAFINE_UPDATE_FIELDS) {
      if (updatedValues[key] !== undefined) {
        safeUpdate[key] = updatedValues[key];
      }
    }

    await docRef.set(
      {
        ...safeUpdate,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    return { updatedCells: 1, existing: existing.data() };
  }

  // ---------- ATOMIC MARK AS PAID ----------
  async function markSaaFinePaid(id, { totalPaid, actor = {}, now = new Date() } = {}) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("saafine").doc(String(id));
    const paidAt = new Date(now).toISOString();

    return await db.runTransaction(async (tx) => {
      const existing = await tx.get(docRef);
      if (!existing.exists) {
        const notFound = new Error("SaaFine ID not found.");
        notFound.statusCode = 404;
        throw notFound;
      }

      const current = existing.data() || {};
      if (String(current.status || "").toUpperCase() === "PAID") {
        const conflict = new Error("SaaFine record is already marked as PAID.");
        conflict.statusCode = 409;
        throw conflict;
      }

      const authoritativeDue = computeAuthoritativeFineTotal(current, now);
      if (totalPaid !== undefined && Math.abs(Number(totalPaid) - authoritativeDue) > 0.01) {
        const mismatch = new Error(
          `Submitted payment (${totalPaid}) does not match authoritative fine amount due (${authoritativeDue}).`
        );
        mismatch.statusCode = 400;
        throw mismatch;
      }

      tx.set(
        docRef,
        {
          status: "PAID",
          totalPaid: authoritativeDue,
          paidAt,
          paidByUid: actor.uid || "",
          paidByEmail: actor.email || "",
          updatedAt: paidAt,
        },
        { merge: true }
      );

      return { ...current, status: "PAID", totalPaid: authoritativeDue, paidAt };
    });
  }

  // ---------- DELETE ----------
  async function deleteSaaFine(id) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("saafine").doc(String(id));
    const existing = await docRef.get();
    if (!existing.exists) {
      return null;
    }

    await docRef.delete();
    return { success: true };
  }

  return { readSaaFine, appendSaaFine, updateSaaFine, markSaaFinePaid, deleteSaaFine };
}

const defaultSaaFineService = createSaaFineService();
export const readSaaFine = defaultSaaFineService.readSaaFine;
export const appendSaaFine = defaultSaaFineService.appendSaaFine;
export const updateSaaFine = defaultSaaFineService.updateSaaFine;
export const markSaaFinePaid = defaultSaaFineService.markSaaFinePaid;
export const deleteSaaFine = defaultSaaFineService.deleteSaaFine;
