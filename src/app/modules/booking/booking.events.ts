import { emitToUsers } from "../../../helpers/notificationsHelper";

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
/** One text for both, or each its own (rider / driver). */
export type BookingStatusCopy = Copy | { rider: Copy; driver: Copy };

/** Tell the rider and the driver (live, by socket) that the trip changed. */
export const emitBookingStatus = (
  booking: BookingLike,
  copy: BookingStatusCopy = bookingStatusCopy(booking.bookingStatus),
  actorId?: string,
) => {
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
  emitToUsers(booking.driverId, BOOKING_STATUS_EVENT, payload(forDriver));
};
