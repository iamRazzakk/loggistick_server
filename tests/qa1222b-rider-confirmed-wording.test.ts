// QA 12/22 E: a trip staff book through Manual Entry is saved Confirmed /
// Assigned, so the rider must not be told "We'll let you know when it's
// confirmed." notify() is globally mocked in tests/setup.ts.
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const STAFF = "64b7f0c2a1b2c3d4e5f6a001";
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
import { NOTIFY_EVENTS, renderTemplate } from "../src/app/modules/notify/notify.catalog";

const notifyMock = jest.requireMock("../src/app/modules/notify") as { notify: jest.Mock };
const events = () => notifyMock.notify.mock.calls.map((c) => c[0]);
const callOf = (key: string) => notifyMock.notify.mock.calls.find((c) => c[0] === key)?.[1];

const staff = { id: STAFF, role: "SUPER_ADMIN" };
const rider = { id: RIDER, role: "USER" };
const trip = (over: any = {}) => ({
  _id: TRIP,
  userId: RIDER,
  serviceDate: "2099-01-01",
  pickupTime: "10:00 AM",
  pickupAddress: "9901 Lori Rd",
  bookingStatus: "confirmed",
  isApproved: "approved",
  ...over,
});

/** The audiences a call reaches (all of the event's when `only` is unset). */
const audiencesOf = (key: string) => {
  const ctx = callOf(key);
  const all = Object.keys(NOTIFY_EVENTS[key].channels);
  return ctx?.only ? all.filter((a) => ctx.only.includes(a)) : all;
};

const riderText = (key: string) => {
  const tpl = NOTIFY_EVENTS[key].templates.rider!;
  const vars = { tripNo: "LOGISS-DB54D5", date: "01/01/2099", time: "10:00 AM", pickup: "9901 Lori Rd" };
  return `${renderTemplate(tpl.title, vars)}: ${renderTemplate(tpl.body, vars)}`;
};

beforeEach(() => notifyMock.notify.mockClear());

describe("rider wording for a trip staff created already confirmed", () => {
  it("Manual Entry (Confirmed): rider gets 'confirmed', staff still get the new-trip notice", async () => {
    await noticeTripsCreated({ trips: [trip()], actor: staff });
    expect(events()).toEqual(["trip.requested", "trip.approved"]);
    // The request ("We'll let you know...") no longer reaches the rider.
    expect(audiencesOf("trip.requested")).not.toContain("rider");
    expect(audiencesOf("trip.requested")).toEqual(expect.arrayContaining(["dispatch"]));
    expect(callOf("trip.requested").actorId).toBe(STAFF);
    // The rider's notice is the confirmed one, on the same channels as before.
    expect(audiencesOf("trip.approved")).toEqual(["rider"]);
    expect(callOf("trip.approved")).toMatchObject({ booking: { _id: TRIP }, actorId: STAFF, channels: ["email", "push"] });

    const text = riderText("trip.approved");
    expect(text).toBe("Trip confirmed: Trip #LOGISS-DB54D5 on 01/01/2099, pickup 10:00 AM is confirmed. Pickup: 9901 Lori Rd.");
    expect(text).not.toMatch(/let you know/i);
  });

  it("Manual Entry with a driver (Assigned): same 'confirmed' wording, driver alert too", async () => {
    await noticeTripsCreated({ trips: [trip({ driverId: DRIVER, bookingStatus: "assigned" })], actor: staff });
    expect(events()).toEqual(["trip.requested", "trip.approved", "trip.driver_assigned"]);
    expect(audiencesOf("trip.approved")).toEqual(["rider"]);
  });

  it("a rider's own request (pending) keeps 'We'll let you know when it's confirmed.'", async () => {
    await noticeTripsCreated({ trips: [trip({ isApproved: "pending", bookingStatus: "pending" })], actor: rider });
    expect(events()).toEqual(["trip.requested", "trip.pending_review"]);
    expect(callOf("trip.requested").only).toBeUndefined();
    expect(riderText("trip.requested")).toMatch(/let you know when it's confirmed/);
  });
});
