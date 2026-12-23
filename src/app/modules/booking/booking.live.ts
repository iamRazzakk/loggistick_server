/**
 * QA round 5 item 1: trips for the dashboard Live Trips page (GET /booking/live).
 *
 * Live Trips used GET /booking, which is the Pending Review queue (and at most
 * 50 rows), so no assigned / en route / arrived / picked-up trip ever reached
 * the page: "0 active trips".
 *
 * A live trip has a driver on it and is not finished:
 *   - on the road (in-progress = en route, trip-started = picked up): any date,
 *     so a trip that is still running after midnight does not vanish;
 *   - assigned, or confirmed with a driver (arrived, or staff-confirmed): when
 *     its service date is today or earlier in the business time zone, so next
 *     week's assigned trips are not "live".
 * Closed trips (trip-completed, completed, cancelled, no-show) and declined
 * ones never match, whatever their date (client 23 Dec: they live in Trip
 * History only). Open trips from earlier days stay listed until dispatch
 * closes them; the dashboard shows them under "Overdue". A trip is listed whether or not the driver has GPS or a
 * vehicle; position comes from GET /driver-tracking/live.
 */
import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { andInScope, getDataScope } from "../../../helpers/dataScope";
import { businessToday } from "../../../util/businessTime";
import { Booking } from "./booking.model";
import { presentBookingsForViewer } from "./booking.presenter";

/** Every status a live trip can have (server words). */
export const LIVE_TRIP_STATUSES = ["assigned", "in-progress", "confirmed", "trip-started"] as const;

/**
 * Final statuses: a trip with one of these is closed and is never live.
 * Together with "pending" (no driver yet, Pending Review / Ready to Assign)
 * and LIVE_TRIP_STATUSES this covers every BookingStatus.
 */
export const CLOSED_TRIP_STATUSES = ["trip-completed", "completed", "cancelled", "no-show"] as const;

/** Statuses where the driver is already on the way or carrying the rider. */
const ON_THE_ROAD = ["in-progress", "trip-started"];

/** Most trips the page loads at once (a whole day's fleet is far below). */
export const LIVE_TRIPS_MAX = 500;

/** Mongo filter for live trips; `today` is yyyy-MM-dd in the business time zone. */
export const buildLiveTripsFilter = (today: string): Record<string, unknown> => ({
  isApproved: { $ne: "rejected" },
  driverId: { $ne: null },
  // Redundant with the $in lists below; kept so a closed trip can never slip in.
  bookingStatus: { $nin: [...CLOSED_TRIP_STATUSES] },
  $or: [
    { bookingStatus: { $in: ON_THE_ROAD } },
    { bookingStatus: { $in: ["assigned", "confirmed"] }, serviceDate: { $lte: today } },
  ],
});

/**
 * Related records sent with each live trip. QA round 6 #13: the rider drawer
 * showed email "-" because `email` was not selected.
 */
export const LIVE_TRIPS_POPULATE = [
  { path: "userId", select: "firstName lastName middleName profile contact email dateOfBirth" },
  { path: "driverId", select: "firstName lastName middleName profile contact email" },
  { path: "mobilityRequirements", select: "name price icon" },
  { path: "payerSource", select: "name type" },
  { path: "countyId", select: "name programName" },
];

export const getLiveTripsFromDB = async (user: JwtPayload, now = Date.now()) => {
  let query = Booking.find(buildLiveTripsFilter(businessToday(now)))
    .sort({ serviceDate: 1, pickupTime: 1, _id: 1 })
    .limit(LIVE_TRIPS_MAX)
    .populate(LIVE_TRIPS_POPULATE);
  query = andInScope(query, await getDataScope(user));
  const data = await query.lean().exec();
  return {
    data: presentBookingsForViewer(data, user.role),
    meta: { total: data.length, limit: LIVE_TRIPS_MAX, page: 1, totalPage: 1 },
  };
};

export const getLiveTrips = catchAsync(async (req: Request, res: Response) => {
  const result = await getLiveTripsFromDB(req.user as JwtPayload);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Live trips fetched successfully",
    pagination: result.meta,
    data: result.data,
  });
});
