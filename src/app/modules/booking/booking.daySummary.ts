import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";
import { Booking } from "./booking.model";

/** Trips named by one alert; the link carries at most 50. */
const MAX_NAMED = 100;
const MAX_TRIPS = 500;

/**
 * QA 25 Dec 2026: the page behind the "Daily summary" and "Unresolved trips"
 * alerts. One service day with a count per status and the trips behind it, or
 * only the trips an alert named. Read under the viewer's own data scope at
 * the time of opening; `hidden` = named trips they may not see (or removed).
 */
export const getDaySummary = async (user: JwtPayload, query: Record<string, unknown>) => {
  const date = String(query.date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "date must be YYYY-MM-DD");
  }
  const named = [
    ...new Set(
      String(query.ids ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => /^[0-9a-f]{24}$/i.test(id)),
    ),
  ].slice(0, MAX_NAMED);

  const filter: Record<string, unknown> = named.length
    ? { _id: { $in: named.map((id) => new Types.ObjectId(id)) } }
    : { serviceDate: date };
  addScopeToFilter(filter, await getDataScope(user));

  const [counts, trips] = await Promise.all([
    Booking.aggregate<{ _id: string; count: number }>([
      { $match: filter },
      { $group: { _id: "$bookingStatus", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ]),
    Booking.find(filter)
      .select("serviceDate pickupTime bookingStatus isApproved legRole userId driverId countyId")
      .limit(MAX_TRIPS)
      .populate([
        { path: "userId", select: "firstName lastName" },
        { path: "driverId", select: "firstName lastName" },
        { path: "countyId", select: "name" },
      ])
      .lean(),
  ]);
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  return {
    date,
    total,
    counts: counts.map((c) => ({ status: c._id, count: c.count })),
    trips,
    hidden: named.length ? named.length - total : 0,
  };
};
