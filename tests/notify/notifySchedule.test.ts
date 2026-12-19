// QA-14 timers: when trip reminders / alerts are planned, and that a job for a
// changed or cancelled trip sends nothing.
const TRIP = "64b0000000000000000000aa";
let mockTrip: any = null;
jest.mock("../../src/app/modules/booking", () => ({
  Booking: { findById: () => ({ select: () => ({ lean: async () => mockTrip }) }) },
}));
const mockNotify = jest.fn(async (event: string, _ctx?: any) => ({ event, queued: 1, skipped: 0 }));
jest.mock("../../src/app/modules/notify/notify.service", () => ({ notify: (e: string, c: any) => mockNotify(e, c) }));
let mockAcked = false;
const mockUpdateMany = jest.fn(async (..._a: any[]) => ({ modifiedCount: 1 }));
jest.mock("../../src/app/modules/notification", () => ({
  Notification: {
    exists: async () => (mockAcked ? { _id: "n" } : null),
    updateMany: (...args: any[]) => mockUpdateMany(...args),
  },
}));
jest.mock("../../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => ({ lean: async () => null }) },
}));

import {
  clockMinutes,
  pickupInstant,
  scheduleTripTimers,
  scheduleWillCallLimit,
  tripRev,
} from "../../src/app/modules/notify/notify.scheduler";
import { processEscalation, processTripTimer, processWillCallLimit } from "../../src/app/modules/notify/notify.jobs";
const queue = jest.requireMock("../../src/queue/notifySchedule.queue").notifyScheduleQueue;

beforeEach(() => {
  jest.clearAllMocks();
  mockAcked = false;
});

describe("clock and pickup time", () => {
  it.each([
    ["10:30 AM", 630],
    ["12:05 am", 5],
    ["12:00 PM", 720],
    ["2:06 PM", 846],
    ["22:15", 1335],
    ["13:00 PM", null],
    ["nope", null],
  ])("%s -> %s", (raw, expected) => expect(clockMinutes(raw)).toBe(expected));

  it("pickup instant is read in the business time zone (New York)", () => {
    expect(new Date(pickupInstant("2026-07-01", "10:00 AM")!).toISOString()).toBe("2026-07-01T14:00:00.000Z");
    expect(new Date(pickupInstant("2026-12-24", "10:00 AM")!).toISOString()).toBe("2026-12-24T15:00:00.000Z");
  });
});

describe("scheduleTripTimers", () => {
  const future = { _id: TRIP, serviceDate: "2099-01-02", pickupTime: "10:00 AM", bookingStatus: "pending" };

  it("plans all five timers with ids that BullMQ accepts (no ':')", async () => {
    expect(await scheduleTripTimers(future)).toBe(5);
    const ids = queue.add.mock.calls.map((c: any[]) => c[2].jobId);
    expect(ids).toEqual(
      ["reminder_day", "reminder_hour", "unassigned", "late", "missed"].map((k) => `trip_${k}_${TRIP}_2099-01-02T1000AM`),
    );
    for (const id of ids) expect(id).not.toContain(":");
    const pickup = pickupInstant("2099-01-02", "10:00 AM")!;
    const delay = (i: number) => queue.add.mock.calls[i][2].delay;
    const now = Date.now();
    expect(Math.abs(now + delay(0) - (pickup - 24 * 3600_000))).toBeLessThan(5000);
    expect(Math.abs(now + delay(3) - (pickup + 10 * 60_000))).toBeLessThan(5000);
  });

  it("nothing for a past or cancelled trip, or one without a time", async () => {
    expect(await scheduleTripTimers({ ...future, serviceDate: "2020-01-01" })).toBe(0);
    expect(await scheduleTripTimers({ ...future, bookingStatus: "cancelled" })).toBe(0);
    expect(await scheduleTripTimers({ ...future, pickupTime: "" })).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("Will Call limit fires at 80 % of the default 60 minutes", async () => {
    await scheduleWillCallLimit({ _id: TRIP }, new Date("2026-12-24T15:00:00Z"));
    expect(queue.add.mock.calls[0][2].delay).toBe(48 * 60_000);
  });
});

describe("trip timer jobs re-check the trip", () => {
  const base = { _id: TRIP, serviceDate: "2099-01-02", pickupTime: "10:00 AM", bookingStatus: "pending", driverId: null };
  const rev = tripRev(base);

  it("sends the reminder when the trip is unchanged", async () => {
    mockTrip = { ...base };
    await processTripTimer({ kind: "reminder_day", bookingId: TRIP, rev });
    expect(mockNotify).toHaveBeenCalledWith("trip.reminder_day_before", expect.objectContaining({ only: ["rider"] }));
  });

  it("stale when the time changed, the trip is gone or was rejected", async () => {
    mockTrip = { ...base, pickupTime: "11:00 AM" };
    expect(await processTripTimer({ kind: "reminder_day", bookingId: TRIP, rev })).toBe("stale");
    mockTrip = null;
    expect(await processTripTimer({ kind: "reminder_day", bookingId: TRIP, rev })).toBe("stale");
    mockTrip = { ...base, isApproved: "rejected" };
    expect(await processTripTimer({ kind: "reminder_day", bookingId: TRIP, rev })).toBe("stale");
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("no-driver alert only without a driver; late only before arrival; missed only while open", async () => {
    mockTrip = { ...base, driverId: "d1", bookingStatus: "assigned" };
    expect(await processTripTimer({ kind: "unassigned", bookingId: TRIP, rev })).toBe("skip");
    await processTripTimer({ kind: "late", bookingId: TRIP, rev });
    expect(mockNotify).toHaveBeenLastCalledWith("trip.driver_late", expect.anything());
    mockTrip = { ...base, driverId: "d1", bookingStatus: "confirmed" };
    expect(await processTripTimer({ kind: "late", bookingId: TRIP, rev })).toBe("skip");
    mockTrip = { ...base, driverId: "d1", bookingStatus: "trip-started" };
    expect(await processTripTimer({ kind: "missed", bookingId: TRIP, rev })).toBe("skip");
    mockTrip = { ...base, bookingStatus: "cancelled" };
    expect(await processTripTimer({ kind: "reminder_hour", bookingId: TRIP, rev })).toBe("skip");
  });

  it("Will Call limit: skipped once a driver is assigned", async () => {
    mockTrip = { ...base, driverId: "d1", bookingStatus: "assigned" };
    expect(await processWillCallLimit({ bookingId: TRIP, requestedAt: new Date().toISOString(), minutes: 60 })).toBe("skip");
    mockTrip = { ...base };
    await processWillCallLimit({ bookingId: TRIP, requestedAt: new Date(Date.now() - 50 * 60_000).toISOString(), minutes: 60 });
    expect(mockNotify).toHaveBeenCalledWith("trip.will_call_limit", expect.objectContaining({ vars: expect.objectContaining({ minutes: 50 }) }));
  });
});

describe("escalation", () => {
  it("escalates only when nobody acknowledged", async () => {
    mockAcked = true;
    expect(await processEscalation({ dedupeKey: "k", label: "No driver yet", minutes: 15 })).toBe("acknowledged");
    mockAcked = false;
    await processEscalation({ dedupeKey: "k", label: "No driver yet", minutes: 15 });
    expect(mockNotify).toHaveBeenCalledWith("system.escalation", expect.objectContaining({ dedupeKey: "system.escalation:k" }));
  });

  it("QA 2026-12-19: no escalation for a trip cancelled before it fired; its alerts are resolved", async () => {
    mockTrip = { _id: "b1", bookingStatus: "cancelled", isApproved: "approved" };
    const r = await processEscalation({ dedupeKey: "k", label: "Urgent", minutes: 15, entityType: "booking", entityId: "b1" });
    expect(r).toBe("stale");
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "b1", acknowledgedAt: null, resolvedAt: null }),
      { $set: expect.objectContaining({ resolvedReason: "Trip cancelled" }) },
    );
  });

  it("still escalates for an open trip", async () => {
    mockTrip = { _id: "b2", bookingStatus: "pending", isApproved: "approved" };
    await processEscalation({ dedupeKey: "k2", label: "Urgent", minutes: 15, entityType: "booking", entityId: "b2" });
    expect(mockNotify).toHaveBeenCalledWith("system.escalation", expect.anything());
  });
});
