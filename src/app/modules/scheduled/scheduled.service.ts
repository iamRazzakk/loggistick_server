import QueryBuilder from "../../builder/queryBuilder";
import { Booking, countyIdsFromQuery } from "../booking";
import { County } from "../serviceAndTariff";
import { JwtPayload } from "jsonwebtoken";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";
import { businessToday } from "../../../util/businessTime";
import { clockToMinutes } from "../appApi";

const SCHEDULE_MAX_LIMIT = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type LegRow = { legRole?: string; linkedLegId?: unknown; returnTime?: string };

/**
 * QA 24 Dec 2026: an outbound leg keeps the return time typed at booking, so a
 * Will Call return activated later showed none (and a moved one the old time).
 * The return leg's own pickup is the time to show. Display only, never saved.
 */
const showReturnLegTime = async (rows: LegRow[]) => {
  const outbound = rows.filter((r) => r.legRole === "outbound" && r.linkedLegId);
  if (!outbound.length) return;
  const legs = (await Booking.find({ _id: { $in: outbound.map((r) => r.linkedLegId) } })
    .select("pickupTime")
    .lean()) as unknown as { _id: unknown; pickupTime?: string }[];
  const timeOf = new Map(legs.map((l) => [String(l._id), String(l.pickupTime ?? "")]));
  for (const row of outbound) {
    const time = timeOf.get(String(row.linkedLegId));
    if (time === undefined) continue; // return leg not found: keep what is saved
    // "WILL CALL" has no time yet.
    row.returnTime = clockToMinutes(time) == null ? undefined : time;
  }
};

const getAllBookingScheduledTodayFromDB = async (
  query: Record<string, any>,
  user?: JwtPayload,
) => {
  const { date, serviceDate, searchTerm, countyId, unassign, startDate, endDate, ...restQuery } =
    query;
  const targetDate =
    (date as string) ||
    (serviceDate as string) ||
    // QA 12/22 round 5 #9: "today" is the business day, not the server's.
    businessToday();

  // Filter by county: ?countyId=<id>[,<id>] and/or ?searchTerm=<county name>.
  // Both ends given = the "Next 7 days" view, oldest first; else one day.
  const range =
    DAY.test(String(startDate ?? "")) && DAY.test(String(endDate ?? ""))
      ? { $gte: String(startDate), $lte: String(endDate) }
      : null;
  const filter: Record<string, unknown> = { serviceDate: range ?? targetDate };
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
  const qb = new QueryBuilder(
    range ? Booking.find(filter).sort({ serviceDate: 1, _id: 1 }) : Booking.find(filter),
    restQuery,
  )
    .filter()
    .paginate()
    // QA 12/22 round 5 #3: populate the mobility like the Bookings lists do.
    // Without it the dashboard got a bare id and showed "Ambulatory".
    .populate(["userId", "driverId", "mobilityRequirements"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
      mobilityRequirements: "name price icon",
    });
  const [meta, data] = await Promise.all([
    qb.getPaginationInfo(),
    qb.modelQuery.exec(),
  ]);
  await showReturnLegTime(data as unknown as LegRow[]);
  return { meta, data };
};

/**
 * Today's trip counts (QA 12/22 round 5 #9). One definition of "trips today"
 * for Scheduled and Operations: every booking whose serviceDate is today in
 * the business time zone, any status, within the user's Funding Sources.
 */
const getTodayScheduledTripsOnboardingFromDB = async (
  user?: JwtPayload,
  now: number = Date.now(),
) => {
  // One pass over today's bookings grouped by status (was 5 countDocuments,
  // each scanning the same day; with no serviceDate index, 5 collection scans).
  const rows = await Booking.aggregate<{ _id: string; count: number }>([
    {
      $match: addScopeToFilter(
        { serviceDate: businessToday(now) } as Record<string, unknown>,
        await getDataScope(user),
      ),
    },
    { $group: { _id: "$bookingStatus", count: { $sum: 1 } } },
  ]);
  const byStatus = new Map(rows.map((row) => [row._id, row.count]));
  const count = (...statuses: string[]) =>
    statuses.reduce((sum, status) => sum + (byStatus.get(status) ?? 0), 0);

  return {
    todayTotalTrips: rows.reduce((sum, row) => sum + row.count, 0),
    todayAssignedStatusTrips: count("assigned"),
    // Both spellings the model allows for a started / finished trip.
    todayInProgressStatusTrips: count("in-progress", "trip-started"),
    todayCompletedStatusTrips: count("completed", "trip-completed"),
    todayCancelledStatusTrips: count("cancelled"),
  };
};





export const ScheduledServices = {
  getAllBookingScheduledTodayFromDB,
  getTodayScheduledTripsOnboardingFromDB,
};
