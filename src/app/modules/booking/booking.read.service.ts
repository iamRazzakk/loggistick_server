/** Read-only booking lists and lookups. */
import { Booking } from "./booking.model";
import { JwtPayload } from "jsonwebtoken";
import QueryBuilder from "../../builder/queryBuilder";
import { Types } from "mongoose";
import { format } from "date-fns";
import { USER_ROLES } from "../../../enums/user";
import {
  presentBookingForViewer,
  presentBookingsForViewer,
} from "./booking.presenter";
import { Driverrating } from "../driverrating";
import {
  buildApprovedBookingFilter,
  buildPendingBookingFilter,
} from "./booking.query";

// get all my bookings
export const getAllMyBookingsFromDB = async (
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

  const { serviceDate: _serviceDate, ...restQuery } = query;

  const qb = new QueryBuilder(
    Booking.find({
      ...mine,
      serviceDate: { $gte: format(new Date(), "yyyy-MM-dd") },
      bookingStatus: { $nin: ["completed", "cancelled", "no-show"] },
    }),
    restQuery,
  )
    .fields()
    .filter()
    .sort()
    .populate(["userId", "driverId"], {
      userId: "firstName lastName middleName profile",
      driverId: "firstName lastName middleName profile",
    })
    .paginate();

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
export const getAllBookingsFromDB = async (
  _user: JwtPayload,
  query: Record<string, any>,
) => {
  const safeQuery = {
    ...query,
    limit: Math.min(Math.max(Number(query.limit) || 10, 1), 50),
    page: Math.max(Number(query.page) || 1, 1),
  };

  const bookingFilter = await buildPendingBookingFilter(query.searchTerm);

  const qb = new QueryBuilder(Booking.find(bookingFilter), safeQuery)
    .filter()
    .sort()
    .paginate()
    .populate(["userId", "driverId", "mobilityRequirements", "payerSource"], {
      userId: "firstName lastName middleName profile",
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

  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  return { data: presentBookingsForViewer(data, _user.role), meta };
};

// all approved bookings
export const getAllApprovedBookingsFromDB = async (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  const { searchTerm, unassign, ...restQuery } = query;
  const bookingFilter = await buildApprovedBookingFilter(searchTerm);

  if (unassign !== undefined && String(unassign).trim() !== "") {
    const isUnassigned = String(unassign).toLowerCase() === "true";
    bookingFilter.driverId = isUnassigned
      ? { $in: [null] }
      : { $exists: true, $ne: null };
  }

  const qb = new QueryBuilder(Booking.find(bookingFilter), restQuery)
    .filter()
    .sort();
  qb.modelQuery = qb.modelQuery.populate([
    { path: "userId", select: "firstName lastName middleName profile" },
    { path: "mobilityRequirements", select: "name price icon" },
    { path: "driverId", select: "firstName lastName middleName" },
    { path: "payerSource", select: "name type" },
    {
      path: "countyId",
      select: "name programName",
    },
  ]);
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);
  return { data: presentBookingsForViewer(data, user.role), meta };
};

// get booking by id
export const getBookingByIdFromDB = async (id: string, user: JwtPayload) => {
  const booking = await Booking.findById(id)
    .populate({
      path: "driverId",
      select: "firstName lastName middleName profile contact",
    })
    .lean();

  if (!booking) return [];

  const driver = booking.driverId as {
    _id?: Types.ObjectId;
    firstName?: string;
    lastName?: string;
    middleName?: string;
    profile?: string;
    contact?: string;
  } | null;

  if (!driver?._id) {
    return presentBookingForViewer(
      { ...booking, driverRating: 0, totalTripCompleted: 0 },
      user.role,
    );
  }

  const [ratings, totalTripCompleted] = await Promise.all([
    Driverrating.find({ driverId: driver._id }).select("rating").lean(),
    Booking.countDocuments({ driverId: driver._id }),
  ]);

  const driverRating = ratings.length
    ? ratings.reduce((sum, row) => sum + row?.rating, 0) / ratings.length
    : 0;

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

// scheduled bookings
export const getScheduledBookingsFromDB = async (query: Record<string, any>) => {
  const bookings = await Booking.find({
    serviceDate: { $gte: format(new Date(), "yyyy-MM-dd") },
  })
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

    const { driverId: _omit, ...rest } = booking;
    grouped.get(driverKey)!.bookings.push(rest);
  }

  return Array.from(grouped.values()).map((item) => ({
    driver: item.driver,
    serviceDate: format(new Date(item.bookings[0]?.serviceDate), "yyyy-MM-dd"),
    bookings: item.bookings,
  }));
};

// single rider booking history

export const getSingleRiderBookingHistoryFromDB = async (id: string) => {
  const bookings = await Booking.find({ userId: new Types.ObjectId(id) })
    .populate([
      { path: "userId", select: "firstName lastName middleName profile" },
      { path: "driverId", select: "firstName lastName middleName profile" },
    ])
    .sort("-serviceDate")
    .lean();
  return bookings;
};
