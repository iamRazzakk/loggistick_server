import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import { requireDispatcherAction } from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { MapsController } from "./maps.controller";
import { MapsValidations } from "./maps.validation";

/**
 * Dashboard Google Maps proxy (backend key). Staff only; a dispatcher needs
 * view access to any page that shows a map or an address search.
 */
const router = express.Router();

const staff = [
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  requireDispatcherAction(
    "view",
    "/operations",
    "/bookings",
    "/live",
    "/trips",
    "/schedule",
    "/driver-tracking",
    "/riders",
    "/reports",
    "/funding-sources",
    "/funding-source-setup",
    "/coverage",
  ),
];

router.get(
  "/route",
  ...staff,
  validateRequest(MapsValidations.routeZodSchema),
  MapsController.getRoute,
);

router.get(
  "/reverse-geocode",
  ...staff,
  validateRequest(MapsValidations.reverseGeocodeZodSchema),
  MapsController.getReverseGeocode,
);

router.get(
  "/places/autocomplete",
  ...staff,
  validateRequest(MapsValidations.autocompleteZodSchema),
  MapsController.getAutocomplete,
);

router.get(
  "/places/:placeId",
  ...staff,
  validateRequest(MapsValidations.placeDetailsZodSchema),
  MapsController.getPlace,
);

export const MapsRoutes = router;
