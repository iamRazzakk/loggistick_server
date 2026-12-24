/**
 * QA 23 Dec 2026: the report a Funding Source asks for (e.g. Chesterfield's
 * monthly invoice). Its columns and their order are typed by hand in Funding
 * Source Setup → Reporting, so each name is matched to a trip value here.
 * Private notes are never part of it: such a column stays empty.
 */
import { ExportCell } from "../../../shared/tabularExport";
import { displayName } from "../../../util/formatText";
import { formatTripNumber } from "../../../util/tripNumber";
import type { TripHistoryBooking } from "./booking.export";

/** Trips a county is billed for: finished, cancelled or no-show. */
export const COUNTY_REPORT_STATUSES = ["completed", "trip-completed", "cancelled", "no-show"];

export type CountyReportContext = {
  /** Authorization ID by rider account id. */
  authorizationIds: Map<string, string>;
  timeZone: string;
};

type Pick = (b: TripHistoryBooking, ctx: CountyReportContext) => ExportCell;

const yesNo = (v: boolean) => (v ? "Yes" : "No");

/** "2026-12-24" -> "12/24/2026" */
const usDay = (day?: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day ?? ""));
  return m ? `${m[2]}/${m[3]}/${m[1]}` : "";
};

const inZone = (instant: Date, timeZone: string) =>
  Number.isNaN(instant.getTime())
    ? ""
    : new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "numeric",
        minute: "2-digit",
      })
        .format(instant)
        .replace(/\u202f/g, " ");

/** Trip stamps are written on the server's clock ("yyyy-MM-dd HH:mm:ss"). */
const stamp = (value: string | undefined, ctx: CountyReportContext) =>
  value ? inZone(new Date(value.replace(" ", "T")), ctx.timeZone) : "";

const place = (address?: string, point?: number[]) =>
  address?.trim() ||
  (point && point.length >= 2 ? `${Number(point[1]).toFixed(6)}, ${Number(point[0]).toFixed(6)}` : "");

/** AMB = walks, WCH = wheelchair, STR = stretcher. */
export const spaceCode = (mobility?: string | null) => {
  const name = String(mobility ?? "");
  if (/stretcher|gurney/i.test(name)) return "STR";
  if (/wheel\s?chair/i.test(name)) return "WCH";
  return name ? "AMB" : "";
};

const riderId = (b: TripHistoryBooking) =>
  String((b.userId as { _id?: unknown } | null | undefined)?._id ?? "");

/** One entry per value; `names` are compared without case, spaces or signs. */
const FIELDS: { label: string; names: string[]; pick: Pick }[] = [
  {
    label: "Passenger Name",
    names: ["passenger", "rider", "ridername", "client", "clientname", "name"],
    pick: (b) => displayName(b.userId),
  },
  {
    label: "Authorization ID",
    names: ["passengerid", "authorization", "authorizationnumber", "authid", "riderid", "clientid", "memberid"],
    pick: (b, ctx) => ctx.authorizationIds.get(riderId(b)) ?? "",
  },
  {
    label: "Trip ID",
    names: ["trip", "tripnumber", "bookingid", "bookingnumber"],
    pick: (b) => formatTripNumber(b._id),
  },
  {
    label: "Pickup Address",
    names: ["pickup", "pickuplocation", "origin"],
    pick: (b) => place(b.pickupAddress, b.pickupLocation),
  },
  {
    label: "Drop-off Address",
    names: ["dropoff", "dropofflocation", "destination"],
    pick: (b) => place(b.dropOffAddress, b.dropOffLocation),
  },
  {
    label: "Service Date",
    names: ["date", "tripdate", "dateofservice"],
    pick: (b) => usDay(b.serviceDate),
  },
  {
    label: "Scheduled Pickup",
    names: ["scheduledpickuptime", "pickuptime"],
    pick: (b) => b.pickupTime ?? "",
  },
  {
    label: "Appointment Time",
    names: ["appointment"],
    pick: (b) => (b.legRole === "return" ? "" : (b.appointmentTime ?? "")),
  },
  {
    label: "Actual Arrival",
    names: ["actualarrivaltime", "arrival", "arrivaltime", "driverarrival", "driverarrivedat"],
    pick: (b, ctx) => stamp(b.driverArrivedAt, ctx),
  },
  {
    label: "Actual Pickup",
    names: ["actualpickuptime", "driverpickupat"],
    pick: (b, ctx) => stamp(b.driverPicupAt, ctx),
  },
  {
    label: "Actual Drop-off",
    names: ["actualdropofftime", "dropofftime", "driverdropoffat"],
    pick: (b, ctx) => stamp(b.driverDropOffAt, ctx),
  },
  {
    label: "Trip Miles",
    names: ["mileage", "miles", "tripmileage", "billingmiles", "billingmileage", "distance"],
    pick: (b) => b.billingMileage ?? b.calculatedRouteMileage ?? "",
  },
  {
    label: "Trip Reason",
    names: ["reason", "trippurpose", "purpose"],
    pick: (b) => b.tripReason ?? "",
  },
  {
    label: "Passengers",
    names: ["numberofpassengers", "passengercount", "passengerseats", "seats"],
    pick: (b) => b.passengerSeats ?? "",
  },
  {
    label: "Space Code",
    names: ["space", "spacetype", "ambwch", "mobilitycode"],
    pick: (b) => spaceCode(b.mobilityRequirements?.name),
  },
  { label: "Mobility", names: ["mobilitytype"], pick: (b) => b.mobilityRequirements?.name ?? "" },
  {
    label: "No-show",
    names: ["noshowflag"],
    pick: (b) => yesNo(b.bookingStatus === "no-show"),
  },
  {
    label: "Cancelled",
    names: ["canceled", "cancel", "cancelflag", "cancellation", "cancellationflag"],
    pick: (b) => yesNo(b.bookingStatus === "cancelled"),
  },
  {
    label: "No-show / Cancelled",
    names: ["noshowcancel", "noshowcancellation", "cancellednoshow", "cancelnoshow", "noshowcancelflags"],
    pick: (b) =>
      b.bookingStatus === "no-show" ? "No-show" : b.bookingStatus === "cancelled" ? "Cancelled" : "",
  },
  {
    label: "Status",
    names: ["tripstatus", "bookingstatus"],
    pick: (b) => (b.bookingStatus === "trip-completed" ? "completed" : (b.bookingStatus ?? "")),
  },
  {
    label: "Booking Date/Time",
    names: ["bookingdate", "bookingtime", "bookedat", "bookeddate", "createdat", "datebooked"],
    pick: (b, ctx) => (b.createdAt ? inZone(new Date(b.createdAt), ctx.timeZone) : ""),
  },
  {
    label: "County Cost",
    names: ["fundingsourcecharge", "fundingcharge", "payercharge", "countycharge", "cost", "amount", "charge"],
    pick: (b) => b.organizationContribution ?? "",
  },
  {
    label: "Passenger Copay",
    names: ["copay", "passengercharge", "copayamount"],
    pick: (b) => b.passengerCoPay ?? "",
  },
  { label: "Total Price", names: ["total", "totalcost", "totalfare"], pick: (b) => b.totalPrice ?? "" },
  { label: "Inside/Outside", names: ["zone", "insideoutsidecounty"], pick: (b) => zoneText(b.pricingLegs?.[0]?.zone) },
  { label: "Driver Name", names: ["driver"], pick: (b) => displayName(b.driverId) },
  { label: "Trip Type", names: [], pick: (b) => b.legRole ?? b.tripType ?? "" },
];

const zoneText = (zone?: string | null) =>
  zone === "inside" ? "Inside" : zone === "outside" ? "Outside" : "";

const norm = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

const fieldFor = (name: string) => {
  const key = norm(name);
  // "Passenger Name/ID": one column asked for two values, the name wins.
  const first = norm(name.split("/")[0]);
  return (
    FIELDS.find((f) => norm(f.label) === key || f.names.includes(key)) ??
    (first && first !== key
      ? FIELDS.find((f) => norm(f.label) === first || f.names.includes(first))
      : undefined)
  );
};

/** What the client's December 2026 report lists as required for the county. */
export const DEFAULT_COUNTY_COLUMNS = [
  "Passenger Name",
  "Authorization ID",
  "Trip ID",
  "Pickup Address",
  "Drop-off Address",
  "Service Date",
  "Scheduled Pickup",
  "Actual Arrival",
  "Actual Pickup",
  "Actual Drop-off",
  "Trip Miles",
  "Trip Reason",
  "Passengers",
  "Space Code",
  "No-show",
  "Cancelled",
  "Booking Date/Time",
  "County Cost",
];

/** The report's columns in the configured order; `known` = there is a value for it. */
export const countyReportColumns = (configured?: string[] | null) => {
  const names = (configured ?? []).map((n) => String(n).trim()).filter(Boolean);
  return (names.length ? names : DEFAULT_COUNTY_COLUMNS).map((name) => ({
    name,
    known: Boolean(fieldFor(name)),
  }));
};

export const countyReportTable = (
  bookings: TripHistoryBooking[],
  county: { templateName?: string; columns?: string[] | null },
  ctx: CountyReportContext,
) => {
  const columns = countyReportColumns(county.columns).map((c, i) => ({
    header: c.name,
    key: `c${i}`,
    width: Math.max(14, Math.min(32, c.name.length + 6)),
    pick: fieldFor(c.name)?.pick,
  }));
  const title = county.templateName?.trim() || "County Report";
  return {
    // Excel: at most 31 characters, none of []:*?/\
    sheetName: title.replace(/[[\]:*?/\\]/g, " ").slice(0, 31).trim() || "County Report",
    filename: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "county-report",
    columns: columns.map(({ header, key, width }) => ({ header, key, width })),
    rows: bookings.map((b) =>
      Object.fromEntries(columns.map((c) => [c.key, c.pick ? c.pick(b, ctx) : ""])),
    ),
  };
};
