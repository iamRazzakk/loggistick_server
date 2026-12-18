// One-off data fix: staff cancellations that were stored as rejections.
// The dashboard used to cancel every trip with { isApproved: "rejected",
// bookingStatus: "cancelled" }, so a cancelled trip that had already been
// approved reads as "Rejected" (trip trail, System Logs, UI). From now on a trip
// is rejected only when it was declined while isApproved was "pending"; a
// cancel keeps the approval state.
//
// Finds trips with bookingStatus "cancelled" + isApproved "rejected" and looks
// at the evidence of how isApproved became "rejected":
//   1. the trip's own auditTrail (changes: { field: "isApproved", from, to })
//   2. SystemLog entries (module "booking", entityId = trip id) when the trail has none
// The last approved -> rejected change found = a staff cancel: isApproved goes
// back to "approved". pending -> rejected = a genuine decline: left alone.
// No evidence, or the two sources disagree: left alone and listed as ambiguous.
//
// Restoring "approved" on a cancelled trip does not make it count anywhere:
// every query that keys on isApproved also excludes cancelled trips
// (contract limits, Pending Review, Ready to Assign, bulk assign, trip timers).
//
// DRY RUN by default. Run from the server folder:
//   node scripts/data-fixes/fix-cancels-marked-rejected.cjs                 (read only: lists)
//   node scripts/data-fixes/fix-cancels-marked-rejected.cjs --apply         (fixes; backup JSON
//        first, BACKUP_DIR default /root)
//   --ids=<bookingId>,<bookingId>   only these trips
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const APPLY = process.argv.includes("--apply");
const IDS = (arg("ids") || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const NOTE = "Data fix: cancellation was stored as rejected";
const tripNo = (id) => `#${String(id).slice(-6).toUpperCase()}`;
const when = (d) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "?");
const personName = (u) =>
  u ? (u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || String(u._id)) : undefined;

/** Last isApproved -> "rejected" change in the trip's own trail. */
const fromAuditTrail = (booking) => {
  const hits = [];
  for (const entry of booking.auditTrail || []) {
    for (const c of entry.changes || []) {
      if (c && c.field === "isApproved" && c.to === "rejected") {
        hits.push({ source: "audit trail", from: c.from, at: entry.at, byId: entry.by, byName: entry.name, role: entry.role });
      }
    }
  }
  hits.sort((a, b) => new Date(a.at) - new Date(b.at));
  return hits[hits.length - 1];
};

/** Last isApproved -> "rejected" change in System Logs. */
const fromSystemLogs = (logs) => {
  const hits = [];
  for (const log of logs || []) {
    for (const c of log.changes || []) {
      if (c && c.field === "isApproved" && c.after === "rejected") {
        hits.push({ source: "system log", from: c.before, at: log.createdAt, byId: log.actorId, byName: log.actorEmail, role: log.actorRole });
      }
    }
  }
  hits.sort((a, b) => new Date(a.at) - new Date(b.at));
  return hits[hits.length - 1];
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const bookings = db.collection("bookings");
  const systemLogs = db.collection("systemlogs");
  const users = db.collection("users");

  const filter = { bookingStatus: "cancelled", isApproved: "rejected" };
  if (IDS.length) {
    const bad = IDS.filter((id) => !mongoose.Types.ObjectId.isValid(id));
    if (bad.length) throw new Error(`Not a booking id: ${bad.join(", ")}`);
    filter._id = { $in: IDS.map((id) => new mongoose.Types.ObjectId(id)) };
  }
  const trips = await bookings
    .find(filter, { projection: { userId: 1, serviceDate: 1, pickupTime: 1, cancelledBy: 1, cancellationReason: 1, auditTrail: 1, updatedAt: 1 } })
    .sort({ serviceDate: 1 })
    .toArray();
  console.log(`\nCancelled trips stored as isApproved "rejected": ${trips.length}`);
  if (!trips.length) return;

  const logs = await systemLogs
    .find({ module: "booking", entityId: { $in: trips.map((t) => String(t._id)) }, "changes.field": "isApproved" })
    .project({ entityId: 1, changes: 1, createdAt: 1, actorId: 1, actorEmail: 1, actorRole: 1 })
    .toArray();
  const logsByTrip = new Map();
  for (const log of logs) {
    if (!logsByTrip.has(log.entityId)) logsByTrip.set(log.entityId, []);
    logsByTrip.get(log.entityId).push(log);
  }

  const userIds = new Set();
  for (const t of trips) {
    if (t.userId) userIds.add(String(t.userId));
    if (t.cancelledBy) userIds.add(String(t.cancelledBy));
    for (const e of t.auditTrail || []) if (e.by) userIds.add(String(e.by));
  }
  for (const l of logs) if (l.actorId) userIds.add(String(l.actorId));
  const people = new Map(
    (
      await users
        .find({ _id: { $in: [...userIds].filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id)) } })
        .project({ name: 1, firstName: 1, lastName: 1, email: 1 })
        .toArray()
    ).map((u) => [String(u._id), u]),
  );

  const toFix = [];
  const declines = [];
  const ambiguous = [];
  for (const t of trips) {
    const audit = fromAuditTrail(t);
    const syslog = fromSystemLogs(logsByTrip.get(String(t._id)));
    const row = {
      trip: t,
      rider: personName(people.get(String(t.userId))) || (t.userId ? String(t.userId) : "?"),
      evidence: audit || syslog,
    };
    if (!audit && !syslog) {
      ambiguous.push({ ...row, why: "no isApproved change in audit trail or System Logs" });
    } else if (audit && syslog && String(audit.from) !== String(syslog.from)) {
      ambiguous.push({ ...row, why: `audit trail says ${audit.from} -> rejected, System Logs say ${syslog.from} -> rejected` });
    } else if (row.evidence.from === "approved") {
      toFix.push(row);
    } else if (row.evidence.from === "pending") {
      declines.push(row);
    } else {
      ambiguous.push({ ...row, why: `previous approval was "${row.evidence.from ?? "unset"}"` });
    }
  }

  const who = (row) => {
    const e = row.evidence;
    const byId = (e && e.byId) || row.trip.cancelledBy;
    const name = (e && e.byName) || personName(people.get(String(byId))) || (byId ? String(byId) : "?");
    return `${name}${e && e.role ? ` (${e.role})` : ""}`;
  };
  const line = (row) =>
    `  ${tripNo(row.trip._id)}  ${row.trip._id}  rider: ${row.rider}  service: ${row.trip.serviceDate || "?"} ${row.trip.pickupTime || ""}`.trimEnd();

  console.log(`\n== Staff cancels to fix (approved -> rejected): ${toFix.length}`);
  for (const row of toFix) {
    console.log(line(row));
    console.log(`      previous approval: approved | cancelled by: ${who(row)} | at: ${when(row.evidence.at)} | evidence: ${row.evidence.source}${row.trip.cancellationReason ? ` | reason: ${row.trip.cancellationReason}` : ""}`);
  }

  console.log(`\n== Genuine declines of pending trips (left as rejected): ${declines.length}`);
  for (const row of declines) console.log(`${line(row)}  | declined by: ${who(row)} at ${when(row.evidence.at)}`);

  console.log(`\n== Ambiguous, NOT changed (check by hand): ${ambiguous.length}`);
  for (const row of ambiguous) console.log(`${line(row)}  | ${row.why}`);

  if (!toFix.length) {
    console.log("\nNothing to fix.");
    return;
  }
  if (!APPLY) {
    console.log(`\n(dry run — run again with --apply to set isApproved back to "approved" on ${toFix.length} trip(s))`);
    return;
  }

  const dir = process.env.BACKUP_DIR || "/root";
  const file = path.join(dir, `backup-cancels-marked-rejected-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify(toFix.map((r) => ({ _id: String(r.trip._id), isApproved: "rejected", bookingStatus: "cancelled" })), null, 2));
  console.log(`\nbackup saved: ${file}`);

  let saved = 0;
  for (const row of toFix) {
    // Same shape as booking.audit buildAuditEntry with no user (channel "system").
    const entry = {
      at: new Date(),
      channel: "system",
      action: "data_fix",
      summary: NOTE,
      changes: [{ field: "isApproved", from: "rejected", to: "approved" }],
      reason: `Staff cancel on ${when(row.evidence.at)} by ${who(row)} was saved as a rejection (evidence: ${row.evidence.source}).`,
    };
    const res = await bookings.updateOne(
      { _id: row.trip._id, bookingStatus: "cancelled", isApproved: "rejected" },
      Array.isArray(row.trip.auditTrail)
        ? { $set: { isApproved: "approved" }, $push: { auditTrail: entry } }
        : { $set: { isApproved: "approved", auditTrail: [entry] } },
    );
    if (res.modifiedCount) saved += 1;
    else console.log(`  ${tripNo(row.trip._id)} changed since the read; skipped.`);
  }
  console.log(`SAVED: ${saved} of ${toFix.length} trip(s) set back to isApproved "approved".`);
})()
  .then(() => mongoose.disconnect())
  .catch(async (e) => {
    console.error("ERROR:", e.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
