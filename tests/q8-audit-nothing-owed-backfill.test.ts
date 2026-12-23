// QA 23 Dec 2026 round 8, ASK 1 (proposal): old "pending -> paid" entries on
// $0 trips. Words come from the co-pay at the moment of the entry, never the
// trip's current co-pay; the core only reads.
import {
  findEntriesToRelabel,
  relabelEntries,
  relabelPlan,
} from "../scripts/dry-run/q8-audit-nothing-owed-backfill";
import { ReadOnlyDb } from "../scripts/dry-run/q7-closed-trip-fare-repair";

const T1 = new Date("2026-12-15T10:00:00Z");
const T2 = new Date("2026-12-23T03:00:00Z");
const ID = "64b0000000000000008dd079";
const payEntry = (at: Date, from: string, to: string, extra: any[] = []) => ({
  at,
  action: "payment",
  summary: `Payment: ${from} → ${to}`,
  changes: [{ field: "paymentStatus", from, to }, ...extra],
});

describe("ASK 1: nothing-owed backfill (proposal)", () => {
  it("cancel to $0 (8DD079): 'pending -> paid' becomes 'pending -> nothing owed' from the cancel's system log", () => {
    const trip = { _id: ID, passengerCoPay: 0, auditTrail: [payEntry(T1, "pending", "paid")] };
    const logs = [{ entityId: ID, createdAt: new Date(+T1 + 800), changes: [{ field: "passengerCoPay", before: 10, after: 0 }] }];
    const [row] = relabelEntries(trip, logs);
    expect(row.verdict).toBe("relabel");
    expect(row.evidence).toBe("log");
    expect(row.newSummary).toBe("Payment: pending → nothing owed");
    expect(row.newChanges).toEqual([{ field: "paymentStatus", from: "pending", to: "nothing owed" }]);
  });

  it("is not re-read from the current co-pay: a later fare change ($0 -> $10) does not alter the old entry", () => {
    const trip = {
      _id: ID,
      passengerCoPay: 10, // now
      auditTrail: [payEntry(T1, "pending", "paid"), payEntry(T2, "paid", "pending")],
    };
    const logs = [
      { entityId: ID, createdAt: T1, changes: [{ field: "paymentStatus", before: "pending", after: "paid" }] },
      { entityId: ID, createdAt: T2, changes: [{ field: "passengerCoPay", before: 0, after: 10 }] },
    ];
    const rows = relabelEntries(trip, logs);
    expect(rows.map((r) => r.newSummary)).toEqual([
      "Payment: pending → nothing owed", // copay was $0 then (next logged change started from 0)
      "Payment: nothing owed → pending",
    ]);
  });

  it("a real payment ($10 copay paid) stays 'paid'; no evidence = manual; already relabeled = skipped", () => {
    const paid = relabelEntries(
      { _id: ID, passengerCoPay: 10, auditTrail: [payEntry(T1, "pending", "paid", [{ field: "passengerCoPay", from: 10, to: 10 }])] },
      [],
    );
    expect(paid).toEqual([]);
    const unknown = relabelEntries({ _id: ID, passengerCoPay: 0, auditTrail: [payEntry(T1, "pending", "paid")] }, []);
    expect(unknown[0].verdict).toBe("manual");
    const done = relabelEntries(
      { _id: ID, passengerCoPay: 0, auditTrail: [{ ...payEntry(T1, "pending", "paid"), relabeled: { at: T2 } }] },
      [{ entityId: ID, createdAt: T1, changes: [{ field: "passengerCoPay", before: 10, after: 0 }] }],
    );
    expect(done).toEqual([]);
  });

  it("reads only, and the plan stores the words on the entry (arrayFilters on at + old summary)", async () => {
    const calls: string[] = [];
    const data: Record<string, any[]> = {
      bookings: [{ _id: ID, passengerCoPay: 0, auditTrail: [payEntry(T1, "pending", "paid")] }],
      systemlogs: [{ entityId: ID, createdAt: T1, changes: [{ field: "passengerCoPay", before: 10, after: 0 }] }],
    };
    const db: ReadOnlyDb = {
      collection: (name) =>
        ({
          find: () => {
            calls.push(`${name}.find`);
            return { toArray: async () => data[name] ?? [] };
          },
        }) as any,
    };
    const rows = await findEntriesToRelabel(db);
    expect(calls).toEqual(["bookings.find", "systemlogs.find"]);
    const at = new Date("2026-12-24T00:00:00Z");
    const [op] = relabelPlan(rows, ["LOGISS-8DD079"], at);
    expect(op.update).toEqual({
      $set: {
        "auditTrail.$[e0].summary": "Payment: pending → nothing owed",
        "auditTrail.$[e0].changes": [{ field: "paymentStatus", from: "pending", to: "nothing owed" }],
        "auditTrail.$[e0].relabeled": { at, by: "q8 nothing-owed backfill", from: "Payment: pending → paid" },
      },
    });
    expect(op.arrayFilters).toEqual([{ "e0.at": T1, "e0.summary": "Payment: pending → paid", "e0.relabeled": { $exists: false } }]);
    expect(relabelPlan(rows, ["LOGISS-000000"], at)).toEqual([]);
  });
});
