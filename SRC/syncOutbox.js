import crypto from "crypto";
import { postToAppsScript } from "./appsScriptClient.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildOutboxId(operationType, entityId) {
  return `sync_${operationType}_${crypto
    .createHash("sha256")
    .update(`${operationType}:${entityId}`)
    .digest("hex")
    .slice(0, 20)}`;
}

/**
 * Stages a durable `PENDING_SYNC` outbox record INSIDE the atomic business Firestore transaction.
 * Guarantees that even if the backend crashes immediately after commit, the outbox item survives
 * for manual/automated recovery via `/api/admin/sync/failures` and embeds deterministic `_operationId`.
 */
export function stageOutboxInTransaction({
  tx,
  db,
  operationType,
  entityId,
  urlEnvName,
  secretEnvName,
  secretFieldName,
  payload,
  contentType = "application/json",
  nowIso = new Date().toISOString(),
}) {
  const outboxId = buildOutboxId(operationType, entityId);
  const outboxPayload = { ...(payload || {}), _operationId: outboxId };
  const ref = db.collection("sync_outbox").doc(outboxId);

  tx.set(
    ref,
    {
      outboxId,
      operationType,
      entityId: String(entityId),
      urlEnvName,
      secretEnvName,
      secretFieldName,
      contentType,
      payload: outboxPayload,
      status: "PENDING_SYNC",
      reconciled: false,
      attempts: 0,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  return { outboxId, outboxPayload };
}

/**
 * Dispatches an authenticated Apps Script sync with bounded retries.
 * Updates the transactionally staged `sync_outbox/{outboxId}` doc to `SYNCED` (`reconciled: true`)
 * on success, or `FAILED_SYNC` (`reconciled: false`) on exhaustion so failures are never lost.
 */
export async function dispatchAppsScriptSync({
  db,
  operationType,
  entityId,
  urlEnvName,
  secretEnvName,
  secretFieldName,
  payload,
  contentType = "application/json",
  env = process.env,
  fetchImpl = fetch,
  maxAttempts = 2,
  retryDelayMs = 50,
  outboxId: preStagedOutboxId = null,
}) {
  const outboxId = preStagedOutboxId || buildOutboxId(operationType, entityId);
  const outboundPayload = { ...(payload || {}), _operationId: outboxId };
  let lastError = null;
  let attempts = 0;

  for (let i = 0; i < maxAttempts; i++) {
    attempts++;
    try {
      const response = await postToAppsScript({
        urlEnvName,
        secretEnvName,
        secretFieldName,
        payload: outboundPayload,
        contentType,
        requireHmac: true,
        env,
        fetchImpl,
      });

      let jsonBody = null;
      try {
        jsonBody = await response.json();
      } catch {
        // Handle non-JSON responses conservatively
      }

      if (response.ok && jsonBody && !jsonBody.error && jsonBody.status !== "error" && jsonBody.ok !== false) {
        if (db) {
          const nowIso = new Date().toISOString();
          await db
            .collection("sync_outbox")
            .doc(outboxId)
            .set(
              {
                outboxId,
                operationType,
                entityId: String(entityId),
                urlEnvName,
                secretEnvName,
                secretFieldName,
                contentType,
                payload: outboundPayload,
                status: "SYNCED",
                reconciled: true,
                attempts,
                lastError: null,
                reconciledAt: nowIso,
                updatedAt: nowIso,
              },
              { merge: true }
            );
        }
        return { ok: true, attempts, outboxId, response: jsonBody };
      }

      lastError =
        jsonBody?.error ||
        jsonBody?.message ||
        jsonBody?.code ||
        `Apps Script sync failed with HTTP ${response.status}`;
    } catch (err) {
      lastError = err.message || "Unknown Apps Script transport failure";
    }

    if (i + 1 < maxAttempts && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }

  console.error(
    `[Sync Outbox] Recording failed ${operationType} sync for ${entityId} after ${attempts} attempts: ${lastError}`
  );

  if (db) {
    const nowIso = new Date().toISOString();
    await db
      .collection("sync_outbox")
      .doc(outboxId)
      .set(
        {
          outboxId,
          operationType,
          entityId: String(entityId),
          urlEnvName,
          secretEnvName,
          secretFieldName,
          contentType,
          payload: outboundPayload,
          status: "FAILED_SYNC",
          reconciled: false,
          attempts,
          lastError: String(lastError).slice(0, 500),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { merge: true }
      );
  }

  return { ok: false, attempts, error: lastError, outboxId };
}

export async function listFailedSyncs(db) {
  if (!db) throw new Error("Firestore database is not initialized.");
  const snap = await db.collection("sync_outbox").where("reconciled", "==", false).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

export async function retryFailedSync({ db, outboxId, env = process.env, fetchImpl = fetch }) {
  if (!db) throw new Error("Firestore database is not initialized.");
  const ref = db.collection("sync_outbox").doc(String(outboxId));
  const claimTime = new Date().toISOString();

  // Atomically claim the outbox item before issuing external HTTP request to prevent concurrent double-delivery
  const record = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      const err = new Error("Sync outbox record not found.");
      err.statusCode = 404;
      throw err;
    }

    const data = snap.data() || {};
    if (data.reconciled === true) {
      const err = new Error("Sync outbox record has already been reconciled.");
      err.statusCode = 409;
      throw err;
    }
    if (data.status === "RETRYING") {
      const err = new Error("Sync outbox retry is already in progress.");
      err.statusCode = 409;
      throw err;
    }

    tx.set(
      ref,
      {
        status: "RETRYING",
        retryStartedAt: claimTime,
        updatedAt: claimTime,
      },
      { merge: true }
    );

    return data;
  });

  const retryPayload = {
    ...(record.payload || {}),
    _operationId: record.payload?._operationId || record.outboxId || String(outboxId),
  };

  try {
    const response = await postToAppsScript({
      urlEnvName: record.urlEnvName,
      secretEnvName: record.secretEnvName,
      secretFieldName: record.secretFieldName,
      payload: retryPayload,
      contentType: record.contentType || "application/json",
      requireHmac: true,
      env,
      fetchImpl,
    });
    const jsonBody = await response.json().catch(() => null);

    if (!response.ok || !jsonBody || jsonBody.error || jsonBody.status === "error" || jsonBody.ok === false) {
      const failure =
        jsonBody?.error || jsonBody?.code || `HTTP ${response.status || "error"}`;
      await ref.set(
        {
          status: "FAILED_SYNC",
          reconciled: false,
          attempts: Number(record.attempts || 0) + 1,
          lastError: String(failure).slice(0, 500),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return { ok: false, outboxId, error: failure };
    }

    await ref.set(
      {
        status: "RECONCILED",
        reconciled: true,
        attempts: Number(record.attempts || 0) + 1,
        lastError: null,
        reconciledAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return { ok: true, outboxId, response: jsonBody };
  } catch (err) {
    await ref.set(
      {
        status: "FAILED_SYNC",
        reconciled: false,
        attempts: Number(record.attempts || 0) + 1,
        lastError: String(err.message).slice(0, 500),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return { ok: false, outboxId, error: err.message };
  }
}
