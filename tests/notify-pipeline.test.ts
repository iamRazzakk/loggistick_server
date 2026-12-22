// HLD 2026-12-22 §3B / §3G: one notification pipeline for trip events.
// Real notify() + real staff fan-out (notificationsHelper, staffRecipients)
// over an in-memory notification store that enforces the unique
// { receiver, dedupeKey } index the way MongoDB does.

const RIDER = "64b000000000000000000001";
const DRIVER = "64b000000000000000000002";
const DRIVER_2 = "64b000000000000000000005";
const ADMIN = "64b000000000000000000003";
const DISP = "64b000000000000000000004";
const TRIP = "64b0000000000000000000aa";

const mockPeople: Record<string, any> = {};
const mockChain = (value: any) => ({ select: () => mockChain(value), lean: async () => value });
const mockUserFind = jest.fn((filter: any) =>
  mockChain(filter.role === "SUPER_ADMIN" ? [{ _id: ADMIN, role: "SUPER_ADMIN" }] : [{ _id: DISP }]),
);
jest.mock("../src/app/modules/user", () => ({
  User: {
    findById: (id: any) => mockChain(mockPeople[String(id)] ?? null),
    find: (filter: any) => mockUserFind(filter),
  },
  holdsRoleFilter: () => ({ extraRoles: "DISPATCHER" }),
  deviceTokensOf: (users: any[]) => users.flatMap((u) => (u?.fcmToken ? [u.fcmToken] : [])),
}));
jest.mock("../src/app/modules/booking", () => ({
  Booking: { findById: () => mockChain({ countyId: null }) },
}));

// Notification store with the unique { receiver, dedupeKey } index.
const mockRows: any[] = [];
let mockFailNextInsert: Error | null = null;
const mockStore = (doc: any) => {
  if (doc.dedupeKey && mockRows.some((r) => String(r.receiver) === String(doc.receiver) && r.dedupeKey === doc.dedupeKey)) {
    throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
  }
  const row = { ...doc, _id: `n${mockRows.length + 1}`, createdAt: new Date() };
  mockRows.push(row);
  return row;
};
const mockInsertMany = jest.fn(async (docs: any[], _opts?: any) => {
  if (mockFailNextInsert) {
    const error = mockFailNextInsert;
    mockFailNextInsert = null;
    throw error;
  }
  const insertedDocs: any[] = [];
  const writeErrors: any[] = [];
  docs.forEach((doc, index) => {
    try {
      insertedDocs.push(mockStore(doc));
    } catch (error: any) {
      writeErrors.push({ index, code: error.code, errmsg: error.message });
    }
  });
  if (writeErrors.length) throw Object.assign(new Error("bulk write"), { code: 11000, writeErrors, insertedDocs });
  return insertedDocs;
});
jest.mock("../src/app/modules/notification", () => ({
  Notification: {
    create: async (doc: any) => mockStore(doc),
    insertMany: (docs: any[], opts: any) => mockInsertMany(docs, opts),
  },
}));

const mockPushAdd = jest.fn(async (..._a: any[]) => ({ id: "p" }));
jest.mock("../src/queue/pushNotification.queue", () => ({
  SEND_PUSH_NOTIFICATION_JOB: "send-push",
  pushNotificationQueue: { add: (...a: any[]) => mockPushAdd(...a) },
}));
jest.mock("../src/queue/email.queue", () => ({ emailQueue: { add: jest.fn(async () => ({ id: "e" })) } }));
jest.mock("../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => new Set(["/bookings", "/applications", "/drivers"])),
}));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  isFundingSourceInScope: () => true,
}));
jest.mock("../src/services/sms.service", () => ({
  ...jest.requireActual("../src/services/sms.service"),
  smsConfigured: () => true,
}));
const mockDeliveries: any[] = [];
jest.mock("../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => ({ lean: async () => null }) },
  NotificationDelivery: {
    create: jest.fn(async (doc: any) => {
      if (mockDeliveries.some((d) => d.dedupeKey === doc.dedupeKey)) throw Object.assign(new Error("dup"), { code: 11000 });
      const row = { ...doc, _id: `d${mockDeliveries.length}` };
      mockDeliveries.push(row);
      return row;
    }),
    updateOne: jest.fn(async () => ({})),
  },
}));
jest.mock("../src/app/modules/notify/notify.scheduler", () => ({ scheduleEscalation: jest.fn(async () => undefined) }));

import { dispatchJob, notify } from "../src/app/modules/notify/notify.service";
import { effectiveEvent, invalidateNotifySettings } from "../src/app/modules/notify/notify.settings";
import { NOTIFY_EVENTS } from "../src/app/modules/notify/notify.catalog";
import { DEFAULT_TIMING } from "../src/app/modules/notify/notify.model";
import {
  ADMIN_NOTIFICATION_EVENT,
  STAFF_NOTICE_JOB,
  createNotificationsOnce,
  deliverStaffNotice,
  notifyStaff,
  setStaffJobQueue,
} from "../src/helpers/notificationsHelper";
import { invalidateStaffRecipients, staffRecipients } from "../src/helpers/staffRecipients";

/** Same key the booking module builds (booking.notify.ts driverAssignedKey). */
const assignedKey = (driverId: string, assignSeq: number) => `trip.driver_assigned:${TRIP}:${driverId}:${assignSeq}`;
const trip = (driverId = DRIVER, assignSeq = 1) => ({
  _id: TRIP,
  userId: RIDER,
  driverId,
  assignSeq,
  countyId: null,
  serviceDate: "2099-01-01",
  pickupTime: "10:30 AM",
  pickupAddress: "100 Main St",
});

type Emit = { rooms: string[]; event: string; payload: any };
let emits: Emit[] = [];
const staffEmits = () => emits.filter((e) => e.event === ADMIN_NOTIFICATION_EVENT);
/** Rows per person for one event: { [receiver]: count }. */
const rowsPerPerson = (event: string) =>
  mockRows
    .filter((r) => r.event === event)
    .reduce<Record<string, number>>((acc, r) => ({ ...acc, [String(r.receiver)]: (acc[String(r.receiver)] ?? 0) + 1 }), {});

beforeEach(() => {
  mockRows.length = 0;
  mockDeliveries.length = 0;
  emits = [];
  mockFailNextInsert = null;
  for (const k of Object.keys(mockPeople)) delete mockPeople[k];
  mockPeople[RIDER] = { _id: RIDER, role: "USER", firstName: "Jane", lastName: "Rider", fcmToken: "rtok", contact: "2025550101", smsConsent: { granted: true } };
  mockPeople[DRIVER] = { _id: DRIVER, role: "DRIVER", firstName: "John", lastName: "Driver", fcmToken: "dtok" };
  mockPeople[DRIVER_2] = { _id: DRIVER_2, role: "DRIVER", firstName: "Hasib", lastName: "Second", fcmToken: "d2tok" };
  invalidateNotifySettings();
  setStaffJobQueue(null);
  delete process.env.STAFF_RECIPIENTS_TTL_MS;
  (global as any).io = {
    to: (rooms: string[]) => ({ emit: (event: string, payload: any) => emits.push({ rooms, event, payload }) }),
  };
});
afterAll(() => {
  delete (global as any).io;
});

describe("one pipeline for trip events", () => {
  it("trip events have no 'legacy' channels any more: notify() sends everything", () => {
    const tripEvents = Object.values(NOTIFY_EVENTS).filter((e) => e.key.startsWith("trip."));
    expect(tripEvents.length).toBeGreaterThan(10);
    expect(tripEvents.filter((e) => e.legacy).map((e) => e.key)).toEqual([]);
  });

  it("one assignment = one 'Driver assigned' alert per person (rider, driver, each staff member)", async () => {
    await notify("trip.driver_assigned", { booking: trip(), actorId: ADMIN, dedupeKey: assignedKey(DRIVER, 1) });
    // The same assignment fired again (second caller, retry): dropped.
    await notify("trip.driver_assigned", { booking: trip(), actorId: ADMIN, dedupeKey: assignedKey(DRIVER, 1) });
    // Rider + driver: app row; dispatcher: bell row. The admin who assigned: none.
    expect(rowsPerPerson("trip.driver_assigned")).toEqual({ [RIDER]: 1, [DRIVER]: 1, [DISP]: 1 });
    expect(mockPushAdd.mock.calls.map((c) => c[1].userIds[0]).sort()).toEqual([DRIVER, RIDER].sort());
    expect(staffEmits().map((e) => e.rooms[0])).toEqual([`user:${DISP}`]);
  });

  it("a real reassignment is a new alert, even back to the same driver", async () => {
    await notify("trip.driver_assigned", { booking: trip(DRIVER, 1), actorId: ADMIN, dedupeKey: assignedKey(DRIVER, 1) });
    await notify("trip.driver_assigned", { booking: trip(DRIVER_2, 2), actorId: ADMIN, dedupeKey: assignedKey(DRIVER_2, 2) });
    await notify("trip.driver_assigned", { booking: trip(DRIVER, 3), actorId: ADMIN, dedupeKey: assignedKey(DRIVER, 3) });
    expect(rowsPerPerson("trip.driver_assigned")).toEqual({ [RIDER]: 3, [DRIVER]: 2, [DRIVER_2]: 1, [DISP]: 3 });
  });

  it("resend still sends (its own key), after the original was sent", async () => {
    await notify("trip.driver_assigned", { booking: trip(), dedupeKey: assignedKey(DRIVER, 1) });
    const original = mockDeliveries.find((d) => d.audience === "driver" && d.channel === "push");
    mockPushAdd.mockClear();
    const ev = effectiveEvent("trip.driver_assigned", { events: {}, timing: DEFAULT_TIMING } as any)!;
    await dispatchJob(
      ev,
      { audience: "driver", channel: "push", recipient: original.recipient, title: original.title, body: original.body },
      "d-resend",
      { entityType: "booking", entityId: TRIP, actor: null, dedupe: `${original.dedupeKey}:resend:1` },
    );
    expect(mockPushAdd).toHaveBeenCalledTimes(1);
    expect(rowsPerPerson("trip.driver_assigned")[DRIVER]).toBe(2);
  });
});

describe("actorId on admin:notification", () => {
  it("notify(): who did it, also when they are excluded from the rows", async () => {
    await notify("trip.approved", { booking: trip(), actorId: ADMIN });
    expect(staffEmits()).toHaveLength(1);
    expect(staffEmits()[0].payload).toMatchObject({ event: "trip.approved", actorId: ADMIN });
  });

  it("notify(): causedBy keeps the person's bell row and still marks them as the actor", async () => {
    await notify("trip.schedule_conflict", { booking: trip(), excludeUserIds: [], causedBy: DISP, dedupeKey: "conflict-1" });
    // Dispatch audience = super admins + allowed dispatchers; DISP is not excluded.
    expect(staffEmits().map((e) => [e.rooms[0], e.payload.actorId])).toEqual([
      [`user:${ADMIN}`, DISP],
      [`user:${DISP}`, DISP],
    ]);
  });

  it("notify(): a system event has actorId null", async () => {
    await notify("trip.unassigned_near_pickup", { booking: trip(), vars: { minutes: 30 } });
    expect(staffEmits().length).toBeGreaterThan(0);
    for (const e of staffEmits()) expect(e.payload.actorId).toBeNull();
  });

  it("notifyStaff(): actorId defaults to the sender, explicit null = system", async () => {
    await notifyStaff({ event: "driver.status", text: "John is on duty", entityType: "driver", entityId: DRIVER, sender: DRIVER, dedupeKey: "duty-1" });
    expect(staffEmits().map((e) => e.payload.actorId)).toEqual([DRIVER, DRIVER]);
    emits = [];
    await notifyStaff({ event: "operational.alert", text: "Check", entityType: "booking", entityId: TRIP, sender: DRIVER, actorId: null, dedupeKey: "ops-1" });
    expect(staffEmits().map((e) => e.payload.actorId)).toEqual([null]);
  });
});

describe("bulk insert (insertMany, ordered: false)", () => {
  it("one insert for all staff, unordered", async () => {
    await notifyStaff({ event: "booking.will_call", text: "Will call", entityType: "booking", entityId: TRIP });
    expect(mockInsertMany).toHaveBeenCalledTimes(1);
    expect(mockInsertMany.mock.calls[0][0]).toHaveLength(2);
    expect(mockInsertMany.mock.calls[0][1]).toEqual({ ordered: false });
  });

  it("duplicate keys count as already sent: live event only for rows actually inserted", async () => {
    mockStore({ receiver: ADMIN, dedupeKey: `booking.will_call:${TRIP}` });
    const written = await deliverStaffNotice({ event: "booking.will_call", text: "Will call", entityType: "booking", entityId: TRIP });
    expect(written).toBe(1);
    expect(staffEmits().map((e) => e.rooms[0])).toEqual([`user:${DISP}`]);
    // Everything already there: nothing new, no live events.
    emits = [];
    expect(await deliverStaffNotice({ event: "booking.will_call", text: "Will call", entityType: "booking", entityId: TRIP })).toBe(0);
    expect(emits).toEqual([]);
  });

  it("any other write error is thrown (a queued job retries); notifyStaff itself never throws", async () => {
    mockFailNextInsert = Object.assign(new Error("not primary"), { writeErrors: [{ index: 0, code: 10107 }], insertedDocs: [] });
    await expect(createNotificationsOnce([{ receiver: ADMIN, dedupeKey: "k" }])).rejects.toThrow("not primary");
    mockFailNextInsert = new Error("db down");
    await expect(notifyStaff({ event: "booking.will_call", text: "x", entityType: "booking", entityId: TRIP })).resolves.toBe(0);
  });

  it("notify(): a repeat delivery inserts nothing and marks itself 'already notified'", async () => {
    await notify("trip.approved", { booking: trip(), dedupeKey: "same" });
    mockDeliveries.length = 0; // a second instance that hasn't seen the delivery rows
    emits = [];
    await notify("trip.approved", { booking: trip(), dedupeKey: "same" });
    expect(staffEmits()).toEqual([]);
  });
});

describe("staff fan-out off the request path", () => {
  it("queued when the notify worker's queue is up: the request writes nothing itself", async () => {
    const queued: any[] = [];
    setStaffJobQueue(async (name, data) => queued.push({ name, data }));
    expect(await notifyStaff({ event: "booking.will_call", text: "x", entityType: "booking", entityId: TRIP, sender: RIDER })).toBe(0);
    expect(queued).toEqual([{ name: STAFF_NOTICE_JOB, data: { notice: expect.objectContaining({ entityId: TRIP }) } }]);
    expect(mockRows).toEqual([]);
    // The worker then delivers it (same function the job handler calls).
    expect(await deliverStaffNotice(queued[0].data.notice)).toBe(2);
  });

  it("notify() dashboard fan-out is queued too (one job with the staff list)", async () => {
    const queued: any[] = [];
    setStaffJobQueue(async (name, data) => queued.push({ name, data }));
    await notify("trip.approved", { booking: trip(), actorId: ADMIN });
    const fanOut = queued.find((q) => q.name === "staff-fanout");
    expect(fanOut.data).toMatchObject({ event: "trip.approved", actorId: ADMIN, staff: [{ _id: DISP, role: "DISPATCHER" }] });
    expect(mockRows.filter((r) => r.type === "admin")).toEqual([]);
  });

  it("queue down: written inline right away (nothing lost)", async () => {
    setStaffJobQueue(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await notifyStaff({ event: "booking.will_call", text: "x", entityType: "booking", entityId: TRIP })).toBe(2);
    expect(staffEmits()).toHaveLength(2);
  });
});

describe("staff recipient cache", () => {
  it("reuses the staff lists for 60 s; a role / scope change clears them", async () => {
    process.env.STAFF_RECIPIENTS_TTL_MS = "60000";
    invalidateStaffRecipients();
    mockUserFind.mockClear();
    await staffRecipients({ route: "/bookings" });
    await staffRecipients({ route: "/bookings" });
    expect(mockUserFind).toHaveBeenCalledTimes(2); // admins + dispatchers, once
    invalidateStaffRecipients();
    await staffRecipients({ route: "/bookings" });
    expect(mockUserFind).toHaveBeenCalledTimes(4);
  });
});
