/**
 * Public API of the maps module — dashboard proxy for Google Places (New)
 * autocomplete / details, reverse geocoding and Routes, made with the backend
 * key so the browser key only needs the Maps JavaScript API. HTTP routes are
 * mounted in src/app.ts under /api/v1/maps (own rate limit, see mapsLimiter).
 */
export { MapsRoutes } from "./maps.route";
export {
  autocompletePlaces,
  computeDrivingRoute,
  getPlaceDetails,
  reverseGeocode,
} from "./maps.google";
