import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../../errors/ApiErrors";
import { USER_ROLES } from "../../../../enums/user";
import { Booking, IBooking, presentBookingForViewer } from "../../booking";
import { Types } from "mongoose";
import { addDays, format } from "date-fns";
import { Driverrating } from "../../driverrating";
import toMinutes from "./booking.helper";
import {
  CLOSED_BOOKING_STATUSES,
  STORED_BOOKING_STATUSES,
} from "./booking.contant";
const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** Earliest pickup first; unparseable times last. */
const byPickupTime = (a: { pickupTime: string }, b: { pickupTime: string }) =>
  (toMinutes(a.pickupTime) ?? Number.MAX_SAFE_INTEGER) -
  (toMinutes(b.pickupTime) ?? Number.MAX_SAFE_INTEGER);

const DRIVER_CURRENT_MAX_LIMIT = 50;

const assertCanViewBooking = (
  user: JwtPayload,
  booking: { userId: unknown; driverId: unknown },
) => {
  const uid = user.id;
  const allowed =
    String(booking.userId) === uid ||
    String(booking.driverId) === uid ||
    user.role === USER_ROLES.SUPER_ADMIN;

  if (!allowed) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You cannot view this booking");
  }
};

const getMyBookingsOnGoingDataFromDB = async (
  user: JwtPayload,
  query: Record<string, unknown>,
) => {
  const bookingStatus = query.bookingStatus;
  const filter: Record<string, unknown> = {
    $or: [{ userId: user.id }, { driverId: user.id }],
  };

  if (bookingStatus != null && bookingStatus !== "") {
    if (bookingStatus === "pending") {
      filter.serviceDate = { $gte: format(new Date(), "yyyy-MM-dd") };
      filter.bookingStatus = {
        $in: STORED_BOOKING_STATUSES.filter(
          (status) =>
            !(CLOSED_BOOKING_STATUSES as readonly string[]).includes(status),
        ),
      };
    } else if (
      typeof bookingStatus === "string" &&
      (STORED_BOOKING_STATUSES as readonly string[]).includes(bookingStatus)
    ) {
      filter.bookingStatus = bookingStatus;
    } else {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid booking status");
    }
  }
  const bookings = await Booking.find(filter).lean();
  for (const booking of bookings) {
    const cancelledBy = booking?.cancelledBy as Types.ObjectId;
    (booking as { isCancelledByYou?: boolean }).isCancelledByYou =
      cancelledBy != null && cancelledBy.equals(user.id!);
  }
  return bookings.map((booking) => presentBookingForViewer(booking, user.role));
};

const getMyBookingDetailsDataFromDB = async (user: JwtPayload, id: string) => {
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid booking id");
  }
  const booking = await Booking.findById(id)
    .populate({
      path: "mobilityRequirements",
      select: "name",
    })

    .lean();
  if (!booking) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  }
  // @ts-ignore
  assertCanViewBooking(user, booking);
  return presentBookingForViewer(booking, user.role);
};
//  get all upcoming bookings

const getAllUpcomingBookingsFromDB = async (user: JwtPayload) => {
  const tomorrow = format(addDays(new Date(), 1), "yyyy-MM-dd");
  const mine = {
    $or: [
      { userId: new Types.ObjectId(user.id) },
      { driverId: new Types.ObjectId(user.id) },
    ],
  };
  /**
   * PREVIOUS IMPLEMENTATION
   * Loaded every future booking of the user (O(future trips)) and returned
   * bookings[0] with no sort, i.e. whichever Mongo returned first.
   * Now: find the earliest upcoming day (sort + limit 1), load only that day,
   * and return its earliest pickup.
   */
  const first = await Booking.findOne({ ...mine, serviceDate: { $gte: tomorrow } })
    .sort({ serviceDate: 1 })
    .select("serviceDate")
    .lean<{ serviceDate?: string } | null>();
  if (!first?.serviceDate) return undefined;

  const sameDay = await Booking.find({ ...mine, serviceDate: first.serviceDate })
    .populate({
      path: "driverId",
      // "contuct" was a typo, so the driver's phone never came back.
      select: "firstName lastName middleName profile contact",
    })
    .lean<(IBooking & { _id: Types.ObjectId })[]>();
  const [next] = sameDay.sort(byPickupTime);
  return next ? presentBookingForViewer(next, user.role) : undefined;
};
// need to show only completed bookings
const getRecentActivityFromDB = async (user: JwtPayload) => {
  const bookings = await Booking.find({
    $or: [
      { userId: new Types.ObjectId(user.id) },
      { driverId: new Types.ObjectId(user.id) },
    ],
    bookingStatus: "completed",
  })
    .sort({ createdAt: -1 })
    .limit(1)
    .lean();
  return bookings.length > 0
    ? presentBookingForViewer(bookings[0], user.role)
    : [];
};

const getDriverOverviewDataFromDB = async (user: JwtPayload) => {
  const driverId = new Types.ObjectId(user.id);
  /**
   * PREVIOUS IMPLEMENTATION
   * 1) Took organizationContribution ?? passengerCoPay ?? price per trip.
   * 2) Then summed totalPrice (org share + co-pay) of "completed" trips only.
   * Both disagreed with the driver app, which lists finished trips
   * ("trip-completed" and "completed") and shows the passenger co-pay per trip
   * (e.g. 40 + 40 = 80, while the overview showed 200).
   * Now: same trips and same amount as the driver trip list.
   */
  const finished = { $in: ["trip-completed", "completed"] as const };
  const [totalTrips, totalCompletedTrips, earnings] = await Promise.all([
    Booking.countDocuments({ driverId }),
    Booking.countDocuments({ driverId, bookingStatus: finished }),
    Booking.aggregate<{ total: number }>([
      { $match: { driverId, bookingStatus: finished } },
      {
        $group: {
          _id: null,
          // Old bookings without passengerCoPay fall back to legacy `price`.
          total: { $sum: { $ifNull: ["$passengerCoPay", "$price", 0] } },
        },
      },
    ]),
  ]);
  const totalEarnings = Math.round((earnings[0]?.total ?? 0) * 100) / 100;
  return { totalTrips, totalCompletedTrips, totalEarnings };
};

// user on going booking
const getUserOnGoingBookingTodayFromDB = async (user: JwtPayload) => {
  const today = format(new Date(), "yyyy-MM-dd");
  /**
   * PREVIOUS IMPLEMENTATION
   * Sorted in an aggregation by slicing pickupTime at fixed positions
   * ("hh:mm AM"). A one-digit hour like "2:06 PM" gave "2:" and $toInt threw,
   * so the endpoint returned 500. Now uses the same parser as validation.
   */
  const todays = await Booking.find({
    userId: new Types.ObjectId(user.id),
    serviceDate: today,
    bookingStatus: { $nin: ["cancelled", "completed", "pending", "no-show"] as const },
    driverId: { $ne: null },
  })
    // Populate inside .lean() so driverId is a plain object. Booking.populate()
    // on a lean result returned a full Mongoose document, and spreading it
    // leaked "$__" / "_doc" internals into the response.
    .populate({
      path: "driverId",
      select: "firstName lastName middleName profile contact",
    })
    .lean<(IBooking & { _id: Types.ObjectId })[]>();
  const minutesOf = (time: string) =>
    toMinutes(time) ?? Number.MAX_SAFE_INTEGER;
  const [booking] = todays.sort(
    (a, b) => minutesOf(a.pickupTime) - minutesOf(b.pickupTime),
  );

  if (!booking) return [];

  const driverId = (
    booking.driverId as unknown as { _id?: Types.ObjectId } | null
  )?._id;
  if (!driverId) {
    return presentBookingForViewer(
      { ...booking, driverRating: 0, totalTripCompleted: 0 },
      user.role,
    );
  }

  // Average computed in the DB (was: load every rating row into memory).
  const [ratingAgg, totalTripCompleted] = await Promise.all([
    Driverrating.aggregate<{ avg: number }>([
      { $match: { driverId } },
      { $group: { _id: null, avg: { $avg: "$rating" } } },
    ]),
    Booking.countDocuments({
      driverId,
      bookingStatus: "completed",
    }),
  ]);

  const driverRating = ratingAgg[0]?.avg ?? 0;
  return presentBookingForViewer(
    {
      ...booking,
      driverId: {
        ...(booking.driverId as object),
        driverRating,
        totalTripCompleted,
      },
    },
    user.role,
  );
};

// driver on current booking (Trip maybe today lot's of but we need to show most recent one)

const getDriverCurrentBookingFromDB = async (
  user: JwtPayload,
  query: Record<string, unknown>,
) => {
  /**
   * PREVIOUS IMPLEMENTATION
   * Ran QueryBuilder.filter() on the raw query string. Mongoose merges a
   * second find() over the first, so ?driverId=<other>&serviceDate=<any>
   * REPLACED the scope: any driver could list another driver's trips with
   * the passengers' names and phone numbers. The app only sends page/limit,
   * so no query field reaches the filter any more.
   */
  const bookings = await Booking.find({
    driverId: new Types.ObjectId(user.id),
    serviceDate: format(new Date(), "yyyy-MM-dd"),
    bookingStatus: { $nin: ["cancelled", "completed", "no-show"] },
  })
    .populate({
      path: "userId",
      select: "firstName lastName middleName profile contact",
    })
    .lean()
    .exec();
  const sortedBookings = (bookings as any[]).sort(
    (a: any, b: any) =>
      (toMinutes(a.pickupTime) ?? 0) - (toMinutes(b.pickupTime) ?? 0),
  );
  const limit = Math.min(toPositiveInt(query.limit, 10), DRIVER_CURRENT_MAX_LIMIT);
  const page = toPositiveInt(query.page, 1);
  const total = sortedBookings.length;
  // QA 2026-12-22: same shaping as the driver's other trip lists (trip
  // number, labelled times, vehicle null until assigned, no staff-only notes).
  const data = sortedBookings
    .slice((page - 1) * limit, page * limit)
    .map((booking) => presentBookingForViewer(booking, user.role));

  return {
    data,
    meta: {
      total,
      limit,
      page,
      totalPage: Math.ceil(total / limit),
    },
  };
};

// next 3 trips

const getDriverNextTripFromDB = async (user: JwtPayload) => {
  const current = await getDriverCurrentBookingFromDB(user, { limit: 1 });
  const currentBooking = current.data[0];
  const currentId = currentBooking?._id ? String(currentBooking._id) : null;

  const upcoming = {
    driverId: new Types.ObjectId(user.id),
    serviceDate: { $gte: format(new Date(), "yyyy-MM-dd") },
    bookingStatus: { $nin: ["cancelled", "completed", "no-show"] as const },
    ...(currentId ? { _id: { $ne: new Types.ObjectId(currentId) } } : {}),
  };
  // Only 3 trips are shown, and they come from at most the next 3 service
  // days, so load only those days (was: every future trip of the driver).
  const days = await Booking.aggregate<{ _id: string }>([
    { $match: upcoming },
    { $group: { _id: "$serviceDate" } },
    { $sort: { _id: 1 } },
    { $limit: 3 },
  ]);
  if (!days.length) return [];

  const bookings = await Booking.find({
    ...upcoming,
    serviceDate: { $in: days.map((day) => day._id) },
  })
    .populate({
      path: "userId",
      select: "firstName lastName middleName profile contact",
    })
    .lean();

  return bookings
    .sort((a, b) => {
      if (a.serviceDate !== b.serviceDate) {
        return a.serviceDate < b.serviceDate ? -1 : 1;
      }
      return (toMinutes(a.pickupTime) ?? 0) - (toMinutes(b.pickupTime) ?? 0);
    })
    .slice(0, 3)
    .map((booking) => presentBookingForViewer(booking, user.role));
};

// Driver all trip list sort last create need to show in first
const getAllDriverTripsListFromDB = async (user: JwtPayload) => {
  const bookings = await Booking.find({
    driverId: user.id,
  })
    .populate({
      path: "userId",
      select: "firstName lastName middleName profile contact",
    })
    .sort({ createdAt: -1 })
    .lean();
  return (bookings ?? []).map((booking) =>
    presentBookingForViewer(booking, user.role),
  );
};

// total Trip, completed trip, total paid

const getUserTotalTripDetailsFromDB = async (user: JwtPayload) => {
  const userId = new Types.ObjectId(user.id);
  /**
   * PREVIOUS IMPLEMENTATION
   * Summed `price`, which no longer exists on bookings, so the total was 0.
   * The rider only pays the passenger co-pay; the funding source pays the rest.
   * Now sums passengerCoPay of bookings whose payment is actually "paid".
   */
  const [totalTrips, totalCompletedTrips, paid] = await Promise.all([
    Booking.countDocuments({ userId }),
    Booking.countDocuments({ userId, bookingStatus: "completed" }),
    Booking.aggregate<{ total: number }>([
      { $match: { userId, paymentStatus: "paid" } },
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ["$passengerCoPay", 0] } },
        },
      },
    ]),
  ]);
  const totalPaidAmount = Math.round((paid[0]?.total ?? 0) * 100) / 100;
  return { totalTrips, totalCompletedTrips, totalPaidAmount };
};
// overview data
const driverOverViewDataFromDB = async (user: JwtPayload) => {
  const [todayTotalTrips, totalTodayCompleteTrips] = await Promise.all([
    Booking.countDocuments({
      driverId: new Types.ObjectId(user.id),
      serviceDate: format(new Date(), "yyyy-MM-dd"),
    }).lean(),
    Booking.countDocuments({
      driverId: new Types.ObjectId(user.id),
      serviceDate: format(new Date(), "yyyy-MM-dd"),
      bookingStatus: "completed",
    }).lean(),
  ]);


  const totalRemainingTrips = todayTotalTrips - totalTodayCompleteTrips;
  return { todayTotalTrips, totalTodayCompleteTrips, totalRemainingTrips };
};

export const AppApiBookingService = {
  getMyBookingsOnGoingDataFromDB,
  getMyBookingDetailsDataFromDB,
  getAllUpcomingBookingsFromDB,
  getRecentActivityFromDB,
  getDriverOverviewDataFromDB,
  getUserOnGoingBookingTodayFromDB,
  getDriverCurrentBookingFromDB,
  getDriverNextTripFromDB,
  getAllDriverTripsListFromDB,
  getUserTotalTripDetailsFromDB,
  driverOverViewDataFromDB,
};
