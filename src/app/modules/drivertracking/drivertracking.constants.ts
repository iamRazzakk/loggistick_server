export const DRIVER_TRACKING_QUEUE = "driver-tracking";
export const FLUSH_DRIVER_TRACKING_JOB = "flush-driver-tracking";
export const DRIVER_TRACKING_SCHEDULER_ID = "driver-tracking-flush-every-5m";

/** Buffered points are written to MongoDB on this interval (one bulkWrite). */
export const TRACKING_FLUSH_EVERY_MS = 5 * 60 * 1000;
/** Location history is kept this long, then MongoDB's TTL index removes it. */
export const TRACKING_RETENTION_DAYS = 90;

export const MAX_POINTS_PER_UPLOAD = 60;
/** One point per minute: a point closer than this to the last kept one is skipped. */
export const MIN_POINT_GAP_MS = 50 * 1000;
export const STATIONARY_RADIUS_METERS = 20;
export const STATIONARY_SPEED_MPH = 1;
/** While parked, still keep one point this often so the timeline has no holes. */
export const STATIONARY_HEARTBEAT_MS = 10 * 60 * 1000;
export const MAX_ACCURACY_METERS = 100;
export const MAX_SPEED_MPH = 150;
export const MAX_POINT_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_FUTURE_SKEW_MS = 2 * 60 * 1000;
export const MAX_TRACK_RANGE_MS = 24 * 60 * 60 * 1000;

/** How many buffered points one flush takes per driver. */
export const FLUSH_BATCH_SIZE = 2000;
export const TRACKING_BUFFER_TTL = 2 * 24 * 60 * 60;
export const TRACKING_LAST_TTL = 36 * 60 * 60;

export const TRACKING_DIRTY_SET = "driverTracking:dirty";
export const trackingBufferKey = (driverId: string) =>
  `driverTracking:buffer:${driverId}`;
export const trackingLastKey = (driverId: string) =>
  `driverTracking:last:${driverId}`;
