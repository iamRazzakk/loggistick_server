// QA-14: booking / trip events reach notify() (globally mocked in tests/setup.ts).

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const OLD_DRIVER = "64b7f0c2a1b2c3d4e5f60004";
const STAFF = "64b7f0c2a1b2c3d4e5f6a001";
const TRIP = "64b7f0c2a1b2c3d4e5f6b001";
const RETURN_LEG = "64b7f0c2a1b2c3d4e5f6b002";
const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";

const chain = (result: unknown) => {
  const q: any = {};
  for (const k of ["select", "sort", "populate"]) q[k] = () => q;
  q.lean = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};

let otherTrips: any[] = [];
let tripById: Record<string, any> = {};
let usedTrips = 0;
jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: jest.fn(() => chain(otherTrips)),
    findById: jest.fn((id: string) => chain(tripById[String(id)] ?? null)),
    countDocuments: jest.fn(async () => usedTrips),
  },
}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: { findById: jest.fn(() => chain({ firstName: "Dana", lastName: "Staff" })) },
}));
// Settings without a DB: defaults (sameDayHours 24).
jest.mock("../../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => chain(null) },
}));

const county = {
  _id: COUNTY_ID,
  name: "Chesterfield",
  isActive: true,
  geofences: [],
  eligibility: { dailyTripLimit: 1 },
  programRules: {},
};
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: {
    findOne: jest.fn(() => ({ sort: () => ({ lean: async () => county }), lean: async () => county })),
    exists: jest.fn(async () => ({ _id: COUNTY_ID })),
  },
}));
jest.mock("../../src/app/modules/booking/pricing/routeLine", () => ({
  getDrivingRouteLine: jest.fn(async (points: [number, number][]) => points),
}));

import {
  checkDriverApproaching,
  noticeBookingBlocked,
  noticeDriverAssigned,
  noticeTripsCreated,
  noticeTripUpdated,
  noticeWillCallRequested,
  recordInvalidDriverStep,
} from "../../src/app/modules/booking/booking.notify";
import { businessTimeZone } from "../../src/util/businessTime";
import { assertContractRulesBeforePrice } from "../../src/app/modules/booking/booking.contractRules";

const notifyMock = jest.requireMock("../../src/app/modules/notify") as {
  notify: jest.Mock;
  scheduleTripTimers: jest.Mock;
  scheduleWillCallLimit: jest.Mock;
};
const events = () => notifyMock.notify.mock.calls.map((c) => c[0]);
const callOf = (key: string) => notifyMock.notify.mock.calls.find((c) => c[0] === key)?.[1];

const staff = { id: STAFF, role: "SUPER_ADMIN" };
const rider = { id: RIDER, role: "USER" };
const driver = { id: DRIVER, role: "DRIVER" };

const trip = (over: any = {}) => ({
  _id: TRIP,
  userId: RIDER,
  driverId: DRIVER,
  countyId: COUNTY_ID,
  serviceDate: "2099-01-01",
  pickupTime: "10:00 AM",
  pickupAddress: "1 Main St",
  bookingStatus: "assigned",
  isApproved: "approved",
  ...over,
});

beforeEach(() => {
  otherTrips = [];
  tripById = {};
  usedTrips = 0;
});

describe("created", () => {
  it("rider request: requested + pending review, rider not excluded, timers", async () => {
    await noticeTripsCreated({ trips: [trip({ driverId: undefined, isApproved: "pending", bookingStatus: "pending" })], actor: rider });
    expect(events()).toEqual(["trip.requested", "trip.pending_review"]);
    expect(callOf("trip.requested")).toMatchObject({ booking: { _id: TRIP }, excludeUserIds: [] });
    expect(callOf("trip.requested").actorId).toBeUndefined();
    expect(notifyMock.scheduleTripTimers).toHaveBeenCalledTimes(1);
  });

  it("staff with a driver: driver assigned too (rider hears about it), actor excluded", async () => {
    await noticeTripsCreated({ trips: [trip()], actor: staff });
    // QA 12/22 E: booked already confirmed, so the rider gets "confirmed".
    expect(events()).toEqual(["trip.requested", "trip.approved", "trip.driver_assigned"]);
    expect(callOf("trip.requested").actorId).toBe(STAFF);
    expect(callOf("trip.driver_assigned")).toMatchObject({ actorId: STAFF, dedupeKey: `trip.driver_assigned:${TRIP}:${DRIVER}:0` });
  });

  it("same-day pickup (within 24 h) vs far ahead", async () => {
    // Pickup 2 h from now, written in the business time zone.
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: businessTimeZone(),
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      })
        .formatToParts(new Date(Date.now() + 2 * 3600_000))
        .map((p) => [p.type, p.value]),
    );
    await noticeTripsCreated({
      trips: [trip({ serviceDate: `${parts.year}-${parts.month}-${parts.day}`, pickupTime: `${parts.hour}:${parts.minute}`, driverId: undefined })],
      actor: staff,
    });
    expect(events()).toEqual(["trip.requested", "trip.approved", "trip.same_day_requested"]);
    notifyMock.notify.mockClear();
    await noticeTripsCreated({ trips: [trip({ driverId: undefined })], actor: staff });
    expect(events()).toEqual(["trip.requested", "trip.approved"]);
  });

  it("round trip: one confirmation per reservation, Will Call details", async () => {
    await noticeTripsCreated({
      trips: [
        trip({ driverId: undefined, legRole: "outbound", reservationId: "R1" }),
        trip({ _id: RETURN_LEG, driverId: undefined, legRole: "return", willCall: true, reservationId: "R1" }),
      ],
      actor: staff,
      roundTrip: true,
    });
    expect(events().filter((e) => e === "trip.round_trip_confirmed")).toHaveLength(1);
    expect(callOf("trip.round_trip_confirmed")).toMatchObject({ dedupeKey: "trip.round_trip_confirmed:R1" });
    expect(callOf("trip.round_trip_confirmed").vars.details).toMatch(/Will Call/);
    expect(notifyMock.scheduleTripTimers).toHaveBeenCalledTimes(2);
  });

  it("recurring: one series notice with count, no per-trip request", async () => {
    await noticeTripsCreated({
      trips: [trip({ driverId: undefined, recurringBatchId: "B1" }), trip({ _id: RETURN_LEG, driverId: undefined, recurringBatchId: "B1" })],
      actor: staff,
      recurring: true,
    });
    expect(events()).toEqual(["trip.series_confirmed"]);
    expect(callOf("trip.series_confirmed")).toMatchObject({ vars: { count: 2 }, dedupeKey: "trip.series_confirmed:B1" });
  });

  it("rule override saved at creation", async () => {
    await noticeTripsCreated({ trips: [trip({ driverId: undefined, ruleOverrides: [{ reason: "ok" }] })], actor: staff, overrideReason: "Doctor's order" });
    expect(callOf("trip.rule_override")).toMatchObject({ actorId: STAFF, vars: { name: "Dana Staff", reason: "Doctor's order" } });
  });
});

describe("schedule conflict (N-37)", () => {
  it("another open trip of the driver within 60 min", async () => {
    otherTrips = [{ _id: "x", pickupTime: "10:30 AM" }];
    await noticeDriverAssigned(trip(), staff);
    expect(events()).toEqual(["trip.driver_assigned", "trip.schedule_conflict"]);
    expect(callOf("trip.schedule_conflict").vars.details).toContain("10:30 AM");
  });
  it("no conflict 2 hours apart", async () => {
    otherTrips = [{ _id: "x", pickupTime: "12:30 PM" }];
    await noticeDriverAssigned(trip(), staff);
    expect(events()).toEqual(["trip.driver_assigned"]);
  });
});

describe("updated", () => {
  it("approved / rejected with reason", async () => {
    await noticeTripUpdated({ before: trip({ isApproved: "pending" }), after: trip({ isApproved: "rejected" }), actor: staff, payload: { reason: "Not eligible" } });
    expect(callOf("trip.rejected")).toMatchObject({ actorId: STAFF, vars: { reason: "Not eligible" } });
    notifyMock.notify.mockClear();
    await noticeTripUpdated({ before: trip({ isApproved: "pending" }), after: trip({ isApproved: "approved" }), actor: staff });
    expect(events()).toContain("trip.approved");
  });

  // QA 2026-12-18: the dashboard cancels with { isApproved: "rejected",
  // bookingStatus: "cancelled" }, which also sent "Trip rejected".
  it("staff cancel of an approved trip sends the cancel notice only", async () => {
    await noticeTripUpdated({
      before: trip({ isApproved: "approved", bookingStatus: "confirmed" }),
      after: trip({ isApproved: "rejected", bookingStatus: "cancelled" }),
      actor: staff,
      payload: { cancellationReason: "Weather" },
    });
    expect(events()).toContain("trip.cancelled_by_staff");
    expect(events()).not.toContain("trip.rejected");
  });

  it("declining a pending trip sends the rejection only", async () => {
    await noticeTripUpdated({
      before: trip({ isApproved: "pending", bookingStatus: "pending" }),
      after: trip({ isApproved: "rejected", bookingStatus: "cancelled" }),
      actor: staff,
      payload: { cancellationReason: "Not eligible" },
    });
    expect(events()).toContain("trip.rejected");
    expect(events()).not.toContain("trip.cancelled_by_staff");
    expect(events()).not.toContain("trip.cancelled_by_rider");
  });

  it("rider cancel keeps the rider; staff cancel excludes staff", async () => {
    await noticeTripUpdated({ before: trip(), after: trip({ bookingStatus: "cancelled" }), actor: rider });
    expect(callOf("trip.cancelled_by_rider")).toMatchObject({ excludeUserIds: [] });
    expect(callOf("trip.cancelled_by_rider").actorId).toBeUndefined();
    notifyMock.notify.mockClear();
    await noticeTripUpdated({ before: trip(), after: trip({ bookingStatus: "cancelled" }), actor: staff, payload: { cancellationReason: "Weather" } });
    expect(callOf("trip.cancelled_by_staff")).toMatchObject({ actorId: STAFF, vars: { reason: "Weather" } });
  });

  it("date / time change says what changed; nothing when nothing changed", async () => {
    await noticeTripUpdated({ before: trip(), after: trip({ pickupTime: "11:00 AM" }), actor: staff });
    expect(callOf("trip.changed").vars.changes).toBe("pickup time 10:00 AM → 11:00 AM");
    expect(notifyMock.scheduleTripTimers).toHaveBeenCalled();
    notifyMock.notify.mockClear();
    notifyMock.scheduleTripTimers.mockClear();
    await noticeTripUpdated({ before: trip(), after: trip(), actor: staff });
    expect(events()).toEqual([]);
    expect(notifyMock.scheduleTripTimers).not.toHaveBeenCalled();
  });

  it("reassignment: removed (named after the old driver) + assigned", async () => {
    await noticeTripUpdated({ before: trip({ driverId: OLD_DRIVER }), after: trip(), actor: staff });
    expect(callOf("trip.driver_removed").booking.driverId).toBe(OLD_DRIVER);
    expect(callOf("trip.driver_assigned").booking.driverId).toBe(DRIVER);
  });

  it("live steps: en route, arrived, no-show, completed -> rating", async () => {
    await noticeTripUpdated({ before: trip(), after: trip({ bookingStatus: "in-progress" }), actor: driver });
    await noticeTripUpdated({ before: trip({ bookingStatus: "in-progress" }), after: trip({ bookingStatus: "confirmed" }), actor: driver, isDriverArrival: true });
    await noticeTripUpdated({ before: trip({ bookingStatus: "confirmed" }), after: trip({ bookingStatus: "no-show", noShowReason: "Not there" }), actor: driver, isNoShow: true });
    await noticeTripUpdated({ before: trip({ bookingStatus: "trip-completed" }), after: trip({ bookingStatus: "completed" }), actor: rider });
    expect(events()).toEqual(["trip.driver_en_route", "trip.driver_arrived", "trip.no_show", "trip.rating_request"]);
    expect(callOf("trip.no_show").vars.reason).toBe("Not there");
    expect(callOf("trip.rating_request")).toMatchObject({ excludeUserIds: [] });
  });

  it("GPS review flag and rule override on edit", async () => {
    await noticeTripUpdated({ before: trip(), after: trip(), actor: driver, gpsFlags: ["Arrived marked without GPS"], overridden: true, overrideReason: "ok" });
    expect(callOf("trip.gps_issue")).toMatchObject({ vars: { details: "Arrived marked without GPS" } });
    expect(callOf("trip.rule_override")).toBeDefined();
  });

  it("Will Call: outbound done -> pending; activation -> activated (no trip.changed)", async () => {
    tripById[RETURN_LEG] = trip({ _id: RETURN_LEG, willCall: true, willCallStatus: "awaiting", driverId: undefined });
    await noticeTripUpdated({
      before: trip({ bookingStatus: "trip-started", legRole: "outbound", linkedLegId: RETURN_LEG }),
      after: trip({ bookingStatus: "trip-completed", legRole: "outbound", linkedLegId: RETURN_LEG }),
      actor: driver,
    });
    expect(callOf("trip.will_call_pending").booking._id).toBe(RETURN_LEG);
    notifyMock.notify.mockClear();
    await noticeTripUpdated({
      before: trip({ willCall: true, willCallStatus: "requested", pickupTime: "WILL CALL", driverId: undefined }),
      after: trip({ willCall: true, willCallStatus: "activated", pickupTime: "3:00 PM", driverId: undefined }),
      actor: staff,
    });
    expect(events()).toEqual(["trip.will_call_activated"]);
  });

  it("Will Call requested + limit timer", async () => {
    const at = new Date();
    await noticeWillCallRequested(trip({ willCall: true }), rider, at);
    expect(callOf("trip.will_call_requested")).toMatchObject({ excludeUserIds: [] });
    expect(notifyMock.scheduleWillCallLimit).toHaveBeenCalledWith(expect.objectContaining({ _id: TRIP }), at);
  });
});

describe("blocked attempts", () => {
  it("eligibility conflict per rider + day, limit reached", async () => {
    await noticeBookingBlocked({ riderId: RIDER, countyId: COUNTY_ID, fundingSource: "Chesterfield", serviceDate: "2099-01-01", actor: rider, eligibility: "Not on list", limits: ["daily"] });
    expect(callOf("trip.eligibility_conflict")).toMatchObject({ riderId: RIDER, countyId: COUNTY_ID, vars: { reason: "Not on list" }, dedupeKey: `trip.eligibility_conflict:${RIDER}:2099-01-01` });
    expect(callOf("trip.limit_reached")).toMatchObject({ vars: { reason: "daily", fundingSource: "Chesterfield" } });
  });

  it("the rule check reports a daily limit refusal through onBlocked (refusal unchanged)", async () => {
    usedTrips = 1;
    const onBlocked = jest.fn();
    await expect(
      assertContractRulesBeforePrice({ pickup: [-77.59, 37.42], dropoff: [-77.6, 37.43], countyId: COUNTY_ID, userId: RIDER, serviceDate: "2099-01-01", onBlocked }),
    ).rejects.toThrow(/Daily trip limit/);
    expect(onBlocked).toHaveBeenCalledWith(expect.objectContaining({ limits: ["daily"], fundingSource: "Chesterfield" }));
  });
});

describe("driver approaching (N-42)", () => {
  it("in-progress within a mile: once per trip", async () => {
    tripById[TRIP] = trip({ bookingStatus: "in-progress", pickupLocation: [-77.59, 37.42] });
    await checkDriverApproaching(TRIP, 37.425, -77.59);
    await checkDriverApproaching(TRIP, 37.421, -77.59);
    expect(events()).toEqual(["trip.driver_approaching"]);
    expect(callOf("trip.driver_approaching")).toMatchObject({ vars: { minutes: 5 } });
  });
  it("far away or not on the way: nothing", async () => {
    const OTHER = "64b7f0c2a1b2c3d4e5f6b009";
    tripById[OTHER] = trip({ _id: OTHER, bookingStatus: "in-progress", pickupLocation: [-77.59, 37.42] });
    await checkDriverApproaching(OTHER, 37.6, -77.59);
    tripById[OTHER] = trip({ _id: OTHER, bookingStatus: "assigned", pickupLocation: [-77.59, 37.42] });
    await checkDriverApproaching(OTHER, 37.42, -77.59);
    expect(events()).toEqual([]);
  });
});

describe("invalid driver steps (N-52)", () => {
  const flush = () => new Promise((r) => setImmediate(r));
  it("3rd refusal within 10 minutes tells dispatch once", async () => {
    const t0 = 1_800_000_000_000;
    recordInvalidDriverStep(trip(), DRIVER, "bad step", t0);
    recordInvalidDriverStep(trip(), DRIVER, "bad step", t0 + 1000);
    await flush();
    expect(events()).toEqual([]);
    recordInvalidDriverStep(trip(), DRIVER, "bad step", t0 + 2000);
    recordInvalidDriverStep(trip(), DRIVER, "bad step", t0 + 3000);
    for (let i = 0; i < 5; i += 1) await flush();
    expect(events()).toEqual(["trip.invalid_transition"]);
    expect(callOf("trip.invalid_transition")).toMatchObject({ vars: { count: 3, details: "bad step", driverName: "Dana Staff" } });
  });
  it("spread over more than 10 minutes: nothing", async () => {
    const t0 = 1_900_000_000_000;
    const other = trip({ _id: "64b7f0c2a1b2c3d4e5f6b010" });
    recordInvalidDriverStep(other, DRIVER, "x", t0);
    recordInvalidDriverStep(other, DRIVER, "x", t0 + 11 * 60_000);
    recordInvalidDriverStep(other, DRIVER, "x", t0 + 22 * 60_000);
    for (let i = 0; i < 5; i += 1) await flush();
    expect(events()).toEqual([]);
  });
});
