// Client request 2026-12-14 (notifications): role-specific routing, one
// stored row per recipient, no duplicates, every notice opens its record.

let rowSeq = 0;
const notificationCreate = jest.fn(async (doc: any): Promise<any> => ({
  _id: `n-${++rowSeq}`,
  createdAt: new Date("2026-12-14T10:00:00Z"),
  ...doc,
}));
// Staff fan-out writes all rows with one unordered insertMany (HLD 2026-12-22
// §3G); here each row goes through the same create mock, and failures are
// reported the way MongoDB does (writeErrors + the rows that went in).
const insertManyLikeMongo = async (docs: any[]) => {
  const inserted: any[] = [];
  const writeErrors: any[] = [];
  for (const [index, doc] of docs.entries()) {
    try {
      inserted.push(await notificationCreate(doc));
    } catch (error: any) {
      writeErrors.push({ index, code: error?.code, errmsg: error?.message });
    }
  }
  if (writeErrors.length) throw Object.assign(new Error("bulk write"), { writeErrors, insertedDocs: inserted });
  return inserted;
};
jest.mock("../../src/app/modules/notification", () => ({
  Notification: {
    create: (d: any) => notificationCreate(d),
    insertMany: (docs: any[]) => insertManyLikeMongo(docs),
  },
}));

let staffRows: any[] = [];
// Admin query → SUPER_ADMIN rows; dispatcher query → everyone else.
const userFind = jest.fn((f: any) => ({
  select: () => ({
    lean: async () =>
      staffRows.filter((r) => (f.role === "SUPER_ADMIN") === (r.role === "SUPER_ADMIN")),
  }),
}));
// QA-17 data scope is covered in tests/security/notifyDataScope.test.ts.
jest.mock("../../src/helpers/dataScope", () => ({
  getDataScope: async () => null,
  isFundingSourceInScope: () => true,
}));
jest.mock("../../src/app/modules/booking", () => ({ Booking: {} }));
jest.mock("../../src/app/modules/user", () => ({
  User: { find: (f: any) => userFind(f) },
  holdsRoleFilter: (role: string) => ({ $or: [{ role }, { extraRoles: role }] }),
}));
// QA-17: what each dispatcher may do (page list or role).
let allowedSets: Record<string, Set<string>> = {};
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: async (id: string) => allowedSets[id] ?? new Set(),
}));
const pushAdd = jest.fn(async (..._a: any[]) => undefined);
jest.mock("../../src/queue/pushNotification.queue", () => ({
  pushNotificationQueue: { add: (...a: any[]) => pushAdd(...a) },
  SEND_PUSH_NOTIFICATION_JOB: "send-push",
}));

import {
  ADMIN_NOTIFICATION_EVENT,
  appLink,
  createNotificationOnce,
  dashboardLink,
  notifyStaff,
  sendNotifications,
  STAFF_EVENT_ROUTE,
} from "../../src/helpers/notificationsHelper";

const ADMIN = "64b7f0c2a1b2c3d4e5f6a001";
const DISPATCHER = "64b7f0c2a1b2c3d4e5f6a002";
const CREATOR = "64b7f0c2a1b2c3d4e5f6a003";
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";

type Emit = { rooms: string[]; event: string; payload: any };
let emits: Emit[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  emits = [];
  staffRows = [
    { _id: ADMIN, role: "SUPER_ADMIN" },
    { _id: DISPATCHER, role: "DISPATCHER" },
  ];
  allowedSets = {
    [DISPATCHER]: new Set(["/bookings", "/applications"]),
    [CREATOR]: new Set(["/bookings"]),
  };
  (global as any).io = {
    to: (rooms: string[]) => ({
      emit: (event: string, payload: any) => emits.push({ rooms, event, payload }),
    }),
  };
});
afterAll(() => {
  delete (global as any).io;
});

const bookingNotice = (over: any = {}) => ({
  event: "booking.created" as const,
  text: "Dana booked a trip",
  description: "Medical trip on 2099-01-01",
  entityType: "booking" as const,
  entityId: BOOKING,
  sender: CREATOR,
  ...over,
});

describe("notifyStaff — who gets it", () => {
  it("asks for active super admins, then active dispatchers (main or extra role)", async () => {
    await notifyStaff(bookingNotice());
    expect(userFind.mock.calls[0][0]).toEqual({
      isBanned: { $ne: true },
      role: "SUPER_ADMIN",
    });
    expect(userFind.mock.calls[1][0]).toEqual({
      isBanned: { $ne: true },
      $or: [{ role: "DISPATCHER" }, { extraRoles: "DISPATCHER" }],
    });
  });

  it("a dispatcher without the page gets nothing", async () => {
    allowedSets[DISPATCHER] = new Set(["/drivers"]);
    expect(await notifyStaff(bookingNotice())).toBe(1);
    const receivers = notificationCreate.mock.calls.map((c) => String(c[0].receiver));
    expect(receivers).toEqual([ADMIN]);
  });

  it("QA-17: a role with only view on the page counts", async () => {
    allowedSets[DISPATCHER] = new Set(["/bookings:view"]);
    expect(await notifyStaff(bookingNotice())).toBe(2);
  });

  it("QA-18: a driver with added dashboard access gets it as DISPATCHER", async () => {
    staffRows = [{ _id: DISPATCHER, role: "DRIVER" }];
    await notifyStaff(bookingNotice());
    expect(notificationCreate.mock.calls[0][0]).toMatchObject({
      receiver: DISPATCHER,
      recipientRole: "DISPATCHER",
    });
  });

  it.each([
    ["booking.created", "/bookings"],
    ["booking.cancelled", "/bookings"],
    ["booking.will_call", "/bookings"],
    ["driver_application.submitted", "/applications"],
    ["driver.status", "/drivers"],
    ["payment.received", "/transactions"],
    ["payment.failed", "/transactions"],
    ["operational.alert", "/operations"],
  ])("%s goes to dispatchers with %s", async (event, route) => {
    expect(STAFF_EVENT_ROUTE[event as keyof typeof STAFF_EVENT_ROUTE]).toBe(route);
    allowedSets[DISPATCHER] = new Set([route]);
    expect(await notifyStaff(bookingNotice({ event }))).toBe(2);
    allowedSets[DISPATCHER] = new Set(["/somewhere-else"]);
    expect(await notifyStaff(bookingNotice({ event, dedupeKey: `x-${event}` }))).toBe(1);
  });

  it("rider / driver events never go to staff (no dispatcher route → admins only)", async () => {
    await notifyStaff(bookingNotice({ event: "trip.assigned" }));
    expect(userFind).toHaveBeenCalledTimes(1);
    expect(userFind.mock.calls[0][0].role).toBe("SUPER_ADMIN");
  });

  it("the creator is excluded (a dispatcher isn't told about their own booking)", async () => {
    staffRows.push({ _id: CREATOR, role: "DISPATCHER" });
    const delivered = await notifyStaff(bookingNotice({ excludeUserIds: [CREATOR] }));
    expect(delivered).toBe(2);
    const receivers = notificationCreate.mock.calls.map((c) => String(c[0].receiver));
    expect(receivers).toEqual([ADMIN, DISPATCHER]);
  });

  it("each recipient gets one stored row with their own role", async () => {
    await notifyStaff(bookingNotice());
    const rows = notificationCreate.mock.calls.map((c) => c[0]);
    expect(rows.map((r) => [r.receiver, r.recipientRole])).toEqual([
      [ADMIN, "SUPER_ADMIN"],
      [DISPATCHER, "DISPATCHER"],
    ]);
  });

  it("nobody on staff: nothing stored, nothing emitted", async () => {
    staffRows = [];
    expect(await notifyStaff(bookingNotice())).toBe(0);
    expect(notificationCreate).not.toHaveBeenCalled();
    expect(emits).toEqual([]);
  });
});

describe("notifyStaff — stored fields and live event", () => {
  it("stores event, entity, record link, dedupe key and timestamp-ready row", async () => {
    await notifyStaff(bookingNotice());
    expect(notificationCreate.mock.calls[0][0]).toMatchObject({
      receiver: ADMIN,
      sender: CREATOR,
      text: "Dana booked a trip",
      description: "Medical trip on 2099-01-01",
      referenceId: BOOKING,
      screen: "booking",
      type: "admin",
      event: "booking.created",
      entityType: "booking",
      entityId: BOOKING,
      link: `/bookings?bookingId=${BOOKING}`,
      dedupeKey: `booking.created:${BOOKING}`,
    });
  });

  it("an application notice opens the application and uses its screen", async () => {
    await notifyStaff(
      bookingNotice({
        event: "driver_application.submitted",
        entityType: "driver_application",
        entityId: "drv1",
      }),
    );
    expect(notificationCreate.mock.calls[0][0]).toMatchObject({
      screen: "driver_application",
      link: "/applications?applicationId=drv1",
    });
  });

  it("sends the live dashboard event only to each recipient's own room", async () => {
    await notifyStaff(bookingNotice({ data: { count: 3 } }));
    expect(emits).toHaveLength(2);
    expect(emits.map((e) => e.rooms)).toEqual([[`user:${ADMIN}`], [`user:${DISPATCHER}`]]);
    for (const e of emits) {
      expect(e.event).toBe(ADMIN_NOTIFICATION_EVENT);
      expect(e.payload).toMatchObject({
        event: "booking.created",
        entityType: "booking",
        entityId: BOOKING,
        referenceId: BOOKING,
        link: `/bookings?bookingId=${BOOKING}`,
        count: 3,
      });
      expect(e.payload._id).toBeTruthy();
      expect(e.payload.createdAt).toBeInstanceOf(Date);
    }
  });

  it("a duplicate (same receiver + dedupe key) is skipped: no second row, no emit", async () => {
    notificationCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    const delivered = await notifyStaff(bookingNotice());
    expect(delivered).toBe(1);
    expect(emits.map((e) => e.rooms[0])).toEqual([`user:${DISPATCHER}`]);
  });

  it("a custom dedupe key is used as given", async () => {
    await notifyStaff(bookingNotice({ dedupeKey: "k-1" }));
    expect(notificationCreate.mock.calls[0][0].dedupeKey).toBe("k-1");
  });

  it("never throws (DB down): the caller's work is already saved", async () => {
    userFind.mockImplementationOnce(() => {
      throw new Error("db down");
    });
    await expect(notifyStaff(bookingNotice())).resolves.toBe(0);
    notificationCreate.mockRejectedValueOnce(new Error("write failed"));
    await expect(notifyStaff(bookingNotice())).resolves.toBe(0);
  });

  it("no socket server (worker process): rows are still stored", async () => {
    delete (global as any).io;
    expect(await notifyStaff(bookingNotice())).toBe(2);
    expect(notificationCreate).toHaveBeenCalledTimes(2);
  });
});

describe("createNotificationOnce / sendNotifications", () => {
  it("a trip notice gets entity + app link from screen/referenceId", async () => {
    await createNotificationOnce({ receiver: "u1", screen: "booking", referenceId: BOOKING });
    expect(notificationCreate.mock.calls[0][0]).toMatchObject({
      entityType: "booking",
      entityId: BOOKING,
      link: `/booking/${BOOKING}`,
    });
  });

  it("explicit entity / link are kept", async () => {
    await createNotificationOnce({
      receiver: "u1",
      screen: "booking",
      referenceId: BOOKING,
      entityType: "booking_series",
      entityId: "s1",
      link: "/custom",
    });
    expect(notificationCreate.mock.calls[0][0]).toMatchObject({
      entityType: "booking_series",
      entityId: "s1",
      link: "/custom",
    });
  });

  it("duplicate WITHOUT a dedupe key is a real error", async () => {
    notificationCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await expect(createNotificationOnce({ receiver: "u1" })).rejects.toThrow("dup");
  });

  it("sendNotifications emits only to the receiver, and not at all on a duplicate", async () => {
    await sendNotifications({ receiver: "u1", text: "t", dedupeKey: "a" });
    expect(emits).toEqual([
      expect.objectContaining({ rooms: ["user:u1"], event: "get-notification::u1" }),
    ]);
    notificationCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await sendNotifications({ receiver: "u1", text: "t", dedupeKey: "a" });
    expect(emits).toHaveLength(1);
  });
});

describe("links", () => {
  it.each([
    ["booking", "b1", "/bookings?bookingId=b1"],
    ["booking_series", "b1", "/bookings?bookingId=b1"],
    ["driver_application", "d1", "/applications?applicationId=d1"],
    ["driver", "d1", "/drivers?driverId=d1"],
    ["broadcast", "x", "/notifications"],
  ])("dashboard %s → %s", (type, id, link) => {
    expect(dashboardLink(type as any, id)).toBe(link);
  });

  it("ids are URL-encoded in dashboard links", () => {
    expect(dashboardLink("booking", "a&b=c")).toBe("/bookings?bookingId=a%26b%3Dc");
  });

  it.each([
    ["booking", "b1", "/booking/b1"],
    ["booking_series", "b1", "/booking-series/b1"],
    ["driver_application", "d1", "/driver-application"],
  ])("app %s → %s", (type, id, link) => {
    expect(appLink(type, id)).toBe(link);
  });
});
