import { JwtPayload } from "jsonwebtoken";
import { IDriverrating } from "./driverrating.interface";
import { Driverrating } from "./driverrating.model";
import { Types } from "mongoose";
import QueryBuilder from "../../builder/queryBuilder";
import { Booking } from "../booking";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../../enums/user";
import { getNotifySettings, notify } from "../notify";
import { errorLogger } from "../../../shared/logger";

/**
 * QA-14 N-93: staff hear about a rating at or below the admin's threshold.
 * Never throws.
 */
const notifyIfLowRating = async (
  rating: { _id: unknown; rating: number; comment?: string; tripId?: unknown },
  actorId?: unknown,
) => {
  try {
    const { timing } = await getNotifySettings();
    if (rating.rating > timing.lowRatingThreshold) return;
    const trip = await Booking.findById(rating.tripId)
      .select("userId driverId countyId serviceDate pickupTime pickupAddress dropOffAddress")
      .lean();
    if (!trip) return;
    void notify("driver.low_rating", {
      booking: trip,
      entityType: "booking",
      entityId: trip._id,
      actorId,
      vars: { count: rating.rating, details: rating.comment ? `"${rating.comment.slice(0, 200)}"` : "" },
      dedupeKey: `driver.low_rating:${String(rating._id)}:${rating.rating}`,
    });
  } catch (error) {
    errorLogger.error(`Low rating notice failed for ${String(rating._id)}`, error);
  }
};

/** Strict 24-hex check (Types.ObjectId.isValid accepts any 12-char string). */
const isObjectId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const MAX_PAGE_SIZE = 200;
const COMMENT_MAX = 1000;
const DRIVER_FIELDS = "firstName lastName middleName email contact profile";
/** Enough to show which trip was rated — no addresses, rider or payment data. */
const TRIP_FIELDS = "serviceDate tripType bookingStatus";

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** Stars are whole numbers 1–5 (what the app's star picker sends). */
const toRating = (value: unknown) => {
  const n = typeof value === "number" ? value : Number(value);
  if (
    value === null ||
    value === "" ||
    typeof value === "boolean" ||
    !Number.isInteger(n) ||
    n < 1 ||
    n > 5
  ) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Rating must be a whole number from 1 to 5");
  }
  return n;
};

const toComment = (value: unknown) =>
  typeof value === "string" ? value.trim().slice(0, COMMENT_MAX) : "";

const createDriverRatingIntoDB = async (
  payload: IDriverrating,
  user: JwtPayload,
) => {
  const tripId = String(payload.tripId ?? "");
  if (!isObjectId(tripId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid tripId is required");
  }
  const rating = toRating(payload.rating);
  const trip = await Booking.findById(tripId).lean();
  if (trip?.bookingStatus !== "completed") {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Trip is not completed");
  }
  // Only the rider of the trip can rate it; the driver comes from the trip.
  if (String(trip.userId) !== String(user.id)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can only rate your own trip");
  }
  if (!trip.driverId) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Trip has no driver");
  }
  // One rating per trip (the unique tripId index also stops parallel requests).
  if (await Driverrating.exists({ tripId: trip._id })) {
    throw new ApiError(StatusCodes.CONFLICT, "This trip has already been rated");
  }
  try {
    const saved = await Driverrating.create({
      userId: new Types.ObjectId(user.id),
      driverId: trip.driverId,
      tripId: trip._id,
      rating,
      comment: toComment(payload.comment),
    });
    await notifyIfLowRating(saved, user.id);
    return saved;
  } catch (error: any) {
    if (error?.code === 11000) {
      throw new ApiError(StatusCodes.CONFLICT, "This trip has already been rated");
    }
    throw error;
  }
};

const getAllDriverRatingsFromDB = async (
  query: Record<string, unknown>,
  id?: string,
) => {
  // GET /ratings has no :id, so the driver comes from ?driverId.
  const driverId = id ?? query.driverId;
  if (!isObjectId(driverId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid driverId is required");
  }
  const safeQuery = {
    page: toPositiveInt(query.page, 1),
    limit: Math.min(toPositiveInt(query.limit, 10), MAX_PAGE_SIZE),
    ...(typeof query.sort === "string" ? { sort: query.sort } : {}),
  };
  const qb = new QueryBuilder(
    Driverrating.find({ driverId: new Types.ObjectId(driverId) }),
    safeQuery,
  )
    .sort()
    .paginate()
    .populate(["driverId", "tripId"], {
      driverId: DRIVER_FIELDS,
      tripId: TRIP_FIELDS,
    });
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return {
    data,
    meta,
  };
};

const getSingleDriverRatingFromDB = async (id: string, user?: JwtPayload) => {
  if (!isObjectId(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid rating id");
  }
  const driverRating = await Driverrating.findById(id)
    .populate([
      { path: "driverId", select: DRIVER_FIELDS },
      { path: "tripId", select: TRIP_FIELDS },
    ])
    .lean();
  if (!driverRating) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Rating not found");
  }
  // A rider may only open their own rating.
  if (
    user &&
    user.role !== USER_ROLES.SUPER_ADMIN &&
    String(driverRating.userId) !== String(user.id)
  ) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can only view your own rating");
  }
  return driverRating;
};

const updateDriverRatingIntoDB = async (
  id: string,
  payload: IDriverrating,
  user: JwtPayload,
) => {
  if (!isObjectId(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid rating id");
  }
  const existing = await Driverrating.findById(id).select("userId").lean();
  if (!existing) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Rating not found");
  }
  if (
    user.role !== USER_ROLES.SUPER_ADMIN &&
    String(existing.userId) !== String(user.id)
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You can only update your own rating",
    );
  }
  // Only the score and comment can change (not driver/trip/user).
  const update: Record<string, unknown> = {};
  if (payload.rating !== undefined) update.rating = toRating(payload.rating);
  if (typeof payload.comment === "string") update.comment = toComment(payload.comment);

  const driverRating = await Driverrating.findByIdAndUpdate(id, update, {
    returnDocument: "after",
    runValidators: true,
  });
  if (driverRating && update.rating !== undefined) await notifyIfLowRating(driverRating, user.id);
  return driverRating;
};

export const DriverratingServices = {
  createDriverRatingIntoDB,
  getAllDriverRatingsFromDB,
  getSingleDriverRatingFromDB,
  updateDriverRatingIntoDB,
};
