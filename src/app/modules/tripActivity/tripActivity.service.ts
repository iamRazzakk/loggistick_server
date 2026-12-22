import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import { errorLogger } from "../../../shared/logger";
import { User } from "../user";
import {
  ITripActivity,
  TRIP_ACTIVITY_TYPES,
  TripActivityType,
} from "./tripActivity.interface";
import { TripActivity } from "./tripActivity.model";
import { Booking } from "../booking";
import { fundingSourceFilter, getDataScope } from "../../../helpers/dataScope";
import { formatTripNumber } from "../../../util/tripNumber";

const DROPPED_OFF = new Set(["trip-completed", "completed"]);

/**
 * Which trip step a status change is, or undefined if it is not one.
 *
 * "confirmed" also means "dispatch approved the booking", so arrival is
 * decided by the caller (`isDriverArrival`), not by the status alone.
 * A paid trip skips "trip-completed" and goes straight to "completed"; both
 * count as drop-off, but "trip-completed" → "completed" (payment) does not.
 */
export const tripActivityTypeFor = (
  previousStatus: string | undefined,
  nextStatus: string | undefined,
  isDriverArrival: boolean,
): TripActivityType | undefined => {
  if (!nextStatus || previousStatus === nextStatus) return undefined;
  if (nextStatus === "in-progress") return "on_the_way_to_pickup";
  if (nextStatus === "confirmed" && isDriverArrival) return "driver_arrived";
  if (nextStatus === "trip-started") return "passenger_onboard";
  if (DROPPED_OFF.has(nextStatus) && !DROPPED_OFF.has(previousStatus ?? ""))
    return "passenger_dropped_off";
  return undefined;
};

type BookingSnapshot = {
  _id: unknown;
  userId?: unknown;
  driverId?: unknown;
  bookingStatus?: string;
  serviceDate?: string;
  pickupTime?: string;
};

const idOf = (value: unknown) => {
  if (value == null) return "";
  const nested = (value as { _id?: unknown })._id;
  return String(nested ?? value);
};

const toObjectId = (value: unknown) => {
  const id = idOf(value);
  return Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : undefined;
};

type NamedUser = { _id: unknown; firstName?: string; lastName?: string };

const fullName = (user?: NamedUser) =>
  [user?.firstName, user?.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

/**
 * Save the trip step a status change made, if it made one.
 * Never throws: the booking is already saved, a lost activity is only logged.
 */
const recordTripActivity = async (input: {
  before: { bookingStatus?: string };
  after: BookingSnapshot;
  isDriverArrival: boolean;
  actor?: JwtPayload;
}) => {
  try {
    const type = tripActivityTypeFor(
      input.before.bookingStatus,
      input.after.bookingStatus,
      input.isDriverArrival,
    );
    if (!type) return null;

    const booking = input.after;
    const riderId = toObjectId(booking.userId);
    const driverId = toObjectId(booking.driverId);
    const ids = [riderId, driverId].filter(Boolean);
    const users = ids.length
      ? await User.find({ _id: { $in: ids } })
          .select("firstName lastName")
          .lean<NamedUser[]>()
      : [];
    const nameOf = (id?: Types.ObjectId) =>
      id ? fullName(users.find((u) => String(u._id) === String(id))) : "";

    return await TripActivity.create({
      bookingId: toObjectId(booking._id),
      tripNo: formatTripNumber(booking._id),
      type,
      bookingStatus: booking.bookingStatus,
      riderId,
      riderName: nameOf(riderId) || undefined,
      driverId,
      driverName: nameOf(driverId) || undefined,
      serviceDate: booking.serviceDate,
      pickupTime: booking.pickupTime,
      actorId: toObjectId(input.actor?.id),
      actorRole: input.actor?.role,
      occurredAt: new Date(),
    });
  } catch (error) {
    errorLogger.error(
      `Trip activity not saved for booking ${idOf(input.after._id)}`,
      error,
    );
    return null;
  }
};

const MAX_LIMIT = 100;

const positiveInt = (value: unknown, fallback: number) => {
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toDate = (value: unknown, endOfDay = false) => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) return undefined;
  // A bare "yyyy-MM-dd" "to" date includes that whole day.
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    date.setUTCHours(23, 59, 59, 999);
  }
  return date;
};

/**
 * Newest first. Query: page, limit (≤100), type, bookingId, driverId,
 * searchTerm (trip #, rider or driver name), from / to (dates).
 * Only known keys are read, so no query param becomes a raw Mongo filter.
 */
const getTripActivitiesFromDB = async (query: Record<string, unknown>, user?: JwtPayload) => {
  const page = positiveInt(query.page, 1);
  const limit = Math.min(positiveInt(query.limit, 20), MAX_LIMIT);
  const filter: Record<string, unknown> = {};

  const type = typeof query.type === "string" ? query.type.trim() : "";
  if ((TRIP_ACTIVITY_TYPES as readonly string[]).includes(type)) {
    filter.type = type;
  }
  const bookingId = toObjectId(query.bookingId);
  if (query.bookingId && bookingId) filter.bookingId = bookingId;
  const driverId = toObjectId(query.driverId);
  if (query.driverId && driverId) filter.driverId = driverId;

  const from = toDate(query.from);
  const to = toDate(query.to, true);
  if (from || to) {
    filter.occurredAt = {
      ...(from ? { $gte: from } : {}),
      ...(to ? { $lte: to } : {}),
    };
  }

  const term =
    typeof query.searchTerm === "string" ? query.searchTerm.trim() : "";
  if (term) {
    const regex = { $regex: escapeRegex(term.slice(0, 100)), $options: "i" };
    // Rows saved before QA 12/22 hold "9A921B", newer ones "LOGISS-9A921B":
    // match the trip number on its 6-character part so both are found.
    const tripPart = term.replace(/^#/, "").replace(/^LOGISS-?/i, "").trim();
    const tripRegex = tripPart
      ? { $regex: escapeRegex(tripPart.slice(0, 100)), $options: "i" }
      : regex;
    filter.$or = [
      { tripNo: tripRegex },
      { riderName: regex },
      { driverName: regex },
    ];
  }

  // QA-17: staff limited to some Funding Sources only see those trips' steps.
  const scope = await getDataScope(user);
  if (scope) {
    const bookingIds = await TripActivity.distinct("bookingId", filter);
    const allowed = await Booking.distinct("_id", {
      $and: [{ _id: { $in: bookingIds } }, fundingSourceFilter(scope)],
    });
    filter.$and = [{ bookingId: { $in: allowed } }];
  }

  const [data, total] = await Promise.all([
    TripActivity.find(filter)
      .sort({ occurredAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<ITripActivity[]>(),
    TripActivity.countDocuments(filter),
  ]);

  return {
    meta: {
      page,
      limit,
      total,
      totalPage: Math.max(1, Math.ceil(total / limit)),
    },
    data,
  };
};

export const TripActivityServices = {
  recordTripActivity,
  getTripActivitiesFromDB,
};
