// QA round 5 #1: Live Trips said "0 active trips" for a trip that was En Route.
// The page read GET /booking (the Pending Review queue). GET /booking/live now
// returns every trip with a driver that is not finished, GPS or not.
import sift from "sift";

let mockRows: any[] = [];
const mockFind = jest.fn();
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (filter: any) => {
      mockFind(filter);
      const q: any = {};
      for (const name of ["sort", "limit", "populate", "lean", "and"]) q[name] = () => q;
      q.exec = async () => mockRows.filter(sift(filter));
      return q;
    },
  },
}));
// The user module opens Redis, which keeps jest open (presenter -> user).
jest.mock("../src/app/modules/user", () => ({ User: {} }));
// Full stub: the real file also loads the user module.
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  andInScope: (query: any) => query,
}));

import {
  LIVE_TRIP_STATUSES,
  LIVE_TRIPS_POPULATE,
  buildLiveTripsFilter,
  getLiveTripsFromDB,
} from "../src/app/modules/booking/booking.live";
import { readFileSync } from "fs";
import { resolve } from "path";

const DRIVER = "64b000000000000000000001";
const TODAY = "2026-12-22";
const trip = (id: string, extra: Record<string, unknown>) => ({
  _id: id,
  serviceDate: TODAY,
  isApproved: "approved",
  driverId: DRIVER,
  ...extra,
});

const ids = (filter: Record<string, unknown>, rows: any[]) =>
  rows.filter(sift(filter)).map((r) => r._id);

describe("GET /booking/live filter", () => {
  const match = (row: any) => ids(buildLiveTripsFilter(TODAY), [row]).length === 1;

  it("lists every active status, with or without GPS / vehicle", () => {
    for (const bookingStatus of LIVE_TRIP_STATUSES) {
      expect(match(trip(bookingStatus, { bookingStatus }))).toBe(true);
      // No GPS and no vehicle (the QA test driver had neither).
      expect(
        match(trip(bookingStatus, { bookingStatus, driverLastLocation: undefined, vehicle: null, vehicleId: null })),
      ).toBe(true);
    }
    // Still listed while waiting for approval, and when approval is missing.
    expect(match(trip("p", { bookingStatus: "in-progress", isApproved: "pending" }))).toBe(true);
    expect(match(trip("u", { bookingStatus: "assigned", isApproved: undefined }))).toBe(true);
  });

  it("drops a trip once it is dropped off, completed, cancelled or a no-show", () => {
    for (const bookingStatus of ["trip-completed", "completed", "cancelled", "no-show", "pending"]) {
      expect(match(trip(bookingStatus, { bookingStatus }))).toBe(false);
    }
  });

  it("never lists a declined trip or one without a driver (Ready to Assign)", () => {
    expect(match(trip("r", { bookingStatus: "assigned", isApproved: "rejected" }))).toBe(false);
    expect(match(trip("c", { bookingStatus: "confirmed", driverId: null }))).toBe(false);
    expect(match(trip("n", { bookingStatus: "confirmed", driverId: undefined }))).toBe(false);
  });

  it("assigned trips for a later day are not live; on-the-road trips of any day are", () => {
    expect(match(trip("a", { bookingStatus: "assigned", serviceDate: "2026-12-23" }))).toBe(false);
    expect(match(trip("c", { bookingStatus: "confirmed", serviceDate: "2026-12-29" }))).toBe(false);
    expect(match(trip("old", { bookingStatus: "assigned", serviceDate: "2026-12-21" }))).toBe(true);
    expect(match(trip("late", { bookingStatus: "trip-started", serviceDate: "2026-12-21" }))).toBe(true);
    expect(match(trip("e", { bookingStatus: "in-progress", serviceDate: "2026-12-23" }))).toBe(true);
  });
});

describe("getLiveTripsFromDB", () => {
  beforeEach(() => {
    mockFind.mockClear();
    mockRows = [];
  });

  it("uses the business time zone for today (22:00 in Virginia is still the 22nd)", async () => {
    mockRows = [
      trip("today", { bookingStatus: "assigned", serviceDate: "2026-12-22" }),
      trip("tomorrow", { bookingStatus: "assigned", serviceDate: "2026-12-23" }),
    ];
    // 03:00 UTC on the 23rd = 22:00 on the 22nd in America/New_York.
    const result = await getLiveTripsFromDB(
      { id: "x", role: "SUPER_ADMIN" } as any,
      Date.parse("2026-12-23T03:00:00Z"),
    );
    expect(result.data.map((r: any) => r._id)).toEqual(["today"]);
    expect(result.meta.total).toBe(1);
  });

  it("returns the QA trip: today, driver assigned, En Route, no GPS, no vehicle", async () => {
    mockRows = [
      trip("qa", { bookingStatus: "in-progress", vehicle: null }),
      trip("pending", { bookingStatus: "pending", isApproved: "pending", driverId: null }),
      trip("done", { bookingStatus: "completed" }),
    ];
    const result = await getLiveTripsFromDB(
      { id: "x", role: "DISPATCHER" } as any,
      Date.parse("2026-12-22T15:00:00Z"),
    );
    expect(result.data.map((r: any) => r._id)).toEqual(["qa"]);
  });
});

describe("route", () => {
  // Read as text: importing the router loads auth/Redis and keeps jest open.
  it("GET /live is registered (Live Trips page permission) before /:id", () => {
    const src = readFileSync(
      resolve(__dirname, "../src/app/modules/booking/booking.route.ts"),
      "utf8",
    );
    const live = src.indexOf('.route("/live")');
    expect(live).toBeGreaterThan(-1);
    expect(live).toBeLessThan(src.indexOf('.route("/:id")'));
    expect(src.slice(live, live + 250)).toContain('checkDispatcherRoute("/live")');
  });
});

describe("QA round 6 #13: rider email on Live Trips", () => {
  it("populates the rider's (and driver's) email", () => {
    const select = (path: string) =>
      String(LIVE_TRIPS_POPULATE.find((p) => p.path === path)?.select ?? "").split(/\s+/);
    expect(select("userId")).toEqual(expect.arrayContaining(["email", "contact"]));
    expect(select("driverId")).toContain("email");
  });
});
