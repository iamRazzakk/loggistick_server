// QA 12/22 round 5, item 4: the trip distance re-check script is a dry run.
// The database is a recording mock: the test fails if the script calls
// anything but find / aggregate (and toArray on their cursors).
import {
  blockDriverWrites,
  DRIVER_WRITE_METHODS,
  recheckTrips,
  ReadOnlyDb,
  toCsv,
} from "../scripts/dry-run/qa1222d-recheck-trip-distance";

const HUGUENOT = "11400 Huguenot Rd, North Chesterfield, VA";
const HUGUENOT_POINT = [-77.6312, 37.5281];
const OTHER = "6501 Iron Bridge Rd, North Chesterfield, VA";
const OTHER_POINT = [-77.4589, 37.4119];
const WRONG_POINT = [-77.5912, 37.4212]; // 29B995's stored drop-off
const RIDER = "64b000000000000000000001";

const trips = [
  {
    // #LOGISS-29B995: Huguenot text, wrong point (the point of another address)
    _id: "64b00000000000000029b995",
    userId: RIDER,
    pickupAddress: OTHER,
    pickupLocation: OTHER_POINT,
    dropOffAddress: HUGUENOT,
    dropOffLocation: WRONG_POINT,
    bookingStatus: "completed",
    paymentStatus: "paid",
    serviceDate: "2026-12-20",
    tripType: "one-way",
    countyId: "64b0000000000000000000cc",
    mobilityRequirements: "64b0000000000000000000dd",
    totalPrice: 39.16,
    passengerCoPay: 5,
    organizationContribution: 34.16,
    billingMileage: 7,
    calculatedRouteMileage: 7,
    selectedRouteMiles: { outbound: 7 },
  },
  {
    // Another trip that used the same wrong point for a different text.
    _id: "64b000000000000000aaaaaa",
    userId: RIDER,
    pickupAddress: "100 Wrong Point Ave, Chester, VA",
    pickupLocation: WRONG_POINT,
    dropOffAddress: OTHER,
    dropOffLocation: OTHER_POINT,
    bookingStatus: "pending",
  },
  {
    // Clean trip: never listed.
    _id: "64b000000000000000bbbbbb",
    userId: RIDER,
    pickupAddress: OTHER,
    pickupLocation: OTHER_POINT,
    dropOffAddress: HUGUENOT,
    dropOffLocation: HUGUENOT_POINT,
    bookingStatus: "pending",
  },
];
const recents = [
  { _id: "r1", userId: RIDER, addressKey: "11400 huguenot rd north chesterfield va", location: HUGUENOT_POINT },
  { _id: "r2", userId: RIDER, addressKey: "6501 iron bridge rd north chesterfield va", location: OTHER_POINT },
];

const READ_METHODS = new Set(["find", "aggregate"]);
const calls: string[] = [];

/** Collection proxy: records every call; any other method is a failure. */
const collection = (name: string) =>
  new Proxy(
    {},
    {
      get: (_t, method: string) => (filter: any) => {
        calls.push(`${name}.${method}`);
        if (!READ_METHODS.has(method)) throw new Error(`write-like call ${name}.${method}`);
        const rows = () => {
          if (name === "recentaddresses") return recents;
          if (name === "payments") return [];
          if (method === "aggregate") return [{ _id: "64b00000000000000029b995" }];
          if (filter?._id?.$in) {
            const ids = new Set(filter._id.$in.map(String));
            return trips.filter((t) => ids.has(t._id));
          }
          return trips;
        };
        return new Proxy(
          {},
          {
            get: (_c, m: string) => {
              calls.push(`${name}.${method}.${m}`);
              if (m !== "toArray") throw new Error(`unexpected cursor call ${m}`);
              return async () => rows();
            },
          },
        );
      },
    },
  );
const db: ReadOnlyDb = { collection: (name) => collection(name) as any };

describe("QA 12/22 #4: qa1222d-recheck-trip-distance (dry run)", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("only reads: find / aggregate + toArray, never a write", async () => {
    const price = jest.fn(async () => ({
      totalPrice: 47.38,
      passengerCoPay: 5,
      organizationContribution: 42.38,
      billingMileage: 14.25,
      calculatedRouteMileage: 14.25,
      straightLineMileage: 10.1,
    }));
    const rows = await recheckTrips({ db, price });

    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c).toMatch(/^(bookings|recentaddresses|payments)\.(find|aggregate)(\.toArray)?$/);
    }

    // 29B995 is listed (named + wrong point), proposed from the trusted recent row.
    const r = rows.find((x) => x.tripNumber === "LOGISS-29B995")!;
    expect(r.reasons).toEqual(expect.arrayContaining(["named_in_qa", "far_from_recent_address", "point_used_for_other_address"]));
    expect(r.points.dropOff).toMatchObject({
      old: "37.421200, -77.591200",
      proposed: "37.528100, -77.631200",
      proposedSource: "recent_address_trusted",
    });
    expect(r.old).toMatchObject({ billingMiles: 7, totalPrice: 39.16, selectedRouteMiles: "7" });
    expect(r.recomputed).toMatchObject({ billingMiles: 14.25, totalPrice: 47.38 });
    expect(r).toMatchObject({ completed: true, paid: true, invoiced: null });
    // Priced with the proposed drop-off and without the stale map-picked miles.
    expect(price).toHaveBeenCalledWith(
      expect.objectContaining({ dropoff: HUGUENOT_POINT, pickup: OTHER_POINT, tripType: "one-way" }),
    );
    expect((price.mock.calls[0] as any[])[0]).not.toHaveProperty("selectedRouteMiles");

    // The other trip at the same point with another text is listed; the clean one is not.
    expect(rows.map((x) => x.tripNumber)).toContain("LOGISS-AAAAAA");
    expect(rows.map((x) => x.tripNumber)).not.toContain("LOGISS-BBBBBB");
    expect(toCsv(rows).split("\n")[0]).toContain("oldBillingMiles");
  });

  it("without --reprice it prices nothing", async () => {
    const rows = await recheckTrips({ db });
    expect(rows.every((r) => r.recomputed.totalPrice === null)).toBe(true);
  });

  it("blockDriverWrites makes every driver write method throw", () => {
    const proto: Record<string, unknown> = { find: () => "ok" };
    blockDriverWrites(proto);
    for (const m of DRIVER_WRITE_METHODS) expect(() => (proto[m] as () => void)()).toThrow(/dry run/);
    expect((proto.find as () => string)()).toBe("ok");
  });
});
