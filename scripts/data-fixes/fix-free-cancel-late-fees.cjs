// One-off data fix (2026-12-18): cancels that wrongly got the late-cancellation fee.
//
// Until the fix in booking.update.service.ts, a cancel read the pickup instant with
// Date.parse(`${serviceDate}T${pickupTime}`), which is NaN for stored "10:30 AM" times,
// so EVERY cancel counted as late and got the funding source's late-cancel fee
// (cancellationNoShow.lateCancellationPassenger / lateCancellationFundingSource). A $0
// trip also stayed "paid", so the rider profile showed "Copay collected $1.00".
//
// This finds cancelled trips (not no-shows) whose fare equals the late-cancel fee
// although the cancel was made >= the funding source's freeCancellationWindowHours
// before pickup, and resets them to what a free cancel sets now:
//   passengerCoPay 0, organizationContribution 0, totalPrice 0, paymentStatus "paid".
// Pickup instant = inline copies of the fix's helpers (clockToMinutes + businessDateTimeToInstant
// in timeZoneOf(county)). Cancel time = the trail entry for the cancel, else updatedAt.
//
// Run from the server folder:
//   node scripts/data-fixes/fix-free-cancel-late-fees.cjs                 (dry run, changes nothing)
//   node scripts/data-fixes/fix-free-cancel-late-fees.cjs --trip=AB12CD   (one trip only)
//   node scripts/data-fixes/fix-free-cancel-late-fees.cjs --apply         (fix them; backup JSON first,
//                                                                         BACKUP_DIR, default /root)
//
// Never changes a trip with a real payment (a Payment row = Stripe collected money) or
// an open Stripe checkout link: those are listed as "needs manual refund review".
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const mongoose = require("mongoose");

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const APPLY = process.argv.includes("--apply");
const TRIP = (arg("trip") || "").trim().replace(/^#/, "").toUpperCase();

const fail = (msg) => {
  console.error(`\n${msg}\n`);
  process.exit(1);
};

// ---- Same as src/app/modules/appApi/apiBooking/booking.helper.ts clockToMinutes ----
const WEEKDAY_MINUTES = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i;
const clockToMinutes = (time) => {
  if (typeof time !== "string") return null;
  const match = time.trim().match(WEEKDAY_MINUTES);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const suffix = match[4] ? match[4].toUpperCase() : undefined;
  if (minutes > 59 || hours > (suffix ? 12 : 23)) return null;
  if (suffix) {
    hours = hours % 12;
    if (suffix === "PM") hours += 12;
  }
  return hours * 60 + minutes;
};

// ---- Same as src/util/businessTime.ts (timeZoneOf / businessDateTimeToInstant) ----
const isValidTimeZone = (zone) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};
const businessTimeZone = () => {
  const zone = process.env.BUSINESS_TIME_ZONE || "America/New_York";
  return zone && isValidTimeZone(zone) ? zone : "America/New_York";
};
const timeZoneOf = (county) => {
  const zone = county && typeof county.timezone === "string" ? county.timezone.trim() : "";
  return zone && isValidTimeZone(zone) ? zone : businessTimeZone();
};
const partsIn = (zone, instant) => {
  const values = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return values;
};
const offsetAt = (zone, instant) => {
  const p = partsIn(zone, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
};
const businessDateTimeToInstant = (day, minutes, zone = businessTimeZone()) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match || !Number.isFinite(minutes)) return null;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, minutes);
  // Two passes settle the offset across a daylight-saving change.
  let instant = wall - offsetAt(zone, wall);
  const corrected = wall - offsetAt(zone, instant);
  if (corrected !== instant) instant = corrected;
  return instant;
};

const tripNumber = (id) => String(id).slice(-6).toUpperCase();
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const usd = (n) => `$${money(n).toFixed(2)}`;
const sameMoney = (a, b) => Math.round((Number(a) || 0) * 100) === Math.round((Number(b) || 0) * 100);

// Same as pricing/tripPricing.ts applyChargeOutcome.
const applyOutcome = (fs_, pax, outcome) => {
  if (outcome === "none") return { fs: 0, pax: 0 };
  if (outcome === "passenger_only") return { fs: 0, pax };
  if (outcome === "funding_source_only") return { fs: fs_, pax: 0 };
  return { fs: fs_, pax };
};

// Last trail entry that moved the trip to "cancelled".
const cancelEntryOf = (b) => {
  const trail = Array.isArray(b.auditTrail) ? b.auditTrail : [];
  for (let i = trail.length - 1; i >= 0; i--) {
    const e = trail[i];
    if (!e || !e.at) continue;
    if (e.action === "status:cancelled") return e;
    if ((e.changes || []).some((c) => c && c.field === "bookingStatus" && c.to === "cancelled")) return e;
  }
  return null;
};

const riderName = (u) => {
  if (!u) return "(unknown rider)";
  const full = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  return u.name || full || u.email || String(u._id);
};

(async () => {
  if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set.");
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const bookingsCol = db.collection("bookings");
  const counties = await db
    .collection("counties")
    .find({}, { projection: { name: 1, timezone: 1, cancellationNoShow: 1 } })
    .toArray();
  const countyById = new Map(counties.map((c) => [String(c._id), c]));
  // Only sources with a late-cancel fee could have charged one.
  const feeCountyIds = counties
    .filter((c) => {
      const f = c.cancellationNoShow || {};
      return f.lateCancellationPassenger != null || f.lateCancellationFundingSource != null;
    })
    .map((c) => c._id);
  console.log(`\nFunding sources with a late-cancel fee: ${feeCountyIds.length}`);
  if (!feeCountyIds.length) {
    await mongoose.disconnect();
    return;
  }

  const bookings = await bookingsCol
    .find(
      {
        bookingStatus: "cancelled",
        countyId: { $in: feeCountyIds },
        // Old-style no-shows were saved as "cancelled" + no-show fields.
        noShowAt: { $in: [null, ""] },
        noShowBy: null,
        $or: [{ passengerCoPay: { $gt: 0 } }, { organizationContribution: { $gt: 0 } }, { totalPrice: { $gt: 0 } }],
      },
      {
        projection: {
          userId: 1, countyId: 1, serviceDate: 1, pickupTime: 1, bookingStatus: 1, paymentStatus: 1,
          passengerCoPay: 1, organizationContribution: 1, totalPrice: 1, cancellationOutcome: 1,
          stripeCheckoutSessionId: 1, auditTrail: 1, updatedAt: 1,
        },
      },
    )
    .toArray();

  const scoped = TRIP ? bookings.filter((b) => tripNumber(b._id) === TRIP) : bookings;
  if (TRIP) console.log(`Trip filter #${TRIP}: ${scoped.length} cancelled trip(s) with a fare`);

  const candidates = [];
  let skippedNoPickup = 0;
  let skippedLate = 0;
  let skippedNotFee = 0;
  for (const b of scoped) {
    const county = countyById.get(String(b.countyId));
    const f = (county && county.cancellationNoShow) || {};
    const windowHrs = f.freeCancellationWindowHours != null ? f.freeCancellationWindowHours : 2;
    const outcome = b.cancellationOutcome || "both";

    // Does the stored fare look like the late-cancel fee (after the outcome)?
    const expected = applyOutcome(
      f.lateCancellationFundingSource != null ? f.lateCancellationFundingSource : null,
      f.lateCancellationPassenger != null ? f.lateCancellationPassenger : null,
      outcome,
    );
    const paxOk = expected.pax == null || sameMoney(b.passengerCoPay, expected.pax);
    const fsOk = expected.fs == null || sameMoney(b.organizationContribution, expected.fs);
    if (!paxOk || !fsOk) {
      skippedNotFee++;
      continue;
    }

    const minutes = clockToMinutes(b.pickupTime || "00:00");
    const pickupMs =
      minutes == null ? null : businessDateTimeToInstant(String(b.serviceDate || ""), minutes, timeZoneOf(county));
    if (pickupMs == null || !Number.isFinite(pickupMs)) {
      skippedNoPickup++;
      if (TRIP) console.log(`  #${tripNumber(b._id)}: pickup "${b.serviceDate} ${b.pickupTime}" can't be read, skipped`);
      continue;
    }

    const entry = cancelEntryOf(b);
    const cancelAt = entry ? new Date(entry.at) : b.updatedAt ? new Date(b.updatedAt) : null;
    const cancelSource = entry ? "audit trail" : b.updatedAt ? "updatedAt (no trail entry)" : "unknown";
    if (!cancelAt || Number.isNaN(cancelAt.getTime())) {
      skippedNoPickup++;
      continue;
    }
    const hoursBefore = (pickupMs - cancelAt.getTime()) / 3600000;
    if (hoursBefore < windowHrs) {
      skippedLate++;
      if (TRIP) console.log(`  #${tripNumber(b._id)}: cancelled ${hoursBefore.toFixed(2)} h before pickup (window ${windowHrs} h): really late, kept`);
      continue;
    }
    candidates.push({ b, county, windowHrs, pickupMs, cancelAt, cancelSource, hoursBefore });
  }

  // Real money: a Payment row (written only when Stripe collected) or an open checkout link.
  const ids = candidates.map((c) => c.b._id);
  const payments = ids.length
    ? await db.collection("payments").find({ bookingId: { $in: ids } }).toArray()
    : [];
  const paymentByBooking = new Map(payments.map((p) => [String(p.bookingId), p]));
  const userIds = [...new Set(candidates.map((c) => String(c.b.userId)).filter((id) => mongoose.isValidObjectId(id)))];
  const users = userIds.length
    ? await db
        .collection("users")
        .find(
          { _id: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) } },
          { projection: { name: 1, firstName: 1, lastName: 1, email: 1 } },
        )
        .toArray()
    : [];
  const userById = new Map(users.map((u) => [String(u._id), u]));

  const fixable = [];
  const manual = [];
  console.log(`\nCandidates (late-cancel fee on a cancel made inside the free window): ${candidates.length}\n`);
  for (const c of candidates) {
    const { b } = c;
    const pay = paymentByBooking.get(String(b._id));
    const realCharge = pay
      ? `YES: Payment ${usd(pay.price)} ${pay.paymentStatus} txn ${pay.txnNumber}`
      : b.stripeCheckoutSessionId
        ? "open Stripe checkout link (may be paid)"
        : "no";
    console.log(
      `  #${tripNumber(b._id)}  ${riderName(userById.get(String(b.userId)))}  [${(c.county && c.county.name) || b.countyId}]\n` +
        `      pickup ${b.serviceDate} ${b.pickupTime} (${new Date(c.pickupMs).toISOString()})\n` +
        `      cancelled ${c.cancelAt.toISOString()} via ${c.cancelSource}: ${c.hoursBefore.toFixed(2)} h before (window ${c.windowHrs} h)\n` +
        `      now: copay ${usd(b.passengerCoPay)}, funding source ${usd(b.organizationContribution)}, total ${usd(b.totalPrice)}, ` +
        `paymentStatus ${b.paymentStatus || "-"}, outcome ${b.cancellationOutcome || "both"}\n` +
        `      real charge: ${realCharge}`,
    );
    if (pay || b.stripeCheckoutSessionId) manual.push(c);
    else fixable.push(c);
  }

  console.log(
    `\nSummary: ${fixable.length} to fix, ${manual.length} need manual refund review, ` +
      `${skippedLate} really late (kept), ${skippedNotFee} fare is not the late fee (kept), ${skippedNoPickup} unreadable pickup/cancel time (kept)`,
  );
  if (manual.length) {
    console.log("\nNeeds manual refund review (NOT changed by this script):");
    for (const c of manual) console.log(`  #${tripNumber(c.b._id)}  ${riderName(userById.get(String(c.b.userId)))}`);
  }

  if (!APPLY) {
    console.log("\n  (dry run — nothing changed. Run again with --apply)\n");
    await mongoose.disconnect();
    return;
  }
  if (!fixable.length) {
    console.log("\nNothing to change.\n");
    await mongoose.disconnect();
    return;
  }

  const backup = `${process.env.BACKUP_DIR || "/root"}/free-cancel-late-fees-backup-${Date.now()}.json`;
  fs.writeFileSync(
    backup,
    JSON.stringify(
      fixable.map(({ b }) => ({
        _id: String(b._id),
        passengerCoPay: b.passengerCoPay,
        organizationContribution: b.organizationContribution,
        totalPrice: b.totalPrice,
        paymentStatus: b.paymentStatus,
      })),
      null,
      2,
    ),
  );
  console.log(`\nbackup saved: ${backup}`);

  let done = 0;
  for (const c of fixable) {
    const { b } = c;
    const after = { passengerCoPay: 0, organizationContribution: 0, totalPrice: 0, paymentStatus: "paid" };
    const changes = [
      { field: "passengerCoPay", from: b.passengerCoPay, to: 0 },
      { field: "organizationContribution", from: b.organizationContribution, to: 0 },
      { field: "totalPrice", from: b.totalPrice, to: 0 },
    ];
    if (b.paymentStatus !== "paid") changes.push({ field: "paymentStatus", from: b.paymentStatus, to: "paid" });
    // A Payment row could have appeared since the read.
    if (await db.collection("payments").findOne({ bookingId: b._id })) {
      console.log(`  #${tripNumber(b._id)}: paid by Stripe since the read — skipped, needs manual refund review`);
      continue;
    }
    // Only if nothing changed since the read (still cancelled, same fare, no checkout link).
    const res = await bookingsCol.updateOne(
      {
        _id: b._id,
        bookingStatus: "cancelled",
        passengerCoPay: b.passengerCoPay,
        organizationContribution: b.organizationContribution,
        totalPrice: b.totalPrice,
        paymentStatus: b.paymentStatus,
        stripeCheckoutSessionId: null,
      },
      {
        $set: after,
        $push: {
          auditTrail: {
            at: new Date(),
            role: "system",
            channel: "system",
            action: "data-fix",
            summary: `Late-cancel fee removed: cancelled ${c.hoursBefore.toFixed(1)} h before pickup (free window ${c.windowHrs} h)`,
            changes,
          },
        },
      },
    );
    if (res.modifiedCount) {
      done++;
      console.log(`  #${tripNumber(b._id)}: fixed`);
    } else {
      console.log(`  #${tripNumber(b._id)}: changed since the read, skipped`);
    }
  }
  console.log(`\nFixed ${done} of ${fixable.length}.\n`);
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error("ERROR:", e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
