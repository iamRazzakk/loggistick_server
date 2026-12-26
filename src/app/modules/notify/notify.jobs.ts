/**
 * Runs the scheduled QA-14 jobs (see notify.scheduler.ts). Each job re-reads
 * the record and sends nothing if it no longer applies (cancelled, changed,
 * already handled). Models of other modules are loaded lazily: those modules
 * call notify() themselves, and a static import would be circular.
 */
import { addDays, format } from "date-fns";
import { Types } from "mongoose";
import { businessToday } from "../../../util/businessTime";
import { formatTripNumber } from "../../../util/tripNumber";
import { logger } from "../../../shared/logger";
import { Notification } from "../notification";
import { notify } from "./notify.service";
import { NotificationDelivery } from "./notify.model";
import { getNotifySettings } from "./notify.settings";
import { BookingForNotice } from "./notify.vars";
import { EscalationJob, TripTimerJob, WillCallJob, pickupInstant, tripRev } from "./notify.scheduler";
import { ESCALATION_PREFIX } from "./notify.catalog";

const bookingModel = async () => (await import("../booking")).Booking;

type TripDoc = {
  _id: Types.ObjectId;
  userId?: Types.ObjectId;
  driverId?: Types.ObjectId | null;
  countyId?: Types.ObjectId;
  serviceDate?: string;
  pickupTime?: string;
  pickupAddress?: string;
  dropOffAddress?: string;
  bookingStatus?: string;
  isApproved?: string;
  passengerCoPay?: number;
  paymentStatus?: string;
  willCallStatus?: string;
  willCallRequestedAt?: Date;
};

const TRIP_FIELDS =
  "userId driverId countyId serviceDate pickupTime pickupAddress dropOffAddress bookingStatus isApproved passengerCoPay paymentStatus willCallStatus willCallRequestedAt";

const OPEN = ["pending", "assigned", "in-progress", "confirmed"];

export const processTripTimer = async ({ kind, bookingId, rev }: TripTimerJob) => {
  const Booking = await bookingModel();
  const b = await Booking.findById(bookingId).select(TRIP_FIELDS).lean<TripDoc>();
  // Changed, cancelled or gone: this timer is stale.
  if (!b || tripRev(b) !== rev || b.isApproved === "rejected") return "stale";
  const status = String(b.bookingStatus ?? "");
  const pickup = pickupInstant(b.serviceDate, b.pickupTime) ?? Date.now();
  const minutes = Math.round(Math.abs(pickup - Date.now()) / 60_000);
  const booking = b as unknown as BookingForNotice;
  const key = (event: string) => `${event}:${bookingId}:${rev}`;

  switch (kind) {
    case "reminder_day":
      if (!["pending", "assigned"].includes(status)) return "skip";
      return notify("trip.reminder_day_before", { booking, only: ["rider"], dedupeKey: key("trip.reminder_day_before") });
    case "reminder_hour":
      if (!["pending", "assigned", "in-progress"].includes(status)) return "skip";
      return notify("trip.reminder_hour_before", { booking, only: ["rider"], vars: { minutes }, dedupeKey: key("trip.reminder_hour_before") });
    case "unassigned":
      if (b.driverId || status !== "pending") return "skip";
      return notify("trip.unassigned_near_pickup", { booking, vars: { minutes }, dedupeKey: key("trip.unassigned_near_pickup") });
    case "late":
      // Arrived ("confirmed") or further along: not late.
      if (!b.driverId || !["assigned", "in-progress"].includes(status)) return "skip";
      return notify("trip.driver_late", { booking, vars: { minutes }, dedupeKey: key("trip.driver_late") });
    case "missed":
      if (!OPEN.includes(status)) return "skip";
      return notify("trip.pickup_missed", { booking, vars: { minutes }, dedupeKey: key("trip.pickup_missed") });
  }
  return "skip";
};

export const processWillCallLimit = async ({ bookingId, requestedAt, minutes }: WillCallJob) => {
  const Booking = await bookingModel();
  const b = await Booking.findById(bookingId).select(TRIP_FIELDS).lean<TripDoc>();
  if (!b || b.driverId || !OPEN.includes(String(b.bookingStatus ?? ""))) return "skip";
  // A newer request restarted the clock.
  if (b.willCallRequestedAt && new Date(b.willCallRequestedAt).getTime() > new Date(requestedAt).getTime() + 1000) return "stale";
  const waited = Math.round((Date.now() - new Date(requestedAt).getTime()) / 60_000);
  return notify("trip.will_call_limit", {
    booking: b as never,
    vars: { minutes: waited, details: `Limit ${minutes} min.` },
    dedupeKey: `trip.will_call_limit:${bookingId}:${requestedAt}`,
  });
};

const CLOSED_TRIP = ["cancelled", "completed", "trip-completed", "no-show"];

/**
 * QA 2026-12-19: a trip that is cancelled / finished needs no action any more.
 * Marks its open urgent / must-acknowledge alerts resolved (history is kept),
 * so the bell stops showing them as actionable.
 */
export const resolveTripAlerts = async (
  bookingId: string,
  reason: string,
  /** Only these events (default: every open alert of the trip). */
  events?: readonly string[],
) => {
  const res = await Notification.updateMany(
    {
      entityType: { $in: ["booking", "booking_series"] },
      entityId: String(bookingId),
      ...(events ? { event: { $in: [...events] } } : {}),
      $or: [{ urgency: "urgent" }, { ackRequired: true }],
      acknowledgedAt: null,
      resolvedAt: null,
    },
    { $set: { resolvedAt: new Date(), resolvedReason: reason, read: true } },
  );
  return res.modifiedCount ?? 0;
};

/** Why a trip no longer needs action, or null while it is still open. */
const closedTripReason = async (bookingId: string) => {
  const Booking = await bookingModel();
  const b = await Booking.findById(bookingId).select("bookingStatus isApproved").lean<TripDoc>();
  if (!b) return "Trip no longer exists";
  if (b.isApproved === "rejected") return "Trip declined";
  const status = String(b.bookingStatus ?? "");
  return CLOSED_TRIP.includes(status) ? `Trip ${status.replace("trip-", "")}` : null;
};

export const processEscalation = async (job: EscalationJob) => {
  const acked = await Notification.exists({ dedupeKey: job.dedupeKey, acknowledgedAt: { $ne: null } });
  if (acked) return "acknowledged";
  const resolved = await Notification.exists({ dedupeKey: job.dedupeKey, resolvedAt: { $ne: null } });
  if (resolved) return "resolved";
  // Re-check the trip right before escalating: cancelled/finished = no escalation.
  if (job.entityType === "booking" && job.entityId) {
    const closed = await closedTripReason(job.entityId);
    if (closed) {
      await resolveTripAlerts(job.entityId, closed);
      return "stale";
    }
  }
  return notify("system.escalation", {
    entityType: job.entityType as never,
    entityId: job.entityId,
    vars: { name: job.label, minutes: job.minutes, details: job.details ?? "" },
    dedupeKey: `${ESCALATION_PREFIX}${job.dedupeKey}`,
  });
};

// ---------- daily / hourly ----------

const TODAY_CLOSED = ["cancelled", "completed", "trip-completed", "no-show"];

export const dailySummary = async (day = businessToday()) => {
  const Booking = await bookingModel();
  const rows = await Booking.aggregate<{ _id: string; n: number }>([
    { $match: { serviceDate: day } },
    { $group: { _id: "$bookingStatus", n: { $sum: 1 } } },
  ]);
  const total = rows.reduce((s, r) => s + r.n, 0);
  const parts = rows.sort((a, b) => b.n - a.n).map((r) => `${r._id}: ${r.n}`);
  const failed = await NotificationDelivery.countDocuments({
    status: "failed",
    createdAt: { $gte: new Date(Date.now() - 24 * 3_600_000) },
  });
  return notify("ops.daily_summary", {
    entityType: "system",
    vars: {
      date: format(new Date(`${day}T12:00:00`), "MM/dd/yyyy"),
      details: `${total} trip(s) today. ${parts.join(", ") || "No trips."} Failed notifications (24 h): ${failed}.`,
    },
    link: `/day-summary?date=${day}`,
    dedupeKey: `ops.daily_summary:${day}`,
  });
};

export const unresolvedTrips = async (day = businessToday()) => {
  const Booking = await bookingModel();
  const open = await Booking.find({ serviceDate: day, bookingStatus: { $nin: TODAY_CLOSED as never }, isApproved: { $ne: "rejected" } })
    .select("_id pickupTime bookingStatus")
    .limit(200)
    .lean<{ _id: Types.ObjectId; pickupTime?: string; bookingStatus?: string }[]>();
  const due = open.filter((b) => (pickupInstant(day, b.pickupTime) ?? 0) < Date.now());
  if (!due.length) return null;
  const list = due.slice(0, 10).map((b) => `#${formatTripNumber(b._id)} (${b.bookingStatus})`).join(", ");
  return notify("ops.unresolved_trips", {
    entityType: "system",
    vars: { date: format(new Date(`${day}T12:00:00`), "MM/dd/yyyy"), count: due.length, details: list + (due.length > 10 ? "..." : "") },
    // The trips named in the alert, with their status then, so the page can
    // show what changed since.
    link: `/day-summary?date=${day}&trips=${due.slice(0, 50).map((b) => `${b._id}.${b.bookingStatus ?? ""}`).join(",")}`,
    dedupeKey: `ops.unresolved_trips:${day}`,
  });
};

/** N-101: riders whose eligibility ends exactly N days from today (once per record). */
export const eligibilityExpiring = async (day = businessToday()) => {
  const { eligibilityExpiryDays: days } = (await getNotifySettings()).timing;
  if (!days) return 0;
  const target = format(addDays(new Date(`${day}T12:00:00`), days), "yyyy-MM-dd");
  const { RiderEligibility } = await import("../riderEligibility");
  const { County } = await import("../serviceAndTariff");
  const records = await RiderEligibility.find({ validTo: target, status: "active", linkedUserId: { $ne: null } })
    .select("linkedUserId countyId validTo")
    .limit(2000)
    .lean<{ _id: Types.ObjectId; linkedUserId: Types.ObjectId; countyId: Types.ObjectId; validTo: string }[]>();
  for (const r of records) {
    const county = await County.findById(r.countyId).select("name countyName").lean<{ name?: string; countyName?: string }>();
    await notify("eligibility.expiring", {
      userId: r.linkedUserId,
      entityType: "rider",
      entityId: r.linkedUserId,
      countyId: r.countyId,
      only: ["user"],
      vars: { fundingSource: county?.countyName ?? county?.name ?? "your Funding Source", date: format(new Date(`${target}T12:00:00`), "MM/dd/yyyy") },
      dedupeKey: `eligibility.expiring:${r._id}:${r.validTo}`,
    });
  }
  if (records.length) {
    await notify("eligibility.expiring", {
      only: ["admin"],
      entityType: "system",
      vars: { count: records.length, days },
      dedupeKey: `eligibility.expiring:staff:${day}`,
    });
  }
  return records.length;
};

/** N-69: completed trips with an unpaid co-pay, reminded once a week. */
export const outstandingPayments = async (day = businessToday()) => {
  const { outstandingPaymentDays: days } = (await getNotifySettings()).timing;
  if (!days) return 0;
  const Booking = await bookingModel();
  const before = format(addDays(new Date(`${day}T12:00:00`), -days), "yyyy-MM-dd");
  const since = format(addDays(new Date(`${day}T12:00:00`), -60), "yyyy-MM-dd");
  const unpaid = await Booking.find({
    bookingStatus: { $in: ["completed", "trip-completed"] as never },
    passengerCoPay: { $gt: 0 },
    paymentStatus: { $ne: "paid" },
    serviceDate: { $lte: before, $gte: since },
  })
    .select(TRIP_FIELDS)
    .limit(500)
    .lean<TripDoc[]>();
  const week = format(new Date(`${day}T12:00:00`), "RRRR-II");
  for (const b of unpaid) {
    await notify("payment.outstanding", { booking: b as never, dedupeKey: `payment.outstanding:${b._id}:${week}` });
  }
  return unpaid.length;
};

/** N-87 / N-88: vehicle insurance ending and service due (once per date). */
export const vehicleReminders = async (day = businessToday()) => {
  const { vehicleExpiryDays: days } = (await getNotifySettings()).timing;
  if (!days) return 0;
  const { Vehicle } = await import("../vehicle");
  const { VehicleAssign } = await import("../vehicleassign");
  const start = new Date(`${day}T00:00:00Z`);
  const insuranceDay = addDays(start, days);
  const serviceDay = addDays(start, 7);
  const vehicles = await Vehicle.find({
    isActive: true,
    $or: [
      { insuranceExpirationDate: { $gte: insuranceDay, $lt: addDays(insuranceDay, 1) } },
      { nextServiceDate: { $gte: serviceDay, $lt: addDays(serviceDay, 1) } },
    ],
  })
    .select("manufacturer model licensePlateNumber insuranceExpirationDate nextServiceDate")
    .lean<{ _id: Types.ObjectId; manufacturer?: string; model?: string; licensePlateNumber?: string; insuranceExpirationDate?: Date; nextServiceDate?: Date }[]>();
  for (const v of vehicles) {
    const name = [v.manufacturer, v.model, v.licensePlateNumber && `(${v.licensePlateNumber})`].filter(Boolean).join(" ");
    const drivers = await VehicleAssign.find({ vehicleId: v._id }).select("driverId").lean<{ driverId: Types.ObjectId }[]>();
    const insurance = v.insuranceExpirationDate && v.insuranceExpirationDate >= insuranceDay && v.insuranceExpirationDate < addDays(insuranceDay, 1);
    const event = insurance ? "vehicle.expiring" : "vehicle.maintenance_due";
    const date = insurance ? v.insuranceExpirationDate : v.nextServiceDate;
    const vars = { vehicle: name, documentName: "insurance", days, date: date ? format(date, "MM/dd/yyyy") : "" };
    const base = `${event}:${v._id}:${date?.toISOString().slice(0, 10)}`;
    await notify(event, { entityType: "vehicle", entityId: v._id, vars, only: ["dispatch", "admin"], dedupeKey: base });
    for (const d of drivers) {
      await notify(event, { entityType: "vehicle", entityId: v._id, driverId: d.driverId, vars, only: ["driver"], dedupeKey: `${base}:${d.driverId}` });
    }
  }
  return vehicles.length;
};

/** N-110: many failed deliveries in the last hour. */
export const deliveryFailures = async () => {
  const since = new Date(Date.now() - 3_600_000);
  const rows = await NotificationDelivery.aggregate<{ _id: string; n: number }>([
    { $match: { status: "failed", failedAt: { $gte: since } } },
    { $group: { _id: "$channel", n: { $sum: 1 } } },
  ]);
  const hour = format(new Date(), "yyyy-MM-dd'T'HH");
  for (const r of rows.filter((r) => r.n >= 5)) {
    await notify("system.delivery_failed", {
      entityType: "system",
      vars: { count: r.n, name: r._id },
      dedupeKey: `system.delivery_failed:${r._id}:${hour}`,
    });
  }
  return rows;
};

const MORNING_HOUR = 8;

/** Business-time hour now (0-23). */
const businessHour = (zone?: string) =>
  Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zone }).format(new Date()));

export const processHourlyTick = async () => {
  const { timing } = await getNotifySettings();
  const { businessTimeZone } = await import("../../../util/businessTime");
  const hour = businessHour(businessTimeZone());
  const run = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      logger.error(`notify ${name} failed: ${(error as Error)?.message}`);
    }
  };
  await run("delivery failures", deliveryFailures);
  if (hour === timing.dailySummaryHour) await run("daily summary", () => dailySummary());
  if (hour === timing.unresolvedCheckHour) await run("unresolved trips", () => unresolvedTrips());
  if (hour === MORNING_HOUR) {
    await run("eligibility expiry", () => eligibilityExpiring());
    await run("outstanding payments", () => outstandingPayments());
    await run("vehicle reminders", () => vehicleReminders());
  }
};
