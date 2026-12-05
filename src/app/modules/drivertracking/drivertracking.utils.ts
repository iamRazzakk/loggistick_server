import {
  MAX_ACCURACY_METERS,
  MAX_FUTURE_SKEW_MS,
  MAX_POINT_AGE_MS,
  MAX_SPEED_MPH,
  MIN_POINT_GAP_MS,
  STATIONARY_HEARTBEAT_MS,
  STATIONARY_RADIUS_METERS,
  STATIONARY_SPEED_MPH,
} from "./drivertracking.constants";
import {
  IIncomingLocation,
  IPresentedTrackPoint,
  ITrackSummary,
  ITrackedPoint,
} from "./drivertracking.interface";

const EARTH_RADIUS_METERS = 6371008.8;
const METERS_PER_MILE = 1609.344;
const MPS_TO_MPH = 2.2369362920544;
const HOUR_MS = 60 * 60 * 1000;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const roundTo = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export const distanceMeters = (
  from: Pick<ITrackedPoint, "lat" | "lng">,
  to: Pick<ITrackedPoint, "lat" | "lng">,
) => {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(from.lat)) *
      Math.cos(toRadians(to.lat)) *
      Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)));
};

export const floorToHour = (epochMs: number) =>
  new Date(Math.floor(epochMs / HOUR_MS) * HOUR_MS);

const toFiniteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

const toEpochMs = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

/**
 * One raw fix from the app → a stored point, or null when it can't be trusted
 * (bad coordinates, poor accuracy, too old, in the future). A missing speed
 * stays null here and is filled from the previous point in thinPoints.
 */
export const normalizeIncomingPoint = (
  raw: IIncomingLocation,
  now = Date.now(),
): (Omit<ITrackedPoint, "spd"> & { spd: number | null }) | null => {
  if (!raw || typeof raw !== "object") return null;
  const lat = toFiniteNumber(raw.lat);
  const lng = toFiniteNumber(raw.lng);
  const t = toEpochMs(raw.timestamp);
  if (lat === null || lng === null || t === null) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;
  if (t > now + MAX_FUTURE_SKEW_MS || t < now - MAX_POINT_AGE_MS) return null;

  const accuracy = toFiniteNumber(raw.accuracy);
  if (accuracy !== null && accuracy > MAX_ACCURACY_METERS) return null;

  const speedMps = toFiniteNumber(raw.speed);
  const spd =
    speedMps === null || speedMps < 0 ? null : roundTo(speedMps * MPS_TO_MPH, 1);
  if (spd !== null && spd > MAX_SPEED_MPH) return null;

  return { t, lat: roundTo(lat, 6), lng: roundTo(lng, 6), spd };
};

const isStationary = (point: ITrackedPoint, previous: ITrackedPoint) =>
  point.spd < STATIONARY_SPEED_MPH &&
  distanceMeters(previous, point) < STATIONARY_RADIUS_METERS;

/**
 * Keeps about one point per minute and drops repeat points while the car is
 * parked (one heartbeat every 10 minutes is still kept, and the first parked
 * point marks where the stop began). Input may be unsorted; `lastKept` is the
 * last point already stored for this driver.
 */
export const thinPoints = (
  points: Array<Omit<ITrackedPoint, "spd"> & { spd: number | null }>,
  lastKept: ITrackedPoint | null,
) => {
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const kept: ITrackedPoint[] = [];
  let previous = lastKept;

  for (const candidate of sorted) {
    if (previous && candidate.t - previous.t < MIN_POINT_GAP_MS) continue;

    let spd = candidate.spd;
    if (spd === null) {
      spd = 0;
      if (previous) {
        const seconds = (candidate.t - previous.t) / 1000;
        if (seconds > 0) {
          spd = roundTo(
            (distanceMeters(previous, candidate) / seconds) * MPS_TO_MPH,
            1,
          );
        }
      }
    }
    if (spd > MAX_SPEED_MPH) continue;

    const point: ITrackedPoint = { ...candidate, spd };
    if (
      previous &&
      previous.spd < STATIONARY_SPEED_MPH &&
      isStationary(point, previous) &&
      point.t - previous.t < STATIONARY_HEARTBEAT_MS
    ) {
      continue;
    }

    kept.push(point);
    previous = point;
  }

  return { kept, lastKept: previous };
};

/** Sorts by time and drops duplicates (a retried flush can store a point twice). */
export const mergeTrackPoints = (points: ITrackedPoint[]) => {
  const byTime = new Map<number, ITrackedPoint>();
  for (const point of points) byTime.set(point.t, point);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
};

export const presentTrackPoint = (
  point: ITrackedPoint,
): IPresentedTrackPoint => ({
  t: new Date(point.t).toISOString(),
  lat: point.lat,
  lng: point.lng,
  speedMph: point.spd,
});

export const summarizeTrack = (points: ITrackedPoint[]): ITrackSummary => {
  let meters = 0;
  let maxSpeed = 0;
  let movingSpeedTotal = 0;
  let movingCount = 0;

  points.forEach((point, index) => {
    if (index > 0) meters += distanceMeters(points[index - 1], point);
    maxSpeed = Math.max(maxSpeed, point.spd);
    if (point.spd >= STATIONARY_SPEED_MPH) {
      movingSpeedTotal += point.spd;
      movingCount += 1;
    }
  });

  return {
    pointCount: points.length,
    distanceMiles: roundTo(meters / METERS_PER_MILE, 2),
    maxSpeedMph: roundTo(maxSpeed, 1),
    avgMovingSpeedMph: movingCount
      ? roundTo(movingSpeedTotal / movingCount, 1)
      : 0,
    firstAt: points.length ? new Date(points[0].t).toISOString() : null,
    lastAt: points.length
      ? new Date(points[points.length - 1].t).toISOString()
      : null,
  };
};
