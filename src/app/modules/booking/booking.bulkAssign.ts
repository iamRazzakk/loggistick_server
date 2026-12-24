import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { Booking } from "./booking.model";
import { User } from "../user";
import { USER_ROLES } from "../../../enums/user";
import { isDriverOnDuty } from "../driverduty";
import { ASSIGNABLE_DRIVER_FILTER } from "./booking.driverEligibility";
import { countyIdsFromQuery } from "./booking.query";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";
import { collectSystemLogChanges, SystemLogServices } from "../systemLog";
import { buildTripContext, tripStatusCopy } from "./booking.notificationCopy";
import { emitBookingStatus } from "./booking.events";
import { buildAuditEntry, pushAudit } from "./booking.audit";
import { coveredByNotify, noticeDriverAssigned } from "./booking.notify";
import { scheduleTripTimers } from "../notify";
import {
  ASSIGN_SEQ_INC,
  assignmentFields,
  workingVehicle,
} from "./booking.assignment";
import { clockToMinutes } from "../appApi";
import { needsSpecialVehicle, vehicleFits } from "./booking.vehicleFit";
import { DriverDay, rateDriver, toRankTrip } from "./booking.driverRank";
import { latestDriverPositions } from "../drivertracking";
import { businessToday } from "../../../util/businessTime";
import { formatTripNumber } from "../../../util/tripNumber";
import { AUTO_ASSIGN_DAYS, autoAssignBookingFilter, autoAssignServiceDateRange } from "./booking.autoAssignWindow";

export type BulkAssignPayload = {
  bookingIds?: string[];
  driverIds?: string[];
  countyId?: string;
  /** The preview staff confirmed: a trip whose best driver changed is skipped. */
  shown?: { bookingId: string; driverId: string }[];
};

export type BulkAssignResult = {
  totalBookings: number;
  totalDrivers: number;
  assigned: number;
  skipped: string[];
  assignments: { bookingId: string; driverId: string; driverName: string; reason: string }[];
};

export type BulkAssignPreview = {
  totalBookings: number;
  totalDrivers: number;
  assignments: (BulkAssignResult["assignments"][number] & {
    tripNumber: string;
    serviceDate: string;
    pickupTime: string;
    emptyMiles: number | null;
  })[];
  skipped: { bookingId: string; tripNumber: string; reason: string }[];
};

/** One driver's trips on one day, plus where that day starts. */
const dayKey = (driverId: unknown, day: unknown) => `${String(driverId)}|${String(day)}`;

const toObjectIds = (ids?: string[]) =>
  (ids ?? [])
    .map((id) => String(id).trim())
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));

type SkippedTrip = { booking: { _id: Types.ObjectId }; reason: string };

/** Why ticked trips are not among the trips Auto-Assign works on. */
const whyNotTaken = async (
  ids: Types.ObjectId[],
  scope: Awaited<ReturnType<typeof getDataScope>>,
): Promise<SkippedTrip[]> => {
  if (!ids.length) return [];
  const filter: Record<string, unknown> = { _id: { $in: ids } };
  addScopeToFilter(filter, scope);
  const trips = await Booking.find(filter)
    .select("_id serviceDate driverId isApproved bookingStatus willCallStatus")
    .lean();
  const { $gte: first, $lte: last } = autoAssignServiceDateRange();
  return trips.map((t) => {
    let reason = "This trip can't be auto-assigned.";
    if (t.driverId) reason = "This trip already has a driver.";
    else if (["cancelled", "no-show", "completed", "trip-completed"].includes(t.bookingStatus)) {
      reason = "This trip is closed.";
    } else if (t.isApproved !== "approved") reason = "This trip is not approved yet.";
    else if (["awaiting", "requested"].includes(String(t.willCallStatus ?? ""))) {
      reason = "This Will Call return is not activated yet.";
    } else if (t.serviceDate < first || t.serviceDate > last) {
      reason = `Auto-Assign covers ${AUTO_ASSIGN_DAYS} only. Assign this trip by hand.`;
    }
    return { booking: t, reason };
  });
};

/** The driver's last phone position is a starting point only this soon after it. */
const POSITION_FRESH_MS = 30 * 60 * 1000;

/**
 * The best driver for each unassigned, approved booking (QA 23 Dec 2026,
 * D36-44). Only on-duty drivers with an active vehicle that fits the rider,
 * who can reach the pickup in time. Among those, the fewest added empty miles
 * and the lightest day win (booking.driverRank). Same data = same plan, so the
 * preview is what gets assigned.
 */
const planBulkAssign = async (
  user: JwtPayload,
  payload: BulkAssignPayload,
) => {
  // 1. Unassigned, approved bookings (optionally limited to the given ids / county).
  // Same rule as the button's count (GET /booking/approved?autoAssign=true).
  const bookingFilter = autoAssignBookingFilter();
  const pickedBookings = toObjectIds(payload.bookingIds);
  if (pickedBookings.length) bookingFilter._id = { $in: pickedBookings };
  const countyIds = countyIdsFromQuery(payload.countyId);
  if (countyIds.length) bookingFilter.countyId = { $in: countyIds };
  // QA-17: never assign trips outside the user's Funding Sources.
  const scope = await getDataScope(user);
  addScopeToFilter(bookingFilter, scope);

  const found = await Booking.find(bookingFilter)
    .select(
      "_id serviceDate pickupTime mobilityRequirements bookingStatus pickupLocation dropOffLocation selectedRouteMiles calculatedRouteMileage",
    )
    .sort({ serviceDate: 1, pickupTime: 1 })
    .populate("mobilityRequirements", "name")
    .lean();
  const mobilityOf = (b: (typeof found)[number]) =>
    (b.mobilityRequirements as unknown as { name?: string } | null | undefined)?.name;
  // Wheelchair / stretcher trips first: few vehicles fit them, so a walking
  // rider must not take their slot.
  const bookings = [
    ...found.filter((b) => needsSpecialVehicle(mobilityOf(b))),
    ...found.filter((b) => !needsSpecialVehicle(mobilityOf(b))),
  ];
  // A ticked trip Auto-Assign does not take is named with the reason.
  const notTaken = await whyNotTaken(
    pickedBookings.filter((id) => !found.some((b) => String(b._id) === String(id))),
    scope,
  );
  if (!bookings.length) {
    return { totalBookings: 0, totalDrivers: 0, plan: [], skipped: notTaken };
  }

  // 2. On-duty drivers (User.isOnDuty is synced from duty sessions; re-check cache).
  const driverFilter: Record<string, unknown> = {
    ...ASSIGNABLE_DRIVER_FILTER,
    isOnDuty: true,
  };
  const pickedDrivers = toObjectIds(payload.driverIds);
  if (pickedDrivers.length) driverFilter._id = { $in: pickedDrivers };
  const candidates = await User.find(driverFilter)
    .select("firstName lastName")
    .lean();
  const onDutyFlags = await Promise.all(
    candidates.map((d) => isDriverOnDuty(String(d._id))),
  );
  const onDuty = candidates.filter((_, i) => onDutyFlags[i]);
  if (!onDuty.length) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "No active (on-duty) drivers available to assign.",
    );
  }

  const vehicles = await Promise.all(onDuty.map((d) => workingVehicle(d._id)));
  const vehicleOf = new Map(onDuty.map((d, i) => [String(d._id), vehicles[i]]));
  const drivers = onDuty.filter((_, i) => vehicles[i] !== null);
  if (!drivers.length) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "No on-duty driver has an active vehicle. Assign vehicles in Fleet first.",
    );
  }

  const taken = await Booking.find({
    driverId: { $in: drivers.map((d) => d._id) },
    serviceDate: { $in: [...new Set(bookings.map((b) => b.serviceDate))] },
    bookingStatus: { $in: ["assigned", "in-progress", "confirmed", "trip-started"] },
  })
    .select(
      "driverId serviceDate pickupTime pickupLocation dropOffLocation selectedRouteMiles calculatedRouteMileage",
    )
    .lean();
  const startOf = (t: { pickupTime?: unknown }) => clockToMinutes(String(t.pickupTime ?? ""));
  const today = businessToday();
  const positions = bookings.some((b) => b.serviceDate === today)
    ? await latestDriverPositions(drivers.map((d) => String(d._id)))
    : new Map<string, { t: number; lat: number; lng: number }>();
  const days = new Map<string, DriverDay>();
  const dayOf = (driverId: string, day: string): DriverDay => {
    const key = dayKey(driverId, day);
    let found = days.get(key);
    if (!found) {
      const position = day === today ? positions.get(driverId) : undefined;
      const depot = vehicleOf.get(driverId)?.depotLocation;
      const base: DriverDay["base"] =
        position && Date.now() - position.t <= POSITION_FRESH_MS
          ? { point: [position.lng, position.lat], label: "the driver's position" }
          : Array.isArray(depot) && depot.length === 2
            ? { point: [depot[0], depot[1]], label: "the depot" }
            : null;
      found = { trips: [], base };
      days.set(key, found);
    }
    return found;
  };
  for (const t of taken) {
    dayOf(String(t.driverId), t.serviceDate).trips.push(toRankTrip(t, startOf(t)));
  }

  const plan: {
    booking: (typeof found)[number];
    driverId: string;
    driverName: string;
    emptyMiles: number | null;
    reason: string;
  }[] = [];
  const skipped: SkippedTrip[] = [...notTaken];
  for (const booking of bookings) {
    const trip = toRankTrip(booking, startOf(booking));
    const fitting = drivers.filter((d) =>
      vehicleFits(vehicleOf.get(String(d._id)), mobilityOf(booking)),
    );
    let best: { id: string; name: string; score: number; emptyMiles: number | null; reason: string } | null =
      null;
    for (const d of fitting) {
      const id = String(d._id);
      const rated = rateDriver(trip, dayOf(id, booking.serviceDate));
      if (!rated.ok || (best && rated.score >= best.score)) continue;
      best = {
        id,
        name: `${d.firstName ?? ""} ${d.lastName ?? ""}`.trim(),
        score: rated.score,
        emptyMiles: rated.emptyMiles,
        reason: rated.reason,
      };
    }
    if (!best) {
      skipped.push({
        booking,
        reason: fitting.length
          ? "No fitting driver is free at this time."
          : "No on-duty driver has a vehicle for this rider.",
      });
      continue;
    }
    dayOf(best.id, booking.serviceDate).trips.push(trip);
    plan.push({
      booking,
      driverId: best.id,
      driverName: best.name,
      emptyMiles: best.emptyMiles,
      reason: best.reason,
    });
  }
  return { totalBookings: bookings.length, totalDrivers: drivers.length, plan, skipped };
};

/** POST /booking/bulk-assign-preview: what Auto-Assign would do. Saves nothing. */
export const previewBulkAssign = async (
  user: JwtPayload,
  payload: BulkAssignPayload,
): Promise<BulkAssignPreview> => {
  const { plan, skipped, ...totals } = await planBulkAssign(user, payload);
  return {
    ...totals,
    assignments: plan.map((p) => ({
      bookingId: String(p.booking._id),
      tripNumber: formatTripNumber(p.booking._id),
      serviceDate: p.booking.serviceDate,
      pickupTime: p.booking.pickupTime,
      driverId: p.driverId,
      driverName: p.driverName,
      emptyMiles: p.emptyMiles,
      reason: p.reason,
    })),
    skipped: skipped.map((s) => ({
      bookingId: String(s.booking._id),
      tripNumber: formatTripNumber(s.booking._id),
      reason: s.reason,
    })),
  };
};

/**
 * Assigns the plan. Each driver (and the trip's rider) gets a push for every
 * trip assigned.
 */
export const bulkAssignDrivers = async (
  user: JwtPayload,
  payload: BulkAssignPayload,
): Promise<BulkAssignResult> => {
  const actorId = user.id?.toString();
  const planned = await planBulkAssign(user, payload);
  if (!planned.totalBookings) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      planned.skipped[0]?.reason ?? `No unassigned trips for ${AUTO_ASSIGN_DAYS}.`,
    );
  }
  const shown = payload.shown && new Map(payload.shown.map((s) => [s.bookingId, s.driverId]));
  const assignments: BulkAssignResult["assignments"] = [];
  const skipped = planned.skipped.map((s) => String(s.booking._id));
  const vehicleByDriver = new Map<string, Awaited<ReturnType<typeof assignmentFields>>>();

  for (const { booking, driverId, driverName, reason } of planned.plan) {
    if (shown && shown.get(String(booking._id)) !== driverId) {
      skipped.push(String(booking._id));
      continue;
    }

    // Guard against a race: only take the booking if it is still unassigned.
    // QA 2026-12-22: the driver's vehicle comes with them; assignSeq +1.
    const vehicleFields = vehicleByDriver.get(driverId) ?? (await assignmentFields(driverId));
    vehicleByDriver.set(driverId, vehicleFields);
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, driverId: { $in: [null] } },
      {
        driverId: new Types.ObjectId(driverId),
        bookingStatus: "assigned",
        ...vehicleFields,
        ...ASSIGN_SEQ_INC,
      },
      { returnDocument: "after" },
    ).lean();
    if (!updated) {
      skipped.push(String(booking._id));
      continue;
    }

    const bookingId = String(booking._id);
    assignments.push({
      bookingId,
      driverId,
      driverName,
      reason,
    });

    await SystemLogServices.createSystemLogIntoDB({
      actor: user,
      action: "UPDATE",
      module: "booking",
      entityType: "Booking",
      entityId: bookingId,
      description: `Bulk-assigned booking ${bookingId} to driver ${driverId}`,
      changes: collectSystemLogChanges(
        { driverId: null, bookingStatus: "confirmed" },
        { driverId, bookingStatus: "assigned" },
        ["driverId", "bookingStatus"],
      ),
    });
    await pushAudit(
      bookingId,
      await buildAuditEntry(user, "assigned", `Assigned${driverName ? ` to ${driverName}` : ""} (Auto-Assign: ${reason})`, {
        changes: [
          { field: "driverId", from: null, to: driverId },
          { field: "bookingStatus", from: booking.bookingStatus, to: "assigned" },
        ],
      }),
    );

    // Same dynamic text as a single assignment (rider name, date, time, trip #).
    const ctx = await buildTripContext(updated);
    const driverCopy = tripStatusCopy("assigned", "driver", ctx);
    const riderCopy = tripStatusCopy("assigned", "rider", ctx);
    // Live update for the driver's and rider's apps (screens reload). The
    // "driver assigned" notice itself comes from noticeDriverAssigned below
    // (QA-14: one alert per assignment, same as a single assign).
    await emitBookingStatus(
      updated,
      { rider: riderCopy, driver: driverCopy },
      actorId,
      { coveredByNotify: coveredByNotify({ before: { ...updated, driverId: null }, after: updated, actor: user }) },
    );
    // QA-14: N-30 / N-60 (+ N-37 schedule conflict check) and trip timers.
    void noticeDriverAssigned(updated, user);
    void scheduleTripTimers(updated as never);
  }

  return {
    totalBookings: planned.totalBookings,
    totalDrivers: planned.totalDrivers,
    assigned: assignments.length,
    skipped,
    assignments,
  };
};
