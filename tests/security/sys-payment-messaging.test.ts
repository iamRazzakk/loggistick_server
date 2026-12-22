// GROUP 5 — chat, message, notification, push, broadcast. Attack cases first.

const A = "507f1f77bcf86cd799439011";
const B = "507f1f77bcf86cd799439022";

type Call = { name: string; args: any[] };
/** Chainable fake query that records calls and resolves to `rows`. */
const chain = (rows: any, calls: Call[]) => {
  const q: any = {};
  for (const n of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[n] = (...args: any[]) => (calls.push({ name: n, args }), q);
  }
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => (Array.isArray(rows) ? rows.length : 0) };
  return q;
};

// ---------- chat / message ----------
let chatRows: any[] = [];
const chatCalls: Call[] = [];
const chatFindOne = jest.fn(async () => null);
const chatCreate = jest.fn(async (d: any) => d);
let chatById: any = { _id: A, participants: [A, B] };
jest.mock("../../src/app/modules/chat/chat.model", () => ({
  Chat: {
    find: (...args: any[]) => (chatCalls.push({ name: "Chat.find", args }), chain(chatRows, chatCalls)),
    findOne: (...a: any[]) => (chatFindOne as any)(...a),
    create: (...a: any[]) => (chatCreate as any)(...a),
    findById: () => ({ select: () => ({ lean: async () => chatById }) }),
  },
}));
const msgFindOne = jest.fn();
const msgAggregate = jest.fn(async () => [] as any[]);
const msgFind = jest.fn();
const msgCreate = jest.fn(async (d: any) => d);
jest.mock("../../src/app/modules/message/message.model", () => ({
  Message: {
    findOne: (...a: any[]) => msgFindOne(...a),
    aggregate: (...a: any[]) => (msgAggregate as any)(...a),
    find: (...a: any[]) => {
      msgFind(...a);
      return { sort: async () => [] };
    },
    create: (...a: any[]) => (msgCreate as any)(...a),
  },
}));
jest.mock("../../src/helpers/socketHelper", () => ({ userRoom: (id: string) => `user:${id}` }));

// ---------- notification ----------
const notifCreate = jest.fn(async (d: any) => d);
const notifFindOneAndUpdate = jest.fn(async () => null);
const notifInsertMany = jest.fn(async (docs: any[]) => docs);
let notifDistinct: string[] = [];
const notifCalls: Call[] = [];
jest.mock("../../src/app/modules/notification/notification.model", () => ({
  Notification: {
    create: (...a: any[]) => (notifCreate as any)(...a),
    findOneAndUpdate: (...a: any[]) => (notifFindOneAndUpdate as any)(...a),
    insertMany: (...a: any[]) => (notifInsertMany as any)(...a),
    distinct: async () => notifDistinct,
    find: (...args: any[]) => (notifCalls.push({ name: "Notification.find", args }), chain([], notifCalls)),
    updateMany: jest.fn(),
    countDocuments: jest.fn(),
  },
}));

// ---------- users / push / broadcast ----------
let users: any[] = [];
const userFind = jest.fn(() => ({ select: () => ({ lean: async () => users, then: (r: any) => r(users) }) }));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...a: any[]) => (userFind as any)(...a),
    findById: () => ({
      select: () => {
        const row = Promise.resolve({ _id: A }) as any;
        row.lean = async () => ({ _id: A, role: "SUPER_ADMIN" });
        return row;
      },
    }),
    updateMany: jest.fn(async () => ({})),
  },
  deviceTokensOf: (rows: any[]) => [
    ...new Set(rows.flatMap((u: any) => [u.fcmToken, ...(u.fcmTokens ?? [])].filter(Boolean))),
  ],
  removeInvalidFcmTokens: jest.fn(async () => undefined),
}));
jest.mock("../../src/app/modules/push_notification/push_notification.model", () => ({
  PushNotification: { create: jest.fn(async (d: any) => d) },
}));
const sendNotifications = jest.fn(async () => ({}));
const emitToUsers = jest.fn();
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: (...a: any[]) => (sendNotifications as any)(...a),
  emitToUsers: (...a: any[]) => emitToUsers(...a),
}));
const fcmSend = jest.fn(async () => ({ successCount: 1, failureCount: 0, invalidTokens: [] }));
jest.mock("../../src/helpers/firebaseHelperFMC", () => ({
  FirebaseHelperFMC: { sendNotificationToUsers: (...a: any[]) => (fcmSend as any)(...a) },
}));
jest.mock("../../src/queue/notification.queue", () => ({
  SEND_BROADCAST_JOB: "b",
  notificationQueue: { add: jest.fn() },
}));
let broadcastDoc: any;
jest.mock("../../src/app/modules/broadcast_notification/broadcast.model", () => ({
  BroadcastNotification: { findById: async () => broadcastDoc },
}));

import { ChatService } from "../../src/app/modules/chat/chat.service";
import { MessageService } from "../../src/app/modules/message/message.service";
import { NotificationService } from "../../src/app/modules/notification/notification.service";
import { PushNotificationServices } from "../../src/app/modules/push_notification/push_notification.service";
import { BroadcastNotificationService } from "../../src/app/modules/broadcast_notification/broadcast.service";

beforeEach(() => {
  jest.clearAllMocks();
  chatRows = [];
  chatCalls.length = 0;
  notifCalls.length = 0;
  notifDistinct = [];
  users = [];
  chatById = { _id: A, participants: [A, B] };
});

describe("chat", () => {
  it.each([
    [[A, "not-an-id"]],
    [[A, A]],
    [[A, "{\"$ne\":null}"]],
  ])("createChat rejects bad / self participant %j with 400", async (pair) => {
    await expect(ChatService.createChatToDB(pair)).rejects.toMatchObject({ statusCode: 400 });
    expect(chatCreate).not.toHaveBeenCalled();
  });

  it("createChat matches the exact pair, not any chat that contains both", async () => {
    await ChatService.createChatToDB([A, B]);
    expect((chatFindOne.mock.calls[0] as any[])[0]).toEqual({
      participants: { $all: [A, B], $size: 2 },
    });
  });

  it("chat list: last messages in ONE aggregate (no N+1 findOne per chat)", async () => {
    const mk = (id: string) => ({ _id: id, participants: [{ _id: B }], toObject: () => ({ _id: id }) });
    chatRows = [mk("c1"), mk("c2"), mk("c3")];
    msgAggregate.mockResolvedValue([{ _id: "c2", text: "hi", createdAt: 1, sender: B }]);
    const list: any[] = await ChatService.getChatFromDB({ id: A }, "");
    expect(msgFindOne).not.toHaveBeenCalled();
    expect(msgAggregate).toHaveBeenCalledTimes(1);
    expect(list.find((c) => c._id === "c2").lastMessage).toMatchObject({ text: "hi" });
    expect(list.find((c) => c._id === "c1").lastMessage).toBeNull();
  });

  it("chat search matches real name fields (old code searched a non-existent `name`)", async () => {
    await ChatService.getChatFromDB({ id: A }, "jan");
    const populate = chatCalls.find((c) => c.name === "populate")!.args[0];
    expect(populate.match.$or).toEqual([
      { firstName: { $regex: "jan", $options: "i" } },
      { middleName: { $regex: "jan", $options: "i" } },
      { lastName: { $regex: "jan", $options: "i" } },
    ]);
    expect(populate.match.name).toBeUndefined();
  });
});

describe("message", () => {
  it("12-char strings that ObjectId.isValid accepts are rejected", async () => {
    await expect(
      MessageService.getMessageFromDB("{\"$ne\":null}", { id: A, role: "SUPER_ADMIN" }),
    ).rejects.toThrow("Invalid chat id");
  });

  it("history is bounded: default newest 1000, ?page/limit honoured, limit capped", async () => {
    await MessageService.getMessageFromDB(A, { id: A, role: "USER" });
    expect(msgFind.mock.calls[0][2]).toEqual({ skip: 0, limit: 1000 });
    await MessageService.getMessageFromDB(A, { id: A, role: "USER" }, { page: "2", limit: "50" });
    expect(msgFind.mock.calls[1][2]).toEqual({ skip: 50, limit: 50 });
    await MessageService.getMessageFromDB(A, { id: A, role: "USER" }, { limit: "999999" });
    expect(msgFind.mock.calls[2][2]).toEqual({ skip: 0, limit: 1000 });
  });

  it("rejects an oversized or empty message", async () => {
    await expect(
      MessageService.sendMessageToDB({ chatId: A, text: "x".repeat(5001) }, { id: A, role: "USER" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      MessageService.sendMessageToDB({ chatId: A, text: "   " }, { id: A, role: "USER" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(msgCreate).not.toHaveBeenCalled();
  });
});

describe("notification", () => {
  it.each(["USER", "DRIVER"])("%s can't create (spoof admin notifications to anyone)", async (role) => {
    await expect(
      NotificationService.createNotificationIntoDB(
        { text: "Your account is locked, call +1...", receiver: B, type: "admin" } as any,
        { id: A, role },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(notifCreate).not.toHaveBeenCalled();
  });

  it("staff create: only known fields, sender from token, read can't be preset", async () => {
    await NotificationService.createNotificationIntoDB(
      {
        text: "t",
        description: "d",
        receiver: B,
        referenceId: "r",
        screen: "booking",
        type: "admin",
        read: true,
        sender: B,
        $where: "x",
      } as any,
      { id: A, role: "SUPER_ADMIN" },
    );
    expect(notifCreate.mock.calls[0][0]).toEqual({
      text: "t",
      description: "d",
      receiver: B,
      referenceId: "r",
      screen: "booking",
      type: "admin",
      sender: A,
    });
  });

  it("staff create: bad receiver -> 400", async () => {
    await expect(
      NotificationService.createNotificationIntoDB({ text: "t", receiver: "x" } as any, {
        id: A,
        role: "SUPER_ADMIN",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("mark read: bad id -> 400 without a DB call", async () => {
    await expect(NotificationService.readNotificationIntoDB({ id: A }, "nope")).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(notifFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("list: limit capped at 100, always scoped to the caller", async () => {
    await NotificationService.getNotificationsFromDB({ id: A }, { limit: "100000", receiver: B });
    expect(notifCalls[0].args[0]).toEqual({ receiver: A });
    expect(notifCalls.find((c) => c.name === "limit")!.args[0]).toBe(100);
  });
});

describe("push / broadcast", () => {
  it("creating a push record does not scan every user of the role", async () => {
    await PushNotificationServices.createPushNotificationIntoDB(
      { title: "t", message: "m", role: "USER" } as any,
      { id: A },
    );
    expect(userFind).not.toHaveBeenCalled();
  });

  it("broadcast: one user query, batched inserts (no sequential per-user writes)", async () => {
    users = Array.from({ length: 2500 }, (_, i) => ({ _id: `u${i}`, fcmToken: i % 2 ? `t${i}` : null }));
    broadcastDoc = {
      _id: "bc1",
      title: "T",
      description: "D",
      audience: ["ALL"],
      sentBy: A,
      status: "queued",
      save: jest.fn(),
    };
    await BroadcastNotificationService.processBroadcast("bc1");
    expect(userFind).toHaveBeenCalledTimes(1);
    expect(sendNotifications).not.toHaveBeenCalled();
    expect(notifInsertMany).toHaveBeenCalledTimes(3);
    expect(notifInsertMany.mock.calls.reduce((n, c) => n + c[0].length, 0)).toBe(2500);
    expect((fcmSend.mock.calls[0] as any[])[0].tokens).toHaveLength(1250);
    expect(broadcastDoc.status).toBe("sent");
  });

  it("broadcast retry does not notify users who already got it", async () => {
    users = [{ _id: "u1" }, { _id: "u2" }, { _id: "u3" }];
    notifDistinct = ["u1", "u2"];
    broadcastDoc = { _id: "bc1", title: "T", description: "D", audience: ["USER"], sentBy: A, status: "failed", save: jest.fn() };
    await BroadcastNotificationService.processBroadcast("bc1");
    const inserted = notifInsertMany.mock.calls.flatMap((c) => c[0]);
    expect(inserted.map((n: any) => String(n.receiver))).toEqual(["u3"]);
    // push was already sent before in-app rows started being written: don't re-push
    expect(fcmSend).not.toHaveBeenCalled();
  });
});
