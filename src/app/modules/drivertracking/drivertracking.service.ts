import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { isDriverOnDuty } from "../driverduty";
import {
  bufferPoints,
  peekBufferedPoints,
  readLastKeptPoint,
} from "./drivertracking.cache";
import {
  MAX_POINTS_PER_UPLOAD,
  MAX_TRACK_RANGE_MS,
} from "./drivertracking.constants";
import {
  IIncomingLocation,
  IStoredTrackedPoint,
  ITrackedPoint,
} from "./drivertracking.interface";
import { DriverLocation } from "./drivertracking.model";
import {
  floorToHour,
  mergeTrackPoints,
  normalizeIncomingPoint,
  presentTrackPoint,
  summarizeTrack,
  thinPoints,
} from "./drivertracking.utils";

/**
 * Driver app upload (every ~5 minutes, up to 60 one-minute fixes). Nothing is
 * written to MongoDB here: points go to the Redis buffer and the scheduled
 * flush writes them in bulk.
 */
const recordDriverLocations = async (
  user: JwtPayload,
  body: { points?: unknown },
) => {
  const driverId = String(user?.id ?? "");
  if (!Types.ObjectId.isValid(driverId)) {
    throw new ApiError(StatusCodes.UNAUTHORIZED, "Invalid driver");
  }

  const rawPoints = body?.points;
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "points must be a non-empty array");
  }
  if (rawPoints.length > MAX_POINTS_PER_UPLOAD) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `At most ${MAX_POINTS_PER_UPLOAD} points per upload`,
    );
  }

  if (!(await isDriverOnDuty(driverId))) {
    throw new ApiError(StatusCodes.FORBIDDEN, "Driver is not on duty");
  }

  const now = Date.now();
  const valid = rawPoints
    .map((raw) => normalizeIncomingPoint(raw as IIncomingLocation, now))
    .filter((point): point is NonNullable<typeof point> => point !== null);

  const lastKept = await readLastKeptPoint(driverId);
  const { kept, lastKept: newLastKept } = thinPoints(valid, lastKept);
  await bufferPoints(driverId, kept, kept.length ? newLastKept : null);

  return { accepted: kept.length, skipped: rawPoints.length - kept.length };
};

const parseInstant = (value: unknown, name: string) => {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(parsed)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${name} must be an ISO date-time`,
    );
  }
  return parsed;
};

/** Track of one driver between two instants (max 24h), for the dashboard. */
const getDriverTrack = async (
  driverId: string,
  query: { from?: unknown; to?: unknown },
) => {
  if (!Types.ObjectId.isValid(driverId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid driver id");
  }
  const from = parseInstant(query.from, "from");
  const to = parseInstant(query.to, "to");
  if (to <= from) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "to must be after from");
  }
  if (to - from > MAX_TRACK_RANGE_MS) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Range can be at most 24 hours");
  }

  const [buckets, buffered] = await Promise.all([
    DriverLocation.find({
      driverId: new Types.ObjectId(driverId),
      hour: { $gte: floorToHour(from), $lte: new Date(to) },
    })
      .select("points")
      .lean<{ points: IStoredTrackedPoint[] }[]>(),
    peekBufferedPoints(driverId),
  ]);

  const stored: ITrackedPoint[] = buckets.flatMap((bucket) =>
    (bucket.points ?? []).map((p) => ({
      t: new Date(p.t).getTime(),
      lat: p.lat,
      lng: p.lng,
      spd: p.spd ?? 0,
    })),
  );
  const points = mergeTrackPoints([...stored, ...buffered]).filter(
    (point) => point.t >= from && point.t <= to,
  );

  return {
    driverId,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    points: points.map(presentTrackPoint),
    summary: summarizeTrack(points),
  };
};

export const DriverTrackingServices = {
  recordDriverLocations,
  getDriverTrack,
};
