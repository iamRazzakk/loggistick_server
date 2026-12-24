import redisClient from "../../../config/redis.config";
import { logger } from "../../../shared/logger";
import {
  TRACKING_BUFFER_TTL,
  TRACKING_DIRTY_SET,
  TRACKING_LAST_TTL,
  trackingBufferKey,
  trackingLastKey,
} from "./drivertracking.constants";
import { ITrackedPoint } from "./drivertracking.interface";

/**
 * Removes the driver from the dirty set only if their buffer is empty, in one
 * step. A point pushed after this runs re-adds the driver (push does SADD).
 */
const CLEAN_IF_EMPTY_SCRIPT = `
  if redis.call("llen", KEYS[1]) == 0 then
    return redis.call("srem", KEYS[2], ARGV[1])
  end
  return 0
`;

const parsePoint = (raw: string): ITrackedPoint | null => {
  try {
    const point = JSON.parse(raw) as ITrackedPoint;
    return Number.isFinite(point?.t) &&
      Number.isFinite(point?.lat) &&
      Number.isFinite(point?.lng)
      ? { t: point.t, lat: point.lat, lng: point.lng, spd: point.spd || 0 }
      : null;
  } catch {
    return null;
  }
};

export const parseBufferedPoints = (raws: string[]) =>
  raws.map(parsePoint).filter((p): p is ITrackedPoint => p !== null);

export const readLastKeptPoint = async (driverId: string) => {
  const raw = await redisClient.get(trackingLastKey(driverId));
  return raw ? parsePoint(raw) : null;
};

/** Last known position of each driver (missing = none kept). Never throws. */
export const latestDriverPositions = async (driverIds: string[]) => {
  const found = new Map<string, ITrackedPoint>();
  if (!driverIds.length) return found;
  try {
    const raws = await redisClient.mget(...driverIds.map(trackingLastKey));
    raws.forEach((raw, i) => {
      const point = raw ? parsePoint(raw) : null;
      if (point) found.set(driverIds[i], point);
    });
  } catch (error) {
    logger.error(`Driver positions not read: ${(error as Error)?.message}`);
  }
  return found;
};

/** Buffers points for the next flush and remembers the latest one (live view). */
export const bufferPoints = async (
  driverId: string,
  points: ITrackedPoint[],
  lastKept: ITrackedPoint | null,
) => {
  const pipeline = redisClient.pipeline();
  if (points.length) {
    const bufferKey = trackingBufferKey(driverId);
    pipeline.rpush(bufferKey, ...points.map((p) => JSON.stringify(p)));
    pipeline.expire(bufferKey, TRACKING_BUFFER_TTL);
    pipeline.sadd(TRACKING_DIRTY_SET, driverId);
  }
  if (lastKept) {
    pipeline.set(
      trackingLastKey(driverId),
      JSON.stringify(lastKept),
      "EX",
      TRACKING_LAST_TTL,
    );
  }
  await pipeline.exec();
};

/** Points not yet written to MongoDB, without removing them. */
export const peekBufferedPoints = async (driverId: string) =>
  parseBufferedPoints(await redisClient.lrange(trackingBufferKey(driverId), 0, -1));

export const listDirtyTrackingDrivers = () =>
  redisClient.smembers(TRACKING_DIRTY_SET);

export const forgetTrackingDriver = (driverId: string) =>
  redisClient.srem(TRACKING_DIRTY_SET, driverId);

/** Pops up to `count` buffered points for each driver in one round trip. */
export const takeBufferedPoints = async (driverIds: string[], count: number) => {
  if (!driverIds.length) return new Map<string, string[]>();
  const pipeline = redisClient.pipeline();
  for (const driverId of driverIds) {
    pipeline.lpop(trackingBufferKey(driverId), count);
  }
  const results = (await pipeline.exec()) ?? [];
  const taken = new Map<string, string[]>();
  results.forEach(([error, value], index) => {
    if (error || !Array.isArray(value) || !value.length) return;
    taken.set(driverIds[index], value as string[]);
  });
  return taken;
};

/** Puts popped points back at the front, in their original order. */
export const restoreBufferedPoints = async (taken: Map<string, string[]>) => {
  if (!taken.size) return;
  const pipeline = redisClient.pipeline();
  for (const [driverId, raws] of taken) {
    pipeline.lpush(trackingBufferKey(driverId), ...[...raws].reverse());
    pipeline.expire(trackingBufferKey(driverId), TRACKING_BUFFER_TTL);
    pipeline.sadd(TRACKING_DIRTY_SET, driverId);
  }
  await pipeline.exec();
};

export const markTrackingCleanIfEmpty = async (driverIds: string[]) => {
  if (!driverIds.length) return;
  const pipeline = redisClient.pipeline();
  for (const driverId of driverIds) {
    pipeline.eval(
      CLEAN_IF_EMPTY_SCRIPT,
      2,
      trackingBufferKey(driverId),
      TRACKING_DIRTY_SET,
      driverId,
    );
  }
  await pipeline.exec();
};
