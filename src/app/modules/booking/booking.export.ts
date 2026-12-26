import { USER_ROLES } from "../../../enums/user";
import { ExportCell, ExportColumn } from "../../../shared/tabularExport";
import { displayName, joinList } from "../../../util/formatText";
import { formatTripNumber } from "../../../util/tripNumber";
import { formatInstant, formatTripStamp } from "../../../util/tripStamp";
import { clockToMinutes } from "../appApi";
import { minutesToClock12 } from "./booking.pickupSuggestion";
import { paymentLabelOf } from "./pricing/paymentLabel";

type NamedPerson = { firstName?: string; lastName?: string } | null;
type NamedRecord = { name?: string; type?: string } | null;

export type TripHistoryBooking = {
  _id: unknown;
  userId?: NamedPerson;
  driverId?: NamedPerson;
  mobilityRequirements?: NamedRecord;
  payerSource?: NamedRecord;
  pickupLocation?: number[];
  dropOffLocation?: number[];
  stopAddress?: number[];
  pickupAddress?: string;
  dropOffAddress?: string;
  stopAddressText?: string;
  tripType?: string;
  tripReason?: string;
  passengerSeats?: number;
  serviceDate?: string;
  appointmentTime?: string;
  pickupTime?: string;
  returnTime?: string;
  driverArrivedAt?: string;
  driverPicupAt?: string;
  driverDropOffAt?: string;
  recurringBooking?: boolean;
  selectedDate?: string | string[];
  endDate?: string;
  recurringBatchId?: string;
  tripNote?: string;
  internalPrivateNote?: string;
  programContext?: string;
  countyId?: unknown;
  totalPrice?: number;
  calculatedRouteMileage?: number | null;
  actualGpsMileage?: number | null;
  gpsMileageNote?: string;
  straightLineMileage?: number | null;
  billingMileage?: number | null;
  billingMileageSource?: string;
  cancellationOutcome?: string;
  noShowOutcome?: string;
  cancellationReason?: string;
  noShowReason?: string;
  bookingStatus?: string;
  adminStatus?: string;
  legRole?: string;
  /** Fare per leg, with the zone (inside / outside) it was priced for. */
  pricingLegs?: { zone?: string }[];
  originalQuote?: { totalPrice?: number } | null;
  passengerCoPay?: number;
  organizationContribution?: number;
  isApproved?: string;
  paymentStatus?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
};

type TripColumn = ExportColumn & {
  hiddenFrom?: string;
  /** When set, only this role gets the column. */
  onlyFor?: string;
  pick: (booking: TripHistoryBooking) => ExportCell;
};

const text = (value?: string | number | null) => value ?? "";

/** "8:33 PM" and "20:33" as "08:33 PM", like the other rows; "WILL CALL" as is. */
const clock = (value?: string) => {
  const minutes = clockToMinutes(String(value ?? ""));
  return minutes == null ? text(value) : minutesToClock12(minutes).padStart(8, "0");
};

/**
 * QA 2026-12-19: the street address as booked. Older trips without one show
 * "lat, lng" (stored GeoJSON is [lng, lat], which exported backwards).
 */
const place = (address?: string, point?: number[]) => {
  const named = String(address ?? "").trim();
  if (named) return named;
  if (Array.isArray(point) && point.length >= 2) {
    const [lng, lat] = point.map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  }
  return "";
};


const dayList = (value?: string | string[]) =>
  joinList(Array.isArray(value) ? value : value ? [value] : []);

/**
 * The Funding Source is the trip's County record (what was picked at booking).
 * `payerSource` is the billing payer linked to it, whose name can differ
 * (e.g. an old "(Demo)" payer) — it is only the fallback for trips with no county.
 */
const countyName = (booking: TripHistoryBooking) => {
  const county = booking.countyId;
  return county && typeof county === "object" && "name" in county
    ? String((county as { name?: unknown }).name ?? "").trim()
    : "";
};

const fundingSourceName = (booking: TripHistoryBooking) =>
  countyName(booking) || booking.payerSource?.name || "";

const COLUMNS: TripColumn[] = [
  {
    header: "Booking Id",
    key: "bookingId",
    width: 18,
    pick: (booking) => formatTripNumber(booking._id),
  },
  {
    header: "Record Id",
    key: "recordId",
    width: 28,
    pick: (booking) => String(booking._id),
  },
  {
    header: "Rider",
    key: "rider",
    width: 24,
    pick: (booking) => displayName(booking.userId),
  },
  {
    header: "Driver",
    key: "driver",
    width: 24,
    pick: (booking) => displayName(booking.driverId),
  },
  {
    header: "Mobility",
    key: "mobility",
    width: 18,
    pick: (booking) => booking.mobilityRequirements?.name ?? "",
  },
  {
    header: "Funding Source",
    key: "payerSource",
    width: 20,
    pick: (booking) => fundingSourceName(booking),
  },
  {
    header: "Funding Source Type",
    key: "payerType",
    width: 18,
    pick: (booking) => booking.payerSource?.type ?? "",
  },
  {
    header: "Pickup",
    key: "pickupLocation",
    width: 22,
    pick: (booking) => place(booking.pickupAddress, booking.pickupLocation),
  },
  {
    header: "Drop Off",
    key: "dropOffLocation",
    width: 22,
    pick: (booking) => place(booking.dropOffAddress, booking.dropOffLocation),
  },
  {
    header: "Stop",
    key: "stopAddress",
    width: 22,
    pick: (booking) => place(booking.stopAddressText, booking.stopAddress),
  },
  {
    header: "Trip Type",
    key: "tripType",
    width: 14,
    pick: (booking) => text(booking.tripType),
  },
  {
    header: "Trip Reason",
    key: "tripReason",
    width: 18,
    pick: (booking) => text(booking.tripReason),
  },
  {
    header: "Program",
    key: "programContext",
    width: 20,
    pick: (booking) => text(booking.programContext),
  },
  {
    header: "Trip Note",
    key: "tripNote",
    width: 28,
    pick: (booking) => text(booking.tripNote),
  },
  {
    header: "Internal Note",
    key: "internalPrivateNote",
    width: 24,
    hiddenFrom: USER_ROLES.USER,
    pick: (booking) => text(booking.internalPrivateNote),
  },
  {
    header: "Passenger Seats",
    key: "passengerSeats",
    width: 16,
    pick: (booking) => text(booking.passengerSeats),
  },
  {
    header: "Service Date",
    key: "serviceDate",
    width: 16,
    pick: (booking) => text(booking.serviceDate),
  },
  {
    header: "Appointment Time",
    key: "appointmentTime",
    width: 18,
    // A return leg has no appointment (the stored value repeats its pickup).
    pick: (booking) =>
      booking.legRole === "return" ? "" : clock(booking.appointmentTime),
  },
  {
    header: "Pickup Time",
    key: "pickupTime",
    width: 14,
    pick: (booking) => clock(booking.pickupTime),
  },
  {
    header: "Return Time",
    key: "returnTime",
    width: 14,
    pick: (booking) => clock(booking.returnTime),
  },
  {
    header: "Driver Arrived At",
    key: "driverArrivedAt",
    width: 22,
    pick: (booking) => formatTripStamp(booking.driverArrivedAt, undefined, true),
  },
  {
    header: "Driver Pickup At",
    key: "driverPicupAt",
    width: 22,
    pick: (booking) => formatTripStamp(booking.driverPicupAt, undefined, true),
  },
  {
    header: "Driver Drop-off At",
    key: "driverDropOffAt",
    width: 22,
    pick: (booking) => formatTripStamp(booking.driverDropOffAt, undefined, true),
  },
  {
    header: "Recurring",
    key: "recurringBooking",
    width: 12,
    pick: (booking) => (booking.recurringBooking ? "yes" : "no"),
  },
  {
    header: "Selected Dates",
    key: "selectedDate",
    width: 28,
    pick: (booking) => dayList(booking.selectedDate),
  },
  {
    header: "End Date",
    key: "endDate",
    width: 16,
    pick: (booking) => text(booking.endDate),
  },
  {
    header: "Recurring Batch",
    key: "recurringBatchId",
    width: 28,
    pick: (booking) => text(booking.recurringBatchId),
  },
  {
    header: "Booking Status",
    key: "bookingStatus",
    width: 16,
    pick: (booking) => text(booking.bookingStatus),
  },
  // QA 23 Dec 2026: "Admin Status" (always "completed") and "Price" (never
  // stored) are gone: they read as a finished trip and a missing amount.
  {
    header: "Cancelled",
    key: "isCancelled",
    width: 12,
    pick: (booking) => (booking.bookingStatus === "cancelled" ? "yes" : "no"),
  },
  {
    header: "No-show",
    key: "isNoShow",
    width: 12,
    pick: (booking) => (booking.bookingStatus === "no-show" ? "yes" : "no"),
  },
  {
    // The fare before a cancel / no-show changed it.
    header: "Original Quote",
    key: "originalQuote",
    width: 14,
    hiddenFrom: USER_ROLES.USER,
    pick: (booking) => text(booking.originalQuote?.totalPrice ?? booking.totalPrice),
  },
  {
    header: "Passenger Copay",
    key: "passengerCoPay",
    width: 16,
    pick: (booking) => text(booking.passengerCoPay),
  },
  {
    header: "Funding Source Charge",
    key: "organizationContribution",
    width: 24,
    hiddenFrom: USER_ROLES.USER,
    pick: (booking) => text(booking.organizationContribution),
  },
  {
    header: "Total Price",
    key: "totalPrice",
    width: 12,
    hiddenFrom: USER_ROLES.USER,
    pick: (booking) => text(booking.totalPrice),
  },
  {
    header: "Approval",
    key: "isApproved",
    width: 14,
    pick: (booking) => text(booking.isApproved),
  },
  {
    header: "Payment Status",
    key: "paymentStatus",
    width: 16,
    // Client 23 Dec 2026: "Nothing Owed" for a $0 trip, never "Paid".
    pick: (booking) => paymentLabelOf(booking) || text(booking.paymentStatus),
  },
  {
    header: "Straight Line Mileage",
    key: "straightLineMileage",
    width: 18,
    pick: (booking) => text(booking.straightLineMileage),
  },
  {
    header: "Route Mileage",
    key: "calculatedRouteMileage",
    width: 16,
    pick: (booking) => text(booking.calculatedRouteMileage),
  },
  {
    header: "GPS Mileage",
    key: "actualGpsMileage",
    width: 14,
    pick: (booking) => text(booking.actualGpsMileage),
  },
  {
    // Why there are no GPS miles (no track, a gap in it).
    header: "GPS Mileage Note",
    key: "gpsMileageNote",
    width: 28,
    pick: (booking) => text(booking.gpsMileageNote),
  },
  {
    header: "Billing Mileage",
    key: "billingMileage",
    width: 16,
    pick: (booking) => text(booking.billingMileage),
  },
  {
    header: "Billing Source",
    key: "billingMileageSource",
    width: 16,
    pick: (booking) => text(booking.billingMileageSource),
  },
  {
    // Who the policy charges, not whether the trip was cancelled.
    header: "Cancellation Charge Policy",
    key: "cancellationOutcome",
    width: 16,
    pick: (booking) => text(booking.cancellationOutcome),
  },
  {
    header: "No-show Charge Policy",
    key: "noShowOutcome",
    width: 14,
    pick: (booking) => text(booking.noShowOutcome),
  },
  {
    header: "Cancellation / No-show Reason",
    key: "cancellationReason",
    width: 32,
    pick: (booking) =>
      text(
        booking.bookingStatus === "no-show"
          ? booking.noShowReason
          : booking.cancellationReason,
      ),
  },
  {
    header: "Created At",
    key: "createdAt",
    width: 24,
    pick: (booking) => formatInstant(booking.createdAt, undefined, true),
  },
];

export const columnsFor = (role?: string, requestedFields?: unknown) => {
  const allowed = COLUMNS.filter(
    (column) =>
      column.hiddenFrom !== role && (!column.onlyFor || column.onlyFor === role),
  );
  if (!requestedFields) {
    return allowed;
  }

  const rawFields: string[] = [];
  if (Array.isArray(requestedFields)) {
    for (const item of requestedFields) {
      if (typeof item === "string") {
        rawFields.push(...item.split(","));
      }
    }
  } else if (typeof requestedFields === "string") {
    rawFields.push(...requestedFields.split(","));
  }

  const cleaned = rawFields.map((f) => f.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return allowed;
  }

  const matched: TripColumn[] = [];
  const addedKeys = new Set<string>();

  for (const field of cleaned) {
    const fieldLower = field.toLowerCase();
    const found = allowed.find(
      (col) =>
        col.key.toLowerCase() === fieldLower ||
        col.header.toLowerCase() === fieldLower,
    );
    if (found && !addedKeys.has(found.key)) {
      matched.push(found);
      addedKeys.add(found.key);
    }
  }

  return matched.length > 0 ? matched : allowed;
};

export const getExportableTripColumns = (role?: string) =>
  columnsFor(role).map(({ header, key }) => ({ header, key }));

export const tripHistoryTable = (
  bookings: TripHistoryBooking[],
  role?: string,
  requestedFields?: unknown,
) => {
  const columns = columnsFor(role, requestedFields);
  return {
    sheetName: "Trip History",
    filename: "trip-history",
    columns: columns.map(({ header, key, width }) => ({ header, key, width })),
    rows: bookings.map((booking) =>
      Object.fromEntries(
        columns.map((column) => [column.key, column.pick(booking)]),
      ),
    ),
  };
};

