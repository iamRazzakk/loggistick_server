// QA-14 notify(): who gets what, on which channel, and what is skipped (and why).
const RIDER = "64b000000000000000000001";
const DRIVER = "64b000000000000000000002";
const ADMIN = "64b000000000000000000003";
const DISP = "64b000000000000000000004";
const TRIP = "64b0000000000000000000aa";

const mockPeople: Record<string, any> = {};
const chain = (value: any) => ({ select: () => chain(value), lean: async () => value });
jest.mock("../../src/app/modules/user", () => ({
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
jest.mock("../../src/helpers/notificationsHelper", () => ({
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
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({ getDispatcherAllowedSet: () => mockAllowed() }));
jest.mock("../../src/util/permissionRouteList", () => ({
  hasPermission: (set: Set<string>, route: string) => set.has(route),
}));
const mockScope = jest.fn(async (): Promise<any> => null);
jest.mock("../../src/helpers/dataScope", () => ({
  getDataScope: () => mockScope(),
  isFundingSourceInScope: (scope: any, county: any) => scope.countyIds.includes(String(county)),
}));
const mockEmailAdd = jest.fn(async (..._a: any[]) => ({ id: "e1" }));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: (...a: any[]) => mockEmailAdd(...a) } }));
let mockSmsOn = true;
jest.mock("../../src/services/sms.service", () => ({
  ...jest.requireActual("../../src/services/sms.service"),
  smsConfigured: () => mockSmsOn,
}));
let mockSettings: any = null;
const mockDeliveries: any[] = [];
jest.mock("../../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../../src/app/modules/notify/notify.model"),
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
jest.mock("../../src/app/modules/notify/notify.scheduler", () => ({ scheduleEscalation: (...a: any[]) => mockEscalate(...a) }));

import { notify } from "../../src/app/modules/notify/notify.service";
import { invalidateNotifySettings } from "../../src/app/modules/notify/notify.settings";
const smsQueue = jest.requireMock("../../src/queue/sms.queue").smsQueue;

const booking = { _id: TRIP, userId: RIDER, driverId: DRIVER, countyId: "c1", serviceDate: "2026-12-24", pickupTime: "10:30 AM", pickupAddress: "100 Main St" };
const rider = (extra: any = {}) => ({
  _id: RIDER,
  role: "USER",
  email: "rider@example.com",
  contact: "2025550101",
  firstName: "Jane",
  lastName: "Rider",
  fcmToken: "tok",
  smsConsent: { granted: true },
  ...extra,
});
const byChannel = (aud: string) =>
  Object.fromEntries(mockDeliveries.filter((d) => d.audience === aud).map((d) => [d.channel, d.status === "skipped" ? `skipped:${d.reason}` : d.status]));

beforeEach(() => {
  mockDeliveries.length = 0;
  for (const k of Object.keys(mockPeople)) delete mockPeople[k];
  mockPeople[RIDER] = rider();
  mockPeople[DRIVER] = { _id: DRIVER, role: "DRIVER", firstName: "John", lastName: "Driver", fcmToken: "dtok" };
  mockSettings = null;
  mockSmsOn = true;
  invalidateNotifySettings();
  jest.clearAllMocks();
  mockAllowed.mockResolvedValue(new Set(["/bookings"]));
  mockScope.mockResolvedValue(null);
});

describe("notify()", () => {
  it("trip approved: rider email + SMS + push (one pipeline), dispatch bell; text has the trip data", async () => {
    const r = await notify("trip.approved", { booking, actorId: ADMIN });
    expect(byChannel("rider")).toEqual({ email: "queued", sms: "queued", push: "queued" });
    expect(byChannel("dispatch")).toEqual({ dashboard: "queued" });
    expect(r.queued).toBe(4);
    const mail = (mockEmailAdd.mock.calls[0] as any[])[1];
    expect(mail.to).toBe("rider@example.com");
    expect(mail.subject).toBe("LOGISS RIDES: Trip confirmed");
    expect(mail.html).toContain(`Trip #LOGISS-${TRIP.slice(-6).toUpperCase()} on 12/24/2026, pickup 10:30 AM`);
    const sms = smsQueue.add.mock.calls[0][1];
    expect(sms.to).toBe("+12025550101");
    // The approving admin is not told about their own action.
    const receivers = mockCreateRow.mock.calls.filter((c: any[]) => c[0].type === "admin").map((c: any[]) => String(c[0].receiver));
    expect(receivers).toEqual([DISP]);
  });

  it("no SMS consent, SMS off in prefs, or provider not set up: logged as skipped with the reason", async () => {
    mockPeople[RIDER] = rider({ smsConsent: { granted: false } });
    await notify("trip.approved", { booking, dedupeKey: "a" });
    expect(byChannel("rider").sms).toBe("skipped:no_sms_consent");

    mockPeople[RIDER] = rider({ notificationPrefs: { sms: { trip: false } } });
    await notify("trip.approved", { booking, dedupeKey: "b" });
    expect(mockDeliveries.filter((d) => d.dedupeKey.startsWith("b:") && d.channel === "sms")[0].reason).toBe("preference_off");

    mockSmsOn = false;
    mockPeople[RIDER] = rider();
    await notify("trip.approved", { booking, dedupeKey: "c" });
    expect(mockDeliveries.filter((d) => d.dedupeKey.startsWith("c:") && d.channel === "sms")[0].reason).toBe("not_configured");
    expect(smsQueue.add).not.toHaveBeenCalled();
  });

  it("trip push off in the person's prefs: no push, but the in-app list entry is still written", async () => {
    mockPeople[RIDER] = rider({ notificationPrefs: { push: { trip: false } } });
    await notify("trip.approved", { booking, dedupeKey: "listonly" });
    expect(byChannel("rider").push).toBe("skipped:preference_off");
    expect(mockPush).not.toHaveBeenCalled();
    const riderRows = mockCreateRow.mock.calls.filter((c: any[]) => c[0].type === "user" && String(c[0].receiver) === String(RIDER));
    expect(riderRows).toHaveLength(1);
  });

  it("push carries the trip status for older app versions", async () => {
    await notify("trip.approved", { booking: { ...booking, bookingStatus: "confirmed" } as any, dedupeKey: "status" });
    expect((mockPush.mock.calls[0][0] as any).data.bookingStatus).toBe("confirmed");
  });

  it("mandatory events ignore preferences", async () => {
    mockPeople[RIDER] = rider({ notificationPrefs: { email: { account: false } } });
    await notify("account.password_changed", { userId: RIDER, entityType: "user", entityId: RIDER });
    expect(byChannel("user")).toEqual({ email: "queued" });
  });

  it("rider without the app gets important trip notices by SMS (with consent)", async () => {
    mockPeople[RIDER] = rider({ fcmToken: null });
    await notify("trip.driver_assigned", { booking });
    expect(byChannel("rider")).toEqual({ push: "queued", sms: "queued" });
  });

  it("rider without app and without SMS consent: dispatch is asked to call", async () => {
    mockPeople[RIDER] = rider({ fcmToken: null, smsConsent: {} });
    await notify("trip.driver_assigned", { booking });
    await new Promise((r) => setImmediate(r));
    expect(mockDeliveries.some((d) => d.event === "rider.unreachable" && d.channel === "dashboard")).toBe(true);
  });

  it("'Call the rider' carries the actor, so the acting user gets no second live toast (QA 12/22 bug 1)", async () => {
    mockPeople[RIDER] = rider({ fcmToken: null, smsConsent: {} });
    await notify("trip.driver_assigned", { booking, actorId: ADMIN });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const live = mockEmit.mock.calls.filter((c: any[]) => c[2]?.event === "rider.unreachable");
    expect(live.length).toBeGreaterThan(0);
    for (const c of live) expect(c[2].actorId).toBe(ADMIN);
  });

  it("the same notice is sent once (dedupe)", async () => {
    await notify("trip.approved", { booking });
    const first = mockEmailAdd.mock.calls.length;
    const again = await notify("trip.approved", { booking });
    expect(again.queued).toBe(0);
    expect(mockEmailAdd.mock.calls.length).toBe(first);
  });

  it("switched off by the admin: nothing is sent", async () => {
    mockSettings = { events: { "trip.approved": { enabled: false } } };
    const r = await notify("trip.approved", { booking });
    expect(r).toEqual({ event: "trip.approved", queued: 0, skipped: 0 });
    expect(mockDeliveries).toEqual([]);
  });

  it("test mode sends email / SMS only to the test addresses", async () => {
    mockSettings = { testMode: { enabled: true, emails: ["qa@example.com"], phones: [] } };
    await notify("trip.approved", { booking });
    expect((mockEmailAdd.mock.calls[0] as any[])[1].to).toBe("qa@example.com");
    expect(byChannel("rider").sms).toBe("skipped:test_mode_no_address");
  });

  it("staff email goes to the routing list, not to every employee", async () => {
    mockSettings = { routing: { adminEmails: ["ops@example.com"] } };
    await notify("account.suspended", { userId: RIDER, entityType: "rider", entityId: RIDER });
    const admin = mockDeliveries.filter((d) => d.audience === "admin");
    expect(admin.map((d) => [d.channel, d.to])).toEqual([
      ["dashboard", "1 staff"],
      ["email", "op•••@example.com"],
    ]);
  });

  it("a dispatcher limited to other Funding Sources doesn't get the trip notice", async () => {
    mockScope.mockResolvedValue({ countyIds: ["other"] });
    await notify("trip.changed", { booking, vars: { changes: "time" } });
    const receivers = mockCreateRow.mock.calls.filter((c: any[]) => c[0].type === "admin").map((c: any[]) => String(c[0].receiver));
    expect(receivers).toEqual([ADMIN]);
  });

  it("urgent notice that needs acknowledgement schedules an escalation", async () => {
    await notify("trip.unassigned_near_pickup", { booking, vars: { minutes: 120 } });
    expect(mockEscalate).toHaveBeenCalledWith(`trip.unassigned_near_pickup:${TRIP}`, expect.any(String), 15, expect.any(Object));
    const row = mockCreateRow.mock.calls[0][0];
    expect(row).toMatchObject({ urgency: "urgent", ackRequired: true });
  });

  it("channel filter and unknown events", async () => {
    await notify("trip.approved", { booking, channels: ["email"] });
    expect(mockDeliveries.map((d) => d.channel)).toEqual(["email"]);
    expect(await notify("no.such.event", {})).toEqual({ event: "no.such.event", queued: 0, skipped: 0 });
  });

  it("never throws", async () => {
    mockAllowed.mockRejectedValue(new Error("db down"));
    await expect(notify("trip.changed", { booking })).resolves.toMatchObject({ event: "trip.changed" });
  });
});
