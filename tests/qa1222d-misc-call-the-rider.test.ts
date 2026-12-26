// QA 12/22 round 5, item 10: who receives "Call the rider" (rider.unreachable).
// Staff only: a dashboard bell row + live socket event per super admin and per
// dispatcher allowed on /bookings. No push, email or SMS; never a rider/driver.
// (Same harness as tests/notify/notifyService.test.ts.)
const RIDER = "64b000000000000000000001";
const DRIVER = "64b000000000000000000002";
const ADMIN = "64b000000000000000000003";
const DISP = "64b000000000000000000004";
const TRIP = "64b0000000000000000000aa";

const mockPeople: Record<string, any> = {};
const chain = (value: any) => ({ select: () => chain(value), lean: async () => value });
jest.mock("../src/app/modules/user", () => ({
  User: {
    findById: (id: any) => chain(mockPeople[String(id)] ?? null),
    find: (filter: any) =>
      chain(filter.role === "SUPER_ADMIN" ? [{ _id: ADMIN, role: "SUPER_ADMIN" }] : [{ _id: DISP }]),
  },
  holdsRoleFilter: () => ({}),
  deviceTokensOf: (users: any[]) => users.flatMap((u) => (u.fcmToken ? [u.fcmToken] : [])),
}));

const mockCreateRow = jest.fn(async (d: any) => ({ _id: `row-${d.receiver}`, createdAt: new Date() }));
const mockPush = jest.fn(async (_a: any) => undefined);
const mockEmit = jest.fn();
jest.mock("../src/helpers/notificationsHelper", () => ({
  STAFF_FANOUT_JOB: "staff-fanout",
  actorIdOf: (id: any) => (id == null ? null : String(id)),
  ADMIN_NOTIFICATION_EVENT: "admin:notification",
  createNotificationOnce: (d: any) => mockCreateRow(d),
  // Staff fan-out: one insert for all rows; rows the create mock drops are repeats.
  createNotificationsOnce: async (docs: any[]) =>
    (await Promise.all(docs.map(async (d) => {
      const row = await mockCreateRow(d);
      return row && { ...d, ...row };
    }))).filter(Boolean),
  enqueueStaffJob: async () => false,
  emitToUsers: (...a: any[]) => mockEmit(...a),
  sendPushNotification: (a: any) => mockPush(a),
  dashboardLink: (t: string, id: string) => `/${t}/${id}`,
}));
const mockAllowed = jest.fn(async () => new Set(["/bookings"]));
jest.mock("../src/helpers/dispatcherRouteCache", () => ({ getDispatcherAllowedSet: () => mockAllowed() }));
jest.mock("../src/util/permissionRouteList", () => ({
  hasPermission: (set: Set<string>, route: string) => set.has(route),
}));
const mockScope = jest.fn(async (): Promise<any> => null);
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: () => mockScope(),
  isFundingSourceInScope: (scope: any, county: any) => scope.countyIds.includes(String(county)),
}));
const mockEmailAdd = jest.fn(async (..._a: any[]) => ({ id: "e1" }));
jest.mock("../src/queue/email.queue", () => ({ emailQueue: { add: (...a: any[]) => mockEmailAdd(...a) } }));
let mockSmsOn = true;
jest.mock("../src/services/sms.service", () => ({
  ...jest.requireActual("../src/services/sms.service"),
  smsConfigured: () => mockSmsOn,
}));
let mockSettings: any = null;
const mockDeliveries: any[] = [];
jest.mock("../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => ({ lean: async () => mockSettings }) },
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
const mockEscalate = jest.fn(async (..._a: any[]) => undefined);
jest.mock("../src/app/modules/notify/notify.scheduler", () => ({ scheduleEscalation: (...a: any[]) => mockEscalate(...a) }));

import { notify } from "../src/app/modules/notify/notify.service";
import { invalidateNotifySettings } from "../src/app/modules/notify/notify.settings";
const smsQueue = jest.requireMock("../src/queue/sms.queue").smsQueue;
import { NOTIFY_EVENTS } from "../src/app/modules/notify/notify.catalog";

const booking = { _id: TRIP, userId: RIDER, driverId: DRIVER, countyId: "c1", serviceDate: "2026-12-24", pickupTime: "10:30 AM", pickupAddress: "100 Main St" };

beforeEach(() => {
  mockDeliveries.length = 0;
  for (const k of Object.keys(mockPeople)) delete mockPeople[k];
  // No app, no text consent: the rider can't be reached, dispatch must call.
  mockPeople[RIDER] = { _id: RIDER, role: "USER", firstName: "Jane", lastName: "Rider", contact: "2025550101", fcmToken: null, smsConsent: {} };
  mockPeople[DRIVER] = { _id: DRIVER, role: "DRIVER", firstName: "John", lastName: "Driver", fcmToken: "dtok" };
  mockSettings = null;
  mockSmsOn = true;
  invalidateNotifySettings();
  jest.clearAllMocks();
  mockAllowed.mockResolvedValue(new Set(["/bookings"]));
  mockScope.mockResolvedValue(null);
});

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
};

describe("QA 12/22 #10: 'Call the rider' goes to staff only", () => {
  it("catalog: dispatch audience, dashboard channel only (settings can only narrow this)", () => {
    expect(NOTIFY_EVENTS["rider.unreachable"].channels).toEqual({ dispatch: ["dashboard"] });
  });

  it("bell rows + live events only for the super admin and the /bookings dispatcher; no push / email / SMS", async () => {
    await notify("trip.driver_assigned", { booking });
    await settle();
    const rows = mockDeliveries.filter((d) => d.event === "rider.unreachable");
    expect(rows.map((d) => [d.audience, d.channel])).toEqual([["dispatch", "dashboard"]]);
    expect(rows[0].body).not.toBe(rows[0].title);

    const bell = mockCreateRow.mock.calls.map((c: any[]) => c[0]).filter((d: any) => d.event === "rider.unreachable");
    expect(bell.map((d: any) => String(d.receiver)).sort()).toEqual([ADMIN, DISP].sort());
    expect(bell.every((d: any) => d.type === "admin")).toBe(true);

    const live = mockEmit.mock.calls.filter((c: any[]) => c[2]?.event === "rider.unreachable").map((c: any[]) => String(c[0]));
    expect(live.sort()).toEqual([ADMIN, DISP].sort());

    const pushed = mockPush.mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.data?.event === "rider.unreachable");
    expect(pushed).toEqual([]);
    expect(mockEmailAdd.mock.calls.filter((c: any[]) => String(c[1]?.subject).includes("Call the rider"))).toEqual([]);
    expect(smsQueue.add.mock.calls.filter((c: any[]) => String(c[1]?.body).includes("no app and no text consent"))).toEqual([]);
  });

  it("a dispatcher without the Bookings page does not get it", async () => {
    mockAllowed.mockResolvedValue(new Set(["/push"]));
    await notify("trip.driver_assigned", { booking });
    await settle();
    const bell = mockCreateRow.mock.calls.map((c: any[]) => c[0]).filter((d: any) => d.event === "rider.unreachable");
    expect(bell.map((d: any) => String(d.receiver))).toEqual([ADMIN]);
  });
});

it("QA 25 Dec 2026: the Will Call script for a rider without the app never mentions the app", async () => {
  await notify("trip.will_call_pending", { booking });
  await new Promise((r) => setTimeout(r, 20));
  const call = mockDeliveries.find((d) => d.event === "rider.unreachable");
  expect(call.body).toContain("please call dispatch to request your pickup");
  expect(call.body).not.toMatch(/in the app/i);
});

it("a rider text that needs the app has a phone version", () => {
  for (const ev of Object.values(NOTIFY_EVENTS)) {
    if (ev.category === "trip" && /in the app/i.test(ev.templates.rider?.body ?? "")) {
      expect([ev.key, Boolean(ev.callScript)]).toEqual([ev.key, true]);
    }
  }
});
