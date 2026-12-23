/**
 * QA 2026-12-22 (D): keep pickup times chosen by staff.
 *
 * `pickupTimeSource` says whether the pickup is the suggestion ("suggested")
 * or typed by staff ("manual"). A route / appointment change keeps a manual
 * pickup and warns when it no longer reaches the appointment in time.
 */
import { County } from "../serviceAndTariff";
import { clockToMinutes, pickupAppointmentError } from "../appApi";
import { formatTripNumber } from "../../../util/tripNumber";
import { businessDateTimeToInstant, timeZoneOf } from "../../../util/businessTime";
import { errorLogger } from "../../../shared/logger";
import {
  DEFAULT_ARRIVAL_BUFFER_MINUTES,
  fetchDrivingEstimate,
  minutesToClock12,
} from "./booking.pickupSuggestion";
import type { LngLat } from "./pricing/tripDistance";

/**
 * "Pickup 9:06 AM may arrive late for the 9:33 AM appointment." when
 * pickup + driving minutes + arrival buffer is after the appointment.
 */
export const latePickupWarning = (params: {
  pickupTime?: string | null;
  appointmentTime?: string | null;
  routeMinutes: number | null | undefined;
  bufferMinutes: number;
}): string | null => {
  const pickup = clockToMinutes(String(params.pickupTime ?? ""));
  const appointment = clockToMinutes(String(params.appointmentTime ?? ""));
  const route = Number(params.routeMinutes);
  if (pickup == null || appointment == null || !Number.isFinite(route) || route <= 0) return null;
  const arrival = pickup + Math.ceil(route) + Math.max(0, params.bufferMinutes);
  if (arrival <= appointment) return null;
  return `Pickup ${minutesToClock12(pickup)} may arrive late for the ${minutesToClock12(appointment)} appointment.`;
};

/**
 * Which pickup time staff sent: an explicit `pickupTimeSource` wins; else
 * compared with `suggestedPickupTime` (same minute = accepted suggestion);
 * else the booking keeps what it had (old bookings: "suggested").
 */
export const resolvePickupTimeSource = (params: {
  pickupTimeSource?: unknown;
  suggestedPickupTime?: unknown;
  pickupTime?: unknown;
  current?: unknown;
}): "suggested" | "manual" => {
  if (params.pickupTimeSource === "manual" || params.pickupTimeSource === "suggested") {
    return params.pickupTimeSource;
  }
  if (typeof params.suggestedPickupTime === "string" && typeof params.pickupTime === "string") {
    const suggested = clockToMinutes(params.suggestedPickupTime);
    const sent = clockToMinutes(params.pickupTime);
    if (suggested != null && sent != null) return suggested === sent ? "suggested" : "manual";
  }
  return params.current === "manual" ? "manual" : "suggested";
};

const isPoint = (p: unknown): p is LngLat =>
  Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * The late warning for a manual pickup, or null. Driving minutes are the
 * route the staff picked on the map when sent (`routeDurationMinutes`),
 * else a Google estimate; no estimate = no warning (never blocks a save).
 */
export const manualPickupWarning = async (
  booking: {
    pickupTime?: string | null;
    appointmentTime?: string | null;
    serviceDate?: string | null;
    pickupLocation?: unknown;
    dropOffLocation?: unknown;
    stopAddress?: unknown;
    countyId?: unknown;
    legRole?: string | null;
  },
  routeDurationMinutes?: unknown,
  estimate: typeof fetchDrivingEstimate = fetchDrivingEstimate,
): Promise<string | null> => {
  // A return leg's "appointment" is its own pickup time.
  if (booking.legRole === "return") return null;
  const pickup = clockToMinutes(String(booking.pickupTime ?? ""));
  if (pickup == null || clockToMinutes(String(booking.appointmentTime ?? "")) == null) return null;
  try {
    const county = booking.countyId
      ? ((await County.findById(booking.countyId)
          .select("programRules.arrivalBufferMinutes timezone")
          .lean()) as { programRules?: { arrivalBufferMinutes?: number }; timezone?: string } | null)
      : null;
    const bufferMinutes = Math.max(
      0,
      county?.programRules?.arrivalBufferMinutes ?? DEFAULT_ARRIVAL_BUFFER_MINUTES,
    );
    let routeMinutes = Number(routeDurationMinutes);
    if (!Number.isFinite(routeMinutes) || routeMinutes <= 0) {
      const stop = booking.stopAddress;
      const points = [booking.pickupLocation, ...(isPoint(stop) ? [stop] : []), booking.dropOffLocation];
      if (!points.every(isPoint)) return null;
      const departure = businessDateTimeToInstant(
        String(booking.serviceDate ?? ""),
        pickup,
        timeZoneOf(county),
      );
      const route = await estimate(points as LngLat[], departure ?? null);
      if (!route) return null;
      routeMinutes = route.durationSeconds / 60;
    }
    return latePickupWarning({
      pickupTime: booking.pickupTime,
      appointmentTime: booking.appointmentTime,
      routeMinutes,
      bufferMinutes,
    });
  } catch (error) {
    errorLogger.error("Manual pickup check failed", error);
    return null;
  }
};

/**
 * QA 23 Dec 2026 round 8 (P2): an edit (open trip or closed-trip correction)
 * keeps the new-booking rule "Pickup time must be before the appointment
 * time" (pickupAppointmentError). PREVIOUS BEHAVIOUR: the update schema only
 * checked it when the request carried both times, so a correction that sent
 * just the pickup (LOGISS-E4A056: 7:35 AM, appointment 6:45 AM) was saved.
 *
 * Checked against the trip as it will be saved (request over stored values),
 * only when the request changes one of the two times (an unrelated edit of an
 * older trip is never blocked). A return leg has no appointment, and a Will
 * Call / unreadable time is not compared. Returns the message (with the trip
 * number) or null.
 */
export const pickupAfterAppointmentError = (
  existing: {
    _id?: unknown;
    pickupTime?: string | null;
    appointmentTime?: string | null;
    legRole?: string | null;
  },
  payload: { pickupTime?: unknown; appointmentTime?: unknown },
): string | null => {
  if (existing.legRole === "return") return null;
  const changes = (key: "pickupTime" | "appointmentTime") =>
    payload[key] !== undefined && payload[key] !== existing[key];
  if (!changes("pickupTime") && !changes("appointmentTime")) return null;
  const pickup = String(payload.pickupTime ?? existing.pickupTime ?? "");
  const appointment = String(payload.appointmentTime ?? existing.appointmentTime ?? "");
  const pickupMin = clockToMinutes(pickup);
  const appointmentMin = clockToMinutes(appointment);
  if (pickupMin == null || appointmentMin == null) return null;
  if (!pickupAppointmentError(pickup, appointment)) return null;
  const ref = formatTripNumber(existing._id);
  return `${ref ? `${ref}: ` : ""}Pickup time ${minutesToClock12(pickupMin)} must be before the appointment time ${minutesToClock12(appointmentMin)}.`;
};
