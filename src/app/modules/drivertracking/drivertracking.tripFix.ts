import { bufferPoints, readLastKeptPoint } from "./drivertracking.cache";
import { normalizeIncomingPoint, thinPoints } from "./drivertracking.utils";

/**
 * A position the driver shared on a live trip (socket "location:share") also
 * goes into the GPS history that Driver Tracking reads. Before, history came
 * only from the on-duty uploader (POST /driver-tracking/locations, every
 * 5 min), so a phone where that uploader did not run (location "while using
 * the app" only and the app in the background, an older app build, an upload
 * rejected as off duty) showed 0 points even for a driver who drove trips.
 *
 * Same rules as an upload: invalid / stale fixes are dropped and points are
 * thinned to about one per minute against the last kept point, so a driver
 * who sends both streams is not stored twice.
 */
export const recordTripFix = async (
  driverId: string,
  lat: number,
  lng: number,
  at = Date.now(),
) => {
  const point = normalizeIncomingPoint({ lat, lng, timestamp: at }, Date.now());
  if (!point) return;
  const lastKept = await readLastKeptPoint(driverId);
  const { kept, lastKept: newLastKept } = thinPoints([point], lastKept);
  if (!kept.length) return;
  await bufferPoints(driverId, kept, newLastKept);
};
