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

const milesBetween = (from: LngLat, to: LngLat) => {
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
 * Driving miles between two points. Tries the Routes API first, then the
 * legacy Distance Matrix API (only one of them needs to be enabled on the key).
 */
const drivingMiles = async (from: LngLat, to: LngLat) => {
  const key = config.googleMapApi?.apiKey;
  if (!key) return null;
  const viaRoutes = await routesApiMiles(from, to, key);
  if (viaRoutes != null) return viaRoutes;
  return distanceMatrixMiles(from, to, key);
};

/** Legacy Distance Matrix API: driving distance in miles, or null. */
const distanceMatrixMiles = async (from: LngLat, to: LngLat, key: string) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const origin = `${from[1]},${from[0]}`;
    const destination = `${to[1]},${to[0]}`;
    const url =
      "https://maps.googleapis.com/maps/api/distancematrix/json" +
      `?origins=${encodeURIComponent(origin)}` +
      `&destinations=${encodeURIComponent(destination)}` +
      `&units=imperial&key=${encodeURIComponent(key)}`;
    const response = await fetch(url, { signal: controller.signal });
    const body = (await response.json()) as {
      rows?: {
        elements?: { status?: string; distance?: { value?: number } }[];
      }[];
    };
    const element = body.rows?.[0]?.elements?.[0];
    if (
      element?.status !== "OK" ||
      typeof element.distance?.value !== "number"
    ) {
      return null;
    }
    return element.distance.value / METERS_PER_MILE;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
