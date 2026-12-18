/** Staff-facing lists of drivers, riders and driver applications. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { Types } from "mongoose";
import { Booking } from "../booking";
import { USER_ROLES } from "../../../enums/user";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_HIDDEN_FIELDS, listPaging, safeListQuery } from "./user.query";
import { DataScope, fundingSourceFilter, getDataScope } from "../../../helpers/dataScope";
import { riderScopeFilter } from "./user.scope";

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
  scope: DataScope | null = null,
) => {
  if (!users.length) return users;
  const counts = await Booking.aggregate<{ _id: Types.ObjectId; count: number }>([
    {
      $match: {
        [by]: { $in: users.map((u) => u._id) },
        bookingStatus: { $in: FINISHED_TRIP_STATUSES },
        // QA-17: only trips the viewer may see.
        ...fundingSourceFilter(scope),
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
const escapeText = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every word must match one of name, email, phone or Authorization ID, so
 * "Kabir Nazari" finds first + last name and "1211" finds the ID (QA-01/02
 * Rev4: the whole text had to match one field). Phone matches on digits, so
 * "(804) 555-0101" finds +18045550101.
 */
export const riderSearchFilter = (term: string) => {
  const words = term.trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 5);
  if (!words.length) return null;
  return {
    $and: words.map((word) => {
      const rx = { $regex: escapeText(word), $options: "i" };
      const digits = word.replace(/\D/g, "");
      return {
        $or: [
          ...SEARCH_FIELDS.map((field) => ({ [field]: rx })),
          { authorizationID: rx },
          ...(digits.length >= 3 && digits !== word ? [{ contact: { $regex: digits } }] : []),
        ],
      };
    }),
  };
};

export const getAllRidersFromDB = async (
  query: Record<string, any>,
  actor?: JwtPayload,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  // QA-17: staff limited to some Funding Sources see only those riders.
  const scope = await getDataScope(actor);
  const inScope = await riderScopeFilter(scope);
  const base = { role: USER_ROLES.USER };
  const safe = safeListQuery(query, STAFF_FILTER_FIELDS);
  const { searchTerm, ...rest } = safe;
  const search = riderSearchFilter(String(searchTerm ?? ""));
  const qb = new QueryBuilder(
    User.find(search ? { ...base, ...search } : base).select(USER_HIDDEN_FIELDS),
    rest,
  )
    .filter()
    .sort();
  // Query-string filters must not replace the role (?role=SUPER_ADMIN).
  qb.modelQuery = qb.modelQuery.where(base).populate({
    path: "county",
    select: "name programName payersId",
    populate: { path: "payersId", select: "name" },
  });
  if (Object.keys(inScope).length) qb.modelQuery = qb.modelQuery.and([inScope]);
  qb.paginate();

  const [docs, meta, statusCounts] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
    riderStatusCounts(qb.modelQuery.getFilter() as Record<string, unknown>),
  ]);
  const plain = docs.map((d) => d.toJSON() as IUser & { _id: Types.ObjectId });
  const data = await withTripCounts(plain, "userId", scope);
  return { data, meta: { ...meta, statusCounts } };
};

/**
 * Riders page KPI cards: counts for the whole filtered list (same scope,
 * search and filters, no paging). Mirrors the dashboard's mapRiderStatus:
 * banned = isBanned; active = not banned and verified (or approved).
 * Riders have no "suspended" field on the server, so that count is 0.
 */
const riderStatusCounts = async (filter: Record<string, unknown>) => {
  const notBanned = { isBanned: { $ne: true } };
  const [banned, active] = await Promise.all([
    User.countDocuments({ $and: [filter, { isBanned: true }] }),
    User.countDocuments({
      $and: [
        filter,
        notBanned,
        { $or: [{ verified: true }, { applicationStatus: "approved" }] },
      ],
    }),
  ]);
  return { active, suspended: 0, banned };
};

// driver application list
export const getAllDriverApplicationsFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const base = {
    verified: true,
    role: USER_ROLES.DRIVER,
    // Waiting on the driver for more information still shows in the queue.
    applicationStatus: { $in: ["pending", "info_requested"] as const },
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
