/**
 * Live event for a driver taken off a trip by staff (reassigned to someone
 * else, or unassigned). Used by the single trip edit (PATCH /booking/:id).
 *
 * QA-14 one pipeline: the push and the notification-list entry for this come
 * from notify("trip.driver_removed") (booking.notify.ts); this only tells the
 * driver's app to drop the trip from their schedule right away.
 *
 * Never throws: the trip is already saved.
 */
import { emitToUsers } from "../../../helpers/notificationsHelper";
import { BOOKING_STATUS_EVENT, BookingStatusEvent } from "./booking.events";
import { TripNotificationContext, tripUnassignedCopy } from "./booking.notificationCopy";

type TripRef = { _id: unknown; bookingStatus?: string };

export const notifyDriverRemoved = async (
  booking: TripRef,
  driverId: string,
  actorId: string | undefined,
  ctx: TripNotificationContext,
) => {
  const event: BookingStatusEvent = {
    bookingId: String(booking._id),
    bookingStatus: booking.bookingStatus ?? "",
    driverRemoved: true,
    actorId,
    ...tripUnassignedCopy(ctx),
  };
  emitToUsers(driverId, BOOKING_STATUS_EVENT, event);
};
