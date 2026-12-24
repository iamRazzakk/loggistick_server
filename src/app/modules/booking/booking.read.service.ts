/** Read-only booking lists and lookups. */
import {
  andInScope,
  fundingSourceFilter,
  getDataScope,
  isFundingSourceInScope,
} from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";
import { Booking } from "./booking.model";
import { showReturnLegTime } from "./booking.returnTime";
import { autoAssignBookingFilter } from "./booking.autoAssignWindow";
import { JwtPayload } from "jsonwebtoken";
import QueryBuilder from "../../builder/queryBuilder";
import { Types } from "mongoose";
import { format } from "date-fns";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { BookingStatus } from "../../../enums/BookingStatus";
import {
  presentBookingForViewer,
  presentBookingsForViewer,
  withBookingFields,
} from "./booking.presenter";
import { Driverrating } from "../driverrating";
import {
  buildApprovedBookingFilter,
  buildPendingBookingFilter,
} from "./booking.query";
import { STAFF } from "./booking.constant";

/** Strict 24-hex check (Types.ObjectId.isValid also accepts any 12-char string). */
export const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const assertObjectId = (value: unknown, label = "id") => {
  if (!isObjectIdString(value)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Invalid ${label}`);
  }
};

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** page/limit from the query string, with a hard page-size cap. */
export const pageParams = (
  query: Record<string, unknown>,
  maxLimit: number,
  defaultLimit = 10,
) => ({
  page: Math.min(toPositiveInt(query.page, 1), 10_000),
  limit: Math.min(toPositiveInt(query.limit, defaultLimit), maxLimit),
});

/**
 * Query-string keys that must never reach QueryBuilder.filter(): it merges
 * them over the base filter, so `?userId=<someone>` would replace the owner
 * condition.
 */
const OWNER_KEYS = ["userId", "driverId", "_id", "id", "cancelledBy", "noShowBy"];
export const withoutOwnerKeys = (query: Record<string, any>) => {
  const rest = { ...query };
  for (const key of OWNER_KEYS) delete rest[key];
  return rest;
};

const MY_BOOKINGS_MAX_LIMIT = 100;

/** Built separately so tests can inspect the final filter. */
export const buildMyBookingsQuery = (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  const id = new Types.ObjectId(user.id);
  const mine =
    user.role === USER_ROLES.USER
      ? { userId: id }
      : user.role === USER_ROLES.DRIVER
        ? { driverId: id }
        : { $or: [{ userId: id }, { driverId: id }] };

  const {
    serviceDate: _serviceDate,
    bookingStatus,
    ...restQuery
  } = withoutOwnerKeys(query);

  const CLOSED = ["completed", "cancelled", "no-show"] as const;
  const base = {
    ...mine,
    serviceDate: { $gte: format(new Date(), "yyyy-MM-dd") },
    // ?bookingStatus= may only narrow to one open status, never re-open closed ones.
    bookingStatus:
      typeof bookingStatus === "string" && bookingStatus && !(CLOSED as readonly string[]).includes(bookingStatus)
        ? (bookingStatus as BookingStatus)
        : { $nin: CLOSED },
  };
  const qb = new QueryBuilder(Booking.find(base), {
    ...restQuery,
    ...pageParams(query, MY_BOOKINGS_MAX_LIMIT),
  })
    .fields()
    .filter()
    .sort()
    .populate(["userId", "driverId"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
    })
    .paginate();
  return qb;
};

// get all my bookings
export const getAllMyBookingsFromDB = async (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  const qb = buildMyBookingsQuery(user, query);
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  return {
    data: presentBookingsForViewer(data, user.role),
    meta,
  };
};

// all pending bookings
/** `?willCall=pending`: only Will Call returns dispatch hasn't scheduled yet. */
const applyWillCallFilter = (filter: Record<string, unknown>, willCall: unknown) => {
  if (String(willCall ?? "").toLowerCase() === "pending") {
    filter.willCallStatus = { $in: ["awaiting", "requested"] };
  }
};

export const getAllBookingsFromDB = async (
  _user: JwtPayload,
  rawQuery: Record<string, any>,
) => {
  const { willCall, ...query } = rawQuery;
  const safeQuery = {
    ...query,
    limit: Math.min(Math.max(Number(query.limit) || 10, 1), 50),
    page: Math.max(Number(query.page) || 1, 1),
  };

  const bookingFilter = await buildPendingBookingFilter(query.searchTerm);
  applyWillCallFilter(bookingFilter, willCall);

  const qb = new QueryBuilder(Booking.find(bookingFilter), safeQuery)
    .filter()
    .sort()
    .paginate()
    .populate(["userId", "driverId", "mobilityRequirements", "payerSource"], {
      // QA 2026-12-19: phone and date of birth for the trip editor (Phone / Age).
      userId: "firstName lastName middleName profile contact dateOfBirth",
      driverId: "firstName lastName middleName profile contact",
      mobilityRequirements: "name price icon",
      payerSource: "name type",
    });
  qb.modelQuery = qb.modelQuery.populate([
    {
      path: "countyId",
      select: "name programName",
    },
  ]);
  // QA-17: only the Funding Sources the user may see (also in the count).
  qb.modelQuery = andInScope(qb.modelQuery, await getDataScope(_user));

  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  await showReturnLegTime(data);
  return { data: presentBookingsForViewer(data, _user.role), meta };
};

const APPROVED_MAX_LIMIT = 100;

// all approved bookings (dispatch board). Was unpaginated: every request —
// including the tab badge that asks for limit=1 — loaded every approved trip.
export const getAllApprovedBookingsFromDB = async (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  const { searchTerm, unassign, willCall, autoAssign, ...restQuery } = query;
  const bookingFilter = await buildApprovedBookingFilter(searchTerm);
  applyWillCallFilter(bookingFilter, willCall);
  // ?autoAssign=true: exactly what Auto-Assign would pick up (today and
  // tomorrow, no waiting Will Call return), so its count matches the worker.
  const forAutoAssign = String(autoAssign ?? "").toLowerCase() === "true";
  if (forAutoAssign) {
    Object.assign(bookingFilter, autoAssignBookingFilter());
  } else if (unassign !== undefined && String(unassign).trim() !== "") {
    const isUnassigned = String(unassign).toLowerCase() === "true";
    bookingFilter.driverId = isUnassigned
      ? { $in: [null] }
      : { $exists: true, $ne: null };
  }

  const qb = new QueryBuilder(Booking.find(bookingFilter), {
    ...restQuery,
    ...pageParams(restQuery, APPROVED_MAX_LIMIT),
  })
    .filter()
    .sort()
    .paginate();
  qb.modelQuery = qb.modelQuery.populate([
    { path: "userId", select: "firstName lastName middleName profile contact dateOfBirth" },
    { path: "mobilityRequirements", select: "name price icon" },
    { path: "driverId", select: "firstName lastName middleName" },
    { path: "payerSource", select: "name type" },
    {
      path: "countyId",
      select: "name programName",
    },
  ]);
  qb.modelQuery = andInScope(qb.modelQuery, await getDataScope(user));
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);
  await showReturnLegTime(data);
  return { data: presentBookingsForViewer(data, user.role), meta };
};

/** Average rating in MongoDB instead of downloading every rating row. */
const averageDriverRating = async (driverId: Types.ObjectId | string) => {
  const [row] = await Driverrating.aggregate<{ avg: number | null }>([
    { $match: { driverId: new Types.ObjectId(String(driverId)) } },
    { $group: { _id: null, avg: { $avg: "$rating" } } },
  ]);
  return row?.avg ?? 0;
};

/** Rider fields staff get on GET /booking/:id (as on the Trip History list, plus email). */
export const BY_ID_RIDER_FIELDS = "firstName lastName middleName profile contact email dateOfBirth";

// get booking by id
export const getBookingByIdFromDB = async (id: string, user: JwtPayload) => {
  assertObjectId(id, "booking id");
  const query = Booking.findById(id).populate({
    path: "driverId",
    select: "firstName lastName middleName profile contact",
  });
  // QA 12/22 round 6 #1: staff open a trip by id from a notification. Without
  // these the dashboard showed rider "Rider", mobility Unknown and the wrong
  // funding source. Same fields as the Trip History list. Riders and drivers
  // keep the response they had (ids), which their apps read.
  if (STAFF.has(user.role)) {
    query.populate([
      { path: "userId", select: BY_ID_RIDER_FIELDS },
      { path: "mobilityRequirements", select: "name price icon" },
      { path: "payerSource", select: "name type" },
      { path: "countyId", select: "name programName" },
    ]);
  }
  const booking = await query.lean();

  if (!booking) return [];
  // QA-17: outside the user's Funding Sources reads the same as missing.
  if (!isFundingSourceInScope(await getDataScope(user), booking.countyId)) return [];

  const driver = booking.driverId as {
    _id?: Types.ObjectId;
    firstName?: string;
    lastName?: string;
    middleName?: string;
    profile?: string;
    contact?: string;
  } | null;

  // Riders and drivers may only open their own trip (was readable by anyone
  // with a token: pickup/drop-off, notes, driver phone, fare).
  if (!STAFF.has(user.role)) {
    const ownerId =
      user.role === USER_ROLES.DRIVER
        ? (driver?._id ?? booking.driverId)
        : booking.userId;
    if (!ownerId || String(ownerId) !== String(user.id)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You can only view your own booking",
      );
    }
  }

  await showReturnLegTime([booking]);
  if (!driver?._id) {
    return presentBookingForViewer(
      { ...booking, driverRating: 0, totalTripCompleted: 0 },
      user.role,
    );
  }

  const [driverRating, totalTripCompleted] = await Promise.all([
    averageDriverRating(driver._id),
    // Was every booking ever assigned (cancelled / no-show included).
    Booking.countDocuments({ driverId: driver._id, bookingStatus: "completed" }),
  ]);

  return presentBookingForViewer(
    {
      ...booking,
      driverId: {
        ...driver,
        driverRating,
        totalTripCompleted,
      },
    },
    user.role,
  );
};

/** Hard cap: this endpoint has no pagination contract. */
const SCHEDULED_MAX_ROWS = 2000;

// scheduled bookings, grouped by driver
export const getScheduledBookingsFromDB = async (
  _query: Record<string, any>,
  user?: JwtPayload,
) => {
  // Unassigned rows used to be loaded and then dropped in Node; a driver used
  // to see every driver's schedule.
  const filter: Record<string, unknown> = {
    serviceDate: { $gte: format(new Date(), "yyyy-MM-dd") },
    driverId: { $ne: null },
  };
  if (user?.role === USER_ROLES.DRIVER) {
    filter.driverId = new Types.ObjectId(String(user.id));
  }
  Object.assign(filter, fundingSourceFilter(await getDataScope(user)));
  const bookings = await Booking.find(filter)
    .sort({ serviceDate: 1, pickupTime: 1 })
    .limit(SCHEDULED_MAX_ROWS)
    .populate([
      { path: "userId", select: "firstName lastName middleName profile" },
      { path: "driverId", select: "firstName lastName middleName profile" },
    ])
    .lean();
  const grouped = new Map<string, { driver: any; bookings: any[] }>();

  for (const booking of bookings) {
    const driver = booking.driverId as any;
    const driverKey = driver?._id?.toString();

    if (!driverKey) continue;

    if (!grouped.has(driverKey)) {
      grouped.set(driverKey, { driver, bookings: [] });
    }

    const { driverId: _omit, ...rest } = withBookingFields(booking);
    grouped.get(driverKey)!.bookings.push(rest);
  }

  return Array.from(grouped.values()).map((item) => ({
    driver: item.driver,
    serviceDate: format(new Date(item.bookings[0]?.serviceDate), "yyyy-MM-dd"),
    bookings: item.bookings,
  }));
};

// single rider booking history

export const getSingleRiderBookingHistoryFromDB = async (id: string, user?: JwtPayload) => {
  assertObjectId(id, "rider id");
  // QA-17: a rider outside the user's scope is not found; a rider with trips
  // under two Funding Sources shows only the user's.
  const scope = await getDataScope(user);
  await assertRiderInScope(scope, id);
  const bookings = await Booking.find({
    userId: new Types.ObjectId(id),
    ...fundingSourceFilter(scope),
  })
    .populate([
      { path: "userId", select: "firstName lastName middleName profile" },
      { path: "driverId", select: "firstName lastName middleName profile" },
    ])
    .sort("-serviceDate")
    .lean();
  return bookings.map((booking) => withBookingFields(booking));
};
