import { UnrecoverableError } from "bullmq";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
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
  OVERLAP_MINUTES,
} from "./booking.assignment";
import { clockToMinutes } from "../appApi";
import { needsSpecialVehicle, vehicleFits } from "./booking.vehicleFit";
import { autoAssignBookingFilter } from "./booking.autoAssignWindow";

export type BulkAssignPayload = {
  bookingIds?: string[];
  driverIds?: string[];
  countyId?: string;
};

export type BulkAssignResult = {
  totalBookings: number;
  totalDrivers: number;
  assigned: number;
  skipped: string[];
  assignments: { bookingId: string; driverId: string; driverName: string }[];
};

/**
 * Randomly assign on-duty drivers to unassigned, approved bookings.
 * Drivers are shuffled and handed one booking at a time (round-robin), so the
 * load is spread evenly. A driver without an active vehicle gets nothing, a
 * wheelchair / stretcher rider only goes to a matching vehicle, and a
 * trip less than an hour from another one of theirs goes to the next driver
 * (QA 23 Dec 2026); a trip nobody can take is skipped. Each driver (and the trip's rider) gets a push for
 * every trip assigned.
 */
const shuffle = <T>(list: T[]): T[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const toObjectIds = (ids?: string[]) =>
  (ids ?? [])
    .map((id) => String(id).trim())
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));

export const bulkAssignDrivers = async (
  user: JwtPayload,
  payload: BulkAssignPayload,
): Promise<BulkAssignResult> => {
  const actorId = user.id?.toString();
  // 1. On-duty drivers (User.isOnDuty is synced from duty sessions; re-check cache).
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
    throw new UnrecoverableError(
      "No active (on-duty) drivers available to assign.",
    );
  }

  // 2. Unassigned, approved bookings (optionally limited to the given ids / county).
  // Same rule as the button's count (GET /booking/approved?autoAssign=true).
  const bookingFilter = autoAssignBookingFilter();
  const pickedBookings = toObjectIds(payload.bookingIds);
  if (pickedBookings.length) bookingFilter._id = { $in: pickedBookings };
  const countyIds = countyIdsFromQuery(payload.countyId);
  if (countyIds.length) bookingFilter.countyId = { $in: countyIds };
  // QA-17: never assign trips outside the user's Funding Sources.
  addScopeToFilter(bookingFilter, await getDataScope(user));

  const found = await Booking.find(bookingFilter)
    .select("_id serviceDate pickupTime mobilityRequirements")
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
  if (!bookings.length) {
    throw new UnrecoverableError(
      "No unassigned bookings found to assign.",
    );
  }

  const vehicles = await Promise.all(onDuty.map((d) => workingVehicle(d._id)));
  const vehicleOf = new Map(onDuty.map((d, i) => [String(d._id), vehicles[i]]));
  const drivers = shuffle(onDuty.filter((_, i) => vehicles[i] !== null));
  if (!drivers.length) {
    throw new UnrecoverableError(
      "No on-duty driver has an active vehicle. Assign vehicles in Fleet first.",
    );
  }

  // Pickups each driver already has, per day ("driver|day" -> minutes).
  const busy = new Map<string, number[]>();
  const slot = (driverId: unknown, day: unknown) => `${String(driverId)}|${String(day)}`;
  const addBusy = (driverId: unknown, day: unknown, pickupTime: unknown) => {
    const at = clockToMinutes(String(pickupTime ?? ""));
    if (at == null) return;
    const key = slot(driverId, day);
    busy.set(key, [...(busy.get(key) ?? []), at]);
  };
  const taken = await Booking.find({
    driverId: { $in: drivers.map((d) => d._id) },
    serviceDate: { $in: [...new Set(bookings.map((b) => b.serviceDate))] },
    bookingStatus: { $in: ["assigned", "in-progress", "confirmed", "trip-started"] },
  })
    .select("driverId serviceDate pickupTime")
    .lean();
  for (const t of taken) addBusy(t.driverId, t.serviceDate, t.pickupTime);
  const isFree = (driverId: unknown, day: unknown, pickupTime: unknown) => {
    const at = clockToMinutes(String(pickupTime ?? ""));
    return (
      at == null ||
      !(busy.get(slot(driverId, day)) ?? []).some((t) => Math.abs(t - at) < OVERLAP_MINUTES)
    );
  };
  let turn = 0;

  // 3. One booking at a time, round-robin across the shuffled drivers.
  const assignments: {
    bookingId: string;
    driverId: string;
    driverName: string;
  }[] = [];
  const skipped: string[] = [];
  const vehicleByDriver = new Map<string, Awaited<ReturnType<typeof assignmentFields>>>();

  for (let i = 0; i < bookings.length; i += 1) {
    const booking = bookings[i];
    const order = drivers.map((_, k) => (turn + k) % drivers.length);
    const pick = order.find(
      (k) =>
        vehicleFits(vehicleOf.get(String(drivers[k]._id)), mobilityOf(booking)) &&
        isFree(drivers[k]._id, booking.serviceDate, booking.pickupTime),
    );
    if (pick === undefined) {
      skipped.push(String(booking._id));
      continue;
    }
    const driver = drivers[pick];
    const driverId = String(driver._id);

    // Guard against a race: only take the booking if it is still unassigned.
    // QA 2026-12-22: the driver's vehicle comes with them; assignSeq +1.
    const vehicleFields = vehicleByDriver.get(driverId) ?? (await assignmentFields(driverId));
    vehicleByDriver.set(driverId, vehicleFields);
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, driverId: { $in: [null] } },
      {
        driverId: driver._id,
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

    turn = (pick + 1) % drivers.length;
    addBusy(driverId, booking.serviceDate, booking.pickupTime);
    const bookingId = String(booking._id);
    assignments.push({
      bookingId,
      driverId,
      driverName: `${driver.firstName ?? ""} ${driver.lastName ?? ""}`.trim(),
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
    const driverName = `${driver.firstName ?? ""} ${driver.lastName ?? ""}`.trim();
    await pushAudit(
      bookingId,
      await buildAuditEntry(user, "assigned", `Assigned${driverName ? ` to ${driverName}` : ""} (random assign)`, {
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
    totalBookings: bookings.length,
    totalDrivers: drivers.length,
    assigned: assignments.length,
    skipped,
    assignments,
  };
};
