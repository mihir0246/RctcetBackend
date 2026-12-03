// ContactUs with Firestore (Public gviz/tq fallback removed to prevent unauthenticated PII exposure)
import { db } from "./firebase.js";

// ---------- READ ----------
async function readContactUs() {
  if (!db) {
    throw new Error("Firestore database is not initialized.");
  }

  const snapshot = await db.collection("contacts").orderBy("createdAt", "desc").get();
  if (!snapshot.empty) {
    return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  }
  return [];
}

// ---------- APPEND ----------
async function appendDataContactUs(newRow) {
  const [id, firstname, lastname, mail, phno, message] = newRow;

  if (!db) throw new Error("Firestore database is not initialized.");

  await db.collection("contacts").doc(String(id)).set({
    id: String(id),
    firstname,
    lastname,
    mail,
    phno,
    message,
    createdAt: new Date().toISOString(),
  });
  console.log(`Firestore backup saved for contact ID ${id}`);

  return { updatedCells: 6 };
}

export { readContactUs, appendDataContactUs };
