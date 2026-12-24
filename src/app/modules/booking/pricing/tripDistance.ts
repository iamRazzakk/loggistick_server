import config from "../../../../config";

/** [longitude, latitude] — same order as GeoJSON and booking locations. */
export type LngLat = [number, number];

const EARTH_RADIUS_MILES = 3958.8;

export const isLngLat = (value: LngLat) =>
  Array.isArray(value) &&
  value.length === 2 &&
  Number.isFinite(value[0]) &&
  Number.isFinite(value[1]) &&
  Math.abs(value[0]) <= 180 &&
  Math.abs(value[1]) <= 90;

export const milesBetween = (from: LngLat, to: LngLat) => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(to[1] - from[1]);
  const dLng = toRad(to[0] - from[0]);
  const lat1 = toRad(from[1]);
  const lat2 = toRad(to[1]);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_MILES * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

const straightLineMiles = (points: LngLat[]) => {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += milesBetween(points[i - 1], points[i]);
  }
  return total;
};

const METERS_PER_MILE = 1609.344;

/** Google Routes API (computeRoutes): driving distance in miles, or null. */
const routesApiMiles = async (from: LngLat, to: LngLat, key: string) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const latLng = (p: LngLat) => ({
      location: { latLng: { latitude: p[1], longitude: p[0] } },
    });
    const response = await fetch(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "routes.distanceMeters",
        },
        body: JSON.stringify({
          origin: latLng(from),
          destination: latLng(to),
          travelMode: "DRIVE",
        }),
      },
    );
    const body = (await response.json()) as {
      routes?: { distanceMeters?: number }[];
    };
    const meters = body.routes?.[0]?.distanceMeters;
    return typeof meters === "number" ? meters / METERS_PER_MILE : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Driving miles between two points (Routes API), or null. The legacy Distance
 * Matrix API is not enabled on the project (2026-12-19 audit), so there is no
 * fallback to it: a null here means "no road distance" and measurePath then
 * reports calculatedRouteMileage = null (pricing keeps the straight line).
 */
const drivingMiles = async (from: LngLat, to: LngLat) => {
  const key = config.googleMapApi?.apiKey;
  if (!key) return null;
  return routesApiMiles(from, to, key);
};

export const measurePath = async (points: LngLat[], wantRoute: boolean) => {
  const straightLineMileage = straightLineMiles(points);
  if (!wantRoute) {
    return {
      straightLineMileage,
      calculatedRouteMileage: null as number | null,
    };
  }
  let route = 0;
  for (let i = 1; i < points.length; i += 1) {
    const driven = await drivingMiles(points[i - 1], points[i]);
    if (driven == null) {
      return { straightLineMileage, calculatedRouteMileage: null };
    }
    route += driven;
  }
  return { straightLineMileage, calculatedRouteMileage: route };
};
