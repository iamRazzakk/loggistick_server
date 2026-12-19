/**
 * Driver trip lifecycle (QA-16): one step at a time, checked on the server.
 *
 *   assigned -> in-progress (en route) -> confirmed (arrived at pickup)
 *            -> trip-started (passenger on board) -> trip-completed (dropped off)
 *
 * Arrived and Drop off are also checked against the driver's last GPS on the
 * trip when it is fresh. No fresh GPS (denied, offline, old phone) does not
 * block the driver: the step goes through and the trail is flagged for
 * review, and dispatch can always correct the trip (audited).
 */
import { Types } from "mongoose";
import { logger } from "../../../shared/logger";
import { Booking } from "./booking.model";
import { checkDriverApproaching } from "./booking.notify";
import { recordTripFix } from "../drivertracking";

/** Status a driver may set, and the one status it may come from. */
export const DRIVER_STEPS: Record<string, readonly string[]> = {
  "in-progress": ["assigned"],
  confirmed: ["in-progress"],
  "trip-started": ["confirmed"],
  "trip-completed": ["trip-started"],
};

/** Words for errors ("Arrived at pickup" rather than "confirmed"). */
const STEP_WORDS: Record<string, string> = {
  assigned: "Assigned",
  "in-progress": "En route to pickup",
  confirmed: "Arrived at pickup",
  "trip-started": "Passenger picked up",
  "trip-completed": "Dropped off",
};
const word = (s: string) => STEP_WORDS[s] ?? s;

/** Next step the driver must take from `status`, if any. */
export const nextDriverStep = (status: string) =>
  Object.keys(DRIVER_STEPS).find((to) => DRIVER_STEPS[to].includes(status));

/** Error text for a skipped / out-of-order driver step, or null when allowed. */
export const driverStepError = (from: string, to: string): string | null => {
  const allowedFrom = DRIVER_STEPS[to];
  if (!allowedFrom || allowedFrom.includes(from)) return null;
  const next = nextDriverStep(from);
  return next
    ? `"${word(to)}" isn't allowed yet. This trip is at "${word(from)}"; the next step is "${word(next)}".`
    : `"${word(to)}" isn't allowed: this trip is at "${word(from)}".`;
};

/** GPS older than this is not used to judge a step. */
export const GPS_FRESH_MS = 3 * 60 * 1000;
export const DEFAULT_GPS_TOLERANCE_M = 400;

export const metersBetween = (
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
) => {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

/** Stored points are [lng, lat]. */
const pointOf = (raw: unknown) => {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const [lng, lat] = raw.map(Number);
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)
    ? { lat, lng }
    : null;
};

export type GpsCheck =
  | { result: "ok"; meters: number }
  | { result: "far"; meters: number; tolerance: number }
  | { result: "unknown"; why: "no_gps" | "stale_gps" | "no_target" };

/**
 * Is the driver's last GPS near the place this step happens at?
 * Arrived -> pickup, Drop off -> drop-off. Other steps are not checked.
 */
export const checkStepPosition = (
  booking: {
    pickupLocation?: unknown;
    dropOffLocation?: unknown;
    driverLastLocation?: { lat?: number; lng?: number; at?: Date | string } | null;
  },
  step: string,
  toleranceMeters = DEFAULT_GPS_TOLERANCE_M,
  now = Date.now(),
): GpsCheck | null => {
  const target =
    step === "confirmed"
      ? booking.pickupLocation
      : step === "trip-completed"
        ? booking.dropOffLocation
        : undefined;
  if (step !== "confirmed" && step !== "trip-completed") return null;
  const place = pointOf(target);
  if (!place) return { result: "unknown", why: "no_target" };
  const gps = booking.driverLastLocation;
  if (!gps || !Number.isFinite(Number(gps.lat)) || !Number.isFinite(Number(gps.lng)) || !gps.at) {
    return { result: "unknown", why: "no_gps" };
  }
  if (now - new Date(gps.at).getTime() > GPS_FRESH_MS) {
    return { result: "unknown", why: "stale_gps" };
  }
  const meters = Math.round(
    metersBetween({ lat: Number(gps.lat), lng: Number(gps.lng) }, place),
  );
  return meters <= toleranceMeters
    ? { result: "ok", meters }
    : { result: "far", meters, tolerance: toleranceMeters };
};

export const farFromPlaceMessage = (step: string, meters: number) => {
  const miles = (meters / 1609.344).toFixed(1);
  const place = step === "confirmed" ? "pickup" : "drop-off";
  const action = step === "confirmed" ? "Arrived" : "Drop off";
  return `Your GPS shows you about ${miles} mi from the ${place}. "${action}" can be marked only at the ${place}. If your location is wrong, contact dispatch.`;
};

/**
 * A trip from pickup to drop-off this quick is flagged for review (never
 * blocked: there is no fixed minimum travel time).
 */
export const SHORT_TRIP_FLAG_SECONDS = 120;

// Throttle: at most one write per trip every 15 s.
const lastWrite = new Map<string, number>();
const WRITE_EVERY_MS = 15 * 1000;

/** Saves the driver's shared position on their trip (from the location socket). */
export const rememberDriverLocation = async (
  bookingId: string,
  driverId: string,
  lat: number,
  lng: number,
  now = Date.now(),
) => {
  if (!Types.ObjectId.isValid(bookingId) || !Types.ObjectId.isValid(driverId)) return;
  const prev = lastWrite.get(bookingId) ?? 0;
  if (now - prev < WRITE_EVERY_MS) return;
  lastWrite.set(bookingId, now);
  if (lastWrite.size > 5000) {
    for (const [id, at] of lastWrite) if (now - at > 10 * 60 * 1000) lastWrite.delete(id);
  }
  try {
    await Booking.updateOne(
      { _id: bookingId, driverId },
      { $set: { driverLastLocation: { lat, lng, at: new Date(now) } } },
    );
    // QA-14 N-42: about 5 minutes from pickup (throttled like the save).
    void checkDriverApproaching(bookingId, lat, lng);
  } catch (error) {
    logger.error(`driver location save failed for ${bookingId}: ${String(error)}`);
  }
  // Also into the driver's GPS history (Driver Tracking), thinned to ~1/min.
  recordTripFix(driverId, lat, lng, now).catch((error) =>
    logger.error(`driver trip fix not kept for tracking (${driverId}): ${String(error)}`),
  );
};
