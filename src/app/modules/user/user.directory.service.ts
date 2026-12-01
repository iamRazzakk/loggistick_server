/** Staff-facing lists of drivers, riders and driver applications. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { Types } from "mongoose";
import { Booking } from "../booking";
import { USER_ROLES } from "../../../enums/user";
import QueryBuilder from "../../builder/queryBuilder";

// driver list
const PUBLIC_DRIVER_FIELDS =
  "firstName middleName lastName profile trip isOnDuty location";

/** Never sent in a user list (internal or payment ids). */
const HIDDEN_LIST_FIELDS =
  "-tokenVersion -socialId -stripeCustomerId -stripeDefaultPaymentMethodId";

/** Page size for user lists: default 10, never more than this per request. */
const USER_LIST_MAX_LIMIT = 200;

const listPaging = (query: Record<string, any>) => {
  const toInt = (value: unknown, fallback: number) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 1 ? n : fallback;
  };
  return {
    page: toInt(query.page, 1),
    limit: Math.min(toInt(query.limit, 10), USER_LIST_MAX_LIMIT),
  };
};

const FINISHED_TRIP_STATUSES = ["completed", "trip-completed"];

/**
 * The `trip` field on User is never updated, so lists showed 0 trips.
 * Count finished trips from bookings instead (by rider or by driver).
 */
const withTripCounts = async <T extends { _id: unknown }>(
  users: T[],
  by: "userId" | "driverId",
) => {
  if (!users.length) return users;
  const counts = await Booking.aggregate<{ _id: Types.ObjectId; count: number }>([
    {
      $match: {
        [by]: { $in: users.map((u) => u._id) },
        bookingStatus: { $in: FINISHED_TRIP_STATUSES },
      },
    },
    { $group: { _id: `$${by}`, count: { $sum: 1 } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.count]));
  return users.map((u) => ({ ...u, trip: byId.get(String(u._id)) ?? 0 }));
};

export const getAllDriversFromDB = async (
  query: Record<string, any>,
  actor?: JwtPayload,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const { searchTerm, ...restQuery } = query;
  const term = String(searchTerm ?? "").trim();
  const base = {
    role: USER_ROLES.DRIVER,
    isAdminVerifiedDriver: true,
  };
  const filter: Record<string, unknown> = { ...base };

  if (term) {
    const words = term
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .split(/\s+/)
      .filter(Boolean);

    filter.$and = words.map((word) => ({
      $or: ["firstName", "lastName", "middleName", "email", "contact"].map(
        (field) => ({
          [field]: { $regex: word, $options: "i" },
        }),
      ),
    }));
  }

  const isRider = actor?.role === USER_ROLES.USER;
  // Riders only see public driver info; admins/dispatchers see everything.
  const baseQuery = User.find(filter).select(
    isRider ? PUBLIC_DRIVER_FIELDS : HIDDEN_LIST_FIELDS,
  );

  // Riders may only search and page. Staff may also filter by fields.
  const qb = new QueryBuilder(baseQuery, {
    ...(isRider ? {} : restQuery),
    ...listPaging(query),
  }).filter();
  // Query-string filters must not replace the base conditions
  // (e.g. ?role=SUPER_ADMIN used to list admins here).
  qb.modelQuery = qb.modelQuery.where(base).sort("-createdAt _id");
  qb.paginate();

  const [docs, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  const plain = docs.map((d) => d.toJSON() as IUser & { _id: Types.ObjectId });
  const data = await withTripCounts(plain, "driverId");
  return { data, meta };
};

// rider list
export const getAllRidersFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const base = { role: USER_ROLES.USER };
  const qb = new QueryBuilder(User.find(base).select(HIDDEN_LIST_FIELDS), {
    ...query,
    ...listPaging(query),
  })
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"]);
  // Query-string filters must not replace the role (?role=SUPER_ADMIN).
  qb.modelQuery = qb.modelQuery.where(base).populate({
    path: "county",
    select: "name programName",
  });
  qb.paginate();

  const [docs, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  const plain = docs.map((d) => d.toJSON() as IUser & { _id: Types.ObjectId });
  const data = await withTripCounts(plain, "userId");
  return { data, meta };
};

// driver application list
export const getAllDriverApplicationsFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const qb = new QueryBuilder(
    User.find({
      verified: true,
      role: USER_ROLES.DRIVER,
      applicationStatus: "pending",
      isAdminVerifiedDriver: false,
    }),
    query,
  )
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"])
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// DISPATCHER create
