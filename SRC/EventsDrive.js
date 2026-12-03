// EventsDrive.js — Reads strictly from Firestore `eventsDrive` or authenticated Sheets API
// (Unauthenticated gviz/tq queries against shared SPREADSHEET_ID removed to allow locking PII sheets private)
import { authenticateSheets } from "./auth.js";
import { db } from "./firebase.js";

// ---------- READ ----------
async function readEventsDrive() {
  if (db) {
    try {
      const snapshot = await db.collection("eventsDrive").get();
      if (!snapshot.empty) {
        return snapshot.docs.map((doc) => {
          const data = doc.data() || {};
          return {
            date: data.date || "",
            eventName: data.eventName || "",
            driveLink: data.driveLink || "",
          };
        });
      }
    } catch (err) {
      console.warn("Firestore EventsDrive read warning:", err.message);
    }
  }

  const dedicatedSpreadsheetId = (process.env.EVENTS_DRIVE_SPREADSHEET_ID || "").trim();
  if (!dedicatedSpreadsheetId) {
    return [];
  }

  const sheets = await authenticateSheets();
  if (!sheets) {
    return [];
  }

  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: dedicatedSpreadsheetId,
      range: "EventsDrive!A2:C",
    });
    const rows = response.data?.values || [];
    return rows.map((row) => ({
      date: row[0] || "",
      eventName: row[1] || "",
      driveLink: row[2] || "",
    }));
  } catch (error) {
    console.error("Error reading EventsDrive data via authenticated Sheets API:", error.message);
    return [];
  }
}

export { readEventsDrive };
