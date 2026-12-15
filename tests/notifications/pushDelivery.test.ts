// QA-08 (client register 2026-12-14): trip pushes reach every device, from
// one place, for every status; temporary FCM failures are re-sent only to
// the devices that failed.

const queueAdd = jest.fn(async (..._a: any[]) => ({}));
jest.mock("../../src/queue/pushNotification.queue", () => ({
  SEND_PUSH_NOTIFICATION_JOB: "send-push-notification",
  pushNotificationQueue: { add: (...a: any[]) => queueAdd(...a) },
}));

const fcmSend = jest.fn();
jest.mock("../../src/helpers/firebaseHelperFMC", () => ({
  FirebaseHelperFMC: { sendNotificationToUsers: (...a: any[]) => fcmSend(...a) },
}));

let users: any[] = [];
const userFind = jest.fn();
const updateMany = jest.fn(async (..._a: any[]) => ({}));
const updateOne = jest.fn(async (..._a: any[]) => ({}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    find: (...a: any[]) => {
      userFind(...a);
      return { select: () => ({ lean: async () => users }) };
    },
    updateMany: (...a: any[]) => updateMany(...a),
    updateOne: (...a: any[]) => updateOne(...a),
  },
}));

import {
  assignFcmToken,
  clearFcmToken,
  deviceTokensOf,
  MAX_DEVICES_PER_USER,
} from "../../src/app/modules/user/fcmToken";
import { processPushJob, PUSH_RETRY_LIMIT } from "../../src/helpers/pushDelivery";

beforeEach(() => {
  users = [];
  fcmSend.mockReset();
  userFind.mockClear();
  queueAdd.mockClear();
  updateMany.mockClear();
  updateOne.mockClear();
});

describe("device tokens (several devices per user)", () => {
  it("collects every device, unique, without placeholders", () => {
    expect(
      deviceTokensOf([
        { fcmToken: "phone", fcmTokens: ["tablet", "phone"] },
        { fcmToken: null, fcmTokens: ["old-phone", "test_fcm_token"] },
        { fcmToken: "x" },
      ]),
    ).toEqual(["phone", "tablet", "old-phone", "x"]);
  });

  it("login adds the device (newest last, capped) and takes it from any other user", async () => {
    expect(await assignFcmToken("u1", " tok ")).toBe(true);
    expect(updateMany.mock.calls).toEqual([
      [{ _id: { $ne: "u1" }, fcmToken: "tok" }, { $set: { fcmToken: null } }],
      [{ _id: { $ne: "u1" }, fcmTokens: "tok" }, { $pull: { fcmTokens: "tok" } }],
    ]);
    expect(updateOne.mock.calls.slice(-1)[0]).toEqual([
      { _id: "u1" },
      { $set: { fcmToken: "tok" }, $push: { fcmTokens: { $each: ["tok"], $slice: -MAX_DEVICES_PER_USER } } },
    ]);
    expect(await assignFcmToken("u1", "test_fcm_token")).toBe(false);
  });

  it("logout removes only that device; without a token, all of them", async () => {
    await clearFcmToken("u1", "tok");
    expect(updateOne.mock.calls).toEqual([
      [{ _id: "u1" }, { $pull: { fcmTokens: "tok" } }],
      [{ _id: "u1", fcmToken: "tok" }, { $set: { fcmToken: null } }],
    ]);
    updateOne.mockClear();
    await clearFcmToken("u1");
    expect(updateOne.mock.calls).toEqual([[{ _id: "u1" }, { $set: { fcmToken: null, fcmTokens: [] } }]]);
  });
});

describe("push job", () => {
  const job = { userIds: ["u1", "u2"], title: "Driver on the way", body: "…", data: { event: "trip.status", referenceId: "b1" } };

  it("sends to every device of every user who allows push", async () => {
    users = [{ fcmToken: "a", fcmTokens: ["a", "b"] }, { fcmTokens: ["c"] }];
    fcmSend.mockResolvedValue({ successCount: 3, failureCount: 0, invalidTokens: [], retryableTokens: [] });
    await processPushJob("j1", job);
    expect(userFind.mock.calls.slice(-1)[0][0]).toMatchObject({
      _id: { $in: ["u1", "u2"] },
      isBanned: false,
      isPushNotificationEnabled: { $ne: false },
    });
    expect(fcmSend.mock.calls[0][0]).toMatchObject({ tokens: ["a", "b", "c"], title: "Driver on the way" });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("drops dead tokens and re-sends a temporary failure only to the failed device", async () => {
    users = [{ fcmTokens: ["a", "b", "c"] }];
    fcmSend.mockResolvedValue({ successCount: 1, failureCount: 2, invalidTokens: ["b"], retryableTokens: ["c"] });
    await processPushJob("j1", job);
    expect(updateMany.mock.calls.map((c) => c[0])).toEqual([
      { fcmToken: { $in: ["b"] } },
      { fcmTokens: { $in: ["b"] } },
    ]);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [, data, opts] = queueAdd.mock.calls[0];
    expect(data).toMatchObject({ tokens: ["c"], retry: 1, title: job.title });
    expect(opts.delay).toBeGreaterThan(0);
  });

  it("a retry uses only its devices and stops after the limit", async () => {
    fcmSend.mockResolvedValue({ successCount: 0, failureCount: 1, invalidTokens: [], retryableTokens: ["c"] });
    await processPushJob("j2", { ...job, tokens: ["c"], retry: PUSH_RETRY_LIMIT });
    expect(userFind).not.toHaveBeenCalled(); // no lookup needed
    expect(fcmSend.mock.calls[0][0].tokens).toEqual(["c"]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("nobody with a device: nothing is sent", async () => {
    users = [{ fcmToken: null }];
    expect(await processPushJob("j3", job)).toEqual({ sent: 0 });
    expect(fcmSend).not.toHaveBeenCalled();
  });
});
