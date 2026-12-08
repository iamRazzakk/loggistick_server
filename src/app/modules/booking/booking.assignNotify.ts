/**
 * Notices for drivers when staff put them on a trip or take them off one.
 * Used by the single trip edit (PATCH /booking/:id) and by bulk assign.
 *
 * None of these throw: the trip is already saved, so a failed notice is
 * logged and never turns the request (or the bulk-assign job) into an error.
 */
import { Types } from "mongoose";
import {
  emitToUsers,
  sendNotifications,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { errorLogger } from "../../../shared/logger";
import { BOOKING_STATUS_EVENT, BookingStatusEvent } from "./booking.events";
import {
  NotificationCopy,
  TripNotificationContext,
  tripUnassignedCopy,
} from "./booking.notificationCopy";

type TripRef = { _id: unknown; bookingStatus?: string };

const safely = async (what: string, run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    errorLogger.error(`Trip notice failed (${what})`, error);
  }
};

/** A Notification document's sender/receiver must be an ObjectId. */
const toObjectId = (id: unknown) => {
  const value = id == null ? "" : String(id);
  return Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : undefined;
};

/** Add a trip notice to someone's in-app notification list (sent live too). */
export const recordTripNotice = (
  booking: TripRef,
  receiverId: unknown,
  senderId: unknown,
  copy: NotificationCopy,
) =>
  safely("in-app notification", async () => {
    const receiver = toObjectId(receiverId);
    if (!receiver) return;
    await sendNotifications({
      text: copy.title,
      description: copy.body,
      sender: toObjectId(senderId) ?? receiver,
      receiver,
      referenceId: String(booking._id),
      screen: "booking",
      type: "user",
    });
  });

/**
 * A driver taken off a trip (reassigned to someone else, or unassigned):
 * live socket event, push, and an entry in their notification list, so the
 * trip disappears from their schedule and they know why.
 */
export const notifyDriverRemoved = async (
  booking: TripRef,
  driverId: string,
  actorId: string | undefined,
  ctx: TripNotificationContext,
) => {
  const copy = tripUnassignedCopy(ctx);
  const event: BookingStatusEvent = {
    bookingId: String(booking._id),
    bookingStatus: booking.bookingStatus ?? "",
    driverRemoved: true,
    actorId,
    ...copy,
  };
  emitToUsers(driverId, BOOKING_STATUS_EVENT, event);
  await safely("driver removed push", () =>
    sendPushNotification({
      userIds: driverId,
      ...copy,
      data: {
        screen: "booking",
        referenceId: String(booking._id),
        bookingStatus: booking.bookingStatus ?? "",
      },
    }),
  );
  await recordTripNotice(booking, driverId, actorId, copy);
};
