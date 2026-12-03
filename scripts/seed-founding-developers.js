import { db } from "../SRC/firebase.js";

export function createFoundingDeveloperDocs({ mihirUid, fuzailUid, createdAt = new Date().toISOString() }) {
  return [
    {
      uid: mihirUid,
      name: "Mihir Sonawane",
      designation: "Founding Developer",
      project: "RCTCET Platform",
      contribution: "Founding Development",
      recognitionType: "HISTORICAL",
      createdAt,
    },
    {
      uid: fuzailUid,
      name: "Fuzail Khan",
      designation: "Founding Developer",
      project: "RCTCET Platform",
      contribution: "Founding Development",
      recognitionType: "HISTORICAL",
      createdAt,
    },
  ];
}

if (process.argv[1]?.endsWith("seed-founding-developers.js")) {
  const mihirUid = process.argv[2] || process.env.MIHIR_UID || "";
  const fuzailUid = process.argv[3] || process.env.FUZAIL_UID || "";

  if (!mihirUid || !fuzailUid) {
    console.error("Usage: node scripts/seed-founding-developers.js <MIHIR_UID> <FUZAIL_UID>");
    process.exit(1);
  }

  const docs = createFoundingDeveloperDocs({ mihirUid, fuzailUid });
  Promise.all(
    docs.map((doc) => db.collection("founding_developers").doc(doc.uid).set(doc, { merge: false }))
  )
    .then(() => {
      console.log("Seeded founding_developers/{uid} collection.");
      process.exit(0);
    })
    .catch((err) => {
      console.error("Failed to seed founding_developers:", err);
      process.exit(1);
    });
}
