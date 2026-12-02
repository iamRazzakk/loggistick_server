// GET /booking/my: the owner filter must survive whatever the query string
// adds. Uses the real Mongoose model to build the query (no DB connection).
//
// Root cause: QueryBuilder.filter() calls modelQuery.find(<query-string
// fields>), and Mongoose lets those fields REPLACE the same keys in the base
// filter. Fixed in the shared QueryBuilder (base keys win); the first test
// guards that fix, the rest guard the booking-level defence in depth.
import { Types } from "mongoose";
import { Booking } from "../../src/app/modules/booking/booking.model";
import QueryBuilder from "../../src/app/builder/queryBuilder";
import { buildMyBookingsQuery } from "../../src/app/modules/booking/booking.read.service";

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const VICTIM = "64b7f0c2a1b2c3d4e5f60002";

describe("QueryBuilder.filter() merge behaviour (root cause)", () => {
  it("a query-string key can NOT override the same key in the base filter", () => {
    const qb = new QueryBuilder(Booking.find({ userId: new Types.ObjectId(RIDER) }), {
      userId: VICTIM,
    }).filter();
    expect(String(qb.modelQuery.getFilter().userId)).toBe(RIDER);
  });
});

describe("GET /booking/my keeps the owner pinned", () => {
  const filterFor = (role: string, query: Record<string, unknown>) =>
    buildMyBookingsQuery({ id: RIDER, role } as any, query).modelQuery.getFilter();

  it("rider: ?userId=<victim> is ignored", () => {
    expect(String(filterFor("USER", { userId: VICTIM }).userId)).toBe(RIDER);
  });

  it("driver: ?driverId=<other> is ignored", () => {
    expect(String(filterFor("DRIVER", { driverId: VICTIM }).driverId)).toBe(RIDER);
  });

  it("?bookingStatus=completed can't re-open closed trips", () => {
    expect(filterFor("USER", { bookingStatus: "completed" }).bookingStatus).toEqual({
      $nin: ["completed", "cancelled", "no-show"],
    });
  });

  it("?bookingStatus=assigned still narrows the list", () => {
    expect(filterFor("USER", { bookingStatus: "assigned" }).bookingStatus).toBe("assigned");
  });

  it("?_id / ?cancelledBy can't be injected either", () => {
    const f = filterFor("USER", { _id: VICTIM, cancelledBy: VICTIM });
    expect(f).not.toHaveProperty("_id");
    expect(f).not.toHaveProperty("cancelledBy");
  });
});
