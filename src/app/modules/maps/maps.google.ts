import config from "../../../config";
import { errorLogger } from "../../../shared/logger";
import { decodePolyline } from "../booking/pricing/routeLine";
import type { LngLat } from "../booking/pricing/tripDistance";

/**
 * Server-side Google Maps calls for the dashboard, made with the backend key
 * (GOOGLE_MAPS_API_KEY, the IP-restricted "LOGISS Backend Maps" key that has
 * Geocoding, Places API (New) and Routes). The browser key only needs the
 * Maps JavaScript API for drawing the map.
 *
 * Never logs or returns the key, and never logs a URL that carries it.
 */

const TIMEOUT_MS = 8000;

export class MapsNotConfiguredError extends Error {
  constructor() {
    super("GOOGLE_MAPS_API_KEY is not set on the server");
  }
}

const apiKey = () => {
  const key = config.googleMapApi?.apiKey;
  if (!key) throw new MapsNotConfiguredError();
  return key;
};

const logFailure = (api: string, reason: string) => {
  errorLogger.error(`Google ${api} failed (${reason})`);
};

const reasonOf = (error: unknown) =>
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

/** Small in-memory TTL cache (oldest entry evicted first). */
const ttlCache = <T>(ttlMs: number, max: number) => {
  const store = new Map<string, { at: number; value: T }>();
  return {
    get(key: string): T | undefined {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at > ttlMs) {
        store.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key: string, value: T) {
      if (store.size >= max) store.delete(store.keys().next().value as string);
      store.set(key, { at: Date.now(), value });
    },
  };
};

// ---- Routes API ----------------------------------------------------------

export interface RouteOption {
  /** Road line, [longitude, latitude] pairs. */
  path: LngLat[];
  distanceMeters: number | null;
  /** With current traffic. */
  durationSeconds: number | null;
  /** Without traffic (typical drive time). */
  staticDurationSeconds: number | null;
  description: string | null;
}

export interface RouteResult extends RouteOption {
  /** True when Google returned both a traffic and a no-traffic duration. */
  trafficAware: boolean;
  /** Other routes Google offered (trips without a stop only), shortest first. */
  alternatives: RouteOption[];
}

const seconds = (value: unknown): number | null => {
  const n = Number.parseFloat(String(value ?? "").replace(/s$/, ""));
  return Number.isFinite(n) ? n : null;
};

const routeCache = ttlCache<RouteResult>(5 * 60 * 1000, 500);

/**
 * Driving route through `points` in order with live traffic, or null when
 * Google finds no road route.
 */
export const computeDrivingRoute = async (
  points: LngLat[],
  { alternatives = false }: { alternatives?: boolean } = {},
): Promise<RouteResult | null> => {
  const key = apiKey();
  if (points.length < 2) return null;
  const cacheKey = `${alternatives ? "a" : "s"}|${points
    .map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`)
    .join(";")}`;
  const hit = routeCache.get(cacheKey);
  if (hit) return hit;

  const waypoint = (p: LngLat) => ({
    location: { latLng: { latitude: p[1], longitude: p[0] } },
  });
  const intermediates = points.slice(1, -1);
  try {
    const result = await withTimeout(async (signal) => {
      const response = await fetch(
        "https://routes.googleapis.com/directions/v2:computeRoutes",
        {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": key,
            "X-Goog-FieldMask":
              "routes.polyline.encodedPolyline,routes.distanceMeters,routes.duration,routes.staticDuration,routes.description",
          },
          body: JSON.stringify({
            origin: waypoint(points[0]),
            destination: waypoint(points[points.length - 1]),
            intermediates: intermediates.map(waypoint),
            travelMode: "DRIVE",
            routingPreference: "TRAFFIC_AWARE",
            polylineQuality: "HIGH_QUALITY",
            polylineEncoding: "ENCODED_POLYLINE",
            // Google gives alternatives only for trips without a stop.
            computeAlternativeRoutes: alternatives && intermediates.length === 0,
          }),
        },
      );
      const body = (await response.json()) as {
        routes?: {
          polyline?: { encodedPolyline?: string };
          distanceMeters?: number;
          duration?: string;
          staticDuration?: string;
          description?: string;
        }[];
        error?: { status?: string; message?: string };
      };
      if (!response.ok || body.error) {
        logFailure(
          "Routes API",
          `HTTP ${response.status} ${body.error?.status ?? ""}: ${body.error?.message ?? ""}`,
        );
        return null;
      }
      const options: RouteOption[] = (body.routes ?? [])
        .map((route): RouteOption | null => {
          const encoded = route.polyline?.encodedPolyline;
          const path = encoded ? decodePolyline(encoded) : [];
          if (path.length < 2) return null;
          return {
            path,
            distanceMeters:
              typeof route.distanceMeters === "number" ? route.distanceMeters : null,
            durationSeconds: seconds(route.duration),
            staticDurationSeconds: seconds(route.staticDuration),
            description: route.description?.trim() || null,
          };
        })
        .filter((r): r is RouteOption => r !== null);
      if (!options.length) return null;
      const [primary, ...others] = options;
      return {
        ...primary,
        trafficAware:
          primary.durationSeconds != null && primary.staticDurationSeconds != null,
        alternatives: others,
      };
    });
    if (result) routeCache.set(cacheKey, result);
    return result;
  } catch (error) {
    logFailure("Routes API", reasonOf(error));
    return null;
  }
};

// ---- Geocoding API (reverse) ---------------------------------------------

/** "87G8Q2PG+2X" / "Q2PG+2X Richmond, VA": an Open Location Code, not an address. */
const PLUS_CODE = /(^|\s)[23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{0,3}(\s|,|$)/i;

export const isPlusCode = (text: string) => PLUS_CODE.test(text.trim());

/** Most specific first: what a dispatcher would call "the address". */
const TYPE_RANK = [
  "street_address",
  "premise",
  "subpremise",
  "establishment",
  "point_of_interest",
  "route",
  "intersection",
  "neighborhood",
  "sublocality",
  "locality",
  "postal_code",
];

const rankOf = (types: string[] = []) => {
  const ranks = types.map((t) => TYPE_RANK.indexOf(t)).filter((i) => i >= 0);
  return ranks.length ? Math.min(...ranks) : TYPE_RANK.length;
};

const reverseCache = ttlCache<string | null>(24 * 60 * 60 * 1000, 5000);

/**
 * Street address at a point (no plus codes), or null when Google has none.
 * Results are cached for a day per ~1 m grid cell.
 */
export const reverseGeocode = async (lat: number, lng: number): Promise<string | null> => {
  const key = apiKey();
  const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = reverseCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const address = await withTimeout(async (signal) => {
      const url =
        "https://maps.googleapis.com/maps/api/geocode/json" +
        `?latlng=${encodeURIComponent(`${lat},${lng}`)}` +
        `&language=en&key=${encodeURIComponent(key)}`;
      const response = await fetch(url, { signal });
      const body = (await response.json()) as {
        status?: string;
        error_message?: string;
        results?: { formatted_address?: string; types?: string[] }[];
      };
      if (body.status === "ZERO_RESULTS") return null;
      if (body.status !== "OK") {
        logFailure(
          "Geocoding API",
          `HTTP ${response.status} ${body.status ?? ""}${body.error_message ? `: ${body.error_message}` : ""}`,
        );
        throw new Error("geocode failed");
      }
      const candidates = (body.results ?? [])
        .filter(
          (r) =>
            r.formatted_address &&
            !(r.types ?? []).includes("plus_code") &&
            !isPlusCode(r.formatted_address),
        )
        .sort((a, b) => rankOf(a.types) - rankOf(b.types));
      return candidates[0]?.formatted_address ?? null;
    });
    reverseCache.set(cacheKey, address);
    return address;
  } catch (error) {
    if (!(error instanceof Error && error.message === "geocode failed")) {
      logFailure("Geocoding API", reasonOf(error));
    }
    throw error;
  }
};

// ---- Places API (New) ----------------------------------------------------

export interface PlaceSuggestion {
  placeId: string;
  main: string;
  secondary: string;
  text: string;
}

const suggestionCache = ttlCache<PlaceSuggestion[]>(5 * 60 * 1000, 1000);

export const autocompletePlaces = async (
  input: string,
  sessionToken?: string,
): Promise<PlaceSuggestion[]> => {
  const key = apiKey();
  const cacheKey = input.trim().toLowerCase();
  const cached = suggestionCache.get(cacheKey);
  if (cached) return cached;
  try {
    const suggestions = await withTimeout(async (signal) => {
      const response = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
        },
        body: JSON.stringify({
          input,
          ...(sessionToken ? { sessionToken } : {}),
          languageCode: "en",
          regionCode: "us",
        }),
      });
      const body = (await response.json()) as {
        suggestions?: {
          placePrediction?: {
            placeId?: string;
            text?: { text?: string };
            structuredFormat?: {
              mainText?: { text?: string };
              secondaryText?: { text?: string };
            };
          };
        }[];
        error?: { status?: string; message?: string };
      };
      if (!response.ok || body.error) {
        logFailure(
          "Places API (New) autocomplete",
          `HTTP ${response.status} ${body.error?.status ?? ""}: ${body.error?.message ?? ""}`,
        );
        throw new Error("autocomplete failed");
      }
      const list: PlaceSuggestion[] = [];
      for (const s of body.suggestions ?? []) {
        const p = s.placePrediction;
        if (!p?.placeId) continue;
        const text = p.text?.text ?? "";
        list.push({
          placeId: p.placeId,
          main: p.structuredFormat?.mainText?.text || text,
          secondary: p.structuredFormat?.secondaryText?.text || "",
          text,
        });
      }
      return list;
    });
    suggestionCache.set(cacheKey, suggestions);
    return suggestions;
  } catch (error) {
    if (!(error instanceof Error && error.message === "autocomplete failed")) {
      logFailure("Places API (New) autocomplete", reasonOf(error));
    }
    throw error;
  }
};

export interface PlaceDetails {
  placeId: string;
  formattedAddress: string | null;
  displayName: string | null;
  lat: number | null;
  lng: number | null;
}

const detailsCache = ttlCache<PlaceDetails>(60 * 60 * 1000, 2000);

export const getPlaceDetails = async (
  placeId: string,
  sessionToken?: string,
): Promise<PlaceDetails> => {
  const key = apiKey();
  const cached = detailsCache.get(placeId);
  if (cached) return cached;
  try {
    const details = await withTimeout(async (signal) => {
      const query = sessionToken ? `?sessionToken=${encodeURIComponent(sessionToken)}` : "";
      const response = await fetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${query}`,
        {
          signal,
          headers: {
            "X-Goog-Api-Key": key,
            "X-Goog-FieldMask": "id,formattedAddress,displayName,location",
          },
        },
      );
      const body = (await response.json()) as {
        formattedAddress?: string;
        displayName?: { text?: string };
        location?: { latitude?: number; longitude?: number };
        error?: { status?: string; message?: string };
      };
      if (!response.ok || body.error) {
        logFailure(
          "Places API (New) details",
          `HTTP ${response.status} ${body.error?.status ?? ""}: ${body.error?.message ?? ""}`,
        );
        throw new Error("details failed");
      }
      const lat = Number(body.location?.latitude);
      const lng = Number(body.location?.longitude);
      return {
        placeId,
        formattedAddress: body.formattedAddress || null,
        displayName: body.displayName?.text || null,
        lat: Number.isFinite(lat) ? lat : null,
        lng: Number.isFinite(lng) ? lng : null,
      };
    });
    detailsCache.set(placeId, details);
    return details;
  } catch (error) {
    if (!(error instanceof Error && error.message === "details failed")) {
      logFailure("Places API (New) details", reasonOf(error));
    }
    throw error;
  }
};
