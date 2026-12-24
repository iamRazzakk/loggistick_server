import { format } from "date-fns";
import { USER_ROLES } from "../../../enums/user";
import { IBooking } from "./booking.interface";
import type { TripQuote } from "./pricing/tripQuote";
import { tripNumber } from "./booking.notificationCopy";
import { paymentLabelOf } from "./pricing/paymentLabel";

const FARE_KEYS = [
  "totalPrice",
  "organizationContribution",
  "pricingLegs",
  "fundingSourceCharge",
] as const;

/**
 * Super-admin-only status. Stored on every booking as "completed"
 * (`adminStatus`, select: false). Only super admin ever receives it.
 */
export const ADMIN_STATUS = "completed" as const;

const textOrNull = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * QA 2026-12-22: the vehicle the apps show. Null until a driver with a
 * vehicle is on the trip (never a placeholder), and null again after unassign.
 */
export const bookingVehicleOf = (booking: {
  driverId?: unknown;
  vehicle?: unknown;
}): { make: string | null; model: string | null; color: string | null; plate: string | null } | null => {
  if (!booking.driverId) return null;
  const v = booking.vehicle as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== "object") return null;
  const vehicle = {
    make: textOrNull(v.make),
    model: textOrNull(v.model),
    color: textOrNull(v.color),
    plate: textOrNull(v.plate),
  };
  return vehicle.make || vehicle.model || vehicle.plate ? vehicle : null;
};

/**
 * QA 2026-12-22: fields every booking response carries, whichever app asks:
 * `tripNumber` ("LOGISS-30D8E3", same as notifications and exports),
 * `pickupTime` and `appointmentTime` as separate labelled fields,
 * `pickupTimeSource`, `assignSeq` and `vehicle` (null until assigned).
 * Older bookings without the new fields get their defaults.
 */
export const withBookingFields = <T>(booking: T): T => {
  if (!booking || Array.isArray(booking) || typeof booking !== "object") {
    return booking;
  }
  const copy: Record<string, unknown> = { ...(booking as Record<string, unknown>) };
  if (copy._id == null) return booking;
  copy.tripNumber = tripNumber(copy._id);
  copy.pickupTime = typeof copy.pickupTime === "string" ? copy.pickupTime : null;
  copy.appointmentTime =
    typeof copy.appointmentTime === "string" && copy.appointmentTime.trim()
      ? copy.appointmentTime
      : null;
  copy.pickupTimeSource = copy.pickupTimeSource === "manual" ? "manual" : "suggested";
  copy.assignSeq = typeof copy.assignSeq === "number" ? copy.assignSeq : 0;
  copy.vehicle = bookingVehicleOf(copy);
  // Client 23 Dec 2026: "Nothing Owed" for a $0 trip (stored "paid").
  if (copy.paymentStatus !== undefined) copy.paymentLabel = paymentLabelOf(copy) || null;
  return copy as T;
};

/** Passenger responses keep `price` (the co-pay) and drop the funding-source fare. */
export const presentBookingForViewer = <T>(booking: T, role?: string): T => {
  if (!booking || Array.isArray(booking) || typeof booking !== "object") {
    return booking;
  }
  const copy: Record<string, unknown> = {
    ...(withBookingFields(booking) as Record<string, unknown>),
  };
  if (role === USER_ROLES.SUPER_ADMIN) {
    copy.adminStatus = copy.adminStatus ?? ADMIN_STATUS;
    return copy as T;
  }
  delete copy.adminStatus;
  // Dispatch's private note was returned to riders and drivers too.
  if (
    role === USER_ROLES.DRIVER &&
    copy.userId &&
    typeof copy.userId === "object" &&
    "dateOfBirth" in (copy.userId as object)
  ) {
    // Staff need the rider's date of birth (age); drivers don't.
    const { dateOfBirth: _dob, ...rider } = copy.userId as Record<string, unknown>;
    copy.userId = rider;
  }
  if (role === USER_ROLES.USER || role === USER_ROLES.DRIVER) {
    delete copy.internalPrivateNote;
    // Staff audit (who did what, internal note edits, overrides).
    delete copy.auditTrail;
    delete copy.ruleOverrides;
    delete copy.copayHold;
    delete copy.gpsMileageNote;
  }
  if (role !== USER_ROLES.USER) return copy as T;
  for (const key of FARE_KEYS) delete copy[key];
  // The rider sees only their own share of the original quote.
  if (copy.originalQuote && typeof copy.originalQuote === "object") {
    const q = copy.originalQuote as { passengerCoPay?: number; recordedAt?: Date };
    copy.originalQuote = { passengerCoPay: q.passengerCoPay, recordedAt: q.recordedAt };
  }
  if (copy.passengerCoPay != null) copy.price = copy.passengerCoPay;
  return copy as T;
};

export const presentBookingsForViewer = <T>(data: T, role?: string): T => {
  if (data == null) return data;
  if (Array.isArray(data)) {
    return data.map((item) => presentBookingForViewer(item, role)) as T;
  }
  return presentBookingForViewer(data, role);
};

export const presentQuoteForViewer = (quote: TripQuote, role?: string) => {
  if (role !== USER_ROLES.USER) return quote;
  return {
    passengerCoPay: quote.passengerCoPay,
    price: quote.passengerCoPay,
    // QA-12: the rider's own copay per leg (outbound, return); never the
    // funding source's charge.
    legCoPays: (quote.legs ?? []).map((leg) => leg.passengerCoPay),
    zone: quote.zone,
  };
};

export const toBookingErrorMessage = (error: unknown) => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (message.toLowerCase().includes("timed out")) {
    return "Recurring booking creation is taking too long. Please try a shorter date range.";
  }
  return message || "Failed to create recurring bookings. Please try again.";
};

export const userDisplayName = (
  user?: {
    firstName?: string;
    middleName?: string;
    lastName?: string;
  } | null,
) =>
  [user?.firstName, user?.middleName, user?.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ") || "A rider";

const formatBookingDate = (value?: string) => {
  if (!value) return "";
  const isoDate = value.trim().slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (match) {
    return format(
      new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
      "MM/dd/yyyy",
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return format(parsed, "MM/dd/yyyy");
};

export const pendingBookingNotificationCopy = (
  rider: {
    firstName?: string;
    middleName?: string;
    lastName?: string;
  } | null,
  booking: Pick<
    IBooking,
    | "pickupTime"
    | "appointmentTime"
    | "serviceDate"
    | "endDate"
    | "recurringBooking"
  >,
) => {
  const name = userDisplayName(rider);
  const pickupTime = booking.pickupTime?.trim();
  const appointmentTime = booking.appointmentTime?.trim();
  const startDate = formatBookingDate(booking.serviceDate);
  const endDate = formatBookingDate(booking.endDate);

  return {
    text: `${name} booked a new trip`,
    description:
      booking.recurringBooking && endDate
        ? `${name} booked a trip at ${pickupTime} from ${startDate} to ${endDate}.`
        : `${name} booked a trip from ${pickupTime} to ${appointmentTime}.`,
  };
};
