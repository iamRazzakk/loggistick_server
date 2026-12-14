/** Staff-facing lists of drivers, riders and driver applications. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { Types } from "mongoose";
import { Booking } from "../booking";
import { USER_ROLES } from "../../../enums/user";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_HIDDEN_FIELDS, listPaging, safeListQuery } from "./user.query";

// driver list
const PUBLIC_DRIVER_FIELDS =
  "firstName middleName lastName profile trip isOnDuty location";

const SEARCH_FIELDS = ["firstName", "lastName", "middleName", "email", "contact"];

/** Plain fields staff may filter a user list by (?isBanned=true, ?county=…). */
const STAFF_FILTER_FIELDS = [
  "isBanned",
  "isOnDuty",
  "verified",
  "county",
  "isCoPayExempt",
  "authorizationID",
] as const;

const FINISHED_TRIP_STATUSES = ["completed", "trip-completed"];

/**
 * The `trip` field on User is never updated, so lists showed 0 trips.
 * Count finished trips from bookings instead (by rider or by driver).
 * One aggregation for the whole page (no N+1).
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
  const safe = safeListQuery(query, STAFF_FILTER_FIELDS);
  const term = String(safe.searchTerm ?? "").trim().slice(0, 100);
  const base = {
    role: USER_ROLES.DRIVER,
    isAdminVerifiedDriver: true,
  };
  const filter: Record<string, unknown> = { ...base };

  if (term) {
    const words = term
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 5);

    filter.$and = words.map((word) => ({
      $or: SEARCH_FIELDS.map((field) => ({
        [field]: { $regex: word, $options: "i" },
      })),
    }));
  }

  const isRider = actor?.role === USER_ROLES.USER;
  // Riders only see public driver info; admins/dispatchers see everything
  // except credentials / third-party ids.
  const baseQuery = User.find(filter).select(
    isRider ? PUBLIC_DRIVER_FIELDS : USER_HIDDEN_FIELDS,
  );

  // Riders may only search and page. Staff may also filter by plain fields.
  const { searchTerm: _searchTerm, sort: _sort, ...staffFilters } = safe;
  const qb = new QueryBuilder(baseQuery, {
    ...(isRider ? {} : staffFilters),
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
  const qb = new QueryBuilder(
    User.find(base).select(USER_HIDDEN_FIELDS),
    safeListQuery(query, STAFF_FILTER_FIELDS),
  )
    .filter()
    .sort()
    .search(SEARCH_FIELDS);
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
  const base = {
    verified: true,
    role: USER_ROLES.DRIVER,
    // Waiting on the driver for more information still shows in the queue.
    applicationStatus: { $in: ["pending", "info_requested"] },
    isAdminVerifiedDriver: false,
  };
  const qb = new QueryBuilder(
    User.find(base).select(USER_HIDDEN_FIELDS),
    safeListQuery(query, ["county"]),
  )
    .filter()
    .sort()
    .search(SEARCH_FIELDS);
  // ?role=SUPER_ADMIN&applicationStatus=… must not widen the list.
  qb.modelQuery = qb.modelQuery.where(base);
  qb.paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};
