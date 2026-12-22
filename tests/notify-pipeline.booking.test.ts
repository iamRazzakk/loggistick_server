// HLD 2026-12-22 §3B, booking side: one notice per person and change.
// notify() (globally mocked in tests/setup.ts) sends the notice for every
// trip event in the catalog; the older emitBookingStatus path only sends the
// live booking:status refresh to those people.

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const OLD_DRIVER = "64b7f0c2a1b2c3d4e5f60004";
const STAFF = "64b7f0c2a1b2c3d4e5f6a001";
const TRIP = "64b7f0c2a1b2c3d4e5f6b001";

const mockChain = (result: unknown) => {
  const q: any = {};
  for (const k of ["select", "sort", "populate"]) q[k] = () => q;
  q.lean = async () => result;
  return q;
};
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: { find: jest.fn(() => mockChain([])), findById: jest.fn(() => mockChain(null)) },
}));
jest.mock("../src/app/modules/user", () => ({
  User: { findById: jest.fn(() => mockChain({ firstName: "Dana", lastName: "Staff" })) },
}));
const mockSendNotifications = jest.fn(async (..._a: any[]) => ({}));
const mockSendPush = jest.fn(async (..._a: any[]) => undefined);
const mockEmit = jest.fn();
jest.mock("../src/helpers/notificationsHelper", () => ({
  sendNotifications: (...a: any[]) => mockSendNotifications(...a),
  sendPushNotification: (...a: any[]) => mockSendPush(...a),
  emitToUsers: (...a: any[]) => mockEmit(...a),
}));

import {
  coveredByNotify,
  driverAssignedKey,
  noticeDriverAssigned,
  noticeTripsCreated,
  noticeTripUpdated,
} from "../src/app/modules/booking/booking.notify";
import { BOOKING_STATUS_EVENT, emitBookingStatus } from "../src/app/modules/booking/booking.events";
import { notifyDriverRemoved } from "../src/app/modules/booking/booking.assignNotify";

const notifyMock = jest.requireMock("../src/app/modules/notify").notify as jest.Mock;
const events = () => notifyMock.mock.calls.map((c) => c[0]);
const callOf = (key: string) => notifyMock.mock.calls.find((c) => c[0] === key)?.[1];
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
};

const staff = { id: STAFF, role: "SUPER_ADMIN" };
const rider = { id: RIDER, role: "USER" };
const driver = { id: DRIVER, role: "DRIVER" };
const trip = (over: any = {}) => ({
  _id: TRIP,
  userId: RIDER,
  driverId: DRIVER,
  serviceDate: "2099-01-01",
  pickupTime: "10:00 AM",
  pickupAddress: "1 Main St",
  bookingStatus: "assigned",
  isApproved: "approved",
  assignSeq: 1,
  ...over,
});

describe("who notify() already tells (coveredByNotify)", () => {
  it.each([
    ["assigning a driver", trip({ driverId: null, bookingStatus: "confirmed", assignSeq: 0 }), trip(), staff, ["driver", "rider"]],
    ["approving", trip({ driverId: null, isApproved: "pending", bookingStatus: "pending" }), trip({ driverId: null, bookingStatus: "confirmed" }), staff, ["rider"]],
    ["staff cancel", trip(), trip({ bookingStatus: "cancelled" }), staff, ["driver", "rider"]],
    ["rider cancel", trip(), trip({ bookingStatus: "cancelled" }), rider, ["driver", "rider"]],
    ["driver on the way", trip(), trip({ bookingStatus: "in-progress" }), driver, ["rider"]],
    ["pickup time changed", trip(), trip({ pickupTime: "11:00 AM" }), staff, ["driver", "rider"]],
    ["unassigned", trip(), trip({ driverId: null, bookingStatus: "confirmed", assignSeq: 2 }), staff, ["rider"]],
    // Not in the catalog: the older notice stays, so nothing goes silent.
    ["picked up", trip({ bookingStatus: "confirmed" }), trip({ bookingStatus: "trip-started" }), driver, []],
    ["trip completed", trip({ bookingStatus: "trip-started" }), trip({ bookingStatus: "trip-completed" }), driver, []],
    ["only a note changed", trip(), trip({ notes: "gate code 12" }), staff, []],
  ])("%s", (_label, before, after, actor, expected) => {
    expect(coveredByNotify({ before, after, actor }).sort()).toEqual(expected);
  });

  it("driver arrival (confirmed by the driver) is the rider's 'arrived' notice", () => {
    expect(coveredByNotify({ before: trip({ bookingStatus: "in-progress" }), after: trip({ bookingStatus: "confirmed" }), actor: driver, isDriverArrival: true })).toEqual(["rider"]);
  });
});

describe("emitBookingStatus: covered people get only the live refresh", () => {
  beforeEach(() => {
    mockSendNotifications.mockClear();
    mockSendPush.mockClear();
    mockEmit.mockClear();
  });

  it("assignment: socket to both, no older bell row or push (notify() sends the one alert)", async () => {
    await emitBookingStatus(trip(), { rider: { title: "Driver assigned", body: "x" }, driver: { title: "New trip", body: "y" } }, STAFF, {
      coveredByNotify: ["rider", "driver"],
    });
    expect(mockEmit.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [RIDER, BOOKING_STATUS_EVENT],
      [DRIVER, BOOKING_STATUS_EVENT],
    ]);
    expect(mockSendNotifications).not.toHaveBeenCalled();
    expect(mockSendPush).not.toHaveBeenCalled();
  });

  it("a change notify() covers for the rider only: the driver keeps the older notice", async () => {
    await emitBookingStatus(trip({ bookingStatus: "in-progress" }), undefined, STAFF, { coveredByNotify: ["rider"] });
    expect(mockSendNotifications.mock.calls.map((c) => String(c[0].receiver))).toEqual([DRIVER]);
    expect(mockSendPush.mock.calls.map((c) => c[0].userIds)).toEqual([DRIVER]);
  });

  it("no options (payment, uncovered status): unchanged older behaviour", async () => {
    await emitBookingStatus(trip({ bookingStatus: "trip-started" }), undefined, STAFF);
    expect(mockSendPush.mock.calls.map((c) => c[0].userIds).sort()).toEqual([DRIVER, RIDER].sort());
  });

  it("removed driver: live event only (the notice is notify('trip.driver_removed'))", async () => {
    await notifyDriverRemoved(trip({ driverId: DRIVER }), OLD_DRIVER, STAFF, { riderName: "Ann", tripNo: "LOGISS-B001", date: "01/01/2099", time: "10:00 AM" } as any);
    expect(mockEmit).toHaveBeenCalledWith(OLD_DRIVER, BOOKING_STATUS_EVENT, expect.objectContaining({ driverRemoved: true, actorId: STAFF }));
    expect(mockSendNotifications).not.toHaveBeenCalled();
    expect(mockSendPush).not.toHaveBeenCalled();
  });
});

describe("driver assigned: one alert per assignment", () => {
  it("dedupe key carries the assignment number (assignSeq, 0 when missing)", () => {
    expect(driverAssignedKey(trip({ assignSeq: 4 }))).toBe(`trip.driver_assigned:${TRIP}:${DRIVER}:4`);
    expect(driverAssignedKey(trip({ assignSeq: undefined }))).toBe(`trip.driver_assigned:${TRIP}:${DRIVER}:0`);
  });

  it("one assignment fired by two callers uses the same key (second is dropped by notify's unique key)", async () => {
    await noticeDriverAssigned(trip(), staff);
    await noticeDriverAssigned(trip(), staff);
    const keys = notifyMock.mock.calls.filter((c) => c[0] === "trip.driver_assigned").map((c) => c[1].dedupeKey);
    expect(keys).toEqual([driverAssignedKey(trip()), driverAssignedKey(trip())]);
  });

  it("reassign back to the same driver is a new key", async () => {
    await noticeDriverAssigned(trip({ assignSeq: 1 }), staff);
    await noticeDriverAssigned(trip({ assignSeq: 3 }), staff);
    const keys = notifyMock.mock.calls.filter((c) => c[0] === "trip.driver_assigned").map((c) => c[1].dedupeKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("reassignment: rider and staff get one 'assigned' notice, the removed driver still hears", async () => {
    await noticeTripUpdated({ before: trip({ driverId: OLD_DRIVER, assignSeq: 1 }), after: trip({ assignSeq: 2 }), actor: staff });
    await settle();
    expect(events()).toEqual(["trip.driver_removed", "trip.driver_assigned"]);
    expect(callOf("trip.driver_removed")).toMatchObject({ only: ["driver"], booking: { driverId: OLD_DRIVER } });
    expect(callOf("trip.driver_assigned").only).toBeUndefined();
  });

  it("unassign (no new driver): the removed-driver notice goes to everyone it lists", async () => {
    await noticeTripUpdated({ before: trip(), after: trip({ driverId: null, bookingStatus: "confirmed", assignSeq: 2 }), actor: staff });
    await settle();
    expect(events()).toEqual(["trip.driver_removed"]);
    expect(callOf("trip.driver_removed").only).toBeUndefined();
    expect(callOf("trip.driver_removed").dedupeKey).toBe(`trip.driver_removed:${TRIP}:${DRIVER}:2`);
  });
});

describe("booking created: one app / dashboard notice per person", () => {
  it("rider request waiting for approval: 'pending review' is the notice, the request adds only email", async () => {
    await noticeTripsCreated({ trips: [trip({ driverId: undefined, isApproved: "pending", bookingStatus: "pending" })], actor: rider });
    await settle();
    expect(events()).toEqual(["trip.requested", "trip.pending_review"]);
    expect(callOf("trip.requested").channels).toEqual(["email"]);
    expect(callOf("trip.pending_review").channels).toBeUndefined();
    // The rider did it: told (not excluded), but marked as who did it.
    expect(callOf("trip.pending_review")).toMatchObject({ excludeUserIds: [], causedBy: RIDER });
  });

  it("round trip booked by staff: the round-trip notice is the one, the rider's 'confirmed' adds only email", async () => {
    await noticeTripsCreated({
      trips: [trip({ driverId: undefined, legRole: "outbound", reservationId: "R1" })],
      actor: staff,
      roundTrip: true,
    });
    await settle();
    // QA 12/22 E: already confirmed, so no "we'll let you know" request email.
    expect(callOf("trip.requested")).toBeUndefined();
    expect(callOf("trip.approved")).toMatchObject({ only: ["rider"], channels: ["email"] });
    expect(callOf("trip.round_trip_confirmed").channels).toBeUndefined();
    expect(callOf("trip.round_trip_confirmed").actorId).toBe(STAFF);
  });

  it("booked with a driver: the driver alert comes from notify() with the assignment key", async () => {
    await noticeTripsCreated({ trips: [trip({ assignSeq: 1 })], actor: staff });
    await settle();
    expect(events()).toEqual(["trip.requested", "trip.approved", "trip.driver_assigned"]);
    expect(callOf("trip.driver_assigned").dedupeKey).toBe(driverAssignedKey(trip({ assignSeq: 1 })));
  });
});
