// Client QA register Rev4 (2026-12-17), QA-01 / QA-02: existing riders whose
// approved passenger record never linked, so Funding Source booking was refused.
//
// READ ONLY. Run from the server folder:
//   node scripts/data-fixes/audit-rider-eligibility-links.cjs
//   node scripts/data-fixes/audit-rider-eligibility-links.cjs --county=<FundingSourceId>
//
// Reports:
//  1. Riders whose date of birth looks made up. Staff-created riders without a
//     date of birth used to get a random one (random time of day down to the
//     millisecond); a real date of birth is stored at a whole second.
//  2. Approved records with no linked rider, with the riders that share the
//     Authorization ID or last name and what differs (ID, last name, date of
//     birth, Funding Source).
// Nothing is changed. Fix each case in the dashboard (Edit Rider, or the
// approved list's "Link rider account" with a reason) so it is audited.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const mongoose = require("mongoose");

const countyArg = (process.argv.find((a) => a.startsWith("--county=")) || "").split("=")[1];

// Same rules as src/app/modules/riderEligibility (kept in step by hand).
const authKey = (v) => String(v || "").trim().toUpperCase().replace(/\s+/g, "");
const nameKey = (v) => String(v || "").trim().toLowerCase().replace(/[^a-z]/g, "");
const ymd = (v) => {
  if (!v) return "";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
};
const looksGenerated = (v) => {
  if (!v) return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime()) && (d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0);
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const users = db.collection("users");
  const records = db.collection("ridereligibilities");
  const counties = db.collection("counties");

  const countyName = new Map(
    (await counties.find({}, { projection: { name: 1 } }).toArray()).map((c) => [String(c._id), c.name || String(c._id)]),
  );

  // 1. Made-up dates of birth
  const riders = await users
    .find({ role: "USER" }, { projection: { firstName: 1, lastName: 1, email: 1, dateOfBirth: 1, createdAt: 1 } })
    .toArray();
  const generated = riders.filter((u) => looksGenerated(u.dateOfBirth));
  console.log(`\n1. Riders with a date of birth that looks made up: ${generated.length} of ${riders.length}`);
  for (const u of generated) {
    console.log(
      `   ${u._id}  ${[u.firstName, u.lastName].filter(Boolean).join(" ")}  <${u.email}>  DOB stored ${new Date(u.dateOfBirth).toISOString()}  created ${u.createdAt ? ymd(u.createdAt) : "?"}`,
    );
  }

  // 2. Approved records with no linked rider
  const filter = { linkedUserId: null };
  if (countyArg) filter.countyId = new mongoose.Types.ObjectId(countyArg);
  const unlinked = await records.find(filter).toArray();
  console.log(`\n2. Approved records with no linked rider: ${unlinked.length}`);
  for (const rec of unlinked) {
    const lastRx = new RegExp(`^\\s*${String(rec.lastName || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
    const authRx = new RegExp(`^\\s*${String(rec.authorizationId || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
    const candidates = await users
      .find(
        { role: "USER", $or: [{ authorizationID: authRx }, { lastName: lastRx }, ...(rec.email ? [{ email: String(rec.email).toLowerCase() }] : [])] },
        { projection: { firstName: 1, lastName: 1, email: 1, dateOfBirth: 1, authorizationID: 1, county: 1 } },
      )
      .limit(10)
      .toArray();
    console.log(
      `\n   ${rec.authorizationId}  ${[rec.firstName, rec.lastName].filter(Boolean).join(" ")}  DOB ${rec.dateOfBirth || "-"}  ${countyName.get(String(rec.countyId)) || rec.countyId}  status ${rec.status}`,
    );
    if (!candidates.length) {
      console.log("      no rider with this Authorization ID, last name or email");
      continue;
    }
    for (const u of candidates) {
      const diffs = [];
      if (authKey(u.authorizationID) !== authKey(rec.authorizationId)) diffs.push(`Auth ID ${u.authorizationID || "-"}`);
      if (nameKey(u.lastName) !== nameKey(rec.lastName)) diffs.push(`last name ${u.lastName || "-"}`);
      const dob = ymd(u.dateOfBirth);
      if (rec.dateOfBirth && dob && dob !== rec.dateOfBirth)
        diffs.push(`DOB ${dob}${looksGenerated(u.dateOfBirth) ? " (made up)" : ""}`);
      if (!u.county) diffs.push("no Funding Source on rider");
      else if (String(u.county) !== String(rec.countyId)) diffs.push(`Funding Source ${countyName.get(String(u.county)) || u.county}`);
      const taken = await records.findOne({ countyId: rec.countyId, linkedUserId: u._id }, { projection: { authorizationId: 1 } });
      if (taken) diffs.push(`already linked to ${taken.authorizationId}`);
      console.log(
        `      rider ${u._id}  ${[u.firstName, u.lastName].filter(Boolean).join(" ")}  <${u.email}>  ${diffs.length ? `differs: ${diffs.join("; ")}` : "all match (edit the record to link automatically)"}`,
      );
    }
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
