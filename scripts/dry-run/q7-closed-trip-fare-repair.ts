/**
 * QA 23 Dec 2026 round 7, P0 data — DRY RUN BY DEFAULT. Proposal only: do
 * not run against production without the owner's approval.
 *
 * Bug: correcting a closed trip (admin edit with a reason, audit summary
 * "Closed trip corrected by an administrator: ...") re-ran the normal pricing,
 * so a cancelled / no-show / declined trip got its full fare back
 * (86819E: $0 -> $47.38, copay $0 -> $10, "Nothing Owed" -> "Pending").
 *
 * What this lists: cancelled, no-show and declined trips whose audit trail
 * has such a correction, with the fare BEFORE the first correction that
 * changed it (copay, payer charge, total, payment status) and the fare NOW.
 *
 * Where "before" comes from: the system log row each correction wrote
 * (collection systemlogs, module "booking", metadata.correctionReason): it
 * has before/after for every field the save set, money fields included.
 * Fallback (no system log row, e.g. the actor was not logged): the audit
 * entry's paymentStatus change only. Such a row has no copay / total before
 * and is marked "manual" (never restored by --apply).
 *
 * Safety (default, dry run): connects with autoIndex / autoCreate off and a
 * secondary-preferred read preference; every write method of the MongoDB
 * driver's Collection is replaced by one that throws (blockDriverWrites). The
 * core only calls find / aggregate.
 *
 * --apply (NOT for use without approval): needs BOTH --apply and
 * --trips <list>; only the listed trips that are "restorable" are written.
 * It first prints the same plan, then per trip one updateOne guarded by the
 * current (wrong) values, which $sets the pre-correction copay / payer
 * charge / total / payment status and $pushes an audit entry
 * ("Data repair (QA round 7): fare restored ...", old -> new per field).
 * A trip with a recorded Stripe payment is never restored (listed "manual").
 *
 * Run from the server folder (VPS):
 *   npx ts-node --transpile-only scripts/dry-run/q7-closed-trip-fare-repair.ts > /root/q7-fare.json
 *   npx ts-node --transpile-only scripts/dry-run/q7-closed-trip-fare-repair.ts --csv > /root/q7-fare.csv
 * Options:
 *   --since 2026-12-22   only corrections on/after this day (default 2026-12-22, the day the feature shipped)
 *   --csv                CSV instead of JSON
 *   --apply --trips LOGISS-86819E,LOGISS-29BA43   write (see above)
 */

export const FARE_FIELDS = ["passengerCoPay", "organizationContribution", "totalPrice", "paymentStatus"] as const;
type FareField = (typeof FARE_FIELDS)[number];
type Fare = Partial<Record<FareField, number | string | null>>;

export const CORRECTION_SUMMARY = /^Closed trip corrected by an administrator/;
export const DEFAULT_SINCE = "2026-12-22";

export interface ReadOnlyCursor {
  toArray(): Promise<any[]>;
}
export interface ReadOnlyCollection {
  find(
    filter: Record<string, unknown>,
    options?: { projection?: Record<string, 0 | 1>; sort?: Record<string, 1 | -1> },
  ): ReadOnlyCursor;
}
export interface ReadOnlyDb {
  collection(name: string): ReadOnlyCollection;
}

export type RepairRow = {
  tripNumber: string;
  bookingId: string;
  bookingStatus: string;
  declined: boolean;
  correctedAt: string;
  correctionReason: string;
  before: Fare;
  now: Fare;
  changed: FareField[];
  /** restorable: --apply may restore it; manual: someone must look. */
  verdict: "restorable" | "manual";
  why: string;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fareOf = (t: Record<string, unknown>): Fare => ({
  passengerCoPay: num(t.passengerCoPay),
  organizationContribution: num(t.organizationContribution),
  totalPrice: num(t.totalPrice),
  paymentStatus: typeof t.paymentStatus === "string" ? t.paymentStatus : null,
});

/** Same as src/util/tripNumber.ts (kept local: no app imports). */
export const formatTripNumber = (id: unknown) => {
  const short = String(id ?? "").trim().slice(-6).toUpperCase();
  return short ? `LOGISS-${short}` : "";
};
export const tripSuffix = (tripNumber: string) =>
  tripNumber.trim().replace(/^#/, "").replace(/^LOGISS-?/i, "").trim().toLowerCase();

/** "nothing owed" (audit label) is stored "paid". */
const storedPayment = (v: unknown) => (v === "nothing owed" ? "paid" : v);

export const findAffectedTrips = async (
  db: ReadOnlyDb,
  opts: { since?: Date } = {},
): Promise<RepairRow[]> => {
  const since = opts.since ?? new Date(`${DEFAULT_SINCE}T00:00:00Z`);
  const trips = await db
    .collection("bookings")
    .find(
      {
        $or: [{ bookingStatus: { $in: ["cancelled", "no-show"] } }, { isApproved: "rejected" }],
        auditTrail: { $elemMatch: { summary: CORRECTION_SUMMARY, at: { $gte: since } } },
      },
      {
        projection: {
          bookingStatus: 1,
          isApproved: 1,
          passengerCoPay: 1,
          organizationContribution: 1,
          totalPrice: 1,
          paymentStatus: 1,
          auditTrail: 1,
        },
      },
    )
    .toArray();
  if (!trips.length) return [];

  const ids = trips.map((t) => String(t._id));
  const logs = await db
    .collection("systemlogs")
    .find(
      { module: "booking", entityId: { $in: ids }, "metadata.correctionReason": { $exists: true } },
      { projection: { entityId: 1, changes: 1, metadata: 1, createdAt: 1 }, sort: { createdAt: 1 } },
    )
    .toArray();
  const payments = await db
    .collection("payments")
    .find({ bookingId: { $in: trips.map((t) => t._id) } }, { projection: { bookingId: 1, paymentStatus: 1 } })
    .toArray();
  const collected = new Set(
    payments.filter((p) => p.paymentStatus === "paid").map((p) => String(p.bookingId)),
  );

  const rows: RepairRow[] = [];
  for (const t of trips) {
    const id = String(t._id);
    const entries = (Array.isArray(t.auditTrail) ? t.auditTrail : []).filter(
      (e: any) => typeof e?.summary === "string" && CORRECTION_SUMMARY.test(e.summary) && new Date(e.at) >= since,
    );
    const now = fareOf(t);
    const before: Fare = {};
    let correctedAt = "";
    let reason = "";
    // 1. The earliest correction log that changed a money field.
    for (const log of logs.filter((l) => String(l.entityId) === id && new Date(l.createdAt) >= since)) {
      const fare = (log.changes ?? []).filter((c: any) => (FARE_FIELDS as readonly string[]).includes(c?.field));
      if (!fare.length) continue;
      for (const c of fare) before[c.field as FareField] = c.before ?? null;
      correctedAt = new Date(log.createdAt).toISOString();
      reason = String(log.metadata?.correctionReason ?? "");
      break;
    }
    const fromLog = Object.keys(before).length > 0;
    // 2. Fallback: the audit entry's payment line only.
    if (!fromLog) {
      for (const e of entries) {
        const pay = (e.changes ?? []).find((c: any) => c?.field === "paymentStatus");
        if (!pay) continue;
        before.paymentStatus = storedPayment(pay.from) as string;
        correctedAt = new Date(e.at).toISOString();
        reason = String(e.reason ?? "");
        break;
      }
    }
    if (!Object.keys(before).length) continue; // corrected, fare never changed
    // Fields the correction did not change were the same before it.
    for (const f of FARE_FIELDS) if (!(f in before)) before[f] = now[f] ?? null;
    const changed = FARE_FIELDS.filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(now[f] ?? null));
    if (!changed.length) continue; // already back as it was

    let verdict: RepairRow["verdict"] = "restorable";
    let why = "fare from the correction's system log";
    if (!fromLog) {
      verdict = "manual";
      why = "no system log row: copay / total before the correction unknown";
    } else if (collected.has(id)) {
      verdict = "manual";
      why = "a payment was collected after the correction: refund decision needed";
    }
    rows.push({
      tripNumber: formatTripNumber(t._id),
      bookingId: id,
      bookingStatus: String(t.bookingStatus ?? ""),
      declined: t.isApproved === "rejected",
      correctedAt,
      correctionReason: reason,
      before,
      now,
      changed,
      verdict,
      why,
    });
  }
  return rows.sort((a, b) => a.tripNumber.localeCompare(b.tripNumber));
};

// ---- the write plan (--apply) ---------------------------------------------------

export type RepairOp = {
  tripNumber: string;
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
};

/** One guarded update per restorable trip; the filter fails if the fare moved since the scan. */
export const repairPlan = (rows: RepairRow[], trips: string[], at = new Date()): RepairOp[] => {
  const wanted = new Set(trips.map(tripSuffix));
  return rows
    .filter((r) => r.verdict === "restorable" && wanted.has(tripSuffix(r.tripNumber)))
    .map((r) => {
      const filter: Record<string, unknown> = { _id: r.bookingId };
      const set: Record<string, unknown> = {};
      for (const f of r.changed) {
        filter[f] = r.now[f] ?? null;
        set[f] = r.before[f] ?? null;
      }
      const label = (f: FareField, v: unknown) =>
        f === "paymentStatus" && v === "paid" && Number(r.before.passengerCoPay ?? 0) <= 0 ? "nothing owed" : v;
      return {
        tripNumber: r.tripNumber,
        filter,
        update: {
          $set: set,
          $push: {
            auditTrail: {
              at,
              role: "SYSTEM",
              channel: "system",
              action: "edited",
              summary: "Data repair (QA round 7): fare restored to its value before the closed-trip correction",
              changes: r.changed.map((f) => ({ field: f, from: r.now[f], to: label(f, r.before[f]) })),
              reason: "Closed-trip correction re-priced the trip (bug fixed in round 7)",
            },
          },
        },
      };
    });
};

// ---- output -----------------------------------------------------------------

const money = (v: unknown) => (typeof v === "number" ? `$${v.toFixed(2)}` : String(v ?? ""));
export const toCsv = (rows: RepairRow[]) => {
  const head = [
    "tripNumber", "status", "declined", "correctedAt", "reason",
    "copayBefore", "copayNow", "payerBefore", "payerNow", "totalBefore", "totalNow",
    "paymentBefore", "paymentNow", "verdict", "why",
  ];
  const cell = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [
    head.join(","),
    ...rows.map((r) =>
      [
        `#${r.tripNumber}`, r.bookingStatus, r.declined, r.correctedAt, r.correctionReason,
        money(r.before.passengerCoPay), money(r.now.passengerCoPay),
        money(r.before.organizationContribution), money(r.now.organizationContribution),
        money(r.before.totalPrice), money(r.now.totalPrice),
        r.before.paymentStatus, r.now.paymentStatus, r.verdict, r.why,
      ].map(cell).join(","),
    ),
  ].join("\n");
};

// ---- safety -----------------------------------------------------------------

export const DRIVER_WRITE_METHODS = [
  "insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "deleteOne", "deleteMany",
  "findOneAndUpdate", "findOneAndReplace", "findOneAndDelete", "bulkWrite",
  "createIndex", "createIndexes", "dropIndex", "dropIndexes", "drop", "rename",
] as const;

/** Makes every write method of a driver Collection prototype throw. */
export const blockDriverWrites = (proto: Record<string, unknown>) => {
  for (const name of DRIVER_WRITE_METHODS) {
    proto[name] = () => {
      throw new Error(`dry run: ${name} is blocked`);
    };
  }
};

// ---- main -------------------------------------------------------------------

const argValue = (argv: string[], name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const main = async () => {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const tripsArg = argValue(argv, "--trips");
  if (apply && !tripsArg) {
    throw new Error("--apply needs --trips LOGISS-xxxxxx,... (the approved list). Nothing was changed.");
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
  const mongoose = (await import("mongoose")).default;
  if (!apply) blockDriverWrites(mongoose.mongo.Collection.prototype as unknown as Record<string, unknown>);
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  await mongoose.connect(process.env.DATABASE_URL as string, {
    autoIndex: false,
    autoCreate: false,
    ...(apply ? {} : { readPreference: "secondaryPreferred" as const }),
  });
  const db = mongoose.connection.db!;
  const sinceArg = argValue(argv, "--since");
  const rows = await findAffectedTrips(db as unknown as ReadOnlyDb, {
    since: new Date(`${sinceArg ?? DEFAULT_SINCE}T00:00:00Z`),
  });
  process.stdout.write(argv.includes("--csv") ? `${toCsv(rows)}\n` : `${JSON.stringify(rows, null, 2)}\n`);
  process.stderr.write(
    `${rows.length} trip(s) affected: ${rows.filter((r) => r.verdict === "restorable").length} restorable, ` +
      `${rows.filter((r) => r.verdict === "manual").length} manual.\n`,
  );

  if (!apply) {
    process.stderr.write("dry run: nothing was changed.\n");
  } else {
    const plan = repairPlan(rows, tripsArg!.split(","));
    process.stderr.write(`--apply: ${plan.length} update(s) planned:\n${JSON.stringify(plan, null, 2)}\n`);
    const { Types } = await import("mongoose");
    for (const op of plan) {
      const res = await db
        .collection("bookings")
        .updateOne({ ...op.filter, _id: new Types.ObjectId(String(op.filter._id)) }, op.update as never);
      process.stderr.write(
        `${op.tripNumber}: ${res.modifiedCount ? "restored" : "NOT changed (fare moved since the scan, re-run)"}\n`,
      );
    }
  }
  await mongoose.disconnect();
};

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      process.stderr.write(`failed: ${(error as Error)?.stack ?? error}\n`);
      process.exit(1);
    });
}
