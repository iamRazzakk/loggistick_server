/**
 * QA 23 Dec 2026 round 8, ASK 1 — PROPOSAL, DRY RUN BY DEFAULT. Not to be run
 * against production until the owner answers "yes" to ASK 1.
 *
 * Older audit entries on $0 trips read "Payment: pending -> paid" (written
 * before 22 Dec, when the server started storing "nothing owed" for a $0
 * trip). This lists those entries and what they would read.
 *
 * Stable by design: a side ("from" / "to") becomes "nothing owed" only when
 * the rider's co-pay AT THAT MOMENT is known to be $0, and the new words are
 * STORED on the entry, so no later fare change can alter them (the dashboard
 * shows stored entries as they are). Never derived from the trip's current
 * co-pay.
 *
 * Where the co-pay at the moment of the entry comes from ("evidence"):
 *   entry  — the entry itself lists passengerCoPay old -> new;
 *   log    — the system log row of the same save (module "booking", same
 *            trip, within 5 s) lists passengerCoPay before / after, or lists
 *            other fields but not passengerCoPay (copay unchanged) and the
 *            next logged copay change (or the trip now) gives the value.
 *   none   — not known: entry left alone and listed as "manual".
 * Only sides whose value is literally "paid" are touched; "pending",
 * "failed" and amounts are never changed. Each rewritten entry gets
 * `relabeled: { at, by: "q8 nothing-owed backfill", from: <old words> }`.
 *
 * --apply (only after approval): needs --apply AND --trips <list>. One
 * updateOne per trip with arrayFilters on the entry's `at` + old summary
 * (no match = entry moved, nothing written).
 *
 *   npx ts-node --transpile-only scripts/dry-run/q8-audit-nothing-owed-backfill.ts > /root/q8-nothing-owed.json
 */
import { blockDriverWrites, formatTripNumber, ReadOnlyDb, tripSuffix } from "./q7-closed-trip-fare-repair";

const SAME_SAVE_MS = 5000;
const PAYMENT_SUMMARY = /^Payment: (.+?) → (.+)$/;

type Change = { field: string; from?: unknown; to?: unknown };
type Log = { entityId: string; createdAt: Date | string; changes?: { field: string; before?: unknown; after?: unknown }[] };

export type RelabelRow = {
  tripNumber: string;
  bookingId: string;
  entryAt: string;
  oldSummary: string;
  newSummary: string;
  oldChanges: Change[];
  newChanges: Change[];
  evidence: "entry" | "log" | "none";
  verdict: "relabel" | "manual";
};

const zero = (v: unknown) => v != null && v !== "" && Number.isFinite(Number(v)) && Number(v) <= 0;
const copayChange = (log: Log) => (log.changes ?? []).find((c) => c.field === "passengerCoPay");

/** Co-pay before / after the save that wrote `at`, or undefined when unknown. */
export const copayAround = (
  at: Date,
  entryChanges: Change[],
  logs: Log[],
  copayNow: unknown,
): { before: unknown; after: unknown; evidence: "entry" | "log" } | undefined => {
  const own = entryChanges.find((c) => c.field === "passengerCoPay");
  if (own) return { before: own.from, after: own.to, evidence: "entry" };
  const sorted = [...logs].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
  const same = sorted.find((l) => Math.abs(+new Date(l.createdAt) - +at) <= SAME_SAVE_MS);
  if (!same) return undefined;
  const c = copayChange(same);
  if (c) return { before: c.before, after: c.after, evidence: "log" };
  // The save did not change the co-pay: it was what the next logged change started from (or now).
  const next = sorted.find((l) => +new Date(l.createdAt) > +new Date(same.createdAt) && copayChange(l));
  const v = next ? copayChange(next)!.before : copayNow;
  return { before: v, after: v, evidence: "log" };
};

/** Pure: entries of one trip that would be relabeled (or are manual). */
export const relabelEntries = (trip: Record<string, any>, logs: Log[]): RelabelRow[] => {
  const rows: RelabelRow[] = [];
  for (const e of Array.isArray(trip.auditTrail) ? trip.auditTrail : []) {
    const changes: Change[] = Array.isArray(e?.changes) ? e.changes : [];
    const pay = changes.find((c) => c.field === "paymentStatus");
    const m = typeof e?.summary === "string" ? PAYMENT_SUMMARY.exec(e.summary) : null;
    const hasPaid = pay?.from === "paid" || pay?.to === "paid" || m?.[1] === "paid" || m?.[2] === "paid";
    if (!hasPaid || e.relabeled) continue;
    const copay = copayAround(new Date(e.at), changes, logs, trip.passengerCoPay);
    const base = {
      tripNumber: formatTripNumber(trip._id),
      bookingId: String(trip._id),
      entryAt: new Date(e.at).toISOString(),
      oldSummary: String(e.summary ?? ""),
      oldChanges: changes,
    };
    if (!copay) {
      rows.push({ ...base, newSummary: base.oldSummary, newChanges: changes, evidence: "none", verdict: "manual" });
      continue;
    }
    const side = (v: unknown, c: unknown) => (v === "paid" && zero(c) ? "nothing owed" : v);
    const newChanges = changes.map((c) =>
      c.field === "paymentStatus" ? { ...c, from: side(c.from, copay.before), to: side(c.to, copay.after) } : c,
    );
    const newSummary = m ? `Payment: ${side(m[1], copay.before)} → ${side(m[2], copay.after)}` : base.oldSummary;
    if (newSummary === base.oldSummary && JSON.stringify(newChanges) === JSON.stringify(changes)) continue; // a real "paid"
    rows.push({ ...base, newSummary, newChanges, evidence: copay.evidence, verdict: "relabel" });
  }
  return rows;
};

export const findEntriesToRelabel = async (db: ReadOnlyDb): Promise<RelabelRow[]> => {
  const trips = await db
    .collection("bookings")
    .find(
      {
        $or: [
          { auditTrail: { $elemMatch: { summary: /^Payment: .*paid/, relabeled: { $exists: false } } } },
          { auditTrail: { $elemMatch: { changes: { $elemMatch: { field: "paymentStatus", $or: [{ from: "paid" }, { to: "paid" }] } }, relabeled: { $exists: false } } } },
        ],
      },
      { projection: { auditTrail: 1, passengerCoPay: 1 } },
    )
    .toArray();
  if (!trips.length) return [];
  const logs = (await db
    .collection("systemlogs")
    .find(
      { module: "booking", entityId: { $in: trips.map((t) => String(t._id)) } },
      { projection: { entityId: 1, changes: 1, createdAt: 1 }, sort: { createdAt: 1 } },
    )
    .toArray()) as Log[];
  return trips.flatMap((t) => relabelEntries(t, logs.filter((l) => String(l.entityId) === String(t._id))));
};

export type RelabelOp = { tripNumber: string; filter: Record<string, unknown>; update: Record<string, unknown>; arrayFilters: Record<string, unknown>[] };

export const relabelPlan = (rows: RelabelRow[], trips: string[], at = new Date()): RelabelOp[] => {
  const wanted = new Set(trips.map(tripSuffix));
  return rows
    .filter((r) => r.verdict === "relabel" && wanted.has(tripSuffix(r.tripNumber)))
    .map((r, i) => ({
      tripNumber: r.tripNumber,
      filter: { _id: r.bookingId },
      update: {
        $set: {
          [`auditTrail.$[e${i}].summary`]: r.newSummary,
          [`auditTrail.$[e${i}].changes`]: r.newChanges,
          [`auditTrail.$[e${i}].relabeled`]: { at, by: "q8 nothing-owed backfill", from: r.oldSummary },
        },
      },
      arrayFilters: [{ [`e${i}.at`]: new Date(r.entryAt), [`e${i}.summary`]: r.oldSummary, [`e${i}.relabeled`]: { $exists: false } }],
    }));
};

const argValue = (argv: string[], name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const main = async () => {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const tripsArg = argValue(argv, "--trips");
  if (apply && !tripsArg) throw new Error("--apply needs --trips LOGISS-xxxxxx,... Nothing was changed.");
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
  const rows = await findEntriesToRelabel(mongoose.connection.db! as unknown as ReadOnlyDb);
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  process.stderr.write(
    `${rows.filter((r) => r.verdict === "relabel").length} entr(ies) to relabel, ${rows.filter((r) => r.verdict === "manual").length} manual.\n`,
  );
  if (apply) {
    const { Types } = await import("mongoose");
    const plan = relabelPlan(rows, tripsArg!.split(","));
    process.stderr.write(`--apply: ${plan.length} update(s):\n${JSON.stringify(plan, null, 2)}\n`);
    for (const op of plan) {
      const res = await mongoose.connection.db!
        .collection("bookings")
        .updateOne({ _id: new Types.ObjectId(String(op.filter._id)) }, op.update as never, { arrayFilters: op.arrayFilters as never });
      process.stderr.write(`${op.tripNumber}: ${res.modifiedCount ? "relabeled" : "NOT changed"}\n`);
    }
  } else {
    process.stderr.write("dry run: nothing was changed.\n");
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
