import { format } from "date-fns";
import QueryBuilder from "../../builder/queryBuilder";
import { Booking, countyIdsFromQuery } from "../booking";
import { County } from "../serviceAndTariff";
import { JwtPayload } from "jsonwebtoken";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";

const SCHEDULE_MAX_LIMIT = 200;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getAllBookingScheduledTodayFromDB = async (
  query: Record<string, any>,
  user?: JwtPayload,
) => {
  const { date, serviceDate, searchTerm, countyId, unassign, ...restQuery } =
    query;
  const targetDate =
    (date as string) ||
    (serviceDate as string) ||
    format(new Date(), "yyyy-MM-dd");

  // Filter by county: ?countyId=<id>[,<id>] and/or ?searchTerm=<county name>.
  const filter: Record<string, unknown> = { serviceDate: targetDate };
  const countyIds = countyIdsFromQuery(countyId);
  const term = String(searchTerm ?? "").trim();
  if (term) {
    const matched = await County.find({
      $or: [
        { name: { $regex: escapeRegex(term), $options: "i" } },
        { programName: { $regex: escapeRegex(term), $options: "i" } },
      ],
    })
      .select("_id")
      .lean();
    const byName = matched.map((county) => county._id);
    filter.countyId = {
      $in: countyIds.length
        ? byName.filter((id) => countyIds.some((c) => c.equals(id)))
        : byName,
    };
  } else if (countyIds.length) {
    filter.countyId = { $in: countyIds };
  }

  // ?unassign=true → no driver; ?unassign=false → driver set; absent → both.
  // Must be pulled out of restQuery, or QueryBuilder.filter() matches on a
  // non-existent `unassign` field and returns nothing.
  if (unassign !== undefined && String(unassign).trim() !== "") {
    filter.driverId =
      String(unassign).toLowerCase() === "true"
        ? { $in: [null] }
        : { $exists: true, $ne: null };
  }

  // QA-17: only the user's Funding Sources ($and: the county filter above only narrows).
  addScopeToFilter(filter, await getDataScope(user));

  // Staff-only list, but one request must not pull a whole day unbounded.
  restQuery.limit = Math.min(toPositiveInt(restQuery.limit, 10), SCHEDULE_MAX_LIMIT);
  restQuery.page = Math.min(toPositiveInt(restQuery.page, 1), 10_000);
  const qb = new QueryBuilder(Booking.find(filter), restQuery)
    .filter()
    .paginate()
    .populate(["userId", "driverId"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
    });
  const [meta, data] = await Promise.all([
    qb.getPaginationInfo(),
    qb.modelQuery.exec(),
  ]);
  return { meta, data };
};

// today scheduled trips onboarding
const getTodayScheduledTripsOnboardingFromDB = async (user?: JwtPayload) => {
  // One pass over today's bookings grouped by status (was 5 countDocuments,
  // each scanning the same day; with no serviceDate index, 5 collection scans).
  const rows = await Booking.aggregate<{ _id: string; count: number }>([
    {
      $match: addScopeToFilter(
        { serviceDate: format(new Date(), "yyyy-MM-dd") } as Record<string, unknown>,
        await getDataScope(user),
      ),
    },
    { $group: { _id: "$bookingStatus", count: { $sum: 1 } } },
  ]);
  const byStatus = new Map(rows.map((row) => [row._id, row.count]));
  const count = (status: string) => byStatus.get(status) ?? 0;

  return {
    todayTotalTrips: rows.reduce((sum, row) => sum + row.count, 0),
    todayAssignedStatusTrips: count("assigned"),
    todayInProgressStatusTrips: count("in-progress"),
    todayCompletedStatusTrips: count("completed"),
    todayCancelledStatusTrips: count("cancelled"),
  };
};





export const ScheduledServices = {
  getAllBookingScheduledTodayFromDB,
  getTodayScheduledTripsOnboardingFromDB,
};
