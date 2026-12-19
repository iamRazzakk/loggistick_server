import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import ApiError from "../../../errors/ApiErrors";
import { isLngLat, type LngLat } from "../booking/pricing/tripDistance";
import {
  MapsNotConfiguredError,
  autocompletePlaces,
  computeDrivingRoute,
  getPlaceDetails,
  reverseGeocode,
} from "./maps.google";

/**
 * Google failures become 502 / 503 with a generic message: the dashboard then
 * falls back to its own (browser key) call. Details go to the server log only.
 */
const run = (handler: (req: Request, res: Response) => Promise<void>) =>
  catchAsync(async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof MapsNotConfiguredError) {
        throw new ApiError(StatusCodes.SERVICE_UNAVAILABLE, "Maps are not configured on the server");
      }
      throw new ApiError(StatusCodes.BAD_GATEWAY, "Google Maps request failed");
    }
  });

const parsePoints = (raw: unknown): LngLat[] => {
  const points = String(raw ?? "")
    .split("|")
    .map((pair) => pair.split(",").map(Number) as LngLat);
  if (points.length < 2 || points.length > 10 || !points.every(isLngLat)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "points must be 2 to 10 lng,lat pairs");
  }
  return points;
};

/** GET /maps/route?points=lng,lat|lng,lat[&alternatives=1] */
const getRoute = run(async (req, res) => {
  const points = parsePoints(req.query.points);
  const alternatives = ["1", "true"].includes(String(req.query.alternatives ?? ""));
  const route = await computeDrivingRoute(points, { alternatives });
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: route ? "Driving route" : "No driving route found",
    data: route,
  });
});

/** GET /maps/reverse-geocode?lat=&lng= */
const getReverseGeocode = run(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!isLngLat([lng, lat])) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "lat and lng must be valid coordinates");
  }
  const address = await reverseGeocode(lat, lng);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: address ? "Address" : "No street address at this point",
    data: { address },
  });
});

/** GET /maps/places/autocomplete?input=&sessionToken= */
const getAutocomplete = run(async (req, res) => {
  const input = String(req.query.input ?? "").trim();
  const sessionToken = req.query.sessionToken ? String(req.query.sessionToken) : undefined;
  const suggestions = await autocompletePlaces(input, sessionToken);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Place suggestions",
    data: { suggestions },
  });
});

/** GET /maps/places/:placeId?sessionToken= */
const getPlace = run(async (req, res) => {
  const sessionToken = req.query.sessionToken ? String(req.query.sessionToken) : undefined;
  const place = await getPlaceDetails(String(req.params.placeId), sessionToken);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Place details",
    data: place,
  });
});

export const MapsController = {
  getRoute,
  getReverseGeocode,
  getAutocomplete,
  getPlace,
};
