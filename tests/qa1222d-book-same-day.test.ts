// QA 12/22 round 5 #16: a same-day trip staff create already Confirmed tells
// the rider only "is confirmed", never also "We received your same-day
// request... Dispatch is on it." notify() is globally mocked in tests/setup.ts.
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const STAFF = "64b7f0c2a1b2c3d4e5f6a001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const TRIP = "64b7f0c2a1b2c3d4e5db54d5";

const chain = (result: unknown) => {
  const q: any = {};
  for (const k of ["select", "sort", "populate"]) q[k] = () => q;
  q.lean = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: { find: jest.fn(() => chain([])), findById: jest.fn(() => chain(null)) },
}));
jest.mock("../src/app/modules/user/user.model", () => ({
  User: { findById: jest.fn(() => chain({ firstName: "Dana", lastName: "Staff" })) },
}));

import { noticeTripsCreated } from "../src/app/modules/booking/booking.notify";
import { NOTIFY_EVENTS } from "../src/app/modules/notify/notify.catalog";

const notifyMock = jest.requireMock("../src/app/modules/notify") as { notify: jest.Mock };
const callsOf = (key: string) => notifyMock.notify.mock.calls.filter((c) => c[0] === key).map((c) => c[1]);
const reachesRider = (key: string, ctx: any) =>
  Boolean(NOTIFY_EVENTS[key].channels.rider) && (!ctx.only || ctx.only.includes("rider"));
/** Every event whose rider template the rider receives. */
const riderEvents = () =>
  notifyMock.notify.mock.calls.filter(([key, ctx]) => reachesRider(key, ctx)).map((c) => c[0]);

// Today in the business time zone, pickup late tonight: inside the
// same-day window (sameDayHours 24 by default).
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const trip = (over: any = {}) => ({
  _id: TRIP,
  userId: RIDER,
  serviceDate: today,
  pickupTime: "11:59 PM",
  pickupAddress: "9901 Lori Rd",
  bookingStatus: "confirmed",
  isApproved: "approved",
  ...over,
});

beforeEach(() => notifyMock.notify.mockClear());

describe("same-day trip created by staff", () => {
  it("Confirmed: rider gets only 'is confirmed'; staff still get the same-day alert", async () => {
    await noticeTripsCreated({ trips: [trip()], actor: { id: STAFF, role: "SUPER_ADMIN" } });
    const sameDay = callsOf("trip.same_day_requested");
    expect(sameDay).toHaveLength(1);
    expect(sameDay[0].only).toEqual(["dispatch", "admin"]);
    expect(riderEvents()).toEqual(["trip.approved"]);
  });

  it("Assigned at creation: same rule", async () => {
    await noticeTripsCreated({
      trips: [trip({ driverId: DRIVER, bookingStatus: "assigned" })],
      actor: { id: STAFF, role: "SUPER_ADMIN" },
    });
    // Rider: "is confirmed" + the driver-assigned notice; no same-day "received".
    expect(riderEvents()).toEqual(["trip.approved", "trip.driver_assigned"]);
  });

  it("a same-day request still waiting for approval keeps the rider's 'received' notice", async () => {
    await noticeTripsCreated({
      trips: [trip({ isApproved: "pending", bookingStatus: "pending" })],
      actor: { id: RIDER, role: "USER" },
    });
    const [sameDay] = callsOf("trip.same_day_requested");
    expect(sameDay).toBeDefined();
    expect(sameDay.only).toBeUndefined();
    expect(riderEvents()).toContain("trip.same_day_requested");
  });
});
