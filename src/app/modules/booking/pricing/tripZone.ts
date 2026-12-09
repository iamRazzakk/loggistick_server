import { StatusCodes } from "http-status-codes";
import ApiError from "../../../../errors/ApiErrors";
import type { ICounty } from "../../serviceAndTariff";
import { checkRouteAgainstFences, fenceIndexFor } from "./fenceZone";
import { getDrivingRouteLine } from "./routeLine";
import type { LngLat } from "./tripDistance";
import type { ZoneName } from "./tripPricing";

/**
 * How far (metres) the road may stray outside the drawn fence and still count
 * as inside. Covers roads on the border line: Google's road line and the fence
 * file each carry a few metres of error.
 */
export const ROUTE_BORDER_TOLERANCE_METERS = 15;

export type LegZone = {
  zone: ZoneName;
  /** Route length outside the fences, in metres. */
  outsideMeters: number;
  /** First point of the route that is clearly outside, [lng, lat]. */
  firstOutsidePoint: LngLat | null;
};

type ZoneCounty = Pick<ICounty, "geofences" | "coversAreasGeoJSON"> & {
  _id?: unknown;
  updatedAt?: Date | string;
};

/**
 * Inside / outside of one leg, along Google's driving route through
 * `points` (pickup, stop, dropoff in order). Inside only when the whole road
 * stays inside the funding source's fences. A funding source without fences
 * has nothing to be inside, so every trip is outside.
 */
export const resolveLegZone = async (
  county: ZoneCounty,
  points: LngLat[],
): Promise<LegZone> => {
  const index = fenceIndexFor(county);
  if (!index) return { zone: "outside", outsideMeters: 0, firstOutsidePoint: null };

  const road = await getDrivingRouteLine(points);
  if (!road) {
    throw new ApiError(
      StatusCodes.SERVICE_UNAVAILABLE,
      "Could not get the driving route from Google to check inside/outside the service area. Please try again.",
    );
  }
  // The road line starts and ends on the nearest road; the addresses
  // themselves (and every stop) are checked too.
  const line: LngLat[] = [points[0], ...road, points[points.length - 1]];
  const route = checkRouteAgainstFences(index, line, ROUTE_BORDER_TOLERANCE_METERS);
  let firstOutsidePoint = route.firstOutsidePoint;
  for (const point of points) {
    if (firstOutsidePoint) break;
    firstOutsidePoint = checkRouteAgainstFences(
      index,
      [point],
      ROUTE_BORDER_TOLERANCE_METERS,
    ).firstOutsidePoint;
  }
  return {
    zone: firstOutsidePoint ? "outside" : "inside",
    outsideMeters: route.outsideMeters,
    firstOutsidePoint,
  };
};
