// QA 23 Dec retest (P1): a confirmed trip from an earlier day with no driver
// (LOGISS-29BA43, 12/16) was missing from Live Trips "Overdue" until a driver
// was assigned. Earlier days: assigned / confirmed / in-progress are overdue
// with or without a driver; Pending Review trips are not.
import sift from "sift";

jest.mock("../src/app/modules/booking/booking.model", () => ({ Booking: {} }));
jest.mock("../src/app/modules/user", () => ({ User: {} }));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  andInScope: (query: any) => query,
}));

import { buildLiveTripsFilter } from "../src/app/modules/booking/booking.live";

const TODAY = "2026-12-23";
const match = (row: Record<string, unknown>) =>
  [row].filter(sift(buildLiveTripsFilter(TODAY))).length === 1;
const noDriver = (bookingStatus: string, serviceDate: string, extra: Record<string, unknown> = {}) => ({
  bookingStatus,
  serviceDate,
  isApproved: "approved",
  driverId: null,
  ...extra,
});

describe("Live Trips Overdue: trips without a driver", () => {
  it("confirmed, assigned or in-progress from an earlier day is listed without a driver", () => {
    for (const status of ["confirmed", "assigned", "in-progress"]) {
      expect(match(noDriver(status, "2026-12-16"))).toBe(true);
      expect(match(noDriver(status, "2026-12-22", { driverId: undefined }))).toBe(true);
    }
  });

  it("a trip still in Pending Review is not listed, on any earlier day", () => {
    expect(match(noDriver("pending", "2026-12-16", { isApproved: "pending" }))).toBe(false);
    expect(match(noDriver("confirmed", "2026-12-16", { isApproved: "pending" }))).toBe(false);
    expect(match(noDriver("pending", "2026-12-16"))).toBe(false);
  });

  it("declined or closed trips without a driver are never listed", () => {
    expect(match(noDriver("confirmed", "2026-12-16", { isApproved: "rejected" }))).toBe(false);
    for (const status of ["cancelled", "no-show", "completed", "trip-completed"]) {
      expect(match(noDriver(status, "2026-12-16"))).toBe(false);
    }
  });

  it("today's and later driverless trips stay off Live Trips (Ready to Assign), as before", () => {
    for (const status of ["confirmed", "assigned", "in-progress", "trip-started"]) {
      expect(match(noDriver(status, TODAY))).toBe(false);
      expect(match(noDriver(status, "2026-12-24"))).toBe(false);
    }
  });

  it("trips with a driver behave as before", () => {
    const withDriver = { driverId: "64b000000000000000000001" };
    expect(match(noDriver("confirmed", TODAY, withDriver))).toBe(true);
    expect(match(noDriver("confirmed", "2026-12-24", withDriver))).toBe(false);
    expect(match(noDriver("trip-started", "2026-12-24", withDriver))).toBe(true);
  });
});
