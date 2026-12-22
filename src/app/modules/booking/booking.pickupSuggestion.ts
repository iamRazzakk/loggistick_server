import { StatusCodes } from "http-status-codes";
import config from "../../../config";
import ApiError from "../../../errors/ApiErrors";
import { businessDateTimeToInstant, timeZoneOf } from "../../../util/businessTime";
import { clockToMinutes } from "../appApi";
import { loadCounty } from "./booking.contractRules";
import { resolveLegZone } from "./pricing/tripZone";
import { LngLat } from "./pricing/tripDistance";

/**
 * Three separate times (client spec, 2026-12-14):
 *  - Appointment time: when the passenger must ARRIVE at the destination.
 *  - Pickup time: appointment − driving time (with traffic) − arrival buffer.
 *    Suggested here; the dispatcher / rider can still change it.
 *  - Minimum booking notice: booking must be made at least N hours before
 *    the PICKUP time (funding source's advanceBookingHours*).
 * Arrival buffer and notice both come from the funding source's programRules.
 */

export const DEFAULT_ARRIVAL_BUFFER_MINUTES = 5;
const MINUTES_PER_DAY = 24 * 60;

/** 840 → "2:00 PM". */
export const minutesToClock12 = (minutes: number) => {
  const h24 = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
};

/** 840 → "14:00". */
export const minutesToClock24 = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * Pickup minutes-from-midnight for an appointment. Driving seconds are rounded
 * UP to whole minutes, so the passenger is never planned to arrive late.
 * Null when the pickup would fall on the previous day.
 */
export const pickupMinutesFor = (params: {
  appointmentMinutes: number;
  driveSeconds: number;
  bufferMinutes: number;
}) => {
  const driveMinutes = Math.ceil(Math.max(0, params.driveSeconds) / 60);
  const pickup =
    params.appointmentMinutes - driveMinutes - Math.max(0, params.bufferMinutes);
  if (pickup < 0 || pickup >= MINUTES_PER_DAY) return null;
  return pickup;
};

/** Latest instant the trip may be booked: pickup − notice hours. */
export const latestBookingInstant = (pickupInstant: number, noticeHours: number) =>
  pickupInstant - Math.max(0, noticeHours) * 3_600_000;

type RouteEstimate = { durationSeconds: number; distanceMeters: number };

/**
 * Google Routes API with traffic for a departure time. DRIVE routes take a
 * departure time only (no arrival time), so the caller iterates. A departure
 * in the past is not allowed by Google; it is then left out (current traffic).
 */
export const fetchDrivingEstimate = async (
  points: LngLat[],
  departureInstant: number | null,
): Promise<RouteEstimate | null> => {
  const key = config.googleMapApi?.apiKey;
  if (!key || points.length < 2) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  const waypoint = (p: LngLat) => ({
    location: { latLng: { latitude: p[1], longitude: p[0] } },
  });
  const body: Record<string, unknown> = {
    origin: waypoint(points[0]),
    destination: waypoint(points[points.length - 1]),
    intermediates: points.slice(1, -1).map(waypoint),
    travelMode: "DRIVE",
    routingPreference: "TRAFFIC_AWARE",
  };
  if (departureInstant != null && departureInstant > Date.now() + 60_000) {
    body.departureTime = new Date(departureInstant).toISOString();
  }
  try {
    const response = await fetch(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "routes.duration,routes.distanceMeters",
        },
        body: JSON.stringify(body),
      },
    );
    const json = (await response.json()) as {
      routes?: { duration?: string; distanceMeters?: number }[];
    };
    const route = json.routes?.[0];
    const seconds = Number.parseFloat(String(route?.duration ?? "").replace(/s$/, ""));
    if (!Number.isFinite(seconds)) return null;
    return { durationSeconds: seconds, distanceMeters: route?.distanceMeters ?? 0 };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

export type PickupSuggestionInput = {
  pickup: LngLat;
  dropoff: LngLat;
  stop?: LngLat;
  serviceDate: string;
  appointmentTime: string;
  countyId?: string;
  userId?: string;
  /**
   * QA 2026-12-19: minutes of the route the user picked on the map (as its
   * card shows them). When given, the suggestion uses exactly these, so the
   * route card, suggestion and cutoff agree.
   */
  routeDurationMinutes?: number;
};

/**
 * Two passes: estimate with a first guess of the departure, then again with
 * the departure that estimate gives (traffic depends on when you leave).
 */
export const suggestPickupTime = async (
  input: PickupSuggestionInput,
  estimate: typeof fetchDrivingEstimate = fetchDrivingEstimate,
) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.serviceDate ?? "")) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Service date must be YYYY-MM-DD.");
  }
  const appointmentMinutes = clockToMinutes(input.appointmentTime);
  if (appointmentMinutes == null) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Appointment time must be HH:mm or h:mm AM/PM",
    );
  }

  const county = await loadCounty({
    pickup: input.pickup,
    dropoff: input.dropoff,
    countyId: input.countyId,
    userId: input.userId,
    serviceDate: input.serviceDate,
  });
  const points = input.stop
    ? [input.pickup, input.stop, input.dropoff]
    : [input.pickup, input.dropoff];
  const { zone } = await resolveLegZone(county, points);
  const program = county.programRules ?? {};
  const bufferMinutes = Math.max(
    0,
    program.arrivalBufferMinutes ?? DEFAULT_ARRIVAL_BUFFER_MINUTES,
  );
  const noticeHours =
    (zone === "inside"
      ? program.advanceBookingHoursInside
      : program.advanceBookingHoursOutside) ?? 0;

  // The Funding Source's own time zone (per program, not hard-coded).
  const timeZone = timeZoneOf(county);
  const at = (minutes: number) =>
    businessDateTimeToInstant(input.serviceDate, minutes, timeZone);

  const picked = Number(input.routeDurationMinutes);
  const usePicked = Number.isFinite(picked) && picked >= 1 && picked <= 24 * 60;
  const firstGuess = Math.max(0, appointmentMinutes - bufferMinutes - 30);
  let route = usePicked
    ? { durationSeconds: Math.round(picked) * 60, distanceMeters: 0 }
    : await estimate(points, at(firstGuess));
  if (route && !usePicked) {
    const guess = pickupMinutesFor({
      appointmentMinutes,
      driveSeconds: route.durationSeconds,
      bufferMinutes,
    });
    if (guess != null && guess !== firstGuess) {
      route = (await estimate(points, at(guess))) ?? route;
    }
  }
  if (!route) {
    throw new ApiError(
      StatusCodes.BAD_GATEWAY,
      "Could not estimate the driving time. Please enter the pickup time manually.",
    );
  }

  const pickupMinutes = pickupMinutesFor({
    appointmentMinutes,
    driveSeconds: route.durationSeconds,
    bufferMinutes,
  });
  if (pickupMinutes == null) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "The pickup would fall on the previous day. Please enter the pickup time manually.",
    );
  }

  const pickupInstant = at(pickupMinutes);
  const latestBookingAt =
    pickupInstant == null ? null : latestBookingInstant(pickupInstant, noticeHours);
  const latestBookingLabel =
    latestBookingAt == null
      ? null
      : new Intl.DateTimeFormat("en-US", {
          timeZone,
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).format(new Date(latestBookingAt));

  return {
    countyId: county._id,
    timeZone,
    zone,
    appointmentTime: minutesToClock12(appointmentMinutes),
    pickupTime: minutesToClock12(pickupMinutes),
    pickupTime24: minutesToClock24(pickupMinutes),
    driveMinutes: Math.ceil(route.durationSeconds / 60),
    durationSource: usePicked ? "selected_route" : "estimate",
    distanceMiles: Math.round((route.distanceMeters / 1609.344) * 10) / 10,
    arrivalBufferMinutes: bufferMinutes,
    minimumNoticeHours: noticeHours,
    latestBookingAt:
      latestBookingAt == null ? null : new Date(latestBookingAt).toISOString(),
    latestBookingLabel,
    /** True when the suggested pickup time is already over. */
    pickupInPast: pickupInstant != null && pickupInstant < Date.now(),
    /** False when the booking is already past the minimum notice. */
    meetsMinimumNotice:
      latestBookingAt == null || noticeHours <= 0 || Date.now() <= latestBookingAt,
  };
};
