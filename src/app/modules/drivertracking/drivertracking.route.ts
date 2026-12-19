import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { DriverTrackingController } from "./drivertracking.controller";
import { DriverTrackingValidations } from "./drivertracking.validation";

const router = express.Router();

router.post(
  "/locations",
  auth(USER_ROLES.DRIVER),
  validateRequest(DriverTrackingValidations.recordLocationsZodSchema),
  DriverTrackingController.recordLocations,
);

// QA-15: dispatch map (Live Trips, and the map on Operations).
router.get(
  "/live",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/live", "/operations"),
  DriverTrackingController.getLiveDrivers,
);

router.get(
  "/:driverId/track",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/driver-tracking"),
  validateRequest(DriverTrackingValidations.getTrackZodSchema),
  DriverTrackingController.getDriverTrack,
);

export const DriverTrackingRoutes = router;
