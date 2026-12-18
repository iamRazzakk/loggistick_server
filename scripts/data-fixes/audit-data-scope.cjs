// QA-17 data scope (2026-12-18): staff limited to some Funding Sources see only
// records linked to those Funding Sources. This shows what such staff would
// NOT see because the record has no Funding Source (or a missing one), and
// what each Funding Source holds, before any scope is turned on.
//
// READ ONLY. Run from the server folder:
//   node scripts/data-fixes/audit-data-scope.cjs
//
// Reports:
//  1. Funding Sources with their organization (payer) and record counts.
//  2. Bookings, riders and approved records with no Funding Source: only staff
//     with "Private pay" (or all data) see them.
//  3. Records pointing at a Funding Source that no longer exists.
//  4. Payments and reports with no booking (scoped staff never see them).
//  5. Riders whose Funding Source differs from the Funding Source of their
//     linked approved record or of their bookings (seen by both scopes).
//  6. Current staff scopes.
// Nothing is changed.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const mongoose = require("mongoose");

const count = (col, filter) => col.countDocuments(filter);

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const users = db.collection("users");
  const bookings = db.collection("bookings");
  const records = db.collection("ridereligibilities");
  const counties = db.collection("counties");
  const payers = db.collection("payers");
  const payments = db.collection("payments");
  const reports = db.collection("reports");

  const payerName = new Map(
    (await payers.find({}, { projection: { name: 1 } }).toArray()).map((p) => [String(p._id), p.name]),
  );
  const countyList = await counties.find({}, { projection: { name: 1, payersId: 1 } }).toArray();
  const countyIds = countyList.map((c) => c._id);
  const name = (id) => countyList.find((c) => String(c._id) === String(id))?.name || String(id);

  // 1. Funding Sources
  console.log(`\n1. Funding Sources: ${countyList.length}`);
  for (const c of countyList) {
    const [b, r, e] = await Promise.all([
      count(bookings, { countyId: c._id }),
      count(users, { role: "USER", county: c._id }),
      count(records, { countyId: c._id }),
    ]);
    console.log(
      `   ${c._id}  ${c.name || "(no name)"}  organization: ${payerName.get(String(c.payersId)) || "none"}  bookings ${b}  riders ${r}  approved records ${e}`,
    );
  }

  // 2. No Funding Source
  const none = { $in: [null] };
  const [bNone, bTotal, rNone, rTotal, eNone] = await Promise.all([
    count(bookings, { countyId: none }),
    count(bookings, {}),
    count(users, { role: "USER", county: none }),
    count(users, { role: "USER" }),
    count(records, { countyId: none }),
  ]);
  console.log("\n2. No Funding Source (only Private pay / all-data staff see these):");
  console.log(`   bookings ${bNone} of ${bTotal}`);
  console.log(`   riders   ${rNone} of ${rTotal}`);
  console.log(`   approved records ${eNone}`);
  const recentNone = await bookings
    .find({ countyId: none }, { projection: { createdAt: 1, bookingStatus: 1, payerSource: 1 } })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();
  for (const b of recentNone) {
    console.log(
      `     latest: ${b._id}  ${b.bookingStatus}  created ${b.createdAt ? new Date(b.createdAt).toISOString().slice(0, 10) : "?"}  payer ${payerName.get(String(b.payerSource)) || "none"}`,
    );
  }

  // 3. Dangling Funding Source
  const dangling = { $nin: [...countyIds, null] };
  const [bDang, rDang, eDang] = await Promise.all([
    count(bookings, { countyId: dangling }),
    count(users, { role: "USER", county: dangling }),
    count(records, { countyId: dangling }),
  ]);
  console.log("\n3. Funding Source no longer exists (nobody scoped sees these):");
  console.log(`   bookings ${bDang}, riders ${rDang}, approved records ${eDang}`);

  // 4. Payments / reports without a booking
  const bookingIds = new Set((await bookings.find({}, { projection: { _id: 1 } }).toArray()).map((b) => String(b._id)));
  const pays = await payments.find({}, { projection: { bookingId: 1 } }).toArray();
  const reps = await reports.find({}, { projection: { bookingId: 1 } }).toArray();
  const orphan = (rows) => rows.filter((r) => !r.bookingId || !bookingIds.has(String(r.bookingId))).length;
  console.log("\n4. With no (existing) booking, hidden from scoped staff:");
  console.log(`   payments ${orphan(pays)} of ${pays.length}`);
  console.log(`   reports  ${orphan(reps)} of ${reps.length}`);

  // 5. Riders spanning Funding Sources
  const linked = await records
    .find({ linkedUserId: { $ne: null } }, { projection: { linkedUserId: 1, countyId: 1 } })
    .toArray();
  const byRider = new Map();
  const add = (rider, county) => {
    if (!rider || !county) return;
    const set = byRider.get(String(rider)) || new Set();
    set.add(String(county));
    byRider.set(String(rider), set);
  };
  for (const r of linked) add(r.linkedUserId, r.countyId);
  for (const u of await users.find({ role: "USER", county: { $ne: null } }, { projection: { county: 1 } }).toArray()) {
    add(u._id, u.county);
  }
  const perRider = await bookings
    .aggregate([
      { $match: { countyId: { $ne: null } } },
      { $group: { _id: { u: "$userId", c: "$countyId" } } },
    ])
    .toArray();
  for (const p of perRider) add(p._id.u, p._id.c);
  const multi = [...byRider.entries()].filter(([, s]) => s.size > 1);
  console.log(`\n5. Riders linked to more than one Funding Source: ${multi.length}`);
  for (const [rider, set] of multi.slice(0, 30)) {
    console.log(`   ${rider}  ${[...set].map(name).join(", ")}`);
  }

  // 6. Staff scopes
  const staff = await users
    .find(
      { $or: [{ role: "DISPATCHER" }, { extraRoles: "DISPATCHER" }] },
      { projection: { email: 1, dataScope: 1, isBanned: 1 } },
    )
    .toArray();
  console.log(`\n6. Dashboard staff: ${staff.length}`);
  for (const s of staff) {
    const d = s.dataScope;
    const text =
      !d || d.all !== false
        ? "all data"
        : [
            ...(d.payerIds || []).map((p) => `org ${payerName.get(String(p)) || p}`),
            ...(d.countyIds || []).map(name),
            ...(d.includePrivatePay ? ["private pay"] : []),
          ].join(", ");
    console.log(`   ${s.email}${s.isBanned ? " (suspended)" : ""}: ${text}`);
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
