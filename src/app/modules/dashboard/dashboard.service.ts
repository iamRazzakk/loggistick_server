import { endOfMonth, format } from "date-fns";
import { USER_ROLES } from "../../../enums/user";
import QueryBuilder from "../../builder/queryBuilder";
import { Booking } from "../booking";
import { User } from "../user";
import { DASHBOARD_SEARCHABLE_FIELDS } from "./dashboard.constants";
import { Vehicle } from "../vehicle";
import { Payment } from "../payment";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";

const dashboardOverviewFromDB = async () => {
  const today = format(new Date(), "yyyy-MM-dd");

  const [todayTrip, totalUsers, todayCompleted, actionRequired] =
    await Promise.all([
      Booking.countDocuments({ serviceDate: today }),
      User.countDocuments({ role: USER_ROLES.USER }),
      Booking.countDocuments({
        serviceDate: today,
        bookingStatus: "completed",
      }),
      Booking.countDocuments({ bookingStatus: "pending" }),
    ]);

  const successRate =
    todayTrip > 0 ? Number(((todayCompleted / todayTrip) * 100).toFixed(2)) : 0;

  return {
    todayTrip,
    totalUsers,
    successRate,
    actionRequired,
  };
};

const activeTripsFromDB = async (query: Record<string, any>) => {
  // bookingStatus is fixed: a ?bookingStatus= filter would replace it and turn
  // this into a list of every booking.
  const { bookingStatus: _bookingStatus, ...restQuery } = query;
  const qb = new QueryBuilder(
    Booking.find({
      bookingStatus: { $in: ["assigned", "in-progress"] },
    }),
    restQuery,
  )
    .search(DASHBOARD_SEARCHABLE_FIELDS)
    .filter()
    .sort()
    .paginate()
    .fields()
    .populate(["userId", "driverId"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
    });

  const [meta, data] = await Promise.all([
    qb.getPaginationInfo(),
    qb.modelQuery.exec(),
  ]);

  return {
    meta,
    data: data.slice(0, 5),
  };
};

// pending trips

const PARTY_FIELDS = "firstName lastName middleName profile";
const MAX_PAGE_SIZE = 200;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/**
 * Newest pending booking per rider, paginated — in one aggregation.
 *
 * The old version loaded every pending booking, then sent them all back as a
 * `$or` of whole documents: O(P) memory, a query that grows with P (and
 * breaks at the 16 MB BSON limit), and O(P × N) matching.
 */
const pendingTripsFromDB = async (query: Record<string, any>) => {
  const page = Math.min(toPositiveInt(query.page, 1), 1000);
  const limit = Math.min(toPositiveInt(query.limit, 10), MAX_PAGE_SIZE);

  const [result] = await Booking.aggregate([
    {
      $match: {
        bookingStatus: "pending",
        $or: [{ userId: { $ne: null } }, { driverId: { $ne: null } }],
      },
    },
    { $sort: { createdAt: -1, _id: -1 } },
    { $group: { _id: "$userId", booking: { $first: "$$ROOT" } } },
    { $replaceRoot: { newRoot: "$booking" } },
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $facet: {
        data: [{ $skip: (page - 1) * limit }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ]);

  // Same rider/driver fields as before; one $in query per path for the page.
  const data = await Booking.populate(result?.data ?? [], [
    { path: "userId", select: PARTY_FIELDS },
    { path: "driverId", select: PARTY_FIELDS },
  ]);
  const total = result?.total?.[0]?.count ?? 0;
  return {
    meta: { total, limit, page, totalPage: Math.ceil(total / limit) },
    data,
  };
};

// admin dashboard
const getAdminDashboardOverviewFromDB = async () => {
  // Totals: vehicles, drivers. Monthly (current calendar month, server
  // time zone): trips and revenue.
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  // serviceDate is stored as a "YYYY-MM-DD" string, so match its month prefix
  // (a Date here would be cast to text and never match).
  const monthPrefix = format(now, "yyyy-MM");

  const [totalVehicles, totalDrivers, totalTrips, totalRevenue] =
    await Promise.all([
      Vehicle.countDocuments(),
      User.countDocuments({ role: USER_ROLES.DRIVER }),
      Booking.countDocuments({
        serviceDate: { $regex: `^${monthPrefix}` },
        bookingStatus: { $ne: "cancelled" },
      }),
      // A payment becomes "paid" by an update, so updatedAt is when it was paid.
      Payment.aggregate([
        {
          $match: {
            paymentStatus: "paid",
            updatedAt: { $gte: monthStart, $lt: nextMonthStart },
          },
        },
        { $group: { _id: null, totalRevenue: { $sum: "$price" } } },
      ]).then((result) => result[0]?.totalRevenue ?? 0),
    ]);
  return {
    totalVehicles,
    totalDrivers,
    totalTrips,
    totalRevenue,
  };
};
// trip distribution base on 12 months jan to dec
const getAdminTripDistributionFromDB = async () => {
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const year = new Date().getFullYear();
  // Kept as 24 parallel index-range counts on serviceDate: measured faster
  // (26 ms) than one $group aggregation over the year (72 ms, 30k bookings),
  // which has to FETCH every booking of the year on one thread.
  const tripDistribution = await Promise.all(
    months.map(async (month, index) => {
      const start = new Date(year, index, 1);
      const range = {
        $gte: format(start, "yyyy-MM-dd"),
        $lte: format(endOfMonth(start), "yyyy-MM-dd"),
      };
      const [oneWayTrips, roundTripTrips] = await Promise.all([
        Booking.countDocuments({ tripType: "one-way", serviceDate: range }),
        Booking.countDocuments({ tripType: "round-trip", serviceDate: range }),
      ]);
      return { month, oneWayTrips, roundTripTrips };
    }),
  );
  return tripDistribution;
};

// rider trip history

const getRiderAndUserTripHistoryFromDB = async (
  query: Record<string, any>,
  id: string,
) => {
  // Strict 24-hex: a bad id was a CastError (500) inside the $or.
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid user id");
  }
  const qb = new QueryBuilder(
    Booking.find({
      $or: [{ userId: id }, { driverId: id }],
    }),
    query,
  )
    .paginate()
    .fields()
    .populate(["userId", "driverId"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
    });

  const [meta, data] = await Promise.all([
    qb.getPaginationInfo(),
    qb.modelQuery.exec(),
  ]);

  return {
    meta,
    data,
  };
};

// get recent 5 pending bookings
const getRecent5PendingBookingsFromDB = async () => {
  const bookings = await Booking.find({ bookingStatus: "pending" })
    .sort({ createdAt: -1 })
    .limit(5);
  return bookings;
};

export const DashboardServices = {
  dashboardOverviewFromDB,
  activeTripsFromDB,
  pendingTripsFromDB,
  getAdminDashboardOverviewFromDB,
  getAdminTripDistributionFromDB,
  getRiderAndUserTripHistoryFromDB,
  getRecent5PendingBookingsFromDB
};
