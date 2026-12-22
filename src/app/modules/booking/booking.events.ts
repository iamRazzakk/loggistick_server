import { Types } from "mongoose";
import {
  emitToUsers,
  sendNotifications,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { logger } from "../../../shared/logger";
import { USER_ROLES } from "../../../enums/user";

/**
 * Socket event sent to the rider and the driver whenever a trip's status or
 * payment changes. Payload: see `BookingStatusEvent`.
 */
export const BOOKING_STATUS_EVENT = "booking:status";

export type BookingStatusEvent = {
  bookingId: string;
  bookingStatus: string;
  paymentStatus?: string;
  /** Short text the app can show as-is (e.g. "Your driver has arrived"). */
  title: string;
  body: string;
  driverArrivedAt?: string;
  driverPicupAt?: string;
  driverDropOffAt?: string;
  /** Who made the change; the app shows no banner to this user. */
  actorId?: string;
  /** Sent to a driver who was taken off this trip (reassigned/unassigned). */
  driverRemoved?: boolean;
};

type BookingLike = {
  _id: unknown;
  userId?: unknown;
  driverId?: unknown;
  bookingStatus?: string;
  paymentStatus?: string;
  driverArrivedAt?: string;
  driverPicupAt?: string;
  driverDropOffAt?: string;
};

/** Rider-facing wording for each status (driver gets the same event). */
const STATUS_COPY: Record<string, { title: string; body: string }> = {
  assigned: {
    title: "Driver assigned",
    body: "A driver has been assigned to your trip.",
  },
  "in-progress": {
    title: "Driver on the way",
    body: "Your driver is heading to your pickup location.",
  },
  confirmed: {
    title: "Your driver has arrived",
    body: "Your driver is waiting at the pickup location.",
  },
  "trip-started": {
    title: "You've been picked up",
    body: "Your trip has started.",
  },
  "trip-completed": {
    title: "Trip completed",
    body: "You have arrived at your destination.",
  },
  completed: {
    title: "Trip completed",
    body: "Your trip is complete. Thank you for riding with us.",
  },
  cancelled: {
    title: "Trip cancelled",
    body: "Your trip has been cancelled.",
  },
  "no-show": {
    title: "Trip marked as no-show",
    body: "The driver marked this trip as a no-show.",
  },
};

export const bookingStatusCopy = (status?: string) =>
  STATUS_COPY[status ?? ""] ?? {
    title: "Trip updated",
    body: `Your trip status is now ${status ?? "updated"}.`,
  };

type Copy = { title: string; body: string };
/**
 * One text for both, or each its own (rider / driver). `driver: null`: the
 * driver still gets the live status event, but no list entry / push.
 */
export type BookingStatusCopy = Copy | { rider: Copy; driver: Copy | null };

/** Rider / driver of the trip whose bell row + push come from notify(). */
export type TripAudience = "rider" | "driver";

export type BookingStatusOptions = {
  /**
   * QA-14 one pipeline: these people already get this change from notify()
   * (Notification Management catalog), so here they get only the live
   * `booking:status` event (their screens reload), no list entry and no push.
   */
  coveredByNotify?: readonly TripAudience[];
};

/** Notification sender/receiver are ObjectIds; anything else is skipped. */
const toObjectId = (id: unknown) => {
  const value = id == null ? "" : String(id);
  return Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : undefined;
};

/**
 * Tell the rider and the driver that the trip changed: live by socket, the
 * same text saved in their notification list (so it is still there after
 * the app was closed), and a push (FCM) to their devices so it also arrives
 * when the app is in the background, locked or closed (QA-08). The person who
 * made the change gets the socket event (to refresh their screen) but no list
 * entry and no push. Audiences in `coveredByNotify` get the socket event only:
 * notify() sends their notice (one notice per change, QA-14).
 *
 * Never throws: the trip is already saved, a failed notice is only logged.
 */
export const emitBookingStatus = async (
  booking: BookingLike,
  copy: BookingStatusCopy = bookingStatusCopy(booking.bookingStatus),
  actorId?: string,
  options: BookingStatusOptions = {},
) => {
  const covered = new Set(options.coveredByNotify ?? []);
  const base = {
    bookingId: String(booking._id),
    bookingStatus: booking.bookingStatus ?? "",
    paymentStatus: booking.paymentStatus,
    driverArrivedAt: booking.driverArrivedAt,
    driverPicupAt: booking.driverPicupAt,
    driverDropOffAt: booking.driverDropOffAt,
    actorId,
  };
  const forRider = "rider" in copy ? copy.rider : copy;
  const forDriver = "driver" in copy ? copy.driver : copy;
  const payload = (c: Copy): BookingStatusEvent => ({ ...base, ...c });
  emitToUsers(booking.userId, BOOKING_STATUS_EVENT, payload(forRider));
  emitToUsers(
    booking.driverId,
    BOOKING_STATUS_EVENT,
    payload(forDriver ?? bookingStatusCopy(booking.bookingStatus)),
  );

  const riderId = toObjectId(booking.userId);
  const driverId = toObjectId(booking.driverId);
  const actor = toObjectId(actorId);
  const save = async (receiver: Types.ObjectId | undefined, c: Copy, other?: Types.ObjectId) => {
    if (!receiver || !c.title || (actor && receiver.equals(actor))) return;
    const event =
      booking.bookingStatus === "cancelled" ? "trip.cancelled" : "trip.status";
    try {
      await sendNotifications({
        text: c.title,
        description: c.body,
        sender: actor ?? other ?? receiver,
        receiver,
        recipientRole:
          driverId && receiver.equals(driverId) ? USER_ROLES.DRIVER : USER_ROLES.USER,
        referenceId: String(booking._id),
        screen: "booking",
        type: "user",
        event,
      });
    } catch (error) {
      logger.error(`Saving trip notice failed: ${error}`);
    }
    try {
      await sendPushNotification({
        userIds: String(receiver),
        title: c.title,
        body: c.body,
        data: {
          screen: "booking",
          type: event,
          event,
          referenceId: String(booking._id),
          tripId: String(booking._id),
          bookingStatus: booking.bookingStatus ?? "",
        },
      });
    } catch (error) {
      logger.error(`Queueing trip push failed: ${error}`);
    }
  };
  await Promise.all([
    covered.has("rider") ? Promise.resolve() : save(riderId, forRider, driverId),
    forDriver && !covered.has("driver") ? save(driverId, forDriver, riderId) : Promise.resolve(),
  ]);
};
