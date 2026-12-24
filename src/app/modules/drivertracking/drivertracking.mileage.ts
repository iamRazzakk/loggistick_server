/**
 * Miles a driver really drove between two moments, from the GPS history.
 * Points are about a minute apart, so this runs slightly under the odometer.
 * A track with a hole gives no miles, only the reason: a guessed distance
 * must never look like a measured one.
 */
import { Types } from "mongoose";
import { peekBufferedPoints } from "./drivertracking.cache";
import { STATIONARY_HEARTBEAT_MS } from "./drivertracking.constants";
import { IStoredTrackedPoint, ITrackedPoint } from "./drivertracking.interface";
import { DriverLocation } from "./drivertracking.model";
import { distanceMeters, floorToHour, mergeTrackPoints, summarizeTrack } from "./drivertracking.utils";

export type GpsMiles = { miles: number; note: "" } | { miles: null; note: string };

/** Longest silence of a moving phone that still counts as one track. */
const MAX_GAP_MS = 5 * 60 * 1000;
/** Parked: only a heartbeat is kept, so a longer silence is normal. */
const PARKED_GAP_MS = STATIONARY_HEARTBEAT_MS + 2 * 60 * 1000;
const PARKED_METERS = 100;
/** Fixes are a minute apart: the one just outside the window belongs to it. */
const EDGE_MS = 60 * 1000;
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Pure part (exported for tests). `points` sorted by time. */
export const measureTrack = (points: ITrackedPoint[], from: number, to: number): GpsMiles => {
  const inside = points.filter((p) => p.t >= from - EDGE_MS && p.t <= to + EDGE_MS);
  if (inside.length < 2) return { miles: null, note: "No GPS track for this trip" };
  const first = inside[0];
  const last = inside[inside.length - 1];
  let gap = Math.max(first.t - from, to - last.t);
  if (gap <= MAX_GAP_MS) {
    gap = 0;
    for (let i = 1; i < inside.length; i += 1) {
      const silence = inside[i].t - inside[i - 1].t;
      const parked = distanceMeters(inside[i - 1], inside[i]) <= PARKED_METERS;
      if (silence > (parked ? PARKED_GAP_MS : MAX_GAP_MS)) gap = Math.max(gap, silence);
    }
  }
  if (gap > 0) {
    return { miles: null, note: `GPS track has a ${Math.round(gap / 60_000)} min gap` };
  }
  return { miles: summarizeTrack(inside).distanceMiles, note: "" };
};

export const gpsMilesBetween = async (
  driverId: string,
  from: number,
  to: number,
): Promise<GpsMiles> => {
  if (!Types.ObjectId.isValid(driverId) || !(to > from) || to - from > MAX_WINDOW_MS) {
    return { miles: null, note: "Pickup and drop-off times do not fit together" };
  }
  const [buckets, buffered] = await Promise.all([
    DriverLocation.find({
      driverId: new Types.ObjectId(driverId),
      hour: { $gte: floorToHour(from - EDGE_MS), $lte: new Date(to + EDGE_MS) },
    })
      .select("points")
      .lean<{ points: IStoredTrackedPoint[] }[]>(),
    peekBufferedPoints(driverId),
  ]);
  const stored = buckets.flatMap((b) =>
    (b.points ?? []).map((p) => ({ t: new Date(p.t).getTime(), lat: p.lat, lng: p.lng, spd: p.spd ?? 0 })),
  );
  return measureTrack(mergeTrackPoints([...stored, ...buffered]), from, to);
};
