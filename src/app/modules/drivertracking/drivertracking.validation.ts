import { z } from "zod";
import { MAX_POINTS_PER_UPLOAD } from "./drivertracking.constants";

const numberish = z.union([z.number(), z.string()]);

const locationPointSchema = z.object({
  lat: numberish,
  lng: numberish,
  speed: numberish.nullable().optional(),
  heading: numberish.nullable().optional(),
  accuracy: numberish.nullable().optional(),
  timestamp: numberish,
});

const recordLocationsZodSchema = z.object({
  body: z.object({
    points: z.array(locationPointSchema).min(1).max(MAX_POINTS_PER_UPLOAD),
  }),
});

const getTrackZodSchema = z.object({
  params: z.object({ driverId: z.string().regex(/^[a-f\d]{24}$/i) }),
  query: z.object({
    from: z.string().min(1),
    to: z.string().min(1),
  }),
});

export const DriverTrackingValidations = {
  recordLocationsZodSchema,
  getTrackZodSchema,
};
