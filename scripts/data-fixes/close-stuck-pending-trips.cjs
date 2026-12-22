// One-off data fix (QA 2026-12-18): closes the two QA test trips that were stuck
// in "Pending Review" (#LOGISS-8A3A7C, #LOGISS-8A3A96, rider "Rakib Tester 12").
// They had bookingStatus "pending" but isApproved "approved", so they showed in
// neither the Pending queue nor Ready to Assign and could not be cancelled.
//
// Run from the server folder: node scripts/data-fixes/close-stuck-pending-trips.cjs [--apply]
// Dry run by default (prints what it would change). --apply first saves each
// trip as a backup JSON (BACKUP_DIR, default /root), then writes.
//
// Sets bookingStatus "cancelled", cancellationReason "Rakib QA cleanup",
// cancellationOutcome "none" (no fee) and adds one audit-trail entry.
// isApproved is NOT touched: a cancel must never mark a trip rejected.
// No notification is sent (direct DB write, no app events).
//
// Safety: only trips whose rider's name starts with "Rakib Tester", exactly one
// trip per code, and only trips that are not already closed.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const CODES = ["8A3A7C", "8A3A96"];
const REASON = "Rakib QA cleanup";
const CLOSED = ["cancelled", "completed", "no-show", "trip-completed"];
const RIDER_NAME = /^rakib\s+tester\b/i;

const fullName = (u) =>
  [u?.firstName, u?.middleName, u?.lastName].filter(Boolean).join(" ").replace(/\s+/g, " ").trim() ||
  String(u?.name || "").trim();

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const bookings = mongoose.connection.collection("bookings");
  const users = mongoose.connection.collection("users");

  console.log(APPLY ? "== APPLY mode: changes will be written" : "== DRY RUN (add --apply to write)");

  for (const code of CODES) {
    // Trip number = last 6 hex chars of the booking _id, upper-cased.
    const matches = await bookings
      .find({
        $expr: {
          $regexMatch: { input: { $toString: "$_id" }, regex: `${code.toLowerCase()}$`, options: "i" },
        },
      })
      .project({ _id: 1, userId: 1, bookingStatus: 1, isApproved: 1, serviceDate: 1, pickupTime: 1, cancellationReason: 1 })
      .toArray();

    console.log(`\n#LOGISS-${code}: ${matches.length} match(es)`);
    if (matches.length !== 1) {
      console.log("   !! Expected exactly one trip. Skipping this code.");
      continue;
    }
    const trip = matches[0];
    const rider = trip.userId
      ? await users.findOne({ _id: trip.userId }, { projection: { firstName: 1, middleName: 1, lastName: 1, name: 1, email: 1 } })
      : null;
    const riderName = fullName(rider);
    console.log(
      `   _id=${trip._id} rider="${riderName}" <${rider?.email || "-"}> date=${trip.serviceDate} pickup=${trip.pickupTime}` +
        ` bookingStatus=${trip.bookingStatus} isApproved=${trip.isApproved ?? "(none)"}`,
    );

    if (!RIDER_NAME.test(riderName)) {
      console.log('   !! Rider is not a "Rakib Tester" test rider. Refusing to touch it.');
      continue;
    }
    if (CLOSED.includes(trip.bookingStatus)) {
      console.log(`   Already ${trip.bookingStatus}. Nothing to change.`);
      continue;
    }

    const now = new Date();
    const set = {
      bookingStatus: "cancelled",
      cancellationReason: REASON,
      cancellationOutcome: "none",
      updatedAt: now,
    };
    const audit = {
      at: now,
      role: "system",
      name: "Data fix script",
      channel: "system",
      action: "status:cancelled",
      summary: `Status: ${trip.bookingStatus === "pending" ? "Pending Review" : trip.bookingStatus} → Cancelled`,
      changes: [
        { field: "bookingStatus", from: trip.bookingStatus, to: "cancelled" },
        { field: "cancellationReason", from: trip.cancellationReason ?? null, to: REASON },
      ],
      reason: REASON,
    };
    console.log(`   would set: ${JSON.stringify(set)} (isApproved unchanged)`);

    if (!APPLY) continue;
    const full = await bookings.findOne({ _id: trip._id });
    const backup = `${process.env.BACKUP_DIR || "/root"}/booking-${trip._id}-backup-${Date.now()}.json`;
    fs.writeFileSync(backup, JSON.stringify(full));
    console.log(`   backup saved: ${backup}`);
    const res = await bookings.updateOne(
      // Only if nobody changed it since we read it.
      { _id: trip._id, bookingStatus: trip.bookingStatus },
      { $set: set, $push: { auditTrail: audit } },
    );
    console.log(res.modifiedCount === 1 ? "   SAVED." : "   !! Not saved (trip changed meanwhile). Run again.");
  }

  await mongoose.disconnect();
})().catch(async (e) => {
  console.error("ERROR:", e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
