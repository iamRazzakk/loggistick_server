// Client decision 23 Dec 2026: closed trips leave Live Trips for good (any
// date); unresolved trips from earlier days stay on it (dashboard "Overdue").
import sift from "sift";
import { BookingStatus } from "../src/enums/BookingStatus";

jest.mock("../src/app/modules/booking/booking.model", () => ({ Booking: {} }));
jest.mock("../src/app/modules/user", () => ({ User: {} }));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  andInScope: (query: any) => query,
}));

import {
  CLOSED_TRIP_STATUSES,
  LIVE_TRIP_STATUSES,
  buildLiveTripsFilter,
} from "../src/app/modules/booking/booking.live";

const TODAY = "2026-12-23";
const DAYS = ["2026-11-02", "2026-12-21", "2026-12-22", TODAY, "2026-12-24"];
const match = (row: Record<string, unknown>) =>
  [row].filter(sift(buildLiveTripsFilter(TODAY))).length === 1;
const trip = (bookingStatus: string, serviceDate: string, extra: Record<string, unknown> = {}) => ({
  _id: `${bookingStatus}-${serviceDate}`,
  bookingStatus,
  serviceDate,
  isApproved: "approved",
  driverId: "64b000000000000000000001",
  ...extra,
});

describe("Live Trips: closed vs unresolved (client 23 Dec)", () => {
  it("every booking status is either live, closed, or pending (no driver yet)", () => {
    // Type-checked list: adding a status to BookingStatus fails tsc here until it is classified.
    const all: Record<BookingStatus, true> = {
      pending: true, assigned: true, "in-progress": true, confirmed: true, cancelled: true,
      "trip-completed": true, "trip-started": true, completed: true, "no-show": true,
    };
    const classified = [...LIVE_TRIP_STATUSES, ...CLOSED_TRIP_STATUSES, "pending"].sort();
    expect(classified).toEqual(Object.keys(all).sort());
    expect(LIVE_TRIP_STATUSES.filter((s) => (CLOSED_TRIP_STATUSES as readonly string[]).includes(s))).toEqual([]);
  });

  it("closed trips never appear, on any date", () => {
    for (const status of CLOSED_TRIP_STATUSES) {
      for (const day of DAYS) expect(match(trip(status, day))).toBe(false);
    }
  });

  it("declined trips never appear, on any date", () => {
    for (const status of LIVE_TRIP_STATUSES) {
      for (const day of DAYS) expect(match(trip(status, day, { isApproved: "rejected" }))).toBe(false);
    }
  });

  it("unresolved trips from earlier days stay listed until dispatch closes them", () => {
    for (const status of LIVE_TRIP_STATUSES) {
      for (const day of ["2026-11-02", "2026-12-21", "2026-12-22"]) {
        expect(match(trip(status, day))).toBe(true);
      }
    }
  });

  it("today's trips behave as before; later assigned/confirmed trips are not live yet", () => {
    for (const status of LIVE_TRIP_STATUSES) expect(match(trip(status, TODAY))).toBe(true);
    expect(match(trip("assigned", "2026-12-24"))).toBe(false);
    expect(match(trip("confirmed", "2026-12-24"))).toBe(false);
    expect(match(trip("in-progress", "2026-12-24"))).toBe(true);
    expect(match(trip("pending", "2026-12-22"))).toBe(false);
  });
});
