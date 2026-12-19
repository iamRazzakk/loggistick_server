import { z } from "zod";

const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);
const sessionToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,100}$/)
  .optional();

/** "lng,lat|lng,lat|…" — [longitude, latitude] like GeoJSON and bookings. */
export const ROUTE_POINTS_PATTERN =
  /^-?\d{1,3}(\.\d+)?,-?\d{1,2}(\.\d+)?(\|-?\d{1,3}(\.\d+)?,-?\d{1,2}(\.\d+)?){1,9}$/;

const routeZodSchema = z.object({
  query: z.object({
    points: z.string().max(600).regex(ROUTE_POINTS_PATTERN, "points must be 2 to 10 lng,lat pairs separated by |"),
    alternatives: z.enum(["0", "1", "true", "false"]).optional(),
  }),
});

const reverseGeocodeZodSchema = z.object({
  query: z.object({ lat: latitude, lng: longitude }),
});

const autocompleteZodSchema = z.object({
  query: z.object({
    input: z.string().trim().min(2).max(200),
    sessionToken,
  }),
});

const placeDetailsZodSchema = z.object({
  params: z.object({ placeId: z.string().regex(/^[A-Za-z0-9_-]{10,400}$/) }),
  query: z.object({ sessionToken }),
});

export const MapsValidations = {
  routeZodSchema,
  reverseGeocodeZodSchema,
  autocompleteZodSchema,
  placeDetailsZodSchema,
};
