import { AnyBulkWriteOperation, Types } from "mongoose";
import {
  forgetTrackingDriver,
  listDirtyTrackingDrivers,
  markTrackingCleanIfEmpty,
  parseBufferedPoints,
  restoreBufferedPoints,
  takeBufferedPoints,
} from "./drivertracking.cache";
import { FLUSH_BATCH_SIZE } from "./drivertracking.constants";
import {
  IDriverLocationBucket,
  ITrackedPoint,
} from "./drivertracking.interface";
import { DriverLocation } from "./drivertracking.model";
import { floorToHour } from "./drivertracking.utils";

const toBucketOps = (driverId: string, points: ITrackedPoint[]) => {
  const byHour = new Map<number, ITrackedPoint[]>();
  for (const point of points) {
    const hour = floorToHour(point.t).getTime();
    const list = byHour.get(hour) ?? [];
    list.push(point);
    byHour.set(hour, list);
  }

  const id = new Types.ObjectId(driverId);
  return [...byHour.entries()].map(
    ([hour, hourPoints]): AnyBulkWriteOperation<IDriverLocationBucket> => ({
      updateOne: {
        filter: { driverId: id, hour: new Date(hour) },
        update: {
          $push: {
            points: {
              $each: hourPoints
                .sort((a, b) => a.t - b.t)
                .map((p) => ({ t: new Date(p.t), lat: p.lat, lng: p.lng, spd: p.spd })),
            },
          },
          $inc: { count: hourPoints.length },
        },
        upsert: true,
      },
    }),
  );
};

/**
 * Runs every 5 minutes (BullMQ job scheduler). Takes every driver's buffered
 * points from Redis and writes them with ONE bulkWrite, one hourly bucket
 * update per driver-hour. If the write fails the points go back to Redis and
 * the next run retries them; reads de-duplicate by time, so a partial retry
 * can't show a point twice.
 */
export const flushTrackingToDB = async () => {
  const dirtyIds = await listDirtyTrackingDrivers();
  const driverIds: string[] = [];
  for (const driverId of dirtyIds) {
    if (Types.ObjectId.isValid(driverId)) driverIds.push(driverId);
    else await forgetTrackingDriver(driverId);
  }
  if (!driverIds.length) return { drivers: 0, points: 0, buckets: 0 };

  const taken = await takeBufferedPoints(driverIds, FLUSH_BATCH_SIZE);
  const ops: AnyBulkWriteOperation<IDriverLocationBucket>[] = [];
  let pointCount = 0;
  for (const [driverId, raws] of taken) {
    const points = parseBufferedPoints(raws);
    pointCount += points.length;
    ops.push(...toBucketOps(driverId, points));
  }

  if (ops.length) {
    try {
      await DriverLocation.bulkWrite(ops, { ordered: false });
    } catch (error) {
      await restoreBufferedPoints(taken);
      throw error;
    }
  }

  await markTrackingCleanIfEmpty(driverIds);
  return { drivers: taken.size, points: pointCount, buckets: ops.length };
};
