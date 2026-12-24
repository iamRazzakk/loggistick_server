/**
 * Which driver suits a trip best (QA 23 Dec 2026, D36-44): empty miles added
 * to the driver's day, whether they can reach it in time, and their workload.
 * Pure: the caller loads the drivers' days. Distances are straight lines
 * scaled to roads, so everything here is an estimate, never a billed value.
 */
import { isLngLat, LngLat, milesBetween } from "./pricing/tripDistance";

/** Pickups of one driver closer than this overlap. */
export const OVERLAP_MINUTES = 60;
const ROAD_FACTOR = 1.3;
const MINUTES_PER_MILE = 1.5;
/** Boarding and leaving, on top of the drive (same as the dashboard's estimate). */
const HANDLING_MINUTES = 12;
/** Empty miles assumed when a place is unknown: neither best nor worst. */
const UNKNOWN_EMPTY_MILES = 15;
/** One more trip that day weighs as much as this many empty miles. */
const MILES_PER_TRIP = 2;

export type RankTrip = {
  start: number | null;
  end: number | null;
  from: LngLat | null;
  to: LngLat | null;
};

export type DriverDay = {
  trips: RankTrip[];
  /** Where the day starts when there is no earlier trip. */
  base?: { point: LngLat; label: string } | null;
};

export type DriverFitResult =
  | { ok: false; why: "overlap" | "too_far" }
  | { ok: true; score: number; emptyMiles: number | null; reason: string };

const point = (raw: unknown): LngLat | null => {
  if (!Array.isArray(raw)) return null;
  const p = raw.map(Number) as LngLat;
  return isLngLat(p) && !(p[0] === 0 && p[1] === 0) ? p : null;
};

const roadMiles = (a: LngLat | null, b: LngLat | null): number | null =>
  a && b ? milesBetween(a, b) * ROAD_FACTOR : null;

const driveMinutes = (miles: number | null) => (miles ?? 0) * MINUTES_PER_MILE;

export const toRankTrip = (
  trip: {
    pickupLocation?: unknown;
    dropOffLocation?: unknown;
    selectedRouteMiles?: { outbound?: number | null } | null;
    calculatedRouteMileage?: number | null;
  },
  startMinutes: number | null,
): RankTrip => {
  const from = point(trip.pickupLocation);
  const to = point(trip.dropOffLocation);
  const miles =
    trip.selectedRouteMiles?.outbound ?? trip.calculatedRouteMileage ?? roadMiles(from, to);
  return {
    start: startMinutes,
    end: startMinutes == null ? null : startMinutes + driveMinutes(miles) + HANDLING_MINUTES,
    from,
    to,
  };
};

const miles1 = (n: number) => `${n.toFixed(1)} mi`;

export const rateDriver = (trip: RankTrip, day: DriverDay): DriverFitResult => {
  const load = day.trips.length;
  let previous: RankTrip | null = null;
  let next: RankTrip | null = null;
  if (trip.start != null) {
    for (const other of day.trips) {
      if (other.start == null) continue;
      if (Math.abs(other.start - trip.start) < OVERLAP_MINUTES) return { ok: false, why: "overlap" };
      if (other.start < trip.start) {
        if (!previous || other.start > (previous.start as number)) previous = other;
      } else if (!next || other.start < (next.start as number)) next = other;
    }
  }
  const origin = previous ? previous.to : (day.base?.point ?? null);
  const toPickup = roadMiles(origin, trip.from);
  const toNext = next ? roadMiles(trip.to, next.from) : null;
  // The drive between two trips has to fit in the time between them.
  if (previous && (previous.end as number) + driveMinutes(toPickup) > (trip.start as number)) {
    return { ok: false, why: "too_far" };
  }
  if (next && (trip.end as number) + driveMinutes(toNext) > (next.start as number)) {
    return { ok: false, why: "too_far" };
  }
  const skipped = next ? roadMiles(origin, next.from) : 0;
  const emptyMiles =
    toPickup == null || (next && toNext == null)
      ? null
      : Math.max(0, toPickup + (toNext ?? 0) - (skipped ?? 0));
  const parts: string[] = [];
  if (toPickup != null) {
    parts.push(
      `about ${miles1(toPickup)} to the pickup from ${previous ? "the previous drop-off" : day.base?.label}`,
    );
  }
  parts.push(load ? `${load} other ${load === 1 ? "trip" : "trips"} that day` : "no other trips that day");
  return {
    ok: true,
    score: (emptyMiles ?? UNKNOWN_EMPTY_MILES) + load * MILES_PER_TRIP,
    emptyMiles: emptyMiles == null ? null : Math.round(emptyMiles * 10) / 10,
    reason: parts.join(", "),
  };
};
