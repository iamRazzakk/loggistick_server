// QA round 8 (P0): LOGISS-EB4DEC, a no-show trip with no driver on 12/31/2026,
// completed by hand ("Mark completed"), vanished from Trip History (list,
// search and export all use buildTripHistoryFilter). Every completed,
// cancelled, no-show and declined trip must be listed, with or without a
// driver, whatever its date.
jest.mock("../src/app/modules/user", () => ({
  User: { find: () => ({ select: () => ({ limit: () => ({ lean: async () => [] }) }) }) },
}));

import sift from "sift";
import { Types } from "mongoose";
import { applyAssignedFilter, buildTripHistoryFilter } from "../src/app/modules/booking/booking.query";

const driver = new Types.ObjectId();
const trip = (over: Record<string, unknown>) => ({
  _id: new Types.ObjectId(),
  serviceDate: "2026-12-31",
  driverId: null,
  isApproved: "approved",
  ...over,
});

/** Mongo-style match of the filter (no $expr: search by name is mocked). */
const matches = async (doc: Record<string, unknown>, query: Record<string, unknown> = {}) => {
  const filter = await buildTripHistoryFilter(query);
  return [doc].filter(sift(filter as any)).length === 1;
};

describe("Trip History keeps every closed trip, with or without a driver", () => {
  it("EB4DEC: completed by hand after a no-show, no driver, future date", async () => {
    const eb4dec = trip({ bookingStatus: "completed" });
    expect(await matches(eb4dec)).toBe(true);
    // ...also inside a date range that holds its date
    expect(await matches(eb4dec, { startDate: "2026-12-31", endDate: "2026-12-31" })).toBe(true);
  });

  it.each(["completed", "trip-completed", "cancelled", "no-show"])(
    "%s with no driver is listed",
    async (bookingStatus) => {
      expect(await matches(trip({ bookingStatus }))).toBe(true);
      expect(await matches(trip({ bookingStatus, driverId: undefined }))).toBe(true);
    },
  );

  it("a declined trip is listed (new and old decline shapes)", async () => {
    expect(await matches(trip({ bookingStatus: "cancelled", isApproved: "rejected" }))).toBe(true);
    expect(await matches(trip({ bookingStatus: "pending", isApproved: "rejected" }))).toBe(true);
  });

  it("29B994: completed with a driver stays listed", async () => {
    expect(await matches(trip({ bookingStatus: "completed", driverId: driver, serviceDate: "2026-12-21" }))).toBe(true);
  });

  it("still leaves out trips waiting in Pending Review and open trips with no driver", async () => {
    expect(await matches(trip({ bookingStatus: "pending", isApproved: "pending" }))).toBe(false);
    expect(await matches(trip({ bookingStatus: "pending", isApproved: "approved", driverId: driver }))).toBe(false);
    expect(await matches(trip({ bookingStatus: "confirmed" }))).toBe(false);
  });

  it("an open trip with a driver is still listed (unchanged)", async () => {
    expect(await matches(trip({ bookingStatus: "in-progress", driverId: driver }))).toBe(true);
  });

  it("a driver filter still narrows the list", async () => {
    const other = new Types.ObjectId();
    expect(await matches(trip({ bookingStatus: "completed" }), { driverId: String(other) })).toBe(false);
  });
});

// QA 24 Dec 2026: Assigned showed every trip; Unassigned added open Confirmed trips.
describe('Trip History "Assigned" filter', () => {
  const shows = async (over: Record<string, unknown>, unassign: string) => {
    const filter = await buildTripHistoryFilter({});
    applyAssignedFilter(filter, unassign);
    return [trip(over)].filter(sift(filter as any)).length === 1;
  };

  it("Assigned: only trips with a driver", async () => {
    expect(await shows({ bookingStatus: "completed", driverId: driver }, "false")).toBe(true);
    expect(await shows({ bookingStatus: "cancelled" }, "false")).toBe(false);
  });

  it("Unassigned: only closed trips without a driver, never open ones", async () => {
    expect(await shows({ bookingStatus: "cancelled" }, "true")).toBe(true);
    expect(await shows({ bookingStatus: "confirmed" }, "true")).toBe(false);
    expect(await shows({ bookingStatus: "completed", driverId: driver }, "true")).toBe(false);
  });

  it("keeps a chosen driver", async () => {
    const filter = await buildTripHistoryFilter({ driverId: String(driver) });
    applyAssignedFilter(filter, "false");
    expect(String(filter.driverId)).toBe(String(driver));
  });
});
