// QA 23 Dec 2026 round 7 (P0 data): the fare repair script is read-only by
// default. The database is a recording mock: the test fails if the core calls
// anything but find (and toArray on its cursor).
import {
  blockDriverWrites,
  DRIVER_WRITE_METHODS,
  findAffectedTrips,
  ReadOnlyDb,
  repairPlan,
  toCsv,
} from "../scripts/dry-run/q7-closed-trip-fare-repair";

const AT = new Date("2026-12-23T03:00:00Z");
const correction = (changes: unknown[] = []) => ({
  at: AT,
  summary: "Closed trip corrected by an administrator: Trip details edited",
  reason: "Pickup was later",
  changes,
});

const bookings = [
  {
    // 86819E: cancelled $0 -> $47.38 / $10 Pending
    _id: "64b00000000000000086819e",
    bookingStatus: "cancelled",
    isApproved: "approved",
    passengerCoPay: 10,
    organizationContribution: 37.38,
    totalPrice: 47.38,
    paymentStatus: "pending",
    auditTrail: [correction([{ field: "paymentStatus", from: "nothing owed", to: "pending" }])],
  },
  {
    // 29BA43: no-show, no system log row -> manual
    _id: "64b00000000000000029ba43",
    bookingStatus: "no-show",
    passengerCoPay: 10,
    organizationContribution: 29.16,
    totalPrice: 39.16,
    paymentStatus: "pending",
    auditTrail: [correction([{ field: "paymentStatus", from: "nothing owed", to: "pending" }])],
  },
  {
    // corrected, fare unchanged -> not listed
    _id: "64b000000000000000aaaaaa",
    bookingStatus: "cancelled",
    passengerCoPay: 1,
    organizationContribution: 5,
    totalPrice: 6,
    paymentStatus: "pending",
    auditTrail: [correction()],
  },
];
const systemlogs = [
  {
    entityId: "64b00000000000000086819e",
    createdAt: AT,
    metadata: { correctionReason: "Pickup was later" },
    changes: [
      { field: "pickupTime", before: "10:00 AM", after: "10:30 AM" },
      { field: "passengerCoPay", before: 0, after: 10 },
      { field: "organizationContribution", before: 0, after: 37.38 },
      { field: "totalPrice", before: 0, after: 47.38 },
      { field: "paymentStatus", before: "paid", after: "pending" },
    ],
  },
];

const calls: string[] = [];
const fakeDb: ReadOnlyDb = {
  collection: (name: string) =>
    new Proxy(
      {
        find: (filter: Record<string, unknown>) => {
          calls.push(`${name}.find`);
          const data = name === "bookings" ? bookings : name === "systemlogs" ? systemlogs : [];
          expect(filter).toBeTruthy();
          return { toArray: async () => data };
        },
      } as any,
      {
        get: (target, prop) => {
          if (prop in target) return target[prop];
          throw new Error(`unexpected call ${name}.${String(prop)}`);
        },
      },
    ),
};

describe("q7 closed-trip fare repair (dry run)", () => {
  it("lists trips whose fare changed after a closed-trip correction, before vs now", async () => {
    const rows = await findAffectedTrips(fakeDb);
    expect(calls.every((c) => c.endsWith(".find"))).toBe(true);
    expect(rows.map((r) => r.tripNumber)).toEqual(["LOGISS-29BA43", "LOGISS-86819E"]);
    const a = rows.find((r) => r.tripNumber === "LOGISS-86819E")!;
    expect(a.before).toEqual({ passengerCoPay: 0, organizationContribution: 0, totalPrice: 0, paymentStatus: "paid" });
    expect(a.now).toEqual({ passengerCoPay: 10, organizationContribution: 37.38, totalPrice: 47.38, paymentStatus: "pending" });
    expect(a.verdict).toBe("restorable");
    const b = rows.find((r) => r.tripNumber === "LOGISS-29BA43")!;
    expect(b.verdict).toBe("manual");
    expect(b.before.paymentStatus).toBe("paid");
    expect(toCsv(rows)).toContain("#LOGISS-86819E,cancelled,false");
  });

  it("--apply plan restores only listed, restorable trips, guarded by the current values", async () => {
    const rows = await findAffectedTrips(fakeDb);
    const plan = repairPlan(rows, ["LOGISS-86819E", "LOGISS-29BA43"], AT);
    expect(plan).toHaveLength(1);
    expect(plan[0].filter).toMatchObject({ passengerCoPay: 10, totalPrice: 47.38, paymentStatus: "pending" });
    expect((plan[0].update as any).$set).toEqual({
      passengerCoPay: 0,
      organizationContribution: 0,
      totalPrice: 0,
      paymentStatus: "paid",
    });
    expect((plan[0].update as any).$push.auditTrail.changes).toContainEqual({
      field: "paymentStatus",
      from: "pending",
      to: "nothing owed",
    });
    expect(repairPlan(rows, [], AT)).toEqual([]);
  });

  it("blockDriverWrites makes every write throw", () => {
    const proto: Record<string, unknown> = {};
    blockDriverWrites(proto);
    for (const m of DRIVER_WRITE_METHODS) expect(() => (proto[m] as () => void)()).toThrow(/dry run/);
  });
});
