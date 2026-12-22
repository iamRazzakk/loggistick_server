/**
 * Push / in-app / socket notification text for trips, built from the trip's
 * own data (trip number, date, pickup time, rider and driver names, amount).
 * The rider and the driver each get their own wording.
 */
import { format, isValid, parseISO } from "date-fns";
import { User } from "../user";

export type NotificationCopy = { title: string; body: string };
export type Audience = "rider" | "driver";

export type TripNotificationContext = {
  tripNo: string;
  /** e.g. "12/05/2026" (empty when the trip has no date). */
  date: string;
  /** e.g. "10:30 AM" (empty when the trip has no pickup time). */
  time: string;
  riderName: string;
  driverName: string;
  /** e.g. "$12.50" (empty when there is no amount). */
  amount: string;
  reason: string;
};

type BookingLike = {
  _id: unknown;
  userId?: unknown;
  driverId?: unknown;
  serviceDate?: string;
  pickupTime?: string;
  passengerCoPay?: number | null;
  noShowReason?: string | null;
};

type NamedUser = { firstName?: string; middleName?: string; lastName?: string };

const fullName = (user?: NamedUser | null) =>
  [user?.firstName, user?.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

const idOf = (value: unknown) => {
  if (value == null) return "";
  const nested = (value as { _id?: unknown })._id;
  return String(nested ?? value);
};

/** QA 2026-12-19: the canonical trip number everywhere: "LOGISS-30D91E". */
export const tripNumber = (bookingId: unknown) => {
  const short = idOf(bookingId).slice(-6).toUpperCase();
  return short ? `LOGISS-${short}` : "";
};

/** Trip date as the client wants it everywhere: MM/DD/YYYY. */
export const shortDate = (serviceDate?: string) => {
  if (!serviceDate) return "";
  const parsed = parseISO(serviceDate);
  return isValid(parsed) ? format(parsed, "MM/dd/yyyy") : serviceDate;
};

export const formatMoney = (amount?: number | null) =>
  amount != null && Number.isFinite(amount) && amount > 0
    ? `$${amount.toFixed(2)}`
    : "";

/** Loads the rider's and driver's names and builds the context. */
export const buildTripContext = async (
  booking: BookingLike,
  extra: { reason?: string | null; amount?: number | null } = {},
): Promise<TripNotificationContext> => {
  const ids = [idOf(booking.userId), idOf(booking.driverId)].filter(Boolean);
  const users = ids.length
    ? await User.find({ _id: { $in: ids } })
        .select("firstName middleName lastName")
        .lean<(NamedUser & { _id: unknown })[]>()
    : [];
  const nameOf = (id: unknown) =>
    fullName(users.find((u) => String(u._id) === idOf(id)));

  return {
    tripNo: tripNumber(booking._id),
    date: shortDate(booking.serviceDate),
    time: booking.pickupTime?.trim() ?? "",
    riderName: nameOf(booking.userId) || "your passenger",
    driverName: nameOf(booking.driverId) || "Your driver",
    amount: formatMoney(extra.amount ?? booking.passengerCoPay),
    reason:
      extra.reason?.trim() ||
      booking.noShowReason?.trim() ||
      "Passenger did not show up",
  };
};

/** "on 12/05/2026 at 10:30 AM" / "on 12/05/2026" / "at 10:30 AM" / "". */
const when = (c: TripNotificationContext) =>
  [c.date && `on ${c.date}`, c.time && `at ${c.time}`]
    .filter(Boolean)
    .join(" ");

const withWhen = (c: TripNotificationContext) =>
  when(c) ? ` ${when(c)}` : "";

/** Text for a trip whose status just changed. */
export const tripStatusCopy = (
  status: string | undefined,
  audience: Audience,
  c: TripNotificationContext,
): NotificationCopy => {
  const trip = `trip #${c.tripNo}`;
  const rider = audience === "rider";
  switch (status) {
    // Dispatch approved / rejected a booking the rider made in the app.
    case "approved":
      return rider
        ? {
            title: "Booking approved",
            body: `Your trip${withWhen(c)} is approved (${trip}).`,
          }
        : {
            title: `Trip #${c.tripNo} approved`,
            body: `The trip with ${c.riderName}${withWhen(c)} is approved.`,
          };
    case "rejected":
      return rider
        ? {
            title: "Booking not approved",
            body: `Your trip${withWhen(c)} was not approved. Contact dispatch for help.`,
          }
        : {
            title: `Trip #${c.tripNo} not approved`,
            body: `The trip with ${c.riderName}${withWhen(c)} was not approved.`,
          };
    case "assigned":
      return rider
        ? {
            title: "Driver assigned",
            body: `${c.driverName} will pick you up${withWhen(c)} (${trip}).`,
          }
        : {
            title: "New trip assigned",
            body: `Pick up ${c.riderName}${withWhen(c)} (${trip}).`,
          };
    case "in-progress":
      return rider
        ? {
            title: `${c.driverName} is on the way`,
            body: `Your driver is heading to your pickup location for ${trip}.`,
          }
        : {
            title: `Trip #${c.tripNo} started`,
            body: `Head to ${c.riderName}'s pickup location.`,
          };
    case "confirmed":
      return rider
        ? {
            title: `${c.driverName} has arrived`,
            body: `Your driver is waiting at the pickup location (${trip}).`,
          }
        : {
            title: `Arrived for trip #${c.tripNo}`,
            body: `${c.riderName} has been told you are at the pickup location.`,
          };
    case "trip-started":
      return rider
        ? {
            title: "You've been picked up",
            body: `${c.driverName} has started ${trip}.`,
          }
        : {
            title: `Trip #${c.tripNo} in progress`,
            body: `${c.riderName} is on board.`,
          };
    case "trip-completed":
      return rider
        ? {
            title: `Trip #${c.tripNo} completed`,
            body: c.amount
              ? `You have arrived at your destination. Co-pay: ${c.amount}.`
              : "You have arrived at your destination.",
          }
        : {
            title: `Trip #${c.tripNo} drop-off done`,
            body: `${c.riderName} has been dropped off.`,
          };
    case "completed":
      return rider
        ? {
            title: `Trip #${c.tripNo} complete`,
            body: `Thank you for riding with ${c.driverName}.`,
          }
        : {
            title: `Trip #${c.tripNo} complete`,
            body: `The trip with ${c.riderName} is closed.`,
          };
    case "cancelled":
      return rider
        ? {
            title: `Trip #${c.tripNo} cancelled`,
            body: `Your trip${withWhen(c)} has been cancelled.`,
          }
        : {
            title: `Trip #${c.tripNo} cancelled`,
            body: `The trip with ${c.riderName}${withWhen(c)} has been cancelled.`,
          };
    case "no-show":
      return rider
        ? {
            title: `Trip #${c.tripNo} marked as no-show`,
            body: `Reason: ${c.reason}`,
          }
        : {
            title: `Trip #${c.tripNo} marked as no-show`,
            body: `${c.riderName}. Reason: ${c.reason}`,
          };
    default:
      return {
        title: `Trip #${c.tripNo} updated`,
        body: `Status: ${status ?? "updated"}.`,
      };
  }
};

/** Text for a trip whose details (not status) changed. */
export const tripDetailsUpdatedCopy = (
  audience: Audience,
  c: TripNotificationContext,
): NotificationCopy => ({
  title: `Trip #${c.tripNo} updated`,
  body:
    audience === "rider"
      ? `Your trip${withWhen(c)} was updated.`
      : `The trip with ${c.riderName}${withWhen(c)} was updated.`,
});

/** Text for a driver who was taken off a trip. */
export const tripUnassignedCopy = (
  c: TripNotificationContext,
): NotificationCopy => ({
  title: `Trip #${c.tripNo} removed`,
  body: `You are no longer assigned to the trip with ${c.riderName}${withWhen(c)}.`,
});

/** Text for a paid co-pay. */
export const copayPaidCopy = (
  audience: Audience,
  c: TripNotificationContext,
): NotificationCopy => ({
  title: "Co-pay paid",
  body:
    audience === "rider"
      ? c.amount
        ? `${c.amount} was paid for trip #${c.tripNo}.`
        : `The co-pay for trip #${c.tripNo} was paid.`
      : `${c.riderName} paid the co-pay for trip #${c.tripNo}.`,
});
