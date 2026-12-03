import { db as defaultDb } from "./firebase.js";
import { dispatchAppsScriptSync, stageOutboxInTransaction } from "./syncOutbox.js";

export function createEventsService({ db = defaultDb, env = process.env, fetchImpl = fetch } = {}) {
  // Background durable sync (updates transactionally staged sync_outbox record)
  function syncToGoogleSheets(action, id, body = {}, outboxId = null) {
    void dispatchAppsScriptSync({
      db,
      operationType: `event_${action}`,
      entityId: id,
      outboxId,
      urlEnvName: "APPS_SCRIPT_EVENTS_URL",
      secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
      secretFieldName: "adminKey",
      payload: { action, id, ...body },
      env,
      fetchImpl,
    });
  }

  async function getAllEvents(activeOnly = false) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const snapshot = await db.collection("events").get();
    const events = [];
    const now = new Date();

    snapshot.forEach((doc) => {
      const event = doc.data();
      if (activeOnly) {
        if (!event.isActive) return;
        const eventDate = new Date(event.date);
        if (!isNaN(eventDate) && eventDate < now) return;
      }
      events.push(event);
    });

    return events;
  }

  async function getEvent(identifier) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const doc = await db.collection("events").doc(identifier).get();
    if (doc.exists) return doc.data();

    const decodedSearch = decodeURIComponent(identifier).replace(/_/g, " ").toLowerCase();
    const snapshot = await db.collection("events").get();

    const matchedDocs = snapshot.docs.filter((d) => String(d.data().eventName).toLowerCase() === decodedSearch);
    if (matchedDocs.length === 0) throw new Error("Event not found");

    const activeDoc = matchedDocs.find((d) => d.data().isActive === true);
    const foundDoc = activeDoc || matchedDocs[0];
    if (!foundDoc) throw new Error("Event not found");

    return foundDoc.data();
  }

  async function toggleEvent(eventId) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("events").doc(eventId);
    const nowIso = new Date().toISOString();
    let newVal;
    let outboxId = null;

    if (typeof db.runTransaction === "function") {
      const txRes = await db.runTransaction(async (tx) => {
        const doc = await tx.get(docRef);
        if (!doc.exists) throw new Error("Event not found");
        newVal = !doc.data().isActive;
        tx.set(docRef, { isActive: newVal, updatedAt: nowIso }, { merge: true });
        const staged = stageOutboxInTransaction({
          tx,
          db,
          operationType: "event_toggleEvent",
          entityId: eventId,
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "toggleEvent", id: eventId },
          nowIso,
        });
        return { newVal, outboxId: staged.outboxId };
      });
      newVal = txRes.newVal;
      outboxId = txRes.outboxId;
    } else {
      const doc = await docRef.get();
      if (!doc.exists) throw new Error("Event not found");
      newVal = !doc.data().isActive;
      await docRef.update({ isActive: newVal, updatedAt: nowIso });
    }

    syncToGoogleSheets("toggleEvent", eventId, {}, outboxId);
    return { success: true, isActive: newVal };
  }

  async function deleteEvent(eventId) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("events").doc(eventId);
    const nowIso = new Date().toISOString();
    let outboxId = null;

    if (typeof db.runTransaction === "function") {
      outboxId = await db.runTransaction(async (tx) => {
        const doc = await tx.get(docRef);
        if (!doc.exists) throw new Error("Event not found");
        tx.set(docRef, { isActive: false, deletedAt: nowIso }, { merge: true });
        const staged = stageOutboxInTransaction({
          tx,
          db,
          operationType: "event_deleteEvent",
          entityId: eventId,
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "deleteEvent", id: eventId },
          nowIso,
        });
        return staged.outboxId;
      });
    } else {
      const doc = await docRef.get();
      if (!doc.exists) throw new Error("Event not found");
      await docRef.update({ isActive: false, deletedAt: nowIso });
    }

    syncToGoogleSheets("deleteEvent", eventId, {}, outboxId);
    return { success: true };
  }

  async function createEvent(eventData) {
    if (!db) throw new Error("Firestore database is not initialized.");

    let eventId = eventData.eventId;
    if (!eventId) {
      const snapshot = await db.collection("events").get();
      let maxEvtId = 0;
      snapshot.docs.forEach((doc) => {
        const id = doc.id;
        if (id.startsWith("EVT") && id.length <= 8) {
          const num = parseInt(id.substring(3), 10);
          if (!isNaN(num) && num > maxEvtId) maxEvtId = num;
        }
      });
      eventId = `EVT${String(maxEvtId + 1).padStart(3, "0")}`;
    }

    const docRef = db.collection("events").doc(eventId);
    const nowIso = new Date().toISOString();
    let outboxId = null;

    if (typeof db.runTransaction === "function") {
      outboxId = await db.runTransaction(async (tx) => {
        tx.set(docRef, {
          ...eventData,
          eventId,
          registrationCount: 0,
          createdAt: nowIso,
        });
        const staged = stageOutboxInTransaction({
          tx,
          db,
          operationType: "event_createEvent",
          entityId: eventId,
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "createEvent", id: eventId, ...eventData },
          nowIso,
        });
        return staged.outboxId;
      });
    } else {
      await docRef.set({
        ...eventData,
        eventId,
        registrationCount: 0,
        createdAt: nowIso,
      });
    }

    syncToGoogleSheets("createEvent", eventId, eventData, outboxId);
    return { success: true, eventId };
  }

  async function editEvent(eventId, eventData) {
    if (!db) throw new Error("Firestore database is not initialized.");

    const docRef = db.collection("events").doc(eventId);
    const nowIso = new Date().toISOString();
    let outboxId = null;

    if (typeof db.runTransaction === "function") {
      outboxId = await db.runTransaction(async (tx) => {
        const doc = await tx.get(docRef);
        if (!doc.exists) throw new Error("Event not found");
        tx.set(docRef, { ...eventData, updatedAt: nowIso }, { merge: true });
        const staged = stageOutboxInTransaction({
          tx,
          db,
          operationType: "event_editEvent",
          entityId: eventId,
          urlEnvName: "APPS_SCRIPT_EVENTS_URL",
          secretEnvName: "APPS_SCRIPT_ADMIN_KEY",
          secretFieldName: "adminKey",
          payload: { action: "editEvent", id: eventId, ...eventData },
          nowIso,
        });
        return staged.outboxId;
      });
    } else {
      const doc = await docRef.get();
      if (!doc.exists) throw new Error("Event not found");
      await docRef.update({ ...eventData, updatedAt: nowIso });
    }

    syncToGoogleSheets("editEvent", eventId, eventData, outboxId);
    return { success: true, eventId };
  }

  return { getAllEvents, getEvent, toggleEvent, deleteEvent, createEvent, editEvent };
}

const defaultEventsService = createEventsService();
export const getAllEvents = defaultEventsService.getAllEvents;
export const getEvent = defaultEventsService.getEvent;
export const toggleEvent = defaultEventsService.toggleEvent;
export const deleteEvent = defaultEventsService.deleteEvent;
export const createEvent = defaultEventsService.createEvent;
export const editEvent = defaultEventsService.editEvent;
