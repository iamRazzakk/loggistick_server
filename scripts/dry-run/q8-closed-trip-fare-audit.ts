/**
 * QA 23 Dec 2026 round 8, DATA — DRY RUN BY DEFAULT. Proposal only: do not
 * run against production without the owner's approval.
 *
 * Two checks on closed trips (cancelled / no-show; declined trips only in
 * check A). Both only read (find), like q7-closed-trip-fare-repair.ts.
 *
 * A. "repriced": the fare changed AFTER the trip was closed, by any path.
 *    Round 7's script only looked at audit entries "Closed trip corrected by
 *    an administrator" + a system log row with metadata.correctionReason.
 *    An edit of a closed trip made before that feature shipped (or by any
 *    other path) has neither marker, so it was missed. Here:
 *      - closedAt = the LAST time the trip became cancelled / no-show /
 *        declined, from its audit trail and its system log rows;
 *      - any later system log row (module "booking") that changed copay,
 *        payer charge, total or payment status = a re-price of a closed trip;
 *      - "before" = the first such row's before values (fields it did not
 *        change are taken as now).
 *    86819E and 29BA43 are found whatever the marker (tests cover both).
 *
 * B. "outcome": a cancelled / no-show trip whose fare disagrees with its own
 *    charge outcome, by the app's rule (fareAfterChargeOutcome in
 *    src/app/modules/booking/pricing/fareAdjustments.ts):
 *      none                 -> copay 0, payer charge 0, total 0, "paid"
 *      passenger_only       -> payer charge 0
 *      funding_source_only  -> copay 0
 *      both                 -> unchanged amounts
 *    and always total = payer charge + copay, copay 0 => "paid".
 *    Outcome = cancellationOutcome (cancelled) / noShowOutcome (no-show),
 *    "both" when unset (as the app does).
 *    8A3A96 / 8A3A7C: scripts/data-fixes/close-stuck-pending-trips.cjs
 *    (18 Dec) set bookingStatus "cancelled" + cancellationOutcome "none" by a
 *    direct write and never ran the cancel's fare step, so the $30 payer
 *    charge stayed. Rule "none" gives $0 / $0 / $0 / nothing owed.
 *    A "both" trip whose only problem is total != payer + copay is "manual":
 *    which amount is wrong cannot be told from the trip.
 *
 * Verdicts: "restorable" (--apply may write it) or "manual" (someone looks;
 * never written). A trip with a collected Stripe payment is always manual.
 *
 * --apply (NOT without approval): needs BOTH --apply and --trips <list>. It
 * prints the plan, then per trip one updateOne guarded by the current
 * (wrong) values: $set the target copay / payer charge / total / payment
 * status, keep the pre-repair fare in originalQuote if the trip has none,
 * and $push one audit entry "Data repair (QA round 8): ..." (old -> new).
 *
 * Run from the server folder (VPS):
 *   npx ts-node --transpile-only scripts/dry-run/q8-closed-trip-fare-audit.ts > /root/q8-fare.json
 *   ... --csv > /root/q8-fare.csv
 * Options:
 *   --since 2026-12-01   check A: system log rows on/after this day (default 2026-12-01)
 *   --check A|B          only one check (default both)
 *   --apply --trips LOGISS-86819E,LOGISS-8A3A96
 */
import {
  blockDriverWrites,
  formatTripNumber,
  ReadOnlyDb,
  tripSuffix,
} from "./q7-closed-trip-fare-repair";

export const MONEY_FIELDS = ["passengerCoPay", "organizationContribution", "totalPrice"] as const;
export const FARE_FIELDS = [...MONEY_FIELDS, "paymentStatus"] as const;
type FareField = (typeof FARE_FIELDS)[number];
export type Fare = {
  passengerCoPay: number | null;
  organizationContribution: number | null;
  totalPrice: number | null;
  paymentStatus: string | null;
};
export type ChargeOutcome = "none" | "passenger_only" | "funding_source_only" | "both";

export const DEFAULT_SINCE = "2026-12-01";
const CLOSED = ["cancelled", "no-show"];

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const cents = (v: unknown) => Math.round((Number(v) || 0) * 100);
const toMoney = (v: number) => cents(v) / 100;
export const fareOf = (t: Record<string, unknown>): Fare => ({
  passengerCoPay: num(t.passengerCoPay),
  organizationContribution: num(t.organizationContribution),
  totalPrice: num(t.totalPrice),
  paymentStatus: typeof t.paymentStatus === "string" ? t.paymentStatus : null,
});
const sameValue = (f: FareField, a: unknown, b: unknown) =>
  // Money: a missing amount reads as $0 (old trips), as everywhere in the app.
  f === "paymentStatus" ? (a ?? null) === (b ?? null) : cents(a) === cents(b);

/**
 * Same as fareAfterChargeOutcome (src/.../pricing/fareAdjustments.ts), kept
 * local so the script needs no app imports. A test checks they agree.
 */
export const fareForOutcome = (payerCharge: number, copay: number, outcome: ChargeOutcome): Fare => {
  const fs = outcome === "none" || outcome === "passenger_only" ? 0 : payerCharge;
  const pax = outcome === "none" || outcome === "funding_source_only" ? 0 : copay;
  const organizationContribution = toMoney(fs);
  const passengerCoPay = toMoney(pax);
  return {
    organizationContribution,
    passengerCoPay,
    totalPrice: toMoney(organizationContribution + passengerCoPay),
    paymentStatus: passengerCoPay <= 0 ? "paid" : "pending",
  };
};

export type AuditRow = {
  check: "repriced" | "outcome";
  tripNumber: string;
  bookingId: string;
  bookingStatus: string;
  declined: boolean;
  outcome?: ChargeOutcome;
  closedAt?: string;
  changedAt?: string;
  /** What the fare should be. */
  target: Fare;
  now: Fare;
  changed: FareField[];
  verdict: "restorable" | "manual";
  why: string;
  closedByScript?: boolean;
  hasOriginalQuote: boolean;
};

// ---- when was the trip closed? --------------------------------------------------

const isClosing = (field: unknown, to: unknown) =>
  (field === "bookingStatus" && CLOSED.includes(String(to))) || (field === "isApproved" && to === "rejected");

/** Last time the trip became closed (audit trail + system logs), or null. */
export const closedAtOf = (trip: Record<string, any>, logs: Record<string, any>[]): Date | null => {
  let last: Date | null = null;
  const bump = (at: unknown) => {
    const d = new Date(at as string);
    if (!Number.isNaN(d.getTime()) && (!last || d > last)) last = d;
  };
  for (const e of Array.isArray(trip.auditTrail) ? trip.auditTrail : []) {
    if (!e?.at) continue;
    if (e.action === "status:cancelled" || e.action === "status:no-show" || e.action === "rejected") bump(e.at);
    else if ((e.changes ?? []).some((c: any) => isClosing(c?.field, c?.to))) bump(e.at);
  }
  for (const l of logs) {
    if ((l.changes ?? []).some((c: any) => isClosing(c?.field, c?.after))) bump(l.createdAt);
  }
  return last;
};

const closedByScriptOf = (trip: Record<string, any>) =>
  (Array.isArray(trip.auditTrail) ? trip.auditTrail : []).some(
    (e: any) =>
      e?.channel === "system" &&
      (e.action === "status:cancelled" || (e.changes ?? []).some((c: any) => c?.field === "bookingStatus" && c?.to === "cancelled")),
  );

// ---- check A: fare changed after the trip was closed ------------------------------

export const findRepricedClosedTrips = async (
  db: ReadOnlyDb,
  opts: { since?: Date } = {},
): Promise<AuditRow[]> => {
  const since = opts.since ?? new Date(`${DEFAULT_SINCE}T00:00:00Z`);
  const moneyLogs = await db
    .collection("systemlogs")
    .find(
      { module: "booking", createdAt: { $gte: since }, "changes.field": { $in: [...FARE_FIELDS] } },
      { projection: { entityId: 1 } },
    )
    .toArray();
  const ids = [...new Set(moneyLogs.map((l) => String(l.entityId)))];
  if (!ids.length) return [];
  const { Types } = await import("mongoose");
  const trips = await db
    .collection("bookings")
    .find(
      {
        _id: { $in: ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)) },
        $or: [{ bookingStatus: { $in: CLOSED } }, { isApproved: "rejected" }],
      },
      {
        projection: {
          bookingStatus: 1, isApproved: 1, passengerCoPay: 1, organizationContribution: 1,
          totalPrice: 1, paymentStatus: 1, auditTrail: 1, originalQuote: 1,
        },
      },
    )
    .toArray();
  if (!trips.length) return [];
  const tripIds = trips.map((t) => String(t._id));
  const logs = await db
    .collection("systemlogs")
    .find(
      { module: "booking", entityId: { $in: tripIds } },
      { projection: { entityId: 1, changes: 1, metadata: 1, createdAt: 1 }, sort: { createdAt: 1 } },
    )
    .toArray();
  const collected = await collectedPayments(db, trips);

  const rows: AuditRow[] = [];
  for (const t of trips) {
    const id = String(t._id);
    if (!CLOSED.includes(String(t.bookingStatus)) && t.isApproved !== "rejected") continue;
    const own = logs
      .filter((l) => String(l.entityId) === id)
      .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
    const closedAt = closedAtOf(t, own);
    const now = fareOf(t);
    const base = {
      check: "repriced" as const,
      tripNumber: formatTripNumber(t._id),
      bookingId: id,
      bookingStatus: String(t.bookingStatus ?? ""),
      declined: t.isApproved === "rejected",
      now,
      hasOriginalQuote: Boolean(t.originalQuote),
    };
    if (!closedAt) {
      rows.push({ ...base, target: now, changed: [], verdict: "manual", why: "fare changed in a system log, but when the trip was closed is unknown" });
      continue;
    }
    // The first fare change logged after the trip was closed (not the closing row itself).
    const after = own.find(
      (l) =>
        new Date(l.createdAt) > closedAt &&
        !(l.changes ?? []).some((c: any) => isClosing(c?.field, c?.after)) &&
        (l.changes ?? []).some((c: any) => (FARE_FIELDS as readonly string[]).includes(c?.field)),
    );
    if (!after) continue;
    const target: Fare = { ...now };
    for (const c of after.changes ?? []) {
      if ((FARE_FIELDS as readonly string[]).includes(c?.field)) (target as any)[c.field] = c.before ?? null;
    }
    const changed = FARE_FIELDS.filter((f) => !sameValue(f, target[f], now[f]));
    if (!changed.length) continue; // already back as it was
    const marker = after.metadata?.correctionReason ? "admin correction" : "edit without a correction marker";
    rows.push({
      ...base,
      closedAt: closedAt.toISOString(),
      changedAt: new Date(after.createdAt).toISOString(),
      target,
      changed,
      verdict: collected.has(id) ? "manual" : "restorable",
      why: collected.has(id)
        ? "a payment was collected: refund decision needed"
        : `fare changed after the trip was closed (${marker}); target = the fare before that change`,
    });
  }
  return rows.sort((a, b) => a.tripNumber.localeCompare(b.tripNumber));
};

// ---- check B: fare disagrees with the trip's own charge outcome -------------------

/** Pure: the check B verdict for one cancelled / no-show trip (null = fine). */
export const outcomeMismatch = (t: Record<string, any>, collected = false): AuditRow | null => {
  const status = String(t.bookingStatus ?? "");
  if (!CLOSED.includes(status) || t.isApproved === "rejected") return null;
  const raw = status === "no-show" ? t.noShowOutcome : t.cancellationOutcome;
  const outcome: ChargeOutcome = ["none", "passenger_only", "funding_source_only", "both"].includes(raw)
    ? raw
    : "both";
  const now = fareOf(t);
  const target = fareForOutcome(now.organizationContribution ?? 0, now.passengerCoPay ?? 0, outcome);
  // A rider who already paid at least the remaining copay stays "paid" (as the app does).
  if ((target.passengerCoPay ?? 0) > 0 && now.paymentStatus === "paid") target.paymentStatus = "paid";
  if (now.paymentStatus === "failed" && target.paymentStatus === "pending") target.paymentStatus = "failed";
  // Old trips with no payment status: not this check's business.
  if (now.paymentStatus == null) target.paymentStatus = null;
  const changed = FARE_FIELDS.filter((f) => !sameValue(f, target[f], now[f]));
  if (!changed.length) return null;
  const onlyTotal = outcome === "both" && changed.every((f) => f === "totalPrice" || f === "paymentStatus");
  const id = String(t._id);
  let verdict: AuditRow["verdict"] = "restorable";
  let why = `fare does not match outcome "${outcome}"`;
  if (collected) {
    verdict = "manual";
    why = "a payment was collected: refund decision needed";
  } else if (onlyTotal && changed.includes("totalPrice")) {
    verdict = "manual";
    why = "total is not payer charge + copay; which amount is wrong is unknown";
  }
  return {
    check: "outcome",
    tripNumber: formatTripNumber(t._id),
    bookingId: id,
    bookingStatus: status,
    declined: false,
    outcome,
    target,
    now,
    changed,
    verdict,
    why,
    closedByScript: closedByScriptOf(t),
    hasOriginalQuote: Boolean(t.originalQuote),
  };
};

/** Mongo filter for check B candidates (the read-only query; JS decides). */
export const OUTCOME_CANDIDATES = {
  bookingStatus: { $in: CLOSED },
  isApproved: { $ne: "rejected" },
  $or: [
    { passengerCoPay: { $gt: 0 } },
    { organizationContribution: { $gt: 0 } },
    { totalPrice: { $gt: 0 } },
    { paymentStatus: { $ne: "paid" } },
  ],
};

export const findOutcomeMismatches = async (db: ReadOnlyDb): Promise<AuditRow[]> => {
  const trips = await db
    .collection("bookings")
    .find(OUTCOME_CANDIDATES, {
      projection: {
        bookingStatus: 1, isApproved: 1, passengerCoPay: 1, organizationContribution: 1, totalPrice: 1,
        paymentStatus: 1, cancellationOutcome: 1, noShowOutcome: 1, auditTrail: 1, originalQuote: 1,
      },
    })
    .toArray();
  const collected = await collectedPayments(db, trips);
  return trips
    .map((t) => outcomeMismatch(t, collected.has(String(t._id))))
    .filter((r): r is AuditRow => Boolean(r))
    .sort((a, b) => a.tripNumber.localeCompare(b.tripNumber));
};

const collectedPayments = async (db: ReadOnlyDb, trips: Record<string, any>[]) => {
  if (!trips.length) return new Set<string>();
  const payments = await db
    .collection("payments")
    .find({ bookingId: { $in: trips.map((t) => t._id) } }, { projection: { bookingId: 1, paymentStatus: 1 } })
    .toArray();
  return new Set(payments.filter((p) => p.paymentStatus === "paid").map((p) => String(p.bookingId)));
};

// ---- the write plan (--apply) ---------------------------------------------------

export type RepairOp = { tripNumber: string; filter: Record<string, unknown>; update: Record<string, unknown> };

const label = (f: FareField, v: unknown, fare: Fare) =>
  f === "paymentStatus" && v === "paid" && (fare.passengerCoPay ?? 0) <= 0 ? "nothing owed" : v;

/** One guarded update per listed, restorable row (check A wins over B for one trip). */
export const repairPlan = (rows: AuditRow[], trips: string[], at = new Date()): RepairOp[] => {
  const wanted = new Set(trips.map(tripSuffix));
  const seen = new Set<string>();
  const ops: RepairOp[] = [];
  for (const r of [...rows].sort((a, b) => (a.check === b.check ? 0 : a.check === "repriced" ? -1 : 1))) {
    if (r.verdict !== "restorable" || !wanted.has(tripSuffix(r.tripNumber)) || seen.has(r.bookingId)) continue;
    seen.add(r.bookingId);
    const filter: Record<string, unknown> = { _id: r.bookingId };
    const set: Record<string, unknown> = {};
    for (const f of r.changed) {
      filter[f] = r.now[f] ?? null;
      set[f] = r.target[f] ?? null;
    }
    if (!r.hasOriginalQuote) {
      filter.originalQuote = null;
      set.originalQuote = {
        totalPrice: r.now.totalPrice ?? 0,
        passengerCoPay: r.now.passengerCoPay ?? 0,
        organizationContribution: r.now.organizationContribution ?? 0,
        recordedAt: at,
      };
    }
    ops.push({
      tripNumber: r.tripNumber,
      filter,
      update: {
        $set: set,
        $push: {
          auditTrail: {
            at,
            role: "SYSTEM",
            name: "Data repair script",
            channel: "system",
            action: "data_fix",
            summary:
              r.check === "repriced"
                ? "Data repair (QA round 8): fare restored to its value before the trip was re-priced while closed"
                : `Data repair (QA round 8): fare set by the ${r.bookingStatus === "no-show" ? "no-show" : "cancel"} rule ("${r.outcome}")`,
            changes: r.changed.map((f) => ({ field: f, from: label(f, r.now[f], r.now), to: label(f, r.target[f], r.target) })),
            reason:
              r.check === "repriced"
                ? "A closed trip's fare was re-priced by an edit (bug fixed in round 7)"
                : "The trip was closed without its charge outcome applied (e.g. a data fix script)",
          },
        },
      },
    });
  }
  return ops;
};

// ---- output -----------------------------------------------------------------

const money = (v: unknown) => (typeof v === "number" ? `$${v.toFixed(2)}` : String(v ?? ""));
export const toCsv = (rows: AuditRow[]) => {
  const head = [
    "check", "tripNumber", "status", "outcome", "closedAt", "changedAt",
    "copayNow", "copayTarget", "payerNow", "payerTarget", "totalNow", "totalTarget",
    "paymentNow", "paymentTarget", "closedByScript", "verdict", "why",
  ];
  const cell = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [
    head.join(","),
    ...rows.map((r) =>
      [
        r.check, `#${r.tripNumber}`, r.bookingStatus, r.outcome ?? "", r.closedAt ?? "", r.changedAt ?? "",
        money(r.now.passengerCoPay), money(r.target.passengerCoPay),
        money(r.now.organizationContribution), money(r.target.organizationContribution),
        money(r.now.totalPrice), money(r.target.totalPrice),
        r.now.paymentStatus, r.target.paymentStatus, r.closedByScript ?? "", r.verdict, r.why,
      ].map(cell).join(","),
    ),
  ].join("\n");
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
  const db = mongoose.connection.db! as unknown as ReadOnlyDb;
  const only = argValue(argv, "--check");
  const since = new Date(`${argValue(argv, "--since") ?? DEFAULT_SINCE}T00:00:00Z`);
  const rows = [
    ...(only === "B" ? [] : await findRepricedClosedTrips(db, { since })),
    ...(only === "A" ? [] : await findOutcomeMismatches(db)),
  ];
  process.stdout.write(argv.includes("--csv") ? `${toCsv(rows)}\n` : `${JSON.stringify(rows, null, 2)}\n`);
  process.stderr.write(
    `${rows.length} row(s): ${rows.filter((r) => r.verdict === "restorable").length} restorable, ` +
      `${rows.filter((r) => r.verdict === "manual").length} manual.\n`,
  );
  if (!apply) {
    process.stderr.write("dry run: nothing was changed.\n");
  } else {
    const plan = repairPlan(rows, tripsArg!.split(","));
    process.stderr.write(`--apply: ${plan.length} update(s) planned:\n${JSON.stringify(plan, null, 2)}\n`);
    const { Types } = await import("mongoose");
    for (const op of plan) {
      const res = await mongoose.connection
        .db!.collection("bookings")
        .updateOne({ ...op.filter, _id: new Types.ObjectId(String(op.filter._id)) }, op.update as never);
      process.stderr.write(`${op.tripNumber}: ${res.modifiedCount ? "repaired" : "NOT changed (trip moved since the scan, re-run)"}\n`);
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
