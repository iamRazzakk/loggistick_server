// QA 23 Dec 2026 round 8 (DATA, propose only): detection and write plan of
// scripts/dry-run/q8-closed-trip-fare-audit.ts. The database is a recording
// mock: the test fails if the core calls anything but find (+ toArray).
import {
  fareForOutcome,
  findOutcomeMismatches,
  findRepricedClosedTrips,
  outcomeMismatch,
  repairPlan,
  toCsv,
} from "../scripts/dry-run/q8-closed-trip-fare-audit";
import { ReadOnlyDb } from "../scripts/dry-run/q7-closed-trip-fare-repair";
import { fareAfterChargeOutcome } from "../src/app/modules/booking/pricing/fareAdjustments";

const CLOSED_AT = new Date("2026-12-20T15:00:00Z");
const EDIT_AT = new Date("2026-12-23T03:00:00Z");
const fare = (copay: number, payer: number, status = copay > 0 ? "pending" : "paid") => ({
  passengerCoPay: copay,
  organizationContribution: payer,
  totalPrice: Math.round((copay + payer) * 100) / 100,
  paymentStatus: status,
});

const ID_86819E = "64b00000000000000086819e";
const ID_29BA43 = "64b00000000000000029ba43";
const ID_PAID = "64b000000000000000bbbbbb";
const ID_BEFORE = "64b000000000000000cccccc";
const ID_OPEN = "64b000000000000000dddddd";

/** Check A fixtures: trips + system logs as stored. */
const bookingsA = [
  {
    // 86819E: cancelled to $0, then an admin correction (with the round 7 markers) re-priced it.
    _id: ID_86819E,
    bookingStatus: "cancelled",
    isApproved: "approved",
    ...fare(10, 37.38),
    auditTrail: [
      { at: CLOSED_AT, action: "status:cancelled", changes: [{ field: "bookingStatus", from: "assigned", to: "cancelled" }] },
      { at: EDIT_AT, action: "edited", summary: "Closed trip corrected by an administrator: Trip details edited" },
    ],
  },
  {
    // 29BA43: no-show to $0, then re-priced by a plain edit: no "Closed trip corrected"
    // summary and no correctionReason (round 7's script missed / could not restore it).
    _id: ID_29BA43,
    bookingStatus: "no-show",
    isApproved: "approved",
    ...fare(10, 29.16),
    auditTrail: [
      { at: CLOSED_AT, action: "status:no-show", changes: [{ field: "bookingStatus", from: "in-progress", to: "no-show" }] },
      { at: EDIT_AT, action: "edited", summary: "Trip details edited", changes: [{ field: "pickupTime", from: "10:00 AM", to: "10:30 AM" }] },
    ],
  },
  {
    // Re-priced while closed, but a payment was collected afterwards -> manual.
    _id: ID_PAID,
    bookingStatus: "cancelled",
    ...fare(10, 30, "paid"),
    auditTrail: [{ at: CLOSED_AT, action: "status:cancelled" }],
  },
  {
    // Re-priced while OPEN, then cancelled with a fee: fine, not listed.
    _id: ID_BEFORE,
    bookingStatus: "cancelled",
    ...fare(1, 5),
    auditTrail: [{ at: EDIT_AT, action: "status:cancelled" }],
  },
  // Open trip with fare logs (the real query never returns it; the core skips it).
  { _id: ID_OPEN, bookingStatus: "assigned", ...fare(2, 10) },
];
const repriceLog = (entityId: string, before: ReturnType<typeof fare>, after: ReturnType<typeof fare>, extra: any = {}) => ({
  entityId,
  module: "booking",
  createdAt: EDIT_AT,
  changes: [
    { field: "pickupTime", before: "10:00 AM", after: "10:30 AM" },
    ...(Object.keys(before) as (keyof typeof before)[])
      .filter((k) => before[k] !== after[k])
      .map((k) => ({ field: k, before: before[k], after: after[k] })),
  ],
  ...extra,
});
const systemlogsA = [
  // The cancel itself (fare 47.38 -> 0): the closing row, never a "re-price".
  {
    entityId: ID_86819E,
    createdAt: CLOSED_AT,
    changes: [
      { field: "bookingStatus", before: "assigned", after: "cancelled" },
      { field: "passengerCoPay", before: 10, after: 0 },
      { field: "totalPrice", before: 47.38, after: 0 },
    ],
  },
  repriceLog(ID_86819E, fare(0, 0), fare(10, 37.38), { metadata: { correctionReason: "Pickup was later" } }),
  repriceLog(ID_29BA43, fare(0, 0), fare(10, 29.16)),
  repriceLog(ID_PAID, fare(0, 0), fare(10, 30, "paid")),
  { ...repriceLog(ID_BEFORE, fare(2, 10), fare(1, 5)), createdAt: CLOSED_AT },
  repriceLog(ID_OPEN, fare(0, 0), fare(2, 10)),
];

const ID_8A3A96 = "64b0000000000000008a3a96";
const ID_8A3A7C = "64b0000000000000008a3a7c";
const scriptCancel = {
  at: new Date("2026-12-18T12:00:00Z"),
  role: "system",
  name: "Data fix script",
  channel: "system",
  action: "status:cancelled",
  changes: [{ field: "bookingStatus", from: "pending", to: "cancelled" }],
};
/** Check B fixtures. */
const bookingsB = [
  // 8A3A96 / 8A3A7C: cancelled by close-stuck-pending-trips.cjs with outcome "none", $30 payer charge kept.
  { _id: ID_8A3A96, bookingStatus: "cancelled", isApproved: "approved", cancellationOutcome: "none", ...fare(0, 30), auditTrail: [scriptCancel] },
  { _id: ID_8A3A7C, bookingStatus: "cancelled", isApproved: "approved", cancellationOutcome: "none", ...fare(0, 30), auditTrail: [scriptCancel] },
];

const calls: string[] = [];
const makeDb = (data: Record<string, any[]>): ReadOnlyDb => ({
  collection: (name: string) =>
    new Proxy(
      {
        find: () => {
          calls.push(`${name}.find`);
          return { toArray: async () => data[name] ?? [] };
        },
      } as any,
      {
        get: (target, prop) => {
          if (prop in target) return target[prop];
          throw new Error(`unexpected call ${name}.${String(prop)}`);
        },
      },
    ),
});

beforeEach(() => {
  calls.length = 0;
});

describe("check A: fare changed after the trip was closed (any path)", () => {
  const db = makeDb({
    bookings: bookingsA,
    systemlogs: systemlogsA,
    payments: [{ bookingId: ID_PAID, paymentStatus: "paid" }],
  });

  it("finds 86819E (with the round 7 markers) and 29BA43 (without them), only reading", async () => {
    const rows = await findRepricedClosedTrips(db);
    expect(calls.every((c) => c.endsWith(".find"))).toBe(true);
    expect(rows.map((r) => r.tripNumber)).toEqual(["LOGISS-29BA43", "LOGISS-86819E", "LOGISS-BBBBBB"]);
    for (const n of ["LOGISS-86819E", "LOGISS-29BA43"]) {
      const r = rows.find((x) => x.tripNumber === n)!;
      expect(r.verdict).toBe("restorable");
      expect(r.target).toEqual(fare(0, 0));
      expect(r.changed).toEqual(["passengerCoPay", "organizationContribution", "totalPrice", "paymentStatus"]);
      expect(r.closedAt).toBe(CLOSED_AT.toISOString());
    }
    expect(rows.find((r) => r.tripNumber === "LOGISS-29BA43")!.why).toMatch(/without a correction marker/);
    expect(rows.find((r) => r.tripNumber === "LOGISS-86819E")!.why).toMatch(/admin correction/);
  });

  it("a collected payment makes it manual; a re-price before the cancel is not listed", async () => {
    const rows = await findRepricedClosedTrips(db);
    expect(rows.find((r) => r.tripNumber === "LOGISS-BBBBBB")!.verdict).toBe("manual");
    expect(rows.map((r) => r.bookingId)).not.toContain(ID_BEFORE);
    expect(rows.map((r) => r.bookingId)).not.toContain(ID_OPEN);
  });
});

describe("check B: fare disagrees with the trip's own cancel / no-show outcome", () => {
  it("8A3A96 / 8A3A7C (outcome none, $30 payer charge) -> $0 / nothing owed, flagged as a script cancel", async () => {
    const rows = await findOutcomeMismatches(makeDb({ bookings: bookingsB, payments: [] }));
    expect(calls.every((c) => c.endsWith(".find"))).toBe(true);
    expect(rows.map((r) => r.tripNumber)).toEqual(["LOGISS-8A3A7C", "LOGISS-8A3A96"]);
    for (const r of rows) {
      expect(r.target).toEqual(fare(0, 0));
      expect(r.changed).toEqual(["organizationContribution", "totalPrice"]);
      expect(r.verdict).toBe("restorable");
      expect(r.closedByScript).toBe(true);
    }
  });

  const trip = (over: any) => ({ _id: ID_BEFORE, bookingStatus: "cancelled", isApproved: "approved", ...over });
  it("applies each outcome like the app", () => {
    expect(outcomeMismatch(trip({ cancellationOutcome: "passenger_only", ...fare(1, 5) }))!.target).toEqual(fare(1, 0));
    expect(outcomeMismatch(trip({ cancellationOutcome: "funding_source_only", ...fare(1, 5) }))!.target).toEqual(fare(0, 5));
    expect(outcomeMismatch(trip({ cancellationOutcome: "both", ...fare(1, 5) }))).toBeNull();
    expect(outcomeMismatch(trip({ cancellationOutcome: "none", ...fare(0, 0) }))).toBeNull();
    // a no-show uses noShowOutcome, not cancellationOutcome
    expect(outcomeMismatch(trip({ bookingStatus: "no-show", cancellationOutcome: "none", noShowOutcome: "both", ...fare(7, 9) }))).toBeNull();
    expect(outcomeMismatch(trip({ bookingStatus: "no-show", cancellationOutcome: "both", noShowOutcome: "none", ...fare(7, 9) }))!.target).toEqual(fare(0, 0));
    // unset outcome = "both"
    expect(outcomeMismatch(trip({ ...fare(1, 5) }))).toBeNull();
  });

  it("$0 copay left 'pending' -> 'paid'; a wrong total on 'both' is manual; declined / open trips are skipped", () => {
    const pend = outcomeMismatch(trip({ ...fare(0, 5, "pending") }))!;
    expect(pend.changed).toEqual(["paymentStatus"]);
    expect(pend.verdict).toBe("restorable");
    const total = outcomeMismatch(trip({ ...fare(1, 5), totalPrice: 30 }))!;
    expect(total.verdict).toBe("manual");
    expect(outcomeMismatch(trip({ isApproved: "rejected", cancellationOutcome: "none", ...fare(0, 30) }))).toBeNull();
    expect(outcomeMismatch(trip({ bookingStatus: "assigned", cancellationOutcome: "none", ...fare(0, 30) }))).toBeNull();
    expect(outcomeMismatch(trip({ cancellationOutcome: "none", ...fare(0, 30) }), true)!.verdict).toBe("manual");
  });

  it("fareForOutcome is the app's fareAfterChargeOutcome", () => {
    for (const o of ["none", "passenger_only", "funding_source_only", "both"] as const) {
      for (const [fs, pax] of [[0, 0], [30, 0], [29.16, 10], [5.005, 1.333]]) {
        expect(fareForOutcome(fs, pax, o)).toEqual(fareAfterChargeOutcome(fs, pax, o));
      }
    }
  });
});

describe("--apply plan", () => {
  it("writes only listed, restorable trips, guarded by the current values, with a 'Data repair' entry", async () => {
    const at = new Date("2026-12-24T00:00:00Z");
    const a = await findRepricedClosedTrips(
      makeDb({ bookings: bookingsA, systemlogs: systemlogsA, payments: [{ bookingId: ID_PAID, paymentStatus: "paid" }] }),
    );
    const b = await findOutcomeMismatches(makeDb({ bookings: bookingsB, payments: [] }));
    const plan = repairPlan([...a, ...b], ["LOGISS-29BA43", "8A3A96", "LOGISS-BBBBBB"], at);
    expect(plan.map((p) => p.tripNumber)).toEqual(["LOGISS-29BA43", "LOGISS-8A3A96"]);

    const [p29, p8a] = plan as any[];
    expect(p29.filter).toMatchObject({ _id: ID_29BA43, passengerCoPay: 10, organizationContribution: 29.16, totalPrice: 39.16, paymentStatus: "pending" });
    expect(p29.update.$set).toMatchObject(fare(0, 0));
    expect(p29.update.$push.auditTrail.summary).toMatch(/^Data repair \(QA round 8\)/);
    expect(p29.update.$push.auditTrail.changes).toContainEqual({ field: "paymentStatus", from: "pending", to: "nothing owed" });

    expect(p8a.filter).toMatchObject({ organizationContribution: 30, totalPrice: 30, originalQuote: null });
    expect(p8a.update.$set).toEqual({
      organizationContribution: 0,
      totalPrice: 0,
      originalQuote: { totalPrice: 30, passengerCoPay: 0, organizationContribution: 30, recordedAt: at },
    });
    expect(p8a.update.$push.auditTrail.changes).toEqual([
      { field: "organizationContribution", from: 30, to: 0 },
      { field: "totalPrice", from: 30, to: 0 },
    ]);
    expect(toCsv([...a, ...b])).toContain("outcome,#LOGISS-8A3A96,cancelled,none");
  });
});
