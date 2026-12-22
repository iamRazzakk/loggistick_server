// QA-17 data scope on notifications: a Chesterfield dispatcher is not told
// about Fulton's trips, can't broadcast to Fulton's riders, and can't open
// support chats with them. Driver notices stay shared by all staff.

import { Types } from "mongoose";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const FULTON = "64b7f0c2a1b2c3d4e5f6c002";
const IN_TRIP = "64b7f0c2a1b2c3d4e5f6b001";
const OUT_TRIP = "64b7f0c2a1b2c3d4e5f6b002";
const PRIVATE_TRIP = "64b7f0c2a1b2c3d4e5f6b003";
const ADMIN = "64b7f0c2a1b2c3d4e5f6a000";
const SCOPED = "64b7f0c2a1b2c3d4e5f6a001";
const OPEN = "64b7f0c2a1b2c3d4e5f6a002";
const CHAT = "64b7f0c2a1b2c3d4e5f6e001";
const IN_RIDER = "64b7f0c2a1b2c3d4e5f60001";
const OUT_RIDER = "64b7f0c2a1b2c3d4e5f60002";
const SCOPE = { countyIds: [CHESTERFIELD], includePrivatePay: false };

jest.mock("../../src/config/redis.config", () => ({ __esModule: true, default: {}, RedisClient: {} }));
jest.mock("../../src/helpers/dataScope", () => ({
  ...jest.requireActual("../../src/helpers/dataScope"),
  getDataScope: async (actor: any) =>
    actor?.role === "DISPATCHER" && String(actor.id) === SCOPED ? SCOPE : null,
}));

const TRIP_COUNTY: Record<string, string | null> = {
  [IN_TRIP]: String(CHESTERFIELD),
  [OUT_TRIP]: FULTON,
  [PRIVATE_TRIP]: null,
};
jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    findById: (id: string) => ({
      select: () => ({
        lean: async () => (id in TRIP_COUNTY ? { _id: id, countyId: TRIP_COUNTY[id] } : null),
      }),
    }),
  },
}));

const userFind = jest.fn((f: any) => {
  const rows = f?.role === "SUPER_ADMIN" ? [{ _id: ADMIN, role: "SUPER_ADMIN" }] : [{ _id: SCOPED }, { _id: OPEN }];
  const q: any = { select: () => q, lean: async () => rows };
  return q;
});
const ROLE_OF: Record<string, string> = { [SCOPED]: "DISPATCHER", [OPEN]: "DISPATCHER", [ADMIN]: "SUPER_ADMIN" };
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (f: any) => userFind(f),
    findById: (id: string) => ({
      select: () => ({ lean: async () => (ROLE_OF[String(id)] ? { role: ROLE_OF[String(id)] } : null) }),
    }),
  },
  holdsRoleFilter: (role: string) => ({ $or: [{ role }, { extraRoles: role }] }),
  // Scope helpers are re-exported by the module index: use the user.scope mock.
  riderScopeFilter: (...a: any[]) => jest.requireMock("../../src/app/modules/user/user.scope").riderScopeFilter(...a),
  assertRiderInScope: (...a: any[]) =>
    jest.requireMock("../../src/app/modules/user/user.scope").assertRiderInScope(...a),
  staffVisibilityFilter: (...a: any[]) =>
    jest.requireMock("../../src/app/modules/user/user.scope").staffVisibilityFilter(...a),
  deviceTokensOf: () => [],
  removeInvalidFcmTokens: jest.fn(),
}));
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: async () => new Set(["/bookings", "/applications", "/drivers"]),
}));
jest.mock("../../src/util/permissionRouteList", () => ({ hasPermission: () => true }));
const created: any[] = [];
jest.mock("../../src/app/modules/notification", () => ({
  Notification: {
    create: async (doc: any) => (created.push(doc), { _id: `n${created.length}`, ...doc }),
    // Staff fan-out: one insert for all rows (HLD 2026-12-22 §3G).
    insertMany: async (docs: any[]) => docs.map((doc) => (created.push(doc), { _id: `n${created.length}`, ...doc })),
  },
}));
jest.mock("../../src/queue/pushNotification.queue", () => ({
  pushNotificationQueue: { add: jest.fn() },
  SEND_PUSH_NOTIFICATION_JOB: "push",
}));
jest.mock("../../src/queue/notification.queue", () => ({
  notificationQueue: { add: jest.fn() },
  SEND_BROADCAST_JOB: "broadcast",
}));
jest.mock("../../src/helpers/firebaseHelperFMC", () => ({ FirebaseHelperFMC: {} }));

const RIDERS_IN_SCOPE = { $or: ["chesterfield-riders"] };
const STAFF_VISIBLE = { $or: ["visible-staff"] };
const assertRiderInScope = jest.fn(async (scope: any, id: string, msg: string) => {
  if (scope && id === OUT_RIDER) {
    throw Object.assign(new Error(msg), { statusCode: 404 });
  }
});
jest.mock("../../src/app/modules/user/user.scope", () => ({
  riderScopeFilter: async (scope: any) => (scope ? RIDERS_IN_SCOPE : {}),
  assertRiderInScope: (...a: [any, string, string]) => assertRiderInScope(...a),
  staffVisibilityFilter: async (actor: any) => (String(actor?.id) === SCOPED ? STAFF_VISIBLE : {}),
}));
let participants = [OPEN, IN_RIDER];
jest.mock("../../src/app/modules/chat", () => ({
  Chat: {
    findById: () => ({ select: () => ({ lean: async () => ({ _id: CHAT, participants }) }) }),
  },
}));
jest.mock("../../src/app/modules/message/message.model", () => ({
  Message: { find: () => ({ sort: async () => [] }) },
}));
jest.mock("../../src/helpers/socketHelper", () => ({ userRoom: (id: string) => `user:${id}` }));

import { notifyStaff } from "../../src/helpers/notificationsHelper";
import { broadcastScopeFilter } from "../../src/app/modules/broadcast_notification/broadcast.service";
import { MessageService } from "../../src/app/modules/message/message.service";

const receiversOf = () => created.map((d) => String(d.receiver)).sort();

beforeEach(() => {
  created.length = 0;
  participants = [OPEN, IN_RIDER];
  jest.clearAllMocks();
});

const bookingNotice = (entityId: string) => ({
  event: "booking.created" as const,
  text: "New booking",
  entityType: "booking" as const,
  entityId,
});

describe("staff notifications", () => {
  it("a scoped dispatcher hears about in-scope trips", async () => {
    await notifyStaff(bookingNotice(IN_TRIP));
    expect(receiversOf()).toEqual([ADMIN, SCOPED, OPEN].sort());
  });

  it("a scoped dispatcher is not told about another Funding Source's trip", async () => {
    await notifyStaff(bookingNotice(OUT_TRIP));
    expect(receiversOf()).toEqual([ADMIN, OPEN].sort());
  });

  it("private pay trips need the private pay tick", async () => {
    await notifyStaff(bookingNotice(PRIVATE_TRIP));
    expect(receiversOf()).toEqual([ADMIN, OPEN].sort());
  });

  it("a trip that can't be found goes to unrestricted staff only", async () => {
    await notifyStaff(bookingNotice("64b7f0c2a1b2c3d4e5f6b0ff"));
    expect(receiversOf()).toEqual([ADMIN, OPEN].sort());
  });

  it("driver notices stay shared", async () => {
    await notifyStaff({
      event: "driver_application.submitted",
      text: "New driver",
      entityType: "driver_application",
      entityId: "64b7f0c2a1b2c3d4e5f60009",
    });
    expect(receiversOf()).toEqual([ADMIN, SCOPED, OPEN].sort());
  });
});

describe("broadcast audience", () => {
  it("a scoped sender reaches only in-scope riders and visible staff", async () => {
    expect(await broadcastScopeFilter(SCOPED)).toEqual({
      $and: [
        { $or: [{ role: { $ne: "USER" } }, RIDERS_IN_SCOPE] },
        { $or: [{ role: { $ne: "DISPATCHER" } }, STAFF_VISIBLE] },
      ],
    });
  });

  it("unscoped senders are unchanged", async () => {
    expect(await broadcastScopeFilter(ADMIN)).toEqual({});
    expect(await broadcastScopeFilter(OPEN)).toEqual({});
  });
});

describe("support chat", () => {
  const scopedUser = { id: SCOPED, role: "DISPATCHER" };

  it("opens a chat with an in-scope rider", async () => {
    await expect(MessageService.getMessageFromDB(CHAT, scopedUser)).resolves.toEqual([]);
  });

  it("a chat with another Funding Source's rider answers 404", async () => {
    participants = [OPEN, OUT_RIDER];
    await expect(MessageService.getMessageFromDB(CHAT, scopedUser)).rejects.toMatchObject({
      statusCode: 404,
      message: "Chat not found",
    });
  });

  it("participants and unscoped staff are not checked", async () => {
    participants = [SCOPED, OUT_RIDER];
    await expect(MessageService.getMessageFromDB(CHAT, scopedUser)).resolves.toEqual([]);
    participants = [ADMIN, OUT_RIDER];
    await MessageService.getMessageFromDB(CHAT, { id: OPEN, role: "DISPATCHER" });
    expect(assertRiderInScope.mock.calls.every(([scope]) => scope === null)).toBe(true);
  });
});
