import config from "../../../../config";
import { errorLogger } from "../../../../shared/logger";
import type { LngLat } from "./tripDistance";

/**
 * Google's driving route between points, as the full road line.
 * Used to decide inside / outside the service area along the real road.
 */

const TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 500;

/** Decodes a Google encoded polyline into [lng, lat] points. */
export const decodePolyline = (encoded: string, precision = 5): LngLat[] => {
  const factor = 10 ** precision;
  const points: LngLat[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index) - 63;
      index += 1;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    lat += next();
    lng += next();
    points.push([lng / factor, lat / factor]);
  }
  return points;
};

/**
 * Why Google gave no route, for the server log. Never logs the key or a URL
 * that carries it. Timeouts show as "AbortError".
 */
const logRouteFailure = (api: string, reason: string) => {
  errorLogger.error(`Google ${api}: no driving route (${reason})`);
};

const failureReason = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const withTimeout = async <T>(run: (signal: AbortSignal) => Promise<T>) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

/** Routes API (computeRoutes) with the full-detail polyline. */
const routesApiLine = async (points: LngLat[], key: string) => {
  try {
    return await withTimeout(async (signal) => {
      const waypoint = (p: LngLat) => ({
        location: { latLng: { latitude: p[1], longitude: p[0] } },
      });
      const response = await fetch(
        "https://routes.googleapis.com/directions/v2:computeRoutes",
        {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": key,
            "X-Goog-FieldMask": "routes.polyline.encodedPolyline",
          },
          body: JSON.stringify({
            origin: waypoint(points[0]),
            destination: waypoint(points[points.length - 1]),
            intermediates: points.slice(1, -1).map(waypoint),
            travelMode: "DRIVE",
            polylineQuality: "HIGH_QUALITY",
            polylineEncoding: "ENCODED_POLYLINE",
          }),
        },
      );
      const body = (await response.json()) as {
        routes?: { polyline?: { encodedPolyline?: string } }[];
        error?: { status?: string; message?: string };
      };
      const encoded = body.routes?.[0]?.polyline?.encodedPolyline;
      if (!encoded) {
        logRouteFailure(
          "Routes API",
          body.error
            ? `HTTP ${response.status} ${body.error.status ?? ""}: ${body.error.message ?? ""}`
            : `HTTP ${response.status}, no route returned`,
        );
        return null;
      }
      const line = decodePolyline(encoded);
      return line.length >= 2 ? line : null;
    });
  } catch (error) {
    logRouteFailure("Routes API", failureReason(error));
    return null;
  }
};

/** Legacy Directions API: joins every step's polyline (full detail). */
const directionsApiLine = async (points: LngLat[], key: string) => {
  try {
    return await withTimeout(async (signal) => {
      const latLng = (p: LngLat) => `${p[1]},${p[0]}`;
      let url =
        "https://maps.googleapis.com/maps/api/directions/json" +
        `?origin=${encodeURIComponent(latLng(points[0]))}` +
        `&destination=${encodeURIComponent(latLng(points[points.length - 1]))}` +
        `&mode=driving&key=${encodeURIComponent(key)}`;
      const middle = points.slice(1, -1);
      if (middle.length) {
        url += `&waypoints=${encodeURIComponent(middle.map(latLng).join("|"))}`;
      }
      const response = await fetch(url, { signal });
      const body = (await response.json()) as {
        status?: string;
        error_message?: string;
        routes?: { legs?: { steps?: { polyline?: { points?: string } }[] }[] }[];
      };
      if (body.status !== "OK") {
        logRouteFailure(
          "Directions API",
          `HTTP ${response.status} ${body.status ?? ""}${body.error_message ? `: ${body.error_message}` : ""}`,
        );
        return null;
      }
      const line: LngLat[] = [];
      for (const leg of body.routes?.[0]?.legs ?? []) {
        for (const step of leg.steps ?? []) {
          if (step.polyline?.points) line.push(...decodePolyline(step.polyline.points));
        }
      }
      return line.length >= 2 ? line : null;
    });
  } catch (error) {
    logRouteFailure("Directions API", failureReason(error));
    return null;
  }
};

const cache = new Map<string, { at: number; line: LngLat[] }>();

/**
 * Driving route line through `points` in order, or null when Google gives no
 * route (no key, network error, no road). Tries the Routes API, then the
 * legacy Directions API (only one of them needs to be enabled on the key).
 */
export const getDrivingRouteLine = async (points: LngLat[]): Promise<LngLat[] | null> => {
  const key = config.googleMapApi?.apiKey;
  if (!key) {
    logRouteFailure("Routes/Directions", "GOOGLE_MAPS_API_KEY is not set on the server");
    return null;
  }
  if (points.length < 2) return null;
  const cacheKey = points.map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join(";");
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.line;

  const line = (await routesApiLine(points, key)) ?? (await directionsApiLine(points, key));
  if (line) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(cacheKey, { at: Date.now(), line });
  }
  return line;
};
