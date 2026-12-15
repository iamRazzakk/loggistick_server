// QA-08: every trip status change pushes the rider and the driver from one
// place (emitBookingStatus), never the person who made the change.
const sendNotifications = jest.fn(async (..._a: any[]) => ({}));
const sendPushNotification = jest.fn(async (..._a: any[]) => undefined);
const emitToUsers = jest.fn();
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: (...a: any[]) => sendNotifications(...a),
  sendPushNotification: (...a: any[]) => sendPushNotification(...a),
  emitToUsers: (...a: any[]) => emitToUsers(...a),
}));

const sentMessages: any[] = [];
const fakeMessaging = {
  sendEachForMulticast: jest.fn(async (msg: any) => {
    sentMessages.push(msg);
    return {
      successCount: 1,
      failureCount: 3,
      responses: [
        { success: true },
        { success: false, error: { code: "messaging/registration-token-not-registered" } },
        { success: false, error: { code: "messaging/server-unavailable" } },
        { success: false, error: { code: "messaging/invalid-argument" } },
      ],
    };
  }),
};
jest.mock("../../src/firebase", () => ({ getFirebaseMessaging: () => fakeMessaging }));

import { emitBookingStatus } from "../../src/app/modules/booking/booking.events";
import { ANDROID_CHANNEL_ID, FirebaseHelperFMC } from "../../src/helpers/firebaseHelperFMC";

const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const booking = (status: string) => ({ _id: BOOKING, userId: RIDER, driverId: DRIVER, bookingStatus: status });

beforeEach(() => {
  sendPushNotification.mockClear();
  sendNotifications.mockClear();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

const pushedTo = () => sendPushNotification.mock.calls.map((c) => c[0].userIds);

it.each(["assigned", "in-progress", "confirmed", "trip-started", "trip-completed", "completed", "cancelled", "no-show"])(
  "status %s: rider and driver get a push with the trip id",
  async (status) => {
    await emitBookingStatus(booking(status));
    expect(pushedTo().sort()).toEqual([RIDER, DRIVER].sort());
    expect(sendPushNotification.mock.calls[0][0].data).toMatchObject({
      screen: "booking",
      tripId: BOOKING,
      referenceId: BOOKING,
      bookingStatus: status,
      type: status === "cancelled" ? "trip.cancelled" : "trip.status",
    });
  },
);

it("the person who made the change gets no push", async () => {
  await emitBookingStatus(booking("in-progress"), undefined, DRIVER);
  expect(pushedTo()).toEqual([RIDER]);
});

it("driver: null means the driver gets only the live event", async () => {
  const c = { title: "Co-pay received", body: "Thanks" };
  await emitBookingStatus(booking("completed"), { rider: c, driver: null });
  expect(pushedTo()).toEqual([RIDER]);
});

it("a failed push never breaks the trip update", async () => {
  sendPushNotification.mockRejectedValueOnce(new Error("redis down"));
  await expect(emitBookingStatus(booking("assigned"))).resolves.toBeUndefined();
});

describe("FCM message", () => {
  it("has a visible notification + data, high priority, the Android channel and APNs alert priority", async () => {
    const out = await FirebaseHelperFMC.sendNotificationToUsers({
      tokens: ["ok", "dead", "busy", "bad"],
      title: "Driver on the way",
      body: "Heading to you",
      data: { tripId: BOOKING },
    });
    const msg = sentMessages.slice(-1)[0];
    expect(msg.notification).toEqual({ title: "Driver on the way", body: "Heading to you" });
    expect(msg.data).toEqual({ tripId: BOOKING });
    expect(msg.android).toMatchObject({ priority: "high", notification: { channelId: ANDROID_CHANNEL_ID } });
    expect(msg.apns.headers["apns-priority"]).toBe("10");
    expect(out).toMatchObject({ invalidTokens: ["dead"], retryableTokens: ["busy"] });
  });
});
